import { spawn } from "node:child_process";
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

// why(ADR-013): 墙钟预算留两个数量级余量，并封死常驻形态把门禁无限挂起
const TYPECHECK_TIMEOUT_MS = 120_000;

// why(ADR-012): 升级宽限只覆盖组内尚有未退成员的确认窗口
const TYPECHECK_KILL_GRACE_MS = 1000;

// why(ADR-014): 输出上限替代 spawnSync maxBuffer 同语义保护，超限按设施错误终止
const TYPECHECK_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** @typedef {{ ok: boolean; facilityError: boolean; message: string; stdout: string; stderr: string; exitCode: number | null; signal: string | null; timedOut: boolean; wallMs: number }} TypecheckProcessResult */

/**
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

// why(ADR-013): 时限参数入口校验，非法值绝不进 setTimeout
/**
 * @param {string} name
 * @param {number} value
 * @returns {void}
 */
function assertTypecheckTimerMs(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 2147483647) {
    throw new Error("参数错误：" + name + " 必须为有限正数且 ≤ 2147483647（毫秒），收到 " + String(value));
  }
}

// why(ADR-014): 命令经 sh -c 执行，保持宿主复合命令语义，不重排 argv
/**
 * @param {{ command: string; cwd: string; timeoutMs?: number; killGraceMs?: number }} args
 * @returns {Promise<TypecheckProcessResult>}
 */
export async function runTypecheckProcess(args) {
  if (typeof args.command !== "string" || args.command.trim() === "") {
    return { ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令为空（command=" + JSON.stringify(args.command) + "）；恢复动作：提供非空命令，或经 RunCliOptions.typecheckCommand 注入", stdout: "", stderr: "", exitCode: null, signal: null, timedOut: false, wallMs: 0 };
  }
  const timeoutMs = args.timeoutMs ?? TYPECHECK_TIMEOUT_MS;
  const killGraceMs = args.killGraceMs ?? TYPECHECK_KILL_GRACE_MS;
  assertTypecheckTimerMs("timeoutMs", timeoutMs);
  assertTypecheckTimerMs("killGraceMs", killGraceMs);
  return await new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn("sh", ["-c", args.command], { cwd: args.cwd, detached: true, stdio: /** @type {Array<"pipe" | "ignore">} */ (["ignore", "pipe", "pipe"]) });
    } catch (cause) {
      resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令起不来（" + (cause instanceof Error ? cause.message : String(cause)) + "，command=" + JSON.stringify(args.command) + "）；恢复动作：核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令", stdout: "", stderr: "", exitCode: null, signal: null, timedOut: false, wallMs: 0 });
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
        if (stream.bytes > TYPECHECK_MAX_OUTPUT_BYTES) requestTreeKill("overflow");
      });
    });
    timeoutTimer = setTimeout(() => { requestTreeKill("timeout"); }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令起不来（" + err.message + "，command=" + JSON.stringify(args.command) + "）；恢复动作：核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令", stdout: "", stderr: "", exitCode: null, signal: null, timedOut: false, wallMs: Date.now() - startedAt });
    });
    child.on("close", (/** @type {number | null} */ code) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      const text = (/** @type {number} */ index) => Buffer.concat(streams[index].chunks).toString("utf8");
      const wallMs = Date.now() - startedAt;
      if (killReason === "timeout") {
        resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查超时（预算 " + String(timeoutMs) + "ms）已按进程组终止（ATB-3 / ATB-5）；恢复动作：查看类型检查输出定位卡点（命令疑似 watch / 常驻形态时改用一次性命令），或加大 lib/typecheck.mjs 的 TYPECHECK_TIMEOUT_MS 后重跑", stdout: text(0), stderr: text(1), exitCode: null, signal: null, timedOut: true, wallMs });
        return;
      }
      if (killReason === "overflow") {
        resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查输出超上限（" + String(TYPECHECK_MAX_OUTPUT_BYTES) + " 字节）已按进程组终止；恢复动作：收窄类型检查输出（去 --watch / 降噪参数）后重跑", stdout: text(0), stderr: text(1), exitCode: null, signal: null, timedOut: false, wallMs });
        return;
      }
      if (code === 0) {
        resolve({ ok: true, facilityError: false, message: "", stdout: text(0), stderr: text(1), exitCode: code, signal: null, timedOut: false, wallMs });
        return;
      }
      if (code === 127) {
        resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查命令不存在（退出码 127，command=" + JSON.stringify(args.command) + "）；恢复动作：核对命令名在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令", stdout: text(0), stderr: text(1), exitCode: code, signal: null, timedOut: false, wallMs });
        return;
      }
      if (code === null) {
        resolve({ ok: false, facilityError: true, message: "设施错误（退出码 2）：类型检查进程被外部信号终止（command=" + JSON.stringify(args.command) + "）；恢复动作：排除外部终止源（手工 kill / 系统杀进程）后重跑", stdout: text(0), stderr: text(1), exitCode: null, signal: null, timedOut: false, wallMs });
        return;
      }
      resolve({ ok: false, facilityError: false, message: "类型检查退出码非零（" + String(code) + "）= 设计类类型错误，输出见 stdout / stderr", stdout: text(0), stderr: text(1), exitCode: code, signal: null, timedOut: false, wallMs });
    });
  });
}

// why(ADR-014): 设施错误抛错，设计类判红并把 stdout / stderr 附进同一条记录
/**
 * @param {{ command: string; cwd: string; stage?: GateStage }} args
 * @returns {Promise<Omit<GateRecord, "gateId"> & { stdout: string; stderr: string }>}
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
