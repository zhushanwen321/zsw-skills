// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { buildPanoramaModel, checkModelGate, renderPanoramaHtml, writePanorama } from "../lib/diagram.mjs";
import { runCli } from "../cli/trellis.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TODO = { skip: "待阶段 3 实现（lib/diagram.mjs 骨架当前 throw notImplemented）" };

const io = () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  return { out, err, io: { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) } };
};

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
  const written = await writePanorama(mkdtempSync(join(tmpdir(), "trellis-panorama-")), "outline", "A");
  assert.match(written.path, /views\/domain-panorama-A\.html$/);
});

/** @candidate trellis:A */
/** trellis-case:2ccdb1c9-8534-4e1e-94d7-4a6140127402 (caseId 2ccdb1c9-8534-4e1e-94d7-4a6140127402) */
test("负例：I2.16 六项不满足（状态不在实体枚举取值 / 转移端点无入边）→ 模型门禁红，退出 1 不生成视图", TODO, async () => {
  const bad = { contexts: [], entities: [{ name: "X", coreFields: ["state: 开|关"] }], stateMachines: [{ ownerEntity: "X", states: ["开", "关", "坏"], initialState: "开", transitions: [{ from: "开", to: "开", event: "e" }] }], relations: [] };
  const gate = await checkModelGate(bad);
  assert.equal(gate.ok, false, "状态 坏 ∉ 枚举取值 = 红（I2.16 ③）");
  assert.ok(gate.problems.some((p) => p.includes("③") || p.includes("枚举")), "problems 列出 I2.16 ③ 条款");
  const s = io();
  assert.equal(await runCli(["diagram", "outline", "不合法的候选"], s.io), 1, "模型门禁红 = 退出 1 且不生成");
  assert.match(s.err.join("\n"), /I2\.16|模型一致性/);
});
