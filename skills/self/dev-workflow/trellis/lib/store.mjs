import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { STORAGE_ROOT_DEFAULT } from "./constants.mjs";

/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').Delivery} Delivery */

/**
 * 推导执行目录（存储根 / 任务仓名 / 分支名 / 交付名；L3）。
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
 * 建执行目录骨架（缺失即建；已存在不覆盖）。
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function ensureRunDir(runDir) {
  for (const dir of RUN_DIR_SKELETON_DIRS) {
    fs.mkdirSync(path.join(runDir, dir), { recursive: true });
  }
}

/**
 * 原子写 JSON（tmp + rename）。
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
}

/**
 * 读 JSON（文件不存在 → null）。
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
 * 给记录加哈希信封（hash = sha256(去 hash 的 JSON)）。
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
 * 校验哈希信封。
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
 * 单活跃交付登记文件的路径（active/<sha256(realpath(任务仓))>.json）。
 * @param {string} repoDir
 * @returns {string}
 */
export function activeDeliveryPath(repoDir) {
  const storageRoot = process.env.TRELLIS_HOME ? process.env.TRELLIS_HOME : STORAGE_ROOT_DEFAULT;
  const repoKey = sha256Hex(fs.realpathSync(repoDir));
  return path.join(storageRoot, "active", repoKey + ".json");
}

/**
 * 登记单活跃交付（同仓第二个交付 fail-fast）。
 * @param {string} repoDir
 * @param {{ runDir: string; branch: string; createdAt: string }} entry
 * @returns {Promise<void>}
 */
export async function claimActiveDelivery(repoDir, entry) {
  const file = activeDeliveryPath(repoDir);
  const existing = await readJson(file);
  if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
    const registered = /** @type {{ runDir?: unknown }} */ (existing);
    if (registered.runDir === entry.runDir) return;
    throw new Error("同仓第二个交付（fail-fast，O40）：" + repoDir + " 已登记 runDir=" + String(registered.runDir) + "，新交付 runDir=" + entry.runDir);
  }
  await atomicWriteJson(file, { repoDir, runDir: entry.runDir, branch: entry.branch, createdAt: entry.createdAt });
}

/**
 * 释放单活跃交付登记（已交付 / 已放弃 时删）。
 * @param {string} repoDir
 * @returns {Promise<void>}
 */
export async function releaseActiveDelivery(repoDir) {
  fs.rmSync(activeDeliveryPath(repoDir), { force: true });
}

/**
 * 取目录内下一个序号（门禁执行记录 / 快照 / 呈报快照共用）。
 * @param {string} dir
 * @param {string} prefix
 * @returns {Promise<number>}
 */
export async function nextSequence(dir, prefix) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 1;
  }
  let max = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const matched = name.slice(prefix.length).match(/^(\d+)/);
    if (matched) max = Math.max(max, Number.parseInt(matched[1], 10));
  }
  return max + 1;
}

const STORE_CONTRACT = Object.freeze({ node: "N2", stage: 1, api: ["resolveRunDir", "ensureRunDir", "atomicWriteJson", "readJson", "hashEnvelope", "verifyEnvelope", "activeDeliveryPath", "claimActiveDelivery", "releaseActiveDelivery", "nextSequence"] });
