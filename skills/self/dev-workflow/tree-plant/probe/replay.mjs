// C1 回放探针（真机）：读历史交付目录 design.md 的枝表，把枝依赖推导成层级波次，与硬编码基准比对；
// 再把同一波次写成新规格目录（临时测试环境），喂给新层序执行器断言：遍历顺序与历史波次一致、
// 规格模块可加载可校验（含损坏样本被拒）、含 notImplemented 标记的节点被扫描器报出且不计通过。
// 临时规格目录建在系统临时目录，finally 里删除，不留残留。
// 用法：node probe/replay.mjs --run-dir <历史交付目录>（必填；缺失打印用法，退出码 2）

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSpec, SpecError, validateLayersModule } from "../lib/spec-contract.mjs";
import { runLayers } from "../lib/executor.mjs";

const die = (message, hint) => {
  console.error(`回放失败：${message}`);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(1);
};

const USAGE = "用法：node probe/replay.mjs --run-dir <历史交付目录>（含 docs/design.md 的 6.x 交付目录）";
const argRunDir = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--run-dir");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith("--run-dir="));
  if (eq) return eq.slice("--run-dir=".length);
  // 不设缺省：历史目录因机器而异，写死一个会让探针在别处必然失败，并掩盖「漏传参数」这一用法错误
  console.error(USAGE);
  process.exit(2);
})();
const runDir = argRunDir.startsWith("~") ? join(homedir(), argRunDir.slice(1)) : argRunDir;
const designPath = join(runDir, "docs", "design.md");
if (!existsSync(designPath)) {
  die(`历史交付目录或 docs/design.md 不存在：${runDir}`, "C1 是真机 case，需要真实历史交付目录在场");
}

// ---------- 第 1 步：读枝表，按依赖推导历史波次 ----------

const text = readFileSync(designPath, "utf8");
const rows = [];
for (const line of text.split("\n")) {
  const m = /^\|\s*(contract|registry|bridge|comment|bench)\s*\|/.exec(line);
  if (!m) continue;
  const cells = line.split("|").map((c) => c.trim());
  const depsCell = cells[4] ?? "";
  const deps = depsCell === "—" || depsCell === "" ? [] : depsCell.split(/[,、]/).map((s) => s.trim()).filter(Boolean);
  rows.push({ name: m[1], deps });
}
const expected = ["contract", "registry", "bridge", "comment", "bench"];
const missing = expected.filter((name) => !rows.some((r) => r.name === name));
if (rows.length !== expected.length || missing.length > 0) {
  die(`枝表解析只得到 [${rows.map((r) => r.name).join(", ")}]，缺 ${missing.join(", ") || "无"}——design.md 枝表与探针的枝名清单不符`, "核对历史交付批次 design.md「树形拆分」的枝表行");
}
const layerOf = new Map();
const resolveLayer = (name, seen = new Set()) => {
  if (layerOf.has(name)) return layerOf.get(name);
  if (seen.has(name)) die(`枝依赖成环：${[...seen, name].join(" → ")}`, "层序语义下依赖必须无环（G4）");
  seen.add(name);
  const row = rows.find((r) => r.name === name);
  const unknown = row.deps.filter((d) => !rows.some((r2) => r2.name === d));
  if (unknown.length > 0) die(`枝 ${name} 依赖了枝表外的名字：${unknown.join(", ")}`, "核对枝表依赖列");
  const layer = row.deps.length === 0 ? 0 : Math.max(...row.deps.map((d) => resolveLayer(d, seen))) + 1;
  layerOf.set(name, layer);
  return layer;
};
for (const r of rows) resolveLayer(r.name);
// 同层节点按枝表出现顺序排列（同层 = 无依赖可并行，G4）
const derivedFlat = [];
const byLayer = new Map();
for (const r of rows) {
  const l = layerOf.get(r.name);
  if (!byLayer.has(l)) byLayer.set(l, []);
  byLayer.get(l).push(r.name);
}
for (const l of [...byLayer.keys()].sort((a, b) => a - b)) derivedFlat.push(...byLayer.get(l));

// 硬编码基准（历史交付目录 ~/.tree-plant/<仓>/<分支>/<交付名>/docs/design.md 枝表摘录：contract → registry → bridge、comment → bench）：
// bridge 与 comment 都只依赖 contract+registry，同层；bench 依赖 bridge+comment，压后一层。
const BASELINE_FLAT = ["contract", "registry", "bridge", "comment", "bench"];
if (JSON.stringify(derivedFlat) !== JSON.stringify(BASELINE_FLAT)) {
  die(
    `枝表推导波次 [${derivedFlat.join(" → ")}] 与历史基准 [${BASELINE_FLAT.join(" → ")}] 不一致`,
    "历史 design.md 枝表被改过或解析有误——核对依赖列",
  );
}
console.log(`历史枝表读取：${runDir}`);
console.log(`枝表推导波次：${derivedFlat.join(" → ")}（与基准一致）`);

// ---------- 第 2 步：把同一波次写成新规格模块 ----------

const root = mkdtempSync(join(tmpdir(), "tp-replay-"));
const specDir = join(root, "spec");
try {
  mkdirSync(specDir, { recursive: true });
  const node = (id, goal) => `    { id: ${JSON.stringify(id)}, goal: ${JSON.stringify(goal)}, writes: ["packages/extension-protocol/**"], status: "notImplemented" },`;
  const layersBody = byLayer.size > 0
    ? [...byLayer.keys()].sort((a, b) => a - b)
        .map((l) => `  [\n${byLayer.get(l).map((id) => node(id, `承接历史枝目标：${id}`)).join("\n")}\n  ],`)
        .join("\n")
    : "";
  writeFileSync(
    join(specDir, "layers.mjs"),
    `export const layers = [\n${layersBody}\n];\nexport const taskRoots = ["packages/"];\nexport const forbiddenPaths = [];\nexport const lockedGlobs = [];\nexport const sourceRefs = [];\n`,
  );
  writeFileSync(
    join(specDir, "tests.mjs"),
    `export const testGlobs = ["test/**"];\nexport const cases = [\n  { id: "C1", 场景: "回放历史波次", 命令: "node probe/replay.mjs", 上限cpu: "unknown", 关联层: "contract" },\n];\n`,
  );

  // ---------- 第 3 步：新执行器断言 ----------

  const spec = await loadSpec(specDir);
  console.log(`规格模块加载并通过 schema 校验（${spec.layers.length} 层 ${derivedFlat.length} 节点，${spec.cases.length} 条 case）`);

  try {
    validateLayersModule({
      layers: [
        [{ id: "contract", goal: "g" }],
        [{ id: "contract", goal: "g" }],
      ],
      taskRoots: ["packages/"],
      forbiddenPaths: [],
      lockedGlobs: [],
      sourceRefs: [],
    });
    die("损坏样本（重复节点 id）未被 schema 校验拒绝", "校验器放过了非法结构——核对 validateLayersModule");
  } catch (err) {
    if (!(err instanceof SpecError)) die(`损坏样本抛出了非 SpecError：${err.message}`, "校验错误应统一走 SpecError（带修复提示）");
    console.log("损坏样本被 schema 校验拒绝（重复节点 id）——校验器会咬人");
  }

  const result = await runLayers(spec.layers);
  if (JSON.stringify(result.order) !== JSON.stringify(BASELINE_FLAT)) {
    die(
      `执行器遍历顺序 [${result.order.join(" → ")}] 与历史波次 [${BASELINE_FLAT.join(" → ")}] 不一致`,
      "执行器层序遍历实现有误——核对 flattenLayers",
    );
  }
  console.log(`层序一致：${result.order.join(" → ")}`);

  const markedAll = result.notImplemented.length === derivedFlat.length && result.notImplemented.every((id) => BASELINE_FLAT.includes(id));
  if (!markedAll) die(`notImplemented 扫描结果不符：[${result.notImplemented.join(", ")}]`, "扫描器只认字面 notImplemented，核对临时规格目录与扫描实现");
  if (result.executed.length !== 0) die(`未实现节点被执行了 ${result.executed.length} 个`, "含 notImplemented 标记的节点不得执行（C3）");
  if (result.passed !== false) die("含未实现节点的回放被判为通过", "含 notImplemented 的验收不计通过（C3/G2）");
  console.log(
    `notImplemented 扫描：${result.notImplemented.length}/${derivedFlat.length} 节点报出；执行即失败，不计通过（passed=${result.passed}）`,
  );
  console.log("回放探针：全部断言通过");
} finally {
  rmSync(root, { recursive: true, force: true });
  console.log(`临时规格目录已清理：${root}`);
}
