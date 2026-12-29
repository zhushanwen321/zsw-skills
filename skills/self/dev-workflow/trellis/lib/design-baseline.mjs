
import { readFileSync } from "node:fs";
import { atomicWriteJson } from "./store.mjs";
import { ALGORITHM_VERSION, blobTextAtCommit, buildStructureRep, structureHash } from "./structure-rep.mjs";

/**
 * @typedef {Object} DesignBaseline
 * @property {typeof ALGORITHM_VERSION} algorithmVersion
 * @property {Record<string, string>} structureHashes
 * @property {string} createdAt
 * @property {string} sourceCommit
 * @property {string} parserVersion
 */

/**
 * @param {string} filePath
 * @param {DesignBaseline} baseline
 * @returns {Promise<void>}
 */
export async function writeDesignBaseline(filePath, baseline) {
  const normalized = validateBaselineShape(baseline, "writeDesignBaseline");
  await atomicWriteJson(filePath, normalized);
}

/**
 * @param {string} filePath
 * @returns {DesignBaseline}
 */
export function readDesignBaseline(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (cause) {
    throw new Error("设施错误（退出码 2）：结构基线文件读不到：" + filePath + "（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作：先在冻结时点重建基线（writeDesignBaseline）再比对");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error("设施错误（退出码 2）：结构基线不是合法 JSON：" + filePath + "（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作：重建基线");
  }
  return validateBaselineShape(parsed, "readDesignBaseline:" + filePath);
}

/**
 * @param {unknown} value
 * @param {string} caller
 * @returns {DesignBaseline}
 */
function validateBaselineShape(value, caller) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("用法错误：" + caller + " 的基线必须是对象（algorithmVersion / structureHashes / createdAt / sourceCommit / parserVersion）");
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  if (record.algorithmVersion !== ALGORITHM_VERSION) {
    throw new Error("设施错误（退出码 2）：结构基线算法版本不符：基线 " + JSON.stringify(record.algorithmVersion) + " ≠ 当前实现 " + ALGORITHM_VERSION + "（规范化算法已变，哈希不可比）；恢复动作：按当前算法重建结构基线后重跑");
  }
  const hashes = record.structureHashes;
  if (hashes === null || typeof hashes !== "object" || Array.isArray(hashes)) {
    throw new Error("用法错误：" + caller + " 的基线 structureHashes 必须是 文件路径 → 结构哈希 的对象映射");
  }
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (hashes));
  if (entries.length === 0) throw new Error("用法错误：" + caller + " 的基线 structureHashes 不能为空（至少含一个骨架文件哈希）");
  for (const [path, hash] of entries) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error("用法错误：" + caller + " 的基线 structureHashes[" + path + "] 不是 64 位十六进制 sha256：" + JSON.stringify(hash));
    }
  }
  const sourceCommit = record.sourceCommit;
  if (typeof sourceCommit !== "string" || sourceCommit === "" || sourceCommit.startsWith("-")) {
    throw new Error("用法错误：" + caller + " 的基线 sourceCommit 必须是冻结来源 commit 引用");
  }
  const normalized = /** @type {DesignBaseline} */ ({
    algorithmVersion: ALGORITHM_VERSION,
    structureHashes: /** @type {Record<string, string>} */ (hashes),
    createdAt: typeof record.createdAt === "string" && record.createdAt !== "" ? record.createdAt : new Date().toISOString(),
    sourceCommit,
    parserVersion: typeof record.parserVersion === "string" ? record.parserVersion : "",
  });
  return normalized;
}

/**
 * @param {string} repoDir
 * @param {string} commit
 * @param {string[]} files
 * @param {DesignBaseline} baseline
 * @param {unknown} ts
 * @returns {Promise<{ ok: boolean, algorithmVersion: string, parserVersion: string, baselineParserVersion: string, mismatches: Array<{ path: string, baselineHash: string, replayedHash: string }> }>}
 */
export async function verifyBaselineReplay(repoDir, commit, files, baseline, ts) {
  const checked = /** @type {DesignBaseline} */ (validateBaselineShape(baseline, "verifyBaselineReplay"));
  const targets = (files.length > 0 ? [...files] : Object.keys(checked.structureHashes)).map((f) => f.replaceAll("\\", "/")).sort();
  const mismatches = [];
  for (const path of targets) {
    const sourceText = blobTextAtCommit(repoDir, commit, path);
    const rep = buildStructureRep(sourceText, path, { ts });
    const replayed = structureHash(rep).hash;
    const expected = checked.structureHashes[path];
    if (expected === undefined) {
      mismatches.push({ path, baselineHash: "<absent>", replayedHash: replayed });
    } else if (expected !== replayed) {
      mismatches.push({ path, baselineHash: expected, replayedHash: replayed });
    }
  }
  const parser = /** @type {{ version?: string }} */ (ts);
  return {
    ok: mismatches.length === 0,
    algorithmVersion: ALGORITHM_VERSION,
    parserVersion: typeof parser.version === "string" ? parser.version : "",
    baselineParserVersion: checked.parserVersion,
    mismatches,
  };
}
