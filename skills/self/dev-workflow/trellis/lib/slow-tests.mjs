/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/** 慢测试阈值（毫秒）；从 tree-plant 复用的同一取值 */
export const DEFAULT_SLOW_THRESHOLD_MS = 200;

/**
 * 慢测试豁免核对（有正当理由才放过）。
 * @param {Array<{ caseId: string; cpuMs: number; reason?: string }>} samples
 * @returns {Promise<{ slow: string[]; exempted: string[] }>}
 */
export async function reviewExemptions(samples) {
  /** @type {string[]} */
  const slow = [];
  /** @type {string[]} */
  const exempted = [];
  for (const sample of samples) {
    if (!(sample.cpuMs > DEFAULT_SLOW_THRESHOLD_MS)) continue;
    if (typeof sample.reason === "string" && sample.reason.trim().length > 0) {
      exempted.push(sample.caseId);
    } else {
      slow.push(sample.caseId);
    }
  }
  return { slow, exempted };
}

// api 如实列出模块全部导出（15b B2）：DEFAULT_SLOW_THRESHOLD_MS 是导出常量，漏列 = 契约清单与导出清单不符
const SLOW_TESTS_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["reviewExemptions", "DEFAULT_SLOW_THRESHOLD_MS"] });
