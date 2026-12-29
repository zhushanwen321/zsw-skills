/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

export const DEFAULT_SLOW_THRESHOLD_MS = 200;

/**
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

const SLOW_TESTS_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["reviewExemptions", "DEFAULT_SLOW_THRESHOLD_MS"] });
