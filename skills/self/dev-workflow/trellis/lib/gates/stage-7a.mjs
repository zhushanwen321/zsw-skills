
import { isAncestor } from "../git.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, runCommandLimited, addCommentZeroCheck, typecheckCheck } from "./shared.mjs";

/**
 * @typedef {Object} Stage7aContext
 * @property {string} repoDir
 * @property {string} [candidatesCommitHash]
 * @property {string} [typecheckCommand]
 * @property {number} [typecheckTimeoutMs]
 * @property {unknown} [inputFingerprint]
 */

/**
 * @param {Stage7aContext} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage7a(ctx) {
  const j = createJudgement("7a");
  if (typeof ctx.repoDir !== "string" || ctx.repoDir.length === 0) {
    j.facility("inputs", "设施错误：ctx.repoDir 缺失，gate 7a 无法定位任务仓；恢复动作 = cli 接线传入任务仓根目录后重跑");
    return j.finish();
  }
  if (typeof ctx.candidatesCommitHash !== "string" || ctx.candidatesCommitHash.length === 0) {
    j.facility("inputs", "设施错误：design 聚合的 candidatesCommitHash 缺失；恢复动作 = 先 commit 全部详细候选代码并在 design 聚合登记 candidatesCommitHash 后重跑 gate 7a");
    return j.finish();
  }
  const head = await gitHeadOf(ctx.repoDir);
  if (!head.ok || head.head === undefined) {
    j.facility("inputs", "设施错误：任务仓 HEAD 解析不出（" + (head.error ?? "未知") + "）；恢复动作 = 核对任务仓 git 状态（至少一次 commit）后重跑 gate 7a");
    return j.finish();
  }
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  j.facts.head = head.head;

  const anchored = ctx.candidatesCommitHash === head.head || await isAncestor(ctx.candidatesCommitHash, head.head, ctx.repoDir);
  if (!anchored) {
    j.add("commit-integrity", "候选 commit " + ctx.candidatesCommitHash + " 不在当前 HEAD 历史链上；恢复动作 = 每层补全后重新 commit 候选并更新 design.candidatesCommitHash（I7.9），再重跑 gate 7a", "红项", { kind: "候选", id: ctx.candidatesCommitHash });
  }

  const status = await runCommandLimited({ command: "git status --porcelain", cwd: ctx.repoDir, timeoutMs: 30_000 });
  if (status.facilityError) {
    j.facility("worktree-clean", "设施错误：git status 执行失败（" + status.message + "）；恢复动作 = 核对任务仓 git 可用后重跑 gate 7a");
  } else {
    const dirtyLines = status.stdout.split("\n").filter((line) => line.trim() !== "");
    j.facts["worktree-clean"] = { dirtyCount: dirtyLines.length, dirtyEntries: dirtyLines };
    for (const line of dirtyLines) {
      j.add("worktree-clean", "提交点工作区有未提交改动：" + line + "（候选 commit 后再改骨架代码必须重新 commit，I7.9）；恢复动作 = commit 该改动并更新 design.candidatesCommitHash 后重跑 gate 7a", "红项", { kind: "候选", id: line.slice(3).trim() || line });
    }
  }

  const files = listSourceFiles(ctx.repoDir);
  j.facts.scannedFileCount = files.length;
  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}
