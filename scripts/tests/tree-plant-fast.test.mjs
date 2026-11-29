// tree-plant 快速单测组（目标 <4 秒）：进程内的纯函数与调度/控制器逻辑 + 无 git 夹具的执行器冒烟。
// 与 tree-plant-v1.test.mjs（makeFixture + runCli 的集成测试）分层：本文件不起 git 仓、不派 CLI 子进程
// （例外：执行器冒烟直接跑真子进程与一次 node 脚本进程），全量回归仍由 npm test 覆盖两个文件。
// 5.0.0 起测试只驱动开发版技能：目录名单源在 scripts/tests/tree-plant-skill-dir.mjs（SKILL_DIR）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SKILL_DIR } from "./tree-plant-skill-dir.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_ROOT = path.join(REPO, "skills/self/dev-workflow", SKILL_DIR);
const CASES_FILE = path.join(SKILL_ROOT, "tree-plant-cases.mjs");

const {
  GateFailure,
  createAdaptiveController,
  createSystemSampler,
  eligibleForRecheck,
  parseCaseConcurrency,
  planOrder,
  runCommand,
  runConcurrent,
  validateConstraints,
} = await import(pathToFileURL(CASES_FILE).href);

/** 每次运行唯一的 sleep 标记时长：进程表核对只认自己的标记，两个会话同跑不会互认对方的进程 */
const markerMs = (base) => (base + Math.random()).toFixed(3);

// ---------- 并发度配置 ----------

test("并发度配置的取值：不写 = 固定 1（串行），只有显式 auto 才自适应，≥1 的整数是固定并发度，其余原样报回", () => {
  assert.deepEqual([parseCaseConcurrency(undefined), parseCaseConcurrency("auto"), parseCaseConcurrency(1), parseCaseConcurrency(7)], [
    { mode: "fixed", value: 1 },
    { mode: "auto", value: null },
    { mode: "fixed", value: 1 },
    { mode: "fixed", value: 7 },
  ]);
  for (const bad of [0, -3, 2.5, "2", "Auto", " auto", null, true, {}, []]) {
    assert.throws(
      () => parseCaseConcurrency(bad),
      (err) => err instanceof GateFailure
        && /^\.tree-plant\.json 的 caseConcurrency 非法（收到 .+）$/.test(err.message)
        && err.hint === `写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）`,
      String(bad),
    );
  }
  // 报回去的是原值：字符串带引号，与写进 JSON 的样子一致
  for (const [bad, received] of [["2", '"2"'], [null, "null"], [{}, "{}"]]) {
    assert.throws(() => parseCaseConcurrency(bad), (err) => err.message === `.tree-plant.json 的 caseConcurrency 非法（收到 ${received}）`);
  }
});

// ---------- 并发约束校验（validateConstraints 已导出：错误矩阵在进程内逐条断言 message 与 hint 全等） ----------

test("前置校验六类错误矩阵：引用不存在的编号、自引用、成环、跨关联列、重复编号、记号笔误——消息与修复提示逐字断言", () => {
  const row = (id, tag, after = []) => ({ id, tag, after, exclusive: false });
  const cases = [
    {
      name: "引用不存在的编号",
      rows: [row("C1", "leaf", ["C9"])],
      message: "case C1 的并发约束引用了不存在的编号：C9",
      hint: "改成 acceptance.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占",
    },
    { name: "自引用", rows: [row("C1", "leaf", ["C1"])], message: "case C1 的并发约束引用了自己", hint: "改成 acceptance.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占" },
    { name: "两条 case 互为前置（成环）", rows: [row("C1", "leaf", ["C2"]), row("C2", "leaf", ["C1"])], message: "并发约束存在循环：C1 → C2 → C1", hint: "去掉环上的一条前置" },
    { name: "跨关联列", rows: [row("T1", "trunk"), row("B2", "save", ["T1"])], message: "case B2 的前置 T1 不在同一个关联列（B2 关联 save，T1 关联 trunk）", hint: "把前置改到同一个关联列，或让本条 case 自己准备状态" },
    { name: "重复编号（全表生效）", rows: [row("C1", "leaf"), row("C1", "leaf")], message: "acceptance 表存在重复编号：C1", hint: "编号须唯一且全表生效——给每条 case 一个独立编号；前置按编号匹配，重复会让前置指向两行、结果按编号回填互相覆盖" },
    { name: "记号笔误（独占运行）", rows: [row("C1", "leaf", ["独占运行"])], message: "case C1 的并发约束引用了不存在的编号：独占运行", hint: "改成 acceptance.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占" },
    { name: "同一条 case 的两个问题一起报，用「；」连接", rows: [row("C1", "leaf", ["C1", "C9"])], message: "case C1 的并发约束引用了自己；case C1 的并发约束引用了不存在的编号：C9", hint: "改成 acceptance.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占" },
  ];
  for (const c of cases) {
    const problem = validateConstraints(c.rows);
    assert.ok(problem, `${c.name}：应报出问题`);
    assert.equal(problem.message, c.message, c.name);
    assert.equal(problem.hint, c.hint, c.name);
  }
  // 合法表不报问题（缺省分支：无前置、同列前置、独占记号）
  assert.equal(validateConstraints([row("T1", "trunk"), row("C1", "leaf"), row("C2", "leaf", ["C1"]), row("X1", "leaf", [], true)]), null);
});

// ---------- 独占复验的触发条件 ----------

test("复验的触发条件：超时终止的不复验，单独执行过的不复验，其余未通过的复验", () => {
  const failed = { pass: false, exit: 1 };
  assert.equal(eligibleForRecheck(failed, false), true);
  assert.equal(eligibleForRecheck({ pass: false, exit: null }, false), false, "退出码为 null = 超时终止");
  assert.equal(eligibleForRecheck(failed, true), false, "单独执行还红，与并发无关");
  assert.equal(eligibleForRecheck({ pass: true, exit: 0 }, false), false);
});

// ---------- 调度循环（假执行器） ----------
// 循环不再前进的回归表现为挂死而不是转红：驱动调度循环的每条测试都带超时，挂死才会被报成失败

/** 假执行器：started 记下启动顺序；finish(id, pass, exit) 让那条 case 以给定结果结束 */
function fakeExec() {
  const started = [];
  const gates = new Map();
  const exec = (c) => new Promise((resolve) => {
    started.push(c.id);
    gates.set(c.id, resolve);
  });
  const finish = (id, pass = true, exit = pass ? 0 : 1) => gates.get(id)({ result: { id, pass, exit, verdicts: [], outputTail: "" }, timedOut: exit === null, ms: 1 });
  return { exec, started, finish };
}
const theCase = (id, after = [], exclusive = false, resources = []) => ({ id, after, exclusive, resources });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("调度循环：results 按表行序下标写回，不按完成顺序；一条未通过时其余照常跑完", { timeout: 5000 }, async () => {
  const x = fakeExec();
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("C")], { exec: x.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"]);
  x.finish("C");
  // A 超时终止（退出码 null）：不复验，直接到终态
  x.finish("A", false, null);
  x.finish("B");
  const out = await run;
  assert.deepEqual(out.results.map((r) => [r.id, r.pass]), [["A", false], ["B", true], ["C", true]]);
  assert.deepEqual([out.peak, out.pending, out.blocked, out.skipped], [3, [], [], []]);
});

test("调度循环：并发度调低时不打断在跑的 case，只是暂不启动新的；生效并发度变了就叫醒等待中的循环", { timeout: 5000 }, async () => {
  let cap = 3;
  let notify = null;
  const x = fakeExec();
  const options = {
    exec: x.exec,
    limit: () => cap,
    subscribe: (fn) => {
      notify = fn;
      return () => {};
    },
  };
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("C"), theCase("D"), theCase("E")], options);
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"]);
  // 调低到 1：在跑的三条不打断；结束后只要还有在跑的就不再启动
  cap = 1;
  x.finish("A");
  x.finish("B");
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"], "在跑数降到 0 之前不启动 D");
  // 调回 3：没有 case 结束，循环也要被叫醒并启动 D、E
  cap = 3;
  notify();
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C", "D", "E"]);
  x.finish("C");
  x.finish("D");
  x.finish("E");
  assert.equal((await run).peak, 3);
});

test("调度循环：独占 case 等在跑数归零才启动，启动不了也不挡后面的普通 case；它运行期间不启动别的 case", { timeout: 5000 }, async () => {
  // 独占 case 排在后面：先启动的普通 case 没跑完它就一直等，但不妨碍普通 case 占满槽位
  const late = fakeExec();
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("X", [], true)], { exec: late.exec, limit: () => 2 });
  await tick();
  assert.deepEqual(late.started, ["A", "B"]);
  late.finish("A");
  await tick();
  assert.deepEqual(late.started, ["A", "B"], "还有 case 在跑，独占 case 继续等");
  late.finish("B");
  await tick();
  assert.deepEqual(late.started, ["A", "B", "X"]);
  late.finish("X");
  const out = await run;
  assert.deepEqual([out.peak, out.results.map((r) => r.id)], [2, ["A", "B", "X"]]);
  // 独占 case 排在表头：在跑数为 0 时它先启动，它跑完之前别的 case 不启动——否则它就不是独占了
  const head = fakeExec();
  const second = runConcurrent([theCase("X", [], true), theCase("A"), theCase("B")], { exec: head.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(head.started, ["X"]);
  head.finish("X");
  await tick();
  assert.deepEqual(head.started, ["X", "A", "B"]);
  head.finish("A");
  head.finish("B");
  await second;
  // 独加前置（原 CLI 测试「独占加前置」的调度不变量）：前置通过转为 READY 后，独占 case 仍要等在跑数
  // 归零才启动（只等前置不够），它运行期间不启动别的 case；以它为前置的 case 在它通过之后才启动
  const ex = fakeExec();
  const third = runConcurrent(
    [theCase("P"), theCase("F1"), theCase("F2"), theCase("X", ["P"], true), theCase("D", ["X"])],
    { exec: ex.exec, limit: () => 3 },
  );
  await tick();
  assert.deepEqual(ex.started, ["P", "F1", "F2"], "前置与填充 case 先占满槽位");
  ex.finish("P");
  await tick();
  assert.deepEqual(ex.started, ["P", "F1", "F2"], "前置通过但 F1/F2 还在跑：独占 case 不启动（M4a1）");
  ex.finish("F1");
  await tick();
  assert.deepEqual(ex.started, ["P", "F1", "F2"], "还有在跑的 case，独占 case 继续等");
  ex.finish("F2");
  await tick();
  assert.deepEqual(ex.started, ["P", "F1", "F2", "X"], "在跑数归零后独占 case 才启动");
  ex.finish("X");
  await tick();
  assert.deepEqual(ex.started, ["P", "F1", "F2", "X", "D"], "后继在独占 case 通过之后才启动");
  ex.finish("D");
  await third;
});

test("调度循环：资源键——共享同一资源键的 case 串行，不共享的照常并行；未通过的 case 同样释放资源键", { timeout: 5000 }, async () => {
  // 第一轮槽位 3：T0、C1、C3 启动；C2 与 C1 共享 db，等 C1 结束（释放 db）才启动（M：删掉交集判定会变成 T0、C1、C2）
  const x = fakeExec();
  const run = runConcurrent(
    [theCase("T0"), theCase("C1", [], false, ["db"]), theCase("C2", [], false, ["db"]), theCase("C3", [], false, ["port"])],
    { exec: x.exec, limit: () => 3 },
  );
  await tick();
  assert.deepEqual(x.started, ["T0", "C1", "C3"], "共享 db 的 C2 不与 C1 同轮启动");
  x.finish("C1");
  await tick();
  assert.deepEqual(x.started, ["T0", "C1", "C3", "C2"], "C1 结束释放 db 后 C2 才启动");
  x.finish("C3");
  x.finish("C2");
  x.finish("T0");
  const out = await run;
  assert.deepEqual(out.results.map((r) => r.id), ["T0", "C1", "C2", "C3"]);
  // C1 未通过：资源键照样释放，C2 不被卡死
  const y = fakeExec();
  const second = runConcurrent(
    [theCase("C1", [], false, ["db"]), theCase("C2", [], false, ["db"])],
    { exec: y.exec, limit: () => 3 },
  );
  await tick();
  assert.deepEqual(y.started, ["C1"]);
  y.finish("C1", false);
  await tick();
  assert.deepEqual(y.started, ["C1", "C2"], "前置未通过释放资源键：C2 照常启动");
  y.finish("C2", false);
  await second;
});

test("调度循环：前置最终未通过时后继记未执行；前置进入待复验时后继只是等着", { timeout: 5000 }, async () => {
  // 前置单独执行（在跑数归零时才轮到它）还红：不复验 = 最终未通过，两条后继都记未执行
  const alone = fakeExec();
  const first = runConcurrent([theCase("P"), theCase("D", ["P"]), theCase("E", ["D"])], { exec: alone.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(alone.started, ["P"]);
  alone.finish("P", false);
  const out = await first;
  assert.deepEqual([out.skipped, out.pending, out.blocked], [[1, 2], [], []]);
  assert.equal(out.results[0].pass, false);
  // 后继排在它前置前面的表：跳过沿着链传到排在前面的后继（E 的前置 D 自己也是未执行）
  const rev = fakeExec();
  const chained = runConcurrent([theCase("E", ["D"]), theCase("D", ["P"]), theCase("P")], { exec: rev.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(rev.started, ["P"]);
  rev.finish("P", false);
  const outChained = await chained;
  assert.deepEqual([outChained.skipped, rev.started], [[0, 1], ["P"]], "E 与 D 都记未执行，都没有被启动");
  // 前置与其他 case 同时在跑过：转入待复验，后继被它挡住、不运行也不记未执行
  const shared = fakeExec();
  const second = runConcurrent([theCase("P"), theCase("F"), theCase("D", ["P"]), theCase("E", ["D"])], { exec: shared.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(shared.started, ["P", "F"]);
  shared.finish("F");
  shared.finish("P", false);
  const out2 = await second;
  // 被挡住的后继没有结果，也没被记成未执行
  assert.deepEqual([out2.pending, out2.blocked, out2.skipped], [[0], [2, 3], []]);
  assert.deepEqual(Array.from(out2.results, (r) => r?.id), [undefined, "F", undefined, undefined]);
});

test("调度停滞：循环结束却还有 case 到不了终态时不等待，抛错并点名 case", { timeout: 5000 }, async () => {
  const x = fakeExec();
  // 直接给它前置不在集合里的 case（校验已拦下的写法）
  await assert.rejects(
    runConcurrent([theCase("C1", ["C9"])], { exec: x.exec, limit: () => 2 }),
    (e) => e instanceof GateFailure && e.message === "调度停滞：case C1 到不了终态" && /这是执行器的缺陷。临时把 \.tree-plant\.json 的 caseConcurrency 写成 1 重跑，并连同 \.run\/timing-<阶段>\.json 与 acceptance\.md 一起报告/.test(e.hint),
  );
  assert.deepEqual(x.started, []);
  // 执行器自己抛错（不是子进程失败）：原样抛出——被吞掉时 case 到不了终态，报出来的会是「调度停滞」或挂死
  await assert.rejects(
    runConcurrent([theCase("A")], { exec: () => Promise.reject(new Error("executor boom")), limit: () => 1 }),
    (e) => e.message === "executor boom",
  );
});

test("执行顺序：有前置的排在其全部前置之后，其余保持表行序", () => {
  assert.deepEqual(planOrder([theCase("C1"), theCase("C2"), theCase("C3")]).map((c) => c.id), ["C1", "C2", "C3"]);
  assert.deepEqual(planOrder([theCase("C2", ["C1"]), theCase("C1"), theCase("C3")]).map((c) => c.id), ["C1", "C3", "C2"]);
  assert.deepEqual(planOrder([theCase("C3", ["C2"]), theCase("C2", ["C1"]), theCase("C1")]).map((c) => c.id), ["C1", "C2", "C3"]);
});

// ---------- 自适应控制器（假采样点、假时间） ----------

/** 全绿采样点：CPU 忙碌率 0.1、内存可用率 0.5、磁盘可用 100 GiB；fields 覆盖个别指标 */
const green = (fields = {}) => ({ cpuBusy: 0.1, memFree: 0.5, diskFree: 100 * 2 ** 30, ...fields });
/** 建一个控制器并记下每次调整；feed 喂一个采样点，t 是采样时刻（毫秒） */
function controllerUnderTest(cap) {
  const adjustments = [];
  const controller = createAdaptiveController({ cap, onAdjust: (a) => adjustments.push({ ...a }) });
  return { controller, adjustments, feed: (sample, t) => controller.observe(sample, t) };
}
/** 每 2 秒一个全绿采样点，从 from 起把并发度加到 target；返回最后一次采样的时刻 */
function rampUp(c, from, target) {
  let t = from;
  while (c.controller.limit < target) c.feed(green(), (t += 2000));
  return t;
}

test("控制器：连续全绿 5 秒才加 1，每次加 1 之后重新计时，到上限不再变；CPU 或内存落在黄区不加 1", () => {
  const c = controllerUnderTest(3);
  assert.deepEqual([c.controller.limit, c.controller.effective(), c.controller.failed, c.controller.fallback, c.controller.downshifts], [1, 1, false, null, 0]);
  // 第 2 秒记绿区起点，第 8 秒 1→2，第 16 秒 2→3
  assert.equal(rampUp(c, 0, 3), 16000);
  assert.deepEqual(c.adjustments, [
    { kind: "raise", from: 1, to: 2, cause: "资源余量充足", atMs: 6000 },
    { kind: "raise", from: 2, to: 3, cause: "资源余量充足", atMs: 14000 },
  ]);
  let t = 16000;
  for (let i = 0; i < 6; i++) c.feed(green(), (t += 2000));
  assert.equal(c.controller.limit, 3);
  assert.equal(c.adjustments.length, 2);
  // 黄区打断连续全绿：绿区起点重记，重新满 5 秒才加 1。
  // 加 1 之后绿区起点本来就是空的——先喂一个绿区采样点把起点记上，黄区采样点才测得到「清空起点」
  const d = controllerUnderTest(3);
  t = rampUp(d, 0, 2);
  d.feed(green(), (t += 2000));
  d.feed(green({ cpuBusy: 0.8 }), (t += 2000));
  for (let i = 0; i < 3; i++) d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 2, "黄区之后只全绿了 4 秒");
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 3);
  // 内存落在黄区（低于绿线 20%、高于红线 8%）：不降，也一直不加 1
  const y = controllerUnderTest(3);
  let ty = 0;
  for (let i = 0; i < 5; i++) y.feed(green({ memFree: 0.1 }), (ty += 2000));
  assert.deepEqual([y.controller.limit, y.adjustments, y.controller.downshifts], [1, [], 0], "内存可用率 10% 时 10 秒内不加 1");
});

test("控制器：内存可用率 1 个采样点低于 8% 立即减半并进入冷却；CPU 连续 2 个采样点不低于 90% 才降", () => {
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  c.feed(green({ memFree: 0.05 }), (t += 2000));
  const tRed = t;
  assert.deepEqual([c.controller.limit, c.controller.downshifts, c.controller.effective()], [1, 1, 1]);
  assert.deepEqual(c.adjustments.at(-1), { kind: "lower", from: 3, to: 1, cause: "内存可用率 5%，低于 8%", atMs: tRed - 2000 });
  // 之后全绿 10 秒仍是 1（冷却 60 秒内不加回去）；全绿满 60 秒变 2
  for (let i = 0; i < 5; i++) c.feed(green(), (t += 2000));
  assert.equal(c.controller.limit, 1);
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed + 60000);

  const d = controllerUnderTest(3);
  t = rampUp(d, 0, 3);
  d.feed(green({ cpuBusy: 0.95 }), (t += 2000));
  assert.equal(d.controller.limit, 3, "CPU 0.95 一个采样点不动作");
  d.feed(green({ cpuBusy: 0.95 }), (t += 2000));
  assert.deepEqual([d.controller.limit, d.adjustments.at(-1).cause], [1, "CPU 忙碌率 95%，连续 2 个采样点不低于 90%"]);
});

test("控制器：红区持续时并发度已经是 1 就不再计数；冷却期按复发次数翻倍（首次 60 秒，回升后再红 120 秒）", () => {
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  const red = () => c.feed(green({ memFree: 0.05 }), (t += 2000));
  red();
  const tRed1 = t;
  for (let i = 0; i < 5; i++) red();
  assert.deepEqual([c.controller.downshifts, c.adjustments.filter((a) => a.kind === "lower").length], [1, 1]);
  // 红区第 5 个采样点（第 2 次偶数）把冷却截止推到它之后 60 秒
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed1 + 8000 + 60000);
  t = rampUp(c, t, 3);
  red();
  const tRed2 = t;
  assert.equal(c.controller.limit, 1);
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed2 + 120000, "回升之后再红，冷却翻倍");
  assert.equal(c.controller.downshifts, 2);
});

test("控制器：磁盘低于 2 GiB 时按并发度 1 执行、并发度数值不变；回到 4 GiB 以上立即恢复", () => {
  const GiB = 2 ** 30;
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  c.feed(green({ diskFree: 1.5 * GiB }), (t += 2000));
  assert.deepEqual([c.controller.limit, c.controller.effective()], [3, 1]);
  // 介于两条线之间、取不到：都保持上一次的判定；磁盘取不到不触发失效
  c.feed(green({ diskFree: 3 * GiB }), (t += 2000));
  c.feed(green({ diskFree: null }), (t += 2000));
  assert.deepEqual([c.controller.effective(), c.controller.failed], [1, false]);
  c.feed(green({ diskFree: 5 * GiB }), (t += 2000));
  assert.equal(c.controller.effective(), 3, "恢复不经过冷却期");
  assert.deepEqual(c.adjustments.filter((a) => a.kind.startsWith("disk-")).map((a) => [a.kind, a.from, a.to, a.cause]), [
    ["disk-low", 3, 1, "磁盘可用 1.5 GiB，低于 2 GiB"],
    ["disk-recover", 1, 3, "磁盘可用 5.0 GiB，回到 4 GiB 以上"],
  ]);
});

test("控制器：CPU 或内存连续 3 个采样点取不到就失效——并发度固定为 1，fallback 写原因；只缺磁盘不失效", () => {
  for (const [name, sample, fallback] of [
    ["CPU 与内存都取不到", green({ cpuBusy: null, memFree: null }), "读数不全：CPU 忙碌率与内存可用率连续 3 个采样点取不到"],
    ["只缺 CPU", green({ cpuBusy: null }), "读数不全：CPU 忙碌率连续 3 个采样点取不到"],
    ["只缺内存", green({ memFree: null }), "读数不全：内存可用率连续 3 个采样点取不到"],
  ]) {
    const c = controllerUnderTest(3);
    let t = rampUp(c, 0, 3);
    c.feed(sample, (t += 2000));
    c.feed(sample, (t += 2000));
    assert.deepEqual([c.controller.failed, c.controller.limit, c.controller.fallback], [false, 3, null], `${name}：连续 2 个采样点还不失效`);
    c.feed(sample, (t += 2000));
    assert.deepEqual([c.controller.failed, c.controller.limit, c.controller.effective(), c.controller.fallback], [true, 1, 1, fallback], name);
    assert.equal(c.adjustments.at(-1).kind, "fallback");
    // 失效后连喂 8 个全绿采样点（远超加 1 所需的 5 秒）：并发度仍是 1，也没有新的调整记录
    const adjustmentsAtFail = c.adjustments.length;
    for (let i = 0; i < 8; i++) c.feed(green(), (t += 2000));
    assert.deepEqual([c.controller.limit, c.adjustments.length], [1, adjustmentsAtFail], `${name}：失效后不再调整`);
  }
  // 「连续」：取不到的采样点夹着读得到的采样点时不累加——不失效，并发度也不变
  const alt = controllerUnderTest(3);
  let ta = 0;
  for (let i = 0; i < 6; i++) {
    alt.feed(green({ cpuBusy: null }), (ta += 2000));
    alt.feed(green(), (ta += 2000));
  }
  assert.deepEqual([alt.controller.failed, alt.controller.limit, alt.controller.fallback], [false, 1, null], "夹着正常采样点的取不到不累加");
  const d = controllerUnderTest(3);
  let t = 0;
  for (let i = 0; i < 5; i++) d.feed(green({ diskFree: null }), (t += 2000));
  assert.deepEqual([d.controller.failed, d.controller.limit], [false, 2], "只缺磁盘：不影响并发度，也不触发失效");
  // 取不到的采样点打断绿区：并发度不变，绿区起点清空
  d.feed(green({ cpuBusy: null }), (t += 2000));
  d.feed(green(), (t += 2000));
  d.feed(green(), (t += 2000));
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 2, "清空之后只全绿了 4 秒");
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 3);
});

test("资源采样：第一个采样点 CPU 忙碌率取不到，之后是 0 到 1 之间的数；内存可用率与磁盘可用空间读得到", async () => {
  const sample = createSystemSampler();
  const first = await sample();
  assert.equal(first.cpuBusy, null);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = await sample();
  // 读不到时控制器会在 6 秒后退回 1，自适应就名存实亡——所以解析得出数值这件事要有测试盯着。
  // 范围比较对 null 也成立（null >= 0 为 true），先断言是数值再比范围
  assert.equal(typeof second.cpuBusy, "number", `CPU 忙碌率 ${second.cpuBusy}`);
  assert.ok(second.cpuBusy >= 0 && second.cpuBusy <= 1, `CPU 忙碌率 ${second.cpuBusy}`);
  if (process.platform === "darwin") {
    assert.equal(typeof second.memFree, "number", `macOS 的内存可用率 ${second.memFree}`);
    assert.ok(second.memFree >= 0 && second.memFree <= 1, `内存可用率 ${second.memFree}`);
  }
  // 磁盘可用空间靠 fs.statfsSync 读：有这个接口的 Node 上必须读得到，没有才允许是 null
  if (typeof fs.statfsSync === "function") assert.equal(typeof second.diskFree, "number", `磁盘可用空间 ${second.diskFree}`);
  assert.ok(second.diskFree === null || second.diskFree >= 0);
  assert.deepEqual(Object.keys(second), ["cpuBusy", "memFree", "diskFree"]);
});

// ---------- 异步执行器（真实进程冒烟；固定等待是有区分力的最小窗口，超时预算与宽限期是产品契约不缩） ----------

test("异步执行器：读标准输入的命令立即返回；输出按字节合并后解码，多字节字符跨数据块不产生替换符", async () => {
  const stdin = await runCommand("cat; echo done", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.deepEqual([stdin.status, stdin.timedOut, stdin.stdout, stdin.stderr], [0, false, "done\n", ""]);
  // 「中」字的三个字节拆在两次 write 里：逐块解码会得到两个替换符（50 毫秒跨块延迟足以让逐块解码的缺陷必然暴露）
  const cmd = `node -e "process.stdout.write(Buffer.from([0x61, 0xe4])); setTimeout(() => process.stdout.write(Buffer.from([0xb8, 0xad, 0x0a])), 50)"`;
  const res = await runCommand(cmd, { timeoutMs: 5000, cwd: os.tmpdir() });
  const ref = spawnSync("sh", ["-c", cmd], { encoding: "utf8", cwd: os.tmpdir() });
  assert.equal(ref.stdout, "a中\n");
  assert.equal(res.stdout, ref.stdout);
  assert.equal(res.status, ref.status);
  const both = await runCommand("echo out; echo err 1>&2", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.deepEqual([both.stdout, both.stderr], ["out\n", "err\n"]);
});

test("异步执行器：单路输出超过 1 MiB 即终止，status 为 null，保留下来的输出不超过约 1.1 MiB", async () => {
  const res = await runCommand('head -c 3145728 /dev/zero | tr "\\0" x', { timeoutMs: 10_000, cwd: os.tmpdir() });
  assert.deepEqual([res.status, res.timedOut], [null, false]);
  assert.ok(res.stdout.length > 1024 * 1024 && res.stdout.length <= 1.1 * 1024 * 1024, `保留了 ${res.stdout.length} 个字节`);
});

// 「收到 exit 就返回、不等 close」在本条证明不到（命令整组收到 SIGTERM 后 exit 与 close 几乎同时到）：它由末尾「门禁进程及时退出」守
test("异步执行器：到截止时刻发 SIGTERM 终止整组，超时的 status 为 null，截止前已产出的输出保留", async () => {
  const t0 = Date.now();
  const res = await runCommand("echo early; sleep 3; echo never", { timeoutMs: 300, cwd: os.tmpdir() });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `等了 ${elapsed} 毫秒`);
  assert.deepEqual([res.status, res.timedOut, res.stdout], [null, true, "early\n"]);
});

test("异步执行器：超时终止清整棵进程树——两段管道与父进程派生的子进程都不残留", { timeout: 15_000 }, async () => {
  // 每次运行唯一的标记时长：核对进程表时只认自己的进程，两个会话同跑不会互认（grep 的样式同样唯一，防互认对方的进程）
  const pipeMs = markerMs(43.9);
  const grandMs = markerMs(43.9);
  const pipeMarker = `sleep ${pipeMs}`;
  const grepMarker = `grep -q never-${markerMs(43.9)}`;
  const t0 = Date.now();
  const pipe = await runCommand(`${pipeMarker} | ${grepMarker}`, { timeoutMs: 300, cwd: os.tmpdir() });
  assert.equal(pipe.timedOut, true);
  assert.ok(Date.now() - t0 < 4000, `管道挂起 ${Date.now() - t0} 毫秒返回`);
  const tree = await runCommand(`node -e "const{spawn}=require('node:child_process');for(let i=0;i<3;i++)spawn('sleep',['${grandMs}'],{stdio:'ignore'});setInterval(()=>{},1000)"`, { timeoutMs: 300, cwd: os.tmpdir() });
  assert.equal(tree.timedOut, true);
  const exactAlive = (marker) => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === marker);
  for (const deadline = Date.now() + 3000; (exactAlive(pipeMarker) || exactAlive(`sleep ${grandMs}`)) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(exactAlive(pipeMarker), false, "管道里的进程应随进程组终止");
  assert.equal(exactAlive(grepMarker), false, "管道另一段的进程应随进程组终止");
  assert.equal(exactAlive(`sleep ${grandMs}`), false, "父进程派生的子进程应随进程组终止");
});

test("异步执行器：killDescendantsOnExit——直接子进程退出即按退出码返回，握管道的后代被清", { timeout: 15_000 }, async () => {
  const backMs = markerMs(43.9);
  const t0 = Date.now();
  const res = await runCommand(`sleep ${backMs} & echo done`, { timeoutMs: 10_000, cwd: os.tmpdir(), killDescendantsOnExit: true });
  const elapsed = Date.now() - t0;
  assert.deepEqual([res.status, res.timedOut, res.stdout], [0, false, "done\n"]);
  assert.ok(elapsed < 1500, `后代还握着输出管道，${elapsed} 毫秒就按退出码返回了`);
  const alive = () => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === `sleep ${backMs}`);
  for (const deadline = Date.now() + 3000; alive() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false, "握管道的后代应随清场结束");
});

test("异步执行器：启动失败（cwd 不存在）时 status 为 null，不崩溃；命令不存在时 sh 以 127 退出", async () => {
  const res = await runCommand("echo x", { timeoutMs: 5000, cwd: path.join(os.tmpdir(), "tree-plant-no-such-dir") });
  assert.deepEqual([res.status, res.timedOut, res.stdout, res.stderr], [null, false, "", ""]);
  const missing = await runCommand("tree-plant-no-such-command", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.equal(missing.status, 127);
});

test("门禁进程及时退出（执行器）：case 返回时销毁输出流，脱离进程组的后代握着管道也不拖住进程", { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-exec-"));
  const script = path.join(dir, "run.mjs");
  // case 命令自己派生一个 detached 后代（SIGTERM 发不到它）并继承 sh 的标准输出=runCommand 的输出管道：
  // sh 组被终止后它还握着写端——runCommand 返回时销毁两条输出流，进程才不被它拖住；
  // 销毁缺失时 runCommand 要等 sleep 结束（约 3 秒）才有 EOF，run.mjs 退不出，exitLag 断言转红
  fs.writeFileSync(script, [
    `import { runCommand } from ${JSON.stringify(pathToFileURL(CASES_FILE).href)};`,
    `const derive = "const{spawn}=require('node:child_process');const c=spawn('sleep',['3'],{detached:true,stdio:['ignore','inherit','inherit']});c.unref();setTimeout(()=>{},100)";`,
    'const r = await runCommand(`node -e "${derive}" & echo early; sleep 1; echo never`, { timeoutMs: 300, cwd: process.cwd() });',
    "console.log(`returned ${r.status}`);",
    "",
  ].join("\n"));
  const child = spawn(process.execPath, [script], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let returnedAt = 0;
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("returned")) returnedAt = Date.now();
    });
    child.stderr.on("data", () => {});
    const { code, at: exitedAt } = await new Promise((resolve) => child.on("close", (code) => resolve({ code, at: Date.now() })));
    assert.equal(code, 0);
    assert.ok(returnedAt > 0, "子进程应打印返回结果");
    assert.ok(exitedAt - returnedAt < 1000, `命令返回后 ${exitedAt - returnedAt} 毫秒才退出（输出流销毁生效，未被脱离进程组的后代拖住）`);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
