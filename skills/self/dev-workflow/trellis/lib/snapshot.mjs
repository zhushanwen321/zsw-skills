// snapshot 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').ConversationSnapshot} ConversationSnapshot */
/** @typedef {import('./types.d.ts').SessionManifestEntry} SessionManifestEntry */

/**
 * 导出对话快照（用户与 agent 全部 text，不含 thinking / 工具调用）。
 * @param {SessionManifestEntry[]} sources
 * @returns {Promise<ConversationSnapshot>}
 */
export async function exportSnapshot(sources) {
  throw notImplemented("snapshot.exportSnapshot（阶段 3）：" + sources.length);
}

/**
 * 重导出差分（I2.14：快照不可变，重导出只产出差分与选引用校验）。
 * @param {ConversationSnapshot} before
 * @param {ConversationSnapshot} after
 * @returns {Promise<{ added: number; removed: number; changed: number }>}
 */
export async function diffSnapshots(before, after) {
  throw notImplemented("snapshot.diffSnapshots（阶段 3）：v" + before.snapshotVersion + " -> v" + after.snapshotVersion);
}

/** @candidate trellis:A */
const SNAPSHOT_CONTRACT_D_A = Object.freeze({ node: "N6", stage: 3, api: ["exportSnapshot", "diffSnapshots"] });
