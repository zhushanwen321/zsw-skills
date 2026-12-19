// 执行器完整形态：times 输出解析（正常值与 unknown）、五路 stdio 包装的真实进程行为、层序执行
//（同层受控并发、资源键互斥、层末集成钩子）、notImplemented 不计通过、caseMs 双口径字段。
// 只驱动本模块（lib/executor.mjs）。真实进程与等待用例都取最小可行等待值，单条不超过 1 秒。

import assert from "node:assert/strict";
import { test } from "node:test";
import { CPU_WRAPPER, DEFAULT_CONCURRENCY, parseTimesCpuMs, runLayers, runWithTimes } from "../lib/executor.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
