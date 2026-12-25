// 阶段 5 协议文本的验收骨架：阶段卡索引现已可用，断言为行为级（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { STAGE_CARD_FILES_O_A } from "../reference/index.mjs";

/** @candidate trellis:A */
/** trellis-case:37e5407d-b51a-4dda-ba2e-a151122aa63e (caseId 37e5407d-b51a-4dda-ba2e-a151122aa63e) */
test("协议文本：阶段卡索引覆盖 docs/4 §9.1 步骤表 37 行，编号 2a / 13b / 17b 齐备", () => {
  const keys = Object.keys(STAGE_CARD_FILES_O_A);
  assert.equal(keys.length, 37, "37 行步骤表逐行一张阶段卡");
  for (const k of ["1", "2", "2a", "13b", "17b", "19"]) assert.ok(k in STAGE_CARD_FILES_O_A, "缺步骤 " + k);
});
