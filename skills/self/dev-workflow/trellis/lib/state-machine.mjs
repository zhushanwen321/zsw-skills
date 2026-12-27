import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, readJson, verifyEnvelope } from "./store.mjs";
import { appendRecord, readRecords } from "./records.mjs";
import { checkRoundVerdict, delegatedAuthority, nodeLayer } from "./queries.mjs";
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').MachineName} MachineName */
/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').CheckRound} CheckRound */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionFamily} TransitionFamily */
/** @typedef {import('./types.d.ts').Verdict} Verdict */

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
 * 定位表行（精确 → normalizeEvent → 分支依据）；按当前态收窄（scoped-by-currentState）只属于本函数。
 * requiresGateRecord（N1 待落实现）只按事件名匹配、不依赖当前态，不得复用本函数的 scoped-by-currentState 过滤
 * （否则门禁驱动事件会因当前态未命中返回 false 而绕过退 2）。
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
 * 首句核 requiresGateRecord（N1 待落实现）：表 requiresGateRecord = true 的事件缺 gateRecordId = 退出 2 不落盘，任何调用方逃不过，且在 matchRule 之前；
 * requiresGateRecord 只按事件名匹配、不依赖当前态，不得复用 matchRule 的 scoped-by-currentState 过滤
 * （否则门禁驱动事件会因当前态未命中返回 false 而绕过退 2）。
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
 * 门禁证据核验（整条共享管线只在 applyTransition 跑这一次）：门禁记录在场 ∧ 结果与事件一致后返回证据键，不写盘。
 * 查键：主键 = gateId（schema/gate-record.json 必填，与 TransitionKernelApi 口径一致）；id 只是别名，容忍只带 id 不带 gateId 的记录，两者任一全等即命中。
 * @param {string} runDir
 * @param {string} gateRecordId
 * @param {string} event
 * @param {string} [gateTrigger]
 * @returns {Promise<import('../types/interfaces.d.ts').TransitionEvidenceKeys>}
 */
export async function recordEvidence(runDir, gateRecordId, event, gateTrigger) {
  const gates = await readRecords(runDir, "GateRecord");
  const gate = gates.find((g) => {
    const record = /** @type {{ gateId?: unknown; id?: unknown }} */ (g);
    return record.gateId === gateRecordId || record.id === gateRecordId;
  });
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
 * 类别检查对（docs/1 §4.8 五个类别）：每个类别只登记它独有的核，共享管线 applyFlow 只写一份。
 * pre = 落盘之前必须成立的核；post = applyTransition 之后的产物写与派生核。值 = 承载该核的函数。
 * 门禁证据核验 recordEvidence 只在 applyTransition 内跑一次（gated 的前置核只核「表要门禁记录 ∧ 载荷带 gateRecordId」）；
 * 目标态为 阻塞待用户 的托管行是 delegated 类的一个条件（授权托管 = 真 → 托管处置引用在场；= 假 → requireQuotesInSnapshot），不是第六个内核。
 * @type {Readonly<Record<import('../types/outline-fill.d.ts').TransitionFamily, { pre: readonly string[], post: readonly string[] }>>}
 */
export const FAMILY_CHECKS = Object.freeze({
  gated: Object.freeze({ pre: Object.freeze(["requiresGateRecord"]), post: Object.freeze(["checkRoundVerdict"]) }),
  user: Object.freeze({ pre: Object.freeze(["requireQuotesInSnapshot"]), post: Object.freeze([]) }),
  delegated: Object.freeze({ pre: Object.freeze(["delegatedAuthority"]), post: Object.freeze(["records.appendRecord → Delivery.delegatedHandlings"]) }),
  artifact: Object.freeze({ pre: Object.freeze([]), post: Object.freeze(["nodeLayer", "checkRoundVerdict"]) }),
  interrupt: Object.freeze({ pre: Object.freeze(["replayTransitions 与 state 视图一致（O39）"]), post: Object.freeze(["records.appendRecord → Delivery.handlings"]) }),
});

/**
 * 转移流程共享管线（所有类别同一入口；类别 = 命中表行的 family 列，不按事件文本判定）：
 * 前置核（先按事件名查表核门禁记录需求：需门禁记录 ∧ 载荷缺 gateRecordId → 2 不落盘，不限当前态；再定位表行，表外 → 1；本类别 FAMILY_CHECKS.pre，不成立 → 2）→ applyTransition（含 recordEvidence，一次）
 * → 本类别 FAMILY_CHECKS.post → checkRoundVerdict（gated / artifact 类：最新轮 ∧ 判据全符合 = 符合，无轮 = null）
 * → renderStatus（N6 落地后接线）。全部核在落盘之前。
 * 返回值：from / to / logSeq 来自 applyTransition；family = 命中表行的 family 列（docs/1 §4.8 唯一来源，调用方不得二次读表）；
 * roundVerdict = checkRoundVerdict 的派生值（派生不落盘，随回执透出；gated / artifact 类以外 = null）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload 含 runDir（执行目录绝对路径）
 * @returns {Promise<{ from: string; to: string; logSeq: number; family: TransitionFamily; roundVerdict: Verdict | null }>}
 */
export async function applyFlow(machine, event, payload) {
  throw notImplemented("state-machine.applyFlow（共享转移管线 + FAMILY_CHECKS；N1 / N4 实现期落地）");
}
