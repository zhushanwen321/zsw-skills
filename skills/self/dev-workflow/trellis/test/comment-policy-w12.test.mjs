import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMMENT_POLICY_CONTRACT, evaluateComments, evaluateRepoComments } from "../lib/comment-policy.mjs";

/**
 * @param {string[]} entries
 * @returns {string}
 */
function makeAdrDir(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-adr-w12-"));
  for (const name of entries) {
    fs.writeFileSync(path.join(dir, name), "ADR", "utf8");
  }
  return dir;
}

/**
 * @param {string} dir
 * @returns {void}
 */
function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("合同：COMMENT_POLICY_CONTRACT 声明 0.16 政策与导出清单", () => {
  assert.equal(COMMENT_POLICY_CONTRACT.policy, "0.16");
  assert.deepEqual(COMMENT_POLICY_CONTRACT.whitelist, ["machine-marker", "pure-type-jsdoc", "why-adr"]);
  assert.deepEqual(COMMENT_POLICY_CONTRACT.problemKinds, ["explanatory", "jsdoc-prose", "adr-dangling"]);
  assert.deepEqual(COMMENT_POLICY_CONTRACT.api, ["evaluateComments", "evaluateRepoComments"]);
  assert.equal(typeof evaluateComments, "function");
  assert.equal(typeof evaluateRepoComments, "function");
});

test("白名单一：行首固定标记形态放行，非行首与非固定形态判违规", () => {
  const okSrc = [
    "// trellis:runtime",
    "// trellis-case:8b146a46-edc4-42f0-8e59-4df993e6ede7",
    "// trellis-annotation: N3",
    "// @trellis stage-2",
    "export const ok = 1;",
  ].join("\n");
  const ok = evaluateComments(okSrc, "a.mjs", {});
  assert.equal(ok.ok, true);
  assert.equal(ok.counts.total, 4);
  assert.equal(ok.counts.machine, 4);
  assert.deepEqual(ok.problems, []);

  const badSrc = [
    "// trellisfoo 不是固定标记形态",
    "const a = 1; // trellis:x",
  ].join("\n");
  const bad = evaluateComments(badSrc, "b.mjs", {});
  assert.equal(bad.counts.machine, 0);
  assert.equal(bad.counts.explanatory, 2);
  assert.deepEqual(bad.problems.map((p) => p.kind), ["explanatory", "explanatory"]);
});

test("白名单二：纯类型 JSDoc 正例全放行", () => {
  const src = [
    "/** @param {string} name */",
    "/** @returns {Promise<void>} */",
    "/** @typedef {Object} Options */",
    "/** @template T, K */",
    "/** @type {Record<string, number>} */",
    "/** @property {number} [count=1] */",
    "/**\n * @param {Array<{ id: string }>} items\n * @returns {void}\n */",
  ].join("\n");
  const r = evaluateComments(src, "a.mjs", {});
  assert.equal(r.ok, true);
  assert.equal(r.counts.total, 7);
  assert.equal(r.counts.pureType, 7);
  assert.deepEqual(r.problems, []);
});

test("白名单三：why(ADR-NNN) 行注释与块注释在 ADR 文件存在时放行", () => {
  const dir = makeAdrDir(["ADR-007-cache.md"]);
  const src = [
    "// why(ADR-007): 缓存键必须含租户段",
    "/** why(ADR-007): 计数器允许手动重置 */",
  ].join("\n");
  const r = evaluateComments(src, "a.mjs", { adrDir: dir });
  assert.equal(r.ok, true);
  assert.equal(r.counts.total, 2);
  assert.equal(r.counts.why, 2);
  assert.deepEqual(r.problems, []);
  cleanupDir(dir);
});

test("核心修正：JSDoc 标签后的英文散文判违规", () => {
  const src = [
    "/** @param {string} name the user display name */",
    "/**\n * @param {string} name the user display name\n * @returns {void} nothing more\n */",
  ].join("\n");
  const r = evaluateComments(src, "a.mjs", {});
  assert.equal(r.ok, false);
  assert.equal(r.counts.total, 2);
  assert.equal(r.counts.jsdocProse, 2);
  assert.equal(r.counts.pureType, 0);
  assert.equal(r.problems[0].line, 1);
  assert.match(r.problems[0].reason, /the user display name/);
  assert.match(r.problems[1].reason, /more/);
});

test("核心修正：JSDoc 标签后的中文散文（含空格分隔）判违规", () => {
  const src = [
    "/** @param {string} name 用 户 显 示 名 */",
    "/** @param {string} x - 说明文字 */",
  ].join("\n");
  const r = evaluateComments(src, "a.mjs", {});
  assert.equal(r.counts.jsdocProse, 2);
  assert.match(r.problems[0].reason, /用 户 显 示 名/);
  assert.match(r.problems[1].reason, /说明文字/);
});

test("JSDoc 其余散文形态判违规：标签前文字、非类型标签、无标签说明块", () => {
  const samples = [
    "/**\n * 计算缓存键。\n * @param {number} size\n */",
    "/** @see {@link Cache} */",
    "/** 说明块没有类型标签 */",
  ];
  for (const sample of samples) {
    const r = evaluateComments(sample, "a.mjs", {});
    assert.equal(r.ok, false, sample);
    assert.equal(r.counts.jsdocProse, 1, sample);
    assert.equal(r.problems[0].kind, "jsdoc-prose", sample);
  }
});

test("why 悬空与残缺：编号无文件 / 未提供 adrDir / 目录不可读判悬空，残缺 why 判解释性；ADR-0070 不冒充 ADR-007", () => {
  const dir = makeAdrDir(["ADR-007-cache.md"]);

  const dangling = evaluateComments("// why(ADR-099): 无对应文件", "a.mjs", { adrDir: dir });
  assert.equal(dangling.counts.adrDangling, 1);
  assert.equal(dangling.problems[0].kind, "adr-dangling");

  const noDir = evaluateComments("// why(ADR-007): 未提供目录", "a.mjs", {});
  assert.equal(noDir.problems[0].kind, "adr-dangling");

  const unreadable = evaluateComments("// why(ADR-007): 目录不存在", "a.mjs", { adrDir: path.join(dir, "missing-sub") });
  assert.equal(unreadable.problems[0].kind, "adr-dangling");

  const malformedNoId = evaluateComments("// why: 没有编号", "a.mjs", { adrDir: dir });
  assert.equal(malformedNoId.problems[0].kind, "explanatory");

  const malformedShortId = evaluateComments("// why(ADR-7): 两位编号不算", "a.mjs", { adrDir: dir });
  assert.equal(malformedShortId.problems[0].kind, "explanatory");
  cleanupDir(dir);

  const nearMissDir = makeAdrDir(["ADR-0070-note.md"]);
  const nearMiss = evaluateComments("// why(ADR-007): 七号未登记", "a.mjs", { adrDir: nearMissDir });
  assert.equal(nearMiss.problems[0].kind, "adr-dangling");
  cleanupDir(nearMissDir);
});

test("其余解释性注释判违规；字符串、模板与正则字面量里的注释样式文本不参与扫描", () => {
  const plainSrc = [
    "// 为了看清为什么这里要跳过空值",
    "/* 分节：加载器 */",
  ].join("\n");
  const plain = evaluateComments(plainSrc, "a.mjs", {});
  assert.equal(plain.counts.explanatory, 2);
  assert.deepEqual(plain.problems.map((p) => p.kind), ["explanatory", "explanatory"]);

  const safeSrc = [
    "const greeting = \"// 这不是注释\";",
    "const tpl = `/* 这也不是注释 */`;",
    "const re = /x\\/*y/;",
  ].join("\n");
  const safe = evaluateComments(safeSrc, "b.mjs", {});
  assert.equal(safe.counts.total, 0);
  assert.equal(safe.ok, true);
});

test("混合文件 counts 精确：六类计数相加等于总数，问题行号与种类按序对应", () => {
  const dir = makeAdrDir(["ADR-007-cache.md"]);
  const src = [
    "// trellis:runtime",
    "/** @param {string} id */",
    "/** why(ADR-007): 语义保持不变 */",
    "// 常规解释性说明文字",
    "/* 块注释分节 */",
    "/** @param {string} x leftover english prose */",
    "/** 说明块没有类型标签 */",
    "// why(ADR-099): 悬空引用",
  ].join("\n");
  const r = evaluateComments(src, "mixed.mjs", { adrDir: dir });
  assert.equal(r.ok, false);
  assert.deepEqual(r.counts, { total: 8, machine: 1, pureType: 1, why: 1, explanatory: 2, jsdocProse: 2, adrDangling: 1 });
  assert.equal(r.problems.length, 5);
  assert.deepEqual(r.problems.map((p) => p.kind), ["explanatory", "explanatory", "jsdoc-prose", "jsdoc-prose", "adr-dangling"]);
  assert.deepEqual(r.problems.map((p) => p.line), [4, 5, 6, 7, 8]);
  cleanupDir(dir);
});

test("批量入口：磁盘文件与内联条目混批，逐文件结果、汇总计数与 filePath 归属正确", () => {
  const adrDir = makeAdrDir(["ADR-003-lock.md"]);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-w12-repo-"));
  const cleanSrc = [
    "// trellis:runtime",
    "/** @param {string} id */",
  ].join("\n");
  const dirtySrc = [
    "const ok = 1;",
    "// 解释一句",
  ].join("\n");
  const cleanPath = path.join(workDir, "clean.mjs");
  fs.writeFileSync(cleanPath, cleanSrc, "utf8");

  const report = evaluateRepoComments({
    files: [cleanPath, { filePath: "inline-dirty.mjs", sourceText: dirtySrc }],
    adrDir,
  });
  assert.equal(report.ok, false);
  assert.equal(report.files.length, 2);
  assert.equal(report.files[0].filePath, cleanPath);
  assert.equal(report.files[0].ok, true);
  assert.equal(report.files[1].ok, false);
  assert.deepEqual(report.counts, { total: 3, machine: 1, pureType: 1, why: 0, explanatory: 1, jsdocProse: 0, adrDangling: 0 });
  assert.equal(report.problems.length, 1);
  assert.equal(report.problems[0].filePath, "inline-dirty.mjs");
  assert.equal(report.problems[0].kind, "explanatory");

  const clean = evaluateRepoComments({
    files: [cleanPath, { filePath: "b.mjs", sourceText: cleanSrc }],
    adrDir,
  });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.problems, []);
  assert.equal(clean.counts.total, 4);

  cleanupDir(adrDir);
  cleanupDir(workDir);
});
