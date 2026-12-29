// 0.16 门禁判据收回第一批：8b（详细候选重新提交：清理 + 类型检查 + 测试基线重建 + ADR 核验）纯判据模块。
// 判据对象（盘点清单 8b 条：宿主脚本 8b-gates.py 七道门禁的库件化 + 规格报告 §4.1 8b 行）：
// ① typecheck（I3.15）② marker-cleanup（I3.10 无候选标记 / 无 __候选id 临时文件名残留）
// ③ effective-view（I3.11 生效节点 = 选中候选）④ design-diff（I3.14 清理 diff 只含删除与统一最终命名重命名）
// ⑤ test-baseline-rebuild（I3.16 清理后测试基线重建：case 集 × 骨架链接一致）⑥ commit-integrity（清理点在 HEAD 链）
// ⑦ adr（I3.18 触发条件 = 选型涉及 ≥2 候选：docs/adr/ 有 ADR 文件、含选定与不采用引用、文件 ∈ 设计 diff）
// 另含注释零（§4.5 注释行覆盖 8b）。只判不写：records/design-baseline.json 落盘归 cli 接线。

import { readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { diffNameStatus, isAncestor } from "../git.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, readSources, candidateSuffixFileHits, addCandidateMarkerZeroCheck, addCommentZeroCheck, typecheckCheck, asRecord, asString, asArray, asStringArray } from "./shared.mjs";
import { evaluateRepoComments } from "../comment-policy.mjs";

const ADR_FILE_NAME = /^ADR-(\d{3})(?!\d).*\.md$/;

/**
 * @typedef {Object} Stage8bContext
 * @property {string} repoDir 任务仓根目录。
 * @property {string} [candidatesCommitHash] 清理前详细候选 commit（清理 diff 起点）。
 * @property {string} [cleanupCommitHash] 清理 commit（commit-integrity 核对象；缺省视为未单独提交）。
 * @property {unknown[]} [effectiveNodes] 生效节点快照（{ nodeId, candidateId? }）。
 * @property {string} [selectedCandidateId] 选中候选 id（I3.11 归属基准）。
 * @property {string[]} [selectedCandidateIds] 选型选定的候选 id 集合（I3.18 触发条件与引用核）。
 * @property {string[]} [rejectedCandidateIds] 选型不采用的候选 id 集合（I3.18 引用核）。
 * @property {{ caseIds?: unknown; rebuiltAtCommit?: unknown }} [testBaseline] 测试基线视图。
 * @property {unknown[]} [cases] case 记录视图（{ caseId }）。
 * @property {string[]} [requiredFiles] 必动文件派生清单（ADR 文件 ∈ 必动文件的旁证通道）。
 * @property {string} [typecheckCommand] 注入的类型检查命令。
 * @property {number} [typecheckTimeoutMs] 类型检查子进程墙钟预算。
 * @property {unknown} [inputFingerprint] 输入指纹。
 */

/**
 * gate 8b 纯判据：详细候选清理 + 七道检查。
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

  // ⑥ commit-integrity：清理基线与清理 commit 都在 HEAD 历史链上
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

  // ④ design-diff（I3.14）：清理 diff 只允许 纯删 D / 纯删 M / 纯重命名 R（旧临时名 → 新最终名，内容零变更）；
  // docs/adr/ 新增例外放行——ADR 文件 ∈ 设计 diff 正是 I3.18 文件核的对象（§4.5 设计 diff 与必动文件判据）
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

  // ② marker-cleanup（I3.10）：候选标记零命中 ∧ __候选id 临时文件名零残留
  await addCandidateMarkerZeroCheck(j, ctx.repoDir, files);
  const suffixFileHits = candidateSuffixFileHits(files);
  j.facts["suffix-files"] = { hitCount: suffixFileHits.length, hits: suffixFileHits };
  for (const hit of suffixFileHits) {
    j.add("marker-cleanup", "临时候选文件名残留（I3.10 统一最终命名核）：" + hit + "；恢复动作 = 经 renameSymbol 统一为最终名后重新 commit 并重跑 gate 8b", "红项", { kind: "候选", id: hit });
  }

  // ③ effective-view（I3.11）：生效节点必须全部归属选中候选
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

  // ⑤ test-baseline-rebuild（I3.16）：清理后测试基线重建 ⇔ case 集与基线 caseId 集双向一致 ∧ 重建点在链上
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

  // ⑦ adr（I3.18）：选型涉及 ≥2 候选才触发；核 docs/adr/ 有 ADR 文件 ∧ 含选定与不采用引用 ∧ 文件 ∈ 设计 diff / 必动文件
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
 * I3.18 ADR 形式核：docs/adr/ 下须有 ADR-NNN 文件覆盖选定 vs 不采用的选择引用，且该文件
 * 出现在清理 diff 或必动文件清单（文件 ∈ 必动文件）；理由质量核归独立检查者（非本机器判据）。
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
