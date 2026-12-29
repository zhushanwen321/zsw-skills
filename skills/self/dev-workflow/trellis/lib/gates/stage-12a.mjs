
import { collectCtxInputProblems, facilityResult, passResult, redResult } from "./shared-b2.mjs";

const CRITERION_RESULTS = /** @type {const} */ (["符合", "不符合"]);

const GAP_ROUND_LIMIT = 3;

/**
 * @typedef {object} Stage12aCriterion
 * @property {string} id
 * @property {string} result
 * @property {string} reason
 * @property {string} [gapId]
 * @property {string[]} [nodes]
 */

/**
 * @typedef {object} Stage12aRound
 * @property {number} roundNo
 * @property {string} sessionId
 * @property {string} planId
 * @property {string | number} layer
 * @property {string} reason
 * @property {Stage12aCriterion[]} criteria
 * @property {string[]} [carriedCriteria]
 */

/**
 * @typedef {object} Stage12aCtx
 * @property {string} planId
 * @property {string | number} layer
 * @property {Stage12aRound[]} rounds
 * @property {string[]} shellAuthors
 * @property {string[]} implementerSessions
 * @property {string[]} layerCriteriaIds
 * @property {string[]} layerNodes
 * @property {"full" | "recheck"} [coverageMode]
 */

/**
 * @param {Stage12aCtx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage12a(ctx) {
  const inputProblems = collectCtxInputProblems("12a", [
    { name: "planId", value: ctx === undefined || ctx === null ? undefined : ctx.planId, predicate: (value) => typeof value === "string" && value.length > 0, expect: "非空计划标识" },
    { name: "layer", value: ctx === undefined || ctx === null ? undefined : ctx.layer, predicate: (value) => typeof value === "string" || typeof value === "number", expect: "层标识（字符串或数字）" },
    { name: "rounds", value: ctx === undefined || ctx === null ? undefined : ctx.rounds, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（本层检查轮，按登记顺序）" },
    { name: "shellAuthors", value: ctx === undefined || ctx === null ? undefined : ctx.shellAuthors, predicate: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string"), expect: "字符串数组（shell 作者会话集）" },
    { name: "implementerSessions", value: ctx === undefined || ctx === null ? undefined : ctx.implementerSessions, predicate: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string"), expect: "字符串数组（实现代理会话集）" },
    { name: "layerCriteriaIds", value: ctx === undefined || ctx === null ? undefined : ctx.layerCriteriaIds, predicate: (value) => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"), expect: "非空字符串数组（本层判据全集）" },
    { name: "layerNodes", value: ctx === undefined || ctx === null ? undefined : ctx.layerNodes, predicate: Array.isArray, expect: "数组（本层节点全集，可为空数组）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "12a" });

  const coverageMode = ctx.coverageMode === "recheck" ? "recheck" : "full";
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const categories = [];

  for (const round of ctx.rounds) {
    if (typeof round !== "object" || round === null || !Array.isArray(round.criteria) || typeof round.sessionId !== "string") {
      return facilityResult(["ctx.rounds 条目形态不对（每轮须含 sessionId 与 criteria 数组）"], { stage: "12a" });
    }
  }

  const firstNo = ctx.rounds[0].roundNo;
  ctx.rounds.forEach((round, index) => {
    if (round.planId !== ctx.planId || round.layer !== ctx.layer) {
      pushCategory("形式");
      problems.push("第 " + String(index + 1) + " 轮记录键与本层不一致（round.planId = " + String(round.planId) + "，round.layer = " + String(round.layer) + "）——I7.x 记录键核；恢复动作：把错键轮次登记到正确 planId + layer 下后重跑 gate 12a");
    }
    if (round.roundNo !== firstNo + index) {
      pushCategory("形式");
      problems.push("轮号不单调（第 " + String(index + 1) + " 轮 roundNo = " + String(round.roundNo) + "，应为 " + String(firstNo + index) + "）——I7.x 轮号核；恢复动作：补齐缺失轮次登记，保证 roundNo 逐轮 +1 后重跑 gate 12a");
    }
    if (typeof round.reason !== "string" || round.reason.trim() === "") {
      pushCategory("形式");
      problems.push("第 " + String(round.roundNo) + " 轮轮理由为空——I7.x 理由核；恢复动作：补写本轮检查理由后重跑 gate 12a");
    }
    if (round.criteria.length === 0) {
      pushCategory("形式");
      problems.push("第 " + String(round.roundNo) + " 轮判据为空——I7.4 判据覆盖核；恢复动作：登记本轮逐判据判定后重跑 gate 12a");
    }
    for (const criterion of round.criteria) {
      if (!ctx.layerCriteriaIds.includes(criterion.id)) {
        pushCategory("形式");
        problems.push("第 " + String(round.roundNo) + " 轮出现本层判据集之外的判据 id（" + criterion.id + "）；恢复动作：改用本层判据全集内的判据 id 后重跑 gate 12a");
      }
      if (!CRITERION_RESULTS.includes(/** @type {any} */ (criterion.result))) {
        pushCategory("形式");
        problems.push("第 " + String(round.roundNo) + " 轮判据 " + criterion.id + " 的 result = " + String(criterion.result) + "，不在 符合 / 不符合 值域（I7.4 形式核）——实现检查轮不认层末集成的 通过 / 不通过 词表；恢复动作：把该判定改写为 符合 或 不符合 后重跑 gate 12a");
      }
      if (typeof criterion.reason !== "string" || criterion.reason.trim() === "") {
        pushCategory("形式");
        problems.push("第 " + String(round.roundNo) + " 轮判据 " + criterion.id + " 判定理由为空——I7.x 理由核；恢复动作：补写判定理由后重跑 gate 12a");
      }
      if (criterion.result === "不符合" && (typeof criterion.gapId !== "string" || criterion.gapId.trim() === "")) {
        pushCategory("形式");
        problems.push("第 " + String(round.roundNo) + " 轮判据 " + criterion.id + " 判不符合但未登记 gapId（缺口登记不完备）；恢复动作：为该缺口补登 gapId 后重跑 gate 12a");
      }
    }
    if (round.carriedCriteria !== undefined) {
      const unknownCarried = round.carriedCriteria.filter((id) => !ctx.layerCriteriaIds.includes(id));
      if (unknownCarried.length > 0) {
        pushCategory("形式");
        problems.push("第 " + String(round.roundNo) + " 轮带过来的判据含未知 id（" + unknownCarried.join("、") + "）；恢复动作：carriedCriteria 只收本层判据全集内的 id 后重跑 gate 12a");
      }
    }
  });

  for (const round of ctx.rounds) {
    if (ctx.shellAuthors.includes(round.sessionId) || ctx.implementerSessions.includes(round.sessionId)) {
      categories.push("设计类");
      problems.push("第 " + String(round.roundNo) + " 轮检查者会话（" + round.sessionId + "）∈ shellAuthors 或实现代理会话集——I8.6 独立性违例；恢复动作：改派独立检查会话重做该轮检查并重新登记后重跑 gate 12a");
    }
  }

  /** @type {Map<string, number>} */
  const gapRoundCounts = new Map();
  for (const round of ctx.rounds) {
    for (const criterion of round.criteria) {
      if (criterion.result === "不符合" && typeof criterion.gapId === "string" && criterion.gapId.trim() !== "") {
        gapRoundCounts.set(criterion.gapId, (gapRoundCounts.get(criterion.gapId) ?? 0) + 1);
      }
    }
  }
  const stuckGaps = [...gapRoundCounts.entries()].filter(([, count]) => count >= GAP_ROUND_LIMIT).map(([gapId]) => gapId);
  if (stuckGaps.length > 0) {
    categories.push("需用户裁决");
    problems.push("同一缺口连续累计 " + String(GAP_ROUND_LIMIT) + " 轮仍不符合（gapId：" + stuckGaps.join("、") + "）——I7.12 收敛上限；恢复动作：停下交用户裁决（改设计或改判据口径），按裁决结论处理后重跑 gate 12a");
  }

  const latest = ctx.rounds[ctx.rounds.length - 1];
  const derivedVerdict = latest.criteria.every((criterion) => criterion.result === "符合") ? "符合" : "不符合";

  const criteriaCoversNode = (/** @type {Stage12aCriterion} */ criterion, /** @type {string} */ node) =>
    criterion.nodes === undefined || criterion.nodes.includes(node);
  if (coverageMode === "full") {
    /** @type {string[]} */
    const uncovered = [];
    for (const criteriaId of ctx.layerCriteriaIds) {
      for (const node of ctx.layerNodes) {
        const judged = latest.criteria.some((criterion) => criterion.id === criteriaId && criteriaCoversNode(criterion, node));
        if (!judged) uncovered.push(criteriaId + " × " + node);
      }
    }
    if (uncovered.length > 0) {
      pushCategory("形式");
      problems.push("最新轮覆盖核未过（I6.5⑫：本层判据 × 节点均有判定），缺判定：" + uncovered.join("、") + "；恢复动作：补齐缺失判定的登记后重跑 gate 12a");
    }
  } else {
    const openCriteriaIds = new Set(ctx.rounds.slice(0, -1).flatMap((round) => round.criteria.filter((criterion) => criterion.result === "不符合").map((criterion) => criterion.id)));
    const providedIds = new Set([...latest.criteria.map((criterion) => criterion.id), ...(latest.carriedCriteria ?? [])]);
    const notCarried = [...openCriteriaIds].filter((id) => !providedIds.has(id));
    if (notCarried.length > 0) {
      pushCategory("形式");
      problems.push("复检轮覆盖核未过（I7.4 复检口径）：此前判不符合的判据未被本轮复检也未随轮带过来（" + notCarried.join("、") + "）；恢复动作：在本轮登记这些判据的判定或写进 carriedCriteria 后重跑 gate 12a");
    }
  }

  if (derivedVerdict === "不符合" && !stuckGaps.some((gapId) => latest.criteria.some((criterion) => criterion.gapId === gapId && criterion.result === "不符合"))) {
    categories.push("实现类");
    problems.push("实现检查最新轮（第 " + String(latest.roundNo) + " 轮）判定 = 不符合（缺口：" + latest.criteria.filter((criterion) => criterion.result === "不符合").map((criterion) => criterion.gapId ?? criterion.id).join("、") + "）；恢复动作：按缺口修复实现，登记复检轮后重跑 gate 12a");
  }

  const evidence = {
    stage: "12a",
    coverageMode,
    checks: {
      formalShape: { passed: !categories.includes("形式"), roundCount: ctx.rounds.length },
      independence: { passed: !categories.includes("设计类"), checkerSessions: ctx.rounds.map((round) => round.sessionId) },
      convergence: { passed: stuckGaps.length === 0, stuckGaps, gapRoundCounts: Object.fromEntries(gapRoundCounts) },
      coverage: { passed: !problems.some((line) => line.includes("覆盖核未过")), mode: coverageMode },
    },
    verdict: derivedVerdict,
    categories,
  };
  return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);

  /** @param {string} category */
  function pushCategory(category) {
    if (!categories.includes(category)) categories.push(category);
  }
}

export const STAGE_12A_CONTRACT = Object.freeze({ stage: "12a", api: ["judgeStage12a"], gapRoundLimit: GAP_ROUND_LIMIT, criterionResults: CRITERION_RESULTS });
