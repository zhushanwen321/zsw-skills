import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { STORAGE_ROOT_DEFAULT } from "./constants.mjs";

/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').Delivery} Delivery */

// why(ADR-017): 裸标识拼路径前拦截路径分隔符 / 上级段 / 控制字符
/**
 * @param {string} name
 * @param {string} value
 */
export function assertSafeRefId(name, value) {
  if (typeof value !== "string" || value.length === 0 || /[\\\x00-\x1f]/.test(value) || value.includes("/") || value.includes("..") || value.trim() !== value) {
    throw new Error("用法错误（退出码 2）：" + name + " 含路径分隔符 / 上级段 / 控制字符，拒绝拼路径（INJ-4）：" + JSON.stringify(value));
  }
}

/**
 * @param {{ repoDir: string; branch: string; delivery: string }} args
 * @param {Record<string, string | undefined>} env
 * @param {{ create: boolean }} options
 * @returns {Promise<{ runDir: string; storageRoot: string }>}
 */
export async function resolveRunDir(args, env, options) {
  const storageRoot = env.TRELLIS_HOME ? env.TRELLIS_HOME : STORAGE_ROOT_DEFAULT;
  const runDir = path.join(storageRoot, path.basename(args.repoDir), args.branch, args.delivery);
  if (options.create) fs.mkdirSync(runDir, { recursive: true });
  return { runDir, storageRoot };
}

const RUN_DIR_SKELETON_DIRS = Object.freeze([
  "records",
  "records/plans",
  "records/cases",
  "run/gates",
  "run/attempts",
  "run/timing",
  "state",
  "log",
  "snapshot",
  "presentation",
  "staged-samples",
  "views",
]);

/**
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function ensureRunDir(runDir) {
  for (const dir of RUN_DIR_SKELETON_DIRS) {
    fs.mkdirSync(path.join(runDir, dir), { recursive: true });
  }
}

/**
 * @param {string} runDir
 * @returns {Promise<string>}
 */
export async function artifactsDir(runDir) {
  const dir = path.join(runDir, "artifacts");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// why(ADR-017): 缓存键 realpath:mtimeMs:size，只服务只读用途
/** @type {Map<string, { mtimeMs: number, size: number, body: Record<string, unknown> }>} */
const VERIFIED_BODY_CACHE = new Map();
const VERIFIED_BODY_CACHE_MAX = 32;

/**
 * @param {string} file
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function peekVerifiedBody(file) {
  try {
    const stat = fs.statSync(file);
    const key = path.resolve(file) + ":" + String(stat.mtimeMs) + ":" + String(stat.size);
    const hit = VERIFIED_BODY_CACHE.get(key);
    return hit !== undefined ? hit.body : null;
  } catch {
    return null;
  }
}

// why(ADR-017): tmp + rename 原子写；写后自动登记已验证体缓存
/**
 * @param {string} file
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1), "utf8");
    fs.renameSync(tmp, file);
  } catch (cause) {
    fs.rmSync(tmp, { force: true });
    throw new Error("原子写失败（设施错误）：" + file + "：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  try {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const stat = fs.statSync(file);
      const key = path.resolve(file) + ":" + String(stat.mtimeMs) + ":" + String(stat.size);
      if (VERIFIED_BODY_CACHE.size >= VERIFIED_BODY_CACHE_MAX) {
        const oldest = VERIFIED_BODY_CACHE.keys().next().value;
        if (oldest !== undefined) VERIFIED_BODY_CACHE.delete(oldest);
      }
      VERIFIED_BODY_CACHE.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, body: /** @type {Record<string, unknown>} */ (value) });
    }
  } catch {
    // why(ADR-017): 缓存登记失败不影响写语义，读回退真读真验
  }
}

/**
 * @param {string} file
 * @returns {Promise<unknown | null>}
 */
export async function readEnvelopeJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ENOENT") return null;
    throw cause;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("记录不是合法 JSON（半截或手改，拒读）：" + file);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("哈希信封不符（手改记录，拒读）：" + file + "；缺 hash 字段（整文件记录必须带信封，缺 hash = 与不符同罪）");
  }
  const verdict = verifyEnvelope(parsed);
  if (!verdict.ok) {
    throw new Error("哈希信封不符（手改记录，拒读）：" + file + "；" + verdict.problems.join("；"));
  }
  return parsed;
}

/**
 * @param {string} file
 * @returns {Promise<unknown | null>}
 */
export async function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ENOENT") return null;
    throw cause;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("记录不是合法 JSON（半截或手改，拒读）：" + file);
  }
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "hash" in parsed) {
    const verdict = verifyEnvelope(parsed);
    if (!verdict.ok) {
      throw new Error("哈希信封不符（手改记录，拒读）：" + file + "；" + verdict.problems.join("；"));
    }
  }
  return parsed;
}

/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  const record = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(record).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

/** @param {string} text @returns {string} */
function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * @template T
 * @param {T} record
 * @returns {T & HashEnvelope}
 */
export function hashEnvelope(record) {
  const body = { .../** @type {Record<string, unknown>} */ (record) };
  delete body.hash;
  return /** @type {T & HashEnvelope} */ ({ ...body, hash: sha256Hex(canonicalJson(body)) });
}

/**
 * @param {unknown} value
 * @returns {{ ok: boolean; problems: string[] }}
 */
export function verifyEnvelope(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problems: ["记录不是对象，无哈希信封"] };
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  const problems = [];
  const hash = record.hash;
  if (typeof hash !== "string" || hash.length === 0) {
    problems.push("缺 hash 字段");
  } else {
    const body = { ...record };
    delete body.hash;
    const expected = sha256Hex(canonicalJson(body));
    if (expected !== hash) problems.push("hash 不符：期望 " + expected + " 实际 " + hash);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * @param {string} repoDir
 * @returns {string}
 */
export function activeDeliveryPath(repoDir) {
  const storageRoot = process.env.TRELLIS_HOME ? process.env.TRELLIS_HOME : STORAGE_ROOT_DEFAULT;
  const repoKey = sha256Hex(fs.realpathSync(repoDir));
  return path.join(storageRoot, "active", repoKey + ".json");
}

// why(ADR-017): 单活跃交付以 open 'wx' 独占创建，同 runDir 幂等成功
/**
 * @param {string} repoDir
 * @param {{ runDir: string; branch: string; createdAt: string }} entry
 * @returns {Promise<void>}
 */
export async function claimActiveDelivery(repoDir, entry) {
  const file = activeDeliveryPath(repoDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(file, "wx");
  } catch (cause) {
    if (!(cause instanceof Error) || /** @type {{code?: string}} */ (cause).code !== "EEXIST") {
      throw new Error("设施错误（退出码 2）：单活跃交付登记写入失败：" + file + "：" + (cause instanceof Error ? cause.message : String(cause)));
    }
    let existing;
    try {
      existing = await readJson(file);
    } catch {
      throw new Error("设施错误（退出码 2）：单活跃交付登记半截或不可解析（并发登记窗口或手改）：" + file + "；恢复动作 = 确认无进行中交付后删除该登记文件重试");
    }
    if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
      const registered = /** @type {{ runDir?: unknown }} */ (existing);
      if (registered.runDir === entry.runDir) return;
      throw new Error("同仓第二个交付（fail-fast，O40）：" + repoDir + " 已登记 runDir=" + String(registered.runDir) + "，新交付 runDir=" + entry.runDir + "；恢复动作 = 先归档或放弃旧交付（finish / 放弃路径会释放其登记）后重试");
    }
    throw new Error("设施错误（退出码 2）：单活跃交付登记半截或不可解析（并发登记窗口或手改）：" + file + "；恢复动作 = 确认无进行中交付后删除该登记文件重试");
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ repoDir, runDir: entry.runDir, branch: entry.branch, createdAt: entry.createdAt }, null, 1), "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// why(ADR-017): 释放按 runDir 全等核对才删，防误删新交付登记
/**
 * @param {string} repoDir
 * @param {string} expectedRunDir
 * @returns {Promise<void>}
 */
export async function releaseActiveDelivery(repoDir, expectedRunDir) {
  const file = activeDeliveryPath(repoDir);
  const existing = await readJson(file);
  if (existing === null) return;
  if (typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("设施错误（退出码 2）：单活跃交付登记不是对象，拒释放：" + file);
  }
  const registeredRunDir = /** @type {{ runDir?: unknown }} */ (existing).runDir;
  if (registeredRunDir !== expectedRunDir) {
    throw new Error("设施错误（退出码 2）：active 登记归属不符，拒释放（防误删新交付登记，SMW-8）：登记 runDir=" + String(registeredRunDir) + "，期望 runDir=" + expectedRunDir + "；恢复动作 = 用登记里的 runDir 对应交付收尾，或经用户裁决后处理旧登记");
  }
  fs.rmSync(file, { force: true });
}

// why(ADR-017): 取最大序号时 basename 两端限定，防相似文件混入
/**
 * @param {string} dir
 * @param {string} prefix
 * @returns {number}
 */
function scanSequenceMax(dir, prefix) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (cause) {
    if (cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ENOENT") return 0;
    throw new Error("设施错误：读取序号目录失败：" + dir + "：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  let max = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const matched = rest.match(/^(\d+)(?:\.json|-.+\.json)$/);
    if (!matched) continue;
    let isRegularFile = false;
    try {
      isRegularFile = fs.statSync(path.join(dir, name)).isFile();
    } catch {
      isRegularFile = false;
    }
    if (!isRegularFile) continue;
    const seq = Number.parseInt(matched[1], 10);
    if (seq > max) max = seq;
  }
  return max;
}

/**
 * @param {string} dir
 * @param {string} prefix
 * @returns {Promise<number>}
 */
export async function nextSequence(dir, prefix) {
  return scanSequenceMax(dir, prefix) + 1;
}

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function latestExistingSequence(dir) {
  return scanSequenceMax(dir, "");
}

const STORE_CONTRACT = Object.freeze({ node: "N2", stage: 1, api: ["resolveRunDir", "ensureRunDir", "artifactsDir", "atomicWriteJson", "readJson", "readEnvelopeJson", "hashEnvelope", "verifyEnvelope", "activeDeliveryPath", "claimActiveDelivery", "releaseActiveDelivery", "nextSequence", "latestExistingSequence"] });
