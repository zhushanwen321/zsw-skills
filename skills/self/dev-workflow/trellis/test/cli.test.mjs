// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, parseArgv, runCli, usageText } from "../cli/trellis.mjs";

const TODO = { skip: "待阶段 1–4 实现（cli/trellis.mjs 目前对全部命令 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:e5157b96-1132-4c61-a52b-e8398d9d1e6e (caseId e5157b96-1132-4c61-a52b-e8398d9d1e6e) */
test("CLI 接线：12 条命令分发与退出码契约（0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误）", TODO, async () => {
  assert.equal(COMMANDS.length, 12);
  assert.deepEqual(parseArgv(["transition", "delivery", "需求已梳理"]), { help: false, command: "transition", args: ["delivery", "需求已梳理"] });
  const io = { stdout: () => {}, stderr: () => {} };
  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["不存在的命令"], io), 2);
  assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外转移退出 1 且不落盘（docs/3 §3.1）");
  assert.ok(usageText().includes("diagram"));
});
