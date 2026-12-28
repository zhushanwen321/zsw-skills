/** 15a 缺陷修复批次 C1：执行器进程组终止（MPI-1/5/6）与耗时预算函数面（OOB-2/3、ATB-4/5）的回归测试 */

import assert from "node:assert/strict";
import test from "node:test";

import { runCaseProcess, runWithConcurrency } from "../lib/executor.mjs";
import { estimateSuite } from "../lib/estimate.mjs";
import { judgeHardLimit, runWithWatchdog, summarizeSuiteWall } from "../lib/timing.mjs";

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 组装最小 TestArchive 形状（estimateSuite 只读 stagedSamples.samples）。
 * @param {Array<Record<string, unknown>>} samples
 * @returns {import("../lib/types.d.ts").TestArchive}
 */
function archiveWith(samples) {
  return /** @type {import("../lib/types.d.ts").TestArchive} */ (/** @type {unknown} */ ({
    manifestRef: "m",
    profileRefs: [],
    caseIdRegistryRef: "r",
    stagedSamples: { startBlobHashes: {}, samples },
    initialRun: { status: "已完成" },
  }));
}

/** 手工最小 signal：结构满足 runWithWatchdog 的参数形状（tsc 未挂 DOM lib，不用 AbortController 全局类型） */
function manualSignal() {
  const state = /** @type {{ aborted: boolean, listener: (() => void) | null }} */ ({ aborted: false, listener: null });
  return {
    signal: {
      get aborted() { return state.aborted; },
      /** @param {"abort"} _type @param {() => void} listener */
      addEventListener(_type, listener) { state.listener = listener; },
    },
    abort() {
      state.aborted = true;
      const listener = state.listener;
      if (listener !== null) listener();
    },
  };
}

// MPI-1：SIGKILL 升级定时器曾被 settle 清掉——孙进程 trap "" TERM 后 exec 继承忽略，sh 死后组内仍活着
test("MPI-1：忽略 SIGTERM 的孙进程在 grace 到点被 SIGKILL 收尾，组内不存活且总耗时有上界", async () => {
  const run = await runCaseProcess('sh -c \'trap "" TERM; echo PID:$$_; exec sleep 5\'', { cwd: ".", timeoutMs: 300, graceMs: 1000 });
  assert.equal(run.timedOut, true, "超时只认 timedOut 标志");
  const matched = run.stdout.match(/PID:(\d+)/);
  if (matched === null) throw new Error("孙进程 pid 未回显：" + JSON.stringify(run.stdout));
  const pid = Number(matched[1]);
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.ok(run.cpuNote.includes("SIGKILL"), "cpuNote 按组存活实情输出（settle 时孙进程仍活着）：" + run.cpuNote);
  assert.ok(run.cpuRawMs === null, "超时终止 = CPU 计量缺失");
  // grace（1000ms，从超时点起算）+ 余量内必须死：升级定时器不再被 settle 清掉
  const deadline = Date.now() + 4000;
  let alive = true;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { alive = false; break; }
    await sleep(25);
  }
  assert.equal(alive, false, "孙进程在 grace 后必须死亡（SIGKILL 升级未被 settle 取消）");
  assert.ok(run.wallMs < 5000, "总耗时有上界（不永生），实测 " + run.wallMs + "ms");
});

// MPI-5：超时 / spawn 失败要结构化透出，调用方不再拿 stderr 文本猜
test("MPI-5：timedOut / spawnFailed 结构化透出（超时命令、起不来的命令、正常命令三分）", async () => {
  const timeout = await runCaseProcess("sleep 2", { cwd: ".", timeoutMs: 200, graceMs: 300 });
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.exitCode, null);
  assert.equal(timeout.spawnFailed, false);
  const spawnFail = await runCaseProcess("echo hi", { cwd: "/tmp/trellis-c1-no-such-dir-XYZ", timeoutMs: 2000 });
  assert.equal(spawnFail.spawnFailed, true, "命令起不来（cwd 不存在 → spawn error）= spawnFailed");
  assert.equal(spawnFail.exitCode, null);
  assert.equal(spawnFail.timedOut, false);
  const ok = await runCaseProcess('node -e ""', { cwd: ".", timeoutMs: 5000 });
  assert.equal(ok.timedOut, false);
  assert.equal(ok.spawnFailed, false);
  assert.equal(ok.exitCode, 0);
});

// MPI-6：CPU 计量缺失不能静默通过——cpuRawMs = null 如实透出，cpuNote 进返回对象
test("MPI-6：计量正常时 cpuRawMs 与 cpuMs 同值且 cpuNote 为空；计量缺失时 cpuRawMs = null、cpuNote 非空", async () => {
  const ok = await runCaseProcess('node -e ""', { cwd: ".", timeoutMs: 5000 });
  assert.equal(typeof ok.cpuRawMs, "number", "times 可解析且组消亡 → 净 CPU 非空");
  assert.equal(ok.cpuRawMs, ok.cpuMs, "透出的 cpuRawMs 是已扣 runner 基线的净 CPU，与 cpuMs 同值");
  assert.ok(ok.cpuRawMs !== null && ok.cpuRawMs >= 0);
  assert.equal(ok.cpuNote, "");
  const missing = await runCaseProcess("sleep 2", { cwd: ".", timeoutMs: 200, graceMs: 300 });
  assert.equal(missing.timedOut, true);
  assert.ok(missing.cpuRawMs === null, "超时终止 times 未输出 → 计量缺失透出 null");
  assert.ok(missing.cpuNote !== "", "cpuNote 进返回对象（不再只写 stderr）");
  assert.equal(missing.cpuMs, 0, "既有语义保持：计量缺失 cpuMs = 0，判罚归 cli 批次");
});

// OOB-3：非法超时 / 并发度入口抛参数错误，绝不进 setTimeout；null = 显式不限时、上限边界值合法
test("OOB-3：runCaseProcess / runWithConcurrency 非法参数拒；null 不限时与 2147483647 边界合法；结果数组无空洞", async () => {
  for (const bad of [-1, 0, NaN, Infinity, 2147483648]) {
    await assert.rejects(() => runCaseProcess("echo hi", { cwd: ".", timeoutMs: bad }), /参数错误.*timeoutMs/);
  }
  await assert.rejects(() => runCaseProcess("echo hi", { cwd: ".", timeoutMs: 500, graceMs: -5 }), /参数错误.*graceMs/);
  const edge = await runCaseProcess("echo hi", { cwd: ".", timeoutMs: 2147483647 });
  assert.equal(edge.exitCode, 0, "上限边界值合法（命令先完成，超时定时器被清）");
  const unlimited = await runCaseProcess("echo hi", { cwd: ".", timeoutMs: null });
  assert.equal(unlimited.exitCode, 0, "null = 显式不限时");
  for (const badLimit of [NaN, 0, -2, 1.5]) {
    await assert.rejects(() => runWithConcurrency([async () => 1], badLimit), /参数错误.*limit/);
  }
  assert.deepEqual(await runWithConcurrency([async () => 1, async () => 2, async () => 3, async () => 4], 2), [1, 2, 3, 4], "limit < 任务数时每个索引仍恰好填一次");
  assert.deepEqual(await runWithConcurrency([], 3), []);
});

// OOB-3：runWithWatchdog 参数校验 + 取消语义（支持 AbortSignal 形状的 signal；超时不终止任务，rejection 经 onError 透出）
test("OOB-3：runWithWatchdog 非法 limitMs 拒；超时只返回标记；signal 可中止；超时后 task rejection 经 onError 显式透出", async () => {
  for (const bad of [0, -1, NaN, Infinity]) {
    await assert.rejects(() => runWithWatchdog(bad, async () => {}), /参数错误.*limitMs/);
  }
  const wd = await runWithWatchdog(50, async () => { await sleep(300); });
  assert.equal(wd.timedOut, true);
  assert.equal(wd.aborted, false);
  const ms = manualSignal();
  const abortedWd = runWithWatchdog(10_000, async () => { await sleep(200); }, { signal: ms.signal });
  setTimeout(() => { ms.abort(); }, 20);
  const wdAbort = await abortedWd;
  assert.equal(wdAbort.timedOut, true, "timedOut = 看门狗到期或 signal 中止（先到者）");
  assert.equal(wdAbort.aborted, true);
  await assert.rejects(() => runWithWatchdog(5000, async () => { throw new Error("boom-early"); }), /boom-early/, "未超时时 task rejection 原样传播");
  const errors = /** @type {unknown[]} */ ([]);
  await runWithWatchdog(30, async () => { await sleep(120); throw new Error("late-boom"); }, { onError: (err) => { errors.push(err); } });
  const early = await runWithWatchdog(30, async () => { await sleep(5); });
  assert.equal(early.timedOut, false, "task 先完成 = 不超时");
  await sleep(150);
  assert.equal(errors.length, 1, "超时后 task rejection 不静默吞，经 onError 显式透出");
  assert.match(String(errors[0] instanceof Error ? errors[0].message : errors[0]), /late-boom/);
});

// OOB-2：estimateSuite 只取成功样本、按 measuredAt 取最新（并列取靠后者）、预估口径 = cpuMs 不掺墙钟
test("OOB-2：estimateSuite 成功样本过滤 + measuredAt 取新 + cpuMs 口径；command 非法抛参数错误", async () => {
  const command = "node --test test/a.test.mjs";
  const est = await estimateSuite(archiveWith([
    { sampleId: "ok1", command, codeHash: "h", result: "通过", cpuMs: 100, wallMs: 120, measuredAt: "2026-12-28T01:00:00Z", sourceRunId: "r1" },
    { sampleId: "fail2", command, codeHash: "h", result: "断言失败", cpuMs: 20, wallMs: 9000, measuredAt: "2026-12-28T02:00:00Z", sourceRunId: "r2" },
    { sampleId: "ok3", command, codeHash: "h", result: "通过", cpuMs: 300, wallMs: 50, measuredAt: "2026-12-28T03:00:00Z", sourceRunId: "r3" },
  ]), command);
  assert.equal(est.estimatedMs, 300, "取最新成功样本 ok3 的 cpuMs（不取失败样本 9000，不掺墙钟 50）");
  assert.equal(est.source, "archive:ok3");
  const tie = await estimateSuite(archiveWith([
    { sampleId: "t1", command: "c", codeHash: "h", result: "通过", cpuMs: 10, wallMs: 10, measuredAt: "2026-12-28T01:00:00Z", sourceRunId: "r1" },
    { sampleId: "t2", command: "c", codeHash: "h", result: "通过", cpuMs: 20, wallMs: 20, measuredAt: "2026-12-28T01:00:00Z", sourceRunId: "r2" },
  ]), "c");
  assert.equal(tie.source, "archive:t2", "measuredAt 并列取数组靠后者");
  const allFail = await estimateSuite(archiveWith([
    { sampleId: "f1", command: "c", codeHash: "h", result: "超时", cpuMs: 5, wallMs: 5, measuredAt: "2026-12-28T01:00:00Z", sourceRunId: "r1" },
  ]), "c");
  assert.equal(allFail.source.startsWith("default:"), true, "无成功样本 = 缺省，不拿失败样本顶数");
  for (const bad of /** @type {unknown[]} */ (["", "   ", undefined, null, 42])) {
    await assert.rejects(() => estimateSuite(null, /** @type {string} */ (bad)), /参数错误.*command/);
  }
});

// OOB-2：judgeHardLimit NaN 静默放行杜绝；summarizeSuiteWall 不让 NaN 进求和
test("OOB-2：judgeHardLimit 拒 NaN / 负数；summarizeSuiteWall 拒非法样本不出 NaN", async () => {
  assert.equal(judgeHardLimit(400).blocked, false);
  assert.equal(judgeHardLimit(600).blocked, true);
  for (const bad of [NaN, -5, Infinity]) {
    assert.throws(() => judgeHardLimit(bad), /参数错误.*cpuMs/);
  }
  const totals = await summarizeSuiteWall([
    { estimatedMs: 100, cpuMs: 80, wallMs: 120 },
    { estimatedMs: 50, cpuMs: 60, wallMs: 70 },
  ]);
  assert.deepEqual(totals, { estimatedTotalMs: 150, wallTotalMs: 190, cpuTotalMs: 140 });
  await assert.rejects(() => summarizeSuiteWall([{ estimatedMs: 1, cpuMs: 2, wallMs: NaN }]), /参数错误.*wallMs/);
  await assert.rejects(() => summarizeSuiteWall(/** @type {Array<{ estimatedMs: number, cpuMs: number, wallMs: number }>} */ (/** @type {unknown} */ ([{ estimatedMs: 1 }]))), /参数错误.*wallMs/);
  await assert.rejects(() => summarizeSuiteWall([{ estimatedMs: NaN, cpuMs: 1, wallMs: 1 }]), /参数错误.*estimatedMs/);
});
