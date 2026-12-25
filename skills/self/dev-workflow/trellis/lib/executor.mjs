// executor 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/**
 * 跑一个 case 命令（进程组 + CPU / 墙钟采集）。
 * @param {string} command
 * @param {{ cwd: string; timeoutMs: number }} options
 * @returns {Promise<{ exitCode: number | null; cpuMs: number; wallMs: number; stdout: string; stderr: string }>}
 */
export async function runCaseProcess(command, options) {
  throw notImplemented("executor.runCaseProcess（阶段 2）：" + command + " @ " + options.cwd + " / " + options.timeoutMs);
}

/**
 * 层内并发池（并发度 = constants.CONCURRENCY）。
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
export async function runWithConcurrency(tasks, limit) {
  throw notImplemented("executor.runWithConcurrency（阶段 2）：" + tasks.length + " tasks / " + limit);
}

/**
 * 资源键互斥判定（I5.6：同层内资源键集合相交不得并发）。
 * @param {string[]} left
 * @param {string[]} right
 * @returns {boolean}
 */
export function resourceKeysConflict(left, right) {
  throw notImplemented("executor.resourceKeysConflict（阶段 2）：" + left.length + " / " + right.length);
}

/**
 * 子进程输出 EOF 宽限时间（毫秒；从 tree-plant 复用的同一取值）。
 * @returns {number}
 */
export function resolveEofGraceMs() {
  throw notImplemented("executor.resolveEofGraceMs（阶段 2）");
}

/** @candidate trellis:A */
const EXECUTOR_CONTRACT_D_A = Object.freeze({ node: "N5", stage: 2, api: ["runCaseProcess", "runWithConcurrency", "resourceKeysConflict", "resolveEofGraceMs"] });
