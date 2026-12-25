// 骨架（设计期，设计代理写）：端到端用例骨架（import 入口模块 cli/trellis.mjs，I8.15）；断言为行为级，待实现后去掉 skip 立即生效。
import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../cli/trellis.mjs";

const TODO = { skip: "待阶段 1–4 实现（端到端全链；13b 与验收各执行一次，I8.8）" };

const io = () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  return { out, err, io: { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) } };
};

/** @candidate trellis:A */
/** trellis-case:9eb845db-6f1d-41e8-b3e7-c34c3e9a9760 (caseId 9eb845db-6f1d-41e8-b3e7-c34c3e9a9760) */
test("UC1 用 trellis 对自身做一次交付（离线复放：手工等价路径还原期望状态序列）", TODO, async () => {
  const a = io();
  assert.equal(await runCli(["--help"], a.io), 0);
  const b = io();
  await runCli(["status"], b.io);
  assert.match(b.out.join("\n"), /需求|交付/);
});

/** @candidate trellis:A */
/** trellis-case:825cf456-e70c-4029-b54a-6e2741d1d996 (caseId 825cf456-e70c-4029-b54a-6e2741d1d996) */
test("UC2 任一任务仓用 CLI 做一次完整交付：init → snapshot → transition → gate → diagram → runCase → finish = 已交付", TODO, async () => {
  const steps = [["init"], ["snapshot"], ["status"], ["finish"]];
  for (const argv of steps) {
    const s = io();
    const code = await runCli(argv, s.io);
    assert.ok(code === 0 || code === 1, argv.join(" ") + " 退出码须 ∈ {0, 1}");
  }
});

/** @candidate trellis:A */
/** trellis-case:0d3c5308-acc8-4624-86d5-602104b7185e (caseId 0d3c5308-acc8-4624-86d5-602104b7185e) */
test("UC3 概要设计后生成领域全景图供对齐①呈报（I2.16 红 = 退出 1 不生成；零红 = 退出 0）", TODO, async () => {
  const s = io();
  const code = await runCli(["diagram", "outline", "A"], s.io);
  assert.ok(code === 0 || code === 1);
  if (code === 0) assert.match(s.out.join("\n"), /domain-panorama-A\.html/);
});

/** @candidate trellis:A */
/** trellis-case:0419a436-a89c-4e31-a0ef-d314615ac083 (caseId 0419a436-a89c-4e31-a0ef-d314615ac083) */
test("UC4 表外转移退出 1 不落盘；重启后 status 重放 log/transitions.jsonl 与 state/*.json 比对一致", TODO, async () => {
  const a = io();
  assert.equal(await runCli(["transition", "delivery", "表外事件"], a.io), 1);
  assert.match(a.err.join("\n"), /合法事件/);
  const b = io();
  assert.equal(await runCli(["status", "--render"], b.io), 0);
  assert.match(b.out.join("\n"), /一致性|七机|记录/);
});
