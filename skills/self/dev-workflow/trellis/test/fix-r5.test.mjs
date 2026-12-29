import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli/trellis.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { applyFlow, resolveTarget } from "../lib/state-machine.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readEnvelopeJson, readJson, resolveRunDir } from "../lib/store.mjs";

import { currentHead } from "../lib/git.mjs";
import { TRANSITION_MACHINE_NAMES, TRANSITION_TABLES } from "../lib/transition-tables.mjs";

const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_ON_NONBLOCK_EVENT = "托管切换·开·非阻塞态开启授权托管";
const ACC_EXIT_VARIANT = "验收已判红·红项类别 = 实现类 ∧ 同轮无 设计类 红项";
const ACC_EXIT_CANONICAL = "验收已判红·红项类别 = 实现类 ∧ 同轮无设计类红项";
const DA_EXIT_VARIANT = "缺陷攻击已判红·红项类别 = 实现类 ∧ 同轮无 设计类 红项·不须补 case";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r5-"));
}

/**
 * @param {string} runDir
 * @returns {string[]}
 */
function logLines(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
}

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-r5-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-r5-repo-"));
  /** @param {string[]} args @returns {void} */
  const spawnGit = (args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  spawnGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-r5 task repo\n");
  spawnGit(["add", "README.md"]);
  spawnGit(["-c", "user.email=r5@example.invalid", "-c", "user.name=r5", "commit", "-q", "-m", "r5 seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-r5" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: NOW() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    mkdirSync(join(runDir, "state"), { recursive: true });
    return await fn(runDir);
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/** @param {string} runDir */
async function seedSnapshot(runDir) {
  await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
    userMessages: [
      { messageId: "m-1", text: "放弃本次交付", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-2", text: "继续托管下去", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-3", text: "我来接管", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-4", text: "环境已修复可以继续", sessionId: "s-1", timestamp: NOW() },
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
    gateId, stage: "需求", result: "通过", duration: { wallMs: 0 },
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
    deliveryId: "d-r5", name: "d-r5", taskRepo: runDir, runDir, skillVersion: "r5", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r5" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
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
 * @param {string} [blockedFromState]
 */
async function seedView(runDir, state, blockedFromState) {
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state, updatedAt: NOW(), blockedFromState: blockedFromState ?? null });
}

/**
 * @param {Record<string, unknown>} [extra]
 * @param {Array<Record<string, unknown>>} [gates]
 * @returns {Promise<string>}
 */
async function freshBlockedOn(extra = {}, gates) {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
    ...extra,
  });
  await seedView(runDir, "阻塞待用户", "开发");
  const gateDefs = gates ?? [{ gateId: "g-new", stage: "开发", result: "判红", redItems: [
    { redItemId: "r-1", category: "需用户裁决" },
    { redItemId: "r-2", category: "需用户裁决" },
  ] }];
  for (const def of gateDefs) {
    const { gateId, ...rest } = def;
    await seedGate(runDir, /** @type {string} */ (gateId), rest);
  }
  return runDir;
}

/**
 * @param {string} state
 * @param {string} event
 * @param {string} gateId
 * @param {Array<{ redItemId: string, category: string }>} redItems
 * @returns {Promise<string>}
 */
async function freshGated(state, event, gateId, redItems) {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, state, { plans: [{ planId: "p-1", generatedAt: NOW() }] });
  await seedView(runDir, state);
  await seedGate(runDir, gateId, { stage: state, result: "判红", redItems });
  void event;
  return runDir;
}

test("fix-r5 R5-2：视图 需求 + 载荷 开发 退 2 不落盘（P2 跨期引用探针）；handoffExit 同口径；比对通过后阶段集核按视图值；视图缺失回退载荷 + 枚举核", async () => {
  const p2 = tmpRunDir();
  await seedSnapshot(p2);
  await seedDelivery(p2, "阻塞待用户", {
    blockedFromState: "需求",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(p2, "阻塞待用户", "需求");
  await seedGate(p2, "g-dev", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: p2, delegatedHandlingRef: "g-dev", blockedFromState: "开发", acceptedAsResidual: true, userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /blockedFromState 与 state\/delivery\.json 视图不一致[\s\S]*R5-2[\s\S]*载荷="开发" 视图="需求"/,
    "载荷伪造 blockedFromState 跨期引用退 2（P2 探针回归断言）",
  );
  assert.deepEqual(logLines(p2), [], "P2 判拒不落盘");
  const p2View = /** @type {{ state?: unknown }} */ (await readJson(join(p2, "state", "delivery.json")));
  assert.equal(p2View.state, "阻塞待用户", "P2 判拒不推进视图");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: p2, delegatedHandlingRef: "g-dev", blockedFromState: "需求", acceptedAsResidual: true, userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /阶段集[\s\S]*R4-4 \/ R5-1/,
    "载荷 = 视图值时阶段集核按视图值跑（来源态不被载荷操纵）",
  );
  const p2c = await freshBlockedOn();
  await assert.rejects(
    () => applyFlow("delivery", "用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决", { runDir: p2c, blockedFromState: "验收", userQuoteRefs: ["我来接管"], snapshotRef: "1" }),
    /视图不一致[\s\S]*R5-2[\s\S]*载荷="验收" 视图="开发"/,
    "user 行具体目标分支同受总则核（伪验收分支定位被拦，P2b 形态不设防通道封死）",
  );
  const p2cOk = await freshBlockedOn();
  const movedUser = await applyFlow("delivery", "用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决", { runDir: p2cOk, blockedFromState: "开发", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
  assert.equal(movedUser.to, "开发", "载荷 = 视图值的 user 行照常分流放行");
  const p2b = tmpRunDir();
  await seedSnapshot(p2b);
  await seedDelivery(p2b, "阻塞待用户", {
    blockedFromState: "需求",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(p2b, "阻塞待用户", "需求");
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: p2b, delegatedHandlingRef: "r-2", blockedFromState: "验收", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /视图不一致[\s\S]*R5-2/,
    "handoffExit 目标解析同源按视图核（伪 验收 不再直达验收期）",
  );
  const okRun = await freshBlockedOn();
  const moved = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: okRun, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(moved.to, "执行计划", "载荷 = 视图值的标准出阻塞形态放行（既有行为不回退）");
  const fallback = await resolveTarget({ from: "阻塞待用户", event: "托管切换·开", to: "blockedFrom" }, "阻塞待用户", { blockedFromState: "需求" }, "delivery");
  assert.equal(fallback, "需求", "无 runDir 时回退载荷值（dry-run 面旧口径保留）");
});

test("fix-r5 R5-1：# 引用指向另期当轮判红退 2（阶段集共用核）；同期 # 引用照常放行；裸 gateId 共用核不回退", async () => {
  const p1 = await freshBlockedOn({}, [
    { gateId: "g-dev", stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] },
    { gateId: "g-acc", stage: "验收", result: "判红", redItems: [{ redItemId: "r-x", category: "需用户裁决" }] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: p1, delegatedHandlingRef: "run/gates/g-acc.json#redItems[0].redItemId", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /阶段集[\s\S]*R4-4 \/ R5-1[\s\S]*ref=run\/gates\/g-acc\.json/,
    "# 引用另期当轮判红退 2（R5-1 探针回归断言：阶段集核两种引用形态统一）",
  );
  assert.deepEqual(logLines(p1), [], "R5-1 判拒不落盘");
  const okHash = await freshBlockedOn();
  const movedHash = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: okHash, delegatedHandlingRef: "run/gates/g-new.json#redItems[1].redItemId", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(movedHash.to, "执行计划", "同期 # 引用放行（hash 形态既有行为不回退）");
  const bare = await freshBlockedOn({}, [
    { gateId: "g-dev", stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] },
    { gateId: "g-acc", stage: "验收", result: "判红", redItems: [{ redItemId: "r-x", category: "需用户裁决" }] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: bare, delegatedHandlingRef: "g-acc", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /阶段集[\s\S]*R4-4 \/ R5-1/,
    "裸 gateId 另期判红退 2（同一共用核，文案统一）",
  );
});

test("fix-r5 R5-3：非阻塞态开行 ref=r-f 退 2（写入向量封死）；from=开发 直写条目不被吸收、R4-3 仍拦（P3 洗白探针）；from=阻塞待用户 条目照常吸收；管线落盘条目带 from", async () => {
  const p3 = tmpRunDir();
  await seedSnapshot(p3);
  await seedDelivery(p3, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(p3, "开发");
  await seedGate(p3, "g-dev", { stage: "开发", result: "判红", redItems: [
    { redItemId: "r-f", category: "设施错误" },
    { redItemId: "r-1", category: "需用户裁决" },
  ] });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_NONBLOCK_EVENT, { runDir: p3, delegatedHandlingRef: "r-f", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /不得以红项 id 作托管处置 handlingId[\s\S]*R5-3/,
    "非阻塞态行 ref=红项 id 退 2（binding 收紧，写入向量封死）",
  );
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_NONBLOCK_EVENT, { runDir: p3, delegatedHandlingRef: "zzz-unbound", delegatedHandling: { decisionPointRef: { kind: "inline", id: "r-f" }, 处置: "探针处置" }, userQuoteRefs: ["继续托管下去"], snapshotRef: "1" }),
    /不得以红项 id 作托管处置 handlingId[\s\S]*R5-3/,
    "非阻塞态行 inline id=红项 id 退 2（id 等价字段同一禁令）",
  );
  const switchOnly = tmpRunDir();
  await seedSnapshot(switchOnly);
  await seedDelivery(switchOnly, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(switchOnly, "开发");
  const movedSwitch = await applyFlow("delivery", SWITCH_ON_NONBLOCK_EVENT, { runDir: switchOnly, delegatedHandlingRef: "dh-switch-only", delegatedHandling: { decisionPointRef: { kind: "inline", id: "dh-1" }, 处置: "开关自身重开留痕" }, userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.equal(movedSwitch.to, "开发", "非红项 id 的 inline 留痕形态照常放行（R5-6 范围外行为不回退）");
  const whitewash = await freshBlockedOn({
    gateRecords: [{ stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-1", category: "需用户裁决" },
    ] }],
    delegatedHandlings: [{ event: SWITCH_ON_NONBLOCK_EVENT, from: "开发", to: "开发", at: NOW(), handlingId: "r-f", decisionPointRef: { kind: "inline", id: "r-f" } }],
  }, [
    { gateId: "g-new", stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-1", category: "需用户裁决" },
    ] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: whitewash, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /R4-3[\s\S]*设施错误/,
    "非阻塞态开行洗白设施错误探针：from=开发 条目不被吸收，R4-3 仍拦（P3 回归断言）",
  );
  const absorbed = await freshBlockedOn({
    gateRecords: [{ stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] }],
    delegatedHandlings: [{ event: SWITCH_ON_EVENT, from: "阻塞待用户", to: "执行计划", at: NOW(), handlingId: "r-f", decisionPointRef: { kind: "inline", id: "r-f" } }],
  }, [
    { gateId: "g-new", stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] },
  ]);
  const movedAbsorbed = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: absorbed, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(movedAbsorbed.to, "执行计划", "出阻塞行写的条目（from=阻塞待用户）吸收不回退");
  const outRun = await freshBlockedOn();
  await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: outRun, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  const outDelivery = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(outRun, "records", "delivery.json")));
  const outEntry = /** @type {Record<string, unknown>} */ ((outDelivery.delegatedHandlings ?? []).at(-1));
  assert.deepEqual({ from: outEntry.from, to: outEntry.to, handlingId: outEntry.handlingId }, { from: "阻塞待用户", to: "执行计划", handlingId: "r-1" }, "出阻塞条目落盘带 from=阻塞待用户");
  const inRun = tmpRunDir();
  await seedSnapshot(inRun);
  await seedDelivery(inRun, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(inRun, "开发");
  await seedGate(inRun, "g-new", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-2", category: "需用户裁决" }] });
  await applyFlow("delivery", "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）", { runDir: inRun, delegatedHandlingRef: "r-2" });
  const inDelivery = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(inRun, "records", "delivery.json")));
  const inEntry = /** @type {Record<string, unknown>} */ ((inDelivery.delegatedHandlings ?? []).at(-1));
  assert.deepEqual({ from: inEntry.from, to: inEntry.to }, { from: "开发", to: "阻塞待用户" }, "进阻塞条目落盘带 from=来源态（留痕非处置）");
});

test("fix-r5 R5-4：record handlings 原话不在快照退 2（P5 探针）；id ∉ 全集与设施类 userAction ≠ 已修复环境退 2；合法处理记录退 0 且出阻塞放行；等值重录不误伤", async () => {
  await withRunDir(async (runDir) => {
    await seedSnapshot(runDir);
    await seedDelivery(runDir, "阻塞待用户", {
      blockedFromState: "开发",
      delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
      gateRecords: [{ stage: "开发", result: "判红", redItems: [
        { redItemId: "r-f", category: "设施错误" },
        { redItemId: "r-1", category: "需用户裁决" },
      ] }],
    });
    await seedView(runDir, "阻塞待用户", "开发");
    await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-1", category: "需用户裁决" },
    ] });
    const body = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    /**
     * @param {unknown[]} handlings
     * @returns {Record<string, unknown>}
     */
    const withHandlings = (handlings) => ({ ...body, handlings });
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    /**
     * @param {Record<string, unknown>} payload
     * @param {number} expectedCode
     * @param {RegExp} [pattern]
     * @param {string} [label]
     */
    const recordExpect = async (payload, expectedCode, pattern, label) => {
      out.length = 0;
      err.length = 0;
      const code = await runCli(["record", "Delivery", JSON.stringify(payload)], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
      const text = out.join("\n") + "\n" + err.join("\n");
      assert.equal(code, expectedCode, (label ?? "record handlings") + " 的退出码（输出：" + text.slice(0, 300) + "）");
      if (pattern) assert.match(text, pattern, label ?? "record handlings");
    };
    await recordExpect(withHandlings([{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "这句原话不在任何快照里" }]), 2, /userMessageRef 不在任何对话快照[\s\S]*R5-4/, "伪造原话退 2（P5 探针回归断言）");
    const afterReject = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    assert.equal("handlings" in afterReject, false, "判拒不落盘：聚合无 handlings 键");
    await recordExpect(withHandlings([{ redItemId: "r-ghost", userAction: "已裁决", userMessageRef: "我来接管" }]), 2, /不在当轮红项待处理全集[\s\S]*R5-4/, "任意 id 直写退 2");
    await recordExpect(withHandlings([{ redItemId: "r-f", userAction: "已裁决", userMessageRef: "我来接管" }]), 2, /userAction 限 已修复环境[\s\S]*R5-4/, "设施类裁决退 2（I1.8 类别限）");
    const legit = { ...body, handlings: [{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" }] };
    await recordExpect(legit, 0, undefined, "合法处理记录退 0");
    const after = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    assert.deepEqual(after.handlings, [{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" }], "合法记录落盘");
    const moved = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
    assert.equal(moved.to, "执行计划", "真实用户处理记录吸收后出阻塞放行（通道合法语义保留）");
    const currentAfterMoved = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    const withRuling = { ...currentAfterMoved, handlings: [
      .../** @type {unknown[]} */ (currentAfterMoved.handlings ?? []),
      { redItemId: "r-1", userAction: "已裁决", userMessageRef: "我来接管" },
    ] };
    await recordExpect(withRuling, 0, undefined, "需用户裁决类新增条目（已裁决 + 快照原话）退 0：类别限只对设施类");
    const currentBody = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    await recordExpect(currentBody, 0, undefined, "等值重录退 0：增量核不重判历史条目");
  });
});

test("fix-r5 R5-5：变体文本 + 混合类别退 2（验收 / 15a 两行）；原文混合类别退 2 不回退；纯实现类 + 变体放行；表列派生与表常量全量核", async () => {
  const acc = await freshGated("验收", ACC_EXIT_CANONICAL, "g-acc", [
    { redItemId: "a-impl", category: "实现类" },
    { redItemId: "b-design", category: "设计类" },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", ACC_EXIT_VARIANT, { runDir: acc, gateRecordId: "g-acc" }),
    /声明排除的红项类别[\s\S]*混合类别判红不得走该行[\s\S]*排除类别=设计类/,
    "验收行变体文本 + 混合类别退 2（R5-5 探针回归断言：排除核读表行列，不读宿主原始事件）",
  );
  assert.deepEqual(logLines(acc), [], "变体判拒不落盘（b-design 不再从 redItemRefs 静默丢失）");
  const da = await freshGated("缺陷攻击", "缺陷攻击已判红·红项类别 = 实现类 ∧ 同轮无设计类红项·不须补 case", "g-da", [
    { redItemId: "a-impl", category: "实现类" },
    { redItemId: "b-design", category: "设计类" },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", DA_EXIT_VARIANT, { runDir: da, gateRecordId: "g-da" }),
    /声明排除的红项类别[\s\S]*排除类别=设计类/,
    "15a 行变体文本 + 混合类别退 2",
  );
  const accCanonical = await freshGated("验收", ACC_EXIT_CANONICAL, "g-acc", [
    { redItemId: "a-impl", category: "实现类" },
    { redItemId: "b-design", category: "设计类" },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", ACC_EXIT_CANONICAL, { runDir: accCanonical, gateRecordId: "g-acc" }),
    /声明排除的红项类别/,
    "原文混合类别退 2（列路径既有核不回退）",
  );
  const accSingle = await freshGated("验收", ACC_EXIT_CANONICAL, "g-acc", [{ redItemId: "a-impl", category: "实现类" }]);
  const movedSingle = await applyFlow("delivery", ACC_EXIT_VARIANT, { runDir: accSingle, gateRecordId: "g-acc" });
  assert.deepEqual({ from: movedSingle.from, to: movedSingle.to }, { from: "验收", to: "执行计划" }, "纯实现类 + 变体文本放行（normalizeEvent 命中表行，redItemRefs 单类别照常）");
  const row = /** @type {{ redItemRefs?: string[] }} */ (JSON.parse(logLines(accSingle)[0]));
  assert.deepEqual(row.redItemRefs, ["a-impl"], "redItemRefs 由门禁记录派生");
  const rules = TRANSITION_TABLES.delivery.transitions;
  for (const eventText of ["缺陷攻击已判红·红项类别 = 实现类 ∧ 同轮无设计类红项·不须补 case", ACC_EXIT_CANONICAL]) {
    const hit = rules.filter((entry) => entry.event === eventText);
    assert.ok(hit.length > 0, "表含事件行：" + eventText);
    for (const entry of hit) {
      const derived = String(entry.event).replace(/\s+/g, "").match(/同轮无(.+?)红项/)?.[1];
      assert.deepEqual({ forbid: entry.forbidRedCategory, derived }, { forbid: "设计类", derived: "设计类" }, "forbidRedCategory 列 = 规范事件负向语义捕获（列与回退同口径）：" + eventText);
    }
  }
  assert.equal(TRANSITION_MACHINE_NAMES.length, 7);
  let totalRules = 0;
  for (const machine of TRANSITION_MACHINE_NAMES) {
    const machineRules = TRANSITION_TABLES[machine].transitions;
    assert.ok(machineRules.length > 0, machine + " 表规则非空");
    for (const entry of machineRules) {
      assert.equal(typeof entry.from, "string");
      assert.equal(typeof entry.to, "string");
      assert.equal(typeof entry.event, "string");
    }
    totalRules += machineRules.length;
  }
  assert.equal(totalRules, 255, "七台机全量总规则数 = 255");
});

/**
 * @param {string} runDir
 * @param {string[]} argv
 * @param {number} expectedCode
 * @param {RegExp} [pattern]
 * @param {string} [label]
 */
async function cliExpect(runDir, argv, expectedCode, pattern, label) {
  assert.ok(runDir.length > 0);
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(argv, { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
  const text = out.join("\n") + "\n" + err.join("\n");
  assert.equal(code, expectedCode, (label ?? argv.join(" ")) + " 的退出码（输出：" + text.slice(0, 300) + "）");
  if (pattern) assert.match(text, pattern, label ?? argv.join(" "));
}
