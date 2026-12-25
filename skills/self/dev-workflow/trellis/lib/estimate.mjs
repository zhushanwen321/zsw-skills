// estimate 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */

/**
 * 用历史档案估算一个 suite 的耗时（复用 tree-plant 的静态预排）。
 * @param {TestArchive | null} archive
 * @param {string} command
 * @returns {Promise<{ estimatedMs: number; source: string }>}
 */
export async function estimateSuite(archive, command) {
  throw notImplemented("estimate.estimateSuite（阶段 2）：" + command + " / " + String(archive !== null));
}

/**
 * 解析节点的前置（层序与并发起点的输入）。
 * @param {NodeDeclaration} declaration
 * @returns {string[]}
 */
export function parsePrereqs(declaration) {
  throw notImplemented("estimate.parsePrereqs（阶段 2）：" + declaration.nodeId);
}

/** @candidate trellis:A */
const ESTIMATE_CONTRACT_D_A = Object.freeze({ node: "N5", stage: 2, api: ["estimateSuite", "parsePrereqs"] });
