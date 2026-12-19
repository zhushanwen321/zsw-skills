// C4 慢测试攻击队列探针（轻量，进程内驱动）：自建三份规格样本走真实加载路径（loadSpec），跑慢测试
// 扫描与豁免有效性核对（lib/slow-tests.mjs）——
// ① 全合规样本：慢测试全部带有效豁免（证据链接 + 指纹匹配的攻击记录），队列必须为空（防「全判红」的坏检查）；
// ② 未审查慢测试样本：预算超阈 + 实测超阈各一处且无豁免，必须入攻击队列；
// ③ 豁免失效样本：攻击后预算值变更（指纹不符），旧豁免必须判失效并列入须重新攻击清单。
// 为什么正反两向都断言：只验红不验绿的探针，把所有规格都判红的坏检查也能通过。
// 样本建在系统临时目录，finally 删除，零残留；退出协议：先算完、清理、再打印退出（process.exit 不在 try 块内）。
// 用法：node probe/slow-attack.mjs --fixture fixtures/slow-tests（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSpec } from "../lib/spec-contract.mjs";
import { fingerprintExemption, reviewExemptions } from "../lib/slow-tests.mjs";

const MIN_LAYERS = `export const layers = [
  [{ id: "contract", goal: "定契约" }],
  [{ id: "impl", goal: "承接 contract" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`;

// 全合规：C1 不慢；C2 慢（预算wall 1200）但带证据链接，攻击记录指纹与登记一致（探针按真实指纹补造记录）
const COMPLIANT_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 命令: "node probe/fast.mjs", 预算wall: 100, 预算cpu: "unknown", 关联层: "trunk" },
  { id: "C2", 命令: "node probe/slow.mjs", 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/slow-attack-C2.md", 关联层: "trunk" },
];
`;

// 未审查：C2 预算超阈无豁免；C3 登记预算在阈内但实测墙钟超阈（预算或实测任一超阈即入队）
const UNREVIEWED_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 命令: "node probe/fast.mjs", 预算wall: 100, 预算cpu: "unknown", 关联层: "trunk" },
  { id: "C2", 命令: "node probe/slow.mjs", 预算wall: 1200, 预算cpu: "unknown", 关联层: "trunk" },
  { id: "C3", 命令: "node probe/drift.mjs", 预算wall: 100, 预算cpu: "unknown", 关联层: "trunk" },
];
`;

// 豁免失效：C2 攻击时预算是 600（记录指纹按旧登记造），现在登记改成 1500——指纹不符 = 旧豁免失效
const INVALIDATED_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 命令: "node probe/fast.mjs", 预算wall: 100, 预算cpu: "unknown", 关联层: "trunk" },
  { id: "C2", 命令: "node probe/slow.mjs", 预算wall: 1500, 预算cpu: "unknown", 豁免证据链接: "run/reviews/slow-attack-C2.md", 关联层: "trunk" },
];
`;

// C3 的实测行：登记预算 100 在阈内，实测墙钟 800 超阈——预算或实测任一超阈即入队（C4 判据）
const MEASURED_ROWS = [{ id: "C3", ms: 800, cpuMs: "unknown" }];

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/slow-tests）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "slow-tests") {
  die("用法：node probe/slow-attack.mjs --fixture fixtures/slow-tests", "样本由探针自建，--fixture 只认验收表登记的 fixtures/slow-tests");
}

const buildSpec = (testsSource) => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-slow-"));
  const specDir = join(root, "spec");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "layers.mjs"), MIN_LAYERS);
  writeFileSync(join(specDir, "tests.mjs"), testsSource);
  return { root, specDir };
};

// 攻击记录造法：对一份「当时的登记」算指纹——与门禁接线同一条路径（loadSpec → fingerprintExemption）
const recordFor = (spec, caseId, overrides = {}) => {
  const c = spec.cases.find((x) => x.id === caseId);
  return { id: caseId, fingerprint: fingerprintExemption({ ...c, ...overrides }), evidenceLink: c["豁免证据链接"] };
};

const main = async () => {
  const compliant = buildSpec(COMPLIANT_TESTS);
  const unreviewed = buildSpec(UNREVIEWED_TESTS);
  const invalidated = buildSpec(INVALIDATED_TESTS);
  // 先算完并清理、再打印退出：process.exit 不执行 finally，清理放在 exit 之前才不会留下临时目录
  let compliantSpec;
  let unreviewedSpec;
  let invalidatedSpec;
  let compliantReview;
  let unreviewedReview;
  let invalidatedReview;
  try {
    compliantSpec = await loadSpec(compliant.specDir);
    unreviewedSpec = await loadSpec(unreviewed.specDir);
    invalidatedSpec = await loadSpec(invalidated.specDir);
    compliantReview = reviewExemptions(compliantSpec.cases, [recordFor(compliantSpec, "C2")]);
    unreviewedReview = reviewExemptions(unreviewedSpec.cases, [], { rows: MEASURED_ROWS });
    invalidatedReview = reviewExemptions(invalidatedSpec.cases, [recordFor(invalidatedSpec, "C2", { 预算wall: 600 })]);
  } finally {
    rmSync(compliant.root, { recursive: true, force: true });
    rmSync(unreviewed.root, { recursive: true, force: true });
    rmSync(invalidated.root, { recursive: true, force: true });
  }

  // ① 全合规样本必须 0 红：队列空、无失效、无格式问题
  if (compliantReview.queue.length !== 0 || compliantReview.invalidExemptions.length !== 0 || compliantReview.problems.length !== 0) {
    die(
      `慢测试攻击探针自检失败：全合规样本被误伤——队列 ${compliantReview.queue.length} 条、失效 ${compliantReview.invalidExemptions.length} 条、格式问题 ${compliantReview.problems.length} 条\n${[...compliantReview.queue, ...compliantReview.invalidExemptions, ...compliantReview.problems].map((x) => JSON.stringify(x)).join("\n")}`,
      "有效豁免（证据链接 + 指纹匹配）应放行，reviewExemptions 判定实现有缺口",
    );
  }
  console.log("全合规样本核对通过：攻击队列 0 条（有效豁免：证据链接在场 + 指纹匹配）");

  // ② 未审查样本必须双双入队：C2 预算超阈未豁免、C3 预算在阈内但实测超阈
  const c2 = unreviewedReview.queue.find((q) => q.id === "C2");
  const c3 = unreviewedReview.queue.find((q) => q.id === "C3");
  if (!c2 || c2.kind !== "未豁免") {
    die(`慢测试攻击探针自检失败：预算超阈未豁免的 C2 未入攻击队列\n队列：${JSON.stringify(unreviewedReview.queue)}`, "scanSlowTests 对预算超阈的扫描有缺口");
  }
  if (!c3 || !c3.reasons.some((r) => r.includes("实测墙钟"))) {
    die(`慢测试攻击探针自检失败：实测墙钟超阈的 C3 未入攻击队列\n队列：${JSON.stringify(unreviewedReview.queue)}`, "scanSlowTests 对实测行（预算或实测任一超阈）的扫描有缺口");
  }
  console.log(`未审查样本核对通过：${unreviewedReview.queue.length} 条入攻击队列（C2 预算wall 1200 超阈未豁免；C3 预算 100 在阈内但实测墙钟 800 超阈）`);
  for (const q of unreviewedReview.queue) console.log(`攻击队列：${q.id}（${q.kind}）${q.reasons.join("；")}`);

  // ③ 豁免失效样本必须列入须重新攻击清单：攻击后预算 600 → 1500，指纹不符
  const stale = invalidatedReview.invalidExemptions.find((q) => q.id === "C2");
  if (!stale || stale.kind !== "指纹不符" || !stale.detail.includes("失效")) {
    die(
      `慢测试攻击探针自检失败：攻击后改预算的 C2 未判豁免失效\n失效清单：${JSON.stringify(invalidatedReview.invalidExemptions)}\n队列：${JSON.stringify(invalidatedReview.queue)}`,
      "豁免指纹（命令/预算值变更即失效）核对实现有缺口",
    );
  }
  console.log(`豁免失效样本核对通过：C2 列入须重新攻击清单（攻击时预算wall 600，现登记 1500，指纹不符）——${stale.detail}`);
  if (invalidatedReview.queue.some((q) => q.id === "C2")) console.log("豁免失效条目已同步入攻击队列（须重新攻击）");

  console.log("慢测试攻击探针：未审查慢测试与失效豁免均被攻击队列拦下，全合规样本放行——C4 判据成立（超阈值测试设计期须被攻击），exit 1 为预期红");
  process.exit(1);
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
