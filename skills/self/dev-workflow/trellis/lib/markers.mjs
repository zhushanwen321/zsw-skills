// markers 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').CandidateCode} CandidateCode */
/** @typedef {import('./types.d.ts').CandidateMarker} CandidateMarker */

/**
 * 识别候选标记节点（I1.14 / I3.14：标记形态 + candidateId 或候选集[]）。
 * @param {string} sourceText
 * @param {string} file
 * @returns {Promise<CandidateCode[]>}
 */
export async function scanCandidateMarkers(sourceText, file) {
  throw notImplemented("markers.scanCandidateMarkers（阶段 2）：" + file + " / " + sourceText.length);
}

/**
 * 识别 caseId 标记（永久 caseId 与骨架链接）。
 * @param {string} sourceText
 * @param {string} file
 * @returns {Promise<Array<{ caseId: string; file: string; line: number }>>}
 */
export async function scanCaseIdMarkers(sourceText, file) {
  throw notImplemented("markers.scanCaseIdMarkers（阶段 2）：" + file + " / " + sourceText.length);
}

/**
 * 取解释性注释集（注释基线，I1.4；去掉非解释性注释）。
 * @param {string} sourceText
 * @returns {Promise<string[]>}
 */
export async function collectInterpreterComments(sourceText) {
  throw notImplemented("markers.collectInterpreterComments（阶段 2）：" + sourceText.length);
}

/** @candidate trellis:A */
const MARKERS_CONTRACT_D_A = Object.freeze({ node: "N3", stage: 2, api: ["scanCandidateMarkers", "scanCaseIdMarkers", "collectInterpreterComments"] });
