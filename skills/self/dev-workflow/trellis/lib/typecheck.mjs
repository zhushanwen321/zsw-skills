import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { GATE_WALL_BUDGET_MS } from "./constants.mjs";

/** @typedef {import('./types.d.ts').SkillConfig} SkillConfig */
/** @typedef {import('./types.d.ts').GateRecord} GateRecord */
/** @typedef {import('./types.d.ts').GateStage} GateStage */
/** @typedef {import('./types.d.ts').RedItem} RedItem */

const TYPECHECK_COMMANDS = Object.freeze(/** @type {Record<string, string>} */ ({
  mjs: "tsc -p tsconfig.json --noEmit",
  ts: "tsc -p tsconfig.json --noEmit",
}));

/**
 * 类型检查子进程墙钟预算（毫秒，ATB-3）：超出视为挂起，按设施错误终止。
 * 取值依据：本仓一次全量 tsc --noEmit 实测约 0.6s，120s 给大型任务仓留两个数量级余量，
 * 同时封死 watch / 常驻形态注入命令把提交点门禁无限挂起的风险。
 */
const TYPECHECK_TIMEOUT_MS = 120_000;

/** @typedef {{ cwd?: string; encoding?: "utf8"; timeout?: number }} SpawnSyncOptionsFull */
/** @typedef {{ status: number | null; stdout: string; stderr: string; error?: Error & { code?: string }; signal?: string | null }} SpawnSyncResultFull */

/** @typedef {{ ok: boolean; facilityError: boolean; message: string; stdout: string; stderr: string; exitCode: number | null; signal: string | null; timedOut: boolean; wallMs: number }} TypecheckProcessResult */

/**
 * 解析类型检查命令（I3.15；命令由 languageType 推导）。
 * @param {SkillConfig} config
 * @returns {Promise<{ command: string; source: string }>}
 */
export async function resolveTypecheckCommand(config) {
  for (const language of config.languageType) {
    const command = TYPECHECK_COMMANDS[language];
    if (command) return { command, source: "TYPECHECK_COMMANDS:" + language };
  }
  throw new Error("设施错误（退出码 2）：类型检查命令解析不出（I3.15）：languageType=" + JSON.stringify(config.languageType) + " 在 TYPECHECK_COMMANDS（" + Object.keys(TYPECHECK_COMMANDS).join(" / ") + "）无映射；恢复动作：核对 SkillConfig.languageType，或经 RunCliOptions.typecheckCommand 注入命令");
}

/**
 * @param {string} command
 * @returns {string[]}
 */
function tokenizeCommand(command) {
  /** @type {string[]} */
  const argv = [];
  let current = "";
  let hasToken = false;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      hasToken = true;
    } else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (hasToken) {
        argv.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += c;
      hasToken = true;
    }
  }
  if (hasToken || current !== "") argv.push(current);
  return argv;
}

/**
 * 跑类型检查子进程并返回结构化结果（ATB-3）：区分设施错误（起不来 / 127 / 被信号或超时终止）
 * 与设计类类型错误（正常退出但非零）；stdout / stderr 原样带回，不再丢弃。
 * timeoutMs 供测试注入最小可行预算；生产默认 TYPECHECK_TIMEOUT_MS。
 * @param {{ command: string; cwd: string; timeoutMs?: number }} args
 * @returns {Promise<TypecheckProcessResult>}
 */
export async function runTypecheckProcess(args) {
  const argv = tokenizeCommand(args.command);
  if (argv.length === 0) {
    return { ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令为空（command=" + JSON.stringify(args.command) + "）；恢复动作：提供非空命令，或经 RunCliOptions.typecheckCommand 注入", stdout: "", stderr: "", exitCode: null, signal: null, timedOut: false, wallMs: 0 };
  }
  const startedAt = Date.now();
  const timeoutMs = args.timeoutMs ?? TYPECHECK_TIMEOUT_MS;
  /** @type {SpawnSyncOptionsFull} */
  const options = { cwd: args.cwd, encoding: "utf8", timeout: timeoutMs };
  // types/node-shim.d.ts 的 spawnSync 形态没有 timeout / signal / error.code（D125 不装 @types/node）：
  // 结构化读取经本文件局部 typedef 断言补齐，不改公共 shim
  const run = /** @type {SpawnSyncResultFull} */ (spawnSync(argv[0], argv.slice(1), options));
  const stdout = run.stdout ?? "";
  const stderr = run.stderr ?? "";
  const wallMs = Date.now() - startedAt;
  const procError = run.error !== undefined && run.error !== null ? run.error : null;
  const timedOut = procError !== null && procError.code === "ETIMEDOUT";
  if (procError !== null) {
    const code = typeof procError.code === "string" ? procError.code : "";
    const message = timedOut
      ? "设施错误（退出码 2）：类型检查超时（预算 " + String(timeoutMs) + "ms）被终止（ATB-3）；恢复动作：查看类型检查输出定位卡点（命令疑似 watch / 常驻形态时改用一次性命令），或加大 lib/typecheck.mjs 的 TYPECHECK_TIMEOUT_MS 后重跑"
      : code === "ENOENT"
        ? "设施错误（退出码 2）：类型检查命令不存在（command=" + JSON.stringify(args.command) + "）；恢复动作：核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令"
        : "设施错误（退出码 2）：类型检查命令起不来（command=" + JSON.stringify(args.command) + "）：" + procError.message + "；恢复动作：核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令";
    return { ok: false, facilityError: true, message, stdout, stderr, exitCode: null, signal: run.signal ?? null, timedOut, wallMs };
  }
  if (typeof run.signal === "string") {
    return { ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查进程被信号终止（signal=" + run.signal + "，command=" + JSON.stringify(args.command) + "）；恢复动作：排除外部终止源（超时看门狗 / 手工 kill）后重跑", stdout, stderr, exitCode: null, signal: run.signal, timedOut, wallMs };
  }
  const exitCode = run.status ?? -1;
  if (exitCode === 127) {
    return { ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令不存在（退出码 127，command=" + JSON.stringify(args.command) + "）；恢复动作：核对命令名在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令", stdout, stderr, exitCode, signal: null, timedOut: false, wallMs };
  }
  if (exitCode === 0) {
    return { ok: true, facilityError: false, message: "", stdout, stderr, exitCode, signal: null, timedOut: false, wallMs };
  }
  return { ok: false, facilityError: false, message: "类型检查退出码非零（" + String(exitCode) + "）= 设计类类型错误，输出见 stdout / stderr", stdout, stderr, exitCode, signal: null, timedOut: false, wallMs };
}

/**
 * 跑类型检查并落门禁记录（提交点调度）。
 * 设施错误抛错（结构化判据见 runTypecheckProcess）；设计类判红并把 stdout / stderr 附进记录——
 * 红项恢复动作让用户「查看类型检查输出」时输出就带在同一条记录上（ATB-3）。
 * @param {{ command: string; cwd: string; stage?: GateStage }} args
 * @returns {Promise<Omit<GateRecord, "gateId"> & { stdout: string; stderr: string }>} 不含主键 gateId：它在调用方 appendRecord 写盘时才定（给值则采用，未给时自动编号）
 */
export async function runTypecheck(args) {
  const proc = await runTypecheckProcess(args);
  if (proc.facilityError) {
    throw new Error(proc.message);
  }
  const passed = proc.ok;
  /** @type {RedItem[]} */
  const redItems = passed ? [] : [{
    redItemId: "typecheck-" + crypto.createHash("sha256").update(args.command + String(Date.now()) + Math.random().toString(36)).digest("hex").slice(0, 12),
    category: "设计类",
    recoveryAction: "恢复动作 = 按本记录 stdout / stderr 字段的类型检查输出修复类型错误后，重新 commit 候选并重跑该提交点门禁（I3.15 判红 = 设计类，同缺口 2 轮上限见 I7.12 typecheck）",
    ref: { kind: "候选", id: args.command },
  }];
  return {
    stage: args.stage ?? "开发",
    result: passed ? "通过" : "判红",
    duration: { wallMs: proc.wallMs, budgetMs: GATE_WALL_BUDGET_MS.default },
    redItems,
    inputFingerprint: { head: "", changedFiles: [] },
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}
