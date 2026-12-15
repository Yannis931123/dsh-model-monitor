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

    // ───────────────────────── 趋势迷你图（Spark） ─────────────────────────
    /**
     * 迷你趋势图的尺寸与取点规则。
     *
     * 54×14 沿用原 Spark 的尺寸：表格行高约 28px，14px 的图正好居中且不撑高行。
     *
     * 只取最近 16 个点，而不是全部 30 个：54px 宽画 30 个点，点间距 1.8px，
     * 相邻点的连线会糊成一条色带；16 个点约 3.4px 间距，转折还看得清。
     * 这是「16px 可辨性」教训的直接应用 —— 小尺寸下信息量要主动做减法，
     * 只回答"在变快还是变慢"，绝对量级交给旁边的「平均」列。
     *
     * SPARK_PAD：上下各留 1px，1.5px 描边不会被 viewBox 边缘切掉半条。
     */
    const SPARK_W = 54;
    const SPARK_H = 14;
    const SPARK_PAD = 1;
    const SPARK_MAX = 16;

    /**
     * 取出可画的 ttft 序列。
     *
     * ⚠️ 只画**成功样本**（`modelStats` 的 `history` 已过滤过 ok）：
     * 失败样本的 ttft 是"报错前花掉的时间"（常常只有几毫秒，见真实数据里
     * magicrew/* 全是 2~20ms 的失败样本），混进来会把趋势画成一条毫无意义
     * 的锯齿，还会把真实延迟的起伏压平。
     *
     * 过滤 `Number.isFinite`：`trae/qwen3.8-flash` 这类超时样本的 ttft 是
     * null，直接参与算术会得到 NaN，SVG 的 `d` 属性会静默失效 ⇒ 折线凭空消失。
     */
    const sparkPoints = history => (history || [])
      .slice(-SPARK_MAX)
      .map(p => p && p.ttft)
      .filter(v => v != null && Number.isFinite(v));

    /**
     * 窗口统计：极值 / 均值 / 趋势方向。
     *
     * 不足 2 个点返回 null —— 一个点连不成线，趋势也无从谈起（调用方据此
     * 退化成占位符，而不是画一条 0 长度的线）。
     *
     * 趋势判定用「后半段均值 ÷ 前半段均值」，而不是「最后一点 ÷ 第一点」：
     * 本项目的抖动动辄几十倍（真实数据里 620ms → 62656ms 都有），只看首尾
     * 两个点会被单次抖动带偏，把"随机抖动"误判成"持续变慢"。半段均值是
     * 一个轻量的平滑，抗噪且不需要额外状态。
     *
     * 阈值 ±15%（≈ 1.15 / 0.87）：采样噪声本身就在这个量级，阈值再紧会
     * 让颜色每 10 秒翻一次，用户反而读不出信号。
     */
    const sparkStats = pts => {
      if (!Array.isArray(pts) || pts.length < 2) return null;
      let min = Infinity, max = -Infinity, sum = 0;
      for (const v of pts) {
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
      }
      const mean = sum / pts.length;
      const half = Math.max(1, Math.floor(pts.length / 2));
      const avgOf = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
      const head = avgOf(pts.slice(0, half));
      const tail = avgOf(pts.slice(pts.length - half));
      const ratio = head > 0 ? tail / head : 1;
      const trend = ratio >= 1.15 ? 'slower' : ratio <= 0.87 ? 'faster' : 'flat';
      return { n: pts.length, min, max, mean, trend, ratio };
    };

    /**
     * 数值 → SVG 纵坐标。
     *
     * ⚠️ 纵向**不做**"从 0 起算"的等比缩放，而是把 [min, max] 铺满整个
     * 可用高度：同一模型的 ttft 可能全落在 300~340ms，按 0~340 缩放会压成
     * 一条直线，什么也看不出。铺满后"形状"永远可见，量级由「平均」列表达。
     *
     * ⚠️ rng === 0（整段完全持平）单独处理，放在垂直中心而不是算式的
     * 自然结果（贴底 y = 13）。贴底的直线会被读成"很慢且没有数据"，
     * 而持平其实是"稳定"，语义完全不同 —— 这个 case 在真实数据里很常见
     * （同一个模型连续几轮 ttft 差值不到 1ms）。除法也顺便避开了除零。
     */
    const sparkY = (v, min, rng) => rng === 0
      ? SPARK_H / 2
      : SPARK_PAD + (SPARK_H - SPARK_PAD * 2) * (1 - (v - min) / rng);

    /** 数值序列 → SVG path 字符串（不足 2 点返回空串，调用方保证不会走到） */
    const sparkPath = pts => {
      if (!Array.isArray(pts) || pts.length < 2) return '';
      const min = Math.min(...pts);
      const rng = Math.max(...pts) - min;
      return pts.map((v, i) => {
        const x = (i / (pts.length - 1)) * SPARK_W;
        return `${i ? 'L' : 'M'}${x.toFixed(1)},${sparkY(v, min, rng).toFixed(1)}`;
      }).join(' ');
    };

    /**
     * 从 `meta.lastCleanup` 里解析「本轮本来会关掉哪些」。
     *
     * ⚠️ 后端字段**尚未定稿**，所以这里做形状容错，而不是假设一种写法。
     * 目前吞下三种合理形状（后端最终选哪种都不用改前端）：
     *   a) `[{ provider: 'trae', modelIds: ['kimi-k3', ...] }]`  ← 首选，与
     *      Jet Hub 的 `model.setDisabledMany` 入参同构，直接可回放；
     *   b) `[{ provider: 'trae', model: 'kimi-k3' }]`           一个对象一个模型；
     *   c) `['trae/kimi-k3', ...]`                              纯字符串数组。
     *
     * 任何解析不了的条目都**跳过而不是抛错**：这只是个预览提示，
     * 少显示一行远好过把整个面板打成错误页。
     *
     * 返回 { count, entries }：count 用于一行摘要，entries 用于悬停时列举。
     * 全部为空时返回 null，调用方据此不渲染这一行。
     */
    const readWouldDisable = cleanup => {
      const raw = cleanup?.wouldDisable;
      if (!Array.isArray(raw) || !raw.length) return null;
      const entries = [];
      for (const item of raw) {
        if (typeof item === 'string') {
          // c) 字符串形式：'provider/model'，没有斜杠就没法归属渠道，跳过
          const slash = item.indexOf('/');
          if (slash > 0) entries.push({ provider: item.slice(0, slash), model: item.slice(slash + 1) });
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const provider = typeof item.provider === 'string' ? item.provider : null;
        // a) modelIds 数组：展开成多条，便于按"条数"统计
        if (Array.isArray(item.modelIds)) {
          for (const id of item.modelIds) {
            if (typeof id === 'string') entries.push({ provider, model: id });
          }
          continue;
        }
        // b) 单个 model 字段（有的实现会写 modelId，一并兼容）
        const model = typeof item.model === 'string'
          ? item.model
          : (typeof item.modelId === 'string' ? item.modelId : null);
        if (model) entries.push({ provider, model });
      }
      if (!entries.length) return null;
      return { count: entries.length, entries };
    };

    /**
     * 趋势配色。
     *
     * 变慢 → error（红），变快 → success（绿），持平 → business（原来的蓝）。
     * 持平不用红/绿是刻意的：颜色只有两种极性，硬把"没变化"塞进其中一边
     * 会制造假信号。用蓝色作中性态，同时保留原 Spark 的观感。
     *
     * 全部走语义 token，不写死色值 —— 深浅主题各自取到合适的一档。
     */
    const SPARK_COLOR = {
      slower: 'var(--dsw-alias-state-error-primary)',
      faster: 'var(--dsw-alias-state-success-primary)',
      flat: 'var(--dsw-alias-state-business-primary)',
    };

    /**
     * 迷你趋势图（54×14）。
     *
     * 视觉规格刻意保守 —— 只有三样东西：
     *   1) 一条 1.5px 折线，颜色表达整体趋势方向；
     *   2) 一条 1px 虚线 = 窗口均值，作为"当前水位"的参照物；
     *   3) 折线相对虚线的上下位置，直观说明这一轮比平均快还是慢。
     *
     * 没有网格线、没有数据点、没有坐标轴：14px 高塞这些会糊成一团（本项目
     * 已经因为"小尺寸塞太多"返工过好几次）。
     *
     * 悬停提示用原生 `title`，且挂在**外层 span** 上而不是 svg 上：
     * SVG 的 `title` 属性不是标准 tooltip 机制（要写成子元素 `<title>`），
     * 挂在 span 上浏览器行为一致。这样也完全不需要 hover state，
     * 面板每 10 秒轮询重渲染时不会有任何交互态丢失或闪烁。
     */
    function Spark({ history }) {
      const pts = sparkPoints(history);
      const st = sparkStats(pts);

      // 少于 2 个点不画折线（单点连不成趋势）。
      // 占位从原来的「·」改成一根灰色小横线：圆点在 12px 字号里几乎看不见，
      // 横线能明确表达"这里有一栏、但暂时没有趋势"，也不会让人以为列错位。
      if (!st) {
        return h('span', {
          title: pts.length === 1
            ? '只有 1 次成功采样，还连不成趋势'
            : '还没有成功采样，画不出趋势',
          style: {
            display: 'inline-block', position: 'relative',
            width: SPARK_W, height: SPARK_H, flexShrink: 0,
          },
        }, h('span', {
          style: {
            position: 'absolute', left: 0, right: 0, top: (SPARK_H - 1) / 2,
            height: 1, background: 'var(--dsw-alias-border-l1)',
          },
        }));
      }

      const min = st.min;
      // 传的是**真实**的 rng（可能是 0），由 sparkY 自己决定持平怎么画；
      // 这里不能再 `|| 1`，否则均值虚线会和折线落在不同的纵坐标上。
      const rng = st.max - st.min;
      const meanY = sparkY(st.mean, min, rng);
      const color = SPARK_COLOR[st.trend] || SPARK_COLOR.flat;
      // 提示文案同时给出极值、均值和方向，省得用户自己心算
      const tip = [
        `最近 ${st.n} 次：最快 ${fmtMs(st.min)} / 最慢 ${fmtMs(st.max)}`,
        `平均 ${fmtMs(st.mean)}`,
        st.trend === 'slower'
          ? `后半段比前半段慢 ${Math.round((st.ratio - 1) * 100)}%`
          : st.trend === 'faster'
            ? `后半段比前半段快 ${Math.round((1 - st.ratio) * 100)}%`
            : '前后基本持平',
      ].join('\n');

      return h('span', {
        title: tip,
        style: {
          display: 'inline-flex', alignItems: 'center',
          width: SPARK_W, height: SPARK_H, flexShrink: 0,
        },
      },
        h('svg', {
          width: SPARK_W, height: SPARK_H, viewBox: `0 0 ${SPARK_W} ${SPARK_H}`,
          'aria-hidden': true, style: { display: 'block', overflow: 'visible' },
        },
          // 均值虚线先渲染，让折线压在它上面：转折点比参照线重要
          h('line', {
            x1: 0, x2: SPARK_W, y1: meanY, y2: meanY,
            stroke: 'var(--dsw-alias-label-tertiary)',
            strokeWidth: 1, strokeDasharray: '2 2', opacity: .55,
          }),
          h('path', {
            d: sparkPath(pts), fill: 'none',
            stroke: color, strokeWidth: 1.5, opacity: .9,
            strokeLinejoin: 'round', strokeLinecap: 'round',
          }),
        ),
      );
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
        // 模型明细行的栅格（ModelTable 表头与 ChannelCard 展开列表共用）。
        // 列：模型(1fr) 趋势(54px) 平均(74px) 最差(62px) 抖动(46px) 等级(56px)
        //
        // 为什么「趋势」紧跟模型名、而不是放到最右边：
        //   · 读一行的顺序是"这是谁 → 它怎么变 → 它有多快 → 能不能用"，
        //     趋势属于"定性"判断，和模型名同属左脑的一簇；
        //   · 平均/最差/抖动 三列都是同一量纲的数字，把它们连在一起才方便
        //     竖向扫读比较，中间插一张图会打断这组对齐。
        // 54px 正好是 Spark 的宽度；再窄折线的转折就糊了。
        display: 'grid',
        gridTemplateColumns: `1fr ${SPARK_W}px 74px 62px 46px 56px`,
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
      // 被本插件自动禁用、当前仍处于关闭态的模型清单（`provider/modelId`）。
      // 后端在 /samples 里返回 `autoDisabled`；这里用可选链兜底成空数组，
      // 后端还没上线时按钮显示 0 并置灰，而不是报错。
      const [autoDisabled, setAutoDisabled] = useState([]);
      // 「全部开回」的确认对话框是否打开。用 state 而不是 window.confirm：
      // 原生 confirm 会阻塞宿主的事件循环，面板在这种高频轮询场景下容易被
      // 宿主判定为卡死；自绘对话框还能把"要恢复哪些"一次列清楚。
      const [restoreAsk, setRestoreAsk] = useState(false);
      // 恢复请求进行中：期间禁用按钮，避免连点发出多次 RPC
      const [restoring, setRestoring] = useState(false);
      // 最近一次恢复结果的一句话回执（成功/失败都显示，失败要让用户看见）
      const [restoreNote, setRestoreNote] = useState(null);
      // 「本轮改动」通知条是否展开。默认收起：大多数轮次只动一两个模型，
      // 展开会占掉半屏。放在父级而不是组件内部，理由同 ChannelCard 的
      // 展开状态 —— 面板每 10 秒轮询重建，内部 state 会被重置成初始值。
      const [cleanupOpen, setCleanupOpen] = useState(false);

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
          // 自动禁用清单：后端字段名尚未最终定稿，用可选链兜底。
          // 只认数组，其它类型（undefined / null / 意外字符串）一律当空清单，
          // 免得 `.length` 在渲染期抛错把整张面板打挂。
          setAutoDisabled(Array.isArray(j.autoDisabled) ? j.autoDisabled : []);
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

      /**
       * 干跑开关。
       *
       * ⚠️ 采用**乐观更新**（先改本地、再发请求），而不是等 /settings 回包：
       * 这个开关旁边就是"会/不会改配置"的说明文字，如果点下去要等一个
       * 往返才变色，用户很容易在等待期里再点一次，两次相反的写入竞态
       * 会让最终状态不可预测。先本地生效，失败时回滚并报错，交互上更稳。
       *
       * 回滚时按 `prev` 精确还原（而不是简单取反）：期间可能已被别处改过。
       */
      const setDryRun = useCallback(async on => {
        const prev = settings.autoDisableDryRun === true;
        setSettings(s => ({ ...s, autoDisableDryRun: on }));
        setRestoreNote(null);
        try {
          const res = await fetch(`${PROXY}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...settings, autoDisableDryRun: on }),
          });
          const j = await res.json().catch(() => null);
          if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
          // 以后端回显为准：后端可能因为不支持该字段而原样丢弃，
          // 这时 UI 必须跟着退回"未开启"，不能自己维持一个假的开启态。
          if (j?.settings) setSettings(j.settings);
          // 打开了、但后端回显里没有这个字段 ⇒ 后端还没实现。
          // 必须明说：否则用户以为在干跑，后端却照旧真改配置 —— 这正是
          // 这个功能要防的事故。宁可显示"未生效"也不能假装成功。
          if (on && j?.settings?.autoDisableDryRun !== true) {
            setRestoreNote({
              ok: false,
              text: '后端还不支持干跑模式，开关未生效（配置仍会被真实修改）',
            });
          }
        } catch (e) {
          setSettings(s => ({ ...s, autoDisableDryRun: prev }));
          setError(`切换干跑模式失败：${e.message}`);
        }
      }, [settings]);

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

      /**
       * 「全部开回」：把本插件自动关掉的模型一次性恢复。
       *
       * 为什么要单独一个接口而不是复用 /settings：恢复是一次性动作（动词），
       * 而 /settings 是幂等的状态写入，混在一起会让"设置"接口产生副作用。
       *
       * 为什么必须容错 404：后端接口由另一路并行开发，面板可能先上线。
       * 这里对 404 单独给一句人话提示（而不是把 `HTTP 404` 甩给用户），
       * 并且**不把它当成错误横幅** —— 这不是采样失败，不该染红整块面板。
       *
       * 请求体带上 models 数组：即使后端最终改成"只恢复指定的"，也能工作；
       * 若后端忽略请求体按"恢复全部"实现，同样正确。两种实现都能兼容。
       */
      const restoreAll = useCallback(async () => {
        setRestoreAsk(false);
        setRestoring(true);
        setRestoreNote(null);
        try {
          const res = await fetch(`${PROXY}/restore`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ models: autoDisabled, all: true }),
          });
          // 404/501：后端还没实现，属于"预期内的缺失"，单独处理
          if (res.status === 404 || res.status === 501) {
            setRestoreNote({
              ok: false,
              text: '后端还没有 /restore 接口（HTTP ' + res.status + '），暂时无法一键恢复',
            });
            return;
          }
          let j = null;
          try { j = await res.json(); } catch { /* 空响应体按成功处理，见下 */ }
          if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
          // 成功：后端可能回 { restored: N }，也可能什么都不回，取到啥显示啥
          const n = typeof j?.restored === 'number' ? j.restored : autoDisabled.length;
          setRestoreNote({ ok: true, text: `已恢复 ${n} 个模型` });
          // 立刻重新拉一次，让清单/按钮计数跟上（后端也会在下一轮刷新，但这里不等）
          await loadFromHost();
        } catch (e) {
          setRestoreNote({ ok: false, text: `恢复失败：${e.message}` });
        } finally {
          setRestoring(false);
        }
      }, [autoDisabled, loadFromHost]);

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

          // ── 干跑模式 ──
          // 只在「自动禁用」打开时有意义：关掉自动禁用后，这个开关是空转的，
          // 所以相应地置灰，避免用户以为它在起作用。
          (() => {
            const adOff = settings.autoDisable === false;
            // ⚠️ 只认严格的 true：后端在旧版本里不返回这个字段，此时**不能**
            // 默认当成"已开启干跑" —— 那会在 UI 上承诺"不会改配置"，
            // 而后端其实照旧真改，是最危险的一种谎报。宁可显示成"未开启"。
            const dry = settings.autoDisableDryRun === true;
            return h('label', {
              style: {
                display: 'flex', alignItems: 'center', gap: 4, fontSize: 12,
                cursor: adOff ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap',
                opacity: adOff ? .45 : 1,
                // 开启时整条标签染成告警色以外的强调色，让"现在是预览态"一眼可见
                color: dry && !adOff
                  ? 'var(--dsw-alias-state-business-primary)'
                  : 'var(--dsw-alias-label-tertiary)',
              },
              title: adOff
                ? '先打开「自动禁用失败模型」，干跑模式才有意义'
                : (dry
                  ? '干跑中：每轮只计算"本来要关哪些"，不会写入 Jet Hub 配置'
                  : '开启后只预览，不修改 Jet Hub 配置'),
            },
              h('input', {
                type: 'checkbox',
                checked: dry,
                disabled: adOff,
                onChange: e => setDryRun(e.target.checked),
              }),
              '干跑模式',
              // 明确写出副作用差异。只用颜色或图标表达"当前不改配置"，
              // 在 12px 字号下几乎读不出来 —— 这句话必须留在界面上。
              dry && !adOff
                ? h('span', { style: { opacity: .85 } }, '（只预览，不改配置）')
                : h('span', { style: { opacity: .7 } }, '（会真实改配置）'),
            );
          })(),

          // ── 全部开回 ──
          // 计数直接显示在按钮文字里：用户点之前就知道会影响几个模型，
          // 不用先点开确认框才知道。为 0 时置灰，省掉一次必然空转的点击。
          (() => {
            const n = autoDisabled.length;
            const disabled = restoring || n === 0;
            return h('button', {
              style: {
                ...S.btn,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? .5 : 1,
                whiteSpace: 'nowrap',
              },
              disabled,
              onClick: () => { setRestoreNote(null); setRestoreAsk(true); },
              title: n
                ? `把本插件自动关闭的 ${n} 个模型全部恢复启用（不碰你手工禁用的）`
                : '当前没有本插件自动关闭的模型',
            }, restoring ? '恢复中…' : `全部开回（${n}）`);
          })(),
        ),

        // 状态行：说明数据来源与当前采样模式
        h('div', { style: { ...S.dim, fontSize: 11.5, marginBottom: 10, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'baseline' } },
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
          // 自动禁用的最近一次结果。
          //
          // ⚠️ 这里**不再显示「关 N 开 N」的数字** —— 下面那个可点的
          // 「本轮改动 N」条已经带了同样的数字，两处并排就是重复。
          // 状态行只保留这里两个**只有状态行才知道**的内部记账：
          //   skipped = 因渠道不在 Jet Hub 注册表里而跳过禁用的模型数
          //   cleaned = 本轮从 failStreak 里清掉的陈旧计数条数
          // 它们不产生实际配置变更，所以不进通知条。
          meta?.lastCleanup && (meta.lastCleanup.skipped || meta.lastCleanup.cleaned)
            ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
              `· 跳过 ${meta.lastCleanup.skipped || 0} 清理 ${meta.lastCleanup.cleaned || 0}`)
            : null,

          // 干跑预览：「本轮本来会关哪些」。
          // 只在干跑开启时显示 —— 非干跑时那些模型已经真的被关了，摘要里的
          // 「关 N」就是事实，再画一条"本来会关"只会让人以为有两份数据。
          (() => {
            const dryOn = settings.autoDisableDryRun === true && settings.autoDisable !== false;
            if (!dryOn) return null;
            const wd = readWouldDisable(meta?.lastCleanup);
            if (!wd) {
              return h('span', { style: { color: 'var(--dsw-alias-state-business-primary)', opacity: .8 } },
                '· 干跑中：本轮没有需要关闭的模型');
            }
            return h('span', {
              style: { color: 'var(--dsw-alias-state-business-primary)' },
              // 悬停列出具体模型：状态行只有一行，塞不下几十个名字
              title: wd.entries
                .map(e => (e.provider ? `${e.provider}/${e.model}` : e.model))
                .join('\n'),
            }, `· 干跑：本轮本来会关 ${wd.count} 个模型（未写入配置）`);
          })(),

          // 一键回滚的回执：成功/失败都要说，失败尤其要说
          restoreNote
            ? h('span', {
              style: {
                color: restoreNote.ok
                  ? 'var(--dsw-alias-state-success-primary)'
                  : 'var(--dsw-alias-state-error-primary)',
              },
            }, `· ${restoreNote.text}`)
            : null,

          // 「本轮改动」：本轮自动禁用改了哪些模型。
          //
          // 放在状态行**内部**（而不是状态行下方单独一块）——
          // 它和"采样于…""已测 N 个模型"讲的是同一件事：刚才那轮采样发生了什么。
          // 单独占一块夹在状态行和渠道列表之间，会显得两头不靠（第一版的问题）。
          //
          // 展开的明细就地显示在状态行下方，不弹窗、不遮挡列表。
          h(CleanupNotice, {
            cleanup: meta?.lastCleanup,
            expanded: cleanupOpen,
            onToggle: () => setCleanupOpen(o => !o),
          }),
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
     * 「本轮改动」提示 —— 每次采样后自动禁用动了哪些模型。
     *
     * ── 为什么挂在状态行末尾，而不是单独占一块 ──
     * 第一版把它放在工具栏和渠道列表之间，结果看起来很突兀：它夹在两片
     * 列表中间，既不像工具栏的一部分，也不像渠道列表的一部分。
     *
     * 它讲的是"刚才那轮采样发生了什么"，和状态行（采样于…、已测 N 个模型）
     * 是同一类信息 —— 同一时间点、同一批数据的两种描述。所以正确的位置是
     * **状态行的末尾**，作为其中一项，点开就地展开明细。
     *
     * ── 为什么用「点开就地展开」而不是弹窗 ──
     * 采样是定时自动跑的（可能每 30 分钟一次）。弹窗会打断用户正在做的事，
     * 而且关掉后信息就没了。就地展开留在页面上，随时能回看，也不阻挡操作。
     *
     * ── 为什么默认折叠 ──
     * 大多数轮次是「关 0 开 0」或只动一两个，展开会占掉半屏。折叠态只显示
     * 一行摘要，点开才看明细。和下面「全部不可用渠道」的折叠是同一套
     * 交互语言，用户不用重新学。
     *
     * ── 数据来源 ──
     * `meta.lastCleanup.disabledDetail / enabledDetail / failedDetail`，
     * 由后端在每轮 autoDisablePass 结束时写入，只保留最近一轮。
     * 全部用可选链兜底：旧版后端没有这些字段时组件自动不渲染。
     */
    function CleanupNotice({ cleanup, expanded, onToggle }) {
      if (!cleanup) return null;

      const off = Array.isArray(cleanup.disabledDetail) ? cleanup.disabledDetail : [];
      const on = Array.isArray(cleanup.enabledDetail) ? cleanup.enabledDetail : [];
      const bad = Array.isArray(cleanup.failedDetail) ? cleanup.failedDetail : [];

      // 什么都没发生就不打扰。注意 skipped / cleaned 不算"改动"——
      // 它们是内部记账（跳过伪渠道、清过期计数），没有实际配置变更，
      // 只在状态行的统计里出现，不该出现在这里。
      if (!off.length && !on.length && !bad.length) return null;

      // 按渠道归并：明细是逐模型的，一个渠道可能关掉 5 个模型。
      // 直接平铺会刷屏，按渠道分组后一眼能看出"是哪个渠道出了问题"。
      const groupBy = list => {
        const m = new Map();
        for (const it of list) {
          const p = it.provider || '未知';
          if (!m.has(p)) m.set(p, []);
          m.get(p).push(it);
        }
        return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
      };

      const offG = groupBy(off);
      const onG = groupBy(on);
      const badG = groupBy(bad);

      const chip = (label, n, color) => h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 3,
          fontSize: 11, whiteSpace: 'nowrap',
        },
      }, h('span', {
        style: {
          padding: '1px 5px', borderRadius: 4,
          background: `color-mix(in srgb, ${color} 16%, transparent)`,
          color,
          fontVariantNumeric: 'tabular-nums',
        },
      }, `${label}${n}`));

      // 一条渠道一行：渠道名 + 被改的模型（逗号分隔，超长省略，悬停看全量）
      const rows = (groups, color, verb) => groups.map(([prov, items]) => {
        const names = items.map(i => i.model);
        const shown = names.slice(0, 4).join('、');
        const more = names.length > 4 ? ` 等 ${names.length} 个` : '';
        return h('div', {
          key: `${verb}-${prov}`,
          style: {
            display: 'flex', gap: 8, padding: '3px 0',
            alignItems: 'baseline', minWidth: 0,
          },
        },
          h('span', {
            style: { color, flexShrink: 0, fontSize: 11.5, fontWeight: 600 },
          }, `${verb} ${items.length}`),
          h('span', {
            style: {
              ...S.mono, fontSize: 11,
              color: 'var(--dsw-alias-label-secondary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
            // 悬停看完整清单：一行放不下，但用户排查时需要确切名单
            title: `${prov}\n${names.join('\n')}`,
          }, `${vendorOf(prov)} · ${shown}${more}`),
        );
      });

      // 摘要：跟在状态行其余各项之后，用「· 」分隔，和它们同一套语言。
      //
      // ⚠️ 必须**内联**（inline-flex）而不是 block —— 状态行是 flex 容器，
      // 块级元素会独占一行，把「本轮改动」顶到下一行去，又变回突兀的独立一条。
      const summary = h('span', {
        onClick: onToggle,
        style: {
          cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap',
          display: 'inline-flex', alignItems: 'center', gap: 4,
          // 与状态行其他项同一套"可点的次要文字"观感
          color: 'var(--dsw-alias-label-secondary)',
        },
        title: '本轮自动禁用改了哪些模型，点击查看明细',
      },
        h('span', { style: { fontSize: 10, opacity: .7 } }, expanded ? '▾' : '▸'),
        h('span', null, '· 本轮改动'),
        // 干跑时措辞必须变成「将关闭」—— 「关闭」是既成事实的说法，
        // 用在预览上会让人以为配置已经改了。
        off.length ? chip(
          cleanup.dryRun === true ? '将关闭 ' : '关闭 ',
          off.length, 'var(--dsw-alias-state-error-primary)') : null,
        on.length ? chip('恢复 ', on.length, 'var(--dsw-alias-state-success-primary)') : null,
        bad.length ? chip('失败 ', bad.length, 'var(--dsw-alias-state-warn-primary)') : null,
      );

      // 展开的明细：作为兄弟节点渲染在状态行下方（不在 flex 行内）。
      // 用 React.Fragment 包一层：状态行是 flex 容器，明细需要 flexBasis:100%
      // 强制换行独占一行，而摘要要留在行内 —— Fragment 让两者共用同一个父级。
      return h(React.Fragment, null,
        summary,
        expanded
          ? h('div', {
            style: {
              flexBasis: '100%',   // 强制换行，独占一行展示明细
              marginTop: 2, padding: '6px 10px 8px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 6,
              background: 'var(--dsw-alias-bg-layer-2)',
            },
          },
            // 失败排最前：需要用户处理的信息优先
            bad.length
              ? h('div', null,
                h('div', {
                  style: { ...S.dim, fontSize: 11, marginBottom: 2 },
                }, '以下写入失败，可能是 Jet Hub 暂时不可用，下一轮会重试：'),
                rows(badG, 'var(--dsw-alias-state-warn-primary)', '失败'))
              : null,
            off.length
              ? h('div', { style: { marginTop: bad.length ? 6 : 0 } },
                h('div', {
                  style: { ...S.dim, fontSize: 11, marginBottom: 2 },
                }, cleanup.dryRun === true
                  ? `连续失败 ≥ ${cleanup.threshold ?? 3} 轮，干跑模式下**将**关闭（未执行）：`
                  : `连续失败 ≥ ${cleanup.threshold ?? 3} 轮，已在 Jet Hub 里关闭：`),
                rows(offG, 'var(--dsw-alias-state-error-primary)',
                  cleanup.dryRun === true ? '将关闭' : '关闭'))
              : null,
            on.length
              ? h('div', { style: { marginTop: 6 } },
                h('div', {
                  style: { ...S.dim, fontSize: 11, marginBottom: 2 },
                }, '本轮采样成功，已自动恢复：'),
                rows(onG, 'var(--dsw-alias-state-success-primary)', '恢复'))
              : null,
            // 底部提示：区分「真写入」和「干跑预览」。
            // 干跑时绝不能写"已写入" —— 那会让用户以为配置真的变了，
            // 而这个功能存在的全部意义就是"先看再决定"。
            h('div', {
              style: {
                ...S.dim, fontSize: 11, marginTop: 6, paddingTop: 6,
                borderTop: '1px dashed var(--dsw-alias-border-l1)',
              },
            }, cleanup.dryRun === true
              ? '干跑模式：以上都**没有**写入 Jet Hub，配置未改变。关掉干跑后才会真正执行。'
              : '这些改动已写入 Jet Hub。误关了可以点上方「全部开回」撤销。'),
          )
          : null,
      );
    }

    /**
     * 「全部开回」确认对话框。
     *
     * 为什么用自绘遮罩而不是 `window.confirm`：
     *   · 宿主是 Electron 渲染进程，原生 confirm 会阻塞事件循环，正在跑的
     *     10 秒轮询会被卡住，恢复后又一次性涌入，容易触发重复渲染；
     *   · 原生 confirm 只能显示一段纯文本，没法把"将恢复 N 个"做视觉强调，
     *     而这个数字正是防误触的关键信息。
     *
     * 为什么遮罩层必须固定定位并盖满视口：面板根节点是 overflow:auto 的
     * 滚动容器，普通 absolute 会被裁在滚动区里，滚到一半时遮罩只盖住半边。
     *
     * 键盘可达性：Esc 关闭交给 document keydown，遮罩点击关闭，主按钮自动
     * 聚焦（autoFocus），这样只用键盘也能走完"开回"这条路径。
     */
    function RestoreDialog({ count, sample, restoring, onCancel, onConfirm }) {
      useEffect(() => {
        const onKey = e => { if (e.key === 'Escape' && !restoring) onCancel(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onCancel, restoring]);

      const visible = sample.slice(0, 8);

      return h('div', {
        // 遮罩：点半透明区域=取消，是最符合直觉的"退出"手势
        onClick: e => { if (e.target === e.currentTarget && !restoring) onCancel(); },
        style: {
          position: 'fixed', inset: 0, zIndex: 2147483000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          // 用 label-primary 做低透明度遮罩，而不是写死黑色 rgba：
          // 深色主题下黑色遮罩几乎看不见，浅色主题下又可能压得太重
          background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
        },
      },
        h('div', {
          role: 'dialog',
          'aria-modal': true,
          'aria-label': '确认全部开回',
          style: {
            width: 380, maxWidth: 'calc(100vw - 40px)',
            background: 'var(--dsw-alias-card-fill)',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 10, padding: '16px 18px',
            boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
            fontFamily: 'inherit', fontSize: 13,
            color: 'var(--dsw-alias-label-primary)',
          },
        },
          h('div', { style: { fontWeight: 600, fontSize: 14, marginBottom: 8 } }, '全部开回'),
          // 关键数字单独一段并放大：这是用户判断"要不要点确定"的唯一依据
          h('div', { style: { marginBottom: 10, lineHeight: 1.6 } },
            '将恢复 ',
            h('span', {
              style: {
                fontWeight: 700, fontSize: 15,
                color: 'var(--dsw-alias-state-success-primary)',
              },
            }, String(count)),
            ' 个模型。',
          ),
          h('div', {
            style: {
              color: 'var(--dsw-alias-label-tertiary)', fontSize: 11.5,
              lineHeight: 1.6, marginBottom: 10,
            },
          },
            '只恢复本插件自动关闭的模型，你手工禁用的不受影响。',
            '恢复后如果这些模型仍然连不上，下一轮采样会因为连续失败再次被关闭。',
          ),

          // 列举前 8 个：给一次"到底动了谁"的实证，多了就刷屏
          visible.length
            ? h('div', {
              style: {
                maxHeight: 120, overflowY: 'auto',
                border: '1px solid var(--dsw-alias-border-l1)',
                borderRadius: 6, padding: '6px 8px', marginBottom: 12,
                background: 'var(--dsw-alias-bg-layer-2)',
                fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 11.5,
                lineHeight: 1.7,
              },
            },
              visible.map((m, i) => h('div', {
                key: m + ':' + i,
                style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: m,
              }, m)),
              sample.length > visible.length
                ? h('div', { style: { opacity: .6, marginTop: 2 } },
                  `… 另外 ${sample.length - visible.length} 个`)
                : null,
            )
            : null,

          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
            h('button', {
              style: { ...S.btn, cursor: restoring ? 'not-allowed' : 'pointer' },
              disabled: restoring,
              onClick: onCancel,
            }, '取消'),
            h('button', {
              autoFocus: true,
              disabled: restoring,
              onClick: onConfirm,
              style: {
                ...S.btn,
                fontWeight: 500,
                cursor: restoring ? 'not-allowed' : 'pointer',
                color: 'var(--dsw-alias-state-success-primary)',
                border: '1px solid var(--dsw-alias-state-success-primary)',
                // 描边 + 半透明底：与「立即采样」同一套"主操作"语言，
                // 但不用实心填充，避免在深色主题下亮得刺眼
                background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
              },
            }, restoring ? '恢复中…' : `恢复 ${count} 个`),
          ),
        ),
      );
    }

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
        console.log('[model-monitor] 折叠版 UI 已加载（v1.5.1）');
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
            // 「趋势」表头压在 54px 的图列上居中，图是居中的，文字也就居中
            h('span', { style: { textAlign: 'center' } }, '趋势'),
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
              // 趋势列：history 已在 modelStats 里随模型统计一起算好，直接喂给 Spark
              h('span', { style: { display: 'flex', justifyContent: 'center' } },
                h(Spark, { history: m.history })),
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
                  // 不可用模型的 Spark 一定退化成灰色横线（没有成功样本），
                  // 仍然占住这一列，保证整张表纵向对齐不歪。
                  h('span', { style: { display: 'flex', justifyContent: 'center' } },
                    h(Spark, { history: m.history })),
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
            // 列定义已由 S.row 统一提供（含趋势列），这里只换底色
            background: 'var(--dsw-alias-bg-layer-2)',
          },
        },
          h('span', null, '模型'),
          h('span', { style: { textAlign: 'center' } }, '趋势'),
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
            h('span', { style: { display: 'flex', justifyContent: 'center' } },
              h(Spark, { history: m.history })),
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

      return h('div', { style: PANEL_ROOT },
        head,
        body,
        h('div', { style: { ...S.dim, fontSize: 11, padding: '10px 16px 24px', lineHeight: 1.6 } },
          '平均 = 去掉最慢一次后的首字延迟；最差 = 最近最慢的一次；抖动 = 最差 ÷ 平均。',
          h('br'),
          // 图例：把趋势线的三种配色讲清楚。
          // 没有这句，用户只能看到"有时候红有时候绿"，不知道红是"慢"还是"坏"。
          '趋势 = 最近 16 次成功采样的首字延迟折线（只画成功样本）；虚线是这段窗口的平均值。',
          '变慢偏红、变快偏绿、持平为蓝。',
          h('br'),
          '推荐：平均 <1s 且抖动 <2×　可用：平均 <5s 且抖动 <6×　慢：平均 ≥5s　不稳：抖动 ≥6×',
        ),

        // 确认框挂在最外层：只有这里才不受 body 的滚动裁剪影响
        restoreAsk
          ? h(RestoreDialog, {
            count: autoDisabled.length,
            sample: autoDisabled,
            restoring,
            onCancel: () => setRestoreAsk(false),
            onConfirm: restoreAll,
          })
          : null,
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
     * 图形与 icon.svg 相同：圆角方框 + 尖峰折线（速度曲线）。
     *
     * ── 为什么折线要这么大 ──
     * 参考图里折线占外框内区宽 79%，而早期版本只做了 41% ——
     * 框内大片留白，视觉主体（折线）过小，整张图就显得"小一号"。
     * 现在按参考图比例放大折线，并同时放大外框、调细描边。
     *
     * 16 版 = 36 版 × (16/36)：
     *   外框 26 → 11.56，圆角 4.6 → 2.04，描边 1.9 → 0.844
     *   折线 17 → 7.56，描边 2.38 → 1.058
     *
     * ⚠️ 外框描边取 1.0 而非 0.844：16px 画布上低于 1 的描边会被抗锯齿
     * 抹成灰边，框会发虚。折线描边取 1.3（= 1.0 × 1.3），保持与 36 版同比例。
     */
    function MonitorIcon({ size }) {
      const s = size ?? 16;
      return h('svg', {
        viewBox: '0 0 16 16', width: s, height: s, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor',
        strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      },
        // 外框（含描边宽 12.56，占 78.5%）
        h('rect', { x: 2.22, y: 2.22, width: 11.56, height: 11.56, rx: 2.04, strokeWidth: 1.0 }),
        // 折线：低 → 高 → 低 → 中高（与 36 版同比例）
        h('path', { d: 'M4.22 9.41 L6.72 6.33 L9.28 9.67 L11.78 6.73', strokeWidth: 1.3 }),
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
