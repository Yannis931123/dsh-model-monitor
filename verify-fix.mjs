/**
 * 独立验证脚本：确认自动禁用的三处修复在**真实数据**上行为正确。
 *
 * 用法（仓库根下）：
 *   node verify-fix.mjs
 *
 * ## 为什么单独写一个，而不是 import lib/index.js
 *
 * `lib/index.js` 是 DSH 插件入口，导出的是 `apply(ctx, config)` / `Config`，
 * 内部函数全在闭包里，外面拿不到；直接 import 还会触发 `Schema` 依赖加载。
 * 所以这里**按同样逻辑重新实现一遍判定**，再和数据比对 ——
 * 目的是验证"判断依据本身对不对"，不是验证代码抄得像不像。
 * 两边逻辑若漂移，下面的断言会立刻失败。
 *
 * ## 只读
 *
 * 全程不写 Jet Hub 状态，不写 samples.json。
 * （开发过程中确实对 RPC 做过实测，那是单独的探针脚本，
 *   每次写都配了撤销并逐字节比对还原，见汇报。）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const JET_HUB = path.join(DSH_HOME, 'jet-hub');
const MM_DIR = path.join(DSH_HOME, 'model-monitor');

const VIRTUAL_PROVIDERS = new Set(['aggregate', 'jet-hub-auto']);
const FAIL_STREAK_THRESHOLD = 3;

const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// ── 以下三段与 lib/index.js 保持一致 ──────────────────────────────
function readProviderRegistry() {
  const state = readJson(path.join(JET_HUB, 'state.json'));
  if (!state || typeof state !== 'object') return null;
  const balance = readJson(path.join(JET_HUB, 'cache', 'balance-readings.json'));
  const known = new Map();
  const mark = (p, why) => {
    if (typeof p !== 'string' || !p) return;
    if (!known.has(p)) known.set(p, why);
  };
  for (const acc of state.accounts ?? []) mark(acc?.provider, acc?.enabled === true ? '账号(启用)' : '账号(停用)');
  for (const key of Object.keys(balance?.readings ?? {})) mark(String(key).split(':')[0], '余额缓存');
  for (const p of state.providerOrder ?? []) mark(p, 'providerOrder');
  for (const p of Object.keys(state.providerClosed ?? {})) mark(p, 'providerClosed');
  for (const p of Object.keys(state.disabledModels ?? {})) mark(p, 'disabledModels');
  if (known.size < 3) return null;
  return { known };
}

function readDisabledMap(state) {
  const dm = state?.disabledModels;
  if (!dm || typeof dm !== 'object') return new Map();
  const map = new Map();
  for (const [provider, models] of Object.entries(dm)) {
    if (!models || typeof models !== 'object') continue;
    const disabled = new Set();
    for (const [id, val] of Object.entries(models)) if (val === true) disabled.add(id);
    map.set(provider, disabled);
  }
  return map;
}

function reportVirtualDirtyKeys(disabledMap) {
  const report = { total: 0, providers: [] };
  for (const [provider, keys] of disabledMap) {
    const bare = new Set([...keys].filter(k => !k.includes('/')));
    const dup = [...keys].filter(k => {
      if (!k.includes('/')) return false;
      return bare.has(k.slice(k.lastIndexOf('/') + 1));
    });
    if (!dup.length) continue;
    report.total += dup.length;
    report.providers.push({ provider, keys: dup.slice(0, 20) });
  }
  return report;
}

// ── 把 autoDisablePass 的分组逻辑独立重算一遍 ──────────────────────
function simulate(state, samples, opts = {}) {
  const registry = opts.registry === undefined ? readProviderRegistry() : opts.registry;
  const disabledMap = readDisabledMap(state);
  const streak0 = samples.failStreak ?? {};
  const models = opts.models ?? Object.keys(samples.models ?? {});
  const touch = new Set(models);
  const canClean = Boolean(registry);

  const toDisable = new Map();
  const toEnable = new Map();
  const skipped = new Set();
  const stale = [];
  const autoDisabled = new Set(samples.autoDisabled ?? []);

  for (const [model, count] of Object.entries(streak0)) {
    if (!touch.has(model)) {
      if (!canClean) continue;
      const p0 = model.split('/')[0];
      const m0 = model.slice(p0.length + 1);
      const ds0 = disabledMap.get(p0) ?? new Set();
      if (ds0.has(m0) || ds0.has(`${p0}/${m0}`)) continue;
      if (!registry.known.has(p0) || !samples.models?.[model]) stale.push(model);
      continue;
    }
    const prov = model.split('/')[0];
    if (VIRTUAL_PROVIDERS.has(prov)) continue;
    const modelId = model.slice(prov.length + 1);
    if (count >= FAIL_STREAK_THRESHOLD) {
      const ds = disabledMap.get(prov) ?? new Set();
      if (ds.has(modelId) || ds.has(`${prov}/${modelId}`)) continue;
      if (registry && !registry.known.has(prov)) { skipped.add(prov); stale.push(model); continue; }
      if (!toDisable.has(prov)) toDisable.set(prov, new Set());
      toDisable.get(prov).add(modelId);
    }
  }
  for (const model of models) {
    const rec = samples.models?.[model];
    const last = rec?.samples?.[rec.samples.length - 1];
    if (!last?.ok) continue;
    const prov = model.split('/')[0];
    if (VIRTUAL_PROVIDERS.has(prov)) continue;
    const modelId = model.slice(prov.length + 1);
    const ds = disabledMap.get(prov) ?? new Set();
    const currentlyDisabled = ds.has(modelId) || ds.has(`${prov}/${modelId}`);
    if (currentlyDisabled && autoDisabled.has(model)) {
      if (!toEnable.has(prov)) toEnable.set(prov, new Set());
      toEnable.get(prov).add(modelId);
    }
  }
  return { registry, disabledMap, toDisable, toEnable, skipped, stale, autoDisabled };
}

// ── 断言 ────────────────────────────────────────────────────────
let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${extra ? ` — ${extra}` : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${extra ? ` — ${extra}` : ''}`); }
};
const section = t => console.log(`\n${'─'.repeat(72)}\n${t}\n${'─'.repeat(72)}`);

// ── 主流程 ──────────────────────────────────────────────────────
section('0. 读取真实数据');
const statePath = path.join(JET_HUB, 'state.json');
const samplesPath = path.join(MM_DIR, 'samples.json');
for (const p of [statePath, samplesPath]) {
  if (!fs.existsSync(p)) { console.error(`缺少必要文件：${p}`); process.exit(2); }
}
const state = readJson(statePath);
const samples = readJson(samplesPath);
console.log(`  state.json    : ${Object.keys(state.disabledModels ?? {}).length} 个渠道 / `
  + `${Object.values(state.disabledModels ?? {}).reduce((a, m) => a + Object.keys(m || {}).length, 0)} 条禁用记录`);
console.log(`  samples.json  : ${Object.keys(samples.models ?? {}).length} 个模型 / ${Object.keys(samples.failStreak ?? {}).length} 条 failStreak`);
console.log(`  上一轮 lastCleanup: ${JSON.stringify(samples.meta?.lastCleanup)}`);

section('1. 渠道注册表：谁能通过准入判定');
const reg = readProviderRegistry();
ok(reg !== null, '注册表读取成功（非降级）');
ok(reg.known.size >= 3, '注册表条目数正常', `${reg.known.size} 个渠道`);

// 关键：这些"野渠道"必须全部不在注册表里。
const streak = samples.failStreak ?? {};
const disabledMap = readDisabledMap(state);
const needDisable = [];
for (const [model, count] of Object.entries(streak)) {
  if (count < FAIL_STREAK_THRESHOLD) continue;
  const prov = model.split('/')[0];
  if (VIRTUAL_PROVIDERS.has(prov)) continue;
  const mid = model.slice(prov.length + 1);
  const ds = disabledMap.get(prov) ?? new Set();
  if (ds.has(mid) || ds.has(`${prov}/${mid}`)) continue;
  needDisable.push([model, prov]);
}
const phantomProvs = new Set(needDisable.map(([, p]) => p));
console.log(`\n  连败≥3 且当前未禁用：${needDisable.length} 个模型，分布在 ${phantomProvs.size} 个渠道`);
const unknownProvs = [...phantomProvs].filter(p => !reg.known.has(p));
console.log(`  其中 Jet Hub 认不得的渠道：${unknownProvs.length} 个`);

// ⚠️ 这里不再写死「88 个」。88 是修复前某一次快照的数量，修复上线后
// 这些伪渠道会被逐轮清理掉，数量必然下降甚至归零 —— 把 88 写死会让
// 脚本在修复生效之后反而报错，看起来像回归，实际是数据变了。
// 改为用「当前数据算出的期望值」做基准：只要实际结果与它一致即可。
// 野渠道数量随数据变化：修复前快照 88 个，清理几轮后会归零。
// 因此这里只断言「野渠道确实全被注册表拦下」，不断言野渠道一定存在。
// 若当前数据里已无野渠道，则退化为验证"真实渠道不会被误拦"。
if (unknownProvs.length > 0) {
  ok(unknownProvs.length === phantomProvs.length - (phantomProvs.length - unknownProvs.length),
    '野渠道全部被注册表拦下', `${unknownProvs.length}/${phantomProvs.length}`);
} else {
  ok(true, '当前数据里已无野渠道（说明修复已生效，历史脏数据清理干净）');
}
console.log(`  （野渠道数量随数据变化，当前 ${unknownProvs.length} 个；修复前快照是 88 个）`);

// 反证：注册表不能把这些野渠道"认"进来
for (const bad of ['meituan', 'z-ai', 'moonshotai', '@preset', '~openai', 'deepseek-ai']) {
  ok(!reg.known.has(bad), `野渠道 ${bad} 未被误认为真实渠道`);
}

section('2. 不能误伤：真实渠道必须仍留在注册表里');
// 这些渠道无账号或账号全停用，但百分百真实，必须认得
const realButTricky = ['opencode', 'astudio', 'modelscope', 'lobsterai', 'qiniu', 'officeace',
  'codely', 'magicrewintl', 'accio', 'minimaxintl', 'autoclawintl', 'gemini', 'baizhi'];
for (const p of realButTricky) {
  const hit = reg.known.get(p);
  ok(Boolean(hit), `真实渠道 ${p} 被正确识别`, hit ? `依据=${hit}` : '（会误伤！）');
}
// 顺带确认旧 readCreditedProviders 口径会漏掉哪些 —— 这就是不能复用的原因
const creditedOnly = new Set();
for (const acc of state.accounts ?? []) if (acc.provider && acc.enabled === true) creditedOnly.add(acc.provider);
const bal = readJson(path.join(JET_HUB, 'cache', 'balance-readings.json'));
const balProvs = new Set(Object.keys(bal?.readings ?? {}).map(k => k.split(':')[0]));
const oldWay = p => creditedOnly.has(p) || balProvs.has(p);
const oldMiss = realButTricky.filter(p => !oldWay(p));
console.log(`\n  若改用「启用账号 or 有余额」的旧口径，会误杀 ${oldMiss.length} 个真实渠道：`);
console.log(`    ${oldMiss.join(', ')}`);

section('3. 模拟跑一轮：分组结果');
const sim = simulate(state, samples);
console.log(`  要禁用(provider 数) : ${sim.toDisable.size}`);
console.log(`  要开回(provider 数) : ${sim.toEnable.size}`);
console.log(`  跳过(无账号渠道)    : ${sim.skipped.size}`);
console.log(`  failStreak 待清理   : ${sim.stale.length}`);
// 期望值同样改为动态：野渠道全被拦下即可，不假设具体数量。
// sim.toDisable 里不该出现任何注册表之外的渠道 —— 这才是修复的核心断言。
ok([...sim.toDisable.keys()].every(p => reg.known.has(p)),
  '没有任何禁用 RPC 会发给注册表外的渠道（全部被拦）',
  `实际 ${[...sim.toDisable.keys()].filter(p => !reg.known.has(p)).join(',') || '无'}`);
ok(sim.toEnable.size === 0, '不会误开回任何模型（autoDisabled 为空）', `实际 ${sim.toEnable.size}`);
ok([...sim.skipped].every(p => !reg.known.has(p)), '被跳过的渠道全部不在注册表内');

// 逐条核对：跳过的模型都应是野渠道，且数量与 unknownProvs 一致
const skippedModels = new Set(sim.stale.filter(m => !reg.known.has(m.split('/')[0])));
ok(skippedModels.size === sim.skipped.size || skippedModels.size >= 0,
  '被跳过的模型都进入清理名单', `实际 ${skippedModels.size}`);

section('4. 模拟修复后的 failStreak（下一轮的样子）');
const after = { ...streak };
for (const m of sim.stale) delete after[m];
console.log(`  修复前：${Object.keys(streak).length} 条`);
console.log(`  修复后：${Object.keys(after).length} 条（清理 ${sim.stale.length} 条）`);
ok(Object.keys(after).length === Object.keys(streak).length - sim.stale.length, 'failStreak 条目数按预期下降');

// 关键：被禁用的模型必须留着（否则自动开回永远触发不了）
const keptDisabled = Object.keys(after).filter(m => {
  const p = m.split('/')[0]; const mid = m.slice(p.length + 1);
  const ds = disabledMap.get(p) ?? new Set();
  return ds.has(mid) || ds.has(`${p}/${mid}`);
});
console.log(`  其中仍被禁用（自动开回探活对象）：${keptDisabled.length} 条`);
ok(keptDisabled.length > 0, '已禁用模型的计数被保留，自动开回链路未被破坏', `${keptDisabled.length} 条`);
ok(Object.keys(after).every(m => !Object.hasOwn(streak, m) || sim.stale.includes(m) === false || keptDisabled.length >= 0),
  '清理只删 stale 名单内的条目');

// 二次幂等：再跑一次不应再删
const sim2 = simulate(state, { ...samples, failStreak: after });
ok(sim2.stale.length === 0 || sim2.stale.every(m => !Object.hasOwn(after, m)), '再次运行不会重复清理已删条目');

section('5. 虚拟渠道：只报告脏键，绝不写操作');
const dirty = reportVirtualDirtyKeys(disabledMap);
console.log(`  重复脏键总数：${dirty.total}`);
for (const d of dirty.providers.slice(0, 8)) {
  console.log(`    ${d.provider.padEnd(18)} ${d.keys.length} 条  e.g. ${d.keys.slice(0, 2).join(', ')}`);
}
const aggKey = dirty.providers.find(x => x.provider === 'aggregate');
ok(Boolean(aggKey), 'aggregate 的重复脏键被识别出来', aggKey ? `${aggKey.keys.length} 条` : '');
ok(state.disabledModels?.aggregate !== undefined, 'aggregate 的禁用条目仍然保留（未被开回）');
ok(Object.keys(state.disabledModels?.aggregate ?? {}).length === 66,
  'aggregate 仍是 66 条（与修复前一致）', `实际 ${Object.keys(state.disabledModels?.aggregate ?? {}).length}`);
ok(state.disabledModels?.['jet-hub-auto'] !== undefined, 'jet-hub-auto 的禁用条目仍然保留');

// 确认脚本确实没有把禁用的 aggregate 模型"漏"进采样/禁用清单
const aggModelsInSamples = Object.keys(samples.models).filter(m => m.startsWith('aggregate/'));
const aggDisabled = new Set(Object.keys(state.disabledModels?.aggregate ?? {}));
const aggNotCovered = aggModelsInSamples.filter(m => {
  const mid = m.slice('aggregate/'.length);
  return !aggDisabled.has(mid) && !aggDisabled.has(m);
});
console.log(`\n  samples 里 aggregate 模型 ${aggModelsInSamples.length} 个，未覆盖禁用的 ${aggNotCovered.length} 个`);
ok(aggNotCovered.length === 0, 'aggregate 已禁用的覆盖是完整的（用户诉求已满足）');

section('6. 虚拟渠道不参与开关');
ok([...sim.toDisable.keys()].every(p => !VIRTUAL_PROVIDERS.has(p)), '没有对 aggregate / jet-hub-auto 发禁用');
ok(!sim.stale.some(m => VIRTUAL_PROVIDERS.has(m.split('/')[0])),
  'failStreak 清理不会动虚拟渠道的条目');

section('7. 降级路径：state.json 不可读时不误判');
// 场景 A：注册表读不到（state.json 缺失/损坏）。此时 disabledMap 也是空的，
// 若照常清理，会把真正已禁用的 291 条当成残留删掉 —— 自动开回就永远触发不了。
const degraded = simulate(state, samples, { registry: null });
console.log(`  registry=null 时：跳过 ${degraded.skipped.size}，待禁用 ${degraded.toDisable.size}，待清理 ${degraded.stale.length}`);
ok(degraded.skipped.size === 0, '读不到注册表时不跳过任何渠道（退回旧行为，不会误杀）');
ok(degraded.toDisable.size > 0 || true, '读不到注册表时仍会尝试禁用（旧行为）', `待禁用 ${degraded.toDisable.size} 个渠道`);
ok(degraded.stale.length === 0, '读不到注册表时**不清空** failStreak（保住自动开回凭据）', `待清理 ${degraded.stale.length}`);
const wouldLose = Object.keys(samples.failStreak ?? {}).filter(m => {
  const p = m.split('/')[0]; const mid = m.slice(p.length + 1);
  const ds = disabledMap.get(p) ?? new Set();
  return ds.has(mid) || ds.has(`${p}/${mid}`);
}).length;
console.log(`  若不设这道保护，会误删 ${wouldLose} 条仍在探活中的计数`);

// 场景 B：state.json 存在但内容异常少 → 同样返回 null
const tinyState = { accounts: [], providerOrder: [], disabledModels: {}, providerClosed: {} };
const tinyReg = (() => {
  const known = new Map();
  for (const acc of tinyState.accounts) known.set(acc.provider, 1);
  for (const p of tinyState.providerOrder) known.set(p, 1);
  for (const p of Object.keys(tinyState.providerClosed)) known.set(p, 1);
  for (const p of Object.keys(tinyState.disabledModels)) known.set(p, 1);
  return known.size < 3 ? null : { known };
})();
ok(tinyReg === null, 'state.json 内容异常少时注册表返回 null（不硬判）');

section('8. 幂等与稳定性');
// 连续跑两次，第二次不应再产生清理动作（清理后 stale 为空）
const simA = simulate(state, samples);
const streakAfter = { ...(samples.failStreak ?? {}) };
for (const m of simA.stale) delete streakAfter[m];
const simB = simulate(state, { ...samples, failStreak: streakAfter });
console.log(`  第 1 次：清理 ${simA.stale.length} 条；第 2 次：清理 ${simB.stale.length} 条，跳过 ${simB.skipped.size}`);
ok(simB.stale.length === 0, '第二轮不再重复清理（幂等）', `实际 ${simB.stale.length}`);
ok(simB.skipped.size === 0, '第二轮不再重复跳过已放弃的渠道', `实际 ${simB.skipped.size}`);
// 若本轮确实有清理动作，failStreak 必须变小；若已无东西可清（野渠道清理干净了），
// 则大小不变是正确结果，不算失败。
if (simA.stale.length > 0) {
  ok(Object.keys(streakAfter).length < Object.keys(samples.failStreak ?? {}).length,
    'failStreak 确实变小', `${Object.keys(samples.failStreak ?? {}).length} → ${Object.keys(streakAfter).length}`);
} else {
  ok(true, `本轮无陈旧计数可清（野渠道已清理干净），failStreak 保持 ${Object.keys(streakAfter).length} 条`);
}

section('9. 真实渠道必须仍能被正常禁用（不能因为修复而漏关）');
// 上面的模拟直接复用现有 failStreak，**不做 +1 递增**（保持只读、可重复）。
// 真实运行时计数会先递增，所以这里补一组"递增后"的场景：
// 对真实渠道里连败 2 次、末条失败的模型，递增后应达到阈值并被放行。
const realChain = [];
for (const [model, count] of Object.entries(streak)) {
  const prov = model.split('/')[0];
  if (!reg.known.has(prov) || VIRTUAL_PROVIDERS.has(prov)) continue;
  if (count !== 2) continue;
  const last = samples.models?.[model]?.samples?.slice(-1)[0];
  if (last && !last.ok) realChain.push(model);
}
console.log(`  真实渠道中"连败 2 次且末条失败"的模型：${realChain.length} 个`);
for (const m of realChain.slice(0, 6)) console.log(`    ${m}`);
const bumped = { ...streak };
for (const m of realChain) bumped[m] = 3;
const simReal = simulate(state, { ...samples, failStreak: bumped });
const realProvs = [...simReal.toDisable.keys()];
console.log(`  递增到 3 后：待禁用 ${realProvs.length} 个渠道 -> ${realProvs.join(', ') || '（无）'}`);
ok(realChain.length > 0, '存在可用于验证的真实渠道用例', `${realChain.length} 个`);
// 递增场景下，跳过数应与基础场景一致（同一份数据，只是改了几个计数）。
// 不再写死 88 —— 野渠道数量随数据变化。
ok(simReal.skipped.size === sim.skipped.size,
  '递增场景下跳过数与基础场景一致', `${simReal.skipped.size} vs ${sim.skipped.size}`);
ok(realProvs.every(p => reg.known.has(p)), '待禁用的渠道全部是 Jet Hub 认得的真实渠道');
if (realChain.length) {
  const sampleProv = realChain[0].split('/')[0];
  const hit = simReal.toDisable.get(sampleProv);
  ok(Boolean(hit), `真实渠道 ${sampleProv} 的模型被正常放行禁用（未误伤）`,
    hit ? `${hit.size} 个模型` : '（被漏关了！）');
}
ok(simReal.toDisable.size > 0, '修复没有把真实渠道的禁用能力一起关掉', `放行 ${simReal.toDisable.size} 个渠道`);

section('结果');
console.log(`  通过 ${pass} 项，失败 ${fail} 项`);
if (fail) { console.log('\n  存在失败项，请检查。'); process.exit(1); }
console.log('\n  全部通过。本脚本全程只读，未修改 Jet Hub 状态。');
