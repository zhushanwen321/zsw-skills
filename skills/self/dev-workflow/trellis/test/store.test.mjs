// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { resolveRunDir, ensureRunDir, atomicWriteJson, readJson, hashEnvelope, verifyEnvelope, activeDeliveryPath, claimActiveDelivery, releaseActiveDelivery, nextSequence } from "../lib/store.mjs";
import { appendRecord, readRecords, validateRecord, resolveRef } from "../lib/records.mjs";

const TODO = { skip: "待阶段 1 / 阶段 2 实现（lib/store.mjs、lib/records.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:c6789932-6546-48fc-8c1f-bc05065d6aff (caseId c6789932-6546-48fc-8c1f-bc05065d6aff) */
test("接口 RecordStoreApi：执行目录推导、哈希信封拒读、追加式记录校验与引用解析", TODO, async () => {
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
});
