import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { STORAGE_ROOT_DEFAULT } from "./constants.mjs";

/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').Delivery} Delivery */

/**
 * 记录标识拼路径前的安全守卫（INJ-4 运行时拦截；schema pattern 只挡写入，载荷引用直达读路径）：
 * 禁路径分隔符 / 上级段 / 反斜杠 / 控制字符；用于裸标识（caseId / planId / snapshotRef / gateId 形态引用）。
 * @param {string} name 参数名（报错文案用）
 * @param {string} value 待校验标识
 */
export function assertSafeRefId(name, value) {
  if (typeof value !== "string" || value.length === 0 || /[\\\x00-\x1f]/.test(value) || value.includes("/") || value.includes("..") || value.trim() !== value) {
    throw new Error("用法错误（退出码 2）：" + name + " 含路径分隔符 / 上级段 / 控制字符，拒绝拼路径（INJ-4）：" + JSON.stringify(value));
  }
}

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
 * 基线产物目录（0.16：设计图 / 视图等产物落 artifacts/，规格 §2.2 views/domain-panorama 行）：
 * 落 runDir/artifacts（缺失即建，已存在不覆盖）并返回绝对路径。
 * @param {string} runDir
 * @returns {Promise<string>}
 */
export async function artifactsDir(runDir) {
  const dir = path.join(runDir, "artifacts");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 进程内已验证体缓存（RS-119 集成裁量，免同进程重复解析验证）：键 = realpath:mtimeMs:size。
 * 只服务两处只读用途——appendRecord 合并重读（CD-5 前缀比对，只读）与 cli I1.11 提示词读（只读）；
 * 写入侧由 atomicWriteJson 成功后自动登记（写入体即已验证体）；外部进程改动会改变 mtime/size → 失配回退真读 + 真验。
 * 契约约束：命中返回的是缓存对象本体，调用方不得变异性使用（比对/读取字段）；本仓两处调用均满足。
 * @type {Map<string, { mtimeMs: number, size: number, body: Record<string, unknown> }>}
 */
const VERIFIED_BODY_CACHE = new Map();
const VERIFIED_BODY_CACHE_MAX = 32;

/**
 * 读已验证体缓存：文件 (mtimeMs,size) 与登记一致才命中。
 * @param {string} file
 * @returns {Promise<Record<string, unknown> | null>} 命中返回缓存体（不得变异性使用），未命中返回 null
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

/**
 * 原子写 JSON（tmp + rename）。写后自动登记进程内已验证体缓存（同进程下一步的重读免重复解析验证）。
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
  // 写后登记已验证体缓存（写入体即验证体）：同进程下一步的合并重读 / 提示词读免重复解析验证（RS-119 性能约束）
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
    /* 缓存登记失败不影响写语义（下次读回退真读真验） */
  }
}

/**
 * 读带哈希信封的记录 JSON（INJ-1：hash 缺失 = 与不符同罪，无条件 verifyEnvelope）。
 * 供 lib/records.mjs 的全部记录读路径使用；state 视图 / active 登记 / config.json 无信封，走 readJson。
 * @param {string} file
 * @returns {Promise<unknown | null>} 文件不存在 → null；半截 / 无 hash / hash 不符 → 拒读设施错误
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
 * 登记单活跃交付（同仓第二个交付 fail-fast，SMW-8 独占创建防并发穿透）。
 * 以 open 'wx' 在最终路径独占创建后同步写入完整登记；已存在且 runDir 相同 = 幂等成功，
 * 存在且不同 = O40 fail-fast；读回半截 / 不可解析 = 设施错误（另一进程可能正在登记）。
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

/**
 * 释放单活跃交付登记（已交付 / 已放弃 时删；SMW-8 归属核对：登记 runDir 与期望 runDir 全等才删，
 * 不等 = 设施错误拒删，防误删新交付登记）。登记不在场 = 幂等成功（无可误删之物）。
 * @param {string} repoDir 登记文件按 <sha256(realpath(任务仓))>.json 键控（docs/3 §4.1），须带仓路径定位
 * @param {string} expectedRunDir 调用方期望释放的执行目录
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

/**
 * 扫描目录内序号文件的最大序号（OOB-4 修正）：basename 去掉 prefix 后须两端限定（以 ^ 开头、$ 结尾）——
 * ^\d+\.json$（快照形态）或 ^\d+-<slug>\.json$（门禁铸号形态 g-<序号>-<阶段 slug>.json），
 * 且 statSync 为普通文件；.tmp- 原子写残留（不以 .json 结尾）与 999abc.json（序号后紧跟字母）
 * 都不命中。目录不存在 = 0；其余读取失败 = 设施错误（不伪装成空目录）。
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
 * 取目录内下一个序号（门禁执行记录 / 快照 / 呈报快照共用；序号统计口径见 scanSequenceMax）。
 * @param {string} dir
 * @param {string} prefix
 * @returns {Promise<number>}
 */
export async function nextSequence(dir, prefix) {
  return scanSequenceMax(dir, prefix) + 1;
}

/**
 * 取目录内真实存在的最大序号（空目录 = 0；供「nextSequence - 1」类消费方直接取最新，不再假设序号连续无洞）。
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function latestExistingSequence(dir) {
  return scanSequenceMax(dir, "");
}

const STORE_CONTRACT = Object.freeze({ node: "N2", stage: 1, api: ["resolveRunDir", "ensureRunDir", "artifactsDir", "atomicWriteJson", "readJson", "readEnvelopeJson", "hashEnvelope", "verifyEnvelope", "activeDeliveryPath", "claimActiveDelivery", "releaseActiveDelivery", "nextSequence", "latestExistingSequence"] });
