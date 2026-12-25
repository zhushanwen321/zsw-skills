// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../cli/trellis.mjs";
import { runCaseProcess, resourceKeysConflict } from "../lib/executor.mjs";

const TODO = { skip: "待阶段 2 实现（gate / runCase 命令与 executor 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:d3a42374-4cd6-4b2b-87de-b93de606e077 (caseId d3a42374-4cd6-4b2b-87de-b93de606e077) */
test("门禁：gate <stage> 落门禁执行记录，红项带八类之一与恢复动作（I1.7 / L49）", TODO, async () => {
  /** @type {string[]} */
  const err = [];
  const io = { stdout: () => {}, stderr: (/** @type {string} */ l) => err.push(l) };
  const code = await runCli(["gate", "4b"], io);
  assert.ok(code === 0 || code === 1, "门禁退出码 ∈ {0 绿, 1 红}");
  if (code === 1) assert.match(err.join("\n"), /恢复动作|红项|类别/);
});

/** @candidate trellis:A */
/** trellis-case:faebeb59-1935-4f4a-af4f-f0a530a30a37 (caseId faebeb59-1935-4f4a-af4f-f0a530a30a37) */
test("runCase：唯一触发入口落 CaseAttempt（cpuMs / codeHash / triggerSource），资源键互斥生效", TODO, async () => {
  const io = { stdout: () => {}, stderr: () => {} };
  const code = await runCli(["runCase", "c-0001"], io);
  assert.ok(code === 0 || code === 1);
  const run = await runCaseProcess("node --test test/skeleton.test.mjs", { cwd: ".", timeoutMs: 5000 });
  assert.equal(typeof run.cpuMs, "number");
  assert.ok(run.cpuMs >= 0, "cpuMs 已扣 runner 空启动基线（L17、I8.11 runner-baseline）");
  assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/a.mjs", "lib/b.mjs"]), true);
  assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/b.mjs"]), false);
});
