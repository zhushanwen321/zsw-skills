// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { scanCandidateMarkers, scanCaseIdMarkers, collectInterpreterComments } from "../lib/markers.mjs";

const TODO = { skip: "待阶段 2 实现（lib/markers.mjs 骨架当前 throw notImplemented）" };

const FAKE_ID = "11111111-1111-4111-8111-111111111111";
const SRC = [
  "/** @candidate trellis:A */",
  "export const X_D_A = 1;",
  "/** trellis-case:" + FAKE_ID + " */",
  "export function t() {}",
  "// 为了看清为什么这里要跳过空值（解释性注释）",
].join("\n");

/** @candidate trellis:A */
/** trellis-case:8b146a46-edc4-42f0-8e59-4df993e6ede7 (caseId 8b146a46-edc4-42f0-8e59-4df993e6ede7) */
test("标记扫描：候选标记 / caseId 标记识别，两者不计入解释性注释（I1.14）", TODO, async () => {
  const cand = await scanCandidateMarkers(SRC, "a.mjs");
  assert.equal(cand.length, 1);
  assert.equal(cand[0].candidateMarker.candidateId, "A");
  const ids = await scanCaseIdMarkers(SRC, "a.mjs");
  assert.equal(ids.length, 1);
  assert.equal(ids[0].caseId, FAKE_ID);
  const comments = await collectInterpreterComments(SRC);
  assert.equal(comments.length, 1, "候选标记与 caseId 标记不进解释性注释集");
});
