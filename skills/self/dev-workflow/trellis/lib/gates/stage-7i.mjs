
import { diffNameStatus } from "../git.mjs";
import { checkRoundVerdict, negotiationCycles } from "../queries.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, asRecord, asString, asNumber, asArray, addCommentZeroCheck, typecheckCheck } from "./shared.mjs";

const STEP_ORDER = /** @type {Record<string, number>} */ ({ "①": 1, "②": 2, "③": 3, "④": 4 });
const EXPECTED_SPEAKER = /** @type {Record<string, string>} */ ({ "①": "设计代理", "②": "审查 LLM", "③": "设计代理", "④": "审查 LLM" });
const RECHECK_LAYERS = Object.freeze(["模型", "用例", "接口", "流程"]);

/**
 * @typedef {Object} Stage7iContext
 * @property {string} repoDir
 * @property {{ durationNegotiation?: unknown; finalReview?: unknown; recheckFromLayer?: unknown }} [design]
 * @property {unknown[]} [checkRounds]
 * @property {string} [testBodyHash]
 * @property {boolean} [skeletonChanged]
 * @property {string} [rebuiltAtCommit]
 * @property {string} [typecheckCommand]
 * @property {number} [typecheckTimeoutMs]
 * @property {unknown} [inputFingerprint]
 */

/**
 * @param {Stage7iContext} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage7i(ctx) {
  const j = createJudgement("7i");
  if (typeof ctx.repoDir !== "string" || ctx.repoDir.length === 0) {
    j.facility("inputs", "设施错误：ctx.repoDir 缺失，gate 7i 无法定位任务仓；恢复动作 = cli 接线传入任务仓根目录后重跑");
    return j.finish();
  }
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  const design = asRecord(ctx.design);
  const negotiation = design === null ? null : asRecord(design.durationNegotiation);
  const stepsRaw = negotiation === null ? null : asArray(negotiation.steps);
  if (stepsRaw === null || stepsRaw.length === 0) {
    j.facility("inputs", "设施错误：ctx.design.durationNegotiation.steps 缺失（7g 耗时协商未产出）；恢复动作 = 完成 7g 协商登记后重跑 gate 7i");
    return j.finish();
  }
  if (!Array.isArray(ctx.checkRounds)) {
    j.facility("inputs", "设施错误：ctx.checkRounds 缺失（改骨架 ⇒ 重检核对的数据源）；恢复动作 = cli 接线传入检查轮次记录后重跑 gate 7i");
    return j.finish();
  }
  const head = await gitHeadOf(ctx.repoDir);
  if (!head.ok || head.head === undefined) {
    j.facility("inputs", "设施错误：任务仓 HEAD 解析不出（" + (head.error ?? "未知") + "）；恢复动作 = 核对任务仓 git 状态后重跑 gate 7i");
    return j.finish();
  }
  j.facts.head = head.head;

  let previousCycleNo = 0;
  let previousStepNo = 0;
  /** @type {Array<{ cycleNo: number }>} */
  const stepsView = [];
  /** @type {Array<{ cycleNo: number; conclusion: string | null }>} */
  const finalSteps = [];
  let maxCycleNo = 0;
  for (let index = 0; index < stepsRaw.length; index += 1) {
    const rec = asRecord(stepsRaw[index]);
    if (rec === null) {
      j.add("negotiation-steps", "协商步骤记录第 " + String(index + 1) + " 条形态非法（非对象，I8.9）；恢复动作 = 回 7g 修正协商记录后重跑 gate 7i");
      continue;
    }
    const cycleNo = asNumber(rec.cycleNo);
    const step = asString(rec.step);
    const stepNo = step !== null ? STEP_ORDER[step] : undefined;
    if (cycleNo === null || stepNo === undefined) {
      j.add("negotiation-steps", "协商步骤记录第 " + String(index + 1) + " 条 cycleNo/step 表外值（cycleNo=" + String(rec.cycleNo) + " step=" + String(rec.step) + "，I8.9 对表核）；恢复动作 = 回 7g 修正后重跑 gate 7i");
      continue;
    }
    if (cycleNo < previousCycleNo || (cycleNo === previousCycleNo && stepNo <= previousStepNo)) {
      j.add("negotiation-steps", "协商步骤记录未按 cycleNo/step 单调追加：第 " + String(index + 1) + " 条 cycleNo=" + String(cycleNo) + " step=" + step + "（I8.9）；恢复动作 = 回 7g 追加式登记（不回改历史轮）后重跑 gate 7i");
    }
    const speaker = asString(rec.speaker);
    const expectedSpeaker = typeof step === "string" ? EXPECTED_SPEAKER[step] : undefined;
    if (expectedSpeaker !== undefined && speaker !== expectedSpeaker) {
      j.add("negotiation-steps", "协商步骤发言者错位：第 " + String(index + 1) + " 条 step=" + step + " 发言者=" + (speaker ?? "（缺）") + "（应为 " + expectedSpeaker + "，I8.9）；恢复动作 = 回 7g 修正登记后重跑 gate 7i");
    }
    if (step === "①" && asRecord(rec.basis) === null) {
      j.add("negotiation-steps", "协商第 ① 步缺预估依据（basis，I8.9 第 ① 步必填）；恢复动作 = 补登记预估依据（档案样本引用 / runner-baseline / 无历史样本带说明）后重跑 gate 7i");
    }
    const conclusion = asString(rec.conclusion);
    if (step === "④" && conclusion !== "放过" && conclusion !== "不放过") {
      j.add("negotiation-steps", "协商第 ④ 步缺结论或表外值（须 = 放过 / 不放过，I8.9）；恢复动作 = 回 7g 补登记核实结论后重跑 gate 7i");
    }
    if (cycleNo > maxCycleNo) {
      maxCycleNo = cycleNo;
      finalSteps.length = 0;
    }
    if (cycleNo === maxCycleNo && step === "④") finalSteps.push({ cycleNo, conclusion });
    stepsView.push({ cycleNo });
    previousCycleNo = cycleNo;
    previousStepNo = stepNo;
  }
  const cycles = negotiationCycles(/** @type {import("../types.d.ts").DurationNegotiation} */ (/** @type {unknown} */ ({ steps: stepsView })));
  j.facts.negotiationCycles = cycles;
  const lastFinal = finalSteps.length > 0 ? finalSteps[finalSteps.length - 1] : null;
  if (lastFinal === null || lastFinal.conclusion !== "放过") {
    j.add("negotiation-closure", "末轮第 ④ 步结论=" + (lastFinal === null ? "（末轮缺 ④ 步）" : lastFinal.conclusion ?? "（缺）") + "（须 = 放过才能进终审；verdict 不落盘，由 steps ∧ criteria 派生，I8.9 / I7.5）；恢复动作 = 回 7g 开新一轮协商后重跑 gate 7i");
  }

  const finalReview = design === null ? null : asRecord(design.finalReview);
  if (finalReview === null) {
    j.facility("final-review", "设施错误：ctx.design.finalReview 缺失（7h 主 agent 终审记录）；恢复动作 = 完成 7h 终审登记后重跑 gate 7i");
  } else {
    const conclusion = asString(finalReview.conclusion);
    if (conclusion !== "认可") {
      j.add("final-review", "主 agent 终审结论=" + (conclusion ?? "（缺）") + "（须 = 认可，I8.9）；恢复动作 = 回 7h 重新终审后重跑 gate 7i");
    }
    const fingerprint = asString(finalReview.skeletonFingerprint);
    const testBodyHash = typeof ctx.testBodyHash === "string" && ctx.testBodyHash.length > 0 ? ctx.testBodyHash : null;
    if (testBodyHash === null) {
      j.facility("final-review", "设施错误：ctx.testBodyHash 缺失（当前测试体块哈希——终审指纹对照基准）；恢复动作 = cli 接线传入后重跑 gate 7i");
    } else if (fingerprint === null) {
      j.add("final-review", "终审记录缺 skeletonFingerprint（终审指纹对照核执行不了，I8.9）；恢复动作 = 回 7h 补登记终审指纹后重跑 gate 7i");
    } else if (fingerprint !== testBodyHash) {
      j.add("final-review", "终审记录的骨架指纹与当前测试体块哈希不一致（终审过期：终审指纹=" + fingerprint + " 当前=" + testBodyHash + "）；恢复动作 = 回 7g 开新一轮协商并重新终审后重跑 gate 7i");
    }
  }

  let skeletonChanged = ctx.skeletonChanged === true;
  if (typeof ctx.skeletonChanged !== "boolean" && typeof ctx.rebuiltAtCommit === "string" && ctx.rebuiltAtCommit.length > 0) {
    const diff = await diffNameStatus(ctx.rebuiltAtCommit, head.head, ctx.repoDir);
    const testChanges = diff.filter((entry) => entry.path.startsWith("test/"));
    skeletonChanged = testChanges.length > 0;
    j.facts.testDirDiff = { entryCount: diff.length, testChangeCount: testChanges.length, testEntries: testChanges.map((entry) => ({ path: entry.path, status: entry.status })) };
  }
  if (typeof ctx.skeletonChanged !== "boolean" && !(typeof ctx.rebuiltAtCommit === "string" && ctx.rebuiltAtCommit.length > 0)) {
    j.facts.skeletonChangedSignal = "未提供骨架变化信号，按未变处理";
  }
  const recheckFromLayer = design === null ? null : asString(design.recheckFromLayer);
  if (skeletonChanged) {
    if (recheckFromLayer === null || !RECHECK_LAYERS.includes(recheckFromLayer)) {
      j.add("recheck", "骨架候选已改但 recheckFromLayer 缺失或表外值（须 ∈ " + RECHECK_LAYERS.join(" / ") + "，I8.9）；恢复动作 = 回 7f 登记重检起点层后重跑 gate 7i", "红项", { kind: "候选", id: "design.recheckFromLayer" });
    } else {
      const roundsView = buildRoundsView(ctx.checkRounds);
      const key = /** @type {{ checkKind: string; recheckFromLayer: import("../types.d.ts").LayerName }} */ ({ checkKind: "重检", recheckFromLayer });
      const verdict = checkRoundVerdict(/** @type {import("../types.d.ts").CheckRound[]} */ (/** @type {unknown} */ (roundsView)), key, []);
      j.facts.recheckVerdict = verdict;
      if (verdict === null) {
        j.add("recheck", "改骨架候选无该层重检记录（从 recheckFromLayer=" + recheckFromLayer + " 起逐层取 重检 轮全缺，I8.9）；恢复动作 = 回 7f 从 recheckFromLayer=" + recheckFromLayer + " 重检后再进 7i", "红项", { kind: "候选", id: "checkRounds" });
      } else if (verdict === "不符合") {
        j.add("recheck", "重检轮判据未全符合（verdict=不符合，I8.9）；恢复动作 = 回 7f 从 recheckFromLayer=" + recheckFromLayer + " 重检并修复缺口后重跑 gate 7i", "红项", { kind: "候选", id: "checkRounds" });
      }
    }
    j.facts.testBaselineAction = "骨架已变——测试基线重建核归 8b / 9a 执行";
  } else {
    j.facts.testBaselineAction = "骨架未变——不触发测试基线重建（I3.16）";
  }

  const files = listSourceFiles(ctx.repoDir);
  j.facts.scannedFileCount = files.length;
  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}

/**
 * @param {unknown[]} roundsRaw
 * @returns {Array<Record<string, unknown>>}
 */
function buildRoundsView(roundsRaw) {
  /** @type {Array<Record<string, unknown>>} */
  const view = [];
  for (const raw of roundsRaw) {
    const rec = asRecord(raw);
    if (rec === null) continue;
    const criteriaRaw = asArray(rec.criteria) ?? [];
    const criteria = [];
    for (const criterionRaw of criteriaRaw) {
      const criterion = asRecord(criterionRaw);
      if (criterion === null) continue;
      /** @type {{ result: string; gapId?: string }} */
      const entry = { result: asString(criterion.result) ?? "" };
      const gapId = asString(criterion.gapId);
      if (gapId !== null) entry.gapId = gapId;
      criteria.push(entry);
    }
    view.push({ checkKind: asString(rec.checkKind) ?? "", candidateId: asString(rec.candidateId) ?? undefined, planId: asString(rec.planId) ?? undefined, layer: rec.layer, roundNo: asNumber(rec.roundNo) ?? 0, criteria });
  }
  return view;
}
