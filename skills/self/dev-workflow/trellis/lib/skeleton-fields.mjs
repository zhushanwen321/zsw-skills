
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

/** @param {unknown} v @returns {boolean} */
function nonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

/**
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
