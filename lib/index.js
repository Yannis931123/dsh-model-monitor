/**
 * Host 半：后台采样器 + 本机 HTTP 服务。
 *
 * ## 为什么采样放在 Host
 *
 * 早期版本把探测放在浏览器里，结果只存 `localStorage`。两个问题：
 *  1. 每次打开面板都是一片空白，必须手动点「立即采样」；
 *  2. `localStorage` 按 origin 隔离，DSH GUI 端口一变历史就全丢。
 * 移到 Host 后，插件一激活就开始周期性采样，结果落盘，谁来打开都看到同一份。
 *
 * ## 安全边界
 *
 * 只监听 127.0.0.1；只放行本插件用到的路径；不转发任意 URL；不回显密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import Schema from '@deepseek-ai/schemastery';

export const name = 'dsh-model-monitor';

export const Config = Schema.object({
  port: Schema.number().default(8792).description('服务端口'),
  gateway: Schema.string().default('http://127.0.0.1:8326').description('本机网关地址'),
  timeoutSeconds: Schema.number().default(120).description('单模型超时（秒）'),
  concurrency: Schema.number().default(4).description('并发数'),
  onlyWithCredits: Schema.boolean().default(true)
    .description('只测有积分的渠道（读取 Jet Hub 余额缓存）'),
  // 下面两项只是**初始值**：运行时可在面板里切换，切换结果写回 settings.json
  frequencyMinutes: Schema.number().default(0)
    .description('初始刷新频率（分钟）：0=不自动，1=1分钟，30=半小时，60=1小时'),
  scanScope: Schema.string().default('full')
    .description('初始扫描范围：quick=每渠道最快1个，full=有积分渠道全部'),
});

/**
 * 频率档位。`quickOnly` 表示该档位**强制**使用快速范围。
 *
 * 为什么 1 分钟档必须配快速范围：一轮完整扫描要跑约 3.9 分钟，
 * 比周期还长，会不断互相堵塞（这正是之前"lastRunAt 长时间不更新"的成因）。
 */
export const FREQUENCY_CHOICES = [
  { minutes: 1, label: '1 分钟', quickOnly: true },
  { minutes: 30, label: '30 分钟', quickOnly: false },
  { minutes: 60, label: '1 小时', quickOnly: false },
  { minutes: 0, label: '不自动刷新', quickOnly: false },
];

export const SCAN_SCOPES = [
  { id: 'quick', label: '快速', hint: '每个渠道只测最快的 1 个模型' },
  { id: 'full', label: '完整', hint: '有积分渠道的全部模型' },
];

const KEY_PATH = path.join(os.homedir(), '.dsh', 'openai-gateway', 'api-key');
const MAX_SAMPLES = 30;
const SKIP_RE = /seedance|vision|cogvideo|cogview|embedding|rerank|modlens/i;

/**
 * 限流类失败分类（Host 侧做，因为完整错误文案只到得了这里）。
 *
 * ## 为什么原先看不到「限流」
 *
 * 采样器把失败文案硬截成前 40 个字符（`m.slice(0, 40)` / `String(e?.message).slice(0, 40)`），
 * 而网关把 provider 名和错误码拼在前面，例如：
 *   `trae: We're sorry, your requests have ex`
 *   `opencode: 所有通道对该模型均受限（opencode-anon-9123`
 *   `qoder: {"pricingUrl":"https://qoder.com/`
 * 真实限流语义全在 40 字符之后，客户端的 `errLabel` 再按中文关键词匹配，
 * 于是大量限流被当成「无权限 / HTTP 502 / 未知错误」，面板上根本看不到限流。
 *
 * 判据对齐 `dsh-providers-hub/lib/rate-limit-resume.js` 与各家适配器：
 *  - 结构化码：`429` / `RATE_LIMIT` / `QUOTA_EXCEEDED` / `QUEUE` / `4011`；
 *  - 文案：`限流` / `受限` / `解禁` / `并发已满` / `rate limit` / `pricingUrl` 等。
 * 故意把 `QUOTA_EXCEEDED` / `pricingUrl` 归入广义限流（额度受限），
 * 与 Jet Hub 写 `modelRateLimits` 的口径一致；跟「无权限 / 套餐不含」区分开。
 */
const RATE_LIMIT_TEXT = /限流|受限|解禁|并发已满|排队|额度(已)?(用尽|耗尽|不足)|积分(已)?(用尽|耗尽|不足)|配额|没有可用账号|频率限制|频率超出|使用量已超出|请求过于频繁|too\s+many\s+requests|rate[\s_-]?limit|exceeded\s+the\s+rate\s+limit|quota\s+(exceeded|exhausted)|credit[s]?\s+exhausted|insufficient\s+(quota|balance|credits?)|billing\s+daily\s+count\s+exceeded|daily\s+count\s+exceeded|"pricingUrl"\s*:|"code"\s*:\s*(?:4011|4008|429)|code\s*=\s*(?:4011|4008|429)|HTTP\s+403\s*—\s*\{/i;
const RATE_LIMIT_CODE = /\b(?:429|RATE_LIMIT|RATE_LIMITED|QUOTA_EXCEEDED|ACCOUNT_QUOTA|QUEUE|TOO_MANY_REQUESTS|4008|4011)\b/i;
/** 套餐权益不足（1005）不是限流：上游明说「不是额度，等额度也不会好」。 */
const PLAN_LIMIT_TEXT = /套餐不包含|"code"\s*:\s*1005|code\s*=\s*1005|hard-plan/i;

function classifyRateLimit(raw) {
  const text = String(raw ?? '');
  if (PLAN_LIMIT_TEXT.test(text) && !/限流|受限|解禁/.test(text)) return null;
  return RATE_LIMIT_TEXT.test(text) || RATE_LIMIT_CODE.test(text) ? '限流' : null;
}
const RATE_LIMIT_ERR_TAIL = 200;

/**
 * 虚拟渠道：不是真实供应商，禁用/启用没有意义，也不该出现在自动清理里。
 *  - aggregate：跨渠道聚合路由（它会引用别家的模型名）
 *  - jet-hub-auto：Jet Hub 自己的自动选路
 * 对它们的 setDisabled 会污染聚合逻辑，必须排除。
 */
const VIRTUAL_PROVIDERS = new Set(['aggregate', 'jet-hub-auto']);

/**
 * Jet Hub 的余额缓存与账号状态。
 *
 * 只在「有积分的渠道」上采样，避免把上百个没额度的模型也打一遍 —— 那些请求
 * 必然失败（无权限/限流），既浪费一轮的时间，也让结果里塞满噪音。
 *
 * 判定优先级：
 *  1. 余额缓存 `~/.dsh/jet-hub/cache/balance-readings.json` 里有正数积分；
 *  2. 该渠道在 `state.json` 里至少有一个 enabled 账号（缓存可能滞后）。
 * 两条都不满足才排除。
 */
function jetHubDir() {
  const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(base, 'jet-hub');
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Jet Hub RPC 客户端（Host 侧）。
 *
 * ## 为什么需要它
 *
 * 缓存文件 `cache/balance-readings.json` 只在 Jet Hub 自己刷新余额时才更新，
 * 可能已经过期好几小时甚至几天。实测：`trae` 缓存里记 0，但实时查询是 2870。
 * 所以读到 0 或读不到时，必须能主动去问一次。
 *
 * ## 认证方式
 *
 * Jet Hub 的 RPC 走 DSH GUI 的 `/api/jet-hub`，用 browser-session 的
 * HMAC cookie 鉴权。密钥在 `~/.dsh/.credentials.yaml` 的
 * `client-connection/browser-session.secret`，payload 字段名必须是 `version`。
 */
function readBrowserSecret() {
  try {
    const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8');
    const lines = yaml.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/client-connection\/browser-session/.test(lines[i])) {
        for (let j = i; j < Math.min(lines.length, i + 10); j++) {
          const m = lines[j].match(/^\s+secret:\s*(\S+)\s*$/);
          if (m) return m[1].replace(/^["']|["']$/g, '');
        }
      }
    }
  } catch { /* 没有凭据文件 */ }
  return null;
}

/** 探测当前 DSH GUI 端口：从环境或运行时文件里找，失败返回 null */
function detectAuthority() {
  // 1) 环境变量。DSH_WEB_URL 是插件进程里最可靠的一个（实测有值），
  //    其余几个是不同版本可能用到的名字，一并尝试。
  for (const k of ['DSH_AUTHORITY', 'DSH_WEB_AUTHORITY', 'DSH_GUI_AUTHORITY', 'DSH_WEB_URL']) {
    const v = process.env[k];
    if (!v) continue;
    const auth = v.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (auth.includes(':')) return auth;
  }

  // 2) 本机应用运行期文件：Desktop 的 Web GUI 端口每次启动可能变，
  //    插件进程里未必带 DSH_WEB_URL。下面这些文件里有当前监听地址。
  const files = [
    path.join(os.homedir(), '.dsh', 'webserver.json'),
    path.join(os.homedir(), '.dsh', 'gui-port'),
    path.join(os.homedir(), '.dsh', 'port'),
    path.join(os.tmpdir(), 'dsh-web-port'),
  ];
  for (const f of files) {
    try {
      const text = fs.readFileSync(f, 'utf8').trim();
      const m = text.match(/(?:https?:\/\/)?127\.0\.0\.1:(\d{2,5})\b/)
        || text.match(/\b(?:port|portNumber)\s*[:=]\s*(\d{2,5})\b/i)
        || text.match(/^(\d{2,5})$/);
      if (m) return `127.0.0.1:${m[1]}`;
    } catch { /* 文件不存在 */ }
  }

  return null;
}

/**
 * 探测本机正在监听的 DSH GUI 端口。
 *
 * 端口每次重启都会变（实测 52312 → 60646），**不能靠写死候选端口**。
 * 用系统命令列出回环监听端口，逐个问 `/api/jet-hub`：
 *  - 401：服务在、但未带鉴权 cookie（正是我们期待的响应）；
 *  - 200：服务在且匿名请求也能进路由层（返回 bad-request 而非 404）。
 * 只认回环地址，避免误连外部服务。
 */
async function detectListeningPorts() {
  let out = '';
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    if (process.platform === 'win32') {
      const ps = '$ErrorActionPreference="SilentlyContinue"; Get-NetTCPConnection -State Listen | '
        + 'Where-Object { $_.LocalAddress -eq "127.0.0.1" } | ForEach-Object { $_.LocalPort }';
      const r = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps],
        { timeout: 4000, windowsHide: true });
      out = r.stdout;
    } else {
      const r = await run('ss', ['-ltnH'], { timeout: 4000 });
      out = r.stdout;
    }
  } catch { /* 命令不可用，退回候选端口 */ }
  const ports = new Set();
  for (const m of out.matchAll(/\b127\.0\.0\.1:(\d{2,5})\b|\s(\d{2,5})\s/g)) {
    const p = Number(m[1] || m[2]);
    if (p >= 1024 && p <= 65535) ports.add(p);
  }
  return [...ports];
}

/** 异步探测：环境变量拿不到时，扫本机监听端口 */
async function detectAuthorityAsync() {
  const direct = detectAuthority();
  if (direct) return direct;

  const scanned = await detectListeningPorts();
  const candidates = [...new Set([...scanned, 52312, 50458, 50473, 56260, 61435, 63304])];
  for (const p of candidates) {
    const auth = `127.0.0.1:${p}`;
    try {
      const res = await fetch(`http://${auth}/api/jet-hub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(1200),
      });
      // 401 = 服务在但未鉴权；200 = 服务在且匿名请求也能到路由层
      if (res.status === 401 || res.status === 200) return auth;
    } catch { /* 端口没开 / 不是 DSH */ }
  }
  return null;
}

/**
 * 调用 Jet Hub RPC。
 * @returns 成功返回 value，失败返回 { __error }
 */
async function jetHubRpc(method, payload = {}, authority = null) {
  const secret = readBrowserSecret();
  if (!secret) return { __error: 'no-credentials' };

  const auth = authority || await detectAuthorityAsync();
  if (!auth) return { __error: 'no-authority' };

  const secretBuf = Buffer.from(secret, 'base64url');
  const b64u = b => Buffer.from(b).toString('base64url');
  const cookieName = 'dsh-auth-' + createHash('sha256').update(auth).digest('base64url');
  const now = Date.now();
  const body = b64u(JSON.stringify({ version: 1, authority: auth, issuedAt: now, expiresAt: now + 3600_000 }));
  const sig = b64u(createHmac('sha256', secretBuf).update(body).digest());

  try {
    const res = await fetch(`http://${auth}/api/jet-hub`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: `${cookieName}=v1.${body}.${sig}` },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'jet-hub',
        payload: { method, payload },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const j = JSON.parse(await res.text());
    return j.result?.ok ? j.result.value : { __error: j.result?.error ?? 'unknown' };
  } catch (e) {
    return { __error: String(e?.message || e) };
  }
}

/**
 * 归并同一渠道内各套餐的单位。
 *
 * ⚠️ 各家的"积分"单位完全不统一：loomy 是「积分」、buddy 是 credits、
 * marvis 是 token、doubao 是「额度」、cline 是 USD。直接相加会误导，
 * 所以这里把单位也一并带出去，前端按单位格式化。
 * 同一渠道出现多个单位时取第一个非空见的那个（通常只有一个）。
 */
function readCreditedProviders() {
  const dir = jetHubDir();
  const balance = readJsonSafe(path.join(dir, 'cache', 'balance-readings.json'));
  const state = readJsonSafe(path.join(dir, 'state.json'));

  // 1) 余额合计 + 单位（按 provider）
  const credits = new Map();
  const units = new Map();
  for (const [key, entry] of Object.entries(balance?.readings ?? {})) {
    const provider = key.split(':')[0];
    const value = entry?.reading?.value ?? {};
    const total = Number(value.total ?? 0);
    credits.set(provider, (credits.get(provider) ?? 0) + (Number.isFinite(total) ? total : 0));

    // 只统计还有余额的套餐的单位，避免把历史套餐的单位混进来
    const live = (value.packages ?? []).filter(pk => Number(pk.remaining ?? 0) > 0);
    const pick = live.find(pk => pk.unit)?.unit ?? (value.packages ?? []).find(pk => pk.unit)?.unit;
    if (pick && !units.has(provider)) units.set(provider, pick);
  }

  // 2) 启用账号数（缓存可能滞后于实际登录状态）
  const enabled = new Map();
  for (const acc of state?.accounts ?? []) {
    if (!acc?.provider) continue;
    if (acc.enabled !== true) continue;
    enabled.set(acc.provider, (enabled.get(acc.provider) ?? 0) + 1);
  }

  const providers = new Set();
  const detail = [];
  for (const p of new Set([...credits.keys(), ...enabled.keys()])) {
    const c = credits.get(p) ?? 0;
    const n = enabled.get(p) ?? 0;
    const ok = c > 0 || n > 0;
    if (ok) providers.add(p);
    detail.push({
      provider: p,
      credits: c,
      unit: units.get(p) ?? null,
      accounts: n,
      included: ok,
      // 缓存里有没有这个渠道的读数：前端据此区分"未读到"与"确实为 0"
      fromCache: credits.has(p),
    });
  }
  return { providers, detail };
}

/**
 * 「这个渠道 Jet Hub 认不认得」——自动禁用的准入判定。
 *
 * ## 为什么需要这张表
 *
 * 自动禁用会对 Jet Hub 发 `model.setDisabledMany`。但采样清单里混进了一批
 * **根本不存在的渠道名**（`meituan`、`z-ai`、`moonshotai`、`@preset`、`~openai`、
 * `deepseek-ai` …），它们是上游模型市场里的候选命名空间，不是真实供应商。
 * 实测这类渠道有 88 个：既不在 `accounts` 里，也没有任何积分读数，
 * 在 `disabledModels` 里连键都没有。对它们做连续失败计数毫无意义 ——
 * 就算"禁用"成功，上游也不会因此恢复，只会让 `lastCleanup.failed` 一直刷。
 *
 * ## 判定依据（并集，命中任一条即算「认得」）
 *
 *  1. `accounts[].provider`：有账号。**停用的账号也算** —— opencode 的账号
 *     全停了、也没有余额读数，但它是真实渠道（`providerOrder` 里有它，
 *     `disabledModels` 里还有 20 个模型），只认「启用账号」会把它误判成野渠道。
 *  2. `cache/balance-readings.json` 的读数键：有积分记录（缓存可能滞后，
 *     但只要有记录就说明 Jet Hub 曾经认过这个渠道）。
 *  3. `providerOrder`：Jet Hub 自己的渠道排序表，等价于「注册渠道清单」。
 *     lobsterai / qiniu / officeace / codely / magicrewintl / accio /
 *     minimaxintl / autoclawintl / gemini 这些真实渠道**既无账号也无余额读数**，
 *     只靠前两条会被全部误杀，必须补上这一条。
 *  4. `providerClosed` 的键：被显式关闭过的渠道，名字一定被 Jet Hub 认过。
 *  5. `disabledModels` 的键：本插件或用户往这个渠道写过禁用状态，必定真实存在
 *     （baizhi 就有 16 条记录，但它既不在 `providerOrder` 也没有账号）。
 *
 * ⚠️ 这里没有复用 `readCreditedProviders()`：那个函数的语义是
 * 「**有积分、能采样**」，用的是 `accounts.enabled === true` 且要求 `credits > 0`；
 * 而这里要回答的是「**渠道是否存在、能不能发禁用 RPC**」。
 * 两者判定标准不同（opencode / astudio / modelscope 在那边是 false，在这边是 true），
 * 混用会误伤真实渠道。
 *
 * @returns {{known: Map<string, string>} | null} 读不到 state.json 或结果异常少时返回 null，
 *   调用方据此**完全跳过**准入判定 —— 宁可退回旧行为，也不能因为一次读取失败
 *   把所有渠道都判成"不存在"。
 */
const PROVIDER_REGISTRY_MIN = 3;

/**
 * 有**启用**账号的供应商集合 —— 本插件该监控的范围。
 *
 * ── 口径：enabled === true ──
 * Jet Hub 里 `enabled: false` 就等于「这条登录不可用」，不是"用户暂时停用但还能用"。
 * 实测 6 个停用账号的渠道报错全是登录类：
 *   AutoClaw  = 未找到 AutoClaw 凭据：请先完成登录
 *   超级麦吉   = 账号未登录或缺少 api_key
 *   MonkeyCode= 还没有可用的 API Key
 *   OpenCode  = 没有可用通道
 *   Qoder     = 未配置凭据，请先登录
 *   ZCode     = 额度已用尽或没有可用权益
 * 把这些渠道展示出来 = 把一堆必然失败的模型挂在那里，纯浪费采样。
 *
 * 所以只认 enabled === true，和 `readCreditedProviders()` 的启用账号统计一致。
 *
 * ── 为什么不认"有账号"就放行 ──
 * 上一版写的是"有账号（含停用）就算"——那是错的假设。用户原话：
 * "只监控当前我登录的账号的供应商"，停用/失效的账号不是"登录着的"。
 *
 * ── 读不到时返回 null ──
 * 调用方据此不做过滤。宁可多显示，也不要因为一次读文件失败就清空列表。
 */
function readAccountProviders() {
  const state = readJsonSafe(path.join(jetHubDir(), 'state.json'));
  if (!state || typeof state !== 'object') return null;
  const accounts = Array.isArray(state.accounts) ? state.accounts : [];
  if (!accounts.length) return null;          // 没有账号 = 读不到，不做判断
  const set = new Set();
  for (const acc of accounts) {
    // ⚠️ 只认 enabled === true：false 在 Jet Hub 里是"凭据失效/未登录"
    if (acc?.enabled !== true) continue;
    const p = acc.provider;
    if (typeof p === 'string' && p) set.add(p);
  }
  // 全部停用 → 没有任何"登录着的"渠道，返回空集合（不是 null）
  // 空集合让调用方把所有模型过滤掉（面板清空）；这符合"只监控我登录的"。
  return set;
}


/**
 * 从模型表里筛掉「没有账号的供应商」的模型。
 *
 * 用于 /samples 返回：面板只该看到当前登录账号的供应商的数据。
 *
 * ⚠️ 读不到 accounts 时**原样返回**（不过滤）。宁可多显示一些历史残留，
 * 也不能因为一次读文件失败就把整个面板清空。
 *
 * ⚠️ 虚拟渠道（aggregate / jet-hub-auto）一并剔除：它们不是真实供应商。
 */
function filterModelsByAccount(models) {
  if (!models || typeof models !== 'object') return models ?? {};
  const accountProvs = readAccountProviders();
  if (!accountProvs) return models;             // 读不到 → 不过滤
  const out = {};
  for (const [model, rec] of Object.entries(models)) {
    const p = model.split('/')[0];
    if (!accountProvs.has(p)) continue;
    if (VIRTUAL_PROVIDERS.has(p)) continue;
    out[model] = rec;
  }
  return out;
}

/**
 * 清理「未被监控渠道」的历史残留（models / failStreak）。
 *
 * 采样只跑 enabled === true 的账号渠道，但 samples.json 是长期累积的：
 * 账号停用或删除后，该渠道的历史样本仍留在文件里。/samples 已经按启用账号
 * 过滤了展示，但内存和磁盘还带着这些数据 —— 每次 saveSamples 都会原样
 * 写回，文件越来越胖，重启后还会被重新加载。
 *
 * 在启动和每轮采样后调用，把不属于当前监控范围（无启用账号 / 虚拟渠道）
 * 的条目从内存与磁盘一并删掉。
 *
 * ⚠️ 读不到账号状态（返回 null）时**不动**：宁可多留一些历史残留，
 * 也不能因为一次读文件失败就把全部数据清空。
 * ⚠️ 不动 autoDisabled：那是「我们自己关过哪些」的凭据，渠道恢复后还要靠它
 * 自动开回。
 *
 * @returns {{models:number, failStreak:number}} 删除条数
 */
function pruneUnmonitored(data) {
  const removed = { models: 0, failStreak: 0 };
  const accountProvs = readAccountProviders();
  if (!accountProvs || !data || typeof data !== 'object') return removed;
  const keep = model => {
    const p = String(model).split('/')[0];
    return accountProvs.has(p) && !VIRTUAL_PROVIDERS.has(p);
  };
  for (const m of Object.keys(data.models ?? {})) {
    if (keep(m)) continue;
    delete data.models[m];
    removed.models++;
  }
  for (const m of Object.keys(data.failStreak ?? {})) {
    if (keep(m)) continue;
    delete data.failStreak[m];
    removed.failStreak++;
  }
  return removed;
}

function readProviderRegistry() {  const state = readJsonSafe(path.join(jetHubDir(), 'state.json'));
  if (!state || typeof state !== 'object') return null;   // 读不到 → 不判定
  const balance = readJsonSafe(path.join(jetHubDir(), 'cache', 'balance-readings.json'));
  const known = new Map();                                 // provider -> 判定依据（仅用于日志/排查）
  const mark = (p, why) => {
    if (typeof p !== 'string' || !p) return;
    if (!known.has(p)) known.set(p, why);
  };

  for (const acc of state.accounts ?? []) {
    mark(acc?.provider, acc?.enabled === true ? '账号(启用)' : '账号(停用)');
  }
  for (const key of Object.keys(balance?.readings ?? {})) mark(String(key).split(':')[0], '余额缓存');
  for (const p of state.providerOrder ?? []) mark(p, 'providerOrder');
  for (const p of Object.keys(state.providerClosed ?? {})) mark(p, 'providerClosed');
  for (const p of Object.keys(state.disabledModels ?? {})) mark(p, 'disabledModels');

  // 结果异常少说明这份 state.json 不完整（正在被写、或结构变了）。
  // 此时返回 null，让调用方放弃判定，而不是把 88 个真渠道也当成野渠道。
  if (known.size < PROVIDER_REGISTRY_MIN) return null;
  return { known };
}

/**
 * 读积分，缓存不完整时主动向 Jet Hub 查询补齐。
 *
 * 规则：
 *  - 缓存里有正数 → 直接用（大多数情况，零开销）
 *  - 缓存缺失或为 0 → 调 RPC `credits.balances` 实时拉一次
 *
 * 为什么要补：缓存只在 Jet Hub 自己刷新时才更新，可能过期几小时甚至几天。
 * 实测 `trae` 缓存记 0，实时查询是 2870 —— 只信缓存会误报"余额耗尽"。
 *
 * 失败时静默降级为缓存结果，不影响面板可用性。
 */
async function readCreditsLive(providersToRefresh = null) {
  const cached = readCreditedProviders();
  const need = cached.detail.filter(d =>
    (providersToRefresh ? providersToRefresh.includes(d.provider) : true)
    && (!d.fromCache || d.credits === 0));

  if (!need.length) return cached;

  const fresh = new Map();
  // 串行小并发，避免把 Jet Hub 打满
  const queue = [...need];
  const worker = async () => {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const v = await jetHubRpc('credits.balances', { provider: item.provider, refresh: true });
      if (v.__error) continue;          // 查不到就沿用缓存
      const arr = v.accounts || [];
      if (!arr.length) continue;
      let total = 0;
      let unit = null;
      for (const a of arr) {
        const b = a.balance;
        if (!b) continue;
        total += Number(b.total ?? 0);
        if (!unit) {
          const pk = (b.packages ?? []).find(x => Number(x.remaining ?? 0) > 0) ?? (b.packages ?? [])[0];
          if (pk?.unit) unit = pk.unit;
        }
      }
      fresh.set(item.provider, { total, unit });
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  if (!fresh.size) return cached;

  // 合并：用实时值覆盖缓存值
  const merged = cached.detail.map(d => {
    const f = fresh.get(d.provider);
    if (!f) return d;
    return {
      ...d,
      credits: f.total,
      unit: f.unit ?? d.unit,
      fromCache: false,
      live: true,
    };
  });
  const mergedProvs = new Set(merged.filter(d => d.included || d.credits > 0 || d.accounts > 0)
    .map(d => d.provider));
  return { providers: mergedProvs, detail: merged };
}

function readKey() {
  try {
    return fs.readFileSync(KEY_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 结果落盘目录：跟随 profile，避免与其它 profile 混淆。
 *
 * ⚠️ 插件进程里 `DSH_PROFILE_DIR` 未必注入（实测未生效），因此回退到
 * `~/.dsh/model-monitor`。路径解析一次后固定，避免不同调用点算出不同目录。
 */
let RESOLVED_DIR = null;
function dataDir() {
  if (RESOLVED_DIR) return RESOLVED_DIR;
  const base = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh');
  RESOLVED_DIR = path.join(base, 'model-monitor');
  return RESOLVED_DIR;
}

function dataFile() {
  return path.join(dataDir(), 'samples.json');
}

function settingsFile() {
  return path.join(dataDir(), 'settings.json');
}

/**
 * 读取运行时设置（面板里切换的频率/范围）。
 * 文件不存在或损坏时回退到插件配置的初始值。
 */
function loadSettings(defaults) {
  try {
    const raw = fs.readFileSync(settingsFile(), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') {
      return {
        frequencyMinutes: Number.isFinite(j.frequencyMinutes) ? j.frequencyMinutes : defaults.frequencyMinutes,
        scanScope: j.scanScope === 'quick' || j.scanScope === 'full' ? j.scanScope : defaults.scanScope,
        // 采样后自动关闭连续失败的模型；成功后自动开启
        autoDisable: typeof j.autoDisable === 'boolean' ? j.autoDisable : defaults.autoDisable,
        // 干跑：只算出"本来会关哪些"，不发写 RPC。
        // 老配置文件里没有这个键 → 回落到默认值（默认关，保持既有行为不变）。
        autoDisableDryRun: typeof j.autoDisableDryRun === 'boolean'
          ? j.autoDisableDryRun : defaults.autoDisableDryRun,
      };
    }
  } catch { /* 首次运行 */ }
  return { ...defaults };
}

function saveSettings(settings) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (e) {
    console.error('[model-monitor] 保存设置失败:', e.message);
  }
}

function loadSamples() {
  try {
    const raw = fs.readFileSync(dataFile(), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j === 'object' && j.models) return j;
  } catch { /* 首次运行 */ }
  return { models: {}, meta: null };
}

function saveSamples(data) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const tmp = dataFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, dataFile());
  } catch (e) {
    console.error('[model-monitor] 保存失败:', e.message);
  }
}

function appendSample(data, model, sample) {
  const rec = data.models[model] ?? { samples: [], lastAt: 0 };
  rec.samples = [...(rec.samples || []), sample].slice(-MAX_SAMPLES);
  rec.lastAt = Date.now();
  data.models[model] = rec;
}

export function apply(ctx, config) {
  const c = config ?? {};
  const port = Number(c.port ?? 8792);
  const gateway = String(c.gateway ?? 'http://127.0.0.1:8326').replace(/\/+$/, '');
  const timeoutMs = Number(c.timeoutSeconds ?? 120) * 1000;
  const concurrency = Math.max(1, Number(c.concurrency ?? 4));
  const onlyWithCredits = c.onlyWithCredits !== false;

  // 运行时设置：可在面板里切换，写回 settings.json，重启后沿用
  let settings = loadSettings({
    frequencyMinutes: Number(c.frequencyMinutes ?? 0),
    scanScope: c.scanScope === 'quick' ? 'quick' : 'full',
    autoDisable: c.autoDisable !== false,
    // 干跑默认**关**：保持既有行为不变。用户主动打开才进入"只看不改"。
    autoDisableDryRun: c.autoDisableDryRun === true,
  });
  // 1 分钟档强制快速范围，否则一轮跑不完
  const normalize = s => {
    const chose = FREQUENCY_CHOICES.find(x => x.minutes === s.frequencyMinutes);
    if (chose?.quickOnly) return { ...s, scanScope: 'quick' };
    return s;
  };
  settings = normalize(settings);

  const intervalMsOf = s => Math.max(0, s.frequencyMinutes) * 60_000;

  let data = loadSamples();
  // 启动即清一次历史残留：只保留当前启用账号渠道（见 pruneUnmonitored）
  {
    const pruned = pruneUnmonitored(data);
    if (pruned.models || pruned.failStreak) {
      ctx.logger?.info?.(
        `[model-monitor] 清理未监控渠道的历史数据：models ${pruned.models} 条，failStreak ${pruned.failStreak} 条`,
      );
      saveSamples(data);
    }
  }
  let running = false;
  let stopRequested = false;
  let nextRunAt = 0;
  let timer = null;
  let lastRunFinishedAt = 0;
  let creditSnapshot = [];
  /**
   * /samples 的积分缓冲：{ at, detail }
   *
   * ⚠️ `at` 是「**这份结果什么时候取到的**」，不是「什么时候开始请求的」。
   *
   * ⚠️⚠️ 初值取**本地余额缓存文件**（`readCreditedProviders()` 只读文件、
   * 不发任何请求，耗时可忽略）而不是 `null` —— 否则首次请求会返回空积分，
   * 面板上「积分」列整列显示「未读到该渠道的积分信息」。
   */
  let creditsCache = { at: Date.now(), detail: readCreditedProviders().detail };

  /**
   * 后台刷新积分缓存（**不阻塞**任何请求）。
   *
   * ## 并发保护
   *
   * 面板每 10 秒轮询一次 `/samples`，缓冲一过期就可能连着触发多次。
   * 没有这把锁就会并发打 Jet Hub 的 `credits.balances` RPC。
   */
  let creditsRefresh = null;
  function refreshCreditsInBackground() {
    if (creditsRefresh !== null) return creditsRefresh;
    creditsRefresh = readCreditsLive()
      .then(({ detail }) => {
        creditsCache = { at: Date.now(), detail };
      })
      .catch(error => {
        // 失败**保留旧值**：面板继续显示上次读到的余额，不清空也不报错。
        ctx.logger?.warn?.(`[model-monitor] 后台刷新积分失败：${error?.message ?? error}`);
      })
      .finally(() => {
        creditsRefresh = null;
      });
    return creditsRefresh;
  }

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
  };

  function probeOne(model) {
    return new Promise(resolve => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      const t0 = Date.now();
      let ttft = null, contentTtft = null, contentLen = 0, reasonLen = 0, err = null;
      (async () => {
        try {
          const res = await fetch(`${gateway}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${readKey()}`,
            },
            body: JSON.stringify({
              model, stream: true, stream_options: { include_usage: true },
              max_tokens: 160,
              messages: [{ role: 'user', content: '请用中文写一段约 80 字的说明，介绍什么是事件循环。' }],
            }),
            signal: ac.signal,
          });
          if (!res.ok) {
            const body = await res.text();
            const raw = body ? `HTTP ${res.status}: ${body}` : `HTTP ${res.status}`;
            err = classifyRateLimit(raw) || `HTTP ${res.status}`;
          } else if (res.body) {
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const now = Date.now() - t0;
              if (ttft === null) ttft = now;
              buf += dec.decode(value, { stream: true });
              let i;
              while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line.startsWith('data:')) continue;
                const p = line.slice(5).trim();
                if (p === '[DONE]') continue;
                try {
                  const j = JSON.parse(p);
                  if (j.error) {
                    const m = String(j.error.message || '');
                    const code = String(j.error.code ?? '');
                    const status = j.error.status;
                    const raw = `${code} ${status ?? ''} ${m.slice(0, RATE_LIMIT_ERR_TAIL)}`;
                    err = classifyRateLimit(raw)
                      || (/50[234]/.test(m) ? '上游故障'
                        : /不可用|不可见|不支持|套餐不包含|no-authority|no valid authorization/.test(m) ? '无权限'
                          : m.slice(0, RATE_LIMIT_ERR_TAIL).replace(/\s+/g, ' '));
                    continue;
                  }
                  const d = j.choices?.[0]?.delta || {};
                  if (d.content) {
                    if (contentTtft === null) contentTtft = Date.now() - t0;
                    contentLen += d.content.length;
                  }
                  if (d.reasoning_content) reasonLen += d.reasoning_content.length;
                } catch { /* 半包 */ }
              }
            }
          }
        } catch (e) {
          err = e?.name === 'AbortError' ? '超时'
            : classifyRateLimit(e?.message)
              || String(e?.message || e).slice(0, RATE_LIMIT_ERR_TAIL).replace(/\s+/g, ' ');
        } finally {
          clearTimeout(t);
        }
        resolve({
          at: Date.now(), ok: !err, err,
          ttft, contentTtft, e2e: Date.now() - t0, contentLen, reasonLen,
        });
      })();
    });
  }

  async function listModels() {
    const res = await fetch(`${gateway}/v1/models`, {
      headers: { authorization: `Bearer ${readKey()}` },
    });
    if (!res.ok) throw new Error(`/v1/models HTTP ${res.status}`);
    const j = await res.json();
    let ids = (j.data ?? []).map(m => m.id).filter(id => !SKIP_RE.test(id));

    /**
     * 只保留**有账号的供应商**的模型。
     *
     * 用户的要求：「我只要当前我登录的账号的供应商的模型的监控数据，其他不要」。
     *
     * 放在最前面做（而不是等采样完再过滤），因为：
     *   · 不测 = 不浪费额度和时间（删了账号的渠道本来也测不通）；
     *   · 不测 = 不会污染 failStreak / disabledModels（历史残留就是这么来的）。
     *
     * ⚠️ 虚拟渠道（aggregate / jet-hub-auto）在这里一并排除：它们不是真实
     * 供应商，转发出去的成功率是别人的。
     *
     * ⚠️ 读不到 accounts 时**不过滤**（宁可多显示，也不要因为一次读文件失败
     * 就把整个列表清空）。
     */
    {
      const accountProvs = readAccountProviders();
      if (accountProvs) {
        const before = ids.length;
        ids = ids.filter(id => {
          const p = id.split('/')[0];
          return accountProvs.has(p) && !VIRTUAL_PROVIDERS.has(p);
        });
        if (ids.length !== before) {
          ctx.logger?.info?.(
            `[model-monitor] 仅监控有账号的供应商：${accountProvs.size} 个渠道，`
            + `保留 ${ids.length} 个模型（排除 ${before - ids.length} 个无账号渠道的模型）`,
          );
        }
      }
    }

    // 只采样真实渠道：aggregate / jet-hub-auto 都是 Jet Hub 的**路由别名**，
    // 不是真实供应商，网关会把它们当成模型吐出来，于是被当成普通渠道跑了一轮，
    // 面板上就多出「聚合 · 跨渠道」「Jet Hub 自动」两条。
    //
    // 为什么 aggregate 也是别名（证据）：
    //   · 它下面 32 个模型名，全部重复出现在真实渠道里（glm-5-3、kimi-k3…），
    //     自己没有任何独有模型；
    //   · 失败信息是「当前没有任何可用候选（渠道被关闭、模型被关、所有账号
    //     不可用）」，说明它是在**替真实渠道做转发**，可用与否取决于别人；
    //   · 没有积分、没有账号，`credits` 与 `accounts` 里都查不到它。
    // 所以它测出来的延迟和成功率都是间接结果，混在渠道列表里会误导
    // —— 用户要判断"该用哪家"，看的是真实渠道。
    {
      const before = ids.length;
      ids = ids.filter(id => !VIRTUAL_PROVIDERS.has(id.split('/')[0]));
      if (ids.length !== before) {
        ctx.logger?.info?.(`[model-monitor] 跳过 ${before - ids.length} 个虚拟渠道模型（aggregate / jet-hub-auto）`);
      }
    }

    // 只保留有积分的渠道
    if (onlyWithCredits) {
      // 采样时用实时积分：缓存为 0 的渠道可能其实还有余额，
      // 若只信缓存会把能用的渠道整条排除掉。
      const { providers, detail } = await readCreditsLive();
      if (providers.size > 0) {
        const before = ids.length;
        ids = ids.filter(id => providers.has(id.split('/')[0]));
        const excluded = before - ids.length;
        ctx.logger?.info?.(
          `[model-monitor] 仅测有积分渠道：${providers.size} 个渠道、${ids.length} 个模型`
          + `（跳过 ${excluded} 个无额度模型）`,
        );
        creditSnapshot = detail;
      } else {
        ctx.logger?.warn?.('[model-monitor] 未读到余额/账号信息，回退为全量采样');
        creditSnapshot = [];
      }
    } else {
      creditSnapshot = [];
    }

    // 方案 A：被 Jet Hub 禁用的模型**必须**保留在采样清单里，且不受积分过滤。
    //
    // ⚠️ 关键前提（已实测）：模型一旦被禁用，就从网关 /v1/models 消失。
    // 若不把它补进清单，采样永远测不到它 → 永远不知道它"恢复了" →
    // 「自动开回」死循环无法触发。所以这里把 disabledModels 里的 id 补回来，
    // 每轮都继续探测；一旦成功，autoDisablePass 立即自动开回。
    //
    // ⚠️⚠️ 但必须**同时**满足两个条件：
    //
    //   1. 该 provider 有账号
    //      用户删掉账号后，disabledModels 里会留下一批历史禁用记录（如 doubao
    //      的 20 条）。不校验就补回，这些僵尸模型会被每轮重新采样、每轮失败，
    //      还占着面板位置 —— 用户看到"删了账号为什么还有豆包"就是这么来的。
    //
    //   2. 该模型**确实在网关里**
    //      补回的前提是"模型曾存在、只是被禁用了所以看不见了"。实测当前
    //      693 个补回项里只有 1 个真在网关里（网关总共才 137 个模型），
    //      其余全是历史垃圾 —— 补回它们纯属白跑，每轮几百次无效请求。
    //      所以以网关的模型列表为准：不在列表里的直接跳过。
    {
      const accountProvs = readAccountProviders();
      const state = readJsonSafe(path.join(jetHubDir(), 'state.json'));
      const dm = state?.disabledModels ?? {};
      // 网关当前提供的模型 id 集合（补回的权威依据）
      const gwIds = new Set(ids);
      const disabledIds = [];
      let skippedNotInGateway = 0;
      for (const [provider, models] of Object.entries(dm)) {
        if (!models || typeof models !== 'object') continue;
        if (VIRTUAL_PROVIDERS.has(provider)) continue;   // 虚拟渠道不探活
        // 没有账号的渠道不补回：账号都没了，探活毫无意义
        if (accountProvs && !accountProvs.has(provider)) continue;
        for (const [mid, val] of Object.entries(models)) {
          if (val !== true) continue;
          // 兼容带/不带 provider 前缀的脏键
          const full = mid.includes('/') ? mid : `${provider}/${mid}`;
          if (SKIP_RE.test(full)) continue;
          // 不在网关里 = 这个模型压根不存在（或早已改名），补回也没用
          if (!gwIds.has(full)) { skippedNotInGateway++; continue; }
          disabledIds.push(full);
        }
      }
      if (skippedNotInGateway) {
        ctx.logger?.info?.(
          `[model-monitor] 跳过 ${skippedNotInGateway} 个历史禁用记录（模型已不在网关里）`,
        );
      }
      if (disabledIds.length) {
        const seen = new Set(ids);
        const toAdd = disabledIds.filter(full => !seen.has(full));
        ids = ids.concat(toAdd);
        ctx.logger?.info?.(
          `[model-monitor] 采样清单补入 ${disabledIds.length} 个已禁用模型（自动开回探活，不受积分过滤）`,
        );
      }
    }

    /**
     * 「快速」范围：每个渠道只留 1 个模型。
     *
     * 选哪个：优先用**历史最快**的那个（上一轮 e2e 最小），没有历史就用
     * 网关返回的第一个。这样 1 分钟档也能稳定跑完（约 7 秒）。
     *
     * ⚠️ 但**已禁用的模型必须单独保留**：它们是"自动开回探活"对象，
     * 每渠道只选 1 个时可能选到未禁用的可用模型，禁用的就被挤掉，
     * 探活失效、永远无法自动开回。所以 disabled 的直接进结果，其余正常选。
     */
    if (settings.scanScope === 'quick') {
      const disabledSet = new Set();
      for (const id of ids) {
        const [prov, ...rest] = id.split('/');
        const mid = rest.join('/');
        const dm = readDisabledMap();
        const ds = dm.get(prov) ?? new Set();
        if (ds.has(mid) || ds.has(id)) disabledSet.add(id);
      }

      const byProv = new Map();
      for (const id of ids) {
        if (disabledSet.has(id)) continue;   // 禁用的单独加入，不参与普通选择
        const prov = id.split('/')[0];
        const prev = data.models[id]?.samples ?? [];
        const lastOk = [...prev].reverse().find(s => s.ok);
        const cost = lastOk?.e2e ?? Number.MAX_SAFE_INTEGER;
        const cur = byProv.get(prov);
        if (!cur || cost < cur.cost) byProv.set(prov, { id, cost });
      }
      const picked = new Set([...byProv.values()].map(v => v.id));
      for (const d of disabledSet) picked.add(d);  // 探活对象全部保留
      ctx.logger?.info?.(
        `[model-monitor] 快速范围：${byProv.size} 个渠道 × 1 个模型 + ${disabledSet.size} 个禁用探活 = ${picked.size} 个`,
      );
      return [...picked];
    }

    return ids;
  }

  /**
   * 采样后清理：连续失败 → 关掉 Jet Hub 模型；恢复成功 → 开回。
   *
   * 规则（用户确认）：连续 3 轮失败才关；成功 1 次立即开回。
   * 只处理**本轮实际测过**的模型，避免误关没测的。
   *
   * 状态记录在 data.failStreak（model -> 连续失败轮数），随 samples.json 持久化。
   */
  const FAIL_STREAK_THRESHOLD = 3;

  /**
   * 读 Jet Hub 当前的禁用模型清单。
   * 结构：state.json 的 disabledModels = { provider: { modelId: true } }。
   * 历史上有过带 provider 前缀的脏键（如 trae/DeepSeek-V4-Flash），判断时兼容两种。
   */
  function readDisabledMap() {
    const state = readJsonSafe(path.join(jetHubDir(), 'state.json'));
    const dm = state?.disabledModels;
    if (!dm || typeof dm !== 'object') return new Map();
    const map = new Map();
    for (const [provider, models] of Object.entries(dm)) {
      if (!models || typeof models !== 'object') continue;
      const disabled = new Set();
      for (const [id, val] of Object.entries(models)) {
        // true 才禁用；兼容带/不带前缀两种 key
        if (val === true) disabled.add(id);
      }
      map.set(provider, disabled);
    }
    return map;
  }

  /**
   * 扫描 `disabledModels` 里的**重复脏键**，只报告不修改。
   *
   * 脏键长这样：`aggregate` 下同时存在 `glm-5-3` 和 `aggregate/glm-5-3`。
   * 带前缀的那份是旧版本按「`${provider}/${modelId}`」整串写进 key 造成的，
   * 去掉前缀后与无前缀键**完全重复**，属于冗余。
   *
   * ⚠️ 为什么只报告、不清理（重要）：
   *   实测 `model.setDisabledMany` 的 `disabled: false` 是**删键**语义，
   *   不是"把值改成 false"。对 `aggregate/glm-5-3` 发一次 false，
   *   会把 key 删掉 —— 而 Jet Hub 判断某模型是否禁用时按模型名匹配，
   *   删掉带前缀那份虽然看起来只是"去重"，但这条 RPC 同时会作用到同名模型，
   *   等于把用户明确要禁用的 aggregate 路由开回。
   *   用户诉求恰恰是"这 66 条聚合路由要选不到"，所以绝不能动。
   *   真正的去重需要 Jet Hub 提供"只删某个 key"的能力，等确认后再做。
   *
   * @returns {{total:number, providers:Array<{provider:string, keys:string[]}>}}
   */
  function reportVirtualDirtyKeys(disabledMap, ctx) {
    const report = { total: 0, providers: [] };
    for (const [provider, keys] of disabledMap) {
      const bare = new Set([...keys].filter(k => !k.includes('/')));
      // 只挑「带 provider/ 前缀、且去前缀后与已有无前缀键重复」的
      const dup = [...keys].filter(k => {
        if (!k.includes('/')) return false;
        const stripped = k.slice(k.lastIndexOf('/') + 1);
        return bare.has(stripped);
      });
      if (!dup.length) continue;
      report.total += dup.length;
      report.providers.push({ provider, keys: dup.slice(0, 20) });
    }
    if (report.total) {
      const virtual = report.providers.filter(x => VIRTUAL_PROVIDERS.has(x.provider));
      ctx.logger?.info?.(
        `[model-monitor] 发现 ${report.total} 条重复脏键（形如 "p/m" 与 "m" 并存），仅报告不修改`
        + (virtual.length ? `；其中虚拟渠道 ${virtual.length} 个（${virtual.map(x => x.provider).join(' / ')}）` : ''),
      );
    }
    return report;
  }

  async function autoDisablePass(models) {
    try {
      const touch = new Set(models);           // 本轮测过的模型
      const streak = data.failStreak ?? (data.failStreak = {});

      // 0) 当前禁用清单（避免重复发 RPC）
      const disabledMap = readDisabledMap();
      // 我们自己关过的模型：只对这些做「自动开回」，不碰用户手工禁用的
      const autoDisabled = new Set(data.autoDisabled ?? []);

      // 0.5) 只做一次：报告虚拟渠道的脏键，不写任何东西
      //
      // ⚠️ 这里**故意只读不写**。虚拟渠道（aggregate / jet-hub-auto）的禁用状态是
      // 用户明确要的效果 —— 他要这 66 条 aggregate 路由在聚合选项里选不到。
      // 所以既不能"开回"它们，也不能删掉它们的条目。
      // 剩下唯一值得处理的是**键名重复**：`glm-5-3` 与 `aggregate/glm-5-3` 同时存在
      // （14 条带前缀的，去掉前缀后 100% 与无前缀键重复）。
      // 但 `model.setDisabledMany` 没有"只删一个键"的语义：实测 `disabled: false`
      // 是**删键**而不是写 false，所以对脏键发这个 RPC 会把同名的正常键一起抹掉，
      // 等于把用户想禁用的模型开回 —— 与诉求直接冲突。因此只报告，交给用户决定。
      if (!data.meta?.virtualCleanupAt) {
        const dirty = reportVirtualDirtyKeys(disabledMap, ctx);
        data.meta ||= {};
        data.meta.virtualCleanupAt = Date.now();
        data.meta.virtualDirtyKeys = dirty;
        saveSamples(data);
      }

      // 1) 更新连续失败计数：本轮最后一条样本决定成败
      for (const model of models) {
        const rec = data.models[model];
        const last = rec?.samples?.[rec.samples.length - 1];
        if (!last) continue;                   // 无样本，跳过
        if (last.ok) {
          if (streak[model] !== undefined) delete streak[model];  // 成功清零
        } else {
          streak[model] = (streak[model] ?? 0) + 1;
        }
      }
      saveSamples(data);

      // 2) 分组：要关的（连续失败≥3 且当前未禁用）/ 要开的（本轮成功且当前已禁用）
      //
      // 准入判定：只有 Jet Hub **认得**的渠道才发禁用 RPC。
      // 认不得的（88 个上游命名空间）直接跳过，并把它们的计数从 failStreak 里删掉
      // —— 留着只会下轮再赌一次、再失败一次。详见 readProviderRegistry()。
      const registry = readProviderRegistry();
      // ⚠️ 清理 failStreak 的前提是「禁用清单可信」。
      // registry 为 null 意味着 state.json 没读到，此时 disabledMap 也是空的：
      // 所有模型看上去都"没被禁用"，于是真正在探活中的条目会被当成残留删掉，
      // 自动开回的凭据随之丢失。所以读不到就一律不清理。
      const canClean = Boolean(registry);
      const toDisable = new Map();   // provider -> Set<modelId>
      const toEnable = new Map();
      const skipped = new Set();     // 被跳过的"不存在渠道"
      const stale = [];              // 需要从 failStreak 里删掉的历史残留

      for (const [model, count] of Object.entries(streak)) {
        if (!touch.has(model)) {
          // 本轮没测：只有**证据确凿**才清理，避免把真实渠道的历史计数误删。
          // 判定为"确凿"的两种情况：
          //   a) 渠道 Jet Hub 都不认得（禁用永远会失败，留着只会下轮再赌一次）；
          //   b) 这个模型连历史样本都没有了（探不到、也不会被开回验证）。
          // 其余一律保留 —— 阈值上的条目就是「自动开回」的凭据，删了就再也开不回来。
          if (!canClean) continue;
          const prov0 = model.split('/')[0];
          const mid0 = model.slice(prov0.length + 1);
          const ds0 = disabledMap.get(prov0) ?? new Set();
          if (ds0.has(mid0) || ds0.has(`${prov0}/${mid0}`)) continue;   // 仍在禁用，保留
          if (!registry.known.has(prov0) || !data.models[model]) stale.push(model);
          continue;
        }
        const prov = model.split('/')[0];
        if (VIRTUAL_PROVIDERS.has(prov)) continue;   // 虚拟渠道不参与开关
        const modelId = model.slice(prov.length + 1);
        if (count >= FAIL_STREAK_THRESHOLD) {
          // 已禁用的不重复关；带前缀脏键也算已禁用
          const disabledSet = disabledMap.get(prov) ?? new Set();
          const alreadyDisabled = disabledSet.has(modelId) || disabledSet.has(`${prov}/${modelId}`);
          if (alreadyDisabled) continue;
          // 渠道 Jet Hub 都不认得 → 禁用没有意义，放弃并清掉计数
          if (registry && !registry.known.has(prov)) {
            skipped.add(prov);
            stale.push(model);
            continue;
          }          if (!toDisable.has(prov)) toDisable.set(prov, new Set());
          toDisable.get(prov).add(modelId);
        }
      }
      for (const model of models) {
        const rec = data.models[model];
        const last = rec?.samples?.[rec.samples.length - 1];
        if (!last?.ok) continue;               // 本轮成功才会考虑开回
        const prov = model.split('/')[0];
        if (VIRTUAL_PROVIDERS.has(prov)) continue;   // 虚拟渠道不参与开关
        const modelId = model.slice(prov.length + 1);
        // 只开回**当前已禁用**的模型；从未禁用的发开启 RPC 是多余写入
        const disabledSet = disabledMap.get(prov) ?? new Set();
        const currentlyDisabled = disabledSet.has(modelId) || disabledSet.has(`${prov}/${modelId}`);
        // ⚠️ 只开回**我们自己关的**：用户手工禁用的模型必须保持禁用，
        //    否则本插件会覆盖用户意图。autoDisabled 记录我们关过哪些。
        const weDisabled = autoDisabled.has(model);
        if (currentlyDisabled && weDisabled) {
          if (!toEnable.has(prov)) toEnable.set(prov, new Set());
          toEnable.get(prov).add(modelId);
        }
      }

      // 2.5) 落地 failStreak 清理（问题 3：只增不清）
      //
      // 为什么可以安全删：这些条目要么本身就没有渠道（禁用不可能成功），
      // 要么已经不在采样清单、也不在禁用清单里 —— 留着它们永远不会再被"验证"，
      // 只会让 failStreak 无限膨胀。真正在探活中的（已禁用）条目一律保留。
      if (stale.length) {
        for (const model of stale) delete streak[model];
        ctx.logger?.info?.(
          `[model-monitor] failStreak 清理 ${stale.length} 条（不属于已知渠道 / 已不在采样与禁用清单）`,
        );
      }

      // 3) 执行：先关后开。Jet Hub 会自行去重，重复写无害。
      let disabled = 0, enabled = 0, failed = 0;
      // 明细：只记「真的改成功了」的模型，且带上失败原因。
      //
      // 为什么光有数量不够：面板上写「关 3」用户没法判断该不该在意 ——
      // 是主力渠道被误关了？还是几个早就不用的备用模型？点进去看不到
      // 就只能去翻 Jet Hub 面板。这里把 provider/modelId 和连败轮数一起
      // 存下来，面板才能给出「哪个渠道的哪个模型、因为连续失败几轮」。
      //
      // 条数上限 200：一轮最多关几十个，200 足够覆盖，又不至于让
      // samples.json 因为历史轮次的明细无限膨胀。
      const DETAIL_CAP = 200;
      const disabledDetail = [];   // [{ provider, model, streak }]
      const enabledDetail = [];    // [{ provider, model }]
      const failedDetail = [];     // [{ provider, model, err }]

      /**
       * 干跑：只算出"本来会关哪些"，一个写 RPC 都不发。
       *
       * ── 为什么这个开关非有不可 ──
       * 自动禁用会真实修改 Jet Hub 的 disabledModels。用户没法先"试试看"——
       * 要么开着（可能误关主力模型），要么关着（功能白做）。干跑让用户先
       * 看一轮结果再决定，这是"敢用"的前提。
       *
       * ── 为什么只对「关闭」干跑，「恢复」照常执行 ──
       * 恢复是把我们自己关掉的模型**开回**，方向上是"减小影响"，
       * 不做反而危险：用户关掉干跑前可能已经关了一批，恢复被拦住就会
       * 一直关着。所以 dryRun 只拦写"禁用"的那一侧。
       *
       * 返回的 wouldDisable 与 model.setDisabledMany 的入参同构
       * （[{provider, modelIds}]），前端可以直接回放。
       */
      const dryRun = settings.autoDisableDryRun === true;
      const wouldDisable = [];
      if (dryRun) {
        for (const [prov, ids] of toDisable) {
          wouldDisable.push({ provider: prov, modelIds: [...ids] });
        }
        // 干跑时把"本来会关"的也记进明细，让面板能列出具体模型，
        // 但**不**写进 autoDisabled —— 那个集合代表"我们真的关过"，干跑没关过。
        for (const [prov, ids] of toDisable) {
          for (const mid of ids) {
            disabledDetail.push({
              provider: prov, model: mid,
              streak: streak[`${prov}/${mid}`] ?? null,
            });
          }
        }
      }

      for (const [prov, ids] of toDisable) {
        // 干跑：不发写 RPC。计数与明细已在上面单独处理。
        if (dryRun) break;
        const r = await jetHubRpc('model.setDisabledMany', {
          provider: prov, modelIds: [...ids], disabled: true,
        });
        if (r.__error) {
          failed++;
          const err = String(JSON.stringify(r.__error) || '').slice(0, 120);
          for (const mid of ids) failedDetail.push({ provider: prov, model: mid, err });
          ctx.logger?.warn?.(`[model-monitor] 关闭失败 ${prov}: ${err.slice(0, 100)}`);
        } else {
          disabled += ids.size;
          // 记入我们关过的清单，供后续自动开回
          for (const mid of ids) {
            autoDisabled.add(`${prov}/${mid}`);
            disabledDetail.push({
              provider: prov, model: mid,
              // 连败轮数：面板上用来解释「为什么关它」
              streak: streak[`${prov}/${mid}`] ?? null,
            });
          }
        }
      }
      for (const [prov, ids] of toEnable) {
        const r = await jetHubRpc('model.setDisabledMany', {
          provider: prov, modelIds: [...ids], disabled: false,
        });
        if (r.__error) {
          failed++;
          const err = String(JSON.stringify(r.__error) || '').slice(0, 120);
          for (const mid of ids) failedDetail.push({ provider: prov, model: mid, err });
          ctx.logger?.warn?.(`[model-monitor] 开启失败 ${prov}: ${err.slice(0, 100)}`);
        } else {
          enabled += ids.size;
          // 开回后从我们的记录里移除
          for (const mid of ids) {
            autoDisabled.delete(`${prov}/${mid}`);
            enabledDetail.push({ provider: prov, model: mid });
          }
        }
      }
      // 持久化 autoDisabled（只保留真实存在的记录）
      data.autoDisabled = [...autoDisabled];

      if (disabled || enabled || failed || skipped.size || stale.length) {
        ctx.logger?.info?.(
          `[model-monitor] 自动清理：关闭 ${disabled} 个模型（连败≥${FAIL_STREAK_THRESHOLD}），开启 ${enabled} 个（已恢复），`
          + `失败 ${failed}，跳过 ${skipped.size} 个无账号渠道，清理 ${stale.length} 条过期计数`,
        );
      }
      // 记录到 meta 供面板展示
      //
      // `skipped` / `cleaned` 是这次修复新加的，用来说明"不是没有工作，而是主动放弃了"。
      // 没有它们的话，88 个渠道被跳过时面板上只会看到一片 0，像是不干活；
      // 而旧版本恰恰是这里每轮失败 88 —— 两个数字放在一起才解释得清。
      data.meta ||= {};
      data.meta.lastCleanup = {
        at: Date.now(),
        // 干跑时 disabled 恒为 0（一个 RPC 都没发），"本来会关多少"走 wouldDisable。
        // 这两个数必须分开：混在一起用户分不清"真的关了"还是"只是预告"。
        disabled,
        enabled,
        failed,
        skipped: skipped.size,
        cleaned: stale.length,
        threshold: FAIL_STREAK_THRESHOLD,
        // 渠道注册表读到结果没有：false 表示本轮没做准入判定（退回旧行为）
        registry: Boolean(registry),
        // 本轮是不是干跑。前端据此决定提示措辞（"已写入" vs "未写入"）。
        dryRun,
        // 干跑时"本来会关哪些"，与 model.setDisabledMany 入参同构
        wouldDisable: dryRun ? wouldDisable.slice(0, DETAIL_CAP) : [],
        // ── 明细（面板「关掉了哪些」提示的数据源）──
        //
        // 只保留**最近一轮**的明细，不累积历史：用户关心的是"刚刚这轮动了什么"，
        // 历史记录翻 Jet Hub 面板更权威。上限 DETAIL_CAP 防 samples.json 膨胀。
        disabledDetail: disabledDetail.slice(0, DETAIL_CAP),
        enabledDetail: enabledDetail.slice(0, DETAIL_CAP),
        failedDetail: failedDetail.slice(0, DETAIL_CAP),
      };
      saveSamples(data);
    } catch (e) {
      ctx.logger?.warn?.(`[model-monitor] 自动清理异常：${e.message}`);
    }
  }

  async function runRound(reason = 'timer') {
    if (running) return;
    running = true;
    stopRequested = false;
    const t0 = Date.now();
    try {
      const models = await listModels();
      ctx.logger?.info?.(`[model-monitor] 开始采样（${reason}）：${models.length} 个模型`);
      let idx = 0, done = 0;
      const worker = async () => {
        for (;;) {
          if (stopRequested) return;
          const i = idx++;
          if (i >= models.length) return;
          const model = models[i];
          const sample = await probeOne(model);
          appendSample(data, model, sample);
          done++;
          // 中途定期落盘：一轮几分钟，期间被打开的面板也能看到进度
          if (done % 10 === 0) saveSamples(data);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, models.length) }, worker));
      data.meta = { lastRunAt: Date.now(), ms: Date.now() - t0, count: models.length };
      // 每轮采样后也清一次：账号可能在运行期间被停用/删除
      const pruned = pruneUnmonitored(data);
      if (pruned.models || pruned.failStreak) {
        ctx.logger?.info?.(
          `[model-monitor] 清理未监控渠道的历史数据：models ${pruned.models} 条，failStreak ${pruned.failStreak} 条`,
        );
      }
      saveSamples(data);
      ctx.logger?.info?.(`[model-monitor] 采样完成：${models.length} 个模型，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

      // 采样结束后：维护连续失败计数，并按需自动禁用/启用 Jet Hub 模型
      // （在 saveSamples 之后跑，不影响采样结果本身）
      if (settings.autoDisable !== false) {
        await autoDisablePass(models);
      }
    } catch (e) {
      ctx.logger?.warn?.(`[model-monitor] 采样失败：${e.message}`);
    } finally {
      running = false;
      lastRunFinishedAt = Date.now();
    }
  }

  /**
   * 排下一轮。
   *
   * ⚠️ 不用 `setInterval`：固定周期触发的话，一旦某一轮跑得比周期久
   * （或刚好跨过触发点），`runRound` 会被 `running` 守卫挡掉，然后要再等
   * 整整一个周期才能重试 —— 实际间隔会变成 2 倍甚至更多，`lastRunAt` 长时间
   * 不更新。改成「本轮结束后 delay 再排下一轮」的链式调度，间隔才准确。
   */
  function scheduleNext(delayMs) {
    if (timer) clearTimeout(timer);
    const intervalMs = intervalMsOf(settings);
    if (intervalMs <= 0) { nextRunAt = 0; return; }
    nextRunAt = Date.now() + delayMs;
    timer = setTimeout(async () => {
      await runRound('timer');
      scheduleNext(intervalMsOf(settings));
    }, delayMs);
    if (timer.unref) timer.unref();
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const json = (code, body) => {
      res.writeHead(code, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }

    if (url.pathname === '/health') {
      return json(200, {
        ok: true, gateway,
        keyLoaded: readKey().length > 0,
        running,
        lastRunAt: data.meta?.lastRunAt ?? null,
        nextRunAt: nextRunAt || null,
        models: Object.keys(filterModelsByAccount(data.models)).length,
        onlyWithCredits,
        // 当前运行时设置（面板据此回显下拉框）
        settings,
        // 自动禁用干跑模式是否生效：前端靠这个字段确认后端支持该能力
        dryRunSupported: true,
        autoDisabled: (data.autoDisabled ?? []).length,
        choices: {
          frequency: FREQUENCY_CHOICES.map(x => ({ minutes: x.minutes, label: x.label, quickOnly: x.quickOnly })),
          scope: SCAN_SCOPES,
        },
        config: {
          timeoutSeconds: Number(c.timeoutSeconds ?? 120),
          concurrency,
        },
      });
    }

    // 运行时设置：读取 / 修改
    if (url.pathname === '/settings') {
      if (req.method === 'GET') {
        return json(200, {
          settings,
          choices: {
            frequency: FREQUENCY_CHOICES,
            scope: SCAN_SCOPES,
          },
        });
      }
      if (req.method === 'POST') {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const next = normalize({
            frequencyMinutes: Number.isFinite(body?.frequencyMinutes)
              ? Number(body.frequencyMinutes) : settings.frequencyMinutes,
            scanScope: body?.scanScope === 'quick' || body?.scanScope === 'full'
              ? body.scanScope : settings.scanScope,
            // 自动禁用开关：布尔才更新
            autoDisable: typeof body?.autoDisable === 'boolean'
              ? body.autoDisable : settings.autoDisable,
            // 干跑开关：布尔才更新。
            // ⚠️ 这个字段必须在响应里**原样回显** —— 前端靠它判断后端是否支持，
            // 拿不到就会明确提示"开关未生效"。静默丢弃等于让用户以为在干跑，
            // 实际每轮都在真改 Jet Hub 配置，那比没有这个功能更危险。
            autoDisableDryRun: typeof body?.autoDisableDryRun === 'boolean'
              ? body.autoDisableDryRun : settings.autoDisableDryRun,
          });
          settings = next;
          saveSettings(settings);
          // 立即按新周期重排：关闭则清掉定时器
          scheduleNext(intervalMsOf(settings));
          ctx.logger?.info?.(
            `[model-monitor] 设置已更新：频率=${settings.frequencyMinutes}分钟，范围=${settings.scanScope}，autoDisable=${settings.autoDisable}`,
          );
          return json(200, { ok: true, settings });
        } catch (e) {
          return json(400, { error: String(e.message || e) });
        }
      }
    }

    // 已有结果：客户端打开时读这个，无需重新采样
    if (url.pathname === '/samples') {
      /**
       * 积分**不阻塞**本响应。
       *
       * ## 为什么
       *
       * 实时查积分要走 Jet Hub 的 `credits.balances` RPC，每个渠道约 2 秒，
       * 4 个零余额渠道 ⇒ 一次 `/samples` 要等 9 秒多。面板打开、每次 10 秒轮询
       * 都得干等这一段，用户看到的就是「每次打开都要加载后台数据」。
       *
       * ## 怎么改的
       *
       *  - **先返回**：立刻用缓存里的积分作答（首次启动用本地余额缓存文件预填，
       *    面板不会先空一屏）；
       *  - **再刷新**：缓冲过期时**在后台**发起刷新，结果落到缓存里，
       *    下一次轮询自然带上新值。面板 10 秒一轮 ⇒ 最迟 10 秒后积分就更新。
       *
       * `?refresh=1`（面板的「刷新」按钮）语义保持：**只**要求这一次尽量用新值，
       * 但**不**再让整个响应等它 —— 等它的是下一次轮询。
       */
      const now = Date.now();
      const stale = !creditsCache || now - creditsCache.at > 60_000;
      if (stale || url.searchParams.get('refresh') === '1') {
        refreshCreditsInBackground();
      }
      return json(200, {
        meta: data.meta, running,
        nextRunAt: nextRunAt || null,
        // 只返回**有账号的供应商**的模型。
        //
        // samples.json 里会累积历史数据：用户删掉账号后，之前的样本还留在
        // 文件里（doubao 就有 20 个模型、282 个样本）。不剔除的话面板会一直
        // 显示那些已经不存在、也测不通的渠道 —— 用户看到的"删了账号为什么
        // 还有豆包"就是这里来的。
        //
        // 过滤放在后端而不是前端：前端拿到的就是"该看的东西"，不必各自
        // 再判断一遍；而且面板的「可用数」统计也跟着只算有账号的部分。
        models: filterModelsByAccount(data.models),
        onlyWithCredits,
        credits: creditsCache?.detail ?? [],
        creditsAt: creditsCache?.at ?? 0,
        // 积分是否正在后台刷新：面板据此给「积分」列加一个「更新中」提示，
        // 让用户知道刷新会马上到，而不是以为数字不动是坏了。
        creditsRefreshing: creditsRefresh !== null,
        settings,
        // 被本插件自动关掉、当前仍处于关闭态的模型（`provider/modelId`）。
        // 前端用它显示「全部开回（N）」的计数，也作为 /restore 的默认入参。
        autoDisabled: data.autoDisabled ?? [],
        sampledAt: Date.now(),
      });
    }

    // 渠道积分明细（含被排除的）。这是诊断接口，强制实时刷新。
    if (url.pathname === '/credits') {
      const { detail } = await readCreditsLive();
      creditsCache = { at: Date.now(), detail };
      return json(200, { onlyWithCredits, detail, sampledAt: Date.now() });
    }

    if (url.pathname === '/run' && req.method === 'POST') {
      if (running) return json(202, { started: false, alreadyRunning: true });
      // 手动触发的这一轮结束后，重新从"现在"起算周期，
      // 否则原来的定时器会在中途又触发一次。
      runRound('manual').finally(() => scheduleNext(intervalMsOf(settings)));
      return json(202, { started: true });
    }

    /**
     * 一键开回：把本插件自动关掉的模型全部恢复。
     *
     * ⚠️ 只动 `data.autoDisabled` 里记着的模型 —— 那是"我们自己关的"清单。
     * 用户手工在 Jet Hub 里禁用的模型**绝不能**碰，否则本插件会覆盖用户意图。
     * 这条边界是自动禁用功能能存在的前提，恢复时同样要守住。
     *
     * 为什么单独一个接口而不是复用 /settings：恢复是一次性动作（动词），
     * 而 /settings 是幂等的状态写入，混在一起会让"设置"接口产生副作用。
     */
    if (url.pathname === '/restore' && req.method === 'POST') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      try {
        const body = JSON.parse(Buffer.concat(chunks || []).toString('utf8') || '{}');
        // all=true（默认）表示全量恢复；也可以传 models:["provider/modelId"] 精确恢复
        const all = body?.all !== false;
        const want = Array.isArray(body?.models) ? new Set(body.models) : null;

        const targets = (data.autoDisabled ?? []).filter(m => all || (want && want.has(m)));
        if (!targets.length) {
          return json(200, { ok: true, restored: 0, note: '没有需要恢复的模型' });
        }

        // 按 provider 归并，一次 RPC 处理一批
        const byProv = new Map();
        for (const full of targets) {
          const prov = full.split('/')[0];
          const mid = full.slice(prov.length + 1);
          if (!byProv.has(prov)) byProv.set(prov, new Set());
          byProv.get(prov).add(mid);
        }

        let restored = 0, failed = 0;
        const restoredList = [];
        for (const [prov, ids] of byProv) {
          const r = await jetHubRpc('model.setDisabledMany', {
            provider: prov, modelIds: [...ids], disabled: false,
          });
          if (r.__error) {
            failed++;
            ctx.logger?.warn?.(`[model-monitor] 恢复失败 ${prov}: ${JSON.stringify(r.__error).slice(0, 100)}`);
          } else {
            restored += ids.size;
            for (const mid of ids) restoredList.push(`${prov}/${mid}`);
          }
        }

        // 恢复成功的从 autoDisabled 里移除，失败的下次还能再试
        if (restoredList.length) {
          const done = new Set(restoredList);
          data.autoDisabled = (data.autoDisabled ?? []).filter(m => !done.has(m));
          saveSamples(data);
        }

        ctx.logger?.info?.(`[model-monitor] 一键开回：恢复 ${restored} 个，失败 ${failed} 个渠道`);
        return json(200, { ok: true, restored, failed, models: restoredList.slice(0, 200) });
      } catch (e) {
        return json(400, { error: String(e.message || e) });
      }
    }

    if (url.pathname === '/report' && req.method === 'POST') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body?.model && body?.sample) {
          appendSample(data, body.model, body.sample);
          saveSamples(data);
        }
        return json(200, { ok: true });
      } catch (e) {
        return json(400, { error: String(e.message || e) });
      }
    }

    if (url.pathname === '/models') {
      try {
        const r = await fetch(`${gateway}/v1/models`, {
          headers: { authorization: `Bearer ${readKey()}` },
        });
        const text = await r.text();
        res.writeHead(r.status, { ...cors, 'content-type': 'application/json' });
        return res.end(text);
      } catch (e) {
        return json(502, { error: String(e.message || e) });
      }
    }

    if (url.pathname === '/chat' && req.method === 'POST') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const r = await fetch(`${gateway}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${readKey()}`,
          },
          body,
        });
        res.writeHead(r.status, {
          ...cors,
          'content-type': r.headers.get('content-type') || 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        if (!r.body) return res.end();
        const reader = r.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      } catch (e) {
        if (!res.headersSent) json(502, { error: String(e.message || e) });
        else res.end();
        return undefined;
      }
    }

    json(404, { error: 'not found' });
  });

  server.listen(port, '127.0.0.1', () => {
    ctx.logger?.info?.(`[model-monitor] 服务已监听 http://127.0.0.1:${port}（网关 ${gateway}）`);
    ctx.logger?.info?.(
      `[model-monitor] 当前设置：频率=${settings.frequencyMinutes === 0 ? '不自动刷新' : settings.frequencyMinutes + ' 分钟'}，`
      + `范围=${settings.scanScope === 'quick' ? '快速' : '完整'}`,
    );
    const intervalMs = intervalMsOf(settings);
    if (intervalMs <= 0) {
      ctx.logger?.info?.('[model-monitor] 自动采样已关闭，等待手动触发');
      return;
    }
    const age = data.meta?.lastRunAt ? Date.now() - data.meta.lastRunAt : Infinity;
    if (age > intervalMs) {
      // 上次结果已过期（或从没跑过）：立刻开跑，跑完再排下一轮
      runRound('startup').finally(() => scheduleNext(intervalMsOf(settings)));
    } else {
      // 上次结果还新鲜：沿用，等剩余时间到了再跑
      const wait = Math.max(0, intervalMs - age);
      ctx.logger?.info?.(
        `[model-monitor] 沿用上次结果（${Math.round(age / 60000)} 分钟前），`
        + `${Math.round(wait / 60000)} 分钟后开始下一轮`,
      );
      scheduleNext(wait);
    }
  });

  ctx.effect?.(() => () => {
    stopRequested = true;
    if (timer) clearTimeout(timer);
    try { server.close(); } catch { }
    saveSamples(data);
  });
}
