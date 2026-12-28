// fix-r4：修复轮 4（R4-1..R4-6）回归测试。
// 隔离同 fix-r3 口径：TRELLIS_HOME 指临时目录 + 临时 git 仓作 repoDir；lib 面直调 applyFlow + 种聚合 /
// 门禁 / 快照 fixture，CLI 面走 runCli（record Delivery 真实执行）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/trellis.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { applyFlow } from "../lib/state-machine.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readEnvelopeJson, readJson, resolveRunDir } from "../lib/store.mjs";
import { currentHead } from "../lib/git.mjs";
import { generateTransitionTables } from "../scripts/gen-transitions.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

const FAKE_SINGLE_EVENT = "设计出口因待裁决需求判红·授权托管 = 假";
const DEV_BLOCK_EVENT = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_ON_NONBLOCK_EVENT = "托管切换·开·非阻塞态开启授权托管";
const SWITCH_OFF_EVENT = "托管切换·关·用户接管原话";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r4-"));
}

/** @param {string} runDir @returns {string[]} 日志非空行 */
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
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-r4-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-r4-repo-"));
  /** @param {string[]} args @returns {void} */
  const spawnGit = (args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  spawnGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-r4 task repo\n");
  spawnGit(["add", "README.md"]);
  spawnGit(["-c", "user.email=r4@example.invalid", "-c", "user.name=r4", "commit", "-q", "-m", "r4 seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-r4" }, process.env, { create: true });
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

/**
 * 种对话快照（snapshot/1.json；覆盖两类用到的原话：继续托管 / 我来接管）。
 * @param {string} runDir
 */
async function seedSnapshot(runDir) {
  await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
    userMessages: [
      { messageId: "m-1", text: "放弃本次交付", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-2", text: "继续托管下去", sessionId: "s-1", timestamp: NOW() },
      { messageId: "m-3", text: "我来接管", sessionId: "s-1", timestamp: NOW() },
    ],
  });
}

/**
 * 种门禁执行记录（run/gates/<gateId>.json 一条一文件）。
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
 * 种过 Delivery schema 校验的最小聚合。
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 */
async function seedDelivery(runDir, state, extra = {}) {
  const basis = BASIS;
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  /** @type {Record<string, unknown>} */
  const body = {
    deliveryId: "d-r4", name: "d-r4", taskRepo: runDir, runDir, skillVersion: "r4", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r4" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    baselineCommit: { hash: /** @type {string} */ (await currentHead()), source: "配置时 HEAD", lockedAt: NOW() },
    ...extra,
  };
  await appendRecord(runDir, "Delivery", body);
}

/**
 * 种 state 视图。
 * @param {string} runDir
 * @param {string} state
 * @param {string} [blockedFromState]
 */
async function seedView(runDir, state, blockedFromState) {
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state, updatedAt: NOW(), blockedFromState: blockedFromState ?? null });
}

/**
 * 阻塞态 + 开关真 + 当轮判红门禁（r-1 / r-2 需用户裁决）的标准 fixture；extra 追加进聚合。
 * @param {Record<string, unknown>} [extra]
 * @param {Array<Record<string, unknown>>} [gates] 追加的 run/gates 门禁（默认 g-new stage=开发 判红两条）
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

// R4-1：文本判据读表行规范事件——去空格 / 多空格 / 换行变体命中同一表行，判据照常拦；关 / 开 行变体不再误路由
test("fix-r4 R4-1：单分支假行的空白变体开关真退 2（报错含当前态在场 关 行）；关 行变体暂停态放行；开 行变体不抛设施错误", async () => {
  const variants = [
    "设计出口因待裁决需求判红·授权托管=假",
    "设计出口因待裁决需求判红·授权托管  =  假",
    "设计出口因待裁决需求判红·授权托管\n=\n假",
  ];
  for (const [i, variant] of variants.entries()) {
    const runDir = await freshBlockedOn();
    await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
    const delivery = /** @type {{ delegationTransitions?: unknown[] }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
    assert.equal((delivery.delegationTransitions ?? []).at(-1) !== undefined && /** @type {Record<string, unknown>} */ ((delivery.delegationTransitions ?? []).at(-1)).toState, "授权托管", "前置：开关真（变体 " + i + "）");
    await assert.rejects(
      () => applyFlow("delivery", variant, { runDir, gateRecordId: "g-new", delegatedHandlingRef: "r-1" }),
      /只覆盖开关假场景[\s\S]*R4-1[\s\S]*当前态=需求 在场切换行：托管切换·关·用户接管原话/,
      "空白变体经 normalizeEvent 命中同一表行，表行判据照常退 2，且恢复动作列出当前态在场的 关 行（变体 " + i + "）",
    );
    assert.deepEqual(logLines(runDir), [], "退 2 不落盘（变体 " + i + "）");
  }
  // 关 行变体（托管切换 与 关 之间多空格）在暂停态放行：R3-3 关 行放行语义不因变体误入暂停拦截
  const pausedRun = tmpRunDir();
  await seedSnapshot(pausedRun);
  await seedDelivery(pausedRun, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-f", category: "设施错误" }] }],
  });
  await seedView(pausedRun, "阻塞待用户", "开发");
  const movedOff = await applyFlow("delivery", "托管切换 · 关·用户接管原话", { runDir: pausedRun, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "关 行空格变体在暂停态放行（R3-3 行为不回退）");
  const deliveryOff = /** @type {{ delegationTransitions?: Array<Record<string, unknown>>, delegatedHandlings?: unknown[] }} */ (await readEnvelopeJson(join(pausedRun, "records", "delivery.json")));
  const appendedOff = /** @type {Record<string, unknown>} */ ((deliveryOff.delegationTransitions ?? []).at(-1));
  assert.deepEqual({ transitionId: appendedOff.transitionId, toState: appendedOff.toState }, { transitionId: "dt-2", toState: "用户接管" }, "变体切换写入的开关目标态由表行规范事件解析");
  assert.equal((deliveryOff.delegatedHandlings ?? []).length, 0, "关 只写切换记录，不产生托管处置");
  // 开 行变体（开关假）：delegationSwitchTargetOf 改读表行事件后不再抛设施错误，镜像语义保持
  const offRun = tmpRunDir();
  await seedSnapshot(offRun);
  await seedDelivery(offRun, "阻塞待用户", {
    blockedFromState: "需求",
    delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }],
  });
  await seedView(offRun, "阻塞待用户", "需求");
  const movedOn = await applyFlow("delivery", "托管切换 · 开·活动红项全部 ∈ 需用户授权 / 需用户裁决", { runDir: offRun, blockedFromState: "需求", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.equal(movedOn.to, "需求", "开 行空格变体按 blockedFromState 分支放行");
  const deliveryOn = /** @type {{ delegationTransitions?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(offRun, "records", "delivery.json")));
  const appendedOn = /** @type {Record<string, unknown>} */ ((deliveryOn.delegationTransitions ?? []).at(-1));
  assert.deepEqual({ transitionId: appendedOn.transitionId, toState: appendedOn.toState }, { transitionId: "dt-2", toState: "授权托管" }, "开 行变体切换到 授权托管");
});

// R4-2：进阻塞行留痕条目（to = 阻塞待用户）不进已处理集，其 id 复用作出阻塞处置引用退 2（B1 两步绕过封死）
test("fix-r4 R4-2：B1 两步绕过封死——进阻塞 ref=r-2 → 出阻塞 ref=r-2 退 2 且 r-1 不得无记录离开；出阻塞处置才吸收且须绑当轮红项；宿主直写形态不吸收", async () => {
  // B1-step1：开发 → 阻塞待用户（托管分支，决策点引用 r-2）
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(runDir, "开发");
  await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [
    { redItemId: "r-1", category: "需用户裁决" },
    { redItemId: "r-2", category: "需用户裁决" },
  ] });
  const movedIn = await applyFlow("delivery", DEV_BLOCK_EVENT, { runDir, delegatedHandlingRef: "r-2" });
  assert.deepEqual({ from: movedIn.from, to: movedIn.to }, { from: "开发", to: "阻塞待用户" }, "step1：托管分支进阻塞放行（R2 决策点引用原语义）");
  const afterIn = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  const entryIn = /** @type {Record<string, unknown>} */ ((afterIn.delegatedHandlings ?? []).at(-1));
  assert.deepEqual({ handlingId: entryIn.handlingId, to: entryIn.to }, { handlingId: "r-2", to: "阻塞待用户" }, "step1 落一条 to=阻塞待用户 的决策点留痕条目");
  // B1-step2：出阻塞沿用同一 id → 退 2（留痕不是处置），r-1 不得无记录离开
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /已在进阻塞行留痕为决策点引用[\s\S]*R4-2：决策点留痕不是处置/,
    "step2：进阻塞留痕 id 复用作出阻塞处置引用退 2（B1 形态回归断言）",
  );
  assert.equal(logLines(runDir).length, 1, "step2 判拒不落盘（日志仍只有 step1 一行）");
  const stateView = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(stateView.state, "阻塞待用户", "step2 判拒不推进视图");
  const afterOut = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(runDir, "records", "delivery.json")));
  assert.equal((afterOut.delegatedHandlings ?? []).length, 1, "无第二条托管处置");
  assert.ok(!(afterOut.delegatedHandlings ?? []).some((entry) => entry.handlingId === "r-1"), "r-1 无任何处置记录且未离开阻塞");
  // 对照：同 fixture 无留痕（新 runDir）时 出阻塞 ref=r-2 放行——检查不误伤真实处置
  const cleanRun = await freshBlockedOn();
  const movedClean = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: cleanRun, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(movedClean.to, "执行计划", "对照：无进阻塞留痕时 ref=r-2 出阻塞放行（fix-r3 行为不回退）");
  // 吸收规则双面：出阻塞行写的托管处置（to ≠ 阻塞待用户 ∧ 绑当轮红项）吸收 → 该红项退出活动集；
  // 缺 to / 缺 decisionPointRef 的宿主直写形态条目不吸收 → 设施错误红项仍活动，类别前置核照拦
  const absorbedRun = await freshBlockedOn({
    gateRecords: [{ stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] }],
  }, [
    { gateId: "g-new", stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] },
  ]);
  const absorbedDelivery = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(absorbedRun, "records", "delivery.json")));
  absorbedDelivery.delegatedHandlings = [{
    event: SWITCH_ON_EVENT, to: "执行计划", at: NOW(), handlingId: "r-f",
    decisionPointRef: { kind: "inline", id: "r-f" }, delegatedHandlingRef: "r-f",
  }];
  await appendRecord(absorbedRun, "Delivery", absorbedDelivery);
  const movedAbsorbed = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: absorbedRun, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  assert.equal(movedAbsorbed.to, "执行计划", "出阻塞行写的真实托管处置吸收：r-f 退出活动集，类别前置核不再拦");
  const garbageRun = await freshBlockedOn({
    gateRecords: [{ stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] }],
  }, [
    { gateId: "g-new", stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] },
  ]);
  const garbageDelivery = /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(garbageRun, "records", "delivery.json")));
  garbageDelivery.delegatedHandlings = [{ handlingId: "r-f", at: NOW() }];
  await appendRecord(garbageRun, "Delivery", garbageDelivery);  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: garbageRun, delegatedHandlingRef: "r-2", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /R4-3/,
    "缺 to / 缺 decisionPointRef 的直写条目不吸收：设施错误红项仍活动，类别前置核照拦",
  );
});

// R4-3：开 行前置核活动红项全部 ∈ 需用户授权 / 需用户裁决（run/gates 门禁文件读数）——设施错误 / 环境阻塞红项在场即整行退 2
test("fix-r4 R4-3：暂停 / 混合类别下 开 行退 2 指向 用户已处理红项 行；聚合镜像缺席时文件侧仍拦；非阻塞态进阻塞行不触发类别核", async () => {
  const mixedGates = [{ gateId: "g-new", stage: "开发", result: "判红", redItems: [
    { redItemId: "r-f", category: "设施错误" },
    { redItemId: "r-1", category: "需用户裁决" },
    { redItemId: "r-2", category: "需用户裁决" },
  ] }];
  const mixedExtra = {
    gateRecords: [{ stage: "开发", result: "判红", redItems: [
      { redItemId: "r-f", category: "设施错误" },
      { redItemId: "r-1", category: "需用户裁决" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] }],
  };
  const b5a = await freshBlockedOn(mixedExtra, mixedGates);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: b5a, delegatedHandlingRef: "r-f", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /需用户授权 \/ 需用户裁决[\s\S]*R4-3[\s\S]*设施错误[\s\S]*用户已处理红项/,
    "开 行 ref=设施错误红项退 2（B5a 形态：托管不得代决设施错误）",
  );
  const b5b = await freshBlockedOn(mixedExtra, mixedGates);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: b5b, delegatedHandlingRef: "r-1", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /需用户授权 \/ 需用户裁决[\s\S]*R4-3/,
    "开 行 ref=需用户裁决红项在混合类别下同拦（B5b：全部 ∈ 核）",
  );
  // B10 形态：聚合 gateRecords 缺席（宿主镜像未写），run/gates 文件有 设施错误 → 文件读数仍拦
  const b10 = await freshBlockedOn({}, [
    { gateId: "g-b10", stage: "开发", result: "判红", redItems: [{ redItemId: "r-f2", category: "设施错误" }] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: b10, delegatedHandlingRef: "r-9", blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" }),
    /R4-3[\s\S]*设施错误/,
    "聚合镜像缺席时文件侧类别核仍拦（B10 形态，单一读数）",
  );
  assert.deepEqual(logLines(b10), [], "判拒不落盘");
  // 非阻塞态进阻塞行不触发类别核（类别核作用域 = 离开阻塞的行）：设施错误红项在场照样进阻塞（I1.8）
  const entering = tmpRunDir();
  await seedSnapshot(entering);
  await seedDelivery(entering, "开发", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
  });
  await seedView(entering, "开发");
  await seedGate(entering, "g-en", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-fe", category: "设施错误" }] });
  const movedEntering = await applyFlow("delivery", DEV_BLOCK_EVENT, { runDir: entering, delegatedHandlingRef: "r-fe" });
  assert.deepEqual({ from: movedEntering.from, to: movedEntering.to }, { from: "开发", to: "阻塞待用户" }, "非阻塞态进阻塞行不触发类别核（设施错误托管下也进阻塞，I1.8）");
});

// R4-4：裸 gateId ① 分支补阶段集核与 redItems ∩ 活动集核——跨阶段 / 已处理门禁不构成处置依据
test("fix-r4 R4-4：裸门禁引用阶段 ∉ 来源态所在期退 2（B6 形态）；redItems 全部非活动退 2；同阶段合法引用保持放行", async () => {
  const switchPayload = () => ({ blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  // B6：另种 验收 期当轮判红门禁（stage 词 = 验收），阻塞来源 开发 → 阶段集核拦
  const b6 = await freshBlockedOn({}, [
    { gateId: "g-dev", stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] },
    { gateId: "g-acc", stage: "验收", result: "判红", redItems: [{ redItemId: "r-x", category: "需用户裁决" }] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: b6, delegatedHandlingRef: "g-acc", ...switchPayload() }),
    /阶段集[\s\S]*R4-4/,
    "裸门禁引用阶段 ∉ 来源态所在期阶段集退 2（B6 形态）",
  );
  // redItems ∩ 活动红项 = ∅（唯一红项已被用户处理）→ 退 2
  const covered = await freshBlockedOn({ handlings: [{ redItemId: "r-1", userAction: "已裁决", userMessageRef: "我来接管" }] }, [
    { gateId: "g-dev", stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: covered, delegatedHandlingRef: "g-dev", ...switchPayload() }),
    /R4-4：redItems ∩ 活动红项 ≠ ∅/,
    "裸门禁引用 redItems 全部非活动红项退 2",
  );
  // 同阶段合法引用保持放行（fix-r3 movedRed 行为不回退）
  const okRun = await freshBlockedOn({}, [
    { gateId: "g-dev", stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] },
  ]);
  const moved = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: okRun, delegatedHandlingRef: "g-dev", ...switchPayload() });
  assert.equal(moved.to, "执行计划", "裸门禁引用（同阶段、红项活动）保持放行");
});

// R4-5：record Delivery 对 delegatedHandlings 加 delegationTransitions 同款等值检查
test("fix-r4 R4-5：record Delivery 追加 / 改写 delegatedHandlings 退 2 不落盘；等值重录与现值为空省略键放行", async () => {
  await withRunDir(async (runDir) => {
    await seedDelivery(runDir, "需求");
    let deliveries = await readRecords(runDir, "Delivery");
    let body = /** @type {Record<string, unknown>} */ (deliveries[deliveries.length - 1]);
    // 现值为空（载荷省略键 = 空数组等值）放行
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(body)], 0, undefined, "现值为空且载荷省略键退 0（检查不误伤）");
    // 追加一条托管处置 → 退 2 不落盘
    const appended = { ...body, delegatedHandlings: [{ handlingId: "r-1", at: NOW() }] };
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(appended)], 2, /不得改写 delegatedHandlings[\s\S]*R4-5/, "现值为空时载荷带条目退 2（直写已处理集封死）");
    const afterReject = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ ((await readRecords(runDir, "Delivery")).at(-1)));
    assert.equal("delegatedHandlings" in afterReject, false, "判拒不落盘：聚合仍无 delegatedHandlings 键（Delivery 为单文件聚合，查内容不查条数）");
    // 先经受控入口写一条出阻塞托管处置，再尝试 record 改写 → 退 2
    const withEntry = /** @type {Record<string, unknown>} */ (deliveries[deliveries.length - 1]);
    await appendRecord(runDir, "Delivery", { ...withEntry, delegatedHandlings: [{ event: SWITCH_ON_EVENT, to: "执行计划", at: NOW(), handlingId: "r-1", decisionPointRef: { kind: "inline", id: "r-1" } }] });
    deliveries = await readRecords(runDir, "Delivery");
    const current = /** @type {Record<string, unknown>} */ (deliveries[deliveries.length - 1]);
    const tampered = { ...current, delegatedHandlings: [.../** @type {unknown[]} */ (current.delegatedHandlings ?? []), { handlingId: "r-2", at: NOW() }] };
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(tampered)], 2, /不得改写 delegatedHandlings/, "现值非空时载荷值不等退 2");
    const afterTamper = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ ((await readRecords(runDir, "Delivery")).at(-1)));
    assert.deepEqual(afterTamper.delegatedHandlings, current.delegatedHandlings, "改写判拒不落盘（磁盘现值不变）");
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(current)], 0, undefined, "等值重录退 0（与 delegationTransitions 检查同口径）");
  });
});

// R4-6：关 / 开 的非终态通用行——非阻塞态可切回 / 开启，切换只追加切换记录
test("fix-r4 R4-6：表含非终态通用 关 / 开 行（阻塞态开行集不变）；需求态关退 0 追加 用户接管；开发态开退 0 追加 授权托管；docs 与表 regen 一致", async () => {
  const table = /** @type {{ rules?: Array<Record<string, unknown>> }} */ (await readJson(join(SKILL_DIR, "transitions", "delivery.json")));
  const rules = table.rules ?? [];
  const genericOff = rules.find((entry) => entry.from === "需求" && entry.event === SWITCH_OFF_EVENT);
  if (genericOff === undefined) throw new Error("transitions/delivery.json 应含 需求 态的 托管切换·关 通用行（实际不在场，R4-6）");
  assert.deepEqual({ to: genericOff.to, family: genericOff.family, requiresDelegatedAuthority: genericOff.requiresDelegatedAuthority }, { to: "self", family: "delegated", requiresDelegatedAuthority: false });
  const genericOn = rules.find((entry) => entry.from === "开发" && entry.event === SWITCH_ON_NONBLOCK_EVENT);
  if (genericOn === undefined) throw new Error("transitions/delivery.json 应含 开发 态的非阻塞态 开 通用行（实际不在场，R4-6）");
  assert.deepEqual({ to: genericOn.to, family: genericOn.family, requiresDelegatedAuthority: genericOn.requiresDelegatedAuthority }, { to: "self", family: "delegated", requiresDelegatedAuthority: false });
  assert.equal(rules.filter((entry) => entry.event === SWITCH_ON_EVENT && entry.from === "阻塞待用户").length, 2, "阻塞待用户 态 canonical 开 行仍恰两条（handoffExit / blockedFrom，fix-r2-c 契约）");
  assert.equal(rules.filter((entry) => entry.event === SWITCH_OFF_EVENT && entry.from === "阻塞待用户").length, 1, "阻塞待用户 态 canonical 关 行仍恰一条（R3-3 具体行）");
  // 需求 态开关真 → 关 → 追加 用户接管
  const reqRun = tmpRunDir();
  await seedSnapshot(reqRun);
  await seedDelivery(reqRun, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }] });
  await seedView(reqRun, "需求");
  const movedOff = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: reqRun, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "需求", to: "需求" }, "需求 态关自环放行");
  const reqDelivery = /** @type {{ delegationTransitions?: Array<Record<string, unknown>>, delegatedHandlings?: unknown[] }} */ (await readEnvelopeJson(join(reqRun, "records", "delivery.json")));
  const offEntry = /** @type {Record<string, unknown>} */ ((reqDelivery.delegationTransitions ?? []).at(-1));
  assert.deepEqual({ transitionId: offEntry.transitionId, toState: offEntry.toState }, { transitionId: "dt-2", toState: "用户接管" }, "delegationTransitions 追加 用户接管");
  assert.equal((reqDelivery.delegatedHandlings ?? []).length, 0, "关 不产生托管处置");
  assert.equal(logLines(reqRun).length, 1);
  // 开发 态开关假 → 非阻塞态 开 → 追加 授权托管
  const devRun = tmpRunDir();
  await seedSnapshot(devRun);
  await seedDelivery(devRun, "开发");
  await seedView(devRun, "开发");
  const movedOn = await applyFlow("delivery", SWITCH_ON_NONBLOCK_EVENT, { runDir: devRun, userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.deepEqual({ from: movedOn.from, to: movedOn.to }, { from: "开发", to: "开发" }, "开发 态非阻塞态开自环放行");
  const devDelivery = /** @type {{ delegationTransitions?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(devRun, "records", "delivery.json")));
  const onEntry = /** @type {Record<string, unknown>} */ ((devDelivery.delegationTransitions ?? []).at(-1));
  assert.deepEqual({ transitionId: onEntry.transitionId, toState: onEntry.toState }, { transitionId: "dt-1", toState: "授权托管" }, "delegationTransitions 追加 授权托管");
  // docs/1 §4.1 与 committed 表 regen 一致（docs 改行未同步 regen = 红灯）
  const regenDir = mkdtempSync(join(tmpdir(), "trellis-r4-regen-"));
  try {
    await generateTransitionTables(join(SKILL_DIR, "docs", "1-领域模型.md"), regenDir);
    for (const file of ["delivery", "requirement", "design", "requirement-item", "impl-record", "case", "assertion-change"]) {
      const committed = /** @type {Record<string, unknown>} */ (await readJson(join(SKILL_DIR, "transitions", file + ".json")));
      const regenerated = /** @type {Record<string, unknown>} */ (await readJson(join(regenDir, file + ".json")));
      assert.deepEqual(regenerated, committed, "transitions/" + file + ".json 与 docs/1 regen 产物一致");
    }
  } finally {
    rmSync(regenDir, { recursive: true, force: true });
  }
});

/**
 * 跑一条 CLI 命令并断言退出码与输出。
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
