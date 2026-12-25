// 阶段 5 交付物：语言正反例 fixtures/，供标记识别器零误报回归（docs/3 §五、I1.15）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @candidate trellis:A */
/** trellis-case:9f996b57-0d23-4c85-a301-5374b8a5329a (caseId 9f996b57-0d23-4c85-a301-5374b8a5329a) */
test("fixtures 正反例：mjs 与 ts 各含候选标记 / caseId 标记 / 解释性注释的正例与负例", () => {
  for (const lang of ["mjs", "ts"]) {
    /** @type {{ language: string, samples: Array<{ id: string, kind: string, text: string, expect: string }> }} */
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", lang, "cases.json"), "utf8"));
    assert.equal(doc.language, lang);
    const samples = doc.samples;
    assert.ok(samples.length >= 6, lang + " 正反例不足");
    for (const s of samples) {
      assert.ok(s.id && s.kind && typeof s.text === "string" && ["命中", "不命中"].includes(s.expect), "样例字段不全 " + s.id);
    }
    for (const kind of ["候选标记", "caseId 标记", "解释性注释"]) {
      assert.ok(samples.some((s) => s.kind === kind && s.expect === "命中"), lang + " 缺 " + kind + " 正例");
      assert.ok(samples.some((s) => s.kind === kind && s.expect === "不命中"), lang + " 缺 " + kind + " 负例");
    }
  }
});
