// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { buildProof, finishDelivery } from "../lib/proof.mjs";

const TODO = { skip: "待阶段 4 实现（lib/proof.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:3671a50c-3e59-4700-842e-fbe8302debc9 (caseId 3671a50c-3e59-4700-842e-fbe8302debc9) */
test("接口 ProofFinishApi：完成证明九字段齐全 + finishDelivery 原子转 已交付（I1.5 / I1.19）", TODO, async () => {
  const delivery = /** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "验收", tierChanges: [{ changeId: "t-1", previousTier: "core", after: "full" }] }));
  const proof = await buildProof(delivery);
  for (const key of ["deliveryIdentity", "finalCommits", "requirementCoverage", "acceptanceVerdict", "effectiveCaseAttempts", "assertionChangeSummary", "designConformanceAndAttackRefs", "residualList", "decisionRecordRefs"]) {
    assert.ok(key in proof, "完成证明九字段缺 " + key);
  }
  const res = await finishDelivery(delivery);
  assert.match(res.proofPath, /proof\.json$/);
});
