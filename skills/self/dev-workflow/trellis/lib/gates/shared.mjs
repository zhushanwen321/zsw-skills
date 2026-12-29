// 0.16 门禁判据收回第一批（6b / 7a / 7i / 8b / 9 / 9a）共享辅助。
// 统一签名：judgeStageXx(ctx) → Promise<{ pass, problems, evidence, notImplemented: false }>。
// failureClass 契约：判据判红 = 红项；判据所需输入或设施不可用 = 设施错误（写明缺什么与恢复动作，
// 绝不把设施问题判成红项）。每个 problem 是字符串，逐条分类在 evidence.items[] 与 problems[] 对齐登记。
// 本批只判不写：门禁记录落盘与退出码归 cli 接线（GATE_IMPL_STAGES 收编时另做）。
// 不依赖 markers-scanner / structure-rep（另一批开发中）。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { gitText } from "../git.mjs";
import { scanCandidateMarkers } from "../markers.mjs";
import { evaluateRepoComments } from "../comment-policy.mjs";
import { jsTsAdapter, walkSourceFiles } from "../languages/js-ts.mjs";

/**
 * 判据失败条目（与 problems[] 按登记顺序对齐）。
 * @typedef {Object} GateJudgementItem
 * @property {string} checkId 检查项标识（对应盘点清单判据的机器归类线索）。
 * @property {string} problem 与 problems[] 同文的描述。
 * @property {"红项" | "设施错误"} failureClass 失败分类。
 * @property {{ kind: string; id: string }} [ref] 引用对象（kind ∈ case / 节点 / 断言改动 / 需求条目 / 候选）。
 */

/**
 * 门禁判据统一返回形态。
 * @typedef {Object} GateJudgement
 * @property {boolean} pass 判据全绿。
 * @property {string[]} problems 人读问题清单（每条含恢复动作）。
 * @property {Record<string, unknown>} evidence 结构化证据（failureClass 汇总 + items 逐条分类 + facts 事实，输出无损）。
 * @property {false} [notImplemented] 恒 false：本批全部是真实判据。
 */

/**
 * 命令限时执行结果。
 * @typedef {Object} CommandRunResult
 * @property {boolean} ok 退出码 0。
 * @property {boolean} facilityError 起不来 / 127 / 被信号或超时终止 / 输出超上限。
 * @property {number | null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {number} wallMs
 * @property {string} message 失败说明（ok 为 true 时为空串）。
 */

const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
const COMMAND_KILL_GRACE_MS = 1_000;
const COMMAND_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * 安全读 JSON 文件（不抛出；判据对读不到的输入走设施错误说明）。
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

/**
 * 定时器参数入口校验：非法值抛参数错误，绝不进 setTimeout（负数 / NaN / Infinity 会被当 1ms 立即超时，
 * 把正常命令当超时杀掉）。与 lib/typecheck.mjs 同一口径。
 * @param {string} name
 * @param {number} value
 * @returns {void}
 */
function assertTimerMs(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 2147483647) {
    throw new Error("参数错误：" + name + " 必须为有限正数且 ≤ 2147483647（毫秒），收到 " + String(value));
  }
}

/**
 * 执行命令限时返回（判据用通用入口）：sh -c 语义保持宿主注入的复合命令；detached 起进程组，
 * 超时按进程组 SIGTERM → 宽限 → SIGKILL 升级终止；区分设施错误（起不来 / 127 / 信号 / 超时 / 输出超上限）
 * 与正常非零退出。stdout / stderr 原样带回不丢弃。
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
      try { process.kill(-pid, sig); } catch { /* 进程组已消亡 = 目标已达成 */ }
    };
    const requestTreeKill = (/** @type {"timeout" | "overflow"} */ reason) => {
      if (killReason !== "" || settled) return;
      killReason = reason;
      signalTree("SIGTERM");
      // 升级定时器在 settle 后保留：组内忽略 SIGTERM 的成员靠它收尾；组已消亡时 SIGKILL 空发无害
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
      // 超时定时器必清：命令退出后 pid / 组 id 可能被系统复用，残留定时器到点会误伤无关新进程；升级定时器不清（MPI-1 同因）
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
 * 判据收集器形态（具名 typedef：跨模块 @param 引用它，避免 ReturnType 推断循环）。
 * @typedef {Object} GateJudgementCollector
 * @property {string} stage 阶段号。
 * @property {Record<string, unknown>} facts 判据事实（无损证据）。
 * @property {(checkId: string, text: string, failureClass?: "红项" | "设施错误", ref?: { kind: string; id: string }) => void} add 登记问题（默认红项）。
 * @property {(checkId: string, text: string) => void} facility 登记设施错误。
 * @property {() => GateJudgement} finish 产出统一返回形态。
 */

/**
 * 判据收集器：登记 problem 与逐条 failureClass，产出统一返回形态。
 * @param {string} stage 阶段号（6b / 7a / 7i / 8b / 9 / 9a）。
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

/** @param {unknown} value @returns {Record<string, unknown> | null} 对象（非数组）视图，否则 null */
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

/** @param {unknown} value @returns {string[] | null} 全字符串数组视图，否则 null */
export function asStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? /** @type {string[]} */ (value) : null;
}

/**
 * 列举任务仓参与判据的源文件（相对路径）：走 js-ts 适配层的后缀集合与目录跳过规则；
 * fixtures 目录豁免（I1.15：样本串按设计存在标记与样例注释，不参与判据扫描）。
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
 * 批量读源文件内容（相对路径 → { filePath, sourceText }，读不到的文件报参数错误——
 * 清单来自同进程列举，读不到只可能是调用方传错仓根）。
 * @param {string} repoDir
 * @param {string[]} relPaths
 * @returns {Array<{ filePath: string; sourceText: string }>}
 */
export function readSources(repoDir, relPaths) {
  return relPaths.map((relPath) => ({ filePath: relPath, sourceText: readFileSync(join(repoDir, relPath), "utf8") }));
}

/**
 * 任务仓当前 HEAD（经 gitText 带仓根执行，不依赖进程 cwd）。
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
 * 单参数 shell 引用（复合命令组装用；内部单引号按 POSIX 惯例转义处理）。
 * @param {string} text
 * @returns {string}
 */
export function quoteShellArg(text) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

/**
 * 解析类型检查命令（I3.15）：宿主注入（ctx.typecheckCommand）优先——judgeStage4b 的
 * RunCliOptions.typecheckCommand 同款覆盖语义；缺省走 js-ts 语言适配层 typecheckCommand
 * （含语义诊断与 checkJs 选项，规格 §4.5 类型检查判据对象）拼成可执行命令行。
 * @param {{ typecheckCommand?: string; typecheckTimeoutMs?: number }} ctx
 * @param {string} repoDir
 * @param {string[]} sourceFiles 相对路径清单（适配层裸文件模式输入）。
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

/**
 * 类型检查判据（I3.15，提交点 4b / 6b / 7a / 7i / 8b / 9a 共用）：解析命令 → 限时执行 → 分类登记。
 * 设施错误（命令解析不出 / 起不来 / 超时）与设计类类型错误（正常退出非零）都只登记不抛出；
 * stdout / stderr 完整保留在 facts[typecheckId]，红项恢复动作指向同一字段（ATB-3 同口径）。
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
 * 候选标记扫描（I3.10 / I3.14 复用 lib/markers.mjs 扫描器，出声 = 清理未完成或标记重新引入）。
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
 * 候选标记判据（6b / 8b 共用）：命中逐条登记红项（I3.10），零命中 = 通过；全量命中清单进 facts（无损）。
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
 * 注释零判据（0.16 注释纪律：绝对零 + 三类白名单，经 lib/comment-policy.mjs）：
 * 违规逐条登记红项（不聚合截断），全量违规清单进 facts。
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
 * 候选后缀文件残留（I3.10 统一最终命名核：临时名 → 最终名替换后不允许 __<候选id> 文件名残留）。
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
