// views 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').Delivery} Delivery */
/** @typedef {import('./types.d.ts').ExecutionPlan} ExecutionPlan */
/** @typedef {import('./types.d.ts').ScaleMetrics} ScaleMetrics */

/**
 * 原子写只读视图（复用 tree-plant 的 writeView 形态）。
 * @param {string} dir
 * @param {string} name
 * @param {string} content
 * @returns {Promise<string>} 写入路径
 */
export async function writeView(dir, name, content) {
  throw notImplemented("views.writeView（阶段 3）：" + dir + " / " + name + " / " + content.length);
}

/**
 * status 渲染（七机当前态 + 下一步建议 + 一致性核对）。
 * @param {Delivery} delivery
 * @returns {Promise<string>}
 */
export async function renderStatus(delivery) {
  throw notImplemented("views.renderStatus（阶段 3）：" + delivery.deliveryId);
}

/**
 * 层序视图。
 * @param {ExecutionPlan} plan
 * @returns {Promise<string>}
 */
export async function renderLayerOrder(plan) {
  throw notImplemented("views.renderLayerOrder（阶段 3）：" + plan.planId);
}

/**
 * 规模判定视图。
 * @param {ScaleMetrics} metrics
 * @returns {Promise<string>}
 */
export async function renderScale(metrics) {
  throw notImplemented("views.renderScale（阶段 3）：" + String(metrics !== undefined));
}

/** @candidate trellis:A */
const VIEWS_CONTRACT_D_A = Object.freeze({ node: "N6", stage: 3, api: ["writeView", "renderStatus", "renderLayerOrder", "renderScale"] });
