import fs from "node:fs";
import { join } from "node:path";
import { TIER_THRESHOLDS_DEFAULT } from "./constants.mjs";
import { legalEvents } from "./state-machine.mjs";
import { scaleVerdict } from "./queries.mjs";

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
  fs.mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const tmp = join(dir, "." + name + ".tmp-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2));
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
  return file;
}

/**
 * status 渲染（七机当前态 + 下一步建议 + 一致性核对）。
 * @param {Delivery} delivery
 * @param {{ replayChecked?: boolean }} [options] replayChecked = 渲染前是否已按 log/transitions.jsonl 重放核对（CD-10 ⑥：
 *   本函数也被 applyFlow 转移末尾在未核对状态下调用，声明必须是参数化事实而不是硬编码）
 * @returns {Promise<string>}
 */
export async function renderStatus(delivery, options) {
  const record = delivery !== null && typeof delivery === "object" && !Array.isArray(delivery) ? /** @type {{ state?: unknown }} */ (delivery) : null;
  const state = record !== null && typeof record.state === "string" && record.state.length > 0 ? record.state : "（初始）";
  const optionRecord = options !== null && typeof options === "object" ? /** @type {{ replayChecked?: unknown }} */ (options) : {};
  const replayChecked = optionRecord.replayChecked === true;
  const events = await legalEvents("delivery", state);
  const suggestion = events.length > 0 ? events.join(" / ") : "（该态无可走事件）";
  const replayNote = replayChecked
    ? "- 本视图经重放核对后渲染：重放 log/transitions.jsonl 逐行核哈希信封，与 state/*.json 逐机比对一致（O39）。"
    : "- 未经重放核对（诊断草稿）：本视图由当前 state/delivery.json 直接渲染；重放核对由 status 启动时执行，重放 log/transitions.jsonl 逐行核哈希信封，与 state/*.json 逐机比对，不一致 = 设施错误退出 2（O39）。";
  return [
    "# status",
    "",
    "## 七机当前态",
    "",
    "- delivery（交付）：" + state,
    "- 其余六机（requirement / requirement-item / design / impl-record / case / assertion-change）：以 state/<machine>.json 视图为准（status 启动时已按 log/transitions.jsonl 重放逐机核对，docs/3 §4.4）",
    "",
    "## 下一步建议",
    "",
    "- 当前态合法事件：" + suggestion,
    "",
    "## 一致性核对",
    "",
    replayNote,
  ].join("\n");
}

/**
 * 层序视图。
 * @param {ExecutionPlan} plan
 * @returns {Promise<string>}
 */
export async function renderLayerOrder(plan) {
  const record = plan !== null && typeof plan === "object" && !Array.isArray(plan) ? /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (plan)) : {};
  const units = Array.isArray(record.units) ? /** @type {unknown[]} */ (record.units) : [];
  const lines = [
    "# 层序",
    "",
    "- 层号由节点声明派生（queries.layerOrder，I5.9）；本视图按执行计划的单元队列序展开，节点组展开到组内节点。",
    "",
  ];
  units.forEach((unit, index) => {
    const node = unit !== null && typeof unit === "object" && !Array.isArray(unit) ? /** @type {Record<string, unknown>} */ (unit) : {};
    const label = typeof node.groupId === "string"
      ? "节点组 " + node.groupId + "（" + (Array.isArray(node.nodes) ? /** @type {unknown[]} */ (node.nodes).map((id) => String(id)).join("、") : "") + "）"
      : "节点 " + String(node.nodeId);
    lines.push(String(index + 1) + ". " + label);
  });
  return lines.join("\n");
}

/**
 * 规模判定视图。
 * @param {ScaleMetrics} metrics
 * @returns {Promise<string>}
 */
export async function renderScale(metrics) {
  const record = metrics !== null && typeof metrics === "object" && !Array.isArray(metrics) ? /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (metrics)) : {};
  const metricValues = /** @type {ScaleMetrics} */ ({
    nodeCount: numberOf(record, "nodeCount"),
    layerCount: numberOf(record, "layerCount"),
    newModuleCount: numberOf(record, "newModuleCount"),
    requiredTouchFileCount: numberOf(record, "requiredTouchFileCount"),
    caseCount: numberOf(record, "caseCount"),
    e2eCaseCount: numberOf(record, "e2eCaseCount"),
  });
  const verdict = scaleVerdict(metricValues, TIER_THRESHOLDS_DEFAULT);
  const thresholdValues = /** @type {Record<string, number>} */ (/** @type {unknown} */ (TIER_THRESHOLDS_DEFAULT));
  const metricRecord = /** @type {Record<string, number>} */ (/** @type {unknown} */ (metricValues));
  const lines = [
    "# 规模判定",
    "",
    "- 判定：" + (verdict.shouldBeFull ? "任一规模值超阈值，应为 full（I1.18）" : "未超阈值，维持当前档位"),
    "",
  ];
  for (const key of ["nodeCount", "layerCount", "newModuleCount", "requiredTouchFileCount", "caseCount", "e2eCaseCount"]) {
    lines.push("- " + key + "：" + String(metricRecord[key]) + "（阈值 " + String(thresholdValues[key]) + (metricRecord[key] > thresholdValues[key] ? "，超限）" : "）"));
  }
  return lines.join("\n");
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @returns {number}
 */
function numberOf(record, key) {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const VIEWS_CONTRACT = Object.freeze({ node: "N6", stage: 3, api: ["writeView", "renderStatus", "renderLayerOrder", "renderScale"] });
