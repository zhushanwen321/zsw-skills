// C9 生成视图重生成探针（轻量，进程内驱动）：自建规格样本（loadSpec 真实加载路径）→ 生成三个只读
// 视图落盘 → 手工编辑其中一个视图 → 同路径重新生成 → 断言手工编辑被覆盖丢弃、内容与 freshly
// 渲染逐字一致（C9 判据：exit 0 含「重新生成」）。附内容完整性断言——
// ① 验收表视图含 E2 schema 全字段表头与登记的 case id（列集固定，缺列 = 视图失真）；
// ② 流程图视图含 mermaid flowchart 头与跨层连线（连线与层覆盖核对同源：goal 词边界引用上层 id）；
// ③ 范围确认视图含任务根与禁改路径条目。
// 为什么正反两向都断言：只验「重新生成」字样不验内容恢复的探针，覆盖写坏了也能通过。
// 样本建在系统临时目录，先算完、清理、再打印退出，零残留。
// 用法：node probe/view-regen.mjs --fixture fixtures/view-edited（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSpec } from "../lib/spec-contract.mjs";
import { renderScopeView, renderCasesView, renderFlowView, writeViews } from "../lib/views.mjs";

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "view-edited") {
  die("用法：node probe/view-regen.mjs --fixture fixtures/view-edited", "规格样本由探针自建，--fixture 只认验收表登记的 fixtures/view-edited");
}

const LAYERS = `export const layers = [
  [{ id: "contract", goal: "定契约：供 impl 承接的接口" }],
  [{ id: "impl", goal: "承接 contract：实现注册表" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = ["vendor/"];
export const lockedGlobs = [];
export const sourceRefs = ["intent-01"];
`;
const TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 场景: "主干", 命令: "node probe/main.mjs", 预期: "exit:0", 形态: "真机", 上限wall: 500, 上限cpu: "unknown", 超时: 60000, 关联层: "trunk" },
  { id: "C2", 命令: "node probe/impl.mjs", 上限wall: 300, 关联层: "impl" },
];
`;

const main = async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-view-"));
  const specDir = join(root, "spec");
  const viewsDir = join(root, "run", "views");
  let scopeAfter;
  let firstText;
  let regenResults;
  try {
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "layers.mjs"), LAYERS);
    writeFileSync(join(specDir, "tests.mjs"), TESTS);
    const spec = await loadSpec(specDir);
    spec.specDir = "spec";

    // 首次生成三视图
    regenResults = writeViews({ dir: viewsDir, spec });
    const scopePath = join(viewsDir, "scope.md");
    firstText = readFileSync(scopePath, "utf8");

    // 内容完整性断言（生成即核对，不靠后面回溯）
    const casesText = readFileSync(join(viewsDir, "cases.md"), "utf8");
    const flowText = readFileSync(join(viewsDir, "flow.md"), "utf8");
    const completeness = [];
    for (const col of ["id", "场景", "命令", "预期", "前置", "资源", "形态", "上限wall(ms)", "上限cpu(ms)", "超时(ms)", "豁免证据链接", "验收锚", "关联层"]) {
      if (!casesText.includes(col)) completeness.push(`验收表视图缺字段列：${col}`);
    }
    if (!casesText.includes("C1") || !casesText.includes("C2")) completeness.push("验收表视图缺登记 case id");
    if (!casesText.includes("unknown")) completeness.push('验收表视图丢 上限cpu "unknown" 显式缺测口径');
    if (!flowText.includes("flowchart TD")) completeness.push("流程图视图缺 mermaid flowchart 头");
    if (!flowText.includes("-->")) completeness.push("流程图视图缺跨层连线（goal 词边界引用上层 id）");
    if (!flowText.includes("第 2 层")) completeness.push("流程图视图缺分层 subgraph");
    if (!firstText.includes("`src/`") || !firstText.includes("`vendor/`")) completeness.push("范围确认视图缺任务根或禁改路径条目");
    if (completeness.length > 0) die(`视图内容完整性断言失败：\n- ${completeness.join("\n- ")}`, "核对 lib/views.mjs 的三个渲染函数");

    // 手工编辑范围视图（模拟读者把只读视图当编辑入口）→ 重新生成
    writeFileSync(scopePath, `${firstText}\n手工加的一行：任务根改成 admin/（无效编辑）\n`);
    regenResults = writeViews({ dir: viewsDir, spec });
    scopeAfter = readFileSync(scopePath, "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const fails = [];
  const scopeRegen = regenResults.find((r) => r.path.endsWith("scope.md"));
  if (!scopeRegen.replaced) fails.push("重新生成未走覆盖写路径（replaced=false）");
  if (!scopeRegen.changed) fails.push("重新生成未检测到手工编辑差异（盘上内容与新渲染不同时应覆盖）");
  if (scopeAfter !== firstText) fails.push("重新生成后内容与规格渲染原文不一致（覆盖写没生效或写错文件）");
  if (scopeAfter.includes("手工加的一行")) fails.push("手工编辑在重新生成后仍残留——只读语义被破坏");
  if (!scopeAfter.includes("唯一修改入口") || !scopeAfter.includes("程序生成")) fails.push("重新生成的视图缺只读声明头");
  if (fails.length > 0) {
    die(`生成视图重生成探针自检失败：\n- ${fails.join("\n- ")}`, "核对 lib/views.mjs writeView 的覆盖写与内容一致性");
  }
  console.log("首次生成：范围确认 / 验收表 / 流程图三视图落盘，内容完整性断言通过（全字段表头、case id、mermaid 连线、任务根与禁改条目）");
  console.log("手工编辑 scope.md 后重新生成：覆盖写恢复为规格渲染原文，手工行被丢弃（只读语义成立）");
  console.log("生成视图重生成探针：手工编辑被下次生成覆盖——C9 判据成立，exit 0 含「重新生成」");
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
