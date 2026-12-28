import { HARD_BLOCK_MS } from "./constants.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/**
 * 断言硬拦截判定（D49：单条断言 CPU 超过 500ms 即拦截）。
 * 为什么入口拒 NaN / 负数：NaN 与任何比较都为 false，静默判不拦截 = 硬拦截形同虚设（OOB-2）。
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
 * 套件墙钟预算汇总（预估 vs 实测）。
 * 逐项校验后才累加：缺字段 / NaN 混进求和会把整套汇总污染成 NaN（JSON 落盘变 null，OOB-2）。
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

// Node setTimeout 的 32 位上限（OOB-3）：超出被 Node 静默折成 1ms，立即超时
const TIMER_MAX_MS = 2147483647;

/**
 * @param {unknown} value
 * @returns {Error}
 */
function watchdogLimitError(value) {
  return new Error("参数错误：limitMs 必须为有限正数且 ≤ " + TIMER_MAX_MS + "（毫秒），收到 " + String(value) + "——NaN / 负数 / Infinity 会被 setTimeout 当 1ms 立即超时");
}

/**
 * 看门狗（后台初始化 run 或长命令的限时标记）。
 * 为什么不终止 task：task 是任意异步函数，JS 无法强杀——到点只返回标记；要提前取消须经
 * options.signal（由 task 自行监听收尾）。超时 / 中止后 task 的 rejection 不静默吞：有
 * options.onError 就显式透出；没有也要挂 catch 防进程级 unhandledRejection——此刻结果已
 * 无人可交付，吞的是无人接的通知，错误本身仍经 onError 通道出去。
 * @param {number} limitMs 有限正数且 ≤ 2147483647（毫秒），非法 = 参数错误
 * @param {() => Promise<void>} task
 * @param {{ signal?: { readonly aborted: boolean; addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void }; onError?: (err: unknown) => void }} [options]
 * @returns {Promise<{ timedOut: boolean; aborted: boolean }>}
 *   timedOut = 看门狗到期或 signal 中止（先到者）；aborted = 本次返回因 signal 中止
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
  // 包一层：task() 第一个 await 前同步 throw 也要变 rejection，不吃掉 race 语义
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
