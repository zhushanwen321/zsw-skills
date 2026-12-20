// tree-plant 快速单测组（目标 <4 秒）：进程内的纯函数与调度/控制器逻辑 + root 文档检查矩阵 + 无 git 临时目录的执行器冒烟。
// 与 tree-plant-v1.test.mjs（makeFixture + runCli 的集成测试）分层：本文件不起 git 仓、不派 CLI 子进程
// （例外：执行器冒烟直接跑真子进程与一次 node 脚本进程），两文件已冻结在 scripts/tests/frozen-6x/（见同目录 README.md），
// 由 npm run test:tree-plant-6x 单独驱动，不进 npm test。
// 测试只驱动本技能：目录名单源在 scripts/tests/tree-plant-skill-dir.mjs（SKILL_DIR）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SKILL_DIR } from "../tree-plant-skill-dir.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKILL_ROOT = path.join(REPO, "skills/self/dev-workflow", SKILL_DIR);
const CASES_FILE = path.join(SKILL_ROOT, "tree-plant-cases.mjs");
const CLI_FILE = path.join(SKILL_ROOT, "tree-plant.mjs");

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
// root 的文档检查矩阵（tree-plant.mjs 导出的检查入口）：进程内直调，不再为矩阵起 git 仓派子进程；
// 运行名 slug 写法矩阵、运行目录落位与配置解析文案同为进程内直调的导出（git 解析、打印与退出的 CLI 语义留在集成组）
const { applyRunContext, parseRunnerOut, parseTreePlantConfig, reductionChecks, rootStaticChecks,
  runnerConcurrencyRecord, slugifyRunName } = await import(pathToFileURL(CLI_FILE).href);

// ---------- 全局运行目录隔离：TP_HOME 指向本测试进程的临时目录 ----------

const TP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-fast-home-"));
process.env.TP_HOME = TP_HOME;
process.on("exit", () => fs.rmSync(TP_HOME, { recursive: true, force: true }));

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
        && /^tree-plant\.json 的 caseConcurrency 非法（收到 .+）$/.test(err.message)
        && err.hint === `写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）`,
      String(bad),
    );
  }
  // 报回去的是原值：字符串带引号，与写进 JSON 的样子一致
  for (const [bad, received] of [["2", '"2"'], [null, "null"], [{}, "{}"]]) {
    assert.throws(() => parseCaseConcurrency(bad), (err) => err.message === `tree-plant.json 的 caseConcurrency 非法（收到 ${received}）`);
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
    (e) => e instanceof GateFailure && e.message === "调度停滞：case C1 到不了终态" && /这是执行器的缺陷。临时把运行配置 tree-plant\.json 的 caseConcurrency 写成 1 重跑，并把运行目录 run\/ 下的 timing-<阶段>\.json 与 acceptance\.md 一起报告/.test(e.hint),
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

test("异步执行器：单路输出超过上限（64 MiB，与同步执行器 maxBuffer 同口径）即终止，status 为 null，保留下来的输出不超过约 1.1 倍上限", async () => {
  // 上限从 1 MiB 调为 64 MiB：测试类命令（vitest / pytest 全量输出）远超 Node 缺省，与同步执行器 spawnSyncGroup 对齐，
  // 否则同一 case 串行路径过、并发路径被当「输出溢出」误杀。溢出判定本身不变，只换阈值。
  const limit = 64 * 1024 * 1024;
  const res = await runCommand(`head -c ${3 * limit} /dev/zero | tr "\\0" x`, { timeoutMs: 20_000, cwd: os.tmpdir() });
  assert.deepEqual([res.status, res.timedOut], [null, false]);
  assert.ok(res.stdout.length > limit && res.stdout.length <= 1.1 * limit, `保留了 ${res.stdout.length} 个字节`);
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

// ---------- 模板与门禁的静态一致（自集成组迁移，原耗时 0.3ms）----------

test("root 边界：模板里的小节标题与 gate 的要求一致（防模板与检查各自漂移）", () => {
  const tpl = fs.readFileSync(path.join(SKILL_ROOT, "templates/design.md"), "utf8");
  assert.match(tpl, /^### 开关与状态转移\s*$/m, "模板须有「### 开关与状态转移」小节");
  assert.match(tpl, /^\| 对象 \| 状态 \| 动作 \| 通道 \| 会话边界 \| 保护 \| 处置 \|$/m, "模板表头须是 gate 核对的七列（含保护列）");
  assert.match(tpl, /^### 方案对比\s*$/m, "模板须有「### 方案对比」小节（保护范围来源必答列的落点）");
  assert.match(tpl, /^### 编号对照\s*$/m, "模板须有「### 编号对照」小节（流程内部编号的解码落点）");
  assert.match(tpl, /^### 显式不做\s*$/m, "模板须有「### 显式不做」小节（registered 记号的登记落点）");
  // 用语对齐（3.0.0，自集成组迁入）：模板自身的目标清单带验收锚列、任务根/禁改路径、
  // 适用性表、用户可见结果清单都在；第三列已是「题目提及」，全文不残留旧名
  assert.match(tpl, /^\| 编号 \| 目标 \| 来源原句（逐字） \| 限定词落点 \| case\/落点 \| 验收锚 \|$/m);
  assert.match(tpl, /^任务根：$/m);
  assert.match(tpl, /^禁改路径：$/m);
  assert.match(tpl, /### 适用性表/);
  assert.match(tpl, /### 用户可见结果清单/);
  assert.match(tpl, /^\| 可见结果 \| 形态 \| 功能 \| case\/人工验收点 \|$/m, "模板表头须是 gate 核对的四列（含「功能」列）");
  assert.match(tpl, /^\| 枝名 \| 目标 \| 功能 \| 依赖 \| case \|$/m, "枝表须带「功能」列（保留行的 F 落点）");
  // 两张删减表（位置：功能与用例删减在目标清单之后、适用性表之前；实体删减在方案对比之后、开关小节之前）
  assert.match(tpl, /^### 功能与用例删减\s*$/m, "模板须有「### 功能与用例删减」小节");
  assert.match(tpl, /^\| 编号 \| 功能或用例 \| 题目提及 \| 对应目标 \| 删了会怎样 \| 替代路径 \| 决策 \| 理由 \|$/m, "功能与用例删减表须是 gate 核对的八列");
  assert.match(tpl, /^### 实体删减\s*$/m, "模板须有「### 实体删减」小节");
  assert.match(tpl, /^\| 编号 \| 实体 \| 形态 \| 来源 \| 存在理由 \| 删了会怎样 \| 可合并到 \| 决策 \| 理由 \|$/m, "实体删减表须是 gate 核对的九列");
  const fAt = tpl.indexOf("### 功能与用例删减"), eAt = tpl.indexOf("### 实体删减");
  assert.ok(tpl.indexOf("### 适用性表") > fAt && fAt > tpl.indexOf("| 编号 | 目标 |"), "功能与用例删减在目标清单之后、适用性表之前");
  assert.ok(eAt > tpl.indexOf("### 方案对比") && tpl.indexOf("### 开关与状态转移") > eAt, "实体删减在方案对比之后、开关小节之前");
  assert.doesNotMatch(tpl, /题面/);
});

test("root 边界：acceptance 模板的 case 表带「并发约束」「形态」「超时」「资源」列且无「副作用」列，并带 core 流程的「目标与边界」节与两张删减表（防模板与检查各自漂移；示例行能过约束校验由集成组的 root 接线证明）", () => {
  const tpl = fs.readFileSync(path.join(SKILL_ROOT, "templates/acceptance.md"), "utf8");
  assert.match(tpl, /^\| 编号 \| 场景 \| 命令 \| 预期 \| 关联 \| 并发约束 \| 形态 \| 超时 \| 资源 \|$/m, "模板表头须带「并发约束」「形态」「超时」「资源」列");
  assert.doesNotMatch(tpl, /副作用/, "「副作用」列已删：旧通过记录不免跑，模板不再收这一列");
  // core 没有 design.md：两张删减表写在这里（小节省略 = 红），列与 design 模板同款
  assert.match(tpl, /^## 目标与边界/m, "模板须有「目标与边界」节");
  assert.match(tpl, /^### 功能与用例删减\s*$/m, "模板须有「### 功能与用例删减」小节");
  assert.match(tpl, /^### 实体删减\s*$/m, "模板须有「### 实体删减」小节");
  assert.match(tpl, /^\| 编号 \| 功能或用例 \| 题目提及 \| 对应目标 \| 删了会怎样 \| 替代路径 \| 决策 \| 理由 \|$/m);
  assert.match(tpl, /^\| 编号 \| 实体 \| 形态 \| 来源 \| 存在理由 \| 删了会怎样 \| 可合并到 \| 决策 \| 理由 \|$/m);
});

// ---------- 运行名 slug 写法矩阵与配置解析文案（自集成组迁移：归一化/纯文案断言进程内直调）----------
// 6.0.0 起四文档固定落 <运行目录>/docs/，docsDir 配置键删除（旧键在集成组按未知键拒绝）；
// 目录段的写法自由度转移到了运行名 slug——归一矩阵的接替断言在这里（落盘与 --run 必填的 CLI 语义在集成组）

test("运行名 slug 写法矩阵：ASCII 转小写、空白与不安全字符转 -、中文与 _ - 保留、连续 - 压缩、首尾 - 去除——slug 是运行目录的路径段", () => {
  const cases = [
    { raw: "Fix Login", slug: "fix-login" },
    { raw: "  fix  login  ", slug: "fix-login" },
    { raw: "fix//login", slug: "fix-login" },
    { raw: "fix_login.v2", slug: "fix_login.v2" },
    { raw: "Fix.Login", slug: "fix.login" },
    { raw: "中文 运行", slug: "中文-运行" },
    { raw: "CAfé-Run", slug: "café-run" },
    { raw: "--a--b--", slug: "a-b" },
    { raw: "a---b___c", slug: "a-b___c" },
    { raw: "运行.v3_测试", slug: "运行.v3_测试" },
  ];
  for (const c of cases) {
    assert.equal(slugifyRunName(c.raw), c.slug, `「${c.raw}」应 slug 化为「${c.slug}」`);
  }
  // 全部字符都是不安全字符：slug 化为空 = 运行名不可用（入口拒绝的接线在集成组）
  assert.equal(slugifyRunName("///"), "");
  assert.equal(slugifyRunName("   "), "");
});

test(".tree-plant.json（运行配置 tree-plant.json）解析失败的文案：消息点名传入的配置路径，修复提示带 JSON 错误位置与全部支持字段（逐字；打印与退出的模块加载入口接线留守集成组）", () => {
  assert.throws(
    () => parseTreePlantConfig('{"testCommand": "node', "tree-plant.json"),
    (err) => err instanceof GateFailure
      && err.message === "tree-plant.json 解析失败"
      && err.hint.endsWith("——按该位置修正 JSON 语法后重跑（支持字段：testCommand、typecheckCommand、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、evidenceRoots、caseRunner、session、relatedTestCommand）"),
  );
});

// ---------- root 文档检查矩阵（自集成组迁移：进程内直调导出的 rootStaticChecks）----------
// 原矩阵在集成组逐条建 git 仓 + 派 CLI 子进程（每条约 95–600ms）。检查函数只读当前目录下的四文档与
// 运行目录里的 tree-plant.json（不碰 git 与运行记录），这里把文档写进临时运行目录后 applyRunContext 直调：失败行 = 「✗ name — detail」，
// 与 gateRoot 打到标准错误的风险行逐字同款，断言按原文换算不削弱。
// 接线留守集成组：文档缺陷经真仓 + 真 CLI root 转红（v1 的「root 红接线抽样」）；「验收 case 命令单测
// runner 形态」也留守——文案产自 parseAcceptance 的 fail()（process.exit），进程内无法承接。
// 运行目录由 applyRunContext 指定，矩阵临时环境一律用运行目录的 docs/（6.0.0 起四文档固定落运行目录）。

// 基线文档常量与 tree-plant-v1.test.mjs 的同名常量逐字一致。两个测试文件互不 import（会连跑对方的
// 测试），只能两处各存一份：改动一边时另一边同步。

/** 功能与用例删减小节（八列表）：三行覆盖两张目标，F3 是删除行——与开关小节里「关态不做自动捕获」的登记取舍呼应 */
const F_TABLE_SECTION = [
  "### 功能与用例删减", "",
  "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 替代路径 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|",
  "| F1 | 显式保存命令 | 否 | G1 | 用户得手工复制粘贴记忆 | 无 | 保留 | 核心诉求本身，无别的功能承接 |",
  "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 保留 | 题目要求关闭彻底，无替代入口 |",
  "| F3 | 关闭态自动捕获 | 否 | G1 | 无影响 | F1 | 删除 | 关态不做自动捕获，取舍见开关与状态转移表 |",
].join("\n");

/** 实体删减小节（九列表）：E3 只被已删的 F3 需要，跟着删 */
const E_TABLE_SECTION = [
  "### 实体删减", "",
  "| 编号 | 实体 | 形态 | 来源 | 存在理由 | 删了会怎样 | 可合并到 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|---|",
  "| E1 | 记忆条目 | 领域概念 | 新增 | G1,F1 | 无处存放记忆 | 无 | 保留 | 核心对象 |",
  "| E2 | enabled 配置键 | 实现载体 | 新增 | G2,F2 | 关闭开关没有落点 | 无 | 保留 | 关闭彻底的承载物 |",
  "| E3 | 捕获规则表 | 领域概念 | 新增 | F3 | 无影响 | 无 | 删除 | 只被已删的关态自动捕获需要 |",
].join("\n");

/** core 流程的「目标与边界」节：目标表 + 两张删减表（编号与 DESIGN 一致——同一份 D1 攻击记录样例对 full 与 core 两种测试临时环境都成立） */
const SCOPE_SECTION = [
  "## 目标与边界（core 流程的范围清单）", "",
  "| 编号 | 目标 | 来源/验收 | 状态 |",
  "|---|---|---|---|---|",
  "| G1 | 显式保存 | 用户原话：显式保存 / T1、B1 覆盖 | 本次覆盖 |",
  "| G2 | 关闭彻底 | 用户原话：关闭彻底 / B2 覆盖 | 本次覆盖 |",
  "",
  F_TABLE_SECTION, "",
  E_TABLE_SECTION, "",
].join("\n");

/** D1 攻击记录里的「删减复核」子表：两张删减表的每个 F/E 编号各一行 */
const REDUCTION_REVIEW_ROWS = ["F1", "F2", "F3", "E1", "E2", "E3"].map((id) => `| ${id} | 支持 | 与目标表 ${id} 对应行一致 |`).join("\n");

/** 节点目标攻击记录样例（M2：五节关键词 + 「判定：」行 + d1 的「删减复核」子表）；reviewRows 传变体子表行（缺编号 / 判定非法），
 *  noSection = 整节缺席 */
function goalAttackRecord({ reviewRows = REDUCTION_REVIEW_ROWS, noSection = false } = {}) {
  return [
    "# 节点目标攻击记录（测试临时环境样例）", "",
    "## 用户消息逐字引用", "（略）", "",
    "## 用户目标独立复述", "（略）", "",
    "## 交付物逐项覆盖判定", "（略）", "",
    ...(noSection ? [] : ["### 删减复核", "", "| 编号 | 判定 | 理由 |", "|---|---|---|", reviewRows, ""]),
    "## 你会提出的问题", "（略）", "",
    "## 局限申报", "（略）", "",
    "判定：符合", "",
  ].join("\n");
}

const DEFAULT_ACCEPTANCE = [
  "# 实机验收 case", "",
  // core 流程的目标与边界节（目标表 + 两张删减表）：trunk 首道门禁与 finish 从这里核；full 的测试临时环境带着它不影响 full 的核对
  SCOPE_SECTION, "",
  "| 编号 | 场景 | 命令 | 预期 | 关联 |",
  "|---|---|---|---|---|",
  "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
  "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
  "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
  "",
].join("\n");

/** 开关与状态转移小节（七列表）：保护列取值 是/否；处置列写 acceptance case 编号或「登记」（仅保护=否可用）；不传 rows = 只有表头 */
function switchSection(...rows) {
  return ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}
const SWITCH_SECTION = switchSection(
  "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
  "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
  "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
);

/** 方案对比小节：保护范围来源是必答列（每个候选回答「来源取自哪里、实验命令能不能改写它」） */
const PLAN_SECTION = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |",
  "|---|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |",
].join("\n");

/** 编号对照小节：显式不做表里的 card-05/5c 记号给无背景读者解码 */
const ID_MAPPING_SECTION = [
  "### 编号对照", "",
  "| 编号 | 含义 |",
  "|---|---|",
  "| card-05 | 缺陷检查清单 5：特殊文件与环境形态（修剪阶段的对抗检查清单） |",
  "| card-05/5c | 缺陷检查清单 5 的检查项 5c：大小写不敏感卷 |",
].join("\n");

const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
  "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
  "|---|---|---|---|---|---|",
  "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
  "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
  "",
  // 位置同 templates/design.md：功能与用例删减在目标清单之后；实体删减在方案对比之后、开关小节之前
  F_TABLE_SECTION, "",
  "### 用户可见结果清单", "",
  "| 可见结果 | 形态 | 功能 | case/人工验收点 |",
  "|---|---|---|",
  "| 保存成功输出 | 命令输出 | F1 | T1 |",
  "| 关闭后零写入 | 文件系统状态 | F2 | B2 |",
  "",
  // 位置同 templates/design.md：目标清单之后、开关小节之前
  PLAN_SECTION, "",
  E_TABLE_SECTION, "",
  SWITCH_SECTION, "",
  "## 验收是什么", "本次重点：真实宿主装载与保存往返、关闭彻底性、不重复注入。",
  "验收判据 = acceptance.md 的实机 case 全绿。", "",
  "## 树形拆分", "",
  "任务根：", "- docs/", "- test/", "- package.json", "- src/", "",
  "禁改路径（技能运行环境，不得改动）：", "- .agents/", "",
  "| 枝名 | 目标 | 功能 | 依赖 | case |",
  "|---|---|---|---|",
  "| save | 保存增强 | F1 | - | B1 |",
  "| gov | 治理 | F2 | - | B2 |",
  "",
  "## 非功能设计", "崩溃窗口数据损坏（可靠性）：断电丢全量数据，天级出问题。", "",
  "| 项 | 类别 | 不做会怎样 | 预计多久出问题 |",
  "|---|---|---|---|",
  "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
  "",
  "### 显式不做", "",
  "| 项 | 理由 | 题目提及 | 重审触发 |",
  "|---|---|---|---|",
  "| 读缓存 | 规模未到 | 否 | 存储超 5MB |",
  // 「项」列带 card-05/5c 记号：修剪覆盖 outcome=registered 的登记落点
  "| 路径别名 card-05/5c（大小写不敏感卷） | 任务仓不在此类卷上运行 | 否 | 任务迁到大小写不敏感卷时 |",
  "",
  ID_MAPPING_SECTION,
].join("\n");

const FACT_CHECK = [
  "# 事实核查", "",
  "## 环境盘点", "",
  "| 项 | 内容 | 依据 |",
  "|---|---|---|",
  "| 测试入口 | npm test（package.json 的 scripts.test） | package.json:1 |",
  "| 类型检查入口 | 无——纯 JS 交付物，无 tsconfig | package.json:1 |",
  "| 真机验证入口 | node 探针脚本直跑交付物（探针随交付物入库） | design.md:2 |",
  "| 登记清单 | 无——任务仓没有新增文件登记约束 | design.md:1 |",
  "",
  "## 论据三分类表", "",
  "| 编号 | 论据 | 分类 | 证据 | 说明 |",
  "|---|---|---|---|---|",
  "| A1 | design.md 存在 | 事实 | design.md:1 | |",
  "| A2 | 环境可用 | 推断 | | 升级路径：实测后改事实 |",
  "",
  "## 外部接口核实表", "",
  "| 接口 | 形态 | 依据 | case |",
  "|---|---|---|---|",
  "| echo | 真进程 | design.md:2 | T1,B1 |",
  "",
  "## 未核实风险", "",
  "- A2：环境未实测",
  "",
].join("\n");

/** 一行真实转移：对象 enabled 开关、经工具通道、跨会话，保护列由参数给出（缺省 否）、处置列由参数给出 */
const rowWith = (disposition, protection = "否") => DESIGN.replace(SWITCH_SECTION, switchSection(`| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | ${protection} | ${disposition} |`));

/** root 文档矩阵的临时目录：运行目录里的 tree-plant.json（deepReview 必配）+ docs/ 四文档。
 *  6.0.0 起四文档与配置存运行目录（<TP_HOME>/.../<slug>-<日期>/）——矩阵临时环境直接用一个
 *  临时目录当运行目录，经 applyRunContext 把模块级文档/配置路径指过去（rootStaticChecks 只读
 *  四文档与配置，不碰 git）。design/factCheck/acceptance 传变体文档，缺省用上方基线常量。 */
function makeDocsFixture({ design, factCheck, acceptance, config = {}, d1Record } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-docs-"));
  fs.writeFileSync(path.join(dir, "tree-plant.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, ...config }, null, 2));
  // 节点目标攻击记录（root 核 d1 记录，M2 起读内容，含 d1 的「删减复核」子表）：正式记录由攻击者产出，这里写结构合法的最小记录
  fs.mkdirSync(path.join(dir, "run"), { recursive: true });
  fs.writeFileSync(path.join(dir, "run", "goal-attack-d1.md"), d1Record ?? goalAttackRecord());
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs/design.md"), design ?? DESIGN);
  fs.writeFileSync(path.join(dir, "docs/api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
  fs.writeFileSync(path.join(dir, "docs/acceptance.md"), acceptance ?? DEFAULT_ACCEPTANCE);
  fs.writeFileSync(path.join(dir, "docs/fact-check.md"), factCheck ?? FACT_CHECK);
  return dir;
}

/** applyRunContext 指到临时目录后直调 rootStaticChecks（运行目录在 finally 还原）。
 *  返回与集成组 rootResult 同构的结果：status（pass ? 0 : 1）、out（全部失败行的 CLI 同款文案）、
 *  checks（写入运行目录 run/root.json 的同一数组，替代集成组的 runRecord 断言）、cases（解析出的验收 case）。
 *  checkFn 缺省 rootStaticChecks；删减表的 core 矩阵传 () => reductionChecks({ core: true }) */
function runRootStatic(fixture, checkFn = rootStaticChecks) {
  const prevDir = `${TP_HOME}/<直调前运行目录>`;
  const prevCwd = process.cwd();
  applyRunContext({ runDir: fixture });
  process.chdir(fixture);
  try {
    const result = checkFn();
    const checks = result.checks;
    const pass = result.pass ?? checks.every((c) => c.pass);
    const out = checks.filter((c) => !c.pass).map((c) => `✗ ${c.name}${c.detail ? " — " + c.detail : ""}`).join("\n");
    return { status: pass ? 0 : 1, out, checks, cases: result.cases ?? [] };
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(fixture, { recursive: true, force: true });
    applyRunContext({ runDir: prevDir });
  }
}

/** 以变体文档建临时目录跑 root 矩阵，用完即删（集成组 rootResult 的进程内版；缺省取基线常量） */
function rootResult(design = undefined, factCheck = undefined, acceptance = undefined, d1Record = undefined) {
  const dir = makeDocsFixture({ design, factCheck, acceptance, d1Record });
  try {
    return runRootStatic(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** core 流程的删减表核对（进程内直调 reductionChecks({ core: true })，读 acceptance.md「目标与边界」节）：
 *  临时目录仍写四文档（makeDocsFixture 的形态），core 的判定由入参给出，与文档在场与否无关 */
function coreReductionResult(acceptance = undefined) {
  const dir = makeDocsFixture({ acceptance });
  try {
    return runRootStatic(dir, () => reductionChecks({ core: true }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("root 红：caseConcurrency 非法时「caseConcurrency 取值合法」为红并逐字回显取值与修复提示（取值矩阵见并发度配置一节；root 记录红项的接线与执行阶段的入口退出留守集成组）", () => {
  // 一个代表值：非法值经 CLI 转红的文案由这里逐字断言（CLI 路径对取值没有分支）
  const dir = makeDocsFixture({ config: { caseConcurrency: 2.5 } });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    const check = r.checks.find((c) => c.name === "caseConcurrency 取值合法");
    assert.equal(check.pass, false);
    assert.equal(
      check.detail,
      'tree-plant.json 的 caseConcurrency 非法（收到 2.5）——写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 绿：显式不做表旧列名「题面提及」兼容读取（存量仓库不改文档标题也能过；新列名「题目提及」的 root 绿由基线常量与集成组端到端证明）", () => {
  const legacy = rootResult(DESIGN.replace("| 项 | 理由 | 题目提及 | 重审触发 |", "| 项 | 理由 | 题面提及 | 重审触发 |"));
  assert.equal(legacy.status, 0, legacy.out);
});

// —— 事实核查矩阵 ——

test("root 红：事实论据证据列无引用（纯文字证据绕过被堵）", () => {
  const dir = makeDocsFixture({
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 | 事实 | design.md:1 | |", "| A1 | 引用纯文字 | 事实 | 官方文档说可用 | |"),
  });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /没有可解析的/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：接口核实表 case 列为空（无 case 覆盖=没验证过的接口）", () => {
  const dir = makeDocsFixture({
    factCheck: FACT_CHECK.replace("| echo | 真进程 | design.md:2 | T1,B1 |", "| echo | 真进程 | design.md:2 |  |"),
  });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /没有任何 case 覆盖/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：虚构行处置非占位（S1：「作废」字样核对已换成处置核对）", () => {
  const dir = makeDocsFixture({
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 | 事实 | design.md:1 | |", "| A3 | 臆断的 API | 虚构 | — | — |"),
  });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /虚构行处置非占位（A3）/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：推断论据未登记未核实风险", () => {
  const dir = makeDocsFixture({
    factCheck: FACT_CHECK.replace("- A2：环境未实测", "- （空）"),
  });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /推断论据已登记未核实风险/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 设计文档矩阵：目标清单 / 用户可见结果 / 显式不做 / 存储格式演进 ——

test("root 红：api 存储节生效但 design 无格式演进处置", () => {
  const { status, out } = rootResult(DESIGN.replace("| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |\n", ""));
  assert.equal(status, 1);
  assert.match(out, /存储格式演进/);
});

test("root 红：目标清单缺 case/落点列", () => {
  const { status, out } = rootResult(DESIGN.replace(
    "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
    "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | 验收锚 |",
  ));
  assert.equal(status, 1);
  assert.match(out, /case\/落点/);
});

test("root 红：目标清单来源原句占位（6.0.2 起逐行非占位——攻击审查实证该列的值此前从未被读取）", () => {
  const { status, out, checks } = rootResult(DESIGN.replace(
    "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
    "| G2 | 关闭彻底 | — | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
  ));
  assert.equal(status, 1);
  const check = checks.find((c) => c.name === "目标行来源原句非占位（G2）");
  assert.ok(check, "应有 G2 来源原句红项");
  assert.equal(check.pass, false);
  assert.match(out, /目标行来源原句非占位（G2）/);
});

test("root 红：目标清单缺验收锚列 / 验收锚占位（M6）", () => {
  const noCol = rootResult(DESIGN.replace(
    "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
    "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 |",
  ));
  assert.equal(noCol.status, 1);
  assert.match(noCol.out, /目标清单含「验收锚」列/);
  const placeholder = rootResult(DESIGN.replace(
    "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
    "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | — |",
  ));
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.out, /目标行验收锚非占位（G1）/);
});

test("root 红：外观目标 case 未引用基准产物（M6：外观类 case 对照基准产物取值）", () => {
  // 验收锚指向原型文件：锚的引用必须解析得到（基准产物真实在盘）
  const anchor = DESIGN.replace(
    "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
    "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 原型 mockup.html:4 的关闭态样式值 |",
  );
  const mk = (b2Scene) => {
    const dir = makeDocsFixture({ design: anchor, acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      `| B2 | ${b2Scene} | echo gov-ok | exit:0;contains:gov-ok | gov |`,
      "",
    ].join("\n") });
    fs.writeFileSync(path.join(dir, "mockup.html"), "<!doctype html>\n<html>\n<body>\n<div class=\"off-state\">基准样式值</div>\n</body>\n</html>\n");
    return dir;
  };
  // case 的场景引用同一基准文件：过
  const ok = mk("关闭态按 mockup.html 核对");
  try {
    assert.equal(runRootStatic(ok).status, 0);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
  // case 没有引用基准文件：红（不得只量尺寸）
  const dir = mk("关闭后零写入");
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /外观目标 case 引用基准产物（G2）/);
    assert.match(r.out, /case B2 的场景\/预期没有引用验收锚的基准文件/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：目标清单 case 引用不存在的验收编号", () => {
  const { status, out } = rootResult(DESIGN.replace("| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 |", "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T9 |"));
  assert.equal(status, 1);
  assert.match(out, /T9/);
});

// ---------- 删减表核对矩阵（full 经 rootStaticChecks 核 design.md；core 经 reductionChecks({ core: true }) 核 acceptance.md「目标与边界」节） ----------
// 门禁只核事实：小节与列在场、编号形状、取值域、决策四值、编号引用可解析、合并目标可承接、目标被保留行承接、
// 保留实体追得到目标或保留功能、枝表与用户可见结果清单的「功能」列引用；决策对不对由 D1 攻击的删减复核承担。
// trunk / finish 的接线（core 首道门禁核对、终裁复核）在集成组。

/** 红项断言：按检查名找到红项，失败行文案里带该名，detail 点名出错的编号或列 */
function assertReductionRed(result, name, detailRe) {
  const check = result.checks.find((c) => c.name === name);
  assert.ok(check, `应有红项「${name}」；实际红项：\n${result.out}`);
  assert.equal(check.pass, false, `「${name}」应为红`);
  assert.ok(result.out.includes(`✗ ${name}`), `失败行应带「${name}」：\n${result.out}`);
  if (detailRe) assert.match(check.detail, detailRe, `「${name}」的提示应点名出错的编号`);
}

/** 基线里两张表的一行（按编号取）；变体用它改单元格 */
const reductionRow = (id) => {
  const row = [...F_TABLE_SECTION.split("\n"), ...E_TABLE_SECTION.split("\n")].find((l) => l.startsWith(`| ${id} |`));
  assert.ok(row, `基线应有 ${id} 行`);
  return row;
};
const withRow = (doc, id, cells) => doc.replace(reductionRow(id), `| ${id} | ${cells.join(" | ")} |`);

test("删减表：基线绿——full 的 design 两表 + 枝表与用户可见结果清单的「功能」列；core 的 acceptance「目标与边界」节（同一份 D1 攻击记录样例两流程都成立）", () => {
  const full = rootResult();
  assert.equal(full.status, 0, full.out);
  for (const name of [
    "设计文档目标表在场", "设计文档含「功能与用例删减」小节", "功能与用例删减表八列在场（编号/功能或用例/题目提及/对应目标/删了会怎样/替代路径/决策/理由）", "功能与用例删减表 ≥1 行",
    "设计文档含「实体删减」小节", "实体删减表九列在场（编号/实体/形态/来源/存在理由/删了会怎样/可合并到/决策/理由）", "实体删减表 ≥1 行",
    "树形拆分枝表在场", "枝表含「功能」列", "用户可见结果清单含「功能」列", "D1 节点攻击记录在场",
  ]) {
    const check = full.checks.find((c) => c.name === name);
    assert.ok(check, `root 记录应含检查项「${name}」`);
    assert.equal(check.pass, true, `「${name}」基线应绿：${check.detail}`);
  }
  const core = coreReductionResult();
  assert.equal(core.status, 0, core.out);
  for (const name of ["验收文档「目标与边界」节含「功能与用例删减」小节", "验收文档「目标与边界」节含「实体删减」小节", "验收文档「目标与边界」节目标表在场"]) {
    assert.ok(core.checks.some((c) => c.name === name && c.pass), `core 核对应含绿项「${name}」：\n${core.out}`);
  }
});

test("root 红：删减表结构四层逐层核——小节缺席、表缺席、表头缺列、零行，各点各的名", () => {
  const noF = rootResult(DESIGN.replace(`${F_TABLE_SECTION}\n\n`, ""));
  assert.equal(noF.status, 1);
  assertReductionRed(noF, "设计文档含「功能与用例删减」小节", /补「### 功能与用例删减」小节与表.*没有可审的功能或用例时小节照写/);
  assert.doesNotMatch(noF.out, /功能与用例删减表在场/, "小节缺席时不再叠报表缺席");
  const noE = rootResult(DESIGN.replace(`${E_TABLE_SECTION}\n\n`, ""));
  assertReductionRed(noE, "设计文档含「实体删减」小节");
  // 表缺席：小节在、表不在
  const noTable = rootResult(DESIGN.replace(F_TABLE_SECTION, "### 功能与用例删减\n\n（表写在别处）"));
  assertReductionRed(noTable, "功能与用例删减表在场", /小节内写表，表头：编号 \| 功能或用例/);
  // 表头缺列：点名缺的列，行核对不再叠报
  const noCol = rootResult(DESIGN.replace(
    "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 替代路径 | 决策 | 理由 |",
    "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 决策 | 理由 |",
  ));
  assertReductionRed(noCol, "功能与用例删减表八列在场（编号/功能或用例/题目提及/对应目标/删了会怎样/替代路径/决策/理由）", /表头缺列：替代路径/);
  assert.doesNotMatch(noCol.out, /功能与用例删减表行/, "缺列时不逐行叠报");
  // 零行：只有表头（删掉三条数据行，保留表头与分隔行）
  const zero = rootResult(DESIGN.replace(F_TABLE_SECTION.split("\n").slice(4).join("\n"), ""));
  assertReductionRed(zero, "功能与用例删减表 ≥1 行", /没有可审的功能或用例时写一行「不适用」加理由/);
});

test("root 红：删减表逐行核对——编号形状与重复、名称与理由占位、取值域（题目提及 / 形态 / 来源）、决策四值与跨表合并，逐项点名出错的编号", () => {
  const rounds = [
    ["题目提及 = 是且决策 = 删除", withRow(DESIGN, "F3", ["关闭态自动捕获", "是", "G1", "无影响", "F1", "删除", "关态不做自动捕获"]), "题目提及的功能不得删除（F3）", /可以保留 \/ 合并到 F# \/ 简化为.*走显式不做表或目标表「不在本次」行/],
    ["决策值非法", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "用户得手工复制粘贴记忆", "无", "可选", "核心诉求"]), "功能与用例删减表行决策取值（F1）", /「可选」非法——四值：保留 \/ 删除 \/ 合并到 F# \/ 简化为 <最小形态一句>/],
    ["F 表合并到 E 编号（跨表）", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "用户得手工复制粘贴记忆", "无", "合并到 E1", "核心诉求"]), "功能与用例删减表行合并目标（F1）", /合并目标须是 F 编号（合并到 F#），不跨表合并/],
    ["形态取值非法", withRow(DESIGN, "E1", ["记忆条目", "对象", "新增", "G1,F1", "无处存放记忆", "无", "保留", "核心对象"]), "实体删减表行「形态」取值（E1）", /「对象」非法——只认 领域概念 \/ 实现载体/],
    ["来源取值非法", withRow(DESIGN, "E2", ["enabled 配置键", "实现载体", "复用", "G2,F2", "关闭开关没有落点", "无", "保留", "关闭彻底的承载物"]), "实体删减表行「来源」取值（E2）", /「复用」非法——只认 新增 \/ 既有改动 \/ 既有复用 \/ 拟删除/],
    ["引用不存在的目标编号", withRow(DESIGN, "F1", ["显式保存命令", "否", "G9", "用户得手工复制粘贴记忆", "无", "保留", "核心诉求"]), "功能与用例删减表行「对应目标」引用可解析（F1）", /「G9」引用了不存在的编号：G9/],
    ["编号形状", DESIGN.replace("| F2 | 关闭开关 |", "| f2 | 关闭开关 |"), "功能与用例删减表行编号形状（第 2 行「f2」）", /编号写 F 加数字/],
    ["编号重复", DESIGN.replace("| F3 | 关闭态自动捕获 |", "| F1 | 关闭态自动捕获 |"), "功能与用例删减表行编号重复（F1）", /编号 F1 出现多次/],
    ["名称占位", withRow(DESIGN, "F2", ["", "否", "G2", "关不掉，关闭后继续写入", "无", "保留", "题目要求关闭彻底"]), "功能与用例删减表行名称非占位（F2）", /占位不通过/],
    ["删了会怎样占位", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "—", "无", "保留", "核心诉求"]), "功能与用例删减表行「删了会怎样」非占位（F1）", /写不出影响 = 可删候选/],
    ["替代路径留空（「无」合法，不按占位核）", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "用户得手工复制粘贴记忆", "", "保留", "核心诉求"]), "功能与用例删减表行「替代路径」已填（F1）", /没有承接方写「无」，不留空/],
    ["E 表理由占位", withRow(DESIGN, "E1", ["记忆条目", "领域概念", "新增", "G1,F1", "无处存放记忆", "无", "保留", "无"]), "实体删减表行理由非占位（E1）", /占位不通过/],
    ["E 表存在理由留空", withRow(DESIGN, "E1", ["记忆条目", "领域概念", "新增", "", "无处存放记忆", "无", "保留", "核心对象"]), "实体删减表行「存在理由」非空（E1）", /写它为哪个 G 或 F 而存在/],
  ];
  for (const [name, design, checkName, detailRe] of rounds) {
    const r = rootResult(design);
    assert.equal(r.status, 1, `「${name}」应红`);
    assertReductionRed(r, checkName, detailRe);
  }
  // 合法决策四值里的「简化为」与引用另一张表的编号都不红
  const ok = rootResult(withRow(withRow(DESIGN, "F2", ["关闭开关", "否", "G2", "关不掉，关闭后继续写入", "E2", "简化为 只保留命令通道", "题目要求关闭彻底"]), "F3", ["关闭态自动捕获", "否", "G1", "无影响", "F1", "合并到 F1", "由 F1 承接"]));
  assert.equal(ok.status, 0, ok.out);
});

test("root 红：删减表交叉核对——合并目标不存在 / 是删除行 / 是另一条合并行、合并行的目标未随合并转移、目标未被保留行承接、保留实体只剩已删功能、拟删除实体却保留", () => {
  const rounds = [
    ["合并目标不存在", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "用户得手工复制粘贴记忆", "F9", "合并到 F9", "核心诉求"]), "功能与用例删减表合并目标存在（F1 → F9）", /F9 不在「功能与用例删减」表里/],
    ["合并目标是删除行", withRow(DESIGN, "F1", ["显式保存命令", "否", "G1", "用户得手工复制粘贴记忆", "F3", "合并到 F3", "核心诉求"]), "功能与用例删减表合并目标可承接（F1 → F3）", /合并目标 F3 的决策是「删除」/],
    ["合并目标是另一条合并行", withRow(withRow(DESIGN, "F3", ["关闭态自动捕获", "否", "G1", "无影响", "F1", "合并到 F1", "由 F1 承接"]), "F2", ["关闭开关", "否", "G2", "关不掉，关闭后继续写入", "F3", "合并到 F3", "由 F3 承接"]), "功能与用例删减表合并目标可承接（F2 → F3）", /决策是「合并到 F1」.*不能是删除行或另一条合并行/],
    ["合并行的目标未随合并转移", withRow(DESIGN, "F3", ["关闭态自动捕获", "否", "G2", "无影响", "F1", "合并到 F1", "由 F1 承接"]), "功能与用例删减表合并行的目标随合并转移（F3 → F1）", /F3 的「对应目标」里的 G2 不在 F1 的「对应目标」列/],
    ["目标未被保留行承接", withRow(DESIGN, "F2", ["关闭开关", "否", "G2", "关不掉，关闭后继续写入", "无", "删除", "不做"]), "目标被保留功能承接（G2）", /G2 没有保留行承接/],
    ["保留实体只剩已删功能", withRow(DESIGN, "E3", ["捕获规则表", "领域概念", "新增", "F3", "捕获规则无处放", "无", "保留", "仍需要"]), "保留实体追得到目标或保留功能（E3）", /只被已删功能需要的实体跟着删/],
    ["拟删除实体却保留", withRow(DESIGN, "E3", ["捕获规则表", "领域概念", "拟删除", "F3", "无影响", "无", "保留", "仍需要"]), "拟删除实体的决策（E3）", /来源 = 拟删除的行，决策只能是删除或合并到 E#/],
  ];
  for (const [name, design, checkName, detailRe] of rounds) {
    const r = rootResult(design);
    assert.equal(r.status, 1, `「${name}」应红`);
    assertReductionRed(r, checkName, detailRe);
  }
});

/** 基线 design 里的枝表 / 可见结果表原文（表头起连续四行：表头、分隔行、两条数据行）；变体用它整表换成旧列形态 */
const tableLinesFrom = (headerPrefix) => {
  const lines = DESIGN.split("\n");
  const at = lines.findIndex((l) => l.startsWith(headerPrefix));
  assert.ok(at >= 0, `基线应有表头「${headerPrefix}」`);
  return lines.slice(at, at + 4).join("\n");
};
const branchTable = () => tableLinesFrom("| 枝名 |");
const visTable = () => tableLinesFrom("| 可见结果 |");

test("root 红：full 专有的落点核对——保留行不在任何枝、删除行出现在枝表或用户可见结果清单、两表缺「功能」列、引用不存在的 F", () => {
  const rounds = [
    ["保留 F 不在任何枝", DESIGN.replace("| save | 保存增强 | F1 | - | B1 |", "| save | 保存增强 | F2 | - | B1 |"), "保留功能落在至少一枝（F1）", /必须出现在至少一枝的「功能」列/],
    ["删除 F 出现在枝表", DESIGN.replace("| gov | 治理 | F2 | - | B2 |", "| gov | 治理 | F2,F3 | - | B2 |"), "删除功能不出现在枝表（F3）", /枝 gov 的「功能」列引用了删除行 F3/],
    ["删除 F 出现在可见结果清单", DESIGN.replace("| 关闭后零写入 | 文件系统状态 | F2 | B2 |", "| 关闭后零写入 | 文件系统状态 | F2,F3 | B2 |"), "删除功能不出现在用户可见结果清单（F3）", /「关闭后零写入」行的「功能」列引用了删除行 F3/],
    // 旧列形态（无「功能」列）的整表替换：分隔行照抄基线，换表头与两条数据行
    ["枝表缺「功能」列", DESIGN.replace(branchTable(), ["| 枝名 | 目标 | 依赖 | case |", "|---|---|---|---|---|", "| save | 保存增强 | - | B1 |", "| gov | 治理 | - | B2 |"].join("\n")), "枝表含「功能」列", /枝表加「功能」列/],
    ["可见结果清单缺「功能」列", DESIGN.replace(visTable(), ["| 可见结果 | 形态 | case/人工验收点 |", "|---|---|---|---|", "| 保存成功输出 | 命令输出 | T1 |", "| 关闭后零写入 | 文件系统状态 | B2 |"].join("\n")), "用户可见结果清单含「功能」列", /表头：可见结果 \| 形态 \| 功能 \| case\/人工验收点/],
    ["枝表行引用不存在的 F", DESIGN.replace("| gov | 治理 | F2 | - | B2 |", "| gov | 治理 | F2,F9 | - | B2 |"), "枝表行引用功能（gov）", /引用了不存在的功能编号：F9/],
    ["可见结果行引用不存在的 F", DESIGN.replace("| 关闭后零写入 | 文件系统状态 | F2 | B2 |", "| 关闭后零写入 | 文件系统状态 | F9 | B2 |"), "用户可见结果行引用功能（关闭后零写入）", /引用了不存在的功能编号：F9/],
  ];
  for (const [name, design, checkName, detailRe] of rounds) {
    assert.notEqual(design, DESIGN, `「${name}」的变体应真的改了文档`);
    const r = rootResult(design);
    assert.equal(r.status, 1, `「${name}」应红`);
    assertReductionRed(r, checkName, detailRe);
  }
});

test("root 边界：「不适用」行——整表只有一行不适用时跳过交叉核对（绿）；与真实行并存转红；不适用行须写理由", () => {
  const naF = ["### 功能与用例删减", "", "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 替代路径 | 决策 | 理由 |", "|---|---|---|---|---|---|---|---|", "| F1 | 不适用：任务只改一处既有函数内部 | | | | | | 核心诉求由既有功能承担 |"].join("\n");
  const naE = ["### 实体删减", "", "| 编号 | 实体 | 形态 | 来源 | 存在理由 | 删了会怎样 | 可合并到 | 决策 | 理由 |", "|---|---|---|---|---|---|---|---|---|", "| E1 | 不适用：纯改动既有函数内部 | | | | | | | 没有新增或删除的对象 |"].join("\n");
  const both = rootResult(DESIGN.replace(F_TABLE_SECTION, naF).replace(E_TABLE_SECTION, naE));
  assert.equal(both.status, 0, `两表各只有一行「不适用」应绿：${both.out}`);
  assert.doesNotMatch(both.out, /枝表|用户可见结果/, "整表不适用时不核枝表与可见结果清单的功能引用");
  // 与真实行并存：红，点名「不适用」行数
  const fHead = `${F_TABLE_SECTION.split("\n").slice(2, 4).join("\n")}\n`;
  const mixed = rootResult(DESIGN.replace(fHead, `${fHead}| F9 | 不适用：示例 | | | | | | |\n`));
  assert.equal(mixed.status, 1);
  assertReductionRed(mixed, "功能与用例删减表「不适用」行须是唯一行", /「不适用」行与真实行并存（「不适用」1 行）/);
  // 不适用行不写理由：红
  const noReason = rootResult(DESIGN.replace(F_TABLE_SECTION, naF.replace("| 核心诉求由既有功能承担 |", "|  |")));
  assertReductionRed(noReason, "功能与用例删减表「不适用」行写理由", /「理由」列写明原因/);
});

test("D1 删减复核：子表缺席、缺某个 F/E 编号、判定非法转红并点名；表外候选行允许（判定对错不核）", () => {
  const noSection = rootResult(undefined, undefined, undefined, goalAttackRecord({ noSection: true }));
  assert.equal(noSection.status, 1);
  assertReductionRed(noSection, "D1 节点攻击记录在场", /报告缺「删减复核」小节.*标题含「删减复核」，表头 编号 \| 判定 \| 理由/);
  const missingF2 = REDUCTION_REVIEW_ROWS.split("\n").filter((l) => !l.startsWith("| F2 |")).join("\n");
  const lack = rootResult(undefined, undefined, undefined, goalAttackRecord({ reviewRows: missingF2 }));
  assertReductionRed(lack, "D1 节点攻击记录在场", /删减复核未覆盖编号：F2——两张删减表的每个 F\/E 编号各一行/);
  const badVerdict = REDUCTION_REVIEW_ROWS.replace("| E3 | 支持 |", "| E3 | 同意 |");
  const verdict = rootResult(undefined, undefined, undefined, goalAttackRecord({ reviewRows: badVerdict }));
  assertReductionRed(verdict, "D1 节点攻击记录在场", /删减复核行「E3」的判定「同意」非法——三选一：支持 \/ 反对 \/ 待核实/);
  // 表外候选行与「反对」判定都是合法内容：门禁核子表在场与编号覆盖，不核判定对错
  const extra = `${REDUCTION_REVIEW_ROWS}\n| 表外：导出便签 | 反对 | 用户没说过 |`;
  const ok = rootResult(undefined, undefined, undefined, goalAttackRecord({ reviewRows: extra }));
  assert.equal(ok.status, 0, ok.out);
});

test("core 删减表（acceptance.md「目标与边界」节）：基线绿；「不在本次」的目标不需承接；缺节 / 缺小节 / 缺目标表各点各的名", () => {
  const base = coreReductionResult();
  assert.equal(base.status, 0, base.out);
  // G2 写「不在本次」后不计入需承接：F2 改删除也不红（E2 靠 G2 追到目标，仍成立）
  const deferred = coreReductionResult(DEFAULT_ACCEPTANCE
    .replace("| G2 | 关闭彻底 | 用户原话：关闭彻底 / B2 覆盖 | 本次覆盖 |", "| G2 | 关闭彻底 | 用户原话：关闭彻底 / B2 覆盖 | 不在本次：后续运行 |")
    .replace(reductionRow("F2"), "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 删除 | 本次不做 |"));
  assert.equal(deferred.status, 0, `「不在本次」的目标不应要求承接：${deferred.out}`);
  // 需承接的目标没被承接：提示带 core 专有的出口（目标表「状态」列写「不在本次」）
  const uncovered = coreReductionResult(DEFAULT_ACCEPTANCE.replace(reductionRow("F2"), "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 删除 | 本次不做 |"));
  assertReductionRed(uncovered, "目标被保留功能承接（G2）", /在目标表「状态」列写「不在本次：<去向>」/);
  // 缺节 / 缺小节 / 缺目标表
  const noScope = coreReductionResult(DEFAULT_ACCEPTANCE.replace(`${SCOPE_SECTION}\n\n`, ""));
  assert.equal(noScope.status, 1);
  assertReductionRed(noScope, "验收文档含「目标与边界」节", /补「## 目标与边界」节：目标表.*与功能与用例删减、实体删减两张表都写在节内/);
  assert.equal(noScope.checks.filter((c) => !c.pass).length, 1, `缺节时只点一条：${noScope.out}`);
  const noF = coreReductionResult(DEFAULT_ACCEPTANCE.replace(`${F_TABLE_SECTION}\n\n`, ""));
  assertReductionRed(noF, "验收文档「目标与边界」节含「功能与用例删减」小节", /按 templates\/acceptance\.md 补「### 功能与用例删减」/);
  const noGoals = coreReductionResult(DEFAULT_ACCEPTANCE.replace(`${SCOPE_SECTION.split("\n").slice(2, 6).join("\n")}\n`, ""));
  assert.notEqual(DEFAULT_ACCEPTANCE.replace(`${SCOPE_SECTION.split("\n").slice(2, 6).join("\n")}\n`, ""), DEFAULT_ACCEPTANCE, "目标表变体应真的改了文档");
  assertReductionRed(noGoals, "验收文档「目标与边界」节目标表在场", /表头：编号 \| 目标 \| 来源\/验收 \| 状态/);
  // core 不核枝表与可见结果清单（没有 design.md）：检查项里没有这两项
  assert.doesNotMatch(base.checks.map((c) => c.name).join("\n"), /枝表|用户可见结果/);
});

test("root 红：显式不做表重审触发列是占位值", () => {
  const { status, out } = rootResult(DESIGN.replace(
    "### 显式不做",
    [
      "### 显式不做",
      "",
      "| 项 | 理由 | 题目提及 | 重审触发 |",
      "|---|---|---|---|",
      "| 读缓存 | 规模未到 | 否 | 无 |",
      "| 排序 | 恒注入已够 | 否 | 存储超 5MB |",
    ].join("\n")
  ));
  assert.equal(status, 1);
  assert.match(out, /重审触发非占位/);
});

test("root 红：格式演进以相邻机制词面绕过被拒", () => {
  // 行内保留格式关键词（「存储格式演进」触发检查）但写相邻机制措辞、不含两个出口关键词：
  // 修复「把整行换成无关词」的旧写法（旧行与「删行」走同一条红项路径，测不到词面绕过）
  const { status, out } = rootResult(DESIGN.replace(
    "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
    "| 存储格式演进 | 可靠性 | 坏文件反复抛错 | 坏文件 quarantine 后重建，天级 |"
  ));
  assert.equal(status, 1);
  assert.match(out, /存储格式演进已处置/);
  assert.match(out, /二选一/);
  assert.match(out, /只含「格式演进」关键词的一句话不算处置/);
});

test("root 红：格式演进行只含关键词一句话——无迁移实现也无不迁移+代价，两个出口都没有；没有格式演进行时，别处的行带了出口措辞也不算处置", () => {
  const { status, out } = rootResult(DESIGN.replace(
    "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
    "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 后续观察 |"
  ));
  assert.equal(status, 1);
  assert.match(out, /存储格式演进已处置/);
  assert.match(out, /二选一/);
  assert.match(out, /只含「格式演进」关键词的一句话不算处置/);
  // 处置只认含格式关键词的行：格式演进行换成一行不含关键词、但写了出口二措辞（全量重建）的别的项——不算处置
  const elsewhere = rootResult(DESIGN.replace(
    "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
    "| 备份恢复 | 可靠性 | 磁盘损坏丢数据 | 每日快照，损坏后可全量重建 |"
  ));
  assert.equal(elsewhere.status, 1, "别处的行带了出口措辞，不能替存储格式演进交作业：" + elsewhere.out);
  assert.match(elsewhere.out, /存储格式演进已处置/);
});

test("root 绿：格式演进行写迁移实现（版本字段+自动迁移）即过出口一", () => {
  const { status, out } = rootResult(DESIGN.replace(
    "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
    "| 存储格式演进 | 可靠性 | 跨版本读旧数据失败 | 条目带版本字段，加载时自动迁移旧格式 |"
  ));
  assert.equal(status, 0, out);
});

// —— 开关与状态转移表矩阵 ——

test("root 红：design 缺「开关与状态转移」小节", () => {
  const dir = makeDocsFixture({ design: DESIGN.replace(SWITCH_SECTION, "本任务没有开关。") });
  try {
    const r = runRootStatic(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /设计文档章节「开关与状态转移」/);
    assert.match(r.out, /补「### 开关与状态转移」小节/);
    const checks = r.checks.filter((c) => /状态转移|开关/.test(c.name));
    assert.equal(checks.length, 1, "小节缺失只报一条，不级联到表级检查");
    assert.equal(checks[0].pass, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：开关与状态转移表行有空列、处置既无 case 编号也无「登记」", () => {
  const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 |  | 跨会话 | 是 | T1 |",
    "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话 | 否 | 无需处理 |",
  )));
  assert.equal(status, 1);
  assert.match(out, /开关与状态转移表行七列非空（第 1 行「enabled 开关」） — 空列：通道——/);
  assert.match(out, /开关与状态转移表行处置指向 case 或登记（第 2 行「enabled 开关」） — 处置列「无需处理」/);
});

test("root 红：保护列取值只认 是/否——空值当缺列、占位与其他词按非法值红；缺「保护」列的六列表整体不认", () => {
  // 空保护列 = 缺列：按「七列非空」红并点名保护列
  const blank = rootResult(rowWith("T1", ""));
  assert.equal(blank.status, 1);
  assert.match(blank.out, /开关与状态转移表行七列非空（第 1 行「enabled 开关」） — 空列：保护——/);
  // 非空的非法值：按「保护列取值合法」红
  for (const [name, protection] of [["占位", "—"], ["其他词", "maybe"], ["疑似值", "TRUE"]]) {
    const { status, out } = rootResult(rowWith("T1", protection));
    assert.equal(status, 1, `${name}（${protection}）`);
    assert.match(out, /开关与状态转移表行保护列取值合法（第 1 行「enabled 开关」）/, name);
    assert.match(out, /只认 是 或 否/, name);
  }
  // 列缺失（六列表头）：整批表不进核对，报「七列在场」
  const sixCol = DESIGN.replace(SWITCH_SECTION, [
    "### 开关与状态转移", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|",
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | T1 |",
  ].join("\n"));
  const six = rootResult(sixCol);
  assert.equal(six.status, 1);
  assert.match(six.out, /开关与状态转移表七列在场（对象\/状态\/动作\/通道\/会话边界\/保护\/处置）/);
});

test("root 红：保护=是只写登记立即红，必须引用真实 acceptance case；保护=否可登记", () => {
  // 保护=是 + 登记：红（保护行不得只登记）
  const { status, out } = rootResult(rowWith("登记：风险有界，暂不建 case", "是"));
  assert.equal(status, 1);
  assert.match(out, /开关与状态转移表行保护行须引用 case（第 1 行「enabled 开关」）/);
  assert.match(out, /登记出口只开放给保护=否的行/);
  // 保护=是 + 真实 case 编号：过
  const okReal = rootResult(rowWith("由 T1 覆盖：关闭后零写入", "是"));
  assert.equal(okReal.status, 0, okReal.out);
  // 保护=是 + 不存在的编号：与「处置列引用的 case 编号不存在」同一分支同一条文案（那里守同一分支），
  // 这里独有的区分力：unknown 分支若跳过保护=是的行，文案会变成「既无编号也无登记」——保护值照常传给核对
  const badId = rootResult(rowWith("T9", "是"));
  assert.equal(badId.status, 1);
  assert.match(badId.out, /处置列「T9」引用了不存在的 case：T9——改成 acceptance\.md 里真实存在的编号，或改写「登记：理由」/);
  // 保护=否 + 登记：过（登记出口只开放给保护=否的行）
  const okRegistered = rootResult(rowWith("登记：风险有界，暂不建 case", "否"));
  assert.equal(okRegistered.status, 0, okRegistered.out);
});

test("root 红：处置列引用的 case 编号不存在（T10、AT1 算编号；T1-2、AT1、xT1 都不算引用了 T1）", () => {
  const cases = [
    { disposition: "T9", red: /处置列「T9」引用了不存在的 case：T9——/ },
    { disposition: "T10", red: /处置列「T10」引用了不存在的 case：T10——/ },
    // AT1 与 T1 同形（一串大写字母 + 数字），按不存在的编号报，不会被当成引用了 T1
    { disposition: "AT1", red: /处置列「AT1」引用了不存在的 case：AT1——/ },
    // 下面两个形状与本任务编号不同（多一段 / 多一个小写前缀），不按编号核对，只能由 citesId 的右 / 左边界判定：
    // 边界一旦放宽，它们就会被当成引用了 T1 而放行
    { disposition: "T1-2", red: /处置列「T1-2」既没有 acceptance case 编号也没有「登记」/ },
    { disposition: "xT1", red: /处置列「xT1」既没有 acceptance case 编号也没有「登记」/ },
  ];
  for (const c of cases) {
    const { status, out } = rootResult(rowWith(c.disposition));
    assert.equal(status, 1, c.disposition);
    assert.match(out, c.red, c.disposition);
  }
});

test("root 红：处置列的否定式登记（未 / 不 / 无 / 尚 + 登记）不算登记", () => {
  // 每个字各有一个紧贴「登记」的用例：「尚未登记」里起作用的是「未」，所以另备一个「尚登记」
  for (const disposition of ["未登记", "不登记", "无登记", "尚登记", "尚未登记：待定"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 1, disposition);
    assert.match(out, new RegExp(`处置列「${disposition}」既没有 acceptance case 编号也没有「登记」`), disposition);
  }
  // 肯定式过（保护=否可用登记出口）；否定式之后另给了编号，算引用
  for (const disposition of ["已登记取舍：见显式不做表", "未登记，由 T1 覆盖"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 0, `${disposition}：${out}`);
  }
});

test("root 红：处置列写了多个编号须全部存在；「登记」之后的文字不按编号核对", () => {
  for (const [disposition, missing] of [["T1、T99", "T99"], ["T99、T1", "T99"], ["B1/B2/B9", "B9"]]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 1, disposition);
    assert.match(out, new RegExp(`处置列「${disposition}」引用了不存在的 case：${missing}——`), disposition);
  }
  // 「登记」之后是登记理由，里面出现的编号不核对；登记之前的编号照核
  for (const disposition of ["登记取舍：T99 不另立 case", "T1；登记取舍：见设计说明 X9"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 0, `${disposition}：${out}`);
  }
});

test("root 红：小节拆成多张七列表时逐张核对，问题点明第几张表", () => {
  const twoTables = (secondRow) => DESIGN.replace(SWITCH_SECTION, [
    "### 开关与状态转移", "",
    "#### 开关类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|",
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 是 | T1 |",
    "#### 上限类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|",
    secondRow,
  ].join("\n"));
  const bad = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 | 否 |  |"));
  assert.equal(bad.status, 1);
  assert.match(bad.out, /开关与状态转移表行七列非空（表 2 第 1 行「条数上限」） — 空列：处置/);
  const good = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 | 否 | T1 |"));
  assert.equal(good.status, 0, good.out);
});

test("转义竖线：单元格内的 \\| 按字面处理，四类表的列不再错位（root 解析矩阵；prune/finish 独立解析的接线留守集成组）", () => {
  // 开关与状态转移表：对象、动作、通道三列都带转义竖线，保护列第 6 列、处置列第 7 列
  const piped = (disposition, protection = "是") => switchSection(`| 开关 A \\| 开关 B | 开 | 切换 \`on\\|off\` | 命令通道 \\| 工具通道 | 跨会话 | ${protection} | ${disposition} |`);
  const ok = rootResult(DESIGN.replace(SWITCH_SECTION, piped("T1")));
  assert.equal(ok.status, 0, ok.out);
  // 字面竖线还原进单元格内容：点名行时对象列原样显示，不会把保护/处置的内容错位（正则里的竖线要转义，否则成了「或」）
  const bad = rootResult(DESIGN.replace(SWITCH_SECTION, piped("无需处理")));
  assert.equal(bad.status, 1);
  assert.match(bad.out, /开关与状态转移表行处置指向 case 或登记（第 1 行「开关 A \| 开关 B」） — 处置列「无需处理」/);
  assert.ok(!bad.out.includes("\u0001"), "占位符不应漏进输出");
  // 论据三分类表方向：论据列带转义竖线时分类/证据仍在自己的列里（错位会把别的字读进分类列而转红），root 照绿
  const triPiped = rootResult(undefined, FACT_CHECK.replace("| A1 | design.md 存在 |", "| A1 | design.md \\| acceptance.md 存在 |"));
  assert.equal(triPiped.status, 0, triPiped.out);
  // 显式不做表的敏感方向：重审触发是占位、理由列带转义竖线——解析错了会把「否」读进重审触发列而假绿
  const badExcl = rootResult(DESIGN.replace("| 读缓存 | 规模未到 | 否 | 存储超 5MB |", "| 读缓存 | 规模未到 \\| 另有原因 | 否 | 无 |"));
  assert.equal(badExcl.status, 1, badExcl.out);
  assert.match(badExcl.out, /重审触发非占位/);
});

test("root 红：真实转移行用占位转红并点名列，写明原因即过；处置列占位只报一次", () => {
  const row = (protection, ...cells) => switchSection(`| enabled 开关 | ${cells.slice(0, 4).join(" | ")} | ${protection} | ${cells[4]} |`);
  const cases = [
    { name: "通道填「—」", cells: ["关", "自动捕获", "—", "同会话", "T1"], red: /开关与状态转移表行非占位（第 1 行「enabled 开关」） — 占位列：通道——/ },
    { name: "动作/通道/会话边界分别填「无」「—」「待定」", cells: ["关", "无", "—", "待定", "T1"], red: /占位列：动作\/通道\/会话边界——/ },
    // 处置列是占位：只报「非占位」一条，不叠报「处置指向 case 或登记」
    { name: "处置填「—」", cells: ["关", "自动捕获", "自动路径", "同会话", "—"], red: /占位列：处置——/, alone: true },
    // 别的列是占位、处置也不合格：两条都报，一轮改完
    { name: "通道占位且处置无落点", cells: ["关", "自动捕获", "—", "同会话", "无需处理"], red: /占位列：通道——/, also: /开关与状态转移表行处置指向 case 或登记/ },
  ];
  for (const c of cases) {
    const dir = makeDocsFixture({ design: DESIGN.replace(SWITCH_SECTION, row("否", ...c.cells)) });
    try {
      const r = runRootStatic(dir);
      assert.equal(r.status, 1, c.name);
      assert.match(r.out, c.red, c.name);
      assert.match(r.out, /写明原因/, c.name);
      if (c.also) assert.match(r.out, c.also, c.name);
      if (c.alone) {
        assert.doesNotMatch(r.out, /处置指向 case 或登记/);
        assert.equal(r.checks.filter((x) => /开关与状态转移表行/.test(x.name)).length, 1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 占位换成写明原因即过；「不适用」行的中间四列仍可填「—」（见下方边界测试）
  const ok = rootResult(DESIGN.replace(SWITCH_SECTION, row("否", "关", "自动捕获", "无命令通道：该开关只经自动路径触发", "同会话", "T1")));
  assert.equal(ok.status, 0, ok.out);
});

test("root 边界：零行表与缺列转红；「不适用」行的豁免只覆盖其他列，保护列仍须填 否", () => {
  const cases = [
    { name: "零行表", section: switchSection(), red: /开关与状态转移表 ≥1 行/ },
    {
      // 缺「保护」列的六列表与「保护列取值」一条末段同一输入同一文案（那里守），此处不重复
      name: "「不适用」行带空列",
      section: switchSection("| 不适用 |  | — | — | — | 否 | 本任务无开关类对象 |"),
      red: /开关与状态转移表行七列非空/,
    },
    {
      // 保护列对所有行必填：「不适用」行的豁免只属于其他列——空保护列按缺列红
      name: "「不适用」行保护列空",
      section: switchSection("| 不适用 | — | — | — | — |  | 本任务无开关类对象 |"),
      red: /开关与状态转移表行七列非空[^\n]*空列：保护/,
    },
    {
      // 不适用行只认对象列：别的列写「不适用」不能让真实转移行免于处置检查
      name: "「不适用」只出现在通道列",
      section: switchSection("| enabled 开关 | 关 | 自动捕获 | 不适用 | 同会话 | 否 | 无需处理 |"),
      red: /开关与状态转移表行处置指向 case 或登记/,
    },
  ];
  for (const c of cases) {
    const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, c.section));
    assert.equal(status, 1, c.name);
    assert.match(out, c.red, c.name);
  }

  // 任务不涉及开关：一行「不适用」（保护列填 否）加理由即过，处置列不要求 case 编号或「登记」
  const ok = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection("| 不适用 | — | — | — | — | 否 | 本任务无开关/标记/锁类对象，没有状态转移需处置 |")));
  assert.equal(ok.status, 0, ok.out);
  const checks = ok.checks.filter((c) => /状态转移|开关/.test(c.name));
  assert.equal(checks.length, 3, JSON.stringify(checks));
  assert.ok(checks.every((c) => c.pass), JSON.stringify(checks));
});

test("root 边界：小节到同级标题为止——后面同级标题下的七列表不归它核", () => {
  const sibling = DESIGN.replace(SWITCH_SECTION, [
    SWITCH_SECTION, "",
    "### 别的表", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |  |",
  ].join("\n"));
  const { status, out } = rootResult(sibling);
  assert.equal(status, 0, out);
});

test("root 边界：小节标题放宽到 1–4 级、允许一个前导空格；5 级仍不认", () => {
  // 每个层级后面都挂一个同级标题加一张不合格的七列表：层级算错（延伸到文末）就会把它连坐进来
  const section = (heading) => [
    SWITCH_SECTION.replace("### 开关与状态转移", heading),
    "",
    heading.trimStart().replace("开关与状态转移", "别的表"), "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |  |",
  ].join("\n");
  for (const heading of ["# 开关与状态转移", "## 开关与状态转移", "#### 开关与状态转移", " ### 开关与状态转移"]) {
    const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, section(heading)));
    assert.equal(status, 0, `${heading}：${out}`);
  }
  const five = rootResult(DESIGN.replace("### 开关与状态转移", "##### 开关与状态转移"));
  assert.equal(five.status, 1);
  assert.match(five.out, /设计文档章节「开关与状态转移」/);
});

// —— 方案对比矩阵 ——

test("root 红：方案对比表缺席 / 缺「保护范围来源」必答列 / 行占位；3.0.0 起不再按「改写/可写」字样核（S1）", () => {
  const noTable = rootResult(DESIGN.replace(PLAN_SECTION, "方案取舍见对话记录。"));
  assert.equal(noTable.status, 1);
  assert.match(noTable.out, /设计文档含方案对比表/);

  const noCol = rootResult(DESIGN.replace(PLAN_SECTION, [
    "### 方案对比", "",
    "| 候选方案 | 核心机制 | 取舍 |",
    "|---|---|---|",
    "| git 分类差集 | reset --hard + 差集删除 | 弃 |",
    "| 物理快照 | 全量快照 + 恢复 | 取 |",
  ].join("\n")));
  assert.equal(noCol.status, 1);
  assert.match(noCol.out, /方案对比表含「保护范围来源」必答列/);

  // S1 关键词换事实核对：行只要非占位即过（写没写「改写/可写」字样不再核）——
  // 旧规则让宿主把词写进格子过门禁；占位行仍然红
  const noAnswer = rootResult(DESIGN.replace(
    "index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写",
    "index 与忽略规则（共享可变状态），对手碰得到（未回答）",
  ));
  assert.equal(noAnswer.status, 0, noAnswer.out);
  const placeholder = rootResult(DESIGN.replace(
    "index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写",
    "—",
  ));
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.out, /方案对比表逐行回答保护范围来源（非占位）/);

  // 两行都写明来源与可改写性：过（基线文档即此形态，端到端已绿；这里单点钉住）
  const ok = rootResult(DESIGN);
  assert.equal(ok.status, 0, ok.out);
});

// —— 环境盘点与事实核对矩阵 ——

test("环境盘点：缺章节或缺行 root 红（S4：登记清单自动计入任务根的接线留守集成组）", () => {
  const missing = rootResult(DESIGN, FACT_CHECK.replace(/^## 环境盘点[\s\S]*?(?=## 论据三分类表)/m, ""));
  assert.equal(missing.status, 1);
  assert.match(missing.out, /事实核查章节「环境盘点」/);
  const missingRow = rootResult(DESIGN, FACT_CHECK.replace("| 类型检查入口 | 无——纯 JS 交付物，无 tsconfig | package.json:1 |\n", ""));
  assert.equal(missingRow.status, 1);
  assert.match(missingRow.out, /环境盘点行「类型检查入口」非占位/);
});

test("事实核对（S1）：出处同上一行继承上一行引用；引用不存在则点名", () => {
  const ok = rootResult(DESIGN, FACT_CHECK.replace(
    "| A1 | design.md 存在 | 事实 | design.md:1 | |",
    "| A1 | design.md 存在 | 事实 | design.md:1 | |\n| A1b | design.md 仍存在（同一出处） | 事实 | 出处同上一行 | |",
  ));
  assert.equal(ok.status, 0, ok.out);
  const orphan = rootResult(DESIGN, FACT_CHECK.replace(
    "| A1 | design.md 存在 | 事实 | design.md:1 | |",
    "| A0 | 无出处行 | 事实 | 出处同上一行 | |",
  ));
  assert.equal(orphan.status, 1);
  assert.match(orphan.out, /上一行没有可继承的引用/);
});

// ---------- caseRunner 并发透传（parseRunnerOut / runnerConcurrencyRecord） ----------

test("parseRunnerOut：数组形态 = 旧运行器逐案行（无并发记录），对象形态 = 并发记录 + 逐案行，坏输入 = null", () => {
  const array = parseRunnerOut(JSON.stringify([
    { id: "T001", exit: 0, ms: 12.5, stdout: "OK" },
    { id: "T002", exit: 1, ms: 3, stdout: "FAIL" },
    { no_id: true },                       // 无 id 的行被丢弃
  ]));
  assert.equal(array.concurrency, null);
  assert.equal(array.entries.size, 2);
  assert.equal(array.entries.get("T001").exit, 0);

  const object = parseRunnerOut(JSON.stringify({
    concurrency: { mode: "runner-parallel", cap: 2, lanes: { S: { cases: 45 } } },
    cases: [{ id: "T001", exit: 0, ms: 1, stdout: "OK" }],
  }));
  assert.deepEqual(object.concurrency, { mode: "runner-parallel", cap: 2, lanes: { S: { cases: 45 } } });
  assert.equal(object.entries.get("T001").exit, 0);

  for (const bad of ["{not json", "null", '{"concurrency":{}}', '{"cases":"not-array"}', "42"]) {
    assert.equal(parseRunnerOut(bad), null, String(bad));
  }
  const noConc = parseRunnerOut('{"cases":[{"id":"T001","exit":0}]}');
  assert.equal(noConc.concurrency, null);            // 对象形态缺 concurrency 键 = 回落
  assert.equal(noConc.entries.size, 1);
});

test("runnerConcurrencyRecord：优先透传运行器回报，骨架键（rechecks/peak 等）按缺省补齐，旧运行器回落 cap:1", () => {
  assert.deepEqual(runnerConcurrencyRecord(null), {
    mode: "runner", cap: 1, peak: 1, downshifts: 0, timeouts: 0, rechecks: [],
  });
  assert.deepEqual(runnerConcurrencyRecord({ entries: new Map(), concurrency: null }), {
    mode: "runner", cap: 1, peak: 1, downshifts: 0, timeouts: 0, rechecks: [],
  });
  const fromRunner = runnerConcurrencyRecord({
    entries: new Map(),
    concurrency: { mode: "runner-parallel", cap: 2, lanes: { S: { wall_s: 8.9 } } },
  });
  assert.equal(fromRunner.mode, "runner-parallel");
  assert.equal(fromRunner.cap, 2);
  assert.deepEqual(fromRunner.lanes, { S: { wall_s: 8.9 } });   // 运行器多报的键原样保留
  assert.deepEqual(fromRunner.rechecks, []);                    // 少报的骨架键补齐（recheckNote 依赖）
  assert.equal(fromRunner.peak, 1);
});
