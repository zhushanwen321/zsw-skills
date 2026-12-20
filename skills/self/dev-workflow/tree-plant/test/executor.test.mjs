// 执行器完整形态：times 输出解析（正常值与 unknown）、五路 stdio 包装的真实进程行为、层序执行
//（同层受控并发、资源键互斥、层末集成钩子）、notImplemented 不计通过、caseMs 双口径字段。
// 只驱动本模块（lib/executor.mjs）。真实进程与等待用例都取最小可行等待值，单条不超过 1 秒。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { CPU_WRAPPER, DEFAULT_CONCURRENCY, EOF_GRACE_MS, parseTimesCpuMs, resolveEofGraceMs, runLayers, runWithTimes } from "../lib/executor.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("TP_GRACE_MS 环境覆盖：未设/空 → 缺省 500；正整数透传；非法值（0/负/小数/非数）不静默回落而是出声", async () => {
  assert.deepEqual(resolveEofGraceMs({}), { ok: true, ms: EOF_GRACE_MS });
  assert.deepEqual(resolveEofGraceMs({ TP_GRACE_MS: "" }), { ok: true, ms: EOF_GRACE_MS }, "空串按未设");
  assert.deepEqual(resolveEofGraceMs({ TP_GRACE_MS: " 1200 " }), { ok: true, ms: 1200 });
  for (const bad of ["0", "-5", "1.5", "abc", "500ms"]) {
    const r = resolveEofGraceMs({ TP_GRACE_MS: bad });
    assert.equal(r.ok, false, `TP_GRACE_MS=${JSON.stringify(bad)} 应非法`);
    assert.ok(r.problem.startsWith(`TP_GRACE_MS 非法（收到 ${JSON.stringify(bad)}）——须为正整数毫秒`), r.problem);
  }
  // runWithTimes 对非法值不起进程直接返回失败（status null + cpuNote 指向恢复动作），不静默用缺省值
  const prev = process.env.TP_GRACE_MS;
  process.env.TP_GRACE_MS = "abc";
  try {
    const bad = await runWithTimes("true", { timeoutMs: 5000 });
    assert.equal(bad.status, null);
    assert.match(bad.cpuNote, /TP_GRACE_MS 非法（收到 "abc"）/);
    assert.equal(bad.configProblem, bad.cpuNote);
  } finally {
    if (prev === undefined) delete process.env.TP_GRACE_MS;
    else process.env.TP_GRACE_MS = prev;
  }
  // 显式 eofGraceMs 选项优先于环境变量（gate 透传形态）
  const ok = await runWithTimes("exit 3", { timeoutMs: 5000, eofGraceMs: 10 });
  assert.equal(ok.status, 3);
});

test("times 解析：三种 shell 的位数形态都归一到毫秒", () => {
  // bash 3.2：3 位小数
  assert.equal(parseTimesCpuMs("\t0m0.001s 0m0.002s\n\t0m0.164s 0m0.007s\n"), 171);
  // dash：6 位小数
  assert.equal(parseTimesCpuMs("0m0.000000s 0m0.000000s\n0m0.170000s 0m0.010000s\n"), 180);
  // zsh：2 位小数
  assert.equal(parseTimesCpuMs("0m0.00s 0m0.00s\n0m0.16s 0m0.01s\n"), 170);
});

test("times 解析：分位要乘 60", () => {
  assert.equal(parseTimesCpuMs("0m0.001s 0m0.001s\n0m0.001s 1m2.500s\n"), 62501);
});

test("times 解析：值不足四个或非 times 输出一律 unknown", () => {
  assert.equal(parseTimesCpuMs(""), "unknown");
  assert.equal(parseTimesCpuMs("0m0.1s 0m0.1s\n0m0.1s"), "unknown");
  assert.equal(parseTimesCpuMs("hello world"), "unknown");
  assert.equal(parseTimesCpuMs(undefined), "unknown");
});

test("CPU_WRAPPER 形态与 D3 定稿一致", () => {
  assert.equal(CPU_WRAPPER, '( _tp="$1"; shift; eval "$_tp" ) 2>&4 3>&- 4>&-; st=$?; times 1>&3; exit $st');
});

test("包装执行：退出码透传且 cpuMs 是数字（fd3 有 times）", async () => {
  const r = await runWithTimes("exit 3", { timeoutMs: 5000 });
  assert.equal(r.status, 3);
  assert.equal(r.timedOut, false);
  assert.equal(typeof r.cpuMs, "number");
});

test("包装执行：stdout 走 fd1、命令 stderr 走 fd4、wrapper 诊断不混入", async () => {
  const r = await runWithTimes("echo out; echo err 1>&2", { timeoutMs: 5000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "out\n");
  assert.equal(r.stderr, "err\n");
});

test("包装执行：超时按进程组终止，times 缺失记 unknown", async () => {
  const r = await runWithTimes("sleep 5", { timeoutMs: 200, graceMs: 100 });
  assert.equal(r.status, null);
  assert.equal(r.timedOut, true);
  assert.equal(r.cpuMs, "unknown");
  assert.match(r.cpuNote, /times 未输出/);
});

test("runLayers：notImplemented 节点不执行、被报出、不计通过", async () => {
  const calls = [];
  const layers = [
    [{ id: "a", goal: "g", status: "notImplemented" }, { id: "b", goal: "g", status: "notImplemented" }],
    [{ id: "c", goal: "g", status: "notImplemented" }],
  ];
  const r = await runLayers(layers, { executeNode: (n) => calls.push(n.id) });
  assert.deepEqual(r.order, ["a", "b", "c"]);
  assert.deepEqual(r.notImplemented, ["a", "b", "c"]);
  assert.deepEqual(r.executed, []);
  assert.deepEqual(calls, []);
  assert.equal(r.passed, false);
});

test("runLayers：未标记节点走缺省处理器，执行即失败（G2）", async () => {
  const r = await runLayers([[{ id: "a", goal: "g" }]]);
  assert.equal(r.executed.length, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].id, "a");
  assert.match(r.failed[0].message, /业务逻辑未实现/);
  assert.equal(r.passed, false);
});

test("runLayers：注入且通过层末集成核对时全层序执行，全绿才 passed", async () => {
  const calls = [];
  const integrated = [];
  const layers = [
    [{ id: "a", goal: "g" }, { id: "b", goal: "g" }],
    [{ id: "c", goal: "g" }],
  ];
  const r = await runLayers(layers, {
    executeNode: async (n) => { calls.push(n.id); },
    integrateLayer: (nodes, outcome) => { integrated.push([nodes.map((n) => n.id), outcome.index]); },
  });
  assert.deepEqual(calls, ["a", "b", "c"]);
  assert.deepEqual(integrated, [[['a', 'b'], 0], [['c'], 1]]);
  assert.deepEqual(r.executed, ["a", "b", "c"]);
  assert.deepEqual(r.notImplemented, []);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.layers.map((l) => l.status), ["passed", "passed"]);
  assert.equal(r.passed, true);
});

test("runLayers：缺省集成核对器执行即失败（G2），下一层被拦截", async () => {
  const calls = [];
  const layers = [[{ id: "a", goal: "g" }], [{ id: "c", goal: "g" }]];
  const r = await runLayers(layers, { executeNode: (n) => { calls.push(n.id); } });
  assert.deepEqual(calls, ["a"]);
  assert.equal(r.layers[0].status, "failed");
  assert.match(r.layers[0].problem, /集成/);
  assert.match(r.layers[0].problem, /未注入/);
  assert.equal(r.layers[1].status, "blocked");
  assert.deepEqual(r.unexecuted, ["c"]);
  assert.equal(r.passed, false);
  assert.ok(r.reasons.some((x) => x.includes("集成")));
});

test("runLayers：注入的集成核对失败同样拦截下一层，核对器拿到层执行结果", async () => {
  const calls = [];
  const layers = [[{ id: "a", goal: "g" }], [{ id: "c", goal: "g" }]];
  const r = await runLayers(layers, {
    executeNode: (n) => { calls.push(n.id); },
    integrateLayer: (nodes, outcome) => { throw new Error(`真实时序没对上（执行了 ${outcome.executed.join(",")}）`); },
  });
  assert.match(r.layers[0].problem, /层末集成核对失败：真实时序没对上（执行了 a）/);
  assert.deepEqual(r.unexecuted, ["c"]);
  assert.deepEqual(r.executed, ["a"]);
  assert.equal(r.passed, false);
});

test("runLayers：层内有失败时不调集成核对（层没完成），直接拦截下一层", async () => {
  let integrated = 0;
  const layers = [[{ id: "a", goal: "g" }, { id: "b", goal: "g" }], [{ id: "c", goal: "g" }]];
  const r = await runLayers(layers, {
    executeNode: (n) => { if (n.id === "a") throw new Error("boom"); },
    integrateLayer: () => { integrated += 1; },
  });
  assert.equal(integrated, 0);
  assert.match(r.layers[0].problem, /节点 a 失败：boom/);
  assert.deepEqual(r.executed, ["b"]);
  assert.deepEqual(r.unexecuted, ["c"]);
  assert.equal(r.passed, false);
});

test("runLayers：单节点失败不阻断同层后续节点，failed 逐条带 id", async () => {
  const layers = [[{ id: "a", goal: "g" }, { id: "b", goal: "g" }]];
  const r = await runLayers(layers, {
    executeNode: (n) => { if (n.id === "a") throw new Error("boom"); },
  });
  assert.deepEqual(r.executed, ["b"]);
  assert.deepEqual(r.failed, [{ id: "a", message: "boom" }]);
  assert.equal(r.passed, false);
});

test("runLayers：混合形态——一个 notImplemented 就让整体不计通过", async () => {
  const layers = [[{ id: "a", goal: "g" }, { id: "b", goal: "g", status: "notImplemented" }]];
  const r = await runLayers(layers, { executeNode: () => {} });
  assert.deepEqual(r.executed, ["a"]);
  assert.deepEqual(r.notImplemented, ["b"]);
  assert.equal(r.passed, false);
});

test("runLayers：被拦截层的 notImplemented 标记全局计入（C3），分类上标记优先于未执行", async () => {
  const layers = [
    [{ id: "a", goal: "g" }],
    [{ id: "m", goal: "承接 a", status: "notImplemented" }, { id: "c", goal: "承接 a" }],
  ];
  const r = await runLayers(layers, {
    executeNode: () => {},
    integrateLayer: () => { throw new Error("真实集成未过"); },
  });
  assert.deepEqual(r.notImplemented, ["m"]);
  assert.deepEqual(r.unexecuted, ["c"]);
  assert.equal(r.layers[1].status, "blocked");
  assert.ok(r.reasons.some((x) => x.includes("未实现")));
  assert.equal(r.passed, false);
});

test("runLayers：标记节点不执行、不进 caseMs；失败节点墙钟仍记账", async () => {
  const layers = [
    [{ id: "a", goal: "g" }, { id: "boom", goal: "g" }, { id: "m", goal: "g", status: "notImplemented" }],
    [{ id: "c", goal: "g" }],
  ];
  const r = await runLayers(layers, {
    executeNode: (n) => { if (n.id === "boom") throw new Error("x"); },
    integrateLayer: () => { throw new Error("no"); },
  });
  assert.deepEqual(r.caseMs.map((row) => row.id), ["a", "boom"]);
  for (const row of r.caseMs) {
    assert.equal(typeof row.ms, "number");
    assert.ok(row.ms >= 0);
    assert.ok(row.cpuMs === "unknown" || typeof row.cpuMs === "number");
  }
});

test("同层并发：并发度 2 限制同时在跑的节点数为 2", async () => {
  let inside = 0;
  let peak = 0;
  const layers = [[
    { id: "n1", goal: "g" }, { id: "n2", goal: "g" }, { id: "n3", goal: "g" }, { id: "n4", goal: "g" },
  ]];
  const r = await runLayers(layers, {
    concurrency: 2,
    executeNode: async () => { inside += 1; peak = Math.max(peak, inside); await sleep(25); inside -= 1; },
    integrateLayer: () => {},
  });
  assert.equal(peak, 2);
  assert.equal(r.layers[0].peak, 2);
  assert.deepEqual(r.executed, ["n1", "n2", "n3", "n4"]);
  assert.equal(r.passed, true);
});

test("同层并发：缺省并发度 3（DEFAULT_CONCURRENCY）", async () => {
  let inside = 0;
  let peak = 0;
  const nodes = Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, goal: "g" }));
  const r = await runLayers([nodes], {
    executeNode: async () => { inside += 1; peak = Math.max(peak, inside); await sleep(25); inside -= 1; },
    integrateLayer: () => {},
  });
  assert.equal(DEFAULT_CONCURRENCY, 3);
  assert.equal(peak, 3);
  assert.equal(r.layers[0].peak, 3);
});

test("资源键互斥：同键节点层内串行、异键节点可并行", async () => {
  const spans = new Map();
  const layers = [[
    { id: "a", goal: "g", resources: ["db"] },
    { id: "b", goal: "g", resources: ["db"] },
    { id: "c", goal: "g", resources: ["other"] },
  ]];
  const r = await runLayers(layers, {
    concurrency: 3,
    executeNode: async (n) => { const start = Date.now(); await sleep(25); spans.set(n.id, { start, end: Date.now() }); },
  });
  const { a, b, c } = Object.fromEntries(spans);
  assert.ok(b.start >= a.end || a.start >= b.end, `同键节点重叠了：a=[${a.start},${a.end}] b=[${b.start},${b.end}]`);
  assert.ok(c.start < a.end, `异键节点没有与 a 并行（调度器把无键冲突的节点也串行化了）：a=[${a.start},${a.end}] c=[${c.start},${c.end}]`);
  assert.deepEqual(r.executed, ["a", "b", "c"]);
});

test("资源键：同键节点在键释放后继续执行（互斥不吞节点）", async () => {
  const layers = [[{ id: "a", goal: "g", resources: ["db"] }, { id: "b", goal: "g", resources: ["db"] }]];
  const r = await runLayers(layers, { concurrency: 2, executeNode: () => {}, integrateLayer: () => {} });
  assert.deepEqual(r.executed, ["a", "b"]);
  assert.equal(r.passed, true);
});

test("执行记录双口径：cpuMs 按 executeNode 回传记账，非法值记 unknown 并注明", async () => {
  const layers = [[
    { id: "w1", goal: "g" }, { id: "w2", goal: "g" }, { id: "w3", goal: "g" }, { id: "w4", goal: "g" },
  ]];
  const r = await runLayers(layers, {
    executeNode: (n) => {
      if (n.id === "w1") return { cpuMs: 42 };
      if (n.id === "w2") return { cpuMs: "unknown", cpuNote: "进程组残留成员" };
      if (n.id === "w3") return { cpuMs: -5 };
      if (n.id === "w4") throw new Error("boom");
      return undefined;
    },
  });
  const rows = Object.fromEntries(r.caseMs.map((row) => [row.id, row]));
  assert.equal(rows.w1.cpuMs, 42);
  assert.equal(rows.w2.cpuMs, "unknown");
  assert.equal(rows.w2.cpuNote, "进程组残留成员");
  assert.equal(rows.w3.cpuMs, "unknown");
  assert.match(rows.w3.cpuNote, /cpuMs 非法/);
  assert.equal(rows.w4.cpuMs, "unknown"); // 失败节点 CPU 无从测得，墙钟照记
  for (const row of r.caseMs) {
    assert.equal(typeof row.ms, "number");
    assert.ok(row.ms >= 0);
    assert.ok(row.cpuMs === "unknown" || typeof row.cpuMs === "number");
  }
  assert.deepEqual(r.failed, [{ id: "w4", message: "boom" }]);
});

test("runLayers：并发度参数非法直接拒绝", async () => {
  await assert.rejects(
    () => runLayers([[{ id: "a", goal: "g" }]], { executeNode: () => {}, concurrency: 0 }),
    /并发度/,
  );
  await assert.rejects(
    () => runLayers([[{ id: "a", goal: "g" }]], { executeNode: () => {}, concurrency: 2.5 }),
    /并发度/,
  );
});

test("runLayers：resources 非字符串数组在任何节点执行前拒绝", async () => {
  const ran = [];
  await assert.rejects(
    () => runLayers([[{ id: "a", goal: "g", resources: "db" }, { id: "b", goal: "g" }]], { executeNode: (n) => { ran.push(n.id); } }),
    /resources/,
  );
  assert.deepEqual(ran, []); // 预检挡在执行前，节点没被派发
});

// ---- 修剪修复回归（G2-01/G2-02/G2-03）----

test("G2-01：逃逸后代握住 stdout/stderr 时返回仍有上界（exit + EOF 宽限 + SIGKILL），CPU 记 unknown", async () => {
  // 命令自身立即退出，detach 的 holder 握住 fd1/fd2 → close 永不到达；修复前实测挂 6s+（holder sleep 777）
  const timeoutMs = 1000;
  const graceMs = 300;
  const { EOF_GRACE_MS, runWithTimes } = await import("../lib/executor.mjs");
  let watchdog = null;
  try {
    const t0 = Date.now();
    const r = await Promise.race([
      runWithTimes(`node -e 'require("node:child_process").spawn("sleep",["777"],{stdio:["ignore","inherit","inherit"],detached:true}).unref()'`, { timeoutMs, graceMs }),
      new Promise((_, rej) => { watchdog = setTimeout(() => rej(new Error("G2-01 回归：runWithTimes 未在承诺上界内返回")), timeoutMs + graceMs + EOF_GRACE_MS + 3000); }),
    ]);
    const took = Date.now() - t0;
    assert.ok(took < timeoutMs + graceMs + EOF_GRACE_MS + 2000, `返回耗时 ${took}ms 超出承诺上界附近`);
    assert.equal(r.cpuMs, "unknown", `逃逸后代的 CPU 不进 times，须记 unknown，实测 ${JSON.stringify(r.cpuMs)}`);
  } finally {
    if (watchdog !== null) clearTimeout(watchdog); // 不清会拖住事件循环直到触发（实测拖慢 4.8s）
    execFileSync("pkill", ["-f", "sleep 777"], { timeout: 3000 });
  }
});

test("G2-02：后台短命子进程（未被 sh 等待）不产生可信 CPU 数字——组在 close 时仍有成员即 unknown", async () => {
  const { runWithTimes } = await import("../lib/executor.mjs");
  const burn = `const t=Date.now();while(Date.now()-t<80);`;
  const r = await runWithTimes(`node -e '${burn}' >/dev/null 2>&1 & exit 0`, { timeoutMs: 10000 });
  assert.equal(r.cpuMs, "unknown", `后台化未被等待的子进程烧了 CPU 但 times 不含它，须 unknown（修复前记 0 可信），实测 ${JSON.stringify(r.cpuMs)}`);
  assert.equal(r.groupResidue, true);
  assert.match(r.cpuNote ?? "", /未被|不进 times/);
});

test("G2-03：runLayers nodeTimeoutMs——永不 resolve 的节点超时判 failed，drain 可结束，后续层拦截", async () => {
  const { runLayers } = await import("../lib/executor.mjs");
  const t0 = Date.now();
  const r = await runLayers(
    [[{ id: "hang", goal: "g" }], [{ id: "after", goal: "承接 hang" }]],
    { executeNode: () => new Promise(() => {}), nodeTimeoutMs: 100 },
  );
  assert.ok(Date.now() - t0 < 3000, `drain ${Date.now() - t0}ms 才返回（须 ≈ nodeTimeoutMs）`);
  assert.equal(r.layers[0].status, "failed");
  assert.equal(r.layers[1].status, "blocked");
  assert.equal(r.failed[0]?.id, "hang");
  assert.match(r.failed[0]?.message ?? "", /nodeTimeoutMs/);
  assert.deepEqual(r.unexecuted, ["after"]);
  assert.equal(r.passed, false);
});

test("G2-03：迟到落地不重复记账（超时判 failed 后底层才 resolve，结果不再改判）", async () => {
  const { runLayers } = await import("../lib/executor.mjs");
  // 最小可行对：超时 50ms 判失败、底层 150ms 才落地——超时须早于落地才能证明迟到不改判
  const r = await runLayers(
    [[{ id: "slow", goal: "g" }]],
    { executeNode: () => new Promise((res) => setTimeout(() => res({ cpuMs: 5 }), 150)), nodeTimeoutMs: 50 },
  );
  assert.equal(r.failed.length, 1);
  assert.equal(r.executed.length, 0);
  assert.equal(r.caseMs.filter((x) => x.id === "slow").length, 1);
});

test("G2-03：nodeTimeoutMs 非法值直接拒绝", async () => {
  const { runLayers } = await import("../lib/executor.mjs");
  for (const bad of [0, -1, 2.5, "300"]) {
    await assert.rejects(
      () => runLayers([[{ id: "a", goal: "g" }]], { executeNode: () => {}, nodeTimeoutMs: bad }),
      /nodeTimeoutMs/,
      `nodeTimeoutMs=${JSON.stringify(bad)} 应红`,
    );
  }
});
