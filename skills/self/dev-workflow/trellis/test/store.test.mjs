// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRunDir, ensureRunDir, atomicWriteJson, readJson, hashEnvelope, verifyEnvelope, activeDeliveryPath, claimActiveDelivery, releaseActiveDelivery, nextSequence } from "../lib/store.mjs";
import { appendRecord, readRecords, validateRecord, resolveRef } from "../lib/records.mjs";

/** trellis-case:c6789932-6546-48fc-8c1f-bc05065d6aff (caseId c6789932-6546-48fc-8c1f-bc05065d6aff) */
test("接口 RecordStoreApi：执行目录推导、哈希信封拒读、追加式记录校验与引用解析", async () => {
  const { runDir } = await resolveRunDir({ repoDir: "/tmp/repo", branch: "main", delivery: "d-1" }, {}, { create: false });
  assert.match(runDir, /repo\/main\/d-1$/);
  const sealed = hashEnvelope({ stage: "配置", result: "通过" });
  assert.equal(verifyEnvelope(sealed).ok, true);
  assert.equal(verifyEnvelope({ ...sealed, result: "判红" }).ok, false, "手改记录拒读（哈希信封不符）");
  await assert.rejects(() => appendRecord("/tmp/run", "Delivery", {}), /schema|校验/);
  await assert.rejects(() => resolveRef("/tmp/run", "悬空引用"), /悬空|设施错误/);
  assert.ok(JSON.stringify(sealed).length <= 16 * 1024, "单条记录哈希信封 ≤ 16KB（执行目录存储容量约束）");
  for (const fn of [ensureRunDir, atomicWriteJson, readJson, activeDeliveryPath, claimActiveDelivery, releaseActiveDelivery, nextSequence, readRecords, validateRecord]) {
    assert.equal(typeof fn, "function");
  }
  const tempRun = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-n2-"));
  /** trellis-annotation: N2 补测（c6789932 块内）：TransitionLogEntry 追加回执 = 分配 seq 的字符串形式 */
  assert.equal(await appendRecord(tempRun, "TransitionLogEntry", { seq: 1, machine: "delivery", event: "start", from: "空闲", to: "配置", at: "2026-12-26T00:00:00Z" }), "1");
  /** trellis-annotation: N2 补测（c6789932 块内）：占位 seq 被覆盖，第二条按末行 seq + 1 分配为 2 */
  assert.equal(await appendRecord(tempRun, "TransitionLogEntry", { seq: 1, machine: "case", event: "run", from: "未跑", to: "通过", at: "2026-12-26T00:00:01Z", caseId: "c-1" }), "2");
  const transitions = await readRecords(tempRun, "TransitionLogEntry");
  /** trellis-annotation: N2 补测（c6789932 块内）：读回两条且逐行哈希信封校验通过 */
  assert.equal(transitions.length, 2);
  assert.equal(transitions.every((entry) => verifyEnvelope(entry).ok), true);
  assert.equal(/** @type {{seq: number}} */ (transitions[1]).seq, 2);
  const transitionsFile = path.join(tempRun, "log", "transitions.jsonl");
  fs.writeFileSync(transitionsFile, fs.readFileSync(transitionsFile, "utf8").replace("start", "tampered"), "utf8");
  /** trellis-annotation: N2 补测（c6789932 块内）：手改记录（合法 JSON 但信封不符）拒读 */
  await assert.rejects(() => readRecords(tempRun, "TransitionLogEntry"), /哈希信封不符/);
});
