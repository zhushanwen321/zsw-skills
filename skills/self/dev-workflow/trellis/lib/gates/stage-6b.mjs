// 0.16 门禁判据收回第一批：6b（概要候选清理 + 类型检查）纯判据模块。
// 判据对象（规格报告 §4.1 6b 行 / §4.5 门禁变更表 + 盘点清单 reference/gate-criteria-inventory.json 6b 条）：
// 提交链核（候选 commit 在 HEAD 祖先链上）、I3.14 相对候选 commit 的清理 diff 只含删除行、
// I3.10 候选标记扫描零命中（fixtures 按 I1.15 豁免）、注释零（0.16 三类白名单）、I3.15 类型检查绿。
// 只判不写：门禁记录 result=通过 ⇔ pass=true（落盘与退出码归 cli 接线）。

import { diffNameStatus, isAncestor } from "../git.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, addCandidateMarkerZeroCheck, addCommentZeroCheck, typecheckCheck } from "./shared.mjs";

/**
 * @typedef {Object} Stage6bContext
 * @property {string} repoDir 任务仓根目录。
 * @property {string} [candidatesCommitHash] 概要候选 commit（清理基线，I3.14 diff 起点）。
 * @property {string} [typecheckCommand] 注入的类型检查命令（缺省走语言适配层解析）。
 * @property {number} [typecheckTimeoutMs] 类型检查子进程墙钟预算（测试注入最小可行值）。
 * @property {unknown} [inputFingerprint] 输入指纹（cli 接线时随门禁记录落盘）。
 */

/**
 * gate 6b 纯判据：概要候选清理 + 类型检查。
 * @param {Stage6bContext} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage6b(ctx) {
  const j = createJudgement("6b");
  if (typeof ctx.repoDir !== "string" || ctx.repoDir.length === 0) {
    j.facility("inputs", "设施错误：ctx.repoDir 缺失，gate 6b 无法定位任务仓；恢复动作 = cli 接线传入任务仓根目录后重跑");
    return j.finish();
  }
  if (typeof ctx.candidatesCommitHash !== "string" || ctx.candidatesCommitHash.length === 0) {
    j.facility("inputs", "设施错误：ctx.candidatesCommitHash 缺失（I3.14 需要 cleanup 基线作为 diff 起点）；恢复动作 = 先完成概要候选 commit 并登记 candidatesCommitHash 后重跑 gate 6b");
    return j.finish();
  }
  const head = await gitHeadOf(ctx.repoDir);
  if (!head.ok || head.head === undefined) {
    j.facility("inputs", "设施错误：任务仓 HEAD 解析不出（" + (head.error ?? "未知") + "）；恢复动作 = 核对任务仓 git 状态（至少一次 commit）后重跑 gate 6b");
    return j.finish();
  }
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  j.facts.head = head.head;

  // 提交链核：候选 commit 必须在 HEAD 历史链上（I1.25 / I7.9 同源约束，judgeStage4b 同构逻辑）
  const anchored = ctx.candidatesCommitHash === head.head || await isAncestor(ctx.candidatesCommitHash, head.head, ctx.repoDir);
  if (!anchored) {
    j.add("commit-integrity", "候选 commit " + ctx.candidatesCommitHash + " 不在当前 HEAD 历史链上（清理基线过期）；恢复动作 = 重新完成候选清理 commit 并更新 candidatesCommitHash 后重跑 gate 6b", "红项", { kind: "候选", id: ctx.candidatesCommitHash });
  }

  // I3.14 无未标记设计改动核：相对候选 commit 的清理 diff 只允许删除行（D 或纯删 M）；出现新增行 = 判红设计类
  const diff = await diffNameStatus(ctx.candidatesCommitHash, head.head, ctx.repoDir);
  j.facts.cleanupDiff = { entryCount: diff.length, entries: diff.map((entry) => ({ path: entry.path, status: entry.status, additions: entry.additions, deletions: entry.deletions })) };
  for (const entry of diff) {
    if (entry.additions > 0) {
      j.add("cleanup-diff", "相对候选 commit 的清理 diff 含新增/修改行：" + entry.path + "（" + entry.status + " +" + String(entry.additions) + " -" + String(entry.deletions) + "），违反 I3.14 无未标记设计改动核；恢复动作 = 按 I2.9 完备清理（未选候选的声明 / import / 接线 / 骨架与标记全删除）后重新 commit 并重跑 gate 6b", "红项", { kind: "候选", id: entry.path });
    }
  }

  const files = listSourceFiles(ctx.repoDir);
  j.facts.scannedFileCount = files.length;
  await addCandidateMarkerZeroCheck(j, ctx.repoDir, files);
  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}
