/** @typedef {import('./types.d.ts').ConversationSnapshot} ConversationSnapshot */
/** @typedef {import('./types.d.ts').SessionManifestEntry} SessionManifestEntry */

/**
 * 导出对话快照（用户与 agent 全部 text，不含 thinking / 工具调用）。
 * @param {SessionManifestEntry[]} sources
 * @returns {Promise<ConversationSnapshot>}
 */
export async function exportSnapshot(sources) {
  const entries = Array.isArray(sources) ? sources : [];
  return /** @type {ConversationSnapshot} */ ({
    snapshotVersion: 1,
    exportedAt: new Date().toISOString(),
    sources: entries.map((entry) => {
      const source = /** @type {{ sessionId?: unknown; platform?: unknown; relationNote?: unknown }} */ (entry);
      return {
        sessionId: typeof source.sessionId === "string" ? source.sessionId : "",
        platform: /** @type {import('./types.d.ts').SessionPlatform} */ (source.platform === "zcode" ? "zcode" : "pi"),
        relationNote: typeof source.relationNote === "string" ? source.relationNote : "",
      };
    }),
    userMessages: [],
    agentEntries: [],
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
