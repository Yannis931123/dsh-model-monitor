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

  // 2) 兜底：扫本机常见端口，找一个能响应 Jet Hub RPC 的
  //    （同步不行，交给调用方用 async 版探测）
  return null;
}

/** 异步探测：环境变量拿不到时，扫端口 */
async function detectAuthorityAsync() {
  const direct = detectAuthority();
  if (direct) return direct;

  const candidates = [50458, 50473, 56260, 61435, 63304];
  for (const p of candidates) {
    const auth = `127.0.0.1:${p}`;
    try {
      const res = await fetch(`http://${auth}/api/jet-hub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(1500),
      });
      // 401 = 服务在但未鉴权，正是我们想要的
      if (res.status === 401 || res.status === 200) return auth;
    } catch { /* 端口没开 */ }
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
  let running = false;
  let stopRequested = false;
  let nextRunAt = 0;
  let timer = null;
  let lastRunFinishedAt = 0;
  let creditSnapshot = [];
  // /samples 的积分缓冲：{ at, detail }
  let creditsCache = null;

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
            err = `HTTP ${res.status}`;
            await res.text();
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
                    err = /429|繁忙|限流/.test(m) ? '限流'
                      : /50[234]/.test(m) ? '上游故障'
                        : /不可用|不可见|不支持/.test(m) ? '无权限'
                          : m.slice(0, 40).replace(/\s+/g, ' ');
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
          err = e?.name === 'AbortError' ? '超时' : String(e?.message || e).slice(0, 40);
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
    {
      const state = readJsonSafe(path.join(jetHubDir(), 'state.json'));
      const dm = state?.disabledModels ?? {};
      const disabledIds = [];
      for (const [provider, models] of Object.entries(dm)) {
        if (!models || typeof models !== 'object') continue;
        if (VIRTUAL_PROVIDERS.has(provider)) continue;   // 虚拟渠道不探活
        for (const [mid, val] of Object.entries(models)) {
          if (val !== true) continue;
          // 兼容带/不带 provider 前缀的脏键
          const full = mid.includes('/') ? mid : `${provider}/${mid}`;
          if (!SKIP_RE.test(full)) disabledIds.push(full);
        }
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

  async function autoDisablePass(models) {
    try {
      const touch = new Set(models);           // 本轮测过的模型
      const streak = data.failStreak ?? (data.failStreak = {});

      // 0) 当前禁用清单（避免重复发 RPC）
      const disabledMap = readDisabledMap();
      // 我们自己关过的模型：只对这些做「自动开回」，不碰用户手工禁用的
      const autoDisabled = new Set(data.autoDisabled ?? []);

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
      const toDisable = new Map();   // provider -> Set<modelId>
      const toEnable = new Map();
      for (const [model, count] of Object.entries(streak)) {
        if (!touch.has(model)) continue;       // 本轮没测的保持原状
        const prov = model.split('/')[0];
        if (VIRTUAL_PROVIDERS.has(prov)) continue;   // 虚拟渠道不参与开关
        const modelId = model.slice(prov.length + 1);
        if (count >= FAIL_STREAK_THRESHOLD) {
          // 已禁用的不重复关；带前缀脏键也算已禁用
          const disabledSet = disabledMap.get(prov) ?? new Set();
          const alreadyDisabled = disabledSet.has(modelId) || disabledSet.has(`${prov}/${modelId}`);
          if (!alreadyDisabled) {
            if (!toDisable.has(prov)) toDisable.set(prov, new Set());
            toDisable.get(prov).add(modelId);
          }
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

      // 3) 执行：先关后开。Jet Hub 会自行去重，重复写无害。
      let disabled = 0, enabled = 0, failed = 0;
      for (const [prov, ids] of toDisable) {
        const r = await jetHubRpc('model.setDisabledMany', {
          provider: prov, modelIds: [...ids], disabled: true,
        });
        if (r.__error) { failed++; ctx.logger?.warn?.(`[model-monitor] 关闭失败 ${prov}: ${JSON.stringify(r.__error).slice(0,100)}`); }
        else {
          disabled += ids.size;
          // 记入我们关过的清单，供后续自动开回
          for (const mid of ids) autoDisabled.add(`${prov}/${mid}`);
        }
      }
      for (const [prov, ids] of toEnable) {
        const r = await jetHubRpc('model.setDisabledMany', {
          provider: prov, modelIds: [...ids], disabled: false,
        });
        if (r.__error) { failed++; ctx.logger?.warn?.(`[model-monitor] 开启失败 ${prov}: ${JSON.stringify(r.__error).slice(0,100)}`); }
        else {
          enabled += ids.size;
          // 开回后从我们的记录里移除
          for (const mid of ids) autoDisabled.delete(`${prov}/${mid}`);
        }
      }
      // 持久化 autoDisabled（只保留真实存在的记录）
      data.autoDisabled = [...autoDisabled];

      if (disabled || enabled || failed) {
        ctx.logger?.info?.(
          `[model-monitor] 自动清理：关闭 ${disabled} 个模型（连败≥${FAIL_STREAK_THRESHOLD}），开启 ${enabled} 个（已恢复），失败 ${failed}`,
        );
      }
      // 记录到 meta 供面板展示
      data.meta ||= {};
      data.meta.lastCleanup = {
        at: Date.now(),
        disabled,
        enabled,
        failed,
        threshold: FAIL_STREAK_THRESHOLD,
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
        models: Object.keys(data.models).length,
        onlyWithCredits,
        // 当前运行时设置（面板据此回显下拉框）
        settings,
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
      // 积分实时读，但带 60 秒缓冲：面板每 10 秒轮询一次，
      // 每次去问 Jet Hub 会把上游打满。缓冲期内直接用上次结果。
      const now = Date.now();
      if (!creditsCache || now - creditsCache.at > 60_000 || url.searchParams.get('refresh') === '1') {
        const { detail } = await readCreditsLive();
        creditsCache = { at: now, detail };
      }
      return json(200, {
        meta: data.meta, running,
        nextRunAt: nextRunAt || null,
        models: data.models,
        onlyWithCredits,
        credits: creditsCache.detail,
        creditsAt: creditsCache.at,
        settings,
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
