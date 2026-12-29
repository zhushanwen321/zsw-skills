
import { diffNameStatus } from "../git.mjs";
import { collectCtxInputProblems, facilityResult, headOf, passResult, redResult, runLegacyCommand, parseLegacyTestOutput } from "./shared-b3.mjs";

/**
 * @typedef {object} Stage17bCtx
 * @property {string} repoDir
 * @property {string | null} testCommand
 * @property {string[]} otherTestFiles
 * @property {string[]} registeredCaseTestFiles
 * @property {string} deliveryBaseCommit
 * @property {boolean} baselineFailureKnown
 * @property {string[]} [failureAttributionFiles]
 * @property {string[]} [rsAcceptedFailureTitles]
 */

/**
 * @param {Stage17bCtx} ctx
 * @returns {Promise<import("./shared-b3.mjs").GateJudgeResult>}
 */
export async function judgeStage17b(ctx) {
  const inputProblems = collectCtxInputProblems("17b", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "otherTestFiles", value: ctx === undefined || ctx === null ? undefined : ctx.otherTestFiles, predicate: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string"), expect: "字符串数组（既有测试文件，可为空数组）" },
    { name: "registeredCaseTestFiles", value: ctx === undefined || ctx === null ? undefined : ctx.registeredCaseTestFiles, predicate: (value) => Array.isArray(value), expect: "数组（登记 case 对应测试文件，可为空数组）" },
    { name: "deliveryBaseCommit", value: ctx === undefined || ctx === null ? undefined : ctx.deliveryBaseCommit, predicate: (value) => typeof value === "string" && /^[0-9a-f]{6,40}$/.test(value), expect: "交付基线 commit（6–40 位十六进制）" },
    { name: "baselineFailureKnown", value: ctx === undefined || ctx === null ? undefined : ctx.baselineFailureKnown, predicate: (value) => typeof value === "boolean", expect: "布尔（基线时点即失败的登记事实）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "17b" });

  try {
    const command = typeof ctx.testCommand === "string" && ctx.testCommand.trim() !== "" ? ctx.testCommand.trim() : null;

    if (command === null && ctx.otherTestFiles.length === 0) {
      return passResult({ stage: "17b", legacyRun: { noExistingSuite: true, command: null, failureCount: 0, failures: [], measuredAt: new Date().toISOString() }, note: "无 testCommand 且无其它测试文件，noExistingSuite = 是" });
    }
    if (command === null) {
      return facilityResult(["存在其它测试文件（" + ctx.otherTestFiles.join("、") + "）但 ctx.testCommand 缺失——不允许静默跳过；恢复动作：配置 SkillConfig.testCommand 后重跑 gate 17b"], { stage: "17b", repoDir: ctx.repoDir });
    }

    /** @type {string[]} */
    const notExcluded = ctx.registeredCaseTestFiles.filter((filePath) => command.includes(filePath));
    if (notExcluded.length > 0) {
      return redResult(["legacyRun 命令引用了登记 case 对应测试文件（" + notExcluded.join("、") + "）——I9.8：既有测试须排除登记 case 测试文件；恢复动作：从 testCommand 范围剔除这些文件后重跑 gate 17b"], { stage: "17b", checks: { caseTestExclusion: { passed: false, notExcluded } }, categories: ["实现类"] });
    }

    const execution = runLegacyCommand(ctx.repoDir, command);
    const parsed = parseLegacyTestOutput(execution.stdout, execution.stderr, execution.exitCode);
    /** @type {{ noExistingSuite: boolean, command: string, exitCode: number, failureCount: number, failures: string[], passCount: number | null, totalTests: number | null, measuredAt: string }} */
    const legacyRun = { noExistingSuite: false, command, exitCode: execution.exitCode, failureCount: parsed.failureCount, failures: parsed.failures, passCount: parsed.passCount, totalTests: parsed.totalTests, measuredAt: new Date().toISOString() };
    if (execution.exitCode !== 0 && parsed.failureCount === 0 && parsed.failures.length === 0) {
      return facilityResult(["legacyRun 命令执行异常（exitCode=" + String(execution.exitCode) + "）且解析不出失败清单；恢复动作：核对 testCommand 可在本仓执行后重跑 gate 17b"], { stage: "17b", repoDir: ctx.repoDir, legacyRun });
    }
    if (legacyRun.failureCount === 0) {
      return passResult({ stage: "17b", legacyRun, checks: { caseTestExclusion: { passed: true, notExcluded: [] } }, categories: [] });
    }

    const accepted = Array.isArray(ctx.rsAcceptedFailureTitles) ? ctx.rsAcceptedFailureTitles : [];
    const matchesAccepted = (/** @type {string} */ title) => accepted.some((acceptedTitle) => title.includes(acceptedTitle));
    const unacceptedFailures = parsed.failures.filter((title) => !matchesAccepted(title));
    if (accepted.length > 0 && unacceptedFailures.length === 0) {
      return passResult({ stage: "17b", legacyRun, residualAccepted: accepted, note: "legacyRun 失败全部为 RS 接受的残余，如实登记不判红", categories: [] });
    }

    const head = await headOf(ctx.repoDir);
    const touched = await diffNameStatus(ctx.deliveryBaseCommit, head, ctx.repoDir);
    const attributionFiles = Array.isArray(ctx.failureAttributionFiles) && ctx.failureAttributionFiles.length > 0 ? ctx.failureAttributionFiles : ctx.otherTestFiles;
    const touchedPaths = new Set(touched.map((entry) => entry.path));
    const touchedAttribution = attributionFiles.filter((filePath) => touchedPaths.has(filePath));
    const attributionHolds = ctx.baselineFailureKnown === true && touchedAttribution.length === 0;
    if (attributionHolds) {
      return passResult({ stage: "17b", legacyRun, attribution: { baselineFailureKnown: ctx.baselineFailureKnown, touchedAttribution }, note: "存量失败归因核成立（基线即失败 ∧ 交付链未触及），如实登记不判红", categories: [] });
    }

    return redResult([
      "legacyRun 失败 " + String(legacyRun.failureCount) + " 条且归因核不成立（" + (ctx.baselineFailureKnown ? "" : "基线失败事实未登记；") + (touchedAttribution.length > 0 ? "交付链触及 " + touchedAttribution.join("、") : "失败归因文件未登记") + "）——恢复动作：执行计划新份追加「历史测试修复」节点，修复后重跑 gate 17b",
    ], { stage: "17b", legacyRun, attribution: { baselineFailureKnown: ctx.baselineFailureKnown, touchedAttribution, attributionFiles }, checks: { caseTestExclusion: { passed: true, notExcluded: [] } }, categories: ["实现类"] });
  } catch (cause) {
    return facilityResult(["既有测试执行设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态与 testCommand 后重跑 gate 17b"], { stage: "17b", repoDir: ctx.repoDir });
  }
}

export const STAGE_17B_CONTRACT = Object.freeze({ stage: "17b", api: ["judgeStage17b"], gateStage: "验收", explicitSkipField: "noExistingSuite" });
