import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFlow, applyTransition, checkRecordedHandlings, transition } from "../lib/state-machine.mjs";
import { appendRecord } from "../lib/records.mjs";
import { atomicWriteJson, hashEnvelope, readEnvelopeJson, readJson } from "../lib/store.mjs";
import { currentHead } from "../lib/git.mjs";

const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_OFF_EVENT = "托管切换·关·用户接管原话";
const BLOCK_EVENT_DEV = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
const USER_ROW_EVENT = "用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决";
const INTERRUPT_EVENT = "派发中断（I1.27）";

const INVISIBLE_INVENTORY = [
  "\u200B", "\u200C", "\u200D", "\u0085", "\u180E", "\u2060", "\u061C", "\u0000", "\u0007", "\u001B",
  "\u007F", "\u2800", "\u3164", "\u1160", "\u115F", "\uFFA0", "\u0300", "\u00AD", "\u{1D159}",
];
const INVISIBLE_MESSAGE = "粘贴文本\u200B" + INVISIBLE_INVENTORY.slice(1).sort().join("") + "结束";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r8-"));
}

/**
 * @param {string} runDir
 * @returns {string[]}
 */
function logLines(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  try {
    return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

/** @param {string} runDir */
async function seedSnapshot(runDir) {
  await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
    userMessages: [
      { messageId: "m-2", text: "继续托管下去", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-3", text: "我来接管", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-4", text: "环境已修复可以继续", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-8", text: INVISIBLE_MESSAGE, sessionId: "s-1", timestamp: NOW() },
    ],
  });
}

/**
 * @param {string} runDir
 * @param {string} gateId
 * @param {Record<string, unknown>} [extra]
 */
async function seedGate(runDir, gateId, extra = {}) {
  await atomicWriteJson(join(runDir, "run", "gates", gateId + ".json"), hashEnvelope({
    gateId, stage: "开发", result: "判红", duration: { wallMs: 0 },
    inputFingerprint: { head: "0".repeat(40), changedFiles: [] }, ...extra,
  }));
}

/**
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 */
async function seedDelivery(runDir, state, extra = {}) {
  const basis = BASIS;
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  /** @type {Record<string, unknown>} */
  const body = {
    deliveryId: "d-r8", name: "d-r8", taskRepo: runDir, runDir, skillVersion: "r8", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r8" }], userMessages: [{ messageId: "m-0", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    baselineCommit: { hash: /** @type {string} */ (await currentHead()), source: "配置时 HEAD", lockedAt: NOW() },
    ...extra,
  };
  await appendRecord(runDir, "Delivery", body);
}

/**
 * @param {string} runDir
 * @param {string} state
 * @param {string | null | undefined} [blockedFromState]
 */
async function seedView(runDir, state, blockedFromState) {
  /** @type {Record<string, unknown>} */
  const view = { machine: "delivery", state, updatedAt: NOW() };
  if (blockedFromState !== undefined) view.blockedFromState = blockedFromState;
  await atomicWriteJson(join(runDir, "state", "delivery.json"), view);
}

/** @param {string} runDir */
async function viewOf(runDir) {
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  return view !== null && typeof view === "object" ? { state: view.state, blockedFromState: view.blockedFromState } : null;
}

/** @returns {Promise<string>} */
async function blockedStartFixture() {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedGate(runDir, "g-new", { redItems: [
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
  await seedGate(runDir, "g-dev", { redItems });
  const moved = await applyFlow("delivery", BLOCK_EVENT_DEV, { runDir, delegatedHandlingRef: redItems[0].redItemId });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "开发", to: "阻塞待用户" }, "真实进阻塞前置步");
  return runDir;
}

/** @param {string} runDir */
function forgedPayload(runDir) {
  return applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "验收", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
}

const PROBE_QUOTE = "这句原话不在任何快照里-R8-探针";

/** @param {string} runDir */
function rejectedProbe(runDir) {
  return applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: [PROBE_QUOTE], snapshotRef: "1" });
}

const FORGED_REJECTED = /blockedFromState 与 state\/delivery\.json 视图不一致[\s\S]*R5-2[\s\S]*载荷="验收" 视图="开发"/;
const PROBE_REJECTED = /原话引用不在对话快照[\s\S]*I1\.2/;

/**
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<string>}
 */
async function rejectionMessage(fn) {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("预期被拒的转移波通过了");
}

test("fix-r8 R8F-1④：零内容字符全集（trim 后长度 1）在快照内时 record / interrupt / user 行 / 关 行 四路径逐字符退 2，不落盘", async () => {
  const runDir = await blockedViaPipeline([{ redItemId: "r-f", category: "设施错误" }, { redItemId: "r-1", category: "需用户裁决" }]);
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已登记" }));
  const snapshot = /** @type {{ userMessages?: Array<{ text?: unknown }> }} */ (await readJson(join(runDir, "snapshot", "1.json")));
  assert.ok(Array.isArray(snapshot.userMessages) && snapshot.userMessages.some((m) => INVISIBLE_INVENTORY.every((c) => typeof m.text === "string" && m.text.includes(c))), "前提：快照一条消息含全集每个字符");
  for (const invisible of INVISIBLE_INVENTORY) {
    const ref = "零内容字符 U+" + (invisible.codePointAt(0) ?? 0).toString(16).toUpperCase();
    await assert.rejects(
      () => checkRecordedHandlings(runDir, [{ redItemId: "r-f", userAction: "已裁决", userMessageRef: invisible }], []),
      /userMessageRef 不在任何对话快照[\s\S]*R5-4[\s\S]*不含可见字符/,
      "record 通道 " + ref,
    );
    await assert.rejects(
      () => applyFlow("case", INTERRUPT_EVENT, { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已修复环境", userMessageRef: invisible } }),
      /userMessageRef 不在任何对话快照[\s\S]*R5-4[\s\S]*不含可见字符/,
      "interrupt 通道 " + ref,
    );
    await assert.rejects(
      () => applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: [invisible], snapshotRef: "1" }),
      /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符/,
      "user 行 " + ref,
    );
    await assert.rejects(
      () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: invisible, snapshotRef: "1" }),
      /原话引用不在对话快照[\s\S]*I1\.2[\s\S]*不含可见字符/,
      "关 行 " + ref,
    );
  }
  const delivery = /** @type {{ handlings?: unknown[]; delegationTransitions?: unknown[] }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.equal("handlings" in delivery, false, "record / interrupt 判拒不落盘：聚合无 handlings 键");
  assert.equal(delivery.delegationTransitions?.length, 1, "关 行判拒不落盘：切换记录仍只有 fixture 的 1 条");
  assert.equal(logLines(runDir).length, 1, "日志仍只有进阻塞行");
  await checkRecordedHandlings(runDir, [{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "粘贴文本\u200B" }], []);
});

test("fix-r8 R8F-2①：视图 {阻塞待用户} 缺键 / null / 空串 无日志 → repair 按登记快照物化 {阻塞待用户, 开发}；关 后保留；伪载荷退 2", async () => {
  for (const missing of [undefined, null, ""]) {
    const runDir = await blockedStartFixture();
    await seedView(runDir, "阻塞待用户", missing);
    await assert.rejects(() => rejectedProbe(runDir), PROBE_REJECTED, "观察用探针：前置核退 2");
    assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "缺键形态 " + JSON.stringify(missing) + "：repair 物化登记快照来源态（修复前视图原样、来源态缺失）");
    await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "物化后 R5-2 按视图 开发 比对，伪载荷退 2");
    assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "伪载荷判拒后视图不变");
    assert.equal(logLines(runDir).length, 0, "repair 物化与判拒都不落日志");
  }
  const runDir = await blockedStartFixture();
  await seedView(runDir, "阻塞待用户");
  const movedOff = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "关 自环留阻塞");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "关 后视图 = 物化的登记快照来源态（修复前 {阻塞待用户, null}）");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "伪载荷 user 行 验收 退 2（修复前直达验收）");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "验收", acceptedAsResidual: true, userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /blockedFromState 与 state\/delivery\.json 视图不一致[\s\S]*载荷="验收" 视图="开发"/,
    "伪载荷 开 行 handoffExit + acceptedAsResidual 退 2",
  );
  assert.equal(logLines(runDir).length, 1, "判拒不落日志");
});

test("fix-r8 R8F-2① / R8B-2：视图缺来源态 + 登记快照 {需求} 无来源态 → 设施错误不写盘；文案按实读数报登记态、恢复动作可执行", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "需求", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "阻塞待用户");
  const text = await rejectionMessage(() => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" }));
  assert.match(text, /^设施错误（退出码 2）：state\/delivery\.json 视图 state=阻塞待用户 而缺 blockedFromState（undefined） 而 delivery 当前态 = 阻塞待用户，阻塞来源态无从派生/, "缺来源态且无登记来源 → 设施错误");
  assert.match(text, /日志：无转移日志；登记快照 state="需求" blockedFromState=undefined/, "登记快照 state 按实读数报");
  assert.equal(/登记快照 state=阻塞待用户/.test(text), false, "不得错报登记态");
  assert.equal(/补齐登记快照/.test(text), false, "无 CLI 写入口的动作不列为恢复动作");
  assert.match(text, /恢复动作 = 按阻塞起点的真实来源态重写 state\/delivery\.json 视图（\{state: 阻塞待用户, blockedFromState: <来源态>\}）后重试$/);
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: undefined }, "fail-fast 不写视图（仍为宿主种的缺键形态）");
  assert.equal(logLines(runDir).length, 0, "fail-fast 不落日志");
});

test("fix-r8 R8F-2②：日志派生在场（真实进阻塞行）时 repair 以派生值覆写毒值视图，伪载荷退 2", async () => {
  const runDir = await blockedViaPipeline();
  await seedView(runDir, "阻塞待用户", "阻塞待用户");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "repair 写出派生值 开发，R5-2 按其比对");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "毒值被派生值覆写（合法修正路径）");
  assert.equal(logLines(runDir).length, 1, "判拒不落日志");
});

test("fix-r8 R8F-2③：仅自环日志 + 非阻塞态陈旧视图 → repair 按登记快照物化（不写 null）；登记快照无来源态 → 设施错误", async () => {
  const runDir = await blockedStartFixture();
  await seedView(runDir, "阻塞待用户", "开发");
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.equal(logLines(runDir).length, 1, "前置：日志只有 关 自环行");
  await seedView(runDir, "开发", "执行计划");
  await assert.rejects(() => rejectedProbe(runDir), PROBE_REJECTED, "观察用探针：前置核退 2");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "登记快照 {阻塞待用户, 开发} 物化（修复前写 {阻塞待用户, null}）");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "物化后伪载荷退 2");
  const plainRun = tmpRunDir();
  await seedSnapshot(plainRun);
  await seedDelivery(plainRun, "需求", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(plainRun, "阻塞待用户", "开发");
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: plainRun, userMessageRef: "我来接管", snapshotRef: "1" });
  await seedView(plainRun, "开发", "执行计划");
  await assert.rejects(
    () => rejectedProbe(plainRun),
    /设施错误（退出码 2）：state\/delivery\.json 视图 state="开发" 不是阻塞态视图[\s\S]*当前态 = 阻塞待用户，阻塞来源态无从派生[\s\S]*登记快照 state="需求" blockedFromState=undefined[\s\S]*不静默写 null/,
    "非阻塞态陈旧视图 + 无登记来源 → 设施错误（不写 null）",
  );
  assert.deepEqual(await viewOf(plainRun), { state: "开发", blockedFromState: "执行计划" }, "fail-fast 不写视图");
});

test("fix-r8 R8F-2 R6-1：直调 applyTransition 关 自环不回写毒值；下一轮 repair 按登记快照收敛，伪载荷退 2", async () => {
  const runDir = await blockedStartFixture();
  await seedView(runDir, "阻塞待用户", "阻塞待用户");
  const moved = await applyTransition(runDir, "delivery", SWITCH_OFF_EVENT, { userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "直调 关 自环");
  const afterDirect = /** @type {{ blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(afterDirect?.blockedFromState === "阻塞待用户", false, "毒值不原样回写（修复前 R6-1 保留毒值）");
  await assert.rejects(() => forgedPayload(runDir), FORGED_REJECTED, "repair 按登记快照收敛到 开发 后伪载荷退 2");
  assert.deepEqual(await viewOf(runDir), { state: "阻塞待用户", blockedFromState: "开发" }, "收敛到合法来源态");
  assert.equal(logLines(runDir).length, 1, "伪载荷判拒不落日志");
});

test("fix-r8 R8B-2：视图缺失 + 仅自环日志 + 登记快照 {需求} → 设施错误不写盘，文案报「日志只有自环行」与实读登记态，恢复动作只列重写视图", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "需求", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "阻塞待用户", "开发");
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.equal(logLines(runDir).length, 1, "前置：日志只有 关 自环行");
  await rmSync(join(runDir, "state", "delivery.json"));
  const text = await rejectionMessage(() => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "环境已修复可以继续", snapshotRef: "1" }));
  assert.match(text, /^设施错误（退出码 2）：state\/delivery\.json 视图缺失 而 delivery 当前态 = 阻塞待用户，阻塞来源态无从派生/);
  assert.match(text, /日志：只有自环行，无进阻塞行，来源态不在日志里/, "日志形态按实情报（来源态只在已丢的视图里）");
  assert.match(text, /登记快照 state="需求" blockedFromState=undefined/, "登记态按实读数报");
  assert.equal(/登记快照 state=阻塞待用户/.test(text), false, "不得错报登记态");
  assert.equal(/补齐登记快照/.test(text), false, "无 CLI 写入口的动作不列为恢复动作");
  assert.match(text, /恢复动作 = 按阻塞起点的真实来源态重写 state\/delivery\.json 视图/);
  assert.equal(await viewOf(runDir), null, "fail-fast 不写视图");
  assert.equal(logLines(runDir).length, 1, "fail-fast 不落日志");
});

test("fix-r8 R8B-3：并发重复 seq 重铸经 tmp + rename 原子落盘（inode 更替），内容完整、无 .tmp- 残留", async () => {
  const runDir = tmpRunDir();
  const dupRow = { seq: 1, machine: "assertion-change", event: INTERRUPT_EVENT, from: "一致性检查中", to: "已注解", at: NOW() };
  mkdirSync(join(runDir, "log"), { recursive: true });
  const dupLine = JSON.stringify(hashEnvelope(dupRow));
  const logFile = join(runDir, "log", "transitions.jsonl");
  writeFileSync(logFile, dupLine + "\n" + dupLine + "\n", "utf8");
  await atomicWriteJson(join(runDir, "state", "assertion-change.json"), { machine: "assertion-change", state: "已注解", updatedAt: NOW(), blockedFromState: null });
  const inodeBefore = /** @type {{ ino?: number }} */ (/** @type {unknown} */ (statSync(logFile))).ino;
  const moved = await applyFlow("assertion-change", INTERRUPT_EVENT, { runDir });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已注解", to: "已注解" }, "重铸后转移恢复");
  assert.equal(
    /** @type {{ ino?: number }} */ (/** @type {unknown} */ (statSync(logFile))).ino === inodeBefore,
    false,
    "重铸落盘是新文件（tmp + rename）；整文件覆写会沿用原 inode",
  );
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq);
  assert.deepEqual(seqs, [1, 2, 3], "重铸按行序号重排（1,2）+ 新落盘行 3");
  assert.deepEqual(readdirSync(join(runDir, "log")), ["transitions.jsonl"], "无 .tmp- 残留");
});

test("fix-r8 R8C-1：blockedFromState=（初始）——transition 退 2 不解析出非法目标态；repair 不以 （初始） 物化、视图值 （初始） fail-fast", async () => {
  await assert.rejects(
    () => transition("delivery", SWITCH_ON_EVENT, { currentState: "阻塞待用户", blockedFromState: "（初始）", delegatedHandlingRef: "r-1", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /用法错误（退出码 2）：blockedFromState="（初始）" 不是合法来源状态；合法值域（[\s\S]*=需求 \/ 对齐① \/ 详细设计 \/ 对齐② \/ 执行计划 \/ 停等 \/ 开发 \/ 缺陷攻击 \/ 验收/,
    "（初始） 不是合法来源态（修复前解析出 to=（初始））",
  );
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "阻塞待用户", { blockedFromState: "开发" });
  const file = join(runDir, "records", "delivery.json");
  const raw = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(file, "utf8")));
  raw.blockedFromState = "（初始）";
  delete raw.hash;
  await atomicWriteJson(file, hashEnvelope(raw));
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "我来接管", snapshotRef: "1" }),
    /设施错误（退出码 2）：state\/delivery\.json 视图缺失[\s\S]*登记快照 state="阻塞待用户" blockedFromState="（初始）"/,
    "登记快照 （初始） 视同无值 → 设施错误",
  );
  assert.equal(await viewOf(runDir), null, "不物化视图");
  const poisonRun = await blockedStartFixture();
  await seedView(poisonRun, "阻塞待用户", "开发");
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: poisonRun, userMessageRef: "我来接管", snapshotRef: "1" });
  await seedView(poisonRun, "阻塞待用户", "（初始）");
  await assert.rejects(
    () => forgedPayload(poisonRun),
    /设施错误（退出码 2）：state\/delivery\.json 视图 state=阻塞待用户 而 blockedFromState="（初始）" 不是合法来源态/,
    "视图值 （初始） = 毒值 → 设施错误",
  );
  assert.deepEqual(await viewOf(poisonRun), { state: "阻塞待用户", blockedFromState: "（初始）" }, "fail-fast 不写盘");
});
