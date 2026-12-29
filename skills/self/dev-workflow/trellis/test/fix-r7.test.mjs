import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFlow, checkRecordedHandlings } from "../lib/state-machine.mjs";
import { appendRecord, appendTransitionLogLineLocked, withTransitionLock } from "../lib/records.mjs";
import { atomicWriteJson, hashEnvelope, readEnvelopeJson, readJson } from "../lib/store.mjs";
import { currentHead } from "../lib/git.mjs";

const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_OFF_EVENT = "托管切换·关·用户接管原话";
const BLOCK_EVENT_DEV = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
const BLOCK_EVENT_REQ = "红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）";
const USER_ROW_EVENT = "用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决";
const ABANDON_EVENT = "用户已放弃";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r7-"));
}

/**
 * @param {string} runDir
 * @returns {string[]}
 */
function logLines(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
}

/** @param {string} runDir */
async function seedSnapshot(runDir) {
  await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
    userMessages: [
      { messageId: "m-0", text: "好的，我来看看 code review 的结果", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-1", text: "放弃本次交付", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-2", text: "继续托管下去", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-3", text: "我来接管", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-4", text: "环境已修复可以继续", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-5", text: "第一行\n第二行", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-6", text: "这里有一个\t制表符", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-7", text: "我看看 code\u200Breview 的结果（粘贴自带零宽空格）", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-8", text: "粘贴文本\u200C含零宽\u200D连接符\u2060\u0085\u00AD\u001B\u2800\u3164\u115F\u1160\uFFA0\u0300", sessionId: "s-1", timestamp: NOW() },
    ],
  });
}

const INVISIBLE_REFS = [" ", "\n", "\t", "\u200B", "\u0085", "\u2060", "\u00AD", "\u001B", "\u2800", "\u3164"];

/**
 * @param {string} runDir
 * @param {string} gateId
 * @param {Record<string, unknown>} [extra]
 */
async function seedGate(runDir, gateId, extra = {}) {
  await atomicWriteJson(join(runDir, "run", "gates", gateId + ".json"), hashEnvelope({
    gateId, stage: "需求", result: "通过", duration: { wallMs: 0 },
    inputFingerprint: { head: "0".repeat(40), changedFiles: [] }, ...extra,
  }));
}

/**
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 * @returns {Promise<Record<string, unknown>>}
 */
async function seedDelivery(runDir, state, extra = {}) {
  const basis = BASIS;
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  /** @type {Record<string, unknown>} */
  const body = {
    deliveryId: "d-r7", name: "d-r7", taskRepo: runDir, runDir, skillVersion: "r7", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r7" }], userMessages: [{ messageId: "m-0", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    baselineCommit: { hash: /** @type {string} */ (await currentHead()), source: "配置时 HEAD", lockedAt: NOW() },
    ...extra,
  };
  await appendRecord(runDir, "Delivery", body);
  return body;
}

/**
 * @param {string} runDir
 * @param {string} state
 * @param {string | null} [blockedFromState]
 */
async function seedView(runDir, state, blockedFromState = null) {
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state, updatedAt: NOW(), blockedFromState });
}

/** @param {string} runDir */
async function viewOf(runDir) {
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  return view !== null && typeof view === "object" ? { state: view.state, blockedFromState: view.blockedFromState } : null;
}

/** @returns {Promise<string>} */
async function freshBlockedOn() {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "阻塞待用户", "开发");
  await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [
    { redItemId: "r-f", category: "设施错误" },
    { redItemId: "r-1", category: "需用户裁决" },
  ] });
  return runDir;
}

/**
 * @param {Array<{ redItemId: string, category: string }>} [redItems]
 * @returns {Promise<string>}
 */
async function blockedViaPipeline(redItems = [{ redItemId: "r-f", category: "需用户裁决" }, { redItemId: "r-1", category: "需用户裁决" }]) {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "开发");
  await seedGate(runDir, "g-dev", { stage: "开发", result: "判红", redItems });
  const moved = await applyFlow("delivery", BLOCK_EVENT_DEV, { runDir, delegatedHandlingRef: redItems[0].redItemId });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "开发", to: "阻塞待用户" }, "真实进阻塞前置步");
  return runDir;
}

/** @param {string} runDir */
async function exitViaPipeline(runDir) {
  const moved = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "阻塞待用户", to: "执行计划" }, "真实出阻塞前置步");
}

/** @param {string} runDir */
function forgedPayload(runDir) {
  return applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "验收", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
}

const FORGED_REJECTED = /blockedFromState 与 state\/delivery\.json 视图不一致[\s\S]*R5-2[\s\S]*载荷="验收" 视图="开发"/;

test("fix-r7 R7F-1①：checkRecordedHandlings 对 userMessageRef 空格 / 换行 / 制表 / 零宽等零内容字符 退 2（快照含同字符不放行）；含零宽空格的真实原话通过", async () => {
  const runDir = await blockedViaPipeline();
  for (const blank of INVISIBLE_REFS) {
    await assert.rejects(
      () => checkRecordedHandlings(runDir, [{ redItemId: "r-f", userAction: "已裁决", userMessageRef: blank }], []),
      /userMessageRef 不在任何对话快照[\s\S]*R5-4[\s\S]*不含可见字符[\s\S]*userMessageRef=/,
      "不含可见字符的原话引用 userMessageRef=" + JSON.stringify(blank) + " 退 2",
    );
  }
  await checkRecordedHandlings(runDir, [{ redItemId: "r-f", userAction: "已裁决", userMessageRef: "我来接管" }], []);
  await checkRecordedHandlings(runDir, [{ redItemId: "r-f", userAction: "已裁决", userMessageRef: "我看看 code\u200Breview 的结果" }], []);
});

test("fix-r7 R7F-1②：case 派发中断 handling userMessageRef 单空格 / 零宽空格 退 2 且 Delivery.handlings 不落盘；设施错误红项仍活动，开 行被 R4-3 拦", async () => {
  const runDir = await blockedViaPipeline([{ redItemId: "r-f", category: "设施错误" }, { redItemId: "r-1", category: "需用户裁决" }]);
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已登记" }));
  for (const blank of [" ", "\u200B", "\u2060"]) {
    await assert.rejects(
      () => applyFlow("case", "派发中断（I1.27）", { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已修复环境", userMessageRef: blank } }),
      /userMessageRef 不在任何对话快照[\s\S]*R5-4[\s\S]*不含可见字符/,
      "零内容原话 " + JSON.stringify(blank) + " 的处理记录退 2",
    );
  }
  const afterReject = /** @type {{ handlings?: unknown[] }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.equal("handlings" in afterReject, false, "判拒不落盘：聚合无 handlings 键");
  assert.equal(logLines(runDir).length, 1, "判拒不落盘：日志仍只有进阻塞行（无 case 行）");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /R4-3[\s\S]*设施错误/,
    "r-f 未被洗成已处理，开 行被 R4-3 类别前置核拦",
  );
});

test("fix-r7 R7F-1③：user 行 userQuoteRefs=[零宽空格] 退 2；托管切换·关 / 开 userMessageRef 零内容字符 退 2（连发供给不成立）；视图 / 日志 / 切换记录无副作用", async () => {
  const runDir = await freshBlockedOn();
  await assert.rejects(
    () => applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: ["\u200B"], snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符[\s\S]*引用="\u200b"/,
    "userQuoteRefs 零宽空格退 2",
  );
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "\u2060", snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符[\s\S]*引用="\u2060"/,
    "托管切换 userMessageRef 词连接符退 2",
  );
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "判拒不落盘：视图不变");
  assert.equal(logLines(runDir).length, 0, "判拒不落盘：日志无行");
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["\u00AD"], snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符[\s\S]*引用="\u00ad"/,
    "开 行 userQuoteRefs 软连字符退 2",
  );
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, blockedFromState: "开发", agentJudgment: "否", userMessageRef: "\u2800", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符[\s\S]*引用="\u2800"/,
    "开 行 userMessageRef 盲文空白退 2",
  );
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "\u3164", userQuoteRefs: ["环境已修复可以继续"], snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符[\s\S]*引用="\u3164"/,
    "再 关 谚文填充退 2",
  );
  const delivery = /** @type {{ delegationTransitions?: unknown[] }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.equal(delivery.delegationTransitions?.length, 2, "切换记录只多出合法 关 的 1 条（零内容原话未触发任何切换）");
  assert.equal(logLines(runDir).length, 1, "日志仍只有合法 关 行");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "视图不变");
});

test("fix-r7 R7F-2①：关 自环后下一笔 repair 视图 blockedFromState 仍=开发；伪载荷 验收 退 2（R5-2）；被拒转移不留视图副作用", async () => {
  const runDir = await freshBlockedOn();
  const movedOff = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "关 自环留阻塞");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "关 后视图保留来源态（R6-1）");
  await assert.rejects(
    () => applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: ["这句原话不在任何快照里-R7-探针"], snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2/,
    "前置核退 2",
  );
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "被拒转移的 repair 不改视图（修复前抹成 null）");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "伪载荷 验收 退 2（R5-2 按视图 开发 比对）");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "伪载荷判拒后视图不变");
  assert.equal(logLines(runDir).length, 1, "判拒不落盘：日志仍只有 关 行");
  const moved = await applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
  assert.equal(moved.to, "开发", "合法载荷照常放行");
  assert.deepEqual(await viewOf(runDir), { state: "开发", blockedFromState: null }, "出阻塞后视图置 null");
});

test("fix-r7 R7F-2②：真实两行日志（进阻塞 + 出阻塞）后 repair 置 blockedFromState=null（陈旧 开发 不残留）", async () => {
  const runDir = await blockedViaPipeline();
  await exitViaPipeline(runDir);
  assert.equal(logLines(runDir).length, 2, "崩溃窗前置：日志有进阻塞 + 出阻塞两行");
  await seedView(runDir, "阻塞待用户", "开发");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "这句原话不在任何快照里-R7-探针", snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2/,
    "前置核退 2",
  );
  assert.deepEqual(await viewOf(runDir), { state: "执行计划", blockedFromState: null }, "repair 写出 {执行计划, null}（重放末态非阻塞 → null）");
  assert.equal(logLines(runDir).length, 2, "判拒不落盘");
});

test("fix-r7 R7F-2②b：视图 blockedFromState 毒值（阻塞待用户）且日志无进阻塞行 → repair 设施错误不写盘（不洗 null）", async () => {
  const runDir = await freshBlockedOn();
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  await seedView(runDir, "阻塞待用户", "阻塞待用户");
  const POISON_REJECTED = /设施错误（退出码 2）：state\/delivery\.json 视图 state=阻塞待用户 而 blockedFromState="阻塞待用户" 不是合法来源态[\s\S]*恢复动作 = [^；]*重写 state\/delivery\.json 视图/;
  await assert.rejects(() => forgedPayload(runDir), POISON_REJECTED, "伪载荷 user 行：repair 先行 fail-fast");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "验收", acceptedAsResidual: true, userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    POISON_REJECTED,
    "伪载荷 开 行（B2 形态 handoffExit + acceptedAsResidual）：repair 先行 fail-fast",
  );
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "环境已修复可以继续", snapshotRef: "1" }),
    POISON_REJECTED,
    "合法 关 行同样被 repair 拦（视图毒值未重写前不放行任何转移）",
  );
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "阻塞待用户" }, "fail-fast 不写盘：视图保持毒值待按恢复动作重写");
  assert.equal(logLines(runDir).length, 1, "fail-fast 不落日志");
});

test("fix-r7 R7F-2③：视图缺失 + 聚合登记 {阻塞待用户, 开发} → 关 后视图 {阻塞待用户, 开发}；登记无来源态 → 设施错误不写盘", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  const movedOff = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "登记态定位 关 行");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "视图由登记快照来源态物化（修复前写 null）");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "R5-2 按物化后的视图 开发 比对，伪载荷退 2");
  const brokenRun = tmpRunDir();
  await seedSnapshot(brokenRun);
  await seedDelivery(brokenRun, "阻塞待用户", { blockedFromState: "开发" });
  const file = join(brokenRun, "records", "delivery.json");
  const raw = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(file, "utf8")));
  delete raw.blockedFromState;
  delete raw.hash;
  await atomicWriteJson(file, hashEnvelope(raw));
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: brokenRun, userMessageRef: "我来接管", snapshotRef: "1" }),
    /设施错误（退出码 2）：state\/delivery\.json 视图缺失[\s\S]*阻塞待用户[\s\S]*来源态/,
    "登记 阻塞待用户 无来源态 → 设施错误 fail-fast",
  );
  assert.equal(await viewOf(brokenRun), null, "fail-fast 不写视图");
  assert.equal(logLines(brokenRun).length, 0, "fail-fast 不落日志");
});

test("fix-r7 R7F-2④：memo 命中路径的 repair 仍派生 blockedFromState=开发（崩溃窗回退后伪载荷退 2，连续两次）", async () => {
  const runDir = await blockedViaPipeline([{ redItemId: "r-f", category: "设施错误" }, { redItemId: "r-1", category: "需用户裁决" }]);
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已登记" }));
  await applyFlow("case", "派发中断（I1.27）", { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" } });
  assert.equal(logLines(runDir).length, 3, "日志：进阻塞 + 关 + case 派发中断");
  for (let round = 1; round <= 2; round += 1) {
    await seedView(runDir, "开发", null);
    await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "第 " + String(round) + " 次：memo 续算派生 开发，伪载荷退 2");
    assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "第 " + String(round) + " 次：repair 恢复视图来源态");
  }
  assert.equal(logLines(runDir).length, 3, "伪载荷判拒不落盘");
});

test("fix-r7 R7F-3：repair 在转移写锁内——持锁写者临界期间 B 的 repair 不写视图；A 落盘后 B 按新末态定位，日志无断链行", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "需求", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "需求");
  await seedGate(runDir, "g-req", { stage: "需求", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  const movedIn = await applyFlow("delivery", BLOCK_EVENT_REQ, { runDir, delegatedHandlingRef: "r-1" });
  assert.deepEqual({ from: movedIn.from, to: movedIn.to }, { from: "需求", to: "阻塞待用户" }, "真实进阻塞：日志 1 行");
  await seedView(runDir, "需求", null);
  /** @type {Promise<string>} */
  let pendingB = Promise.resolve("");
  let bSettled = false;
  let settledDuringHold = true;
  /** @type {{ state: unknown, blockedFromState: unknown } | null} */
  let heldView = null;
  await withTransitionLock(runDir, async () => {
    const b = applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "需求" }).then(
      () => { bSettled = true; return "ok"; },
      (/** @type {unknown} */ error) => { bSettled = true; return error instanceof Error ? error.message : String(error); },
    );
    pendingB = b;
    await new Promise((resolve) => { setTimeout(() => { resolve(undefined); }, 0); });
    heldView = await viewOf(runDir);
    settledDuringHold = bSettled;
    await appendTransitionLogLineLocked(runDir, { machine: "delivery", event: ABANDON_EVENT, from: "阻塞待用户", to: "已放弃", at: NOW(), userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
    await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "已放弃", updatedAt: NOW(), blockedFromState: null });
  });
  const outcome = await pendingB;
  assert.deepEqual(heldView, { state: "需求", blockedFromState: null }, "持锁期间 B 的 repair 未写视图（修复前以旧日志末态 {阻塞待用户, 需求} 覆写）");
  assert.equal(settledDuringHold, false, "持锁期间 B 未结束");
  assert.match(outcome, /表外转移（退出码 1，不落盘）[\s\S]*当前态=已放弃/, "B 按锁内新读数（已放弃）定位：表外退 1");
  const lines = logLines(runDir);
  assert.equal(lines.length, 2, "日志无断链行");
  const last = /** @type {{ from: string; to: string }} */ (JSON.parse(lines[1]));
  assert.deepEqual({ from: last.from, to: last.to }, { from: "阻塞待用户", to: "已放弃" }, "末行 = A 的转移");
  assert.deepEqual(await viewOf(runDir), { state: "已放弃", blockedFromState: null }, "视图 = A 写回的末态（不被陈旧 repair 覆写）");
});

test("fix-r7 R7F-2⑤：无日志视图 {执行计划, 开发} 的陈旧来源态不作权威——进阻塞 # 引用执行计划期门禁照常放行", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "执行计划", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "执行计划", "开发");
  await seedGate(runDir, "g-plan", { stage: "执行计划", result: "判红", redItems: [{ redItemId: "r-p", category: "设施错误" }] });
  const moved = await applyFlow("delivery", BLOCK_EVENT_DEV, { runDir, delegatedHandlingRef: "run/gates/g-plan.json#redItems[0].redItemId" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "执行计划", to: "阻塞待用户" }, "非阻塞视图上的陈旧来源态不参与阶段集核");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "执行计划" }, "进阻塞记新来源态 执行计划");
});
