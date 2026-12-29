
import { readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { diffNameStatus, isAncestor } from "../git.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, readSources, candidateSuffixFileHits, addCandidateMarkerZeroCheck, addCommentZeroCheck, typecheckCheck, asRecord, asString, asArray, asStringArray } from "./shared.mjs";
import { evaluateRepoComments } from "../comment-policy.mjs";

const ADR_FILE_NAME = /^ADR-(\d{3})(?!\d).*\.md$/;

/**
 * @typedef {Object} Stage8bContext
 * @property {string} repoDir
 * @property {string} [candidatesCommitHash]
 * @property {string} [cleanupCommitHash]
 * @property {unknown[]} [effectiveNodes]
 * @property {string} [selectedCandidateId]
 * @property {string[]} [selectedCandidateIds]
 * @property {string[]} [rejectedCandidateIds]
 * @property {{ caseIds?: unknown; rebuiltAtCommit?: unknown }} [testBaseline]
 * @property {unknown[]} [cases]
 * @property {string[]} [requiredFiles]
 * @property {string} [typecheckCommand]
 * @property {number} [typecheckTimeoutMs]
 * @property {unknown} [inputFingerprint]
 */

/**
 * @param {Stage8bContext} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage8b(ctx) {
  const j = createJudgement("8b");
  if (typeof ctx.repoDir !== "string" || ctx.repoDir.length === 0) {
    j.facility("inputs", "设施错误：ctx.repoDir 缺失，gate 8b 无法定位任务仓；恢复动作 = cli 接线传入任务仓根目录后重跑");
    return j.finish();
  }
  if (typeof ctx.candidatesCommitHash !== "string" || ctx.candidatesCommitHash.length === 0) {
    j.facility("inputs", "设施错误：ctx.candidatesCommitHash 缺失（清理 diff 起点）；恢复动作 = 登记清理前详细候选 commit 后重跑 gate 8b");
    return j.finish();
  }
  const head = await gitHeadOf(ctx.repoDir);
  if (!head.ok || head.head === undefined) {
    j.facility("inputs", "设施错误：任务仓 HEAD 解析不出（" + (head.error ?? "未知") + "）；恢复动作 = 核对任务仓 git 状态后重跑 gate 8b");
    return j.finish();
  }
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  j.facts.head = head.head;

  const candidatesAnchored = ctx.candidatesCommitHash === head.head || await isAncestor(ctx.candidatesCommitHash, head.head, ctx.repoDir);
  if (!candidatesAnchored) {
    j.add("commit-integrity", "清理基线 commit " + ctx.candidatesCommitHash + " 不在当前 HEAD 历史链上；恢复动作 = 核对清理基线登记后重跑 gate 8b", "红项", { kind: "候选", id: ctx.candidatesCommitHash });
  }
  if (typeof ctx.cleanupCommitHash === "string" && ctx.cleanupCommitHash.length > 0) {
    const cleanupAnchored = ctx.cleanupCommitHash === head.head || await isAncestor(ctx.cleanupCommitHash, head.head, ctx.repoDir);
    if (!cleanupAnchored) {
      j.add("commit-integrity", "清理 commit " + ctx.cleanupCommitHash + " 不在当前 HEAD 历史链上；恢复动作 = 重新完成清理 commit 并更新 cleanupCommitHash 后重跑 gate 8b", "红项", { kind: "候选", id: ctx.cleanupCommitHash });
    }
  }

  const diff = await diffNameStatus(ctx.candidatesCommitHash, head.head, ctx.repoDir);
  j.facts.cleanupDiff = { entryCount: diff.length, entries: diff.map((entry) => ({ path: entry.path, status: entry.status, additions: entry.additions, deletions: entry.deletions })) };
  const diffPaths = new Set(diff.map((entry) => entry.path));
  for (const entry of diff) {
    const isPureDelete = entry.status === "D" || (entry.status === "M" && entry.additions === 0);
    const isPureRename = entry.status.startsWith("R") && entry.additions === 0 && basename(entry.path).match(/^(.+)__([a-z][a-z0-9]{0,15})\.(ts|mts|js|mjs)$/) === null;
    const isAdrAddition = entry.path.startsWith("docs/adr/");
    if (!isPureDelete && !isPureRename && !isAdrAddition) {
      j.add("design-diff", "清理 diff 含非清理改动：" + entry.path + "（" + entry.status + " +" + String(entry.additions) + " -" + String(entry.deletions) + "），违反 I3.14 无未标记设计改动核；恢复动作 = 按 I3.10 统一最终命名（临时名 → 最终名）与 I2.9 完备清理后重新 commit 并重跑 gate 8b", "红项", { kind: "候选", id: entry.path });
    }
  }

  const files = listSourceFiles(ctx.repoDir);
  j.facts.scannedFileCount = files.length;

  await addCandidateMarkerZeroCheck(j, ctx.repoDir, files);
  const suffixFileHits = candidateSuffixFileHits(files);
  j.facts["suffix-files"] = { hitCount: suffixFileHits.length, hits: suffixFileHits };
  for (const hit of suffixFileHits) {
    j.add("marker-cleanup", "临时候选文件名残留（I3.10 统一最终命名核）：" + hit + "；恢复动作 = 经 renameSymbol 统一为最终名后重新 commit 并重跑 gate 8b", "红项", { kind: "候选", id: hit });
  }

  const selectedCandidateId = asString(ctx.selectedCandidateId);
  if (selectedCandidateId === null) {
    j.facility("effective-view", "设施错误：ctx.selectedCandidateId 缺失（I3.11 生效节点归属基准）；恢复动作 = 登记 design 选中候选后重跑 gate 8b");
  }
  const effectiveNodesRaw = asArray(ctx.effectiveNodes) ?? [];
  j.facts["effective-view"] = { selectedCandidateId, effectiveCount: effectiveNodesRaw.length };
  for (const raw of effectiveNodesRaw) {
    const rec = asRecord(raw);
    const nodeId = rec === null ? null : asString(rec.nodeId);
    const candidateId = rec === null ? null : asString(rec.candidateId);
    if (nodeId === null) continue;
    if (candidateId !== null && selectedCandidateId !== null && candidateId !== selectedCandidateId) {
      j.add("effective-view", "生效节点 " + nodeId + " 归属未选候选 " + candidateId + "（选中候选 = " + selectedCandidateId + "，I3.11 生效节点 = 选中候选）；恢复动作 = 按 design 选中候选重建生效节点集后重跑 gate 8b", "红项", { kind: "节点", id: nodeId });
    }
  }

  const testBaseline = asRecord(ctx.testBaseline);
  const baselineCaseIds = testBaseline === null ? null : asStringArray(testBaseline.caseIds);
  const casesRaw = asArray(ctx.cases) ?? [];
  const recordCaseIds = [];
  for (const raw of casesRaw) {
    const rec = asRecord(raw);
    const caseId = rec === null ? null : asString(rec.caseId);
    if (caseId !== null) recordCaseIds.push(caseId);
  }
  if (baselineCaseIds === null) {
    j.facility("test-baseline-rebuild", "设施错误：ctx.testBaseline.caseIds 缺失（I3.16 清理后基线重建核的数据源）；恢复动作 = 登记 testBaseline 后重跑 gate 8b");
  } else {
    const baselineSet = new Set(baselineCaseIds);
    const recordSet = new Set(recordCaseIds);
    const missingInBaseline = recordCaseIds.filter((caseId) => !baselineSet.has(caseId));
    const missingInRecords = baselineCaseIds.filter((caseId) => !recordSet.has(caseId));
    j.facts["test-baseline-rebuild"] = { baselineCount: baselineCaseIds.length, recordCount: recordCaseIds.length, missingInBaseline, missingInRecords };
    if (missingInBaseline.length > 0 || missingInRecords.length > 0) {
      j.add("test-baseline-rebuild", "清理后测试基线未重建（I3.16：基线 caseId 集与 case 记录集不一致——基线缺 " + (missingInBaseline.join(" / ") || "（无）") + "；记录缺 " + (missingInRecords.join(" / ") || "（无）") + "）；恢复动作 = 重建测试基线（testBaseline 骨架链接与断言指纹快照）后重跑 gate 8b");
    }
    const rebuiltAtCommit = testBaseline === null ? null : asString(testBaseline.rebuiltAtCommit);
    if (rebuiltAtCommit !== null) {
      const rebuiltAnchored = rebuiltAtCommit === head.head || await isAncestor(rebuiltAtCommit, head.head, ctx.repoDir);
      if (!rebuiltAnchored) {
        j.add("test-baseline-rebuild", "测试基线重建点 " + rebuiltAtCommit + " 不在当前 HEAD 历史链上（I3.16 基线先于清理点 = 未重建）；恢复动作 = 在清理 commit 之后重建基线并更新 rebuiltAtCommit 后重跑 gate 8b");
      }
    }
  }

  const selectedIds = asStringArray(ctx.selectedCandidateIds) ?? [];
  const rejectedIds = asStringArray(ctx.rejectedCandidateIds) ?? [];
  const decidedCount = selectedIds.length + rejectedIds.length;
  if (decidedCount >= 2) {
    checkAdr(j, ctx, diffPaths, selectedIds, rejectedIds);
  } else {
    j.facts.adr = { decidedCount, selectedIds, rejectedIds, checkSkipped: "选型涉及候选 " + String(decidedCount) + " 个（<2），I3.18 触发条件不成立" };
  }

  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Stage8bContext} ctx
 * @param {Set<string>} diffPaths
 * @param {string[]} selectedIds
 * @param {string[]} rejectedIds
 * @returns {void}
 */
function checkAdr(j, ctx, diffPaths, selectedIds, rejectedIds) {
  const adrDir = join(ctx.repoDir, "docs", "adr");
  /** @type {string[]} */
  const adrFiles = [];
  try {
    adrFiles.push(...readdirSync(adrDir).filter((name) => ADR_FILE_NAME.test(name)));
  } catch {
    adrFiles.length = 0;
  }
  if (adrFiles.length === 0) {
    j.add("adr", "选型涉及 " + String(selectedIds.length + rejectedIds.length) + " 个候选但 docs/adr/ 无 ADR-NNN 文件（I3.18 ADR 形式核）；恢复动作 = 写 ADR 记录选定与不采用的选择引用（理由核归独立检查者）后重跑 gate 8b", "红项", { kind: "候选", id: "docs/adr/" });
    return;
  }
  const sources = readSources(adrDir, adrFiles).map((entry) => ({ filePath: entry.filePath, sourceText: entry.sourceText }));
  const covering = sources.filter((entry) => {
    const mentionsSelected = selectedIds.every((id) => entry.sourceText.includes(id));
    const mentionsRejected = rejectedIds.some((id) => entry.sourceText.includes(id));
    return mentionsSelected && mentionsRejected;
  });
  if (covering.length === 0) {
    j.facts.adr = { decidedCount: selectedIds.length + rejectedIds.length, selectedIds, rejectedIds, files: adrFiles, coveringFiles: [] };
    j.add("adr", "ADR 文件未覆盖选定 vs 不采用的选择引用（须同时含选定候选 " + selectedIds.join(" / ") + " 与不采用候选 " + (rejectedIds.join(" / ") || "（清单为空）") + " 的引用，I3.18）；恢复动作 = 补齐 ADR 选择引用后重跑 gate 8b", "红项", { kind: "候选", id: "docs/adr/" });
    return;
  }
  const requiredFiles = new Set(asStringArray(ctx.requiredFiles) ?? []);
  const inDiffOrRequired = covering.some((entry) => diffPaths.has("docs/adr/" + entry.filePath) || requiredFiles.has("docs/adr/" + entry.filePath));
  j.facts.adr = { decidedCount: selectedIds.length + rejectedIds.length, selectedIds, rejectedIds, files: adrFiles, coveringFiles: covering.map((entry) => entry.filePath), inDiffOrRequired };
  if (!inDiffOrRequired) {
    j.add("adr", "ADR 文件不在清理 diff 与必动文件清单内（文件 ∈ 必动文件核，I3.18 / 设计 diff 与必动文件判据）；恢复动作 = 把 docs/adr/ 纳入本次设计改动集（git 纳管）后重跑 gate 8b", "红项", { kind: "候选", id: "docs/adr/" });
  }
}
