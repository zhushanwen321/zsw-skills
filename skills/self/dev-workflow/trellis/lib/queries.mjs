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

/**
 * 检查轮次判定（docs/1 §3.0 verdict）：最新轮 ∧(criteria.result = 符合)，判据集排除已接受为残余的缺口（gapId ∈ residualGapIds，I1.26）。
 * @param {CheckRound[]} rounds
 * @param {{ checkKind: string; planId?: Ident; candidateId?: Ident; layer?: number | LayerName }} key
 * @param {Ident[]} [residualGapIds] 已接受为残余的缺口标识清单（处理记录 / 托管处置 登记）；缺省 = 不排除
 * @returns {Verdict | null}
 */
export function checkRoundVerdict(rounds, key, residualGapIds) {
  const matched = rounds.filter((round) =>
    round.checkKind === key.checkKind
    && (key.planId === undefined || round.planId === key.planId)
    && (key.candidateId === undefined || round.candidateId === key.candidateId)
    && (key.layer === undefined || round.layer === key.layer));
  if (matched.length === 0) return null;
  const latest = matched.reduce((a, b) => (b.roundNo >= a.roundNo ? b : a));
  const residuals = residualGapIds ?? [];
  return latest.criteria.filter((criterion) => criterion.gapId === undefined || !residuals.includes(criterion.gapId)).every((criterion) => criterion.result === "符合") ? "符合" : "不符合";
}

/** @param {CandidateScore} score @returns {number} */
export function candidateScoreAvg(score) {
  return (score.goalFit.score + score.architectureSoundness.score + score.simplicity.score + score.testability.score + score.implementationRisk.score) / 5;
}

/** @param {CheckRound[]} rounds @param {Ident} candidateId @returns {Hash | null} */
export function frozenFingerprint(rounds, candidateId) {
  const matched = rounds.filter((round) => round.checkKind === "详细设计检查" && round.candidateId === candidateId);
  if (matched.length === 0) return null;
  const latest = matched.reduce((a, b) => (b.roundNo >= a.roundNo ? b : a));
  return latest.criteria.every((criterion) => criterion.result === "符合") ? latest.designFingerprint : null;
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

/** @param {string} repoDir @param {CommitHash} older @param {CommitHash} newer @returns {boolean} */
function isCommitAncestor(repoDir, older, newer) {
  const result = spawnSync("git", ["-C", repoDir, "merge-base", "--is-ancestor", older, newer], { encoding: "utf8" });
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

/** @param {Delivery} delivery @returns {CommitHash} */
export function deliveryDiffCommit(delivery) {
  const archiveCommit = delivery.testArchiveCommitHash;
  const baselineHash = delivery.baselineCommit ? delivery.baselineCommit.hash : undefined;
  if (!archiveCommit) throw new Error("deliveryDiffCommit 需要 testArchiveCommitHash（终态前必填，I1.12）");
  if (!baselineHash) throw new Error("deliveryDiffCommit 需要 baselineCommit（配置完成时必填）");
  let current = archiveCommit;
  for (let hop = 0; hop < 100000; hop += 1) {
    const changed = spawnSync("git", ["-C", delivery.taskRepo, "show", "--name-only", "--pretty=format:", current], { encoding: "utf8" });
    if (changed.status !== 0) {
      throw new Error("deliveryDiffCommit 读取 git 链失败（设施错误）：" + (changed.stderr || "git 不可用"));
    }
    const files = changed.stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    /** trellis-annotation: 13b r4 红项修复（CA-4 finish 链定位）——找首个非 .test-only 提交的 return 判定须先于 rev-parse（原序在根提交环境必炸：baseline=根时链上首个 diff 提交即根，查其父不存在）；父链尽头仍无 diff 提交时按既有兜底语义 return archiveCommit（与 parentHash === baselineHash 同款） */
    if (files.some((file) => !file.startsWith(".test/"))) return current;
    const parent = spawnSync("git", ["-C", delivery.taskRepo, "rev-parse", current + "^"], { encoding: "utf8" });
    if (parent.status !== 0) {
      return archiveCommit;
    }
    const parentHash = parent.stdout.trim();
    if (parentHash === baselineHash || parentHash === current) return archiveCommit;
    current = parentHash;
  }
  return archiveCommit;
}

const QUERIES_CONTRACT = Object.freeze({ node: "N2", stage: 3, api: ["nodeLayer", "implRecordImplementer", "deliveryTier", "checkRoundVerdict", "candidateScoreAvg", "frozenFingerprint", "negotiationCycles", "layerIntegrationVerdict", "planScope", "caseLayer", "outlineRelationsOf", "modelChangesOf", "wiringConflictsOf", "commentBaselineAt", "anchorCheckOf", "attackNodeIdOf", "delegatedAuthority", "pausedDelegation", "effectiveNodes", "effectiveAttackCards", "candidateContextsDiff", "caseOrder", "estimatedTotal", "planNodeIds", "acceptanceRunIndex", "affectedCasesOf", "snapshotPlatformCounts", "acceptanceVerdict", "effectiveNonFunctional", "coreFieldFlagsOf", "layerOrder", "scaleVerdict", "testBaselineCommit", "deliveryDiffCommit"] });
