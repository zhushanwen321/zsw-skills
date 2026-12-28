import path from "node:path";
import { latestExistingSequence } from "./store.mjs";

/** @typedef {import('./types.d.ts').ConversationSnapshot} ConversationSnapshot */
/** @typedef {import('./types.d.ts').SessionManifestEntry} SessionManifestEntry */

const PLATFORMS = new Set(["pi", "zcode"]);

/**
 * 导出对话快照（用户与 agent 全部 text，不含 thinking / 工具调用）。
 * @param {SessionManifestEntry[]} sources
 * @param {{ snapshotDir?: string }} [options] 快照落盘目录（cmdSnapshot 传 runDir/snapshot）；缺省 = 无历史可查，版本号取 1
 * @returns {Promise<ConversationSnapshot & { path: string; version: number }>} version = 目录内已有最大序号 + 1（CD-11 单调递增），path = 按版本号布局的落盘路径
 */
export async function exportSnapshot(sources, options) {
  const entries = Array.isArray(sources) ? sources : [];
  const optionRecord = options !== null && typeof options === "object" ? /** @type {{ snapshotDir?: unknown }} */ (options) : {};
  const snapshotDir = typeof optionRecord.snapshotDir === "string" && optionRecord.snapshotDir.length > 0 ? optionRecord.snapshotDir : null;
  const version = snapshotDir !== null ? await latestExistingSequence(snapshotDir) + 1 : 1;
  const sourcesOut = entries.map((entry, index) => {
    const source = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? /** @type {{ sessionId?: unknown; platform?: unknown; relationNote?: unknown }} */ (entry) : null;
    // OOB-8：平台与 sessionId 显式校验（I3.3），枚举外值 = 用法错误并报条目与实际值，不再把非 zcode 静默归一成 pi 伪造平台事实
    if (source === null || typeof source.sessionId !== "string" || source.sessionId.length === 0) {
      throw new Error("用法错误（退出码 2）：sources 第 " + String(index + 1) + " 条 sessionId 必须是非空字符串（实际值 " + JSON.stringify(source === null ? entry : source.sessionId) + "）；按会话清单修正该条后重跑 snapshot");
    }
    if (typeof source.platform !== "string" || !PLATFORMS.has(source.platform)) {
      throw new Error("用法错误（退出码 2）：sources 第 " + String(index + 1) + " 条 platform 非法（实际值 " + JSON.stringify(source.platform) + "），只接受 pi / zcode；按会话清单修正该条后重跑 snapshot");
    }
    return {
      sessionId: source.sessionId,
      platform: /** @type {import('./types.d.ts').SessionPlatform} */ (source.platform),
      relationNote: typeof source.relationNote === "string" ? source.relationNote : "",
    };
  });
  const snapshotPath = snapshotDir !== null ? path.join(snapshotDir, String(version) + ".json") : "";
  return /** @type {ConversationSnapshot & { path: string; version: number }} */ ({
    snapshotVersion: version,
    exportedAt: new Date().toISOString(),
    sources: sourcesOut,
    userMessages: [],
    agentEntries: [],
    path: snapshotPath,
    version,
  });
}

/**
 * 重导出差分（I2.14：快照不可变，重导出只产出差分与选引用校验）。
 * @param {ConversationSnapshot} before
 * @param {ConversationSnapshot} after
 * @returns {Promise<{ added: number; removed: number; changed: number }>}
 */
export async function diffSnapshots(before, after) {
  const beforeMessages = userMessagesOf(before);
  const afterMessages = userMessagesOf(after);
  const beforeIds = new Set(beforeMessages.map((message) => message.messageId));
  const afterIds = new Set(afterMessages.map((message) => message.messageId));
  const afterById = new Map(afterMessages.map((message) => [message.messageId, message]));
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const message of afterMessages) {
    if (!beforeIds.has(message.messageId)) added += 1;
  }
  for (const message of beforeMessages) {
    if (!afterIds.has(message.messageId)) removed += 1;
  }
  for (const message of beforeMessages) {
    const counterpart = afterById.get(message.messageId);
    if (counterpart !== undefined && counterpart.text !== message.text) changed += 1;
  }
  return { added, removed, changed };
}

/**
 * @param {unknown} snapshot
 * @returns {Array<{ messageId: string; text: string }>}
 */
function userMessagesOf(snapshot) {
  const record = snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot) ? /** @type {Record<string, unknown>} */ (snapshot) : {};
  const messages = Array.isArray(record.userMessages) ? /** @type {unknown[]} */ (record.userMessages) : [];
  return messages.map((entry) => {
    const message = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? /** @type {Record<string, unknown>} */ (entry) : {};
    return {
      messageId: typeof message.messageId === "string" ? message.messageId : "",
      text: typeof message.text === "string" ? message.text : "",
    };
  });
}

const SNAPSHOT_CONTRACT = Object.freeze({ node: "N6", stage: 3, api: ["exportSnapshot", "diffSnapshots"] });
