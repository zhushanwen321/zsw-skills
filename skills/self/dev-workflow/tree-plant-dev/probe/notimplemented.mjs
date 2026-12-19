// C3 探针（轻量，进程内驱动 + 真实子进程）：断言含 notImplemented 节点的运行验收不计通过——
// ① 缺失样本（含 notImplemented 标记）：前面各层照常执行与集成核对，标记所在层拒绝，理由含「未实现」，exit 1；
// ② 完整样本（全实现 + 真实产物集成核对）：全层执行、集成核对通过、passed=true，exit 0。
// 为什么正反两向：只验红的探针，把一切运行都判不通过的坏执行器也能通过。
// 节点执行走真实子进程（runWithTimes 包 sh 命令写产物文件），集成核对查真实产物文件是否在场——
// 不是 mock：命令失败或产物缺失都会让样本红。规格样本走真实 loadSpec 路径（模块加载 + schema 校验）。
// 样本建在系统临时目录，每个样本先算完并在 finally 里清理、再统一打印退出——process.exit 不执行
// finally，退出必须在清理之后（上枝教训：try 块内 exit 每次泄漏临时目录）。
// 用法：node probe/notimplemented.mjs --fixture fixtures/unimplemented（--fixture 值按验收表原样传入）

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSpec } from "../lib/spec-contract.mjs";
import { runLayers, runWithTimes } from "../lib/executor.mjs";

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/unimplemented）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "unimplemented") {
  die("用法：node probe/notimplemented.mjs --fixture fixtures/unimplemented", "样本由探针自建，--fixture 只认验收表登记的 fixtures/unimplemented");
}

// 两份样本共用同一层级结构；withMarker 决定末层节点是否带 notImplemented 标记
const LAYERS_SOURCE = (withMarker) => `export const layers = [
  [
    { id: "writer-a", goal: "写产物 a" },
    { id: "writer-b", goal: "写产物 b" },
  ],
  [
    { id: "final", goal: "承接 writer-a 与 writer-b：汇总产物",${withMarker ? ' status: "notImplemented",' : ""} },
  ],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

const MINIMAL_TESTS = `export const testGlobs = ["test/**"];
export const cases = [{ id: "C1", 命令: "node probe/x.mjs", 关联层: "writer-a" }];
`;

/** 建一个样本（规格目录 + 产物工作目录，都在同一临时根下）并完整跑一遍执行器。
 *  节点 = 真实子进程写产物文件；集成核对 = 查产物文件在场（F9 的最小真实形态）。
 *  返回执行结果；临时根在 finally 里删除，调用方拿不到路径也不留残留。 */
const runSample = async (withMarker) => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-nil-"));
  try {
    const specDir = join(root, "spec");
    const workDir = join(root, "work");
    mkdirSync(specDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(specDir, "layers.mjs"), LAYERS_SOURCE(withMarker));
    writeFileSync(join(specDir, "tests.mjs"), MINIMAL_TESTS);
    const spec = await loadSpec(specDir);
    const productOf = (id) => join(workDir, `${id}.txt`);
    const executeNode = async (node) => {
      const r = await runWithTimes(`printf done > '${productOf(node.id)}'`, { timeoutMs: 5000 });
      if (r.status !== 0) throw new Error(`节点命令 exit ${r.status}：${r.stderr.slice(0, 200)}`);
      return { cpuMs: r.cpuMs };
    };
    const integrateLayer = async (nodes) => {
      const missing = nodes.filter((n) => !existsSync(productOf(n.id)));
      if (missing.length > 0) throw new Error(`真实产物缺失：${missing.map((n) => `${n.id}.txt`).join("、")}`);
    };
    return await runLayers(spec.layers, { executeNode, integrateLayer });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const unimpl = await runSample(true);
const full = await runSample(false);

// ---------- 断言（样本与临时目录都已清理，这里只读结果） ----------

const unimplBad = [];
if (unimpl.passed !== false) unimplBad.push(`含 notImplemented 节点的运行被判 passed=${unimpl.passed}`);
if (!unimpl.reasons.some((r) => r.includes("未实现"))) unimplBad.push(`不通过理由未含「未实现」：${JSON.stringify(unimpl.reasons)}`);
if (!unimpl.notImplemented.includes("final")) unimplBad.push(`notImplemented 清单未含 final：${JSON.stringify(unimpl.notImplemented)}`);
if (unimpl.caseMs.some((row) => row.id === "final")) unimplBad.push("标记节点进了执行记录（标记节点不得执行）");
if (JSON.stringify(unimpl.executed) !== JSON.stringify(["writer-a", "writer-b"])) {
  unimplBad.push(`标记层之前的层没有照常执行：executed=${JSON.stringify(unimpl.executed)}`);
}
if (unimpl.layers[0]?.status !== "passed") unimplBad.push(`第 1 层集成核对未过：${unimpl.layers[0]?.problem ?? "无记录"}`);
if (unimpl.unexecuted.length !== 0 || unimpl.failed.length !== 0) {
  unimplBad.push(`样本出了预期外的状态：unexecuted=${JSON.stringify(unimpl.unexecuted)} failed=${JSON.stringify(unimpl.failed)}`);
}

const fullBad = [];
if (full.passed !== true) fullBad.push(`全实现样本未通过：${JSON.stringify(full.reasons)}`);
if (full.executed.length !== 3) fullBad.push(`全实现样本执行数=${full.executed.length}，应为 3`);
if (full.reasons.length !== 0) fullBad.push(`全实现样本带理由行：${JSON.stringify(full.reasons)}`);
if (full.layers.some((l) => l.status !== "passed")) fullBad.push(`全实现样本有层未过：${JSON.stringify(full.layers.map((l) => [l.index, l.status]))}`);
for (const row of [...unimpl.caseMs, ...full.caseMs]) {
  if (typeof row.ms !== "number" || row.ms < 0) fullBad.push(`执行记录 ${row.id} 的 ms 非法：${row.ms}`);
  if (row.cpuMs !== "unknown" && typeof row.cpuMs !== "number") fullBad.push(`执行记录 ${row.id} 的 cpuMs 非法：${row.cpuMs}`);
}

if (unimplBad.length > 0 || fullBad.length > 0) {
  console.error("缺失样本判定：");
  for (const b of unimplBad) console.error(`  败：${b}`);
  if (unimplBad.length === 0) console.error(`  过：passed=${unimpl.passed}，理由「${unimpl.reasons.join("；")}」`);
  console.error("完整样本判定：");
  for (const b of fullBad) console.error(`  败：${b}`);
  if (fullBad.length === 0) console.error(`  过：passed=${full.passed}，${full.executed.length} 节点全执行`);
  die(
    "未实现检查探针自检失败：执行器行为与 C3 判据不符（上面逐项）",
    "核对 lib/executor.mjs 的 notImplemented 扫描、通过计算与层序拦截",
  );
}

console.log("缺失样本（含 notImplemented）：第 1 层两节点执行并集成核对通过；final 未执行；");
console.log(`  passed=${unimpl.passed}；理由：${unimpl.reasons.join("；")}`);
console.log(
  `完整样本（全实现）：${full.executed.length} 节点全执行、两层集成核对通过，passed=${full.passed}` +
    `（caseMs ${full.caseMs.length} 行，ms+cpuMs 双口径齐备：${full.caseMs.map((r) => `${r.id}=${r.cpuMs}`).join("、")}）`,
);
console.log("未实现检查探针：含未实现节点的运行不计通过、完整运行放行——C3 判据成立，exit 1 为预期红");
process.exit(1);
