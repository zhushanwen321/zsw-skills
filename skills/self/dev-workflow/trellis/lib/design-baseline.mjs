// 结构基线快照读写与重放验证（0.16「代码即设计」W5，规格 code-as-design-integration.md §3.5 冻结与比较 / §3.7 / 0.5 B P1-06）。
// 基线落执行目录 records/design-baseline.json（机器记录，非设计文档）：algorithmVersion + 结构哈希映射 +
// 创建时间 + 来源 commit + 冻结时解析器版本。解析器 / 算法升级时 verifyBaselineReplay 用冻结提交的旧源码
// 字节重算一遍本算法，结果与存盘哈希相等 = 新解析器对旧结构结果兼容，可继续比对当前代码；
// 不等 = 设施错误，要求用冻结时的解析器版本重算（不让解析器升级制造假偏离）。

import { readFileSync } from "node:fs";
import { atomicWriteJson } from "./store.mjs";
import { ALGORITHM_VERSION, blobTextAtCommit, buildStructureRep, structureHash } from "./structure-rep.mjs";

/**
 * 基线快照（落盘形态；structureHashes 的值是 structureHash(...).hash）。
 * @typedef {Object} DesignBaseline
 * @property {typeof ALGORITHM_VERSION} algorithmVersion 算法版本绑定（变化 = 旧基线拒读，要求重建）
 * @property {Record<string, string>} structureHashes 文件路径 → 结构哈希
 * @property {string} createdAt ISO 8601 创建时间
 * @property {string} sourceCommit 冻结来源 commit（重放验证读该提交的源码字节）
 * @property {string} parserVersion 冻结时解析器版本
 */

/**
 * 写基线快照（原子写，落 RUN 目录下指定路径）。算法版本不符当前实现 = 用法错误（防止版本漂移静默落盘）。
 * @param {string} filePath 执行目录内路径（如 <runDir>/records/design-baseline.json）
 * @param {DesignBaseline} baseline
 * @returns {Promise<void>}
 */
export async function writeDesignBaseline(filePath, baseline) {
  const normalized = validateBaselineShape(baseline, "writeDesignBaseline");
  await atomicWriteJson(filePath, normalized);
}

/**
 * 读基线快照。算法版本不符当前实现 = 设施错误拒读（规范化算法已变，哈希域不同，无兼容层；
 * 恢复动作 = 按当前算法重建基线）。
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
 * 形态校验与归一（createdAt 缺省补当前时间；字段缺失 / 版本不符报可操作错误）。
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
 * 基线重放验证（P1-06）：把本算法作用于来源 commit 读出的冻结源码字节重算，与存盘哈希逐文件核对。
 * 全部相等 = 冻结结构可复现（解析器升级兼容）。结果带 mismatches 逐文件定位，不做静默布尔。
 * @param {string} repoDir 任务仓根目录
 * @param {string} commit 冻结来源 commit（重放读该提交源码；传基线 sourceCommit 之外的引用 = 在验其它提交）
 * @param {string[]} files 要重放的骨架文件相对路径集合（缺省 = 基线全部文件）
 * @param {DesignBaseline} baseline 基线快照
 * @param {unknown} ts typescript 模块对象（当前解析器）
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
