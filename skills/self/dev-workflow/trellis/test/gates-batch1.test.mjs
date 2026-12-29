// 0.16 门禁判据收回第一批（6b / 7a / 7i / 8b / 9 / 9a）合同测试。
// 口径：reference/gate-criteria-inventory.json 六阶段的每条 positiveCases / negativeCases 逐条转成
// 真实临时目录场景（git 仓 + 源码文件 + 注入 typecheckCommand），正例断言 pass=true（⇔ 门禁记录
// result=通过、redItems=[]），负例断言 pass=false 且 failureClass=红项、问题文本含对应不变量编号；
// 设施错误（输入缺失 / 命令不可用 / 超时）单独断言 failureClass=设施错误，与判红严格区分。
// 不依赖 markers-scanner / structure-rep（另一批开发中）。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { judgeStage6b } from "../lib/gates/stage-6b.mjs";
import { judgeStage7a } from "../lib/gates/stage-7a.mjs";
import { judgeStage7i } from "../lib/gates/stage-7i.mjs";
import { judgeStage8b } from "../lib/gates/stage-8b.mjs";
import { judgeStage9 } from "../lib/gates/stage-9.mjs";
import { judgeStage9a } from "../lib/gates/stage-9a.mjs";
import { commitPaths } from "../lib/git.mjs";
import { runCommandLimited } from "../lib/gates/shared.mjs";

const CASE_ID_A = "11111111-1111-4111-8111-111111111111";
const CASE_ID_B = "22222222-2222-4222-8222-222222222222";

/**
 * 判据失败条目宽化视图（evidence.items 的机器读取形态）。
 * @typedef {{ checkId: string; problem: string; failureClass: string }} JudgementItemView
 */

/** @param {(repoDir: string) => Promise<void>} body @returns {Promise<void>} */
async function withTempRepo(body) {
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-gates-b1-"));
  git(repoDir, ["init", "-q"]);
  git(repoDir, ["config", "user.email", "gate@test.local"]);
  git(repoDir, ["config", "user.name", "gate-test"]);
  try {
    await body(repoDir);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
}

/** @param {string} cwd @param {string[]} args @returns {string} */
function git(cwd, args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error("git " + args.join(" ") + " 退出码 " + String(run.status) + "：" + run.stderr);
  return run.stdout;
}

/** @param {string} repoDir @param {Record<string, string>} files @returns {void} */
function writeFiles(repoDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }
}

/** @param {string} repoDir @param {string[]} paths @param {string} message @returns {Promise<string>} */
async function commit(repoDir, paths, message) {
  return await commitPaths(paths, message, repoDir);
}

/** 正例断言：pass=true ⇔ 门禁记录 result=通过、redItems=[] */
/** @param {{ pass: boolean; problems: string[]; evidence: Record<string, unknown>; notImplemented?: false }} judgement @returns {void} */
function assertPassed(judgement) {
  assert.equal(judgement.notImplemented, false);
  assert.equal(judgement.pass, true, "应为通过，problems=" + JSON.stringify(judgement.problems, null, 2));
  assert.deepEqual(judgement.problems, []);
  assert.equal(judgement.evidence.failureClass, null);
}

/** 负例断言：pass=false ∧ 存在含 needle 的红项（可指定 checkId） */
/** @param {{ pass: boolean; evidence: Record<string, unknown> }} judgement @param {string} needle @param {string} [checkId] @returns {void} */
function assertRed(judgement, needle, checkId) {
  assert.equal(judgement.pass, false);
  const items = /** @type {JudgementItemView[]} */ (judgement.evidence.items);
  const hit = items.find((item) => item.failureClass === "红项" && item.problem.includes(needle) && (checkId === undefined || item.checkId === checkId));
  assert.ok(hit !== undefined, "未找到含「" + needle + "」的红项：" + JSON.stringify(items, null, 2));
}

/** 设施错误断言：pass=false ∧ failureClass=设施错误（绝不判成红项） */
/** @param {{ pass: boolean; evidence: Record<string, unknown> }} judgement @returns {void} */
function assertFacility(judgement) {
  assert.equal(judgement.pass, false);
  assert.equal(judgement.evidence.failureClass, "设施错误");
}

// ─── 6b：概要候选清理 + 类型检查 ───

test("6b 正例 1：清理 diff 只含删除行 + 无候选标记 + 类型检查通过 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, {
      "src/main.mjs": "import { helper__c1 } from \"./candidate__c1.mjs\";\nexport function main() { return helper__c1(); }\n",
      "src/candidate__c1.mjs": "export function helper__c1() { return 1; }\n",
    });
    const candidatesCommitHash = await commit(repoDir, ["src"], "概要候选");
    rmSync(join(repoDir, "src/candidate__c1.mjs"));
    writeFiles(repoDir, { "src/main.mjs": "export function main() { return helper__c1(); }\n" });
    await commit(repoDir, ["src"], "清理未选候选");
    const judgement = await judgeStage6b({ repoDir, candidatesCommitHash, typecheckCommand: "true" });
    assertPassed(judgement);
  });
});

test("6b 正例 2：JSON 资产 candidateMarker 字段已按键删除 + fixtures 样本串按 I1.15 豁免 → 标记扫描零命中", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, {
      "data.json": "{\n  \"records\": []\n}\n",
      "fixtures/sample.mjs": "// @candidate trellis:c1\nexport const sample = \"@candidate trellis:c1\";\n",
    });
    const candidatesCommitHash = await commit(repoDir, ["data.json", "fixtures"], "候选基线（fixtures 样本豁免）");
    const judgement = await judgeStage6b({ repoDir, candidatesCommitHash, typecheckCommand: "true" });
    assertPassed(judgement);
    const markerFact = /** @type {{ hitCount: number }} */ (judgement.evidence["marker-cleanup"]);
    assert.equal(markerFact.hitCount, 0);
    assert.equal(judgement.evidence.scannedFileCount, 0);
  });
});

test("6b 负例 1：清理 commit 残留未选候选 import 一行 → I3.14 判红设计类（恢复动作含 I2.9）", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/main.mjs": "export function main() { return 1; }\n" });
    const candidatesCommitHash = await commit(repoDir, ["src"], "概要候选");
    writeFiles(repoDir, { "src/main.mjs": "import { helper__c1 } from \"./candidate__c1.mjs\";\nexport function main() { return helper__c1(); }\n" });
    await commit(repoDir, ["src"], "清理（残留 import）");
    const judgement = await judgeStage6b({ repoDir, candidatesCommitHash, typecheckCommand: "true" });
    assertRed(judgement, "I3.14", "cleanup-diff");
    assertRed(judgement, "I2.9");
  });
});

test("6b 负例 2：清理 diff 出现与清理无关的新增实现文件 → I3.14 判红", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/main.mjs": "export function main() { return 1; }\n" });
    const candidatesCommitHash = await commit(repoDir, ["src"], "概要候选");
    writeFiles(repoDir, { "src/extra-impl.mjs": "export function extra() { return 2; }\n" });
    await commit(repoDir, ["src"], "清理（夹带新增实现）");
    const judgement = await judgeStage6b({ repoDir, candidatesCommitHash, typecheckCommand: "true" });
    assertRed(judgement, "无未标记设计改动", "cleanup-diff");
  });
});

test("6b 设施错误：candidatesCommitHash 缺失 → 判设施错误并说明缺什么", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/main.mjs": "export function main() { return 1; }\n" });
    await commit(repoDir, ["src"], "基线");
    const judgement = await judgeStage6b({ repoDir, typecheckCommand: "true" });
    assertFacility(judgement);
    const items = /** @type {JudgementItemView[]} */ (judgement.evidence.items);
    assert.ok(items[0].problem.includes("candidatesCommitHash"));
  });
});

// ─── 7a：详细候选 commit 提交点 ───

test("7a 正例 1：candidatesCommitHash=HEAD + 工作区干净 + 类型检查通过 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/model.mjs": "export const model = { entity: \"Order\" };\n" });
    const head = await commit(repoDir, ["src"], "模型层候选 commit");
    const judgement = await judgeStage7a({ repoDir, candidatesCommitHash: head, typecheckCommand: "true" });
    assertPassed(judgement);
  });
});

test("7a 正例 2：模型层 commit 后接口层补全再 commit → 首次 commit 是 HEAD 祖先 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/model.mjs": "export const model = { entity: \"Order\" };\n" });
    const firstCommit = await commit(repoDir, ["src/model.mjs"], "模型层候选 commit");
    writeFiles(repoDir, { "src/iface.mjs": "export const iface = { submit: () => 1 };\n" });
    const secondCommit = await commit(repoDir, ["src/iface.mjs"], "接口层候选 commit");
    assert.ok(firstCommit !== secondCommit);
    const judgement = await judgeStage7a({ repoDir, candidatesCommitHash: firstCommit, typecheckCommand: "true" });
    assertPassed(judgement);
    assert.equal(judgement.evidence.head, secondCommit);
  });
});

test("7a 负例 1：候选 commit 后改骨架代码未重新 commit → I7.9 判红设计类", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/model.mjs": "export const model = { entity: \"Order\" };\n" });
    const head = await commit(repoDir, ["src"], "模型层候选 commit");
    writeFiles(repoDir, { "src/model.mjs": "export const model = { entity: \"Order\", qty: 2 };\n" });
    const judgement = await judgeStage7a({ repoDir, candidatesCommitHash: head, typecheckCommand: "true" });
    assertRed(judgement, "I7.9", "worktree-clean");
  });
});

test("7a 负例 2：类型检查命令失败 → I3.15 设计类类型红项（输出保留在 evidence）", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/model.mjs": "export const model = { entity: \"Order\" };\n" });
    const head = await commit(repoDir, ["src"], "模型层候选 commit");
    const judgement = await judgeStage7a({ repoDir, candidatesCommitHash: head, typecheckCommand: "false" });
    assert.equal(judgement.pass, false);
    assertRed(judgement, "I3.15", "typecheck");
    const typecheckFact = /** @type {{ exitCode: number | null }} */ (judgement.evidence.typecheck);
    assert.equal(typecheckFact.exitCode, 1);
  });
});

// ─── 7i：改骨架重检 + 最终 commit ───

/**
 * 构造协商步骤记录（每轮 ①②③④，末轮第 ④ 步结论可指定）。
 * @param {{ cycleCount?: number; finalConclusion?: "放过" | "不放过" }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
function buildNegotiationSteps(options = {}) {
  const cycleCount = options.cycleCount ?? 3;
  const finalConclusion = options.finalConclusion ?? "放过";
  const steps = [];
  for (let cycleNo = 1; cycleNo <= cycleCount; cycleNo += 1) {
    const fingerprint = "fp-cycle-" + String(cycleNo);
    steps.push({ cycleNo, step: "①", speaker: "设计代理", content: "提预估", basis: { kind: "runner-baseline" }, skeletonFingerprint: fingerprint, estimatedMs: 120, occurredAt: "2026-01-01T00:00:00Z" });
    steps.push({ cycleNo, step: "②", speaker: "审查 LLM", content: "提压缩方案", skeletonFingerprint: fingerprint, estimatedMs: 90, occurredAt: "2026-01-01T00:01:00Z" });
    steps.push({ cycleNo, step: "③", speaker: "设计代理", content: "接受", skeletonFingerprint: fingerprint, estimatedMs: 90, occurredAt: "2026-01-01T00:02:00Z" });
    steps.push({ cycleNo, step: "④", speaker: "审查 LLM", content: "核实", skeletonFingerprint: fingerprint, estimatedMs: 90, conclusion: cycleNo === cycleCount ? finalConclusion : "放过", occurredAt: "2026-01-01T00:03:00Z" });
  }
  return steps;
}

test("7i 正例 1：3 轮协商末轮放过 + 终审认可且指纹匹配 + 该层重检轮全符合 + 类型检查通过 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/impl.mjs": "export function step() { return 1; }\n" });
    await commit(repoDir, ["src"], "骨架基线");
    const judgement = await judgeStage7i({
      repoDir,
      design: {
        durationNegotiation: { steps: buildNegotiationSteps({ cycleCount: 3 }) },
        finalReview: { conclusion: "认可", reason: "认可值 90ms", skeletonFingerprint: "fp-current", estimatedMs: 90 },
        recheckFromLayer: "接口",
      },
      checkRounds: [
        { checkKind: "重检", layer: "接口", roundNo: 1, criteria: [{ result: "符合" }] },
        { checkKind: "重检", layer: "流程", roundNo: 1, criteria: [{ result: "符合" }] },
      ],
      testBodyHash: "fp-current",
      skeletonChanged: true,
      typecheckCommand: "true",
    });
    assertPassed(judgement);
    assert.equal(judgement.evidence.recheckVerdict, "符合");
  });
});

test("7i 正例 2：骨架未变（test/ 相对重建点 diff 为空）→ 不触发基线重建 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/impl.mjs": "export function step() { return 1; }\n" });
    const rebuiltAtCommit = await commit(repoDir, ["src"], "骨架基线");
    const judgement = await judgeStage7i({
      repoDir,
      design: {
        durationNegotiation: { steps: buildNegotiationSteps({ cycleCount: 1 }) },
        finalReview: { conclusion: "认可", reason: "认可", skeletonFingerprint: "fp-current", estimatedMs: 90 },
      },
      checkRounds: [],
      testBodyHash: "fp-current",
      rebuiltAtCommit,
      typecheckCommand: "true",
    });
    assertPassed(judgement);
    assert.ok(String(judgement.evidence.testBaselineAction).includes("不触发"));
  });
});

test("7i 负例 1：改骨架候选无该层重检记录 → I8.9 判红（恢复动作指向 7f 重检）", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/impl.mjs": "export function step() { return 1; }\n" });
    await commit(repoDir, ["src"], "骨架基线");
    const judgement = await judgeStage7i({
      repoDir,
      design: {
        durationNegotiation: { steps: buildNegotiationSteps({ cycleCount: 1 }) },
        finalReview: { conclusion: "认可", reason: "认可", skeletonFingerprint: "fp-current", estimatedMs: 90 },
        recheckFromLayer: "接口",
      },
      checkRounds: [],
      testBodyHash: "fp-current",
      skeletonChanged: true,
      typecheckCommand: "true",
    });
    assertRed(judgement, "无该层重检记录", "recheck");
    assertRed(judgement, "7f");
  });
});

test("7i 负例 2：终审记录的骨架指纹 ≠ 当前测试体块哈希 → 判红（回 7g 开新轮）", async () => {
  await withTempRepo(async (repoDir) => {
    writeFiles(repoDir, { "src/impl.mjs": "export function step() { return 1; }\n" });
    await commit(repoDir, ["src"], "骨架基线");
    const judgement = await judgeStage7i({
      repoDir,
      design: {
        durationNegotiation: { steps: buildNegotiationSteps({ cycleCount: 1 }) },
        finalReview: { conclusion: "认可", reason: "认可", skeletonFingerprint: "fp-stale", estimatedMs: 90 },
      },
      checkRounds: [],
      testBodyHash: "fp-current",
      skeletonChanged: false,
      typecheckCommand: "true",
    });
    assertRed(judgement, "终审过期", "final-review");
    assertRed(judgement, "7g");
  });
});

// ─── 8b：详细候选重新提交（七道检查）───

/**
 * 8b 场景基座：候选 commit（临时名 + 草稿 + 测试）→ 清理 commit（git mv 统一最终名 + 删草稿 [+ ADR]）。
 * @param {string} repoDir
 * @param {{ withAdr: boolean }} options
 * @returns {Promise<{ base: string; cleanup: string }>}
 */
async function build8bRepo(repoDir, options) {
  writeFiles(repoDir, {
    "src/util__tmp1.mjs": "export function util() { return 1; }\n",
    "src/draft__tmp2.mjs": "export function draft() { return 2; }\n",
    "test/demo.test.mjs": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\n// trellis-case:" + CASE_ID_A + "\ntest(\"case one\", () => { assert.equal(1, 1); });\n",
  });
  const base = await commit(repoDir, ["src", "test"], "详细候选");
  rmSync(join(repoDir, "src/draft__tmp2.mjs"));
  git(repoDir, ["mv", "src/util__tmp1.mjs", "src/util.mjs"]);
  if (options.withAdr) {
    writeFiles(repoDir, { "docs/adr/ADR-001.md": "# ADR-001 候选选型\n\n选定候选 c1；不采用候选 c2（理由略）。\n" });
    const cleanup = await commit(repoDir, ["src", "docs"], "清理候选（统一最终命名）");
    return { base, cleanup };
  }
  const cleanup = await commit(repoDir, ["src"], "清理候选（统一最终命名）");
  return { base, cleanup };
}

/** 8b 正例共用 ctx 片段 */
/** @param {string} repoDir @param {{ base: string; cleanup: string }} hashes @returns {import("../lib/gates/stage-8b.mjs").Stage8bContext} */
function build8bContext(repoDir, hashes) {
  return {
    repoDir,
    candidatesCommitHash: hashes.base,
    cleanupCommitHash: hashes.cleanup,
    selectedCandidateId: "c1",
    testBaseline: { caseIds: [CASE_ID_A], rebuiltAtCommit: hashes.cleanup },
    cases: [{ caseId: CASE_ID_A, nodeId: "N1" }],
    typecheckCommand: "true",
  };
}

test("8b 正例 1：七道检查全通过（清理 diff 只含重命名/删除 + ADR 在场含选定与不采用引用）→ 通过", async () => {
  await withTempRepo(async (repoDir) => {
    const hashes = await build8bRepo(repoDir, { withAdr: true });
    const judgement = await judgeStage8b({
      ...build8bContext(repoDir, hashes),
      selectedCandidateIds: ["c1"],
      rejectedCandidateIds: ["c2"],
      effectiveNodes: [{ nodeId: "N1", candidateId: "c1" }],
    });
    assertPassed(judgement);
    const adrFact = /** @type {{ coveringFiles: string[] }} */ (judgement.evidence.adr);
    assert.equal(adrFact.coveringFiles.length, 1);
  });
});

test("8b 正例 2：在选候选 =1 → I3.18 触发条件不成立（无 ADR 目录也通过）", async () => {
  await withTempRepo(async (repoDir) => {
    const hashes = await build8bRepo(repoDir, { withAdr: false });
    const judgement = await judgeStage8b({
      ...build8bContext(repoDir, hashes),
      selectedCandidateIds: ["c1"],
      rejectedCandidateIds: [],
      effectiveNodes: [{ nodeId: "N1", candidateId: "c1" }],
    });
    assertPassed(judgement);
    const adrFact = /** @type {{ checkSkipped: string }} */ (judgement.evidence.adr);
    assert.ok(adrFact.checkSkipped.includes("I3.18"));
  });
});

test("8b 负例 1：生效节点集合含未选候选的节点 → I3.11 判红设计类", async () => {
  await withTempRepo(async (repoDir) => {
    const hashes = await build8bRepo(repoDir, { withAdr: true });
    const judgement = await judgeStage8b({
      ...build8bContext(repoDir, hashes),
      selectedCandidateIds: ["c1"],
      rejectedCandidateIds: ["c2"],
      effectiveNodes: [{ nodeId: "N1", candidateId: "c2" }],
    });
    assertRed(judgement, "I3.11", "effective-view");
  });
});

test("8b 负例 2：在选候选 ≥2 且 docs/adr/ 无 ADR 文件 → I3.18 判红", async () => {
  await withTempRepo(async (repoDir) => {
    const hashes = await build8bRepo(repoDir, { withAdr: false });
    const judgement = await judgeStage8b({
      ...build8bContext(repoDir, hashes),
      selectedCandidateIds: ["c1"],
      rejectedCandidateIds: ["c2"],
      effectiveNodes: [{ nodeId: "N1", candidateId: "c1" }],
    });
    assertRed(judgement, "ADR", "adr");
  });
});

test("8b 负例 3：清理后测试基线未重建（case 集与基线不一致）→ I3.16 判红", async () => {
  await withTempRepo(async (repoDir) => {
    const hashes = await build8bRepo(repoDir, { withAdr: true });
    const context = build8bContext(repoDir, hashes);
    const baseline = /** @type {{ testBaseline: { caseIds: string[] } }} */ (context);
    baseline.testBaseline.caseIds = [CASE_ID_A];
    const judgement = await judgeStage8b({
      ...context,
      selectedCandidateIds: ["c1"],
      rejectedCandidateIds: ["c2"],
      effectiveNodes: [{ nodeId: "N1", candidateId: "c1" }],
      cases: [{ caseId: CASE_ID_A, nodeId: "N1" }, { caseId: CASE_ID_B, nodeId: "N1" }],
    });
    assertRed(judgement, "测试基线", "test-baseline-rebuild");
  });
});

// ─── 9：执行计划编排核验 ───

/**
 * 9 场景节点树：N1 根；N2 / N3 挂 N1；N4 / N5 挂 N2；N6 挂 N3；N7 挂 N4；N8 / N9 挂 N6。
 * @param {{ resourceKeys?: Record<string, string[]> }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
function buildNodes9(options = {}) {
  const parents = { N1: null, N2: "N1", N3: "N1", N4: "N2", N5: "N2", N6: "N3", N7: "N4", N8: "N6", N9: "N6" };
  return Object.entries(parents).map(([nodeId, parentId]) => ({
    nodeId,
    parentId,
    goal: "开发 " + nodeId + " 的行为",
    requiredTouchFiles: [{ path: "src/" + nodeId.toLowerCase() + ".mjs", justification: "实现 " + nodeId + " 的行为" }],
    resourceKeys: options.resourceKeys?.[nodeId] ?? ["key-" + nodeId.toLowerCase()],
  }));
}

/** @param {string[]} nodeIds @returns {Array<Record<string, unknown>>} */
function buildCases9(nodeIds) {
  return nodeIds.map((nodeId, index) => ({ caseId: "case-" + nodeId.toLowerCase(), nodeId, order: index }));
}

test("9 正例 1：首份全量计划（9 节点 / 层号=深度 / 同层组资源键互斥 / goal 与必动非空且 case 反查命中）→ 通过", async () => {
  const nodes = buildNodes9();
  const plan = {
    planId: "plan-1",
    units: [
      { nodeId: "N1" }, { nodeId: "N2" }, { nodeId: "N3" }, { nodeId: "N4" }, { nodeId: "N5" }, { nodeId: "N6" }, { nodeId: "N7" },
      { groupId: "g1", nodes: ["N8", "N9"] },
    ],
  };
  const judgement = await judgeStage9({ plan, nodes, cases: buildCases9(["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9"]) });
  assertPassed(judgement);
  assert.equal(judgement.evidence.scope, "全量");
  const order = /** @type {Array<{ layer: number; unitIds: string[] }>} */ (judgement.evidence.layerOrder);
  assert.ok(order.length >= 4);
  assert.deepEqual(order[0], { layer: 0, unitIds: ["N1"] });
});

test("9 正例 2：新份 plan 带上一份 planId 且节点集 = 受影响 ∪ 判红 ∪ case 所属节点 → 通过", async () => {
  const nodes = buildNodes9();
  const plan = { planId: "plan-2", previousPlanId: "plan-1", basedOnRevisionId: "rev-1", units: [{ nodeId: "N2" }, { nodeId: "N3" }, { nodeId: "N4" }] };
  const judgement = await judgeStage9({
    plan,
    nodes,
    cases: buildCases9(["N2", "N3", "N4"]),
    affectedNodeIds: ["N2"],
    redNodeIds: ["N3"],
    revisions: [{ revisionId: "rev-1", target: "详细设计" }],
  });
  assertPassed(judgement);
  assert.ok(judgement.evidence.scope !== "全量");
});

test("9 负例 1：同层两节点资源键相交且编入同一节点组 → I5.6 判红设计类", async () => {
  const nodes = buildNodes9({ resourceKeys: { N8: ["fs:db"], N9: ["fs:db"] } });
  const plan = {
    planId: "plan-1",
    units: [
      { nodeId: "N1" }, { nodeId: "N2" }, { nodeId: "N3" }, { nodeId: "N4" }, { nodeId: "N5" }, { nodeId: "N6" }, { nodeId: "N7" },
      { groupId: "g1", nodes: ["N8", "N9"] },
    ],
  };
  const judgement = await judgeStage9({ plan, nodes, cases: buildCases9(["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9"]) });
  assertRed(judgement, "I5.6", "resource-keys");
  assertRed(judgement, "fs:db");
});

test("9 负例 2：新份节点漏登记某判红节点 → I7.13 完备核判红", async () => {
  const nodes = buildNodes9();
  const plan = { planId: "plan-2", previousPlanId: "plan-1", basedOnRevisionId: "rev-1", units: [{ nodeId: "N2" }, { nodeId: "N3" }] };
  const judgement = await judgeStage9({
    plan,
    nodes,
    cases: buildCases9(["N2"]),
    affectedNodeIds: ["N2"],
    redNodeIds: ["N5"],
    revisions: [{ revisionId: "rev-1", target: "详细设计" }],
  });
  assertRed(judgement, "N5", "node-set");
  assertRed(judgement, "I7.13");
});

// ─── 9a：执行计划检查 ───

/**
 * 9a 场景基座：源码含 notImplemented("N1") 标记 + 测试含 caseId 标记与断言。
 * @param {string} repoDir
 * @param {{ withZeroAssertCase?: boolean }} [options]
 * @returns {void}
 */
function build9aRepo(repoDir, options = {}) {
  const zeroAssertCase = options.withZeroAssertCase === true
    ? "\n// trellis-case:" + CASE_ID_B + "\ntest(\"case two saves\", () => { save(); });\n"
    : "";
  writeFiles(repoDir, {
    "src/impl.mjs": "export function load() {\n  throw notImplemented(\"N1\");\n}\n",
    "test/demo.test.mjs": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\n\n// trellis-case:" + CASE_ID_A + "\ntest(\"case one loads\", () => { assert.equal(1, 1); });\n" + zeroAssertCase,
  });
}

/** 9a 正例共用 ctx 片段 */
/** @param {string} repoDir @param {string[]} caseIds @returns {import("../lib/gates/stage-9a.mjs").Stage9aContext} */
function build9aContext(repoDir, caseIds) {
  const caseRecords = caseIds.map((caseId) => ({ caseId, requirementIds: ["R1"], estimatedMs: 90, scope: "节点内", nodeId: "N1", order: 1, command: "node --test test/demo.test.mjs", state: "已登记", shellAuthors: [{ sessionId: "s1" }] }));
  /** @type {Record<string, unknown>} */
  const caseMeta = {};
  for (const caseId of caseIds) caseMeta[caseId] = { title: "case", scope: "节点内" };
  /** @type {Record<string, number>} */
  const approvedMsByCaseId = {};
  for (const caseId of caseIds) approvedMsByCaseId[caseId] = 90;
  return { repoDir, planNodeIds: ["N1"], caseRecords, caseMeta, approvedMsByCaseId, requirementIds: ["R1"], typecheckCommand: "true" };
}

test("9a 正例 1：case 记录齐全 + caseId 三方一致 + requirementIds 双向覆盖 + 预估=终审认可值 + 类型检查通过 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const judgement = await judgeStage9a(build9aContext(repoDir, [CASE_ID_A]));
    assertPassed(judgement);
  });
});

test("9a 正例 2：full 档且生效缺陷攻击清单 ≥1 → I1.18 清单核通过 → 通过", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const judgement = await judgeStage9a({
      ...build9aContext(repoDir, [CASE_ID_A]),
      tier: "full",
      attackCards: [{ cardId: "ac-1", reason: "攻击骨架覆盖缺口" }],
    });
    assertPassed(judgement);
    const attackFact = /** @type {{ count: number }} */ (judgement.evidence["attack-cards"]);
    assert.equal(attackFact.count, 1);
  });
});

test("9a 负例 1：某 it 回调零断言调用 → I8.14② 判红设计类", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir, { withZeroAssertCase: true });
    const judgement = await judgeStage9a(build9aContext(repoDir, [CASE_ID_A, CASE_ID_B]));
    assertRed(judgement, "零断言调用", "assertion-per-it");
    assertRed(judgement, "I8.14②");
  });
});

test("9a 负例 2：某已接住需求零 case（双向覆盖破）→ I8.14⑥ 判红", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const context = build9aContext(repoDir, [CASE_ID_A]);
    const judgement = await judgeStage9a({ ...context, requirementIds: ["R1", "R2"] });
    assertRed(judgement, "R2", "requirement-coverage");
    assertRed(judgement, "I8.14⑥");
  });
});

test("9a 负例 3：full 档且 attackCards 为空 → I1.18 判红", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const judgement = await judgeStage9a({
      ...build9aContext(repoDir, [CASE_ID_A]),
      tier: "full",
      attackCards: [],
    });
    assertRed(judgement, "I1.18", "attack-cards");
  });
});

test("9a ctx.scanMarkers 注入：注入的清单参与核对（注入不在节点集的标记 → 节点归属判红）", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const judgement = await judgeStage9a({
      ...build9aContext(repoDir, [CASE_ID_A]),
      scanMarkers: async () => ({ caseIds: [CASE_ID_A], markerNodeIds: ["N9"] }),
    });
    assertRed(judgement, "N9", "node-attribution");
  });
});

test("9a 设施错误：caseRecords 缺失（sync-cases 前置未跑）→ 判设施错误并说明", async () => {
  await withTempRepo(async (repoDir) => {
    build9aRepo(repoDir);
    const judgement = await judgeStage9a({ repoDir, planNodeIds: ["N1"], requirementIds: ["R1"], caseMeta: {}, approvedMsByCaseId: {}, typecheckCommand: "true" });
    assertFacility(judgement);
    const items = /** @type {JudgementItemView[]} */ (judgement.evidence.items);
    assert.ok(items[0].problem.includes("sync-cases"));
  });
});

// ─── 共享辅助：命令限时执行 ───

test("runCommandLimited：超时按设施错误分类（timedOut=true）", async () => {
  const run = await runCommandLimited({ command: "sleep 3", cwd: tmpdir(), timeoutMs: 200, killGraceMs: 100 });
  assert.equal(run.ok, false);
  assert.equal(run.facilityError, true);
  assert.equal(run.timedOut, true);
  assert.ok(run.wallMs < 2000);
});
