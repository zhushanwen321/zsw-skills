// 修复轮 B2 回归测试：记录存储与 schema 缺陷（INJ-01/04、OOB-01/04、CD-05/07/08、MPI-04、SMW-6/8、SFE-01、15b B1 偏离 8/9）。
// 参照 test/fix-w1a.test.mjs 风格：直调 lib 导出函数与 schema 注册表、临时目录、无外部依赖。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendRecord, readRecords, validateRecord } from "../lib/records.mjs";
import { atomicWriteJson, claimActiveDelivery, latestExistingSequence, nextSequence, readEnvelopeJson, releaseActiveDelivery } from "../lib/store.mjs";

const SCHEMA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "schema");
const NOW = "2026-12-28T00:00:00.000Z";
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b2-"));
}

/** @param {Array<object>} [tierChanges] @param {Array<object>} [commits] @returns {Record<string, unknown>} 合法 Delivery 样本（过 schema 最小聚合） */
function validDelivery(tierChanges, commits) {
  return {
    deliveryId: "d-b2",
    name: "d-b2",
    taskRepo: os.tmpdir(),
    runDir: "/tmp/trellis-fix-b2-run",
    skillVersion: "0.0.0",
    state: "需求",
    config: { languageType: ["mjs"], tierThresholds: BASIS, testCommand: "node --test test/*.test.mjs", testExcludeArgs: "" },
    tierChanges: tierChanges ?? [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: BASIS, occurredAt: NOW }],
    conversation: { snapshotVersion: 1, exportedAt: NOW, sources: [{ sessionId: "s-1", platform: "pi", relationNote: "主会话" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW }] },
    delegationTransitions: [],
    designRevisions: [],
    confirmations: [],
    commits: commits ?? [],
  };
}

/** @param {string} caseId @returns {Record<string, unknown>} 合法 Case 样本 */
function validCase(caseId) {
  return {
    caseId,
    caseIdMarker: { file: "test/fixtures.test.mjs", symbolName: "样本", lineCount: 1, commitHash: "a", astLocator: { type: "it", name: "样本" } },
    scope: "节点内",
    requirementIds: ["R1"],
    order: 1,
    command: "node --test test/fixtures.test.mjs",
    estimatedMs: 150,
    state: "已放行",
    nodeId: "N1",
    shellAuthors: [{ platform: "pi", sessionId: "s-1" }],
  };
}

test("INJ-1：记录文件缺 hash 信封 = 与不符同罪，读路径无条件拒读", async () => {
  const runDir = tmpRunDir();
  await atomicWriteJson(path.join(runDir, "run", "gates", "g-1.json"), { gateId: "g-1", stage: "配置", result: "通过", duration: { wallMs: 1 }, inputFingerprint: { head: "0".repeat(40), changedFiles: [] } });
  await assert.rejects(() => readRecords(runDir, "GateRecord"), /哈希信封不符/, "删 hash 的门禁记录拒读（旧读路径有 hash 才核验，INJ-1 探针原样场景）");
  await atomicWriteJson(path.join(runDir, "records", "delivery.json"), validDelivery());
  await assert.rejects(() => readRecords(runDir, "Delivery"), /哈希信封不符/, "删 hash 的聚合记录拒读");
  assert.equal(await readEnvelopeJson(path.join(runDir, "no-such.json")), null, "文件不存在 = null，不误报手改");
});

test("OOB-4：nextSequence 只认完整序号文件名（不吞 .tmp 残留与数字前缀杂名）；latestExistingSequence 取真实最大", async () => {
  const dir = path.join(tmpRunDir(), "snapshot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "1.json"), "{}", "utf8");
  writeFileSync(path.join(dir, "2.json.tmp-1798448000000-abc123def"), "{}", "utf8");
  writeFileSync(path.join(dir, "999abc.json"), "{}", "utf8");
  mkdirSync(path.join(dir, "3.json"));
  assert.equal(await nextSequence(dir, ""), 2, "tmp 残留 / 999abc.json / 目录形态不计入，最大已完成序号 = 1");
  assert.equal(await latestExistingSequence(dir), 1, "latestExistingSequence = 真实存在的最大序号");
  const gates = path.join(tmpRunDir(), "run", "gates");
  mkdirSync(gates, { recursive: true });
  writeFileSync(path.join(gates, "g-12-需求.json"), "{}", "utf8");
  writeFileSync(path.join(gates, "g-13-x.json.tmp-1-abc"), "{}", "utf8");
  assert.equal(await nextSequence(gates, "g-"), 13, "门禁铸号形态 <序号>-<slug>.json 计入，tmp 残留不计入");
  assert.equal(await nextSequence(path.join(dir, "missing"), ""), 1, "目录不存在 = 从 1 开始");
  assert.equal(await latestExistingSequence(path.join(dir, "missing")), 0, "目录不存在 = 空序号 0");
  await assert.rejects(() => nextSequence(path.join(dir, "1.json"), ""), /设施错误/, "readdir 非 ENOENT（ENOTDIR）= 设施错误，不再伪装成空目录");
});

test("CD-5/SMW-6：聚合追加式数组清空/缺省/改写拒写，前缀保留的合法追加通过", async () => {
  const runDir = tmpRunDir();
  const t1 = { changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: BASIS, occurredAt: NOW };
  const t2 = { ...t1, changeId: "t-2", trigger: "升级", nextTier: "full" };
  const c1 = { commitKind: "candidate", hash: "a".repeat(40), step: "4b", at: NOW };
  const c2 = { commitKind: "cleanup", hash: "b".repeat(40), step: "7i", at: NOW };
  await appendRecord(runDir, "Delivery", validDelivery([t1], [c1]));
  await appendRecord(runDir, "Delivery", validDelivery([t1, t2], [c1, c2]));
  const back = /** @type {Array<Record<string, unknown>>} */ (await readRecords(runDir, "Delivery"));
  assert.equal(back.length, 1);
  assert.equal(/** @type {unknown[]} */ (back[0].commits).length, 2, "合法追加（旧成员原样保留在前缀）通过");
  await assert.rejects(() => appendRecord(runDir, "Delivery", validDelivery([t1, t2])), /追加式[\s\S]*commits/, "缺省 commits 字段 = 等效清空，拒写（CD-5 探针原样场景）");
  await assert.rejects(() => appendRecord(runDir, "Delivery", validDelivery([t1], [c1, c2])), /追加式[\s\S]*tierChanges[\s\S]*序号 = 1/, "缩短 tierChanges（丢末条历史）拒写并指明字段与成员序号");
  await assert.rejects(() => appendRecord(runDir, "Delivery", validDelivery([{ ...t2, changeId: "t-1" }, t2], [c1, c2])), /首个被破坏的成员序号 = 0/, "改写既有成员拒写（首条被换序内容）");
});

test("MPI-4/SMW-8：claim 独占创建且同 runDir 幂等；release 归属不符拒删并带登记值与期望值", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b2-home-"));
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = home;
  try {
    const repoDir = home;
    const runDirA = "/tmp/trellis-b2-a";
    await claimActiveDelivery(repoDir, { runDir: runDirA, branch: "main", createdAt: NOW });
    await claimActiveDelivery(repoDir, { runDir: runDirA, branch: "main", createdAt: "2026-12-28T09:00:00.000Z" });
    const entry = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(path.join(home, "active", readdirSync(path.join(home, "active"))[0]), "utf8")));
    assert.equal(entry.createdAt, NOW, "同 runDir 二次登记 = 幂等成功，不覆盖原登记");
    await assert.rejects(() => releaseActiveDelivery(repoDir, "/tmp/trellis-b2-b"), /归属不符[\s\S]*\/tmp\/trellis-b2-a[\s\S]*\/tmp\/trellis-b2-b/, "登记 runDir ≠ 期望 runDir = 设施错误拒删，文案带登记值与期望值");
    await releaseActiveDelivery(repoDir, runDirA);
    assert.equal(readdirSync(path.join(home, "active")).length, 0, "归属一致才删");
    await releaseActiveDelivery(repoDir, runDirA);
    await claimActiveDelivery(repoDir, { runDir: runDirA, branch: "main", createdAt: NOW });
    await assert.rejects(() => claimActiveDelivery(repoDir, { runDir: "/tmp/trellis-b2-b", branch: "main", createdAt: NOW }), /O40[\s\S]*归档或放弃旧交付/, "异 runDir 二次登记 = O40 且带恢复动作");
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
});

test("OOB-1：CaseAttempt / GateRecord 时间指标负值拒，最小合法值放行", async () => {
  const attempt = { attemptId: "at-1", caseId: "c-1", startedAt: NOW, headAtStart: "h", codeHash: "h", triggerSource: "t", command: "true" };
  const negCpu = await validateRecord("CaseAttempt", { ...attempt, cpuMs: -500, wallMs: -10 });
  assert.equal(negCpu.ok, false, "负 cpuMs / wallMs 拒（旧 schema 负值合法落盘，OOB-1 探针原样场景）");
  assert.ok(negCpu.problems.some((p) => p.includes("cpuMs 应 ≥ 0")));
  const gateBase = { gateId: "g-1", stage: "配置", result: "通过", inputFingerprint: { head: "0".repeat(40), changedFiles: [] } };
  const negGate = await validateRecord("GateRecord", { ...gateBase, duration: { wallMs: -5, budgetMs: 0 } });
  assert.equal(negGate.ok, false, "负 wallMs 与 0 budgetMs 拒");
  assert.ok(negGate.problems.some((p) => p.includes("budgetMs 应 ≥ 1")));
  assert.equal((await validateRecord("GateRecord", { ...gateBase, duration: { wallMs: 0, budgetMs: 1 } })).ok, true, "wallMs 0 / budgetMs 1 合法");
});

test("SFE-1/INJ-4：含 / 与路径穿越的标识拒写；铸号中文 gateId 仍合法", async () => {
  assert.equal((await validateRecord("Case", validCase("auth/login"))).ok, false, "含 / 的 caseId 拒（写进子目录后非递归读永远读不到）");
  const runDir = tmpRunDir();
  await assert.rejects(() => appendRecord(runDir, "Case", validCase("a/../b")), /schema 校验/, "路径穿越 caseId 在写路径前被 schema 拒");
  await assert.rejects(() => appendRecord(runDir, "CaseAttempt", { attemptId: "at-1", caseId: "../escaped", startedAt: NOW, headAtStart: "h", codeHash: "h", triggerSource: "t", command: "true", result: "通过", finishedAt: NOW }), /schema 校验/, "attempts 文件名同规则拒");
  const gateId = "g-1-需求";
  const okGate = await validateRecord("GateRecord", { gateId, stage: "需求", result: "通过", duration: { wallMs: 1 }, inputFingerprint: { head: "0".repeat(40), changedFiles: [] } });
  assert.equal(okGate.ok, true, "铸号形态 g-<序号>-<中文阶段 slug> 合法（禁 / \\ .. 空白 语义不变）");
});

test("CD-7/B1-偏离8：testCommand 非空须带 testExcludeArgs，显式空串豁免；proof 九字段有属性声明", async () => {
  const base = validDelivery();
  const baseConfig = /** @type {Record<string, unknown>} */ (base.config);
  const noExclude = { ...baseConfig };
  delete noExclude.testExcludeArgs;
  const noExcludeVerdict = await validateRecord("Delivery", { ...base, config: noExclude });
  assert.equal(noExcludeVerdict.ok, false, "testCommand 非空缺 testExcludeArgs 拒（docs/1 §3.2）");
  const emptyCommand = { ...baseConfig };
  emptyCommand.testCommand = "";
  delete emptyCommand.testExcludeArgs;
  assert.equal((await validateRecord("Delivery", { ...base, config: emptyCommand })).ok, true, "testCommand 显式空串 = 无既有套件，testExcludeArgs 可省");
  const proof = {
    deliveryIdentity: { name: "d-b2", tier: "core", skillVersion: "0.0.0" },
    finalCommits: { deliveryDiffCommit: "a", testArchiveCommitHash: "b", baselineCommit: "c" },
    requirementCoverage: [],
    acceptanceVerdict: { runId: "r-1", conjunctEvidenceRefs: [] },
    effectiveCaseAttempts: [],
    assertionChangeSummary: { designStageCount: 0, closedCount: 0, rejectedCount: 0 },
    designConformanceAndAttackRefs: { designConformanceRecordRefs: [], attackRecordRefs: [] },
    residualList: { delegatedHandlings: [], undecidedItems: [], allowedDeviations: [], notVerifiedItems: [], acceptedResiduals: [] },
    decisionRecordRefs: [],
  };
  assert.equal((await validateRecord("Delivery", { ...base, state: "已交付", testArchiveCommitHash: "a", proof })).ok, true, "已交付态 proof 九字段按宽松类型声明收下");
});

test("CD-8：四聚合内嵌 criteria.items 与 check-round.json 双源深度一致（防再漂移）", () => {
  /** @param {string} name @returns {Record<string, unknown>} */
  const readSchema = (name) => /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(path.join(SCHEMA_DIR, name), "utf8")));
  const source = /** @type {Record<string, Record<string, unknown>>} */ (/** @type {Record<string, Record<string, unknown>>} */ (/** @type {Record<string, unknown>} */ (readSchema("check-round.json")).properties).criteria).items;
  for (const name of ["requirement.json", "detailed-design.json", "execution-plan.json", "development.json"]) {
    const rounds = /** @type {Record<string, Record<string, unknown>>} */ (/** @type {Record<string, unknown>} */ (readSchema(name)).properties).rounds;
    const embedded = /** @type {Record<string, Record<string, unknown>>} */ (/** @type {Record<string, Record<string, unknown>>} */ (/** @type {Record<string, unknown>} */ (rounds.items).properties).criteria).items;
    assert.deepEqual(embedded, source, name + " 的 rounds.criteria.items 与 check-round.json 一致");
  }
  const sourceReason = /** @type {Record<string, unknown>} */ (source.properties).reason;
  assert.deepEqual(sourceReason, { type: "string", minLength: 1 }, "准源口径自证：reason 非空 + gapId 在场");
  assert.ok("gapId" in /** @type {Record<string, unknown>} */ (source.properties));
});
