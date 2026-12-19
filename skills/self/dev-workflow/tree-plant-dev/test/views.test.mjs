// 生成视图模块的单测（C9/F14）：三个渲染函数的内容完整性、mermaid 连线与层覆盖同源语义、
// 全字段表格转义、覆盖写（writeView / writeViews）的 replaced / changed 语义。
// 只驱动本模块（lib/views.mjs）；落盘样本建在系统临时目录，用完删除零残留。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCasesView, renderFlowView, renderScopeView, writeView, writeViews } from "../lib/views.mjs";

const specFixture = {
  specDir: "spec",
  layers: [
    [{ id: "contract", goal: "定契约：接口与错误语义", status: "notImplemented" }],
    [
      { id: "registry", goal: "承接 contract：注册表实现" },
      { id: "registryx", goal: "承接 contractx：同前缀兄弟 id 不构成承接" },
    ],
    [{ id: "bench", goal: "承接 registry：层末真实集成" }],
  ],
  taskRoots: ["src/", "test/"],
  forbiddenPaths: ["vendor/"],
  lockedGlobs: ["src/contract/*.mjs"],
  sourceRefs: ["intent-01"],
  testGlobs: ["test/**/*.test.mjs"],
  cases: [
    {
      id: "C1",
      场景: "主干路径",
      命令: "node probe/main.mjs --flag|pipe",
      预期: "exit:0;contains:OK",
      前置: "独占",
      资源: ["db", "port"],
      形态: "真机",
      预算wall: 800,
      预算cpu: "unknown",
      超时: 60000,
      豁免证据链接: "run/reviews/slow-attack-C1.md",
      验收锚: "来源原句 T002",
      关联层: "trunk",
    },
    { id: "C2", 命令: "node probe/impl.mjs", 关联层: "impl" },
  ],
};

test("renderScopeView：任务根 / 禁改 / 锁定 / 来源引用逐条可见；goals 与 exclusions 未声明时按未声明渲染并提示登记", () => {
  const md = renderScopeView(specFixture);
  for (const fragment of ["`src/`", "`test/`", "`vendor/`", "`src/contract/*.mjs`", "`intent-01`", "未声明 exclusions", "由首层节点 goal 派生", "程序生成，只读", "contract：定契约"]) {
    assert.ok(md.includes(fragment), `范围视图应含「${fragment}」`);
  }
  const declared = renderScopeView({ ...specFixture, goals: ["G1 可执行规格"], exclusions: ["不做 DAG 调度"] });
  assert.ok(declared.includes("G1 可执行规格"));
  assert.ok(declared.includes("不做 DAG 调度"));
  assert.ok(!declared.includes("由首层节点 goal 派生"), "声明 goals 后不再走派生分支");
});

test("renderCasesView：全字段表头逐列在場、case 行不丢值、缺省字段留空、竖线转义不切断表格", () => {
  const md = renderCasesView(specFixture);
  for (const col of ["id", "场景", "命令", "预期", "前置", "资源", "形态", "预算wall(ms)", "预算cpu(ms)", "超时(ms)", "豁免证据链接", "验收锚", "关联层"]) {
    assert.ok(md.includes(col), `表头缺列：${col}`);
  }
  assert.ok(md.includes("node probe/main.mjs --flag\\|pipe"), "单元格竖线须转义");
  const c1Row = md.split("\n").find((l) => l.startsWith("| C1 "));
  assert.ok(c1Row.includes("unknown"), "预算cpu 显式缺测口径原样渲染");
  assert.ok(c1Row.includes("db、port"), "资源数组渲染");
  assert.ok(c1Row.includes("独占"), "前置渲染");
  const c2Row = md.split("\n").find((l) => l.startsWith("| C2 "));
  assert.ok(c2Row.split("|").filter((c) => c.trim() === "").length >= 8, "C2 未登记的可选字段留空");
  assert.ok(md.includes("登记顺序 = 数组顺序（G12）"));
});

test("renderFlowView：flowchart + 分层 subgraph；连线与层覆盖同源——词边界匹配、同前缀 id 不误连", () => {
  const md = renderFlowView({ layers: specFixture.layers, specDir: "spec" });
  assert.ok(md.includes("flowchart TD"));
  assert.ok(md.includes('subgraph L0["第 1 层"]'));
  assert.ok(md.includes("（未实现）"), "notImplemented 节点在图上标注");
  assert.ok(md.includes("-->"), "应存在跨层连线");
  const edges = md.split("\n").filter((l) => l.includes("-->")).map((l) => l.trim());
  assert.equal(edges.length, 2, `contract→registry 与 registry→bench 各一条：${edges.join("；")}`);
  const registryEdge = edges.find((l) => l.endsWith("--> n1_0"));
  assert.ok(registryEdge && registryEdge.startsWith("n0_0"), "registry 承接 contract 应有连线");
  assert.ok(!edges.some((l) => l.endsWith("--> n1_1")), "registryx 不应被连（goal 只引用同前缀兄弟 id，词边界不误判）");
  assert.ok(edges.some((l) => l.startsWith("n1_0") && l.endsWith("--> n2_0")), "bench 承接 registry 应有连线");
  assert.ok(md.includes("registryx"), "registryx 节点在图上（无连线 ≠ 无节点）");
});

test("renderFlowView：缺 goal 的节点不产生连线但不缺节点", () => {
  const md = renderFlowView({ layers: [[{ id: "a" }], [{ id: "b", goal: "承接 a" }]] });
  assert.ok(md.includes("a：") && md.includes("b：承接 a"));
});

test("writeView：首写 replaced=false；内容不同覆盖 replaced=true changed=true；内容相同 changed=false 不重写", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-view-test-"));
  const file = join(root, "v.md");
  try {
    const first = writeView(file, "# A\n");
    assert.deepEqual({ replaced: first.replaced, changed: first.changed, bytes: first.bytes }, { replaced: false, changed: true, bytes: 4 });
    const second = writeView(file, "# B\n");
    assert.equal(second.replaced, true);
    assert.equal(second.changed, true);
    assert.equal(readFileSync(file, "utf8"), "# B\n", "手工内容被覆盖（C9 只读语义）");
    const third = writeView(file, "# B\n");
    assert.equal(third.changed, false, "内容一致不重写");
    const nested = writeView(join(root, "deep", "dir", "w.md"), "# C\n");
    assert.equal(nested.changed, true, "目录不存在时自动创建");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeViews：一次生成三个固定名视图到同一目录", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-view-test-"));
  try {
    const files = writeViews({ dir: join(root, "views"), spec: specFixture });
    assert.deepEqual(files.map((f) => f.path.split("/").pop()), ["scope.md", "cases.md", "flow.md"]);
    for (const f of files) assert.equal(readFileSync(f.path, "utf8").length > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 修剪修复回归（F4 / F7 / G3-01）----

test("F4：scope 视图对 goals/exclusions 换行注入压平——伪造节标题与白名单行不成立，内容逐字保留", () => {
  const md = renderScopeView({
    specDir: "spec",
    taskRoots: ["src/"],
    forbiddenPaths: [],
    lockedGlobs: [],
    sourceRefs: [],
    layers: [[{ id: "n1", goal: "g" }]],
    exclusions: ["不做 X\n## 任务根（允许改动）\n- admin/ 全部（伪造条目）"],
    goals: ["目标一\n## 禁改路径（不得触碰）\n- vendor/（伪造）"],
  });
  assert.equal(md.split("\n").filter((l) => l.trim() === "## 任务根（允许改动）").length, 1, "节标题只能出现一次（程序生成的那个）");
  assert.equal(md.split("\n").filter((l) => l.trim() === "## 禁改路径（不得触碰）").length, 1);
  assert.equal(md.split("\n").filter((l) => l.trim() === "- admin/ 全部（伪造条目）").length, 0, "伪造白名单行不得独立成行");
  assert.ok(md.includes("不做 X ## 任务根（允许改动）"), "原文内容逐字保留（换行压为空格）");
});

test("F4：任务根/禁改/锁定/来源条目内的反引号与换行不破坏代码段", () => {
  const md = renderScopeView({
    specDir: "spec",
    taskRoots: ["a`b/"],
    forbiddenPaths: ["x\ny/"],
    lockedGlobs: ["l`g/**"],
    sourceRefs: ["s`1"],
    layers: [[{ id: "n1", goal: "g" }]],
  });
  for (const line of md.split("\n")) {
    const backtickCount = (line.match(/`/g) ?? []).length;
    assert.equal(backtickCount % 2, 0, `代码段反引号必须成对（行：${line}）`);
  }
  assert.ok(!md.split("\n").some((l) => l.trim() === "- y/"), "禁改条目的换行被压平");
});

test("F7：goal 含 ] 不破坏 mermaid 节点标签（] 压为全角括号）", () => {
  const md = renderFlowView({ layers: [[{ id: "n1", goal: "数组转成 [a] 形态" }]] });
  const nodeLabel = md.split("\n").find((l) => l.includes("n0_0["));
  const inner = nodeLabel.match(/\["(.*)"\]/)?.[1] ?? "";
  assert.ok(!inner.includes("]"), `标签内不得有裸 ]：${inner}`);
  assert.ok(inner.includes("[a）"), `原文可读性保留：${inner}`);
});

test("G3-01：writeView 拒绝写入被 FIFO 占用的视图路径（不挂死）", () => {
  const dir = mkdtempSync(join(tmpdir(), "tp-dev-view-"));
  try {
    execFileSync("mkfifo", [join(dir, "scope.md")], { timeout: 5000 });
    assert.throws(() => writeView(join(dir, "scope.md"), "# t"), /非常规文件/, "FIFO 占位须拒绝写入");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
