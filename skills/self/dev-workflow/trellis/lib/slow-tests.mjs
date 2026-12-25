// slow-tests 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

/** 慢测试阈值（毫秒）；从 tree-plant 复用的同一取值 */
export const DEFAULT_SLOW_THRESHOLD_MS = 200;

/**
 * 慢测试豁免核对（有正当理由才放过）。
 * @param {Array<{ caseId: string; cpuMs: number; reason?: string }>} samples
 * @returns {Promise<{ slow: string[]; exempted: string[] }>}
 */
export async function reviewExemptions(samples) {
  throw notImplemented("slow-tests.reviewExemptions（阶段 2）：" + samples.length);
}

/** @candidate trellis:A */
const SLOW_TESTS_CONTRACT_D_A = Object.freeze({ node: "N5", stage: 2, api: ["reviewExemptions"] });
