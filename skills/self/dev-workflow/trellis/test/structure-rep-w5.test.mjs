// 0.16「代码即设计」W5 合同测试：结构表示分类型规范化 + 候选/骨架指纹 + 基线快照读写。
// 规格依据 code-as-design-integration.md §3.5（规范化算法）、0.5 B（分类型保留/丢弃表）、
// §4.3（skeletonTreeHash / frozenSkeletonHash）、§3.4.3（候选声明切片 P1-07 合同：同文件只改候选 B，候选 A 指纹不变）。
// 参照 test/fix-w1a.test.mjs 风格：直调 lib 导出、临时目录、临时目录内 git init/commit（仓库根不动）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  ALGORITHM_VERSION,
  BODY_PLACEHOLDER,
  blobHashAtCommit,
  buildStructureRep,
  computeCandidateSliceHash,
  frozenSkeletonHash,
  skeletonTreeHash,
  structureHash,
} from "../lib/structure-rep.mjs";
import { readDesignBaseline, verifyBaselineReplay, writeDesignBaseline } from "../lib/design-baseline.mjs";
import { resolveTypescript } from "../lib/languages/js-ts.mjs";

/** @typedef {import("../lib/structure-rep.mjs").TsApi} TsApi */

const { ts } = resolveTypescript(process.cwd());
const TS = /** @type {TsApi} */ (ts);
const PARSER_OPTIONS = { ts, version: typeof TS.version === "string" ? TS.version : "" };

/** node-shim 的 assert 面无 notEqual，集中收窄一次 */
const notEqual = /** @type {{ notEqual: (actual: unknown, expected: unknown, message?: string) => void }} */ (/** @type {unknown} */ (assert)).notEqual;

/** @returns {string} */
function tmpDir() {
  return mkdtempSync(join(tmpdir(), "trellis-w5-"));
}

/**
 * @param {string} sourceText
 * @param {string} fileName
 * @returns {string} 结构哈希（规范化 JSON 的 sha256）
 */
function hashOf(sourceText, fileName) {
  return structureHash(buildStructureRep(sourceText, fileName, PARSER_OPTIONS)).hash;
}

/**
 * @param {string} sourceText
 * @param {string} fileName
 * @returns {import("../lib/structure-rep.mjs").StructureRep}
 */
function repOf(sourceText, fileName) {
  return buildStructureRep(sourceText, fileName, PARSER_OPTIONS);
}

test("合同 1：产品函数体改动不改结构哈希（体 → 固定占位；签名改动仍可检出）", () => {
  const v1 = `export function add(a: number, b: number): number {
  const s = a + b;
  return s * 2;
}
`;
  const v2 = `export function add(a: number, b: number): number {
  return a + b;
}
`;
  notEqual(v1, v2, "两组源码体内容确实不同");
  assert.equal(hashOf(v1, "src/math.ts"), hashOf(v2, "src/math.ts"), "函数体内容不进对比面");
  const rep = repOf(v1, "src/math.ts");
  assert.equal(rep.algorithmVersion, ALGORITHM_VERSION);
  const addEntry = rep.entries.find((entry) => entry.nodePath === "add");
  const body = /** @type {{ body: { kind: string, marker: string } }} */ (addEntry?.rep).body;
  assert.equal(body.kind, "placeholder");
  assert.equal(body.marker, BODY_PLACEHOLDER, "体替换为固定占位标记");
  // 体丢弃 ≠ 签名丢弃：返回类型变化必须改哈希
  const v3 = v2.replace("): number", "): string");
  notEqual(hashOf(v2, "src/math.ts"), hashOf(v3, "src/math.ts"), "签名变化可检出");
  // 行号位移与前置注释不影响（nodePath 用声明名，不用行号）
  const shifted = "// 前置注释\n\n" + v1;
  assert.equal(hashOf(v1, "src/math.ts"), hashOf(shifted, "src/math.ts"), "位置信息不进对比面");
  // 注释剥离：JSDoc 散文改动不改哈希，类型标签改动改哈希
  const withJsdoc = `/** 散文说明 A
 * @param a 加数
 * @returns {number} 和
 */
${v1}`;
  const withJsdoc2 = `/** 散文说明 B（完全不同的散文）
 * @param a 加数
 * @returns {number} 和
 */
${v1}`;
  assert.equal(hashOf(withJsdoc, "src/math.ts"), hashOf(withJsdoc2, "src/math.ts"), "JSDoc 散文不保留");
  const typeChanged = withJsdoc.replace("@returns {number}", "@returns {string}");
  notEqual(hashOf(withJsdoc, "src/math.ts"), hashOf(typeChanged, "src/math.ts"), "JSDoc 类型标签保留");
});

test("合同 2：测试断言期望值改动改结构哈希（断言子树逐字保留；空白与引号规范化）", () => {
  /** @param {string} expected @returns {string} */
  const make = (expected) => `import { test } from "node:test";
import assert from "node:assert/strict";
test("外链归为 external", () => {
  const r = classify("http://x");
  assert.equal(r, "${expected}");
});
`;
  notEqual(hashOf(make("external"), "src/l.test.ts"), hashOf(make("internal"), "src/l.test.ts"), "期望值字面量进对比面");
  const rep = repOf(make("external"), "src/l.test.ts");
  const testCall = rep.entries.find((entry) => entry.kind === "test-call");
  const callRep = /** @type {{ title: string, fn: string, body: Array<Record<string, unknown>> }} */ (testCall?.rep);
  assert.equal(callRep.title, "外链归为 external", "测试标题（含 caseId 段载体）保留");
  assert.equal(callRep.fn, "test");
  const assertCall = /** @type {{ f: { k: string, o: { n: string }, p: string }, a: Array<{ v?: string }> }} */ (
    callRep.body.find((stmt) => stmt.k === "call")
  );
  assert.equal(assertCall.f.p, "equal", "断言 callee 结构保留");
  assert.equal(assertCall.f.o.n, "assert");
  assert.equal(assertCall.a[1].v, "external", "期望值逐字保留");
  // 断言格式化空白与引号差异规范化不改哈希
  const reformatted = make("external").replace('assert.equal(r, "external")', "assert.equal( r, 'external' );");
  assert.equal(hashOf(make("external"), "src/l.test.ts"), hashOf(reformatted, "src/l.test.ts"), "规范化只去空白 / 分号 / 引号差异");
  // 测试钩子保留调用序列
  const withHook = `import { test, beforeEach } from "node:test";
beforeEach(() => { reset(); });
test("x", () => {});
`;
  const hookRep = repOf(withHook, "src/h.test.ts");
  assert.ok(hookRep.entries.some((entry) => entry.kind === "test-hook"), "beforeEach 钩子保留");
});

test("合同 3：流程调用顺序改动改哈希（FLOW_FNS 声明 → 有序调用序列 + 控制结构骨架）", () => {
  /** @param {boolean} buildFirst @returns {string} */
  const make = (buildFirst) => `import { notImplemented } from "../../runtime/js-ts.mjs";
export const FLOW_FNS = ["buildDocFlow"];
export function buildDocFlow(doc: Doc): Doc {
  ${buildFirst ? "const a = build(scan(doc));" : "const a = scan(doc); build(a);"}
  if (a.length > 0) {
    throw notImplemented("N1");
  }
  return a;
}
`;
  const rep = repOf(make(false), "src/flow.ts");
  const flowEntry = rep.entries.find((entry) => entry.nodePath === "buildDocFlow");
  const body = /** @type {{ body: { kind: string, callGraph: string[] } }} */ (flowEntry?.rep).body;
  assert.equal(body.kind, "flow", "FLOW_FNS 名单内函数按流程骨架提取");
  assert.deepEqual(body.callGraph, ["scan", "build", "if(a.length>0)", "}"], "有序调用序列；notImplemented 入口占位不入序列；控制结构带进出标记");
  // 调用顺序互换 → 哈希变化
  notEqual(hashOf(make(false), "src/flow.ts"), hashOf(make(true), "src/flow.ts"), "调用顺序是设计面");
  // 流程函数名单本身变化 → 哈希变化
  const renamed = make(false).replace('FLOW_FNS = ["buildDocFlow"]', 'FLOW_FNS = ["otherFlow"]');
  notEqual(hashOf(make(false), "src/flow.ts"), hashOf(renamed, "src/flow.ts"));
  // 非名单产品函数不受流程提取影响
  const productOnly = `export function f(x: number): number { return g(x); }\n`;
  const productRep = repOf(productOnly, "src/p.ts");
  const body2 = /** @type {{ body: { kind: string } }} */ (productRep.entries[0]?.rep).body;
  assert.equal(body2.kind, "placeholder", "非流程函数保持占位体");
});

test("合同 4：表/schema 字面值改动改哈希（对象键排序规范化、数组保序、CASE_META 与 JSON schema）", () => {
  /** @param {string} slow @returns {string} */
  const table = (slow) => `export const RATE_TABLE = { fast: 1, slow: ${slow} } as const;\n`;
  notEqual(hashOf(table("2"), "src/rate.ts"), hashOf(table("3"), "src/rate.ts"), "表字面值变化可检出");
  const swapped = `export const RATE_TABLE = { slow: 2, fast: 1 } as const;\n`;
  assert.equal(hashOf(table("2"), "src/rate.ts"), hashOf(swapped, "src/rate.ts"), "对象字面量键排序规范化（键序不影响哈希）");
  // 数组保序：顺序对 states / 转移表有意义
  const states1 = `export const STATES = ["a", "b"] as const;\n`;
  const states2 = `export const STATES = ["b", "a"] as const;\n`;
  notEqual(hashOf(states1, "src/states.ts"), hashOf(states2, "src/states.ts"), "数组顺序变化可检出");
  // CASE_META 字面值结构
  const meta1 = `export const CASE_META = { "u-1": { scope: "节点内", requirementIds: ["R1"] } };\n`;
  const meta2 = `export const CASE_META = { "u-1": { scope: "跨节点", requirementIds: ["R1"] } };\n`;
  notEqual(hashOf(meta1, "src/meta.ts"), hashOf(meta2, "src/meta.ts"), "CASE_META 值变化可检出");
  // JSON schema 文件：递归键排序（$schema 等字段保留），值变化可检出
  const schema1 = `{ "type": "object", "$schema": "https://json-schema.org/draft/2020-12/schema", "properties": { "a": { "type": "string" } } }`;
  const reordered = `{ "$schema": "https://json-schema.org/draft/2020-12/schema", "properties": { "a": { "type": "string" } }, "type": "object" }`;
  assert.equal(hashOf(schema1, "schema/x.schema.json"), hashOf(reordered, "schema/x.schema.json"), "JSON 键排序规范化");
  const valueChanged = schema1.replace('"type": "string"', '"type": "null"');
  notEqual(hashOf(schema1, "schema/x.schema.json"), hashOf(valueChanged, "schema/x.schema.json"), "schema 字面值变化可检出");
});

test("合同 5：同文件改候选 B 声明，候选 A 的切片哈希与骨架指纹不变（P1-07）", () => {
  /** @param {string} bReturn @returns {string} */
  const shared = (bReturn) => `import { helper } from "./helper.mjs";
export function classify__a(h: string): string { return h.trim(); }
export function classify__b(h: string): ${bReturn} { return helper(h); }
`;
  const sliceA1 = computeCandidateSliceHash(shared("string"), "a", PARSER_OPTIONS);
  const sliceA2 = computeCandidateSliceHash(shared("number"), "a", PARSER_OPTIONS);
  assert.equal(sliceA1.algorithmVersion, ALGORITHM_VERSION);
  assert.equal(sliceA1.candidateId, "a");
  assert.equal(sliceA1.hash, sliceA2.hash, "候选 B 签名改动不影响候选 A 切片哈希");
  notEqual(computeCandidateSliceHash(shared("string"), "b", PARSER_OPTIONS).hash, computeCandidateSliceHash(shared("number"), "b", PARSER_OPTIONS).hash, "候选 B 自己的切片可检出");
  // skeletonTreeHash 层：候选自有文件整文件 + 共享文件切片
  /** @param {string} bReturn @returns {Record<string, string>} */
  const slices = (bReturn) => ({
    "src/scan__a.ts": `export function scan__a(x: number): number { return x; }\n`,
    "src/shared.ts": shared(bReturn),
  });
  const treeA1 = skeletonTreeHash(slices("string"), "a", PARSER_OPTIONS);
  const treeA2 = skeletonTreeHash(slices("number"), "a", PARSER_OPTIONS);
  assert.equal(treeA1.hash, treeA2.hash, "候选 A 的 skeletonTreeHash 不变");
  notEqual(skeletonTreeHash(slices("string"), "b", PARSER_OPTIONS).hash, skeletonTreeHash(slices("number"), "b", PARSER_OPTIONS).hash, "候选 B 的骨架指纹可检出");
  // 路由键合并进指纹：routerKeys 变化改哈希
  notEqual(
    skeletonTreeHash(slices("string"), "a", { ...PARSER_OPTIONS, routerKeys: ["classifyLinkTarget"] }).hash,
    treeA1.hash,
    "路由中指向该候选的键合并进指纹",
  );
  // 候选 id 形态校验（规格 3.4.1）
  assert.throws(() => computeCandidateSliceHash(shared("string"), "B-1", PARSER_OPTIONS), /候选 id/, "非法候选 id 用法错误");
});

test("合同 6：算法版本绑定写入基线；版本不符读写双向拒绝", async () => {
  const dir = tmpDir();
  const baselinePath = join(dir, "records", "design-baseline.json");
  const src = `export function f(x: number): number { return x; }\n`;
  const baseline = /** @type {import("../lib/design-baseline.mjs").DesignBaseline} */ (/** @type {unknown} */ ({
    algorithmVersion: ALGORITHM_VERSION,
    structureHashes: { "src/f.ts": hashOf(src, "src/f.ts") },
    sourceCommit: "0123abcd",
    parserVersion: typeof TS.version === "string" ? TS.version : "",
  }));
  await writeDesignBaseline(baselinePath, baseline);
  assert.equal(existsSync(baselinePath), true, "基线落 RUN 目录指定路径");
  const read = readDesignBaseline(baselinePath);
  assert.equal(read.algorithmVersion, ALGORITHM_VERSION, "算法版本绑定写入并读回");
  assert.equal(read.structureHashes["src/f.ts"], baseline.structureHashes["src/f.ts"], "结构哈希映射完整");
  assert.equal(read.sourceCommit, "0123abcd");
  assert.match(read.createdAt, /^\d{4}-\d{2}-\d{2}T/, "创建时间 ISO 8601");
  // 写入侧：版本不符 = 用法错误（防版本漂移静默落盘）
  await assert.rejects(
    () => writeDesignBaseline(baselinePath, /** @type {import("../lib/design-baseline.mjs").DesignBaseline} */ (/** @type {unknown} */ ({ ...baseline, algorithmVersion: "ast-rep-v0" }))),
    /算法版本不符/,
  );
  // 读取侧：磁盘文件被改成旧版本 = 拒读（恢复动作 = 重建基线）
  const raw = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(baselinePath, "utf8")));
  raw.algorithmVersion = "ast-rep-v0";
  writeFileSync(baselinePath, JSON.stringify(raw));
  assert.throws(() => readDesignBaseline(baselinePath), /算法版本不符/);
});

test("合同 7：git blob hash 格式与值正确（临时仓实测验）；冻结指纹稳定；重放验证读冻结源码", async () => {
  const repo = tmpDir();
  runGit(repo, "init");
  runGit(repo, "config", "user.email", "w5@test.local");
  runGit(repo, "config", "user.name", "w5");
  const src = `export function flowA(x: number): number { return x + 1; }
`;
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), src);
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "init");
  const head1 = runGit(repo, "rev-parse", "HEAD").trim();
  // blob hash：40 位十六进制，且与 git hash-object 实值一致
  const blob = blobHashAtCommit(repo, head1, "src/a.ts");
  assert.match(blob, /^[0-9a-f]{40}$/, "blob hash 为 40 位十六进制");
  assert.equal(blob, runGit(repo, "hash-object", "src/a.ts").trim(), "等于真实 git blob id");
  assert.throws(() => blobHashAtCommit(repo, head1, "src/missing.ts"), /设施错误/, "路径不存在给可操作报错");
  assert.throws(() => blobHashAtCommit(repo, "-rf", "src/a.ts"), /用法错误/, "选项注入防御");
  // 冻结骨架指纹：排序无关、64 位 sha256、随冻结 commit 内容变化
  const frozen1 = frozenSkeletonHash(repo, head1, ["src/a.ts"]);
  assert.equal(frozen1.algorithmVersion, ALGORITHM_VERSION);
  assert.equal(frozen1.fileCount, 1);
  assert.match(frozen1.hash, /^[0-9a-f]{64}$/);
  assert.equal(frozenSkeletonHash(repo, head1, ["src/a.ts"]).hash, frozen1.hash, "同 commit 同文件集指纹稳定");
  const changed = `export function flowA(x: number): string { return "x" + x; }\n`;
  writeFileSync(join(repo, "src", "a.ts"), changed);
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "change signature");
  const head2 = runGit(repo, "rev-parse", "HEAD").trim();
  notEqual(frozenSkeletonHash(repo, head2, ["src/a.ts"]).hash, frozen1.hash, "冻结 commit 内容变化改指纹");
  assert.equal(frozenSkeletonHash(repo, head1, ["src/a.ts"]).hash, frozen1.hash, "旧 commit 指纹不变（读 commit 不读工作区）");
  // 重放验证：对冻结 commit 重算与基线一致；对结构已变的 commit 逐文件定位 mismatch
  const baseline = /** @type {import("../lib/design-baseline.mjs").DesignBaseline} */ (/** @type {unknown} */ ({
    algorithmVersion: ALGORITHM_VERSION,
    structureHashes: { "src/a.ts": hashOf(src, "src/a.ts") },
    sourceCommit: head1,
    parserVersion: typeof TS.version === "string" ? TS.version : "",
  }));
  const replay1 = await verifyBaselineReplay(repo, head1, ["src/a.ts"], baseline, ts);
  assert.equal(replay1.ok, true, "冻结源码重放与基线一致");
  assert.equal(replay1.parserVersion, baseline.parserVersion);
  const replay2 = await verifyBaselineReplay(repo, head2, ["src/a.ts"], baseline, ts);
  assert.equal(replay2.ok, false);
  assert.equal(replay2.mismatches.length, 1);
  assert.equal(replay2.mismatches[0].path, "src/a.ts");
  assert.equal(replay2.mismatches[0].baselineHash, baseline.structureHashes["src/a.ts"]);
  // 产品体改动（占位语义）不改变结构哈希：改体后新 commit 重放仍 ok（合同 1 的重放侧推论）
  writeFileSync(join(repo, "src", "a.ts"), src.replace("x + 1", "x + 2"));
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "body only change");
  const head3 = runGit(repo, "rev-parse", "HEAD").trim();
  const replay3 = await verifyBaselineReplay(repo, head3, ["src/a.ts"], baseline, ts);
  assert.equal(replay3.ok, true, "体改动不改结构哈希，重放保持一致");
});

/**
 * @param {string} cwd
 * @param {...string} args
 * @returns {string}
 */
function runGit(cwd, ...args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error("git " + args.join(" ") + " 失败：" + String(run.stderr).trim());
  return run.stdout;
}
