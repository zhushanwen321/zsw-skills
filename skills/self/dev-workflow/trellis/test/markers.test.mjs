// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
// 8b146a46 同时承担 docs/3 §五「识别器回归」：对 fixtures/ 两语言每个样本跑识别器，按 expect 断言零误报（I1.15）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanCandidateMarkers, scanCaseIdMarkers, collectInterpreterComments } from "../lib/markers.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const FAKE_ID = "11111111-1111-4111-8111-111111111111";
const SRC = [
  "/** @candidate trellis:A */",
  "export const X = 1;",
  "/** trellis-case:" + FAKE_ID + " */",
  "export function t() {}",
  "// 为了看清为什么这里要跳过空值（解释性注释）",
].join("\n");

/** trellis-case:8b146a46-edc4-42f0-8e59-4df993e6ede7 (caseId 8b146a46-edc4-42f0-8e59-4df993e6ede7) */
/** trellis-annotation: N3 已落实现 lib/markers.mjs（候选 / caseId 标记与解释性注释识别 + fixtures 零误报），本节点 case 去 skip（RS-35） */
test("标记扫描：候选标记 / caseId 标记识别，两者不计入解释性注释（I1.14）；fixtures mjs / ts 逐样本零误报（I1.15）", {}, async () => {
  const cand = await scanCandidateMarkers(SRC, "a.mjs");
  assert.equal(cand.length, 1);
  assert.equal(cand[0].candidateMarker.candidateId, "A");
  const ids = await scanCaseIdMarkers(SRC, "a.mjs");
  assert.equal(ids.length, 1);
  assert.equal(ids[0].caseId, FAKE_ID);
  const comments = await collectInterpreterComments(SRC);
  assert.equal(comments.length, 1, "候选标记与 caseId 标记不进解释性注释集");
  // fixtures 逐样本：按 kind 选识别器，按 expect 断言命中 / 不命中；字符串字面量、正则字面量里的标记样式文本必须不命中
  for (const lang of ["mjs", "ts"]) {
    /** @type {{ language: string, samples: Array<{ id: string, kind: string, text: string, expect: string }> }} */
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", lang, "cases.json"), "utf8"));
    assert.equal(doc.language, lang);
    for (const s of doc.samples) {
      const file = s.id + "." + lang;
      const hit = s.expect === "命中";
      const where = lang + " " + s.id + " " + s.kind + " 期望" + s.expect;
      if (s.kind === "候选标记") {
        const found = await scanCandidateMarkers(s.text, file);
        if (hit) assert.ok(found.length >= 1, where); else assert.equal(found.length, 0, where);
      } else if (s.kind === "caseId 标记") {
        const found = await scanCaseIdMarkers(s.text, file);
        if (hit) assert.ok(found.length >= 1, where); else assert.equal(found.length, 0, where);
      } else {
        const found = await collectInterpreterComments(s.text);
        if (hit) assert.ok(found.length >= 1, where); else assert.equal(found.length, 0, where);
      }
      for (const c of await collectInterpreterComments(s.text)) {
        assert.ok(!/@candidate trellis:|trellis-case:/.test(c), where + "：解释性注释集混入了标记");
      }
    }
  }
});
