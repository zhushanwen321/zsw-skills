// diagram 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').Requirement} Requirement */
/** @typedef {import('./types.d.ts').DetailedDesign} DetailedDesign */
/** @typedef {import('./types.d.ts').Presentation} Presentation */

/**
 * 由记录构造全景图模型（只读派生，不写记录；docs/3 §3.6）。
 * @param {{ requirement?: Requirement; design?: DetailedDesign }} records
 * @param {"outline" | "design"} kind
 * @returns {Promise<unknown>}
 */
export async function buildPanoramaModel(records, kind) {
  throw notImplemented("diagram.buildPanoramaModel（阶段 3）：" + kind + " / " + Object.keys(records).length);
}

/**
 * 模型门禁 I2.16：六项模型一致性 + 图边可追溯。
 * @param {unknown} model buildPanoramaModel 的产物
 * @returns {Promise<{ ok: boolean; problems: string[] }>}
 */
export async function checkModelGate(model) {
  throw notImplemented("diagram.checkModelGate（阶段 3）：" + String(model !== undefined));
}

/**
 * 渲染单页 HTML（内嵌渲染库与数据，不联网；布局确定性）。
 * @param {unknown} model
 * @returns {Promise<string>}
 */
export async function renderPanoramaHtml(model) {
  throw notImplemented("diagram.renderPanoramaHtml（阶段 3）：" + String(model !== undefined));
}

/**
 * 生成并写 views/domain-panorama-<id>.html。
 * @param {string} runDir
 * @param {"outline" | "design"} kind
 * @param {string} id
 * @returns {Promise<{ path: string; ok: boolean; problems: string[] }>}
 */
export async function writePanorama(runDir, kind, id) {
  throw notImplemented("diagram.writePanorama（阶段 3）：" + runDir + " / " + kind + " / " + id);
}

/**
 * 呈报渲染（模型 / 关联 / 状态机三项同时给全景图路径）。
 * @param {Presentation} presentation
 * @returns {Promise<string>}
 */
export async function renderPresentation(presentation) {
  throw notImplemented("diagram.renderPresentation（阶段 3）：" + String(presentation !== undefined));
}

/** @candidate trellis:A */
const DIAGRAM_CONTRACT_D_A = Object.freeze({ node: "N6", stage: 3, api: ["buildPanoramaModel", "checkModelGate", "renderPanoramaHtml", "writePanorama", "renderPresentation"] });
