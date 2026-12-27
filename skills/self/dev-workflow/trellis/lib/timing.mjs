// 耗时判定：断言硬拦截（D49）、套件墙钟汇总、看门狗（docs/3 §3.4「耗时预算自检」与 15a 硬拦截）。
import { HARD_BLOCK_MS } from "./constants.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/**
 * 断言硬拦截判定（D49：单条断言 CPU 超过 500ms 即拦截）。
 * @param {number} cpuMs
 * @returns {{ blocked: boolean; reason: string }}
 */
export function judgeHardLimit(cpuMs) {
  const blocked = cpuMs > HARD_BLOCK_MS;
  const reason = blocked
    ? "单条断言 CPU " + String(cpuMs) + "ms 超过硬拦截阈值 " + String(HARD_BLOCK_MS) + "ms（D49）——恢复动作 = 给该断言登记正当理由（7g 耗时协商豁免）或拆细断言后重跑"
    : "CPU " + String(cpuMs) + "ms 未超硬拦截阈值 " + String(HARD_BLOCK_MS) + "ms（D49），不拦截";
  return { blocked, reason };
}

/**
 * 套件墙钟预算汇总（预估 vs 实测）。
 * @param {Array<{ estimatedMs: number; cpuMs: number; wallMs: number }>} samples
 * @returns {Promise<{ estimatedTotalMs: number; wallTotalMs: number; cpuTotalMs: number }>}
 */
export async function summarizeSuiteWall(samples) {
  let estimatedTotalMs = 0;
  let wallTotalMs = 0;
  let cpuTotalMs = 0;
  for (const sample of samples) {
    estimatedTotalMs += sample.estimatedMs;
    wallTotalMs += sample.wallMs;
    cpuTotalMs += sample.cpuMs;
  }
  return { estimatedTotalMs, wallTotalMs, cpuTotalMs };
}

/**
 * 看门狗（后台初始化 run 或长命令超时终止）。
 * @param {number} limitMs
 * @param {() => Promise<void>} task
 * @returns {Promise<{ timedOut: boolean }>}
 */
export async function runWithWatchdog(limitMs, task) {
  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((/** @type {(value: void) => void} */ resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, limitMs);
  });
  try {
    await Promise.race([task(), timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return { timedOut };
}

const TIMING_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["judgeHardLimit", "summarizeSuiteWall", "runWithWatchdog"] });
