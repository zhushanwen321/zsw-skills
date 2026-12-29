// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as queries from "../lib/queries.mjs";
import { TIER_THRESHOLDS_DEFAULT } from "../lib/constants.mjs";

/** trellis-case:f5a7456e-788e-40c2-a8d8-154d9a57283a (caseId f5a7456e-788e-40c2-a8d8-154d9a57283a) */
test("派生 query：导出 36 个且关键派生可算（checkRoundVerdict / scaleVerdict）", () => {
  assert.equal(Object.keys(queries).filter((k) => k !== "default").length, 36);
  /** @type {import("../lib/types.d.ts").CheckRound[]} */
  const rounds = [{ checkKind: "需求梳理检查", roundNo: 1, reason: "r", criteria: [{ criterion: "c", result: "符合", reason: "r" }], designFingerprint: "h1" }];
  assert.equal(queries.checkRoundVerdict(rounds, { checkKind: "需求梳理检查" }), "符合");
  const verdict = queries.scaleVerdict({ nodeCount: 1, layerCount: 1, newModuleCount: 0, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 0 }, TIER_THRESHOLDS_DEFAULT);
  assert.ok(verdict && typeof verdict === "object", "规模判定返回结构化结论（I1.18）");
  /** trellis-annotation: N2 补测（f5a7456e 块内）：checkRoundVerdict 按 residualGapIds 排除已接受为残余的缺口（I1.26） */
  /** @type {import("../lib/types.d.ts").CheckRound[]} */
  const gapRounds = [{ checkKind: "详细设计检查", roundNo: 1, reason: "r", criteria: [{ criterion: "c1", result: "符合", reason: "r" }, { criterion: "c2", result: "不符合", reason: "r", gapId: "g-1" }], designFingerprint: "h1" }];
  assert.equal(queries.checkRoundVerdict(gapRounds, { checkKind: "详细设计检查" }), "不符合");
  assert.equal(queries.checkRoundVerdict(gapRounds, { checkKind: "详细设计检查" }, ["g-1"]), "符合");
  assert.equal(queries.checkRoundVerdict(gapRounds, { checkKind: "详细设计检查" }, ["g-9"]), "不符合");
  /** trellis-annotation: N2 补测（f5a7456e 块内）：effectiveAttackCards 按清单标识 cardId 去重（PG-15 / RS-33），增 / 删按序生效 */
  /** @type {import("../lib/types.d.ts").AttackCardEntry[]} */
  const cards = Array.from({ length: 9 }, (_, i) => ({ cardId: "card-" + String(i), reason: "r" }));
  const config = /** @type {import("../lib/types.d.ts").SkillConfigFile} */ ({ attackCards: cards });
  assert.equal(queries.effectiveAttackCards(config, [{ planId: "p-1", configDiff: [{ cardId: "card-0", operation: "增", reason: "dup" }] }], []).length, 9);
  assert.equal(queries.effectiveAttackCards(config, [{ planId: "p-1", configDiff: [{ cardId: "card-3", operation: "删", reason: "gone" }] }], []).length, 8);
});

/** trellis-case:d5c120b4-4603-4e32-92ac-4143e00befb9 (caseId d5c120b4-4603-4e32-92ac-4143e00befb9) */
test("派生 query：testBaselineCommit 三支取最近（cleanupCommitHash / 修订 afterCommit / user-keep），三支皆无抛错", () => {
  const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
  const revParse = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD~2", "HEAD~1", "HEAD"], { encoding: "utf8" });
  assert.equal(revParse.status, 0, String(revParse.stderr));
  const [head2, head1, head] = revParse.stdout.trim().split("\n");
  const design = /** @type {import("../lib/types.d.ts").DetailedDesign} */ ({ cleanupCommitHash: head2 });
  assert.equal(queries.testBaselineCommit(design, /** @type {import("../lib/types.d.ts").Delivery} */ ({ taskRepo: repoRoot })), head2);
  const revisionDelivery = /** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ taskRepo: repoRoot, designRevisions: [{ revisionId: "r-1", initiatedFrom: "开发", closedAtPlanId: "p-1", reasonRef: { kind: "缺口", id: "gap-1" }, target: "详细设计", beforeFingerprint: "f0", afterFingerprint: "f1", affected: { requirementIds: [], nodeIds: [], caseIds: ["c-1"], deletedNodeIds: [] }, scopeChanged: "否", beforeCommit: head2, afterCommit: head1 }] }));
  assert.equal(queries.testBaselineCommit(design, revisionDelivery), head1);
  const keepDelivery = /** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ ...revisionDelivery, commits: [{ commitKind: "user-keep", hash: head, step: "停等", at: "2026-12-26T00:00:00Z" }] }));
  assert.equal(queries.testBaselineCommit(design, keepDelivery), head);
  assert.throws(() => queries.testBaselineCommit(/** @type {import("../lib/types.d.ts").DetailedDesign} */ ({}), /** @type {import("../lib/types.d.ts").Delivery} */ ({ taskRepo: repoRoot })), /需要测试基线 commit/);
});
