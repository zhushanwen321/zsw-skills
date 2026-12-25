// store 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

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
  throw notImplemented("store.resolveRunDir（阶段 1）：" + args.repoDir + " / " + args.branch + " / " + args.delivery + " / " + String(options.create) + " / " + Object.keys(env).length);
}

/**
 * 建执行目录骨架（缺失即建；已存在不覆盖）。
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function ensureRunDir(runDir) {
  throw notImplemented("store.ensureRunDir（阶段 1）：" + runDir);
}

/**
 * 原子写 JSON（tmp + rename）。
 * @param {string} file
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function atomicWriteJson(file, value) {
  throw notImplemented("store.atomicWriteJson（阶段 1）：" + file + " / " + String(value !== undefined));
}

/**
 * 读 JSON（文件不存在 → null）。
 * @param {string} file
 * @returns {Promise<unknown | null>}
 */
export async function readJson(file) {
  throw notImplemented("store.readJson（阶段 1）：" + file);
}

/**
 * 给记录加哈希信封（hash = sha256(去 hash 的 JSON)）。
 * @template T
 * @param {T} record
 * @returns {T & HashEnvelope}
 */
export function hashEnvelope(record) {
  throw notImplemented("store.hashEnvelope（阶段 1）：" + Object.keys(record ?? {}).length);
}

/**
 * 校验哈希信封。
 * @param {unknown} value
 * @returns {{ ok: boolean; problems: string[] }}
 */
export function verifyEnvelope(value) {
  throw notImplemented("store.verifyEnvelope（阶段 1）：" + String(value !== undefined));
}

/**
 * 单活跃交付登记文件的路径（active/<sha256(realpath(任务仓))>.json）。
 * @param {string} repoDir
 * @returns {string}
 */
export function activeDeliveryPath(repoDir) {
  throw notImplemented("store.activeDeliveryPath（阶段 1）：" + repoDir);
}

/**
 * 登记单活跃交付（同仓第二个交付 fail-fast）。
 * @param {string} repoDir
 * @param {{ runDir: string; branch: string; createdAt: string }} entry
 * @returns {Promise<void>}
 */
export async function claimActiveDelivery(repoDir, entry) {
  throw notImplemented("store.claimActiveDelivery（阶段 1）：" + repoDir + " / " + entry.runDir);
}

/**
 * 释放单活跃交付登记（已交付 / 已放弃 时删）。
 * @param {string} repoDir
 * @returns {Promise<void>}
 */
export async function releaseActiveDelivery(repoDir) {
  throw notImplemented("store.releaseActiveDelivery（阶段 1）：" + repoDir);
}

/**
 * 取目录内下一个序号（门禁执行记录 / 快照 / 呈报快照共用）。
 * @param {string} dir
 * @param {string} prefix
 * @returns {Promise<number>}
 */
export async function nextSequence(dir, prefix) {
  throw notImplemented("store.nextSequence（阶段 1）：" + dir + " / " + prefix);
}

/** @candidate trellis:A */
const STORE_CONTRACT_D_A = Object.freeze({ node: "N2", stage: 1, api: ["resolveRunDir", "ensureRunDir", "atomicWriteJson", "readJson", "hashEnvelope", "verifyEnvelope", "activeDeliveryPath", "claimActiveDelivery", "releaseActiveDelivery", "nextSequence"] });
