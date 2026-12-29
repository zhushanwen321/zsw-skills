import { spawn } from "node:child_process";

import { RUNNER_BASELINE_COMMAND } from "./constants.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

const CPU_WRAPPER = '( _tp="$1"; shift; eval "$_tp" ) 2>&4 3>&- 4>&-; st=$?; times 1>&3; exit $st';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const TIMER_MAX_MS = 2147483647;

// why(ADR-013): 时限参数入口校验，非法值绝不进 setTimeout（会被当 1ms 立即触发）
/**
 * @param {string} name
 * @param {unknown} value
 * @param {{ allowNull?: boolean; required?: boolean }} [rules]
 */
function assertPositiveTimerMs(name, value, rules = {}) {
  if (value === undefined && rules.required !== true) return;
  if (value === null && rules.allowNull === true) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > TIMER_MAX_MS) {
    throw new Error("参数错误：" + name + " 必须为有限正数且 ≤ " + TIMER_MAX_MS + "（毫秒），收到 " + describeValue(value) + (rules.allowNull === true ? "；不限时请显式传 null" : ""));
  }
}

/**
 * @param {string} name
 * @param {unknown} value
 */
function assertNonNegativeTimerMs(name, value) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > TIMER_MAX_MS) {
    throw new Error("参数错误：" + name + " 必须为有限非负数且 ≤ " + TIMER_MAX_MS + "（毫秒），收到 " + describeValue(value));
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

const EOF_GRACE_MS = 500;

/** @returns {number} */
export function resolveEofGraceMs() {
  return EOF_GRACE_MS;
}

/**
 * @param {string} text
 * @returns {number | null}
 */
function parseTimesCpuMs(text) {
  const values = [];
  for (const matched of text.matchAll(/(\d+)m(\d+(?:\.\d+)?)s/g)) {
    values.push(Number(matched[1]) * 60 + Number(matched[2]));
  }
  if (values.length < 4) return null;
  return Math.round((values[2] + values[3]) * 1000);
}

/**
 * @param {string} cmd
 * @param {{ cwd?: string; timeoutMs?: number | null; graceMs?: number; maxOutputBytes?: number; eofGraceMs?: number }} [options]
 * @returns {Promise<{ status: number | null; stdout: string; stderr: string; cpuRawMs: number | null; cpuNote: string; timedOut: boolean; spawnFailed: boolean }>}
 */
function runWithTimesRaw(cmd, options) {
  const opts = options ?? {};
  assertPositiveTimerMs("timeoutMs", opts.timeoutMs, { allowNull: true });
  assertNonNegativeTimerMs("graceMs", opts.graceMs);
  assertPositiveTimerMs("maxOutputBytes", opts.maxOutputBytes);
  assertNonNegativeTimerMs("eofGraceMs", opts.eofGraceMs);
  // why(ADR-013): null = 显式不限时，undefined = 用默认值，两语义分开
  const timeoutMs = opts.timeoutMs === undefined ? 600000 : opts.timeoutMs;
  const graceMs = opts.graceMs !== undefined ? opts.graceMs : 2000;
  const maxOutputBytes = opts.maxOutputBytes !== undefined ? opts.maxOutputBytes : MAX_OUTPUT_BYTES;
  const eofGraceMs = opts.eofGraceMs !== undefined ? opts.eofGraceMs : EOF_GRACE_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("sh", ["-c", CPU_WRAPPER, "sh", cmd], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ status: null, stdout: "", stderr: "", cpuRawMs: null, cpuNote: "spawn 失败", timedOut: false, spawnFailed: true });
      return;
    }
    const streams = [0, 1, 2, 3].map(() => ({ chunks: /** @type {Array<{ length: number; toString(encoding?: string): string }>} */ ([]), bytes: 0 }));
    /** @type {string | null} */
    let killReason = null;
    let killAt = 0;
    let settled = false;
    /** @type {unknown} */
    let timer = null;
    /** @type {unknown} */
    let hardTimer = null;
    /** @type {unknown} */
    let eofTimer = null;

    const groupAlive = () => {
      try { process.kill(-child.pid, 0); return true; } catch { return false; }
    };
    const signalTree = (/** @type {string} */ sig) => {
      if (!groupAlive()) return;
      try { process.kill(-child.pid, sig); } catch { return; }
    };
    const requestKill = (/** @type {string} */ reason) => {
      if (killReason !== null) return;
      killReason = reason;
      killAt = Date.now();
      signalTree("SIGTERM");
      // why(ADR-012): 升级定时器不在结算时清除：忽略 SIGTERM 的后代仍握进程组与管道
      hardTimer = setTimeout(() => {
        signalTree("SIGKILL");
      }, Math.max(0, graceMs - (Date.now() - killAt)));
    };
    streams.forEach((stream, index) => {
      const pipe = child.stdio[index + 1];
      if (pipe === null || pipe === undefined) return;
      pipe.on("data", (/** @type {{ length: number; toString(encoding?: string): string }} */ chunk) => {
        if (killReason !== null) return;
        stream.chunks.push(chunk);
        stream.bytes += chunk.length;
        if (stream.bytes > maxOutputBytes) requestKill("overflow");
      });
    });
    timer = timeoutMs === null ? null : setTimeout(() => requestKill("timeout"), timeoutMs);

    const settle = (/** @type {number | null} */ code, /** @type {boolean} */ forced) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(eofTimer);
      const text = (/** @type {number} */ index) => Buffer.concat(streams[index].chunks).toString("utf8");
      let cpuRawMs = parseTimesCpuMs(text(2));
      let cpuNote = "";
      if (killReason !== null) {
        cpuRawMs = null;
        const label = killReason === "timeout" ? "超时按进程组终止，times 未输出" : "输出超上限按进程组终止，times 未输出";
        cpuNote = groupAlive() ? label + "；组内仍有忽略 SIGTERM 的存活成员，SIGKILL 升级定时器将在宽限到点后收尾" : label;
      } else if (forced) {
        cpuRawMs = null;
        cpuNote = "进程退出后 close 未在 EOF 宽限内到达（逃逸后代握住输出管道），其 CPU 不进 times";
        // why(ADR-012): 组长已退仍须对组内后代发信号，否则孤儿跨 case 累积
        signalTree("SIGTERM");
        hardTimer = setTimeout(() => { signalTree("SIGKILL"); }, Math.max(0, graceMs));
      } else if (cpuRawMs !== null && groupAlive()) {
        cpuRawMs = null;
        cpuNote = "进程组残留成员（未被 sh 等待的后代），其 CPU 不进 times，数字可能偏小";
      } else if (cpuRawMs === null) {
        cpuNote = "times 输出缺失或无法解析";
      }
      for (const pipe of child.stdio) {
        if (pipe !== null && pipe !== undefined) pipe.destroy();
      }
      resolve({ status: code, stdout: text(0), stderr: text(1) + text(3), cpuRawMs, cpuNote, timedOut: killReason === "timeout", spawnFailed: false });
    };

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      resolve({ status: null, stdout: "", stderr: "", cpuRawMs: null, cpuNote: "spawn 失败", timedOut: false, spawnFailed: true });
    });
    child.on("close", (/** @type {number | null} */ code) => { settle(code, false); });
    child.on("exit", (/** @type {number | null} */ code) => {
      if (settled) return;
      eofTimer = setTimeout(() => { settle(code, true); }, eofGraceMs);
    });
    child.stdin.end();
  });
}

/** @type {number | null} */
let runnerBaselineCpuMs = null;
/** @type {Promise<number> | null} */
let runnerBaselinePromise = null;

/** @returns {Promise<number>} */
function runnerBaselineOnce() {
  if (runnerBaselinePromise === null) {
    runnerBaselinePromise = (async () => {
      const run = await runWithTimesRaw(RUNNER_BASELINE_COMMAND, { cwd: process.cwd(), timeoutMs: 5000 });
      return run.cpuRawMs !== null ? run.cpuRawMs : 0;
    })();
  }
  return runnerBaselinePromise;
}

// why(ADR-013): 不限时显式传 null；非法值入口抛参数错误，不进 setTimeout
/**
 * @param {string} command
 * @param {{ cwd: string; timeoutMs: number | null; graceMs?: number }} options
 * @returns {Promise<{ exitCode: number | null; cpuMs: number; wallMs: number; stdout: string; stderr: string; timedOut: boolean; spawnFailed: boolean; cpuRawMs: number | null; cpuNote: string }>}
 */
export async function runCaseProcess(command, options) {
  assertPositiveTimerMs("timeoutMs", options.timeoutMs, { allowNull: true });
  assertNonNegativeTimerMs("graceMs", options.graceMs);
  const baseline = await runnerBaselineOnce();
  const startedAt = Date.now();
  const run = await runWithTimesRaw(command, { cwd: options.cwd, timeoutMs: options.timeoutMs, graceMs: options.graceMs, eofGraceMs: resolveEofGraceMs() });
  const wallMs = Date.now() - startedAt;
  const cpuMs = run.cpuRawMs !== null ? Math.max(0, run.cpuRawMs - baseline) : 0;
  const stderr = run.cpuNote !== "" ? run.stderr + (run.stderr === "" ? "" : "\n") + run.cpuNote : run.stderr;
  return {
    exitCode: run.status,
    cpuMs,
    wallMs,
    stdout: run.stdout,
    stderr,
    // why(ADR-014): 超时与起不来只认标志，不拿 stderr 文本猜
    timedOut: run.timedOut,
    spawnFailed: run.spawnFailed,
    // why(ADR-014): 判罚在 cli 层做，executor 只如实透出事实
    cpuRawMs: run.cpuRawMs !== null ? cpuMs : null,
    cpuNote: run.cpuNote,
  };
}

// why(ADR-013): 并发池 limit 须为整数 ≥ 1，否则静默产出 0 个 worker
/**
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
export async function runWithConcurrency(tasks, limit) {
  if (!Array.isArray(tasks)) {
    throw new Error("参数错误：tasks 必须为数组（元素是 () => Promise 任务函数），收到 " + describeValue(tasks));
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("参数错误：limit 必须为整数 ≥ 1（层内并发上限），收到 " + describeValue(limit));
  }
  /** @type {Array<T | undefined>} */
  const results = new Array(tasks.length);
  let next = 0;
  let filled = 0;
  const workerCount = Math.min(limit, tasks.length);
  /** @type {Array<Promise<void>>} */
  const workers = [];
  for (let worker = 0; worker < workerCount; worker += 1) {
    workers.push((async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= tasks.length) return;
        results[index] = await tasks[index]();
        filled += 1;
      }
    })());
  }
  await Promise.all(workers);
  if (filled !== tasks.length) {
    throw new Error("内部错误：并发池结束时有 " + (tasks.length - filled) + " 个索引未填（results 存在空洞）——调度 bug，不是任务失败");
  }
  return /** @type {T[]} */ (results);
}

/**
 * @param {string[]} left
 * @param {string[]} right
 * @returns {boolean}
 */
export function resourceKeysConflict(left, right) {
  return left.some((key) => right.includes(key));
}

// why(ADR-013): 资源键冲突按连通分量划链，链间两两不冲突才并发
/**
 * @template T
 * @param {Array<{ entry: T; keys: string[] }>} entries
 * @returns {Array<T[]>}
 */
export function resourceConflictChains(entries) {
  /** @type {Array<{ members: T[]; keys: Set<string> }>} */
  const chains = [];
  for (const { entry, keys } of entries) {
    /** @type {number[]} */
    const hitIndexes = [];
    chains.forEach((chain, index) => {
      if (keys.some((key) => chain.keys.has(key))) hitIndexes.push(index);
    });
    if (hitIndexes.length === 0) {
      chains.push({ members: [entry], keys: new Set(keys) });
      continue;
    }
    const primary = chains[hitIndexes[0]];
    primary.members.push(entry);
    for (const key of keys) primary.keys.add(key);
    for (let i = hitIndexes.length - 1; i >= 1; i -= 1) {
      const absorbed = chains[hitIndexes[i]];
      primary.members.push(...absorbed.members);
      for (const key of absorbed.keys) primary.keys.add(key);
      chains.splice(hitIndexes[i], 1);
    }
  }
  return chains.map((chain) => chain.members);
}

const EXECUTOR_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["runCaseProcess", "runWithConcurrency", "resourceKeysConflict", "resourceConflictChains", "resolveEofGraceMs"] });
