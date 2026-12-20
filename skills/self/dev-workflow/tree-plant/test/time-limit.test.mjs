// 双口径上限判定（lib/time-limit.mjs）：单条三关逐关（上限关 OR 分支与 unknown 不可用分支、硬超时关、
// 功能断言关）、整套第四关（累加、未配置注明、缺数红）、judgeTimeLimitReport 汇总（记录对不上、
// notes 带出）。纯函数判定，无真实进程、无等待。

import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeTimeLimitReport, judgeSingle, judgeSuite, rowCpuMs, rowWallMs } from "../lib/time-limit.mjs";

const row = (ms, cpuMs) => ({ id: "C1", ms, cpuMs });
const gateOf = (verdict, name) => {
  const g = verdict.gates.find((x) => x.gate === name);
  assert.ok(g, `缺 ${name} 关`);
  return g;
};

test("rowWallMs：wallMs 优先、兼容 ms 字段，缺数返回 null 不冒充 0", () => {
  assert.equal(rowWallMs({ ms: 100 }), 100);
  assert.equal(rowWallMs({ wallMs: 200, ms: 100 }), 200);
  assert.equal(rowWallMs({ ms: -1 }), null);
  assert.equal(rowWallMs({ ms: "x" }), null);
  assert.equal(rowWallMs(undefined), null);
});

test("rowCpuMs：数字照回，unknown、缺字段、非法值一律 unknown", () => {
  assert.equal(rowCpuMs({ cpuMs: 0 }), 0);
  assert.equal(rowCpuMs({ cpuMs: 12.9 }), 12.9);
  assert.equal(rowCpuMs({ cpuMs: "unknown" }), "unknown");
  assert.equal(rowCpuMs({}), "unknown");
  assert.equal(rowCpuMs({ cpuMs: -5 }), "unknown");
});

test("上限关：墙钟分支放行（CPU unknown 只走墙钟分支且放行）", () => {
  const v = judgeSingle({ id: "C1", 上限wall: 500, 上限cpu: "unknown", 超时: 1000 }, row(400, "unknown"), true);
  assert.equal(v.ok, true);
  assert.match(gateOf(v, "上限关").detail, /墙钟 400ms ≤ 上限wall 500ms/);
  assert.match(gateOf(v, "上限关").detail, /CPU 分支不可用/);
});

test("上限关：CPU 分支放行（墙钟超上限但 CPU 合格）", () => {
  const v = judgeSingle({ id: "C1", 上限wall: 100, 上限cpu: 200 }, row(150, 50), true);
  assert.equal(gateOf(v, "上限关").ok, true);
  assert.match(gateOf(v, "上限关").detail, /CPU 分支放行|CPU 50ms ≤ 上限cpu 200ms/);
});

test("上限关：CPU unknown 时不默认合格——墙钟也超则红，明细点明 unknown 不可用", () => {
  const v = judgeSingle({ id: "C1", 上限wall: 100, 上限cpu: 200 }, row(150, "unknown"), true);
  const g = gateOf(v, "上限关");
  assert.equal(g.ok, false);
  assert.match(g.detail, /cpuMs="unknown"/);
  assert.match(g.detail, /不默认合格/);
});

test("上限关：两上限都缺 = 无放行依据（红），不静默当合格", () => {
  const v = judgeSingle({ id: "C1" }, row(10, 10), true);
  assert.equal(gateOf(v, "上限关").ok, false);
  assert.match(gateOf(v, "上限关").detail, /未登记有效 上限wall/);
});

test("上限关：上限wall 缺、上限cpu 在场且合格 → 经 CPU 分支放行", () => {
  const v = judgeSingle({ id: "C1", 上限cpu: 100 }, row(9999, 20), true);
  assert.equal(gateOf(v, "上限关").ok, true);
});

test("硬超时关：上限关绿也拦——绝对上限不受 OR 规则影响", () => {
  const v = judgeSingle({ id: "C1", 上限wall: 60000, 上限cpu: 5000, 超时: 50 }, row(111, 3), true);
  assert.equal(gateOf(v, "上限关").ok, true);
  assert.equal(gateOf(v, "硬超时关").ok, false);
  assert.match(gateOf(v, "硬超时关").detail, /超单条硬超时 50ms/);
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => r.includes("硬超时关红")));
});

test("硬超时关：墙钟在超时内绿；超时值缺失按红出声（调用方负责回落 caseTimeoutMs）", () => {
  assert.equal(gateOf(judgeSingle({ id: "C1", 超时: 200 }, row(150, "unknown"), true), "硬超时关").ok, true);
  const missing = judgeSingle({ id: "C1" }, row(10, "unknown"), true);
  assert.equal(gateOf(missing, "硬超时关").ok, false);
  assert.match(gateOf(missing, "硬超时关").detail, /不可判/);
  assert.equal(gateOf(judgeSingle({ id: "C1", 超时: 200 }, row(300, "unknown"), true, { timeoutMs: 250 }), "硬超时关").ok, false, "注入 timeoutMs 覆盖登记值");
});

test("功能断言关：false 与 undefined 都红（缺结果 = 核对没做）", () => {
  assert.equal(gateOf(judgeSingle({ id: "C1", 上限wall: 500, 超时: 1000 }, row(10, "unknown"), false), "功能断言关").ok, false);
  assert.equal(gateOf(judgeSingle({ id: "C1", 上限wall: 500, 超时: 1000 }, row(10, "unknown")), "功能断言关").ok, false);
});

test("三关齐绿：ok true、reasons 空、无 timing 行时各关按缺数红", () => {
  const green = judgeSingle({ id: "C1", 上限wall: 500, 上限cpu: "unknown", 超时: 1000 }, row(100, "unknown"), true);
  assert.equal(green.ok, true);
  assert.deepEqual(green.reasons, []);
  const noRow = judgeSingle({ id: "C1", 上限wall: 500, 超时: 1000 }, undefined, true);
  assert.equal(noRow.ok, false);
  assert.ok(noRow.reasons.length >= 2);
});

test("judgeSuite：累加 ≤ 上限绿；超上限红并给出超出毫秒数", () => {
  const rows = [row(100, 1), { id: "C2", ms: 200, cpuMs: 1 }];
  const ok = judgeSuite(rows, 300);
  assert.equal(ok.ok, true);
  assert.equal(ok.totalWallMs, 300);
  const bad = judgeSuite(rows, 150);
  assert.equal(bad.ok, false);
  assert.equal(bad.overByMs, 150);
  assert.match(bad.problems[0], /合计 300ms 超整套上限 150ms（超出 150ms）/);
});

test("judgeSuite：未配置 = 关不启用且注明（ok true + note）；配置非法 = 红", () => {
  const off = judgeSuite([row(100, 1)], undefined);
  assert.equal(off.enabled, false);
  assert.equal(off.ok, true);
  assert.match(off.note, /未配置 suiteWallLimitMs/);
  const offNull = judgeSuite([row(100, 1)], null);
  assert.equal(offNull.enabled, false);
  const bad = judgeSuite([row(100, 1)], 0);
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /配置非法/);
});

test("judgeSuite：空记录与缺墙钟都红（合计失真的核对不是核对）", () => {
  const empty = judgeSuite([], 1000);
  assert.equal(empty.ok, false);
  assert.match(empty.problems[0], /空 caseMs/);
  const missing = judgeSuite([{ id: "C1", cpuMs: 5 }], 1000);
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /无有效墙钟记录/);
});

test("judgeTimeLimitReport：全绿端到端（含整套关）", () => {
  const cases = [
    { id: "C1", 上限wall: 500, 上限cpu: "unknown", 超时: 1000 },
    { id: "C2", 上限wall: 300, 上限cpu: 100, 超时: 1000 },
  ];
  const rows = [
    { id: "C1", ms: 100, cpuMs: "unknown" },
    { id: "C2", ms: 200, cpuMs: 50 },
  ];
  const r = judgeTimeLimitReport({ cases, rows, passedMap: { C1: true, C2: true }, suiteWallLimitMs: 1000 });
  assert.equal(r.ok, true);
  assert.equal(r.perCase.length, 2);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.notes, []);
});

test("judgeTimeLimitReport：case 无记录、记录无 case、断言缺失分别红出声", () => {
  const cases = [{ id: "C1", 上限wall: 500, 超时: 1000 }];
  const r = judgeTimeLimitReport({ cases, rows: [{ id: "CX", ms: 10, cpuMs: 1 }], passedMap: {}, suiteWallLimitMs: 1000 });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("C1 无耗时记录")));
  assert.ok(r.problems.some((p) => p.includes("CX 无对应登记 case")));
  assert.ok(r.problems.some((p) => p.includes("功能断言")));
});

test("judgeTimeLimitReport：resolveTimeoutMs 回落生效 + Map 形态 passedMap + 未配置整套关的 note 带出", () => {
  const r = judgeTimeLimitReport({
    cases: [{ id: "C1", 上限wall: 500 }],
    rows: [{ id: "C1", ms: 800, cpuMs: "unknown" }],
    passedMap: new Map([["C1", true]]),
    suiteWallLimitMs: undefined,
    resolveTimeoutMs: () => 300,
  });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("超单条硬超时 300ms")));
  assert.ok(r.notes.some((n) => n.includes("未配置 suiteWallLimitMs")));
});

// ---- 修剪修复回归（G2-04）----

test("G2-04：同 id 两条耗时记录出声不静默（按最后一条判定并报问题行）", () => {
  const cases = [{ id: "C1", 上限wall: 5000, 上限cpu: "unknown" }];
  const rows = [row(100, 10), row(9000, 20)];
  const r = judgeTimeLimitReport({ cases, rows, passedMap: { C1: true } });
  assert.ok(
    r.problems.some((p) => p.includes("C1") && p.includes("多条耗时记录")),
    `同 id 重复记账须出声，实际 problems：${r.problems.join("；")}`,
  );
});
