import { spawnSync } from "node:child_process";

/** @typedef {import('./types.d.ts').Ident} Ident */
/** @typedef {import('./types.d.ts').LayerName} LayerName */
/** @typedef {import('./types.d.ts').Tier} Tier */
/** @typedef {import('./types.d.ts').Verdict} Verdict */
/** @typedef {import('./types.d.ts').PlanScope} PlanScope */
/** @typedef {import('./types.d.ts').CommitHash} CommitHash */
/** @typedef {import('./types.d.ts').Hash} Hash */
/** @typedef {import('./types.d.ts').Delivery} Delivery */
/** @typedef {import('./types.d.ts').Requirement} Requirement */
/** @typedef {import('./types.d.ts').OutlineDesign} OutlineDesign */
/** @typedef {import('./types.d.ts').DetailedDesign} DetailedDesign */
/** @typedef {import('./types.d.ts').DetailedDesignCandidate} DetailedDesignCandidate */
/** @typedef {import('./types.d.ts').ExecutionPlan} ExecutionPlan */
/** @typedef {import('./types.d.ts').ImplementationRecord} ImplementationRecord */
/** @typedef {import('./types.d.ts').LayerIntegrationRecord} LayerIntegrationRecord */
/** @typedef {import('./types.d.ts').CaseRecord} CaseRecord */
/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */
/** @typedef {import('./types.d.ts').Acceptance} Acceptance */
/** @typedef {import('./types.d.ts').CheckRound} CheckRound */
/** @typedef {CheckRound & { skeletonTreeHash?: Hash }} CheckRoundSkeletonHash 0.16 新名轮次（schema 已必填新名；旧名轮次经 records.mjs 别名桥进校验） */
/** @typedef {import('./types.d.ts').CandidateScore} CandidateScore */
/** @typedef {import('./types.d.ts').DurationNegotiation} DurationNegotiation */
/** @typedef {import('./types.d.ts').ModelChangeView} ModelChangeView */
/** @typedef {import('./types.d.ts').ModelRelation} ModelRelation */
/** @typedef {import('./types.d.ts').WiringConflict} WiringConflict */
/** @typedef {import('./types.d.ts').AnchorCheck} AnchorCheck */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */
/** @typedef {import('./types.d.ts').AttackCardEntry} AttackCardEntry */
/** @typedef {import('./types.d.ts').AttackCardDiff} AttackCardDiff */
/** @typedef {import('./types.d.ts').SkillConfigFile} SkillConfigFile */
/** @typedef {import('./types.d.ts').CandidateContextsDiff} CandidateContextsDiff */
/** @typedef {import('./types.d.ts').ConversationSnapshot} ConversationSnapshot */
/** @typedef {import('./types.d.ts').SessionPlatform} SessionPlatform */
/** @typedef {import('./types.d.ts').NonFunctionalSubitem} NonFunctionalSubitem */
/** @typedef {import('./types.d.ts').CoreFieldFlag} CoreFieldFlag */
/** @typedef {import('./types.d.ts').LayerOrderEntry} LayerOrderEntry */
/** @typedef {import('./types.d.ts').ScaleMetrics} ScaleMetrics */
/** @typedef {import('./types.d.ts').ScaleThresholds} ScaleThresholds */
/** @typedef {import('./types.d.ts').ScaleVerdict} ScaleVerdict */
/** @typedef {import('./types.d.ts').DefectFinding} DefectFinding */
/** @typedef {import('./types.d.ts').DesignRevision} DesignRevision */
/** @typedef {import('./types.d.ts').DesignRevisionReasonRef} DesignRevisionReasonRef */
/** @typedef {import('./types.d.ts').TestBaseline} TestBaseline */

// 34 个派生 query（docs/1 字段表标「派生 query」的字段 + docs/3 §3.3 清单）。
// docs/3 §3.3 要求 test/queries.test.mjs 核「文档清单 = 本文件导出名清单」，故函数名不可随意改。

/** @param {NodeDeclaration[]} nodes @param {Ident} nodeId @returns {number} */
export function nodeLayer(nodes, nodeId) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  let current = byId.get(nodeId);
  if (!current) throw new Error("节点不在生效节点集（设施错误）：" + nodeId);
  const seen = new Set([nodeId]);
  let depth = 0;
  while (current.parentId) {
    if (seen.has(current.parentId)) throw new Error("节点树成环（设施错误）：" + current.parentId);
    seen.add(current.parentId);
    const parent = byId.get(current.parentId);
    if (!parent) throw new Error("父节点不在生效节点集（设施错误）：" + current.parentId);
    current = parent;
    depth += 1;
  }
  return depth;
}

/** @param {ImplementationRecord} record @returns {import('./types.d.ts').SessionIdentity | undefined} */
export function implRecordImplementer(record) {
  const attempts = record.attempts ?? [];
  const last = attempts[attempts.length - 1];
  return last ? last.session : undefined;
}

/** @param {Delivery} delivery @returns {Tier} */
export function deliveryTier(delivery) {
  const changes = delivery.tierChanges;
  if (changes.length === 0) throw new Error("档位变化记录为空（首条在配置时写入，D109）");
  return changes[changes.length - 1].nextTier;
}

/** I7.8 的四层顺序：模型 → 用例 → 接口 → 流程 */
const RECHECK_LAYER_ORDER = /** @type {LayerName[]} */ (["模型", "用例", "接口", "流程"]);

/** I7.8 其余层 → 常规检查种类映射：模型层取 模型层检查，用例 / 接口 / 流程层取 三层检查 */
const LAYER_ROUTINE_KIND = /** @type {Record<string, string>} */ ({ "模型": "模型层检查", "用例": "三层检查", "接口": "三层检查", "流程": "三层检查" });

/**
 * 最新轮的全部判据：一轮 = 同次派发的记录组，可按候选拆多条共享 roundNo——取同 roundNo 全部记录的判据合并，
 * 不 reduce 抽一条（消除派生结果随数组物理顺序翻转）。
 * @param {CheckRound[]} rounds 已按查询键过滤的匹配记录
 * @returns {import('./types.d.ts').CheckCriterion[] | null} 无匹配 = null
 */
function criteriaOfLatestRound(rounds) {
  if (rounds.length === 0) return null;
  const maxRoundNo = rounds.reduce((max, round) => (round.roundNo > max ? round.roundNo : max), rounds[0].roundNo);
  return rounds.filter((round) => round.roundNo === maxRoundNo).flatMap((round) => round.criteria);
}

/**
 * 检查轮次判定（docs/1 §3.0 verdict）：最新轮 ∧(criteria.result = 符合)，判据集排除已接受为残余的缺口（gapId ∈ residualGapIds，I1.26）。
 * 候选经重检时按 I7.8 层级合并：key.recheckFromLayer 存在时，从该层起的层取 checkKind='重检' 且 layer 匹配的最新轮
 * criteria，其余层取对应常规检查种类（模型层检查 / 三层检查）最新轮 criteria，合并后判定；缺任一重检层记录 = 未判视同不符合。
 * MPI-4 接线：候选级详细设计检查的 key 不带 recheckFromLayer 时（finish ① 与门禁派生同此形态），候选存在重检轮 =
 * 该候选经重检回在选，自动以其最小重检层走层级合并——不再按常规详细设计检查最新轮判定（那会把已淘汰时的旧轮
 * 当成最新判定，重检通过的候选 finish 永远红）。限定 详细设计检查 + candidateId + 无 layer：重检是候选级语义，
 * 逐层检查与其它检查种类的调用不劫持。
 * @param {CheckRound[]} rounds
 * @param {{ checkKind: string; planId?: Ident; candidateId?: Ident; layer?: number | LayerName; recheckFromLayer?: LayerName }} key
 * @param {Ident[]} [residualGapIds] 已接受为残余的缺口标识清单（处理记录 / 托管处置 登记）；缺省 = 不排除
 * @returns {Verdict | null}
 */
export function checkRoundVerdict(rounds, key, residualGapIds) {
  const residuals = residualGapIds ?? [];
  const verdictOf = (/** @type {import('./types.d.ts').CheckCriterion[]} */ criteria) =>
    criteria.filter((criterion) => criterion.gapId === undefined || !residuals.includes(criterion.gapId)).every((criterion) => criterion.result === "符合") ? "符合" : "不符合";
  const matchesKey = (/** @type {CheckRound} */ round) =>
    (key.planId === undefined || round.planId === key.planId)
    && (key.candidateId === undefined || round.candidateId === key.candidateId)
    && (key.layer === undefined || round.layer === key.layer);

  let effectiveKey = key;
  if (key.recheckFromLayer === undefined && key.checkKind === "详细设计检查" && typeof key.candidateId === "string" && key.layer === undefined) {
    const recheckLayerIndexes = rounds
      .filter((round) => round.checkKind === "重检" && matchesKey(round))
      .map((round) => RECHECK_LAYER_ORDER.indexOf(/** @type {LayerName} */ (round.layer)))
      .filter((index) => index >= 0);
    if (recheckLayerIndexes.length > 0) {
      effectiveKey = { ...key, recheckFromLayer: RECHECK_LAYER_ORDER[Math.min(...recheckLayerIndexes)] };
    }
  }

  const recheckFromLayer = effectiveKey.recheckFromLayer;
  if (typeof recheckFromLayer === "string" && recheckFromLayer.length > 0) {
    const startIndex = RECHECK_LAYER_ORDER.indexOf(recheckFromLayer);
    if (startIndex < 0) throw new Error("参数错误：recheckFromLayer ∈ 模型 / 用例 / 接口 / 流程（实际值 " + JSON.stringify(recheckFromLayer) + "）");
    /** @type {import('./types.d.ts').CheckCriterion[]} */
    const merged = [];
    let hasAnyRecord = false;
    let missingRecheckLayer = false;
    /** @type {Set<string>} */
    const routineKinds = new Set();
    RECHECK_LAYER_ORDER.forEach((layer, index) => {
      if (index >= startIndex) {
        const criteria = criteriaOfLatestRound(rounds.filter((round) => round.checkKind === "重检" && matchesKey(round) && round.layer === layer));
        if (criteria === null) missingRecheckLayer = true;
        else {
          merged.push(...criteria);
          hasAnyRecord = true;
        }
      } else {
        routineKinds.add(LAYER_ROUTINE_KIND[layer]);
      }
    });
    for (const kind of routineKinds) {
      const criteria = criteriaOfLatestRound(rounds.filter((round) => round.checkKind === kind && matchesKey(round)));
      if (criteria !== null) {
        merged.push(...criteria);
        hasAnyRecord = true;
      }
    }
    if (!hasAnyRecord) return null;
    if (missingRecheckLayer) return "不符合";
    return verdictOf(merged);
  }

  const matched = rounds.filter((round) => round.checkKind === key.checkKind && matchesKey(round));
  const criteria = criteriaOfLatestRound(matched);
  if (criteria === null) return null;
  return verdictOf(criteria);
}

/** @param {CandidateScore} score @returns {number} */
export function candidateScoreAvg(score) {
  return (score.goalFit.score + score.architectureSoundness.score + score.simplicity.score + score.testability.score + score.implementationRisk.score) / 5;
}

/**
 * 候选冻结指纹：详细设计检查最新轮全符合 = 该轮 designFingerprint。
 * 重检层指纹口径（I7.8）：候选存在重检记录时以最新重检轮为准——重检轮携带修订后新指纹，
 * 该轮全符合 = 冻结新指纹，否则不冻结；无重检记录走常规详细设计检查（默认路径行为不变）。
 * @param {CheckRound[]} rounds @param {Ident} candidateId @returns {Hash | null}
 */
export function frozenFingerprint(rounds, candidateId) {
  const recheckMatched = rounds.filter((round) => round.checkKind === "重检" && round.candidateId === candidateId);
  const base = recheckMatched.length > 0 ? recheckMatched : rounds.filter((round) => round.checkKind === "详细设计检查" && round.candidateId === candidateId);
  if (base.length === 0) return null;
  const latest = base.reduce((a, b) => (b.roundNo >= a.roundNo ? b : a));
  return latest.criteria.every((criterion) => criterion.result === "符合") ? latest.designFingerprint : null;
}

/**
 * 候选冻结骨架哈希（0.16 改名伴随查询，规格 §4.3）：详细设计检查最新轮全符合 = 该轮 skeletonTreeHash。
 * 判度与 frozenFingerprint（旧名查询，保留给既有调用方，不改签名）一致；本函数只读 0.16 新名字段，
 * 无旧名回退（§4.3 无旧义兼容：改名前落盘的旧名轮次在本查询下返回 null）。
 * @param {CheckRoundSkeletonHash[]} rounds @param {Ident} candidateId @returns {Hash | null}
 */
export function frozenSkeletonHash(rounds, candidateId) {
  const recheckMatched = rounds.filter((round) => round.checkKind === "重检" && round.candidateId === candidateId);
  const base = recheckMatched.length > 0 ? recheckMatched : rounds.filter((round) => round.checkKind === "详细设计检查" && round.candidateId === candidateId);
  if (base.length === 0) return null;
  const latest = base.reduce((a, b) => (b.roundNo >= a.roundNo ? b : a));
  return latest.criteria.every((criterion) => criterion.result === "符合") ? (latest.skeletonTreeHash ?? null) : null;
}

/**
 * 指纹失效候选集（规格 §4.3 失效规则 / P1-07）：对比基线点与当前的 candidateTreeHashes，
 * 返回「两边都在场且哈希变化」的候选 id——只让指纹变了的候选旧检查失效，未变化候选轮次不失效；
 * 仅当前侧在场 = 新候选（无旧轮次可失效），仅基线侧在场 = 已退役候选，都不返回。
 * @param {Record<Ident, Hash>} baselineTreeHashes @param {Record<Ident, Hash>} currentTreeHashes @returns {Ident[]}
 */
export function skeletonInvalidatedCandidates(baselineTreeHashes, currentTreeHashes) {
  const changed = [];
  for (const candidateId of Object.keys(currentTreeHashes)) {
    if (candidateId in baselineTreeHashes && baselineTreeHashes[candidateId] !== currentTreeHashes[candidateId]) changed.push(candidateId);
  }
  return changed;
}

/** @param {DurationNegotiation} negotiation @returns {number} */
export function negotiationCycles(negotiation) {
  let max = 0;
  for (const step of negotiation.steps) max = Math.max(max, step.cycleNo);
  return max;
}

/** @param {LayerIntegrationRecord[]} integrations @param {number} layer @returns {'通过' | '不通过' | null} */
export function layerIntegrationVerdict(integrations, layer) {
  const forLayer = integrations.filter((record) => record.layer === layer);
  if (forLayer.length === 0) return null;
  const latest = forLayer[forLayer.length - 1];
  const passed = latest.criteria.every((criterion) => criterion.result === "通过" || criterion.result === "不适用");
  return passed ? "通过" : "不通过";
}

/** @param {ExecutionPlan} plan @param {DesignRevision[]} revisions @returns {PlanScope} */
export function planScope(plan, revisions) {
  if (!plan.previousPlanId) return "全量";
  const revision = revisions.find((r) => r.revisionId === plan.basedOnRevisionId);
  const attackCardsOnly = revision ? revision.target === "技能配置（attackCards）" : false;
  if (plan.basedOnRevisionId && !attackCardsOnly) return "修订部分";
  return "剩余部分";
}

/** @param {CaseRecord} caseRecord @param {NodeDeclaration[]} nodes @returns {number | undefined} */
export function caseLayer(caseRecord, nodes) {
  if (!caseRecord.nodeId) return undefined;
  return nodeLayer(nodes, caseRecord.nodeId);
}

/** @param {OutlineDesign} outline @returns {ModelRelation[]} */
export function outlineRelationsOf(outline) {
  return outline.relations ?? [];
}

/** @param {import('./types.d.ts').CurrentModel[]} currentModels @param {import('./types.d.ts').OutlineCoreModel[]} coreModels @param {import('./types.d.ts').ModelChange[]} [storedChanges] @returns {ModelChangeView[]} */
export function modelChangesOf(currentModels, coreModels, storedChanges) {
  const currentEntities = new Map();
  for (const context of currentModels ?? []) {
    for (const entity of context.entities ?? []) currentEntities.set(entity.name, entity);
  }
  const coreEntities = new Map();
  for (const domain of coreModels ?? []) {
    for (const entity of domain.entities ?? []) coreEntities.set(entity.name, entity);
  }
  const stored = new Map((storedChanges ?? []).map((change) => [change.entity, change]));
  const names = [...new Set([...currentEntities.keys(), ...coreEntities.keys()])];
  const rows = [];
  for (const name of names) {
    const inCurrent = currentEntities.has(name);
    const inCore = coreEntities.has(name);
    /** @type {ModelChangeView['changeType']} */
    let changeType;
    if (!inCurrent && inCore) {
      changeType = "新增";
    } else if (inCurrent && !inCore) {
      changeType = "删除";
    } else {
      const currentFields = new Set(currentEntities.get(name).coreFields ?? []);
      const coreFields = new Set(coreEntities.get(name).coreFields ?? []);
      const same = currentFields.size === coreFields.size && [...currentFields].every((field) => coreFields.has(field));
      changeType = same ? "不变" : "修改";
    }
    const storedRow = stored.get(name);
    rows.push({ entity: name, description: storedRow ? storedRow.description : "", reason: storedRow ? storedRow.reason : "", changeType });
  }
  return rows;
}

/** @param {OutlineDesign} outline @returns {import('./types.d.ts').WiringConflictBranch[]} */
export function wiringConflictsOf(outline) {
  const branches = [];
  for (const node of outline.candidateCode ?? []) {
    const marker = node.candidateMarker;
    if (!Array.isArray(marker.candidateSet) || marker.candidateSet.length === 0) continue;
    branches.push({
      defaultCandidateId: typeof marker.candidateId === "string" ? marker.candidateId : marker.candidateSet[0],
      candidateSet: [...marker.candidateSet],
      dispatcherNode: node,
    });
  }
  return branches;
}

/** @param {unknown} records @param {{ stage: string }} ref @returns {unknown} */
export function commentBaselineAt(records, ref) {
  const stage = ref && typeof ref === "object" ? ref.stage : undefined;
  const map = (records !== null && typeof records === "object" && !Array.isArray(records)) ? /** @type {Record<string, unknown>} */ (records) : null;
  const container = (map !== null && typeof stage === "string" && stage in map) ? map[stage] : records;
  if (container === null || typeof container !== "object" || Array.isArray(container)) return [];
  const view = /** @type {Record<string, unknown>} */ (container);
  const baseline = Array.isArray(view.baseline) ? view.baseline : [];
  const freeze = Array.isArray(view.freeze) ? view.freeze : [];
  const keyOf = (/** @type {unknown} */ entry) => (entry !== null && typeof entry === "object" ? String((/** @type {Record<string, unknown>} */ (entry)).file) + "\u0000" + String((/** @type {Record<string, unknown>} */ (entry)).text) : String(entry));
  const baselineKeys = new Set(baseline.map((entry) => keyOf(entry)));
  return freeze.filter((entry) => !baselineKeys.has(keyOf(entry)));
}

/** @param {ImplementationRecord} record @param {NodeDeclaration} node @param {string[]} changedFiles @returns {import('./types.d.ts').AnchorCheckDerived | null} */
export function anchorCheckOf(record, node, changedFiles) {
  const check = record.anchorCheck;
  if (!check) return null;
  const changed = new Set(changedFiles);
  const unchangedPaths = (node.requiredTouchFiles ?? []).filter((file) => !changed.has(file.path)).map((file) => file.path);
  return {
    unchangedRequiredTouchFiles: unchangedPaths.map((p, i) => ({
      path: p,
      reason: check.unchangedRequiredTouchFiles[i] ? check.unchangedRequiredTouchFiles[i].reason : "",
    })),
  };
}

/** @param {DefectFinding} finding @param {NodeDeclaration[]} nodes @returns {Ident | null} */
export function attackNodeIdOf(finding, nodes) {
  const ref = typeof finding.ref === "string" ? finding.ref : "";
  if (ref === "") return null;
  const hits = nodes.filter((node) =>
    (node.requiredTouchFiles ?? []).some((file) => file.path === ref)
    || (node.newModules ?? []).some((module) => module.path === ref));
  return hits.length === 1 ? hits[0].nodeId : null;
}

/** @param {Delivery} delivery @returns {boolean} */
export function delegatedAuthority(delivery) {
  const transitions = delivery.delegationTransitions;
  if (transitions.length === 0) return false;
  return transitions[transitions.length - 1].toState === "授权托管";
}

/** @param {Delivery} delivery @returns {boolean} */
export function pausedDelegation(delivery) {
  if (delivery.state !== "阻塞待用户") return false;
  const handled = new Set((delivery.handlings ?? []).map((handling) => handling.redItemId));
  const latestByStage = new Map();
  for (const record of delivery.gateRecords ?? []) latestByStage.set(record.stage, record);
  const active = [];
  for (const record of latestByStage.values()) {
    if (record.result !== "判红" && record.result !== "设施错误") continue;
    for (const item of record.redItems ?? []) {
      if (!handled.has(item.redItemId)) active.push(item);
    }
  }
  return active.some((item) => item.category === "设施错误" || item.category === "环境阻塞");
}

/** @param {DetailedDesign} design @param {ExecutionPlan} plan @returns {NodeDeclaration[]} */
export function effectiveNodes(design, plan) {
  const selectedId = design.selectedVariant ? design.selectedVariant.candidateId : undefined;
  if (!selectedId) return [];
  const candidate = (design.candidates ?? []).find((entry) => entry.candidateId === selectedId);
  return candidate ? candidate.nodes ?? [] : [];
}

/** @param {SkillConfigFile} config @param {Array<unknown>} plans @param {DesignRevision[]} revisions @returns {AttackCardEntry[]} */
export function effectiveAttackCards(config, plans, revisions) {
  const byCardId = new Map();
  for (const entry of config.attackCards ?? []) {
    byCardId.set(entry.cardId, { cardId: entry.cardId, reason: entry.reason });
  }
  const applyDiff = (/** @type {import('./types.d.ts').AttackCardDiff[] | undefined} */ diff) => {
    for (const entry of diff ?? []) {
      if (entry.operation === "增") byCardId.set(entry.cardId, { cardId: entry.cardId, reason: entry.reason });
      else if (entry.operation === "删") byCardId.delete(entry.cardId);
    }
  };
  const planList = /** @type {ExecutionPlan[]} */ (plans);
  const byPlanId = new Map(planList.map((plan) => [plan.planId, plan]));
  const ordered = [];
  const visited = new Set();
  let current = planList.find((plan) => !plan.previousPlanId);
  while (current && !visited.has(current.planId)) {
    ordered.push(current);
    visited.add(current.planId);
    const currentId = current.planId;
    current = planList.find((plan) => plan.previousPlanId === currentId);
  }
  for (const plan of planList) {
    if (!visited.has(plan.planId)) ordered.push(plan);
  }
  for (const plan of ordered) {
    applyDiff(plan.configDiff);
    for (const revision of revisions.filter((r) => r.closedAtPlanId === plan.planId)) {
      applyDiff(revision.configDiff);
    }
  }
  return [...byCardId.values()];
}

/** @param {OutlineDesign} outline @param {DetailedDesignCandidate} candidate @returns {CandidateContextsDiff} */
export function candidateContextsDiff(outline, candidate) {
  const outlineNames = new Set((outline.contexts ?? []).map((context) => context.name));
  return {
    candidateId: candidate.candidateId,
    contexts: (candidate.contexts ?? []).map((context) => ({
      name: context.name,
      changeKind: outlineNames.has(context.name) ? "不变" : "新增",
    })),
  };
}

/** @param {CaseRecord[]} cases @returns {CaseRecord[]} */
export function caseOrder(cases) {
  const e2e = cases.filter((entry) => entry.scope === "端到端").sort((a, b) => a.order - b.order);
  const rest = cases.filter((entry) => entry.scope !== "端到端").sort((a, b) => a.order - b.order);
  return [...e2e, ...rest];
}

/** @param {CaseRecord[]} cases @returns {number} */
export function estimatedTotal(cases) {
  return cases.reduce((sum, entry) => sum + entry.estimatedMs, 0);
}

/** @param {ExecutionPlan} plan @param {DetailedDesign} design @returns {Ident[]} */
export function planNodeIds(plan, design) {
  const ids = [];
  for (const unit of plan.units) {
    if ("groupId" in unit) {
      ids.push(...unit.nodes);
    } else {
      ids.push(unit.nodeId);
    }
  }
  return ids;
}

/** @param {Acceptance} acceptance @returns {Record<Ident, number>} */
export function acceptanceRunIndex(acceptance) {
  /** @type {Record<Ident, number>} */
  const index = {};
  (acceptance.runs ?? []).forEach((run, i) => {
    index[run.runId] = i;
  });
  return index;
}

/** @param {DefectFinding} finding @param {CaseRecord[]} cases @returns {Ident[]} */
export function affectedCasesOf(finding, cases) {
  if (finding.severity === "零发现") return [];
  return cases.map((entry) => entry.caseId);
}

/** @param {ConversationSnapshot} snapshot @returns {Record<SessionPlatform, number>} */
export function snapshotPlatformCounts(snapshot) {
  const counts = { pi: 0, zcode: 0 };
  for (const source of snapshot.sources) {
    counts[source.platform] += 1;
  }
  return counts;
}

/** @param {Acceptance} acceptance @returns {'进行中' | '已判红' | '已通过'} */
export function acceptanceVerdict(acceptance) {
  const runs = acceptance.runs ?? [];
  if (runs.length === 0) return "进行中";
  const latestRun = runs[runs.length - 1];
  const reruns = latestRun.reruns ?? [];
  if (reruns.length === 0) return "进行中";
  const latestRerun = reruns[reruns.length - 1];
  if (latestRerun.verdict === "判红" || (latestRerun.redItemRefs ?? []).length > 0) return "已判红";
  if (latestRerun.verdict === "通过") return "已通过";
  return "进行中";
}

/** @param {DetailedDesign} design @param {ExecutionPlan} plan @returns {import('./types.d.ts').NonFunctionalDesign | undefined} */
export function effectiveNonFunctional(design, plan) {
  const selectedId = design.selectedVariant ? design.selectedVariant.candidateId : undefined;
  if (!selectedId) return undefined;
  const candidate = (design.candidates ?? []).find((entry) => entry.candidateId === selectedId);
  return candidate ? candidate.nonFunctional : undefined;
}

/** @param {DetailedDesignCandidate} candidate @param {string} entityName @param {OutlineDesign} outline @returns {CoreFieldFlag[]} */
export function coreFieldFlagsOf(candidate, entityName, outline) {
  const coreFieldNames = new Set();
  for (const model of outline.coreModels ?? []) {
    for (const entity of model.entities ?? []) {
      if (entity.name === entityName) {
        for (const field of entity.coreFields ?? []) coreFieldNames.add(field);
      }
    }
  }
  const entity = (candidate.modelLayer ? candidate.modelLayer.entities : []).find((entry) => entry.name === entityName);
  return (entity ? entity.fields : []).map((field) => ({
    candidateId: candidate.candidateId,
    entity: entityName,
    field: field.name,
    isCore: coreFieldNames.has(field.name),
  }));
}

/** @param {ExecutionPlan} plan @param {NodeDeclaration[]} nodes @returns {LayerOrderEntry[]} */
export function layerOrder(plan, nodes) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  /** @type {Map<Ident, number>} */
  const depthCache = new Map();
  const depthOf = (/** @type {Ident} */ nodeId) => {
    const cached = depthCache.get(nodeId);
    if (cached !== undefined) return cached;
    let current = byId.get(nodeId);
    if (!current) throw new Error("节点不在生效节点集（设施错误）：" + nodeId);
    const chain = [nodeId];
    let depth = 0;
    let ancestorDepth = null;
    while (current.parentId) {
      const cachedDepth = depthCache.get(current.parentId);
      if (cachedDepth !== undefined) {
        ancestorDepth = cachedDepth;
        break;
      }
      if (chain.includes(current.parentId)) throw new Error("节点树成环（设施错误）：" + current.parentId);
      chain.push(current.parentId);
      const parent = byId.get(current.parentId);
      if (!parent) throw new Error("父节点不在生效节点集（设施错误）：" + current.parentId);
      current = parent;
      depth += 1;
    }
    const total = ancestorDepth === null ? depth : depth + 1 + ancestorDepth;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      depthCache.set(chain[i], total - i);
    }
    return total;
  };
  /** @type {Map<number, Ident[]>} */
  const groups = new Map();
  for (const unit of plan.units) {
    const isGroup = "groupId" in unit;
    const memberIds = /** @type {Ident[]} */ (isGroup ? unit.nodes : [unit.nodeId]);
    const unitId = isGroup ? unit.groupId : unit.nodeId;
    const layers = memberIds.map((id) => depthOf(id));
    if (new Set(layers).size > 1) throw new Error("节点组跨层（设施错误，I5.8）：" + unitId);
    const layer = layers[0];
    const bucket = groups.get(layer);
    if (bucket) bucket.push(unitId);
    else groups.set(layer, [unitId]);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([layer, unitIds]) => ({ layer, unitIds }));
}

/** @param {ScaleMetrics} metrics @param {ScaleThresholds} thresholds @returns {ScaleVerdict} */
export function scaleVerdict(metrics, thresholds) {
  const keys = ["nodeCount", "layerCount", "newModuleCount", "requiredTouchFileCount", "caseCount", "e2eCaseCount"];
  const metricValues = /** @type {Record<string, number>} */ (/** @type {unknown} */ (metrics));
  const thresholdValues = /** @type {Record<string, number>} */ (/** @type {unknown} */ (thresholds));
  const exceeded = keys.filter((key) => metricValues[key] > thresholdValues[key]);
  return { metrics, thresholds, shouldBeFull: exceeded.length > 0 };
}

/** git 子进程 locale 固定（SFE-1 同因）：本仓 queries 侧的 git 分类判定（非仓 / 历史不完整）文案前提不随宿主 locale 漂移 */
const GIT_C_ENV = { LC_ALL: "C", LANG: "C", LANGUAGE: "" };

/** @param {string[]} args @param {string} repoDir @returns {{ status: number | null; stdout: string; stderr: string }} */
function spawnGitC(args, repoDir) {
  return spawnSync("git", args, { cwd: repoDir, encoding: "utf8", env: { ...process.env, ...GIT_C_ENV } });
}

/** @param {string} repoDir @param {CommitHash} older @param {CommitHash} newer @returns {boolean} */
function isCommitAncestor(repoDir, older, newer) {
  const result = spawnGitC(["merge-base", "--is-ancestor", older, newer], repoDir);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error("testBaselineCommit 读取 git 链失败（设施错误）：" + (result.stderr || "git 不可用"));
  }
  return result.status === 0;
}

/**
 * 测试基线 commit（docs/1 §3.4 / I3.16）：三支取最近一次重建——8b 后 = design.cleanupCommitHash；修订改骨架 = DesignRevision.afterCommit；停等 / 阻塞待用户 保留后 = 最近一次 user-keep commit（Delivery.commits）。
 * @param {DetailedDesign} design
 * @param {Delivery} delivery
 * @returns {CommitHash}
 */
export function testBaselineCommit(design, delivery) {
  const candidates = [];
  if (design.cleanupCommitHash) candidates.push(design.cleanupCommitHash);
  for (const revision of delivery.designRevisions ?? []) {
    if (revision.affected.caseIds.length > 0) candidates.push(revision.afterCommit);
  }
  for (const commit of delivery.commits ?? []) {
    if (commit.commitKind === "user-keep") candidates.push(commit.hash);
  }
  if (candidates.length === 0) throw new Error("testBaselineCommit 需要测试基线 commit：8b 后 = cleanupCommitHash（I3.16）");
  let latest = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (isCommitAncestor(delivery.taskRepo, latest, candidate)) latest = candidate;
  }
  return latest;
}

/** @param {unknown} value @param {string} kind @returns {CommitHash} */
function asCommitHash(value, kind) {
  if (typeof value !== "string" || !/^[0-9a-f]{6,40}$/.test(value)) {
    throw new Error("参数错误：deliveryDiffCommit 的 " + kind + " 非 commit hash 形态（值形态 " + JSON.stringify(value) + "）：登记来源先核 hash 形态再入 git 参数（防 --output 类选项注入）");
  }
  return value;
}

/** @param {Delivery} delivery @returns {CommitHash} */
export function deliveryDiffCommit(delivery) {
  const archiveCommit = asCommitHash(delivery.testArchiveCommitHash, "testArchiveCommitHash");
  const baselineHash = asCommitHash(delivery.baselineCommit ? delivery.baselineCommit.hash : undefined, "baselineCommit.hash");
  // 一次取整条祖先链（OOB-10）：命令失败 = 历史读取失败，抛设施错误，不再静默 return archiveCommit
  const chain = spawnGitC(["rev-list", archiveCommit], delivery.taskRepo);
  if (chain.status !== 0) {
    const reason = (chain.stderr || "git 不可用").trim();
    const action = /not a git repository/i.test(reason)
      ? "在任务仓根目录（含 .git）执行，或核对 taskRepo 指向 git 仓库"
      : "确认任务仓历史完整（浅克隆先 git fetch --unshallow 加深历史）后重跑";
    throw new Error("deliveryDiffCommit 读取 git 链失败（设施错误）：" + reason + "；恢复动作：" + action);
  }
  const commits = chain.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  for (const commit of commits) {
    // 非 merge 歧义口径（OOB-10）：git show 对 merge commit 默认不列文件，含代码改动的 merge 会被误判成
    // 纯 .test 提交跳过；diff-tree -m 按 merge 全父并列出与各父的差异文件，--root 覆盖根提交
    const changed = spawnGitC(["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", "-z", commit], delivery.taskRepo);
    if (changed.status !== 0) {
      throw new Error("deliveryDiffCommit 读取提交改动失败（设施错误）：" + commit + "：" + (changed.stderr || "git 不可用").trim() + "；恢复动作：确认任务仓历史完整（浅克隆先 git fetch --unshallow）后重跑");
    }
    const files = changed.stdout.split("\0").map((line) => line.trim()).filter((line) => line.length > 0);
    if (files.some((file) => !file.startsWith(".test/"))) return commit;
    if (commit === baselineHash) break; // 基线边界：baseline 及更早的交付前历史不参与
  }
  // 到达基线边界仍无非 .test 提交 = 交付改动只有档案提交：I1.12 合法回退 testArchiveCommitHash
  return archiveCommit;
}

const QUERIES_CONTRACT = Object.freeze({ node: "N2", stage: 3, api: ["nodeLayer", "implRecordImplementer", "deliveryTier", "checkRoundVerdict", "candidateScoreAvg", "frozenFingerprint", "frozenSkeletonHash", "skeletonInvalidatedCandidates", "negotiationCycles", "layerIntegrationVerdict", "planScope", "caseLayer", "outlineRelationsOf", "modelChangesOf", "wiringConflictsOf", "commentBaselineAt", "anchorCheckOf", "attackNodeIdOf", "delegatedAuthority", "pausedDelegation", "effectiveNodes", "effectiveAttackCards", "candidateContextsDiff", "caseOrder", "estimatedTotal", "planNodeIds", "acceptanceRunIndex", "affectedCasesOf", "snapshotPlatformCounts", "acceptanceVerdict", "effectiveNonFunctional", "coreFieldFlagsOf", "layerOrder", "scaleVerdict", "testBaselineCommit", "deliveryDiffCommit"] });
