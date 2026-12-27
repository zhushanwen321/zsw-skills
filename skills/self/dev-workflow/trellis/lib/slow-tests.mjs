// 慢测试扫描（复用 tree-plant 形态，键名按本包）：超阈值的样本列 slow，带正当理由的进豁免。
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

const SLOW_TESTS_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["reviewExemptions"] });
