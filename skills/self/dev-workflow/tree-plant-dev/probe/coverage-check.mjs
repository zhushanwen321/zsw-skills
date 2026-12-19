// C2 层覆盖检查探针（轻量，进程内驱动）：自建两份规格样本走真实加载路径（loadSpec），再跑层覆盖核对——
// ① 全链承接的合法样本：coverageProblems 必须为空（合法规格不得误伤）；
// ② 缺失样本：父目标无承接 + 子节点无来源各一处，核对必须报红（C2 判据：exit 1 + 输出含「覆盖」）。
// 为什么正反两向都断言：只验红不验绿的探针，把所有规格都判红的坏检查也能通过。
// 样本（测试临时环境）建在系统临时目录，finally 删除，零残留。
// 用法：node probe/coverage-check.mjs --fixture fixtures/coverage-missing（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverageProblems, loadSpec } from "../lib/spec-contract.mjs";

// 合法样本：每个父目标都有下层 goal 引用，每个子节点 goal 都引用上层 id（承接按相邻层核对）
const VALID_LAYERS = `export const layers = [
  [
    { id: "contract", goal: "定契约：供 registry 与 gate 承接的接口与错误语义" },
    { id: "gate", goal: "定门禁核对形态" },
  ],
  [
    { id: "registry", goal: "承接 contract：注册表实现" },
    { id: "gate-impl", goal: "承接 gate 与 contract：核对器实现" },
  ],
  [{ id: "report", goal: "承接 registry 与 gate-impl：报告生成" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

// 缺失样本：orphan（层 0）没有任何下层节点引用 = 父目标无承接；
// loose（层 1）的 goal 不引用任何层 0 的 id = 子节点无来源
const MISSING_LAYERS = `export const layers = [
  [
    { id: "contract", goal: "定契约" },
    { id: "orphan", goal: "孤目标：没有任何下层节点承接" },
  ],
  [
    { id: "loose", goal: "实现注册表（不写上层引用）" },
    { id: "ok", goal: "承接 contract：桥接实现" },
  ],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

const MINIMAL_TESTS = `export const testGlobs = ["test/**"];
export const cases = [{ id: "C1", 命令: "node probe/x.mjs", 关联层: "trunk" }];
`;

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/coverage-missing）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "coverage-missing") {
  die("用法：node probe/coverage-check.mjs --fixture fixtures/coverage-missing", "样本由探针自建，--fixture 只认验收表登记的 fixtures/coverage-missing");
}

const buildSpec = (layersSource) => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cov-"));
  const specDir = join(root, "spec");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "layers.mjs"), layersSource);
  writeFileSync(join(specDir, "tests.mjs"), MINIMAL_TESTS);
  return { root, specDir };
};

const main = async () => {
  const valid = buildSpec(VALID_LAYERS);
  const missing = buildSpec(MISSING_LAYERS);
  // 为什么先算完并清理、再打印退出：process.exit 不会执行 finally，清理放在 exit 之前才不会留下临时目录
  let validProblems;
  let missingProblems;
  try {
    validProblems = coverageProblems((await loadSpec(valid.specDir)).layers);
    missingProblems = coverageProblems((await loadSpec(missing.specDir)).layers);
  } finally {
    rmSync(valid.root, { recursive: true, force: true });
    rmSync(missing.root, { recursive: true, force: true });
  }
  if (validProblems.length !== 0) {
    die(`覆盖检查探针自检失败：合法样本被误伤——\n- ${validProblems.join("\n- ")}`, "coverageProblems 对全链承接的规格报了红，核对判定实现有缺口");
  }
  console.log("合法样本（全链承接）核对通过：0 处红");

  const hasOrphan = missingProblems.some((p) => p.includes("父目标无承接"));
  const hasLoose = missingProblems.some((p) => p.includes("子节点无来源"));
  if (!hasOrphan || !hasLoose) {
    die(
      `覆盖检查探针自检失败：缺失样本漏报（父目标无承接=${hasOrphan}，子节点无来源=${hasLoose}）\n${missingProblems.join("\n") || "（无任何报红）"}`,
      "coverageProblems 漏检缺失样本，核对判定实现有缺口",
    );
  }
  for (const p of missingProblems) console.log(`红：${p}`);
  console.log("层覆盖检查探针：缺失样本被拒（父目标无承接、子节点无来源各一处），合法样本放行——C2 判据成立，exit 1 为预期红");
  process.exit(1);
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
