// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
// 节点内 case 属 N1（层 1）；cc6c8ab6 为跨节点 case（N1 重放 + N2 store + N4 status 分发 + N6 一致性核对，I8.15），层 3 层末实测。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTransitionTables, resolveTarget, transition, legalEvents, replayTransitions, applyTransition, recordEvidence } from "../lib/state-machine.mjs";
import { atomicWriteJson, claimActiveDelivery, resolveRunDir, hashEnvelope, verifyEnvelope, readJson } from "../lib/store.mjs";
import { runCli } from "../cli/trellis.mjs";

const TODO_CROSS = { skip: "待阶段 1–3 实现（跨节点：N1 replayTransitions + N2 store + N4 status 分发 + N6 一致性核对；层 3 层末实测，I8.15）" };

/** trellis-case:d4f5ff1c-2f10-48a1-b83b-c22df683268e (caseId d4f5ff1c-2f10-48a1-b83b-c22df683268e) */
test("delivery 主状态机：四类转移调用序列可达（86 条覆盖，含表外 fail-fast）", async () => {
  const tables = await loadTransitionTables("transitions");
  assert.ok(tables.delivery.transitions.length >= 86, "delivery 表须覆盖 docs/1 §4.1 全部转移行");
  const moved = await transition("delivery", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", { gateRecordId: "g-3a-1" });
  assert.deepEqual(moved, { from: "需求", to: "对齐①" });
  await assert.rejects(() => transition("delivery", "表外事件", {}), /表外|合法事件/);
  const events = await legalEvents("delivery", "需求");
  assert.ok(events.includes("用户已放弃"), "合法事件须列出该态全部可走事件");
  /** trellis-annotation: replayTransitions 逐行核哈希信封（G-L1-02），无信封样本行补 hashEnvelope 后传入，断言不变 */
  const replayed = await replayTransitions([JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", from: null, event: "配置已填写·对话快照已导出", to: "需求" }))]);
  assert.equal(replayed.delivery, "需求");
  /** trellis-annotation: RS-43 块内补测（G-L1-03）：applyTransition / recordEvidence 落盘事务与拒读负例，不改既有断言 */
  const kernelDir = mkdtempSync(join(tmpdir(), "trellis-kernel-n1-"));
  await atomicWriteJson(join(kernelDir, "run", "gates", "g-1-需求.json"), hashEnvelope({ gateId: "g-1-需求", stage: "需求", result: "通过", duration: { wallMs: 0 }, inputFingerprint: { head: "0000000000000000000000000000000000000000", changedFiles: [] } }));
  await atomicWriteJson(join(kernelDir, "run", "gates", "g-2-需求.json"), hashEnvelope({ gateId: "g-2-需求", stage: "需求", result: "判红", duration: { wallMs: 0 }, inputFingerprint: { head: "0000000000000000000000000000000000000000", changedFiles: [] }, redItems: [{ redItemId: "red-1", category: "实现类", recoveryAction: "修复后重派", ref: { kind: "case", id: "c-1" } }] }));
  const evidence = await recordEvidence(kernelDir, "g-1-需求", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置");
  assert.deepEqual(evidence, { gateRecordId: "g-1-需求", redItemRefs: [] });
  const withTrigger = await recordEvidence(kernelDir, "g-1-需求", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", "节点完成门禁:层1");
  assert.deepEqual(withTrigger, { gateRecordId: "g-1-需求", gateTrigger: "节点完成门禁:层1", redItemRefs: [] });
  const redEvidence = await recordEvidence(kernelDir, "g-2-需求", "候选清理后门禁判红（6b：类型检查 / 候选标记清理 I3.14 / I2.9 复核）");
  assert.deepEqual(redEvidence, { gateRecordId: "g-2-需求", redItemRefs: ["red-1"] });
  await assert.rejects(() => recordEvidence(kernelDir, "g-missing", "配置已填写·对话快照已导出"), /门禁记录不在场/);
  await assert.rejects(() => recordEvidence(kernelDir, "g-1-需求", "候选清理后门禁判红（6b：类型检查 / 候选标记清理 I3.14 / I2.9 复核）"), /门禁记录与事件不一致/);
  const applied = await applyTransition(kernelDir, "delivery", "配置已填写·对话快照已导出", {});
  assert.deepEqual(applied, { from: "（初始）", to: "需求", logSeq: 1 });
  const logged = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(join(kernelDir, "log", "transitions.jsonl"), "utf8").trim()));
  assert.equal(logged.seq, applied.logSeq);
  assert.equal(verifyEnvelope(logged).ok, true);
  const view = await readJson(join(kernelDir, "state", "delivery.json"));
  assert.equal(/** @type {{ state?: unknown }} */ (view).state, "需求");
  await assert.rejects(() => applyTransition(kernelDir, "delivery", "表外事件", { gateRecordId: "g-missing" }), /门禁记录不在场/);
  await assert.rejects(() => replayTransitions(['{"seq":1,"machine":"delivery","from":"（初始）","event":"配置已填写·对话快照已导出","to":"需求"}']), /哈希信封不符/);
});

/** trellis-case:4b7684f4-1983-455a-a0d3-133a9af35911 (caseId 4b7684f4-1983-455a-a0d3-133a9af35911) */
test("requirement / requirement-item 状态机：四类转移调用序列（24 + 12 条覆盖）", async () => {
  const moved = await transition("requirement", "需求已梳理", {});
  assert.deepEqual(moved, { from: "需求梳理中", to: "需求检查中" });
  const item = await transition("requirement-item", "原话歧义·需用户一句话", {});
  assert.deepEqual(item, { from: "未接住", to: "待裁决" });
  const moved2 = await transition("requirement-item", "用户已裁决·不做", {});
  assert.equal(moved2.to, "移出需求清单", "离集端点可作转移目标（I2.16 ⑤）");
});

/** trellis-case:9a7fd8e7-6926-4fd4-abdb-bb68b12a3ca1 (caseId 9a7fd8e7-6926-4fd4-abdb-bb68b12a3ca1) */
test("design / impl-record 状态机：四类转移调用序列（40 + 16 条覆盖）", async () => {
  const d = await transition("design", "全部在选候选模型层已补全·已 commit", {});
  assert.deepEqual(d, { from: "模型补全中", to: "模型检查中" });
  const r = await transition("impl-record", "节点已派发·实现尝试已登记·I8.6 预检通过·资源租约已取得", {});
  assert.deepEqual(r, { from: "未派发", to: "实现中" });
  await assert.rejects(() => transition("impl-record", "表外事件", {}), /表外|合法事件/);
});

/** trellis-case:130754ab-1bd7-4634-b986-0bccaf61c9ae (caseId 130754ab-1bd7-4634-b986-0bccaf61c9ae) */
test("case / assertion-change 状态机：四类转移调用序列（28 + 14 条覆盖）", async () => {
  const c = await transition("case", "骨架已形成·宿主复制case记录", {});
  assert.equal(c.to, "已登记");
  const a = await transition("assertion-change", "验收期派一致性检查", {});
  assert.deepEqual(a, { from: "已注解", to: "一致性检查中" });
  const same = await transition("assertion-change", "重做后再次 diff·改·仍无注解", {});
  assert.equal(same.from, same.to, "自环不改变状态");
});

/** trellis-case:1f31630a-480b-4dd1-a0c9-a1513f4447dd (caseId 1f31630a-480b-4dd1-a0c9-a1513f4447dd) */
test("接口 StateMachineApi：动态目标解析（blockedFrom）与求不出退 2", async () => {
  const target = await resolveTarget({ from: "阻塞待用户", event: "用户已处理红项", to: "blockedFrom" }, "阻塞待用户", { blockedFromState: "需求" });
  assert.equal(target, "需求");
  await assert.rejects(() => resolveTarget({ from: "阻塞待用户", event: "用户已处理红项", to: "blockedFrom" }, "阻塞待用户", {}), /退出 2|求不出|解析/);
  assert.equal(typeof loadTransitionTables, "function");
  assert.equal(typeof legalEvents, "function");
  assert.equal(typeof replayTransitions, "function");
});

/** trellis-case:cc6c8ab6-730f-49fa-af34-51b5367a9c00 (caseId cc6c8ab6-730f-49fa-af34-51b5367a9c00) */
test("负例：转移日志重放与 state 视图不一致 = 设施错误 → 阻塞待用户（O39）", TODO_CROSS, async () => {
  /** trellis-annotation: replayTransitions / 日志读回逐行核哈希信封（G-L1-02），无信封样本行补 hashEnvelope，断言不变 */
  const lines = [
    JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", from: null, event: "配置已填写·对话快照已导出", to: "需求" })),
    JSON.stringify(hashEnvelope({ seq: 2, machine: "delivery", from: "需求", event: "用户已放弃", to: "已放弃" })),
  ];
  const replayed = await replayTransitions(lines);
  assert.equal(replayed.delivery, "已放弃", "重放结果取日志末态（N1）");
  // 把「日志末态 = 已放弃、state 视图 = 需求」的不一致种进执行目录：存储根 = TRELLIS_HOME（docs/3 §3.1 执行目录），
  // 经 CLI status 出口核设施错误（N4 分发 → N6 一致性核对）；判定不在 N1，所以本 case 是跨节点而非 N1 节点内。
  const repoDir = process.cwd();
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-o39-home-"));
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-o39" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: new Date().toISOString() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    writeFileSync(join(runDir, "log", "transitions.jsonl"), lines.join("\n") + "\n");
    await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "需求" });
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const code = await runCli(["status"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
    assert.equal(code, 2, "status 发现重放与 state 视图不一致 = 设施错误退出 2（docs/3 §4.4 ②）");
    assert.match(out.join("\n") + err.join("\n"), /设施错误|不一致|重放/);
    await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: replayed.delivery });
    /** @type {string[]} */
    const out2 = [];
    assert.equal(await runCli(["status"], { stdout: (/** @type {string} */ l) => out2.push(l), stderr: () => {} }), 0, "视图改为与重放一致后 status 退出 0（对照：退出 2 确由不一致引起）");
    assert.match(out2.join("\n"), /已放弃/, "一致时 status 给出七机当前态");
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
});
