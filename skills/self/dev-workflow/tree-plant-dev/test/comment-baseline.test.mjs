// 解释性注释基线（lib/comment-baseline.mjs）：词法扫描各形态（行/块/行尾/插值内、行号）、
// 字符串/模板/正则内伪注释不误提、指令白名单逐项与文案边界、BOM/CRLF/未终止状态、
// 指纹归一、基线构建（去重/limitations/读失败红）、比对 diff（新增/修改/删除/同文复制/挪行）、
// 基线外文件与损坏基线红出声。除 diff 需落盘样本用临时目录（tp-dev-cmt- 前缀，用完删）外
// 全部为纯函数判定，无真实进程、无等待。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMMENT_BASELINE_EXTENSIONS,
  buildCommentBaseline,
  diffComments,
  fingerprintCommentText,
  isCommentBaselineExtension,
  scanSourceComments,
} from "../lib/comment-baseline.mjs";

const explanatory = (r) => r.comments.filter((c) => !c.directive);
const directivesOf = (r) => r.comments.filter((c) => c.directive);

test("scanSourceComments：行注释、行尾注释、块注释（单行与多行 endLine）行号正确", () => {
  const src = [
    "// 首行说明",
    "const a = 1; // 行尾说明",
    "/* 单行块 */",
    "const b = 2;",
    "/* 多行块",
    "   第二行",
    "   结束 */",
    "const c = 3;",
  ].join("\n");
  const r = scanSourceComments(src);
  assert.equal(r.problems.length, 0);
  const ex = explanatory(r);
  assert.equal(ex.length, 4);
  assert.deepEqual([ex[0].line, ex[0].kind, ex[0].text], [1, "line", "首行说明"]);
  assert.deepEqual([ex[1].line, ex[1].kind], [2, "line"]);
  assert.deepEqual([ex[2].line, ex[2].endLine, ex[2].kind], [3, 3, "block"]);
  assert.deepEqual([ex[3].line, ex[3].endLine, ex[3].kind, ex[3].text], [5, 7, "block", "多行块\n   第二行\n   结束"]);
});

test("scanSourceComments：模板插值里的真注释要提取，插值外模板正文与字符串里的伪注释不提", () => {
  const src = 'const t = `正文 // 不是注释 ${x /* 插值内真注释 */ y} 尾部 /* 也是正文 */`;\nconst u = "a/* 伪 */b";';
  const r = scanSourceComments(src);
  assert.equal(r.problems.length, 0);
  const ex = explanatory(r);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].text, "插值内真注释");
  assert.equal(ex[0].line, 1);
});

test("scanSourceComments：URL 双斜杠、字符串内 //、正则字面量（含引号与字符类）都不误提", () => {
  const src = [
    'const url = "https://example.com/a//b"; // 真注释：端点说明',
    "const s = '行内 // 斜杠';",
    'const re1 = /["\']{2}/g; // 正则含引号不改变状态',
    "const re2 = /[//]+/; // 字符类内的斜杠",
    "const q = a / b / c; // 除法链",
    "const k = x[y / 2] / 4; // 下标与除法",
  ].join("\n");
  const r = scanSourceComments(src);
  assert.equal(r.problems.length, 0);
  const ex = explanatory(r);
  assert.equal(ex.length, 5, `每行只应有一条行尾真注释（第 2 行无注释）：${JSON.stringify(ex)}`);
  assert.deepEqual(ex.map((c) => c.line), [1, 3, 4, 5, 6]);
  assert.match(ex[0].text, /端点说明/);
});

test("scanSourceComments：return/typeof 等关键字后与运算符后的正则字面量成立，跨行回退除法", () => {
  const src = [
    "function f() {",
    "  return /'/g.test(s); // 关键字后的正则",
    "}",
    "const t = typeof `/n`;",
    "const m = 'a' + '/' + 'b'; // 字符串拼接里的斜杠",
    "const d = v",
    "  / 2; // 跨行除法：行首 / 回退按除法，本行注释照提",
  ].join("\n");
  const r = scanSourceComments(src);
  assert.equal(r.problems.length, 0);
  const ex = explanatory(r);
  assert.deepEqual(
    ex.map((c) => c.text),
    ["关键字后的正则", "字符串拼接里的斜杠", "跨行除法：行首 / 回退按除法，本行注释照提"],
  );
});

test("scanSourceComments：指令白名单（行形态）逐项识别为指令", () => {
  const samples = [
    "eslint-disable-next-line no-console",
    "eslint-disable no-console",
    "eslint-env browser",
    "@ts-check",
    "@ts-expect-error 临时绕过",
    "tslint:disable-next-line",
    "jshint ignore:line",
    "prettier-ignore",
    "biome-ignore lint/correctness: 说明",
    "deno-lint-ignore no-explicit-any",
    "snyk-ignore 测试路径",
    "node --max-old-space-size=2048",
    "sourceMappingURL=data:application/json;base64,xyz",
  ];
  for (const text of samples) {
    const r = scanSourceComments(`x();\n// ${text}\n`);
    const d = directivesOf(r);
    assert.equal(d.length, 1, `「${text}」应判为指令`);
    assert.equal(explanatory(r).length, 0, `「${text}」不应进解释性注释`);
  }
});

test("scanSourceComments：指令白名单（块形态与 shebang）", () => {
  const blocks = [
    "eslint no-console: \"error\"",
    "eslint-disable",
    "global Foo, Bar",
    "exported main",
    "c8 ignore next",
    "istanbul ignore if",
    "v8 ignore next",
    "node:coverage ignore next",
  ];
  for (const text of blocks) {
    const r = scanSourceComments(`x();\n/* ${text} */\n`);
    assert.equal(directivesOf(r).length, 1, `块注释「${text}」应判为指令`);
  }
  const r = scanSourceComments("#!/usr/bin/env node\nconst a = 1;\n");
  assert.equal(directivesOf(r).length, 1, "shebang 判为指令");
  assert.equal(explanatory(r).length, 0);
});

test("scanSourceComments：指令文案边界——形似指令的人类语句按已登记口径放行，普通语句不误判", () => {
  // 已登记的放行边界（前缀收紧后仍同形）：块注释 eslint+规则名、块注释 global+标识符、
  // 行注释以 node -- 开头的句子——取「不误伤指令」优先，漏报面登记在模块头注释
  for (const text of ['eslint 规则见 ADR-007', "global variables 放这里", "node --version 输出异常"]) {
    const r = scanSourceComments(`/* ${text} */`);
    assert.equal(directivesOf(r).length, 1, `「${text}」按已登记边界放行（directive）`);
  }
  // 普通解释性语句不得进白名单
  for (const text of ["ts 的类型收窄在这里生效", "prettier 也解决不了的换行", "覆盖 c8 仓的说明", "此节点 -- 语义待定"]) {
    const r = scanSourceComments(`// ${text}`);
    assert.equal(explanatory(r).length, 1, `「${text}」应判为解释性注释`);
    assert.equal(directivesOf(r).length, 0);
  }
});

test("scanSourceComments：BOM 与 CRLF——行号、文本与指纹不受影响", () => {
  const src = "\uFEFF// 第一行\r\nconst a = 1; // 第二行\r\n/* 块\r\n注释 */\r\n";
  const r = scanSourceComments(src);
  assert.equal(r.problems.length, 0);
  const ex = explanatory(r);
  assert.deepEqual(ex.map((c) => c.line), [1, 2, 3]);
  assert.equal(ex[2].text, "块\r\n注释"); // 文本保留原始字符，归一只发生在指纹处
  assert.equal(fingerprintCommentText(ex[2].text), fingerprintCommentText("块\n注释"));
});

test("scanSourceComments：未终止块注释提取到文件尾并红出声；未终止字符串红出声", () => {
  const rc = scanSourceComments("const a = 1;\n/* 说明开始\n没有结束");
  assert.equal(explanatory(rc).length, 1);
  assert.equal(explanatory(rc)[0].endLine, 3);
  assert.equal(rc.problems.length, 1);
  assert.match(rc.problems[0], /未终止/);
  const rs = scanSourceComments('const a = "未终止\nconst b = 2; // 被吞行');
  assert.match(rs.problems[0], /字符串字面量未终止/);
});

test("fingerprintCommentText：同文同指纹、异文异指纹、CRLF 归一", () => {
  assert.equal(fingerprintCommentText("说明"), fingerprintCommentText("说明"));
  assert.notEqual(fingerprintCommentText("说明"), fingerprintCommentText("说明 "));
  assert.equal(fingerprintCommentText("a\r\nb"), fingerprintCommentText("a\nb"));
});

test("isCommentBaselineExtension：js/ts 系 8 个扩展名全认（大小写不敏感），其余不认", () => {
  assert.deepEqual(COMMENT_BASELINE_EXTENSIONS, ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]);
  for (const ext of COMMENT_BASELINE_EXTENSIONS) {
    assert.equal(isCommentBaselineExtension(`src/a.${ext}`), true, ext);
    assert.equal(isCommentBaselineExtension(`src/a.${ext.toUpperCase()}`), true, ext);
  }
  for (const p of ["a.py", "b.md", "c", "d.sh", ".hidden", "e.json"]) {
    assert.equal(isCommentBaselineExtension(p), false, p);
  }
});

test("buildCommentBaseline：混合清单出基线——js 提取、非 js 出 limitations、重复条目去重出声", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 说明甲\nconst a = 1;\n");
    writeFileSync(join(root, "scripts", "t.py"), "print(1)  # 说明\n");
    const r = buildCommentBaseline({ files: ["src/a.mjs", "scripts/t.py", "src/a.mjs"], cwd: root });
    assert.equal(r.problems.length, 0);
    assert.equal(r.version, 1);
    assert.equal(r.files.length, 1);
    assert.equal(r.files[0].comments.length, 1);
    assert.deepEqual(r.limitations.map((l) => l.path), ["scripts/t.py"]);
    assert.match(r.limitations[0].reason, /不红不绿/);
    assert.equal(r.notices.length, 1);
    assert.match(r.notices[0], /重复/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildCommentBaseline：文件读不到红出声，不静默跳过", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    const r = buildCommentBaseline({ files: ["src/missing.mjs"], cwd: root });
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /读取失败/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：未改动全空；JSON 往返后比对一致", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\nconst a = 1; // 乙\n/* 丙 */\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    const archived = JSON.parse(JSON.stringify(baseline));
    const r = diffComments({ baseline: archived, files: ["src/a.mjs"], cwd: root });
    assert.deepEqual({ v: r.violations, rm: r.removed, p: r.problems }, { v: [], rm: [], p: [] });
    assert.equal(r.directives.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：新增解释性注释 → 违规（文件/行号/内容/kind 新增）", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\n// 新增说明：此处需要限流\n");
    const r = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r.violations.length, 1);
    assert.deepEqual({ file: r.violations[0].file, line: r.violations[0].line, kind: r.violations[0].kind }, { file: "src/a.mjs", line: 2, kind: "新增" });
    assert.match(r.violations[0].text, /限流/);
    assert.equal(r.problems.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：原地改写 → kind 修改；挪行改写（±3 行同类）→ 仍判修改", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲：节流阈值 200\nconst a = 1;\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    // 原地改写：行号不变
    writeFileSync(join(root, "src", "a.mjs"), "// 甲：节流阈值 300（改写）\nconst a = 1;\n");
    const r1 = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r1.violations.length, 1);
    assert.equal(r1.violations[0].kind, "修改");
    assert.equal(r1.violations[0].line, 1);
    // 挪行改写：文本变 + 行号挪 2 行
    writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\n\n// 甲：节流阈值 300（挪行改写）\n");
    const r2 = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r2.violations.length, 1);
    assert.equal(r2.violations[0].kind, "修改");
    assert.equal(r2.violations[0].line, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：基线注释被删除 → removed 出声不拦截（违规 0）", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\n// 乙\nconst a = 1;\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\nconst a = 1;\n");
    const r = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r.violations.length, 0);
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].line, 2);
    assert.equal(r.removed[0].text, "乙");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：同文复制一条 → 多重集判新增；同文挪行不判", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\nconst a = 1;\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    // 同文复制：基线 1 条 → 当前 2 条，多出的判新增
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\nconst a = 1;\n// 甲\n");
    const r1 = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r1.violations.length, 1);
    assert.equal(r1.violations[0].kind, "新增");
    assert.equal(r1.violations[0].line, 3);
    // 同文挪行：条数不变 → 不判
    writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\n// 甲\n");
    const r2 = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r2.violations.length, 0);
    assert.equal(r2.removed.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：新增指令注释不判违规，directives 单独出声", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "const a = 1;\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    writeFileSync(join(root, "src", "a.mjs"), "// eslint-disable-next-line no-console\n// @ts-ignore 临时\nconst a = 1;\n");
    const r = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
    assert.equal(r.violations.length, 0);
    assert.equal(r.removed.length, 0);
    assert.equal(r.directives.length, 2);
    assert.deepEqual(r.directives.map((d) => d.line), [1, 2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：基线外文件出 notice、基线文件被删出 notice、非 js 清单出 limitations；都不拦截", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 甲\n");
    const baseline = buildCommentBaseline({ files: ["src/a.mjs"], cwd: root });
    writeFileSync(join(root, "src", "new.mjs"), "// 基线外新文件的注释\n");
    rmSync(join(root, "src", "a.mjs"));
    const r = diffComments({ baseline, files: ["src/a.mjs", "src/new.mjs", "docs/x.md"], cwd: root });
    assert.equal(r.violations.length, 0);
    assert.equal(r.problems.length, 0);
    assert.equal(r.limitations.length, 1);
    assert.equal(r.limitations[0].path, "docs/x.md");
    const notices = r.notices.join("\n");
    assert.match(notices, /基线文件已删除/);
    assert.match(notices, /不在注释基线内/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diffComments：基线损坏（非对象/缺 files/版本不符/条目形态错）红出声，拒绝当空基线假绿", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "// 新增违规注释\n");
    for (const baseline of [undefined, null, "x", [], { version: 1 }, { version: 2, files: [] }, { version: 1, files: [{}] }]) {
      const r = diffComments({ baseline, files: ["src/a.mjs"], cwd: root });
      assert.equal(r.problems.length >= 1, true, `基线 ${JSON.stringify(baseline)} 应红`);
      assert.equal(r.violations.length, 0, "红出声≠违规清单（违规只在健康基线比对下出具）");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 修剪修复回归（G3 备注：后缀 ++/-- 后的 / 误判正则吞注释；G3-01：非常规文件拒打开）----

test("G3 备注：sum++ / 2 行尾注释不被后缀自增后的除法吞掉（宁可多报不漏报）", () => {
  const r = scanSourceComments(`const s = sum++ / 2 // 行尾解释性注释\n`);
  assert.equal(r.problems.length, 0, `不该有词法问题：${r.problems.join("；")}`);
  assert.equal(r.comments.length, 1, `行尾注释须被提取（修复前被 / 2 / 伪正则吞掉），实测 ${r.comments.length} 条`);
  assert.match(r.comments[0].text, /行尾解释性注释/);
  assert.equal(r.comments[0].line, 1);
});

test("G3 备注：后缀 -- 同款、前缀自增仍是表达式起点（正则判定不受影响）", () => {
  const r1 = scanSourceComments(`const a = i-- / 2 // 递减后除法\n`);
  assert.equal(r1.comments.length, 1);
  // 前缀自增后的 / 仍是正则起点：++x 与 /re/ 同行时 /re/ 按正则处理、不吞后续注释
  const r2 = scanSourceComments(`const b = ++x / re.test(s); // 正常行尾\n`);
  assert.equal(r2.comments.length, 1, `++x 后接除法，行尾注释照常提取`);
});

test("G3-01：FIFO 在扫描清单里 → 读取红出声（不挂死）", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    execFileSync("mkfifo", [join(root, "pipe.js")], { timeout: 5000 });
    const r = buildCommentBaseline({ files: ["pipe.js"], cwd: root });
    assert.equal(r.files.length, 0, "FIFO 不得进基线");
    assert.ok(r.problems.some((p) => p.includes("pipe.js") && /非常规文件|读取失败/.test(p)), `FIFO 读取须红出声：${r.problems.join("；")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("G3-01：symlink→FIFO 经链接路径同样拒打开", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  try {
    execFileSync("mkfifo", [join(root, "pipe")], { timeout: 5000 });
    symlinkSync("pipe", join(root, "src.js"));
    const r = buildCommentBaseline({ files: ["src.js"], cwd: root });
    assert.equal(r.files.length, 0);
    assert.ok(r.problems.length >= 1, "symlink→FIFO 须红出声不挂死");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
