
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

export const GATES_BATCH3_CONTRACT = Object.freeze({
  signature: "judgeStageXX(ctx) => Promise<{ pass: boolean; problems: string[]; evidence: Record<string, unknown> }>",
  failureClasses: ["红项", "设施错误"],
  modules: Object.freeze(["stage-15a", "stage-16", "stage-17", "stage-17b", "stage-18"]),
});

export const CASE_RESULTS = /** @type {const} */ (["通过", "断言失败", "超时", "执行错误", "过期", "中断"]);

export const CASE_SCOPES = /** @type {const} */ (["节点内", "跨节点", "端到端"]);

export const ASSERTION_ANNOTATION_MARKER = "trellis:assertion-change";

export const ATTACK_SEVERITIES = /** @type {const} */ (["高", "中", "低", "文字", "风格"]);
export const ATTACK_DISPOSITIONS = /** @type {const} */ (["must-fix", "suggestion", "info"]);

/**
 * @param {string} repoDir
 * @returns {{ ts: unknown, version: string }}
 */
export function resolveRepoTs(repoDir) {
  const resolved = resolveTypescript(repoDir);
  const marker = /** @type {{ version?: unknown }} */ (resolved.ts);
  return { ts: resolved.ts, version: typeof marker.version === "string" ? marker.version : "" };
}

/**
 * @param {string} repoDir
 * @param {string[]} filePaths
 * @param {{ ts: unknown, version: string }} bundle
 * @returns {{ hashes: Record<string, string>, missing: string[] }}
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
 * @param {string} repoDir
 * @param {string} commit
 * @param {string[]} filePaths
 * @param {{ ts: unknown, version: string }} bundle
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
 * @param {string} text
 * @returns {string}
 */
export function gitBlobHashOfText(text) {
  let byteLength = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    byteLength += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  // why(ADR-015): node-shim 只声明 update(data) 单参，utf8 是 Node 默认编码
  return createHash("sha1").update("blob " + String(byteLength) + "\0" + text).digest("hex");
}

/**
 * @param {string} repoDir
 * @returns {Promise<string[]>}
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
 * @param {string} repoDir
 * @param {string} command
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runLegacyCommand(repoDir, command) {
  const childEnv = /** @type {Record<string, string | undefined>} */ ({ ...process.env, LC_ALL: "C", LANG: "C" });
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync("sh", ["-c", command], { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: childEnv });
  return { exitCode: result.status ?? 1, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

/**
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
