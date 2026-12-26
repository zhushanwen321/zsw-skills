import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** @typedef {import('./types.d.ts').CommitHash} CommitHash */
/** @typedef {import('./types.d.ts').ChangedFileEntry} ChangedFileEntry */

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {Record<string, string>} [extraEnv]
 * @returns {{ code: number; stdout: string; stderr: string; errorText: string }}
 */
function spawnGit(args, cwd, extraEnv) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: extraEnv ? { ...process.env, ...extraEnv } : process.env });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, errorText: result.error ? result.error.message : "" };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ code: number; stdout: string; stderr: string; errorText: string }} result
 * @returns {never}
 */
function throwInfra(args, cwd, result) {
  const firstLine = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
  const reason = result.errorText !== "" ? result.errorText : firstLine;
  throw new Error("设施错误（退出码 2）：git " + args.join(" ") + " @ " + cwd + " 失败（退出码 " + String(result.code) + "）：" + reason + "；恢复动作：按 stderr 修复 git 状态（基线不在当前历史链 = 用户经 I1.10 作废交付后重开，I1.25）后重跑该门禁");
}

/**
 * 跑一条 git 命令并取 stdout（失败 = 可操作错误）。
 * @param {string[]} args
 * @param {{ cwd: string }} options
 * @returns {Promise<string>}
 */
export async function gitText(args, options) {
  const result = spawnGit(args, options.cwd);
  if (result.errorText !== "" || result.code !== 0) throwInfra(args, options.cwd, result);
  return result.stdout;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeNumstatPath(raw) {
  const brace = raw.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (brace) return brace[1] + brace[3] + brace[4];
  const arrow = raw.match(/^(.*) => (.*)$/);
  if (arrow) return arrow[2];
  return raw;
}

/**
 * @param {string} part
 * @returns {number}
 */
function numstatCount(part) {
  const value = Number(part);
  return Number.isFinite(value) ? value : 0;
}

/**
 * 取 diff 的 name-status 清单（改动文件清单，I1.22）。
 * @param {string} fromRef
 * @param {string} toRef
 * @param {string} cwd
 * @returns {Promise<ChangedFileEntry[]>}
 */
export async function diffNameStatus(fromRef, toRef, cwd) {
  const nameStatus = await gitText(["diff", "--name-status", fromRef, toRef], { cwd });
  const numstat = await gitText(["diff", "--numstat", fromRef, toRef], { cwd });
  /** @type {Map<string, { additions: number; deletions: number }>} */
  const counts = new Map();
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const countsPath = normalizeNumstatPath(parts.slice(2).join("\t"));
    counts.set(countsPath, { additions: numstatCount(parts[0]), deletions: numstatCount(parts[1]) });
  }
  /** @type {ChangedFileEntry[]} */
  const entries = [];
  for (const line of nameStatus.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const destPath = parts.length > 2 ? parts[parts.length - 1] : parts[1];
    const count = counts.get(destPath) ?? { additions: 0, deletions: 0 };
    entries.push({ path: destPath, status: parts[0], additions: count.additions, deletions: count.deletions });
  }
  return entries;
}

/**
 * 祖先核（I1.25：基线 commit 必须是当前 HEAD 的祖先）。
 * @param {string} ancestorRef
 * @param {string} headRef
 * @param {string} cwd
 * @returns {Promise<boolean>}
 */
export async function isAncestor(ancestorRef, headRef, cwd) {
  const result = spawnGit(["merge-base", "--is-ancestor", ancestorRef, headRef], cwd);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throwInfra(["merge-base", "--is-ancestor", ancestorRef, headRef], cwd, result);
}

/**
 * 提交指定路径并回 commit hash（I1.20：commit 的唯一入口）。
 * @param {string[]} paths
 * @param {string} message
 * @param {string} cwd
 * @returns {Promise<CommitHash>}
 */
export async function commitPaths(paths, message, cwd) {
  await gitText(["add", "--", ...paths], { cwd });
  await gitText(["commit", "-m", message, "--", ...paths], { cwd });
  const head = await gitText(["rev-parse", "HEAD"], { cwd });
  return head.trim();
}

let contentHashSeq = 0;

/**
 * 取某 rev 下工作树内容哈希（代码内容哈希，I9.7）。
 * @param {string} rev
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function contentHash(rev, cwd) {
  contentHashSeq++;
  const indexFile = path.join(os.tmpdir(), "trellis-index-" + String(Date.now()) + "-" + String(contentHashSeq) + "-" + Math.random().toString(36).slice(2, 8));
  const indexEnv = { GIT_INDEX_FILE: indexFile };
  try {
    const seeded = spawnGit(["read-tree", rev], cwd, indexEnv);
    if (seeded.errorText !== "" || seeded.code !== 0) throwInfra(["read-tree", rev], cwd, seeded);
    const addArgs = ["add", "-A", "--", "."];
    const added = spawnGit(addArgs, cwd, indexEnv);
    if (added.errorText !== "" || added.code !== 0) throwInfra(addArgs, cwd, added);
    const rmArgs = ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ".test"];
    const removed = spawnGit(rmArgs, cwd, indexEnv);
    if (removed.errorText !== "" || removed.code !== 0) throwInfra(rmArgs, cwd, removed);
    const tree = spawnGit(["write-tree"], cwd, indexEnv);
    if (tree.errorText !== "" || tree.code !== 0) throwInfra(["write-tree"], cwd, tree);
    return tree.stdout.trim();
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/**
 * 当前 HEAD（未提交时为 null）。
 * @returns {Promise<CommitHash | null>}
 */
export async function currentHead() {
  const result = spawnGit(["rev-parse", "--verify", "HEAD"], process.cwd());
  if (result.errorText === "" && result.code === 0) return result.stdout.trim();
  if (/unknown revision|bad revision|Needed a single revision/.test(result.stderr + result.stdout)) return null;
  throwInfra(["rev-parse", "--verify", "HEAD"], process.cwd(), result);
}

const GIT_CONTRACT = Object.freeze({ node: "N3", stage: 1, api: ["gitText", "diffNameStatus", "isAncestor", "commitPaths", "contentHash", "currentHead"] });
