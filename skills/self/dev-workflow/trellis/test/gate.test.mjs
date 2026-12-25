// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../cli/trellis.mjs";
import { runCaseProcess, resourceKeysConflict } from "../lib/executor.mjs";
import { runTypecheck } from "../lib/typecheck.mjs";

const TODO = { skip: "待阶段 2 实现（gate / runCase 命令与 executor 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:d3a42374-4cd6-4b2b-87de-b93de606e077 (caseId d3a42374-4cd6-4b2b-87de-b93de606e077) */
test("门禁：gate <stage> 红场景判红（退出 1 + 红项与恢复动作）/ 绿场景通过（退出 0 + 落门禁执行记录）", TODO, async () => {
  /** @type {string[]} */
  const err = [];
  const red = await runCli(["gate", "15b"], { stdout: () => {}, stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(red, 1, "前置记录缺失的门禁判红退出 1");
  assert.match(err.join("\n"), /红项|类别|恢复动作/);
  /** @type {string[]} */
  const out = [];
  const light = await runTypecheck({ command: 'node -e ""', cwd: "." });
  assert.equal(light.result, "通过", "类型检查环节走轻量命令（真实 tsc 只在 UC2 gate 4b 跑一次，I8.8）");
  const green = await runCli(["gate", "4b"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: () => {} });
  assert.equal(green, 0, "前置齐备时 4b 门禁通过");
  assert.match(out.join("\n"), /run\/gates\/.*4b\.json/, "绿场景须落门禁执行记录");
});

/** @candidate trellis:A */
/** trellis-case:faebeb59-1935-4f4a-af4f-f0a530a30a37 (caseId faebeb59-1935-4f4a-af4f-f0a530a30a37) */
test("runCase：唯一触发入口落 CaseAttempt（cpuMs / codeHash / triggerSource），资源键互斥生效", TODO, async () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const green = await runCli(["runCase", "c-0001"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(green, 0, "已登记 case 实测通过退出 0");
  assert.match(out.join("\n"), /run\/attempts\/.*\.jsonl/, "绿场景须追加 CaseAttempt 落盘产物");
  const red = await runCli(["runCase", "不存在的 case"], { stdout: () => {}, stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(red, 1, "未登记 case 判红退出 1");
  assert.match(err.join("\n"), /未登记|红项|CaseAttempt/);
  const run = await runCaseProcess('node -e ""', { cwd: ".", timeoutMs: 5000 });
  assert.equal(typeof run.cpuMs, "number");
  assert.ok(run.cpuMs >= 0, "cpuMs 已扣 runner 空启动基线（L17、I8.11 runner-baseline）");
  assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/a.mjs", "lib/b.mjs"]), true);
  assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/b.mjs"]), false);
});

/** @candidate trellis:A */
/** trellis-case:4b2ac04a-63a0-444c-98d8-700a562ea548 (caseId 4b2ac04a-63a0-444c-98d8-700a562ea548) */
test("负例：未处置待裁决项阻断设计出口 → 门禁判红（类别 = 需用户裁决）→ 阻塞待用户（I2.13）", TODO, async () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(["gate", "3a"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(code, 1, "pendingRulings 有未处置项 = 门禁判红退出 1");
  assert.match(out.join("\n") + err.join("\n"), /需用户裁决/, "红项类别 = 需用户裁决");
  /** @type {string[]} */
  const st = [];
  assert.equal(await runCli(["status"], { stdout: (/** @type {string} */ l) => st.push(l), stderr: () => {} }), 0);
  assert.match(st.join("\n"), /阻塞待用户/, "非托管下主状态机进 阻塞待用户");
});

/** @candidate trellis:A */
/** trellis-case:d3301e2b-ed0d-423f-97a6-c339676414ee (caseId d3301e2b-ed0d-423f-97a6-c339676414ee) */
test("负例：设施错误 / 环境阻塞 → 阻塞待用户（托管下同，I1.8、D122）", TODO, async () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(["gate", "13"], { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) });
  assert.equal(code, 2, "git / 设施不可用 = 设施错误退出 2（I1.21）");
  assert.match(out.join("\n") + err.join("\n"), /设施错误|环境阻塞/);
  /** @type {string[]} */
  const st = [];
  assert.equal(await runCli(["status"], { stdout: (/** @type {string} */ l) => st.push(l), stderr: () => {} }), 0);
  assert.match(st.join("\n"), /阻塞待用户/, "设施错误进阻塞待用户（进阻塞即暂停托管）");
});
