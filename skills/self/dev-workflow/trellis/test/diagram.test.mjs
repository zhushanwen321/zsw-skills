import test from "node:test";
import assert from "node:assert/strict";
import { buildPanoramaModel, checkModelGate, renderPanoramaHtml, writePanorama } from "../lib/diagram.mjs";
import { runCli } from "../cli/trellis.mjs";
import { claimActiveDelivery, resolveRunDir } from "../lib/store.mjs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const io = () => {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  return { out, err, io: { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) } };
};

/** trellis-case:5ea6df5e-09a7-44a8-9b49-54f38ed70e4b (caseId 5ea6df5e-09a7-44a8-9b49-54f38ed70e4b) */
test("领域全景图：I2.16 六项模型门禁零红，同记录两次生成字节级相同（docs/3 §3.6）", async () => {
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

/** trellis-case:2ccdb1c9-8534-4e1e-94d7-4a6140127402 (caseId 2ccdb1c9-8534-4e1e-94d7-4a6140127402) */
test("负例：I2.16 六项不满足（状态不在实体枚举取值 / 转移端点无入边）→ 模型门禁红，退出 1 不生成视图", async () => {
  const bad = { contexts: [], entities: [{ name: "X", coreFields: ["state: 开|关"] }], stateMachines: [{ ownerEntity: "X", states: ["开", "关", "坏"], initialState: "开", transitions: [{ from: "开", to: "开", event: "e" }] }], relations: [] };
  const gate = await checkModelGate(bad);
  assert.equal(gate.ok, false, "状态 坏 ∉ 枚举取值 = 红（I2.16 ③）");
  assert.ok(gate.problems.some((p) => p.includes("③") || p.includes("枚举")), "problems 列出 I2.16 ③ 条款");
  // 0.16 新协议：图从任务仓源码静态提取 DomainModelIR——负例 = 临时仓里放不合规源码，
  // 九项门禁判红退 1 且不产 artifacts/*.html（不再依赖旧候选记录模型字段）
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-diagram-red-home-"));
  process.env.TRELLIS_HOME = home;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-diagram-red-repo-"));
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "broken.ts"), [
      "export interface Broken { status: string; }",
      "export const CTX_BAD = 1;",
      "defineStateMachine({",
      "  id: 'brokenSm', ownerEntity: 'Broken', stateField: 'status',",
      "  states: ['init', 'ghost'], initialState: 'nowhere',",
      "  transitions: [{ from: 'init', to: 'lost', event: 'go' }],",
      "});",
      "",
    ].join("\n"));
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-diagram-red" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: new Date().toISOString() });
    const s = io();
    assert.equal(await runCli(["diagram", "outline", "broken-model"], s.io), 1, "模型门禁红 = 退出 1 且不生成");
    assert.match(s.err.join("\n"), /I2\.16|模型一致性/);
    assert.equal(existsSync(join(runDir, "artifacts", "domain-panorama-broken-model.html")), false, "九项不过不产 HTML");
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
});
