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

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @candidate trellis:A */
/** trellis-case:a3f95de9-33b0-4281-8526-abe28aacedc8 (caseId a3f95de9-33b0-4281-8526-abe28aacedc8) */
test("阶段卡正文 37 行：每步 输入 / 任务书模板 / 产物 / 门禁 / 转移 字段非空；派发点表覆盖 37 行", () => {
  /** @type {{ cards: Array<Record<string, string>> }} */
  const cardDoc = JSON.parse(fs.readFileSync(path.join(ROOT, "reference/stage-cards.json"), "utf8"));
  const cards = cardDoc.cards;
  assert.equal(cards.length, 37, "37 行步骤表逐行一张阶段卡正文");
  for (const c of cards) {
    for (const k of ["step", "name", "actor", "input", "taskBriefTemplate", "output", "gate", "transition"]) {
      assert.ok(typeof c[k] === "string" && c[k].length > 0, "步骤 " + c.step + " 缺字段 " + k);
    }
  }
  /** @type {{ rows: Array<{ step: string, dispatchRoles: string[], taskBriefRequiredFields: string[] }> }} */
  const dispatchDoc = JSON.parse(fs.readFileSync(path.join(ROOT, "reference/dispatch-table.json"), "utf8"));
  const rows = dispatchDoc.rows;
  assert.equal(rows.length, 37, "派发点表覆盖 37 行");
  assert.deepEqual(rows.map((r) => r.step), cards.map((c) => c.step), "派发点表步骤号与阶段卡一一对齐");
  const withRoles = rows.filter((r) => r.dispatchRoles.length > 0);
  assert.ok(withRoles.length >= 10, "至少 10 步需要派发 subagent");
  for (const r of withRoles) {
    assert.deepEqual(r.taskBriefRequiredFields, ["目标", "输入引用", "产物 schema", "禁止项"], "任务书四项必填（L111）");
  }
});
