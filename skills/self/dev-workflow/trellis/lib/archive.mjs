// archive 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').StagedSamples} StagedSamples */

/**
 * 读任务仓 .test/ 档案（manifest + 样本 + case-ids；缺失 → null）。
 * @param {string} repoDir
 * @returns {Promise<TestArchive | null>}
 */
export async function readTestArchive(repoDir) {
  throw notImplemented("archive.readTestArchive（阶段 2）：" + repoDir);
}

/**
 * 首次后台初始化（非 E2E；不能排除 E2E 时不启动）。
 * @param {{ repoDir: string; command: string }} args
 * @returns {Promise<{ started: boolean; reason: string }>}
 */
export async function initTestArchive(args) {
  throw notImplemented("archive.initTestArchive（阶段 2）：" + args.repoDir + " / " + args.command);
}

/**
 * 终态写回（18：暂存样本 + caseId 分配 → .test/ 并专用 commit）。
 * @param {{ repoDir: string; staged: StagedSamples }} args
 * @returns {Promise<{ commitHash: string }>}
 */
export async function writebackTestArchive(args) {
  throw notImplemented("archive.writebackTestArchive（阶段 2）：" + args.repoDir + " / " + String(args.staged !== undefined));
}

/** @candidate trellis:A */
const ARCHIVE_CONTRACT_D_A = Object.freeze({ node: "N5", stage: 2, api: ["readTestArchive", "initTestArchive", "writebackTestArchive"] });
