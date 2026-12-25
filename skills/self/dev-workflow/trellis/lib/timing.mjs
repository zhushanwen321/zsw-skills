// timing 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/**
 * 断言硬拦截判定（D49：单条断言 CPU 超过 500ms 即拦截）。
 * @param {number} cpuMs
 * @returns {{ blocked: boolean; reason: string }}
 */
export function judgeHardLimit(cpuMs) {
  throw notImplemented("timing.judgeHardLimit（阶段 2）：" + cpuMs);
}

/**
 * 套件墙钟预算汇总（预估 vs 实测）。
 * @param {Array<{ estimatedMs: number; cpuMs: number; wallMs: number }>} samples
 * @returns {Promise<{ estimatedTotalMs: number; wallTotalMs: number; cpuTotalMs: number }>}
 */
export async function summarizeSuiteWall(samples) {
  throw notImplemented("timing.summarizeSuiteWall（阶段 2）：" + samples.length);
}

/**
 * 看门狗（后台初始化 run 或长命令超时终止）。
 * @param {number} limitMs
 * @param {() => Promise<void>} task
 * @returns {Promise<{ timedOut: boolean }>}
 */
export async function runWithWatchdog(limitMs, task) {
  throw notImplemented("timing.runWithWatchdog（阶段 2）：" + limitMs);
}

/** @candidate trellis:A */
const TIMING_CONTRACT_D_A = Object.freeze({ node: "N5", stage: 2, api: ["judgeHardLimit", "summarizeSuiteWall", "runWithWatchdog"] });
