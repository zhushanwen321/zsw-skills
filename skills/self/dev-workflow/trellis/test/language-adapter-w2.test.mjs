// W2 工作包测试：语言适配层 14 成员齐全、候选后缀正则、标记助手异常契约、
// 单选命令真实试跑、符号重命名真改文件、引用图 / 领域提取 / 结构表示可用性。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
// @ts-ignore 仓库 node-shim 的 node:fs 未声明 copyFileSync（禁改既有 shim；node:fs 实际提供）
import { copyFileSync } from "node:fs";
// @ts-ignore 仓库 node-shim 的 node:fs 未声明 symlinkSync（禁改既有 shim；node:fs 实际提供）
import { symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore 仓库 node-shim 未声明 node:module（禁改既有 shim）；createRequire 仅用于定位 typescript 包真实路径造符号链接
import { createRequire } from "node:module";
import {
  LANGUAGE_ADAPTER_MEMBERS,
  validateAdapterShape,
  registerLanguageAdapter,
  getLanguageAdapter,
  listLanguageAdapters,
  validateLanguageConfig,
} from "../lib/language-adapter.mjs";
import { jsTsAdapter } from "../lib/languages/js-ts.mjs";
import { notImplemented, NotImplementedError, isNotImplementedError, NOT_IMPLEMENTED_CODE, NOT_IMPLEMENTED_MESSAGE_PREFIX } from "../runtime/js-ts.mjs";

const skillRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 造隔离临时任务仓并返回路径（每测试独立目录，互不污染）。
 * @returns {string}
 */
function makeTmpRepo() {
  return mkdtempSync(join(tmpdir(), "w2-lang-"));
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
  return full;
}

/**
 * 以干净环境跑 node:test 单选命令并返回结构化结果：spawn 出去的 node --test 若继承宿主
 * node:test 注入的子进程上下文变量（NODE_TEST_CONTEXT），会自认 child runner 而跳过执行文件
 * （报告空），必须清除；shim 的 spawnSync options 未声明 timeout（node:child_process 实际支持）。
 * @param {string[]} args 完整命令参数（首元素为命令名）
 * @param {string} cwd 工作目录
 * @returns {{ status: number | null; stdout: string; stderr: string }}
 */
function runNodeTest(args, cwd) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const result = spawnSync(args[0], args.slice(1), /** @type {any} */ ({ cwd, encoding: "utf8", timeout: 30000, env }));
  return result;
}

/**
 * assert.throws 携带错误验证函数（shim 的 throws 未收验证函数重载，node:assert 实际支持；
 * 验证函数原样传入，断言强度不变）。
 * @param {() => unknown} fn
 * @param {(error: any) => boolean} validate
 * @param {string} [message]
 * @returns {void}
 */
function assertThrowsLike(fn, validate, message) {
  assert.throws(fn, /** @type {any} */ (validate), message);
}

/**
 * assert.rejects 携带错误验证函数（同 assertThrowsLike 的 shim 边界）。
 * @param {() => Promise<unknown>} fn
 * @param {(error: any) => boolean} validate
 * @param {string} [message]
 * @returns {Promise<void>}
 */
function assertRejectsLike(fn, validate, message) {
  return assert.rejects(fn, /** @type {any} */ (validate), message);
}

/**
 * assert.notEqual（仓库 node-shim 的 assert 未声明 notEqual，node:assert/strict 实际支持）。
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} [message]
 * @returns {void}
 */
function assertNotEqual(actual, expected, message) {
  // @ts-ignore shim 未声明 notEqual（禁改既有 shim）
  assert.notEqual(actual, expected, message);
}

/**
 * 往临时仓注入 runtime 标记助手（模拟技能包随协议注入的落法）。
 * @param {string} repoDir
 */
function injectRuntimeHelper(repoDir) {
  mkdirSync(join(repoDir, "runtime"), { recursive: true });
  copyFileSync(jsTsAdapter.runtimeHelperPath, join(repoDir, "runtime", "js-ts.mjs"));
}

test("语言适配层注册表：14 成员齐全且与契约名单逐一相等", () => {
  validateAdapterShape(jsTsAdapter);
  assert.equal(Object.keys(jsTsAdapter).length, 14, "适配器成员数必须恰为 14（规格 4.7 定数）");
  assert.deepEqual([...Object.keys(jsTsAdapter)].sort(), [...LANGUAGE_ADAPTER_MEMBERS].sort());
  assert.equal(jsTsAdapter.id, "js-ts");
});

test("语言适配层注册表：未命中给可操作错误，重复注册拒绝", () => {
  registerLanguageAdapter(jsTsAdapter);
  assert.deepEqual(listLanguageAdapters(), ["js-ts"]);
  assertThrowsLike(() => getLanguageAdapter("python"), (error) => error.message.includes("js-ts") && error.message.includes("恢复动作"));
  assertThrowsLike(() => registerLanguageAdapter(jsTsAdapter), (error) => error.message.includes("已注册"));
  assertThrowsLike(() => validateAdapterShape(/** @type {any} */ ({ id: "x" })), (error) => error.message.includes("缺少成员"));
});

test("validateLanguageConfig：单值 languageType + runner 值域", () => {
  assert.deepEqual(validateLanguageConfig({ languageType: "js-ts", testRunner: "node:test" }), { ok: true, errors: [] });
  assert.deepEqual(validateLanguageConfig({ languageType: "js-ts", testRunner: "vitest" }), { ok: true, errors: [] });
  const arrayType = validateLanguageConfig({ languageType: ["js-ts"], testRunner: "node:test" });
  assert.equal(arrayType.ok, false);
  assert.match(arrayType.errors[0], /单值字符串/);
  const badRunner = validateLanguageConfig({ languageType: "js-ts", testRunner: "jest" });
  assert.equal(badRunner.ok, false);
  assert.match(badRunner.errors[0], /node:test \/ vitest/);
  const unknownType = validateLanguageConfig({ languageType: "python", testRunner: "node:test" });
  assert.equal(unknownType.ok, false);
  assert.match(unknownType.errors[0], /未注册/);
});

test("validateLanguageConfig：repoDir 给出即核 typescript 前提（回退放行 / 禁止回退判红 / 任务仓本地解析过）", () => {
  const emptyRepo = makeTmpRepo();
  const fallback = validateLanguageConfig({ languageType: "js-ts", testRunner: "node:test" }, { repoDir: emptyRepo });
  assert.deepEqual(fallback, { ok: true, errors: [] }, "任务仓无 typescript 时技能仓回退放行（未要求本地）");
  const strict = validateLanguageConfig({ languageType: "js-ts", testRunner: "node:test" }, { repoDir: emptyRepo, requireRepoLocalTypescript: true });
  assert.equal(strict.ok, false, "禁止回退且任务仓本地无 typescript 必须判红");
  assert.ok(strict.errors.some((entry) => entry.includes("requireRepoLocalTypescript") && entry.includes("恢复动作")), "错误带可操作恢复动作：" + strict.errors.join("；"));
  const localRepo = makeTmpRepo();
  mkdirSync(join(localRepo, "node_modules"), { recursive: true });
  symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve("typescript"))), join(localRepo, "node_modules", "typescript"), "dir");
  const local = validateLanguageConfig({ languageType: "js-ts", testRunner: "node:test" }, { repoDir: localRepo, requireRepoLocalTypescript: true });
  assert.deepEqual(local, { ok: true, errors: [] }, "任务仓本地可解析 typescript 且 bin/tsc 在场 → 禁止回退也过");
});

test("候选后缀识别：__a 正例（源文件与测试文件）", () => {
  const source = jsTsAdapter.candidateSuffixPattern.parseFileName("src/scan__a.mjs", ["a", "b"]);
  assert.deepEqual({ kind: source.kind, candidateId: source.candidateId, registered: source.registered }, { kind: "source", candidateId: "a", registered: true });
  const testFile = jsTsAdapter.candidateSuffixPattern.parseFileName("src/scan__a.test.ts", ["a", "b"]);
  assert.deepEqual({ kind: testFile.kind, candidateId: testFile.candidateId, marker: testFile.marker, base: testFile.base }, { kind: "test", candidateId: "a", marker: "test", base: "scan" });
  const specFile = jsTsAdapter.candidateSuffixPattern.parseFileName("classify__b.spec.mjs", ["a", "b"]);
  assert.deepEqual({ kind: specFile.kind, candidateId: specFile.candidateId, marker: specFile.marker }, { kind: "test", candidateId: "b", marker: "spec" });
});

test("候选后缀识别：.test 前位置（后缀不在段前的写法不算候选测试文件）", () => {
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("scan.test.ts", ["a"]).kind, null, "无候选后缀的普通测试文件");
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("scan__a.ts", ["a"]).kind, "source", "无 .test 段的带后缀文件是源文件不是测试文件");
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("scan__a.test.ts", ["a"]).base, "scan");
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("scan.test__a.ts", ["a"]).kind, null, ".test 在候选段之前不满足命名规则（候选段必须紧邻扩展名）");
});

test("候选后缀识别：__esModule 负例与 id ∉ 登记集", () => {
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("foo__esModule.js", ["a"]).kind, null, "大写 id（esModule）不匹配全小写正则，基线文件不误判为候选");
  assert.equal(jsTsAdapter.candidateSuffixPattern.parseFileName("foo__a.mjs", ["b"]).registered, false, "id 在文件里但不在登记集 C：保留 candidateId、标 registered=false（路径冲突核用）");
  assert.equal(jsTsAdapter.candidateSuffixPattern.matchesIdentifier("classifyLinkTarget__a", ["a"]), true);
  assert.equal(jsTsAdapter.candidateSuffixPattern.matchesIdentifier("__esModule", ["a"]), false);
  assert.equal(jsTsAdapter.candidateSuffixPattern.matchesIdentifier("f__A", ["a"]), false, "大写 id 拒收");
  assert.equal(jsTsAdapter.candidateSuffixPattern.matchesIdentifier("f__a", ["b"]), false, "id 不在登记集拒收");
  assert.equal(jsTsAdapter.candidateSuffixPattern.candidateId.test("alt1"), true);
  assert.equal(jsTsAdapter.candidateSuffixPattern.candidateId.test("A"), false, "候选 id 必须全小写（大小写不敏感文件系统防冲突）");
  assert.equal(jsTsAdapter.candidateSuffixPattern.candidateId.test("9x"), false, "候选 id 以字母开头");
  assert.equal(jsTsAdapter.candidateSuffixPattern.candidateId.test("abcdefghijklmnopq"), false, "候选 id 长度上限 16");
});

test("标记助手：异常带固定 code、name 与 nodeId 属性", () => {
  const error = notImplemented("N1");
  assert.ok(error instanceof NotImplementedError);
  assert.ok(error instanceof Error);
  assert.equal(error.code, "TRELLIS_NOT_IMPLEMENTED");
  assert.equal(error.name, "TRELLIS_NOT_IMPLEMENTED");
  assert.equal(error.nodeId, "N1");
  assert.equal(NOT_IMPLEMENTED_CODE, "TRELLIS_NOT_IMPLEMENTED");
  assert.equal(NOT_IMPLEMENTED_MESSAGE_PREFIX, "not implemented: ");
  assert.match(error.message, /^not implemented: N1$/);
});

test("标记助手：notImplemented 返回实例不自行抛出；空 nodeId 参数错误", () => {
  const returned = notImplemented("N2");
  assert.equal(returned.nodeId, "N2");
  assertThrowsLike(() => notImplemented(""), (error) => error.message.includes("参数错误") && error.message.includes("恢复动作"));
  assertThrowsLike(() => notImplemented(/** @type {any} */ (null)), (error) => error.message.includes("参数错误"));
  assert.equal(isNotImplementedError(new Error("x")), false);
  assert.equal(isNotImplementedError(notImplemented("N3")), true);
  assert.equal(isNotImplementedError(null), false);
});

test("标记语句识别：matchesStatement 命中标记 throw、不命中业务 throw", () => {
  assert.equal(jsTsAdapter.notImplementedPattern.matchesStatement('throw notImplemented("N2");'), true);
  assert.equal(jsTsAdapter.notImplementedPattern.matchesStatement("throw notImplemented('N2');"), true);
  assert.equal(jsTsAdapter.notImplementedPattern.matchesStatement('throw new Error("业务错误");'), false);
  assert.equal(jsTsAdapter.notImplementedPattern.code, "TRELLIS_NOT_IMPLEMENTED");
  assert.equal(jsTsAdapter.notImplementedPattern.callName, "notImplemented");
});

test("注释扫描器：复用 markers 扫描器，排除纯类型标签与机器标记", async () => {
  const sourceText = [
    "// 普通解释性注释应被提取",
    "/** @param {string} x */",
    "// trellis-case:1e1d6a53-e01b-4d86-89de-9ba298d80d86 记录链接",
    "export const value = 1;",
  ].join("\n");
  const found = await jsTsAdapter.commentSyntax.scanExplanatory(sourceText);
  assert.equal(found.length, 1, "纯类型标签 JSDoc 与 caseId 机器标记必须被白名单排除（规格 3.2 三类白名单）");
  assert.match(found[0], /普通解释性注释/);
  assert.equal(jsTsAdapter.commentSyntax.line, "//");
  assert.deepEqual(jsTsAdapter.commentSyntax.block, { open: "/*", close: "*/" });
});

test("typecheckCommand：tsconfig 模式与裸文件 checkJs 模式", () => {
  const repoDir = makeTmpRepo();
  mkdirSync(join(repoDir, "node_modules"), { recursive: true });
  symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve("typescript"))), join(repoDir, "node_modules", "typescript"), "dir");
  writeRepoFile(repoDir, "tsconfig.json", '{"compilerOptions":{"allowJs":true,"checkJs":true,"noEmit":true}}');
  const withTsconfig = jsTsAdapter.typecheckCommand({ repoDir, tsconfigPath: "tsconfig.json" });
  assert.equal(withTsconfig.command, "node");
  assert.ok(isAbsolute(withTsconfig.args[0]) && withTsconfig.args[0].endsWith(join("bin", "tsc")), "tsc 入口落在 typescript 包内（Node 对目录符号链接解析到真实路径，属默认行为）");
  assert.deepEqual(withTsconfig.args.slice(1, 3), ["-p", "tsconfig.json"]);
  assert.equal(withTsconfig.usesTsconfig, true);
  assert.equal(withTsconfig.checkJs, false, "tsconfig 模式命令不显式带 --checkJs，由 tsconfig 承担");
  const bare = jsTsAdapter.typecheckCommand({ repoDir, filePaths: ["src/a.mjs"] });
  assert.equal(bare.checkJs, true, "裸文件模式显式 --checkJs");
  assert.equal(bare.usesTsconfig, false);
  assert.ok(bare.args.includes("--allowJs") && bare.args.includes("--checkJs"));
  assert.ok(bare.args.includes("src/a.mjs"));
  assertThrowsLike(() => jsTsAdapter.typecheckCommand({ repoDir }), (error) => error.message.includes("filePaths"));
});

test("testSelectCommand + parseTestReport：单选命令真实试跑，行为规格红（notImplemented + nodeId）、结构规格绿", () => {
  const repoDir = makeTmpRepo();
  injectRuntimeHelper(repoDir);
  writeRepoFile(repoDir, "sample.mjs", 'import { notImplemented } from "./runtime/js-ts.mjs";\nexport function classify(href) {\n  throw notImplemented("N-42");\n}\nexport function shape() {\n  return { kind: "external" };\n}\n');
  const testFile = writeRepoFile(repoDir, "sample.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { classify, shape } from "./sample.mjs";',
    'test("[行为规格] http 外链归类", () => {',
    '  assert.equal(classify("https://a.dev"), "external");',
    "});",
    'test("[结构规格] 形状常量", () => {',
    '  assert.deepEqual(shape(), { kind: "external" });',
    "});",
  ].join("\n"));
  const select = jsTsAdapter.testSelectCommand({ runner: "node:test", file: testFile, testTitle: "[行为规格] http 外链归类" });
  assert.equal(select.command, "node");
  assert.ok(select.args.includes("--test-name-pattern"));
  const run = runNodeTest(select.args, repoDir);
  const report = jsTsAdapter.parseTestReport({ runner: "node:test", stdout: run.stdout, stderr: run.stderr, exitCode: run.status });
  assert.equal(report.tests.length, 1, "标题单选：匹配的执行并进报告，不匹配的不进报告（node:test pattern 语义）");
  assert.equal(report.collected, 1);
  const behavior = report.tests[0];
  assert.equal(behavior.pass, false);
  assert.equal(behavior.failureCategory, "notImplemented");
  assert.equal(behavior.nodeId, "N-42", "nodeId 经受控 message 前缀从 TAP 恢复");
});

test("testSelectCommand + parseTestReport：候选片段单选与全文件收集、跳过识别", () => {
  const repoDir = makeTmpRepo();
  injectRuntimeHelper(repoDir);
  writeRepoFile(repoDir, "lib.mjs", 'export function ready() { return 1; }\n');
  writeRepoFile(repoDir, "lib.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { ready } from "./lib.mjs";',
    'test("[行为规格][@c:a] 新行为", () => {',
    '  assert.equal(ready(), 1);',
    "});",
    'test("[结构规格] 既有形状", () => {',
    '  assert.ok(true);',
    "});",
    'test("[既有回归] 跳过样例", { skip: true }, () => {});',
  ].join("\n"));
  const candidateSelect = jsTsAdapter.testSelectCommand({ runner: "node:test", file: join(repoDir, "lib.test.mjs"), candidateId: "a" });
  assert.ok(candidateSelect.args[candidateSelect.args.indexOf("--test-name-pattern") + 1].includes("@c:"), "候选单选按 [@c:<id>] 机器片段过滤");
  const candidateRun = runNodeTest(candidateSelect.args, repoDir);
  const candidateReport = jsTsAdapter.parseTestReport({ runner: "node:test", stdout: candidateRun.stdout, stderr: candidateRun.stderr, exitCode: candidateRun.status });
  const executed = candidateReport.tests.filter((entry) => !entry.skipped);
  assert.equal(executed.length, 1, "候选片段单选：报告只含匹配候选片段的测试");
  assert.equal(executed[0].title.includes("新行为"), true);
  const fileSelect = jsTsAdapter.testSelectCommand({ runner: "node:test", file: join(repoDir, "lib.test.mjs") });
  const fileRun = runNodeTest(fileSelect.args, repoDir);
  const fileReport = jsTsAdapter.parseTestReport({ runner: "node:test", stdout: fileRun.stdout, stderr: fileRun.stderr, exitCode: fileRun.status });
  assert.equal(fileReport.tests.length, 3, "不带 pattern 单选整文件");
  const skipped = /** @type {any} */ (fileReport.tests.find((entry) => entry.title.includes("跳过样例")));
  assert.deepEqual({ pass: skipped.pass, skipped: skipped.skipped }, { pass: true, skipped: true });
  assert.equal(fileReport.tests.filter((entry) => entry.pass && !entry.skipped).length, 2);
});

test("testSelectCommand / parseTestReport：未声明 runner 给可操作错误", () => {
  assertThrowsLike(() => jsTsAdapter.testSelectCommand({ runner: "jest", file: "x.test.js", testTitle: "t" }), (error) => error.message.includes("未在 js-ts 适配层 testRunners 声明") && error.message.includes("恢复动作"));
  assertThrowsLike(() => jsTsAdapter.parseTestReport({ runner: "mocha", stdout: "", stderr: "", exitCode: 1 }), (error) => error.message.includes("未在 js-ts 适配层 testRunners 声明"));
});

test("parseTestReport：TAP 失败类别映射（断言失败 / 执行错误）与 vitest json 通道", () => {
  const tapText = [
    "TAP version 13",
    "not ok 1 - assert case",
    "  ---",
    "  code: 'ERR_ASSERTION'",
    "  name: 'AssertionError'",
    "  ...",
    "not ok 2 - boom case",
    "  ---",
    "  code: 'ERR_TEST_FAILURE'",
    "  failureType: 'testCodeFailure'",
    "  ...",
    "1..2",
    "# tests 2",
    "# fail 2",
    "# skipped 0",
  ].join("\n");
  const report = jsTsAdapter.parseTestReport({ runner: "node:test", stdout: tapText, stderr: "", exitCode: 1 });
  assert.deepEqual(report.tests.map((entry) => entry.failureCategory), ["assertionFailure", "executionError"]);
  assert.equal(report.collected, 2);
  const vitestJson = JSON.stringify({
    testResults: [{
      assertionResults: [
        { fullName: "[行为规格] a", status: "passed", failureMessages: [] },
        { fullName: "[行为规格] b", status: "failed", failureMessages: ["Error: not implemented: N-7\n    at x"] },
        { fullName: "[行为规格] c", status: "skipped", failureMessages: [] },
      ],
    }],
  });
  const vitestReport = jsTsAdapter.parseTestReport({ runner: "vitest", stdout: vitestJson, stderr: "", exitCode: 1 });
  assert.equal(vitestReport.tests[1].failureCategory, "notImplemented");
  assert.equal(vitestReport.tests[1].nodeId, "N-7");
  assert.equal(vitestReport.tests[2].skipped, true);
});

test("renameSymbol：.mjs 声明与跨文件 import 引用一起改名", async () => {
  const repoDir = makeTmpRepo();
  writeRepoFile(repoDir, "foo.mjs", "export function foo__a() {\n  return 1;\n}\n");
  writeRepoFile(repoDir, "bar.mjs", 'import { foo__a } from "./foo.mjs";\nexport const total = foo__a() + foo__a();\n');
  const result = await jsTsAdapter.renameSymbol({ repoDir, filePath: "foo.mjs", symbolName: "foo__a", newName: "foo" });
  assert.equal(result.replacements, 4, "声明 1 处 + import 子句 1 处 + 调用 2 处");
  assert.equal(result.changedFiles.length, 2);
  assert.match(readFileSync(join(repoDir, "foo.mjs"), "utf8"), /export function foo\(\)/);
  assert.equal(readFileSync(join(repoDir, "foo.mjs"), "utf8").includes("foo__a"), false);
  const barAfter = readFileSync(join(repoDir, "bar.mjs"), "utf8");
  assert.match(barAfter, /import \{ foo \} from "\.\/foo\.mjs";/);
  assert.equal(barAfter.includes("foo__a"), false);
});

test("renameSymbol：.ts 样例改名生效；声明不存在给可操作错误", async () => {
  const repoDir = makeTmpRepo();
  writeRepoFile(repoDir, "types.ts", "export interface Payload {\n  size: number;\n}\nexport function build__a(size: number): Payload {\n  return { size };\n}\n");
  writeRepoFile(repoDir, "main.ts", 'import { build__a } from "./types.js";\nexport const payload = build__a(3);\n');
  const result = await jsTsAdapter.renameSymbol({ repoDir, filePath: "types.ts", symbolName: "build__a", newName: "build" });
  assert.match(readFileSync(join(repoDir, "types.ts"), "utf8"), /export function build\(size: number\): Payload/);
  assert.match(readFileSync(join(repoDir, "main.ts"), "utf8"), /import \{ build \} from "\.\/types\.js";/);
  await assertRejectsLike(
    () => jsTsAdapter.renameSymbol({ repoDir, filePath: "types.ts", symbolName: "missing__z", newName: "x" }),
    (error) => error.message.includes("找不到符号") && error.message.includes("恢复动作"),
  );
});

test("referenceGraph：静态 import / 动态 import / 裸包名边形态", async () => {
  const repoDir = makeTmpRepo();
  writeRepoFile(repoDir, "index.mjs", [
    'import { scanFile } from "./lib/scan.mjs";',
    'import def, { named as alias } from "./lib/other.mjs";',
    'import path from "node:path";',
    'const lazy = () => import("./lib/lazy.mjs");',
    "export { scanFile as scan };",
  ].join("\n"));
  writeRepoFile(repoDir, "lib/scan.mjs", "export function scanFile() { return 1; }\n");
  writeRepoFile(repoDir, "lib/other.mjs", "export default 1;\nexport const named = 2;\n");
  writeRepoFile(repoDir, "lib/lazy.mjs", "export const lazyValue = 1;\n");
  const graph = await jsTsAdapter.referenceGraph(repoDir);
  assert.equal(graph.files.length, 4);
  const staticEdge = /** @type {any} */ (graph.edges.find((edge) => edge.specifiers.includes("scanFile")));
  assert.deepEqual({ from: staticEdge.from, to: staticEdge.to, kind: staticEdge.kind }, { from: "index.mjs", to: "lib/scan.mjs", kind: "static-import" });
  const aliasEdge = /** @type {any} */ (graph.edges.find((edge) => edge.kind === "static-import" && edge.specifiers.includes("default:def")));
  assert.deepEqual(aliasEdge.specifiers, ["default:def", "named"], "默认与具名导入都进 specifiers（别名取原始名）");
  const lazyEdge = /** @type {any} */ (graph.edges.find((edge) => edge.kind === "dynamic-import"));
  assert.equal(lazyEdge.to, "lib/lazy.mjs", "字面量动态 import 建边");
  const packageEdge = /** @type {any} */ (graph.edges.find((edge) => edge.kind === "static-import" && edge.specifiers.includes("default:path")));
  assert.equal(packageEdge.to, null, "裸包名不建仓内边（to 未解析）");
});

test("extractDomainModel：CONTEXTS + defineStateMachine 同文件常量内联 + 实体关联 + 候选过滤", async () => {
  const repoDir = makeTmpRepo();
  writeRepoFile(repoDir, "domain.ts", [
    "export const CONTEXTS = [",
    '  { name: "ordering", kind: "core", memberEntities: ["Order", "Customer"] },',
    "];",
    'export const ORDER_STATES = ["draft", "placed"] as const;',
    "export const ORDER_MACHINE = defineStateMachine({",
    '  id: "order",',
    '  ownerEntity: "Order",',
    '  stateField: "status",',
    "  states: ORDER_STATES,",
    '  initialState: "draft",',
    "  transitions: [{ from: \"draft\", to: \"placed\", event: \"PLACE\" }],",
    "});",
    "export interface Order {",
    "  status: string;",
    "  customer: Customer;",
    "}",
    "export interface Customer {",
    "  name: string;",
    "}",
  ].join("\n"));
  writeRepoFile(repoDir, "scan__b.mjs", 'export const CONTEXTS = [{ name: "extra", kind: "supporting", memberEntities: ["Ghost"] }];\n');
  const model = await jsTsAdapter.extractDomainModel(repoDir, null);
  assert.deepEqual(model.contexts[0], { name: "ordering", kind: "core", memberEntities: ["Order", "Customer"] });
  assert.equal(model.contexts.length, 2, "suffixFilter=null 不过滤：候选后缀文件 scan__b 的 CONTEXTS 也纳入");
  assert.deepEqual(model.diagnostics, model.diagnostics.filter((message) => message.includes("Ghost")), "Ghost 是 scan__b 声明但无实体的成员，恰产出一条可操作诊断");
  const machine = /** @type {any} */ (model.stateMachines[0]);
  assert.deepEqual({ id: machine.id, ownerEntity: machine.ownerEntity, stateField: machine.stateField, states: machine.states, initialState: machine.initialState }, {
    id: "order",
    ownerEntity: "Order",
    stateField: "status",
    states: ["draft", "placed"],
    initialState: "draft",
  });
  const order = /** @type {any} */ (model.entities.find((/** @type {any} */ entity) => entity.name === "Order"));
  assert.equal(order.sourceModule, "domain.ts");
  assert.deepEqual(order.fields.find((/** @type {any} */ field) => field.name === "customer"), { name: "customer", type: "Customer", optional: false });
  assert.ok(model.relations.some((/** @type {any} */ relation) => relation.from === "Order" && relation.to === "Customer" && relation.viaField === "customer"));
  const filtered = await jsTsAdapter.extractDomainModel(repoDir, ["a"]);
  assert.equal(filtered.contexts.length, 1, "无后缀 domain.ts 恒纳入；scan__b（id ∉ suffixFilter）被排除，不进模型");
  assert.equal(filtered.contexts.some((/** @type {any} */ context) => context.name === "extra"), false);
});

test("extractDomainModel：非字面量参数与缺声明给可操作诊断，不推测", async () => {
  const repoDir = makeTmpRepo();
  writeRepoFile(repoDir, "bad.ts", [
    'import { buildStates } from "./remote.mjs";',
    "export const MACHINE = defineStateMachine({",
    "  id: \"x\",",
    "  ownerEntity: \"Ghost\",",
    "  stateField: \"s\",",
    "  states: buildStates(),",
    '  initialState: "a",',
    "});",
  ].join("\n"));
  writeRepoFile(repoDir, "remote.mjs", "export function buildStates() { return []; }\n");
  const model = await jsTsAdapter.extractDomainModel(repoDir, null);
  assert.equal(model.stateMachines.length, 1);
  assert.ok(model.diagnostics.some((message) => message.includes("bad.ts") && message.includes("buildStates") && message.includes("不执行模块")), "跨文件函数调用静态求值不到，报文件与符号：" + model.diagnostics.join("；"));
  assert.ok(model.diagnostics.some((message) => message.includes("实体声明未找到") && message.includes("Ghost")));
});

test("buildStructureRep：函数体去体、字面量保留、语义诊断、哈希确定性", async () => {
  const repoDir = makeTmpRepo();
  const fileA = writeRepoFile(repoDir, "a.mjs", 'export function done() { return 1; }\nexport const STAGES = ["plan", "build"];\nexport interface Plan { name: string }\n');
  const fileB = writeRepoFile(repoDir, "b.mjs", 'import { done } from "./a.mjs";\nimport { notThere } from "./a.mjs";\nexport const value = done();\n');
  const first = await jsTsAdapter.buildStructureRep(repoDir, ["a.mjs", "b.mjs"]);
  assert.equal(first.algorithmVersion, 1);
  assert.ok(first.diagnostics.length > 0, "b.mjs 引用 a.mjs 不存在的导出 = 语义诊断（判红依据交调用方）");
  assert.ok(first.diagnostics.some((entry) => entry.message.includes("notThere")));
  const functionEntry = /** @type {any} */ (first.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "function"));
  const literalEntry = /** @type {any} */ (first.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "literal"));
  const typeEntry = /** @type {any} */ (first.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "type"));
  assert.ok(functionEntry && literalEntry && typeEntry);
  assert.equal(/** @type {any} */ (first.entries.find((entry) => entry.filePath === "b.mjs")).kind, "import");
  writeFileSync(fileA, 'export function done() { return 999; }\nexport const STAGES = ["plan", "build"];\nexport interface Plan { name: string }\n');
  const bodyChanged = await jsTsAdapter.buildStructureRep(repoDir, ["a.mjs", "b.mjs"]);
  const functionAfter = /** @type {any} */ (bodyChanged.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "function"));
  assert.equal(functionAfter.hash, functionEntry.hash, "签名不变只改体：去体后哈希不变（体不进结构对比）");
  assert.equal(/** @type {any} */ (bodyChanged.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "literal")).hash, literalEntry.hash);
  assert.equal(/** @type {any} */ (bodyChanged.entries.find((entry) => entry.filePath === "a.mjs" && entry.kind === "type")).hash, typeEntry.hash);
  assert.equal(bodyChanged.rootHash, first.rootHash, "只改函数体不动结构对比范围：rootHash 不变");
  writeFileSync(fileA, 'export function done(other) { return 1; }\nexport const STAGES = ["plan", "build"];\nexport interface Plan { name: string }\n');
  void fileB;
  const signatureChanged = await jsTsAdapter.buildStructureRep(repoDir, ["a.mjs", "b.mjs"]);
  assertNotEqual(signatureChanged.rootHash, first.rootHash, "签名变化进结构对比范围：rootHash 变");
  writeFileSync(fileA, 'export function done() { return 1; }\nexport const STAGES = ["plan", "review", "build"];\nexport interface Plan { name: string }\n');
  const literalChanged = await jsTsAdapter.buildStructureRep(repoDir, ["a.mjs", "b.mjs"]);
  assertNotEqual(literalChanged.rootHash, first.rootHash, "表常量值变化进结构对比范围（字面量是设计）");
  await assertRejectsLike(() => jsTsAdapter.buildStructureRep(repoDir, ["missing.mjs"]), (error) => error.message.includes("fileSet"));
});
