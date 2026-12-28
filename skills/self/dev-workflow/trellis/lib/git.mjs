import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** @typedef {import('./types.d.ts').CommitHash} CommitHash */
/** @typedef {import('./types.d.ts').ChangedFileEntry} ChangedFileEntry */

/** git 子进程 locale 固定（SFE-1）：本机 LANG/LC_ALL 为空时 git 按环境语言输出中文文案，失败分类全部失效；
 * 固定 C locale 后恢复动作判定与 ATB-6 幂等判定的文案前提稳定，不随宿主环境漂移 */
const GIT_LOCALE_ENV = Object.freeze({ LC_ALL: "C", LANG: "C", LANGUAGE: "" });

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {Record<string, string>} [extraEnv]
 * @returns {{ code: number; stdout: string; stderr: string; errorText: string }}
 */
function spawnGit(args, cwd, extraEnv) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_LOCALE_ENV, ...(extraEnv ?? {}) } });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, errorText: result.error ? result.error.message : "" };
}

/**
 * git 失败恢复动作按 stderr 分类（SFE-4）：身份缺失 / 非 git 仓 / index.lock / 输出超限 / 引用不存在 / 其它各给对应
 * 恢复动作，不再一律指向「作废交付重开」——错误信息必须可操作。
 * @param {{ code: number; stdout: string; stderr: string; errorText: string }} result
 * @returns {string}
 */
function recoveryActionOf(result) {
  const text = result.stderr + "\n" + result.stdout;
  // 每条加中文等价文案作双保险（SFE-1）：locale 注入失效或被覆盖时分类不至于全落「按 stderr 修复」
  if (/Please tell me who you are|Committer identity unknown|请告诉我您是谁|作者身份未知/i.test(text)) {
    return "恢复动作：配置 git 身份（git config user.name 与 user.email）后重跑该命令";
  }
  if (/not a git repository|不是 git 仓库/i.test(text)) {
    return "恢复动作：在含 .git 的任务仓根目录执行（核对 taskRepo 指向 git 仓库）后重跑";
  }
  if (/index\.lock/i.test(text)) {
    return "恢复动作：确认无并发 git 进程后删除 <任务仓>/.git/index.lock 再重跑";
  }
  if (/maxBuffer|ENOBUFS/i.test(result.errorText)) {
    return "恢复动作：git 输出超出进程缓冲上限（maxBuffer），收窄 diff 区间或分批处理后重跑";
  }
  if (/unknown revision|bad revision|Needed a single revision|需要一个单独的版本/i.test(text)) {
    return "恢复动作：确认引用在当前历史链上（基线不在当前历史链 = 用户经 I1.10 作废交付后重开，I1.25）后重跑";
  }
  return "恢复动作：按 stderr 修复 git 状态后重跑该命令";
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
  throw new Error("设施错误（退出码 2）：git " + args.join(" ") + " @ " + cwd + " 失败（退出码 " + String(result.code) + "）：" + reason + "；" + recoveryActionOf(result));
}

/**
 * git 引用参数防御（INJ-5）：外部引用进入 spawn 前拒绝选项注入形态（--output=… 写任意文件、
 * merge-base 的 --independent/--all 把门禁打成退 2）。
 * @param {string} kind 参数名（错误消息定位用）
 * @param {unknown} value
 * @returns {void}
 */
function assertGitRef(kind, value) {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("参数错误：git " + kind + " 非法（值形态 " + JSON.stringify(value) + "）：引用不得以 '-' 开头、不得为空、不得含空白或控制字符；记录来源先核形态再入 git 参数");
  }
}

/**
 * commit message 防御：只拒 '-' 开头与控制字符——message 语义本身含空白（与引用参数的空白禁令不同）。
 * @param {string} kind @param {unknown} value @returns {void}
 */
function assertGitMessage(kind, value) {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("-") || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("参数错误：git " + kind + " 非法（值形态 " + JSON.stringify(value) + "）：message 不得以 '-' 开头、不得为空、不得含控制字符");
  }
}

/**
 * 语义为 commit hash 的参数加严到 hash 形态（INJ-5）：非 hash 形态先经 rev-parse 核实再传。
 * @param {string} kind
 * @param {string} value
 * @returns {void}
 */
function assertGitHash(kind, value) {
  assertGitRef(kind, value);
  if (!/^[0-9a-f]{6,40}$/.test(value)) {
    throw new Error("参数错误：git " + kind + " 非 commit hash 形态（值形态 " + JSON.stringify(value) + "）：语义为 commit hash 的参数须匹配 ^[0-9a-f]{6,40}$，先经 rev-parse 核实再传入");
  }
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
 * @param {string | undefined} part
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
  assertGitHash("fromRef", fromRef);
  assertGitHash("toRef", toRef);
  // -z + core.quotePath=false（OOB-5）：非 ASCII 路径不再带引号八进制转义，NUL 分隔解析拿真实路径——
  // changedFiles 写进 GateRecord 后要与禁改路径做字符串比对，转义串会让比对漏判
  const nameStatus = await gitText(["-c", "core.quotePath=false", "diff", "--name-status", "-z", fromRef, toRef], { cwd });
  const numstat = await gitText(["-c", "core.quotePath=false", "diff", "--numstat", "-z", fromRef, toRef], { cwd });
  // name-status -z 条目：状态\0路径\0；rename/copy 为 状态\0旧路径\0新路径\0
  /** @type {Array<{ status: string; path: string }>} */
  const entries = [];
  const nsChunks = nameStatus.split("\0");
  for (let i = 0; i < nsChunks.length; ) {
    const status = nsChunks[i];
    if (status === undefined || status === "") {
      i += 1;
      continue;
    }
    const oldPath = nsChunks[i + 1] ?? "";
    const isRename = status.startsWith("R") || status.startsWith("C");
    const destPath = isRename ? (nsChunks[i + 2] ?? oldPath) : oldPath;
    entries.push({ status, path: destPath });
    i += isRename ? 3 : 2;
  }
  // numstat -z 条目：增\t删\t路径\0；rename 为 增\t删\t旧路径\0新路径\0——与 name-status 条目同序配对取增删
  const numChunks = numstat.split("\0");
  /** @type {ChangedFileEntry[]} */
  const result = [];
  let cursor = 0;
  for (const entry of entries) {
    const chunk = numChunks[cursor] ?? "";
    const columns = chunk.split("\t");
    const isRename = entry.status.startsWith("R") || entry.status.startsWith("C");
    cursor += isRename ? 2 : 1;
    result.push({ path: entry.path, status: entry.status, additions: numstatCount(columns[0]), deletions: numstatCount(columns[1]) });
  }
  return result;
}

/**
 * 祖先核（I1.25：基线 commit 必须是当前 HEAD 的祖先）。
 * @param {string} ancestorRef
 * @param {string} headRef
 * @param {string} cwd
 * @returns {Promise<boolean>}
 */
export async function isAncestor(ancestorRef, headRef, cwd) {
  assertGitHash("ancestorRef", ancestorRef);
  assertGitHash("headRef", headRef);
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
  for (const entry of paths) assertGitRef("paths[]", entry);
  assertGitMessage("message", message);
  await gitText(["add", "--", ...paths], { cwd });
  const commit = spawnGit(["commit", "-m", message, "--", ...paths], cwd);
  if (commit.code !== 0) {
    // I1.12：无 diff 不建空 commit——幂等判定不靠失败文案（SFE-3 / ATB-6）：仓内有未跟踪文件或其它路径已暂存时
    // 文案是「nothing added to commit but untracked files present」等形态且随 locale 漂移；改用 porcelain 对
    // 本 commit 的路径范围核空——路径无变化 = 语义上的空提交，返回 HEAD 供 writeback 重试幂等；有变化还提交失败 = 真设施错误
    const porcelain = spawnGit(["status", "--porcelain", "--", ...paths], cwd);
    if (porcelain.code === 0 && porcelain.stdout.trim() === "") {
      return (await gitText(["rev-parse", "HEAD"], { cwd })).trim();
    }
    throwInfra(["commit", "-m", message, "--", ...paths], cwd, commit);
  }
  return (await gitText(["rev-parse", "HEAD"], { cwd })).trim();
}

let contentHashSeq = 0;

/**
 * 取某 rev 下工作树内容哈希（代码内容哈希，I9.7）。
 * @param {string} rev
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function contentHash(rev, cwd) {
  // rev 接受 HEAD 等字面引用，只做选项注入防御、不加 hash 形态约束
  assertGitRef("rev", rev);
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
 * 快路径对象在场核（SFE-7，零 spawn）：loose ref 内容为 40-hex 但对象缺失 = 坏 ref，rev-parse --verify 会失败，
 * 直返该 hash 会让 HEAD 与 git 命令结论相反；stat objects/<xx>/<38> 在场才直返，缺失/异常回退 spawn 口径。
 * 只查 loose 对象文件：packed / alternates 场景 stat 落空 → 回退 rev-parse（慢但结论正确），不做对象库全量解析。
 * @param {string} gitDir
 * @param {string} hex
 * @returns {boolean}
 */
function looseObjectPresent(gitDir, hex) {
  try {
    fs.statSync(path.join(gitDir, "objects", hex.slice(0, 2), hex.slice(2)));
    return true;
  } catch {
    return false;
  }
}

/**
 * 当前 HEAD（未提交时为 null）。
 * RS-119 性能约束（免重复子进程）：symref / loose ref / detached 直读文件（commit 后 loose ref 必落盘，读文件与 rev-parse 同源同值）；
 * worktree（.git 为文件）/ packed-refs / 异常形态回退 spawn 原路径，语义不变。
 * SFE-2：GIT_DIR / GIT_COMMON_DIR / GIT_WORK_TREE 在场时同进程 spawn 的 git 按 env 解析仓库，cwd/.git 直读会
 * 与之不同源（HEAD 与 contentHash / diff 取到不同仓）——禁用快路径，全走 spawn 口径。
 * @returns {Promise<CommitHash | null>}
 */
export async function currentHead() {
  if (process.env.GIT_DIR === undefined && process.env.GIT_COMMON_DIR === undefined && process.env.GIT_WORK_TREE === undefined) {
    try {
      const gitDir = path.join(process.cwd(), ".git");
      const headText = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
      if (/^[0-9a-f]{40}$/.test(headText) && looseObjectPresent(gitDir, headText)) return headText;
      if (headText.startsWith("ref:")) {
        const refText = fs.readFileSync(path.join(gitDir, headText.slice(4).trim()), "utf8").trim();
        if (/^[0-9a-f]{40}$/.test(refText) && looseObjectPresent(gitDir, refText)) return refText;
      }
    } catch {
      /* worktree（.git 为文件）/ packed-refs / 裸仓 / 坏 loose ref → 回退 spawn 口径 */
    }
  }
  const result = spawnGit(["rev-parse", "--verify", "HEAD"], process.cwd());
  if (result.errorText === "" && result.code === 0) return result.stdout.trim();
  if (/unknown revision|bad revision|Needed a single revision/.test(result.stderr + result.stdout)) return null;
  throwInfra(["rev-parse", "--verify", "HEAD"], process.cwd(), result);
}

const GIT_CONTRACT = Object.freeze({ node: "N3", stage: 1, api: ["gitText", "diffNameStatus", "isAncestor", "commitPaths", "contentHash", "currentHead"] });
