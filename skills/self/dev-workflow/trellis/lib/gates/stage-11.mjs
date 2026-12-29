// 0.16 门禁判据收回：阶段 11（停等）。判据对象按规格 0.16 改为源码骨架 / 清单 / 注释事实与 ctx 传入的核验结论，
// 不读 docs 状态机副本。判据项（规格 §4.1 步骤 11 行 + reference/gate-criteria-inventory.json stage 11）：
// ①停等进入前置核验逐项全过（I8.14 记录一致 / I2.15 图形载体 / I1.18 档位升级记录已写 / I2.14 快照重导出）；
// ②领域全景图门禁零红；③用户原话确认在场（I1.2：每条确认带非空 quote 引用）；
// ④待裁决项清零（pendingRulings 非空 = 红项类别「需用户裁决」）；
// ⑤停等期改动分流（I9.3）：user-keep 改动触及骨架文件 = 红项类别「范围问题」（否决边回详细设计）；
//   不触骨架的改动须同份重过 9a（nineARerun = true）才放行。

import { collectCtxInputProblems, facilityResult, passResult, redResult } from "./shared-b2.mjs";

/**
 * @typedef {object} Stage11Ctx
 * @property {{ i814: boolean, i215: boolean, i118: boolean, i214: boolean }} precheck 前置核验逐项结论（四项布尔，缺一即红）
 * @property {string[]} [outlineReds] 领域全景图门禁红项描述（要求零红）
 * @property {Array<{ source: string, quote: string }>} confirmations 停等确认记录（quote = 用户原话引用，非空才算在场）
 * @property {Array<{ rulingId: string }>} [pendingRulings] 未处置待裁决项（非空 = 需用户裁决红项）
 * @property {Array<{ commit: string, files: string[], kind: string }>} [holdChanges] 停等期检出改动（I9.3 分流输入，kind = user-keep 等）
 * @property {string[]} [skeletonPaths] 骨架文件路径全集（含骨架测试文件；holdChanges 在场时必填，供触及判定）
 * @property {boolean} [nineARerun] 停等期改动登记后是否同份重过 9a（改动在场时必须为 true 才放行）
 */

/** @returns {(value: unknown) => boolean} */
function precheckShape() {
  return (value) =>
    typeof value === "object" && value !== null
    && typeof (/** @type {Record<string, unknown>} */ (value).i814) === "boolean"
    && typeof (/** @type {Record<string, unknown>} */ (value).i215) === "boolean"
    && typeof (/** @type {Record<string, unknown>} */ (value).i118) === "boolean"
    && typeof (/** @type {Record<string, unknown>} */ (value).i214) === "boolean";
}

/**
 * 阶段 11（停等）门禁判定。
 * @param {Stage11Ctx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage11(ctx) {
  const inputProblems = collectCtxInputProblems("11", [
    { name: "precheck", value: ctx === undefined || ctx === null ? undefined : ctx.precheck, predicate: precheckShape(), expect: "对象，含 i814 / i215 / i118 / i214 四个布尔项" },
    { name: "confirmations", value: ctx === undefined || ctx === null ? undefined : ctx.confirmations, predicate: Array.isArray, expect: "数组（停等确认记录，每条含 source 与非空 quote 用户原话引用）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "11" });

  const outlineReds = Array.isArray(ctx.outlineReds) ? ctx.outlineReds : [];
  const pendingRulings = Array.isArray(ctx.pendingRulings) ? ctx.pendingRulings : [];
  const holdChanges = Array.isArray(ctx.holdChanges) ? ctx.holdChanges : [];

  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const categories = [];

  const failedPrecheckKeys = Object.entries(ctx.precheck).filter(([, passed]) => passed !== true).map(([key]) => key);
  if (failedPrecheckKeys.length > 0) {
    categories.push("停等进入条件");
    problems.push("停等进入前置核验未全过（未过项：" + failedPrecheckKeys.join("、") + "）；恢复动作：补做未过核验（I8.14 / I2.15 / I1.18 / I2.14）后重跑 gate 11");
  }

  if (outlineReds.length > 0) {
    categories.push("停等进入条件");
    problems.push("领域全景图门禁存在红项（" + String(outlineReds.length) + " 条：" + outlineReds.join("；") + "）；恢复动作：处置全景图红项并重导出 outline 后重跑 gate 11");
  }

  const quoteMissing = ctx.confirmations.filter((entry) => typeof entry.quote !== "string" || entry.quote.trim() === "");
  if (ctx.confirmations.length === 0 || quoteMissing.length > 0) {
    categories.push("停等进入条件");
    problems.push("用户原话确认不在场（确认记录 " + String(ctx.confirmations.length) + " 条，其中缺原话引用 " + String(quoteMissing.length) + " 条）——停等 → 开发边要求 I1.2 原话引用在场；恢复动作：补登记含用户原话引用的确认记录后重跑 gate 11");
  }

  if (pendingRulings.length > 0) {
    categories.push("需用户裁决");
    problems.push("待裁决项未处置（pendingRulings 非空，" + String(pendingRulings.length) + " 条：" + pendingRulings.map((entry) => entry.rulingId).join("、") + "）；恢复动作：交用户裁决并登记处置结论后重跑 gate 11");
  }

  /** @type {string[]} */
  const skeletonTouched = [];
  let rerunMissing = false;
  if (holdChanges.length > 0) {
    if (!Array.isArray(ctx.skeletonPaths)) {
      return facilityResult(["ctx.skeletonPaths 缺失（停等期改动分流需要骨架文件路径全集做触及判定）"], { stage: "11" });
    }
    const skeleton = new Set(ctx.skeletonPaths);
    for (const change of holdChanges) {
      const touched = change.files.filter((file) => skeleton.has(file));
      skeletonTouched.push(...touched);
    }
    if (skeletonTouched.length > 0) {
      categories.push("范围问题");
      problems.push("停等期 user-keep 改动触及骨架文件（" + skeletonTouched.join("、") + "）——停等否决边触发，范围问题回详细设计（I9.3）；恢复动作：按否决边把交付退回详细设计，重定范围后重走 9a → 停等");
    } else if (ctx.nineARerun !== true) {
      rerunMissing = true;
      problems.push("停等期改动已检出（" + holdChanges.flatMap((change) => change.files).join("、") + "）但不触骨架，未见同份重过 9a 的结论；恢复动作：以 9a 冻结快照同份重跑 9a（骨架未变），通过后再重跑 gate 11");
    }
  }

  const evidence = {
    stage: "11",
    checks: {
      precheck: { passed: failedPrecheckKeys.length === 0, failedKeys: failedPrecheckKeys },
      outlineZeroRed: { passed: outlineReds.length === 0, redCount: outlineReds.length },
      confirmationQuotes: { passed: ctx.confirmations.length > 0 && quoteMissing.length === 0, count: ctx.confirmations.length },
      pendingRulingsCleared: { passed: pendingRulings.length === 0, pendingCount: pendingRulings.length },
      holdChangeRouting: { detected: holdChanges.length, skeletonTouched, rerunMissing, nineARerun: ctx.nineARerun === true },
    },
    categories,
  };
  return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
}

/** 阶段 11 模块契约（合同测试核对）。 */
export const STAGE_11_CONTRACT = Object.freeze({ stage: "11", api: ["judgeStage11"], gateRecord: "g-11-1 / g-11-2" });
