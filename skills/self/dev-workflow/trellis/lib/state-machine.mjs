// state-machine 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').MachineName} MachineName */

/** @candidate trellis:A */
const TRANSITION_TARGET_RESOLVERS_O_A = Object.freeze(/** @type {import("../types/outline-fill.d.ts").TransitionTargetResolver_O_A[]} */ ([
  "self",
  "blockedFrom",
  "revisionLayer",
  "gapLayer",
  "archive",
  "dropFromScope",
  "revisionFrom",
  "handoffExit",
]));
/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */

/**
 * 加载 transitions/ 下的全部转移表（docs/3 §3.2：表由 scripts/gen-transitions.mjs 从 docs/1 §4 生成）。
 * @param {string} tablesDir transitions 目录绝对路径
 * @returns {Promise<Record<MachineName, { transitions: Array<{ from: string; event: string; to: string }> }>>}
 */
export async function loadTransitionTables(tablesDir) {
  throw notImplemented("state-machine.loadTransitionTables（阶段 1）：" + tablesDir);
}

/**
 * 求一条转移的目标状态（动态目标走解析器名，I1.16 / docs/3 §3.2）。
 * @param {{ from: string; event: string; to: string }} rule
 * @param {string} currentState
 * @param {Record<string, unknown>} payload 事件载荷（blockedFromState / revisionFrom / agentJudgment 等）
 * @returns {Promise<string>}
 */
export async function resolveTarget(rule, currentState, payload) {
  throw notImplemented("state-machine.resolveTarget（阶段 1）：" + rule.to + " / " + currentState + " / " + Object.keys(payload).length);
}

/**
 * 唯一转移入口：表外转移 fail-fast（退出码 1，不猜「最接近」）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function transition(machine, event, payload) {
  throw notImplemented("state-machine.transition（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}

/**
 * 某状态下的合法事件清单（表外转移的报错信息要用）。
 * @param {MachineName} machine
 * @param {string} state
 * @returns {Promise<string[]>}
 */
export async function legalEvents(machine, state) {
  throw notImplemented("state-machine.legalEvents（阶段 1）：" + machine + "@" + state);
}

/**
 * 重放转移日志，重建各机当前态（崩溃恢复 O39）。
 * @param {string[]} logLines log/transitions.jsonl 的逐行内容
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitions(logLines) {
  throw notImplemented("state-machine.replayTransitions（阶段 1）：" + logLines.length);
}

/** @candidate trellis:A */
/**
 * 门禁 / 检查 / 类型检查驱动的转移流程骨架（含判红回退）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function applyGatedTransitionFlow_D_A(machine, event, payload) {
  throw notImplemented("state-machine.applyGatedTransitionFlow_D_A（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}

/** @candidate trellis:A */
/**
 * 用户原话驱动的转移流程骨架（对齐①② / 停等 / 否决 / 放弃 / 裁决）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function applyUserDecisionFlow_D_A(machine, event, payload) {
  throw notImplemented("state-machine.applyUserDecisionFlow_D_A（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}

/** @candidate trellis:A */
/**
 * 授权托管 / 托管处置驱动的转移流程骨架。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function applyDelegatedFlow_D_A(machine, event, payload) {
  throw notImplemented("state-machine.applyDelegatedFlow_D_A（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}

/** @candidate trellis:A */
/**
 * 设计代理 / 宿主产物事件驱动的转移流程骨架（候选产出 / commit / 补全 / 集成 / 写回）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function applyArtifactFlow_D_A(machine, event, payload) {
  throw notImplemented("state-machine.applyArtifactFlow_D_A（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}

/** @candidate trellis:A */
/**
 * 派发中断 / 阻塞出口 / 补记录自环的转移流程骨架。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function applyInterruptFlow_D_A(machine, event, payload) {
  throw notImplemented("state-machine.applyInterruptFlow_D_A（阶段 1）：" + machine + "." + event + " / " + Object.keys(payload).length);
}
