// E10 档位判定的单测：六指标计算、阈值边界（≥ 语义）、core/full/只升不降的红绿形态。
// 只驱动本模块（lib/flow-tier.mjs），不碰仓库其他模块与 scripts/tests/。

import assert from "node:assert/strict";
import { test } from "node:test";
import { computeFlowMetrics, E10_FULL_THRESHOLDS, flowSummaryLine, thresholdHits, validateFlowTier } from "../lib/flow-tier.mjs";
import { SpecError } from "../lib/spec-contract.mjs";

/** 造一个六指标全部可控的输入：layers 给出层数与节点数，cases 给出条数与上限 */
const specWith = ({ layerCount = 2, nodesPerLayer = [2, 2], cases = [], lockedFileCount = 0 }) => ({
  layers: Array.from({ length: layerCount }, (_, i) =>
    Array.from({ length: nodesPerLayer[i] ?? nodesPerLayer[nodesPerLayer.length - 1] }, (_, j) => ({
      id: `n${i}-${j}`,
      goal: i === 0 ? "根目标" : `承接 n${i - 1}-0`,
    })),
  ),
  cases,
  lockedGlobs: [],
});

test("computeFlowMetrics：六指标口径——case 数、慢数、层数、节点数、锁定文件数、资源键去重", () => {
  const spec = specWith({
    layerCount: 3,
    nodesPerLayer: [2, 1, 1],
    lockedFileCount: 16,
    cases: [
      { id: "a", 命令: "x", 上限wall: 100, 资源: ["db"] },
      { id: "b", 命令: "x", 上限wall: 800, 资源: ["db"] },
      { id: "c", 命令: "x", 上限cpu: 600, 资源: "port" },
      { id: "d", 命令: "x", 资源: ["tmpdir", " db "] },
    ],
  });
  assert.deepEqual(computeFlowMetrics(spec, { lockedFileCount: 16 }), {
    caseCount: 4,
    slowCaseCount: 2, // b 按墙钟 800 > 500；c 按上限cpu 600 > 500；d 无上限不计慢
    layerCount: 3,
    nodeCount: 4,
    lockedFileCount: 16,
    resourceKeyCount: 3, // db / port / tmpdir（字符串与数组同源去重，含空白修剪）
  });
});

test("computeFlowMetrics：慢判据边界——等于阈值不算慢，超一毫秒算慢；unknown 只走墙钟分支", () => {
  const cases = [
    { id: "wall-eq", 命令: "x", 上限wall: 500 },       // 等于阈值：不算
    { id: "wall-over", 命令: "x", 上限wall: 501 },      // 超一毫秒：算
    { id: "cpu-unknown", 命令: "x", 上限wall: 400, 上限cpu: "unknown" }, // unknown 分支不可用，墙钟不超：不算
    { id: "cpu-over", 命令: "x", 上限cpu: 500.5 },      // cpu 超阈值：算
    { id: "no-limit", 命令: "x" },                     // 无上限依据：不算
    { id: "exempted", 命令: "x", 上限wall: 900, 豁免证据链接: "run/reviews/x.md" }, // 已豁免仍计慢（D1 含已豁免）
  ];
  const m = computeFlowMetrics(specWith({ cases }), { slowTestThresholdMs: 500 });
  assert.equal(m.slowCaseCount, 3);
  // 自定义阈值同样生效：阈值 800 时只剩 exempted（900 > 800）一条，501 / 500.5 / 400 都不再算慢
  assert.equal(computeFlowMetrics(specWith({ cases }), { slowTestThresholdMs: 800 }).slowCaseCount, 1);
  assert.equal(cases.length, 6);
});

test("computeFlowMetrics：输入与 lockedFileCount 非法时拒绝，不静默给数", () => {
  assert.throws(() => computeFlowMetrics(null), SpecError);
  // 空的 layers/cases 数组是计算器的合法输入（忠实映射输入输出）；拒空属 schema 校验（loadSpec 上游）
  assert.doesNotThrow(() => computeFlowMetrics({ layers: [], cases: [] }));
  assert.throws(
    () => computeFlowMetrics(specWith({}), { lockedFileCount: -1 }),
    (err) => err instanceof SpecError && /lockedFileCount 须为 ≥0 的数字/.test(err.message),
  );
  assert.throws(() => computeFlowMetrics(specWith({}), { lockedFileCount: Number.NaN }), SpecError);
});

test("thresholdHits：≥ 语义——阈值减一无命中，恰在阈值命中一条", () => {
  const base = { caseCount: 0, slowCaseCount: 0, layerCount: 0, nodeCount: 0, lockedFileCount: 0, resourceKeyCount: 0 };
  for (const metric of Object.keys(E10_FULL_THRESHOLDS)) {
    const below = { ...base, [metric]: E10_FULL_THRESHOLDS[metric] - 1 };
    assert.deepEqual(thresholdHits(below), [], `${metric} 阈值减一不应命中`);
    const at = { ...base, [metric]: E10_FULL_THRESHOLDS[metric] };
    assert.deepEqual(thresholdHits(at), [{ metric, value: E10_FULL_THRESHOLDS[metric], threshold: E10_FULL_THRESHOLDS[metric] }]);
  }
});

test("validateFlowTier：core 且无命中 → 绿；core 且命中 → 红并列出命中项（不自动升级）", () => {
  const green = { caseCount: 11, slowCaseCount: 3, layerCount: 2, nodeCount: 9, lockedFileCount: 15, resourceKeyCount: 2 };
  const ok = validateFlowTier("core", green, undefined);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.problems, []);
  assert.match(ok.summary, /E10 档位：core（显式声明；规模 case 11 \/ 慢 3 \/ 层 2 \/ 节点 9 \/ 锁定骨架 15 \/ 资源键 2）/);

  const red = { ...green, caseCount: 12, layerCount: 3 };
  const bad = validateFlowTier("core", red, undefined);
  assert.equal(bad.ok, false);
  assert.equal(bad.problems.length, 1);
  assert.match(bad.problems[0], /规模达到 full 阈值（caseCount 12 ≥ 12；layerCount 3 ≥ 3）：把 flowTier 改成 "full" 重跑 root——门禁不自动升级/);
  assert.equal(bad.hits.length, 2);
});

test("validateFlowTier：full 恒绿（命中照报在 hits 里，但 problems 为空）", () => {
  const huge = { caseCount: 99, slowCaseCount: 9, layerCount: 5, nodeCount: 50, lockedFileCount: 40, resourceKeyCount: 6 };
  const r = validateFlowTier("full", huge, undefined);
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.hits.length, 6);
  assert.match(r.summary, /E10 档位：full/);
});

test("validateFlowTier：只升不降——prev=full 且 declared=core 红且文案可读；升 full 放行", () => {
  const small = { caseCount: 1, slowCaseCount: 0, layerCount: 1, nodeCount: 1, lockedFileCount: 0, resourceKeyCount: 0 };
  const down = validateFlowTier("core", small, "full");
  assert.equal(down.ok, false);
  assert.match(down.problems[0], /档位只能升不能降：已登记 full 的交付批次不得改回 core；确要 core 换交付名新建交付批次/);
  assert.equal(validateFlowTier("full", small, "full").ok, true);
  assert.equal(validateFlowTier("full", small, "core").ok, true);
});

test("validateFlowTier：声明非法（缺失 / \"Core\" / \"auto\" / 数字）红，不做类型转换", () => {
  const small = { caseCount: 1, slowCaseCount: 0, layerCount: 1, nodeCount: 1, lockedFileCount: 0, resourceKeyCount: 0 };
  for (const declared of [undefined, null, "Core", "auto", "FULL", 1]) {
    const r = validateFlowTier(declared, small, undefined);
    assert.equal(r.ok, false, `declared=${String(declared)} 应红`);
    assert.match(r.problems[0], /flowTier 缺失或非法/);
  }
});

test("validateFlowTier：指标缺失或非数字照红出声（不静默跳过）；非法声明与缺指标同时报", () => {
  const r = validateFlowTier(undefined, { caseCount: 12 }, undefined);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0], /规模指标缺失或非数字：slowCaseCount、layerCount、nodeCount、lockedFileCount、resourceKeyCount/);
  assert.match(r.problems[1], /flowTier 缺失或非法/);
  assert.match(flowSummaryLine("core", { caseCount: 1 }), /锁定骨架 \?/);
});
