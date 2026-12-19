// 规格模块加载与 schema 校验的正反例、纯层序遍历顺序、notImplemented 扫描。
// 只驱动本模块（lib/spec-contract.mjs），不碰仓库其他模块与 scripts/tests/。

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  coverageProblems,
  enumerateGlob,
  flattenLayers,
  globHitProblems,
  isUnderPath,
  loadSpec,
  matchesAnyPath,
  normalizeRelPath,
  registrationOrderProblems,
  scanNotImplemented,
  SpecError,
  validateLayersModule,
  validateTestsModule,
} from "../lib/spec-contract.mjs";
import { cleanup, makeGitRepo, makeSpecDir, VALID_LAYERS, VALID_TESTS } from "./helpers.mjs";

test("合法规格可加载，cases 保持登记顺序", async () => {
  const { root, specDir } = makeSpecDir();
  try {
    const spec = await loadSpec(specDir);
    assert.deepEqual(spec.taskRoots, ["src/"]);
    assert.equal(spec.lockedGlobs.length, 0);
    assert.equal(spec.cases.length, 2);
    assert.deepEqual(spec.cases.map((c) => c.id), ["C1", "C2"]);
    assert.equal(spec.cases[0]["上限cpu"], "unknown");
  } finally {
    cleanup(root);
  }
});

test("layers.mjs 缺导出被拒", async () => {
  const { root, specDir } = makeSpecDir({ "layers.mjs": "export const layers = [[{ id: \"a\", goal: \"g\" }]];", "tests.mjs": VALID_TESTS });
  try {
    await assert.rejects(loadSpec(specDir), (err) => err instanceof SpecError && /缺导出 taskRoots/.test(err.message));
  } finally {
    cleanup(root);
  }
});

test("layers 非层级数组（对象形态）被拒", () => {
  const mod = { ...brokenLayers([[{ id: "a", goal: "g" }]]), layers: { x: 1 } };
  assert.throws(
    () => validateLayersModule(mod),
    (err) => err instanceof SpecError && /layers 必须是非空层级数组/.test(err.message),
  );
});

test("节点缺 id 与缺 goal 被拒", () => {
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ goal: "g" }]])),
    (err) => err instanceof SpecError && /缺非空字符串 id/.test(err.message),
  );
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ id: "a" }]])),
    (err) => err instanceof SpecError && /缺非空字符串 goal/.test(err.message),
  );
});

test("重复节点 id 被拒（跨层同名也算重复）", () => {
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ id: "a", goal: "g" }], [{ id: "a", goal: "g" }]])),
    (err) => err instanceof SpecError && /节点 id 重复：a/.test(err.message),
  );
});

test("空层与空层级数组被拒", () => {
  assert.throws(() => validateLayersModule(brokenLayers([[]])), (err) => err instanceof SpecError && /layers\[0\] 必须是非空节点数组/.test(err.message));
  assert.throws(() => validateLayersModule(brokenLayers([])), (err) => err instanceof SpecError && /layers 必须是非空层级数组/.test(err.message));
});

test("taskRoots 空数组被拒；lockedGlobs 空数组合法（D2）", () => {
  assert.throws(
    () => validateLayersModule({ ...brokenLayers([[{ id: "a", goal: "g" }]]), taskRoots: [] }),
    (err) => err instanceof SpecError && /taskRoots 必须是非空字符串数组/.test(err.message),
  );
  assert.doesNotThrow(() => validateLayersModule(brokenLayers([[{ id: "a", goal: "g" }]])));
});

test("节点可选字段类型错误被拒", () => {
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ id: "a", goal: "g", writes: [] }]])),
    (err) => err instanceof SpecError && /writes 须为非空字符串或非空字符串数组/.test(err.message),
  );
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ id: "a", goal: "g", resources: "fs" }]])),
    (err) => err instanceof SpecError && /resources 须为字符串数组/.test(err.message),
  );
  assert.throws(
    () => validateLayersModule(brokenLayers([[{ id: "a", goal: "g", status: 3 }]])),
    (err) => err instanceof SpecError && /status 须为字符串/.test(err.message),
  );
});

test("tests.mjs：case 缺 id / 缺 命令 / 重复 id 被拒", () => {
  const mod = { testGlobs: ["test/**"], cases: [{ 命令: "x" }, { id: "a" }, { id: "a", 命令: "y" }] };
  assert.throws(
    () => validateTestsModule(mod),
    (err) => {
      assert.match(err.message, /cases\[0\] 缺非空字符串 id/);
      assert.match(err.message, /cases\[1\]（a）缺非空字符串 命令/);
      assert.match(err.message, /case id 重复：a/);
      return err instanceof SpecError;
    },
  );
});

test("tests.mjs：上限字段类型与 unknown 字面值", () => {
  const base = { testGlobs: ["test/**"], cases: [{ id: "c1", 命令: "x" }] };
  assert.doesNotThrow(() => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 上限cpu: "unknown", 上限wall: 0 }] }));
  assert.throws(
    () => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 上限cpu: "fast" }] }),
    (err) => err instanceof SpecError && /上限cpu 须为 ≥0 的数字或字面值 "unknown"/.test(err.message),
  );
  assert.throws(
    () => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 上限wall: "100" }] }),
    (err) => err instanceof SpecError && /上限wall 须为 ≥0 的数字/.test(err.message),
  );
  assert.throws(
    () => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 超时: 0 }] }),
    (err) => err instanceof SpecError && /超时 须为 >0 的数字/.test(err.message),
  );
});

test("tests.mjs：testGlobs 与 cases 空数组被拒", () => {
  assert.throws(
    () => validateTestsModule({ testGlobs: [], cases: [{ id: "c1", 命令: "x" }] }),
    (err) => err instanceof SpecError && /testGlobs 必须是非空字符串数组/.test(err.message),
  );
  assert.throws(
    () => validateTestsModule({ testGlobs: ["test/**"], cases: [] }),
    (err) => err instanceof SpecError && /cases 必须是非空数组/.test(err.message),
  );
});

test("纯层序遍历：逐层顺序拼接，不做任何重排", () => {
  const layers = [
    [{ id: "a1", goal: "g" }, { id: "a2", goal: "g" }],
    [{ id: "b1", goal: "g" }],
    [{ id: "c1", goal: "g" }, { id: "c2", goal: "g" }, { id: "c3", goal: "g" }],
  ];
  assert.deepEqual(flattenLayers(layers).map((n) => n.id), ["a1", "a2", "b1", "c1", "c2", "c3"]);
});

test("flattenLayers 拒绝非数组与缺 id 节点", () => {
  assert.throws(() => flattenLayers("x"), (err) => err instanceof SpecError);
  assert.throws(() => flattenLayers([[{}]]), (err) => err instanceof SpecError && /缺非空字符串 id/.test(err.message));
});

test("notImplemented 扫描：只认字面标记，其余 status 不冒充", () => {
  const layers = [
    [{ id: "a", goal: "g", status: "notImplemented" }, { id: "b", goal: "g", status: "NotImplemented" }],
    [{ id: "c", goal: "g", status: "todo" }, { id: "d", goal: "g" }],
  ];
  assert.deepEqual(scanNotImplemented(layers), ["a"]);
});

test("形态值域：只认 真机/轻量，缺省与两合法值放行，其余拒", () => {
  const base = { testGlobs: ["test/**"], cases: [{ id: "c1", 命令: "x" }] };
  assert.doesNotThrow(() => validateTestsModule(base));
  assert.doesNotThrow(() => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 形态: "真机" }] }));
  assert.throws(
    () => validateTestsModule({ ...base, cases: [{ id: "c1", 命令: "x", 形态: "mock" }] }),
    (err) => err instanceof SpecError && /形态 须为 "真机" 或 "轻量"/.test(err.message),
  );
});

// ---------- 层覆盖核对（C2） ----------

const CHAINED_LAYERS = [
  [{ id: "contract", goal: "定契约" }, { id: "gate", goal: "定门禁形态" }],
  [
    { id: "registry", goal: "承接 contract：注册表" },
    { id: "gate-impl", goal: "承接 gate 与 contract：核对器" },
  ],
  [{ id: "report", goal: "承接 registry 与 gate-impl：报告生成" }],
];

test("层覆盖：全链承接的层级无红", () => {
  assert.deepEqual(coverageProblems(CHAINED_LAYERS), []);
});

test("层覆盖：父目标无承接被报出（下层 goal 无一引用该 id）", () => {
  const layers = [
    [{ id: "contract", goal: "g" }, { id: "orphan", goal: "孤目标" }],
    [{ id: "ok", goal: "承接 contract" }],
  ];
  const problems = coverageProblems(layers);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /父目标无承接：节点 orphan（层 0）/);
  assert.match(problems[0], /覆盖/);
});

test("层覆盖：子节点无来源被报出（goal 不引用上一层任何 id）", () => {
  const layers = [
    [{ id: "contract", goal: "g" }],
    [{ id: "loose", goal: "实现注册表（不写上层引用）" }],
  ];
  const problems = coverageProblems(layers);
  // 同一样本双向都断：loose 无来源；contract 作为父目标也无人承接——缺口从来是成对暴露的
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /子节点无来源：节点 loose（层 1）/);
  assert.match(problems.join("\n"), /父目标无承接：节点 contract（层 0）/);
});

test("层覆盖：词边界判定——「承接 contractx」不冒充引用 contract；同形子串中间出现也不算", () => {
  const layers = [
    [{ id: "contract", goal: "g" }],
    [{ id: "evil", goal: "承接 contractx" }],
  ];
  const problems = coverageProblems(layers);
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /子节点无来源：节点 evil/);
  assert.match(problems.join("\n"), /父目标无承接：节点 contract/);
});

test("层覆盖：跳层引用不算承接（每层只承接上一层，G4）", () => {
  const layers = [
    [{ id: "contract", goal: "g" }],
    [{ id: "mid", goal: "占位层" }],
    [{ id: "leaf", goal: "承接 contract（跳过了 mid）" }],
  ];
  const problems = coverageProblems(layers);
  assert.match(problems.join("\n"), /父目标无承接：节点 contract/);
  assert.match(problems.join("\n"), /子节点无来源：节点 mid/);
});

// ---------- G12 登记顺序核对（C10） ----------

test("G12：trunk 行在前、领域行在后的登记顺序无红", () => {
  const cases = [
    { id: "E1", 命令: "x", 关联层: "trunk" },
    { id: "E2", 命令: "x", 关联层: "e2e" },
    { id: "D1", 命令: "x", 关联层: "contract" },
    { id: "D2", 命令: "x", 关联层: "domain" },
  ];
  assert.deepEqual(registrationOrderProblems(cases), []);
});

test("G12：领域行先于 trunk 行（反序）报红并点名两行下标", () => {
  const cases = [
    { id: "D1", 命令: "x", 关联层: "contract" },
    { id: "E1", 命令: "x", 关联层: "trunk" },
  ];
  const problems = registrationOrderProblems(cases);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /登记顺序违反 G12：E2E\/trunk 行「E1」（下标 1，关联层 trunk）出现在领域流程行「D1」（下标 0/);
  assert.match(problems[0], /顺序/);
});

test("G12：多个 trunk 行散落在领域行之后时逐行报红", () => {
  const cases = [
    { id: "D1", 命令: "x", 关联层: "contract" },
    { id: "E1", 命令: "x", 关联层: "trunk" },
    { id: "E2", 命令: "x", 关联层: "e2e" },
  ];
  const problems = registrationOrderProblems(cases);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /「E1」（下标 1/);
  assert.match(problems[1], /「E2」（下标 2/);
});

test("G12：缺关联层的行无法分类，报红不静默放行", () => {
  const cases = [{ id: "X1", 命令: "x" }];
  const problems = registrationOrderProblems(cases);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /cases\[0\]（X1）缺 关联层/);
});

// ---------- glob 枚举与命中核对（D2） ----------

test("enumerateGlob：单星不跨目录、双星跨零或多层、问号单字符，含未跟踪不含被忽略", () => {
  const repo = makeGitRepo({
    files: {
      "lib/a.mjs": "1",
      "lib/deep/b.mjs": "2",
      "src/ab.mjs": "3",
      "src/ignored.mjs": "4",
    },
    ignored: ["src/ignored.mjs"],
  });
  try {
    const top = enumerateGlob("lib/*.mjs", { cwd: repo.root });
    assert.deepEqual(top.files.sort(), ["lib/a.mjs"]);
    const all = enumerateGlob("lib/**/*.mjs", { cwd: repo.root });
    // ** 匹配零层或多层：lib/a.mjs 与 lib/deep/b.mjs 都要进来（已跟踪 + 未跟踪两条路都取到）
    assert.deepEqual(all.files, ["lib/a.mjs", "lib/deep/b.mjs"]);
    const q = enumerateGlob("src/a?.mjs", { cwd: repo.root }); // ? 恰好一个字符：a?.mjs 中 ab.mjs、不中不存在
    assert.deepEqual(q.files, ["src/ab.mjs"]);
    const ignored = enumerateGlob("src/*.mjs", { cwd: repo.root });
    assert.deepEqual(ignored.files, ["src/ab.mjs"]);
  } finally {
    repo.cleanup();
  }
});

test("globHitProblems：命中 0 的条目逐条点名；git 不可用仓出枚举失败", () => {
  const repo = makeGitRepo({ files: { "lib/a.mjs": "1" } });
  try {
    const ok = globHitProblems("lockedGlobs", ["lib/*.mjs", "lib/**/*.mjs"], { cwd: repo.root });
    assert.deepEqual(ok, []);
    const miss = globHitProblems("lockedGlobs", ["lib/*.mjs", "nope/**/*.mjs"], { cwd: repo.root });
    assert.equal(miss.length, 1);
    assert.match(miss[0], /lockedGlobs 的 glob 未命中任何文件：nope\/\*\*\/\*\.mjs/);
  } finally {
    repo.cleanup();
  }
  const outside = mkdtempSync(join(tmpdir(), "tp-dev-nogit-"));
  try {
    const fail = globHitProblems("testGlobs", ["**"], { cwd: outside });
    assert.equal(fail.length, 1);
    assert.match(fail[0], /testGlobs 枚举失败/);
  } finally {
    cleanup(outside);
  }
});

// ---------- 任务根 / 禁改路径前缀匹配 ----------

test("normalizeRelPath：反斜杠、./ 前缀、尾部斜杠、绝对路径拒绝、点号 = 仓库根", () => {
  assert.equal(normalizeRelPath("src\\a.mjs"), "src/a.mjs");
  assert.equal(normalizeRelPath("./src/a.mjs"), "src/a.mjs");
  assert.equal(normalizeRelPath("src/"), "src");
  assert.equal(normalizeRelPath("/abs/path"), null);
  assert.equal(normalizeRelPath(""), null);
  assert.equal(normalizeRelPath("."), "");
});

test("isUnderPath：段级前缀——同前缀兄弟目录不误匹配；禁改文件按整路径等于匹配", () => {
  assert.equal(isUnderPath("skills/self/dev-workflow/tree-plant-dev/lib/x.mjs", "skills/self/dev-workflow/tree-plant-dev"), true);
  assert.equal(isUnderPath("skills/self/dev-workflow/tree-plant-dev-evil/x.mjs", "skills/self/dev-workflow/tree-plant-dev"), false);
  assert.equal(isUnderPath("README.md", "README.md"), true);
  assert.equal(isUnderPath("docs/README.md", "README.md"), false);
  assert.equal(isUnderPath("any.mjs", "."), true);
  assert.equal(isUnderPath("/abs/x", "src"), false);
});

test("matchesAnyPath：多根白名单与黑名单同一语义", () => {
  const roots = ["src/", "README.md"];
  assert.equal(matchesAnyPath("src/a/b.mjs", roots), true);
  assert.equal(matchesAnyPath("README.md", roots), true);
  assert.equal(matchesAnyPath("test/a.mjs", roots), false);
  assert.equal(matchesAnyPath("x", []), false);
});

function brokenLayers(layers) {
  return { layers, taskRoots: ["src/"], forbiddenPaths: [], lockedGlobs: [], sourceRefs: [] };
}
