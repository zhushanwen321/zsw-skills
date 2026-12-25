// records 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').Ident} Ident */
/** @typedef {import('./types.d.ts').RecordKind} RecordKind */
/** @typedef {import('./types.d.ts').GateRecord} GateRecord */

/**
 * 追加一条记录（追加式；写入前按 schema/ 校验，tmp + rename + sha256 信封）。
 * @param {string} runDir 执行目录
 * @param {RecordKind} kind 记录类型名
 * @param {unknown} record 记录本体
 * @returns {Promise<Ident>} 新记录 id
 */
export async function appendRecord(runDir, kind, record) {
  throw notImplemented("records.appendRecord（阶段 1）：" + kind + " / " + runDir);
}

/**
 * 按类型读回全部记录（半截或手改记录拒读）。
 * @param {string} runDir
 * @param {RecordKind} kind
 * @returns {Promise<unknown[]>}
 */
export async function readRecords(runDir, kind) {
  throw notImplemented("records.readRecords（阶段 1）：" + kind + " / " + runDir);
}

/**
 * 按 schema 校验一条记录（不写盘，供门禁预检）。
 * @param {RecordKind} kind
 * @param {unknown} record
 * @returns {Promise<{ ok: boolean; problems: string[] }>}
 */
export async function validateRecord(kind, record) {
  throw notImplemented("records.validateRecord（阶段 1）：" + kind + " / " + String(record !== undefined));
}

/**
 * 解析跨聚合引用（悬空引用 = 设施错误）。
 * @param {string} runDir
 * @param {Ident} ref
 * @returns {Promise<unknown>}
 */
export async function resolveRef(runDir, ref) {
  throw notImplemented("records.resolveRef（阶段 1）：" + ref + " / " + runDir);
}

/** @candidate trellis:A */
const RECORDS_CONTRACT_D_A = Object.freeze({ node: "N2", stage: 1, api: ["appendRecord", "readRecords", "validateRecord", "resolveRef"] });
