// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { buildPanoramaModel, checkModelGate, renderPanoramaHtml, writePanorama } from "../lib/diagram.mjs";

const TODO = { skip: "待阶段 3 实现（lib/diagram.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:5ea6df5e-09a7-44a8-9b49-54f38ed70e4b (caseId 5ea6df5e-09a7-44a8-9b49-54f38ed70e4b) */
test("领域全景图：I2.16 六项模型门禁零红，同记录两次生成字节级相同（docs/3 §3.6）", TODO, async () => {
  const model = await buildPanoramaModel({}, "outline");
  const gate = await checkModelGate(model);
  assert.equal(gate.ok, true, "合法候选六项零红");
  const html1 = await renderPanoramaHtml(model);
  const html2 = await renderPanoramaHtml(model);
  assert.equal(html1, html2, "同记录两次生成字节级相同（布局确定性）");
  assert.ok(!/https?:\/\//.test(html1), "不引外部网络（渲染库内嵌）");
  const written = await writePanorama("/tmp/run", "outline", "A");
  assert.match(written.path, /views\/domain-panorama-A\.html$/);
});
