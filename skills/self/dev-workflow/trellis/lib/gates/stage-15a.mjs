// 0.16 门禁判据收回：阶段 15a（缺陷攻击，档位 full：按选定清单集攻击 + 定向复审）。
// 判据项（reference/gate-criteria-inventory.json stage 15a + docs/1 §4.8 缺陷攻击事件 + I9.4 / I9.5 / D128 / Z3）：
// ①档位分流：core 档（选定攻击清单集为空）= 跳过判定，不判红，evidence 记 notApplicable（9a 已拦 effectiveAttackCards 缺口）；
// ②I9.4 对表核：每份登记清单 ≥1 发现或显式零发现；登记发现不得在对表时消失（对表记录缺该发现 = 红项「模型一致性」）；
// ③D128 分级核：处置字段与严重度匹配（高=must-fix；中=契约 / 功能类 must-fix 或 suggestion；低 / 文字 / 风格=info 或 suggestion）；
// ④I9.5 定向复审核：施变异→实测→还原后哈希一致（preMutationHash = postRestoreHash，不等 = 红项「实现类」）；
// ⑤Z3 阶段内不改任务仓核：攻击前登记的内容哈希 = 当前实测（contentHash）∧ 工作区无未还原改动 ∧
//   攻击前结构哈希快照 = 当前 HEAD 重算（structure-rep compareStructure），任一不等 = 红项「实现类」（三核对：内容哈希 + 工作区 + 结构对比）。

import { contentHash } from "../git.mjs";
import { compareStructure } from "../structure-rep.mjs";
import { ATTACK_DISPOSITIONS, ATTACK_SEVERITIES, collectCtxInputProblems, facilityResult, headOf, passResult, redResult, resolveRepoTs, structureHashesAtCommit, worktreeChangedPaths } from "./shared-b3.mjs";

/** @typedef {{ round: string, cards: Array<{ cardId: string, findingIds: string[], zeroFinding?: boolean }> }} AttackRound */
/** @typedef {{ findingId: string, severity: string, category: string, disposition: string }} AttackTriageEntry */
/** @typedef {{ findingId: string, preMutationHash: string, postRestoreHash: string }} AttackReplay */

/**
 * @typedef {object} Stage15aCtx
 * @property {string} repoDir 任务仓根（Z3 内容哈希与结构对比在此实测）
 * @property {"core" | "full"} deliveryTier 交付档位
 * @property {string[]} effectiveAttackCardIds 选定攻击清单集（core 档 = 空数组）
 * @property {AttackRound[]} attackRounds 攻击轮次登记（attackRecords：清单集 × 发现 / 显式零发现）
 * @property {AttackTriageEntry[]} triageEntries 对表记录（triage：全部登记发现的分级与处置）
 * @property {AttackReplay[]} replays 定向复审还原核对（每条发现：施变异前 / 还原后内容哈希）
 * @property {string} preAttackContentHash 攻击开始时点的仓内容哈希（contentHash("HEAD") 实测值）
 * @property {Record<string, string>} preAttackStructureHashes 攻击开始时点的结构哈希快照（相对路径 → structureHash）
 * @property {string[]} [structureFiles] 结构对比文件集（缺省取快照键集）
 */

/**
 * 阶段 15a（缺陷攻击）门禁判定。
 * @param {Stage15aCtx} ctx
 * @returns {Promise<import("./shared-b3.mjs").GateJudgeResult>}
 */
export async function judgeStage15a(ctx) {
  const inputProblems = collectCtxInputProblems("15a", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "deliveryTier", value: ctx === undefined || ctx === null ? undefined : ctx.deliveryTier, predicate: (value) => value === "core" || value === "full", expect: "\"core\" 或 \"full\"" },
    { name: "effectiveAttackCardIds", value: ctx === undefined || ctx === null ? undefined : ctx.effectiveAttackCardIds, predicate: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string"), expect: "字符串数组（选定攻击清单集，core 档传空数组）" },
    { name: "attackRounds", value: ctx === undefined || ctx === null ? undefined : ctx.attackRounds, predicate: (value) => Array.isArray(value), expect: "数组（攻击轮次登记，full 档非空；core 档可空）" },
    { name: "triageEntries", value: ctx === undefined || ctx === null ? undefined : ctx.triageEntries, predicate: (value) => Array.isArray(value), expect: "数组（对表分级记录，可为空数组 = 全部显式零发现）" },
    { name: "replays", value: ctx === undefined || ctx === null ? undefined : ctx.replays, predicate: (value) => Array.isArray(value), expect: "数组（定向复审还原核对记录）" },
    { name: "preAttackContentHash", value: ctx === undefined || ctx === null ? undefined : ctx.preAttackContentHash, predicate: (value) => typeof value === "string" && /^[0-9a-f]{6,64}$/.test(value), expect: "攻击开始时点的内容哈希（contentHash 实测值）" },
    { name: "preAttackStructureHashes", value: ctx === undefined || ctx === null ? undefined : ctx.preAttackStructureHashes, predicate: (value) => typeof value === "object" && value !== null, expect: "对象（相对路径 → 结构哈希的攻击前快照）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "15a" });

  // ① 档位分流：core 档无攻击清单集 = 跳过（不判红；缺口由 9a 拦截）
  if (ctx.deliveryTier === "core" && ctx.effectiveAttackCardIds.length === 0) {
    return passResult({ stage: "15a", notApplicable: true, note: "core 档无选定攻击清单集，15a 跳过判定（不判红）" });
  }

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];

    // ② I9.4 对表核：每份登记清单 ≥1 发现或显式零发现；登记发现不得在对表时消失
    /** @type {string[]} */
    const registeredFindingIds = [];
    /** @type {string[]} */
    const emptyCards = [];
    for (const round of ctx.attackRounds) {
      for (const card of round.cards) {
        const hasFindings = Array.isArray(card.findingIds) && card.findingIds.length > 0;
        if (!hasFindings && card.zeroFinding !== true) emptyCards.push(card.cardId);
        if (hasFindings) registeredFindingIds.push(...card.findingIds);
      }
    }
    if (emptyCards.length > 0) {
      categories.push("模型一致性");
      problems.push("登记清单既无发现也未显式登记零发现（" + emptyCards.join("、") + "）——I9.4：每份登记清单 ≥1 发现或显式零发现；恢复动作：补登记发现或按该清单登记显式零发现后重跑 gate 15a");
    }
    const triagedIds = new Set(ctx.triageEntries.map((entry) => entry.findingId));
    const vanished = [...new Set(registeredFindingIds)].filter((findingId) => !triagedIds.has(findingId));
    if (vanished.length > 0) {
      categories.push("模型一致性");
      problems.push("登记发现在对表记录中消失（" + vanished.join("、") + "）——I9.4：登记的发现不得消失；恢复动作：把缺失发现补进对表记录（triage）后重跑 gate 15a");
    }

    // ③ D128 分级核：处置字段与严重度匹配
    /** @type {string[]} */
    const badGrades = [];
    for (const entry of ctx.triageEntries) {
      if (!ATTACK_SEVERITIES.includes(/** @type {any} */ (entry.severity)) || !ATTACK_DISPOSITIONS.includes(/** @type {any} */ (entry.disposition))) {
        badGrades.push(entry.findingId + "（severity=" + String(entry.severity) + ", disposition=" + String(entry.disposition) + "）");
        continue;
      }
      const gradeOk = entry.severity === "高" ? entry.disposition === "must-fix"
        : entry.severity === "中" ? (entry.disposition === "must-fix" || entry.disposition === "suggestion")
        : (entry.disposition === "info" || entry.disposition === "suggestion");
      if (!gradeOk) badGrades.push(entry.findingId + "（severity=" + entry.severity + ", disposition=" + entry.disposition + "）");
    }
    if (badGrades.length > 0) {
      categories.push("模型一致性");
      problems.push("发现处置分级不合 D128（" + badGrades.join("；") + "；规则：高=must-fix，中=契约 / 功能类 must-fix 或 suggestion，低 / 文字 / 风格=info 或 suggestion）；恢复动作：按 D128 改处置字段后重跑 gate 15a");
    }

    // ④ I9.5 定向复审核：还原后哈希一致
    const unrestored = ctx.replays.filter((replay) => replay.preMutationHash !== replay.postRestoreHash);
    if (unrestored.length > 0) {
      categories.push("实现类");
      problems.push("定向复审还原核对不通过（" + unrestored.map((replay) => replay.findingId).join("、") + "）——I9.5：施变异→实测→还原后哈希须与攻击前一致；恢复动作：还原该发现的变异代码并核对哈希后重跑 gate 15a");
    }

    // ⑤ Z3 核：阶段内不改任务仓（内容哈希 + 工作区 + 结构对比三核对）
    const currentContentHash = await contentHash("HEAD", ctx.repoDir);
    const changedPaths = await worktreeChangedPaths(ctx.repoDir);
    if (currentContentHash !== ctx.preAttackContentHash) {
      categories.push("实现类");
      problems.push("仓内容哈希与攻击前登记不一致（攻击前 " + ctx.preAttackContentHash.slice(0, 12) + " ≠ 当前 " + currentContentHash.slice(0, 12) + "）——Z3：缺陷攻击阶段内不改任务仓；恢复动作：还原攻击会话产生的全部改动（含提交）后重跑 gate 15a");
    }
    if (changedPaths.length > 0) {
      categories.push("实现类");
      problems.push("工作区存在未还原改动（" + changedPaths.join("、") + "）——Z3：攻击会话改了任务仓代码且未还原；恢复动作：还原工作区改动后重跑 gate 15a");
    }
    const head = await headOf(ctx.repoDir);
    const bundle = resolveRepoTs(ctx.repoDir);
    const structureFiles = Array.isArray(ctx.structureFiles) ? ctx.structureFiles : Object.keys(ctx.preAttackStructureHashes);
    const currentStructure = structureHashesAtCommit(ctx.repoDir, head, structureFiles, bundle);
    if (currentStructure.missing.length > 0) {
      return facilityResult(["结构对比文件在当前 HEAD 读不到（" + currentStructure.missing.join("、") + "）；恢复动作：核对 preAttackStructureHashes 的文件集与仓库历史后重跑 gate 15a"], { stage: "15a", repoDir: ctx.repoDir });
    }
    const structureDiff = compareStructure(ctx.preAttackStructureHashes, currentStructure.hashes);
    if (!structureDiff.equal) {
      categories.push("实现类");
      problems.push("结构对比不通过（攻击前快照 vs 当前 HEAD：" + structureDiff.changed.map((entry) => entry.path + ":" + entry.reason).join("、") + "）——Z3：攻击不得改变任务仓结构；恢复动作：还原攻击引入的结构改动后重跑 gate 15a");
    }

    const evidence = {
      stage: "15a",
      checks: {
        inventory: { passed: emptyCards.length === 0 && vanished.length === 0, cardCount: ctx.attackRounds.reduce((sum, round) => sum + round.cards.length, 0), registeredFindings: registeredFindingIds.length, vanished },
        d128Grading: { passed: badGrades.length === 0, badGrades },
        directedReplay: { passed: unrestored.length === 0, unrestoredIds: unrestored.map((replay) => replay.findingId) },
        z3WorktreeIntact: { passed: currentContentHash === ctx.preAttackContentHash && changedPaths.length === 0 && structureDiff.equal, worktreeDirty: changedPaths.length },
        structureComparison: { passed: structureDiff.equal, diff: structureDiff.changed },
      },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["缺陷攻击判定设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态与 typescript 依赖可解析后重跑 gate 15a"], { stage: "15a", repoDir: ctx.repoDir });
  }
}

/** 阶段 15a 模块契约（合同测试核对）。 */
export const STAGE_15A_CONTRACT = Object.freeze({
  stage: "15a",
  api: ["judgeStage15a"],
  gateStage: "缺陷攻击",
  severities: ATTACK_SEVERITIES,
  dispositions: ATTACK_DISPOSITIONS,
  coreSkips: true,
});
