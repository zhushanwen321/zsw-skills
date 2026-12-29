// 0.16 门禁判据收回：阶段 17（验收全量重跑：端到端 + 仓库级应重跑 case）。
// 判据项（reference/gate-criteria-inventory.json stage 17 + 规格 §4.1 17 行 / §4.4 + I9.7 / I8.8②）：
// ①I9.7 仓库级核：仓内容哈希相对上次验收实测已变 → 全部节点内 / 跨节点 case 必须重跑（未重跑 = 红项「漏重跑」）；
//   内容哈希未变 → 未重跑的节点内 / 跨节点 case 复用最新尝试，前提 = 最新结果已通过（复用未通过尝试 = 红项）；
// ②端到端无条件重跑核（I8.8② 第二次执行）：端到端 rerun = false = 红项「漏重跑」；
// ③逐 case 聚合核：全部 case 结果 = 通过 ∧ cpuMs ≤ estimatedMs（7g–7i 终审认可值，超预估 = 红项「超预估」）；
// ④套件墙钟预算核（独立预算项）：summarizeSuiteWall 汇总 wallMs ≤ 套件预算（超 = 红项「超预算」）；
// ⑤清单为空核：scanMarkers 全仓零骨架标记（规格 §4.1：17 加「清单为空」核，非空 = 实现类红，不进下一步）；
// ⑥结构对比核：structure-rep 对有效结构基线逐文件一致（不等 = 红项「实现类」）；
// ⑦AcceptanceRun 追加核：本轮 runId 已登记进 reruns（缺席 = 红项「记录缺失」；失败修复后经新份开发以新 runId 再进验收）。

import { contentHash } from "../git.mjs";
import { scanMarkers } from "../markers-scanner.mjs";
import { compareStructure } from "../structure-rep.mjs";
import { summarizeSuiteWall } from "../timing.mjs";
import { CASE_RESULTS, CASE_SCOPES, collectCtxInputProblems, facilityResult, passResult, redResult, resolveRepoTs, structureHashesOfWorktree } from "./shared-b3.mjs";

/** @typedef {{ caseId: string, scope: string, rerun: boolean, result: string, cpuMs: number, estimatedMs: number }} AcceptanceCase */

/**
 * @typedef {object} Stage17Ctx
 * @property {string} repoDir 任务仓根（清单扫描 / 结构对比 / 内容哈希在此实测）
 * @property {string | null} lastAcceptanceContentHash 上次验收实测的内容哈希（首轮验收 = null，视为已变化全部重跑）
 * @property {AcceptanceCase[]} cases 全部节点内 / 跨节点 / 端到端 case 的本轮事实
 * @property {Array<{ estimatedMs: number, cpuMs: number, wallMs: number }>} suiteSamples 套件逐 case 耗时样本（墙钟预算核）
 * @property {number} suiteBudgetMs 套件墙钟预算（毫秒）
 * @property {string} currentRunId 本轮验收执行 id
 * @property {Array<{ runId: string }>} acceptanceRuns AcceptanceRun 追加序列（含本轮）
 * @property {Record<string, string>} structureBaseline 有效结构基线快照（相对路径 → structureHash）
 * @property {string[]} [structureFiles] 结构对比文件集（缺省取基线键集）
 */

/**
 * 阶段 17（验收全量重跑）门禁判定。
 * @param {Stage17Ctx} ctx
 * @returns {Promise<import("./shared-b3.mjs").GateJudgeResult>}
 */
export async function judgeStage17(ctx) {
  const inputProblems = collectCtxInputProblems("17", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "cases", value: ctx === undefined || ctx === null ? undefined : ctx.cases, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（全部 case 本轮事实：caseId / scope / rerun / result / cpuMs / estimatedMs）" },
    { name: "suiteSamples", value: ctx === undefined || ctx === null ? undefined : ctx.suiteSamples, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（套件耗时样本：estimatedMs / cpuMs / wallMs）" },
    { name: "suiteBudgetMs", value: ctx === undefined || ctx === null ? undefined : ctx.suiteBudgetMs, predicate: (value) => typeof value === "number" && Number.isFinite(value) && value >= 0, expect: "非负数（套件墙钟预算，毫秒）" },
    { name: "currentRunId", value: ctx === undefined || ctx === null ? undefined : ctx.currentRunId, predicate: (value) => typeof value === "string" && value.length > 0, expect: "本轮验收执行 id" },
    { name: "acceptanceRuns", value: ctx === undefined || ctx === null ? undefined : ctx.acceptanceRuns, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（AcceptanceRun 追加序列，须含本轮 runId）" },
    { name: "structureBaseline", value: ctx === undefined || ctx === null ? undefined : ctx.structureBaseline, predicate: (value) => typeof value === "object" && value !== null, expect: "对象（相对路径 → 结构哈希的有效基线快照）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "17" });

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];
    for (const entry of ctx.cases) {
      if (!CASE_SCOPES.includes(/** @type {any} */ (entry.scope))) {
        return facilityResult(["ctx.cases 的 case " + entry.caseId + " scope = " + String(entry.scope) + "，不在 scope 词表（节点内 / 跨节点 / 端到端）内"], { stage: "17" });
      }
      if (!CASE_RESULTS.includes(/** @type {any} */ (entry.result))) {
        return facilityResult(["ctx.cases 的 case " + entry.caseId + " result = " + String(entry.result) + "，不在 CaseAttempt 结果词表内"], { stage: "17" });
      }
    }

    // ① I9.7 仓库级核：内容哈希变了 → 节点内 / 跨节点全部重跑；未变 → 复用前提 = 最新结果已通过
    const currentContentHash = await contentHash("HEAD", ctx.repoDir);
    const contentChanged = ctx.lastAcceptanceContentHash === null || ctx.lastAcceptanceContentHash === undefined || ctx.lastAcceptanceContentHash !== currentContentHash;
    /** @type {string[]} */
    const missedRerun = [];
    /** @type {string[]} */
    const staleReuse = [];
    for (const entry of ctx.cases) {
      if (entry.scope === "端到端") continue; // 端到端走 ② 无条件重跑核
      if (entry.rerun === true) continue;
      if (contentChanged) missedRerun.push(entry.caseId);
      else if (entry.result !== "通过") staleReuse.push(entry.caseId);
    }
    if (missedRerun.length > 0) {
      categories.push("漏重跑");
      problems.push("仓内容哈希相对上次验收已变但未重跑（" + missedRerun.join("、") + "）——I9.7：内容变了全部节点内 / 跨节点 case 重跑；恢复动作：重跑这些 case（cli runCase）后重跑 gate 17");
    }
    if (staleReuse.length > 0) {
      categories.push("漏重跑");
      problems.push("复用了结果非通过的尝试（" + staleReuse.join("、") + "）——I9.7 复用前提 = 最新尝试已通过；恢复动作：重跑这些 case 后重跑 gate 17");
    }

    // ② 端到端无条件重跑核 + ③ 逐 case 聚合核
    /** @type {string[]} */
    const e2eNotRerun = [];
    /** @type {string[]} */
    const failedCases = [];
    /** @type {string[]} */
    const overEstimate = [];
    for (const entry of ctx.cases) {
      if (entry.scope === "端到端" && entry.rerun !== true) e2eNotRerun.push(entry.caseId);
      if (entry.result !== "通过") failedCases.push(entry.caseId + "（" + entry.result + "）");
      else if (!(typeof entry.cpuMs === "number" && Number.isFinite(entry.cpuMs) && entry.cpuMs <= entry.estimatedMs)) overEstimate.push(entry.caseId);
    }
    if (e2eNotRerun.length > 0) {
      categories.push("漏重跑");
      problems.push("端到端 case 未重跑（" + e2eNotRerun.join("、") + "）——I8.8②：端到端无条件重跑，不随内容哈希变化豁免；恢复动作：重跑端到端 case 后重跑 gate 17");
    }
    if (failedCases.length > 0) {
      categories.push("实现类");
      problems.push("验收重跑存在未通过 case（" + failedCases.join("、") + "）——恢复动作：经执行计划新份修复后以新 runId 再进验收（I1.3②），再重跑 gate 17");
    }
    if (overEstimate.length > 0) {
      categories.push("超预估");
      problems.push("case 实测 CPU 超终审预估（" + overEstimate.join("、") + "）——I8.8：cpuMs ≤ estimatedMs；恢复动作：优化实现，或按耗时协商改预估并经终审认可后重跑 cli runCase 与 gate 17");
    }

    // ④ 套件墙钟预算核（独立预算项）
    const suiteSummary = await summarizeSuiteWall(ctx.suiteSamples);
    const budgetExceeded = suiteSummary.wallTotalMs > ctx.suiteBudgetMs;
    if (budgetExceeded) {
      categories.push("超预算");
      problems.push("套件墙钟 " + String(suiteSummary.wallTotalMs) + "ms 超预算 " + String(ctx.suiteBudgetMs) + "ms（独立预算项）；恢复动作：优化慢 case 或按流程调整预算登记后重跑 gate 17");
    }

    // ⑤ 清单为空核
    const scan = await scanMarkers(ctx.repoDir);
    if (scan.markers.length > 0) {
      categories.push("实现类");
      problems.push("骨架标记清单非空（" + String(scan.markers.length) + " 处，首处：" + scan.markers[0].file + ":" + String(scan.markers[0].line) + "）——规格 §4.1：17 加清单为空核，非空不进下一步；恢复动作：填实现删标记后重跑 gate 17");
    }

    // ⑥ 结构对比核（有效结构基线 vs 当前工作区重算）
    const bundle = resolveRepoTs(ctx.repoDir);
    const structureFiles = Array.isArray(ctx.structureFiles) ? ctx.structureFiles : Object.keys(ctx.structureBaseline);
    const currentStructure = structureHashesOfWorktree(ctx.repoDir, structureFiles, bundle);
    if (currentStructure.missing.length > 0) {
      return facilityResult(["结构基线文件在仓内读不到（" + currentStructure.missing.join("、") + "）；恢复动作：核对 structureBaseline 文件集后重跑 gate 17"], { stage: "17", repoDir: ctx.repoDir });
    }
    const structureDiff = compareStructure(ctx.structureBaseline, currentStructure.hashes);
    if (!structureDiff.equal) {
      categories.push("实现类");
      problems.push("结构对比不通过（" + structureDiff.changed.map((entry) => entry.path + ":" + entry.reason).join("、") + "）——规格 §4.1：17 加结构对比通过核；恢复动作：回退结构改动或经修订登记后重跑 gate 17");
    }

    // ⑦ AcceptanceRun 追加核
    const runRegistered = ctx.acceptanceRuns.some((run) => run.runId === ctx.currentRunId);
    if (!runRegistered) {
      categories.push("记录缺失");
      problems.push("本轮 runId 未登记进 AcceptanceRun 序列（" + ctx.currentRunId + "）——reruns 追加语义：失败修复后经新份开发以新 runId 再进验收，须先登记；恢复动作：登记本轮 AcceptanceRun 后重跑 gate 17");
    }

    const evidence = {
      stage: "17",
      contentChangedSinceLastRun: contentChanged,
      checks: {
        repoLevelRerun: { passed: missedRerun.length === 0 && staleReuse.length === 0, contentChanged: contentChanged, missedRerun, staleReuse },
        e2eUnconditional: { passed: e2eNotRerun.length === 0, notRerun: e2eNotRerun },
        caseAggregate: { passed: failedCases.length === 0 && overEstimate.length === 0, failedCases, overEstimate, caseCount: ctx.cases.length },
        suiteWallBudget: { passed: !budgetExceeded, wallTotalMs: suiteSummary.wallTotalMs, budgetMs: ctx.suiteBudgetMs },
        markerInventoryEmpty: { passed: scan.markers.length === 0, markerCount: scan.markers.length },
        structureComparison: { passed: structureDiff.equal, diff: structureDiff.changed },
        runRegistered: runRegistered,
      },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["验收全量重跑判定设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态、基线文件与 typescript 依赖后重跑 gate 17"], { stage: "17", repoDir: ctx.repoDir });
  }
}

/** 阶段 17 模块契约（合同测试核对）。 */
export const STAGE_17_CONTRACT = Object.freeze({ stage: "17", api: ["judgeStage17"], gateStage: "验收", caseResults: CASE_RESULTS, caseScopes: CASE_SCOPES });
