window.__ModuleLoader__.load({
  id: 'dsh-model-monitor',
  factory(require) {
    // 自检探针：模块一旦被物化就留下痕迹，便于判断"没出现"是加载失败还是注册失败。
    try {
      globalThis.__DSH_MODEL_MONITOR_LOADED__ = true;
      console.log('[model-monitor] module materialized');
    } catch { }

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback, useRef } = React;

    // ───────────────────────── 常量 ─────────────────────────
    // 所有请求走本机代理（Host 侧启动，代填网关密钥）
    const PROXY = 'http://127.0.0.1:8792';
    const GW = PROXY;
    const STORE_KEY = 'dsh-model-monitor.v1';
    const PROMPT = '请用中文写一段约 80 字的说明，介绍什么是事件循环。';
    const MAX_SAMPLES = 30;
    const SKIP_RE = /seedance|vision|cogvideo|cogview|embedding|rerank|modlens/i;

    // 渠道显示名（未登记的渠道直接用 id）
    const VENDOR = {
      codearts: 'CodeArts · 华为云',
      buddy: 'CodeBuddy · 腾讯',
      workbuddy: 'WorkBuddy · 国际版',
      lobsterai: 'LobsterAI · 有道',
      qoder: 'Qoder',
      qodercn: 'Qoder · 中国版',
      trae: 'TRAE · 字节跳动',
      loomy: 'Loomy · 讯飞',
      raccoon: 'Raccoon · 商汤',
      minimax: 'MiniMax · 中国版',
      minimaxintl: 'MiniMax · 国际版',
      zcode: 'ZCode · 智谱',
      accio: 'Accio · 阿里',
      astudio: 'AStudio · 讯飞',
      autoclaw: 'AutoClaw · 智谱',
      doubao: '豆包 · 字节跳动',
      aggregate: '聚合 · 跨渠道',
      marvis: '腾讯 Marvis',
      magicrew: '超级麦吉',
      monkeycode: 'MonkeyCode',
      cline: 'Cline',
      modelscope: 'ModelScope · 魔搭',
      opencode: 'OpenCode',
      gemini: 'Gemini',
      deepseek: 'DeepSeek 官方',
      'deepseek-account': 'DeepSeek 官方 · 账号',
      'deepseek-official': 'DeepSeek 官方 · 内置',
    };
    const vendorOf = p => VENDOR[p] || p;

    /**
     * 不展示的「渠道」—— Jet Hub 的路由别名，不是真实供应商。
     *
     * 两者在 `~/.dsh/jet-hub` 里既没有积分读数、也没有账号记录，
     * 网关却会把它们当成模型 id 吐出来（如 `aggregate/kimi-k3`、
     * `jet-hub-auto/auto`），于是被当成普通渠道测了一轮，列表里就多出
     * 「聚合 · 跨渠道」「Jet Hub 自动」两条。
     *
     * 为什么要藏起来：
     *   · 它们的模型名**全部**重复于真实渠道（glm-5-3、kimi-k3、minimax-m3…），
     *     自己没有任何独有模型；
     *   · 测出来的延迟/成功率是「转发到某个真实渠道」的间接结果，
     *     取决于那一刻选中了谁，同一模型每次测都可能差很远；
     *   · 用户要判断"该用哪家"，看真实渠道即可，这两条只会干扰比较。
     *
     * 与后端 `VIRTUAL_PROVIDERS` 保持一致。
     */
    const HIDDEN_PROVIDERS = new Set(['jet-hub-auto', 'aggregate']);

    // ───────────────────────── 工具函数 ─────────────────────────
    const fmtMs = v => {
      if (v == null || !Number.isFinite(v)) return '—';
      return v >= 1000 ? (v / 1000).toFixed(1) + 's' : Math.round(v) + 'ms';
    };
    const median = arr => {
      const s = arr.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
      if (!s.length) return null;
      const m = Math.floor(s.length / 2);
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    // 去掉最慢 10% 后的平均，避免单次抖动把均值拉爆
    const trimmedMean = arr => {
      const s = arr.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
      if (!s.length) return null;
      const keep = Math.max(1, Math.ceil(s.length * 0.9));
      const head = s.slice(0, keep);
      return head.reduce((a, b) => a + b, 0) / head.length;
    };
    const ago = ts => {
      if (!ts) return '—';
      const s = Math.round((Date.now() - ts) / 1000);
      if (s < 60) return s + ' 秒前';
      if (s < 3600) return Math.round(s / 60) + ' 分钟前';
      return Math.round(s / 3600) + ' 小时前';
    };

    /**
     * 余额缩写。
     *
     * 各渠道的量级差得很远（marvis 1000 万 token、workbuddy 99.9 credits），
     * 直接打完整数字会撑爆列宽，所以按量级缩写：
     *   ≥ 1e8 → 亿，≥ 1e4 → 万，其余保留原精度。
     */
    const fmtCredits = v => {
      if (v == null || !Number.isFinite(v)) return '—';
      if (v >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
      if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
      if (v >= 1000) return String(Math.round(v));
      if (v >= 100) return v.toFixed(0);
      if (v >= 1) return v.toFixed(1).replace(/\.0$/, '');
      return v === 0 ? '0' : v.toFixed(2);
    };

    /** 余额单位的中文显示（部分单位本身已是中文/英文缩写，直接沿用） */
    const unitLabel = u => {
      if (!u) return '';
      const map = { credits: 'credits', credit: 'credit', token: 'token', USD: 'USD', '额度': '额度', '积分': '积分' };
      return map[u] ?? u;
    };

    /** 单个模型的统计 */
    function modelStats(model, rec) {
      const samples = rec?.samples || [];
      const ok = samples.filter(s => s.ok);
      const fails = samples.filter(s => !s.ok);
      const ttfts = ok.map(s => s.ttft);
      const avg = trimmedMean(ttfts);
      const worst = ttfts.length ? Math.max(...ttfts) : null;
      const jitter = avg && worst ? worst / avg : null;
      const e2e = ok.map(s => s.e2e).filter(v => v != null);
      // 最近一次失败的原因（面板上直接可读）
      const lastErr = fails.length ? fails[fails.length - 1].err : null;
      // 失败原因分布：统计窗口内各原因出现次数，取最多的那个
      const errCounts = new Map();
      for (const f of fails) {
        const k = f.err || '未知';
        errCounts.set(k, (errCounts.get(k) ?? 0) + 1);
      }
      const [mainErr, mainErrCount] = [...errCounts.entries()]
        .sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
      return {
        model,
        provider: model.split('/')[0],
        n: ok.length,
        failCount: fails.length,
        avg, worst, jitter,
        e2eAvg: trimmedMean(e2e),
        total: samples.length,
        lastAt: rec?.lastAt || 0,
        empty: ok.filter(s => !s.contentLen).length,
        history: ok.map(s => ({ at: s.at, ttft: s.ttft })),
        // 失败原因：最近一次 + 主因（可能相同）
        lastErr,
        mainErr,
        mainErrCount,
      };
    }

    /** 失败原因 → 简短可读的中文标签（用于 Pill / 行内标记） */
    const errLabel = e => {
      if (!e) return '失败';
      if (e === '限流' || /限流|rate\s*limit/i.test(e)) return '限流';
      if (e === '超时' || /timeout/i.test(e)) return '超时';
      if (/无权限|不可见|不支持|套餐不包含|authorization/i.test(e)) return '无权限/套餐';
      if (/禁用|禁止/i.test(e)) return '账号禁用';
      if (/凭据|登录|credential/i.test(e)) return '未登录/凭据失效';
      if (/^\d{3}$/.test(e)) return 'HTTP ' + e;
      return e.length > 10 ? e.slice(0, 10) + '…' : e;
    };

    /** 推荐等级判定 */
    function grade(st) {
      if (!st.total) return ['unknown', '待测', '还没有采样数据'];
      if (!st.n) {
        // 不可用时给出原因（限流/超时/无权限…），而不是笼统的"失败或限流"
        const why = st.mainErr ? errLabel(st.mainErr) : '全部请求失败';
        const detail = st.mainErr
          ? `${st.mainErr}${st.mainErrCount > 1 ? ` ×${st.mainErrCount}` : ''}`
          : '没有任何成功的采样';
        return ['dead', '不可用', detail, why];
      }
      if (st.avg == null) return ['dead', '不可用', '无可用的成功样本', '失败'];
      if (st.jitter != null && st.jitter >= 6) {
        return ['unstable', '不稳', `最慢是最快的 ${st.jitter.toFixed(1)} 倍，单次表现不可信`, ''];
      }
      if (st.avg < 1000) return ['good', '推荐', '首字稳定在 1 秒内', ''];
      if (st.avg < 5000) return ['ok', '可用', '首字在 5 秒内，常规需求够用', ''];
      return ['slow', '慢', '首字超过 5 秒，能避开就避开', ''];
    }

    /**
     * 等级配色。
     *
     * 文字用语义 token；背景用 `color-mix` 把同一个色按低比例混进透明，
     * 这样在浅色/深色主题下都会自动取到合适的底色，不需要写死 rgba。
     * `color-mix` 不可用时回退为透明背景，仍能靠文字色分辨。
     */
    const tint = (colorVar, pct) => `color-mix(in srgb, var(${colorVar}) ${pct}%, transparent)`;

    const LEVEL_STYLE = {
      good: { c: 'var(--dsw-alias-state-success-primary)', bg: tint('--dsw-alias-state-success-primary', 14) },
      ok: { c: 'var(--dsw-alias-state-warn-primary)', bg: tint('--dsw-alias-state-warn-primary', 14) },
      slow: { c: 'var(--dsw-alias-state-error-primary)', bg: tint('--dsw-alias-state-error-primary', 14) },
      unstable: { c: 'var(--dsw-alias-label-primary-bluish)', bg: tint('--dsw-alias-label-primary-bluish', 14) },
      dead: { c: 'var(--dsw-alias-label-tertiary)', bg: tint('--dsw-alias-label-tertiary', 12) },
      unknown: { c: 'var(--dsw-alias-label-tertiary)', bg: tint('--dsw-alias-label-tertiary', 12) },
    };
    const levelStyle = lv => LEVEL_STYLE[lv] || LEVEL_STYLE.unknown;

    function Pill({ level, label }) {
      const s = levelStyle(level);
      return h('span', {
        style: {
          display: 'inline-block', padding: '1px 7px', borderRadius: 9,
          fontSize: 11, fontWeight: 500, whiteSpace: 'nowrap', lineHeight: '16px',
          color: s.c, background: s.bg,
        },
      }, label);
    }

    function Spark({ history }) {
      const pts = (history || []).slice(-16).map(p => p.ttft).filter(v => v != null);
      if (pts.length < 2) return h('span', { style: { opacity: .3 } }, '·');
      const w = 54, hh = 14;
      const max = Math.max(...pts), min = Math.min(...pts);
      const rng = max - min || 1;
      const d = pts.map((v, i) => {
        const x = (i / (pts.length - 1)) * w;
        const y = hh - ((v - min) / rng) * hh;
        return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      return h('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}` },
        h('path', { d, fill: 'none', stroke: 'var(--dsw-alias-state-business-primary)', strokeWidth: 1.5, opacity: .8 }));
    }

    // ───────────────────────── 主面板 ─────────────────────────
    /**
     * 面板根容器样式。
     *
     * ⚠️ `height: 100%` + `minHeight: 0` + `overflow: auto` 不是装饰，是必需的：
     * `main` 面板挂在宿主的 flex 布局里，没有高度约束时本节点会被压成 0 高，
     * 于是"打开了但一片空白"。滚动交给内层，避免和外层滚动容器抢。
     */
    const PANEL_ROOT = {
      height: '100%',
      minHeight: 0,
      overflowY: 'auto',
      overflowX: 'hidden',
      boxSizing: 'border-box',
    };

    const S = {
      panel: { padding: '14px 16px', fontFamily: 'inherit', fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hdr: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 },
      btn: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'inherit', border: '1px solid var(--dsw-alias-border-l1)',
        padding: '5px 12px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
      },
      sel: {
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'inherit', border: '1px solid var(--dsw-alias-border-l1)',
        padding: '5px 8px', borderRadius: 6, fontSize: 12,
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8, marginBottom: 6, overflow: 'hidden',
        background: 'var(--dsw-alias-card-fill)',
      },
      cardHd: {
        // 渠道头部：所有字段一行横排，grid 固定列宽保证跨渠道对齐。
        // 列：渠道名(1fr) 失败(120px) 可用数(72px) 积分(92px) 延迟(64px)
        display: 'grid',
        gridTemplateColumns: '1fr 120px 72px 92px 64px',
        columnGap: 10, alignItems: 'center',
        padding: '7px 12px',
        cursor: 'pointer', userSelect: 'none',
      },
      row: {
        display: 'grid',
        gridTemplateColumns: '1fr 74px 62px 46px 56px',
        gap: 8, alignItems: 'center',
        padding: '6px 12px', fontSize: 12,
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      dim: { color: 'var(--dsw-alias-label-tertiary)' },
      mono: { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 11.5 },
    };

    function MonitorPanel() {
      const [store, setStore] = useState(() => ({}));
      const [models, setModels] = useState([]);
      const [busy, setBusy] = useState(false);
      const [progress, setProgress] = useState(null);
      const [error, setError] = useState('');
      const [view, setView] = useState('channel');   // channel | model
      const [filter, setFilter] = useState('all');
      const [onlyUsable, setOnlyUsable] = useState(false);
      const [meta, setMeta] = useState(null);        // { lastRunAt, ms, count }
      const [nextRunAt, setNextRunAt] = useState(0);
      const [loading, setLoading] = useState(true);
      // 展开的渠道：由父级持有，避免卡片重挂载时丢失
      const [expanded, setExpanded] = useState(() => new Set());
      // 展开「不可用模型明细」的渠道集合（同样是父级持有）
      const [failedExpanded, setFailedExpanded] = useState(() => new Set());
      // 「全部不可用」的渠道组是否展开（默认收起，避免一屏全是红条）
      const [deadGroupOpen, setDeadGroupOpen] = useState(false);
      const toggleFailed = useCallback(provider => {
        setFailedExpanded(prev => {
          const next = new Set(prev);
          if (next.has(provider)) next.delete(provider);
          else next.add(provider);
          return next;
        });
      }, []);
      const toggleChannel = useCallback(provider => {
        setExpanded(prev => {
          const next = new Set(prev);
          if (next.has(provider)) next.delete(provider);
          else next.add(provider);
          return next;
        });
      }, []);
      // 数据指纹：内容没变就不触发重渲染
      const storeFpRef = useRef('');
      // 运行时设置（频率 / 扫描范围 / 自动禁用），由后台持有并持久化
      const [settings, setSettings] = useState({ frequencyMinutes: 0, scanScope: 'full', autoDisable: true });
      const [choices, setChoices] = useState({ frequency: [], scope: [] });
      // 渠道积分：Map<provider, {credits, unit}>
      const [creditMap, setCreditMap] = useState(() => new Map());

      /**
       * 从 Host 拉已有结果。
       * 打开面板时先渲染这份，不必重新采样 —— 采样由 Host 后台按周期跑。
       */
      const loadFromHost = useCallback(async (forceCredits = false) => {
        try {
          // forceCredits：跳过后台 60 秒积分缓冲，强制实时查询余额
          const url = `${PROXY}/samples${forceCredits === true ? '?refresh=1' : ''}`;
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = await res.json();
          // 用后台自己的 lastRunAt + 样本数做指纹：没变就不写 state，
          // 避免每 10 秒一次无意义的整树重渲染（也是"卡片闪一下"的来源之一）。
          const fp = `${j.meta?.lastRunAt ?? 0}:${Object.keys(j.models || {}).length}`;
          if (fp !== storeFpRef.current) {
            storeFpRef.current = fp;
            setStore(j.models || {});
          }
          setMeta(j.meta || null);
          setBusy(!!j.running);
          setNextRunAt(j.nextRunAt || 0);
          setError('');
          if (j.settings) setSettings(j.settings);
          if (j.choices) setChoices(j.choices);
          // 积分按 provider 建索引，供渠道行展示
          if (Array.isArray(j.credits)) {
            setCreditMap(new Map(j.credits.map(c => [c.provider, c])));
          }
        } catch (e) {
          setError(`读取后台结果失败：${e.message}`);
        } finally {
          setLoading(false);
        }
      }, []);

      // 打开即展示上次结果；之后每 10 秒同步一次后台进度
      useEffect(() => {
        loadFromHost();
        const id = setInterval(loadFromHost, 10_000);
        return () => clearInterval(id);
      }, [loadFromHost]);

      /** 更新频率或范围：写回后台，后台会立即按新周期重排 */
      const updateSettings = useCallback(async patch => {
        try {
          const res = await fetch(`${PROXY}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...settings, ...patch }),
          });
          const j = await res.json();
          if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
          if (j.settings) setSettings(j.settings);
          await loadFromHost();
        } catch (e) {
          setError(`保存设置失败：${e.message}`);
        }
      }, [settings, loadFromHost]);

      /** 让 Host 立刻跑一轮后台采样 */
      const triggerRun = useCallback(async () => {
        try {
          await fetch(`${PROXY}/run`, { method: 'POST' });
          setBusy(true);
          await loadFromHost();
        } catch (e) {
          setError(`触发采样失败：${e.message}`);
        }
      }, [loadFromHost]);

      // 聚合视图数据
      const channelRows = useMemo(() => {
        const byProv = new Map();
        for (const [model, rec] of Object.entries(store)) {
          if (model.startsWith('__')) continue;
          const st = modelStats(model, rec);
          // 虚拟渠道不展示：jet-hub-auto 是 Jet Hub 自己的选路，没有"渠道"
          // 这个概念，也从不参与真实采样 —— 它只是历史脏数据里残留的一条。
          if (HIDDEN_PROVIDERS.has(st.provider)) continue;
          if (!byProv.has(st.provider)) byProv.set(st.provider, []);
          byProv.get(st.provider).push(st);
        }
        const rows = [];
        for (const [prov, list] of byProv) {
          const usable = list.filter(s => s.n > 0);
          const avg = trimmedMean(usable.map(s => s.avg));
          const best = usable.length ? usable.reduce((a, b) => (a.avg < b.avg ? a : b)) : null;
          // 渠道等级取最好模型的等级
          const bestGrade = best ? grade(best)[0] : 'dead';
          const c = creditMap.get(prov);
          rows.push({
            kind: 'channel', provider: prov,
            models: list.sort((a, b) => (a.avg ?? 1e9) - (b.avg ?? 1e9)),
            modelCount: list.length, usableCount: usable.length,
            failCount: list.length - usable.length,
            avg, best, bestGrade,
            // 渠道整体失败原因：统计本渠道所有模型的主失败原因，取出现次数最多的
            failWhy: (() => {
              const cnt = new Map();
              for (const st of list) {
                if (!st.mainErr) continue;
                const k = errLabel(st.mainErr);
                cnt.set(k, (cnt.get(k) ?? 0) + st.mainErrCount);
              }
              // 出现次数最多；同票时取最近一次的原始文案（悬停显示）
              let topLabel = null, topCount = 0, tieDetail = '';
              for (const st of list) {
                const k = st.mainErr ? errLabel(st.mainErr) : null;
                if (!k) continue;
                const c = cnt.get(k) ?? 0;
                if (c > topCount || (c === topCount && st.mainErrCount === topCount)) {
                  tieDetail = st.mainErr;
                }
              }
              const sorted = [...cnt.entries()].sort((a, b) => b[1] - a[1]);
              if (!sorted.length) return { label: null, detail: null };
              const top = sorted[0][0];
              // 找该 label 对应的一条原始文案
              const raw = list.find(st => st.mainErr && errLabel(st.mainErr) === top)?.mainErr ?? null;
              return { label: top, detail: raw };
            })(),
            // 积分是渠道级属性，模型行不重复展示
            credits: c?.credits ?? null,
            creditUnit: c?.unit ?? null,
            // 是否实时查到（false 表示来自缓存，可能略旧）
            creditLive: c?.live === true,
            lastAt: Math.max(...list.map(s => s.lastAt || 0)),
          });
        }
        return rows.sort((a, b) => {
          // 有可用模型的在前，再按最好模型的延迟
          if (!a.best && b.best) return 1;
          if (a.best && !b.best) return -1;
          if (!a.best && !b.best) return a.provider.localeCompare(b.provider);
          return a.best.avg - b.best.avg;
        });
      }, [store, creditMap]);

      const modelRows = useMemo(() => {
        const rows = [];
        for (const [model, rec] of Object.entries(store)) {
          if (model.startsWith('__')) continue;
          const st = modelStats(model, rec);
          if (HIDDEN_PROVIDERS.has(st.provider)) continue;   // 同上：虚拟渠道不展示
          rows.push(st);
        }
        return rows.sort((a, b) => (a.avg ?? 1e9) - (b.avg ?? 1e9));
      }, [store]);

      const shownChannels = (filter === 'all'
        ? channelRows
        : channelRows.filter(r => r.provider === filter))
        // 「只看可用」要作用在**渠道**上：整条渠道没有任何可用模型时直接隐藏，
        // 只过滤卡片内的模型列表会让 0/20 的渠道留下一张空壳卡片。
        .filter(r => !onlyUsable || r.usableCount > 0);

      // 把「0 可用」的渠道单独拆出来折叠成一组，避免几十个全红渠道铺满一屏。
      // 有可用模型的正​常展示，全失败的收进一个可展开的汇总行。
      const liveChannels = shownChannels.filter(r => r.usableCount > 0);
      const deadChannels = shownChannels.filter(r => r.usableCount === 0);

      const shownModels = filter === 'all'
        ? modelRows
        : modelRows.filter(r => r.provider === filter);

      // ── 头部 ──
      const head = h('div', { style: S.panel },
        h('div', { style: S.hdr },
          h(PrimaryAction, { busy, onClick: triggerRun }),

          // 刷新频率
          h('select', {
            style: S.sel,
            value: settings.frequencyMinutes,
            title: '自动刷新频率',
            disabled: busy && settings.frequencyMinutes === 0 ? false : false,
            onChange: e => updateSettings({ frequencyMinutes: Number(e.target.value) }),
          },
            (choices.frequency.length ? choices.frequency : [
              { minutes: 1, label: '1 分钟' },
              { minutes: 30, label: '30 分钟' },
              { minutes: 60, label: '1 小时' },
              { minutes: 0, label: '不自动刷新' },
            ]).map(x => h('option', { key: x.minutes, value: x.minutes }, x.label)),
          ),

          // 扫描范围：1 分钟档被后台强制为「快速」，此处同步禁用
          (() => {
            const forced = settings.frequencyMinutes === 1;
            return h('select', {
              style: { ...S.sel, opacity: forced ? .6 : 1, cursor: forced ? 'not-allowed' : 'pointer' },
              value: settings.scanScope,
              disabled: forced,
              title: forced
                ? '1 分钟档固定使用「快速」范围：完整扫描一轮约 4 分钟，跑不完'
                : '扫描范围',
              onChange: e => { if (!forced) updateSettings({ scanScope: e.target.value }); },
            },
              (choices.scope.length ? choices.scope : [
                { id: 'quick', label: '快速' },
                { id: 'full', label: '完整' },
              ]).map(x => h('option', { key: x.id, value: x.id }, x.label)),
            );
          })(),

          h('button', {
            style: S.btn,
            onClick: () => loadFromHost(true),
            title: '重新读取结果，并强制刷新各渠道积分',
          }, '刷新'),
          h('select', {
            style: S.sel, value: view,
            onChange: e => setView(e.target.value),
          },
            h('option', { value: 'channel' }, '按渠道聚合'),
            h('option', { value: 'model' }, '按模型明细'),
          ),
          h('select', {
            style: S.sel, value: filter,
            onChange: e => setFilter(e.target.value),
          },
            h('option', { value: 'all' }, '全部渠道'),
            channelRows.map(r => h('option', { key: r.provider, value: r.provider },
              vendorOf(r.provider))),
          ),
          h('label', { style: { ...S.dim, display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: onlyUsable,
              onChange: e => setOnlyUsable(e.target.checked),
            }), '只看可用'),
          h('label', {
            style: {
              ...S.dim, display: 'flex', alignItems: 'center', gap: 4, fontSize: 12,
              cursor: 'pointer', whiteSpace: 'nowrap',
            },
            title: '采样后自动关闭连续 3 轮失败的模型；恢复成功后自动开启',
          },
            h('input', {
              type: 'checkbox',
              checked: settings.autoDisable !== false,
              onChange: e => updateSettings({ autoDisable: e.target.checked }),
            }), '自动禁用失败模型'),
        ),

        // 状态行：说明数据来源与当前采样模式
        h('div', { style: { ...S.dim, fontSize: 11.5, marginBottom: 10, display: 'flex', gap: 12, flexWrap: 'wrap' } },
          h('span', null, meta?.lastRunAt
            ? `采样于 ${ago(meta.lastRunAt)}${meta.ms ? `（${(meta.ms / 1000).toFixed(0)} 秒 / ${meta.count} 个模型）` : ''}`
            : (loading ? '正在读取后台结果…' : '还没有数据，点「立即采样」开始')),
          h('span', null, `已测 ${Object.keys(store).length} 个模型`),
          h('span', null, `· ${settings.scanScope === 'quick' ? '快速范围' : '完整范围'}`),
          busy
            ? h('span', { style: { color: 'var(--dsw-alias-state-business-primary)' } }, '· 采样进行中，稍后自动刷新')
            : nextRunAt
              ? h('span', null, `· 下一轮 ${ago(nextRunAt).replace('前', '后')}`)
              // 自动采样关闭时明确说明，避免误以为插件不工作
              : h('span', null, '· 不自动刷新，点「立即采样」手动触发'),
          // 自动禁用的最近一次结果（有记录才显示）
          meta?.lastCleanup
            ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
              `· 最近清理：关 ${meta.lastCleanup.disabled} 开 ${meta.lastCleanup.enabled}${meta.lastCleanup.failed ? ` 失败 ${meta.lastCleanup.failed}` : ''}`)
            : null,
        ),

        error ? h('div', {
          style: {
            padding: '8px 10px', marginBottom: 10, borderRadius: 6, fontSize: 12,
            background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)',
            color: 'var(--dsw-alias-state-error-primary)',
          },
        }, error) : null,

        progress ? h('div', {
          style: { padding: '8px 10px', marginBottom: 10, borderRadius: 6, fontSize: 12,
            background: 'var(--dsw-alias-bg-layer-2)' },
        },
          h('div', null, `采样中 ${progress.done}/${progress.total}`),
          h('div', { style: { ...S.dim, ...S.mono, marginTop: 2 } }, progress.cur || ''),
          h('div', {
            style: { height: 3, marginTop: 6, borderRadius: 2,
              background: 'var(--dsw-alias-border-l1)' },
          }, h('div', {
            style: {
              height: '100%', borderRadius: 2,
              background: 'var(--dsw-alias-state-business-primary)',
              width: `${(progress.done / Math.max(progress.total, 1)) * 100}%`,
              transition: 'width .2s',
            },
          })),
        ) : null,
      );

    /**
     * 渠道卡片。
     *
     * ⚠️ 必须是**模块级**组件，不能在 MonitorPanel 里定义：
     * 后者每次渲染都产生新的函数引用，React 视为不同类型 ⇒ 卸载重建 ⇒
     * Hook 数量在两次渲染间不一致 ⇒ Minified React error #310。
     *
     * 同样不能把函数直接交给 `map`：`map(ChannelCard)` 会额外传 index/array
     * 两个参数进来。这里统一用显式箭头函数传 props。
     */
    /**
     * 渠道卡片。
     *
     * ⚠️ 展开状态由**父级**通过 props 传入（open / onToggle），不放在组件内部的
     * useState 里。原因：面板每 10 秒轮询一次后台结果，`channelRows` 随之重建；
     * 一旦卡片因父级结构变化被重新挂载，内部 state 会回到初始值 `false` ——
     * 表现就是"点开一下又自己收起来了"。状态放在父级后，重挂载也不影响。
     */
    /**
     * 「立即采样」按钮。
     *
     * 用**描边 + 绿字**而非实心绿：实心填充会和列表里「推荐」等级的绿色标记
     * 抢注意力，也会压过宿主自己的主按钮（品牌蓝）。采样中转为灰色禁用态。
     */
    function PrimaryAction({ busy, onClick }) {
      const [hover, setHover] = useState(false);
      const disabled = !!busy;
      return h('button', {
        style: {
          ...S.btn,
          color: disabled
            ? 'var(--dsw-alias-label-tertiary)'
            : 'var(--dsw-alias-state-success-primary)',
          border: `1px solid ${disabled
            ? 'var(--dsw-alias-border-l1)'
            : 'var(--dsw-alias-state-success-primary)'}`,
          background: disabled || !hover
            ? 'transparent'
            : 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
          cursor: disabled ? 'not-allowed' : 'pointer',
          fontWeight: 500,
          transition: 'background .15s',
        },
        disabled,
        onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        title: '立刻在后台跑一轮（与自动刷新无关）',
      }, busy ? '采样中…' : '立即采样');
    }

    function ChannelCard({ row, onlyUsable, open, onToggle, failedOpen, onToggleFailed }) {
      // 展开后：可用模型正常列出，**不可用的先折叠成一行**，点击才看明细。
      // （一屏塞几十个失败模型会把可用的淹掉，看不到重点。）
      const usableModels = row.models.filter(m => m.n > 0);
      const deadModels = row.models.filter(m => m.n === 0);
      const shown = usableModels;
      // 诊断标记：确认这版代码确实被加载（控制台可见）
      if (typeof window !== 'undefined' && !window.__mmFailFoldLogged) {
        window.__mmFailFoldLogged = true;
        console.log('[model-monitor] 折叠版 UI 已加载（v1.3.2）');
      }
      // 无可用模型的渠道：只把渠道名调到次要色，不整体降低 opacity。
      // （整块 opacity 会在浅色主题下把卡片糊成一条灰带，非常难看。）
      const dead = !row.usableCount;

      return h('div', { style: S.card },
        h('div', { style: S.cardHd, onClick: onToggle },
          // 列1：折叠箭头 + 渠道名
          h('span', {
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 6,
              minWidth: 0, overflow: 'hidden',
            },
          },
            h('span', { style: { ...S.dim, fontSize: 11, flexShrink: 0 } }, open ? '▾' : '▸'),
            h('span', {
              style: {
                fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap',
                overflow: 'hidden', textOverflow: 'ellipsis',
                color: dead ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-primary)',
              },
              title: vendorOf(row.provider),
            }, vendorOf(row.provider)),
          ),

          // 列2：失败计数 + 原因（一行，超宽省略号收尾，悬停看完整原因）
          row.failCount > 0
            ? h('span', {
              style: {
                color: row.usableCount === 0
                  ? 'var(--dsw-alias-state-error-primary)'
                  : 'var(--dsw-alias-state-warn-primary)',
                fontSize: 11, whiteSpace: 'nowrap',
                overflow: 'hidden', textOverflow: 'ellipsis',
                textAlign: 'left',
              },
              title: (row.failWhy?.detail || '') + `（共 ${row.failCount} 个模型失败）`,
            }, `${row.failCount}失败·${row.failWhy?.label ? errLabel(row.failWhy.label) : ''}`)
            : h('span', { style: {} }, ''),

          // 列3：可用数（一行，右侧对齐）
          h('span', {
            style: {
              textAlign: 'right', fontSize: 11.5,
              fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            },
          }, `${row.usableCount}/${row.modelCount} 可用`),

          // 列3：剩余积分（固定 92px，右侧对齐，超长截断）
          (() => {
            const has = row.credits != null;
            const zero = has && row.credits === 0;
            const unit = unitLabel(row.creditUnit);
            return h('span', {
              style: {
                textAlign: 'right', fontSize: 11.5,
                fontVariantNumeric: 'tabular-nums',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                color: !has
                  ? 'var(--dsw-alias-label-tertiary)'
                  : zero
                    ? 'var(--dsw-alias-state-warn-primary)'
                    : 'var(--dsw-alias-label-secondary)',
              },
              title: has
                ? `剩余 ${row.credits}${unit ? ' ' + unit : ''}`
                  + (row.creditLive ? '（实时查询）' : '（来自缓存）')
                : '未读到该渠道的积分信息',
            },
              has ? fmtCredits(row.credits) : '—',
              has && unit ? h('span', {
                style: { marginLeft: 3, fontSize: 10, opacity: .75 },
              }, unit) : null,
            );
          })(),

          // 列4：最快延迟（固定 64px，右侧对齐）
          row.best
            ? h('span', {
              style: {
                ...S.mono, textAlign: 'right',
                color: 'var(--dsw-alias-state-success-primary)',
                whiteSpace: 'nowrap',
              },
            }, fmtMs(row.best.avg))
            : h('span', { style: { ...S.mono, textAlign: 'right', opacity: .4 } }, '—'),
        ),
        open ? h('div', {
          style: {
            borderTop: '1px solid var(--dsw-alias-border-l1)',
            background: 'transparent',
          },
        },
          h('div', { style: { ...S.row, ...S.dim, fontSize: 11, borderTop: 'none' } },
            h('span', null, '模型'),
            h('span', { style: { textAlign: 'right' } }, '平均'),
            h('span', { style: { textAlign: 'right' } }, '最差'),
            h('span', { style: { textAlign: 'right' } }, '抖动'),
            h('span', { style: { textAlign: 'center' } }, '等级'),
          ),
          shown.map(m => {
            const [mlv, mlabel] = grade(m);
            return h('div', { key: m.model, style: S.row },
              h('span', { style: S.mono, title: m.model },
                m.model.includes('/') ? m.model.split('/').slice(1).join('/') : m.model),
              h('span', { style: { textAlign: 'right', ...S.mono } }, fmtMs(m.avg)),
              h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } }, fmtMs(m.worst)),
              h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } },
                m.jitter ? m.jitter.toFixed(1) + '×' : '—'),
              h('span', { style: { textAlign: 'center' } },
                h(Pill, { level: mlv, label: mlabel })),
            );
          }),

          // 不可用模型：默认折叠成一行，点击展开明细
          deadModels.length
            ? h('div', null,
              // 汇总行
              h('div', {
                style: {
                  ...S.row,
                  gridTemplateColumns: '1fr auto',
                  cursor: 'pointer',
                  color: 'var(--dsw-alias-state-error-primary)',
                  fontSize: 11.5,
                },
                onClick: e => { e.stopPropagation(); onToggleFailed(); },
                title: '点击查看这些模型失败的具体原因',
              },
                h('span', null,
                  `${failedOpen ? '▾' : '▸'} ${deadModels.length} 个模型不可用`),
                h('span', { style: { textAlign: 'right', opacity: .8 } },
                  failedOpen ? '收起' : '查看原因'),
              ),
              // 展开后的失败模型明细
              failedOpen
                ? deadModels.map(m => h('div', {
                  key: m.model,
                  style: { ...S.row, opacity: .8 },
                },
                  h('span', { style: { ...S.mono, opacity: .7 }, title: m.model },
                    m.model.includes('/') ? m.model.split('/').slice(1).join('/') : m.model),
                  h('span', { style: { textAlign: 'right', ...S.mono } }, '—'),
                  h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } }, '—'),
                  h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } }, '—'),
                  h('span', { style: { textAlign: 'center' } },
                    h('span', {
                      style: {
                        color: 'var(--dsw-alias-state-error-primary)',
                        fontSize: 11, whiteSpace: 'nowrap',
                        overflow: 'hidden', textOverflow: 'ellipsis',
                        display: 'inline-block', maxWidth: '100%', verticalAlign: 'middle',
                      },
                      title: m.mainErr || '全部请求失败',
                    }, errLabel(m.mainErr || '失败'))),
                ))
                : null,
            )
            : null,

          // 空列表只在"真正没样本"时提示
          !shown.length && !deadModels.length
            ? h('div', { style: { ...S.dim, padding: '10px 12px', fontSize: 12 } },
              '该渠道还没有采样数据')
            : null,
        ) : null,
      );
    }

    /** 模型明细表（同样是模块级组件，理由见 ChannelCard 注释） */
    function ModelTable({ rows }) {
      const shown = rows;
      if (!shown.length) {
        return h('div', { style: { ...S.dim, padding: 24, textAlign: 'center', fontSize: 12 } },
          '还没有数据，点「立即采样」开始');
      }
      return h('div', { style: S.card },
        h('div', {
          style: {
            ...S.row, ...S.dim, fontSize: 11,
            gridTemplateColumns: '1fr 74px 62px 46px 56px',
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        },
          h('span', null, '模型'),
          h('span', { style: { textAlign: 'right' } }, '平均'),
          h('span', { style: { textAlign: 'right' } }, '最差'),
          h('span', { style: { textAlign: 'right' } }, '抖动'),
          h('span', { style: { textAlign: 'center' } }, '等级'),
        ),
        shown.map(m => {
          const [lv, label] = grade(m);
          // 全失败的模型：直接用红色原因标签，替代灰色的"不可用" Pill
          const isDead = m.n === 0;
          return h('div', { key: m.model, style: { ...S.row, opacity: isDead ? 0.72 : 1 } },
            h('span', { style: { ...S.mono, overflow: 'hidden', textOverflow: 'ellipsis', opacity: isDead ? 0.6 : 1 }, title: m.model },
              m.model),
            h('span', { style: { textAlign: 'right', ...S.mono } }, fmtMs(m.avg)),
            h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } }, fmtMs(m.worst)),
            h('span', { style: { textAlign: 'right', ...S.dim, ...S.mono } },
              m.jitter ? m.jitter.toFixed(1) + '×' : '—'),
            h('span', { style: { textAlign: 'center' } },
              isDead
                ? h('span', {
                  style: {
                    color: 'var(--dsw-alias-state-error-primary)',
                    fontSize: 11, whiteSpace: 'nowrap',
                    overflow: 'hidden', textOverflow: 'ellipsis',
                    display: 'inline-block', maxWidth: '100%', verticalAlign: 'middle',
                  },
                  title: m.mainErr || '全部请求失败',
                }, errLabel(m.mainErr || '失败'))
                : h(Pill, { level: lv, label })),
          );
        }),
      );
    }

      const body = view === 'channel'
        ? (shownChannels.length
          ? h('div', null,
            // 1) 有可用模型的渠道：正常展示
            liveChannels.map(row => h(ChannelCard, {
              key: row.provider,
              row,
              onlyUsable,
              open: expanded.has(row.provider),
              onToggle: () => toggleChannel(row.provider),
              failedOpen: failedExpanded.has(row.provider),
              onToggleFailed: () => toggleFailed(row.provider),
            })),

            // 2) 全部不可用的渠道：折叠成一行，点击才展开
            deadChannels.length
              ? h('div', { style: { ...S.card, marginTop: liveChannels.length ? 10 : 0 } },
                h('div', {
                  style: {
                    ...S.cardHd,
                    // 栅格/内边距全部继承 cardHd（5 列 + 7px 12px），不覆盖列定义：
                    // 这样「展开」能落在和第 5 列（延迟）同一条右边缘上，
                    // 整行的 padding、行盒、列位置都与上面每一行同源。
                    color: 'var(--dsw-alias-state-error-primary)',
                    // 行盒写死 17px：普通行没有显式字号，13px 字在默认行高下
                    // 撑出的行盒就是 17px。写死它，整行 = 7 + 17 + 7 = 31px，
                    // 与上面每一行严格等高 —— 这里对的是**行盒**，不是字号。
                    lineHeight: '17px',
                  },
                  onClick: () => setDeadGroupOpen(o => !o),
                  title: '这些渠道的模型全部不可用，点击展开',
                },
                  h('span', {
                    style: {
                      display: 'inline-flex', alignItems: 'center', gap: 6,
                      // 字号比渠道名（13px）小一档：13px 的拉丁字母视觉体量明显
                      // 小于同 px 的中文，中文沿用 13px 会压过整张列表。
                      fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap',
                    },
                  },
                    // 箭头与普通渠道行同规格（11px）
                    h('span', { style: { fontSize: 11, fontWeight: 400 } }, deadGroupOpen ? '▾' : '▸'),
                    h('span', null, `${deadChannels.length} 个渠道全部不可用`),
                  ),
                  // 固定落在第 5 列、右对齐：与上面各行的「延迟」列同一右边缘
                  h('span', {
                    style: {
                      gridColumn: '5', justifySelf: 'end',
                      fontSize: 11.5, fontWeight: 400, opacity: .8,
                    },
                  },
                    deadGroupOpen ? '收起' : '展开'),
                ),
                deadGroupOpen
                  ? h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                    deadChannels.map(row => h(ChannelCard, {
                      key: row.provider,
                      row,
                      onlyUsable,
                      open: expanded.has(row.provider),
                      onToggle: () => toggleChannel(row.provider),
                      failedOpen: failedExpanded.has(row.provider),
                      onToggleFailed: () => toggleFailed(row.provider),
                    })))
                  : null,
              )
              : null,
          )
          : h('div', { style: { ...S.dim, padding: 24, textAlign: 'center', fontSize: 12 } },
            onlyUsable && channelRows.length
              ? '没有可用渠道 —— 取消勾选「只看可用」可查看全部'
              : '还没有数据，点「立即采样」开始'))
        : h(ModelTable, {
          rows: onlyUsable ? shownModels.filter(m => m.n > 0) : shownModels,
        });

      return h('div', { style: PANEL_ROOT }, head, body,
        h('div', { style: { ...S.dim, fontSize: 11, padding: '10px 16px 24px', lineHeight: 1.6 } },
          '平均 = 去掉最慢一次后的首字延迟；最差 = 最近最慢的一次；抖动 = 最差 ÷ 平均。',
          h('br'),
          '推荐：平均 <1s 且抖动 <2×　可用：平均 <5s 且抖动 <6×　慢：平均 ≥5s　不稳：抖动 ≥6×',
        ),
      );
    }

    // ───────────────────────── 注册 ─────────────────────────
    // 导航行图标：sidebar.panellist 的注册项组件接收 { size }，
    // 尺寸由侧栏按展开/折叠态传入（展开 16 / 折叠 18）。
    // ───────────────────────── 注册 ─────────────────────────
    /**
     * 错误边界：渲染期抛出的任何异常都显示成可见的文本 + 堆栈。
     *
     * 为什么需要：slot 渲染失败时宿主只留一片空白，用户看不到原因，也没法反馈。
     * 把错误摆在面板上，至少能直接截图定位。
     */
    class PanelErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { err: null, info: null };
      }
      static getDerivedStateFromError(err) {
        return { err };
      }
      componentDidCatch(err, info) {
        console.error('[model-monitor] 面板渲染失败:', err, info);
        this.setState({ info });
      }
      render() {
        const { err, info } = this.state;
        if (err) {
          return h('div', { style: { ...PANEL_ROOT, padding: 20, fontFamily: 'ui-monospace, monospace', fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' } },
            h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '监控面板渲染失败'),
            h('div', { style: { marginBottom: 10 } }, String(err?.message ?? err)),
            h('pre', { style: { whiteSpace: 'pre-wrap', opacity: .7, fontSize: 11, lineHeight: 1.5 } },
              String(err?.stack ?? '').slice(0, 1200)),
            info?.componentStack
              ? h('pre', { style: { whiteSpace: 'pre-wrap', opacity: .55, fontSize: 11, marginTop: 10 } },
                info.componentStack.slice(0, 1200))
              : null,
            h('button', {
              style: { marginTop: 14, padding: '5px 12px', borderRadius: 6, cursor: 'pointer' },
              onClick: () => this.setState({ err: null, info: null }),
            }, '重试'),
          );
        }
        return this.props.children;
      }
    }

    /** 包一层错误边界再渲染面板 */
    function PanelBoundary() {
      return h(PanelErrorBoundary, null, h(MonitorPanel));
    }

    /**
     * 侧栏导航图标（16 / 折叠态 18）。
     *
     * 图形与 icon.svg 相同：显示器 + 折线图（延迟曲线）。
     * 语义直白 —— 屏幕上一条速度曲线，就是"监控响应速度"本身。
     *
     * 尺寸对齐其他插件：16 设计系里含描边宽 10.1（占 63.1%），
     * 与 dsh-providers-hub 的 63.2%、dsh-better-sidebar 的 63.9% 完全一致。
     *
     * 笔画按 16 设计系给（1.1），不是照搬 36 设计系的 2.46 —— 缩放比不同，
     * 直接抄会让小尺寸粗一倍。
     *
     * ⚠️ 16px 下屏幕内框只有十几像素，折线必须够宽才看得出"曲线"。
     * 试过按 36 版等比缩小（框 9×5.9、折线 6 点），全部糊成一团 ——
     * 每段折线不到 2px，抗锯齿直接抹平。
     * 所以小尺寸版单独调：屏幕框略微加宽、拉扁，折线只留 4 个拐点、
     * 幅度撑满内框。它和 36 版不是严格等比，但**图形语言一致**
     * （显示器 + 锯齿曲线 + 立柱 + 底座），这才是图标缩放的正常做法。
     *
     * 总宽控制在 10.1（占 63%），与 dsh-providers-hub 的 63.2%、
     * dsh-better-sidebar 的 63.9%、本插件 App 版的 63.5% 一致。
     */
    function MonitorIcon({ size }) {
      const s = size ?? 16;
      return h('svg', {
        viewBox: '0 0 16 16', width: s, height: s, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.1,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        // 显示器外框（略加宽拉扁，为折线留出可辨空间）
        h('rect', { x: 3.0, y: 2.9, width: 10.0, height: 6.2, rx: 1.4 }),
        // 折线：低 → 高 → 低 → 中高，幅度撑满内框
        h('path', { d: 'M4.9 7.3 L7.3 4.8 L9.5 7.1 L11.1 5.7' }),
        // 立柱
        h('path', { d: 'M8 9.1 V10.5' }),
        // 底座
        h('path', { d: 'M5.2 10.5 H10.8' }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 单条注册失败不得拖垮整个插件：逐条 try/catch，并在控制台留下可查的证据。
        const safe = (name, fn) => {
          try {
            const d = fn();
            console.log(`[model-monitor] ✓ ${name}`);
            return d;
          } catch (e) {
            console.error(`[model-monitor] ✗ ${name}:`, e);
            return undefined;
          }
        };

        // 1) 左侧导航的入口行。
        //    label 必须是函数（宿主按需调用取当前语言文案），传字符串会让读取方
        //    调用一个非函数并抛错，异常被 slots.inject 的 effect 吞掉 ⇒ 图标不出现。
        safe('sidebar.panellist', () => ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'model-monitor',
            order: 20,
            label: () => '模型监控',
          }, MonitorIcon)));

        // 2) 主面板：key 必须与上面的 panellist id 完全一致。
        //    外面套一层错误边界：渲染抛错时显示具体堆栈，而不是留一片空白。
        safe('main', () => ctx.slots.inject('main', () =>
          ctx.slots.register({
            name: 'main',
            key: 'model-monitor',
          }, PanelBoundary)));
      },
    };
  },
});
