import os from "node:os";
import path from "node:path";
import { atomicWriteJson, hashEnvelope, readEnvelopeJson } from "./store.mjs";
import { appendRecord, readRecords } from "./records.mjs";
import { contentHash } from "./git.mjs";
import { deliveryDiffCommit } from "./queries.mjs";

/** @typedef {import('./types.d.ts').Delivery} Delivery */
/** @typedef {import('./types.d.ts').CompletionProof} CompletionProof */
/** @typedef {import('./types.d.ts').Tier} Tier */

/** @param {unknown} value @returns {Record<string, unknown>} */
function recordOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** @param {unknown} value @returns {unknown[]} */
function listOf(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {Record<string, unknown>} record @param {string} key @returns {string} */
function textOf(record, key) {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** @param {unknown} value @returns {number} */
function numOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** @param {string} runDir @param {string} relPath @returns {Promise<Record<string, unknown> | null>} */
async function aggregateAt(runDir, relPath) {
  // INJ-3：聚合读走严格信封读（readEnvelopeJson 等价物）——records/*.json 由 appendRecord 带哈希信封落盘，
  // 半截 / 手改 / 缺 hash 在 proof 消费侧同样拒读报设施错误，不再经 readJson 对无 hash 文件静默放行；
  // 文件不存在仍返回 null（聚合缺省语义不变）
  const value = await readEnvelopeJson(path.join(runDir, relPath));
  return value === null ? null : recordOf(value);
}

/**
 * @param {Record<string, unknown> | null} acceptance
 * @returns {{ runs: unknown[], latestRun: Record<string, unknown>, rerunRef: string, rerun: Record<string, unknown> }}
 */
function latestRunOf(acceptance) {
  const runs = listOf(acceptance === null ? undefined : acceptance.runs);
  const runIndex = runs.length - 1;
  const run = runIndex >= 0 ? recordOf(runs[runIndex]) : {};
  const reruns = listOf(run.reruns);
  const rerunIndex = reruns.length - 1;
  const rerun = rerunIndex >= 0 ? recordOf(reruns[rerunIndex]) : {};
  const rerunRef = rerunIndex < 0 ? "" : "records/acceptance.json#runs[" + String(runIndex) + "].reruns[" + String(rerunIndex) + "]";
  return { runs, latestRun: run, rerunRef, rerun };
}

/**
 * proof ① 判定证据轮引用（I1.3 ① / I7.8 层级合并的 proof 侧配合）：选定候选存在 重检 轮 = 经重检回在选，
 * 判定证据锚在其最新重检轮（该轮携带修订后新指纹，是回到在选的判定依据）；常规详细设计检查最新轮可能是
 * 该候选被淘汰时的旧轮（判不符合），引用它会与判定矛盾。无重检记录走常规最新详细设计检查轮（原行为不变）。
 * @param {Record<string, unknown> | null} design
 * @returns {string}
 */
function designRoundRefOf(design) {
  const rounds = listOf(design === null ? undefined : design.rounds);
  const selectedId = textOf(recordOf(design === null ? undefined : design.selectedVariant), "candidateId");
  if (selectedId.length > 0) {
    let latestRecheck = -1;
    let latestRecheckNo = -1;
    for (let i = 0; i < rounds.length; i += 1) {
      const round = recordOf(rounds[i]);
      if (round.checkKind !== "重检" || textOf(round, "candidateId") !== selectedId) continue;
      const roundNo = numOf(round.roundNo);
      if (roundNo >= latestRecheckNo) {
        latestRecheckNo = roundNo;
        latestRecheck = i;
      }
    }
    if (latestRecheck >= 0) return "records/design.json#rounds[" + String(latestRecheck) + "]";
  }
  let latest = -1;
  let latestRoundNo = -1;
  for (let i = 0; i < rounds.length; i += 1) {
    const round = recordOf(rounds[i]);
    if (round.checkKind !== "详细设计检查") continue;
    const roundNo = numOf(round.roundNo);
    if (roundNo >= latestRoundNo) {
      latestRoundNo = roundNo;
      latest = i;
    }
  }
  return latest < 0 ? "" : "records/design.json#rounds[" + String(latest) + "]";
}

/**
 * @param {Record<string, unknown>} delivery
 * @param {Record<string, unknown> | null} requirement
 * @param {unknown[]} cases
 * @returns {import('./types.d.ts').ProofRequirementCoverageRow[]}
 */
function requirementCoverageOf(delivery, requirement, cases) {
  const requirementIds = listOf(requirement === null ? undefined : requirement.statedGoals)
    .map((entry) => textOf(recordOf(entry), "requirementId"))
    .filter((id) => id.length > 0);
  const coverage = new Map();
  for (const entry of cases) {
    const caseRecord = recordOf(entry);
    const caseId = textOf(caseRecord, "caseId");
    if (caseId.length === 0) continue;
    for (const raw of listOf(caseRecord.requirementIds)) {
      const requirementId = typeof raw === "string" && raw.length > 0 ? raw : "";
      if (requirementId.length === 0) continue;
      const bucket = coverage.get(requirementId);
      if (bucket) bucket.push(caseId);
      else coverage.set(requirementId, [caseId]);
    }
  }
  /** @type {import('./types.d.ts').ProofRequirementCoverageRow[]} */
  const rows = [];
  for (const id of requirementIds) {
    const caseIds = coverage.get(id) ?? [];
    if (caseIds.length === 0) continue;
    rows.push({ requirementId: id, caseIds, status: "已覆盖" });
  }
  return rows;
}

/**
 * @param {Record<string, unknown> | null} design
 * @returns {import('./types.d.ts').NotVerifiedItem[]}
 */
function notVerifiedItemsOf(design) {
  const selectedId = textOf(recordOf(design === null ? undefined : design.selectedVariant), "candidateId");
  const candidates = listOf(design === null ? undefined : design.candidates).map((entry) => recordOf(entry));
  const selected = selectedId.length > 0 ? candidates.filter((candidate) => textOf(candidate, "candidateId") === selectedId) : [];
  const items = [];
  for (const candidate of selected) {
    for (const raw of listOf(recordOf(candidate.nonFunctional).subitemClassification)) {
      const subitem = recordOf(raw);
      if (subitem.category !== "不可机器核") continue;
      items.push({ candidateId: textOf(candidate, "candidateId"), subitemId: textOf(subitem, "subitemId"), reason: textOf(subitem, "notVerifiedReason") });
    }
  }
  return items;
}

/**
 * @param {unknown[]} gates
 * @returns {Map<string, Record<string, unknown>>}
 */
function redItemRefById(gates) {
  const refs = new Map();
  for (const gate of gates) {
    for (const item of listOf(recordOf(gate).redItems)) {
      const body = recordOf(item);
      const id = textOf(body, "redItemId");
      if (id.length > 0) refs.set(id, recordOf(body.ref));
    }
  }
  return refs;
}

/**
 * @param {Record<string, unknown>} delivery
 * @param {unknown[]} gates
 * @returns {import('./types.d.ts').AcceptedResidual[]}
 */
function acceptedResidualsOf(delivery, gates) {
  const refs = redItemRefById(gates);
  /** @type {import('./types.d.ts').AcceptedResidual[]} */
  const residuals = [];
  for (const entry of listOf(delivery.handlings)) {
    const handling = recordOf(entry);
    if (handling.userAction !== "已接受为残余") continue;
    const id = textOf(handling, "redItemId");
    const ref = refs.get(id);
    residuals.push({ kind: ref !== undefined && ref.kind === "case" ? "case" : "缺口", id: ref !== undefined && typeof ref.id === "string" && ref.id.length > 0 ? ref.id : id, source: "处理记录" });
  }
  for (const entry of listOf(delivery.delegatedHandlings)) {
    const handling = recordOf(entry);
    // SMW-4 消费侧兼容：新写侧统一 decisionPointRef，旧记录散落 handlingId / delegatedHandlingRef——
    // 依次取第一个非空，不再因字段分裂把托管处置静默归零
    const id = textOf(recordOf(handling.decisionPointRef), "id") || textOf(handling, "handlingId") || textOf(handling, "delegatedHandlingRef");
    if (id.length === 0) continue;
    const ref = refs.get(id);
    residuals.push({ kind: ref !== undefined && ref.kind === "case" ? "case" : "缺口", id: ref !== undefined && typeof ref.id === "string" && ref.id.length > 0 ? ref.id : id, source: "托管处置" });
  }
  return residuals;
}

/**
 * 生成完成证明（九字段，I1.5）。
 * @param {Delivery} delivery
 * @returns {Promise<CompletionProof>}
 */
/**
 * @param {Delivery} delivery
 * @param {{ currentHash?: string }} [options] 调用方已算的当前任务仓内容哈希（同一 finish 流程只算一次，RS-119 性能约束）
 */
export async function buildProof(delivery, options) {
  const body = recordOf(delivery);
  const runDir = textOf(body, "runDir").length > 0 ? textOf(body, "runDir") : null;
  const taskRepo = textOf(body, "taskRepo").length > 0 ? textOf(body, "taskRepo") : null;
  const requirement = runDir === null ? null : await aggregateAt(runDir, "records/requirement.json");
  const design = runDir === null ? null : await aggregateAt(runDir, "records/design.json");
  const acceptance = runDir === null ? null : await aggregateAt(runDir, "records/acceptance.json");
  const cases = runDir === null ? [] : await readRecords(runDir, "Case");
  const attempts = runDir === null ? [] : await readRecords(runDir, "CaseAttempt");
  const gates = runDir === null ? [] : await readRecords(runDir, "GateRecord");

  const tierChanges = listOf(body.tierChanges);
  const lastTierChange = tierChanges.length > 0 ? recordOf(tierChanges[tierChanges.length - 1]) : null;
  const tierValue = lastTierChange === null ? undefined : lastTierChange.nextTier ?? lastTierChange.after;
  const deliveryIdentity = {
    name: textOf(body, "name"),
    tier: /** @type {Tier} */ (/** @type {unknown} */ (typeof tierValue === "string" ? tierValue : "")),
    skillVersion: textOf(body, "skillVersion"),
  };

  const archiveCommit = textOf(body, "testArchiveCommitHash");
  const baselineHash = textOf(recordOf(body.baselineCommit), "hash");
  const diffCommit = archiveCommit.length > 0 && baselineHash.length > 0 && taskRepo !== null ? deliveryDiffCommit(delivery) : archiveCommit;
  const finalCommits = { deliveryDiffCommit: diffCommit, testArchiveCommitHash: archiveCommit, baselineCommit: baselineHash };

  const requirementCoverage = requirementCoverageOf(body, requirement, cases);

  const acceptanceState = latestRunOf(acceptance);
  const conformanceRecords = listOf(acceptance === null ? undefined : acceptance.designConformance);
  const changes = listOf(acceptance === null ? undefined : acceptance.changes);
  const changesPresent = acceptance !== null && Array.isArray(acceptance.changes);
  const designRoundRef = designRoundRefOf(design);
  /** @type {[string, string, string, string, string]} */
  const conjunctEvidenceRefs = [
    designRoundRef,
    acceptanceState.rerunRef,
    conformanceRecords.length > 0 ? "records/acceptance.json#designConformance[" + String(conformanceRecords.length - 1) + "]" : "",
    changesPresent ? "records/acceptance.json#changes" : "",
    acceptanceState.rerunRef,
  ];
  const acceptanceVerdict = { runId: textOf(acceptanceState.latestRun, "runId"), conjunctEvidenceRefs };

  const effectiveCaseAttempts = [];
  if (runDir !== null && taskRepo !== null) {
    const currentHash = options !== null && typeof options === "object" && typeof /** @type {{ currentHash?: unknown }} */ (options).currentHash === "string" ? /** @type {{ currentHash: string }} */ (options).currentHash : await contentHash("HEAD", taskRepo);
    const estimateByCase = new Map(cases.map((entry) => [textOf(recordOf(entry), "caseId"), numOf(recordOf(entry).estimatedMs)]));
    const latestByCase = new Map();
    for (const entry of attempts) {
      const attempt = recordOf(entry);
      if (textOf(attempt, "codeHash") !== currentHash) continue;
      latestByCase.set(textOf(attempt, "caseId"), attempt);
    }
    for (const [caseId, attempt] of latestByCase) {
      effectiveCaseAttempts.push({ caseId, attemptId: textOf(attempt, "attemptId"), cpuMs: numOf(attempt.cpuMs), estimatedMs: estimateByCase.get(caseId) ?? 0, passed: textOf(attempt, "result") === "通过" });
    }
  }

  const assertionChangeSummary = {
    designStageCount: changes.filter((entry) => recordOf(entry).state === "已登记设计期").length,
    closedCount: changes.filter((entry) => recordOf(entry).state === "已关闭").length,
    rejectedCount: changes.filter((entry) => recordOf(entry).state === "已打回").length,
  };

  const designConformanceAndAttackRefs = {
    designConformanceRecordRefs: conformanceRecords.map((_, i) => "records/acceptance.json#designConformance[" + String(i) + "]"),
    attackRecordRefs: listOf(acceptance === null ? undefined : acceptance.attackRecords).map((_, i) => "records/acceptance.json#attackRecords[" + String(i) + "]"),
  };

  const allowedDeviations = [];
  for (const entry of conformanceRecords) {
    for (const ruling of listOf(recordOf(entry).rulings)) {
      if (recordOf(ruling).ruling === "允许偏离") allowedDeviations.push(ruling);
    }
  }
  const residualList = {
    delegatedHandlings: /** @type {import('./types.d.ts').DelegatedHandling[]} */ (/** @type {unknown} */ (listOf(body.delegatedHandlings))),
    undecidedItems: listOf(requirement === null ? undefined : requirement.pendingRulings).filter((entry) => recordOf(entry).resolutionState === "未处置"),
    allowedDeviations: /** @type {import('./types.d.ts').DesignConformanceRuling[]} */ (/** @type {unknown} */ (allowedDeviations)),
    notVerifiedItems: notVerifiedItemsOf(design),
    acceptedResiduals: acceptedResidualsOf(body, gates),
  };

  const decisionRecordRefs = listOf(design === null ? undefined : design.adrs).map((entry) => {
    const adr = recordOf(entry);
    return {
      adrId: textOf(adr, "adrId"),
      filePath: textOf(adr, "filePath"),
      selectedCandidateId: textOf(adr, "selectedCandidateId"),
      rejectedCandidateIds: listOf(adr.rejectedCandidateIds).filter((id) => typeof id === "string").map((id) => /** @type {string} */ (id)),
    };
  });

  return {
    deliveryIdentity,
    finalCommits,
    requirementCoverage,
    acceptanceVerdict,
    effectiveCaseAttempts,
    assertionChangeSummary,
    designConformanceAndAttackRefs,
    residualList,
    decisionRecordRefs,
  };
}

/**
 * 完成证明 + 已交付原子转移（I1.19）。
 * @param {Delivery} delivery
 * @returns {Promise<{ proofPath: string }>}
 */
/**
 * @param {Delivery} delivery
 * @param {{ currentHash?: string }} [options] 透传 buildProof 的已算内容哈希（RS-119 性能约束）
 */
export async function finishDelivery(delivery, options) {
  const passedBody = recordOf(delivery);
  const passedRunDir = textOf(passedBody, "runDir").length > 0 ? textOf(passedBody, "runDir") : null;
  // SMW-6：落盘前从磁盘重读最新 Delivery 聚合为基——调用方传入的可能是陈旧快照，
  // 直接 spread 会把并发登记的 handlings / commits 整体回滚
  let body = passedBody;
  if (passedRunDir !== null) {
    const latest = await aggregateAt(passedRunDir, "records/delivery.json");
    if (latest !== null) body = latest;
  }
  const runDir = textOf(body, "runDir").length > 0 ? textOf(body, "runDir") : null;
  const proofPath = runDir === null
    ? path.join(os.tmpdir(), "trellis-proof-" + String(Date.now()), "proof.json")
    : path.join(runDir, "proof.json");
  const proof = await buildProof(/** @type {Delivery} */ (/** @type {unknown} */ (body)), options);
  await atomicWriteJson(proofPath, hashEnvelope(proof));
  if (runDir !== null) {
    // SMW-6：proof 组装（含多次异步 IO）后重读校验 state 未被并发推进——被推进 = 设施错误不写已交付，
    // 避免用旧快照回滚并发登记后还落上与记录矛盾的「已交付」
    const current = await aggregateAt(runDir, "records/delivery.json");
    const baseState = textOf(body, "state");
    const currentState = current === null ? baseState : textOf(current, "state");
    if (current !== null && currentState !== baseState) {
      throw new Error("设施错误（退出码 2）：finishDelivery 期间 Delivery 聚合被并发推进（state " + JSON.stringify(baseState) + " → " + JSON.stringify(currentState) + "），不写已交付；恢复动作：重新读取交付聚合（并发登记以磁盘为准，未被覆盖）后重跑 finish");
    }
    await appendRecord(runDir, "Delivery", { ...body, proof, state: "已交付" });
  }
  return { proofPath };
}

const PROOF_CONTRACT = Object.freeze({ node: "N7", stage: 4, api: ["buildProof", "finishDelivery"] });
