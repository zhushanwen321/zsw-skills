import { spawn } from "node:child_process";

import { RUNNER_BASELINE_COMMAND } from "./constants.mjs";

/** @typedef {import('./types.d.ts').CaseAttempt} CaseAttempt */

const CPU_WRAPPER = '( _tp="$1"; shift; eval "$_tp" ) 2>&4 3>&- 4>&-; st=$?; times 1>&3; exit $st';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Node setTimeout 的 32 位有符号上限：超出会被 Node 静默折成 1ms，超时写得越大反而越快超时（OOB-3）
const TIMER_MAX_MS = 2147483647;

/**
 * 正数定时器参数入口校验：非法值抛参数错误，绝不进 setTimeout（OOB-3：负数 / NaN / Infinity
 * 都会被 Node 当 1ms 立即超时，把正常命令当超时杀掉）。
 * 「不限时」= 显式传 null；不传（undefined）= 用各入口自己的默认值。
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
 * 非负定时器参数（宽限类）入口校验：0 = 不等待立即升级，合法。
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
 * 错误消息里的参数值描述（对象不再 String 化成 [object Object]）。
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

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
 * @param {{ cwd?: string; timeoutMs?: number | null; graceMs?: number; maxOutputBytes?: number; eofGraceMs?: number }} [options]
 * @returns {Promise<{ status: number | null; stdout: string; stderr: string; cpuRawMs: number | null; cpuNote: string; timedOut: boolean; spawnFailed: boolean }>}
 */
function runWithTimesRaw(cmd, options) {
  const opts = options ?? {};
  assertPositiveTimerMs("timeoutMs", opts.timeoutMs, { allowNull: true });
  assertNonNegativeTimerMs("graceMs", opts.graceMs);
  assertPositiveTimerMs("maxOutputBytes", opts.maxOutputBytes);
  assertNonNegativeTimerMs("eofGraceMs", opts.eofGraceMs);
  // null = 显式不限时（不建超时定时器）；undefined = 用默认 600000（OOB-3：两种语义分开，不混进 setTimeout）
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
      // 升级定时器只在此排定一次，且 settle 不清它（MPI-1）：忽略 SIGTERM 的后代（trap "" TERM 后 exec
      // 继承忽略）在 sh 死后仍握着进程组与管道，settle 若清掉本定时器它们就永生——grace 到点必须补 SIGKILL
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
    // null = 不限时：根本不建超时定时器（OOB-3）
    timer = timeoutMs === null ? null : setTimeout(() => requestKill("timeout"), timeoutMs);

    const settle = (/** @type {number | null} */ code, /** @type {boolean} */ forced) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 不清 hardTimer（MPI-1）：SIGTERM 已发出但组内可能仍有忽略它的成员，升级定时器是它们唯一的死期；
      // 组已自然消亡时回调内 groupAlive() 为 false，SIGKILL 空发，定时器自然结束
      clearTimeout(eofTimer);
      const text = (/** @type {number} */ index) => Buffer.concat(streams[index].chunks).toString("utf8");
      let cpuRawMs = parseTimesCpuMs(text(2));
      let cpuNote = "";
      if (killReason !== null) {
        cpuRawMs = null;
        const label = killReason === "timeout" ? "超时按进程组终止，times 未输出" : "输出超上限按进程组终止，times 未输出";
        // cpuNote 按组存活实情输出：组已消亡 vs 仍有忽略 SIGTERM 的成员活着（升级定时器待收尾）
        cpuNote = groupAlive() ? label + "；组内仍有忽略 SIGTERM 的存活成员，SIGKILL 升级定时器将在宽限到点后收尾" : label;
      } else if (forced) {
        cpuRawMs = null;
        cpuNote = "进程退出后 close 未在 EOF 宽限内到达（逃逸后代握住输出管道），其 CPU 不进 times";
        // MPI-2：组长已退、组内只剩逃逸后代——不发信号它们永生（端口 / 文件锁 / CPU 泄漏并跨 case 累积），
        // 与 timeout / overflow 路径同形态：SIGTERM 后升级定时器补 SIGKILL（忽略 SIGTERM 的成员由它收尾）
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
      // 计量失败退 0 = 不扣基线：宁可 cpuMs 偏大误红也不偏小漏红；计量缺失在 case 侧经 cpuRawMs = null 透出，判罚在 cli（MPI-6）
      return run.cpuRawMs !== null ? run.cpuRawMs : 0;
    })();
  }
  return runnerBaselinePromise;
}

/**
 * 跑一个 case 命令（进程组 + CPU / 墙钟采集）。
 * timeoutMs 允许 null = 显式不限时；非法值（负数 / NaN / Infinity / 超定时器上限）入口抛参数错误，不进 setTimeout。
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
    // 超时只认 timedOut、命令起不来只认 spawnFailed：调用方不再拿 stderr 文本猜（MPI-5）
    timedOut: run.timedOut,
    spawnFailed: run.spawnFailed,
    // 已扣 runner 基线的净 CPU，与 cpuMs 同值；null = 计量缺失（times 解析失败 / 进程组残留 / 超时终止，MPI-6）——
    // 判罚（不写「通过」、归设施错误重试）在 cli 层做，executor 只如实透出
    cpuRawMs: run.cpuRawMs !== null ? cpuMs : null,
    cpuNote: run.cpuNote,
  };
}

/**
 * 层内并发池（并发度 = constants.CONCURRENCY）。
 * limit 必须为整数 ≥ 1：NaN / 0 / 小数会让 Math.min 链路静默产出 0 个 worker，任务零执行全空洞（OOB-3）。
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
  // 无空洞断言（OOB-3）：每个索引恰好被一个 worker 填过；不等 = 调度 bug，抛内部错误而不是悄悄返回空洞数组
  if (filled !== tasks.length) {
    throw new Error("内部错误：并发池结束时有 " + (tasks.length - filled) + " 个索引未填（results 存在空洞）——调度 bug，不是任务失败");
  }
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

/**
 * 资源键冲突链构建（I5.6 / ATB-4）：把 case 按资源键冲突关系划入链，链内任意两成员冲突
 * （直接或经桥接成员传递），链间两两不冲突，链间才可并发。
 * 冲突图是连通分量问题：星形 / 分叉形态（新成员与多条既有链都冲突）下，与多条链冲突的成员
 * 把这些链桥接成一条——逐个迭代合并（等价并查集按输入序增量建链），不再只并入第一条命中链。
 * 链内顺序由输入序决定（桥接点两侧按命中先后拼接），串行执行序确定性不依赖遍历实现细节。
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
    // 从后往前吸收其余命中链：splice 不影响未处理的更小索引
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
