// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import * as queries from "../lib/queries.mjs";
import { TIER_THRESHOLDS_DEFAULT } from "../lib/constants.mjs";

const TODO = { skip: "待阶段 3 实现（lib/queries.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:f5a7456e-788e-40c2-a8d8-154d9a57283a (caseId f5a7456e-788e-40c2-a8d8-154d9a57283a) */
test("派生 query：导出 34 个且关键派生可算（checkRoundVerdict / scaleVerdict）", TODO, () => {
  assert.equal(Object.keys(queries).filter((k) => k !== "default").length, 34);
  /** @type {import("../lib/types.d.ts").CheckRound[]} */
  const rounds = [{ checkKind: "需求梳理检查", roundNo: 1, reason: "r", criteria: [{ criterion: "c", result: "符合", reason: "r" }], designFingerprint: "h1" }];
  assert.equal(queries.checkRoundVerdict(rounds, { checkKind: "需求梳理检查" }), "符合");
  const verdict = queries.scaleVerdict({ nodeCount: 1, layerCount: 1, newModuleCount: 0, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 0 }, TIER_THRESHOLDS_DEFAULT);
  assert.ok(verdict && typeof verdict === "object", "规模判定返回结构化结论（I1.18）");
});
