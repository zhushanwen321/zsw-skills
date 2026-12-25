// queries 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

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

/** @param {ExecutionPlan} plan @param {Ident} nodeId @returns {LayerName} */
export function nodeLayer(plan, nodeId) {
  throw notImplemented("queries.nodeLayer（阶段 3）：" + plan.planId + " / " + nodeId);
}

/** @param {ImplementationRecord} record @returns {Ident | null} */
export function implRecordImplementer(record) {
  throw notImplemented("queries.implRecordImplementer（阶段 3）：" + record.nodeId);
}

/** @param {Delivery} delivery @returns {Tier} */
export function deliveryTier(delivery) {
  throw notImplemented("queries.deliveryTier（阶段 3）：" + delivery.deliveryId);
}

/** @param {CheckRound[]} rounds @param {{ checkKind: string; planId?: Ident; candidateId?: Ident }} key @returns {Verdict | null} */
export function checkRoundVerdict(rounds, key) {
  throw notImplemented("queries.checkRoundVerdict（阶段 3）：" + rounds.length + " / " + key.checkKind);
}

/** @param {CandidateScore} score @returns {number} */
export function candidateScoreAvg(score) {
  throw notImplemented("queries.candidateScoreAvg（阶段 3）：" + score.candidateId);
}

/** @param {CheckRound[]} rounds @param {Ident} candidateId @returns {Hash | null} */
export function frozenFingerprint(rounds, candidateId) {
  throw notImplemented("queries.frozenFingerprint（阶段 3）：" + rounds.length + " / " + candidateId);
}

/** @param {DurationNegotiation} negotiation @returns {number} */
export function negotiationCycles(negotiation) {
  throw notImplemented("queries.negotiationCycles（阶段 3）：" + negotiation.steps.length);
}

/** @param {LayerIntegrationRecord[]} integrations @param {LayerName} layer @returns {Verdict | null} */
export function layerIntegrationVerdict(integrations, layer) {
  throw notImplemented("queries.layerIntegrationVerdict（阶段 3）：" + integrations.length + " / " + layer);
}

/** @param {ExecutionPlan} plan @param {DesignRevision[]} revisions @returns {PlanScope} */
export function planScope(plan, revisions) {
  throw notImplemented("queries.planScope（阶段 3）：" + plan.planId + " / " + revisions.length);
}

/** @param {CaseRecord} caseRecord @param {ExecutionPlan} plan @returns {LayerName} */
export function caseLayer(caseRecord, plan) {
  throw notImplemented("queries.caseLayer（阶段 3）：" + caseRecord.caseId + " / " + plan.planId);
}

/** @param {OutlineDesign} outline @returns {ModelRelation[]} */
export function outlineRelationsOf(outline) {
  throw notImplemented("queries.outlineRelationsOf（阶段 3）：" + outline.outlineId);
}

/** @param {unknown} currentModels @param {unknown} coreModels @returns {ModelChangeView[]} */
export function modelChangesOf(currentModels, coreModels) {
  throw notImplemented("queries.modelChangesOf（阶段 3）：" + String(currentModels !== undefined) + " / " + String(coreModels !== undefined));
}

/** @param {OutlineDesign} outline @returns {WiringConflict[]} */
export function wiringConflictsOf(outline) {
  throw notImplemented("queries.wiringConflictsOf（阶段 3）：" + outline.outlineId);
}

/** @param {unknown} records @param {{ stage: string }} ref @returns {unknown} */
export function commentBaselineAt(records, ref) {
  throw notImplemented("queries.commentBaselineAt（阶段 3）：" + ref.stage + " / " + String(records !== undefined));
}

/** @param {ImplementationRecord} record @returns {AnchorCheck | null} */
export function anchorCheckOf(record) {
  throw notImplemented("queries.anchorCheckOf（阶段 3）：" + record.nodeId);
}

/** @param {DefectFinding} finding @param {ExecutionPlan} plan @returns {Ident | null} */
export function attackNodeIdOf(finding, plan) {
  throw notImplemented("queries.attackNodeIdOf（阶段 3）：" + String(finding !== undefined) + " / " + plan.planId);
}

/** @param {Delivery} delivery @returns {boolean} */
export function delegatedAuthority(delivery) {
  throw notImplemented("queries.delegatedAuthority（阶段 3）：" + delivery.deliveryId);
}

/** @param {Delivery} delivery @returns {boolean} */
export function pausedDelegation(delivery) {
  throw notImplemented("queries.pausedDelegation（阶段 3）：" + delivery.deliveryId);
}

/** @param {DetailedDesign} design @param {ExecutionPlan} plan @returns {NodeDeclaration[]} */
export function effectiveNodes(design, plan) {
  throw notImplemented("queries.effectiveNodes（阶段 3）：" + String(design !== undefined) + " / " + plan.planId);
}

/** @param {SkillConfigFile} config @param {Array<unknown>} plans @param {DesignRevision[]} revisions @returns {AttackCardEntry[]} */
export function effectiveAttackCards(config, plans, revisions) {
  throw notImplemented("queries.effectiveAttackCards（阶段 3）：" + config.languageType + " / " + plans.length + " / " + revisions.length);
}

/** @param {OutlineDesign} outline @param {DetailedDesignCandidate} candidate @returns {CandidateContextsDiff} */
export function candidateContextsDiff(outline, candidate) {
  throw notImplemented("queries.candidateContextsDiff（阶段 3）：" + outline.outlineId + " / " + candidate.candidateId);
}

/** @param {CaseRecord[]} cases @returns {CaseRecord[]} */
export function caseOrder(cases) {
  throw notImplemented("queries.caseOrder（阶段 3）：" + cases.length);
}

/** @param {ExecutionPlan} plan @returns {number} */
export function estimatedTotal(plan) {
  throw notImplemented("queries.estimatedTotal（阶段 3）：" + plan.planId);
}

/** @param {ExecutionPlan} plan @param {DetailedDesign} design @returns {Ident[]} */
export function planNodeIds(plan, design) {
  throw notImplemented("queries.planNodeIds（阶段 3）：" + plan.planId + " / " + String(design !== undefined));
}

/** @param {Acceptance} acceptance @returns {number} */
export function acceptanceRunIndex(acceptance) {
  throw notImplemented("queries.acceptanceRunIndex（阶段 3）：" + String(acceptance !== undefined));
}

/** @param {DefectFinding} finding @param {CaseRecord[]} cases @returns {Ident[]} */
export function affectedCasesOf(finding, cases) {
  throw notImplemented("queries.affectedCasesOf（阶段 3）：" + String(finding !== undefined) + " / " + cases.length);
}

/** @param {ConversationSnapshot} snapshot @returns {Record<SessionPlatform, number>} */
export function snapshotPlatformCounts(snapshot) {
  throw notImplemented("queries.snapshotPlatformCounts（阶段 3）：" + snapshot.snapshotVersion);
}

/** @param {Acceptance} acceptance @returns {Verdict} */
export function acceptanceVerdict(acceptance) {
  throw notImplemented("queries.acceptanceVerdict（阶段 3）：" + String(acceptance !== undefined));
}

/** @param {DetailedDesign} design @param {ExecutionPlan} plan @returns {NonFunctionalSubitem[]} */
export function effectiveNonFunctional(design, plan) {
  throw notImplemented("queries.effectiveNonFunctional（阶段 3）：" + String(design !== undefined) + " / " + plan.planId);
}

/** @param {DetailedDesignCandidate} candidate @param {string} entityName @returns {CoreFieldFlag[]} */
export function coreFieldFlagsOf(candidate, entityName) {
  throw notImplemented("queries.coreFieldFlagsOf（阶段 3）：" + candidate.candidateId + " / " + entityName);
}

/** @param {ExecutionPlan} plan @returns {LayerOrderEntry[]} */
export function layerOrder(plan) {
  throw notImplemented("queries.layerOrder（阶段 3）：" + plan.planId);
}

/** @param {ScaleMetrics} metrics @param {ScaleThresholds} thresholds @returns {ScaleVerdict} */
export function scaleVerdict(metrics, thresholds) {
  throw notImplemented("queries.scaleVerdict（阶段 3）：" + String(metrics !== undefined) + " / " + String(thresholds !== undefined));
}

/** @param {DetailedDesign} design @returns {CommitHash} */
export function testBaselineCommit(design) {
  throw notImplemented("queries.testBaselineCommit（阶段 3）：" + String(design !== undefined));
}

/** @param {Delivery} delivery @returns {CommitHash} */
export function deliveryDiffCommit(delivery) {
  throw notImplemented("queries.deliveryDiffCommit（阶段 3）：" + delivery.deliveryId);
}

/** @candidate trellis:A */
const QUERIES_CONTRACT_D_A = Object.freeze({ node: "N2", stage: 3, api: ["nodeLayer", "implRecordImplementer", "deliveryTier", "checkRoundVerdict", "candidateScoreAvg", "frozenFingerprint", "negotiationCycles", "layerIntegrationVerdict", "planScope", "caseLayer", "outlineRelationsOf", "modelChangesOf", "wiringConflictsOf", "commentBaselineAt", "anchorCheckOf", "attackNodeIdOf", "delegatedAuthority", "pausedDelegation", "effectiveNodes", "effectiveAttackCards", "candidateContextsDiff", "caseOrder", "estimatedTotal", "planNodeIds", "acceptanceRunIndex", "affectedCasesOf", "snapshotPlatformCounts", "acceptanceVerdict", "effectiveNonFunctional", "coreFieldFlagsOf", "layerOrder", "scaleVerdict", "testBaselineCommit", "deliveryDiffCommit"] });
