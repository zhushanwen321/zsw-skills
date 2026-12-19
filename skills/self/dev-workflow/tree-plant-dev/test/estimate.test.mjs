// 设计期总耗时预估（lib/estimate.mjs）：串行上界、层序静态预排（同键串行/异键并发/前置/独占/
// trunk 先行）、预算比较四形态（over/within/no-budget/undetermined）、结构问题逐一红出声。
// 纯静态计算，无等待、无进程、无文件——全部用登记对象直喂。

import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateSummaryLine, estimateSuite, parsePrereqs } from "../lib/estimate.mjs";

const c = (id, wall, extra = {}) => ({ id, 命令: `node ${id}.mjs`, ...(wall !== undefined ? { 预算wall: wall } : {}), 关联层: "trunk", ...extra });
const specOf = (cases) => ({ cases, layers: [[]] });

test("parsePrereqs：6.x 同源分隔符与独占记号；非法形态返回 null", () => {
  assert.deepEqual(parsePrereqs("C1；C2，独占"), { after: ["C1", "C2"], exclusive: true });
  assert.deepEqual(parsePrereqs(""), { after: [], exclusive: false });
  assert.deepEqual(parsePrereqs("—"), { after: [], exclusive: false });
  assert.deepEqual(parsePrereqs(undefined), { after: [], exclusive: false });
  assert.equal(parsePrereqs(42), null);
});

test("串行上界 = 全部预计墙钟之和", () => {
  const r = estimateSuite(specOf([c("A", 100), c("B", 200), c("C", 300)]));
  assert.equal(r.serialUpperBoundMs, 600);
});

test("同键串行：makespan 为累加；异键并发 2：makespan 取最慢链", () => {
  const serial = estimateSuite(specOf([c("A", 400, { 资源: "db" }), c("B", 400, { 资源: "db" })]), { concurrency: 2 });
  assert.equal(serial.totalPlannedMs, 800);
  const parallel = estimateSuite(specOf([c("A", 400), c("B", 300)]), { concurrency: 2 });
  assert.equal(parallel.totalPlannedMs, 400);
  const timeline = parallel.stages[0].timeline;
  assert.deepEqual(timeline.map((t) => t.id), ["A", "B"]);
  assert.equal(timeline[1].startMs, 0, "异键两案同时起跑");
});

test("并发度缺省 1：异键两案也串行（6.x 口径：不写 caseConcurrency = 固定 1）", () => {
  const r = estimateSuite(specOf([c("A", 400), c("B", 300)]));
  assert.equal(r.totalPlannedMs, 700);
});

test("前置排序：前置案完成后后案才启动（timeline 断言起跑时刻）", () => {
  const r = estimateSuite(specOf([c("B", 100, { 前置: "A" }), c("A", 300)]), { concurrency: 2 });
  const t = Object.fromEntries(r.stages[0].timeline.map((x) => [x.id, x]));
  assert.equal(t.A.startMs, 0);
  assert.equal(t.B.startMs, 300);
  assert.equal(t.B.endMs, 400);
  assert.equal(r.totalPlannedMs, 400);
});

test("独占记号：独占案运行期其他案不启动", () => {
  const r = estimateSuite(specOf([c("A", 100, { 前置: "独占" }), c("B", 50)]), { concurrency: 2 });
  const t = Object.fromEntries(r.stages[0].timeline.map((x) => [x.id, x]));
  assert.equal(t.B.startMs, 100, "B 等独占案 A 落地才起跑");
  assert.equal(r.totalPlannedMs, 150);
});

test("阶段分组：trunk 先行，枝按登记首现序；总预估 = 各阶段 makespan 累加", () => {
  const r = estimateSuite(specOf([c("B1", 400, { 关联层: "gates" }), c("T1", 200, { 关联层: "trunk" }), c("B2", 100, { 关联层: "executor" })]));
  assert.deepEqual(r.stages.map((s) => s.stage), ["trunk", "gates", "executor"]);
  assert.equal(r.totalPlannedMs, 700);
});

test("关联层 E2E 归一为 trunk（与 G12 同一归类口径，大小写不敏感）", () => {
  const r = estimateSuite(specOf([c("T1", 100, { 关联层: "E2E" }), c("B1", 100, { 关联层: "gates" })]));
  assert.deepEqual(r.stages.map((s) => s.stage), ["trunk", "gates"]);
});

test("预算比较：超支给超出毫秒数；等于预算不算超支（与整套关 ≤ 口径一致）", () => {
  const over = estimateSuite(specOf([c("A", 500)]), { suiteWallBudgetMs: 400 });
  assert.equal(over.verdict, "over");
  assert.equal(over.budget.overByMs, 100);
  assert.match(over.summary, /超支 100ms/);
  const equal = estimateSuite(specOf([c("A", 500)]), { suiteWallBudgetMs: 500 });
  assert.equal(equal.verdict, "within");
  assert.equal(equal.budget.overByMs, 0);
});

test("预算未配置：verdict no-budget + 报告注明（不冒充 within）", () => {
  const r = estimateSuite(specOf([c("A", 500)]), {});
  assert.equal(r.verdict, "no-budget");
  assert.equal(r.budget.configured, false);
  assert.ok(r.notes.some((n) => n.includes("未配置")));
  assert.match(r.summary, /超支裁决不启用/);
});

test("预算未配置但结构有问题：仍是 undetermined（问题优先于口径）", () => {
  const r = estimateSuite(specOf([c("A")]), {});
  assert.equal(r.verdict, "undetermined");
});

test("缺预算登记：不可判定并点名 case（缺数按 0 计会让预估失真）", () => {
  const r = estimateSuite(specOf([c("A", undefined), c("B", 100)]), { suiteWallBudgetMs: 500 });
  assert.equal(r.verdict, "undetermined");
  assert.ok(r.problems.some((p) => p.includes("A") && p.includes("预算wall")));
  assert.equal(r.stages.length, 0, "不可判定时不给出预排数字");
  assert.equal(r.budget.overBudget, null, "不可判定时不出超支裁决");
});

test("前置悬空、跨阶段、成环分别红出声", () => {
  const dangling = estimateSuite(specOf([c("A", 100, { 前置: "NOPE" })]));
  assert.ok(dangling.problems.some((p) => p.includes("不存在的编号")));
  assert.equal(dangling.verdict, "undetermined");
  const cross = estimateSuite(specOf([c("A", 100, { 关联层: "trunk" }), c("B", 100, { 关联层: "gates", 前置: "A" })]));
  assert.ok(cross.problems.some((p) => p.includes("不在同一阶段")));
  const cycle = estimateSuite(specOf([c("A", 100, { 前置: "B" }), c("B", 100, { 前置: "A" })]));
  assert.ok(cycle.problems.some((p) => p.includes("循环")));
});

test("关联层缺失或非字符串：不可归组按红出声", () => {
  const missing = estimateSuite(specOf([{ id: "A", 命令: "x", 预算wall: 100 }]));
  assert.ok(missing.problems.some((p) => p.includes("关联层")));
  const array = estimateSuite(specOf([{ ...c("A", 100), 关联层: ["trunk"] }]));
  assert.ok(array.problems.some((p) => p.includes("关联层")));
});

test("重复 id 与缺 id：红出声", () => {
  const dup = estimateSuite(specOf([c("A", 100), c("A", 200)]));
  assert.ok(dup.problems.some((p) => p.includes("重复")));
  const noId = estimateSuite(specOf([{ 命令: "x", 预算wall: 100, 关联层: "trunk" }]));
  assert.ok(noId.problems.some((p) => p.includes("id")));
});

test("并发度非法：不可判定（不静默回落）", () => {
  const r = estimateSuite(specOf([c("A", 100)]), { concurrency: 0 });
  assert.equal(r.verdict, "undetermined");
  assert.ok(r.problems.some((p) => p.includes("并发度")));
});

test("suiteWallBudgetMs 配置非法：不可判定", () => {
  const r = estimateSuite(specOf([c("A", 100)]), { suiteWallBudgetMs: -5 });
  assert.equal(r.verdict, "undetermined");
  assert.ok(r.problems.some((p) => p.includes("suiteWallBudgetMs")));
});

test("串行上界超但预排未超：注明并发达成前提", () => {
  const r = estimateSuite(specOf([c("A", 400), c("B", 400)]), { concurrency: 2, suiteWallBudgetMs: 500 });
  assert.equal(r.verdict, "within");
  assert.equal(r.serial.overBudget, true);
  assert.ok(r.notes.some((n) => n.includes("并发达成为前提")));
});

test("缺 cases 数组的输入：不可判定并给修复提示", () => {
  const r = estimateSuite({}, { suiteWallBudgetMs: 100 });
  assert.equal(r.verdict, "undetermined");
  assert.ok(r.problems[0].includes("loadSpec"));
});

test("estimateSummaryLine：四形态一行汇总，数字来自结果不编数", () => {
  assert.match(estimateSummaryLine({ verdict: "over", totalPlannedMs: 1200, serialUpperBoundMs: 1200, stages: [1, 2], budget: { budgetMs: 800, overByMs: 400 } }), /超支 400ms/);
  assert.match(estimateSummaryLine({ verdict: "within", totalPlannedMs: 400, serialUpperBoundMs: 800, stages: [1], budget: { budgetMs: 500 } }), /预算内/);
  assert.match(estimateSummaryLine({ verdict: "no-budget", totalPlannedMs: 400, serialUpperBoundMs: 400, stages: [1] }), /未配置/);
  assert.match(estimateSummaryLine({ verdict: "undetermined", stages: [] }), /不可判定/);
});
