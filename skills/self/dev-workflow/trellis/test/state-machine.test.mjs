// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { loadTransitionTables, resolveTarget, transition, legalEvents, replayTransitions } from "../lib/state-machine.mjs";

const TODO = { skip: "待阶段 1 实现（lib/state-machine.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:d4f5ff1c-2f10-48a1-b83b-c22df683268e (caseId d4f5ff1c-2f10-48a1-b83b-c22df683268e) */
test("delivery 主状态机：四类转移调用序列可达（86 条覆盖，含表外 fail-fast）", TODO, async () => {
  const tables = await loadTransitionTables("transitions");
  assert.ok(tables.delivery.transitions.length >= 86, "delivery 表须覆盖 docs/1 §4.1 全部转移行");
  const moved = await transition("delivery", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", { gateRecordId: "g-3a-1" });
  assert.deepEqual(moved, { from: "需求", to: "对齐①" });
  await assert.rejects(() => transition("delivery", "表外事件", {}), /表外|合法事件/);
  const events = await legalEvents("delivery", "需求");
  assert.ok(events.includes("用户已放弃"), "合法事件须列出该态全部可走事件");
  const replayed = await replayTransitions(['{"seq":1,"machine":"delivery","from":null,"event":"配置已填写·对话快照已导出","to":"需求"}']);
  assert.equal(replayed.delivery, "需求");
});

/** @candidate trellis:A */
/** trellis-case:4b7684f4-1983-455a-a0d3-133a9af35911 (caseId 4b7684f4-1983-455a-a0d3-133a9af35911) */
test("requirement / requirement-item 状态机：四类转移调用序列（24 + 12 条覆盖）", TODO, async () => {
  const moved = await transition("requirement", "需求已梳理", {});
  assert.deepEqual(moved, { from: "需求梳理中", to: "需求检查中" });
  const item = await transition("requirement-item", "原话歧义·需用户一句话", {});
  assert.deepEqual(item, { from: "未接住", to: "待裁决" });
  const moved2 = await transition("requirement-item", "用户已裁决·不做", {});
  assert.equal(moved2.to, "移出需求清单", "离集端点可作转移目标（I2.16 ⑤）");
});

/** @candidate trellis:A */
/** trellis-case:9a7fd8e7-6926-4fd4-abdb-bb68b12a3ca1 (caseId 9a7fd8e7-6926-4fd4-abdb-bb68b12a3ca1) */
test("design / impl-record 状态机：四类转移调用序列（40 + 16 条覆盖）", TODO, async () => {
  const d = await transition("design", "全部在选候选模型层已补全·已 commit", {});
  assert.deepEqual(d, { from: "模型补全中", to: "模型检查中" });
  const r = await transition("impl-record", "节点已派发·实现尝试已登记·I8.6 预检通过·资源租约已取得", {});
  assert.deepEqual(r, { from: "未派发", to: "实现中" });
  await assert.rejects(() => transition("impl-record", "表外事件", {}), /表外|合法事件/);
});

/** @candidate trellis:A */
/** trellis-case:130754ab-1bd7-4634-b986-0bccaf61c9ae (caseId 130754ab-1bd7-4634-b986-0bccaf61c9ae) */
test("case / assertion-change 状态机：四类转移调用序列（28 + 14 条覆盖）", TODO, async () => {
  const c = await transition("case", "骨架已形成·宿主复制case记录", {});
  assert.equal(c.to, "已登记");
  const a = await transition("assertion-change", "验收期派一致性检查", {});
  assert.deepEqual(a, { from: "已注解", to: "一致性检查中" });
  const same = await transition("assertion-change", "重做后再次 diff·改·仍无注解", {});
  assert.equal(same.from, same.to, "自环不改变状态");
});

/** @candidate trellis:A */
/** trellis-case:1f31630a-480b-4dd1-a0c9-a1513f4447dd (caseId 1f31630a-480b-4dd1-a0c9-a1513f4447dd) */
test("接口 StateMachineApi：动态目标解析（blockedFrom）与求不出退 2", TODO, async () => {
  const target = await resolveTarget({ from: "阻塞待用户", event: "用户已处理红项", to: "blockedFrom" }, "阻塞待用户", { blockedFromState: "需求" });
  assert.equal(target, "需求");
  await assert.rejects(() => resolveTarget({ from: "阻塞待用户", event: "用户已处理红项", to: "blockedFrom" }, "阻塞待用户", {}), /退出 2|求不出|解析/);
  assert.equal(typeof loadTransitionTables, "function");
  assert.equal(typeof legalEvents, "function");
  assert.equal(typeof replayTransitions, "function");
});

/** @candidate trellis:A */
/** trellis-case:cc6c8ab6-730f-49fa-af34-51b5367a9c00 (caseId cc6c8ab6-730f-49fa-af34-51b5367a9c00) */
test("负例：转移日志重放与 state 视图不一致 = 设施错误 → 阻塞待用户（O39）", TODO, async () => {
  const replayed = await replayTransitions(['{"seq":1,"machine":"delivery","from":null,"event":"配置已填写·对话快照已导出","to":"需求"}', '{"seq":2,"machine":"delivery","from":"需求","event":"用户已放弃","to":"已放弃"}']);
  assert.equal(replayed.delivery, "已放弃", "重放结果取日志末态");
  const stateView = { machine: "delivery", state: "需求" };
  assert.ok(replayed.delivery !== stateView.state, "重放结果与 state/delivery.json 不一致");
  const { runCli } = await import("../cli/trellis.mjs");
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(["status"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(code, 2, "status 发现重放与 state 视图不一致 = 设施错误退出 2（docs/3 §4.4 ②）");
  assert.match(out.join("\n") + err.join("\n"), /设施错误|不一致|重放/);
});
