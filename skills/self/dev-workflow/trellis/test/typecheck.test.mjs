// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { resolveTypecheckCommand, runTypecheck } from "../lib/typecheck.mjs";
import { TIER_THRESHOLDS_DEFAULT } from "../lib/constants.mjs";

const TODO = { skip: "待阶段 2 实现（lib/typecheck.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:1bd7551f-d451-4b05-b368-d46d9f800321 (caseId 1bd7551f-d451-4b05-b368-d46d9f800321) */
test("类型检查：命令由 languageType 解析（mjs / ts → tsc，vue → vue-tsc），结果落门禁记录", TODO, async () => {
  const config = { languageType: ["mjs", "ts"], tierThresholds: TIER_THRESHOLDS_DEFAULT };
  const resolved = await resolveTypecheckCommand(config);
  assert.match(resolved.command, /tsc/);
  const vue = await resolveTypecheckCommand({ ...config, languageType: ["vue"] });
  assert.match(vue.command, /vue-tsc/);
  const record = await runTypecheck({ command: resolved.command, cwd: "." });
  assert.equal(record.result, "通过", "类型检查绝对通过（I3.15）");
});

/** @candidate trellis:A */
/** trellis-case:a2afe4a3-6f4a-4149-a01e-dc1a57e67b77 (caseId a2afe4a3-6f4a-4149-a01e-dc1a57e67b77) */
test("负例：类型检查判红 → 红项类别 = 设计类，回补全态（I3.15）", TODO, async () => {
  const record = await runTypecheck({ command: "tsc -p tsconfig.json --noEmit", cwd: "." });
  assert.equal(record.result, "判红", "存在类型错误时门禁判红");
  assert.equal(record.redItems?.[0]?.category, "设计类", "类型检查红项类别 = 设计类");
  assert.match(String(record.redItems?.[0]?.recoveryAction ?? ""), /恢复动作|修/, "红项带恢复动作");
});
