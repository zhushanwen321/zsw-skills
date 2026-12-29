import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/trellis.mjs";
import { applyFlow } from "../lib/state-machine.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readEnvelopeJson, readJson, resolveRunDir } from "../lib/store.mjs";

import { currentHead } from "../lib/git.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_OFF_EVENT = "托管切换·关·用户接管原话";
const BLOCK_EVENT = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
const USER_ROW_EVENT = "用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r6-"));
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
    deliveryId: "d-r6", name: "d-r6", taskRepo: runDir, runDir, skillVersion: "r6", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r6" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    baselineCommit: { hash: /** @type {string} */ (await currentHead()), source: "配置时 HEAD", lockedAt: NOW() },
    ...extra,
  };
  await appendRecordForTest(runDir, body);
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} body
 */
async function appendRecordForTest(runDir, body) {
  const { appendRecord } = await import("../lib/records.mjs");
  await appendRecord(runDir, "Delivery", body);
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
async function viewBlockedFrom(runDir) {
  const view = /** @type {{ blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  return view !== null && typeof view === "object" ? view.blockedFromState : undefined;
}

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-r6-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-r6-repo-"));
  /** @param {string[]} args @returns {void} */
  const spawnGit = (args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  spawnGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-r6 task repo\n");
  spawnGit(["add", "README.md"]);
  spawnGit(["-c", "user.email=r6@example.invalid", "-c", "user.name=r6", "commit", "-q", "-m", "r6 seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-r6" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: NOW() });
    const { mkdirSync } = await import("node:fs");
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

/**
 * @param {string} [viewState]
 * @param {string | null} [viewBlockedFrom]
 */
async function freshBlockedOn(viewState = "阻塞待用户", viewBlockedFrom = "开发") {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, viewState, {
    blockedFromState: viewBlockedFrom,
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, viewState, viewBlockedFrom);
  await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [
    { redItemId: "r-f", category: "设施错误" },
    { redItemId: "r-1", category: "需用户裁决" },
  ] });
  return runDir;
}

/** @returns {Promise<string>} */
async function blockedViaPipeline() {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "开发");
  await seedGate(runDir, "g-dev", { stage: "开发", result: "判红", redItems: [
    { redItemId: "r-f", category: "设施错误" },
    { redItemId: "r-1", category: "需用户裁决" },
  ] });
  const moved = await applyFlow("delivery", BLOCK_EVENT, { runDir, delegatedHandlingRef: "r-f" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "开发", to: "阻塞待用户" }, "真实进阻塞前置步");
  return runDir;
}

test("fix-r6 R6-1：阻塞态 关 自环后视图 blockedFromState 仍为来源态（毒值死锁回归）；关 后 user 行放行；关 后 开 行放行", async () => {
  const offRun = await freshBlockedOn();
  const movedOff = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: offRun, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "关 自环留阻塞（fix-r3 R3-3 既有行为不回退）");
  assert.equal(await viewBlockedFrom(offRun), "开发", "关 自环不覆写视图 blockedFromState（修复前被写为 阻塞待用户 毒值）");
  const movedUser = await applyFlow("delivery", USER_ROW_EVENT, { runDir: offRun, blockedFromState: "开发", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
  assert.equal(movedUser.to, "开发", "关 后 user 行照常放行（修复前 blockedFromState=阻塞待用户 毒值致退 2）");
  const onRun = await freshBlockedOn();
  await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: onRun, userMessageRef: "我来接管", snapshotRef: "1" });
  const movedOn = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: onRun, blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.equal(movedOn.to, "执行计划", "关 后 开 行照常放行（deadlock 形态第二出口）");
  const entryRun = await blockedViaPipeline();
  assert.equal(await viewBlockedFrom(entryRun), "开发", "非自环进阻塞仍记 moved.from（SMR-6 / F 语义不回退）");
});

test("fix-r6 R6-4a：进阻塞崩溃窗后 repair 从日志派生 blockedFromState（不再回填旧视图 null）；伪载荷退 2；合法载荷放行", async () => {
  const runDir = await blockedViaPipeline();
  assert.equal(logLines(runDir).length, 1, "崩溃窗前置：日志已有进阻塞行");
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "开发", updatedAt: NOW(), blockedFromState: null });
  await assert.rejects(
    () => applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "验收", userQuoteRefs: ["我来接管"], snapshotRef: "1" }),
    /blockedFromState 与 state\/delivery\.json 视图不一致[\s\S]*R5-2[\s\S]*载荷="验收" 视图="开发"/,
    "崩溃窗后伪载荷退 2（repair 派生恢复总则核，不再静默跳过）",
  );
  assert.equal(await viewBlockedFrom(runDir), "开发", "repairReplayView 后 blockedFromState = 日志来源态（修复前回填旧视图 null）");
  assert.equal(logLines(runDir).length, 1, "判拒不落盘");
  const moved = await applyFlow("delivery", USER_ROW_EVENT, { runDir, blockedFromState: "开发", userQuoteRefs: ["我来接管"], snapshotRef: "1" });
  assert.equal(moved.to, "开发", "崩溃窗修复后合法出口照常放行");
});

test("fix-r6 R6-4b：出阻塞崩溃窗后 repair 置 blockedFromState=null（真实两行日志）；进阻塞 # 引用照常放行（陈旧值误拒回归）", async () => {
  const runDir = await blockedViaPipeline();
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已登记" }));
  await applyFlow("case", "派发中断（I1.27）", { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" } });
  const movedOut = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.equal(movedOut.to, "执行计划", "出阻塞前置步放行");
  const deliveryRows = logLines(runDir).filter((line) => /** @type {{ machine?: unknown }} */ (JSON.parse(line)).machine === "delivery");
  assert.equal(deliveryRows.length, 2, "崩溃窗前置：日志有进阻塞（from=开发）+ 出阻塞两行 delivery 行");
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "阻塞待用户", updatedAt: NOW(), blockedFromState: "开发" });
  await seedGate(runDir, "g-plan", { stage: "执行计划", result: "判红", redItems: [{ redItemId: "r-p", category: "设施错误" }] });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_OFF_EVENT, { runDir, userMessageRef: "这句原话不在任何快照里-R6-探针", snapshotRef: "1" }),
    /原话引用不在对话快照[\s\S]*I1\.2/,
    "观察用探针：前置核退 2",
  );
  const repaired = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.deepEqual({ state: repaired?.state, blockedFromState: repaired?.blockedFromState }, { state: "执行计划", blockedFromState: null }, "repair 写出 {执行计划, null}（陈旧 开发 不残留）");
  const movedBack = await applyFlow("delivery", BLOCK_EVENT, { runDir, delegatedHandlingRef: "run/gates/g-plan.json#redItems[0].redItemId" });
  assert.deepEqual({ from: movedBack.from, to: movedBack.to }, { from: "执行计划", to: "阻塞待用户" }, "进阻塞 # 引用放行（陈旧来源态误拒不再发生）");
  assert.equal(await viewBlockedFrom(runDir), "执行计划", "进阻塞后正常记新来源态 执行计划（非陈旧 开发）");
});

test("fix-r6 R6-2：case 机 派发中断 handling 伪原话 + 已裁决 退 2 且 Delivery.handlings 不变；合法已修复环境 放行落盘且 R4-3 吸收生效", async () => {
  const runDir = await blockedViaPipeline();
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已登记" }));
  await assert.rejects(
    () => applyFlow("case", "派发中断（I1.27）", { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已裁决", userMessageRef: "这句原话不在任何快照里-R6-探针" } }),
    /userMessageRef 不在任何对话快照[\s\S]*R5-4/,
    "派发中断 带 伪原话 handling 退 2（与 record 同源三道核）",
  );
  const afterReject = /** @type {{ handlings?: unknown[] }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.equal("handlings" in afterReject, false, "判拒不落盘：聚合无 handlings 键");
  assert.equal(logLines(runDir).length, 1, "判拒不落盘：日志仍只有进阻塞行（无 case 行）");
  const moved = await applyFlow("case", "派发中断（I1.27）", { runDir, caseId: "c-1", handling: { redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" } });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已登记", to: "已登记" }, "合法 handling 自环放行");
  const after = /** @type {{ handlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.deepEqual(after.handlings, [{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "环境已修复可以继续" }], "合法 handling 落盘 Delivery.handlings");
  const movedOut = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(movedOut.to, "执行计划", "同源核通过的合法处理记录吸收后出阻塞放行");
});

test("fix-r6 R6-3：CLI record handlings userMessageRef 空串退 2 且不落盘（恢复动作 = 从对话快照取原话）", async () => {
  await withRunDir(async (runDir) => {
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
    const body = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const code = await runCli(["record", "Delivery", JSON.stringify({ ...body, handlings: [{ redItemId: "r-f", userAction: "已修复环境", userMessageRef: "" }] })], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
    const text = out.join("\n") + "\n" + err.join("\n");
    assert.equal(code, 2, "空串原话退 2（修复前 length > 0 前提使空串跳过核）");
    assert.match(text, /userMessageRef 不在任何对话快照[\s\S]*R5-4[\s\S]*从对话快照取用户处理该红项的原话/, "文案含 R5-4 定位与恢复动作");
    const after = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    assert.equal("handlings" in after, false, "判拒不落盘：聚合无 handlings 键");
  });
});
