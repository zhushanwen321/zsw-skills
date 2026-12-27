import { spawn } from "node:child_process";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

const CPU_WRAPPER = '( _tp="$1"; shift; eval "$_tp" ) 2>&4 3>&- 4>&-; st=$?; times 1>&3; exit $st';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const EOF_GRACE_MS = 500;

/**
 * 子进程输出 EOF 宽限时间（毫秒；从 tree-plant 复用的同一取值）。
 * @returns {number}
 */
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
 * @param {{ cwd?: string; timeoutMs?: number; graceMs?: number; maxOutputBytes?: number; eofGraceMs?: number }} [options]
 * @returns {Promise<{ status: number | null; stdout: string; stderr: string; cpuRawMs: number | null; cpuNote: string; timedOut: boolean }>}
 */
function runWithTimesRaw(cmd, options) {
  const opts = options ?? {};
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 600000;
  const graceMs = opts.graceMs !== undefined ? opts.graceMs : 2000;
  const maxOutputBytes = opts.maxOutputBytes !== undefined ? opts.maxOutputBytes : MAX_OUTPUT_BYTES;
  const eofGraceMs = opts.eofGraceMs !== undefined ? opts.eofGraceMs : EOF_GRACE_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("sh", ["-c", CPU_WRAPPER, "sh", cmd], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ status: null, stdout: "", stderr: "", cpuRawMs: null, cpuNote: "spawn 失败", timedOut: false });
      return;
    }
    const streams = [0, 1, 2, 3].map(() => ({ chunks: /** @type {Array<{ length: number; toString(encoding?: string): string }>} */ ([]), bytes: 0 }));
    /** @type {string | null} */
    let killReason = null;
    let killAt = 0;
    let escalated = false;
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
      hardTimer = setTimeout(() => {
        if (!escalated) { escalated = true; signalTree("SIGKILL"); }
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
    timer = setTimeout(() => requestKill("timeout"), timeoutMs);

    const settle = (/** @type {number | null} */ code, /** @type {boolean} */ forced) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      clearTimeout(eofTimer);
      const text = (/** @type {number} */ index) => Buffer.concat(streams[index].chunks).toString("utf8");
      let cpuRawMs = parseTimesCpuMs(text(2));
      let cpuNote = "";
      if (killReason !== null) {
        cpuRawMs = null;
        cpuNote = killReason === "timeout" ? "超时按进程组终止，times 未输出" : "输出超上限按进程组终止，times 未输出";
      } else if (forced) {
        cpuRawMs = null;
        cpuNote = "进程退出后 close 未在 EOF 宽限内到达（逃逸后代握住输出管道），其 CPU 不进 times";
      } else if (cpuRawMs !== null && groupAlive()) {
        cpuRawMs = null;
        cpuNote = "进程组残留成员（未被 sh 等待的后代），其 CPU 不进 times，数字可能偏小";
      } else if (cpuRawMs === null) {
        cpuNote = "times 输出缺失或无法解析";
      }
      for (const pipe of child.stdio) {
        if (pipe !== null && pipe !== undefined) pipe.destroy();
      }
      resolve({ status: code, stdout: text(0), stderr: text(1) + text(3), cpuRawMs, cpuNote, timedOut: killReason === "timeout" });
    };

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      resolve({ status: null, stdout: "", stderr: "", cpuRawMs: null, cpuNote: "spawn 失败", timedOut: false });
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
      const run = await runWithTimesRaw("true", { cwd: process.cwd(), timeoutMs: 5000 });
      return run.cpuRawMs !== null ? run.cpuRawMs : 0;
    })();
  }
  return runnerBaselinePromise;
}

/**
 * 跑一个 case 命令（进程组 + CPU / 墙钟采集）。
 * @param {string} command
 * @param {{ cwd: string; timeoutMs: number }} options
 * @returns {Promise<{ exitCode: number | null; cpuMs: number; wallMs: number; stdout: string; stderr: string }>}
 */
export async function runCaseProcess(command, options) {
  const baseline = await runnerBaselineOnce();
  const startedAt = Date.now();
  const run = await runWithTimesRaw(command, { cwd: options.cwd, timeoutMs: options.timeoutMs, eofGraceMs: resolveEofGraceMs() });
  const wallMs = Date.now() - startedAt;
  const cpuMs = run.cpuRawMs !== null ? Math.max(0, run.cpuRawMs - baseline) : 0;
  const stderr = run.cpuNote !== "" ? run.stderr + (run.stderr === "" ? "" : "\n") + run.cpuNote : run.stderr;
  return { exitCode: run.status, cpuMs, wallMs, stdout: run.stdout, stderr };
}

/**
 * 层内并发池（并发度 = constants.CONCURRENCY）。
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
export async function runWithConcurrency(tasks, limit) {
  /** @type {Array<T | undefined>} */
  const results = new Array(tasks.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  /** @type {Array<Promise<void>>} */
  const workers = [];
  for (let worker = 0; worker < workerCount; worker += 1) {
    workers.push((async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= tasks.length) return;
        results[index] = await tasks[index]();
      }
    })());
  }
  await Promise.all(workers);
  return /** @type {T[]} */ (results);
}

/**
 * 资源键互斥判定（I5.6：同层内资源键集合相交不得并发）。
 * @param {string[]} left
 * @param {string[]} right
 * @returns {boolean}
 */
export function resourceKeysConflict(left, right) {
  return left.some((key) => right.includes(key));
}

const EXECUTOR_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["runCaseProcess", "runWithConcurrency", "resourceKeysConflict", "resolveEofGraceMs"] });
