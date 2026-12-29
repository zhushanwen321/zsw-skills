
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { contentHash, gitText } from "../git.mjs";
import { walkSourceFiles } from "../languages/js-ts.mjs";

/** @typedef {"红项" | "设施错误"} GateFailureClass */

/**
 * @typedef {object} GateJudgeResult
 * @property {boolean} pass
 * @property {string[]} problems
 * @property {{ failureClass: GateFailureClass | null } & Record<string, unknown>} evidence
 */

export const GATES_BATCH2_CONTRACT = Object.freeze({
  signature: "judgeStageXX(ctx) => Promise<{ pass: boolean; problems: string[]; evidence: Record<string, unknown> }>",
  failureClasses: ["红项", "设施错误"],
  modules: Object.freeze(["stage-11", "stage-12", "stage-12a", "stage-13b", "stage-14", "stage-15"]),
});

/**
 * @param {string[]} problems
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function redResult(problems, evidence = {}) {
  return { pass: false, problems, evidence: { ...evidence, failureClass: "红项" } };
}

/**
 * @param {string[]} problems
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function facilityResult(problems, evidence = {}) {
  return { pass: false, problems, evidence: { ...evidence, failureClass: "设施错误" } };
}

/**
 * @param {Record<string, unknown>} [evidence]
 * @returns {GateJudgeResult}
 */
export function passResult(evidence = {}) {
  return { pass: true, problems: [], evidence: { ...evidence, failureClass: null } };
}

/**
 * @param {string} gateId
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
 * @param {unknown} value
 * @returns {boolean}
 */
export function isHashLike(value) {
  return typeof value === "string" && /^[0-9a-f]{6,40}$/.test(value);
}

/**
 * @param {string} text
 * @returns {string}
 */
export function sha256Text(text) {
  // why(ADR-015): node-shim 只声明 update(data) 单参，utf8 是 Node 默认编码
  return createHash("sha256").update(text).digest("hex");
}

/**
 * @param {string} repoDir
 * @param {string} relPath
 * @returns {string | null}
 */
export function fileTextHash(repoDir, relPath) {
  const full = join(repoDir, relPath);
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  return sha256Text(readFileSync(full, "utf8"));
}

/**
 * @param {string} repoDir
 * @returns {string[]}
 */
export function listRepoSourceFiles(repoDir) {
  return walkSourceFiles(repoDir).map((full) => relative(repoDir, full).split(sep).join("/"));
}

/**
 * @param {string} repoDir
 * @returns {Promise<string>}
 */
export async function headOf(repoDir) {
  const head = await gitText(["rev-parse", "--verify", "HEAD"], { cwd: repoDir });
  return head.trim();
}

/**
 * @param {string} repoDir
 * @returns {Promise<{ clean: boolean, raw: string }>}
 */
export async function worktreeStatus(repoDir) {
  const raw = await gitText(["status", "--porcelain"], { cwd: repoDir });
  return { clean: raw.trim() === "", raw };
}

/**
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
