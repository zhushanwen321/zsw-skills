import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, readJson, verifyEnvelope } from "./store.mjs";
import { appendRecord, readRecords } from "./records.mjs";
import { checkRoundVerdict, delegatedAuthority, nodeLayer } from "./queries.mjs";
import { renderStatus } from "./views.mjs";

/** @typedef {import('./types.d.ts').MachineName} MachineName */
/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').CheckRound} CheckRound */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {Record<MachineName, { transitions: TransitionRule[] }>} TransitionTables
 */

/** @type {Map<string, TransitionTables>} */
const TABLES_CACHE = new Map();

const DEFAULT_TABLES_DIR = join(MODULE_DIR, "..", "transitions");

/**
 * @param {string} tablesDir
 * @returns {TransitionTables}
 */
function loadTables(tablesDir) {
  const dir = resolve(tablesDir) === tablesDir ? tablesDir : resolve(MODULE_DIR, "..", tablesDir);
  const cached = TABLES_CACHE.get(dir);
  if (cached) return cached;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  /** @type {TransitionTables} */
  const tables = /** @type {TransitionTables} */ ({});
  for (const file of files) {
    const table = /** @type {{ machine?: unknown, rules?: unknown }} */ (JSON.parse(readFileSync(join(dir, file), "utf8")));
    if (typeof table.machine !== "string" || !Array.isArray(table.rules)) {
      throw new Error("设施错误（退出码 2）：转移表文件缺少 machine / rules：" + join(dir, file));
    }
    tables[/** @type {MachineName} */ (table.machine)] = { transitions: /** @type {TransitionRule[]} */ (table.rules) };
  }
  TABLES_CACHE.set(dir, tables);
  return tables;
}

/**
 * @param {string} event
 * @returns {string}
 */
function normalizeEvent(event) {
  return event.replace(/（[^（]*）/g, "").replace(/\s+/g, "");
}

/**
 * @param {MachineName} machine
 * @returns {TransitionRule[]}
 */
function tableOf(machine) {
  const tables = loadTables(DEFAULT_TABLES_DIR);
  const table = tables[machine];
  if (!table) throw new Error("未知状态机（退出码 2）：" + machine);
  return /** @type {TransitionRule[]} */ (table.transitions);
}

/**
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @returns {Promise<string | null>}
 */
async function readCurrentState(machine, payload) {
  const declared = payload.currentState;
  if (typeof declared === "string" && declared.length > 0) return declared;
  const runDir = payload.runDir;
  if (typeof runDir === "string" && runDir.length > 0) {
    const view = /** @type {{ state?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
    if (view && typeof view.state === "string") return view.state;
  }
  return null;
}

/**
 * @param {Record<string, unknown>} payload
 * @param {string} key
 * @returns {string}
 */
function requirePayloadState(payload, key) {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("动态目标求不出（退出 2）：解析器需要载荷字段 " + key + "（docs/3 §3.2）");
  }
  return value;
}

/**
 * @param {TransitionRule[]} candidates
 * @param {Record<string, unknown>} payload
 * @returns {TransitionRule | null}
 */
function pickCandidate(candidates, payload) {
  for (const key of ["blockedFromState", "revisionLayer", "gapLayer", "revisionFrom"]) {
    const value = payload[key];
    if (typeof value === "string" && value.length > 0) {
      const hit = candidates.find((r) => r.to === value);
      if (hit) return hit;
    }
  }
  if (payload.acceptedAsResidual === true) {
    const hit = candidates.find((r) => r.to === "blockedFrom");
    if (hit) return hit;
  }
  if (payload.agentJudgment === "是") {
    const hit = candidates.find((r) => r.to === "详细设计");
    if (hit) return hit;
  }
  if (payload.agentJudgment === "否") {
    const hit = candidates.find((r) => r.to === "执行计划");
    if (hit) return hit;
  }
  return candidates.find((r) => (r.to === "blockedFrom" || r.to === "handoffExit") && typeof payload.blockedFromState === "string") ?? null;
}

/**
 * @param {TransitionRule[]} rules
 * @param {string} event
 * @param {string | null} currentState
 * @param {Record<string, unknown>} payload
 * @returns {TransitionRule | null}
 */
function matchRule(rules, event, currentState, payload) {
  const scoped = currentState === null ? rules : rules.filter((r) => r.from === currentState);
  const exact = scoped.filter((r) => r.event === event);
  if (exact.length === 1) return exact[0];
  const target = normalizeEvent(event);
  const candidates = scoped.filter((r) => normalizeEvent(r.event) === target);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const branched = pickCandidate(candidates, payload);
  if (branched) return branched;
  const targets = [...new Set(candidates.map((r) => r.to))];
  if (targets.length === 1) return candidates[0];
  throw new Error("事件歧义：同一（当前态, 事件）命中多条不同目标的转移规则，不猜（退出码 1/2 语义，需在载荷给出分支依据或用事件原文）＝" + candidates.map((r) => JSON.stringify(r.event) + " → " + r.to).join("；"));
}

/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {string | null} currentState
 * @returns {Promise<Error>}
 */
async function outsideTableError(machine, event, currentState) {
  const legal = currentState === null ? [] : await legalEvents(machine, currentState);
  const where = currentState === null ? "当前态未知（载荷无 currentState / runDir）" : "当前态=" + currentState;
  const detail = currentState === null ? "事件未被任何表行匹配" : "该态合法事件：" + (legal.length > 0 ? legal.join(" / ") : "（无）");
  return new Error("表外转移（退出码 1，不落盘）：machine=" + machine + " " + where + " 事件=" + event + "；" + detail);
}

/**
 * 加载 transitions/ 下的全部转移表（docs/3 §3.2：表由 scripts/gen-transitions.mjs 从 docs/1 §4 生成）。
 * @param {string} tablesDir transitions 目录绝对路径
 * @returns {Promise<Record<MachineName, { transitions: Array<{ from: string; event: string; to: string }> }>>}
 */
export async function loadTransitionTables(tablesDir) {
  return loadTables(tablesDir);
}

/**
 * 求一条转移的目标状态（动态目标走解析器名，I1.16 / docs/3 §3.2）。
 * @param {{ from: string; event: string; to: string }} rule
 * @param {string} currentState
 * @param {Record<string, unknown>} payload 事件载荷（blockedFromState / revisionFrom / agentJudgment 等）
 * @returns {Promise<string>}
 */
export async function resolveTarget(rule, currentState, payload) {
  const to = rule.to;
  if (to === "self") return currentState;
  if (to === "blockedFrom") return requirePayloadState(payload, "blockedFromState");
  if (to === "revisionLayer") return requirePayloadState(payload, "revisionLayer");
  if (to === "gapLayer") return requirePayloadState(payload, "gapLayer");
  if (to === "archive") return "留档";
  if (to === "dropFromScope") return "移出需求清单";
  if (to === "revisionFrom") {
    const initiatedFrom = requirePayloadState(payload, "revisionFrom");
    return initiatedFrom === "开发" ? "执行计划" : initiatedFrom;
  }
  if (to === "handoffExit") {
    const blockedFromState = requirePayloadState(payload, "blockedFromState");
    if (blockedFromState === "开发" || blockedFromState === "缺陷攻击" || blockedFromState === "验收") {
      if (payload.acceptedAsResidual === true) return blockedFromState;
      if (payload.agentJudgment === "是") return "详细设计";
      if (payload.agentJudgment === "否") return "执行计划";
      throw new Error("动态目标求不出（退出 2）：to=handoffExit 需要 payload.agentJudgment（是 / 否）或 acceptedAsResidual=true（I1.26 分流）");
    }
    return blockedFromState;
  }
  return to;
}

/**
 * 唯一转移入口：表外转移 fail-fast（退出码 1，不猜「最接近」）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string }>}
 */
export async function transition(machine, event, payload) {
  const rules = tableOf(machine);
  const currentState = await readCurrentState(machine, payload);
  const rule = matchRule(rules, event, currentState, payload);
  if (!rule) throw await outsideTableError(machine, event, currentState);
  const from = rule.from;
  const to = await resolveTarget(rule, from, payload);
  return { from, to };
}

/**
 * 某状态下的合法事件清单（表外转移的报错信息要用）。
 * @param {MachineName} machine
 * @param {string} state
 * @returns {Promise<string[]>}
 */
export async function legalEvents(machine, state) {
  const rules = tableOf(machine);
  const events = /** @type {string[]} */ ([]);
  for (const rule of rules) {
    if (rule.from === state && !events.includes(rule.event)) events.push(rule.event);
  }
  return events;
}

/**
 * 重放转移日志，重建各机当前态（崩溃恢复 O39）。
 * @param {string[]} logLines log/transitions.jsonl 的逐行内容
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitions(logLines) {
  /** @type {Record<string, string>} */
  const state = {};
  for (let i = 0; i < logLines.length; i++) {
    const trimmed = logLines[i].trim();
    if (trimmed.length === 0) continue;
    const parsed = /** @type {unknown} */ (JSON.parse(trimmed));
    const verdict = verifyEnvelope(parsed);
    if (!verdict.ok) {
      throw new Error("哈希信封不符（手改记录，拒读）：log/transitions.jsonl 第 " + String(i + 1) + " 行；" + verdict.problems.join("；"));
    }
    const entry = /** @type {{ machine?: unknown, to?: unknown }} */ (parsed);
    if (typeof entry.machine === "string" && typeof entry.to === "string") {
      state[entry.machine] = entry.to;
    }
  }
  return /** @type {Record<MachineName, string>} */ (state);
}

/**
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
function flowRunDir(payload) {
  const runDir = payload.runDir;
  if (typeof runDir !== "string" || runDir.length === 0) {
    throw new Error("用法错误（退出码 2）：流程转移需要 payload.runDir（TransitionKernelApi.applyTransition 口径，docs/3 §3.2）");
  }
  return runDir;
}

/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {string | null} currentState
 * @returns {Promise<void>}
 */
async function ensureEventInTable(machine, event, currentState) {
  if (currentState === null) return;
  const legal = await legalEvents(machine, currentState);
  if (!legal.some((e) => normalizeEvent(e) === normalizeEvent(event))) {
    throw new Error("表外转移（退出码 1，不落盘）：machine=" + machine + " 当前态=" + currentState + " 事件=" + event + "；该态合法事件：" + (legal.length > 0 ? legal.join(" / ") : "（无）"));
  }
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} payload
 * @returns {Promise<void>}
 */
async function requireQuotesInSnapshot(runDir, payload) {
  const quotes = payload.userQuoteRefs;
  if (!Array.isArray(quotes) || quotes.length === 0) {
    throw new Error("用法错误（退出码 2）：用户原话驱动的转移载荷必带 userQuoteRefs（I1.2）");
  }
  const snapshotRef = payload.snapshotRef;
  if (typeof snapshotRef !== "string" || snapshotRef.length === 0) {
    throw new Error("用法错误（退出码 2）：用户原话驱动的转移载荷必带 snapshotRef（I2.14）");
  }
  const snapshot = /** @type {{ userMessages?: unknown } | null} */ (await readJson(join(runDir, "snapshot", snapshotRef + ".json")));
  const entries = Array.isArray(snapshot?.userMessages) ? snapshot.userMessages : [];
  const messages = entries.map((m) => (typeof m === "string" ? m : typeof (/** @type {{ text?: unknown }} */ (m))?.text === "string" ? /** @type {{ text: string }} */ (m).text : ""));
  for (const quote of quotes) {
    const text = typeof quote === "string" ? quote : String(quote);
    if (!messages.some((m) => m.includes(text))) {
      throw new Error("原话引用不在对话快照（I1.2，拒绝转移）：引用=" + JSON.stringify(text) + " snapshotRef=" + snapshotRef);
    }
  }
}

/**
 * @param {string} runDir
 * @param {string} gateRecordId
 * @param {string} event
 * @param {string} [gateTrigger]
 * @returns {Promise<import('../types/interfaces.d.ts').TransitionEvidenceKeys>}
 */
export async function recordEvidence(runDir, gateRecordId, event, gateTrigger) {
  const gates = await readRecords(runDir, "GateRecord");
  const gate = gates.find((g) => /** @type {{ id?: unknown }} */ (g).id === gateRecordId);
  if (!gate) {
    throw new Error("门禁记录不在场（退出码 2）：gateRecordId=" + gateRecordId + " 在 runDir=" + runDir + " 无对应 GateRecord（docs/3 §3.2）");
  }
  const expected = event.includes("判红") ? "判红" : "通过";
  const result = /** @type {{ result?: unknown }} */ (gate).result;
  if (result !== expected) {
    throw new Error("门禁记录与事件不一致（退出码 2）：事件=" + event + " 要求记录结果=" + expected + "，实际=" + String(result) + "（gateRecordId=" + gateRecordId + "）");
  }
  const items = Array.isArray(/** @type {{ redItems?: unknown }} */ (gate).redItems) ? /** @type {{ redItems: Array<{ redItemId?: unknown }> }} */ (gate).redItems : [];
  const redItemRefs = /** @type {string[]} */ ([]);
  for (const item of items) {
    if (typeof item.redItemId === "string" && item.redItemId.length > 0) redItemRefs.push(item.redItemId);
  }
  const keys = /** @type {import('../types/interfaces.d.ts').TransitionEvidenceKeys} */ ({ gateRecordId, redItemRefs });
  if (typeof gateTrigger === "string") keys.gateTrigger = gateTrigger;
  return keys;
}

/**
 * @param {string} runDir
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyTransition(runDir, machine, event, payload) {
  const gateRecordId = payload.gateRecordId;
  const keys = typeof gateRecordId === "string" && gateRecordId.length > 0
    ? await recordEvidence(runDir, gateRecordId, event, typeof payload.gateTrigger === "string" ? payload.gateTrigger : undefined)
    : null;
  const moved = await transition(machine, event, payload);
  const rest = { ...payload };
  delete rest.runDir;
  delete rest.currentState;
  /** @type {Record<string, unknown>} */
  const row = { seq: 1, machine, event, from: moved.from, to: moved.to, at: new Date().toISOString(), ...rest };
  if (keys) {
    row.gateRecordId = keys.gateRecordId;
    if (keys.redItemRefs.length > 0) row.redItemRefs = keys.redItemRefs;
    if (typeof keys.gateTrigger === "string") row.gateTrigger = keys.gateTrigger;
  }
  const receipt = await appendRecord(runDir, "TransitionLogEntry", row);
  const previous = /** @type {{ blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
  const blockedFromState = typeof payload.blockedFromState === "string"
    ? payload.blockedFromState
    : typeof previous?.blockedFromState === "string" ? previous.blockedFromState : null;
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: moved.to, updatedAt: new Date().toISOString(), blockedFromState });
  return { from: moved.from, to: moved.to, logSeq: Number(receipt) };
}

/**
 * 门禁 / 检查 / 类型检查驱动的转移流程骨架（含判红回退）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyGatedTransitionFlow(machine, event, payload) {
  const runDir = flowRunDir(payload);
  const gateRecordId = payload.gateRecordId;
  if (typeof gateRecordId !== "string" || gateRecordId.length === 0) {
    throw new Error("用法错误（退出码 2）：门禁驱动转移的载荷必带 gateRecordId（docs/3 §3.2）");
  }
  await recordEvidence(runDir, gateRecordId, event, typeof payload.gateTrigger === "string" ? payload.gateTrigger : undefined);
  const currentState = await readCurrentState(machine, payload);
  await ensureEventInTable(machine, event, currentState);
  const moved = await applyTransition(runDir, machine, event, payload);
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = /** @type {{ rounds?: CheckRound[] } | undefined} */ (deliveries[0]);
  checkRoundVerdict(delivery?.rounds ?? [], { checkKind: typeof payload.checkKind === "string" ? payload.checkKind : "" });
  await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery ?? { state: moved.to })));
  return moved;
}

/**
 * 用户原话驱动的转移流程骨架（对齐①② / 停等 / 否决 / 放弃 / 裁决）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyUserDecisionFlow(machine, event, payload) {
  const runDir = flowRunDir(payload);
  await requireQuotesInSnapshot(runDir, payload);
  const currentState = await readCurrentState(machine, payload);
  await ensureEventInTable(machine, event, currentState);
  const moved = await applyTransition(runDir, machine, event, payload);
  const deliveries = await readRecords(runDir, "Delivery");
  await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (deliveries[0] ?? { state: moved.to })));
  return moved;
}

/**
 * 授权托管 / 托管处置驱动的转移流程骨架。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyDelegatedFlow(machine, event, payload) {
  const runDir = flowRunDir(payload);
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = /** @type {{ delegatedHandlings?: unknown[] } | undefined} */ (deliveries[0]);
  const authority = delegatedAuthority(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery ?? {})));
  if (authority !== true) {
    throw new Error("用法错误（退出码 2）：授权托管为假不得走托管驱动转移（queries.delegatedAuthority=" + String(authority) + "）");
  }
  const handling = payload.delegatedHandling ?? { event, at: new Date().toISOString() };
  const merged = { ...delivery, delegatedHandlings: [...(Array.isArray(delivery?.delegatedHandlings) ? delivery.delegatedHandlings : []), handling] };
  await appendRecord(runDir, "Delivery", merged);
  const currentState = await readCurrentState(machine, payload);
  await ensureEventInTable(machine, event, currentState);
  const moved = await applyTransition(runDir, machine, event, payload);
  await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (merged)));
  return moved;
}

/**
 * 设计代理 / 宿主产物事件驱动的转移流程骨架（候选产出 / commit / 补全 / 集成 / 写回）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyArtifactFlow(machine, event, payload) {
  const runDir = flowRunDir(payload);
  const currentState = await readCurrentState(machine, payload);
  await ensureEventInTable(machine, event, currentState);
  const moved = await applyTransition(runDir, machine, event, payload);
  const designs = await readRecords(runDir, "DetailedDesign");
  const design = /** @type {{ nodes?: NodeDeclaration[] } | undefined} */ (designs[0]);
  nodeLayer(design?.nodes ?? [], typeof payload.nodeId === "string" ? payload.nodeId : "");
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = /** @type {{ rounds?: CheckRound[] } | undefined} */ (deliveries[0]);
  checkRoundVerdict(delivery?.rounds ?? [], { checkKind: typeof payload.checkKind === "string" ? payload.checkKind : "" });
  await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery ?? { state: moved.to })));
  return moved;
}

/**
 * 派发中断 / 阻塞出口 / 补记录自环的转移流程骨架。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number }>}
 */
export async function applyInterruptFlow(machine, event, payload) {
  const runDir = flowRunDir(payload);
  const logPath = join(runDir, "log", "transitions.jsonl");
  const logLines = existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter((l) => l.trim().length > 0) : [];
  const replayed = await replayTransitions(logLines);
  const view = /** @type {{ state?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
  if (typeof view?.state === "string" && typeof replayed[machine] === "string" && replayed[machine] !== view.state) {
    throw new Error("设施错误（退出码 2）：转移日志重放（" + machine + "=" + replayed[machine] + "）与 state 视图（" + view.state + "）不一致（O39 → 阻塞待用户）");
  }
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = /** @type {{ handlings?: unknown[] } | undefined} */ (deliveries[0]);
  const handling = payload.handling ?? { event, at: new Date().toISOString() };
  await appendRecord(runDir, "Delivery", { ...delivery, handlings: [...(Array.isArray(delivery?.handlings) ? delivery.handlings : []), handling] });
  const currentState = await readCurrentState(machine, payload);
  await ensureEventInTable(machine, event, currentState);
  const moved = await applyTransition(runDir, machine, event, payload);
  await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery ?? { state: moved.to })));
  return moved;
}
