// 0.16「代码即设计」W9 合同测试：记录 schema 瘦身 + 指纹字段改名 + 基线产物目录。
// 规格依据 code-as-design-integration.md §2.2（schema 行 / 指纹改名 / 旧呈报摘除）、§3.5 / §3.7（结构快照与基线）、
// §3.6（case 候选共存字段）、§4.3（skeletonTreeHash / frozenSkeletonHash 一次性切换）、§5.4 W9。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRecord } from "../lib/records.mjs";
import { artifactsDir } from "../lib/store.mjs";
import { SKELETON_FIELDS, validateSkeletonSnapshot } from "../lib/skeleton-fields.mjs";

const PASS_CRITERIA = [{ criterion: "判据", result: "符合", reason: "证据在场" }];

/** 概要设计检查轮次（schema/check-round.json 独立形态；overrides 覆盖顶层字段） */
function checkRound(overrides = {}) {
  return {
    checkKind: "概要设计检查",
    roundNo: 1,
    candidateId: "c1",
    candidatesCommitHash: "abc123",
    reason: "首轮检查",
    criteria: PASS_CRITERIA,
    ...overrides,
  };
}

/** W6 sync-cases 产出的 case 记录形状（9 必填 + 节点内必带 nodeId） */
function caseRecord(overrides = {}) {
  return {
    caseId: "u-node-1",
    caseIdMarker: { file: "src/links.test.mjs", symbolName: "CASE_META", lineCount: 12, commitHash: "abc123", astLocator: { type: "字段", name: "u-node-1", parent: "CASE_META" } },
    scope: "节点内",
    nodeId: "N-links",
    requirementIds: ["R1"],
    order: 10,
    command: "node --test --test-name-pattern=u-node-1 src/links.test.mjs",
    estimatedMs: 1200,
    state: "已登记",
    shellAuthors: [{ platform: "pi", sessionId: "s1" }],
    ...overrides,
  };
}

/** 最小合法 Delivery（state=需求 不触发 anyOf 分支） */
function deliveryRecord(overrides = {}) {
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 0, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 0 };
  return {
    deliveryId: "d1",
    name: "交付一",
    taskRepo: "/tmp/repo",
    runDir: "/tmp/run",
    skillVersion: "0.0.0",
    state: "需求",
    config: { languageType: ["js-ts"], tierThresholds: basis },
    tierChanges: [{ changeId: "t1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: "2026-01-01T00:00:00Z" }],
    conversation: { snapshotVersion: 1, exportedAt: "2026-01-01T00:00:00Z", sources: [{ sessionId: "s1", platform: "pi", relationNote: "主会话" }], userMessages: [{ messageId: "m1", text: "目标", sessionId: "s1", timestamp: "2026-01-01T00:00:00Z" }] },
    delegationTransitions: [],
    designRevisions: [],
    confirmations: [],
    ...overrides,
  };
}

/** 最小合法 DetailedDesign（state=模型补全中 不触发 allOf 分支） */
function designRecord(overrides = {}) {
  return {
    outlineRef: { outlineId: "o1" },
    state: "模型补全中",
    candidates: [{ candidateId: "c1", approach: "候选一", status: "在选" }],
    ...overrides,
  };
}

/** @param {{ skeletonTreeHash?: string; designFingerprint?: string }} [fingerprintOverride] @returns {Record<string, unknown>} */
function designRound(fingerprintOverride) {
  return { checkKind: "模型层检查", roundNo: 1, candidateId: "c1", candidatesCommitHash: "abc123", reason: "首轮", criteria: PASS_CRITERIA, ...fingerprintOverride };
}

function skeletonSnapshot() {
  return { algorithmVersion: 1, typescriptVersion: "5.9.0", tsconfigHash: "cfg123", entries: [{ filePath: "src/a.ts", nodePath: "class Foo.method bar", kind: "method", hash: "h1" }], rootHash: "root1" };
}

/** @param {import("../lib/types.d.ts").RecordKind} kind @param {unknown} record @returns {Promise<{ ok: boolean; joined: string }>} */
async function problemsOf(kind, record) {
  const verdict = await validateRecord(kind, record);
  return { ok: verdict.ok, joined: verdict.problems.join("；") };
}

test("CheckRound：skeletonTreeHash 新必填，旧名仅经别名桥满足，旧名不再被强卡", async () => {
  const withNew = await problemsOf("CheckRound", checkRound({ skeletonTreeHash: "h1" }));
  assert.equal(withNew.ok, true, withNew.joined);
  const withOld = await problemsOf("CheckRound", checkRound({ designFingerprint: "old-hash" }));
  assert.equal(withOld.ok, true, "旧名经 records.mjs 别名桥应过：" + withOld.joined);
  const withBoth = await problemsOf("CheckRound", checkRound({ skeletonTreeHash: "h1", designFingerprint: "old-hash" }));
  assert.equal(withBoth.ok, true, withBoth.joined);
  const withNone = await problemsOf("CheckRound", checkRound());
  assert.equal(withNone.ok, false);
  assert.ok(withNone.joined.includes("skeletonTreeHash 缺必填字段"), withNone.joined);
});

test("Requirement / DetailedDesign / Development 聚合 rounds 同三态（新名过、旧名别名桥过、双缺拒）", async () => {
  const reqOld = await problemsOf("Requirement", { state: "需求梳理中", rounds: [{ checkKind: "需求梳理检查", roundNo: 1, reason: "首轮", criteria: PASS_CRITERIA, designFingerprint: "old-hash" }] });
  assert.equal(reqOld.ok, true, "聚合 rounds 旧名别名桥应过：" + reqOld.joined);
  const reqNone = await problemsOf("Requirement", { state: "需求梳理中", rounds: [{ checkKind: "需求梳理检查", roundNo: 1, reason: "首轮", criteria: PASS_CRITERIA }] });
  assert.equal(reqNone.ok, false);
  assert.ok(reqNone.joined.includes("skeletonTreeHash 缺必填字段"), reqNone.joined);
  const designNew = await problemsOf("DetailedDesign", designRecord({ rounds: [designRound({ skeletonTreeHash: "h1" })] }));
  assert.equal(designNew.ok, true, designNew.joined);
  const designNone = await problemsOf("DetailedDesign", designRecord({ rounds: [designRound()] }));
  assert.equal(designNone.ok, false);
  assert.ok(designNone.joined.includes("skeletonTreeHash 缺必填字段"), designNone.joined);
  const devOld = await problemsOf("Development", { records: [{ planId: "p1", nodeId: "N1", state: "未派发" }], rounds: [{ checkKind: "实现检查", roundNo: 1, layer: 0, planId: "p1", reason: "首轮", criteria: PASS_CRITERIA, designFingerprint: "old-hash" }] });
  assert.equal(devOld.ok, true, devOld.joined);
  const devNone = await problemsOf("Development", { records: [{ planId: "p1", nodeId: "N1", state: "未派发" }], rounds: [{ checkKind: "实现检查", roundNo: 1, layer: 0, planId: "p1", reason: "首轮", criteria: PASS_CRITERIA }] });
  assert.equal(devNone.ok, false);
  assert.ok(devNone.joined.includes("skeletonTreeHash 缺必填字段"), devNone.joined);
});

test("case.json：9 必填不动（W6 形状过），candidateId / syncSource 可选且受约束", async () => {
  const plain = await problemsOf("Case", caseRecord());
  assert.equal(plain.ok, true, "W6 产出形状必须仍合法：" + plain.joined);
  const withCandidate = await problemsOf("Case", caseRecord({ candidateId: "a", syncSource: "CASE_META" }));
  assert.equal(withCandidate.ok, true, withCandidate.joined);
  const badSync = await problemsOf("Case", caseRecord({ candidateId: "a", syncSource: "HAND_WRITTEN" }));
  assert.equal(badSync.ok, false);
  const badPattern = await problemsOf("Case", caseRecord({ candidateId: "Bad_Id" }));
  assert.equal(badPattern.ok, false);
});

test("delivery.json：skeletonFileSet 可选；旧视图引用摘除后带 presentation 的存量记录仍合法", async () => {
  const plain = await problemsOf("Delivery", deliveryRecord());
  assert.equal(plain.ok, true, plain.joined);
  const withFileSet = await problemsOf("Delivery", deliveryRecord({ skeletonFileSet: ["src/a.ts", "src/a.test.ts"] }));
  assert.equal(withFileSet.ok, true, withFileSet.joined);
  const legacy = await problemsOf("Delivery", deliveryRecord({ presentation: { model: { coreEntities: [] } } }));
  assert.equal(legacy.ok, true, "契约已摘除 presentation，未声明字段不强卡存量记录：" + legacy.joined);
});

test("requirement / outline-design 概要模型描述字段去必填；preNodes / outlineCandidates / detailCandidates / frozenSkeletonHash 可选簿记", async () => {
  const bareReq = await problemsOf("Requirement", { state: "需求梳理中" });
  assert.equal(bareReq.ok, true, "currentModels 不再必填：" + bareReq.joined);
  const withBook = await problemsOf("Requirement", { state: "需求梳理中", preNodes: ["N1"], outlineCandidates: [{ candidateId: "a", lifecycle: "在选" }] });
  assert.equal(withBook.ok, true, withBook.joined);
  const bareOutline = await problemsOf("OutlineDesign", { outlineId: "o1", status: "在选", approach: "思路一句话" });
  assert.equal(bareOutline.ok, true, "contexts/coreModels/modelChanges/candidateCode 不再必填：" + bareOutline.joined);
  const withDetail = await problemsOf("DetailedDesign", designRecord({ detailCandidates: [{ candidateId: "c1", lifecycle: "在选" }], frozenSkeletonHash: "frozen-hash" }));
  assert.equal(withDetail.ok, true, withDetail.joined);
});

test("SKELETON_FIELDS 常量值锁定改名后字段名", () => {
  assert.equal(SKELETON_FIELDS.skeletonTreeHash, "skeletonTreeHash");
  assert.equal(SKELETON_FIELDS.frozenSkeletonHash, "frozenSkeletonHash");
  assert.equal(SKELETON_FIELDS.candidateTreeHashes, "candidateTreeHashes");
  assert.equal(SKELETON_FIELDS.entries, "entries");
  assert.equal(SKELETON_FIELDS.rootHash, "rootHash");
});

test("validateSkeletonSnapshot：§3.5 快照形态正反例", () => {
  assert.deepEqual(validateSkeletonSnapshot(skeletonSnapshot()), { ok: true, problems: [] });
  const noEntries = validateSkeletonSnapshot({ ...skeletonSnapshot(), entries: undefined });
  assert.equal(noEntries.ok, false);
  assert.ok(noEntries.problems.some((p) => p.includes("entries")), noEntries.problems.join("；"));
  const missingEntryHash = validateSkeletonSnapshot({ ...skeletonSnapshot(), entries: [{ filePath: "src/a.ts", nodePath: "x", kind: "fn" }] });
  assert.equal(missingEntryHash.ok, false);
  assert.ok(missingEntryHash.problems.some((p) => p.includes("hash")), missingEntryHash.problems.join("；"));
  const noRoot = validateSkeletonSnapshot({ ...skeletonSnapshot(), rootHash: "" });
  assert.equal(noRoot.ok, false);
  assert.equal(validateSkeletonSnapshot([skeletonSnapshot()]).ok, false);
  assert.equal(validateSkeletonSnapshot(null).ok, false);
});

test("artifactsDir：落 runDir/artifacts 并返回该路径", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-w9-"));
  const dir = await artifactsDir(runDir);
  assert.equal(dir, join(runDir, "artifacts"));
  assert.equal(statSync(dir).isDirectory(), true);
});
