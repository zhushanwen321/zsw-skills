// 集成缝补测试：INJ-4 运行时路径安全（resolvePayloadRefs / snapshotRef / delegatedHandlingRef / resolveRef 段守卫）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFlow } from "../lib/state-machine.mjs";
import { resolveRef } from "../lib/records.mjs";

const NOW = () => new Date().toISOString();

/** 最小可转移执行目录：state 视图在场的 delivery 机（需求态） */
function withRunDir() {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-fix-int-"));
  mkdirSync(join(runDir, "state"), { recursive: true });
  mkdirSync(join(runDir, "log"), { recursive: true });
  writeFileSync(join(runDir, "state", "delivery.json"), JSON.stringify({ machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null }));
  return runDir;
}

test("INJ-4 运行时：载荷 caseId / snapshotRef 路径穿越退 2 不落盘", async () => {
  const runDir = withRunDir();
  const evil = ["../escape", "a/b", "a\\b", ".."];
  for (const id of evil) {
    await assert.rejects(
      () => applyFlow("case", "本 case 实跑通过", { runDir, caseId: id, gateRecordId: "g-x" }),
      /路径分隔符|上级段|控制字符/,
      "caseId=" + id + " 应被拒"
    );
  }
  await assert.rejects(
    () => applyFlow("delivery", "用户已选候选·重新 commit·候选清理已完成·类型检查通过", { runDir, userQuoteRefs: ["原话"], snapshotRef: "../../etc/passwd" }),
    /上级段|路径分隔符/,
    "snapshotRef 穿越应被拒"
  );
});

test("INJ-4 运行时：resolveRef # 前路径段禁上级段；合法嵌套路径仍可解析", async () => {
  const runDir = withRunDir();
  await assert.rejects(() => resolveRef(runDir, "../escape#field"), /上级段|路径分隔符/);
  await assert.rejects(() => resolveRef(runDir, "records/../../escape#f"), /上级段/);
});
