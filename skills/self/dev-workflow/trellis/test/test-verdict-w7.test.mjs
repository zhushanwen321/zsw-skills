// W7 工作包测试：真实临时仓跑 typescript Program/TypeChecker 依赖闭包（别名 import、re-export 链、helper
// 间接调用三路径 + 改动符号 + 动态分派 unknownEdges），真实 node --test --test-reporter tap 产出
// pass / 未实现 / AssertionError / 跳过 / 业务错误码 / 未实现泄漏 / 超时 / 导入失败 / 钩子失败 / 嵌套套件 /
// 空文件样例，经 parseRunnerEvents + classifyTestRun 端到端验证四类判定，buildDesignTestRunRecord 造记录。
// fixture 仓在执行期写入系统临时目录（skill 仓内容不含本机绝对路径；runtime 助手从仓内真实文件复制）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesignTestRunRecord, classifyTestRun, computeAffectedTests, parseRunnerEvents } from "../lib/test-verdict.mjs";

const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ZERO_COMMIT = "0".repeat(40);

/**
 * assert.throws 携带错误验证函数（与 W4 测试同款 shim 注记：node:assert 实际支持，断言强度不变）。
 * @param {() => unknown} fn
 * @param {(error: any) => boolean} validate
 * @param {string} [message]
 */
function assertThrowsLike(fn, validate, message) {
  assert.throws(fn, /** @type {any} */ (validate), message);
}

/**
 * 造隔离临时目录。
 * @param {string} prefix
 * @returns {string}
 */
function makeTmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * @param {string} repoDir
 * @param {string} relativePath
 * @param {string} content
 */
function writeRepoFile(repoDir, relativePath, content) {
  const full = join(repoDir, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/**
 * 读技能仓 runtime 助手原文（复制进 fixture 仓，保持未实现错误的真实 code / name / message 形态）。
 * @returns {string}
 */
function readRuntimeText() {
  return readFileSync(join(SKILL_ROOT, "runtime", "js-ts.mjs"), "utf8");
}

/* ---------- 依赖闭包 fixture 与单例（闭包计算纯读，跨测试复用一次结果，控单测总耗时预算） ---------- */

const CLOSURE_SOURCES = ["lib/scan.mjs", "lib/index.mjs", "lib/util.mjs"];
const CLOSURE_TESTS = ["test/alias.test.mjs", "test/helper.test.mjs", "test/dynamic.test.mjs", "test/unrelated.test.mjs", "test/changedsym.test.mjs"];

/**
 * 闭包 fixture 仓：scan 带骨架标记与无标记改动符号，index 是 re-export 链，util 是共享 helper，
 * 五个测试文件分别覆盖别名 import、helper 间接、动态分派、未涉及、无标记改动符号。
 * @returns {string}
 */
function buildClosureRepo() {
  const repo = makeTmpDir("w7-closure-");
  writeRepoFile(repo, "lib/scan.mjs", [
    'import { notImplemented } from "../runtime/js-ts.mjs";',
    'export function classifyLinkTarget() { throw notImplemented("N-node-1"); }',
    "export function scanOnlyUtil() { return 1; }",
    "",
  ].join("\n"));
  writeRepoFile(repo, "lib/util.mjs", [
    'import { classifyLinkTarget } from "./scan.mjs";',
    "export function sharedHelper() { return classifyLinkTarget(); }",
    "",
  ].join("\n"));
  writeRepoFile(repo, "lib/index.mjs", [
    'export { classifyLinkTarget } from "./scan.mjs";',
    'export { sharedHelper } from "./util.mjs";',
    "",
  ].join("\n"));
  writeRepoFile(repo, "runtime/js-ts.mjs", readRuntimeText());
  writeRepoFile(repo, "test/alias.test.mjs", [
    'import { it } from "node:test";',
    'import { classifyLinkTarget as clf } from "../lib/index.mjs";',
    'it("[行为规格] 别名 import 命中标记", () => { clf(); });',
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/helper.test.mjs", [
    'import { it } from "node:test";',
    'import { sharedHelper } from "../lib/util.mjs";',
    'it("[行为规格] helper 间接调用", () => { sharedHelper(); });',
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/dynamic.test.mjs", [
    'import { it } from "node:test";',
    'import * as scan from "../lib/scan.mjs";',
    "const table = { a: scan.classifyLinkTarget };",
    'it("[行为规格] 动态分派", () => { const key = "a"; table[key](); });',
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/unrelated.test.mjs", [
    'import { it } from "node:test";',
    'import assert from "node:assert/strict";',
    'it("[未圈入回归] 未涉及回归绿", () => { assert.ok(true); });',
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/changedsym.test.mjs", [
    'import { it } from "node:test";',
    'import { scanOnlyUtil } from "../lib/scan.mjs";',
    'it("[行为规格] 改动符号无标记", () => { scanOnlyUtil(); });',
    "",
  ].join("\n"));
  return repo;
}

/** @type {ReturnType<typeof computeAffectedTests> | null} */
let closureResult = null;

/**
 * @returns {ReturnType<typeof computeAffectedTests>}
 */
function getClosureResult() {
  if (closureResult === null) {
    closureResult = computeAffectedTests(buildClosureRepo(), {
      baselineCommit: ZERO_COMMIT,
      sourceFiles: CLOSURE_SOURCES,
      testsFiles: CLOSURE_TESTS,
    });
  }
  return closureResult;
}

/** @param {string} file */
function closureTestByFile(file) {
  const entry = getClosureResult().tests.find((item) => item.testFile.endsWith(file));
  if (entry === undefined) throw new Error("闭包结果缺测试文件条目：" + file);
  return entry;
}

test("闭包：别名 import 经 re-export 链命中骨架标记", () => {
  const result = getClosureResult();
  assert.equal(result.baselineCommit, ZERO_COMMIT);
  assert.deepEqual(result.missingFiles, []);
  assert.ok(result.markerCount >= 1, "改动文件里应识别出骨架标记");
  const entry = closureTestByFile("alias.test.mjs");
  assert.equal(entry.affected, true);
  assert.ok(entry.markerHits.some((hit) => hit.symbolKey === "lib/scan.mjs#classifyLinkTarget" && hit.nodeId === "N-node-1"));
});

test("闭包：共享 helper 间接调用被圈入改动处", () => {
  const entry = closureTestByFile("helper.test.mjs");
  assert.equal(entry.affected, true);
  assert.ok(entry.markerHits.some((hit) => hit.nodeId === "N-node-1"));
  assert.ok(entry.changedHits.includes("lib/util.mjs#sharedHelper"));
  assert.equal(entry.unknownEdges.length, 0);
});

test("闭包：无标记改动符号也圈入；未涉及测试不圈入", () => {
  const changed = closureTestByFile("changedsym.test.mjs");
  assert.equal(changed.affected, true);
  assert.deepEqual(changed.markerHits, []);
  assert.ok(changed.changedHits.includes("lib/scan.mjs#scanOnlyUtil"));
  const unrelated = closureTestByFile("unrelated.test.mjs");
  assert.equal(unrelated.affected, false);
  assert.equal(unrelated.pendingIndependentChecker, false);
  assert.deepEqual(unrelated.unknownEdges, []);
});

test("闭包：动态分派标 unknownEdges 并进待独立检查者列表", () => {
  const result = getClosureResult();
  const entry = closureTestByFile("dynamic.test.mjs");
  assert.equal(entry.affected, true);
  assert.ok(entry.unknownEdges.some((edge) => edge.kind === "computed-member" && edge.origin === "test/dynamic.test.mjs"));
  assert.equal(entry.pendingIndependentChecker, true);
  assert.deepEqual(result.pendingIndependentChecker, ["test/dynamic.test.mjs"]);
});

/* ---------- 真实 node --test fixture 与单例（runner 输出纯读，跨测试复用一次解析） ---------- */

const T_STRUCTURE = "[结构规格] 状态机表与枚举绿";
const T_SKELETON = "[行为规格] 骨架预期未实现红";
const T_ASSERT_RED = "[行为规格] 断言失败非预期红";
const T_BIZ = "[预期异常] 业务错误码红合格";
const T_LEAK = "[预期异常] 未实现错误假通过被拦";
const T_UNRELATED = "[未圈入回归] 未涉及回归绿";
const T_PLAIN = "无前缀既有回归绿";
const T_SKIP = "[未圈入回归] 登记理由跳过";
const T_REGRESSION_RED = "[未圈入回归] 回归红违规";
const T_TIMEOUT = "timeout sample";
const T_NESTED = "嵌套通过";

/**
 * 判定样例仓：cases 覆盖四类全部结果形态 + 嵌套套件 + 超时；badimport 导入失败；
 * hookfail 套件钩子失败（子测试记 hookFailed、套件记 subtestsFailed 汇总）；empty 空文件零收集。
 * @returns {string}
 */
function buildRunRepo() {
  const repo = makeTmpDir("w7-run-");
  writeRepoFile(repo, "runtime/js-ts.mjs", readRuntimeText());
  writeRepoFile(repo, "run/cases.test.mjs", [
    'import { it, describe } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { notImplemented } from "../runtime/js-ts.mjs";',
    'function skeleton() { throw notImplemented("N-node-1"); }',
    'function biz() { const e = new Error("bad scheme"); e.code = "INVALID_SCHEME"; throw e; }',
    `it(${JSON.stringify(T_STRUCTURE)}, () => { assert.ok(true); });`,
    `it(${JSON.stringify(T_SKELETON)}, () => { skeleton(); });`,
    `it(${JSON.stringify(T_ASSERT_RED)}, () => { assert.equal(1, 2); });`,
    `it(${JSON.stringify(T_BIZ)}, () => { biz(); });`,
    `it(${JSON.stringify(T_LEAK)}, () => { assert.throws(() => skeleton(), (e) => e.code === "INVALID_SCHEME"); });`,
    `it(${JSON.stringify(T_UNRELATED)}, () => { assert.ok(true); });`,
    `it(${JSON.stringify(T_PLAIN)}, () => { assert.ok(true); });`,
    `it.skip(${JSON.stringify(T_SKIP)}, () => { assert.ok(true); });`,
    `it(${JSON.stringify(T_REGRESSION_RED)}, () => { assert.equal(1, 2); });`,
    `it(${JSON.stringify(T_TIMEOUT)}, { timeout: 50 }, async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });`,
    'describe("嵌套套件", () => {',
    `  it(${JSON.stringify(T_NESTED)}, () => { assert.ok(true); });`,
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "run/badimport.test.mjs", [
    'import { it } from "node:test";',
    'import { nothing } from "./does-not-exist.mjs";',
    'it("never runs", () => { void nothing; });',
    "",
  ].join("\n"));
  writeRepoFile(repo, "run/hookfail.test.mjs", [
    'import { describe, beforeEach, it } from "node:test";',
    'describe("钩子套件", () => {',
    '  beforeEach(() => { throw new Error("钩子环境缺失"); });',
    '  it("钩子依赖测试", () => {});',
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "run/empty.test.mjs", "export const NO_TESTS = true;\n");
  return repo;
}

/**
 * 起 node --test 子进程跑 TAP（预期红场景退出码非零属正常，不按退出码断言）。
 * 子进程环境剥掉外层 node:test 注入的 NODE_TEST_CONTEXT（否则子 runner 判定递归调用而跳过执行文件）。
 * @param {string} repoDir
 * @param {string[]} files
 * @returns {{ stdout: string; status: number | null }}
 */
function runNodeTest(repoDir, files) {
  const run = spawnSync("node", ["--test", "--test-reporter", "tap", ...files], { cwd: repoDir, encoding: "utf8", env: cleanSpawnEnv() });
  if (run.error !== undefined && run.error !== null) {
    throw new Error("设施错误（退出码 2）：node --test 子进程起不来（" + String(run.error.message) + "）；恢复动作：核对本机 node 可执行");
  }
  const stdout = String(run.stdout ?? "");
  if (stdout.length === 0) {
    throw new Error("设施错误（退出码 2）：node --test 无 TAP 输出（status=" + String(run.status) + "，stderr=" + String(run.stderr ?? "").slice(0, 400) + "）；恢复动作：核对该验仓内测试文件路径与 node 版本");
  }
  return { stdout, status: run.status };
}

/**
 * @returns {Record<string, string>}
 */
function cleanSpawnEnv() {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("NODE_TEST_CONTEXT")) continue;
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** @type {ReturnType<typeof parseRunnerEvents> | null} */
let casesEvents = null;

/**
 * @returns {ReturnType<typeof parseRunnerEvents>}
 */
function getCasesEvents() {
  if (casesEvents === null) {
    const run = runNodeTest(runRepoDir(), ["run/cases.test.mjs"]);
    casesEvents = parseRunnerEvents(run.stdout, { runner: "node:test" });
  }
  return casesEvents;
}

/** @type {string | null} */
let runRepo = null;

/**
 * @returns {string}
 */
function runRepoDir() {
  if (runRepo === null) runRepo = buildRunRepo();
  return runRepo;
}

/** @param {string} title */
function recordByTitle(title) {
  const record = getCasesEvents().tests.find((entry) => entry.title === title);
  if (record === undefined) throw new Error("应收集到测试记录：" + title);
  return record;
}

test("parseRunnerEvents：逐测试记录与失败形态区分（未实现 / 断言 / 超时 / 跳过 / 套件排除）", () => {
  const events = getCasesEvents();
  assert.equal(events.format, "tap");
  assert.equal(events.stats.tests, 11);
  const skeleton = recordByTitle(T_SKELETON);
  assert.equal(skeleton.pass, false);
  assert.equal(skeleton.failureCode, "TRELLIS_NOT_IMPLEMENTED");
  assert.equal(skeleton.failureKind, "notImplemented");
  assert.ok(skeleton.file !== null && skeleton.file.endsWith("run/cases.test.mjs"), "失败记录文件归属经 YAML location 恢复");
  assert.equal(recordByTitle(T_ASSERT_RED).failureCode, "ERR_ASSERTION");
  assert.equal(recordByTitle(T_ASSERT_RED).failureKind, "assertionFailure");
  assert.equal(recordByTitle(T_TIMEOUT).failureKind, "timeout");
  const skip = recordByTitle(T_SKIP);
  assert.equal(skip.skipped, true);
  assert.equal(skip.pass, false);
  assert.equal(recordByTitle(T_NESTED).pass, true, "嵌套子测试逐条收集");
  assert.equal(events.tests.some((entry) => entry.title === "嵌套套件" && entry.pass), false, "pass 的套件记录不产出逐测试条目");
});

/** @type {import("../lib/test-verdict.mjs").TestClassification[]} */
const RUN_CLASSIFICATIONS = [
  { title: T_SKELETON, category: "behavior" },
  { title: T_ASSERT_RED, category: "behavior" },
  { title: T_TIMEOUT, category: "behavior" },
  { title: T_STRUCTURE, category: "structure" },
  { title: T_BIZ, category: "expected-failure", expectedErrorCodes: ["INVALID_SCHEME"] },
  { title: T_LEAK, category: "expected-failure", expectedErrorCodes: ["INVALID_SCHEME"] },
  { title: T_UNRELATED, category: "unwrapped-regression" },
  { title: T_PLAIN, category: "regression" },
  { title: T_SKIP, category: "unwrapped-regression", skipReason: "设计期登记：I1.21 环境恢复后补跑" },
  { title: T_REGRESSION_RED, category: "unwrapped-regression" },
];

/** @param {ReturnType<typeof classifyTestRun>} verdict @param {string} title */
function verdictRow(verdict, title) {
  const row = verdict.tests.find((entry) => entry.title === title);
  if (row === undefined) throw new Error("应有判定行：" + title);
  return row;
}

test("classifyTestRun：六种结果端到端判定（预期红合格 / 提前绿违规 / 非预期红 / 假通过被拦 / 回归违规）", () => {
  const verdict = classifyTestRun(getCasesEvents(), {
    testClassifications: RUN_CLASSIFICATIONS,
    uncollectedExpected: [...RUN_CLASSIFICATIONS.map((entry) => entry.title), T_NESTED, "不存在的一条"],
  });
  const skeleton = verdictRow(verdict, T_SKELETON);
  assert.equal(skeleton.verdict, "expectedNotImplementedRed");
  assert.equal(skeleton.qualified, true);
  assert.equal(skeleton.failedNodeId, "N-node-1", "未实现节点 id 从受控 message 前缀恢复");
  assert.equal(verdictRow(verdict, T_ASSERT_RED).verdict, "unexpectedRed");
  assert.equal(verdictRow(verdict, T_TIMEOUT).verdict, "unexpectedRed");
  assert.equal(verdictRow(verdict, T_STRUCTURE).verdict, "qualifiedGreen");
  const biz = verdictRow(verdict, T_BIZ);
  assert.equal(biz.verdict, "expectedBusinessFailure");
  assert.equal(biz.qualified, true);
  const leak = verdictRow(verdict, T_LEAK);
  assert.equal(leak.verdict, "fakePassBlocked");
  assert.equal(leak.qualified, false, "未实现错误冒充业务异常被拦下");
  assert.equal(verdictRow(verdict, T_UNRELATED).verdict, "qualifiedGreen");
  assert.equal(verdictRow(verdict, T_PLAIN).verdict, "qualifiedGreen", "无前缀缺省按既有回归");
  assert.equal(verdictRow(verdict, T_SKIP).verdict, "registeredSkipOk");
  assert.equal(verdictRow(verdict, T_REGRESSION_RED).verdict, "regressionViolation");
  assert.equal(verdictRow(verdict, T_NESTED).verdict, "qualifiedGreen");
  assert.deepEqual(verdict.uncollected.map((entry) => entry.title), ["不存在的一条"]);
  assert.deepEqual(verdict.zeroCollection, []);
  assert.equal(verdict.overall.pass, false);
  assert.equal(verdict.summary.total, 11);
  assert.equal(verdict.summary.qualified, 7);
  assert.equal(verdict.summary.unqualified, 4);
  assert.equal(verdict.summary.unexpectedRedCount, 2);
});

test("classifyTestRun：导入失败与钩子失败判非预期红；套件汇总不重复计", () => {
  const dir = runRepoDir();
  const run = runNodeTest(dir, ["run/badimport.test.mjs", "run/hookfail.test.mjs"]);
  const events = parseRunnerEvents(run.stdout, { runner: "node:test" });
  const importRecord = events.tests.find((entry) => entry.fileLevelWrapper);
  if (importRecord === undefined) throw new Error("导入失败应产出文件级记录");
  assert.equal(importRecord.failureCode, "ERR_MODULE_NOT_FOUND");
  assert.equal(importRecord.failureKind, "importError");
  const hookRecord = events.tests.find((entry) => entry.title === "钩子依赖测试");
  if (hookRecord === undefined) throw new Error("钩子失败应产出子测试记录");
  assert.equal(hookRecord.failureKind, "hookFailure");
  assert.equal(events.tests.some((entry) => entry.title === "钩子套件"), false, "subtestsFailed 套件汇总不产出逐测试条目");
  const verdict = classifyTestRun(events, { uncollectedExpected: ["钩子依赖测试"] });
  const importRow = verdict.tests.find((entry) => entry.failureKind === "importError");
  if (importRow === undefined) throw new Error("导入失败应有判定行");
  assert.equal(importRow.verdict, "unexpectedRed");
  assert.ok(importRow.reason.includes("非预期红"));
  assert.equal(verdict.overall.pass, false);
});

test("classifyTestRun：零收集（期望有测试却 0 条）单独列设施/配置类", () => {
  const run = runNodeTest(runRepoDir(), ["run/empty.test.mjs"]);
  const events = parseRunnerEvents(run.stdout, { runner: "node:test" });
  const verdict = classifyTestRun(events, { uncollectedExpected: ["[行为规格] 从未写出的一条"] });
  assert.equal(verdict.zeroCollection.length, 1);
  assert.equal(verdict.zeroCollection[0].accountability, "设施/配置");
  assert.deepEqual(verdict.zeroCollection[0].files, ["run/empty.test.mjs"]);
  assert.equal(verdict.uncollected.length, 1);
  assert.equal(verdict.overall.pass, false);
  assert.equal(verdict.overall.accountability, "设施/配置");
});

test("buildDesignTestRunRecord：字段对齐规格 §0.5 A 与校验", () => {
  const events = getCasesEvents();
  const classified = classifyTestRun(events, { testClassifications: RUN_CLASSIFICATIONS });
  const record = buildDesignTestRunRecord({ commitHash: ZERO_COMMIT, candidateId: "a", caseId: "c-001", runnerEvents: events, exitCode: 1, classified });
  assert.equal(record.recordKind, "design-test-run");
  assert.equal(record.commitHash, ZERO_COMMIT);
  assert.equal(record.candidateId, "a");
  assert.equal(record.caseId, "c-001");
  assert.equal(record.runnerExitCode, 1);
  assert.ok(record.collectedTitles.includes(T_SKELETON));
  assert.equal(record.skipped, true);
  assert.deepEqual(record.failedNodeIds, ["N-node-1"]);
  assert.ok(record.failureCategories.includes("notImplemented"));
  assert.ok(record.failureCategories.includes("assertionFailure"));
  assert.ok(record.failureCategories.includes("timeout"));
  const skeletonRow = record.perTest.find((row) => row.title === T_SKELETON);
  if (skeletonRow === undefined) throw new Error("执行记录应有骨架测试行");
  assert.equal(skeletonRow.verdict, "expectedNotImplementedRed");
  assert.equal(skeletonRow.qualified, true);
  assert.equal(skeletonRow.failedNodeId, "N-node-1");
  const noVerdict = buildDesignTestRunRecord({ commitHash: ZERO_COMMIT, caseId: "c-002", runnerEvents: events, exitCode: 1 });
  assert.equal(noVerdict.candidateId, null);
  assert.ok(noVerdict.perTest.every((row) => row.verdict === null && row.qualified === null));
  assertThrowsLike(() => buildDesignTestRunRecord({ commitHash: "", caseId: "c-003", runnerEvents: events, exitCode: 1 }), (error) => error.message.includes("commitHash"));
  assertThrowsLike(() => buildDesignTestRunRecord({ commitHash: ZERO_COMMIT, caseId: "", runnerEvents: events, exitCode: 1 }), (error) => error.message.includes("caseId"));
  assertThrowsLike(() => buildDesignTestRunRecord({ commitHash: ZERO_COMMIT, caseId: "c-003", runnerEvents: events, exitCode: /** @type {any} */ ("1") }), (error) => error.message.includes("exitCode"));
});

test("parseRunnerEvents：参数与格式校验（runner 未声明 / 非 TAP 输出可操作报错）", () => {
  assertThrowsLike(() => parseRunnerEvents("TAP version 13\n", { runner: "vitest" }), (error) => error.message.includes("node:test") && error.message.includes("parseTestReport"));
  assertThrowsLike(() => parseRunnerEvents("TAP version 13\n", { runner: "mocha" }), (error) => error.message.includes("testRunners"));
  assertThrowsLike(() => parseRunnerEvents("not tap output at all", { runner: "node:test" }), (error) => error.message.includes("--test-reporter tap"));
  assertThrowsLike(() => parseRunnerEvents("", { runner: "node:test" }), (error) => error.message.includes("rawOutput"));
});
