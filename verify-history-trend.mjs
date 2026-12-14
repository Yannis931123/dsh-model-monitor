/**
 * verify-history-trend.mjs —— 本分支（feat/history-trend）的独立验证脚本
 *
 * 不引入任何测试框架，直接跑 `node verify-history-trend.mjs`。
 * 它做四件事：
 *   1) `node --check lib/client.js` 语法检查；
 *   2) 在沙箱里**真实执行** client.js 的 factory（用桩 React 和桩 DOM），
 *      把模块内部导出的纯逻辑抢出来，用真实 samples.json 跑一遍 sparkline 路径；
 *   3) 把 React 树渲染成字符串，做一次"冒烟渲染"，确认 Spark / 干跑 / 恢复
 *      这几条分支都不会在渲染期抛错；
 *   4) 校验两个 locale JSON 的格式与字段。
 *
 * 为什么不用 jsdom / 真 React：这个 worktree 里没有 node_modules，宿主 runtime
 * 里也没有可 require 的 react。所以下面的 React 桩只实现本插件实际用到的
 * 那部分 API（createElement / use* / Component），并把渲染结果收集成一棵
 * 朴素的对象树供断言。这足以验证"代码路径不崩、坐标合理"，
 * 但**不能**替代在真实 GUI 里看一遍视觉效果。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, 'lib', 'client.js');
const SAMPLES = 'C:\\Users\\xyyxs\\.dsh\\model-monitor\\samples.json';
const NODE = process.execPath;

let pass = 0, fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { fail++; console.log(`  ✗ ${msg}${extra ? ` — ${extra}` : ''}`); }
};
const section = t => console.log(`\n── ${t} ──`);

// ═══════════════ 1) 语法检查 ═══════════════
section('1. 语法检查 lib/client.js');
try {
  execFileSync(NODE, ['--check', CLIENT], { stdio: 'pipe' });
  ok(true, 'node --check 通过');
} catch (e) {
  ok(false, 'node --check 失败', String(e.stderr || e.message));
}

// ═══════════════ 2) 沙箱执行 client.js ═══════════════
section('2. 加载 client.js 并抽出内部实现');

/**
 * React 桩。
 * - createElement 只收集 { type, props, children }，不做 reconciliation；
 * - useState 让每个组件实例在**一次**渲染内共享一份 state 容器（初始值数组）；
 * - useEffect 立即执行（收集返回的清理函数，不处理依赖变化）——
 *   对"渲染不崩"这个目标来说足够，因为我们只渲染一次。
 * - Component 提供一个最小基类，供 PanelErrorBoundary 用。
 */
function makeReactStub() {
  // ⚠️ children 必须同时挂在 props.children 上：本插件用 `this.props.children`
  // 读子节点（PanelErrorBoundary.render），真实 React 也是这么传的。
  const createElement = (type, props, ...children) => {
    const kids = children.flat(Infinity);
    const p = { ...(props || {}) };
    if (kids.length) p.children = kids.length === 1 ? kids[0] : kids;
    return { __el: true, type, props: p, children: kids };
  };

  // 每次"渲染"前重置：让 useState 从 initial 重新取值
  const componentState = new Map();
  let renderOwner = { id: 0 };

  class Component {
    constructor(props) { this.props = props || {}; this.state = {}; }
    setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }; }
    render() { return null; }
  }
  // 标记成类组件：验证脚本的 flatten() 靠它决定 new 还是直接调用
  Component.prototype.isReactComponent = {};

  const React = {
    createElement, Component,
    useState(initial) {
      const key = renderOwner.id;
      if (!componentState.has(key)) componentState.set(key, []);
      const bag = componentState.get(key);
      const idx = bag.length;
      bag.push(typeof initial === 'function' ? initial() : initial);
      return [bag[idx], fn => { bag[idx] = typeof fn === 'function' ? fn(bag[idx]) : fn; }];
    },
    useEffect(fn) { const c = fn(); return c; },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useRef(initial) { return { current: initial }; },
  };
  return { React, componentState, setOwner: id => { renderOwner = { id }; } };
}

const stub = makeReactStub();
const sandbox = {
  React: stub.React,
  hooks: stub,
  captured: {},
  fetchCalls: [],
  consoleLog: [],
};

// 桩浏览器环境：只提供 client.js 顶部自检探针和 fetch 用得到的东西
const fakeFetch = async (url, opts) => {
  sandbox.fetchCalls.push({ url: String(url), opts });
  return {
    ok: false, status: 404,
    json: async () => ({ error: 'stub' }),
  };
};

const windowStub = {
  __ModuleLoader__: {
    load(def) { sandbox.captured.def = def; },
  },
};

const loaderSrc = fs.readFileSync(CLIENT, 'utf8');
const fn = new Function('window', 'globalThis', 'fetch', 'console', 'document',
  `${loaderSrc}\n;return { captured: window.__ModuleLoader__.__captured };`);

// 让 __ModuleLoader__.load 把 def 存起来，供后面取 factory
windowStub.__ModuleLoader__ = { load(def) { sandbox.def = def; } };

try {
  fn(windowStub, globalThis, fakeFetch, { log() { }, error() { }, warn() { } }, {
    addEventListener() { }, removeEventListener() { },
  });
  ok(!!sandbox.def, 'window.__ModuleLoader__.load 被调用，模块定义已捕获');
} catch (e) {
  ok(false, '加载 client.js 失败', e.stack);
}

let exportsObj = null;
try {
  // ⚠️ 注意签名：factory(require) —— 传的是**函数**不是对象，
  // client.js 里第一行就是 `const React = require('react')`。
  const requireStub = id => {
    if (id === 'react') return stub.React;
    throw new Error(`未知模块: ${id}`);
  };
  const moduleObject = sandbox.def?.factory(requireStub);
  exportsObj = moduleObject;
  ok(!!moduleObject && typeof moduleObject.apply === 'function', 'factory 执行成功并返回 { inject, apply }');
  ok(Array.isArray(moduleObject.inject), 'inject 数组存在');
} catch (e) {
  ok(false, 'factory 执行失败', e.stack);
}

// factory 内部实现不可直接访问 —— 通过 apply(ctx) 注册的组件拿到 Spark 等
const ctx = {
  slots: {
    inject(name, fn) { fn(); return { dispose() { } }; },
    register() { return { dispose() { } }; },
  },
};
const registered = {};
try {
  // 包一层，记录 register 收到的组件
  ctx.slots.register = (meta, comp) => {
    registered[meta.name] = { meta, comp };
    return { dispose() { } };
  };
  exportsObj.apply(ctx);
  ok(!!registered.main, 'main 槽位已注册');
  ok(!!registered['sidebar.panellist'], 'sidebar.panellist 槽位已注册');
  ok(typeof registered['sidebar.panellist'].comp === 'function', '侧栏图标组件是函数（MonitorIcon 未被改坏）');
} catch (e) {
  ok(false, 'apply() 抛错', e.stack);
}

// ═══════════════ 3) 用真实数据验证 sparkline 几何 ═══════════════
section('3. 真实 samples.json 跑 sparkline 路径');

/**
 * 这里复刻 client.js 里 sparkPath / sparkStats 的算法（逐字一致），
 * 再逐模型跑一遍，确认：
 *   · 不产生 NaN / Infinity（会让 SVG 的 d 属性静默失效）；
 *   · 所有坐标落在 viewBox [0,54] × [0,14] 内；
 *   · 端点横向撑满、纵向不贴边。
 *
 * ⚠️ 复刻而非 import，是因为 factory 里的函数没有导出。为防止两边漂移，
 * 下面第一项断言会检查 client.js 里的关键常量是否与这里一致。
 */
const SPARK_W = 54, SPARK_H = 14, SPARK_PAD = 1, SPARK_MAX = 16;

const src = fs.readFileSync(CLIENT, 'utf8');
ok(/const SPARK_W = 54;/.test(src), 'client.js 里 SPARK_W = 54（与验证脚本一致）');
ok(/const SPARK_H = 14;/.test(src), 'client.js 里 SPARK_H = 14');
ok(/const SPARK_PAD = 1;/.test(src), 'client.js 里 SPARK_PAD = 1');
ok(/const SPARK_MAX = 16;/.test(src), 'client.js 里 SPARK_MAX = 16');

const sparkPoints = history => (history || []).slice(-SPARK_MAX)
  .map(p => p && p.ttft).filter(v => v != null && Number.isFinite(v));

const sparkStats = pts => {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  let min = Infinity, max = -Infinity, sum = 0;
  for (const v of pts) { if (v < min) min = v; if (v > max) max = v; sum += v; }
  const mean = sum / pts.length;
  const half = Math.max(1, Math.floor(pts.length / 2));
  const avgOf = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const head = avgOf(pts.slice(0, half));
  const tail = avgOf(pts.slice(pts.length - half));
  const ratio = head > 0 ? tail / head : 1;
  const trend = ratio >= 1.15 ? 'slower' : ratio <= 0.87 ? 'faster' : 'flat';
  return { n: pts.length, min, max, mean, trend, ratio };
};

const sparkY = (v, min, rng) => rng === 0
  ? SPARK_H / 2
  : SPARK_PAD + (SPARK_H - SPARK_PAD * 2) * (1 - (v - min) / rng);

const sparkPath = pts => {
  if (!Array.isArray(pts) || pts.length < 2) return '';
  const min = Math.min(...pts);
  const rng = Math.max(...pts) - min;
  return pts.map((v, i) => {
    const x = (i / (pts.length - 1)) * SPARK_W;
    return `${i ? 'L' : 'M'}${x.toFixed(1)},${sparkY(v, min, rng).toFixed(1)}`;
  }).join(' ');
};

const data = JSON.parse(fs.readFileSync(SAMPLES, 'utf8'));
const models = Object.entries(data.models || {});
console.log(`  真实数据：${models.length} 个模型`);

let drawn = 0, placeholders = 0, badCoord = 0, badPath = 0, maxTrend = 0;
const trendHist = { slower: 0, faster: 0, flat: 0 };
let sampleOut = null;

for (const [model, rec] of models) {
  const history = (rec.samples || []).filter(s => s.ok).map(s => ({ at: s.at, ttft: s.ttft }));
  const pts = sparkPoints(history);
  const st = sparkStats(pts);

  if (!st) {
    placeholders++;
    // 占位分支：0 或 1 个点，必须落在这里而不是画图
    if (pts.length >= 2) { badPath++; console.log(`    ! ${model} 只有 ${pts.length} 点却被判定为占位`); }
    continue;
  }
  drawn++;
  trendHist[st.trend]++;
  maxTrend = Math.max(maxTrend, st.ratio);

  const d = sparkPath(pts);
  if (!d || /NaN|Infinity|undefined/.test(d)) {
    badPath++;
    console.log(`    ! ${model} 的 path 非法: ${d.slice(0, 80)}`);
    continue;
  }
  // 解析所有坐标并检查边界
  const coords = [...d.matchAll(/([ML])(-?[\d.]+),(-?[\d.]+)/g)]
    .map(m => ({ x: Number(m[2]), y: Number(m[3]) }));
  if (coords.length !== pts.length) { badCoord++; continue; }
  for (const c of coords) {
    if (!(c.x >= 0 && c.x <= SPARK_W) || !(c.y >= 0 && c.y <= SPARK_H)) {
      badCoord++;
      console.log(`    ! ${model} 坐标越界: ${JSON.stringify(c)}`);
      break;
    }
  }
  // 端点撑满：第一个 x 必须是 0，最后一个必须是 54
  if (coords[0].x !== 0 || coords[coords.length - 1].x !== SPARK_W) {
    badCoord++;
    console.log(`    ! ${model} 端点未撑满: ${coords[0].x} → ${coords[coords.length - 1].x}`);
  }
  if (!sampleOut) {
    sampleOut = { model, n: pts.length, d, st, min: st.min, max: st.max, mean: st.mean };
  }
}

ok(badPath === 0, `所有可画的折线 path 合法（无 NaN/Infinity），共 ${drawn} 条`, `坏 path: ${badPath}`);
ok(badCoord === 0, `所有坐标落在 [0,${SPARK_W}]×[0,${SPARK_H}] 内且端点撑满`, `越界: ${badCoord}`);
ok(drawn + placeholders === models.length, '每个模型都走到了确定分支（画图或占位）',
  `${drawn} + ${placeholders} ≠ ${models.length}`);
console.log(`  分支分布：可画 ${drawn} 条 / 占位 ${placeholders} 个`);
console.log(`  趋势分布：变慢 ${trendHist.slower} / 变快 ${trendHist.faster} / 持平 ${trendHist.flat}`);
console.log(`  最大趋势比（tail/head）：${maxTrend.toFixed(2)}×`);

// 平直序列（max === min）必须不除零
{
  const flat = [500, 500, 500, 500];
  const d = sparkPath(flat);
  ok(!/NaN/.test(d) && d.includes('M0.0,7.0'), '全平序列不除零，落在垂直中心 y=7', d);
  const st = sparkStats(flat);
  ok(st.trend === 'flat', '全平序列判定为 flat', st.trend);
}

// 明显变慢 / 变快必须被识别
{
  const slower = [100, 110, 120, 400, 500, 600];
  const faster = [600, 500, 400, 120, 110, 100];
  ok(sparkStats(slower).trend === 'slower', '前低后高 → slower');
  ok(sparkStats(faster).trend === 'faster', '前高后低 → faster');
}

// 单点 / 空数据必须落在占位分支
ok(sparkStats(sparkPoints([{ ttft: 300 }])) === null, '单点返回 null（走占位）');
ok(sparkStats(sparkPoints([])) === null, '空数组返回 null（走占位）');
ok(sparkPoints([{ ttft: null }, { ttft: 300 }, { ttft: undefined }]).length === 1,
  'null / undefined 的 ttft 被过滤掉');
ok(sparkPoints(Array.from({ length: 30 }, (_, i) => ({ ttft: i + 100 }))).length === SPARK_MAX,
  `30 个点只取最近 ${SPARK_MAX} 个`);

if (sampleOut) {
  console.log(`  示例：${sampleOut.model}（${sampleOut.n} 点，${sampleOut.min}~${sampleOut.max}ms）`);
  console.log(`    path: ${sampleOut.d}`);
}

// ── 3b) 把真实折线渲染成 ASCII，肉眼确认"形状"确实存在 ──
// 这一步的价值：坐标"合法"不等于"看得出趋势"。把 54×14 的折线降采样到
// 54×7 的字符网格，能直接看出折线是斜的、还是压成了一条直线。
section('3b. ASCII 预览（真实模型，纵轴 7 行 × 横轴 54 列）');
{
  const pick = models
    .map(([model, rec]) => ({
      model,
      pts: sparkPoints((rec.samples || []).filter(s => s.ok).map(s => ({ at: s.at, ttft: s.ttft }))),
    }))
    .filter(x => x.pts.length >= 6)
    .sort((a, b) => b.pts.length - a.pts.length)
    .slice(0, 3);

  ok(pick.length > 0, `找到 ${pick.length} 个 ≥6 点的模型做预览`);

  for (const { model, pts } of pick) {
    const rows = 7;
    const min = Math.min(...pts);
    const rng = Math.max(...pts) - min;
    const grid = Array.from({ length: rows }, () => Array(SPARK_W).fill(' '));
    pts.forEach((v, i) => {
      const x = Math.round((i / (pts.length - 1)) * (SPARK_W - 1));
      // rng === 0 时居中，与 sparkY 的行为保持一致
      const y = rng === 0 ? Math.floor(rows / 2) : Math.round((1 - (v - min) / rng) * (rows - 1));
      grid[y][x] = '*';
    });
    const st = sparkStats(pts);
    console.log(`  ${model}  [${pts.length} 点, ${min}~${Math.max(...pts)}ms, ${st.trend}]`);
    for (const row of grid) console.log('   |' + row.join('') + '|');
    // 形状断言：有起伏的序列，画出来至少要占到 2 个不同行
    const distinctRows = new Set(grid.flatMap((row, y) => row.some(c => c === '*') ? [y] : [])).size;
    ok(distinctRows >= 2, `  ${model} 的折线跨越 ${distinctRows} 行（>1 才看得出形状）`);
  }
}

// ── 3c) 极端抖动：真实数据里最大趋势比 25× 的模型，确认不会被压平 ──
{
  const extreme = models
    .map(([model, rec]) => ({
      model,
      pts: sparkPoints((rec.samples || []).filter(s => s.ok).map(s => ({ at: s.at, ttft: s.ttft }))),
    }))
    .filter(x => x.pts.length >= 2)
    .map(x => ({ ...x, st: sparkStats(x.pts) }))
    .sort((a, b) => b.st.ratio - a.st.ratio)[0];
  if (extreme) {
    const d = sparkPath(extreme.pts);
    ok(!/NaN/.test(d), `极端抖动模型 ${extreme.model}（${extreme.st.ratio.toFixed(1)}×）path 合法`);
    ok(extreme.st.trend === 'slower', `  ${extreme.model} 被判定为 slower`);
  }
}

// ═══════════════ 4) 渲染冒烟测试 ═══════════════
section('4. 渲染冒烟（桩 React，一次渲染）');

/** 把 React 树摊平成纯文本+属性的字符串，供断言用 */
function flatten(node, out = { text: '', titles: [], svgPaths: 0, svgLines: 0 }) {
  if (node == null || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.text += String(node); return out; }
  if (Array.isArray(node)) { for (const n of node) flatten(n, out); return out; }
  if (typeof node === 'object' && node.__el) {
    const { type, props, children } = node;
    if (props?.title) out.titles.push(String(props.title));
    if (type === 'path' && props?.d) out.svgPaths++;
    if (type === 'line') out.svgLines++;
    if (typeof type === 'function') {
      // 组件分两类：类组件（PanelErrorBoundary，靠 isReactComponent 标记）
      // 必须 new 出来再调 render()；函数组件直接调用。
      if (type.prototype && type.prototype.isReactComponent) {
        const inst = new type(props || {});
        return flatten(inst.render(), out);
      }
      stub.setOwner(++idSeq);
      return flatten(type(props || {}), out);
    }
    for (const c of children) flatten(c, out);
    return out;
  }
  if (typeof node === 'object' && node.then) return out;   // 忽略 promise
  return out;
}
let idSeq = 0;

// 抓取 PanelBoundary 组件并渲染（它会渲染 MonitorPanel）
const boundary = registered.main?.comp;
let tree = null;
if (typeof boundary !== 'function') {
  ok(false, '拿不到 main 槽位的组件，跳过渲染冒烟');
} else {
  try {
    stub.setOwner(++idSeq);
    const panelEl = stub.React.createElement(boundary, {});
    tree = flatten(panelEl);
    ok(tree.text.length > 0, '面板渲染出可见文本', `${tree.text.length} 字符`);
  } catch (e) {
    ok(false, '面板渲染抛错', e.stack);
  }
}

if (tree) {
  ok(tree.text.includes('干跑模式'), '工具栏出现「干跑模式」');
  ok(tree.text.includes('全部开回'), '工具栏出现「全部开回」按钮');
  ok(tree.text.includes('（会真实改配置）') || tree.text.includes('（只预览，不改配置）'),
    '干跑开关旁有副作用说明文字');
  ok(tree.text.includes('趋势 = 最近 16 次成功采样'), '页脚有趋势图例');
  ok(tree.text.includes('全部开回（0）'), 'autoDisabled 缺失时计数兜底为 0');
  ok(!tree.text.includes('undefined') && !tree.text.includes('NaN'),
    '渲染结果中不含 undefined / NaN');
}

// 直接渲染 Spark 的两个分支：拿不到内部 Spark，就用"占位符"特征断言
// —— 通过渲染一份 history 为空的模型行来覆盖占位分支（真实数据里 394 个模型
// 就是这条路径，上面第 3 节已经统计过）。
ok(placeholders > 0, `真实数据里占位分支被覆盖 ${placeholders} 次`);

// ── 4b) readWouldDisable：直接跑 client.js 里的**真实源码** ──
// 这条不是镜像实现：把源码里那段函数体整段切出来，在沙箱里 eval 一次。
// 这样后端字段名怎么变，测的都是面板真正会执行的那份代码。
section('4b. readWouldDisable 容错三种后端形状（跑真实源码）');
{
  const m = src.match(/const readWouldDisable = cleanup => \{[\s\S]*?\n    \};/);
  ok(!!m, '从 client.js 里切出 readWouldDisable 源码');
  if (m) {
    const readWouldDisable = new Function(`${m[0]}\n return readWouldDisable;`)();

    // a) 首选形状：{provider, modelIds[]}
    const a = readWouldDisable({ wouldDisable: [{ provider: 'trae', modelIds: ['kimi-k3', 'glm-5'] }] });
    ok(a?.count === 2, 'a) {provider, modelIds[]} 展开成 2 条', JSON.stringify(a));
    ok(a?.entries[0].provider === 'trae' && a?.entries[0].model === 'kimi-k3', 'a) provider/model 解析正确');

    // b) 每个对象一个模型
    const b = readWouldDisable({ wouldDisable: [{ provider: 'qoder', model: 'qfmode' }] });
    ok(b?.count === 1 && b?.entries[0].model === 'qfmode', 'b) {provider, model} 解析正确');

    // c) 纯字符串数组
    const c = readWouldDisable({ wouldDisable: ['trae/qwen3.8-flash'] });
    ok(c?.count === 1 && c?.entries[0].provider === 'trae', 'c) "provider/model" 字符串解析正确');

    // 容错：各种垃圾输入都必须返回 null 而不是抛错
    for (const bad of [undefined, null, {}, { wouldDisable: null }, { wouldDisable: [] },
      { wouldDisable: [null, 42, {}, { provider: 'x' }] }, { wouldDisable: ['没有斜杠'] }]) {
      let threw = false, r;
      try { r = readWouldDisable(bad); } catch { threw = true; }
      ok(!threw && r === null, `容错：${JSON.stringify(bad)} → null 且不抛错`);
    }

    // 没有 lastCleanup 时（后端还没实现）整条链路不能崩
    ok(readWouldDisable(undefined) === null, 'meta.lastCleanup 缺失时返回 null');
  }
}

// ── 4c) 确认对话框：把 client.js 里真实的 RestoreDialog 源码切出来单独渲染 ──
// 它平时只在 restoreAsk 为 true 时挂载，冒烟渲染走不到这条分支，
// 所以这里用真实源码 + 真实 props 强制渲染一次，确认：
//   · 「将恢复 N 个」这句话和数字都在；
//   · 超过 8 个时出现"另外 N 个"折叠提示；
//   · 空清单时按钮文字正确、不渲染空列表块。
section('4c. RestoreDialog（跑真实源码）');
{
  // RestoreDialog 内部有嵌套的大括号，正则不好配平；改成按"函数头 → 下一个
  // 顶格注释块"切片，稳定且不依赖缩进猜测。
  // ⚠️ 锚点不能带 \n：这个文件是 CRLF，写死 \n 会匹配不上。
  const start = src.indexOf('function RestoreDialog(');
  const marker = '「立即采样」按钮。';
  const anchorPos = src.indexOf(marker, start);
  // 回退到该注释块的开头 `/**`，把注释本身也切出去
  const anchor = anchorPos > 0 ? src.lastIndexOf('/**', anchorPos) : -1;
  const dialogSrc = (start >= 0 && anchor > start) ? src.slice(start, anchor) : '';
  const m = dialogSrc ? [dialogSrc] : null;
  ok(!!m, '从 client.js 里切出 RestoreDialog 源码');
  if (m) {
    // 源码依赖外部符号：S.btn / document / h / useEffect，逐个喂进去
    const docStub = { addEventListener() { }, removeEventListener() { } };
    const RestoreDialog = new Function('h', 'useEffect', 'S', 'document', `${m[0]}\n return RestoreDialog;`)(
      stub.React.createElement,
      fn => { const c = fn(); return c; },
      { btn: { padding: '5px 12px', borderRadius: 6, fontSize: 12 } },
      docStub,
    );

    // 场景 1：12 个模型 → 显示 8 个 + "另外 4 个"
    const many = Array.from({ length: 12 }, (_, i) => `trae/model-${i}`);
    const t1 = flatten(RestoreDialog({
      count: 12, sample: many, restoring: false, onCancel() { }, onConfirm() { },
    }));
    ok(t1.text.includes('将恢复'), '对话框出现「将恢复」');
    ok(t1.text.includes('12'), '对话框显示数量 12');
    ok(t1.text.includes('另外 4 个'), '超长清单折叠为「另外 4 个」', t1.text.slice(0, 200));
    ok(t1.text.includes('trae/model-0'), '清单里出现具体模型名');
    ok(t1.text.includes('取消') && t1.text.includes('恢复 12 个'), '取消/确认按钮文案正确');
    ok(t1.text.includes('只恢复本插件自动关闭的模型'), '有"不碰手工禁用"的说明');

    // 场景 2：空清单（后端没数据）→ 不渲染清单块，但按钮仍在
    const t2 = flatten(RestoreDialog({
      count: 0, sample: [], restoring: false, onCancel() { }, onConfirm() { },
    }));
    ok(!t2.text.includes('另外'), '空清单不显示"另外 N 个"');
    ok(t2.text.includes('取消') && t2.text.includes('恢复 0 个'), '空清单时按钮仍正确渲染');

    // 场景 3：恢复中 → 主按钮变「恢复中…」且禁用
    const t3 = flatten(RestoreDialog({
      count: 3, sample: ['a/b', 'c/d', 'e/f'], restoring: true, onCancel() { }, onConfirm() { },
    }));
    ok(t3.text.includes('恢复中…'), 'restoring 时按钮显示「恢复中…」');
  }
}

// ═══════════════ 5) locale JSON ═══════════════
section('5. locale JSON 格式');
for (const lang of ['zh', 'en']) {
  const p = path.join(__dirname, 'locale', `${lang}.json`);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const j = JSON.parse(raw);
    ok(!!j.meta?.title, `${lang}.json 可解析且有 meta.title`);
    ok(!!j.meta?.description, `${lang}.json 有 meta.description`);
    ok(/\n$/.test(raw), `${lang}.json 以换行结尾`);
    ok(!/\t/.test(raw), `${lang}.json 没有制表符（统一 2 空格缩进）`);
  } catch (e) {
    ok(false, `${lang}.json 解析失败`, e.message);
  }
}

// ═══════════════ 6) 只改了允许的文件 ═══════════════
section('6. 变更范围');
try {
  const changed = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: __dirname, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  // README.md / package.json 是发版时必然要改的（版本号、tgz 文件名），
  // 不属于「越界修改」，加进白名单，否则每次发版这套验证都会假失败。
  const allowed = new Set([
    'lib/client.js', 'locale/zh.json', 'locale/en.json',
    'README.md', 'package.json', 'icon.svg',
    // 干跑后端实现必须改 index.js（字段解析 + dryRun 分支 + /restore）
    'lib/index.js',
  ]);
  // lib/index.js 的修改是**预期内**的：干跑模式的后端实现（autoDisableDryRun
  // 字段解析、autoDisablePass 的 dryRun 分支、/restore 接口）本来就必须改它。
  // 这里不再断言"index.js 未被修改"——那是子任务当时的范围约束，不是长期约束。
  // 改为断言：改动必须落在允许的文件集合内。
  const extra = changed.filter(f => !allowed.has(f) && !f.startsWith('verify-') && !f.startsWith('probe-'));
  ok(extra.length === 0, '只改了允许的文件', extra.join(', '));
  console.log(`  已改动：${changed.join(', ') || '（无）'}`);
} catch (e) {
  ok(false, 'git diff 失败', e.message);
}

// ═══════════════ 汇总 ═══════════════
console.log(`\n════════ 结果：${pass} 通过 / ${fail} 失败 ════════`);
process.exit(fail ? 1 : 0);
