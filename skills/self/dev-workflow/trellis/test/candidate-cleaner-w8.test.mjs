// 0.16「代码即设计」W8 合同测试：多候选命名机制核 + cleanup-candidates 原子清理（规格 code-as-design-integration.md
// §3.4 命名候选与清理、§5.6 第 3 条（同文件标识符级候选与文件级候选混用）与第 7 条（清理引用矩阵）。
// 参照 test/structure-rep-w5.test.mjs 风格：直调 lib 导出、临时目录、临时目录内 git 不动仓库根。
// 语法有效性证明 = 双证据：createSourceFile 解析诊断为零 + 清理产物真实 import 执行并断言行为值。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCleanupPlan, applyCleanupPlan, defaultCleanupVerify, detectCaseConflicts, validateCandidateLayout } from "../lib/candidate-cleaner.mjs";
import { resolveTypescript } from "../lib/languages/js-ts.mjs";

const { ts } = resolveTypescript(process.cwd());

/** @returns {string} */
function tmpDir() {
  return mkdtempSync(join(tmpdir(), "trellis-w8-"));
}

/**
 * 内存文件表落盘（临时仓库）。
 * @param {Record<string, string>} filesMap
 * @returns {string} 仓库根目录
 */
function writeRepo(filesMap) {
  const dir = tmpDir();
  for (const [rel, text] of Object.entries(filesMap)) {
    const abs = join(dir, rel);
    const parent = abs.slice(0, abs.lastIndexOf("/"));
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
    writeFileSync(abs, text);
  }
  return dir;
}

/**
 * 语法有效性证据一：解析诊断为零。
 * @param {string} text
 * @param {string} name
 * @returns {void} 有诊断时抛断言失败
 */
function assertParsesCleanly(text, name) {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const diagnostics = sf.parseDiagnostics ?? [];
  assert.equal(diagnostics.length, 0, name + " 存在解析诊断：" + (diagnostics[0] !== undefined ? String(diagnostics[0].messageText) : ""));
}

/** 文件级候选 + 跨文件 import 的仓内存快照（规格 §5.6 第 3 条「文件级候选」形态） */
const FILE_LEVEL_FILES = {
  "src/router.mjs": 'import { foo__a } from "./foo__a.mjs";\nimport { foo__b } from "./foo__b.mjs";\n\nexport function foo(x) {\n  const candidates = { a: foo__a, b: foo__b };\n  const selected = "a";\n  return candidates[selected](x);\n}\n\nexport function run(x) {\n  return foo(x) + 1;\n}\n',
  "src/foo__a.mjs": "export function foo__a(x) {\n  return x * 2;\n}\n",
  "src/foo__b.mjs": "export function foo__b(x) {\n  return x * 3;\n}\n",
  "src/foo__a.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { foo__a } from "./foo__a.mjs";\n\ntest("[行为规格][@c:a] doubles", () => {\n  assert.equal(foo__a(2), 4);\n});\n',
  "src/foo__b.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { foo__b } from "./foo__b.mjs";\n\ntest("[行为规格][@c:b] triples", () => {\n  assert.equal(foo__b(2), 6);\n});\n',
  "src/app.mjs": 'import { foo } from "./router.mjs";\n\nexport const entry = (x) => foo(x);\n',
};

/** 同文件标识符级双变体仓内存快照（规格 §5.6 第 3 条「同文件标识符级候选」形态） */
const IDENTIFIER_LEVEL_FILES = {
  "src/feature.mjs": 'export function bar(x) {\n  return x + 1;\n}\n\nexport function zap__a(x) {\n  return x * 2;\n}\n\nexport function zap__b(x) {\n  return x * 3;\n}\n\nexport function zap(x) {\n  const table = { a: zap__a, b: zap__b };\n  const selected = "a";\n  return table[selected](x);\n}\n',
  "src/use.mjs": 'import { zap } from "./feature.mjs";\n\nexport const out = (x) => zap(x);\n',
};

/** switch 标准模板路由（规格 3.4.2 认可的第二种字面量形态） */
const SWITCH_ROUTER_TEXT = 'import { foo__a } from "./foo__a.mjs";\nimport { foo__b } from "./foo__b.mjs";\n\nconst selected = "a";\n\nexport function foo(x) {\n  switch (selected) {\n    case "a":\n      return foo__a(x);\n    case "b":\n      return foo__b(x);\n  }\n}\n';

test("[合同 3.4.1] detectCaseConflicts：仅大小写不同的路径算冲突，同拼写不误报", () => {
  const conflicts = detectCaseConflicts(["src/Foo__a.mjs", "src/foo__a.mjs", "src/other.mjs"]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual([conflicts[0].first, conflicts[0].second], ["src/Foo__a.mjs", "src/foo__a.mjs"]);
  assert.deepEqual(detectCaseConflicts(["src/foo__a.mjs", "src/other.mjs"]), []);
});

test("[合同 3.4.2] validate：字面量候选表与 switch 模板路由均判绿，路由与候选组可观测", () => {
  const dir = writeRepo(FILE_LEVEL_FILES);
  try {
    const layout = validateCandidateLayout(dir, { candidates: ["a", "b"] });
    assert.equal(layout.ok, true);
    assert.equal(layout.routers.length, 1);
    assert.equal(layout.routers[0].base, "foo");
    assert.deepEqual(layout.routers[0].keys, ["a", "b"]);
    assert.equal(layout.routers[0].selected, "a");
    assert.deepEqual(layout.families, [{ base: "foo", candidateIds: ["a", "b"] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const switchText = SWITCH_ROUTER_TEXT + "export function foo__a(x) {\n  return x * 2;\n}\n\nexport function foo__b(x) {\n  return x * 3;\n}\n";
  const switchLayout = validateCandidateLayout("/tmp", { candidates: ["a", "b"], files: [{ rel: "src/router.mjs", text: switchText }] });
  assert.equal(switchLayout.ok, true, JSON.stringify(switchLayout.problems));
  assert.equal(switchLayout.routers[0].form, "switch");
});

test("[合同 3.4.1] validate：候选 id 形态非法与重复登记判红", () => {
  const layout = validateCandidateLayout("/tmp", { candidates: ["Bad-1", "a"], files: [{ rel: "src/x.mjs", text: "export const x = 1;\n" }] });
  assert.equal(layout.ok, false);
  assert.ok(layout.problems.some((entry) => entry.code === "CANDIDATE_ID_INVALID"));
  const duplicated = validateCandidateLayout("/tmp", { candidates: ["a", "a"], files: [{ rel: "src/x.mjs", text: "export const x = 1;\n" }] });
  assert.ok(duplicated.problems.some((entry) => entry.code === "CANDIDATE_ID_DUPLICATED"));
});

test("[合同 3.4.1] validate：候选文件后缀位置在 .test / .spec 之后判红", () => {
  const layout = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [{ rel: "src/scan.test__a.mjs", text: "export const scan = 1;\n" }],
  });
  assert.equal(layout.ok, false);
  assert.ok(layout.problems.some((entry) => entry.code === "SUFFIX_POSITION" && entry.file === "src/scan.test__a.mjs"));
});

test("[合同 3.4.1] validate：路径大小写冲突与最终目标大小写相撞判红", () => {
  const dual = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/Foo__a.mjs", text: "export const v = 1;\n" },
      { rel: "src/foo__a.mjs", text: "export const v = 2;\n" },
    ],
  });
  assert.equal(dual.ok, false);
  assert.ok(dual.problems.some((entry) => entry.code === "PATH_CASE_CONFLICT"));
  const targetClash = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/foo__a.mjs", text: "export const v = 1;\n" },
      { rel: "src/Foo.mjs", text: "export const v = 2;\n" },
    ],
  });
  assert.equal(targetClash.ok, false);
  assert.ok(targetClash.problems.some((entry) => entry.code === "PATH_CASE_CONFLICT_TARGET" && entry.file === "src/foo__a.mjs"));
});

test("[合同 3.4.2] validate：同文件多变体重名与跨文件同名变体归属不明判红", () => {
  const sameFile = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/feature.mjs", text: "export function zap__a(x) {\n  return x;\n}\n\nexport function zap__a(y) {\n  return y;\n}\n" },
    ],
  });
  assert.equal(sameFile.ok, false);
  assert.ok(sameFile.problems.some((entry) => entry.code === "DUPLICATE_VARIANT_DECL" && entry.file === "src/feature.mjs"));
  const crossFile = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/one.mjs", text: "export function zap__a(x) {\n  return x;\n}\n" },
      { rel: "src/two.mjs", text: "export function zap__a(x) {\n  return x * 2;\n}\n" },
    ],
  });
  assert.equal(crossFile.ok, false);
  assert.ok(crossFile.problems.some((entry) => entry.code === "AMBIGUOUS_VARIANT_DECL"));
});

test("[合同 3.4.2] validate：接线点最终名被无关声明占用 / 路由模板不合规 / 非字面量映射判红", () => {
  const finalNameConflict = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/feature.mjs", text: "export function zap(x) {\n  return x + 1;\n}\n\nexport function zap__a(x) {\n  return x * 2;\n}\n" },
    ],
  });
  assert.equal(finalNameConflict.ok, false);
  assert.ok(finalNameConflict.problems.some((entry) => entry.code === "FINAL_NAME_CONFLICT"));
  const keysShort = validateCandidateLayout("/tmp", {
    candidates: ["a", "b"],
    files: [
      { rel: "src/router.mjs", text: 'export function foo(x) {\n  const candidates = { a: foo__a };\n  const selected = "a";\n  return candidates[selected](x);\n}\n' },
      { rel: "src/impl.mjs", text: "export function foo__a(x) {\n  return x;\n}\n" },
    ],
  });
  assert.ok(keysShort.problems.some((entry) => entry.code === "ROUTER_TEMPLATE" && entry.message.includes("键集合")));
  const selectedOff = validateCandidateLayout("/tmp", {
    candidates: ["a", "b"],
    files: [
      { rel: "src/router.mjs", text: 'export function foo(x) {\n  const candidates = { a: foo__a, b: foo__b };\n  const selected = "z";\n  return candidates[selected](x);\n}\n' },
      { rel: "src/impl.mjs", text: "export function foo__a(x) {\n  return x;\n}\n\nexport function foo__b(x) {\n  return x * 2;\n}\n" },
    ],
  });
  assert.ok(selectedOff.problems.some((entry) => entry.code === "ROUTER_TEMPLATE" && entry.message.includes("selected")));
  const nonLiteral = validateCandidateLayout("/tmp", {
    candidates: ["a", "b"],
    files: [
      { rel: "src/router.mjs", text: "export function foo(x) {\n  if (pick() === 1) {\n    return foo__a(x);\n  }\n  return foo__b(x);\n}\n" },
      { rel: "src/impl.mjs", text: "export function foo__a(x) {\n  return x;\n}\n\nexport function foo__b(x) {\n  return x * 2;\n}\n" },
    ],
  });
  assert.ok(nonLiteral.problems.some((entry) => entry.code === "ROUTER_NON_LITERAL"));
});

test("[合同 3.4.2] validate：未登记变体引用判红，[@c:] 候选测试调用内引用放行", () => {
  const offender = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/feature.mjs", text: "export function zap__a(x) {\n  return x * 2;\n}\n" },
      { rel: "src/consumer.mjs", text: 'import { zap__a } from "./feature.mjs";\n\nexport const out = (x) => zap__a(x);\n' },
    ],
  });
  assert.equal(offender.ok, false);
  assert.ok(offender.problems.some((entry) => entry.code === "UNREGISTERED_VARIANT_REFERENCE" && entry.file === "src/consumer.mjs"));
  const candidateTest = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/feature.mjs", text: "export function zap__a(x) {\n  return x * 2;\n}\n" },
      { rel: "src/feature.test.mjs", text: 'import test from "node:test";\nimport { zap__a } from "./feature.mjs";\n\ntest("[行为规格][@c:a] ok", () => {\n  testOk(zap__a(1));\n});\n\nfunction testOk(value) {\n  return value !== undefined;\n}\n' },
    ],
  });
  assert.equal(candidateTest.ok, true, JSON.stringify(candidateTest.problems));
});

test("[合同 3.4.4] validate：候选相关文件里的非字面量动态 import 判红", () => {
  const layout = validateCandidateLayout("/tmp", {
    candidates: ["a"],
    files: [
      { rel: "src/feature.mjs", text: 'const target = "./other.mjs";\n\nexport function zap__a(x) {\n  return x * 2;\n}\n\nexport async function load() {\n  return import(target);\n}\n' },
    ],
  });
  assert.equal(layout.ok, false);
  assert.ok(layout.problems.some((entry) => entry.code === "DYNAMIC_IMPORT_NON_LITERAL" && entry.file === "src/feature.mjs"));
});

test("[合同 §5.6#7] 清理：文件级候选 + 跨文件 import——计划、原子落盘、后缀残留零、语法有效且产物可执行", async () => {
  const plan = buildCleanupPlan({ filesMap: FILE_LEVEL_FILES, candidates: ["a", "b"], selectedId: "a" });
  assert.equal(plan.ok, true, JSON.stringify(plan.problems));
  assert.deepEqual(plan.retiredCandidates, ["a", "b"]);
  assert.deepEqual(plan.fileOps.deleteFiles, ["src/foo__a.mjs", "src/foo__a.test.mjs", "src/foo__b.mjs", "src/foo__b.test.mjs"]);
  const writtenPaths = plan.fileOps.writeFiles.map((entry) => entry.path);
  assert.deepEqual(writtenPaths.sort(), ["src/foo.test.mjs", "src/router.mjs"]);
  assert.deepEqual(plan.previewDiffSummary.filesRenamed, [
    { from: "src/foo__a.mjs", to: "src/router.mjs" },
    { from: "src/foo__a.test.mjs", to: "src/foo.test.mjs" },
  ]);
  assert.equal(plan.fileOps.renameSymbols.length, 1);
  assert.equal(plan.fileOps.renameSymbols[0].from, "foo__a");
  assert.equal(plan.fileOps.renameSymbols[0].to, "foo");
  assert.ok(plan.fileOps.renameSymbols[0].replacements >= 2);

  const routerEntry = plan.fileOps.writeFiles.find((entry) => entry.path === "src/router.mjs");
  assert.ok(routerEntry !== undefined, "接线模块应有计划内写入");
  const routerContent = routerEntry?.content ?? "";
  assert.ok(routerContent.includes("export function foo(x) {"), "接线点应有最终名声明");
  assert.ok(!routerContent.includes("candidates"), "路由局部候选表应随替换消失");
  assert.ok(!routerContent.includes("selected"), "路由 selected 常量应随替换消失");
  assert.ok(!routerContent.includes("import"), "指向已移动 / 已删除模块的 import 应清除");
  assert.ok(routerContent.includes("return x * 2;"), "选中变体函数体应在接线点");
  assert.ok(!routerContent.includes("foo__"), "无候选后缀残留");
  const testEntry = plan.fileOps.writeFiles.find((entry) => entry.path === "src/foo.test.mjs");
  assert.ok(testEntry !== undefined, "候选测试文件应有计划内写入");
  const testContent = testEntry?.content ?? "";
  assert.ok(testContent.includes('from "./router.mjs"'), "候选测试文件 import 说明符应改指接线模块");
  assert.ok(testContent.includes("{ foo }"), "import 绑定应已改最终名");

  const dir = writeRepo(FILE_LEVEL_FILES);
  try {
    const applied = await applyCleanupPlan(dir, plan);
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.residue, []);
    assert.ok(!existsSync(join(dir, "src/foo.mjs")), "文件级候选整文件移入接线模块，不产生 foo.mjs");
    assert.ok(!existsSync(join(dir, "src/foo__a.mjs")));
    assert.ok(!existsSync(join(dir, "src/foo__b.mjs")));
    assert.ok(!existsSync(join(dir, "src/foo__b.test.mjs")));
    const survived = readdirSync(join(dir, "src")).sort();
    assert.deepEqual(survived, ["app.mjs", "foo.test.mjs", "router.mjs"]);
    for (const name of survived) {
      const text = readFileSync(join(dir, "src", name), "utf8");
      assertParsesCleanly(text, "src/" + name);
      assert.ok(!/__a\b|__b\b/.test(text), "src/" + name + " 存在候选后缀残留");
    }
    assert.deepEqual(defaultCleanupVerify(dir, plan.retiredCandidates), []);
    const routerModule = await import("file://" + join(dir, "src/router.mjs"));
    assert.equal(routerModule.foo(2), 4, "选中候选 a 的行为（翻倍）应在接线点生效");
    assert.equal(routerModule.run(2), 5, "同模块其余函数经最终名调用应保持行为");
    const testModule = await import("file://" + join(dir, "src/foo.test.mjs"));
    assert.ok(typeof testModule === "object");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[合同 §5.6#3] 清理：同文件标识符级双变体——选中 a 后最终名声明就位、落选消失、消费方不受影响", async () => {
  const plan = buildCleanupPlan({ filesMap: IDENTIFIER_LEVEL_FILES, candidates: ["a", "b"], selectedId: "a" });
  assert.equal(plan.ok, true, JSON.stringify(plan.problems));
  assert.deepEqual(plan.fileOps.deleteFiles, []);
  const featureEntry = plan.fileOps.writeFiles.find((entry) => entry.path === "src/feature.mjs");
  assert.ok(featureEntry !== undefined, "共享文件应有计划内写入");
  const feature = featureEntry?.content ?? "";
  assert.ok(feature.includes("export function zap(x) {\n  return x * 2;\n}"), "最终名声明应保留选中候选 a 的函数体");
  assert.ok(feature.includes("export function bar(x)"), "同文件无关声明应保留");
  assert.ok(!feature.includes("zap__"), "落选变体与路由应全部消失");
  assert.equal(plan.fileOps.writeFiles.find((entry) => entry.path === "src/use.mjs"), undefined, "消费方模块无需改动");

  const dir = writeRepo(IDENTIFIER_LEVEL_FILES);
  try {
    await applyCleanupPlan(dir, plan);
    const text = readFileSync(join(dir, "src/feature.mjs"), "utf8");
    assertParsesCleanly(text, "src/feature.mjs");
    const featureModule = await import("file://" + join(dir, "src/feature.mjs"));
    assert.equal(featureModule.zap(2), 4, "选中候选 a 的行为（翻倍）");
    assert.equal(featureModule.bar(2), 3, "无关声明行为不变");
    const useModule = await import("file://" + join(dir, "src/use.mjs"));
    assert.equal(useModule.out(2), 4, "消费方经最终名引用行为不变");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[合同 §5.6#7] 清理引用矩阵：package.json 入口改写 / 落选入口判红 / 测试配置 glob 元素删除", () => {
  const withPackage = buildCleanupPlan({
    filesMap: {
      ...FILE_LEVEL_FILES,
      "package.json": '{\n  "name": "w8-sample",\n  "main": "./src/foo__a.mjs",\n  "exports": {\n    ".": "./src/router.mjs"\n  },\n  "scripts": {\n    "test": "node --test src/foo__b.test.mjs"\n  }\n}\n',
      "vitest.config.mjs": 'import { defineConfig } from "vitest/config";\n\nexport default defineConfig({\n  test: {\n    include: ["src/**/*.test.mjs", "src/foo__b.test.mjs", "src/foo__a.test.mjs"],\n  },\n});\n',
    },
    candidates: ["a", "b"],
    selectedId: "a",
  });
  assert.equal(withPackage.ok, true, JSON.stringify(withPackage.problems));
  const packageEntry = withPackage.fileOps.writeFiles.find((entry) => entry.path === "package.json");
  assert.ok(packageEntry !== undefined, "package.json 应有改写");
  const packageText = packageEntry?.content ?? "";
  assert.ok(packageText.includes('"main": "./src/router.mjs"'), "main 指向选中候选文件时应改指接线模块");
  const entryPart = packageText.slice(0, packageText.indexOf('"scripts"'));
  assert.ok(!entryPart.includes("foo__"), "package.json 入口（main / exports）不应残留候选后缀路径");
  assert.ok(withPackage.manualReview.some((entry) => entry.file === "package.json" && entry.text.includes("foo__b.test.mjs")), "scripts.test 字面量只报告不盲改");
  const configEntry = withPackage.fileOps.writeFiles.find((entry) => entry.path === "vitest.config.mjs");
  assert.ok(configEntry !== undefined, "测试配置应有改写");
  const configText = configEntry?.content ?? "";
  assert.ok(configText.includes('"src/**/*.test.mjs"'), "不含后缀的通配项保持不动");
  assert.ok(configText.includes('"src/foo.test.mjs"'), "选中候选测试文件元素应改指新路径");
  assert.ok(!configText.includes("foo__b"), "落选文件元素应删除");

  const loserEntry = buildCleanupPlan({
    filesMap: {
      ...FILE_LEVEL_FILES,
      "package.json": '{\n  "name": "w8-sample",\n  "exports": {\n    "./lost": "./src/foo__b.mjs"\n  }\n}\n',
    },
    candidates: ["a", "b"],
    selectedId: "a",
  });
  assert.equal(loserEntry.ok, false);
  assert.ok(loserEntry.problems.some((entry) => entry.code === "PACKAGE_LOSER_REFERENCE"));
  assert.deepEqual(loserEntry.fileOps.writeFiles, []);
});

test("[合同 §5.6#7] 清理：非 TS 字符串字面量引用只报告不盲改（manualReview）", () => {
  const plan = buildCleanupPlan({
    filesMap: {
      ...IDENTIFIER_LEVEL_FILES,
      "src/notes.mjs": 'export const loserFileName = "zap__b.mjs";\nexport const loserVariant = "zap__b";\n',
    },
    candidates: ["a", "b"],
    selectedId: "a",
  });
  assert.equal(plan.ok, true, "字符串字面量是报告项，不判红：" + JSON.stringify(plan.problems));
  assert.ok(plan.manualReview.some((entry) => entry.file === "src/notes.mjs" && entry.text === "zap__b.mjs"));
  assert.ok(plan.manualReview.some((entry) => entry.file === "src/notes.mjs" && entry.text === "zap__b"));
  const notes = plan.fileOps.writeFiles.find((entry) => entry.path === "src/notes.mjs");
  assert.ok(notes === undefined || notes.content.includes('"zap__b.mjs"'), "字符串字面量不得盲改");
});

test("[合同 §3.4.4] applyCleanupPlan：ok=false 的计划拒绝执行", async () => {
  const badPlan = buildCleanupPlan({
    filesMap: {
      "src/feature.mjs": "export function zap(x) {\n  return x + 1;\n}\n\nexport function zap__a(x) {\n  return x * 2;\n}\n",
    },
    candidates: ["a"],
    selectedId: "a",
  });
  assert.equal(badPlan.ok, false);
  const dir = writeRepo({ "src/feature.mjs": "export function zap(x) {\n  return x + 1;\n}\n" });
  try {
    await assert.rejects(() => applyCleanupPlan(dir, badPlan), /ok ≠ true/);
    const text = readFileSync(join(dir, "src/feature.mjs"), "utf8");
    assert.equal(text, "export function zap(x) {\n  return x + 1;\n}\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[合同 §3.4.4] applyCleanupPlan：验证不过回滚——磁盘逐字节恢复、无临时文件与新建文件残留", async () => {
  const plan = buildCleanupPlan({ filesMap: FILE_LEVEL_FILES, candidates: ["a", "b"], selectedId: "a" });
  assert.equal(plan.ok, true);
  const dir = writeRepo(FILE_LEVEL_FILES);
  try {
    /** @type {Record<string, string>} */
    const before = {};
    for (const [rel, text] of Object.entries(FILE_LEVEL_FILES)) before[rel] = text;
    let rollbackMessage = "";
    try {
      await applyCleanupPlan(dir, plan, { verify: () => ["模拟残留：src/foo.mjs"] });
    } catch (cause) {
      rollbackMessage = cause instanceof Error ? cause.message : String(cause);
    }
    assert.ok(rollbackMessage.includes("已回滚到落盘前快照"), "验证失败应抛错并回滚：" + rollbackMessage);
    for (const [rel, text] of Object.entries(before)) {
      assert.equal(readFileSync(join(dir, rel), "utf8"), text, rel + " 回滚后应逐字节恢复原样");
    }
    const leftovers = readdirSync(join(dir, "src")).filter((name) => name.includes(".trellis-"));
    assert.deepEqual(leftovers, [], "不应有清理临时文件残留");
    assert.ok(!existsSync(join(dir, "src/foo.test.mjs")), "回滚后不应留下新建文件");
    const residueProbe = defaultCleanupVerify(dir, plan.retiredCandidates);
    assert.ok(residueProbe.length > 0, "回滚后原仓仍含候选后缀（残留扫描可探出）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
