
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { gitText } from "../git.mjs";
import { scanCandidateMarkers } from "../markers.mjs";
import { evaluateRepoComments } from "../comment-policy.mjs";
import { jsTsAdapter, walkSourceFiles } from "../languages/js-ts.mjs";

/**
 * @typedef {Object} GateJudgementItem
 * @property {string} checkId
 * @property {string} problem
 * @property {"红项" | "设施错误"} failureClass
 * @property {{ kind: string; id: string }} [ref]
 */

/**
 * @typedef {Object} GateJudgement
 * @property {boolean} pass
 * @property {string[]} problems
 * @property {Record<string, unknown>} evidence
 * @property {false} [notImplemented]
 */

/**
 * @typedef {Object} CommandRunResult
 * @property {boolean} ok
 * @property {boolean} facilityError
 * @property {number | null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {number} wallMs
 * @property {string} message
 */

const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
const COMMAND_KILL_GRACE_MS = 1_000;
const COMMAND_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * @param {string} filePath
 * @returns {{ ok: boolean; value?: unknown; error?: string }}
 */
export function readJsonFile(filePath) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

// why(ADR-013): 时限参数入口校验，非法值绝不进 setTimeout
/**
 * @param {string} name
 * @param {number} value
 * @returns {void}
 */
function assertTimerMs(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 2147483647) {
    throw new Error("参数错误：" + name + " 必须为有限正数且 ≤ 2147483647（毫秒），收到 " + String(value));
  }
}

// why(ADR-014): sh -c 保留复合命令；按进程组升级终止；设施错误与正常非零分开
/**
 * @param {{ command: string; cwd: string; timeoutMs?: number; killGraceMs?: number }} args
 * @returns {Promise<CommandRunResult>}
 */
export async function runCommandLimited(args) {
  if (typeof args.command !== "string" || args.command.trim() === "") {
    return { ok: false, facilityError: true, exitCode: null, stdout: "", stderr: "", timedOut: false, wallMs: 0, message: "设施错误（退出码 2）：命令为空（command=" + JSON.stringify(args.command) + "）；恢复动作 = 提供非空命令" };
  }
  const timeoutMs = args.timeoutMs ?? COMMAND_DEFAULT_TIMEOUT_MS;
  const killGraceMs = args.killGraceMs ?? COMMAND_KILL_GRACE_MS;
  assertTimerMs("timeoutMs", timeoutMs);
  assertTimerMs("killGraceMs", killGraceMs);
  return await new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn("sh", ["-c", args.command], { cwd: args.cwd, detached: true, stdio: /** @type {Array<"pipe" | "ignore">} */ (["ignore", "pipe", "pipe"]) });
    } catch (cause) {
      resolve({ ok: false, facilityError: true, exitCode: null, stdout: "", stderr: "", timedOut: false, wallMs: 0, message: "设施错误（退出码 2）：命令起不来（" + (cause instanceof Error ? cause.message : String(cause)) + "，command=" + JSON.stringify(args.command) + "）" });
      return;
    }
    const pid = child.pid;
    const streams = [0, 1].map(() => ({ chunks: /** @type {Array<{ length: number; toString(encoding?: string): string }>} */ ([]), bytes: 0 }));
    let settled = false;
    let killReason = "";
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timeoutTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let upgradeTimer = null;
    const signalTree = (/** @type {string} */ sig) => {
      try { process.kill(-pid, sig); } catch {  }
    };
    const requestTreeKill = (/** @type {"timeout" | "overflow"} */ reason) => {
      if (killReason !== "" || settled) return;
      killReason = reason;
      signalTree("SIGTERM");
      upgradeTimer = setTimeout(() => { signalTree("SIGKILL"); }, killGraceMs);
    };
    streams.forEach((stream, index) => {
      const pipe = child.stdio[index + 1];
      if (pipe === null || pipe === undefined) return;
      pipe.on("data", (/** @type {{ length: number; toString(encoding?: string): string }} */ chunk) => {
        if (killReason !== "" || settled) return;
        stream.chunks.push(chunk);
        stream.bytes += chunk.length;
        if (stream.bytes > COMMAND_MAX_OUTPUT_BYTES) requestTreeKill("overflow");
      });
    });
    timeoutTimer = setTimeout(() => { requestTreeKill("timeout"); }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      resolve({ ok: false, facilityError: true, exitCode: null, stdout: "", stderr: "", timedOut: false, wallMs: Date.now() - startedAt, message: "设施错误（退出码 2）：命令起不来（" + err.message + "，command=" + JSON.stringify(args.command) + "）" });
    });
    child.on("close", (/** @type {number | null} */ code) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      const text = (/** @type {number} */ index) => Buffer.concat(streams[index].chunks).toString("utf8");
      const wallMs = Date.now() - startedAt;
      if (killReason === "timeout") {
        resolve({ ok: false, facilityError: true, exitCode: null, stdout: text(0), stderr: text(1), timedOut: true, wallMs, message: "命令超时（预算 " + String(timeoutMs) + "ms）已按进程组终止" });
        return;
      }
      if (killReason === "overflow") {
        resolve({ ok: false, facilityError: true, exitCode: null, stdout: text(0), stderr: text(1), timedOut: false, wallMs, message: "命令输出超上限（" + String(COMMAND_MAX_OUTPUT_BYTES) + " 字节）已按进程组终止" });
        return;
      }
      if (code === 0) {
        resolve({ ok: true, facilityError: false, exitCode: code, stdout: text(0), stderr: text(1), timedOut: false, wallMs, message: "" });
        return;
      }
      if (code === 127) {
        resolve({ ok: false, facilityError: true, exitCode: code, stdout: text(0), stderr: text(1), timedOut: false, wallMs, message: "命令不存在（退出码 127，command=" + JSON.stringify(args.command) + "）" });
        return;
      }
      if (code === null) {
        resolve({ ok: false, facilityError: true, exitCode: null, stdout: text(0), stderr: text(1), timedOut: false, wallMs, message: "命令被外部信号终止（command=" + JSON.stringify(args.command) + "）" });
        return;
      }
      resolve({ ok: false, facilityError: false, exitCode: code, stdout: text(0), stderr: text(1), timedOut: false, wallMs, message: "命令退出码非零（" + String(code) + "）" });
    });
  });
}

/**
 * @typedef {Object} GateJudgementCollector
 * @property {string} stage
 * @property {Record<string, unknown>} facts
 * @property {(checkId: string, text: string, failureClass?: "红项" | "设施错误", ref?: { kind: string; id: string }) => void} add
 * @property {(checkId: string, text: string) => void} facility
 * @property {() => GateJudgement} finish
 */

/**
 * @param {string} stage
 * @returns {GateJudgementCollector}
 */
export function createJudgement(stage) {
  const problems = /** @type {string[]} */ ([]);
  const items = /** @type {GateJudgementItem[]} */ ([]);
  const facts = /** @type {Record<string, unknown>} */ ({});
  return {
    stage,
    facts,
    add(checkId, text, failureClass, ref) {
      problems.push(text);
      /** @type {GateJudgementItem} */
      const item = { checkId, problem: text, failureClass: failureClass === "设施错误" ? "设施错误" : "红项" };
      if (ref !== undefined) item.ref = ref;
      items.push(item);
    },
    facility(checkId, text) {
      problems.push(text);
      items.push({ checkId, problem: text, failureClass: "设施错误" });
    },
    finish() {
      const failureClass = items.some((item) => item.failureClass === "设施错误") ? "设施错误" : items.length > 0 ? "红项" : null;
      /** @type {Record<string, unknown>} */
      const evidence = { stage, failureClass, items, ...facts };
      return { pass: problems.length === 0, problems: [...problems], evidence, notImplemented: false };
    },
  };
}

/** @param {unknown} value @returns {Record<string, unknown> | null} */
export function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : null;
}

/** @param {unknown} value @returns {string | null} */
export function asString(value) {
  return typeof value === "string" ? value : null;
}

/** @param {unknown} value @returns {number | null} */
export function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** @param {unknown} value @returns {unknown[] | null} */
export function asArray(value) {
  return Array.isArray(value) ? value : null;
}

/** @param {unknown} value @returns {string[] | null} */
export function asStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? /** @type {string[]} */ (value) : null;
}

/**
 * @param {string} repoDir
 * @returns {string[]}
 */
export function listSourceFiles(repoDir) {
  const absolute = walkSourceFiles(repoDir, []);
  return absolute
    .filter((filePath) => !/(^|\/)fixtures\//.test(filePath.slice(repoDir.length + 1)))
    .map((filePath) => filePath.slice(repoDir.length + 1));
}

/**
 * @param {string} repoDir
 * @param {string[]} relPaths
 * @returns {Array<{ filePath: string; sourceText: string }>}
 */
export function readSources(repoDir, relPaths) {
  return relPaths.map((relPath) => ({ filePath: relPath, sourceText: readFileSync(join(repoDir, relPath), "utf8") }));
}

/**
 * @param {string} repoDir
 * @returns {Promise<{ ok: boolean; head?: string; error?: string }>}
 */
export async function gitHeadOf(repoDir) {
  try {
    const out = await gitText(["rev-parse", "--verify", "HEAD"], { cwd: repoDir });
    return { ok: true, head: out.trim() };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
export function quoteShellArg(text) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

// why(ADR-014): 宿主注入的类型检查命令优先，缺省走语言适配层
/**
 * @param {{ typecheckCommand?: string; typecheckTimeoutMs?: number }} ctx
 * @param {string} repoDir
 * @param {string[]} sourceFiles
 * @returns {Promise<{ ok: true; command: string; source: string; timeoutMs?: number } | { ok: false; source: string; error: string }>}
 */
export async function resolveGateTypecheckCommand(ctx, repoDir, sourceFiles) {
  if (typeof ctx.typecheckCommand === "string" && ctx.typecheckCommand.trim() !== "") {
    return { ok: true, command: ctx.typecheckCommand, source: "ctx.typecheckCommand", timeoutMs: ctx.typecheckTimeoutMs };
  }
  try {
    const built = jsTsAdapter.typecheckCommand({ repoDir, filePaths: sourceFiles });
    const line = [built.command, ...built.args].map(quoteShellArg).join(" ");
    return { ok: true, command: line, source: "language-adapter:js-ts.typecheckCommand", timeoutMs: ctx.typecheckTimeoutMs };
  } catch (cause) {
    return { ok: false, source: "language-adapter:js-ts.typecheckCommand", error: cause instanceof Error ? cause.message : String(cause) };
  }
}

// why(ADR-014): 设施错误与设计类类型错误分开登记，输出完整保留
/**
 * @param {GateJudgementCollector} j
 * @param {{ typecheckCommand?: string; typecheckTimeoutMs?: number }} ctx
 * @param {string} repoDir
 * @param {string[]} sourceFiles
 * @param {string} [checkId]
 * @returns {Promise<{ ok: boolean; command: string; exitCode: number | null; stdout: string; stderr: string }>}
 */
export async function typecheckCheck(j, ctx, repoDir, sourceFiles, checkId = "typecheck") {
  const resolved = await resolveGateTypecheckCommand(ctx, repoDir, sourceFiles);
  if (!resolved.ok) {
    j.facility(checkId, "设施错误（退出码 2）：类型检查命令解析不出（" + resolved.error + "）；恢复动作 = 核对任务仓 typescript 安装完整性，或经 ctx.typecheckCommand 注入可用命令后重跑");
    return { ok: false, command: "", exitCode: null, stdout: "", stderr: "" };
  }
  const run = await runCommandLimited({ command: resolved.command, cwd: repoDir, timeoutMs: resolved.timeoutMs });
  j.facts[checkId] = { command: resolved.command, source: resolved.source, exitCode: run.exitCode, timedOut: run.timedOut, wallMs: run.wallMs, stdout: run.stdout, stderr: run.stderr };
  if (run.facilityError) {
    j.facility(checkId, "设施错误（退出码 2）：类型检查执行失败（" + run.message + "，command=" + resolved.command + "）；恢复动作 = 核对该命令在本机可用（watch / 常驻形态改一次性命令），或经 ctx.typecheckCommand 注入可用命令后重跑");
    return { ok: false, command: resolved.command, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr };
  }
  if (!run.ok) {
    j.add(checkId, "类型检查退出码非零（" + String(run.exitCode) + "）= 设计类类型错误（I3.15），完整输出在 evidence." + checkId + " 的 stdout / stderr 字段；恢复动作 = 按输出修复类型错误后重新 commit 并重跑本门禁", "红项", { kind: "候选", id: resolved.command });
  }
  return { ok: run.ok, command: resolved.command, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr };
}

/**
 * @param {string} repoDir
 * @param {string[]} sourceFiles
 * @returns {Promise<Array<{ file: string; line: number; text: string }>>}
 */
export async function candidateMarkerHits(repoDir, sourceFiles) {
  const hits = [];
  for (const relPath of sourceFiles) {
    const found = await scanCandidateMarkers(readFileSync(join(repoDir, relPath), "utf8"), relPath);
    hits.push(...found);
  }
  return hits;
}

/**
 * @param {GateJudgementCollector} j
 * @param {string} repoDir
 * @param {string[]} sourceFiles
 * @returns {Promise<boolean>}
 */
export async function addCandidateMarkerZeroCheck(j, repoDir, sourceFiles) {
  const hits = await candidateMarkerHits(repoDir, sourceFiles);
  j.facts["marker-cleanup"] = { hitCount: hits.length, hits };
  for (const hit of hits) {
    j.add("marker-cleanup", "候选标记残留（I3.10 无候选标记重新引入）：" + hit.file + ":" + String(hit.line) + " " + hit.text + "；恢复动作 = 删除该候选标记，按 I2.9 完成未选候选声明清理后重跑", "红项", { kind: "候选", id: hit.file });
  }
  return hits.length === 0;
}

/**
 * @param {GateJudgementCollector} j
 * @param {string} repoDir
 * @param {string[]} sourceFiles
 * @returns {boolean}
 */
export function addCommentZeroCheck(j, repoDir, sourceFiles) {
  const report = evaluateRepoComments({ files: readSources(repoDir, sourceFiles) });
  j.facts["comment-zero"] = { ok: report.ok, problemCount: report.problems.length, counts: report.counts, problems: report.problems };
  for (const problem of report.problems) {
    j.add("comment-zero", "注释零核失败（0.16 注释纪律）：" + problem.filePath + ":" + String(problem.line) + " " + problem.kind + " — " + problem.reason + "；恢复动作 = 删除该注释或改为三类白名单形态（行首机器标记 / 纯类型 JSDoc / why(ADR-NNN):）后重跑", "红项", { kind: "候选", id: problem.filePath });
  }
  return report.ok;
}

/**
 * @param {string[]} sourceFiles
 * @returns {string[]}
 */
export function candidateSuffixFileHits(sourceFiles) {
  return sourceFiles.filter((relPath) => jsTsAdapter.candidateSuffixPattern.parseFileName(relPath, []).kind !== null);
}

const GATES_SHARED_CONTRACT = Object.freeze({
  batch: "0.16-gates-batch1",
  stages: ["6b", "7a", "7i", "8b", "9", "9a"],
  api: ["readJsonFile", "runCommandLimited", "createJudgement", "asRecord", "asString", "asNumber", "asArray", "asStringArray", "listSourceFiles", "readSources", "gitHeadOf", "quoteShellArg", "resolveGateTypecheckCommand", "typecheckCheck", "candidateMarkerHits", "addCandidateMarkerZeroCheck", "addCommentZeroCheck", "candidateSuffixFileHits"],
});
