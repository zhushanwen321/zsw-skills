// 阶段 5 交付物：模板样例（templates/）可解析且字段齐备（行为级断言）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @candidate trellis:A */
/** trellis-case:8c04c2d7-fd61-414c-8ba1-9f3b16fea829 (caseId 8c04c2d7-fd61-414c-8ba1-9f3b16fea829) */
test("templates 三样：技能配置样例五字段 + 档位 + 基线；呈报模板九项；ADR 模板字段齐", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "templates/config-sample.json"), "utf8"));
  for (const k of ["languageType", "testCommand", "testExcludeArgs", "attackCards", "tierThresholds", "tier", "baselineCommit"]) {
    assert.ok(k in cfg, "配置样例缺 " + k);
  }
  assert.ok(Array.isArray(cfg.languageType) && cfg.languageType.length >= 1);
  const pres = JSON.parse(fs.readFileSync(path.join(ROOT, "templates/presentation-template.json"), "utf8"));
  assert.equal(pres.fields.length, 9, "呈报模板九项（D86）");
  assert.equal(pres.sections.length, 9);
  const adr = fs.readFileSync(path.join(ROOT, "templates/adr-template.md"), "utf8");
  for (const k of ["adrId", "决策标题", "选定候选标识", "不采用的在选候选标识", "决策理由", "影响节点标识", "选择原话引用"]) {
    assert.ok(adr.includes(k), "ADR 模板缺 " + k);
  }
});
