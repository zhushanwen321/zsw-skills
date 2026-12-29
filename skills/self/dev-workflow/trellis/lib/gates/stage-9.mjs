// 0.16 门禁判据收回第一批：9（执行计划编排核验）纯判据模块。
// 判据对象（盘点清单 9 条：宿主脚本 9-plan-record.py 六检查项的库件化）：
// I7.13 / I7.14 节点集完备双向核（新份 ⊆ 生效节点 ∧ ⊇ 受影响 ∪ 判红 ∪ case 所属节点；首份 scope=全量 = 生效全集）、
// I5.1 / I5.8 纯层序与组内同层（经 lib/queries.mjs layerOrder 派生）、I5.6 同层节点组资源键互斥
// （经 lib/executor.mjs resourceKeysConflict）、I5.2 每节点 goal 与必动非空 + ≥1 case 反查、
// I5.9 layerOrder 派生一致性（层号唯一权威源 = 派生；层序条目只引执行单元标识、不携带资源键）。
// 只判不写：门禁记录落盘与执行计划状态回写（I7.15）归 cli 接线。

import { layerOrder, planNodeIds, planScope } from "../queries.mjs";
import { resourceKeysConflict } from "../executor.mjs";
import { createJudgement, asRecord, asString, asNumber, asArray, asStringArray } from "./shared.mjs";

/**
 * @typedef {Object} Stage9Context
 * @property {{ planId?: unknown; previousPlanId?: unknown; basedOnRevisionId?: unknown; units?: unknown; layerOrder?: unknown }} [plan] 执行计划聚合视图。
 * @property {unknown[]} [nodes] 生效节点集（design 选中候选的节点树快照）。
 * @property {unknown[]} [cases] case 记录视图（caseId + nodeId 反查用）。
 * @property {unknown[]} [affectedNodeIds] 设计修订受影响节点。
 * @property {unknown[]} [redNodeIds] 判红节点。
 * @property {unknown[]} [revisions] 设计修订记录（planScope 派生用）。
 * @property {unknown} [inputFingerprint] 输入指纹。
 */

/**
 * @typedef {{ nodeId: string; parentId: string | null; goal: string | null; requiredTouchFiles: Array<{ path: string | null; justification: string | null }>; resourceKeys: string[] }} Stage9Node
 */

/**
 * gate 9 纯判据：执行计划编排核验。
 * @param {Stage9Context} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage9(ctx) {
  const j = createJudgement("9");
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  const plan = asRecord(ctx.plan);
  if (plan === null || !Array.isArray(plan.units) || plan.units.length === 0) {
    j.facility("inputs", "设施错误：ctx.plan 缺失或无执行单元（步骤 9 未产出执行计划）；恢复动作 = 生成执行计划后重跑 gate 9");
    return j.finish();
  }
  const nodesRaw = asArray(ctx.nodes);
  if (nodesRaw === null || nodesRaw.length === 0) {
    j.facility("inputs", "设施错误：ctx.nodes 缺失（生效节点集——编排核的节点 id 唯一权威源）；恢复动作 = cli 接线传入 design 生效节点快照后重跑 gate 9");
    return j.finish();
  }
  const casesRaw = asArray(ctx.cases);
  if (casesRaw === null) {
    j.facility("inputs", "设施错误：ctx.cases 缺失（I5.2 case 反查与新份完备核的数据源）；恢复动作 = cli 接线传入 case 记录后重跑 gate 9");
    return j.finish();
  }

  const nodes = parseNodes(nodesRaw, j);
  const nodeById = new Map(nodes.map((node) => [node.nodeId, node]));
  const unitsView = parseUnits(plan.units, j);
  const planView = { planId: asString(plan.planId) ?? "", previousPlanId: asString(plan.previousPlanId) ?? undefined, basedOnRevisionId: asString(plan.basedOnRevisionId) ?? undefined, units: unitsView };
  const planCast = /** @type {import("../types.d.ts").ExecutionPlan} */ (/** @type {unknown} */ (planView));
  const nodesCast = /** @type {import("../types.d.ts").NodeDeclaration[]} */ (/** @type {unknown} */ (nodes));
  const revisionsCast = /** @type {import("../types.d.ts").DesignRevision[]} */ (/** @type {unknown} */ (asArray(ctx.revisions) ?? []));
  j.facts.scope = planScope(planCast, revisionsCast);

  // I7.13 / I7.14 节点集完备双向核
  /** @type {string[]} */
  let planIds = [];
  try {
    planIds = planNodeIds(planCast, /** @type {import("../types.d.ts").DetailedDesign} */ (/** @type {unknown} */ (null)));
  } catch (cause) {
    j.facility("node-set", "设施错误：执行计划节点集派生失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 核对 plan.units 数据后重跑 gate 9");
  }
  const planIdSet = new Set(planIds);
  for (const id of planIds) {
    if (!nodeById.has(id)) {
      j.add("node-set", "执行计划节点 " + id + " 不在生效节点集（I7.13 完备核）；恢复动作 = 节点 id 只从生效节点集取，重生成计划后重跑 gate 9", "红项", { kind: "节点", id });
    }
  }
  if (new Set(planIds).size !== planIds.length) {
    j.add("node-set", "执行计划节点集含重复节点（I7.13）；恢复动作 = 去重后重跑 gate 9");
  }
  /** @type {string[]} */
  const caseNodeIds = [];
  for (const raw of casesRaw) {
    const rec = asRecord(raw);
    const nodeId = rec === null ? null : asString(rec.nodeId);
    if (nodeId !== null) caseNodeIds.push(nodeId);
  }
  const requiredIds = [...new Set([...(asStringArray(ctx.affectedNodeIds) ?? []), ...(asStringArray(ctx.redNodeIds) ?? []), ...caseNodeIds])];
  j.facts.nodeSet = { planIds, requiredIds, effectiveCount: nodes.length };
  if (j.facts.scope === "全量") {
    for (const node of nodes) {
      if (!planIdSet.has(node.nodeId)) {
        j.add("node-set", "首份执行计划 scope=全量但节点集未覆盖生效节点 " + node.nodeId + "（I7.14）；恢复动作 = 首份节点集 = 生效节点全集，重生成后重跑 gate 9", "红项", { kind: "节点", id: node.nodeId });
      }
    }
  } else {
    for (const id of requiredIds) {
      if (!planIdSet.has(id)) {
        j.add("node-set", "新份执行计划漏登记节点 " + id + "（受影响 ∪ 判红 ∪ case 所属节点，I7.13 / I7.14 完备双向核，漏登记 = 红）；恢复动作 = 补登记该节点后重跑 gate 9", "红项", { kind: "节点", id });
      }
    }
  }

  // I5.1 / I5.8 纯层序：layerOrder 派生（组内跨层与缺节点的 lib 抛错按语义转红项；节点树成环 = 设施错误）
  let derivedOrder = null;
  try {
    derivedOrder = layerOrder(planCast, nodesCast);
    j.facts.layerOrder = derivedOrder;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (message.startsWith("节点组跨层")) {
      j.add("layer-order", "节点组跨层（I5.8 组内同层，I5.1 纯层序）：" + message + "；恢复动作 = 按派生层号重新编组后重跑 gate 9", "红项", { kind: "节点", id: "plan.units" });
    } else if (message.startsWith("节点不在生效节点集")) {
      j.add("node-set", "执行计划引用不在生效节点集的节点：" + message + "（I7.13）；恢复动作 = 只从生效节点集取节点后重跑 gate 9", "红项", { kind: "节点", id: "plan.units" });
    } else if (message.startsWith("节点树成环")) {
      j.facility("layer-order", "设施错误：节点树成环，层号派生不出（" + message + "）；恢复动作 = 核对生效节点 parentId 数据后重跑 gate 9");
    } else {
      j.facility("layer-order", "设施错误：层序派生失败（" + message + "）；恢复动作 = 核对 plan 与 nodes 数据后重跑 gate 9");
    }
  }

  checkResourceKeys(j, unitsView, nodeById);
  checkNodeDetails(j, planIds, nodeById, casesRaw);

  // I5.9 层序派生一致性：声明值（若有）必须等于派生值，且条目只引执行单元标识、不携带资源键
  const declaredOrder = asArray(plan.layerOrder);
  if (declaredOrder !== null && derivedOrder !== null) {
    /** @type {Array<{ layer: number; unitIds: string[] }>} */
    const normalized = [];
    let shapeBroken = false;
    for (const raw of declaredOrder) {
      const rec = asRecord(raw);
      if (rec === null || "resourceKeys" in rec) {
        shapeBroken = true;
        continue;
      }
      const layer = asNumber(rec.layer);
      const unitIds = asStringArray(rec.unitIds);
      if (layer === null || unitIds === null) {
        shapeBroken = true;
        continue;
      }
      normalized.push({ layer, unitIds });
    }
    if (shapeBroken || JSON.stringify(normalized) !== JSON.stringify(derivedOrder)) {
      j.add("layer-order", "声明层序与派生层序不一致或条目形态非法（I5.9 层号唯一权威源 = 派生；条目只引执行单元标识、不携带资源键）；恢复动作 = 删除 plan.layerOrder 声明（交派生）或改为派生结果后重跑 gate 9", "红项", { kind: "节点", id: "plan.layerOrder" });
    }
  }
  return j.finish();
}

/**
 * 生效节点宽化视图（形态非法逐条登记设施错误——数据源损坏，无法判定归属）。
 * @param {unknown[]} nodesRaw
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @returns {Stage9Node[]}
 */
function parseNodes(nodesRaw, j) {
  const nodes = [];
  for (let index = 0; index < nodesRaw.length; index += 1) {
    const rec = asRecord(nodesRaw[index]);
    const nodeId = rec === null ? null : asString(rec.nodeId);
    if (rec === null || nodeId === null) {
      j.facility("node-set", "设施错误：生效节点清单第 " + String(index + 1) + " 条形态非法（缺 nodeId）；恢复动作 = 核对 design 聚合节点数据后重跑 gate 9");
      continue;
    }
    const touches = (asArray(rec.requiredTouchFiles) ?? []).map((raw) => {
      const entry = asRecord(raw);
      return { path: entry === null ? null : asString(entry.path), justification: entry === null ? null : asString(entry.justification) };
    });
    nodes.push({ nodeId, parentId: asString(rec.parentId), goal: asString(rec.goal), requiredTouchFiles: touches, resourceKeys: asStringArray(rec.resourceKeys) ?? [] });
  }
  return nodes;
}

/**
 * 执行单元宽化视图（{ nodeId } 单节点 | { groupId, nodes[] } 节点组）。
 * @param {unknown[]} unitsRaw
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @returns {Array<Record<string, unknown>>}
 */
function parseUnits(unitsRaw, j) {
  /** @type {Array<Record<string, unknown>>} */
  const units = [];
  for (let index = 0; index < unitsRaw.length; index += 1) {
    const rec = asRecord(unitsRaw[index]);
    if (rec === null) {
      j.facility("node-set", "设施错误：执行计划 units 第 " + String(index + 1) + " 条形态非法（非对象）；恢复动作 = 核对 plan.units 数据后重跑 gate 9");
      continue;
    }
    const groupId = asString(rec.groupId);
    const nodeId = asString(rec.nodeId);
    if (groupId !== null) {
      const memberIds = asStringArray(rec.nodes);
      if (memberIds === null) {
        j.facility("node-set", "设施错误：节点组 " + groupId + " 的 nodes 非字符串数组；恢复动作 = 核对 plan.units 数据后重跑 gate 9");
        continue;
      }
      units.push({ groupId, nodes: memberIds });
    } else if (nodeId !== null) {
      units.push({ nodeId });
    } else {
      j.facility("node-set", "设施错误：执行计划 units 第 " + String(index + 1) + " 条既无 groupId 也无 nodeId；恢复动作 = 核对 plan.units 数据后重跑 gate 9");
    }
  }
  return units;
}

/**
 * I5.6 同层节点组资源键互斥：组内两两 resourceKeysConflict（单节点单元自成执行单位，不编组不核）。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Array<Record<string, unknown>>} unitsView
 * @param {Map<string, Stage9Node>} nodeById
 * @returns {void}
 */
function checkResourceKeys(j, unitsView, nodeById) {
  for (const unit of unitsView) {
    const groupId = asString(unit.groupId);
    if (groupId === null) continue;
    const memberIds = asStringArray(unit.nodes) ?? [];
    for (let a = 0; a < memberIds.length; a += 1) {
      for (let b = a + 1; b < memberIds.length; b += 1) {
        const nodeA = nodeById.get(memberIds[a]);
        const nodeB = nodeById.get(memberIds[b]);
        if (nodeA === undefined || nodeB === undefined) continue;
        if (resourceKeysConflict(nodeA.resourceKeys, nodeB.resourceKeys)) {
          const shared = nodeA.resourceKeys.filter((key) => nodeB.resourceKeys.includes(key));
          j.add("resource-keys", "节点组 " + groupId + " 内节点 " + nodeA.nodeId + " 与 " + nodeB.nodeId + " 资源键相交（" + shared.join(" / ") + "，I5.6 同层资源键互斥）；恢复动作 = 拆组串行或改资源键后重跑 gate 9", "红项", { kind: "节点", id: nodeA.nodeId });
        }
      }
    }
  }
}

/**
 * I5.2 每节点 goal 与必动文件非空（必动文件条目带必要性理由，I5.5）+ ≥1 case 反查命中。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {string[]} planIds
 * @param {Map<string, Stage9Node>} nodeById
 * @param {unknown[]} casesRaw
 * @returns {void}
 */
function checkNodeDetails(j, planIds, nodeById, casesRaw) {
  const checked = new Set(planIds);
  for (const nodeId of checked) {
    const node = nodeById.get(nodeId);
    if (node === undefined) continue;
    if (node.goal === null || node.goal.trim() === "") {
      j.add("node-goal", "节点 " + nodeId + " 的 goal 为空（I5.2）；恢复动作 = 补齐节点目标后重跑 gate 9", "红项", { kind: "节点", id: nodeId });
    }
    if (node.requiredTouchFiles.length === 0) {
      j.add("node-goal", "节点 " + nodeId + " 的必动文件为空（I5.2 每节点必动文件非空）；恢复动作 = 补登记必动文件后重跑 gate 9", "红项", { kind: "节点", id: nodeId });
    }
    for (const touch of node.requiredTouchFiles) {
      if (touch.path === null || touch.path.trim() === "" || touch.justification === null || touch.justification.trim() === "") {
        j.add("node-goal", "节点 " + nodeId + " 的必动文件条目缺路径或必要性理由（" + (touch.path ?? "（缺路径）") + "，I5.2 / I5.5 必带一句为什么必须改）；恢复动作 = 补齐条目后重跑 gate 9", "红项", { kind: "节点", id: nodeId });
      }
    }
    const hasCase = casesRaw.some((raw) => {
      const rec = asRecord(raw);
      return rec !== null && asString(rec.nodeId) === nodeId;
    });
    if (!hasCase) {
      j.add("node-goal", "节点 " + nodeId + " 无 case 反查命中（I5.2 每节点 ≥1 case 证明其行为）；恢复动作 = 补登记该节点 case 或并入已有 case 的节点后重跑 gate 9", "红项", { kind: "节点", id: nodeId });
    }
  }
}
