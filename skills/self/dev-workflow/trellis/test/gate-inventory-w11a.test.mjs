// W11(a) → 0.16 收编状态合同测试：reference/gate-criteria-inventory.json 盘点表与 cli/trellis.mjs 的对账。
// 0.16 W11(b) 已把 17 个盘点阶段全部收编进机器判据（GATE_IMPL_STAGES = 20 阶段全集，STAGE_JUDGES 分发
// 17 个新阶段判据函数，原 4b / 13 / 15b 保留本文件判据函数）；盘点表保留作历史判据契约档案，其 17 阶段
// 必须全部 ⊆ GATE_IMPL_STAGES 且 ⊆ STAGE_JUDGES 分发键，且 targetModule 指向的判据文件真实落盘。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
  const match = source.match(/const GATE_STAGE_SUPPORT = Object\.freeze\(\{([\s\S]*?)\}\);/);
  if (match === null) throw new Error("cli/trellis.mjs 中找不到 GATE_STAGE_SUPPORT 定义");
  return [...match[1].matchAll(/"([^"]+)":\s*"/g)].map((entry) => entry[1]);
}

/** @param {string} source @returns {string[]} */
function parseImplStages(source) {
  const match = source.match(/const GATE_IMPL_STAGES = Object\.freeze\(\[([\s\S]*?)\]\);/);
  if (match === null) throw new Error("cli/trellis.mjs 中找不到 GATE_IMPL_STAGES 定义");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

/** 解析 STAGE_JUDGES 的键 → 判据导出名映射。 @param {string} source @returns {Record<string, string>} */
function parseStageJudges(source) {
  const match = source.match(/const STAGE_JUDGES = Object\.freeze\(\{([\s\S]*?)\}\);/);
  if (match === null) throw new Error("cli/trellis.mjs 中找不到 STAGE_JUDGES 定义");
  /** @type {Record<string, string>} */
  const map = {};
  for (const entry of match[1].matchAll(/"([^"]+)":\s*(judgeStage\w+)/g)) map[entry[1]] = entry[2];
  return map;
}

/** @typedef {"stage" | "docSteps" | "existingCliCheck" | "hostScriptsEvidence" | "targetModule"} InventoryScalarField */
/** @typedef {"reusableLogic" | "missingLogic" | "recordChanges" | "positiveCases" | "negativeCases"} InventoryArrayField */
/** @type {InventoryScalarField[]} */
const SCALAR_FIELDS = ["stage", "docSteps", "existingCliCheck", "hostScriptsEvidence", "targetModule"];
/** @type {InventoryArrayField[]} */
const ARRAY_FIELDS = ["reusableLogic", "missingLogic", "recordChanges", "positiveCases", "negativeCases"];
const ALL_FIELDS = [...SCALAR_FIELDS, ...ARRAY_FIELDS];

test("0.16 收编状态：GATE_IMPL_STAGES = 20 阶段全集，盘点表 17 阶段全部 ⊆ 门禁支持集合与可分发判据", () => {
  const support = parseSupportKeys(cliSource);
  const impl = parseImplStages(cliSource);
  const judges = parseStageJudges(cliSource);
  assert.equal(support.length, 20, "GATE_STAGE_SUPPORT 应为 20 阶段");
  assert.equal(new Set(impl).size, impl.length, "GATE_IMPL_STAGES 不得重复");
  assert.deepEqual([...impl].sort(), [...support].sort(), "0.16 收编完成后 GATE_IMPL_STAGES 应恰好等于 20 个支持阶段");
  assert.deepEqual(Object.keys(judges).sort(), inventory.stages.map((entry) => entry.stage).sort(), "STAGE_JUDGES 分发键应恰好为盘点表 17 个新阶段");
  for (const stage of Object.keys(judges)) assert.ok(impl.includes(stage), "可分发判据阶段 " + stage + " 必须在 GATE_IMPL_STAGES 内");
  for (const legacyStage of ["4b", "13", "15b"]) assert.ok(!Object.hasOwn(judges, legacyStage), legacyStage + " 保留原判据逻辑，不在新判据表内");
});

test("盘点表 17 阶段条目无重复、不含原三阶段与遗留 3a，且判据模块文件已落盘", () => {
  const impl = parseImplStages(cliSource);
  const judges = parseStageJudges(cliSource);
  const actual = inventory.stages.map((entry) => entry.stage);
  assert.equal(inventory.stages.length, 17);
  assert.equal(new Set(actual).size, actual.length, "盘点表内部 stage 不得重复");
  for (const entry of inventory.stages) {
    assert.ok(impl.includes(entry.stage), "盘点阶段 " + entry.stage + " 应已收编进 GATE_IMPL_STAGES");
    assert.ok(Object.hasOwn(judges, entry.stage), "盘点阶段 " + entry.stage + " 应有可分发判据函数");
    const moduleFile = join(here, "..", "lib", "gates", "stage-" + entry.stage + ".mjs");
    assert.ok(existsSync(moduleFile), "判据模块文件应已落盘：" + moduleFile);
    assert.match(cliSource, new RegExp("import \\{ " + judges[entry.stage] + " \\} from \"\\.\\./lib/gates/stage-" + entry.stage.replace(".", "\\.") + "\\.mjs\";"));
  }
  for (const kept of ["4b", "13", "15b", "3a"]) assert.ok(!actual.includes(kept), kept + " 不应出现在 17 新阶段盘点表");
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
