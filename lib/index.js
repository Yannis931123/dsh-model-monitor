/**
 * Host 半：后台采样器 + 本机 HTTP 服务。
 *
 * ## 为什么采样放在 Host
 *
 * 早期版本把探测放在浏览器里，结果只存 `localStorage`。两个问题：
 *  1. 每次打开面板都是一片空白，必须手动点「立即采样」；
 *  2. `localStorage` 按 origin 隔离，DSH 端口一变（GUI 会换端口）历史就全丢。
 * 移到 Host 后，插件一激活就开始周期性采样，结果落盘，谁来打开都看到同一份。
 *
 * ## 为什么计时仍在浏览器
 *
 * 首字节时间必须由发起方测。Host 只提供 `/probe` 做记录与回传、`/chat` 做
 * 带密钥的透传；浏览器仍自己发请求、自己计时，再 `POST /report` 回填。
 * 这样既有后台数据，又保留了真实的首字节测量。
 *
 * ## 安全边界
 *
 * 只监听 127.0.0.1；只放行本插件用到的路径；不转发任意 URL；不回显密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Schema from '@deepseek-ai/schemastery';

export const name = '@local/model-monitor';

export const Config = Schema.object({
  port: Schema.number().default(8792).description('服务端口'),
  gateway: Schema.string().default('http://127.0.0.1:8326').description('本机网关地址'),
  intervalMinutes: Schema.number().default(10).description('后台采样周期（分钟），0 关闭'),
  timeoutSeconds: Schema.number().default(120).description('单模型超时（秒）'),
  concurrency: Schema.number().default(4).description('并发数'),
});

const KEY_PATH = path.join(os.homedir(), '.dsh', 'openai-gateway', 'api-key');
const MAX_SAMPLES = 30;
const SKIP_RE = /seedance|vision|cogvideo|cogview|embedding|rerank|modlens/i;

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
 * `~/.dsh/model-monitor` —— 路径由 `apply()` 里解析一次后固定，不再每次重算，
 * 否则不同调用点可能算出不同目录。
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

/** 读历史结果；文件不存在或损坏时返回空骨架。 */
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

/** 记录一条样本到内存结构（调用方负责随后 save）。 */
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
  const intervalMs = Math.max(0, Number(c.intervalMinutes ?? 10)) * 60_000;

  let data = loadSamples();
  let running = false;
  let stopRequested = false;
  let nextRunAt = 0;
  let timer = null;

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
  };

  // ── 单模型探测（Host 侧，用于后台采样）─────────────────────────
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
    return (j.data ?? []).map(m => m.id).filter(id => !SKIP_RE.test(id));
  }

  /** 跑一轮完整采样（后台） */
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
          // 中途定期落盘：一轮可能要跑几分钟，期间被打开的面板也能看到进度。
          // 每 10 个存一次，兼顾及时性与磁盘写入开销。
          if (done % 10 === 0) {
            saveSamples(data);
            ctx.logger?.info?.(`[model-monitor] 进度 ${done}/${models.length}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, models.length) }, worker));
      data.meta = {
        lastRunAt: Date.now(),
        ms: Date.now() - t0,
        count: models.length,
      };
      saveSamples(data);
      ctx.logger?.info?.(`[model-monitor] 采样完成：${models.length} 个模型，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (e) {
      ctx.logger?.warn?.(`[model-monitor] 采样失败：${e.message}`);
    } finally {
      running = false;
      nextRunAt = Date.now() + intervalMs;
    }
  }

  // ── HTTP ───────────────────────────────────────────────────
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

    // 健康检查
    if (url.pathname === '/health') {
      return json(200, {
        ok: true, gateway,
        keyLoaded: readKey().length > 0,
        running,
        lastRunAt: data.meta?.lastRunAt ?? null,
        nextRunAt: nextRunAt || null,
        models: Object.keys(data.models).length,
        config: { intervalMinutes: Number(c.intervalMinutes ?? 10), timeoutSeconds: Number(c.timeoutSeconds ?? 120), concurrency },
      });
    }

    // 已有结果：客户端打开时读这个，无需重新采样
    if (url.pathname === '/samples') {
      return json(200, {
        meta: data.meta,
        running,
        nextRunAt: nextRunAt || null,
        models: data.models,
        sampledAt: Date.now(),
      });
    }

    // 触发一轮后台采样（异步，立即返回）
    if (url.pathname === '/run' && req.method === 'POST') {
      if (running) return json(202, { started: false, alreadyRunning: true });
      runRound('manual');
      return json(202, { started: true });
    }

    // 浏览器侧回填样本（保留浏览器首字节测量）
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

    // 网关透传（浏览器自行计时时使用）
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
    // 启动即跑一轮；若已有近期结果则顺延，避免重启就重扫
    const age = data.meta?.lastRunAt ? Date.now() - data.meta.lastRunAt : Infinity;
    if (intervalMs > 0) {
      if (age > intervalMs) runRound('startup');
      else {
        nextRunAt = (data.meta.lastRunAt + intervalMs);
        ctx.logger?.info?.(`[model-monitor] 沿用上次结果（${Math.round(age / 60000)} 分钟前）`);
      }
      timer = setInterval(() => runRound('timer'), intervalMs);
      if (timer.unref) timer.unref();
    }
  });

  ctx.effect?.(() => () => {
    stopRequested = true;
    if (timer) clearInterval(timer);
    try { server.close(); } catch { }
    saveSamples(data);
  });
}
