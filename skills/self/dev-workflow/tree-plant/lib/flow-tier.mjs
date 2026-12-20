// E10 流程档位判定（impl-decisions D1 定稿）：档位由 tree-plant.json 的 flowTier 显式声明，
// 规模规则只做校验、不做自动切换——「声明 core 但规模达标」按红处理，门禁不替用户升级。
// 为什么阈值是常量不可配置：两套入口（声明 + 调常量）会让「谁定的档位」说不清；调大走显式 full，
// 向下不允许（D1 §1.1）。为什么只升不降：升级后改回 core 可跳过 prune 轮，档位退行等于绕过对抗检查。
// metrics 一律来自 computeFlowMetrics 的返回值——六个指标缺任何一个时判定照红出声，不静默跳过。

import { SpecError } from "./spec-contract.mjs";

/** 六阈值（D1 §1.1 校准值，依据见 impl-decisions；调整须用户裁决，fact-check R3）：任一达阈值即必须 full */
export const E10_FULL_THRESHOLDS = {
  caseCount: 12,
  slowCaseCount: 4,
  layerCount: 3,
  nodeCount: 10,
  lockedFileCount: 16,
  resourceKeyCount: 3,
};

/** 从 loadSpec 的结果算六个规模指标。lockedFileCount 由调用方枚举 lockedGlobs 后传入（enumerateGlobs
 *  的命中数）——本模块不碰 git，枚举失败时调用方应自行报红而不是传 0 假装没锁定文件；
 *  slowTestThresholdMs 沿用配置键缺省 500（G6 审查阈值）。
 *  慢判据只看登记的上限值：上限wall 超阈值，或上限cpu（数字）超阈值；cpu 为 "unknown" 时该分支不可用
 *  （D3），两上限都缺 = 没有登记依据，不并入慢计数。已豁免的慢 case 不排除——豁免只是允许更高上限，
 *  「慢」的规模事实不变（D1「含已豁免」）。 */
export function computeFlowMetrics(spec, { lockedFileCount = 0, slowTestThresholdMs = 500 } = {}) {
  if (spec === null || typeof spec !== "object") {
    throw new SpecError("computeFlowMetrics 收到非对象输入", "传入 loadSpec 的返回值");
  }
  if (!Array.isArray(spec.layers) || !Array.isArray(spec.cases)) {
    throw new SpecError("computeFlowMetrics 收到的输入缺 layers 或 cases 数组", "传入 loadSpec 的返回值");
  }
  if (typeof lockedFileCount !== "number" || !Number.isFinite(lockedFileCount) || lockedFileCount < 0) {
    throw new SpecError(
      `lockedFileCount 须为 ≥0 的数字，收到 ${String(lockedFileCount)}`,
      "用 enumerateGlobs(spec.lockedGlobs, { cwd: 任务仓根 }) 的命中数；枚举失败时另行报红，不传 0 冒充",
    );
  }
  const nodeCount = spec.layers.reduce((n, layer) => n + (Array.isArray(layer) ? layer.length : 0), 0);
  const isSlow = (c) => {
    if (c === null || typeof c !== "object") return false;
    const wall = c["上限wall"];
    const cpu = c["上限cpu"];
    const slowWall = typeof wall === "number" && Number.isFinite(wall) && wall > slowTestThresholdMs;
    const slowCpu = typeof cpu === "number" && Number.isFinite(cpu) && cpu > slowTestThresholdMs;
    return slowWall || slowCpu;
  };
  const resourceKeys = new Set();
  for (const c of spec.cases) {
    const res = c === null || typeof c !== "object" ? undefined : c["资源"];
    const keys = typeof res === "string" ? [res] : Array.isArray(res) ? res : [];
    for (const k of keys) if (typeof k === "string" && k.trim() !== "") resourceKeys.add(k.trim());
  }
  return {
    caseCount: spec.cases.length,
    slowCaseCount: spec.cases.filter(isSlow).length,
    layerCount: spec.layers.length,
    nodeCount,
    lockedFileCount,
    resourceKeyCount: resourceKeys.size,
  };
}

/** 达到阈值的指标清单（D1 §1.2 的 hits），按 D1 表格顺序排列便于门禁稳定打印 */
export function thresholdHits(metrics) {
  const hits = [];
  for (const metric of Object.keys(E10_FULL_THRESHOLDS)) {
    const value = metrics === null || typeof metrics !== "object" ? undefined : metrics[metric];
    const threshold = E10_FULL_THRESHOLDS[metric];
    if (typeof value === "number" && Number.isFinite(value) && value >= threshold) {
      hits.push({ metric, value, threshold });
    }
  }
  return hits;
}

/** 绿时输出行（D1 §1.3 文案）：`E10 档位：full（显式声明；规模 case 11 / 慢 0 / …）`。
 *  档位非法时原样带出声明值，指标缺失处记「?」——让门禁有东西可打印，不替调用方编数字。 */
export function flowSummaryLine(declared, metrics) {
  const m = metrics === null || typeof metrics !== "object" ? {} : metrics;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "?");
  const tier = declared === "core" || declared === "full" ? declared : JSON.stringify(declared ?? null);
  return `E10 档位：${tier}（显式声明；规模 case ${num(m.caseCount)} / 慢 ${num(m.slowCaseCount)} / 层 ${num(m.layerCount)} / 节点 ${num(m.nodeCount)} / 锁定骨架 ${num(m.lockedFileCount)} / 资源键 ${num(m.resourceKeyCount)}）`;
}

/** 档位判定（root 门禁调用；prevFlow = 上一次 root 记录的 flow，首次运行传 undefined）。
 *  红：① declared 缺失或非法（"Core"/"auto" 不做类型转换，缺失不默认 core——静默回落轻检查表正是
 *  E10 要消除的风险）；② 上次 full 本次 core（只升不降）；③ 声明 core 且任一指标达阈值（列出命中项）。
 *  full 恒绿——规模再大也只证明 full 声明是对的。返回 { ok, declared, hits, problems, summary }：
 *  problems 为空 = 通过；summary 供 root 记录与门禁输出直接使用。 */
export function validateFlowTier(declared, metrics, prevFlow) {
  const problems = [];
  const missingMetrics = Object.keys(E10_FULL_THRESHOLDS).filter((k) => {
    const v = metrics === null || typeof metrics !== "object" ? undefined : metrics[k];
    return typeof v !== "number" || !Number.isFinite(v);
  });
  if (missingMetrics.length > 0) {
    problems.push(
      `规模指标缺失或非数字：${missingMetrics.join("、")}——metrics 须来自 computeFlowMetrics 的返回值，缺指标的档位判定不做`,
    );
  }
  const declaredValid = declared === "core" || declared === "full";
  if (!declaredValid) {
    problems.push(
      `flowTier 缺失或非法：${JSON.stringify(declared ?? null)}——tree-plant.json 写 "flowTier": "core" 或 "full"；缺失不默认 core（静默回落到轻检查表正是 E10 要消除的风险），"Core"/"auto" 不做类型转换`,
    );
  } else {
    if (prevFlow === "full" && declared === "core") {
      problems.push(`档位只能升不能降：已登记 full 的交付批次不得改回 core；确要 core 换交付名新建交付批次`);
    }
    const hits = thresholdHits(metrics);
    if (declared === "core" && hits.length > 0) {
      const detail = hits.map((h) => `${h.metric} ${h.value} ≥ ${h.threshold}`).join("；");
      problems.push(`规模达到 full 阈值（${detail}）：把 flowTier 改成 "full" 重跑 root——门禁不自动升级`);
    }
  }
  return {
    ok: problems.length === 0,
    declared,
    hits: thresholdHits(metrics),
    problems,
    summary: flowSummaryLine(declared, metrics),
  };
}
