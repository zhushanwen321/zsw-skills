// 0.16 门禁判据收回第三批末段（15a / 16 / 17 / 17b / 18）的共享辅助。
// 批次专用文件，不用 lib/gates/shared.mjs——该名字归并行批次。基础装配（红项 / 设施错误 / 通过
// 三通道与 ctx 输入缺失收集）复用 shared-b2；本批新增：structure-rep 结构哈希快照重算（工作区与
// commit 两个时点）、git blob 文本哈希、工作区改动路径解析、legacyRun 命令执行与 node:test 输出解析。

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTypescript } from "../languages/js-ts.mjs";
import { blobTextAtCommit, buildStructureRep, structureHash } from "../structure-rep.mjs";
import { gitText } from "../git.mjs";

export { collectCtxInputProblems, facilityResult, headOf, passResult, redResult } from "./shared-b2.mjs";

/** @typedef {import("./shared-b2.mjs").GateFailureClass} GateFailureClass */
/** @typedef {import("./shared-b2.mjs").GateJudgeResult} GateJudgeResult */

/**
 * 批次契约（合同测试核对：统一签名、失败二值、模块清单）。
 */
export const GATES_BATCH3_CONTRACT = Object.freeze({
  signature: "judgeStageXX(ctx) => Promise<{ pass: boolean; problems: string[]; evidence: Record<string, unknown> }>",
  failureClasses: ["红项", "设施错误"],
  modules: Object.freeze(["stage-15a", "stage-16", "stage-17", "stage-17b", "stage-18"]),
});

/** CaseAttempt 结果词表（17 / 17b 聚合核与 13b 同口径）。 */
export const CASE_RESULTS = /** @type {const} */ (["通过", "断言失败", "超时", "执行错误", "过期", "中断"]);

/** case scope 词表（3.6 元数据表声明值；17 重跑范围核按 scope 分流）。 */
export const CASE_SCOPES = /** @type {const} */ (["节点内", "跨节点", "端到端"]);

/** 断言改动注解的机器标记（16 清理核验：清理 diff 的增删行只允许含此标记的注解行）。 */
export const ASSERTION_ANNOTATION_MARKER = "trellis:assertion-change";

/** 15a 攻击发现的分级词表（D128）：severity 与 disposition 的合法组合按 judgeStage15a 内规则核。 */
export const ATTACK_SEVERITIES = /** @type {const} */ (["高", "中", "低", "文字", "风格"]);
export const ATTACK_DISPOSITIONS = /** @type {const} */ (["must-fix", "suggestion", "info"]);

/**
 * 解析任务仓可用的 typescript（结构重算用；解析不出 = resolveTypescript 抛设施错误，调用方转设施错误结果）。
 * @param {string} repoDir 任务仓根目录
 * @returns {{ ts: unknown, version: string }}
 */
export function resolveRepoTs(repoDir) {
  const resolved = resolveTypescript(repoDir);
  const marker = /** @type {{ version?: unknown }} */ (resolved.ts);
  return { ts: resolved.ts, version: typeof marker.version === "string" ? marker.version : "" };
}

/**
 * 工作区时点的结构哈希快照：文件集逐文件读文本 → buildStructureRep → structureHash。
 * @param {string} repoDir 任务仓根目录
 * @param {string[]} filePaths 相对任务仓根的文件集
 * @param {{ ts: unknown, version: string }} bundle resolveRepoTs 产物
 * @returns {{ hashes: Record<string, string>, missing: string[] }} missing = 读不到文本的文件（调用方按设施错误处理，不静默跳过）
 */
export function structureHashesOfWorktree(repoDir, filePaths, bundle) {
  /** @type {Record<string, string>} */
  const hashes = {};
  /** @type {string[]} */
  const missing = [];
  for (const filePath of filePaths) {
    let sourceText;
    try {
      sourceText = readFileSync(join(repoDir, filePath), "utf8");
    } catch {
      missing.push(filePath);
      continue;
    }
    hashes[filePath] = structureHash(buildStructureRep(sourceText, filePath, bundle)).hash;
  }
  return { hashes, missing };
}

/**
 * commit 时点的结构哈希快照（15a 攻击前后结构对比用；读该提交的源码字节重算）。
 * @param {string} repoDir 任务仓根目录
 * @param {string} commit 提交引用（hex）
 * @param {string[]} filePaths 相对任务仓根的文件集
 * @param {{ ts: unknown, version: string }} bundle resolveRepoTs 产物
 * @returns {{ hashes: Record<string, string>, missing: string[] }}
 */
export function structureHashesAtCommit(repoDir, commit, filePaths, bundle) {
  /** @type {Record<string, string>} */
  const hashes = {};
  /** @type {string[]} */
  const missing = [];
  for (const filePath of filePaths) {
    let sourceText;
    try {
      sourceText = blobTextAtCommit(repoDir, commit, filePath);
    } catch {
      missing.push(filePath);
      continue;
    }
    hashes[filePath] = structureHash(buildStructureRep(sourceText, filePath, bundle)).hash;
  }
  return { hashes, missing };
}

/**
 * 文本的标准 git blob 哈希（sha1("blob <utf8 字节数>\0<全文>")，git hash-object 同式；18 写回后校验用）。
 * @param {string} text 文件全文
 * @returns {string} 40 位十六进制
 */
export function gitBlobHashOfText(text) {
  let byteLength = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    byteLength += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  // update 单参形态：本仓 node-shim 只声明 update(data)，utf8 是 Node 默认编码（lib/markers-scanner.mjs 同款用法）
  return createHash("sha1").update("blob " + String(byteLength) + "\0" + text).digest("hex");
}

/**
 * 工作区改动路径集（status --porcelain -z，core.quotePath=false 与 diffNameStatus 同口径）。
 * @param {string} repoDir 任务仓根目录
 * @returns {Promise<string[]>} 改动路径（rename 取新路径）
 */
export async function worktreeChangedPaths(repoDir) {
  const raw = await gitText(["-c", "core.quotePath=false", "status", "--porcelain", "-z"], { cwd: repoDir });
  const chunks = raw.split("\0");
  /** @type {string[]} */
  const paths = [];
  for (let index = 0; index < chunks.length; ) {
    const status = chunks[index];
    if (status === undefined || status === "") {
      index += 1;
      continue;
    }
    const first = chunks[index + 1] ?? "";
    const isRename = status.startsWith("R") || status.startsWith("C");
    const dest = isRename ? (chunks[index + 2] ?? first) : first;
    if (dest !== "") paths.push(dest);
    index += isRename ? 3 : 2;
  }
  return paths;
}

/**
 * 执行 legacyRun 命令（17b 既有测试执行原语；sh -c 直跑，与 cli/trellis.mjs 类型检查命令同款形态）。
 * @param {string} repoDir 任务仓根目录（命令工作目录）
 * @param {string} command SkillConfig.testCommand 命令串
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runLegacyCommand(repoDir, command) {
  // 剔除 NODE_TEST_CONTEXT：在 node --test 进程内派发的子进程会继承该标记，触发嵌套递归检测
  // 「skipping running files」（exit 0 无输出），legacyRun 就成了静默跳过——既有测试必须独立执行
  const childEnv = /** @type {Record<string, string | undefined>} */ ({ ...process.env, LC_ALL: "C", LANG: "C" });
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync("sh", ["-c", command], { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: childEnv });
  return { exitCode: result.status ?? 1, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

/**
 * 解析 node:test 输出（spec 与 TAP 两种 reporter 都认）：摘要计数 + 失败标题清单。
 * 摘要计数优先（fail 行是 runner 官方计数）；摘要缺失时按退出码兜出失败下限，不把非零退出当零失败。
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} exitCode
 * @returns {{ counts: Record<string, number>, failures: string[], failureCount: number, passCount: number | null, totalTests: number | null }}
 */
export function parseLegacyTestOutput(stdout, stderr, exitCode) {
  const combined = stdout + "\n" + stderr;
  /** @type {Record<string, number>} */
  const counts = {};
  for (const match of combined.matchAll(/(?:^|\n)\s*[#ℹ]\s*(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*(?=\n|$)/g)) {
    counts[match[1]] = Number(match[2]);
  }
  /** @type {string[]} */
  const failures = [];
  for (const line of combined.split(/\r?\n/)) {
    const spec = line.match(/^\s*✖\s+(.+?)(?:\s*\([\d.\s]+m?s\))?\s*$/);
    if (spec !== null && spec[1] !== "failing tests:") {
      failures.push(spec[1]);
      continue;
    }
    const tap = line.match(/^not ok\s+\d+\s+(?:-\s+)?(.+?)\s*$/);
    if (tap !== null) failures.push(tap[1]);
  }
  const officialFail = counts.fail;
  const failureCount = typeof officialFail === "number"
    ? officialFail
    : (exitCode === 0 ? failures.length : Math.max(failures.length, 1));
  return {
    counts,
    failures,
    failureCount,
    passCount: typeof counts.pass === "number" ? counts.pass : null,
    totalTests: typeof counts.tests === "number" ? counts.tests : null,
  };
}
