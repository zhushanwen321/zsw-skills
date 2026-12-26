// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, parseArgv, runCli, usageText } from "../cli/trellis.mjs";

/** trellis-case:e5157b96-1132-4c61-a52b-e8398d9d1e6e (caseId e5157b96-1132-4c61-a52b-e8398d9d1e6e) */
/** trellis-annotation: N4 接通 cli 分发，节点内 case e5157b96 去 skip 转绿（I8.7）；断言一行未改 */
test("CLI 接线：12 条命令分发与退出码契约（0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误）", async () => {
  assert.equal(COMMANDS.length, 12);
  assert.deepEqual(parseArgv(["transition", "delivery", "需求已梳理"]), { help: false, command: "transition", args: ["delivery", "需求已梳理"] });
  const io = { stdout: () => {}, stderr: () => {} };
  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["不存在的命令"], io), 2);
  assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外转移退出 1 且不落盘（docs/3 §3.1）");
  /** trellis-annotation: G-L2-N4-02 负例（12a 实现检查第 1 轮）：payload.currentState 由 CLI 删除（当前态不得声明，R-1）——带 currentState 的表外事件仍退出 1 且不落盘 */
  assert.equal(await runCli(["transition", "delivery", "表外事件", "--payload", JSON.stringify({ currentState: "需求" })], io), 1);
  assert.ok(usageText().includes("diagram"));
});
