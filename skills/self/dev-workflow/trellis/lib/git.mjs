// git 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').CommitHash} CommitHash */
/** @typedef {import('./types.d.ts').ChangedFileEntry} ChangedFileEntry */

/**
 * 跑一条 git 命令并取 stdout（失败 = 可操作错误）。
 * @param {string[]} args
 * @param {{ cwd: string }} options
 * @returns {Promise<string>}
 */
export async function gitText(args, options) {
  throw notImplemented("git.gitText（阶段 1）：" + args.join(" ") + " @ " + options.cwd);
}

/**
 * 取 diff 的 name-status 清单（改动文件清单，I1.22）。
 * @param {string} fromRef
 * @param {string} toRef
 * @param {string} cwd
 * @returns {Promise<ChangedFileEntry[]>}
 */
export async function diffNameStatus(fromRef, toRef, cwd) {
  throw notImplemented("git.diffNameStatus（阶段 1）：" + fromRef + ".." + toRef + " @ " + cwd);
}

/**
 * 祖先核（I1.25：基线 commit 必须是当前 HEAD 的祖先）。
 * @param {string} ancestorRef
 * @param {string} headRef
 * @param {string} cwd
 * @returns {Promise<boolean>}
 */
export async function isAncestor(ancestorRef, headRef, cwd) {
  throw notImplemented("git.isAncestor（阶段 1）：" + ancestorRef + " -> " + headRef + " @ " + cwd);
}

/**
 * 提交指定路径并回 commit hash（I1.20：commit 的唯一入口）。
 * @param {string[]} paths
 * @param {string} message
 * @param {string} cwd
 * @returns {Promise<CommitHash>}
 */
export async function commitPaths(paths, message, cwd) {
  throw notImplemented("git.commitPaths（阶段 1）：" + paths.length + " paths / " + message + " @ " + cwd);
}

/**
 * 取某 rev 下工作树内容哈希（代码内容哈希，I9.7）。
 * @param {string} rev
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function contentHash(rev, cwd) {
  throw notImplemented("git.contentHash（阶段 1）：" + rev + " @ " + cwd);
}

/**
 * 当前 HEAD（未提交时为 null）。
 * @returns {Promise<CommitHash | null>}
 */
export async function currentHead() {
  throw notImplemented("git.currentHead（阶段 1）");
}

/** @candidate trellis:A */
const GIT_CONTRACT_D_A = Object.freeze({ node: "N3", stage: 1, api: ["gitText", "diffNameStatus", "isAncestor", "commitPaths", "contentHash", "currentHead"] });
