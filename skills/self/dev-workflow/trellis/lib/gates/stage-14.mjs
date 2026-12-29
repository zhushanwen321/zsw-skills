// 0.16 门禁判据收回：阶段 14（case 实测）。端到端口径不进本门禁（归 13b），本模块按 scope 独立可判
// 节点内（节点完成时）与跨节点（层末集成时）两组 case。判据对象按规格 0.16 改为 CaseAttempt 落盘事实
// 与真实 git 内容哈希（12-node-done Python 先例口径收进 JS）。判据项（reference/gate-criteria-inventory.json stage 14）：
// ①I8.13 唯一入口：case 必须经 record Case 登记后由 cli runCase 生成尝试，未登记 = 红「先登记再重跑」；
// ②有效性核：最新尝试 valid = codeHash = 当前内容哈希 ∧ headAtStart = 当前 HEAD ∧ headAtFinish = 当前 HEAD；
//   失效 = 红「在当前 HEAD 重跑 runCase」（I8.3 只认最新且哈希匹配）；
// ③结果核：结果 = 通过 才计通过；超时 = 实现类红（恢复动作：优化实现或按耗时协商改预估后重跑）；
// ④I8.8 耗时核：cpuMs ≤ estimatedMs（两项都在场时）。

import { collectCtxInputProblems, evaluateCaseAttemptValidity, facilityResult, isHashLike, passResult, redResult } from "./shared-b2.mjs";

/**
 * @typedef {object} Stage14CaseInput
 * @property {string} caseId case 标识
 * @property {boolean} registered 是否经 record Case 登记（I8.13 唯一入口核）
 * @property {{ codeHash: string, headAtStart: string, headAtFinish: string, result: string, cpuMs?: number, estimatedMs?: number } | null} attempt 最新尝试（null = 尚无任何已落盘尝试）
 */

/**
 * @typedef {object} Stage14Ctx
 * @property {string} repoDir 任务仓根（真实 git 仓；内容哈希与 HEAD 在此读取）
 * @property {"node" | "layer"} scope 聚合口径：node = 节点内 case（节点完成核），layer = 跨节点 case（层末集成核）
 * @property {Stage14CaseInput[]} cases 本口径下全部 case
 */

/**
 * 阶段 14（case 实测）门禁判定。
 * @param {Stage14Ctx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage14(ctx) {
  const inputProblems = collectCtxInputProblems("14", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录（真实 git 仓）" },
    { name: "scope", value: ctx === undefined || ctx === null ? undefined : ctx.scope, predicate: (value) => value === "node" || value === "layer", expect: "\"node\"（节点内）或 \"layer\"（跨节点）——端到端归 gate 13b" },
    { name: "cases", value: ctx === undefined || ctx === null ? undefined : ctx.cases, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（本口径全部 case，每项含 caseId / registered / attempt）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "14" });

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];
    /** @type {Array<{ caseId: string, registered: boolean, valid: boolean | null, result: string | null }>} */
    const perCase = [];

    for (const caseInput of ctx.cases) {
      if (typeof caseInput !== "object" || caseInput === null || typeof caseInput.caseId !== "string") {
        return facilityResult(["ctx.cases 条目形态不对（每项须含 caseId）"], { stage: "14" });
      }
      /** @type {{ registered: boolean, valid: boolean | null, result: string | null }} */
      const check = { registered: caseInput.registered === true, valid: null, result: null };

      if (!check.registered) {
        categories.push("登记");
        problems.push("case " + caseInput.caseId + " 未经 record Case 登记——cli runCase 是唯一实测入口（I8.13），先登记再重跑；恢复动作：record Case 登记该 case 后用 cli runCase 重跑");
        perCase.push({ caseId: caseInput.caseId, ...check });
        continue;
      }
      const attempt = caseInput.attempt;
      if (attempt === null || attempt === undefined || typeof attempt !== "object") {
        categories.push("实测");
        problems.push("case " + caseInput.caseId + " 无任何已落盘尝试——恢复动作：用 cli runCase 生成 CaseAttempt 后重跑 gate 14");
        perCase.push({ caseId: caseInput.caseId, ...check });
        continue;
      }
      const attemptShapeBad = !isHashLike(attempt.codeHash) || !isHashLike(attempt.headAtStart) || !isHashLike(attempt.headAtFinish);
      if (attemptShapeBad) {
        return facilityResult(["case " + caseInput.caseId + " 的 attempt 形态不对（codeHash / headAtStart / headAtFinish 须为 commit hash 形态）"], { stage: "14" });
      }
      const verdict = await evaluateCaseAttemptValidity(ctx.repoDir, attempt);
      check.valid = verdict.valid;
      check.result = attempt.result;
      if (!verdict.valid) {
        categories.push("过期");
        problems.push("case " + caseInput.caseId + " 最新尝试过期（codeHash / headAtStart / headAtFinish 与当前 HEAD " + verdict.currentHead + " 不一致，I8.3 只认最新且哈希匹配）——在当前 HEAD 重跑 cli runCase；恢复动作：重跑后以新尝试进聚合");
        perCase.push({ caseId: caseInput.caseId, ...check });
        continue;
      }
      if (attempt.result !== "通过") {
        categories.push("实现类");
        const recovery = attempt.result === "超时"
          ? "恢复动作：优化实现降低耗时，或按耗时协商改预估（7g–7i）后重跑 cli runCase"
          : "恢复动作：按失败原因修复实现后重跑 cli runCase";
        problems.push("case " + caseInput.caseId + " 实测结果 = " + String(attempt.result) + "（要求通过）——" + recovery);
      } else if (typeof attempt.cpuMs === "number" && typeof attempt.estimatedMs === "number" && Number.isFinite(attempt.cpuMs) && Number.isFinite(attempt.estimatedMs) && attempt.cpuMs > attempt.estimatedMs) {
        categories.push("超预估");
        problems.push("case " + caseInput.caseId + " 实测 CPU " + String(attempt.cpuMs) + "ms 超预估 " + String(attempt.estimatedMs) + "ms（I8.8）——恢复动作：优化实现或经耗时协商改预估后重跑 cli runCase");
      }
      perCase.push({ caseId: caseInput.caseId, ...check });
    }

    const allPassed = perCase.every((entry) => entry.registered && entry.valid === true && entry.result === "通过");
    const evidence = {
      stage: "14",
      scope: ctx.scope,
      checks: {
        registration: { passed: perCase.every((entry) => entry.registered), unregisteredCount: perCase.filter((entry) => !entry.registered).length },
        validity: { passed: perCase.every((entry) => entry.valid === true), staleCount: perCase.filter((entry) => entry.valid === false).length },
        results: { passed: allPassed, perCase },
      },
      aggregate: { allPassed },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["git 内容哈希设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态（有 commit 的真实仓）后重跑 gate 14"], { stage: "14", repoDir: ctx.repoDir });
  }
}

/** 阶段 14 模块契约（合同测试核对）。 */
export const STAGE_14_CONTRACT = Object.freeze({ stage: "14", api: ["judgeStage14"], scopes: ["node", "layer"] });
