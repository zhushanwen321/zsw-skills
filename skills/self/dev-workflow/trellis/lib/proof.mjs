// proof 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').Delivery} Delivery */
/** @typedef {import('./types.d.ts').CompletionProof} CompletionProof */

/**
 * 生成完成证明（九字段，I1.5）。
 * @param {Delivery} delivery
 * @returns {Promise<CompletionProof>}
 */
export async function buildProof(delivery) {
  throw notImplemented("proof.buildProof（阶段 4）：" + delivery.deliveryId);
}

/**
 * 完成证明 + 已交付原子转移（I1.19）。
 * @param {Delivery} delivery
 * @returns {Promise<{ proofPath: string }>}
 */
export async function finishDelivery(delivery) {
  throw notImplemented("proof.finishDelivery（阶段 4）：" + delivery.deliveryId);
}

/** @candidate trellis:A */
const PROOF_CONTRACT_D_A = Object.freeze({ node: "N7", stage: 4, api: ["buildProof", "finishDelivery"] });
