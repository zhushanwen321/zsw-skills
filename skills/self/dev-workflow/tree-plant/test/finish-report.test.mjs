// finish 报告数据层（lib/finish-report.mjs）：聚合字段完整性（case 双口径 + 逐关明细 + suite 带出）、
// ok 传导（上限红/攻击队列未清空/豁免失效/预估 undetermined 同红出声）、预估 vs 实测对比、
// 累计计数（上限核对次数、豁免失效次数，acceptance 脚注的前后对比 后 > 前）、未核实风险与
// limitations 原样带出、结构校验红出声、汇总行关键字段。
// 输入用真实生产者构造（judgeTimeLimitReport / reviewExemptions / estimateSuite / fingerprintExemption），
// 不 mock 形态——聚合层契约与上游真实返回绑定。纯函数判定，无真实进程、无等待。

import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeTimeLimitReport } from "../lib/time-limit.mjs";
import { buildFinishReport, finishReportSummaryLine } from "../lib/finish-report.mjs";
import { estimateSuite } from "../lib/estimate.mjs";
import { fingerprintExemption, reviewExemptions } from "../lib/slow-tests.mjs";

// 三条登记：C1 快（上限内）、C2 慢（上限wall 800 超阈，带豁免链接）、C3 普通枝案
const CASES = [
  { id: "C1", 命令: "node a.mjs", 上限wall: 100, 上限cpu: 50, 超时: 1000, 关联层: "trunk" },
  { id: "C2", 命令: "node b.mjs", 上限wall: 800, 上限cpu: "unknown", 超时: 5000, 豁免证据链接: "run/reviews/slow-C2.md", 关联层: "trunk" },
  { id: "C3", 命令: "node c.mjs", 上限wall: 200, 超时: 2000, 关联层: "feat" },
];
const ROWS = [
  { id: "C1", ms: 80, cpuMs: 20 },
  { id: "C2", ms: 700, cpuMs: "unknown" },
  { id: "C3", ms: 150, cpuMs: 10 },
];
const PASSED = { C1: true, C2: true, C3: true };
const SUITE_LIMIT = 1200; // 实测合计 930 ≤ 1200；静态预排 trunk 900 + feat 200 = 1100 ≤ 1200

const validAttack = () =>
  reviewExemptions(CASES, [{ id: "C2", fingerprint: fingerprintExemption(CASES[1]), evidenceLink: CASES[1]["豁免证据链接"] }], { rows: ROWS });
const limitGreen = () => judgeTimeLimitReport({ cases: CASES, rows: ROWS, passedMap: PASSED, suiteWallLimitMs: SUITE_LIMIT });
const estimateWithin = () => estimateSuite({ cases: CASES }, { suiteWallLimitMs: SUITE_LIMIT });
const RISKS = [{ 描述: "Linux CI 未实机核实", 出处: "E9-01" }, "纯字符串条目也原样带出"];
const LIMITS = [{ path: "docs/x.md", reason: "不在本版注释解析范围" }];

const allGreen = ({ counters } = {}) => ({
  cases: CASES,
  rows: ROWS,
  timeLimitReport: limitGreen(),
  attack: validAttack(),
  estimate: estimateWithin(),
  unverifiedRisks: RISKS,
  limitations: LIMITS,
  ...(counters === undefined ? {} : { counters }),
});

test("全绿聚合：ok true，case 逐条含双口径（wallMs/cpuMs）与登记预计、三关明细、suite 带出", () => {
  const r = buildFinishReport(allGreen());
  assert.equal(r.ok, true);
  assert.equal(r.problems.length, 0);
  assert.equal(r.cases.length, 3);
  const c1 = r.cases.find((c) => c.id === "C1");
  assert.deepEqual(
    { wallMs: c1.wallMs, cpuMs: c1.cpuMs, 上限wall: c1["上限wall"], ok: c1.ok },
    { wallMs: 80, cpuMs: 20, 上限wall: 100, ok: true },
  );
  const c2 = r.cases.find((c) => c.id === "C2");
  assert.equal(c2.cpuMs, "unknown"); // 双口径：unknown 原样，不冒充数字
  assert.deepEqual(c2.gates.map((g) => g.gate), ["上限关", "硬超时关", "功能断言关"]);
  assert.equal(r.timeLimit.suite.enabled, true);
  assert.equal(r.timeLimit.suite.totalWallMs, 930);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /预估 vs 实测：登记上限合计 1100ms \/ 实测合计 930ms/);
});

test("ok 传导：上限判定任一红 → ok false 且红行原样进 problems", () => {
  const br = judgeTimeLimitReport({ cases: CASES, rows: ROWS, passedMap: { C1: true, C2: true, C3: false }, suiteWallLimitMs: SUITE_LIMIT });
  assert.equal(br.ok, false);
  const r = buildFinishReport({ ...allGreen(), timeLimitReport: br });
  assert.equal(r.ok, false);
  assert.equal(r.cases.find((c) => c.id === "C3").ok, false);
  assert.equal(r.problems.length, br.problems.length);
  assert.ok(r.problems.some((p) => p.includes("功能断言")));
});

test("慢测试攻击红线：队列未清空红出声、statusById 标「未审查须攻击」", () => {
  // 无豁免链接的慢 case 才是「未豁免」态（有链接无记录是「缺攻击记录」，归失效清单）
  const noLinkCases = CASES.map((c) => {
    const { 豁免证据链接: _drop, ...rest } = c;
    return rest;
  });
  const atk = reviewExemptions(noLinkCases, [], { rows: ROWS });
  assert.equal(atk.queue.length, 1);
  assert.equal(atk.queue[0].kind, "未豁免");
  const r = buildFinishReport({
    cases: noLinkCases,
    rows: ROWS,
    timeLimitReport: judgeTimeLimitReport({ cases: noLinkCases, rows: ROWS, passedMap: PASSED, suiteWallLimitMs: SUITE_LIMIT }),
    attack: atk,
    estimate: estimateSuite({ cases: noLinkCases }, { suiteWallLimitMs: SUITE_LIMIT }),
  });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("攻击队列未清空") && p.includes("C2")));
  assert.equal(r.attack.statusById.C2.state, "未审查须攻击");
  assert.equal(r.cases.find((c) => c.id === "C2").ok, true, "攻击红线不改变上限判定本身——case 上限三关仍绿");
});

test("豁免失效红线：指纹不符 → 失效红行 + 须重新攻击状态 + attack.problems 带出", () => {
  const atk = reviewExemptions(CASES, [{ id: "C2", fingerprint: "stale-fingerprint", evidenceLink: "run/reviews/slow-C2.md" }], { rows: ROWS });
  assert.equal(atk.invalidExemptions.length, 1);
  const r = buildFinishReport({ ...allGreen(), attack: atk });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("豁免失效") && p.includes("C2")));
  assert.equal(r.attack.statusById.C2.state, "豁免失效须重新攻击");
});

test("有效豁免：statusById 标「有效豁免」，队列空，ok 不受影响", () => {
  const r = buildFinishReport(allGreen());
  assert.equal(r.attack.statusById.C2.state, "有效豁免");
  assert.equal(r.attack.queue.length, 0);
  assert.equal(r.ok, true);
});

test("预估 undetermined 同红出声（放行口径）；over 与 no-limit 只出 note 不红", () => {
  const estRed = estimateSuite({ cases: [{ id: "C1", 命令: "x" }] }, { suiteWallLimitMs: 100 }); // 缺上限登记 → undetermined
  const rRed = buildFinishReport({ ...allGreen(), estimate: estRed });
  assert.equal(estRed.verdict, "undetermined");
  assert.equal(rRed.ok, false);
  assert.ok(rRed.problems.some((p) => p.includes("不可判定")));
  assert.equal(rRed.problems.filter((p) => p.includes("不可判定")).length, 1);

  const overCases = [
    { id: "C1", 命令: "node a.mjs", 上限wall: 800, 超时: 1000, 豁免证据链接: "run/reviews/slow-C1.md", 关联层: "trunk" },
    { id: "C2", 命令: "node b.mjs", 上限wall: 700, 超时: 1000, 豁免证据链接: "run/reviews/slow-C2.md", 关联层: "trunk" },
  ];
  const estOver = estimateSuite({ cases: overCases }, { suiteWallLimitMs: 1000 }); // 预排 1500 > 1000
  const rowsOver = [
    { id: "C1", ms: 90, cpuMs: 5 },
    { id: "C2", ms: 95, cpuMs: 5 },
  ];
  const rOver = buildFinishReport({
    cases: overCases,
    rows: rowsOver,
    timeLimitReport: judgeTimeLimitReport({ cases: overCases, rows: rowsOver, passedMap: { C1: true, C2: true }, suiteWallLimitMs: 1000 }),
    attack: reviewExemptions(overCases, overCases.map((c) => ({ id: c.id, fingerprint: fingerprintExemption(c), evidenceLink: "run/reviews/slow-x.md" })), { rows: rowsOver }),
    estimate: estOver,
  });
  assert.equal(estOver.verdict, "over");
  assert.equal(rOver.ok, true, "实测放行以单条三关与整套关为准，预排超支只出对比与 note");
  assert.ok(rOver.notes.some((n) => n.includes("预估 vs 实测")));

  const estNone = estimateSuite({ cases: overCases }); // 未配置上限 → no-limit
  const rNone = buildFinishReport({ ...allGreen(), estimate: estNone });
  assert.equal(estNone.verdict, "no-limit");
  assert.equal(rNone.ok, true);
  assert.ok(rNone.notes.some((n) => n.includes("未配置")));
});

test("预估 vs 实测：逐条 delta、合计、缺实测 → delta null 并注明缺数不冒充 0", () => {
  const r = buildFinishReport(allGreen());
  const c1 = r.estimateVsMeasured.perCase.find((p) => p.id === "C1");
  assert.deepEqual(c1, { id: "C1", plannedWallMs: 100, measuredWallMs: 80, deltaMs: -20 });
  const c2 = r.estimateVsMeasured.perCase.find((p) => p.id === "C2");
  assert.equal(c2.measuredWallMs, 700);
  assert.deepEqual(c2, { id: "C2", plannedWallMs: 800, measuredWallMs: 700, deltaMs: -100 });
  assert.equal(r.estimateVsMeasured.plannedTotalMs, 1100);
  assert.equal(r.estimateVsMeasured.measuredTotalMs, 930);
  assert.equal(r.estimateVsMeasured.deltaMs, -170);
  assert.equal(r.estimateVsMeasured.plannedScheduledMs, 1100);

  const rowsMissing = [ROWS[0], ROWS[1]]; // C3 缺实测
  const rMiss = buildFinishReport({
    cases: CASES,
    rows: rowsMissing,
    timeLimitReport: judgeTimeLimitReport({ cases: CASES, rows: rowsMissing, passedMap: PASSED, suiteWallLimitMs: SUITE_LIMIT }),
    attack: reviewExemptions(CASES, [{ id: "C2", fingerprint: fingerprintExemption(CASES[1]) }], { rows: rowsMissing }),
    estimate: estimateWithin(),
  });
  assert.equal(rMiss.estimateVsMeasured.deltaMs, null);
  assert.ok(rMiss.notes.some((n) => n.includes("缺数不冒充 0")));
  assert.equal(rMiss.ok, false, "C3 缺耗时记录在上限判定里红（未执行或未记账）");
});

test("累计计数：prior + delta，整套关启用计入一次；前后两轮 后 > 前（acceptance 脚注口径）", () => {
  const r1 = buildFinishReport(allGreen({ counters: { timeLimitChecks: 5, exemptionInvalidations: 1 } }));
  assert.deepEqual(r1.counters.timeLimitChecks, { prior: 5, delta: 4, total: 9 }); // 3 条 perCase + 整套关启用 1
  assert.deepEqual(r1.counters.exemptionInvalidations, { prior: 1, delta: 0, total: 1 });
  const r2 = buildFinishReport(allGreen({ counters: { timeLimitChecks: r1.counters.timeLimitChecks.total, exemptionInvalidations: r1.counters.exemptionInvalidations.total } }));
  assert.equal(r2.counters.timeLimitChecks.total, 13);
  assert.ok(r2.counters.timeLimitChecks.total > r1.counters.timeLimitChecks.total, "后 > 前（C4/C11 fixture 对比口径）");

  const rFail = buildFinishReport({ ...allGreen({ counters: { timeLimitChecks: r2.counters.timeLimitChecks.total, exemptionInvalidations: r2.counters.exemptionInvalidations.total } }), attack: reviewExemptions(CASES, [{ id: "C2", fingerprint: "stale" }], { rows: ROWS }) });
  assert.equal(rFail.counters.exemptionInvalidations.delta, 1);
  assert.equal(rFail.counters.exemptionInvalidations.total, 2); // prior 1（r1/r2 无失效不变）+ 本轮失效 1
});

test("累计计数：prior 缺省从 0 起算不红；非法 prior 红出声（账目损坏不能静默清零）", () => {
  const rDefault = buildFinishReport(allGreen());
  assert.deepEqual(rDefault.counters.timeLimitChecks, { prior: 0, delta: 4, total: 4 });
  assert.equal(rDefault.ok, true);
  const rBad = buildFinishReport(allGreen({ counters: { timeLimitChecks: -1, exemptionInvalidations: 1.5 } }));
  assert.equal(rBad.ok, false);
  assert.ok(rBad.problems.some((p) => p.includes("timeLimitChecks")));
  assert.ok(rBad.problems.some((p) => p.includes("exemptionInvalidations")));
  const rNotObj = buildFinishReport(allGreen({ counters: "x" }));
  assert.equal(rNotObj.ok, false);
  assert.ok(rNotObj.problems.some((p) => p.includes("counters")));
});

test("未核实风险与 limitations 原样带出：对象与字符串混合条目 deep equal；undefined → []；非数组红", () => {
  const r = buildFinishReport(allGreen());
  assert.deepEqual(r.unverifiedRisks, RISKS);
  assert.deepEqual(r.limitations, LIMITS);
  const rEmpty = buildFinishReport({ ...allGreen(), unverifiedRisks: undefined, limitations: null });
  assert.deepEqual(rEmpty.unverifiedRisks, []);
  assert.deepEqual(rEmpty.limitations, []);
  const rBad = buildFinishReport({ ...allGreen(), unverifiedRisks: "有风险" });
  assert.equal(rBad.ok, false);
  assert.ok(rBad.problems.some((p) => p.includes("未核实风险清单")));
});

test("结构校验：cases/rows 非数组、timeLimitReport/attack/estimate 形态不符 → 各自红出声", () => {
  for (const [patch, keyword] of [
    [{ cases: "x" }, "cases"],
    [{ rows: null }, "rows"],
    [{ timeLimitReport: [] }, "上限判定结果"],
    [{ attack: 3 }, "攻击队列结果"],
    [{ estimate: undefined }, "预估结果"],
  ]) {
    const r = buildFinishReport({ ...allGreen(), ...patch });
    assert.equal(r.ok, false, `${keyword} 形态不符应红`);
    assert.ok(r.problems.some((p) => p.includes(keyword)), `${keyword} 红行应在 problems：${JSON.stringify(r.problems)}`);
  }
});

test("攻击队列条目缺 id、上限判定含登记外 case → 红出声（口径不一致 = 核对没做全）", () => {
  const r1 = buildFinishReport({ ...allGreen(), attack: { queue: [{ kind: "未豁免" }], validExemptions: [], invalidExemptions: [], problems: [], notices: [] } });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some((p) => p.includes("缺 id")));
  const brMismatch = judgeTimeLimitReport({ cases: CASES, rows: [...ROWS, { id: "CX", ms: 1, cpuMs: 1 }], passedMap: PASSED, suiteWallLimitMs: SUITE_LIMIT });
  const r2 = buildFinishReport({ ...allGreen(), timeLimitReport: brMismatch });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some((p) => p.includes("登记外 case") || p.includes("口径不一致")));
});

// ---- T2：E9 事实核查记录 ----

test("evidence：E9 事实核查记录入参——形态不符红出声（顶层非对象 / envInventory 非数组 / assumptions 非对象 / 计数非整数 / rows 非数组）", () => {
  for (const [bad, keyword] of [
    ["x", "事实核查记录 evidence"],
    [[], "事实核查记录 evidence"],
    [{ envInventory: "x" }, "evidence.envInventory"],
    [{ assumptions: [] }, "evidence.assumptions"],
    [{ assumptions: { 推断: -1, 虚构: 0, rows: [] } }, "evidence.assumptions.推断"],
    [{ assumptions: { 推断: 0, 虚构: 1.5, rows: [] } }, "evidence.assumptions.虚构"],
    [{ assumptions: { 推断: 0, 虚构: 0, rows: "x" } }, "evidence.assumptions.rows"],
  ]) {
    const r = buildFinishReport({ ...allGreen(), evidence: bad });
    assert.equal(r.ok, false, `${keyword} 形态不符应红`);
    assert.ok(r.problems.some((p) => p.includes(keyword)), `${keyword} 红行应在 problems：${JSON.stringify(r.problems)}`);
  }
  const rMissing = buildFinishReport(allGreen());
  assert.equal(rMissing.ok, true, "evidence 缺省不红（可选登记）");
  assert.deepEqual(rMissing.evidence, { envInventory: null, assumptions: { 推断: 0, 虚构: 0, rows: [] } });
});

test("evidence：带出——report.evidence 原样落盘，摘要行追加「论据 推断 N / 虚构 N」", () => {
  const ENV = [
    { 项: "真机验证入口", 内容: "node probe/e2e/a.mjs", 依据: "docs/verification.md:1" },
    { 项: "登记清单", 内容: "无——本项目不要求登记映射表", 依据: "AGENTS.md 已读全篇" },
  ];
  const ROWS = [
    { id: "A1", 论据: "推断一", 分类: "推断" },
    { id: "A3", 论据: "推断二", 分类: "推断" },
    { id: "A2", 论据: "虚构前提", 分类: "虚构", 处置: "删除节点 B2" },
  ];
  const r = buildFinishReport({ ...allGreen(), evidence: { envInventory: ENV, assumptions: { 推断: 2, 虚构: 1, rows: ROWS } } });
  assert.equal(r.ok, true, `合法 evidence 不得红：${JSON.stringify(r.problems)}`);
  assert.deepEqual(r.evidence.envInventory, ENV);
  assert.deepEqual(r.evidence.assumptions, { 推断: 2, 虚构: 1, rows: ROWS });
  const line = finishReportSummaryLine(r);
  assert.ok(line.includes("论据 推断 2 / 虚构 1"), `摘要行缺论据段：${line}`);
  assert.equal(finishReportSummaryLine(buildFinishReport(allGreen())).includes("论据 推断 0 / 虚构 0"), true, "缺省计 0");
});

test("finishReportSummaryLine：一行汇总含判定、case 通过数、攻击三态、预估对比、风险与累计", () => {
  const r = buildFinishReport(allGreen({ counters: { timeLimitChecks: 9, exemptionInvalidations: 2 } }));
  const line = finishReportSummaryLine(r);
  for (const kw of ["通过", "case 3/3", "队列 0", "失效豁免 0", "有效豁免 1", "within", "930ms", "未核实风险 2 条", "limitations 1 条", "上限核对 13 次", "豁免失效 2 次"]) {
    assert.ok(line.includes(kw), `汇总行缺「${kw}」：${line}`);
  }
  const bad = finishReportSummaryLine(null);
  assert.ok(bad.includes("不通过"), "空输入给保守汇总不抛异常");
});
