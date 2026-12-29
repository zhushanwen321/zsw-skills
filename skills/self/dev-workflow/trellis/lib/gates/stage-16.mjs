// 0.16 门禁判据收回：阶段 16（一致性检查：逐条裁决断言改动 → 宿主清理注解 → 门禁核验）。
// 判据项（reference/gate-criteria-inventory.json stage 16 + 规格 §4.1 16 行 / §4.4 时序 + I9.2）：
// ①裁决完备核（I9.2）：每条 AssertionChange 有裁决（合理 / 不合理），理由、判据、证据引用非空（缺 = 红项「模型一致性」）；
// ②不合理 → 打回边（4.7「理由不合理」出边）：结果不通过，problems 登记打回清单与恢复动作（改回或补证后重裁）；
// ③清理核验：相对清理前基线的 diff 只触碰注解所在测试文件，且增删行只含注解标记行
//   （注解行删除 = 断言载荷逐字一致；diff 出现非注解行 = 红项「实现类」）；
// ④受影响 case 回已放行核（I9.2）：裁决涉及的 caseIds 全部 = 已放行（缺记录或别值 = 红项）；
// ⑤结构基线复检核：裁决通过后更新的有效结构基线（纳入接受差异）与当前仓 structure-rep 重算一致
//   （不一致 = 基线更新缺差异，15b 复检不绿 = 红项「模型一致性」）。

import { gitText, diffNameStatus } from "../git.mjs";
import { compareStructure } from "../structure-rep.mjs";
import { ASSERTION_ANNOTATION_MARKER, collectCtxInputProblems, facilityResult, headOf, passResult, redResult, resolveRepoTs, structureHashesOfWorktree } from "./shared-b3.mjs";

/** 裁决词表（4.7 断言改动处置状态机的 16 段出边二值）。 */
const VERDICTS = /** @type {const} */ (["合理", "不合理"]);

/** @typedef {{ changeId: string, verdict: string, rationale: string, criteria: string, evidenceRefs: string[], affectedCaseIds: string[] }} AssertionRuling */

/**
 * @typedef {object} Stage16Ctx
 * @property {string} repoDir 任务仓根（清理 diff 与结构复检在此实测）
 * @property {AssertionRuling[]} assertionChanges 逐条裁决记录（AssertionChange 的裁决字段）
 * @property {Record<string, string>} affectedCaseStates 裁决涉及 caseId → 当前状态（要求全部已放行）
 * @property {string} cleanupBaseCommit 清理前基线 commit（宿主清理注解前的提交）
 * @property {string[]} annotationFiles 断言改动注解所在测试文件（清理允许触碰范围）
 * @property {Record<string, string>} updatedStructureHashes 裁决后更新的有效结构基线（相对路径 → structureHash）
 * @property {string[]} [structureFiles] 结构复检文件集（缺省取 updatedStructureHashes 键集）
 */

/**
 * 阶段 16（一致性检查）门禁判定。
 * @param {Stage16Ctx} ctx
 * @returns {Promise<import("./shared-b3.mjs").GateJudgeResult>}
 */
export async function judgeStage16(ctx) {
  const inputProblems = collectCtxInputProblems("16", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "assertionChanges", value: ctx === undefined || ctx === null ? undefined : ctx.assertionChanges, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（逐条裁决记录，每条含 changeId / verdict / rationale / criteria / evidenceRefs / affectedCaseIds）" },
    { name: "affectedCaseStates", value: ctx === undefined || ctx === null ? undefined : ctx.affectedCaseStates, predicate: (value) => typeof value === "object" && value !== null, expect: "对象（caseId → 当前状态）" },
    { name: "cleanupBaseCommit", value: ctx === undefined || ctx === null ? undefined : ctx.cleanupBaseCommit, predicate: (value) => typeof value === "string" && /^[0-9a-f]{6,40}$/.test(value), expect: "清理前基线 commit（6–40 位十六进制）" },
    { name: "annotationFiles", value: ctx === undefined || ctx === null ? undefined : ctx.annotationFiles, predicate: (value) => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"), expect: "非空字符串数组（注解所在测试文件）" },
    { name: "updatedStructureHashes", value: ctx === undefined || ctx === null ? undefined : ctx.updatedStructureHashes, predicate: (value) => typeof value === "object" && value !== null, expect: "对象（相对路径 → 结构哈希的更新后基线）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "16" });

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];

    // ① 裁决完备核（I9.2）
    /** @type {string[]} */
    const incomplete = [];
    /** @type {string[]} */
    const rejected = [];
    for (const ruling of ctx.assertionChanges) {
      const verdictOk = VERDICTS.includes(/** @type {any} */ (ruling.verdict));
      const fieldsOk = typeof ruling.rationale === "string" && ruling.rationale.trim() !== ""
        && typeof ruling.criteria === "string" && ruling.criteria.trim() !== ""
        && Array.isArray(ruling.evidenceRefs) && ruling.evidenceRefs.length > 0;
      if (!verdictOk || !fieldsOk) {
        incomplete.push(ruling.changeId + (verdictOk ? "（理由 / 判据 / 证据引用缺）" : "（verdict=" + String(ruling.verdict) + "）"));
        continue;
      }
      if (ruling.verdict === "不合理") rejected.push(ruling.changeId);
    }
    if (incomplete.length > 0) {
      categories.push("模型一致性");
      problems.push("裁决记录不完备（" + incomplete.join("；") + "）——I9.2：每条断言改动须有裁决且理由 / 判据 / 证据引用非空；恢复动作：补全裁决记录后重跑 gate 16");
    }

    // ② 不合理 → 打回边（4.7「理由不合理」出边）：登记打回，不通过
    if (rejected.length > 0) {
      categories.push("模型一致性");
      problems.push("裁决不合理的断言改动待打回（" + rejected.join("、") + "）——4.7 出边「理由不合理」：改回断言或补证后重裁，再进 16；恢复动作：按打回边处置后重跑 gate 16");
    }

    // ③ 清理核验：diff 只触碰注解文件且增删行只含注解标记行
    const head = await headOf(ctx.repoDir);
    const changed = await diffNameStatus(ctx.cleanupBaseCommit, head, ctx.repoDir);
    const annotationSet = new Set(ctx.annotationFiles);
    /** @type {string[]} */
    const outsidePaths = [];
    for (const entry of changed) {
      if (!annotationSet.has(entry.path)) outsidePaths.push(entry.path + ":" + entry.status);
    }
    if (outsidePaths.length > 0) {
      categories.push("实现类");
      problems.push("清理 diff 触碰注解范围外文件（" + outsidePaths.join("、") + "）——16 清理核验：diff 只含注解标记改动；恢复动作：还原范围外文件改动后重跑 gate 16");
    }
    const patch = await gitText(["-c", "core.quotePath=false", "diff", ctx.cleanupBaseCommit, head], { cwd: ctx.repoDir });
    /** @type {string[]} */
    const payloadLines = [];
    for (const line of patch.split(/\r?\n/)) {
      const isPayloadEdit = (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---");
      if (isPayloadEdit && !line.includes(ASSERTION_ANNOTATION_MARKER)) payloadLines.push(line.slice(0, 80));
    }
    if (payloadLines.length > 0) {
      categories.push("实现类");
      problems.push("清理 diff 含注解标记以外的改动（" + String(payloadLines.length) + " 行，首行：" + payloadLines[0] + "）——16 清理核验：清理注解后断言载荷须逐字一致；恢复动作：还原断言载荷改动（只保留注解删除）后重跑 gate 16");
    }

    // ④ 受影响 case 回已放行核（I9.2）
    /** @type {string[]} */
    const notReleased = [];
    for (const ruling of ctx.assertionChanges) {
      for (const caseId of ruling.affectedCaseIds) {
        if (ctx.affectedCaseStates[caseId] !== "已放行") notReleased.push(caseId + "（" + String(ctx.affectedCaseStates[caseId] ?? "无记录") + "）");
      }
    }
    if (notReleased.length > 0) {
      categories.push("模型一致性");
      problems.push("受影响 case 未回已放行（" + notReleased.join("、") + "）——I9.2：裁决后受影响 case 须回已放行再重测；恢复动作：把这些 case 置回已放行并重跑后重跑 gate 16");
    }

    // ⑤ 结构基线复检核：更新后的基线 vs 当前仓重算（15b 复检的结构对比项）
    const bundle = resolveRepoTs(ctx.repoDir);
    const structureFiles = Array.isArray(ctx.structureFiles) ? ctx.structureFiles : Object.keys(ctx.updatedStructureHashes);
    const currentStructure = structureHashesOfWorktree(ctx.repoDir, structureFiles, bundle);
    if (currentStructure.missing.length > 0) {
      return facilityResult(["结构复检文件在仓内读不到（" + currentStructure.missing.join("、") + "）；恢复动作：核对 updatedStructureHashes 文件集后重跑 gate 16"], { stage: "16", repoDir: ctx.repoDir });
    }
    const baselineDiff = compareStructure(ctx.updatedStructureHashes, currentStructure.hashes);
    if (!baselineDiff.equal) {
      categories.push("模型一致性");
      problems.push("结构基线更新后复检不绿（" + baselineDiff.changed.map((entry) => entry.path + ":" + entry.reason).join("、") + "）——规格 §4.1 16 行：裁决通过后须把接受的断言差异纳入有效结构基线；恢复动作：更新结构基线（纳入接受差异）后重跑 gate 16");
    }

    const evidence = {
      stage: "16",
      checks: {
        rulings: { passed: incomplete.length === 0, total: ctx.assertionChanges.length, incomplete },
        rejectionEdge: { hasRejected: rejected.length > 0, rejected },
        cleanupVerification: { passed: outsidePaths.length === 0 && payloadLines.length === 0, outsidePaths, nonAnnotationLineCount: payloadLines.length },
        casesReleased: { passed: notReleased.length === 0, notReleased },
        baselineRecheck: { passed: baselineDiff.equal, diff: baselineDiff.changed },
      },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["一致性检查判定设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态与清理基线 commit 后重跑 gate 16"], { stage: "16", repoDir: ctx.repoDir });
  }
}

/** 阶段 16 模块契约（合同测试核对）。 */
export const STAGE_16_CONTRACT = Object.freeze({ stage: "16", api: ["judgeStage16"], gateStage: "验收", verdicts: VERDICTS, annotationMarker: ASSERTION_ANNOTATION_MARKER });
