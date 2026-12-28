// fix-r3：修复轮 3（R3-1..R3-5）回归测试。
// 隔离同 fix-r2-a 口径：TRELLIS_HOME 指临时目录 + 临时 git 仓作 repoDir；lib 面直调 applyFlow + 种聚合 /
// 门禁 / 快照 fixture，CLI 面走 runCli（record Delivery / runCase 真实执行）。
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

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
// types/node-shim.d.ts 未声明 process.pid：占位行防重入需要必然存活的 pid（自身进程），经局部断言补读
const selfPid = /** @type {{ pid?: number }} */ (/** @type {unknown} */ (process)).pid ?? 0;

const FAKE_SINGLE_EVENT = "设计出口因待裁决需求判红·授权托管 = 假";
const DUAL_BLOCK_EVENT = "红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）";
const SWITCH_ON_EVENT = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
const SWITCH_OFF_EVENT = "托管切换·关·用户接管原话";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r3-"));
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
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-r3-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-r3-repo-"));
  /** @param {string[]} args @returns {void} */
  const spawnGit = (args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  spawnGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-r3 task repo\n");
  spawnGit(["add", "README.md"]);
  spawnGit(["-c", "user.email=r3@example.invalid", "-c", "user.name=r3", "commit", "-q", "-m", "r3 seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-r3" }, process.env, { create: true });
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
 * 种对话快照（snapshot/1.json；覆盖三类用到的原话：放弃 / 继续托管 / 我来接管）。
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
 * @param {Record<string, unknown>} [extra] 含 withBaseline 哨兵时不种 baselineCommit（首次登记形态用）
 */
async function seedDelivery(runDir, state, extra = {}) {
  const { withBaseline, ...rest } = extra;
  const basis = BASIS;
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  /** @type {Record<string, unknown>} */
  const body = {
    deliveryId: "d-r3", name: "d-r3", taskRepo: runDir, runDir, skillVersion: "r3", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r3" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    ...rest,
  };
  if (withBaseline !== false) body.baselineCommit = { hash: /** @type {string} */ (await currentHead()), source: "配置时 HEAD", lockedAt: NOW() };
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
 * @param {string} runDir
 * @returns {Promise<{ body: Record<string, unknown>; count: number }>} 最新 Delivery 聚合体与记录条数
 */
async function latestDelivery(runDir) {
  const deliveries = await readRecords(runDir, "Delivery");
  const last = deliveries[deliveries.length - 1];
  return { body: /** @type {Record<string, unknown>} */ (last), count: deliveries.length };
}

/** @param {unknown} delivery @returns {string} baselineCommit 归一 hash（字符串 / {hash} 两形态通用） */
function baselineHashOfTest(delivery) {
  const value = /** @type {Record<string, unknown>} */ (delivery).baselineCommit;
  if (typeof value === "string") return value;
  return value !== null && typeof value === "object" && typeof (/** @type {{ hash?: unknown }} */ (value)).hash === "string" ? /** @type {{ hash: string }} */ (value).hash : "";
}

// R3-1：基线锁定字段级检查——省略键两步绕过封死；首次登记值合法性；runDir / taskRepo 同口径
test("fix-r3 R3-1：record Delivery 省略 baselineCommit 键退 2 不落盘（两步绕过封死）；改写仍退 2；现值为空首次登记合法退 0 非法退 2；runDir / taskRepo 非空后缺键退 2", async () => {
  await withRunDir(async (runDir) => {
    // 首次登记形态：磁盘现值为空（schema 允许省略 baselineCommit）
    await seedDelivery(runDir, "需求", { withBaseline: false });
    let { body, count } = await latestDelivery(runDir);
    assert.equal(baselineHashOfTest(body), "", "前置：磁盘现值为空");
    const invalidFirst = { ...body, baselineCommit: { hash: "not-a-hash", source: "用户指定", lockedAt: NOW() } };
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(invalidFirst)], 2, /首次登记 baselineCommit/, "现值为空首次登记非法值退 2");
    ({ body } = await latestDelivery(runDir));
    assert.equal(baselineHashOfTest(body), "", "非法首次登记不落盘");
    const head = /** @type {string} */ (await currentHead());
    const validFirst = { ...body, baselineCommit: { hash: head, source: "配置时 HEAD", lockedAt: NOW() } };
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(validFirst)], 0, undefined, "现值为空首次登记合法 hash 退 0");
    ({ body, count } = await latestDelivery(runDir));
    assert.equal(baselineHashOfTest(body), head, "合法首次登记落盘");
    // 锁定后：省略键（发现原始两步绕过第一步）退 2 不落盘
    const { baselineCommit: _dropped, ...omitted } = body;
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(omitted)], 2, /不得改写或省略 baselineCommit/, "省略 baselineCommit 键退 2（R3-1 绕过路径）");
    const afterOmit = await latestDelivery(runDir);
    assert.equal(afterOmit.count, count, "省略键拒绝不追加记录");
    assert.equal(baselineHashOfTest(afterOmit.body), head, "省略键拒绝不删基线（I1.13 永久锁定）");
    // 改写仍退 2（R2-CD-2 原断言不回退）
    const rewrite = { ...body, baselineCommit: { hash: "b".repeat(40), source: "改写", lockedAt: NOW() } };
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(rewrite)], 2, /不得改写或省略 baselineCommit/, "带键改写退 2");
    // runDir / taskRepo 同口径：非空后缺键退 2
    const { runDir: _dropRun, ...noRunDir } = body;
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(noRunDir)], 2, /不得改写或省略 runDir/, "省略 runDir 键退 2");
    const { taskRepo: _dropRepo, ...noRepo } = body;
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(noRepo)], 2, /不得改写或省略 taskRepo/, "省略 taskRepo 键退 2");
    // 等值重录放行（检查不误伤）
    await cliExpect(runDir, ["record", "Delivery", JSON.stringify(body)], 0, undefined, "等值重录退 0");
  });
});

// R3-2：单分支「授权托管 = 假」行在开关真时退 2；开关假照走非托管分支；双分支行开关真保持托管分支放行
test("fix-r3 R3-2：单分支 假 行开关真退 2 不落盘；开关假走非托管分支不回退；双分支行开关真托管分支放行", async () => {
  const onRun = tmpRunDir();
  await seedSnapshot(onRun);
  await seedDelivery(onRun, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }] });
  await seedView(onRun, "需求");
  await seedGate(onRun, "g-red", { result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  await assert.rejects(
    () => applyFlow("delivery", FAKE_SINGLE_EVENT, { runDir: onRun, gateRecordId: "g-red", delegatedHandlingRef: "r-1" }),
    /只覆盖开关假场景[\s\S]*R3-2/,
    "开关真走单分支假行退 2（事件文本与开关矛盾）",
  );
  assert.deepEqual(logLines(onRun), [], "退 2 不落盘");
  const offRun = tmpRunDir();
  await seedSnapshot(offRun);
  await seedDelivery(offRun, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await seedView(offRun, "需求");
  await seedGate(offRun, "g-red", { result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  const movedOff = await applyFlow("delivery", FAKE_SINGLE_EVENT, { runDir: offRun, gateRecordId: "g-red", userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  assert.deepEqual({ from: movedOff.from, to: movedOff.to }, { from: "需求", to: "阻塞待用户" }, "开关假同事件照走非托管分支（R2-SMW-2 行为不回退）");
  const dualRun = tmpRunDir();
  await seedSnapshot(dualRun);
  await seedDelivery(dualRun, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }] });
  await seedView(dualRun, "需求");
  await seedGate(dualRun, "g-red", { result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  const movedDual = await applyFlow("delivery", DUAL_BLOCK_EVENT, { runDir: dualRun, delegatedHandlingRef: "r-1" });
  assert.deepEqual({ from: movedDual.from, to: movedDual.to }, { from: "需求", to: "阻塞待用户" }, "双分支行开关真保持托管分支放行");
});

// R3-3：托管切换·关 表行可达——开关真切回用户接管；暂停态也放行；只追加切换记录；镜像 开 行开关假切托管
test("fix-r3 R3-3：关 行（self / delegated / requiresDelegatedAuthority=false）在场；开关真经关切回用户接管（暂停态放行，不产托管处置）；镜像开行开关假切到授权托管", async () => {
  const table = /** @type {{ rules?: Array<Record<string, unknown>> }} */ (await readJson(join(SKILL_DIR, "transitions", "delivery.json")));
  const row = (table.rules ?? []).find((entry) => entry.event === SWITCH_OFF_EVENT);
  if (row === undefined) throw new Error("docs/1 §4.1 生成的转移表应含 托管切换·关 行（实际不在场）");
  assert.deepEqual({ to: row.to, family: row.family, requiresDelegatedAuthority: row.requiresDelegatedAuthority }, { to: "self", family: "delegated", requiresDelegatedAuthority: false });
  const onRun = tmpRunDir();
  await seedSnapshot(onRun);
  await seedDelivery(onRun, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] }],
  });
  await seedView(onRun, "阻塞待用户", "开发");
  const moved = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: onRun, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "阻塞待用户", to: "阻塞待用户" }, "开关真经 关 自环留阻塞");
  const delivery = /** @type {{ delegationTransitions?: Array<Record<string, unknown>>, delegatedHandlings?: unknown[] }} */ (await readEnvelopeJson(join(onRun, "records", "delivery.json")));
  const transitions = delivery.delegationTransitions ?? [];
  assert.equal(transitions.length, 2, "delegationTransitions 追加一条切换记录");
  assert.deepEqual({ transitionId: transitions[1].transitionId, toState: transitions[1].toState, userMessageRef: transitions[1].userMessageRef }, { transitionId: "dt-2", toState: "用户接管", userMessageRef: "我来接管" });
  assert.equal((delivery.delegatedHandlings ?? []).length, 0, "关 只写切换记录，不产生托管处置");
  assert.equal(logLines(onRun).length, 1);
  // 暂停态（设施错误红项活动）也放行：关 = 决策权交还用户，不是托管行继续处置
  const pausedRun = tmpRunDir();
  await seedSnapshot(pausedRun);
  await seedDelivery(pausedRun, "阻塞待用户", {
    blockedFromState: "开发",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-f", category: "设施错误" }] }],
  });
  await seedView(pausedRun, "阻塞待用户", "开发");
  const movedPaused = await applyFlow("delivery", SWITCH_OFF_EVENT, { runDir: pausedRun, userMessageRef: "我来接管", snapshotRef: "1" });
  assert.equal(movedPaused.to, "阻塞待用户", "暂停态（设施错误活动红项）经 关 切回用户接管放行");
  // 镜像：开关假 → 开 → delegationTransitions 追加 授权托管
  const offRun = tmpRunDir();
  await seedSnapshot(offRun);
  await seedDelivery(offRun, "阻塞待用户", {
    blockedFromState: "需求",
    delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }],
  });
  await seedView(offRun, "阻塞待用户", "需求");
  const movedOn = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: offRun, blockedFromState: "需求", userMessageRef: "继续托管下去", userQuoteRefs: ["继续托管下去"], snapshotRef: "1" });
  assert.equal(movedOn.to, "需求", "开关假经 开 走 blockedFromState 分支");
  const deliveryOn = /** @type {{ delegationTransitions?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(offRun, "records", "delivery.json")));
  const appendedOn = (deliveryOn.delegationTransitions ?? [])[1];
  assert.deepEqual({ transitionId: appendedOn.transitionId, toState: appendedOn.toState }, { transitionId: "dt-2", toState: "授权托管" });
});

// R3-4：托管处置引用绑定收紧——离开阻塞的行：裸 gateId 须当轮判红 / 设施错误且红项非空；# 与裸 redItemId 须未处理活动红项
test("fix-r3 R3-4：裸 gateId 指通过门禁退 2（B4 形态）、指当轮判红门禁放行；# 指已处理红项退 2（B5 形态）、指未处理红项放行；裸 redItemId 同口径；不带序号 # 拒绝", async () => {
  /** @returns {Promise<string>} 开关真 + 阻塞待用户 + 当轮判红门禁（r-1 / r-2 需用户裁决）的标准 fixture；extra 追加进聚合 */
  const freshBlockedOn = async (extra = {}) => {
    const runDir = tmpRunDir();
    await seedSnapshot(runDir);
    await seedDelivery(runDir, "阻塞待用户", {
      blockedFromState: "开发",
      delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-2", occurredAt: NOW() }],
      ...extra,
    });
    await seedView(runDir, "阻塞待用户", "开发");
    await seedGate(runDir, "g-new", { stage: "开发", result: "判红", redItems: [
      { redItemId: "r-1", category: "需用户裁决" },
      { redItemId: "r-2", category: "需用户裁决" },
    ] });
    await seedGate(runDir, "g-pass", { stage: "4b", result: "通过" });
    return runDir;
  };
  /**
   * @param {string} ref
   * @returns {Record<string, unknown>}
   */
  const switchPayload = (ref) => ({ delegatedHandlingRef: ref, blockedFromState: "开发", agentJudgment: "否", userMessageRef: "继续托管下去", snapshotRef: "1" });
  const barePass = await freshBlockedOn();
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: barePass, ...switchPayload("g-pass") }),
    /不含待处置红项[\s\S]*R3-4/,
    "裸 gateId 指向当轮 通过 门禁退 2（发现 B4 形态）",
  );
  assert.deepEqual(logLines(barePass), [], "判拒不落盘");
  const bareRed = await freshBlockedOn();
  const movedRed = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: bareRed, ...switchPayload("g-new") });
  assert.equal(movedRed.to, "执行计划", "裸 gateId 指向当轮判红门禁（redItems 非空）放行");
  const handledHash = await freshBlockedOn({ handlings: [{ redItemId: "r-1", userAction: "已裁决", userMessageRef: "我来接管" }] });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: handledHash, ...switchPayload("run/gates/g-new.json#redItems[0].redItemId") }),
    /不是未处理活动红项/,
    "# 引用指向已处理红项退 2（发现 B5 形态）",
  );
  const activeHash = await freshBlockedOn();
  const movedHash = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: activeHash, ...switchPayload("run/gates/g-new.json#redItems[1].redItemId") });
  assert.equal(movedHash.to, "执行计划", "# 引用指向未处理红项放行");
  const noIndex = await freshBlockedOn();
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: noIndex, ...switchPayload("run/gates/g-new.json#redItems") }),
    /具体红项/,
    "不带序号的 # 红项数组引用拒绝（未落到具体红项）",
  );
  const handledBare = await freshBlockedOn({ handlings: [{ redItemId: "r-1", userAction: "已裁决", userMessageRef: "我来接管" }] });
  await assert.rejects(
    () => applyFlow("delivery", SWITCH_ON_EVENT, { runDir: handledBare, ...switchPayload("r-1") }),
    /托管处置引用不在场或不与当轮红项绑定/,
    "裸 redItemId 已处理退 2（未处理核）",
  );
  const activeBare = await freshBlockedOn();
  const movedBare = await applyFlow("delivery", SWITCH_ON_EVENT, { runDir: activeBare, ...switchPayload("r-2") });
  assert.equal(movedBare.to, "执行计划", "裸 redItemId 未处理活动红项放行");
});

// R3-5：cmdRunCase 防重入按 attemptId 配对完成行——同进程两次 runCase 同 case 第二次退 0
test("fix-r3 R3-5：同进程两次 runCase 同 case 第二次退 0（占位有同 attemptId 完成行 = 已结案）；未配对占位 pid 存活退 2；pid 不存活残留放行", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    await appendRecord(runDir, "Case", {
      caseId: "fast-r3",
      caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fix-r3.test.mjs", symbolName: "r3 样本 case", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "r3 样本 case" } },
      scope: "节点内",
      requirementIds: ["R1"],
      order: 1,
      command: 'node -e ""',
      estimatedMs: 1000,
      state: "已放行",
      nodeId: "N1",
      shellAuthors: [{ platform: "pi", sessionId: "sa-r3" }],
    });
    await appendRecord(runDir, "Case", {
      caseId: "fast-r3b",
      caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fix-r3.test.mjs", symbolName: "r3 中断残留样本 case", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "r3 中断残留样本 case" } },
      scope: "节点内",
      requirementIds: ["R1"],
      order: 2,
      command: 'node -e ""',
      estimatedMs: 1000,
      state: "已放行",
      nodeId: "N1",
      shellAuthors: [{ platform: "pi", sessionId: "sa-r3" }],
    });
    assert.equal(await runCli(["runCase", "fast-r3"], quietIo()), 0, "第一次 runCase 退 0");
    assert.equal(await runCli(["runCase", "fast-r3"], quietIo()), 0, "第二次 runCase（同进程，占位行有同 attemptId 完成行）退 0——R3-5 修复点");
    const attempts = await readRecords(runDir, "CaseAttempt");
    const completions = attempts.filter((entry) => /** @type {Record<string, unknown>} */ (entry).result !== undefined);
    assert.ok(completions.length >= 2, "两次执行各落一条完成行（同 attemptId 配对），实际 " + completions.length + " 条");
    // 未配对占位行 + pid 存活 = 在途退 2
    await appendRecord(runDir, "CaseAttempt", { attemptId: "att-r3-stuck", caseId: "fast-r3", startedAt: NOW(), headAtStart: head, codeHash: "", triggerSource: "runCase 命令", command: 'node -e ""', pid: selfPid });
    assert.equal(await runCli(["runCase", "fast-r3"], quietIo()), 2, "未配对占位行 pid 存活 = 在途退 2（I8.13 保留）");
    // 中断残留：占位行 pid 不存活 = 放行新执行（独立 case，不受上一条 stuck 占位残留影响）
    await appendRecord(runDir, "CaseAttempt", { attemptId: "att-r3-dead", caseId: "fast-r3b", startedAt: NOW(), headAtStart: head, codeHash: "", triggerSource: "runCase 命令", command: 'node -e ""', pid: 4000000 });
    assert.equal(await runCli(["runCase", "fast-r3b"], quietIo()), 0, "占位行 pid 不存活 = 中断残留放行");
  });
});

/** @returns {{ stdout: (line: string) => void; stderr: (line: string) => void }} */
function quietIo() {
  return { stdout: () => {}, stderr: () => {} };
}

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
