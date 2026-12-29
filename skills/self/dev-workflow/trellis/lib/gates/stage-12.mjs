// 0.16 门禁判据收回：阶段 12（实现）。判据对象按规格 0.16 改为源码注释绝对零与 ctx 传入的会话归因 / 链事实，
// 不读 docs 状态机副本。判据项（reference/gate-criteria-inventory.json stage 12）：
// ①I6.3 会话归因：交付链 commit 全部由登记会话提交，兄弟会话未出现同路径编辑；
// ②祖先链：派发前登记的 startHead 是当前 HEAD 的祖先（I1.25 口径）；
// ③I1.21 外部改动：HEAD 不得出现交付链之外的 commit（违例类别「环境阻塞」，不归责代理）；
// ④I1.20 工作区干净 ∧ HEAD 含改动；漏 commit 续聊 ≤ 3 轮只报事实不判红，超轮次判红；
// ⑤I1.4 注释零（绝对零口径，evaluateRepoComments，0.16 三类白名单）；
// ⑥断言改动扫描：测试文件改动块逐条带 changeId 与注解（I6.1）；
// ⑦anchorCheck：实际改动 ⊆ 必动文件；R-4 路径零触碰由同项承载；
// ⑧12-node-done 语义（可选输入）：节点内全部 case 存在有效且通过的最新尝试 → 实现记录 实现中 → 已实现。

import { collectCtxInputProblems, evaluateCaseAttemptValidity, facilityResult, headOf, isHashLike, passResult, redResult, worktreeStatus } from "./shared-b2.mjs";
import { evaluateRepoComments } from "../comment-policy.mjs";
import { isAncestor } from "../git.mjs";

/** 漏 commit 续聊判红上限（I1.20：≤ 3 轮只报事实）。 */
const MISSED_COMMIT_ROUND_LIMIT = 3;

/**
 * @typedef {object} Stage12Ctx
 * @property {string} repoDir 任务仓根（真实 git 仓；工作区 / HEAD / 祖先链核在此执行）
 * @property {string} nodeId 当前完成节点标识
 * @property {string} registeredSessionId 派发登记的会话 id（I6.3 归因基准）
 * @property {string} attemptStartHead 派发前登记的开始 HEAD（祖先链核）
 * @property {Array<{ hash: string, sessionId: string }>} chainCommits START..HEAD 交付链 commit 及作者会话（I6.3）
 * @property {Array<{ sessionId: string, paths: string[] }>} [siblingEdits] 兄弟会话编辑记录（出现同路径编辑 = 归因违例）
 * @property {string[]} changedPaths 本节点实际改动路径（对账与 anchorCheck）
 * @property {string[]} [mustChangeFiles] 必动文件清单（缺省跳过 anchorCheck 项）
 * @property {Array<{ path: string, changeId: string, annotated: boolean }>} testChanges 测试文件改动块登记（断言改动扫描，I6.1）
 * @property {{ files: string[], adrDir?: string }} [commentScan] 注释零扫描文件集（绝对零口径；缺省跳过该项）
 * @property {number} [missedCommitRounds] 漏 commit 续聊轮次（缺省 0）
 * @property {Array<{ caseId: string, codeHash: string, headAtStart: string, headAtFinish: string, result: string }>} [nodeCases] 节点内 case 聚合输入（12-node-done 语义；缺省跳过该项）
 */

/**
 * 阶段 12（实现）门禁判定。
 * @param {Stage12Ctx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage12(ctx) {
  const inputProblems = collectCtxInputProblems("12", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录（真实 git 仓）" },
    { name: "nodeId", value: ctx === undefined || ctx === null ? undefined : ctx.nodeId, predicate: (value) => typeof value === "string" && value.length > 0, expect: "非空节点标识" },
    { name: "registeredSessionId", value: ctx === undefined || ctx === null ? undefined : ctx.registeredSessionId, predicate: (value) => typeof value === "string" && value.length > 0, expect: "派发登记的会话 id（非空字符串）" },
    { name: "attemptStartHead", value: ctx === undefined || ctx === null ? undefined : ctx.attemptStartHead, predicate: isHashLike, expect: "commit hash（6–40 位十六进制）" },
    { name: "chainCommits", value: ctx === undefined || ctx === null ? undefined : ctx.chainCommits, predicate: (value) => Array.isArray(value) && value.every((entry) => entry !== null && typeof entry === "object" && isHashLike((/** @type {{hash?: unknown}} */ (entry)).hash) && typeof (/** @type {{sessionId?: unknown}} */ (entry)).sessionId === "string"), expect: "数组，每项含 hash（commit hash）与 sessionId" },
    { name: "changedPaths", value: ctx === undefined || ctx === null ? undefined : ctx.changedPaths, predicate: (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string"), expect: "字符串数组（本节点实际改动路径）" },
    { name: "testChanges", value: ctx === undefined || ctx === null ? undefined : ctx.testChanges, predicate: Array.isArray, expect: "数组（测试文件改动块登记，每项含 path / changeId / annotated）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "12" });

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];
    /** @type {string[]} */
    const notes = [];

    const head = await headOf(ctx.repoDir);
    const worktree = await worktreeStatus(ctx.repoDir);
    const ancestry = await isAncestor(ctx.attemptStartHead, head, ctx.repoDir);

    const foreignCommits = ctx.chainCommits.filter((entry) => entry.sessionId !== ctx.registeredSessionId);
    if (foreignCommits.length > 0) {
      categories.push("实现类");
      problems.push("交付链存在非登记会话提交的 commit（" + foreignCommits.map((entry) => entry.hash + " @ " + entry.sessionId).join("、") + "）——I6.3 会话归因违例；恢复动作：核对派发登记与实际提交会话，非登记会话的改动移交登记会话重做后重跑 gate 12");
    }
    const siblingConflicts = (ctx.siblingEdits ?? [])
      .filter((edit) => edit.sessionId !== ctx.registeredSessionId)
      .flatMap((edit) => edit.paths.filter((path) => ctx.changedPaths.includes(path)).map((path) => path + " @ " + edit.sessionId));
    if (siblingConflicts.length > 0) {
      categories.push("实现类");
      problems.push("兄弟会话出现同路径编辑（" + siblingConflicts.join("、") + "）——I6.3 归因违例（改动只认登记会话）；恢复动作：移除兄弟会话的同路径改动，由登记会话重做该路径后重跑 gate 12");
    }

    if (!ancestry) {
      categories.push("环境阻塞");
      problems.push("派发前登记的 startHead（" + ctx.attemptStartHead + "）不是当前 HEAD（" + head + "）的祖先——交付历史被改写（I1.25 口径）；恢复动作：恢复交付链历史（撤销历史改写），无法恢复时按 I1.10 作废交付重开");
    }
    const tip = ctx.chainCommits[ctx.chainCommits.length - 1];
    if (tip === undefined || tip.hash !== head) {
      categories.push("环境阻塞");
      problems.push("HEAD（" + head + "）出现交付链之外的 commit——I1.21 外部改动核违例（外部改动不归责代理，类别环境阻塞）；恢复动作：请用户处置外部 commit（移出交付或并入登记），登记归因后重跑 gate 12");
    }

    const missedRounds = typeof ctx.missedCommitRounds === "number" && Number.isFinite(ctx.missedCommitRounds) ? ctx.missedCommitRounds : 0;
    const committed = ctx.chainCommits.length > 0;
    if (!worktree.clean || !committed) {
      const fact = "工作区" + (worktree.clean ? "干净" : "有未提交改动（" + String(worktree.raw.trim().split("\n").length) + " 项）") + " ∧ HEAD " + (committed ? "含本节点改动" : "不含本节点改动");
      if (missedRounds > MISSED_COMMIT_ROUND_LIMIT) {
        categories.push("实现类");
        problems.push(fact + "，漏 commit 续聊已 " + String(missedRounds) + " 轮（超 " + String(MISSED_COMMIT_ROUND_LIMIT) + " 轮上限）——I1.20 判红；恢复动作：立即用 cli commit 提交改动后重跑 gate 12");
      } else {
        notes.push("I1.20 报事实：" + fact + "，漏 commit 续聊 " + String(missedRounds) + " 轮（≤ " + String(MISSED_COMMIT_ROUND_LIMIT) + " 轮只报事实不判红）");
      }
    }

    let commentProblemCount = 0;
    if (ctx.commentScan !== undefined) {
      if (!Array.isArray(ctx.commentScan.files)) {
        return facilityResult(["ctx.commentScan.files 缺失或不是数组（注释零扫描文件集）"], { stage: "12" });
      }
      const report = evaluateRepoComments({ files: ctx.commentScan.files, adrDir: ctx.commentScan.adrDir });
      commentProblemCount = report.problems.length;
      if (!report.ok) {
        categories.push("注释纪律");
        problems.push("注释零核未过（0.16 绝对零口径，" + String(report.problems.length) + " 处违规，首处：" + report.problems[0].filePath + ":" + String(report.problems[0].line) + " " + report.problems[0].kind + "）；恢复动作：删除或改写为三类白名单形态（行首机器标记 / 纯类型 JSDoc / why(ADR-NNN)）后重跑 gate 12");
      }
    }

    const badTestChanges = ctx.testChanges.filter((change) => typeof change.changeId !== "string" || change.changeId.trim() === "" || change.annotated !== true);
    if (badTestChanges.length > 0) {
      categories.push("实现类");
      problems.push("测试文件改动块登记不完备（" + String(badTestChanges.length) + " 条缺 changeId 或注解，I6.1 断言改动扫描）；恢复动作：逐条补 changeId 与注解登记后重跑 gate 12");
    }

    /** @type {string[]} */
    const anchorOutside = [];
    if (ctx.mustChangeFiles !== undefined) {
      if (!Array.isArray(ctx.mustChangeFiles)) {
        return facilityResult(["ctx.mustChangeFiles 缺失或不是数组（必动文件清单）"], { stage: "12" });
      }
      const must = new Set(ctx.mustChangeFiles);
      anchorOutside.push(...ctx.changedPaths.filter((path) => !must.has(path)));
      if (anchorOutside.length > 0) {
        categories.push("实现类");
        problems.push("实际改动超出必动文件清单（anchorCheck：" + anchorOutside.join("、") + "）——R-4 路径零触碰被破坏；恢复动作：回退清单外路径的改动，或经修订登记把该路径补进必动清单后重跑 gate 12");
      }
    }

    /** @type {Array<{ caseId: string, valid: boolean, result: string }> | null} */
    let nodeCaseChecks = null;
    if (ctx.nodeCases !== undefined) {
      if (!Array.isArray(ctx.nodeCases) || ctx.nodeCases.length === 0) {
        return facilityResult(["ctx.nodeCases 在场时必须是含至少一项的数组（节点内 case 聚合输入）"], { stage: "12" });
      }
      nodeCaseChecks = [];
      for (const caseInput of ctx.nodeCases) {
        const verdict = await evaluateCaseAttemptValidity(ctx.repoDir, caseInput);
        nodeCaseChecks.push({ caseId: caseInput.caseId, valid: verdict.valid, result: caseInput.result });
        if (!verdict.valid) {
          categories.push("过期");
          problems.push("case " + caseInput.caseId + " 最新尝试已过期（codeHash / HEAD 与当前不一致）——在当前 HEAD 重跑 cli runCase（I8.3）");
        } else if (caseInput.result !== "通过") {
          categories.push("实现类");
          problems.push("case " + caseInput.caseId + " 最新有效尝试结果 = " + caseInput.result + "（节点完成要求全部通过）——恢复动作：修复实现后重跑 cli runCase");
        }
      }
    }

    const evidence = {
      stage: "12",
      nodeId: ctx.nodeId,
      head,
      checks: {
        sessionAttribution: { passed: foreignCommits.length === 0 && siblingConflicts.length === 0, foreignCommits: foreignCommits.length, siblingConflicts },
        ancestry: { passed: ancestry, attemptStartHead: ctx.attemptStartHead },
        externalCommit: { passed: tip !== undefined && tip.hash === head, tipHash: tip === undefined ? null : tip.hash },
        commitState: { clean: worktree.clean, committed, missedCommitRounds: missedRounds, judgedRed: problems.some((line) => line.includes("I1.20 判红")) },
        commentZero: ctx.commentScan === undefined ? null : { passed: commentProblemCount === 0, problemCount: commentProblemCount },
        testChangeRegistration: { passed: badTestChanges.length === 0, count: ctx.testChanges.length },
        anchorCheck: ctx.mustChangeFiles === undefined ? null : { passed: anchorOutside.length === 0, outside: anchorOutside },
        nodeCases: nodeCaseChecks === null ? null : { nodeDone: nodeCaseChecks.every((entry) => entry.valid && entry.result === "通过"), perCase: nodeCaseChecks },
      },
      notes,
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["git / 扫描设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态与扫描文件在场后重跑 gate 12"], { stage: "12", repoDir: ctx.repoDir });
  }
}

/** 阶段 12 模块契约（合同测试核对）。 */
export const STAGE_12_CONTRACT = Object.freeze({ stage: "12", api: ["judgeStage12"], missedCommitRoundLimit: MISSED_COMMIT_ROUND_LIMIT });
