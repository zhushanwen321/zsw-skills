// W11(a) 合同测试：reference/gate-criteria-inventory.json 与 cli/trellis.mjs 的 GATE_STAGE_SUPPORT / GATE_IMPL_STAGES 对账。
// 口径：盘点覆盖数 = docs/3 §3.1 门禁 20 阶段 − 机器判据已实现 3 阶段（4b / 13 / 15b）= 17；
// 每个阶段条目 10 个字段齐备且全非空，positiveCases / negativeCases 各 ≥1 条且写明「输入 → 期望」。
// 契约行为：W11(b) 每把一个阶段收编进 GATE_IMPL_STAGES，未实现集合即变，本测试转红提示同步更新盘点表——这是设计意图，不是缺陷。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cliSource = readFileSync(join(here, "../cli/trellis.mjs"), "utf8");

/**
 * reference/gate-criteria-inventory.json 的阶段条目形态（10 个约定字段）。
 * @typedef {Object} GateStageInventoryEntry
 * @property {string} stage
 * @property {string} docSteps
 * @property {string} existingCliCheck
 * @property {string} hostScriptsEvidence
 * @property {string[]} reusableLogic
 * @property {string[]} missingLogic
 * @property {string[]} recordChanges
 * @property {string[]} positiveCases
 * @property {string[]} negativeCases
 * @property {string} targetModule
 */

/** @type {{ stages: GateStageInventoryEntry[] }} */
const inventory = JSON.parse(readFileSync(join(here, "../reference/gate-criteria-inventory.json"), "utf8"));

/** @param {string} source @returns {string[]} */
function parseSupportKeys(source) {
  const match = /** @type {RegExpMatchArray | null} */ (source.match(/const GATE_STAGE_SUPPORT = Object\.freeze\(\{([\s\S]*?)\}\);/));
  assert.ok(match, "cli/trellis.mjs 中找不到 GATE_STAGE_SUPPORT 定义");
  const body = /** @type {RegExpMatchArray} */ (match)[1];
  return [...body.matchAll(/"([^"]+)":\s*"/g)].map((entry) => entry[1]);
}

/** @param {string} source @returns {string[]} */
function parseImplStages(source) {
  const match = /** @type {RegExpMatchArray | null} */ (source.match(/const GATE_IMPL_STAGES = Object\.freeze\(\[([\s\S]*?)\]\);/));
  assert.ok(match, "cli/trellis.mjs 中找不到 GATE_IMPL_STAGES 定义");
  const body = /** @type {RegExpMatchArray} */ (match)[1];
  return [...body.matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

/** @typedef {"stage" | "docSteps" | "existingCliCheck" | "hostScriptsEvidence" | "targetModule"} InventoryScalarField */
/** @typedef {"reusableLogic" | "missingLogic" | "recordChanges" | "positiveCases" | "negativeCases"} InventoryArrayField */
/** @typedef {InventoryScalarField | InventoryArrayField} InventoryField */
/** @type {InventoryScalarField[]} */
const SCALAR_FIELDS = ["stage", "docSteps", "existingCliCheck", "hostScriptsEvidence", "targetModule"];
/** @type {InventoryArrayField[]} */
const ARRAY_FIELDS = ["reusableLogic", "missingLogic", "recordChanges", "positiveCases", "negativeCases"];
const ALL_FIELDS = [...SCALAR_FIELDS, ...ARRAY_FIELDS];

test("盘点表只含 stages 数组，覆盖数 = GATE_STAGE_SUPPORT 数 − GATE_IMPL_STAGES 数 = 17", () => {
  const support = parseSupportKeys(cliSource);
  const impl = parseImplStages(cliSource);
  assert.equal(support.length, 20, "GATE_STAGE_SUPPORT 应为 20 阶段");
  assert.equal(impl.length, 3, "GATE_IMPL_STAGES 应为 4b / 13 / 15b 三阶段");
  assert.equal(Object.keys(inventory).length, 1, "盘点表顶层只允许 stages 一个键");
  assert.ok(Array.isArray(inventory.stages), "stages 必须是数组");
  assert.equal(inventory.stages.length, support.length - impl.length, "覆盖数应等于未实现阶段数");
  assert.equal(inventory.stages.length, 17, "覆盖数应为 17");
});

test("清单与未实现阶段集合对账：无遗漏、无多列、无重复", () => {
  const support = parseSupportKeys(cliSource);
  const impl = parseImplStages(cliSource);
  const expected = support.filter((stage) => !impl.includes(stage));
  const actual = inventory.stages.map((entry) => entry.stage);
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    "盘点阶段集合应恰好等于 GATE_STAGE_SUPPORT − GATE_IMPL_STAGES",
  );
  assert.equal(new Set(actual).size, actual.length, "盘点表内部 stage 不得重复");
  assert.equal(new Set(expected).size, expected.length, "GATE_STAGE_SUPPORT 内部不得重复");
});

test("已实现阶段（4b / 13 / 15b）与遗留阶段（3a）不入盘点表", () => {
  const impl = parseImplStages(cliSource);
  const actual = inventory.stages.map((entry) => entry.stage);
  for (const stage of impl) {
    assert.ok(!actual.includes(stage), "已实现阶段 " + stage + " 不应出现在盘点表");
  }
  assert.ok(!actual.includes("3a"), "遗留阶段 3a 不在 GATE_STAGE_SUPPORT，不应出现在盘点表");
});

test("每个阶段条目 10 个字段齐备且全非空（数组字段各 ≥1 条）", () => {
  for (const entry of inventory.stages) {
    assert.deepEqual(Object.keys(entry).sort(), [...ALL_FIELDS].sort(), "阶段 " + entry.stage + " 字段集应恰好为 10 个约定字段");
    for (const field of SCALAR_FIELDS) {
      assert.equal(typeof entry[field], "string", "阶段 " + entry.stage + " 字段 " + field + " 应为字符串");
      assert.ok(entry[field].trim().length > 0, "阶段 " + entry.stage + " 字段 " + field + " 不得为空");
    }
    for (const field of ARRAY_FIELDS) {
      assert.ok(Array.isArray(entry[field]), "阶段 " + entry.stage + " 字段 " + field + " 应为数组");
      assert.ok(entry[field].length >= 1, "阶段 " + entry.stage + " 字段 " + field + " 至少 1 条");
      for (const item of entry[field]) {
        assert.equal(typeof item, "string", "阶段 " + entry.stage + " 字段 " + field + " 条目应为字符串");
        assert.ok(item.trim().length > 0, "阶段 " + entry.stage + " 字段 " + field + " 存在空条目");
      }
    }
    assert.equal(entry.targetModule, "lib/gates/" + entry.stage + ".mjs", "阶段 " + entry.stage + " targetModule 应为 lib/gates/<stage>.mjs");
  }
});

test("positiveCases / negativeCases 写明输入与期望（可测输入输出形态）", () => {
  for (const entry of inventory.stages) {
    for (const item of entry.positiveCases) {
      assert.ok(item.includes("输入：") && item.includes("期望："), "阶段 " + entry.stage + " positiveCases 条目应含「输入：」与「期望：」");
    }
    for (const item of entry.negativeCases) {
      assert.ok(item.includes("输入：") && item.includes("期望："), "阶段 " + entry.stage + " negativeCases 条目应含「输入：」与「期望：」");
    }
  }
});

test("docSteps 写明 docs/1 §4.8 / docs/3 §3.4 / docs/4 §9.1 三处出处", () => {
  for (const entry of inventory.stages) {
    assert.ok(entry.docSteps.includes("docs/1 §4.8"), "阶段 " + entry.stage + " docSteps 应引 docs/1 §4.8");
    assert.ok(entry.docSteps.includes("docs/3 §3.4"), "阶段 " + entry.stage + " docSteps 应引 docs/3 §3.4");
    assert.ok(entry.docSteps.includes("docs/4 §9.1"), "阶段 " + entry.stage + " docSteps 应引 docs/4 §9.1");
  }
});
