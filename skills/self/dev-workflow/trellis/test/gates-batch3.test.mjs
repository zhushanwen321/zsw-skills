// 0.16 门禁判据收回第三批末段合同测试：对 reference/gate-criteria-inventory.json 的
// stage 15a / 16 / 17 / 17b / 18 五阶段，每条 positiveCases / negativeCases 构造真实临时目录
// 场景（git 仓 / 源码文件 / .test/ 档案 / 真实 commit），正例必须 pass = true、负例必须 pass = false；
// 另核统一签名契约（judgeStageXX(ctx) 统一结果形状）、15a 的 core 档跳过通道与设施错误通道（不抛未捕获异常）。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contentHash, commitPaths } from "../lib/git.mjs";
import { writebackTestArchive } from "../lib/archive.mjs";
import { GATES_BATCH3_CONTRACT, gitBlobHashOfText, resolveRepoTs, structureHashesOfWorktree } from "../lib/gates/shared-b3.mjs";
import { judgeStage15a, STAGE_15A_CONTRACT } from "../lib/gates/stage-15a.mjs";
import { judgeStage16, STAGE_16_CONTRACT } from "../lib/gates/stage-16.mjs";
import { judgeStage17, STAGE_17_CONTRACT } from "../lib/gates/stage-17.mjs";
import { judgeStage17b, STAGE_17B_CONTRACT } from "../lib/gates/stage-17b.mjs";
import { judgeStage18, STAGE_18_CONTRACT } from "../lib/gates/stage-18.mjs";

/** @type {string[]} */
const tempDirs = [];

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * 场景包装：测试结束后清理本测试创建的全部临时目录（正例负例共用）。
 * @param {string} name
 * @param {() => Promise<void> | void} fn
 */
function scenario(name, fn) {
  test(name, async () => {
    try {
      await fn();
    } finally {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}

/**
 * @param {string} dir
 * @param {string[]} args
 * @returns {string}
 */
function git(dir, args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, LC_ALL: "C", LANG: "C" } });
  if (result.status !== 0) throw new Error("git " + args.join(" ") + " 失败（退出码 " + String(result.status) + "）：" + result.stderr);
  return result.stdout.trim();
}

/** @returns {string} 临时 git 仓根（init -b main + 测试身份） */
function makeGitRepo() {
  const dir = makeTempDir("gates-b3-git-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "gates-b3@example.test"]);
  git(dir, ["config", "user.name", "gates-b3"]);
  return dir;
}

/**
 * @param {string} repoDir
 * @param {string} relPath
 * @param {string} content
 */
function writeFile(repoDir, relPath, content) {
  const full = join(repoDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/**
 * @param {string} repoDir
 * @param {string} message
 * @returns {string} commit 后的 HEAD hash
 */
function commitAll(repoDir, message) {
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", message]);
  return git(repoDir, ["rev-parse", "HEAD"]);
}

/**
 * 从 evidence 取嵌套值（判定证据抽查断言用；路径不存在即断言失败，不静默）。
 * @param {Record<string, unknown> | undefined} source
 * @param {string[]} path
 * @returns {unknown}
 */
function evidenceAt(source, path) {
  let current = /** @type {unknown} */ (source);
  for (const key of path) {
    assert.ok(current !== null && typeof current === "object", "evidence 缺路径：" + path.join("."));
    current = /** @type {Record<string, unknown>} */ (current)[key];
  }
  return current;
}

/**
 * @param {unknown} value
 * @param {string} category
 */
function assertHasCategory(value, category) {
  const categories = /** @type {string[]} */ (value);
  assert.ok(categories.includes(category), "categories 缺「" + category + "」，实际：" + JSON.stringify(categories));
}

/**
 * 当前工作区结构哈希快照（structure-rep 口径，与 judge 模块同源）。
 * @param {string} repoDir
 * @param {string[]} files
 * @returns {Record<string, string>}
 */
function structureSnapshot(repoDir, files) {
  const snapshot = structureHashesOfWorktree(repoDir, files, resolveRepoTs(repoDir));
  assert.deepEqual(snapshot.missing, [], "结构快照文件缺失：" + snapshot.missing.join("、"));
  return snapshot.hashes;
}

/**
 * 递归收集目录下全部普通文件的相对路径（正斜杠规范）。
 * @param {string} root
 * @param {string} [rel]
 * @returns {string[]}
 */
function listFilesDeep(root, rel = "") {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(join(root, rel))) {
    const relPath = rel === "" ? name : rel + "/" + name;
    const full = join(root, relPath);
    if (statSync(full).isDirectory()) out.push(...listFilesDeep(root, relPath));
    else out.push(relPath);
  }
  return out;
}

/**
 * 15a/17 攻击前 / 上次验收时点的内容哈希（contentHash("HEAD") 实测值）。
 * @param {string} repoDir
 * @returns {Promise<string>}
 */
async function headContentHash(repoDir) {
  return contentHash("HEAD", repoDir);
}

// ---------------------------------------------------------------- 契约核对

scenario("批次契约：五个阶段模块统一签名与失败二值（GATES_BATCH3_CONTRACT）", async () => {
  assert.equal(GATES_BATCH3_CONTRACT.signature, "judgeStageXX(ctx) => Promise<{ pass: boolean; problems: string[]; evidence: Record<string, unknown> }>");
  assert.deepEqual([...GATES_BATCH3_CONTRACT.modules], ["stage-15a", "stage-16", "stage-17", "stage-17b", "stage-18"]);
  assert.deepEqual([...GATES_BATCH3_CONTRACT.failureClasses], ["红项", "设施错误"]);
  assert.equal(STAGE_15A_CONTRACT.stage, "15a");
  assert.equal(STAGE_16_CONTRACT.stage, "16");
  assert.equal(STAGE_17_CONTRACT.stage, "17");
  assert.equal(STAGE_17B_CONTRACT.stage, "17b");
  assert.equal(STAGE_18_CONTRACT.stage, "18");
});

// ---------------------------------------------------------------- 阶段 15a（缺陷攻击）

scenario("阶段 15a 正例 1：2 份清单（1 发现 + 1 显式零发现）+ 定向复审还原一致 + 任务仓未改 → 通过", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = (a) => a + 1;\n");
  commitAll(repoDir, "base");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "full",
    effectiveAttackCardIds: ["async-timer-budget", "injection-output-forgery"],
    attackRounds: [{ round: "round1", cards: [
      { cardId: "async-timer-budget", findingIds: ["f-1"] },
      { cardId: "injection-output-forgery", findingIds: [], zeroFinding: true },
    ] }],
    triageEntries: [{ findingId: "f-1", severity: "高", category: "功能", disposition: "must-fix" }],
    replays: [{ findingId: "f-1", preMutationHash: "aa11", postRestoreHash: "aa11" }],
    preAttackContentHash: await headContentHash(repoDir),
    preAttackStructureHashes: structureSnapshot(repoDir, ["src/main.mjs"]),
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["checks", "inventory", "cardCount"]), 2);
});

scenario("阶段 15a 正例 2：core 档选定攻击清单集为空 → 跳过判定（不判红，notApplicable）", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  commitAll(repoDir, "base");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "core",
    effectiveAttackCardIds: [],
    attackRounds: [],
    triageEntries: [],
    replays: [],
    preAttackContentHash: await headContentHash(repoDir),
    preAttackStructureHashes: structureSnapshot(repoDir, ["src/main.mjs"]),
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["notApplicable"]), true);
});

scenario("阶段 15a 负例 1：清单登记的发现在对表记录中消失 → I9.4 红项", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  commitAll(repoDir, "base");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "full",
    effectiveAttackCardIds: ["async-timer-budget"],
    attackRounds: [{ round: "round1", cards: [{ cardId: "async-timer-budget", findingIds: ["f-1", "f-2"] }] }],
    triageEntries: [{ findingId: "f-1", severity: "高", category: "功能", disposition: "must-fix" }],
    replays: [{ findingId: "f-1", preMutationHash: "aa11", postRestoreHash: "aa11" }],
    preAttackContentHash: await headContentHash(repoDir),
    preAttackStructureHashes: structureSnapshot(repoDir, ["src/main.mjs"]),
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems.join("\n"), /登记发现在对表记录中消失/);
});

scenario("阶段 15a 负例 2：定向复审还原后哈希 ≠ 攻击前 → I9.5 红项", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  commitAll(repoDir, "base");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "full",
    effectiveAttackCardIds: ["async-timer-budget"],
    attackRounds: [{ round: "round1", cards: [{ cardId: "async-timer-budget", findingIds: ["f-1"] }] }],
    triageEntries: [{ findingId: "f-1", severity: "中", category: "契约", disposition: "suggestion" }],
    replays: [{ findingId: "f-1", preMutationHash: "aa11", postRestoreHash: "bb22" }],
    preAttackContentHash: await headContentHash(repoDir),
    preAttackStructureHashes: structureSnapshot(repoDir, ["src/main.mjs"]),
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /还原核对不通过/);
});

scenario("阶段 15a 负例 3：attack 会话改动已 commit 且未还原 → Z3 违例红项（内容哈希不等）", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  const preContentHash = await (async () => { commitAll(repoDir, "base"); return headContentHash(repoDir); })();
  writeFile(repoDir, "src/attack-leak.mjs", "export const leaked = true;\n");
  commitAll(repoDir, "attack residue");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "full",
    effectiveAttackCardIds: ["async-timer-budget"],
    attackRounds: [{ round: "round1", cards: [{ cardId: "async-timer-budget", findingIds: ["f-1"] }] }],
    triageEntries: [{ findingId: "f-1", severity: "高", category: "功能", disposition: "must-fix" }],
    replays: [{ findingId: "f-1", preMutationHash: "aa11", postRestoreHash: "aa11" }],
    preAttackContentHash: preContentHash,
    preAttackStructureHashes: { "src/main.mjs": structureSnapshot(repoDir, ["src/main.mjs"])["src/main.mjs"] },
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /内容哈希与攻击前登记不一致|未还原改动/);
});

scenario("阶段 15a 负例 4：处置分级不合 D128（高严重度给 suggestion）→ 红项", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  commitAll(repoDir, "base");
  const result = await judgeStage15a({
    repoDir,
    deliveryTier: "full",
    effectiveAttackCardIds: ["async-timer-budget"],
    attackRounds: [{ round: "round1", cards: [{ cardId: "async-timer-budget", findingIds: ["f-1"] }] }],
    triageEntries: [{ findingId: "f-1", severity: "高", category: "功能", disposition: "suggestion" }],
    replays: [{ findingId: "f-1", preMutationHash: "aa11", postRestoreHash: "aa11" }],
    preAttackContentHash: await headContentHash(repoDir),
    preAttackStructureHashes: structureSnapshot(repoDir, ["src/main.mjs"]),
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assert.match(result.problems.join("\n"), /D128/);
});

scenario("阶段 15a 设施错误：ctx 缺 repoDir 与内容哈希 → pass=false 且 failureClass=设施错误，不抛异常", async () => {
  const result = await judgeStage15a(/** @type {import("../lib/gates/stage-15a.mjs").Stage15aCtx} */ ({}));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.ok(result.problems.length > 0);
});

// ---------------------------------------------------------------- 阶段 16（一致性检查）

const S16_TEST_BEFORE = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'const add = (a, b) => a + b;',
  'test("[行为规格] add 合并两数", () => { assert.equal(add(1, 2), 3); });',
  "/* trellis:assertion-change(AC-1): 依据 R1 调整期望值为 4 */",
  "",
].join("\n");
const S16_TEST_ANNOTATED = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  "const add = (a, b) => a + b;",
  'test("[行为规格] add 合并两数", () => { assert.equal(add(1, 2), 4); });',
  "/* trellis:assertion-change(AC-1): 依据 R1 调整期望值为 4 */",
  "",
].join("\n");
const S16_TEST_CLEANED = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  "const add = (a, b) => a + b;",
  'test("[行为规格] add 合并两数", () => { assert.equal(add(1, 2), 4); });',
  "",
].join("\n");

/**
 * 阶段 16 真实场景仓：c0 原始断言 → c1 断言改动 + 注解（清理前基线）→ c2 只删注解（清理 commit，= HEAD）。
 * @param {{ cleanupEditsPayload?: boolean }} [options] cleanupEditsPayload = 清理 commit 同时改断言载荷（负例：清理越界）
 * @returns {Promise<{ repoDir: string, cleanupBase: string, currentStructure: Record<string, string>, oldStructure: Record<string, string> }>}
 */
async function stage16Repo(options = {}) {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "test/layer.test.mjs", S16_TEST_BEFORE);
  commitAll(repoDir, "c0 original assertion");
  const oldStructure = structureSnapshot(repoDir, ["test/layer.test.mjs"]);
  writeFile(repoDir, "test/layer.test.mjs", S16_TEST_ANNOTATED);
  const cleanupBase = commitAll(repoDir, "c1 assertion change annotated");
  writeFile(repoDir, "test/layer.test.mjs", options.cleanupEditsPayload === true ? S16_TEST_BEFORE : S16_TEST_CLEANED);
  commitAll(repoDir, "c2 cleanup annotation");
  return { repoDir, cleanupBase, currentStructure: structureSnapshot(repoDir, ["test/layer.test.mjs"]), oldStructure };
}

/** @returns {import("../lib/gates/stage-16.mjs").AssertionRuling} 合理裁决全字段记录 */
function s16SoundRuling() {
  return { changeId: "AC-1", verdict: "合理", rationale: "期望值 4 与 R1 修订后的合并语义一致", criteria: "行为差异被需求 R1 支持", evidenceRefs: ["records/revisions/R1"], affectedCaseIds: ["case-1"] };
}

scenario("阶段 16 正例 1：裁决合理全字段 + 清理 diff 只删注解行 + case 已放行 + 基线纳入差异复检绿 → 通过", async () => {
  const { repoDir, cleanupBase, currentStructure } = await stage16Repo();
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [s16SoundRuling()],
    affectedCaseStates: { "case-1": "已放行" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: currentStructure,
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["checks", "cleanupVerification", "nonAnnotationLineCount"]), 0);
  assert.equal(evidenceAt(result.evidence, ["checks", "baselineRecheck", "passed"]), true);
});

scenario("阶段 16 正例 2：裁决 = 不合理 → 打回边（登记打回，不通过）", async () => {
  const { repoDir, cleanupBase, currentStructure } = await stage16Repo();
  const ruling = { ...s16SoundRuling(), verdict: "不合理" };
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [ruling],
    affectedCaseStates: { "case-1": "已放行" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: currentStructure,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assert.equal(evidenceAt(result.evidence, ["checks", "rejectionEdge", "hasRejected"]), true);
  assert.deepEqual(evidenceAt(result.evidence, ["checks", "rejectionEdge", "rejected"]), ["AC-1"]);
  assert.match(result.problems.join("\n"), /打回/);
});

scenario("阶段 16 负例 1：裁决记录缺判据（criteria 空）→ I9.2 红项", async () => {
  const { repoDir, cleanupBase, currentStructure } = await stage16Repo();
  const ruling = { ...s16SoundRuling(), criteria: "" };
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [ruling],
    affectedCaseStates: { "case-1": "已放行" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: currentStructure,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems.join("\n"), /裁决记录不完备/);
});

scenario("阶段 16 负例 2：清理 diff 含注解以外的断言载荷改动 → 清理核验红项", async () => {
  const { repoDir, cleanupBase, currentStructure } = await stage16Repo({ cleanupEditsPayload: true });
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [s16SoundRuling()],
    affectedCaseStates: { "case-1": "已放行" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: currentStructure,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /注解标记以外的改动/);
  assert.ok((/** @type {number} */ (evidenceAt(result.evidence, ["checks", "cleanupVerification", "nonAnnotationLineCount"]))) > 0);
});

scenario("阶段 16 负例 3：受影响 case 未回已放行 → I9.2 红项", async () => {
  const { repoDir, cleanupBase, currentStructure } = await stage16Repo();
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [s16SoundRuling()],
    affectedCaseStates: { "case-1": "已登记" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: currentStructure,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems.join("\n"), /未回已放行/);
});

scenario("阶段 16 负例 4：结构基线未纳入接受的断言差异（仍给旧断言哈希）→ 复检不绿红项", async () => {
  const { repoDir, cleanupBase, oldStructure } = await stage16Repo();
  const result = await judgeStage16({
    repoDir,
    assertionChanges: [s16SoundRuling()],
    affectedCaseStates: { "case-1": "已放行" },
    cleanupBaseCommit: cleanupBase,
    annotationFiles: ["test/layer.test.mjs"],
    updatedStructureHashes: oldStructure,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems.join("\n"), /复检不绿|结构基线/);
});

scenario("阶段 16 设施错误：ctx 缺 repoDir → pass=false 且 failureClass=设施错误，不抛异常", async () => {
  const result = await judgeStage16(/** @type {import("../lib/gates/stage-16.mjs").Stage16Ctx} */ ({}));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.ok(result.problems.length > 0);
});

// ---------------------------------------------------------------- 阶段 17（验收全量重跑）

/**
 * 阶段 17 真实场景仓：纯函数源文件（无骨架标记）+ 基线 commit。
 * @returns {string} repoDir
 */
function stage17Repo() {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/calc.mjs", "export const calc = (n) => n * 2;\n");
  commitAll(repoDir, "base");
  return repoDir;
}

/**
 * 阶段 17 基础 ctx（正例形态：内容哈希未变、节点内复用 + 端到端重跑、38/38 全通过、墙钟与结构合规）。
 * @param {string} repoDir
 * @returns {Promise<import("../lib/gates/stage-17.mjs").Stage17Ctx>}
 */
async function stage17BaseCtx(repoDir) {
  return {
    repoDir,
    lastAcceptanceContentHash: await headContentHash(repoDir),
    cases: [
      { caseId: "c-node", scope: "节点内", rerun: false, result: "通过", cpuMs: 10, estimatedMs: 200 },
      { caseId: "c-e2e", scope: "端到端", rerun: true, result: "通过", cpuMs: 20, estimatedMs: 300 },
    ],
    suiteSamples: [
      { estimatedMs: 200, cpuMs: 10, wallMs: 50 },
      { estimatedMs: 300, cpuMs: 20, wallMs: 60 },
    ],
    suiteBudgetMs: 500,
    currentRunId: "run-2",
    acceptanceRuns: [{ runId: "run-1" }, { runId: "run-2" }],
    structureBaseline: structureSnapshot(repoDir, ["src/calc.mjs"]),
  };
}

scenario("阶段 17 正例 1：内容哈希未变 → 节点内复用最新通过尝试 + 端到端无条件重跑 → 通过", async () => {
  const repoDir = stage17Repo();
  const result = await judgeStage17(await stage17BaseCtx(repoDir));
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["contentChangedSinceLastRun"]), false);
  assert.equal(evidenceAt(result.evidence, ["checks", "markerInventoryEmpty", "markerCount"]), 0);
});

scenario("阶段 17 正例 2：内容哈希已变 → 全部 case 重跑且全通过 → 通过（reruns 含本轮 runId）", async () => {
  const repoDir = stage17Repo();
  const ctx = await stage17BaseCtx(repoDir);
  ctx.lastAcceptanceContentHash = "0123456789abcdef0123456789abcdef01234567";
  ctx.cases = ctx.cases.map((entry) => ({ ...entry, rerun: true }));
  const result = await judgeStage17(ctx);
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["contentChangedSinceLastRun"]), true);
  assert.equal(evidenceAt(result.evidence, ["checks", "repoLevelRerun", "contentChanged"]), true);
});

scenario("阶段 17 负例 1：端到端重跑失败 → 判红实现类，恢复动作 = 新份开发 + 新 runId 再进验收", async () => {
  const repoDir = stage17Repo();
  const ctx = await stage17BaseCtx(repoDir);
  ctx.cases = ctx.cases.map((entry) => (entry.scope === "端到端" ? { ...entry, result: "断言失败" } : entry));
  const result = await judgeStage17(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /新 runId/);
});

scenario("阶段 17 负例 2：内容哈希已变但某节点内 case 未重跑 → I9.7 漏重跑红项", async () => {
  const repoDir = stage17Repo();
  const ctx = await stage17BaseCtx(repoDir);
  ctx.lastAcceptanceContentHash = "0123456789abcdef0123456789abcdef01234567";
  const result = await judgeStage17(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "漏重跑");
  assert.match(result.problems.join("\n"), /未重跑/);
});

scenario("阶段 17 负例 3：套件墙钟超独立预算 → 超预算红项", async () => {
  const repoDir = stage17Repo();
  const ctx = await stage17BaseCtx(repoDir);
  ctx.suiteBudgetMs = 50;
  const result = await judgeStage17(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "超预算");
  assert.equal(evidenceAt(result.evidence, ["checks", "suiteWallBudget", "passed"]), false);
});

scenario("阶段 17 负例 4：骨架标记清单非空 → 实现类红（17 加清单为空核）", async () => {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/calc.mjs", 'export const calc = (n) => { throw notImplemented("N1"); };\n');
  commitAll(repoDir, "base");
  const ctx = await stage17BaseCtx(repoDir);
  const result = await judgeStage17(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /清单非空/);
});

scenario("阶段 17 设施错误：ctx 缺 structureBaseline → pass=false 且 failureClass=设施错误，不抛异常", async () => {
  const repoDir = stage17Repo();
  const ctx = await stage17BaseCtx(repoDir);
  const partial = /** @type {Record<string, unknown>} */ (ctx);
  delete partial.structureBaseline;
  const result = await judgeStage17(/** @type {import("../lib/gates/stage-17.mjs").Stage17Ctx} */ (partial));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.ok(result.problems.length > 0);
});

// ---------------------------------------------------------------- 阶段 17b（既有测试）

const S17B_FAIL_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'test("存量失败：必失败断言", () => { assert.equal(1, 2); });',
  "",
].join("\n");

/**
 * 阶段 17b 真实场景仓：存量必失败测试 + 登记 case 测试文件；
 * touchInDelivery = 交付提交链触及存量测试文件（归因核不成立形态）。
 * @param {{ touchInDelivery?: boolean }} [options]
 * @returns {{ repoDir: string, deliveryBase: string }}
 */
function stage17bRepo(options = {}) {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "scripts/legacy.test.mjs", S17B_FAIL_TEST);
  writeFile(repoDir, "test/reg.test.mjs", 'import test from "node:test";\ntest("[行为规格] 登记 case", () => {});\n');
  const deliveryBase = commitAll(repoDir, "delivery base");
  if (options.touchInDelivery === true) {
    writeFile(repoDir, "scripts/legacy.test.mjs", S17B_FAIL_TEST + "// delivery touched this file\n");
    commitAll(repoDir, "delivery commit touching legacy test");
  }
  return { repoDir, deliveryBase };
}

scenario("阶段 17b 正例 1：无 testCommand 且无其它测试文件 → noExistingSuite=是 显式通过", async () => {
  const { repoDir, deliveryBase } = stage17bRepo();
  const result = await judgeStage17b({
    repoDir,
    testCommand: null,
    otherTestFiles: [],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["legacyRun", "noExistingSuite"]), true);
});

scenario("阶段 17b 正例 2：注入 testCommand='true'（全绿）→ failureCount=0 通过", async () => {
  const { repoDir, deliveryBase } = stage17bRepo();
  const result = await judgeStage17b({
    repoDir,
    testCommand: "true",
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["legacyRun", "failureCount"]), 0);
});

scenario("阶段 17b 负例 1：存量失败且归因核不成立（交付链触及该测试文件）→ 实现类红 + 恢复动作 = 历史测试修复节点", async () => {
  const { repoDir, deliveryBase } = stage17bRepo({ touchInDelivery: true });
  const result = await judgeStage17b({
    repoDir,
    testCommand: "node --test scripts/legacy.test.mjs",
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /历史测试修复/);
  assert.equal(evidenceAt(result.evidence, ["legacyRun", "failureCount"]), 1);
});

scenario("阶段 17b 正例 3：失败但归因核成立（基线即失败 ∧ 交付链未触及）→ 如实登记不判红", async () => {
  const { repoDir, deliveryBase } = stage17bRepo();
  const result = await judgeStage17b({
    repoDir,
    testCommand: "node --test scripts/legacy.test.mjs",
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: true,
    failureAttributionFiles: ["scripts/legacy.test.mjs"],
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["legacyRun", "failureCount"]), 1);
  assert.ok((/** @type {string[]} */ (evidenceAt(result.evidence, ["legacyRun", "failures"]))).length > 0);
});

scenario("阶段 17b 正例 4：失败全部被 RS 接受为残余 → 如实登记不判红", async () => {
  const { repoDir, deliveryBase } = stage17bRepo({ touchInDelivery: true });
  const result = await judgeStage17b({
    repoDir,
    testCommand: "node --test scripts/legacy.test.mjs",
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
    rsAcceptedFailureTitles: ["存量失败：必失败断言"],
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(evidenceAt(result.evidence, ["residualAccepted"]), ["存量失败：必失败断言"]);
});

scenario("阶段 17b 负例 2：legacyRun 命令引用登记 case 测试文件（未排除）→ I9.8 红项", async () => {
  const { repoDir, deliveryBase } = stage17bRepo();
  const result = await judgeStage17b({
    repoDir,
    testCommand: "node --test test/reg.test.mjs scripts/legacy.test.mjs",
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assert.match(result.problems.join("\n"), /登记 case 对应测试文件/);
});

scenario("阶段 17b 设施错误：有其它测试文件但 testCommand 缺失（不允许静默跳过）→ 设施错误", async () => {
  const { repoDir, deliveryBase } = stage17bRepo();
  const result = await judgeStage17b({
    repoDir,
    testCommand: null,
    otherTestFiles: ["scripts/legacy.test.mjs"],
    registeredCaseTestFiles: ["test/reg.test.mjs"],
    deliveryBaseCommit: deliveryBase,
    baselineFailureKnown: false,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.match(result.problems.join("\n"), /静默跳过/);
});

// ---------------------------------------------------------------- 阶段 18（终态写回）

/**
 * 阶段 18 真实场景仓：源文件基线 + writebackTestArchive 真实写回（manifest + profile + case-ids）。
 * @returns {Promise<{ repoDir: string, writebackCommit: string, blobHashes: Record<string, string> }>}
 */
async function stage18Repo() {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/foo.mjs", "export const foo = 1;\n");
  commitAll(repoDir, "base");
  const staged = {
    startBlobHashes: { "suite-1": gitBlobHashOfText(readFileSync(join(repoDir, "src/foo.mjs"), "utf8")) },
    samples: [{ sampleId: "s-1", caseId: "case-001", command: "node --test test/a.test.mjs", codeHash: "0123456789abcdef0123456789abcdef01234567", result: "通过", cpuMs: 5, wallMs: 10, measuredAt: "2026-12-28T00:00:00.000Z", sourceRunId: "run-1" }],
  };
  const writeback = await writebackTestArchive({ repoDir, staged: /** @type {import("../lib/types.d.ts").StagedSamples} */ (staged) });
  /** @type {Record<string, string>} */
  const blobHashes = {};
  for (const relPath of listFilesDeep(repoDir, ".test")) {
    blobHashes[relPath] = gitBlobHashOfText(readFileSync(join(repoDir, relPath), "utf8"));
  }
  return { repoDir, writebackCommit: writeback.commitHash, blobHashes };
}

/**
 * 阶段 18 基础 ctx（写回成功 + 登记齐全）。
 * @param {string} repoDir
 * @param {string} writebackCommit
 * @param {Record<string, string>} blobHashes
 * @returns {import("../lib/gates/stage-18.mjs").Stage18Ctx}
 */
function stage18BaseCtx(repoDir, writebackCommit, blobHashes) {
  return {
    repoDir,
    stagedSamples: {
      startBlobHashes: { "suite-1": "0123456789abcdef0123456789abcdef01234567" },
      samples: [{ sampleId: "s-1", caseId: "case-001", command: "node --test test/a.test.mjs", result: "通过", cpuMs: 5, wallMs: 10, measuredAt: "2026-12-28T00:00:00.000Z" }],
    },
    removedCaseIds: [],
    testArchiveCommitHash: writebackCommit,
    expectedBlobHashes: blobHashes,
    deliveryState: "验收中",
  };
}

scenario("阶段 18 正例：写回成功 + 暂存样本与 caseId 分配齐全 + blob 哈希与登记一致 → 通过（专用 commit 核过）", async () => {
  const { repoDir, writebackCommit, blobHashes } = await stage18Repo();
  const result = await judgeStage18(stage18BaseCtx(repoDir, writebackCommit, blobHashes));
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
  assert.equal(evidenceAt(result.evidence, ["checks", "dedicatedCommit", "passed"]), true);
  assert.equal(evidenceAt(result.evidence, ["checks", "blobVerification", "verifiedPaths"]), Object.keys(blobHashes).length);
  assert.deepEqual(evidenceAt(result.evidence, ["checks", "writebackConsistency", "assignedCaseIds"]), ["case-001"]);
});

scenario("阶段 18 负例 1：写回后 .test/ blob 哈希 ≠ 登记值 → 设施错误（不判红，I1.21 交付留非终态）", async () => {
  const { repoDir, writebackCommit, blobHashes } = await stage18Repo();
  const manifestPath = join(repoDir, ".test/manifest.json");
  writeFileSync(manifestPath, readFileSync(manifestPath, "utf8") + "\n");
  const result = await judgeStage18(stage18BaseCtx(repoDir, writebackCommit, blobHashes));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.match(result.problems.join("\n"), /blob 哈希 ≠ 登记值/);
  assert.match(result.problems.join("\n"), /留非终态/);
});

scenario("阶段 18 负例 2：testArchive commit 混入非 .test/ 改动 → 专用 commit 核红项", async () => {
  const { repoDir, writebackCommit, blobHashes } = await stage18Repo();
  writeFile(repoDir, "src/foo.mjs", "export const foo = 2;\n");
  writeFile(repoDir, ".test/manifest.json", readFileSync(join(repoDir, ".test/manifest.json"), "utf8"));
  const mixedCommit = await commitPaths([".test", "src"], "mixed commit", repoDir);
  assert.ok(mixedCommit !== writebackCommit, "混入 commit 未产生（两路径需均有变更）");
  const refreshed = { ...blobHashes, ".test/manifest.json": gitBlobHashOfText(readFileSync(join(repoDir, ".test/manifest.json"), "utf8")) };
  const result = await judgeStage18(stage18BaseCtx(repoDir, mixedCommit, refreshed));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems.join("\n"), /混入非 \.test\/ 改动/);
});

scenario("阶段 18 负例 3：caseId 删除记录仍在注册表 → 写回一致核设施错误", async () => {
  const { repoDir, writebackCommit, blobHashes } = await stage18Repo();
  const ctx = stage18BaseCtx(repoDir, writebackCommit, blobHashes);
  ctx.removedCaseIds = ["case-001"];
  const result = await judgeStage18(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.match(result.problems.join("\n"), /仍在注册表/);
});

scenario("阶段 18 设施错误：ctx 缺 testArchiveCommitHash → pass=false 且 failureClass=设施错误，不抛异常", async () => {
  const result = await judgeStage18(/** @type {import("../lib/gates/stage-18.mjs").Stage18Ctx} */ ({}));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.ok(result.problems.length > 0);
});
