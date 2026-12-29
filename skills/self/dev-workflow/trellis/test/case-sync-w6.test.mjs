// 0.16「代码即设计」W6 合同测试：CASE_META 解析 + sync-cases 生成链。
// 规格依据 code-as-design-integration.md §3.6（9 字段来源表、生成入口步骤 1–4、候选共存期复合键）、
// §4.2（9a 放行判据 1：sync-cases 先跑成功，case 记录齐全且 schema 合法）。
// 参照 test/structure-rep-w5.test.mjs 风格：直调 lib 导出、临时目录建最小 RUN 与样例源码。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildCaseRecords, extractCaseMeta, syncCases } from "../lib/case-sync.mjs";
import { jsTsAdapter } from "../lib/languages/js-ts.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { verifyEnvelope } from "../lib/store.mjs";

/** @typedef {import("../lib/case-sync.mjs").CaseMetaEntry} CaseMetaEntry */

/** @returns {string} */
function tmpRepo() {
  return mkdtempSync(join(tmpdir(), "trellis-w6-"));
}

/** @param {string} repo @param {string} rel @param {string} text @returns {void} */
function writeRepoFile(repo, rel, text) {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
}

/** @param {boolean} withCandidate @returns {{ repo: string; runDir: string }} */
function mainRepo(withCandidate) {
  const repo = tmpRepo();
  const runDir = join(repo, "run");
  mkdirSync(runDir, { recursive: true });
  writeRepoFile(repo, "src/links.test.mjs", BASE_TEST_SOURCE);
  if (withCandidate) writeRepoFile(repo, "src/links__a.test.mjs", CAND_A_SOURCE);
  return { repo, runDir };
}

/** 清单项符号 → 节点 id 映射（冻结清单快照形态） */
const NODES = { scanLinks: "N-links", classifyLink__a: "N-a", classifyLink__b: "N-b" };

/** 骨架扫描结果（markers 形态对齐 lib/markers-scanner.mjs 的 MarkerEntry） */
const SCAN_RESULT = {
  root: "<repoDir>",
  markers: [
    { file: "src/links.mjs", symbol: "scanLinks", nodeId: "N-links", kind: "function", line: 2, blobHash: "0".repeat(40), candidateId: null },
    { file: "src/links__a.mjs", symbol: "classifyLink__a", nodeId: "N-a", kind: "function", line: 2, blobHash: "0".repeat(40), candidateId: "a" },
    { file: "src/links__b.mjs", symbol: "classifyLink__b", nodeId: "N-b", kind: "function", line: 2, blobHash: "0".repeat(40), candidateId: "b" },
  ],
  declarations: [],
  diagnostics: [],
  excludedFiles: [],
};

/** 终审预估映射（纯 caseId → 毫秒） */
const ESTIMATED = { "u-node-1": 120, "u-node-2": 80, "u-cross-1": 300, "u-e2e-1": 900 };

/** 宿主会话记录（骨架作者，宿主从派发回执复制） */
const AUTHORS = [{ platform: "pi", sessionId: "sess-w6" }];

const SOURCE_FILES = ["src/links.test.mjs", "src/links__a.test.mjs"];

const BASE_TEST_SOURCE = `import test from "node:test";
import assert from "node:assert/strict";

export const CASE_META = {
  "u-node-1": { file: "src/links.test.mjs", test: "[行为规格] 外链归为 external", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks"] },
  "u-node-2": { file: "src/links.test.mjs", test: "[行为规格] 内链归为 internal", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks"] },
  "u-cross-1": { file: "src/links.test.mjs", test: "[行为规格] 扫描分类跨节点联动", scope: "跨节点", requirementIds: ["R2"], symbols: ["scanLinks", "classifyLink__a"] },
  "u-e2e-1": { file: "src/links.test.mjs", test: "[端到端] 交付入口驱动全链", scope: "端到端", requirementIds: ["R3"] },
} as const;

test("[行为规格] 外链归为 external", () => { assert.equal(1, 1); });
test("[行为规格] 内链归为 internal", () => { assert.equal(1, 1); });
test("[行为规格] 扫描分类跨节点联动", () => { assert.equal(1, 1); });
test("[端到端] 交付入口驱动全链", () => { assert.equal(1, 1); });
`;

const CAND_A_SOURCE = `import test from "node:test";
import assert from "node:assert/strict";

export const CASE_META = {
  "u-node-1": { file: "src/links__a.test.mjs", test: "[行为规格] 外链归为 external [@c:a]", scope: "节点内", requirementIds: ["R1"], symbols: ["classifyLink__a"], candidateId: "a" },
};

test("[行为规格] 外链归为 external [@c:a]", () => { assert.equal(1, 1); });
`;

const ARRAY_FORM_SOURCE = `export const CASE_META = [
  { caseId: "u-arr-1", file: "src/array-form.test.mjs", test: "[行为规格] 数组形态条目", scope: "节点内", requirementIds: ["R9"] },
];
`;

const DUP_A_SOURCE = `export const CASE_META = {
  "u-dup": { file: "src/a.test.mjs", test: "t", scope: "节点内", requirementIds: ["R1"] },
};
`;

const DUP_B_SOURCE = `const TITLE = "[行为规格] 非字面量引用";
export const CASE_META = {
  "u-dup": { file: "src/b.test.mjs", test: "t", scope: "节点内", requirementIds: ["R1"] },
  "u-bad": { file: "src/b.test.mjs", test: TITLE, scope: "节点内", requirementIds: ["R1"] },
  "u_bad!": { file: "src/b.test.mjs", test: "t", scope: "节点内", requirementIds: ["R1"] },
};
`;

const DUP_META_ONLY_SOURCE = `export const CASE_META = {
  "u-node-1": { file: "src/dup.test.mjs", test: "[行为规格] 不存在的标题", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks"] },
};
`;

test("extractCaseMeta：对象映射与数组形态收条目，无 CASE_META 的文件跳过", () => {
  const repo = tmpRepo();
  writeRepoFile(repo, "src/links.test.mjs", BASE_TEST_SOURCE);
  writeRepoFile(repo, "src/array-form.test.mjs", ARRAY_FORM_SOURCE);
  writeRepoFile(repo, "src/plain.mjs", "export const answer = 42;\n");
  const { entries, problems } = extractCaseMeta(["src/links.test.mjs", "src/array-form.test.mjs", "src/plain.mjs"], { repoDir: repo });
  assert.deepEqual(problems, []);
  assert.equal(entries.length, 5);
  const first = /** @type {CaseMetaEntry} */ (entries.find((/** @type {CaseMetaEntry} */ entry) => entry.caseId === "u-node-1"));
  assert.equal(first.file, "src/links.test.mjs");
  assert.equal(first.fields.scope, "节点内");
  assert.deepEqual(first.fields.requirementIds, ["R1"]);
  assert.equal(first.line >= 4, true);
  assert.equal(first.lineCount >= 1, true);
  const arrayEntry = /** @type {CaseMetaEntry} */ (entries.find((/** @type {CaseMetaEntry} */ entry) => entry.caseId === "u-arr-1"));
  assert.equal(arrayEntry.file, "src/array-form.test.mjs");
  assert.equal(arrayEntry.fields.test, "[行为规格] 数组形态条目");
});

test("extractCaseMeta 判红：重复 caseId、非字面量值、caseId 不合法", () => {
  const repo = tmpRepo();
  writeRepoFile(repo, "src/a.test.mjs", DUP_A_SOURCE);
  writeRepoFile(repo, "src/b.test.mjs", DUP_B_SOURCE);
  const { entries, problems } = extractCaseMeta(["src/a.test.mjs", "src/b.test.mjs"], { repoDir: repo });
  const joined = problems.join("\n");
  assert.match(joined, /重复 caseId：u-dup（src\/a\.test\.mjs \/ src\/b\.test\.mjs）/);
  assert.match(joined, /非字面量：src\/b\.test\.mjs CASE_META\["u-bad"\]\.test/);
  assert.match(joined, /caseId 不合法：u_bad!/);
  assert.equal(entries.some((/** @type {CaseMetaEntry} */ entry) => entry.caseId === "u-dup"), true);
});

test("buildCaseRecords：9 必填字段逐项来自规格来源表（含 order / nodeId 派生）", () => {
  const repo = tmpRepo();
  writeRepoFile(repo, "src/links.test.mjs", BASE_TEST_SOURCE);
  const { entries } = extractCaseMeta(["src/links.test.mjs"], { repoDir: repo });
  for (const entry of entries) entry.resolvedTitle = String(entry.fields.test);
  const { records, problems } = buildCaseRecords({ metaEntries: entries, scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, repoDir: repo, runDir: join(repo, "run"), adapter: jsTsAdapter });
  assert.deepEqual(problems, []);
  assert.equal(records.length, 4);
  const byCase = new Map(records.map((/** @type {Record<string, unknown>} */ record) => [String(record.caseId), record]));
  const nodeCase = /** @type {Record<string, unknown>} */ (byCase.get("u-node-1"));
  assert.equal(nodeCase.scope, "节点内");
  assert.deepEqual(nodeCase.requirementIds, ["R1"]);
  assert.equal(nodeCase.order, 11); // 节点内基数 10 + 同 scope 声明序 1
  assert.equal(nodeCase.estimatedMs, 120);
  assert.equal(nodeCase.state, "已登记");
  assert.deepEqual(nodeCase.shellAuthors, AUTHORS);
  assert.equal(nodeCase.nodeId, "N-links");
  assert.match(String(nodeCase.command), /^node --test --test-reporter tap --test-name-pattern .+ src\/links\.test\.mjs$/);
  const marker = /** @type {Record<string, unknown>} */ (nodeCase.caseIdMarker);
  assert.equal(marker.file, "src/links.test.mjs");
  assert.equal(marker.symbolName, "CASE_META");
  assert.equal(Number(marker.lineCount) >= 1, true);
  assert.match(String(marker.commitHash), /^[0-9a-f]{64}$/);
  assert.deepEqual(marker.astLocator, { type: "字段", name: "u-node-1", parent: "CASE_META" });
  const cross = /** @type {Record<string, unknown>} */ (byCase.get("u-cross-1"));
  assert.equal(cross.order, 21);
  assert.equal(cross.nodeId, "N-links"); // 跨节点 ≥2 节点，归属取 nodes 插入序最小
  const e2e = /** @type {Record<string, unknown>} */ (byCase.get("u-e2e-1"));
  assert.equal(e2e.order, 31);
  assert.equal("nodeId" in e2e, false);
});

test("buildCaseRecords：候选共存期编码 <candidateId>__<caseId>，永久键留在机器定位", () => {
  const repo = tmpRepo();
  writeRepoFile(repo, "src/links__a.test.mjs", CAND_A_SOURCE);
  const { entries } = extractCaseMeta(["src/links__a.test.mjs"], { repoDir: repo });
  for (const entry of entries) entry.resolvedTitle = String(entry.fields.test);
  const { records, problems } = buildCaseRecords({ metaEntries: entries, scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, repoDir: repo, adapter: jsTsAdapter });
  assert.deepEqual(problems, []);
  assert.equal(records.length, 1);
  assert.equal(records[0].caseId, "a__u-node-1");
  assert.equal(records[0].candidateId, "a");
  assert.deepEqual(/** @type {Record<string, unknown>} */ (records[0].caseIdMarker).astLocator, { type: "字段", name: "u-node-1", parent: "CASE_META" });
});

test("buildCaseRecords 判红：scope 一致性核、缺终审预估报 caseId、shellAuthors 缺失", () => {
  const repo = tmpRepo();
  writeRepoFile(repo, "src/x.test.mjs", "export const x = 1;\n");
  /** @type {CaseMetaEntry[]} */
  const entries = [
    { caseId: "u-1", file: "src/x.test.mjs", line: 1, lineCount: 1, fields: { file: "src/x.test.mjs", test: "t1", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks", "classifyLink__a"], runner: "node:test" } },
    { caseId: "u-2", file: "src/x.test.mjs", line: 1, lineCount: 1, fields: { file: "src/x.test.mjs", test: "t2", scope: "跨节点", requirementIds: ["R1"], symbols: ["scanLinks"], runner: "node:test" } },
    { caseId: "u-3", file: "src/x.test.mjs", line: 1, lineCount: 1, fields: { file: "src/x.test.mjs", test: "t3", scope: "节点内", requirementIds: ["R1"], runner: "nope-runner" } },
  ];
  const { records, problems } = buildCaseRecords({ metaEntries: entries, nodes: NODES, estimatedMsMap: { "u-1": 10, "u-2": 10 }, shellAuthors: AUTHORS, repoDir: repo, adapter: jsTsAdapter });
  const joined = problems.join("\n");
  assert.match(joined, /节点内 scope 须恰命中 1 个节点，实际 2/);
  assert.match(joined, /跨节点 scope 须命中 ≥ 2 个节点，实际 1/);
  assert.match(joined, /缺终审预估 estimatedMs：caseId u-3/);
  assert.match(joined, /command 生成失败/); // runner 未在适配层声明
  assert.equal(records.length, 0); // 判红条目不产记录
  const noAuthors = buildCaseRecords({ metaEntries: entries.slice(0, 1), nodes: NODES, estimatedMsMap: { "u-1": 10 }, shellAuthors: [], repoDir: repo, adapter: jsTsAdapter });
  assert.match(noAuthors.problems.join("\n"), /shellAuthors 缺失/);
});

test("syncCases 预演（dryRun 默认）：全绿报告 + 零落盘，nodes 由 scanResult.markers 派生", async () => {
  const { repo, runDir } = mainRepo(true);
  const report = await syncCases({ runDir, repoDir: repo, sourceFiles: SOURCE_FILES, scanResult: SCAN_RESULT, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, adapter: jsTsAdapter });
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.equal(report.records.length, 5);
  assert.equal(report.plannedWriteCount, 5);
  assert.equal(report.writtenCount, 0);
  assert.equal(existsSync(join(runDir, "records", "cases")), false);
});

test("syncCases dryRun:false：appendRecord 信封落盘，readRecords 读回逐字段核对", async () => {
  const { repo, runDir } = mainRepo(true);
  const report = await syncCases({ runDir, repoDir: repo, sourceFiles: SOURCE_FILES, scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, adapter: jsTsAdapter, dryRun: false });
  assert.deepEqual(report.problems, []);
  assert.equal(report.writtenCount, 5);
  const caseFiles = readdirSync(join(runDir, "records", "cases")).sort();
  assert.deepEqual(caseFiles, ["a__u-node-1.json", "u-cross-1.json", "u-e2e-1.json", "u-node-1.json", "u-node-2.json"]);
  const onDisk = /** @type {Array<Record<string, unknown>>} */ (await readRecords(runDir, "Case"));
  assert.equal(onDisk.length, 5);
  for (const record of onDisk) {
    assert.equal(verifyEnvelope(record).ok, true);
    for (const key of ["caseId", "caseIdMarker", "scope", "requirementIds", "order", "command", "estimatedMs", "state", "shellAuthors"]) {
      assert.ok(key in record, "缺必填字段 " + key);
    }
  }
  const pure = /** @type {Record<string, unknown>} */ (onDisk.find((/** @type {Record<string, unknown>} */ record) => record.caseId === "u-node-1"));
  const cand = /** @type {Record<string, unknown>} */ (onDisk.find((/** @type {Record<string, unknown>} */ record) => record.caseId === "a__u-node-1"));
  assert.equal(pure.candidateId, undefined);
  assert.equal(cand.candidateId, "a");
  assert.equal(String(pure.command).startsWith("node --test"), true);
});

test("syncCases 幂等：同内容二次调用全跳过，不新增记录", async () => {
  const { repo, runDir } = mainRepo(true);
  const opts = { runDir, repoDir: repo, sourceFiles: SOURCE_FILES, scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, adapter: jsTsAdapter, dryRun: false };
  const first = await syncCases(opts);
  assert.equal(first.writtenCount, 5);
  const second = await syncCases(opts);
  assert.deepEqual(second.problems, []);
  assert.equal(second.plannedWriteCount, 0);
  assert.equal(second.writtenCount, 0);
  assert.equal(second.skippedCount, 5);
  assert.equal(readdirSync(join(runDir, "records", "cases")).length, 5);
});

test("syncCases 改写合并：已推进 state 不回退，attempts 前缀继承", async () => {
  const { repo, runDir } = mainRepo(false);
  const opts = { runDir, repoDir: repo, sourceFiles: ["src/links.test.mjs"], scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, adapter: jsTsAdapter, dryRun: false };
  const first = await syncCases(opts);
  assert.equal(first.writtenCount, 4);
  const progressed = /** @type {Record<string, unknown>} */ (first.records.find((/** @type {Record<string, unknown>} */ record) => record.caseId === "u-node-1"));
  await appendRecord(runDir, "Case", { ...progressed, state: "已放行", attempts: ["attempt-1"] });
  const second = await syncCases(opts);
  assert.deepEqual(second.problems, []);
  assert.equal(second.writtenCount, 0);
  assert.equal(second.skippedCount, 4); // 合并后与磁盘一致（state 继承 + attempts 前缀保留）→ 全跳过
  const onDisk = /** @type {Array<Record<string, unknown>>} */ (await readRecords(runDir, "Case"));
  const merged = /** @type {Record<string, unknown>} */ (onDisk.find((/** @type {Record<string, unknown>} */ record) => record.caseId === "u-node-1"));
  assert.equal(merged.state, "已放行");
  assert.deepEqual(merged.attempts, ["attempt-1"]);
});

test("syncCases 判红：问题全量收集，不写任何盘（plannedWriteCount = 0）", async () => {
  const repo = tmpRepo();
  const runDir = join(repo, "run");
  mkdirSync(runDir, { recursive: true });
  writeRepoFile(repo, "src/links.test.mjs", BASE_TEST_SOURCE);
  writeRepoFile(repo, "src/dup.test.mjs", DUP_META_ONLY_SOURCE);
  const report = await syncCases({ runDir, repoDir: repo, sourceFiles: ["src/links.test.mjs", "src/dup.test.mjs"], scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: { "u-node-1": 120, "u-node-2": 80, "u-cross-1": 300 }, shellAuthors: AUTHORS, adapter: jsTsAdapter, dryRun: false });
  assert.equal(report.ok, false);
  assert.equal(report.plannedWriteCount, 0);
  assert.equal(report.writtenCount, 0);
  const joined = report.problems.join("\n");
  assert.match(joined, /重复 caseId：u-node-1/);
  assert.match(joined, /缺终审预估 estimatedMs：caseId u-e2e-1/); // 映射故意缺 u-e2e-1
  assert.match(joined, /定位不到规格测试/); // dup 条目的 test 前缀无以它开头的标题
  assert.equal(existsSync(join(runDir, "records", "cases")), false);
});

test("syncCases candidateId 选项与 runner 覆盖：无条目级候选的条目补候选上下文", async () => {
  const repo = tmpRepo();
  const runDir = join(repo, "run");
  mkdirSync(runDir, { recursive: true });
  writeRepoFile(repo, "src/links.test.mjs", BASE_TEST_SOURCE);
  const report = await syncCases({ runDir, repoDir: repo, sourceFiles: ["src/links.test.mjs"], scanResult: SCAN_RESULT, nodes: NODES, estimatedMsMap: ESTIMATED, shellAuthors: AUTHORS, adapter: jsTsAdapter, candidateId: "b", runner: "node:test", dryRun: true });
  assert.deepEqual(report.problems, []);
  assert.equal(report.records.length, 4);
  for (const record of report.records) {
    assert.equal(record.candidateId, "b");
    assert.match(String(record.caseId), /^b__u-/);
    assert.equal(String(record.command).startsWith("node --test"), true);
  }
  assert.equal(existsSync(join(runDir, "records", "cases")), false);
});
