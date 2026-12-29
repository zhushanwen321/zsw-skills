/**
 * 0.16 骨架结构快照字段契约（规格 code-as-design-integration.md §3.5 / §3.7 / §4.3）。
 * 字段名常量 + 快照校验：结构基线落盘（records/design-baseline.json）、冻结哈希（frozenSkeletonHash）、
 * 候选指纹（skeletonTreeHash）的后续集成包消费方经本模块引用字段名，不写字面量。
 */

/** 骨架结构快照与指纹相关字段的唯一名字登记（§4.3：改名一次性切换，无旧义兼容） */
export const SKELETON_FIELDS = Object.freeze({
  algorithmVersion: "algorithmVersion",
  typescriptVersion: "typescriptVersion",
  tsconfigHash: "tsconfigHash",
  entries: "entries",
  entryFilePath: "filePath",
  entryNodePath: "nodePath",
  entryKind: "kind",
  entryHash: "hash",
  rootHash: "rootHash",
  skeletonTreeHash: "skeletonTreeHash",
  frozenSkeletonHash: "frozenSkeletonHash",
  candidateTreeHashes: "candidateTreeHashes",
  fileBlobs: "fileBlobs",
});

/** @param {unknown} v @returns {boolean} 非空字符串 */
function nonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

/**
 * 校验骨架结构快照（StructureRep 落盘形态，规格 §3.5 快照文件字段白名单）：
 * { algorithmVersion, typescriptVersion, tsconfigHash, entries: [{ filePath, nodePath, kind, hash }], rootHash }。
 * 只校验形状与必填在场，不算哈希、不读盘；entries 允许空数组（空清单是合法中间态）。
 * @param {unknown} snapshot
 * @returns {{ ok: boolean; problems: string[] }}
 */
export function validateSkeletonSnapshot(snapshot) {
  /** @type {string[]} */
  const problems = [];
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ok: false, problems: ["骨架结构快照应为对象，实际 " + (snapshot === null ? "null" : typeof snapshot)] };
  }
  const snap = /** @type {Record<string, unknown>} */ (snapshot);
  if (typeof snap[SKELETON_FIELDS.algorithmVersion] !== "number" || !Number.isInteger(snap[SKELETON_FIELDS.algorithmVersion]) || /** @type {number} */ (snap[SKELETON_FIELDS.algorithmVersion]) < 1) {
    problems.push(SKELETON_FIELDS.algorithmVersion + " 应为 ≥ 1 的整数");
  }
  for (const key of [SKELETON_FIELDS.typescriptVersion, SKELETON_FIELDS.tsconfigHash, SKELETON_FIELDS.rootHash]) {
    if (!nonEmptyString(snap[key])) problems.push(key + " 缺必填字段或不是非空字符串");
  }
  const entries = snap[SKELETON_FIELDS.entries];
  if (!Array.isArray(entries)) {
    problems.push(SKELETON_FIELDS.entries + " 缺必填字段或不是数组");
  } else {
    entries.forEach((entry, i) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        problems.push(SKELETON_FIELDS.entries + "[" + i + "] 应为对象");
        return;
      }
      const item = /** @type {Record<string, unknown>} */ (entry);
      for (const key of [SKELETON_FIELDS.entryFilePath, SKELETON_FIELDS.entryNodePath, SKELETON_FIELDS.entryKind, SKELETON_FIELDS.entryHash]) {
        if (!nonEmptyString(item[key])) problems.push(SKELETON_FIELDS.entries + "[" + i + "]." + key + " 缺必填字段或不是非空字符串");
      }
    });
  }
  return { ok: problems.length === 0, problems };
}

const SKELETON_FIELDS_CONTRACT = Object.freeze({ node: "N2", stage: 1, api: ["SKELETON_FIELDS", "validateSkeletonSnapshot"] });
