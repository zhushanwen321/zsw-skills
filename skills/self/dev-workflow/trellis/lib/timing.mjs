import { HARD_BLOCK_MS } from "./constants.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/**
 * @param {number} cpuMs
 * @returns {{ blocked: boolean; reason: string }}
 */
export function judgeHardLimit(cpuMs) {
  if (!Number.isFinite(cpuMs) || cpuMs < 0) {
    throw new Error("参数错误：cpuMs 必须为有限非负数（毫秒），收到 " + String(cpuMs) + "——上游多半把计量缺失（cpuRawMs = null）当 0 传入或未做数值校验；先核对样本计量再进硬拦截判定");
  }
  const blocked = cpuMs > HARD_BLOCK_MS;
  const reason = blocked
    ? "单条断言 CPU " + String(cpuMs) + "ms 超过硬拦截阈值 " + String(HARD_BLOCK_MS) + "ms（D49）——恢复动作 = 给该断言登记正当理由（7g 耗时协商豁免）或拆细断言后重跑"
    : "CPU " + String(cpuMs) + "ms 未超硬拦截阈值 " + String(HARD_BLOCK_MS) + "ms（D49），不拦截";
  return { blocked, reason };
}

/**
 * @param {Array<{ estimatedMs: number; cpuMs: number; wallMs: number }>} samples
 * @returns {Promise<{ estimatedTotalMs: number; wallTotalMs: number; cpuTotalMs: number }>}
 */
export async function summarizeSuiteWall(samples) {
  let estimatedTotalMs = 0;
  let wallTotalMs = 0;
  let cpuTotalMs = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (!Number.isFinite(sample.estimatedMs) || sample.estimatedMs < 0) throw suiteSampleError(index, "estimatedMs", sample.estimatedMs);
    if (!Number.isFinite(sample.wallMs) || sample.wallMs < 0) throw suiteSampleError(index, "wallMs", sample.wallMs);
    if (!Number.isFinite(sample.cpuMs) || sample.cpuMs < 0) throw suiteSampleError(index, "cpuMs", sample.cpuMs);
    estimatedTotalMs += sample.estimatedMs;
    wallTotalMs += sample.wallMs;
    cpuTotalMs += sample.cpuMs;
  }
  return { estimatedTotalMs, wallTotalMs, cpuTotalMs };
}

/**
 * @param {number} index
 * @param {string} field
 * @param {number} value
 * @returns {Error}
 */
function suiteSampleError(index, field, value) {
  return new Error("参数错误：samples[" + index + "]." + field + " 必须为有限非负数（毫秒），收到 " + String(value) + "——修正该样本后再汇总，不让 NaN 进求和");
}

const TIMER_MAX_MS = 2147483647;

/**
 * @param {unknown} value
 * @returns {Error}
 */
function watchdogLimitError(value) {
  return new Error("参数错误：limitMs 必须为有限正数且 ≤ " + TIMER_MAX_MS + "（毫秒），收到 " + String(value) + "——NaN / 负数 / Infinity 会被 setTimeout 当 1ms 立即超时");
}

// why(ADR-013): 看门狗只返回超时标记，不终止 task；提前取消走 options.signal
/**
 * @param {number} limitMs
 * @param {() => Promise<void>} task
 * @param {{ signal?: { readonly aborted: boolean; addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void }; onError?: (err: unknown) => void }} [options]
 * @returns {Promise<{ timedOut: boolean; aborted: boolean }>}
 */
export async function runWithWatchdog(limitMs, task, options = {}) {
  if (typeof limitMs !== "number" || !Number.isFinite(limitMs) || limitMs <= 0 || limitMs > TIMER_MAX_MS) {
    throw watchdogLimitError(limitMs);
  }
  const signal = options.signal ?? null;
  const onError = typeof options.onError === "function" ? options.onError : null;
  let timer = null;
  let timedOut = false;
  let aborted = false;
  const timeoutPromise = new Promise((/** @type {(value: void) => void} */ resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(); }, limitMs);
  });
  const abortPromise = signal === null ? null : new Promise((/** @type {(value: void) => void} */ resolve) => {
    if (signal.aborted) { timedOut = true; aborted = true; resolve(); return; }
    signal.addEventListener("abort", () => { timedOut = true; aborted = true; resolve(); }, { once: true });
  });
  // why(ADR-013): 同步抛也转成 rejection，不吃掉 race 语义
  const taskPromise = (async () => task())();
  try {
    await (abortPromise === null ? Promise.race([taskPromise, timeoutPromise]) : Promise.race([taskPromise, timeoutPromise, abortPromise]));
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (timedOut || aborted) {
    taskPromise.catch((/** @type {unknown} */ err) => {
      if (onError !== null) onError(err);
    });
  }
  return { timedOut, aborted };
}

const TIMING_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["judgeHardLimit", "summarizeSuiteWall", "runWithWatchdog"] });
