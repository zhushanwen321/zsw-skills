// C10 登记顺序检查探针（轻量，进程内驱动）：自建两份测试注册样本走真实加载路径（loadSpec），再跑
// G12 登记顺序核对——
// ① 合法顺序（E2E/trunk 行在前、领域流程行在后）：registrationOrderProblems 必须为空；
// ② 反序样本（领域流程行在前、trunk 行殿后）：核对必须报红（C10 判据：exit 1 + 输出含「顺序」）。
// 为什么正反两向都断言：只验红不验绿的探针，把一切顺序都判反序的坏检查也能通过。
// 样本（测试临时环境）建在系统临时目录，finally 删除，零残留。
// 用法：node probe/order-check.mjs --fixture fixtures/order-reversed（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSpec, registrationOrderProblems } from "../lib/spec-contract.mjs";

const MINIMAL_LAYERS = `export const layers = [
  [{ id: "contract", goal: "定契约" }],
  [{ id: "domain", goal: "承接 contract：领域流程实现" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

// 合法顺序：trunk 行（下标 0）先于领域流程行（下标 1、2）
const ORDERED_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "E1", 命令: "node probe/e2e.mjs", 关联层: "trunk" },
  { id: "D1", 命令: "node probe/domain.mjs", 关联层: "contract" },
  { id: "D2", 命令: "node probe/domain2.mjs", 关联层: "domain" },
];
`;

// 反序样本：trunk 行「E1」排在两条领域流程行之后（G12 要求 E2E/trunk 行先于领域流程行）
const REVERSED_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "D1", 命令: "node probe/domain.mjs", 关联层: "contract" },
  { id: "D2", 命令: "node probe/domain2.mjs", 关联层: "domain" },
  { id: "E1", 命令: "node probe/e2e.mjs", 关联层: "trunk" },
];
`;

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/order-reversed）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "order-reversed") {
  die("用法：node probe/order-check.mjs --fixture fixtures/order-reversed", "样本由探针自建，--fixture 只认验收表登记的 fixtures/order-reversed");
}

const buildSpec = (testsSource) => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-ord-"));
  const specDir = join(root, "spec");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "layers.mjs"), MINIMAL_LAYERS);
  writeFileSync(join(specDir, "tests.mjs"), testsSource);
  return { root, specDir };
};

const main = async () => {
  const ordered = buildSpec(ORDERED_TESTS);
  const reversed = buildSpec(REVERSED_TESTS);
  // 为什么先算完并清理、再打印退出：process.exit 不会执行 finally，清理放在 exit 之前才不会留下临时目录
  let orderedProblems;
  let reversedProblems;
  try {
    orderedProblems = registrationOrderProblems((await loadSpec(ordered.specDir)).cases);
    reversedProblems = registrationOrderProblems((await loadSpec(reversed.specDir)).cases);
  } finally {
    rmSync(ordered.root, { recursive: true, force: true });
    rmSync(reversed.root, { recursive: true, force: true });
  }
  if (orderedProblems.length !== 0) {
    die(`登记顺序检查探针自检失败：合法顺序被误伤——\n- ${orderedProblems.join("\n- ")}`, "registrationOrderProblems 对合规登记报了红，核对判定实现有缺口");
  }
  console.log("合法顺序样本（trunk 行在前）核对通过：0 处红");

  const namesReversed = reversedProblems.some((p) => p.includes("登记顺序违反 G12") && p.includes("E1") && p.includes("D1"));
  if (!namesReversed) {
    die(
      `登记顺序检查探针自检失败：反序样本漏报——\n${reversedProblems.join("\n") || "（无任何报红）"}`,
      "registrationOrderProblems 漏检反序样本，核对判定实现有缺口",
    );
  }
  for (const p of reversedProblems) console.log(`红：${p}`);
  console.log("登记顺序检查探针：反序样本被拒（领域流程行先于 E2E/trunk 行），合法顺序放行——C10 判据成立，exit 1 为预期红");
  process.exit(1);
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
