import crypto from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertSafeRefId, atomicWriteJson, hashEnvelope, readEnvelopeJson, readJson, verifyEnvelope } from "./store.mjs";
import { renderStatus, writeView } from "./views.mjs";
import { appendRecord, appendTransitionLogLineLocked, prevalidateRecord, readRecords, resolveRef, withTransitionLock } from "./records.mjs";
import { checkRoundVerdict, delegatedAuthority, effectiveNodes, nodeLayer, pausedDelegation } from "./queries.mjs";
import { getTransitionTable, TRANSITION_TABLES } from "./transition-tables.mjs";

export {
  TRANSITION_MACHINE_NAMES,
  TRANSITION_TABLES,
  getTransitionTable,
  DELIVERY_TRANSITIONS,
  REQUIREMENT_TRANSITIONS,
  DESIGN_TRANSITIONS,
  REQUIREMENT_ITEM_TRANSITIONS,
  IMPL_RECORD_TRANSITIONS,
  CASE_TRANSITIONS,
  ASSERTION_CHANGE_TRANSITIONS,
} from "./transition-tables.mjs";

/** @typedef {import('./types.d.ts').MachineName} MachineName */
/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').CheckRound} CheckRound */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionFamily} TransitionFamily */
/** @typedef {import('./types.d.ts').Verdict} Verdict */
/** @typedef {{ runDir: string; machine: MachineName; event: string; payload: Record<string, unknown>; rule: TransitionRule; from?: string; to?: string; authority?: boolean; deliveryAggregate?: Record<string, unknown> | null }} FamilyCheckContext */
/** @typedef {(ctx: FamilyCheckContext) => Promise<void>} FamilyCheck */
/** @typedef {{ gateRecordId: import('./types.d.ts').Ident, gateTrigger?: string, redItemRefs: import('./types.d.ts').Ident[] }} TransitionEvidenceKeys */

/**
 * @typedef {Record<MachineName, { transitions: TransitionRule[] }>} TransitionTables
 */

export const INSTANCE_MAP_MACHINES = /** @type {ReadonlySet<MachineName>} */ (new Set(["case", "impl-record"]));

/** @type {Map<MachineName, string[]>} */
const INITIAL_TARGETS_CACHE = new Map();

/** @type {Map<MachineName, string[]>} */
const REPLAY_TARGETS_CACHE = new Map();

/**
 * @param {MachineName} machine
 * @returns {string[]}
 */
function machineReplayTargets(machine) {
  const cached = REPLAY_TARGETS_CACHE.get(machine);
  if (cached) return cached;
  const rules = tableOf(machine);
  const targets = [...new Set([...targetStateUniverse(machine), ...rules.map((rule) => rule.to)])];
  REPLAY_TARGETS_CACHE.set(machine, targets);
  return targets;
}

/**
 * @param {MachineName} machine
 * @returns {string[]}
 */
function machineInitialTargets(machine) {
  const cached = INITIAL_TARGETS_CACHE.get(machine);
  if (cached) return cached;
  const targets = tableOf(machine).filter((rule) => rule.from === "（初始）").map((rule) => rule.to);
  INITIAL_TARGETS_CACHE.set(machine, targets);
  return targets;
}

/** @type {Partial<Record<MachineName, string>>} */
const MACHINE_EXIT_LABELS = /** @type {Partial<Record<MachineName, string>>} */ (Object.freeze({
  design: "作废（留档）",
  "impl-record": "留档（经新份）",
  case: "不生效（留档）",
}));

/** @type {Record<string, string>} */
const LAYER_TARGETS = /** @type {Record<string, string>} */ (Object.freeze({
  "模型": "模型补全中",
  "用例": "三层补全中",
  "接口": "三层补全中",
  "流程": "三层补全中",
}));

const RESOLVER_TARGETS = new Set(["self", "blockedFrom", "revisionLayer", "gapLayer", "archive", "dropFromScope", "revisionFrom", "handoffExit"]);

// why(ADR-018): 载荷键只有 ∈ 白名单才允许进日志行
/** @type {ReadonlySet<string>} */
const LOG_ENTRY_ALLOWED_KEYS = new Set([
  "seq", "machine", "event", "from", "to", "at", "planId", "nodeId", "caseId", "gateRecordId", "gateRecordIds",
  "checkRoundRef", "checkRoundRefs", "attemptRef", "leaseRef", "presentationRef", "snapshotRef", "delegatedHandlingRef",
  "confirmationRef", "redItemRefs", "gapRefs", "revisionRefs", "revisionLayer", "gateTrigger", "tableRow", "conditions", "note",
  "userMessageRef",
  "blockedFromState", "gapLayer", "revisionFrom", "acceptedAsResidual", "agentJudgment", "checkKind", "candidateId",
  "layer", "userQuoteRefs", "handling", "delegatedHandling", "gateStage", "gateExpectedHead", "quoteSelectedAt",
]);

/**
 * @param {string} event
 * @returns {string}
 */
function normalizeEvent(event) {
  return event.replace(/（[^（]*）/g, "").replace(/\s+/g, "");
}

// why(ADR-018): 数据源 = transition-tables 表常量，未知机名 fail-fast
/**
 * @param {MachineName} machine
 * @returns {TransitionRule[]}
 */
function tableOf(machine) {
  return /** @type {TransitionRule[]} */ (getTransitionTable(machine));
}

/**
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @returns {Promise<string | null>}
 */
// why(ADR-018): 只读磁盘 state 视图，载荷声明的 currentState 一律不看
/**
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @param {{ allowPayloadState?: boolean }} [options]
 * @returns {Promise<string | null>}
 */
async function readCurrentState(machine, payload, options) {
  if (options?.allowPayloadState === true) {
    const declared = payload.currentState;
    if (typeof declared === "string" && declared.length > 0) return declared;
  }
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
 * @param {MachineName} machine
 * @returns {string[]}
 */
function fromStateEnum(machine) {
  const seen = new Set();
  for (const rule of tableOf(machine)) seen.add(rule.from);
  return [...seen];
}

/**
 * @param {MachineName} machine
 * @returns {string[]}
 */
function targetStateUniverse(machine) {
  const rules = tableOf(machine);
  const seen = new Set(fromStateEnum(machine));
  for (const rule of rules) {
    if (!RESOLVER_TARGETS.has(rule.to)) seen.add(rule.to);
  }
  const exitLabel = MACHINE_EXIT_LABELS[machine];
  if (exitLabel !== undefined) seen.add(exitLabel);
  if (rules.some((rule) => rule.to === "dropFromScope")) seen.add("移出需求清单");
  return [...seen];
}

/**
 * @param {MachineName} machine
 * @returns {string[]}
 */
function legalBlockedSources(machine) {
  const excluded = new Set(["阻塞待用户", "（初始）"]);
  return fromStateEnum(machine).filter((state) => !excluded.has(state));
}

/**
 * @param {MachineName} machine
 * @param {string} value
 * @param {string} fieldName
 * @returns {void}
 */
function validateBlockedSource(machine, value, fieldName) {
  const allowed = legalBlockedSources(machine);
  if (allowed.includes(value)) return;
  throw new Error("用法错误（退出码 2）：" + fieldName + "=" + JSON.stringify(value) + " 不是合法来源状态；合法值域（该机表行 from 值 ∩ 非终态非阻塞，docs/1 §3.1）=" + allowed.join(" / "));
}

/**
 * @param {MachineName} machine
 * @param {unknown} value
 * @returns {string | null}
 */
function legalBlockedSourceOrNull(machine, value) {
  return typeof value === "string" && legalBlockedSources(machine).includes(value) ? value : null;
}

// why(ADR-018): 视图 blockedFromState 是阻塞来源态的唯一持久化权威
/**
 * @param {string} runDir
 * @returns {Promise<string>}
 */
async function viewBlockedFromStateOf(runDir) {
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  return view !== null && typeof view === "object" && !Array.isArray(view) && view.state === "阻塞待用户" && typeof view.blockedFromState === "string" && view.blockedFromState.length > 0 ? view.blockedFromState : "";
}

// why(ADR-018): 载荷 blockedFromState 只与视图比对，不等退 2
/**
 * @param {Record<string, unknown>} payload
 * @param {MachineName} [machine]
 * @returns {Promise<string>}
 */
async function blockedFromStateForTarget(payload, machine) {
  const payloadState = requirePayloadState(payload, "blockedFromState");
  if (machine === undefined || typeof payload.runDir !== "string" || payload.runDir.length === 0) return payloadState;
  const viewState = await viewBlockedFromStateOf(payload.runDir);
  return viewState.length > 0 ? viewState : payloadState;
}

/**
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function registeredRecordOf(machine, payload) {
  const runDir = payload.runDir;
  if (typeof runDir !== "string" || runDir.length === 0) return null;
  /** @type {string | null} */
  let file = null;
  if (machine === "delivery") file = "records/delivery.json";
  else if (machine === "requirement") file = "records/requirement.json";
  else if (machine === "design") file = "records/design.json";
  else if (machine === "case") {
    const caseId = payload.caseId;
    if (typeof caseId === "string" && caseId.length > 0) file = "records/cases/" + caseId + ".json";
  }
  if (file === null) return null;
  // why(ADR-017): 管线读记录一律严格信封读；宽容读只作 status 诊断
  return /** @type {Record<string, unknown> | null} */ (await readEnvelopeJson(join(runDir, file)));
}

/**
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @returns {Promise<string | null>}
 */
async function readRegisteredState(machine, payload) {
  const record = await registeredRecordOf(machine, payload);
  const state = record !== null && typeof record.state === "string" && record.state.length > 0 ? record.state : null;
  if (state === null) return null;
  return fromStateEnum(machine).includes(state) ? state : null;
}

/**
 * @param {TransitionRule[]} candidates
 * @param {Record<string, unknown>} payload
 * @returns {TransitionRule | null}
 */
function pickCandidate(candidates, payload) {
  for (const key of ["revisionLayer", "gapLayer"]) {
    const value = payload[key];
    if (typeof value !== "string" || value.length === 0) continue;
    const target = LAYER_TARGETS[value];
    if (target === undefined) {
      throw new Error("用法错误（退出码 2）：分支键 " + key + "=" + JSON.stringify(value) + " 不在合法值域 " + Object.keys(LAYER_TARGETS).join(" / ") + "（lib/types.d.ts LayerName；层名 → 补全态映射固化自 transitions/design.json「修订所属层 / 缺口所属层」多目标行，docs/1 §4.3）");
    }
    const hit = candidates.find((r) => r.to === target);
    if (hit) return hit;
  }
  for (const key of ["blockedFromState", "revisionFrom"]) {
    const value = payload[key];
    if (typeof value !== "string" || value.length === 0) continue;
    const hit = candidates.find((r) => r.to === value);
    if (hit) return hit;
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
 * @param {TransitionRule[]} rules
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ rule: TransitionRule | null, fromState: string | null }>}
 */
async function locatePipelineRule(machine, rules, event, payload) {
  const registered = await readRegisteredState(machine, payload);
  if (registered !== null && !machineInitialTargets(machine).includes(registered)) {
    return { rule: matchRule(rules, event, registered, payload), fromState: registered };
  }
  const initRule = matchRule(rules.filter((r) => r.from === "（初始）"), event, null, payload);
  if (initRule) return { rule: initRule, fromState: initRule.from };
  if (registered !== null) return { rule: matchRule(rules, event, registered, payload), fromState: registered };
  return { rule: null, fromState: null };
}

/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {string | null} fromState
 * @param {Record<string, unknown>} payload
 * @returns {Promise<Error>}
 */
async function missingRuleError(machine, event, fromState, payload) {
  if (fromState !== null) return outsideTableError(machine, event, fromState);
  if (typeof payload.runDir === "string" && payload.runDir.length > 0) {
    return new Error("设施错误（退出码 2）：state/" + machine + ".json 视图缺失且无登记快照可回退（（初始）行不匹配该事件）：需先 init 或修复 state 视图后重试（DR-9 / PG-41 窗口，docs/3 §3.2）");
  }
  return outsideTableError(machine, event, null);
}

/**
 * @param {Record<string, unknown>} payload
 * @param {string} entry
 * @returns {void}
 */
function rejectDeclaredCurrentState(payload, entry) {
  if (!("currentState" in payload)) return;
  throw new Error("用法错误（退出码 2）：" + entry + " 载荷不得携带 currentState（当前态唯一权威 = state/<machine>.json 视图 + 转移日志重放；目标求值预览用 transition()）");
}

/**
 * @param {MachineName} machine
 * @param {string} event
 * @returns {Promise<boolean>}
 */
async function requiresGateRecord(machine, event) {
  const rules = tableOf(machine);
  const exact = rules.filter((r) => r.event === event);
  if (exact.length > 0) return exact.some((r) => r.requiresGateRecord === true);
  const target = normalizeEvent(event);
  const normalized = rules.filter((r) => normalizeEvent(r.event) === target);
  return normalized.some((r) => r.requiresGateRecord === true);
}

/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<void>}
 */
async function requireGateRecordId(machine, event, payload) {
  if (!(await requiresGateRecord(machine, event))) return;
  const gateRecordId = payload.gateRecordId;
  if (typeof gateRecordId !== "string" || gateRecordId.length === 0) {
    throw new Error("门禁驱动的转移缺 gateRecordId（退出码 2，不落盘）：machine=" + machine + " 事件=" + event + "（docs/1 §4.8 需门禁记录列 = 是）");
  }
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
 * @param {string} [tablesDir]
 * @returns {Promise<TransitionTables>}
 */
export async function loadTransitionTables(tablesDir) {
  void tablesDir;
  return /** @type {TransitionTables} */ (/** @type {unknown} */ (TRANSITION_TABLES));
}

/**
 * @param {{ from: string; event: string; to: string }} rule
 * @param {string} currentState
 * @param {Record<string, unknown>} payload
 * @param {MachineName} [machine]
 * @returns {Promise<string>}
 */
export async function resolveTarget(rule, currentState, payload, machine) {
  const to = rule.to;
  // why(ADR-018): 载荷来源态必须与视图全等，不等退 2；键不在场不核
  if (currentState === "阻塞待用户" && typeof payload.blockedFromState === "string" && machine !== undefined && typeof payload.runDir === "string" && payload.runDir.length > 0) {
    const viewState = await viewBlockedFromStateOf(payload.runDir);
    if (viewState.length > 0 && payload.blockedFromState !== viewState) {
      throw new Error("用法错误（退出码 2）：blockedFromState 与 state/delivery.json 视图不一致（R5-2：阻塞来源态以视图为唯一权威，载荷值只作比对不作来源；伪造来源态可跨期引用门禁 / 直达任期目标，跳过中途用户决策点）：载荷=" + JSON.stringify(payload.blockedFromState) + " 视图=" + JSON.stringify(viewState) + "；恢复动作 = 载荷 blockedFromState 改为视图值后重试");
    }
  }
  if (to === "self") return currentState;
  if (to === "blockedFrom") {
    const blockedFromState = await blockedFromStateForTarget(payload, machine);
    if (machine !== undefined) validateBlockedSource(machine, blockedFromState, "blockedFromState");
    return blockedFromState;
  }
  if (to === "revisionLayer" || to === "gapLayer") {
    const value = requirePayloadState(payload, to);
    const target = LAYER_TARGETS[value];
    if (target === undefined) {
      throw new Error("用法错误（退出码 2）：解析器 " + to + " 载荷字段 " + to + "=" + JSON.stringify(value) + " 不在合法值域 " + Object.keys(LAYER_TARGETS).join(" / ") + "（lib/types.d.ts LayerName，docs/3 §3.2）");
    }
    return target;
  }
  if (to === "archive") {
    const exitLabel = machine === undefined ? undefined : MACHINE_EXIT_LABELS[machine];
    if (exitLabel === undefined) {
      throw new Error("设施错误（退出码 2）：archive 解析器" + (machine === undefined ? "缺 machine 上下文（内部管线必传）" : "在 " + JSON.stringify(machine) + " 无离集标签映射") + "，离集端点须 ∈ 该机 states ∪ {exitSet}（I2.16 ⑤）");
    }
    return exitLabel;
  }
  if (to === "dropFromScope") return "移出需求清单";
  if (to === "revisionFrom") {
    const initiatedFrom = requirePayloadState(payload, "revisionFrom");
    if (machine !== undefined && !fromStateEnum(machine).includes(initiatedFrom)) {
      throw new Error("用法错误（退出码 2）：revisionFrom=" + JSON.stringify(initiatedFrom) + " 不是该机表行 from 值；合法值域=" + fromStateEnum(machine).join(" / "));
    }
    return initiatedFrom === "开发" ? "执行计划" : initiatedFrom;
  }
  if (to === "handoffExit") {
    const blockedFromState = await blockedFromStateForTarget(payload, machine);
    if (machine !== undefined) validateBlockedSource(machine, blockedFromState, "blockedFromState");
    if (blockedFromState === "开发" || blockedFromState === "缺陷攻击" || blockedFromState === "验收") {
      if (payload.acceptedAsResidual === true) return blockedFromState;
      if (payload.agentJudgment === "是") return "详细设计";
      if (payload.agentJudgment === "否") return "执行计划";
      throw new Error("动态目标求不出（退出 2）：to=handoffExit 需要 payload.agentJudgment（是 / 否）或 acceptedAsResidual=true（I1.26 分流）");
    }
    return blockedFromState;
  }
  if (machine !== undefined && !targetStateUniverse(machine).includes(to)) {
    throw new Error("用法错误（退出码 2）：转移目标 " + JSON.stringify(to) + " 不在该机合法端点集合（表行 from ∪ 具体 to ∪ 离集白名单，I2.16 ⑤）");
  }
  return to;
}

// why(ADR-018): 唯一转移入口，表外转移 fail-fast，不猜最接近行
/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; evidenceResult?: string; requiredRedCategory?: string }>}
 */
export async function transition(machine, event, payload) {
  await requireGateRecordId(machine, event, payload);
  const rules = tableOf(machine);
  const currentState = await readCurrentState(machine, payload, { allowPayloadState: true });
  const located = currentState !== null
    ? { rule: matchRule(rules, event, currentState, payload), fromState: currentState }
    : typeof payload.runDir === "string" && payload.runDir.length > 0
      ? await locatePipelineRule(machine, rules, event, payload)
      : { rule: matchRule(rules, event, null, payload), fromState: null };
  if (!located.rule) throw await missingRuleError(machine, event, located.fromState, payload);
  const from = located.rule.from;
  const to = await resolveTarget(located.rule, from, payload, machine);
  const moved = { from, to };
  const ruleView = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (located.rule));
  if (typeof ruleView.evidenceResult === "string") {
    Object.defineProperty(moved, "evidenceResult", { value: ruleView.evidenceResult, enumerable: false });
  }
  if (typeof ruleView.requiredRedCategory === "string") {
    Object.defineProperty(moved, "requiredRedCategory", { value: ruleView.requiredRedCategory, enumerable: false });
  }
  return moved;
}

/**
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
 * @param {string[]} logLines
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitions(logLines) {
  /** @type {Record<string, string>} */
  const state = {};
  /** @type {Record<string, string>} */
  const lastTo = {};
  /** @type {Record<string, string>} */
  const blockedFrom = {};
  let ordinal = 0;
  for (let i = 0; i < logLines.length; i++) {
    const trimmed = logLines[i].trim();
    if (trimmed.length === 0) continue;
    ordinal += 1;
    const where = "log/transitions.jsonl 第 " + String(i + 1) + " 行";
    let parsed = /** @type {unknown} */ (null);
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("设施错误（退出码 2）：转移日志行不是合法 JSON（半截行，拒读，O39）：" + where);
    }
    const verdict = verifyEnvelope(parsed);
    if (!verdict.ok) {
      throw new Error("哈希信封不符（手改记录，拒读）：" + where + "；" + verdict.problems.join("；"));
    }
    applyReplayEntry(/** @type {Record<string, unknown>} */ (parsed), where, ordinal, lastTo, state, blockedFrom);
  }
  return /** @type {Record<MachineName, string>} */ (state);
}

// why(ADR-019): 断链检出不等于锁死，文案必须指向受控恢复路径
/** @returns {string} */
function o39LineRecoveryNote() {
  return "；恢复动作 = 重新发起同一转移（转移管线经 repairReplayView 受控修复后自动恢复；受控修复只认「重复 seq 且两行 from 相同」的并发遗留形态，按行序号重铸 seq 并重封哈希信封）；仍失败时人工核对 log/transitions.jsonl 并经 repair 流程处理，其余形态禁止手改哈希记录";
}

/**
 * @param {Record<string, unknown>} entry
 * @param {string} where
 * @param {number} ordinal
 * @param {Record<string, string>} lastTo
 * @param {Record<string, string>} state
 * @param {Record<string, string>} blockedFrom
 */
function applyReplayEntry(entry, where, ordinal, lastTo, state, blockedFrom) {
  const machine = entry.machine;
  const from = entry.from;
  const to = entry.to;
  if (typeof machine !== "string" || machine.length === 0 || typeof to !== "string" || to.length === 0 || (typeof from !== "string" && from !== null)) {
    throw new Error("设施错误（退出码 2）：转移日志行缺内核字段或类型不符（O39）：" + where + " machine=" + String(machine) + " from=" + String(from) + " to=" + String(to));
  }
  try {
    tableOf(/** @type {MachineName} */ (machine));
  } catch {
    throw new Error("设施错误（退出码 2）：转移日志行引用未知状态机（O39）：" + where + " machine=" + machine);
  }
  if (entry.seq !== ordinal) {
    throw new Error("设施错误（退出码 2）：转移日志 seq 与行序号不符（O39，须 1 基连续不重复）：" + where + " seq=" + String(entry.seq) + " 应为 " + String(ordinal) + " machine=" + machine + o39LineRecoveryNote());
  }
  if (!machineReplayTargets(/** @type {MachineName} */ (machine)).includes(to)) {
    throw new Error("设施错误（退出码 2）：转移日志行目标态不在该机合法端点集合（O39）：" + where + " machine=" + machine + " to=" + JSON.stringify(to));
  }
  const fromLegal = from === null || from === "（初始）" || fromStateEnum(/** @type {MachineName} */ (machine)).includes(from) || machineInitialTargets(/** @type {MachineName} */ (machine)).includes(from);
  if (!fromLegal) {
    throw new Error("设施错误（退出码 2）：转移日志 entry.from 不在该机合法起点/来源集合（O39）：" + where + " machine=" + machine + " from=" + JSON.stringify(from) + o39LineRecoveryNote());
  }
  if (!INSTANCE_MAP_MACHINES.has(/** @type {MachineName} */ (machine))) {
    lastTo[machine] = to;
    state[machine] = to;
    if (to === "阻塞待用户" && typeof from === "string" && from !== "阻塞待用户") blockedFrom[machine] = from;
  }
}

/** @type {Map<string, { verifiedSize: number, prefixHash: string, ordinal: number, lastTo: Record<string, string>, state: Record<string, string>, blockedFrom: Record<string, string> }>} */
const REPLAY_FILE_MEMO = new Map();
const REPLAY_FILE_MEMO_MAX = 16;

/** @param {string} text @returns {string} */
function replaySha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

// why(ADR-019): 以前缀字节数 + 前缀 sha256 为基准，只验新增行；前缀改动全量重验
/**
 * @param {string} logFile
 * @returns {Promise<{ state: Record<MachineName, string>, blockedFrom: Record<MachineName, string> }>}
 */
async function replayTransitionsFileDetailed(logFile) {
  let raw;
  try {
    raw = readFileSync(logFile, "utf8");
  } catch (cause) {
    if (cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ENOENT") return { state: /** @type {Record<MachineName, string>} */ ({}), blockedFrom: /** @type {Record<MachineName, string>} */ ({}) };
    throw new Error("设施错误（退出码 2）：转移日志不可读（O39）：" + logFile + "：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  const memoKey = resolve(logFile);
  const memo = REPLAY_FILE_MEMO.get(memoKey);
  let base = null;
  if (memo !== undefined && raw.length >= memo.verifiedSize && replaySha256(raw.slice(0, memo.verifiedSize)) === memo.prefixHash) {
    base = memo;
  }
  const state = base !== null ? { ...base.state } : {};
  const lastTo = base !== null ? { ...base.lastTo } : {};
  const blockedFrom = base !== null ? { ...base.blockedFrom } : {};
  let ordinal = base !== null ? base.ordinal : 0;
  let cursor = base !== null ? base.verifiedSize : 0;
  let verifiedSize = cursor;
  // why(ADR-019): 记忆基准只落在换行边界，防同进程第二次重放重复计序
  let snapOrdinal = ordinal;
  let snapState = { ...state };
  let snapLastTo = { ...lastTo };
  let snapBlockedFrom = { ...blockedFrom };
  while (cursor <= raw.length) {
    const nl = raw.indexOf("\n", cursor);
    const hasNewline = nl !== -1;
    const text = hasNewline ? raw.slice(cursor, nl) : raw.slice(cursor);
    if (!hasNewline && text.length === 0) break;
    if (text.trim().length > 0) {
      ordinal += 1;
      const where = "log/transitions.jsonl 第 " + String(ordinal) + " 行";
      let parsed = /** @type {unknown} */ (null);
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("设施错误（退出码 2）：转移日志行不是合法 JSON（半截行，拒读，O39）：" + where);
      }
      const verdict = verifyEnvelope(parsed);
      if (!verdict.ok) {
        throw new Error("哈希信封不符（手改记录，拒读）：" + where + "；" + verdict.problems.join("；"));
      }
      applyReplayEntry(/** @type {Record<string, unknown>} */ (parsed), where, ordinal, lastTo, state, blockedFrom);
    }
    if (hasNewline) {
      cursor = nl + 1;
      verifiedSize = cursor;
      snapOrdinal = ordinal;
      snapState = { ...state };
      snapLastTo = { ...lastTo };
      snapBlockedFrom = { ...blockedFrom };
    } else {
      break; 
    }
  }
  if (REPLAY_FILE_MEMO.size >= REPLAY_FILE_MEMO_MAX) {
    const oldest = REPLAY_FILE_MEMO.keys().next().value;
    if (oldest !== undefined) REPLAY_FILE_MEMO.delete(oldest);
  }
  REPLAY_FILE_MEMO.set(memoKey, { verifiedSize, prefixHash: replaySha256(raw.slice(0, verifiedSize)), ordinal: snapOrdinal, lastTo: snapLastTo, state: snapState, blockedFrom: snapBlockedFrom });
  return { state: /** @type {Record<MachineName, string>} */ (state), blockedFrom: /** @type {Record<MachineName, string>} */ (blockedFrom) };
}

/**
 * @param {string} logFile
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitionsFile(logFile) {
  return (await replayTransitionsFileDetailed(logFile)).state;
}

/** @type {RegExp} */
const INVISIBLE_CHAR = /[\p{White_Space}\p{Cf}\p{Cc}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u2800\u{1D159}]/u;

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasVisibleChar(text) {
  for (const ch of text) {
    if (!INVISIBLE_CHAR.test(ch)) return true;
  }
  return false;
}

/** @param {unknown} value @returns {boolean} */
function isIsoTimeString(value) {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} runDir
 * @param {string} snapshotRef
 * @returns {Promise<{ messages: string[]; exportedAt: string | null }>}
 */
async function snapshotQuoteMessages(runDir, snapshotRef) {
  assertSafeRefId("snapshotRef", snapshotRef);
  const snapshot = /** @type {{ userMessages?: unknown; exportedAt?: unknown } | null} */ (await readJson(join(runDir, "snapshot", snapshotRef + ".json")));
  const exportedAt = snapshot !== null && isPlainObject(snapshot) ? snapshot.exportedAt : undefined;
  if (exportedAt !== undefined && !isIsoTimeString(exportedAt)) {
    throw new Error("设施错误（退出码 2）：快照 exportedAt 非 ISO 时间字符串（X6 / I2.14，无法做导出时间核）：snapshotRef=" + snapshotRef + " exportedAt=" + JSON.stringify(exportedAt));
  }
  const entries = snapshot !== null && isPlainObject(snapshot) && Array.isArray(snapshot.userMessages) ? snapshot.userMessages : [];
  const messages = entries.map((m) => (typeof m === "string" ? m : isPlainObject(m) && typeof m.text === "string" ? m.text : ""));
  return { messages, exportedAt: typeof exportedAt === "string" ? exportedAt : null };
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
  const { messages, exportedAt } = await snapshotQuoteMessages(runDir, snapshotRef);
  if (isIsoTimeString(payload.quoteSelectedAt) && exportedAt !== null && /** @type {string} */ (payload.quoteSelectedAt) < exportedAt) {
    throw new Error("用法错误（退出码 2）：quoteSelectedAt 早于快照 exportedAt，不作为确认（I2.14）：选择=" + /** @type {string} */ (payload.quoteSelectedAt) + " 快照导出=" + exportedAt + " snapshotRef=" + snapshotRef);
  }
  for (const quote of quotes) {
    const text = typeof quote === "string" ? quote : String(quote);
    if (!hasVisibleChar(text)) {
      throw new Error("原话引用不在对话快照（I1.2，拒绝转移；不含可见字符的引用不作原话，不以子串匹配放行）：引用=" + JSON.stringify(text) + " snapshotRef=" + snapshotRef + "；恢复动作 = 改用快照中的真实用户原话");
    }
    if (!messages.some((m) => m.includes(text))) {
      throw new Error("原话引用不在对话快照（I1.2，拒绝转移）：引用=" + JSON.stringify(text) + " snapshotRef=" + snapshotRef);
    }
  }
}

/**
 * @param {MachineName | undefined} machine
 * @param {string} event
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function gatedRowOf(machine, event) {
  if (machine === undefined) return null;
  const gated = tableOf(machine).filter((rule) => rule.requiresGateRecord === true);
  const exact = gated.filter((rule) => rule.event === event);
  const matched = exact.length > 0 ? exact : gated.filter((rule) => normalizeEvent(rule.event) === normalizeEvent(event));
  for (const rule of matched) {
    const view = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (rule));
    return view;
  }
  return null;
}

// why(ADR-018): 极性读表行 evidenceResult 列，不按事件名硬猜
/**
 * @param {MachineName | undefined} machine
 * @param {string} event
 * @returns {Promise<"通过" | "判红">}
 */
async function evidencePolarity(machine, event) {
  const fallback = /** @type {"通过" | "判红"} */ (event.includes("判红") ? "判红" : "通过");
  const row = await gatedRowOf(machine, event);
  if (row === null) return fallback;
  if (typeof row.evidenceResult === "string") return row.evidenceResult === "判红" ? "判红" : "通过";
  return fallback;
}

// why(ADR-018): 红项类别读表行 requiredRedCategory 列，缺列返回 null
/**
 * @param {MachineName | undefined} machine
 * @param {string} event
 * @returns {Promise<string | null>}
 */
async function requiredRedCategoryOf(machine, event) {
  const row = await gatedRowOf(machine, event);
  return row !== null && typeof row.requiredRedCategory === "string" && row.requiredRedCategory.length > 0 ? row.requiredRedCategory : null;
}

// why(ADR-018): 排除类别以表行为准，不读宿主原始事件文本
/**
 * @param {MachineName | undefined} machine
 * @param {string} event
 * @returns {Promise<string | null>}
 */
async function forbiddenRedCategoryOf(machine, event) {
  const row = await gatedRowOf(machine, event);
  if (row !== null && typeof row.forbidRedCategory === "string" && row.forbidRedCategory.length > 0) return row.forbidRedCategory;
  if (row === null || typeof row.event !== "string") return null;
  const match = row.event.replace(/\s+/g, "").match(/同轮无(.+?)红项/);
  return match !== null && match[1] !== undefined && match[1].length > 0 ? match[1] : null;
}

// why(ADR-018): 门禁证据核验只在转移入口跑一次：在场 ∧ 值域合法 ∧ 一致 ∧ 未过期
/**
 * @param {string} runDir
 * @param {string} gateRecordId
 * @param {string} event
 * @param {string} [gateTrigger]
 * @param {MachineName} [machine]
 * @param {{ gateStage?: string; gateExpectedHead?: string }} [opts]
 * @returns {Promise<TransitionEvidenceKeys>}
 */
export async function recordEvidence(runDir, gateRecordId, event, gateTrigger, machine, opts) {
  const gates = await readRecords(runDir, "GateRecord");
  const gate = gates.find((g) => {
    const record = /** @type {{ gateId?: unknown; id?: unknown }} */ (g);
    return record.gateId === gateRecordId || record.id === gateRecordId;
  });
  if (!gate) {
    throw new Error("门禁记录不在场（退出码 2）：gateRecordId=" + gateRecordId + " 在 runDir=" + runDir + " 无对应 GateRecord（docs/3 §3.2）");
  }
  const gateView = /** @type {{ result?: unknown; stage?: unknown; inputFingerprint?: unknown }} */ (gate);
  if (gateView.result !== "通过" && gateView.result !== "判红") {
    throw new Error("设施错误记录不驱动转移（I1.21），请重跑门禁（退出码 2）：gateRecordId=" + gateRecordId + " result=" + String(gateView.result) + " 事件=" + event);
  }
  const expected = await evidencePolarity(machine, event);
  if (gateView.result !== expected) {
    throw new Error("门禁记录与事件不一致（退出码 2）：事件=" + event + " 要求记录结果=" + expected + "，实际=" + String(gateView.result) + "（gateRecordId=" + gateRecordId + "）");
  }
  const requiredCategory = await requiredRedCategoryOf(machine, event);
  const items = Array.isArray(/** @type {{ redItems?: unknown }} */ (gate).redItems) ? /** @type {{ redItems: Array<{ redItemId?: unknown; category?: unknown }> }} */ (gate).redItems : [];
  const actualCategories = [...new Set(items.map((item) => (typeof item.category === "string" ? item.category : "")))].filter((c) => c.length > 0);
  const redItemRefs = /** @type {string[]} */ ([]);
  for (const item of items) {
    if (requiredCategory !== null && item.category !== requiredCategory) continue;
    if (typeof item.redItemId === "string" && item.redItemId.length > 0) redItemRefs.push(item.redItemId);
  }
  if (requiredCategory !== null && redItemRefs.length === 0) {
    throw new Error("门禁记录红项类别与事件声明不符（退出码 2）：事件=" + event + " 声明类别=" + requiredCategory + "，实际类别集合=[" + actualCategories.join(", ") + "]（gateRecordId=" + gateRecordId + "）；请重跑门禁后重试");
  }
  const forbiddenCategory = await forbiddenRedCategoryOf(machine, event);
  if (forbiddenCategory !== null && actualCategories.includes(forbiddenCategory)) {
    throw new Error("门禁记录含事件声明排除的红项类别（退出码 2，混合类别判红不得走该行）：事件=" + event + " 声明类别=" + (requiredCategory ?? "（无）") + " 排除类别=" + forbiddenCategory + "，实际类别集合=[" + actualCategories.join(", ") + "]（gateRecordId=" + gateRecordId + "）；恢复动作 = 按记录完整类别集合改走对应行（排除类别的红项随该行处置，如 设计类 → 回 详细设计）");
  }
  if (typeof opts?.gateStage === "string") {
    if (gateView.stage !== opts.gateStage) {
      throw new Error("门禁记录已过期，请重跑门禁（I1.7，退出码 2）：gateRecordId=" + gateRecordId + " stage=" + String(gateView.stage) + " ≠ 事件声明 gateStage=" + opts.gateStage);
    }
    let latest = null;
    for (const record of gates) {
      if (/** @type {{ stage?: unknown }} */ (record).stage === opts.gateStage) latest = record;
    }
    if (latest !== gate) {
      throw new Error("门禁记录已过期，请重跑门禁（I1.7，退出码 2）：gateRecordId=" + gateRecordId + " 不是 stage=" + opts.gateStage + " 的最新一条记录（按追加序），旧记录不得充当证据");
    }
  }
  if (typeof opts?.gateExpectedHead === "string") {
    const fingerprint = gateView.inputFingerprint !== null && typeof gateView.inputFingerprint === "object" && !Array.isArray(gateView.inputFingerprint) ? /** @type {{ head?: unknown }} */ (gateView.inputFingerprint) : null;
    const head = fingerprint !== null && typeof fingerprint.head === "string" ? fingerprint.head : null;
    if (head !== opts.gateExpectedHead) {
      throw new Error("门禁记录已过期，请重跑门禁（I1.7，退出码 2）：gateRecordId=" + gateRecordId + " inputFingerprint.head=" + String(head) + " ≠ 事件声明 gateExpectedHead=" + opts.gateExpectedHead + "（记录生成后输入已变）");
    }
  }
  const keys = /** @type {TransitionEvidenceKeys} */ ({ gateRecordId, redItemRefs });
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
  rejectDeclaredCurrentState(payload, "applyTransition");
  const gateRecordId = payload.gateRecordId;
  const keys = typeof gateRecordId === "string" && gateRecordId.length > 0
    ? await recordEvidence(runDir, gateRecordId, event, typeof payload.gateTrigger === "string" ? payload.gateTrigger : undefined, machine, {
      gateStage: typeof payload.gateStage === "string" ? payload.gateStage : undefined,
      gateExpectedHead: typeof payload.gateExpectedHead === "string" ? payload.gateExpectedHead : undefined,
    })
    : null;
  const outcome = await withTransitionLock(runDir, async () => {
    const moved = await transition(machine, event, { ...payload, runDir });
    const rest = { ...payload };
    delete rest.runDir;
    delete rest.currentState;
    // why(ADR-018): 证据派生键由门禁记录派生写入，不从载荷透写
    delete rest.gateRecordId;
    delete rest.gateRecordIds;
    delete rest.redItemRefs;
    delete rest.gateTrigger;
    // why(ADR-018): 未知载荷键 = 用法错误退 2，不落盘
    const unknownKeys = Object.keys(rest).filter((key) => !LOG_ENTRY_ALLOWED_KEYS.has(key));
    if (unknownKeys.length > 0) {
      throw new Error("用法错误（退出码 2）：转移载荷含日志行白名单外的未知键 [" + unknownKeys.join(", ") + "]（SMR-5：白名单来源 = schema/transition-log-entry.json properties ∪ 转移内核分支键，见 lib/state-machine.mjs LOG_ENTRY_ALLOWED_KEYS；载荷键会原样进 log/transitions.jsonl，防脏键写入事实源）");
    }
    /** @type {Record<string, unknown>} */
    const row = {};
    for (const key of Object.keys(rest)) row[key] = rest[key];
    row.seq = 1;
    row.machine = machine;
    row.event = event;
    row.from = moved.from;
    row.to = moved.to;
    row.at = new Date().toISOString();
    if (keys) {
      row.gateRecordId = keys.gateRecordId;
      if (keys.redItemRefs.length > 0) row.redItemRefs = keys.redItemRefs;
      if (typeof keys.gateTrigger === "string") row.gateTrigger = keys.gateTrigger;
    }
    const receipt = await appendTransitionLogLineLocked(runDir, row);
    // why(ADR-018): 视图来源态的唯一写者是转移本身，载荷只作求值输入
    const previousView = /** @type {{ blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
    const previousBlockedFromState = legalBlockedSourceOrNull(machine, previousView !== null && typeof previousView === "object" && !Array.isArray(previousView) ? previousView.blockedFromState : null);
    const blockedFromState = moved.to === "阻塞待用户" ? (moved.from !== "阻塞待用户" ? moved.from : previousBlockedFromState) : null;
    await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: moved.to, updatedAt: new Date().toISOString(), blockedFromState });
    return { from: moved.from, to: moved.to, receipt };
  });
  return { from: outcome.from, to: outcome.to, logSeq: Number(outcome.receipt) };
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} payload
 * @returns {Promise<void>}
 */
async function resolvePayloadRefs(runDir, payload) {
  /** @type {Array<[string, string]>} */
  const refs = [["caseId", "records/cases/"], ["planId", "records/plans/"], ["snapshotRef", "snapshot/"]];
  for (const [key, dir] of refs) {
    const value = payload[key];
    if (typeof value !== "string" || value.length === 0) continue;
    assertSafeRefId(key, value);
    const target = dir === "snapshot/" ? await readJson(join(runDir, dir, value + ".json")) : await readEnvelopeJson(join(runDir, dir, value + ".json"));
    if (target === null) {
      throw new Error("载荷引用悬空（设施错误，退出码 2，不落盘）：" + key + "=" + value + " 在执行目录下无 " + dir + value + ".json（X10 / D123）");
    }
  }
}

/**
 * @param {string} runDir
 * @returns {Promise<Record<string, unknown>>}
 */
async function readDeliveryAggregate(runDir) {
  const delivery = await readEnvelopeJson(join(runDir, "records", "delivery.json"));
  if (delivery === null || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：交付聚合不在场或不可读：records/delivery.json");
  }
  return /** @type {Record<string, unknown>} */ (delivery);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkGatedGateRecord(ctx) {
  await requireGateRecordId(ctx.machine, ctx.event, ctx.payload);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkUserQuoteRefs(ctx) {
  await requireQuotesInSnapshot(ctx.runDir, ctx.payload);
}

/** @param {unknown} aggregate @returns {unknown[]} */
function delegationTransitionsOf(aggregate) {
  return aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegationTransitions) ? aggregate.delegationTransitions : [];
}

/**
 * @param {unknown} aggregate
 * @returns {boolean}
 */
function authorityOf(aggregate) {
  return delegatedAuthority(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ ({ delegationTransitions: delegationTransitionsOf(aggregate) })));
}

/**
 * @param {string} runDir
 * @param {unknown} aggregate
 * @returns {Promise<boolean>}
 */
async function pausedDelegationOf(runDir, aggregate) {
  const view = /** @type {{ state?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  if (view === null || !isPlainObject(view) || view.state !== "阻塞待用户") return false;
  const gateRecords = isPlainObject(aggregate) && Array.isArray(aggregate.gateRecords) ? aggregate.gateRecords : [];
  const handlings = isPlainObject(aggregate) && Array.isArray(aggregate.handlings) ? aggregate.handlings : [];
  return pausedDelegation(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ ({ state: "阻塞待用户", gateRecords, handlings })));
}

/**
 * @param {Record<string, unknown>} inline
 * @returns {string}
 */
function inlineHandlingIdOf(inline) {
  const ref = isPlainObject(inline.decisionPointRef) && typeof inline.decisionPointRef.id === "string" ? inline.decisionPointRef.id : "";
  if (ref.length > 0) return ref;
  if (typeof inline.handlingId === "string" && inline.handlingId.length > 0) return inline.handlingId;
  return typeof inline.id === "string" && inline.id.length > 0 ? inline.id : "";
}

/**
 * @param {Record<string, unknown>} inline
 * @returns {string}
 */
function inlineHandlingContentOf(inline) {
  for (const key of ["处置", "decision", "ruling"]) {
    if (typeof inline[key] === "string" && /** @type {string} */ (inline[key]).length > 0) return /** @type {string} */ (inline[key]);
  }
  return "";
}

/**
 * @param {unknown[]} gates
 * @param {Record<string, unknown>} gate
 * @returns {boolean}
 */
function isCurrentRoundGate(gates, gate) {
  const stage = typeof gate.stage === "string" ? gate.stage : "";
  for (let i = gates.length - 1; i >= 0; i -= 1) {
    const candidate = /** @type {{ stage?: unknown }} */ (gates[i]);
    if (candidate !== null && typeof candidate === "object" && (typeof candidate.stage === "string" ? candidate.stage : "") === stage) {
      return gates[i] === gate;
    }
  }
  return false;
}



/** @type {Record<string, string[]>} */
const STATE_STAGE_SETS = /** @type {Record<string, string[]>} */ (Object.freeze({
  "需求": ["需求", "详细设计", "执行计划", "停等"],
  "对齐①": ["需求", "详细设计", "执行计划", "停等"],
  "详细设计": ["需求", "详细设计", "执行计划", "停等"],
  "对齐②": ["需求", "详细设计", "执行计划", "停等"],
  "执行计划": ["需求", "详细设计", "执行计划", "停等"],
  "停等": ["需求", "详细设计", "执行计划", "停等"],
  "开发": ["开发"],
  "缺陷攻击": ["开发", "缺陷攻击"],
  "验收": ["开发", "缺陷攻击", "验收"],
}));

/**
 * @param {string} state
 * @param {string} stage
 * @returns {boolean}
 */
function stateStageCovers(state, stage) {
  const set = STATE_STAGE_SETS[state];
  return set !== undefined && set.includes(stage);
}

/**
 * @param {unknown[]} gates
 * @param {string} gateId
 * @returns {Record<string, unknown> | null}
 */
function gateRecordOf(gates, gateId) {
  const gate = gates.find((g) => {
    const record = /** @type {{ gateId?: unknown; id?: unknown }} */ (g);
    return record.gateId === gateId || record.id === gateId;
  });
  return gate !== null && typeof gate === "object" && !Array.isArray(gate) ? /** @type {Record<string, unknown>} */ (gate) : null;
}

/**
 * @param {unknown[]} gates
 * @returns {Map<string, string>}
 */
function redItemUniverseOf(gates) {
  const latestByStage = new Map();
  for (const gate of gates) {
    if (!isPlainObject(gate)) continue;
    const stage = typeof gate.stage === "string" ? gate.stage : "";
    if (stage.length > 0) latestByStage.set(stage, gate);
  }
  const universe = new Map();
  for (const gate of latestByStage.values()) {
    const result = typeof gate.result === "string" ? gate.result : "";
    if (result !== "判红" && result !== "设施错误") continue;
    if (!Array.isArray(gate.redItems)) continue;
    for (const item of gate.redItems) {
      if (!isPlainObject(item)) continue;
      const id = typeof item.redItemId === "string" ? item.redItemId : "";
      const category = typeof item.category === "string" ? item.category : "";
      if (id.length > 0) universe.set(id, category);
    }
  }
  return universe;
}

/**
 * @param {unknown[]} gates
 * @param {Record<string, unknown> | null} aggregate
 * @returns {Map<string, string>}
 */
function activeRedItemsOf(gates, aggregate) {
  const universe = redItemUniverseOf(gates);
  const handled = new Set();
  const handlings = isPlainObject(aggregate) && Array.isArray(aggregate.handlings) ? aggregate.handlings : [];
  for (const entry of handlings) {
    if (!isPlainObject(entry)) continue;
    const id = entry.redItemId;
    if (typeof id === "string" && id.length > 0) handled.add(id);
  }
  const delegated = isPlainObject(aggregate) && Array.isArray(aggregate.delegatedHandlings) ? aggregate.delegatedHandlings : [];
  for (const entry of delegated) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.handlingId === "string" ? entry.handlingId : "";
    if (id.length === 0 || entry.to === "阻塞待用户" || !universe.has(id)) continue;
    const fromState = typeof entry.from === "string" ? entry.from : "";
    if (fromState.length > 0 && fromState !== "阻塞待用户") continue;
    const point = entry.decisionPointRef;
    if (!isPlainObject(point) || typeof point.kind !== "string" || point.kind.length === 0) continue;
    handled.add(id);
  }
  const active = new Map();
  for (const [id, category] of universe) {
    if (!handled.has(id)) active.set(id, category);
  }
  return active;
}

/**
 * @param {string} event
 * @returns {boolean}
 */
function declaresSingleFakeAuthorityBranch(event) {
  if (!/授权托管 = 假|授权托管为假/.test(event)) return false;
  return !/设施错误 \/ 环境阻塞 不限/.test(event);
}

/**
 * @param {Record<string, unknown>} gate
 * @param {string} blockedFromState
 * @param {string} ref
 * @returns {void}
 */
function gateStageCovers(gate, blockedFromState, ref) {
  if (blockedFromState.length === 0) return;
  const stage = typeof gate.stage === "string" ? gate.stage : "";
  if (stateStageCovers(blockedFromState, stage)) return;
  throw new Error("用法错误（退出码 2）：托管处置引用指向的门禁阶段不在阻塞来源态所在期的阶段集（R4-4 / R5-1：与阻塞无关阶段的判红不构成处置依据）：ref=" + ref + " stage=" + JSON.stringify(stage) + " blockedFromState=" + JSON.stringify(blockedFromState) + " 该期阶段集=" + (STATE_STAGE_SETS[blockedFromState] ?? []).join(" / "));
}

/**
 * @param {FamilyCheckContext} ctx
 * @param {string} ref
 * @param {unknown[]} gates
 * @param {Map<string, string>} active
 * @returns {Promise<void>}
 */
async function checkDelegatedHashRefBinding(ctx, ref, gates, active) {
  const hashIndex = ref.indexOf("#");
  const relPath = ref.slice(0, hashIndex);
  const fieldPath = ref.slice(hashIndex + 1);
  const gateId = relPath.startsWith("run/gates/") && relPath.endsWith(".json") ? relPath.slice("run/gates/".length, relPath.length - ".json".length) : "";
  const indexMatch = /^redItems\[(\d+)\]/.exec(fieldPath);
  if (gateId.length === 0 || indexMatch === null) {
    throw new Error("用法错误（退出码 2）：托管处置 # 引用必须指向当轮门禁记录的红项字段里的具体红项（run/gates/<gateId>.json#redItems[<序号>]，R2-SMW-5 / R3-4 绑定核），无关信封文件 / 字段 / 不带序号的红项数组一律拒绝：ref=" + ref);
  }
  await resolveRef(ctx.runDir, ref);
  const gate = gateRecordOf(gates, gateId);
  if (gate === null) {
    throw new Error("托管处置 # 引用的门禁记录不在场（R2-SMW-5 绑定核）：ref=" + ref);
  }
  if (!isCurrentRoundGate(gates, gate)) {
    throw new Error("托管处置 # 引用非当轮门禁（R2-SMW-5 绑定核；同阶段已有更新记录，旧记录不得充当处置依据，I1.7）：ref=" + ref);
  }
  gateStageCovers(gate, await viewBlockedFromStateOf(ctx.runDir), ref);
  const redItems = Array.isArray(gate.redItems) ? gate.redItems : [];
  const item = redItems[Number(indexMatch[1])];
  const redItemId = isPlainObject(item) && typeof item.redItemId === "string" ? item.redItemId : "";
  if (redItemId.length === 0) {
    throw new Error("用法错误（退出码 2）：托管处置 # 引用未落到红项（redItems[<序号>] 越界或条目缺 redItemId，R3-4 绑定收紧）：ref=" + ref);
  }
  if (!active.has(redItemId)) {
    throw new Error("用法错误（退出码 2）：托管处置 # 引用指向的红项不是未处理活动红项（R3-4 绑定收紧：已处理或已被更新轮次取代 / 所在记录 result 非 判红、设施错误 的红项不得充当处置依据，否则活动红项未处置即可离开阻塞）：ref=" + ref + " redItemId=" + redItemId);
  }
}

/**
 * @param {FamilyCheckContext} ctx
 * @param {string} ref
 * @param {Record<string, unknown> | null} aggregate
 * @param {unknown[]} gates
 * @param {Map<string, string>} active
 * @param {boolean} leavingBlocking
 * @returns {Promise<boolean>}
 */
async function checkDelegatedBareRefBinding(ctx, ref, aggregate, gates, active, leavingBlocking) {
  assertSafeRefId("delegatedHandlingRef", ref);
  const gate = gateRecordOf(gates, ref);
  if (gate !== null) {
    if (!isCurrentRoundGate(gates, gate)) {
      throw new Error("托管处置裸引用非当轮门禁（R2-SMW-5 绑定核；同阶段已有更新记录，旧记录不得充当处置依据，I1.7）：delegatedHandlingRef=" + ref);
    }
    if (leavingBlocking) {
      const result = typeof gate.result === "string" ? gate.result : "";
      const redItemCount = Array.isArray(gate.redItems) ? gate.redItems.length : 0;
      if ((result !== "判红" && result !== "设施错误") || redItemCount === 0) {
        throw new Error("用法错误（退出码 2）：托管处置裸引用指向的门禁记录不含待处置红项（R3-4 绑定收紧：离开阻塞的行要求当轮且 result ∈ {判红, 设施错误} 且 redItems 非空；通过 记录不构成处置依据）：delegatedHandlingRef=" + ref + " result=" + JSON.stringify(result) + " redItems=" + String(redItemCount) + " 条");
      }
      gateStageCovers(gate, await viewBlockedFromStateOf(ctx.runDir), ref);
      const gateRedItems = Array.isArray(gate.redItems) ? gate.redItems : [];
      let overlapsActive = false;
      for (const item of gateRedItems) {
        const id = isPlainObject(item) && typeof item.redItemId === "string" ? item.redItemId : "";
        if (id.length > 0 && active.has(id)) {
          overlapsActive = true;
          break;
        }
      }
      if (!overlapsActive) {
        throw new Error("用法错误（退出码 2）：托管处置裸引用指向的门禁记录红项不含任何未处理活动红项（R4-4：redItems ∩ 活动红项 ≠ ∅，全部已处理或已被更新轮次取代的门禁不构成处置依据）：delegatedHandlingRef=" + ref);
      }
    }
    return true;
  }
  if (leavingBlocking) {
    if (active.has(ref)) return true;
  } else {
    const redItemHit = gates.some((g) => {
      const record = /** @type {{ redItems?: unknown }} */ (g);
      if (!Array.isArray(record.redItems)) return false;
      if (!isCurrentRoundGate(gates, /** @type {Record<string, unknown>} */ (g))) return false;
      return record.redItems.some((item) => isPlainObject(item) && /** @type {{ redItemId?: unknown }} */ (item).redItemId === ref);
    });
    if (redItemHit) return true;
  }
  const handlings = aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegatedHandlings) ? aggregate.delegatedHandlings : [];
  return handlings.some((entry) => isPlainObject(entry) && entry.handlingId === ref && (!leavingBlocking || entry.to !== "阻塞待用户"));
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegatedBranch(ctx) {
  const ruleView = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ctx.rule));
  const declared = typeof ruleView.requiresDelegatedAuthority === "boolean" ? ruleView.requiresDelegatedAuthority : undefined;
  const authority = ctx.authority === true;
  if (declared === true && !authority) {
    throw new Error("用法错误（退出码 2）：事件声明须授权托管为真（表列 requiresDelegatedAuthority = true），当前托管开关为假，不得回退用户原话核（I1.8）：事件=" + ctx.event);
  }
  if (authority && declaresSingleFakeAuthorityBranch(ctx.rule.event)) {
    const switchOffRows = (await legalEvents(ctx.machine, ctx.rule.from)).filter((eventText) => eventText.includes("托管切换·关"));
    throw new Error("用法错误（退出码 2）：事件文本只声明「授权托管 = 假」单分支（无双分支结构），该行只覆盖开关假场景，托管开关为真时不得走（R2-SMW-2 / R3-2 / R4-1 表行判据）：事件=" + ctx.rule.event + "；恢复动作 = 待裁决红项改走「红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）」双分支行的托管分支（登记托管处置），或先经当前态在场的 托管切换·关 行切回用户接管再走非托管行（当前态=" + ctx.rule.from + " 在场切换行：" + (switchOffRows.length > 0 ? switchOffRows.join(" / ") : "无——先走用户处理路径") + "）");
  }
  const aggregate = ctx.deliveryAggregate !== undefined ? ctx.deliveryAggregate : /** @type {Record<string, unknown> | null} */ (await readEnvelopeJson(join(ctx.runDir, "records", "delivery.json")));
  if (authority) {
    if (ctx.rule.event.includes("托管切换·关")) return;
    const target = await resolveTarget(ctx.rule, ctx.rule.from, ctx.payload, ctx.machine);
    if (await pausedDelegationOf(ctx.runDir, aggregate)) {
      if (target === "阻塞待用户") {
        throw new Error("用法错误（退出码 2）：托管已因 设施错误 / 环境阻塞 暂停（I1.8），活动红项待用户处理，目标态仍为 阻塞待用户 的托管行拒绝：事件=" + ctx.rule.event + "；恢复动作 = 先处理活动红项，或走离开阻塞的出口（托管切换·开 / 用户已处理红项）");
      }
    }
    const gates = await readRecords(ctx.runDir, "GateRecord");
    const active = activeRedItemsOf(gates, aggregate);
    const leavingBlocking = ctx.rule.from === "阻塞待用户" && target !== "阻塞待用户";
    if (leavingBlocking) {
      for (const [redItemId, category] of active) {
        if (category !== "需用户授权" && category !== "需用户裁决") {
          throw new Error("用法错误（退出码 2）：离开阻塞的托管行要求活动红项全部 ∈ 需用户授权 / 需用户裁决（R4-3 / I1.8，设施错误 / 环境阻塞 待用户修复后重跑原门禁，不得由托管处置）：活动红项 " + redItemId + " 类别=" + JSON.stringify(category) + "；恢复动作 = 活动红项改走 用户已处理红项 行（用户处理记录），事件=" + ctx.rule.event);
        }
      }
      const delegatedEntries = aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegatedHandlings) ? aggregate.delegatedHandlings : [];
      const inlinePayload = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
      const probeId = typeof ctx.payload.delegatedHandlingRef === "string" && ctx.payload.delegatedHandlingRef.length > 0
        ? ctx.payload.delegatedHandlingRef
        : inlinePayload !== null ? inlineHandlingIdOf(inlinePayload) : "";
      if (probeId.length > 0 && active.has(probeId) && delegatedEntries.some((entry) => isPlainObject(entry) && entry.handlingId === probeId && entry.to === "阻塞待用户")) {
        throw new Error("用法错误（退出码 2）：该 id 已在进阻塞行留痕为决策点引用（to = 阻塞待用户 的托管处置条目），不得再次充当离开阻塞的处置依据（R4-2：决策点留痕不是处置，复用 = 活动红项零真实处置离开阻塞）：id=" + probeId + "；恢复动作 = 对活动红项给出真实处置（引用未处理活动红项，或带处置内容的 inline 载荷），或改走 用户已处理红项 行");
      }
    }
    const ref = ctx.payload.delegatedHandlingRef;
    if (typeof ref !== "string" || ref.length === 0) {
      throw new Error("用法错误（退出码 2）：授权托管 = 真 的托管转移载荷必带 delegatedHandlingRef（I1.8 托管分支核）");
    }
    if (!leavingBlocking && target !== "阻塞待用户") {
      const inlineProbe = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
      const inlineId = inlineProbe !== null ? inlineHandlingIdOf(inlineProbe) : "";
      const handlingIdCandidate = inlineId.length > 0 ? inlineId : ref;
      if (redItemUniverseOf(gates).has(handlingIdCandidate)) {
        throw new Error("用法错误（退出码 2）：不进不出阻塞的托管行不得以红项 id 作托管处置 handlingId（R5-3：非阻塞态行的条目不是出阻塞处置，落盘也不被吸收为已处理；红项处置 = 阻塞待用户 态出阻塞行 / 用户已处理红项 行专属）：handlingId=" + JSON.stringify(handlingIdCandidate) + " 事件=" + ctx.rule.event);
      }
    }
    if (ref.includes("#")) {
      await checkDelegatedHashRefBinding(ctx, ref, gates, active);
      return;
    }
    if (await checkDelegatedBareRefBinding(ctx, ref, aggregate, gates, active, leavingBlocking)) return;
    const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
    if (inline !== null && inlineHandlingIdOf(inline).length > 0 && inlineHandlingContentOf(inline).length > 0) return;
    throw new Error("托管处置引用不在场或不与当轮红项绑定（I1.8 / R2-SMW-5 / R3-4 / R4-2 / R4-4，拒绝转移）：delegatedHandlingRef=" + ref + " 可接受形态 = 当轮门禁记录文件 id（run/gates/<gateId>.json，离开阻塞的行另要求 result ∈ {判红, 设施错误} 且 redItems 非空 ∧ 阶段 ∈ 来源态所在期 ∧ redItems ∩ 活动红项 ≠ ∅）、当轮未处理活动红项的 redItemId（离开阻塞的行）、已落盘托管处置 id（Delivery.delegatedHandlings.handlingId，进阻塞行留痕条目除外）；载荷 delegatedHandling 对象须含 id 等价字段（decisionPointRef.id / handlingId / id）与非空处置内容（处置 / decision / ruling 任一，SMW-4）");
  }
  await requireQuotesInSnapshot(ctx.runDir, ctx.payload);
}

/**
 * @param {string} runDir
 * @param {MachineName} machine
 * @returns {Promise<void>}
 */
async function repairReplayView(runDir, machine) {
  if (INSTANCE_MAP_MACHINES.has(machine)) return;
  await withTransitionLock(runDir, () => repairReplayViewLocked(runDir, machine));
}

/**
 * @param {string} runDir
 * @param {MachineName} machine
 * @returns {Promise<void>}
 */
async function repairReplayViewLocked(runDir, machine) {
  const logFile = join(runDir, "log", "transitions.jsonl");
  let logExists = true;
  try {
    logExists = readdirSync(join(runDir, "log")).includes("transitions.jsonl");
  } catch {
    logExists = false;
  }
  /** @type {{ state: Record<MachineName, string>, blockedFrom: Record<MachineName, string> }} */
  let replayed;
  try {
    replayed = await replayTransitionsFileDetailed(logFile);
  } catch (cause) {
    if (!(await recastConcurrentDuplicateSeq(logFile))) {
      throw new Error((cause instanceof Error ? cause.message : String(cause)));
    }
    replayed = await replayTransitionsFileDetailed(logFile);
  }
  const replayedState = Object.prototype.hasOwnProperty.call(replayed.state, machine) ? replayed.state[machine] : null;
  const derivedBlockedFrom = legalBlockedSourceOrNull(machine, replayedState === "阻塞待用户" ? replayed.blockedFrom[machine] : null);
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
  const viewState = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.state === "string" && view.state.length > 0 ? view.state : null;
  const viewBlockedFromRaw = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.blockedFromState === "string" ? view.blockedFromState : null;
  const viewBlockedFrom = viewBlockedFromRaw !== null && viewBlockedFromRaw.length > 0 ? viewBlockedFromRaw : null;
  const viewSource = viewState === "阻塞待用户" ? legalBlockedSourceOrNull(machine, viewBlockedFrom) : null;
  // why(ADR-019): 来源态优先级：日志派生值优先于视图合法值
  const expectedBlockedFrom = replayedState === "阻塞待用户" ? (derivedBlockedFrom ?? viewSource) : null;
  const noLogBlockedView = !logExists && replayedState === null && viewState === "阻塞待用户";
  const resolvedSource = noLogBlockedView ? viewSource : expectedBlockedFrom;
  // why(ADR-019): 同一事实不因视图形态（缺失 / 缺键 / 毒值）而处置不同
  const registeredBlockedStart = viewState === null && replayedState === null && (await readRegisteredState(machine, { runDir })) === "阻塞待用户";
  if (resolvedSource === null && (replayedState === "阻塞待用户" || registeredBlockedStart || noLogBlockedView)) {
    const logForm = !logExists ? "无转移日志" : replayedState === "阻塞待用户" ? "只有自环行，无进阻塞行，来源态不在日志里" : "无该机任何行";
    const legal = "合法来源态须 ∈ 该机表行 from 值 ∩ 非终态非阻塞 = " + legalBlockedSources(machine).join(" / ") + "，docs/1 §3.1";
    const recovery = "恢复动作 = 按阻塞起点的真实来源态重写 state/" + machine + ".json 视图（{state: 阻塞待用户, blockedFromState: <来源态>}）后重试";
    if (viewState === "阻塞待用户" && viewBlockedFrom !== null) {
      throw new Error("设施错误（退出码 2）：state/" + machine + ".json 视图 state=阻塞待用户 而 blockedFromState=" + JSON.stringify(viewBlockedFromRaw) + " 不是合法来源态（R8F-2：" + legal + "；日志：" + logForm + "，无从派生）：不静默洗 null（洗 null 让 R5-2 总则核与阶段集核静默跳过，伪载荷可直达验收）；" + recovery);
    }
    const registered = await registeredRecordOf(machine, { runDir });
    const registeredState = registered !== null && isPlainObject(registered) && typeof registered.state === "string" ? registered.state : null;
    const registeredRaw = registered !== null && isPlainObject(registered) ? registered.blockedFromState : null;
    const source = legalBlockedSourceOrNull(machine, registeredRaw);
    if (source === null) {
      const viewForm = viewState === null
        ? "state/" + machine + ".json 视图缺失"
        : viewState === "阻塞待用户"
          ? "state/" + machine + ".json 视图 state=阻塞待用户 而缺 blockedFromState（" + JSON.stringify(view === null ? null : view.blockedFromState) + "）"
          : "state/" + machine + ".json 视图 state=" + JSON.stringify(viewState) + " 不是阻塞态视图（其 blockedFromState 是出阻塞前的陈旧残留，不作来源）";
      throw new Error("设施错误（退出码 2）：" + viewForm + " 而 " + machine + " 当前态 = 阻塞待用户，阻塞来源态无从派生（R7F-2 / R8F-2：" + legal + "；日志：" + logForm + "；登记快照 state=" + JSON.stringify(registeredState) + " blockedFromState=" + JSON.stringify(registeredRaw) + "）：不静默写 null（写 null 让 R5-2 总则核与阶段集核静默跳过）；" + recovery);
    }
    await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: "阻塞待用户", updatedAt: new Date().toISOString(), blockedFromState: source });
    return;
  }
  if (replayedState === viewState && expectedBlockedFrom === viewBlockedFrom) return;
  if (!logExists) {
    if (viewState !== null && fromStateEnum(machine).includes(viewState)) return;
    throw new Error("设施错误（退出码 2）：转移日志不存在而 state 视图态不是该机合法起点（O39，日志 = 唯一事实源）：machine=" + machine + " 视图=" + String(viewState) + "；合法起点 = 该机表行 from 值集（docs/3 §3.2）");
  }
  if (replayedState === null) {
    if (viewState !== null && (viewState === "（初始）" || machineInitialTargets(machine).includes(viewState))) return;
    throw new Error("设施错误（退出码 2）：转移日志无该机任何行而 state 视图存在，且视图态不是该机（初始）行起点（O39，日志 = 唯一事实源；status 同形态同判据报红）：machine=" + machine + " 视图=" + String(viewState) + "；恢复动作 = 删除无日志依据的 state 视图或补写日志行后重试");
  }
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: replayedState, updatedAt: new Date().toISOString(), blockedFromState: expectedBlockedFrom });
}

// why(ADR-019): 只重铸「重复 seq 且两行 from 相同」这一形态，其它形态拒绝
/**
 * @param {string} logFile
 * @returns {Promise<boolean>}
 */
async function recastConcurrentDuplicateSeq(logFile) {
  let raw;
  try {
    raw = readFileSync(logFile, "utf8");
  } catch {
    return false;
  }
  const lines = raw.split("\n");
  /** @type {string[]} */
  const recast = [];
  let ordinal = 0;
  let changed = false;
  /** @type {{ seq: number, from: unknown } | null} */
  let previous = null;
  for (const line of lines) {
    if (line.trim().length === 0) {
      recast.push(line);
      continue;
    }
    ordinal += 1;
    let parsed = /** @type {unknown} */ (null);
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const entry = /** @type {Record<string, unknown>} */ (parsed);
    if (!verifyEnvelope(entry).ok) return false;
    const seq = typeof entry.seq === "number" ? entry.seq : Number.NaN;
    const duplicateOfPrevious = previous !== null && seq === previous.seq && entry.from === previous.from;
    if (seq !== ordinal) {
      if (!duplicateOfPrevious) return false;
      entry.seq = ordinal;
      recast.push(JSON.stringify(hashEnvelope(entry)));
      changed = true;
    } else {
      recast.push(line);
    }
    previous = { seq, from: entry.from };
  }
  if (!changed) return false;
  // why(ADR-017): tmp + rename 原子写，不留截断的 transitions.jsonl
  const tmp = logFile + ".tmp-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  try {
    writeFileSync(tmp, recast.join("\n"), "utf8");
    renameSync(tmp, logFile);
  } catch (cause) {
    rmSync(tmp, { force: true });
    throw new Error("设施错误（退出码 2）：转移日志重铸原子写失败（O39 恢复路径，日志未改动）：" + logFile + "：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  return true;
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkReplayConsistent(ctx) {
  await repairReplayView(ctx.runDir, ctx.machine);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkArtifactNodeMembership(ctx) {
  const nodeId = ctx.payload.nodeId;
  if (typeof nodeId !== "string" || nodeId.length === 0) return;
  const design = await readEnvelopeJson(join(ctx.runDir, "records", "design.json"));
  const plan = /** @type {import('./types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (null));
  const nodes = design !== null && typeof design === "object" && !Array.isArray(design)
    ? effectiveNodes(/** @type {import('./types.d.ts').DetailedDesign} */ (design), plan)
    : [];
  nodeLayer(nodes, nodeId);
}

/**
 * @param {string} event
 * @returns {"授权托管" | "用户接管"}
 */
function delegationSwitchTargetOf(event) {
  if (event.includes("托管切换·开")) return "授权托管";
  if (event.includes("托管切换·关")) return "用户接管";
  throw new Error("设施错误（退出码 2）：托管切换事件文本不含「托管切换·开 / 托管切换·关」，无法解析开关目标态（SMW-7）：事件=" + event);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegationSwitchQuote(ctx) {
  if (!ctx.rule.event.includes("托管切换")) return;
  const userMessageRef = ctx.payload.userMessageRef;
  if (typeof userMessageRef !== "string" || userMessageRef.length === 0) {
    throw new Error("用法错误（退出码 2）：托管切换载荷必带 userMessageRef（SMW-7 / I1.11，切换记录须绑定用户原话）");
  }
  const snapshotRef = ctx.payload.snapshotRef;
  if (typeof snapshotRef !== "string" || snapshotRef.length === 0) {
    throw new Error("用法错误（退出码 2）：托管切换载荷必带 snapshotRef（SMW-7 / I2.14，原话归属快照）");
  }
  const { messages } = await snapshotQuoteMessages(ctx.runDir, snapshotRef);
  if (!hasVisibleChar(userMessageRef)) {
    throw new Error("原话引用不在对话快照（I1.2，拒绝转移；不含可见字符的引用不作原话，不以子串匹配放行）：引用=" + JSON.stringify(userMessageRef) + " snapshotRef=" + snapshotRef + "；恢复动作 = 改用快照中的真实用户原话");
  }
  if (!messages.some((m) => m.includes(userMessageRef))) {
    throw new Error("原话引用不在对话快照（I1.2，拒绝转移）：引用=" + JSON.stringify(userMessageRef) + " snapshotRef=" + snapshotRef);
  }
  const aggregate = ctx.deliveryAggregate !== undefined ? ctx.deliveryAggregate : /** @type {Record<string, unknown> | null} */ (await readEnvelopeJson(join(ctx.runDir, "records", "delivery.json")));
  const transitions = delegationTransitionsOf(aggregate);
  if (transitions.some((entry) => isPlainObject(entry) && entry.userMessageRef === userMessageRef)) {
    throw new Error("用法错误（退出码 2）：该句用户原话已触发过托管切换（I1.11 一句原话只触发一次）：userMessageRef=" + JSON.stringify(userMessageRef));
  }
  delegationSwitchTargetOf(ctx.rule.event);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function writeDelegationTransition(ctx) {
  if (!ctx.rule.event.includes("托管切换")) return;
  const delivery = await readDeliveryAggregate(ctx.runDir);
  const transitions = Array.isArray(delivery.delegationTransitions) ? /** @type {Record<string, unknown>[]} */ ([...delivery.delegationTransitions]) : [];
  transitions.push(delegationTransitionEntryFor(ctx, transitions.length));
  delivery.delegationTransitions = transitions;
  await appendRecord(ctx.runDir, "Delivery", delivery);
}

/**
 * @param {string} runDir
 * @param {string} ref
 * @param {Record<string, unknown>} delivery
 * @returns {Promise<{ kind: "gateRecord" | "case" | "plan" | "handling" | "inline"; id: string }>}
 */
async function decisionPointRefOf(runDir, ref, delivery) {
  if (ref.length > 0) {
    if (ref.includes("#")) {
      const relPath = ref.slice(0, ref.indexOf("#"));
      const kind = relPath.startsWith("run/gates/") ? "gateRecord" : relPath.startsWith("records/cases/") ? "case" : relPath.startsWith("records/plans/") ? "plan" : null;
      if (kind !== null) return { kind, id: ref };
    } else {
      assertSafeRefId("delegatedHandlingRef", ref);
      if (await readJson(join(runDir, "run/gates/" + ref + ".json")) !== null) return { kind: "gateRecord", id: ref };
      if (await readJson(join(runDir, "records/cases/" + ref + ".json")) !== null) return { kind: "case", id: ref };
      if (await readJson(join(runDir, "records/plans/" + ref + ".json")) !== null) return { kind: "plan", id: ref };
      const handlings = Array.isArray(delivery.delegatedHandlings) ? delivery.delegatedHandlings : [];
      if (handlings.some((entry) => isPlainObject(entry) && entry.handlingId === ref)) return { kind: "handling", id: ref };
    }
  }
  return { kind: "inline", id: "" };
}

/**
 * @param {FamilyCheckContext} ctx
 * @param {Record<string, unknown>} delivery
 * @param {string} to
 * @returns {Promise<Record<string, unknown>>}
 */
async function delegatedHandlingEntryFor(ctx, delivery, to) {
  const ref = typeof ctx.payload.delegatedHandlingRef === "string" ? ctx.payload.delegatedHandlingRef : "";
  const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
  const point = await decisionPointRefOf(ctx.runDir, ref, delivery);
  const inlineId = inline !== null ? inlineHandlingIdOf(inline) : "";
  const handlingId = point.kind === "inline" ? (inlineId.length > 0 ? inlineId : ref) : ref;
  const id = point.kind === "inline" ? (inlineId.length > 0 ? inlineId : ref) : point.id;
  if (handlingId.length === 0) {
    throw new Error("设施错误（退出码 2）：托管处置条目 handlingId 为空（决策点解析失败，归属断裂），拒写 Delivery.delegatedHandlings（R2-SMW-5）：delegatedHandlingRef=" + JSON.stringify(ref));
  }
  /** @type {Record<string, unknown>} */
  const entry = { event: ctx.event, from: ctx.from ?? ctx.rule.from, to, at: new Date().toISOString(), handlingId, decisionPointRef: { kind: point.kind, id } };
  if (ref.length > 0) entry.delegatedHandlingRef = ref;
  return entry;
}

/**
 * @param {FamilyCheckContext} ctx
 * @param {number} existingCount
 * @returns {Record<string, unknown>}
 */
function delegationTransitionEntryFor(ctx, existingCount) {
  const userMessageRef = typeof ctx.payload.userMessageRef === "string" ? ctx.payload.userMessageRef : "";
  if (userMessageRef.length === 0) {
    throw new Error("设施错误（退出码 2）：托管切换 post 写入缺 userMessageRef（前置核漏跑，管线顺序被改坏）：事件=" + ctx.event);
  }
  return {
    transitionId: "dt-" + String(existingCount + 1),
    toState: delegationSwitchTargetOf(ctx.rule.event),
    userMessageRef,
    occurredAt: new Date().toISOString(),
  };
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegatedWritesRehearsal(ctx) {
  const willWriteHandling = ctx.authority === true && !ctx.rule.event.includes("托管切换·关");
  const willWriteSwitch = ctx.rule.event.includes("托管切换");
  if (!willWriteHandling && !willWriteSwitch) return;
  const aggregate = await readDeliveryAggregate(ctx.runDir);
  const staged = { ...aggregate };
  if (willWriteHandling) {
    const entries = Array.isArray(staged.delegatedHandlings) ? /** @type {Record<string, unknown>[]} */ ([...staged.delegatedHandlings]) : [];
    const to = await resolveTarget(ctx.rule, ctx.rule.from, ctx.payload, ctx.machine);
    entries.push(await delegatedHandlingEntryFor(ctx, staged, to));
    staged.delegatedHandlings = entries;
  }
  if (willWriteSwitch) {
    const transitions = Array.isArray(staged.delegationTransitions) ? /** @type {Record<string, unknown>[]} */ ([...staged.delegationTransitions]) : [];
    transitions.push(delegationTransitionEntryFor(ctx, transitions.length));
    staged.delegationTransitions = transitions;
  }
  await prevalidateRecord(ctx.runDir, "Delivery", staged);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkInterruptHandlingRehearsal(ctx) {
  const handling = ctx.payload.handling;
  if (handling === null || typeof handling !== "object" || Array.isArray(handling)) return;
  const aggregate = await readDeliveryAggregate(ctx.runDir);
  const existing = Array.isArray(aggregate.handlings) ? aggregate.handlings : [];
  await checkRecordedHandlings(ctx.runDir, [...existing, /** @type {Record<string, unknown>} */ (handling)], existing);
  const entries = [...existing];
  entries.push(/** @type {Record<string, unknown>} */ (handling));
  await prevalidateRecord(ctx.runDir, "Delivery", { ...aggregate, handlings: entries });
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function writeDelegatedHandling(ctx) {
  if (ctx.authority !== true || ctx.rule.event.includes("托管切换·关")) return;
  const delivery = await readDeliveryAggregate(ctx.runDir);
  const entries = Array.isArray(delivery.delegatedHandlings) ? /** @type {Record<string, unknown>[]} */ ([...delivery.delegatedHandlings]) : [];
  entries.push(await delegatedHandlingEntryFor(ctx, delivery, ctx.to ?? ""));
  delivery.delegatedHandlings = entries;
  await appendRecord(ctx.runDir, "Delivery", delivery);
}

/**
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function writeInterruptHandling(ctx) {
  const handling = ctx.payload.handling;
  if (handling === null || typeof handling !== "object" || Array.isArray(handling)) return;
  const delivery = await readDeliveryAggregate(ctx.runDir);
  const entries = Array.isArray(delivery.handlings) ? /** @type {Record<string, unknown>[]} */ (delivery.handlings) : [];
  entries.push(/** @type {Record<string, unknown>} */ (handling));
  delivery.handlings = entries;
  await appendRecord(ctx.runDir, "Delivery", delivery);
}

/**
 * @param {string} runDir
 * @param {unknown} incomingHandlings
 * @param {unknown} existingHandlings
 * @returns {Promise<void>}
 */
export async function checkRecordedHandlings(runDir, incomingHandlings, existingHandlings) {
  if (!Array.isArray(incomingHandlings)) return;
  const existingKeys = new Set((Array.isArray(existingHandlings) ? existingHandlings : []).map((entry) => JSON.stringify(entry)));
  const fresh = incomingHandlings.filter((entry) => !existingKeys.has(JSON.stringify(entry)));
  if (fresh.length === 0) return;
  const universe = redItemUniverseOf(await readRecords(runDir, "GateRecord"));
  /** @type {string[]} */
  const snapshotMessages = [];
  /** @type {string[]} */
  let snapshotFiles = [];
  try {
    snapshotFiles = readdirSync(join(runDir, "snapshot")).filter((f) => f.endsWith(".json"));
  } catch {
    snapshotFiles = [];
  }
  for (const file of snapshotFiles) {
    const { messages } = await snapshotQuoteMessages(runDir, file.slice(0, -".json".length));
    snapshotMessages.push(...messages);
  }
  for (const entry of fresh) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.redItemId === "string" ? entry.redItemId : "";
    if (id.length === 0) continue;
    if (!universe.has(id)) {
      throw new Error("用法错误（退出码 2）：record Delivery handlings 条目的 redItemId 不在当轮红项待处理全集（R5-4：处理记录只登记真实红项的处理，防任意 id 直写已处理语义）：redItemId=" + JSON.stringify(id) + "；恢复动作 = 对照 run/gates 最新判红 / 设施错误门禁的红项清单，或删去该条");
    }
    const userMessageRef = typeof entry.userMessageRef === "string" ? entry.userMessageRef : "";
    if (!hasVisibleChar(userMessageRef) || !snapshotMessages.some((m) => m.includes(userMessageRef))) {
      throw new Error("用法错误（退出码 2）：record Delivery handlings 条目的 userMessageRef 不在任何对话快照（R5-4 / I1.2 / I1.6：用户处理记录必须引用真实用户原话，伪造原话可把设施错误红项洗成已处理；空串 / 不含可见字符的串不作原话，不以子串匹配放行）：redItemId=" + JSON.stringify(id) + " userMessageRef=" + JSON.stringify(userMessageRef) + "；恢复动作 = 从对话快照取用户处理该红项的原话，或删去该条");
    }
    const category = universe.get(id) ?? "";
    const userAction = typeof entry.userAction === "string" ? entry.userAction : "";
    if ((category === "设施错误" || category === "环境阻塞") && userAction.length > 0 && userAction !== "已修复环境") {
      throw new Error("用法错误（退出码 2）：record Delivery handlings 条目红项类别 ∈ 设施错误 / 环境阻塞 时 userAction 限 已修复环境（R5-4 / I1.8：设施类红项只能修复环境后重跑原门禁，不存在裁决 / 授权 / 残余处置）：redItemId=" + JSON.stringify(id) + " category=" + JSON.stringify(category) + " userAction=" + JSON.stringify(userAction) + "；恢复动作 = 修复环境后以 已修复环境 登记，或删去该条");
    }
  }
}

/**
 * @param {string} runDir
 * @returns {Promise<unknown[]>}
 */
async function collectRounds(runDir) {
  const aggregates = ["records/requirement.json", "records/design.json", "records/development.json"];
  let planFiles = /** @type {string[]} */ ([]);
  try {
    planFiles = readdirSync(join(runDir, "records", "plans")).filter((f) => f.endsWith(".json"));
  } catch {
    planFiles = [];
  }
  /** @type {unknown[]} */
  const rounds = [];
  for (const rel of [...aggregates, ...planFiles.map((f) => "records/plans/" + f)]) {
    const aggregate = await readEnvelopeJson(join(runDir, rel));
    if (aggregate === null || typeof aggregate !== "object" || Array.isArray(aggregate)) continue;
    const entries = /** @type {Record<string, unknown>} */ (aggregate).rounds;
    if (Array.isArray(entries)) rounds.push(...entries);
  }
  return rounds;
}

/**
 * @param {string} runDir
 * @param {TransitionFamily} family
 * @param {Record<string, unknown>} payload
 * @returns {Promise<Verdict | null>}
 */
async function deriveRoundVerdict(runDir, family, payload) {
  if (family !== "gated" && family !== "artifact") return null;
  const checkKind = payload.checkKind;
  if (typeof checkKind !== "string" || checkKind.length === 0) return null;
  const rounds = await collectRounds(runDir);
  if (rounds.length === 0) return null;
  /** @type {{ checkKind: string; planId?: import('./types.d.ts').Ident; candidateId?: import('./types.d.ts').Ident; layer?: number | import('./types.d.ts').LayerName }} */
  const key = { checkKind };
  if (typeof payload.planId === "string") key.planId = payload.planId;
  if (typeof payload.candidateId === "string") key.candidateId = payload.candidateId;
  if (typeof payload.layer === "number") key.layer = payload.layer;
  else if (typeof payload.layer === "string") key.layer = /** @type {import('./types.d.ts').LayerName} */ (payload.layer);
  return checkRoundVerdict(/** @type {import('./types.d.ts').CheckRound[]} */ (/** @type {unknown} */ (rounds)), key);
}

/** @type {Readonly<Record<import('../types/outline-fill.d.ts').TransitionFamily, { pre: ReadonlyArray<FamilyCheck>, post: ReadonlyArray<FamilyCheck> }>>} */
export const FAMILY_CHECKS = Object.freeze({
  gated: Object.freeze({ pre: Object.freeze([checkGatedGateRecord]), post: Object.freeze([]) }),
  user: Object.freeze({ pre: Object.freeze([checkUserQuoteRefs]), post: Object.freeze([]) }),
  delegated: Object.freeze({ pre: Object.freeze([checkDelegatedBranch, checkDelegationSwitchQuote, checkDelegatedWritesRehearsal]), post: Object.freeze([writeDelegatedHandling, writeDelegationTransition]) }),
  artifact: Object.freeze({ pre: Object.freeze([checkArtifactNodeMembership]), post: Object.freeze([]) }),
  interrupt: Object.freeze({ pre: Object.freeze([checkInterruptHandlingRehearsal, checkReplayConsistent]), post: Object.freeze([writeInterruptHandling]) }),
});

// why(ADR-018): 类别按表行 family 列判定，不按事件文本判定
/**
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; logSeq: number; family: TransitionFamily; roundVerdict: Verdict | null }>}
 */
export async function applyFlow(machine, event, payload) {
  const runDir = payload.runDir;
  if (typeof runDir !== "string" || runDir.length === 0) {
    throw new Error("用法错误（退出码 2）：共享转移管线载荷必带 runDir（执行目录绝对路径，docs/3 §3.2）");
  }
  await resolvePayloadRefs(runDir, payload);
  await requireGateRecordId(machine, event, payload);
  rejectDeclaredCurrentState(payload, "applyFlow");
  await repairReplayView(runDir, machine);
  const deliveryAggregate = await readEnvelopeJson(join(runDir, "records", "delivery.json"));
  const aggregate = deliveryAggregate !== null && isPlainObject(deliveryAggregate) ? deliveryAggregate : null;
  const authority = authorityOf(aggregate);
  const rules = tableOf(machine);
  const currentState = await readCurrentState(machine, payload);
  const located = currentState !== null
    ? { rule: matchRule(rules, event, currentState, payload), fromState: currentState }
    : await locatePipelineRule(machine, rules, event, payload);
  if (!located.rule) throw await missingRuleError(machine, event, located.fromState, payload);
  const rule = located.rule;
  const family = rule.family;
  const checks = FAMILY_CHECKS[family];
  for (const check of checks.pre) {
    await check({ runDir, machine, event, payload, rule, authority, deliveryAggregate: aggregate });
  }
  const moved = await applyTransition(runDir, machine, event, payload);
  for (const check of checks.post) {
    await check({ runDir, machine, event, payload, rule, authority, deliveryAggregate: aggregate, from: moved.from, to: moved.to });
  }
  const roundVerdict = await deriveRoundVerdict(runDir, family, payload);
  const deliveryView = await readJson(join(runDir, "state", "delivery.json"));
  const delivery = deliveryView !== null && typeof deliveryView === "object" && !Array.isArray(deliveryView) ? deliveryView : { state: "（初始）" };
  try {
    const text = await renderStatus(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery)));
    await writeView(join(runDir, "views"), "status.md", text);
  } catch (cause) {
    throw new Error("设施错误（退出码 2）：status 视图刷新失败（转移日志与 state 视图已落盘，status 命令的日志重放核对是权威一致面；下次转移重试刷新）：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  return { from: moved.from, to: moved.to, logSeq: moved.logSeq, family, roundVerdict };
}
