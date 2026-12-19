// C11 总耗时预估探针（轻量，进程内驱动）：自建两份规格样本走真实加载路径（loadSpec），跑设计期
// 总耗时预估（lib/estimate.mjs）——
// ① 超预算样本：三案各 400ms，trunk 两案同资源键串行（800ms）+ 枝一案（400ms）= 预排 1200ms，
//   suiteWallBudgetMs 800 → 超支 400ms 必须报红（C11 判据：exit 1 + 输出含「预算」）；
// ② 预算内样本：同一登记、预算 5000 → 预算内（防「全判红」的坏检查）；
// ③ 附带自检：并发预排取最慢链（异键并发 2 → makespan = 最慢一条而非累加）、未配置预算注明、
//   缺预算登记判不可判定。
// 样本建在系统临时目录，finally 删除，零残留；退出协议：先算完、清理、再打印退出（process.exit 不在 try 块内）。
// 用法：node probe/estimate-check.mjs --fixture fixtures/over-budget（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateSuite } from "../lib/estimate.mjs";
import { loadSpec } from "../lib/spec-contract.mjs";

const MIN_LAYERS = `export const layers = [
  [{ id: "contract", goal: "定契约" }],
  [{ id: "impl", goal: "承接 contract" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

// T1/T2 同资源键（trunk 阶段串行：800ms），B1 在枝阶段（400ms）；串行上界 1200ms
const OVER_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "T1", 命令: "node probe/t1.mjs", 预算wall: 400, 资源: "db", 关联层: "trunk" },
  { id: "T2", 命令: "node probe/t2.mjs", 预算wall: 400, 资源: "db", 关联层: "trunk" },
  { id: "B1", 命令: "node probe/b1.mjs", 预算wall: 400, 关联层: "gates" },
];
`;

// 预排用例：无资源键、并发度 2 → trunk 两案并跑，makespan = max(400, 400) = 400 而非累加 800
const PARALLEL_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "T1", 命令: "node probe/t1.mjs", 预算wall: 400, 关联层: "trunk" },
  { id: "T2", 命令: "node probe/t2.mjs", 预算wall: 400, 关联层: "trunk" },
];
`;

// 缺预算登记：G13 要求测试壳登记预期耗时，缺数 = 预估不可判定（不许按 0 计静默出数）
const MISSING_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "T1", 命令: "node probe/t1.mjs", 关联层: "trunk" },
];
`;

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
if (!argFixture || argFixture.split("/").pop() !== "over-budget") {
  die("用法：node probe/estimate-check.mjs --fixture fixtures/over-budget", "样本由探针自建，--fixture 只认验收表登记的 fixtures/over-budget");
}

const buildSpec = (testsSource) => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-est-"));
  const specDir = join(root, "spec");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "layers.mjs"), MIN_LAYERS);
  writeFileSync(join(specDir, "tests.mjs"), testsSource);
  return { root, specDir };
};

const main = async () => {
  const over = buildSpec(OVER_TESTS);
  const within = buildSpec(OVER_TESTS);
  const parallel = buildSpec(PARALLEL_TESTS);
  const missing = buildSpec(MISSING_TESTS);
  let overEst;
  let withinEst;
  let parallelEst;
  let missingEst;
  try {
    overEst = estimateSuite(await loadSpec(over.specDir), { suiteWallBudgetMs: 800 });
    withinEst = estimateSuite(await loadSpec(within.specDir), { suiteWallBudgetMs: 5000 });
    parallelEst = estimateSuite(await loadSpec(parallel.specDir), { concurrency: 2, suiteWallBudgetMs: 500 });
    missingEst = estimateSuite(await loadSpec(missing.specDir), { suiteWallBudgetMs: 800 });
  } finally {
    rmSync(over.root, { recursive: true, force: true });
    rmSync(within.root, { recursive: true, force: true });
    rmSync(parallel.root, { recursive: true, force: true });
    rmSync(missing.root, { recursive: true, force: true });
  }

  // ① 超预算样本：预排 1200ms（trunk 同键串行 800 + 枝 400）、串行上界 1200ms、超支 400ms
  if (overEst.verdict !== "over" || overEst.totalPlannedMs !== 1200 || overEst.budget.overByMs !== 400) {
    die(
      `总耗时预估探针自检失败：超预算样本未按预期判超支\nverdict=${overEst.verdict}，预排=${overEst.totalPlannedMs}，超支=${overEst.budget.overByMs}\n阶段明细：${JSON.stringify(overEst.stages)}`,
      "同资源键串行 + 分阶段累加 + 预算比较的实现有缺口",
    );
  }
  if (overEst.stages[0].stage !== "trunk" || overEst.stages[0].makespanMs !== 800) {
    die(`总耗时预估探针自检失败：trunk 阶段未先行或同键串行预排不对（makespan 应为 400+400=800）\n${JSON.stringify(overEst.stages)}`, "层序分组与资源键串行化有缺口");
  }
  console.log(`超预算样本被拒：${overEst.summary}`);
  console.log(`明细：${overEst.stages.map((s) => `${s.stage} ${s.makespanMs}ms（${s.caseIds.join("+")}）`).join("；")}；超支 ${overEst.budget.overByMs}ms = 预排 ${overEst.totalPlannedMs}ms - 预算 ${overEst.budget.budgetMs}ms`);

  // ② 预算内样本必须放行
  if (withinEst.verdict !== "within" || withinEst.totalPlannedMs !== 1200 || withinEst.problems.length !== 0) {
    die(`总耗时预估探针自检失败：预算内样本被误伤或数字不对\nverdict=${withinEst.verdict}，预排=${withinEst.totalPlannedMs}\n${JSON.stringify(withinEst.problems)}`, "estimateSuite 对预算内判定有缺口");
  }
  console.log(`预算内样本核对通过：${withinEst.summary}`);

  // ③ 并发预排：异键并发 2 → makespan = 最慢链 400（非累加 800）
  if (parallelEst.stages[0].makespanMs !== 400 || parallelEst.totalPlannedMs !== 400) {
    die(`总耗时预估探针自检失败：并发预排未取最慢链（应为 400）\n${JSON.stringify(parallelEst.stages)}`, "并发度预排语义有缺口");
  }
  if (parallelEst.serialUpperBoundMs !== 800 || parallelEst.serial.overBudget !== true || parallelEst.budget.overBudget !== false) {
    die(`总耗时预估探针自检失败：串行上界 800 应超预算 500、预排 400 应在预算内\n${JSON.stringify(parallelEst.serial)} / ${JSON.stringify(parallelEst.budget)}`, "串行上界与预算比较有缺口");
  }
  if (!parallelEst.notes.some((n) => n.includes("并发达成为前提"))) {
    die(`总耗时预估探针自检失败：串行上界超但预排未超时未注明并发前提\n${JSON.stringify(parallelEst.notes)}`, "并发前提注明的口径有缺口");
  }
  console.log(`并发预排核对通过：预排 400ms（最慢链，两案异键并跑）/ 串行上界 800ms——${parallelEst.notes[0]}`);

  // ④ 未配置预算：注明不启用
  const noBudget = estimateSuite(OVER_CASES_UNLOADED, {});
  if (noBudget.verdict !== "no-budget" || !noBudget.notes.some((n) => n.includes("未配置"))) {
    die(`总耗时预估探针自检失败：未配置预算未按 no-budget + 注明处理\n${JSON.stringify(noBudget)}`, "未配置预算口径有缺口");
  }
  console.log(`未配置预算核对通过：${noBudget.summary}`);

  // ⑤ 缺预算登记：不可判定 + 点名缺数 case
  if (missingEst.verdict !== "undetermined" || !missingEst.problems.some((p) => p.includes("T1") && p.includes("预算wall"))) {
    die(`总耗时预估探针自检失败：缺预算登记未判不可判定或未点名 T1\n${JSON.stringify(missingEst.problems)}`, "缺登记的不可判定口径有缺口");
  }
  console.log(`缺登记样本核对通过：${missingEst.summary}；点名：${missingEst.problems[0]}`);

  console.log("总耗时预估探针：超预算报红、预算内放行、并发取最慢链、未配置注明、缺登记判不可判定——C11 判据成立（G13 设计期报红），exit 1 为预期红");
  process.exit(1);
};

// no-budget 用例直接喂登记数组（estimateSuite 只消费 spec.cases；不经 loadSpec 的样本）
const OVER_CASES_UNLOADED = { cases: [{ id: "T1", 命令: "x", 预算wall: 400, 关联层: "trunk" }] };

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
