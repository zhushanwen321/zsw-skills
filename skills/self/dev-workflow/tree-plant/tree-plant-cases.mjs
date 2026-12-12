// tree-plant 实机 case 的并发执行件：并发度配置、异步执行器、资源采样、自适应控制器、并发约束校验与调度循环。
// 同步执行器与判据留在 tree-plant.mjs：模式 1 与独占复验要与 2.4.0 走同一个 spawnSync 调用点。
// 单独成模块：控制器与调度循环要用假采样点、假时间、假执行器做确定性测试，需要一个能被 import 的入口；
// tree-plant.mjs 是顶层带副作用的脚本（模块加载时读配置，文件末尾直接执行阶段），import 它就会跑 gate。

import fs from "node:fs";
import os from "node:os";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";

/** 带修复提示的门禁错误：调用方按 fail 的形态打印（问题一行、修复提示一行）后退出码 1 */
export class GateFailure extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

// ---------- 并发度配置 ----------

/** 自适应模式的并发度上限。初值，未经并发实跑校准 */
export const AUTO_CAP = 3;
/** 采样间隔：两次读数之间的时间 */
export const SAMPLE_INTERVAL_MS = 2000;

const showValue = (raw) =>
  typeof raw === "string" || (typeof raw === "object" && raw !== null) ? JSON.stringify(raw) : String(raw);

/** 运行配置（tree-plant.json）的 caseConcurrency 取值。不写 = 固定 1（串行执行：默认不并发，避免共享锁排队
 *  与 case 互扰；实证：并发互扰让绿表假红）；只有显式 "auto" = 自适应（value 为 null，上限见 AUTO_CAP）；
 *  ≥1 的整数 = 固定并发度，其中 1 表示用同步执行器。
 *  其余一律非法，不做类型转换："2"、"Auto" 不替用户纠正，原样报回去。 */
export function parseCaseConcurrency(raw) {
  if (raw === undefined) return { mode: "fixed", value: 1 };
  if (raw === "auto") return { mode: "auto", value: null };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return { mode: "fixed", value: raw };
  throw new GateFailure(
    `tree-plant.json 的 caseConcurrency 非法（收到 ${showValue(raw)}）`,
    `写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）`,
  );
}

// ---------- 异步执行器 ----------

/** 单路输出上限：按字节计（中文一个字符占 3 个字节，按字符计会把上限放宽到 3 倍）。
 *  与同步执行器 spawnSyncGroup 的 maxBuffer（64MB）同口径：测试类命令（vitest / pytest 全量输出）远超
 *  Node 缺省的 1MB，两条执行器上限不一致会让同一 case 在串行路径过、在并发路径被当「输出溢出」误杀。 */
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// 终止升级节奏：SIGTERM 之后组还在就再等 GRACE_MS 升级 SIGKILL；SIGKILL 之后组还没退完，再等 WAIT_MS 就返回。
// 无论被跑的命令做什么，runCommand 在「截止时刻 + GRACE_MS + WAIT_MS」内一定返回。
/** 进程组宽限期（毫秒）：环境变量 TP_GRACE_MS 为正整数才生效，否则回退 2000——测试档把进程组宽限调到最小可行值（缺省 2000 毫秒） */
const GRACE_MS = (() => {
  const v = Number(process.env.TP_GRACE_MS);
  return Number.isInteger(v) && v > 0 ? v : 2000;
})();
const WAIT_MS = 3000;

/** 在跑子进程组的登记处（pgid 集合）：runCommand 每个存活子进程登记一次，结束时摘除。
 *  门禁进程的退出兜底（exit 事件）与信号升级对这里登记的整组发信号——异步执行器的进程
 *  不经过调用方登记也能被清场兜底覆盖。 */
export const liveGroupPgids = new Set();

/** 进程组里还活着的进程数（诊断用，只统计 pgid 等于组号的行）：终止后残留的孤儿进程在耗时文件里可见。
 *  ps 取不到（平台不支持、命令失败）时返回 null，不抛错——诊断信息缺失不影响门禁结论 */
function groupMemberCount(pgid) {
  try {
    const out = spawnSync("ps", ["-axo", "pgid="], { encoding: "utf8", timeout: 5000 });
    if (out.status !== 0 || typeof out.stdout !== "string") return null;
    return out.stdout.split("\n").filter((l) => l.trim() === String(pgid)).length;
  } catch {
    return null;
  }
}

/** 异步执行器：并发轮与变异复跑两段共用，返回 { status, stdout, stderr, timedOut, groupLeft }，取值口径与 spawnSync 一致
 *  （groupLeft 是诊断字段：终止请求发生时，runCommand 返回那一刻进程组里还剩几个活进程；没有终止请求时为 0）。
 *  子进程自成进程组（detached），终止时信号发给整棵进程树——管道里的另一段、孙进程一起结束；
 *  SIGTERM 之后 GRACE_MS 组还在就升级 SIGKILL。结束条件分四种情形：
 *  - 收到 close 事件：返回退出码。
 *  - 子进程已退出、后代进程还持有输出管道：等 close 到截止时刻；截止先到，结论按退出码算（不算超时），后代清掉。
 *  - 截止时刻到、子进程仍在运行：SIGTERM 发给整组，升级到 SIGKILL 后返回 status null、timedOut true。
 *  - 启动失败（例如 cwd 不存在）：status 为 null。
 *  每次返回都清掉截止定时器并销毁两条输出流。不销毁，门禁进程要等后代进程结束才退得出。
 *  running 是在跑子进程的登记处：每个登记的子进程带 killTree()（对整组发 SIGKILL），门禁收到中断信号时据此清场——
 *  门禁自己马上要退出，没有人再升级信号，直接 SIGKILL。
 *  killDescendantsOnExit：直接子进程一退出就清掉后代并按退出码返回，不等输出管道关闭——变异复跑两段用它
 *  （结论只看退出码，不必等后代）；实机 case 并发执行不开它，保持等 close 的既有行为。
 *  graceMs：SIGTERM 升级 SIGKILL 前的宽限毫秒数（测试档入参；缺省走 GRACE_MS）。 */
export function runCommand(cmd, { timeoutMs, cwd, running = new Set(), killDescendantsOnExit = false, graceMs }) {
  const grace = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : GRACE_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("sh", ["-c", cmd], { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ status: null, stdout: "", stderr: "", timedOut: false, groupLeft: 0 });
      return;
    }
    const chunks = { stdout: [], stderr: [] };
    const bytes = { stdout: 0, stderr: 0 };
    let timer = null;
    let hardTimer = null;
    let killReason = null;
    // killAt 是终止请求（SIGTERM）发出的时刻：升级与最后的返回上限都从它起算
    let killAt = 0;
    let escalated = false;
    let exited = false;
    let exitedAtDeadline = false;
    let exitCode = null;
    let settled = false;
    let groupLeft = 0;
    running.add(child);
    liveGroupPgids.add(child.pid);

    // 进程组号 = 直接子进程的 pid；子进程退出并被回收后这个号可能分给新进程——
    // 发信号前先确认组还在，且只在「子进程没退」或「刚因终止请求退出、正在等组内其余进程退完」时发
    const groupAlive = () => {
      try { process.kill(-child.pid, 0); return true; } catch { return false; }
    };
    const signalTree = (sig) => {
      if (!groupAlive()) return;
      try { process.kill(-child.pid, sig); } catch { /* 组已不在 */ }
    };
    const finish = (status, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      running.delete(child);
      liveGroupPgids.delete(child.pid);
      if (killReason !== null && groupAlive()) groupLeft = groupMemberCount(child.pid) ?? 0;
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        status,
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr).toString("utf8"),
        timedOut,
        groupLeft,
      });
    };
    // 终止请求发出后的收尾：等整棵树退完再返回；组过了 grace 还在就升级 SIGKILL，
    // 再过 WAIT_MS 还没退完（不可中断的进程）也按已有结论返回
    const drain = () => {
      const poll = () => {
        if (!groupAlive()) return finish(exited ? exitCode : null, killReason === "timeout" && !exitedAtDeadline);
        if (Date.now() - killAt >= grace && !escalated) {
          escalated = true;
          signalTree("SIGKILL");
        }
        if (Date.now() - killAt >= grace + WAIT_MS) return finish(exited ? exitCode : null, killReason === "timeout" && !exitedAtDeadline);
        setTimeout(poll, 50);
      };
      poll();
    };
    // 与 drain 并行的兜底定时器：drain 靠 50ms 轮询，这里再用绝对时刻兜一次（轮询被饿着时也按时返回）
    const armHardDeadline = () => {
      hardTimer = setTimeout(() => {
        if (!escalated) {
          escalated = true;
          signalTree("SIGKILL");
        }
        setTimeout(() => finish(exited ? exitCode : null, killReason === "timeout" && !exitedAtDeadline), WAIT_MS);
      }, Math.max(0, grace - (Date.now() - killAt)));
    };
    // 输出按字节累计、结束时统一解码：多字节字符被拆在两个数据块里时，逐块解码会产生替换符，改变 contains: 判据与输出尾部
    const collect = (name) => (chunk) => {
      if (killReason) return;
      chunks[name].push(chunk);
      bytes[name] += chunk.length;
      if (bytes[name] > MAX_OUTPUT_BYTES) {
        killReason = "overflow";
        killAt = Date.now();
        signalTree("SIGTERM");
        armHardDeadline();
        if (exited) drain();
      }
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.on("error", () => finish(null, false));
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      if (killReason) drain();
      else if (killDescendantsOnExit) {
        // 直接子进程已给出结论：清掉还握着输出管道的后代，按退出码返回（不算超时）
        killReason = "descendants";
        killAt = Date.now();
        signalTree("SIGTERM");
        armHardDeadline();
        drain();
      }
    });
    child.on("close", (code) => {
      if (!killReason) finish(code, false);
    });
    // 截止定时器由本函数自己持有，不用 spawn 的 timeout 选项：到点时要分「子进程还在运行」与「只剩管道没关」两种情况
    timer = setTimeout(() => {
      killReason = "timeout";
      killAt = Date.now();
      if (exited) { exitedAtDeadline = true; drain(); return; }
      signalTree("SIGTERM");
      armHardDeadline();
    }, timeoutMs);
    // 门禁进程收到中断信号时调用：整棵树直接 SIGKILL（门禁自己马上退出，没有人再升级信号）
    child.killTree = () => signalTree("SIGKILL");
    // 读标准输入的命令依赖标准输入立即结束（不结束时 cat 一直不返回）
    child.stdin.end();
  });
}

// ---------- 资源采样 ----------

const GiB = 2 ** 30;
// macOS 的可用内存比例另取：os.freemem() 只数空闲页、不含可回收的文件缓存，同一时刻读到 1.2%，
// 而 memory_pressure 报 56%——照前者设红线，控制器降到 1 之后不再回升。
// 只允许无参调用：按 man memory_pressure，带 -l 或 -p 会对系统施加真实的内存压力。
const MEMORY_PRESSURE = "/usr/bin/memory_pressure";
const execFileAsync = promisify(execFile);
const CPU_KEYS = ["user", "nice", "sys", "idle", "irq"];

/** 比例类读数的归一：不是有限数就是取不到 */
const ratio = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 读一个指标：抛错按取不到处理 */
const attempt = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

function sumCpuTimes(cpus) {
  if (!Array.isArray(cpus) || cpus.length === 0) return null;
  const total = Object.fromEntries(CPU_KEYS.map((k) => [k, 0]));
  for (const c of cpus) for (const k of CPU_KEYS) total[k] += c.times[k] ?? 0;
  return total;
}

/** 相邻两次 os.cpus() 读数的全核时间差：1 − Δidle ÷ (Δuser + Δnice + Δsys + Δidle + Δirq)。没有上一次读数时取不到 */
function cpuBusyRatio(prev, cur) {
  if (!prev || !cur) return null;
  let elapsed = 0;
  for (const k of CPU_KEYS) {
    const d = cur[k] - prev[k];
    if (d < 0) return null;
    elapsed += d;
  }
  if (elapsed <= 0) return null;
  return Math.min(1, Math.max(0, 1 - (cur.idle - prev.idle) / elapsed));
}

/** 内存可用率。macOS 读 memory_pressure 输出的「System-wide memory free percentage: N%」一行；
 *  命令不存在或输出解析不出时取不到，不退回 os.freemem() 的比例（理由见 MEMORY_PRESSURE 的注释）。
 *  Linux 与 Windows 用 os.freemem() ÷ os.totalmem()；os.freemem() 返回 0 表示读取失败（libuv 失败时都返回 0） */
async function memFreeRatio() {
  if (process.platform !== "darwin") {
    const free = os.freemem();
    return free > 0 && os.totalmem() > 0 ? free / os.totalmem() : null;
  }
  try {
    const { stdout } = await execFileAsync(MEMORY_PRESSURE, [], { timeout: 5000 });
    const hit = /System-wide memory free percentage:\s*([\d.]+)%/.exec(stdout);
    const pct = hit ? Number(hit[1]) : NaN;
    return Number.isFinite(pct) ? Math.min(1, Math.max(0, pct / 100)) : null;
  } catch {
    return null;
  }
}

/** 磁盘可用空间：仓库根与系统临时目录两处取较小值（bavail × bsize）。statfs 抛错或 Node 版本没有 statfsSync 时取不到 */
function diskFreeBytes(paths) {
  return attempt(() => {
    let min = Infinity;
    for (const p of paths) {
      const st = fs.statfsSync(p);
      min = Math.min(min, st.bavail * st.bsize);
    }
    return Number.isFinite(min) ? min : null;
  });
}

/** 资源采样函数：每次调用读 CPU 忙碌率、内存可用率（都是 0 到 1）、磁盘可用空间（字节），取不到的指标为 null。
 *  上一次 CPU 读数保存在闭包里，一个阶段的采样要用同一个函数实例。
 *  读数过程不抛错：抛错会打断采样循环，记 null 则由控制器按「读数不全」处置 */
export function createSystemSampler() {
  let prevCpu = null;
  return async () => {
    const cur = attempt(() => sumCpuTimes(os.cpus()));
    const cpuBusy = cpuBusyRatio(prevCpu, cur);
    prevCpu = cur;
    return { cpuBusy, memFree: ratio(await memFreeRatio()), diskFree: diskFreeBytes([process.cwd(), os.tmpdir()]) };
  };
}

// ---------- 自适应控制器 ----------

/** 加性升、乘性降（additive increase, multiplicative decrease）加冷却期。控制器不自带定时器：调用方定时采样后调 observe。
 *  红与绿之间留黄区、加 1 要连续全绿 5 秒而减半只要 1 到 2 个采样点、冷却期按复发次数翻倍，三件事一起防止并发度来回摆动。 */
const GREEN_HOLD_MS = 5_000;
const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 480_000;
const CPU_RED = 0.9;
const CPU_GREEN = 0.7;
const MEM_RED = 0.08;
const MEM_GREEN = 0.2;
const DISK_RED_BYTES = 2 * GiB;
const DISK_GREEN_BYTES = 4 * GiB;
const MISSING_SAMPLES_TO_FAIL = 3;

const pct = (v) => `${Math.round(v * 100)}%`;
const gib = (bytes) => `${(bytes / GiB).toFixed(1)} GiB`;

/** 自适应控制器：并发度起步 1，在 1 到 cap 之间调整。
 *  onAdjust 在生效并发度的每次调整时被调用，收到 { kind, from, to, cause, atMs }：
 *  from 与 to 是调整前后的生效并发度（磁盘低于红线时生效并发度是 1，不是并发度数值本身），atMs 从第一次采样起算。
 *  kind 取 raise（加 1）、lower（减半）、fallback（读数不全，固定为 1）、disk-low、disk-recover。 */
export function createAdaptiveController({ cap, onAdjust = () => {} }) {
  let limit = 1;
  let downshifts = 0;
  let failed = false;
  let fallback = null;
  let startedAt = null;
  let missing = 0;
  let highCpuStreak = 0;
  let inRed = false;
  let redRun = 0;
  let relapses = 0;
  let cooldownMs = COOLDOWN_BASE_MS;
  let cooldownUntil = 0;
  let recovered = false;
  let greenSince = null;
  let diskLow = false;

  const effective = () => (diskLow ? 1 : limit);
  const adjust = (kind, from, to, cause, now) => onAdjust({ kind, from, to, cause, atMs: now - startedAt });
  const lower = (cause, now) => {
    // 并发度已经是 1 时不再降低，也不计数：降低次数只计实际降低
    if (limit <= 1) return;
    const from = effective();
    limit = Math.max(1, Math.floor(limit / 2));
    downshifts += 1;
    adjust("lower", from, effective(), cause, now);
  };
  // 磁盘空闲空间不随并发度变化，是一条前提线：低于红线时按 1 执行，回到绿线就恢复，不经过减半与冷却，并发度数值不变。
  // 介于两条线之间保持上一次的判定；取不到也保持
  const watchDisk = (bytes, now) => {
    if (bytes === null) return;
    if (bytes < DISK_RED_BYTES && !diskLow) {
      const from = effective();
      diskLow = true;
      adjust("disk-low", from, 1, `磁盘可用 ${gib(bytes)}，低于 2 GiB`, now);
    } else if (bytes >= DISK_GREEN_BYTES && diskLow) {
      diskLow = false;
      adjust("disk-recover", 1, effective(), `磁盘可用 ${gib(bytes)}，回到 4 GiB 以上`, now);
    }
  };

  return {
    get limit() {
      return limit;
    },
    get downshifts() {
      return downshifts;
    },
    get failed() {
      return failed;
    },
    get fallback() {
      return fallback;
    },
    effective,
    /** 喂一个采样点。sample 是 { cpuBusy, memFree, diskFree }，取不到的指标为 null；now 是本次采样的时刻（毫秒） */
    observe(sample, now) {
      if (failed) return;
      if (startedAt === null) startedAt = now;
      const cpu = ratio(sample.cpuBusy);
      const mem = ratio(sample.memFree);
      const disk = ratio(sample.diskFree);
      if (cpu === null || mem === null) {
        // CPU 或内存在某个采样点取不到：并发度不变，绿区起点清空
        missing += 1;
        greenSince = null;
        highCpuStreak = 0;
        watchDisk(disk, now);
        if (missing >= MISSING_SAMPLES_TO_FAIL) {
          // 看不全 CPU 与内存就没有依据做自适应：固定为 1 并停止调整，原因由 onAdjust 带给控制台与记录
          const from = effective();
          limit = 1;
          failed = true;
          fallback = `读数不全：${[cpu === null ? "CPU 忙碌率" : "", mem === null ? "内存可用率" : ""].filter(Boolean).join("与")}连续 ${MISSING_SAMPLES_TO_FAIL} 个采样点取不到`;
          adjust("fallback", from, 1, fallback, now);
        }
        return;
      }
      missing = 0;
      highCpuStreak = cpu >= CPU_RED ? highCpuStreak + 1 : 0;
      watchDisk(disk, now);
      // CPU 满载只是变慢，连续 2 个采样点才算红（滤掉单次的瞬时高峰）；内存一旦见底 case 会直接失败，1 个采样点就算
      const cpuRed = highCpuStreak >= 2;
      const memRed = mem < MEM_RED;
      if (cpuRed || memRed) {
        const cause = [
          cpuRed ? `CPU 忙碌率 ${pct(cpu)}，连续 ${highCpuStreak} 个采样点不低于 90%` : "",
          memRed ? `内存可用率 ${pct(mem)}，低于 8%` : "",
        ].filter(Boolean).join("；");
        if (!inRed) {
          inRed = true;
          redRun = 0;
          // 冷却翻倍按复发次数计：并发度降低之后回升过，再次碰到红线才算一次复发。起步后从 1 加上来的那几步不算回升
          if (recovered) relapses += 1;
          cooldownMs = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** relapses);
          lower(cause, now);
          cooldownUntil = now + cooldownMs;
          recovered = false;
        } else {
          redRun += 1;
          if (redRun % 2 === 0) {
            lower(cause, now);
            cooldownUntil = now + cooldownMs;
          }
        }
        greenSince = null;
      } else if (cpu < CPU_GREEN && mem >= MEM_GREEN) {
        inRed = false;
        if (greenSince === null) greenSince = now;
        if (now - greenSince >= GREEN_HOLD_MS && limit < cap && now >= cooldownUntil) {
          const from = effective();
          limit += 1;
          // 每一次加 1 都要求重新连续全绿 5 秒
          greenSince = null;
          recovered = downshifts > 0;
          adjust("raise", from, effective(), "资源余量充足", now);
        }
      } else {
        inRed = false;
        greenSince = null;
      }
    },
  };
}

// ---------- 并发约束 ----------

/** 整表校验「并发约束」列：前置编号存在、与本条同关联列、无自引用、无环；编号唯一对全部表生效。
 *  cases 的每项含 id、tag、after（前置编号数组）、exclusive。
 *  对整张表做，先于任何阶段按关联列过滤，root 阶段就会拦下。返回第一条问题 { message, hint }，没有问题返回 null */
export function validateConstraints(cases) {
  const byId = new Map(cases.map((c) => [c.id, c]));
  // 编号唯一对全部表生效（5.0.0 起，不再只查写了约束的表）：finish 的结果按编号回填，
  // 重复编号会让两行共用一条记录——前一行失败可被后一行通过覆盖；编号是 case 的身份，不是约束列的附属
  const count = new Map();
  for (const c of cases) count.set(c.id, (count.get(c.id) ?? 0) + 1);
  const dups = [...count].filter(([, n]) => n > 1).map(([id]) => id);
  if (dups.length) {
    return { message: `acceptance 表存在重复编号：${dups.join("、")}`, hint: "编号须唯一且全表生效——给每条 case 一个独立编号；前置按编号匹配，重复会让前置指向两行、结果按编号回填互相覆盖" };
  }
  const bad = [];
  for (const c of cases) {
    if (c.after.includes(c.id)) bad.push(`case ${c.id} 的并发约束引用了自己`);
    const unknown = c.after.filter((t) => t !== c.id && !byId.has(t));
    if (unknown.length) bad.push(`case ${c.id} 的并发约束引用了不存在的编号：${unknown.join("、")}`);
  }
  if (bad.length) {
    return { message: bad.join("；"), hint: "改成 acceptance.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占" };
  }
  const crossed = [];
  for (const c of cases) {
    for (const id of c.after) {
      const pre = byId.get(id);
      if (pre && pre.tag !== c.tag) crossed.push(`case ${c.id} 的前置 ${id} 不在同一个关联列（${c.id} 关联 ${c.tag}，${id} 关联 ${pre.tag}）`);
    }
  }
  // 前置不在同一个关联列时报错而不是「视为已满足」或「先执行前置」：阶段只跑自己关联列的 case，
  // 别的关联列的前置可能从来没有执行；在当前阶段补跑则会把别的关联列的结果混进本阶段的记录
  if (crossed.length) {
    return { message: crossed.join("；"), hint: "把前置改到同一个关联列，或让本条 case 自己准备状态" };
  }
  const cycles = [];
  const color = new Map();
  const path = [];
  const visit = (c) => {
    color.set(c.id, 1);
    path.push(c.id);
    for (const id of c.after) {
      if (color.get(id) === 1) cycles.push([...path.slice(path.indexOf(id)), id].join(" → "));
      else if (!color.has(id)) visit(byId.get(id));
    }
    path.pop();
    color.set(c.id, 2);
  };
  for (const c of cases) if (!color.has(c.id)) visit(c);
  if (cycles.length) return { message: `并发约束存在循环：${cycles.join("；")}`, hint: "去掉环上的一条前置" };
  return null;
}

/** 执行顺序：有前置的排在其全部前置之后，其余保持表行序。
 *  放行按实例（下标）去重：validateConstraints 已对全部表拒绝重复编号，这里按实例放行只是
 *  防御性兜底（校验被绕过时不无限循环），依赖满足只看编号是否已有实例放行。 */
export function planOrder(cases) {
  const placedIds = new Set();
  const done = new Set();
  const out = [];
  while (out.length < cases.length) {
    const before = out.length;
    cases.forEach((c, i) => {
      if (!done.has(i) && c.after.every((id) => placedIds.has(id))) {
        done.add(i);
        placedIds.add(c.id);
        out.push(c);
      }
    });
    if (out.length === before) {
      // 走到这里说明前置成环或指向不存在的编号。校验已拦下，这里只防止无限循环
      throw new GateFailure(`并发约束无法排出执行顺序（${cases.filter((_, i) => !done.has(i)).map((c) => c.id).join("、")}）`, "去掉环上的一条前置");
    }
  }
  return out;
}

/** 独占复验的触发条件：并发轮里未通过、退出码不为 null（超时终止的不复验）、与其他 case 同时在跑过（单独执行还红的与并发无关） */
export function eligibleForRecheck(result, ranAlone) {
  return !result.pass && result.exit !== null && !ranAlone;
}

// ---------- 调度循环 ----------

/** 并发轮的调度循环。并发度就是槽位数，一条 case 占一个槽位，跑完释放。
 *  cases 的每项含 id、after、exclusive、resources（资源键数组，可缺省）；exec(c) 返回 Promise，兑现 { result, timedOut, ms }；
 *  limit() 给出当前生效并发度；subscribe(notify) 登记一个通知函数，生效并发度变了就调它来叫醒循环，返回取消登记的函数。
 *  启动规则：普通 case 在跑数小于生效并发度才启动；独占 case 在跑数为 0 才启动，启动不了也不挡后面的 case；
 *  声明了资源键的 case 还要求它声明的每个资源键都与全部在跑 case 无交集——共享同一独占资源
 *  （数据库、端口、应用实例、外部账号）的 case 串行，互扰从源头排除（实证：攻击者杀实例让 leaf 假红，
 *  标独占治不了病因）。独占 case 运行期间不启动别的 case——只在它启动那一刻要求在跑数为 0 的话，
 *  它排在表头时紧接着启动的 case 就会与它同跑。
 *  onEvent 收到三种事件：
 *  - settled：一条 case 执行结束。recheck 为 true 表示转入独占复验（还没到终态）；否则到终态，settled 是已到终态的 case 数
 *  - skipped：前置最终未通过，本条没有运行（终态）
 *  - roundEnd：并发轮结束，settled 是已到终态的条数，pending 是转入独占复验的条数
 *  返回 { results, pending, blocked, skipped, peak }：results 按表行序下标存放已到终态的结果（其余位置为空）；
 *  pending 是待复验的下标；blocked 是被它们挡住、还没运行的下标；skipped 是未执行的下标；peak 是达到过的最大在跑数。
 *  循环结束却还有 case 既不是待复验、也不是被待复验的 case 挡住的，说明调度器自己出了缺陷：不等待，抛出 GateFailure。 */
export async function runConcurrent(cases, { exec, limit, subscribe = () => () => {}, onEvent = () => {} }) {
  const WAITING = "waiting";
  const READY = "ready";
  const RUNNING = "running";
  const PENDING = "pending";
  const DONE = "done";
  const SKIPPED = "skipped";
  const state = cases.map((c) => (c.after.length ? WAITING : READY));
  const results = new Array(cases.length);
  const at = new Map(cases.map((c, i) => [c.id, i]));
  const live = new Set();
  let running = 0;
  let peak = 0;
  let settled = 0;
  let wake = null;
  let failure = null;
  let exclusiveRunning = false;
  // 在跑 case 占用的资源键全集：启动前查交集，落地时摘除自己声明的键（共享同一键的 case 不可能同时在跑）
  const activeResources = new Set();

  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const unsubscribe = subscribe(notify);
  const finallyFailed = (i) => state[i] === SKIPPED || (state[i] === DONE && !results[i].pass);
  const prereqsPassed = (c) => c.after.every((id) => {
    const j = at.get(id);
    return j !== undefined && state[j] === DONE && results[j].pass;
  });
  // 「最终未通过」与「待复验」要分开：前置进了待复验，后继只是等着；前置确定未通过，后继才记未执行
  const propagate = () => {
    for (let again = true; again;) {
      again = false;
      for (let i = 0; i < cases.length; i++) {
        if (state[i] !== WAITING) continue;
        const failedBy = cases[i].after.filter((id) => {
          const j = at.get(id);
          return j !== undefined && finallyFailed(j);
        });
        if (failedBy.length) {
          state[i] = SKIPPED;
          settled += 1;
          again = true;
          onEvent({ type: "skipped", id: cases[i].id, blockedBy: failedBy, settled });
        } else if (prereqsPassed(cases[i])) {
          state[i] = READY;
          again = true;
        }
      }
    }
  };
  const land = (entry, out, err) => {
    live.delete(entry);
    running -= 1;
    const c = cases[entry.i];
    if (c.exclusive) exclusiveRunning = false;
    for (const r of c.resources ?? []) activeResources.delete(r);
    // 执行器自身抛错（不是子进程失败）：不吞，记下第一条，循环看到就整阶段退出
    if (err) failure ??= err;
    else {
      const { result, timedOut, ms } = out;
      const alone = !entry.overlapped;
      const recheck = eligibleForRecheck(result, alone);
      if (recheck) state[entry.i] = PENDING;
      else {
        results[entry.i] = result;
        state[entry.i] = DONE;
        settled += 1;
      }
      onEvent({ type: "settled", id: c.id, result, timedOut, ms, alone, recheck, settled });
    }
    notify();
  };
  const start = (i) => {
    state[i] = RUNNING;
    for (const r of cases[i].resources ?? []) activeResources.add(r);
    // alone 的判定：启动时已有别的 case 在跑，或运行期间又有 case 启动，都不算单独执行
    const entry = { i, overlapped: running > 0 };
    for (const other of live) other.overlapped = true;
    live.add(entry);
    running += 1;
    if (cases[i].exclusive) exclusiveRunning = true;
    peak = Math.max(peak, running);
    exec(cases[i]).then(
      (out) => land(entry, out, null),
      (err) => land(entry, null, err),
    );
  };
  // 可启动判定：独占要求在跑数为 0；普通 case 要求有空槽，且声明的资源键与在跑 case 无交集
  const startable = (i) => {
    if (cases[i].exclusive) return running === 0;
    if (running >= Math.max(1, limit())) return false;
    return (cases[i].resources ?? []).every((r) => !activeResources.has(r));
  };

  try {
    while (true) {
      if (failure) throw failure;
      propagate();
      const cap = Math.max(1, limit());
      const next = exclusiveRunning ? -1 : state.findIndex((s, i) => s === READY && startable(i));
      if (next >= 0) {
        start(next);
        continue;
      }
      if (running > 0) {
        await new Promise((resolve) => {
          wake = resolve;
        });
        continue;
      }
      break;
    }
    const waitsOnPending = (c, seen) =>
      c.after.some((id) => {
        const j = at.get(id);
        if (j === undefined) return false;
        if (state[j] === PENDING) return true;
        if (state[j] !== WAITING || seen.has(j)) return false;
        seen.add(j);
        return waitsOnPending(cases[j], seen);
      });
    const stuck = cases.find((c, i) => {
      if (state[i] === DONE || state[i] === SKIPPED || state[i] === PENDING) return false;
      return !(state[i] === WAITING && waitsOnPending(c, new Set([i])));
    });
    if (stuck) {
      throw new GateFailure(
        `调度停滞：case ${stuck.id} 到不了终态`,
        `这是执行器的缺陷。临时把运行配置 tree-plant.json 的 caseConcurrency 写成 1 重跑，并把运行目录 run/ 下的 timing-<阶段>.json 与 acceptance.md 一起报告`,
      );
    }
    const pending = [];
    const blocked = [];
    const skipped = [];
    state.forEach((s, i) => {
      if (s === PENDING) pending.push(i);
      else if (s === WAITING) blocked.push(i);
      else if (s === SKIPPED) skipped.push(i);
    });
    if (pending.length) onEvent({ type: "roundEnd", settled, pending: pending.length });
    return { results, pending, blocked, skipped, peak };
  } finally {
    unsubscribe();
  }
}
