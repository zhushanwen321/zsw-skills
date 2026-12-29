// 0.16 门禁判据收回第二批的共享辅助（批次专用文件，不用 lib/gates/shared.mjs——该名字归并行批次）。
// 职责：①统一判定结果装配（pass / problems / evidence，failureClass 只取 红项 / 设施错误 两值）；
// ②ctx 必要输入缺失的设施错误收集；③源码文本 sha256（结构基线与断言基线的对比口径——
// 结构表示模块 structure-rep 还在并行开发，本批按任务约定直接对源码文本哈希）；
// ④git 只读事实读取（HEAD / 工作区状态）与 case 尝试有效性核（12-node-done Python 先例口径收进 JS）。

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { contentHash, gitText } from "../git.mjs";
import { walkSourceFiles } from "../languages/js-ts.mjs";

/**
 * 失败分类二值：红项 = 判据真实不满足（交付问题，按恢复动作处置）；
 * 设施错误 = 判定输入或执行环境不齐（宿主补齐后重跑，不归责交付）。
 * @typedef {"红项" | "设施错误"} GateFailureClass
 */

/**
 * 门禁判定统一结果（本批六个阶段模块共用签名 judgeStageXX(ctx) => Promise<GateJudgeResult>）。
 * @typedef {object} GateJudgeResult
 * @property {boolean} pass 判据全过 = true
 * @property {string[]} problems 红项 / 设施错误描述清单（pass = true 时为空数组），每条带恢复动作
 * @property {{ failureClass: GateFailureClass | null } & Record<string, unknown>} evidence 判定证据；失败时 failureClass 标明分类，通过时为 null
 */

/**
 * 批次契约（合同测试核对：统一签名、失败二值、模块清单）。
 */
export const GATES_BATCH2_CONTRACT = Object.freeze({
  signature: "judgeStageXX(ctx) => Promise<{ pass: boolean; problems: string[]; evidence: Record<string, unknown> }>",
  failureClasses: ["红项", "设施错误"],
  modules: Object.freeze(["stage-11", "stage-12", "stage-12a", "stage-13b", "stage-14", "stage-15"]),
});

/**
 * 红项装配：判据真实不满足，problems 逐条写现象 + 恢复动作。
 * @param {string[]} problems
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function redResult(problems, evidence = {}) {
  return { pass: false, problems, evidence: { ...evidence, failureClass: "红项" } };
}

/**
 * 设施错误装配：判定输入缺失 / 环境故障，不判红，宿主补齐后重跑。
 * @param {string[]} problems
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function facilityResult(problems, evidence = {}) {
  return { pass: false, problems, evidence: { ...evidence, failureClass: "设施错误" } };
}

/**
 * 通过装配：problems 恒为空数组，failureClass = null。
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function passResult(evidence = {}) {
  return { pass: true, problems: [], evidence: { ...evidence, failureClass: null } };
}

/**
 * ctx 必要输入缺失 / 形态不对的逐字段收集（全空 = 输入齐备）。只收集，不判定红。
 * @param {string} gateId 门禁阶段号（报错定位）
 * @param {Array<{ name: string, value: unknown, predicate?: (value: unknown) => boolean, expect: string }>} fields
 * @returns {string[]}
 */
export function collectCtxInputProblems(gateId, fields) {
  /** @type {string[]} */
  const problems = [];
  for (const field of fields) {
    const present = field.value !== undefined && field.value !== null;
    const shaped = present && (field.predicate === undefined || field.predicate(field.value));
    if (!shaped) {
      problems.push("gate " + gateId + " 的 ctx." + field.name + " 缺失或形态不对（要求：" + field.expect + "）；恢复动作：按该门禁模块头部 ctx 契约补齐输入后重跑");
    }
  }
  return problems;
}

/**
 * commit hash 形态核（6–40 位十六进制，与 lib/git.mjs 的参数防御同口径）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isHashLike(value) {
  return typeof value === "string" && /^[0-9a-f]{6,40}$/.test(value);
}

/**
 * 源码文本 sha256（结构基线 / 断言基线快照的哈希口径，替代 W5 结构表示对比）。
 * @param {string} text
 * @returns {string}
 */
export function sha256Text(text) {
  // update 单参形态：本仓 node-shim 只声明 update(data)，utf8 是 Node 默认编码（lib/markers-scanner.mjs 同款用法）
  return createHash("sha256").update(text).digest("hex");
}

/**
 * 读仓内单个文件的源码文本哈希；文件缺失或非普通文件返回 null（调用方按缺失判红，不静默跳过）。
 * @param {string} repoDir 任务仓根目录
 * @param {string} relPath 相对任务仓根的路径
 * @returns {string | null}
 */
export function fileTextHash(repoDir, relPath) {
  const full = join(repoDir, relPath);
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  return sha256Text(readFileSync(full, "utf8"));
}

/**
 * 枚举仓内 js-ts 源文件（相对任务仓根的路径；复用语言适配层的目录跳过规则：依赖目录与点开头目录）。
 * @param {string} repoDir
 * @returns {string[]}
 */
export function listRepoSourceFiles(repoDir) {
  return walkSourceFiles(repoDir).map((full) => relative(repoDir, full).split(sep).join("/"));
}

/**
 * 指定仓的当前 HEAD（rev-parse）。仓无 commit 或 git 故障时 lib/git.mjs 抛可操作错误，调用方转设施错误。
 * @param {string} repoDir
 * @returns {Promise<string>}
 */
export async function headOf(repoDir) {
  const head = await gitText(["rev-parse", "--verify", "HEAD"], { cwd: repoDir });
  return head.trim();
}

/**
 * 工作区状态事实（porcelain 原文一并返回，I1.20 报事实用）。
 * @param {string} repoDir
 * @returns {Promise<{ clean: boolean, raw: string }>}
 */
export async function worktreeStatus(repoDir) {
  const raw = await gitText(["status", "--porcelain"], { cwd: repoDir });
  return { clean: raw.trim() === "", raw };
}

/**
 * case 尝试有效性核（12-node-done Python 先例口径）：valid = codeHash = 当前内容哈希
 * ∧ headAtStart = 当前 HEAD ∧ headAtFinish = 当前 HEAD。git 故障向上抛，调用方转设施错误。
 * @param {string} repoDir
 * @param {{ codeHash: string, headAtStart: string, headAtFinish: string }} attempt
 * @returns {Promise<{ valid: boolean, currentHead: string, currentCodeHash: string }>}
 */
export async function evaluateCaseAttemptValidity(repoDir, attempt) {
  const currentHead = await headOf(repoDir);
  const currentCodeHash = await contentHash("HEAD", repoDir);
  const valid = attempt.codeHash === currentCodeHash && attempt.headAtStart === currentHead && attempt.headAtFinish === currentHead;
  return { valid, currentHead, currentCodeHash };
}
