// 0.16 门禁判据收回第二批合同测试：对 reference/gate-criteria-inventory.json 的
// stage 11 / 12 / 12a / 13b / 14 / 15 六阶段，每条 positiveCases / negativeCases 各构造
// 真实临时目录场景（git 仓 / 源码文件 / 记录文件落盘），正例必须 pass = true、负例必须 pass = false；
// 另核统一签名契约（judgeStageXX(ctx) 统一结果形状）与设施错误通道（ctx 缺失不抛未捕获异常）。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GATES_BATCH2_CONTRACT, evaluateCaseAttemptValidity, sha256Text } from "../lib/gates/shared-b2.mjs";
import { judgeStage11, STAGE_11_CONTRACT } from "../lib/gates/stage-11.mjs";
import { judgeStage12, STAGE_12_CONTRACT } from "../lib/gates/stage-12.mjs";
import { judgeStage12a, STAGE_12A_CONTRACT } from "../lib/gates/stage-12a.mjs";
import { judgeStage13b, STAGE_13B_CONTRACT } from "../lib/gates/stage-13b.mjs";
import { judgeStage14, STAGE_14_CONTRACT } from "../lib/gates/stage-14.mjs";
import { judgeStage15, STAGE_15_CONTRACT } from "../lib/gates/stage-15.mjs";
import { contentHash } from "../lib/git.mjs";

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
  const dir = makeTempDir("gates-b2-git-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "gates-b2@example.test"]);
  git(dir, ["config", "user.name", "gates-b2"]);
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

// ---------------------------------------------------------------- 阶段 11（停等）

scenario("阶段 11 正例 1：前置核验全过 + 全景图零红 + 用户原话确认在场 → gate 通过", async () => {
  const repoDir = makeTempDir("gates-b2-s11-");
  writeFile(repoDir, "README.md", "# demo\n");
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  const result = await judgeStage11({
    precheck: { i814: true, i215: true, i118: true, i214: true },
    outlineReds: [],
    confirmations: [{ source: "对齐一记录", quote: "就按候选 A 继续，范围不扩" }],
    pendingRulings: [],
    holdChanges: [],
    skeletonPaths: ["README.md", "src/main.mjs"],
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.evidence.failureClass, null);
});

scenario("阶段 11 正例 2：停等期 user-keep 只改 README（不触骨架、同份重过 9a）→ 检出登记后通过", async () => {
  const repoDir = makeTempDir("gates-b2-s11b-");
  writeFile(repoDir, "README.md", "# demo updated\n");
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  const result = await judgeStage11({
    precheck: { i814: true, i215: true, i118: true, i214: true },
    confirmations: [{ source: "对齐一记录", quote: "继续" }],
    holdChanges: [{ commit: "c1", files: ["README.md"], kind: "user-keep" }],
    skeletonPaths: ["src/main.mjs", "test/main.test.mjs"],
    nineARerun: true,
  });
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["checks", "holdChangeRouting", "detected"]), 1);
  assert.equal(evidenceAt(result.evidence, ["checks", "holdChangeRouting", "nineARerun"]), true);
});

scenario("阶段 11 负例 1：待裁决项未处置（pendingRulings 非空）→ 红项类别=需用户裁决", async () => {
  const repoDir = makeTempDir("gates-b2-s11c-");
  writeFile(repoDir, "README.md", "# demo\n");
  const result = await judgeStage11({
    precheck: { i814: true, i215: true, i118: true, i214: true },
    confirmations: [{ source: "对齐一记录", quote: "继续" }],
    pendingRulings: [{ rulingId: "r-1" }, { rulingId: "r-2" }],
    skeletonPaths: ["README.md"],
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "需用户裁决");
  assert.match(result.problems[0], /待裁决项未处置/);
});

scenario("阶段 11 负例 2：user-keep 改动触及骨架测试文件 → 停等否决边（范围问题回详细设计）", async () => {
  const repoDir = makeTempDir("gates-b2-s11d-");
  writeFile(repoDir, "test/main.test.mjs", "console.log(1);\n");
  writeFile(repoDir, "src/main.mjs", "export const main = 1;\n");
  const result = await judgeStage11({
    precheck: { i814: true, i215: true, i118: true, i214: true },
    confirmations: [{ source: "对齐一记录", quote: "继续" }],
    holdChanges: [{ commit: "c2", files: ["test/main.test.mjs"], kind: "user-keep" }],
    skeletonPaths: ["src/main.mjs", "test/main.test.mjs"],
    nineARerun: true,
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "范围问题");
  assert.match(result.problems[0], /否决边/);
});

scenario("阶段 11 设施错误：precheck 缺失 → pass=false 且 failureClass=设施错误，不抛异常", async () => {
  const repoDir = makeTempDir("gates-b2-s11e-");
  writeFile(repoDir, "README.md", "# demo\n");
  const result = await judgeStage11(/** @type {import("../lib/gates/stage-11.mjs").Stage11Ctx} */ ({}));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.ok(result.problems.length > 0);
});

// ---------------------------------------------------------------- 阶段 12（实现）

/**
 * 造阶段 12 的真实 git 仓：init 基线 → 改 src 并提交（登记会话提交事实由 ctx 承载）。
 * @returns {Promise<{ repoDir: string, startHead: string, tip: string }>}
 */
async function stage12Repo() {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export function add(a, b) {\n  return a + b;\n}\n");
  writeFile(repoDir, "test/main.test.mjs", "import { add } from \"../src/main.mjs\";\nconsole.log(add(1, 2));\n");
  const startHead = commitAll(repoDir, "init: skeleton baseline");
  writeFile(repoDir, "src/main.mjs", "export function add(a, b) {\n  return a + b + 0;\n}\n");
  const tip = commitAll(repoDir, "node N1: implement add");
  return { repoDir, startHead, tip };
}

/**
 * @param {string} repoDir
 * @param {string} startHead
 * @param {string} tip
 * @returns {import("../lib/gates/stage-12.mjs").Stage12Ctx}
 */
function stage12GoodCtx(repoDir, startHead, tip) {
  return {
    repoDir,
    nodeId: "n1",
    registeredSessionId: "s-impl",
    attemptStartHead: startHead,
    chainCommits: [{ hash: tip, sessionId: "s-impl" }],
    siblingEdits: [],
    changedPaths: ["src/main.mjs"],
    mustChangeFiles: ["src/main.mjs"],
    testChanges: [{ path: "test/main.test.mjs", changeId: "ch-1", annotated: true }],
    commentScan: { files: [join(repoDir, "src/main.mjs")] },
  };
}

scenario("阶段 12 正例 1：单节点改动全由登记会话 commit、工作区干净、注释零新增、changeIds 已登记 → 通过", async () => {
  const { repoDir, startHead, tip } = await stage12Repo();
  const result = await judgeStage12(stage12GoodCtx(repoDir, startHead, tip));
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["checks", "sessionAttribution", "passed"]), true);
  assert.equal(evidenceAt(result.evidence, ["checks", "commitState", "clean"]), true);
});

scenario("阶段 12 正例 2：节点内 2 条 case 最新有效尝试均通过（12-node-done 语义）→ nodeDone 成立（实现记录转已实现的驱动）", async () => {
  const { repoDir, startHead, tip } = await stage12Repo();
  const ctx = stage12GoodCtx(repoDir, startHead, tip);
  const head = git(repoDir, ["rev-parse", "HEAD"]);
  const codeHash = await contentHash("HEAD", repoDir);
  ctx.nodeCases = [
    { caseId: "c-1", codeHash, headAtStart: head, headAtFinish: head, result: "通过" },
    { caseId: "c-2", codeHash, headAtStart: head, headAtFinish: head, result: "通过" },
  ];
  const result = await judgeStage12(ctx);
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["checks", "nodeCases", "nodeDone"]), true);
});

scenario("阶段 12 负例 1：改动 commit 的作者会话与登记会话不一致（兄弟会话同路径编辑）→ I6.3 红项类别=实现类", async () => {
  const { repoDir, startHead, tip } = await stage12Repo();
  const ctx = stage12GoodCtx(repoDir, startHead, tip);
  ctx.chainCommits = [{ hash: tip, sessionId: "s-sibling" }];
  const result = await judgeStage12(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems[0], /I6\.3/);
});

scenario("阶段 12 负例 2：工作区有未提交改动 → I1.20 先报事实（漏 commit ≤3 轮不判红）、超轮次后才判红", async () => {
  const { repoDir, startHead, tip } = await stage12Repo();
  writeFile(repoDir, "src/extra.mjs", "export const extra = 1;\n");
  const factCtx = stage12GoodCtx(repoDir, startHead, tip);
  factCtx.missedCommitRounds = 1;
  const factResult = await judgeStage12(factCtx);
  assert.equal(factResult.pass, true, "≤3 轮只报事实不判红");
  assert.equal(/** @type {string[]} */ (evidenceAt(factResult.evidence, ["notes"])).length, 1);

  const redCtx = stage12GoodCtx(repoDir, startHead, tip);
  redCtx.missedCommitRounds = 4;
  const redResult = await judgeStage12(redCtx);
  assert.equal(redResult.pass, false);
  assert.match(redResult.problems[0], /I1\.20 判红/);
});

scenario("阶段 12 负例 3：HEAD 出现非本交付链 commit（外部改动）→ I1.21 红项类别=环境阻塞", async () => {
  const { repoDir, startHead, tip } = await stage12Repo();
  writeFile(repoDir, "notes.md", "user hand note\n");
  commitAll(repoDir, "external: user commit outside chain");
  const ctx = stage12GoodCtx(repoDir, startHead, tip);
  const result = await judgeStage12(ctx);
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "环境阻塞");
  assert.match(result.problems[0], /I1\.21 外部改动/);
});

scenario("阶段 12 设施错误：repoDir 不是 git 仓 → pass=false 且 failureClass=设施错误", async () => {
  const plainDir = makeTempDir("gates-b2-nogit-");
  const ctx = stage12GoodCtx(plainDir, "0123456789abcdef", "0123456789abcdef");
  const result = await judgeStage12(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.match(result.problems[0], /设施故障/);
});

// ---------------------------------------------------------------- 阶段 12a（实现检查）

/** 本层判据全集（七项） */
const LAYER_CRITERIA = ["c1", "c2", "c3", "c4", "c5", "c6", "c7"];

/**
 * 造一轮全量符合的检查轮（sessionId 可换、判据可覆写）。
 * @param {number} roundNo
 * @param {string} sessionId
 * @param {import("../lib/gates/stage-12a.mjs").Stage12aCriterion[]} [criteriaOverride]
 * @returns {import("../lib/gates/stage-12a.mjs").Stage12aRound}
 */
function fullRound12a(roundNo, sessionId, criteriaOverride) {
  return {
    roundNo,
    sessionId,
    planId: "plan-1",
    layer: 1,
    reason: "层 1 实现检查第 " + String(roundNo) + " 轮",
    criteria: criteriaOverride ?? LAYER_CRITERIA.map((id) => ({ id, result: "符合", reason: id + " 判据通过（证据在场）" })),
  };
}

/**
 * 把轮次数组写进真实临时目录再读回（记录文件落盘场景）。
 * @param {import("../lib/gates/stage-12a.mjs").Stage12aRound[]} rounds
 * @returns {import("../lib/gates/stage-12a.mjs").Stage12aRound[]}
 */
function roundtripRounds(rounds) {
  const dir = makeTempDir("gates-b2-s12a-");
  writeFile(dir, "records/rounds-12a.json", JSON.stringify(rounds));
  return /** @type {import("../lib/gates/stage-12a.mjs").Stage12aRound[]} */ (/** @type {unknown} */ (JSON.parse(readFileSync(join(dir, "records/rounds-12a.json"), "utf8"))));
}

/**
 * @param {import("../lib/gates/stage-12a.mjs").Stage12aRound[]} rounds
 * @param {Partial<import("../lib/gates/stage-12a.mjs").Stage12aCtx>} [overrides]
 * @returns {import("../lib/gates/stage-12a.mjs").Stage12aCtx}
 */
function goodCtx12a(rounds, overrides) {
  return {
    planId: "plan-1",
    layer: 1,
    rounds,
    shellAuthors: ["s-shell"],
    implementerSessions: ["s-impl"],
    layerCriteriaIds: LAYER_CRITERIA,
    layerNodes: ["n1", "n2"],
    ...overrides,
  };
}

scenario("阶段 12a 正例 1：层 1 检查轮七项判据全符合、检查者独立、理由证据非空 → 通过且 verdict 派生=符合", async () => {
  const rounds = roundtripRounds([fullRound12a(1, "s-checker")]);
  const result = await judgeStage12a(goodCtx12a(rounds));
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["verdict"]), "符合");
});

scenario("阶段 12a 正例 2：复检轮只含本轮复检与带过来的判据 → I7.4 复检口径覆盖核通过", async () => {
  const failingCriteria = LAYER_CRITERIA.map((id) => (id === "c3"
    ? { id, result: "不符合", reason: "c3 判据不满足（证据：接口缺字段）", gapId: "g1" }
    : { id, result: "符合", reason: id + " 判据通过（证据在场）" }));
  const recheck = {
    roundNo: 2,
    sessionId: "s-checker",
    planId: "plan-1",
    layer: 1,
    reason: "复检：只复核 c3 缺口",
    criteria: [{ id: "c3", result: "符合", reason: "缺口已修复（复检证据在场）" }],
    carriedCriteria: ["c1", "c2", "c4", "c5", "c6", "c7"],
  };
  const rounds = roundtripRounds([fullRound12a(1, "s-checker", failingCriteria), recheck]);
  const result = await judgeStage12a(goodCtx12a(rounds, { coverageMode: "recheck" }));
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["coverageMode"]), "recheck");
  assert.equal(evidenceAt(result.evidence, ["verdict"]), "符合");
});

scenario("阶段 12a 负例 1：检查者 sessionId ∈ shellAuthors → I8.6 红项类别=设计类", async () => {
  const rounds = roundtripRounds([fullRound12a(1, "s-shell")]);
  const result = await judgeStage12a(goodCtx12a(rounds));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "设计类");
  assert.match(result.problems[0], /I8\.6 独立性违例/);
});

scenario("阶段 12a 负例 2：同一缺口第 3 轮仍不符合 → I7.12 红项类别=需用户裁决", async () => {
  const failingCriteria = LAYER_CRITERIA.map((id) => (id === "c3"
    ? { id, result: "不符合", reason: "c3 仍未满足（同缺口）", gapId: "g1" }
    : { id, result: "符合", reason: id + " 判据通过（证据在场）" }));
  const rounds = roundtripRounds([
    fullRound12a(1, "s-checker", failingCriteria),
    fullRound12a(2, "s-checker", failingCriteria.map((entry) => ({ ...entry, reason: entry.reason + "（第 2 轮）" }))),
    fullRound12a(3, "s-checker", failingCriteria.map((entry) => ({ ...entry, reason: entry.reason + "（第 3 轮）" }))),
  ]);
  const result = await judgeStage12a(goodCtx12a(rounds));
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "需用户裁决");
  assert.match(result.problems[0], /I7\.12 收敛上限/);
});

scenario("阶段 12a 负例 3：某判据 result ∉ {符合, 不符合}（误用通过/不通过词表）→ I7.4 形式红项", async () => {
  const badCriteria = LAYER_CRITERIA.map((id) => (id === "c2"
    ? { id, result: "通过", reason: "误用了层末集成词表" }
    : { id, result: "符合", reason: id + " 判据通过（证据在场）" }));
  const rounds = roundtripRounds([fullRound12a(1, "s-checker", badCriteria)]);
  const result = await judgeStage12a(goodCtx12a(rounds));
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "形式");
  assert.match(result.problems[0], /I7\.4 形式核/);
});

scenario("阶段 12a 设施错误：rounds 为空 → pass=false 且 failureClass=设施错误", async () => {
  const result = await judgeStage12a(goodCtx12a([]));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
});

// ---------------------------------------------------------------- 阶段 13b（端到端实测）

/**
 * 造阶段 13b 的真实任务仓（源码 + 测试；withMarker = 骨架标记未填）。
 * @param {boolean} [withMarker]
 * @returns {string}
 */
function make13bRepo(withMarker = false) {
  const repoDir = makeTempDir("gates-b2-s13b-");
  writeFile(repoDir, "src/main.mjs", withMarker
    ? "export function main() {\n  throw notImplemented(\"n1\");\n}\n"
    : "export function main() {\n  return 1;\n}\n");
  writeFile(repoDir, "test/main.test.mjs", "import { main } from \"../src/main.mjs\";\nconsole.log(main());\n");
  return repoDir;
}

/**
 * @param {string} repoDir
 * @returns {Record<string, string>} 全部源码文件的文本 sha256 基线快照
 */
function baseline13b(repoDir) {
  return {
    "src/main.mjs": sha256Text(readFileSync(join(repoDir, "src/main.mjs"), "utf8")),
    "test/main.test.mjs": sha256Text(readFileSync(join(repoDir, "test/main.test.mjs"), "utf8")),
  };
}

/**
 * @param {string} repoDir
 * @param {Partial<import("../lib/gates/stage-13b.mjs").Stage13bCtx>} [overrides]
 * @returns {import("../lib/gates/stage-13b.mjs").Stage13bCtx}
 */
function goodCtx13b(repoDir, overrides) {
  return {
    repoDir,
    layers: [1, 2],
    layerIntegrations: [{ layer: 1, verdict: "通过" }, { layer: 2, verdict: "通过" }],
    e2eCases: [{ caseId: "e2e-1", result: "通过", cpuMs: 212, estimatedMs: 264 }],
    testRun: { green: true },
    structureBaseline: baseline13b(repoDir),
    ...overrides,
  };
}

scenario("阶段 13b 正例 1：1 条端到端 case、attempt 通过、cpuMs=212 ≤ estimatedMs=264 → 通过且 case 实测通过", async () => {
  const repoDir = make13bRepo();
  const result = await judgeStage13b(goodCtx13b(repoDir));
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.equal(evidenceAt(result.evidence, ["checks", "e2eAggregate", "passed"]), true);
  assert.equal(evidenceAt(result.evidence, ["checks", "markerInventoryEmpty", "markerCount"]), 0);
});

scenario("阶段 13b 正例 2：全部端到端 case 通过 → 开发出边可走", async () => {
  const repoDir = make13bRepo();
  const ctx = goodCtx13b(repoDir, {
    e2eCases: [
      { caseId: "e2e-1", result: "通过", cpuMs: 212, estimatedMs: 264 },
      { caseId: "e2e-2", result: "通过", cpuMs: 100, estimatedMs: 150 },
    ],
  });
  const result = await judgeStage13b(ctx);
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["checks", "cpuWithinEstimate", "passed"]), true);
});

scenario("阶段 13b 负例 1：attempt 结果=超时（executor timedOut）→ 退 1、判红实现类、恢复动作含优化实现或改预估", async () => {
  const repoDir = make13bRepo();
  const ctx = goodCtx13b(repoDir, { e2eCases: [{ caseId: "e2e-1", result: "超时", cpuMs: 900, estimatedMs: 264 }] });
  const result = await judgeStage13b(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems[0], /超时/);
  assert.match(result.problems[0], /优化实现/);
});

scenario("阶段 13b 负例 2：cpuMs=300 > estimatedMs=264 → 判红（超预估，I8.8）", async () => {
  const repoDir = make13bRepo();
  const ctx = goodCtx13b(repoDir, { e2eCases: [{ caseId: "e2e-1", result: "通过", cpuMs: 300, estimatedMs: 264 }] });
  const result = await judgeStage13b(ctx);
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "超预估");
  assert.match(result.problems[0], /I8\.8/);
});

scenario("阶段 13b 负例 3：另有层末集成未过（13 未全过）→ 时点核红项（I8.8① 不允许提前）", async () => {
  const repoDir = make13bRepo();
  const ctx = goodCtx13b(repoDir, { layerIntegrations: [{ layer: 1, verdict: "通过" }, { layer: 2, verdict: "不通过" }] });
  const result = await judgeStage13b(ctx);
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "时点");
  assert.match(result.problems[0], /I8\.8① 时点核/);
});

scenario("阶段 13b 附加：骨架标记清单非空（notImplemented 未填）→ 实现类红（规格 §4.4 清单为空核）", async () => {
  const repoDir = make13bRepo(true);
  const result = await judgeStage13b(goodCtx13b(repoDir));
  assert.equal(result.pass, false);
  assert.match(result.problems[0], /骨架标记清单非空/);
});

scenario("阶段 13b 设施错误：e2eCases 为空 → pass=false 且 failureClass=设施错误", async () => {
  const repoDir = make13bRepo();
  const result = await judgeStage13b(goodCtx13b(repoDir, { e2eCases: [] }));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
});

// ---------------------------------------------------------------- 阶段 14（case 实测）

/**
 * 造阶段 14 的真实 git 仓（两次 commit，拿到一个非 HEAD 的祖先 hash）。
 * @returns {Promise<{ repoDir: string, first: string, head: string }>}
 */
async function stage14Repo() {
  const repoDir = makeGitRepo();
  writeFile(repoDir, "src/main.mjs", "export function add(a, b) {\n  return a + b;\n}\n");
  const first = commitAll(repoDir, "init: skeleton");
  writeFile(repoDir, "src/main.mjs", "export function add(a, b) {\n  return a + b + 0;\n}\n");
  const head = commitAll(repoDir, "node N1: implement");
  return { repoDir, first, head };
}

/**
 * 造一条与当前 HEAD 一致的有效尝试（codeHash / headAtStart / headAtFinish 全对齐）。
 * @param {string} repoDir
 * @param {Partial<{ codeHash: string, headAtStart: string, headAtFinish: string, result: string, cpuMs: number, estimatedMs: number }>} [overrides]
 * @returns {Promise<NonNullable<import("../lib/gates/stage-14.mjs").Stage14CaseInput["attempt"]>>}
 */
async function validAttempt(repoDir, overrides) {
  const head = git(repoDir, ["rev-parse", "HEAD"]);
  const codeHash = await contentHash("HEAD", repoDir);
  return { codeHash, headAtStart: head, headAtFinish: head, result: "通过", cpuMs: 40, estimatedMs: 120, ...overrides };
}

scenario("阶段 14 正例 1：节点内 2 条 case 各有 codeHash=当前内容哈希且 HEAD 前后一致的通过尝试 → 聚合核通过", async () => {
  const { repoDir } = await stage14Repo();
  const attempt = await validAttempt(repoDir);
  const result = await judgeStage14({
    repoDir,
    scope: "node",
    cases: [
      { caseId: "c-1", registered: true, attempt },
      { caseId: "c-2", registered: true, attempt },
    ],
  });
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["aggregate", "allPassed"]), true);
});

scenario("阶段 14 正例 2：跨节点 case 1 条层末实测通过（scope=layer）→ 通过", async () => {
  const { repoDir } = await stage14Repo();
  const attempt = await validAttempt(repoDir);
  const result = await judgeStage14({ repoDir, scope: "layer", cases: [{ caseId: "x-1", registered: true, attempt }] });
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["scope"]), "layer");
});

scenario("阶段 14 负例 1：attempt 的 headAtStart ≠ 当前 HEAD（过期）→ 红项「在当前 HEAD 重跑 runCase」（I8.3）", async () => {
  const { repoDir, first } = await stage14Repo();
  const attempt = await validAttempt(repoDir, { headAtStart: first });
  const result = await judgeStage14({ repoDir, scope: "node", cases: [{ caseId: "c-1", registered: true, attempt }] });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "过期");
  assert.match(result.problems[0], /在当前 HEAD 重跑 cli runCase/);
});

scenario("阶段 14 负例 2：case 结果=超时 → 判红实现类、恢复动作含优化实现或改预估后重跑", async () => {
  const { repoDir } = await stage14Repo();
  const attempt = await validAttempt(repoDir, { result: "超时", cpuMs: 500, estimatedMs: 120 });
  const result = await judgeStage14({ repoDir, scope: "node", cases: [{ caseId: "c-1", registered: true, attempt }] });
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems[0], /优化实现/);
});

scenario("阶段 14 负例 3：case 未经 record Case 登记 → 红项「先登记再重跑」（runCase 唯一入口，I8.13）", async () => {
  const { repoDir } = await stage14Repo();
  const attempt = await validAttempt(repoDir);
  const result = await judgeStage14({ repoDir, scope: "node", cases: [{ caseId: "c-ghost", registered: false, attempt }] });
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "登记");
  assert.match(result.problems[0], /先登记再重跑/);
});

scenario("阶段 14 设施错误：repoDir 不是 git 仓 → pass=false 且 failureClass=设施错误", async () => {
  const plainDir = makeTempDir("gates-b2-s14-nogit-");
  const attempt = { codeHash: "0123456789abcdef", headAtStart: "0123456789abcdef", headAtFinish: "0123456789abcdef", result: "通过", cpuMs: 40, estimatedMs: 120 };
  const result = await judgeStage14({ repoDir: plainDir, scope: "node", cases: [{ caseId: "c-1", registered: true, attempt }] });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
  assert.match(result.problems[0], /设施故障/);
});

// ---------------------------------------------------------------- 阶段 15（断言改动检查）

/** 造阶段 15 的真实任务仓（两个测试文件，基线哈希取改前内容）。 */
function make15Repo() {
  const repoDir = makeTempDir("gates-b2-s15-");
  writeFile(repoDir, "test/a.test.mjs", "assert.equal(add(1, 2), 3);\n");
  writeFile(repoDir, "test/b.test.mjs", "assert.equal(2, 2);\n");
  return repoDir;
}

/**
 * 取当前内容的基线快照（必须在改动文件之前取，基线 = 测试基线时点）。
 * @param {string} repoDir
 * @returns {Record<string, string>}
 */
function baseline15(repoDir) {
  return {
    "test/a.test.mjs": sha256Text(readFileSync(join(repoDir, "test/a.test.mjs"), "utf8")),
    "test/b.test.mjs": sha256Text(readFileSync(join(repoDir, "test/b.test.mjs"), "utf8")),
  };
}

/**
 * @param {string} repoDir
 * @param {Partial<import("../lib/gates/stage-15.mjs").Stage15Ctx>} [overrides]
 * @returns {import("../lib/gates/stage-15.mjs").Stage15Ctx}
 */
function goodCtx15(repoDir, overrides) {
  return {
    repoDir,
    testFiles: ["test/a.test.mjs", "test/b.test.mjs"],
    baselineHashes: baseline15(repoDir),
    assertionChanges: [],
    ...overrides,
  };
}

scenario("阶段 15 正例 1：1 个测试文件断言改动已在节点 changeIds 登记（含注解）→ 通过且 AssertionChange 齐全", async () => {
  const repoDir = make15Repo();
  const baseline = baseline15(repoDir);
  writeFile(repoDir, "test/a.test.mjs", "assert.equal(add(1, 2), 4);\n");
  const ctx = goodCtx15(repoDir, {
    baselineHashes: baseline,
    assertionChanges: [{ changeId: "ch-9", path: "test/a.test.mjs", type: "改", annotated: true, nodeId: "n1" }],
  });
  const result = await judgeStage15(ctx);
  assert.equal(result.pass, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(/** @type {string[]} */ (evidenceAt(result.evidence, ["checks", "scan", "changedFiles"])), ["test/a.test.mjs"]);
});

scenario("阶段 15 正例 2：内容哈希相对上次实测未变（无断言 diff）→ 空差异通过", async () => {
  const repoDir = make15Repo();
  const result = await judgeStage15(goodCtx15(repoDir));
  assert.equal(result.pass, true);
  assert.equal(evidenceAt(result.evidence, ["emptyDiff"]), true);
});

scenario("阶段 15 负例 1：diff 发现断言改动但任何节点 changeIds 均未登记 → 红项类别=模型一致性（缺登记）", async () => {
  const repoDir = make15Repo();
  const baseline = baseline15(repoDir);
  writeFile(repoDir, "test/a.test.mjs", "assert.equal(add(1, 2), 4);\n");
  const result = await judgeStage15(goodCtx15(repoDir, { baselineHashes: baseline }));
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "红项");
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems[0], /未登记 AssertionChange/);
});

scenario("阶段 15 负例 2：实现期改动类型=改且无注解 → 4.7 违例红项（实现类）", async () => {
  const repoDir = make15Repo();
  const baseline = baseline15(repoDir);
  writeFile(repoDir, "test/a.test.mjs", "assert.equal(add(1, 2), 4);\n");
  const ctx = goodCtx15(repoDir, {
    baselineHashes: baseline,
    assertionChanges: [{ changeId: "ch-9", path: "test/a.test.mjs", type: "改", annotated: false, nodeId: "n1" }],
  });
  const result = await judgeStage15(ctx);
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "实现类");
  assert.match(result.problems[0], /4\.7 违例/);
});

scenario("阶段 15 附加：登记在扫描结果中无对应改动（过期登记）→ 扫描结果 ⊇ changeIds 并集核（模型一致性红）", async () => {
  const repoDir = make15Repo();
  const ctx = goodCtx15(repoDir, {
    assertionChanges: [{ changeId: "ch-old", path: "test/a.test.mjs", type: "改", annotated: true, nodeId: "n1" }],
  });
  const result = await judgeStage15(ctx);
  assert.equal(result.pass, false);
  assertHasCategory(evidenceAt(result.evidence, ["categories"]), "模型一致性");
  assert.match(result.problems[0], /changeIds 并集核/);
});

scenario("阶段 15 设施错误：改动类型不在 增/删/改 值域 → pass=false 且 failureClass=设施错误", async () => {
  const repoDir = make15Repo();
  const ctx = goodCtx15(repoDir);
  ctx.assertionChanges = /** @type {import("../lib/gates/stage-15.mjs").Stage15Change[]} */ (/** @type {unknown} */ ([{ changeId: "ch-x", path: "test/a.test.mjs", type: "改写", annotated: true }]));
  const result = await judgeStage15(ctx);
  assert.equal(result.pass, false);
  assert.equal(result.evidence.failureClass, "设施错误");
});

// ---------------------------------------------------------------- 批次合同

test("合同：批次契约声明统一签名与失败二值，六模块导出与 stage 号对齐", () => {
  assert.deepEqual(GATES_BATCH2_CONTRACT.failureClasses, ["红项", "设施错误"]);
  assert.deepEqual([...GATES_BATCH2_CONTRACT.modules], ["stage-11", "stage-12", "stage-12a", "stage-13b", "stage-14", "stage-15"]);
  for (const judge of [judgeStage11, judgeStage12, judgeStage12a, judgeStage13b, judgeStage14, judgeStage15]) {
    assert.equal(typeof judge, "function");
  }
  assert.equal(STAGE_11_CONTRACT.stage, "11");
  assert.equal(STAGE_12_CONTRACT.stage, "12");
  assert.equal(STAGE_12A_CONTRACT.stage, "12a");
  assert.equal(STAGE_13B_CONTRACT.stage, "13b");
  assert.equal(STAGE_14_CONTRACT.stage, "14");
  assert.equal(STAGE_15_CONTRACT.stage, "15");
  assert.equal(STAGE_12_CONTRACT.missedCommitRoundLimit, 3);
  assert.equal(STAGE_12A_CONTRACT.gapRoundLimit, 3);
});

test("合同：每个 judgeStageXX 对全缺 ctx 返回设施错误且不抛未捕获异常", async () => {
  const results = await Promise.all([
    judgeStage11(/** @type {import("../lib/gates/stage-11.mjs").Stage11Ctx} */ (/** @type {unknown} */ ({}))),
    judgeStage12(/** @type {import("../lib/gates/stage-12.mjs").Stage12Ctx} */ (/** @type {unknown} */ ({}))),
    judgeStage12a(/** @type {import("../lib/gates/stage-12a.mjs").Stage12aCtx} */ (/** @type {unknown} */ ({}))),
    judgeStage13b(/** @type {import("../lib/gates/stage-13b.mjs").Stage13bCtx} */ (/** @type {unknown} */ ({}))),
    judgeStage14(/** @type {import("../lib/gates/stage-14.mjs").Stage14Ctx} */ (/** @type {unknown} */ ({}))),
    judgeStage15(/** @type {import("../lib/gates/stage-15.mjs").Stage15Ctx} */ (/** @type {unknown} */ ({}))),
  ]);
  for (const result of results) {
    assert.equal(result.pass, false);
    assert.equal(result.evidence.failureClass, "设施错误");
    assert.ok(Array.isArray(result.problems) && result.problems.length > 0);
  }
});

test("合同：case 尝试有效性核对齐 12-node-done 口径（哈希或 HEAD 不一致 = 无效）", async () => {
  const { repoDir } = await stage14Repo();
  const attempt = await validAttempt(repoDir);
  const good = await evaluateCaseAttemptValidity(repoDir, attempt);
  assert.equal(good.valid, true);
  const stale = await evaluateCaseAttemptValidity(repoDir, { ...attempt, headAtStart: attempt.headAtStart.slice(1) + "0" });
  assert.equal(stale.valid, false);
});
