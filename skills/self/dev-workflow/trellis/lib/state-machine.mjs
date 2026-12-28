import crypto from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeRefId, atomicWriteJson, readJson, verifyEnvelope } from "./store.mjs";
import { renderStatus, writeView } from "./views.mjs";
import { appendRecord, readRecords, resolveRef } from "./records.mjs";
import { checkRoundVerdict, delegatedAuthority, effectiveNodes, nodeLayer, pausedDelegation } from "./queries.mjs";

/** @typedef {import('./types.d.ts').MachineName} MachineName */
/** @typedef {import('./types.d.ts').HashEnvelope} HashEnvelope */
/** @typedef {import('./types.d.ts').CheckRound} CheckRound */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionFamily} TransitionFamily */
/** @typedef {import('./types.d.ts').Verdict} Verdict */
/** @typedef {{ runDir: string; machine: MachineName; event: string; payload: Record<string, unknown>; rule: TransitionRule; from?: string; to?: string; authority?: boolean; deliveryAggregate?: Record<string, unknown> | null }} FamilyCheckContext */
/** @typedef {(ctx: FamilyCheckContext) => Promise<void>} FamilyCheck */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {Record<MachineName, { transitions: TransitionRule[] }>} TransitionTables
 */

/** @type {Map<string, TransitionTables>} */
const TABLES_CACHE = new Map();

const DEFAULT_TABLES_DIR = join(MODULE_DIR, "..", "transitions");

/** 实例映射机器（真实执行目录 state 视图为 {states:{实例:态}} 在档登记形态，见各视图 instancesNote）：不进单态推导/修复比对（RS-119） */
export const INSTANCE_MAP_MACHINES = /** @type {ReadonlySet<MachineName>} */ (new Set(["case", "impl-record"]));

/** @type {Map<MachineName, string[]>} */
const INITIAL_TARGETS_CACHE = new Map();

/** @type {Map<MachineName, string[]>} */
const REPLAY_TARGETS_CACHE = new Map();

/**
 * 重放端点集（RS-119）：单态端点全集 ∪ 该机表行 to 原值——在档历史行存在写解析器名原字形态（如 case 行 to="archive"，早于 resolveTarget 解析落地），表 to 列本身含这些字面量。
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
 * 该机（初始）行的 to 值集（合法起点集合的一部分；重放逐行核用）。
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

/**
 * 各机离集（to = archive 解析器）的专属端点标签（SMR-6 / D，15b B1 偏离）：值与冻结设计
 * records/design.json#candidates[0].stateMachines 各机 exitSet 逐字一致（design = 作废（留档）、
 * impl-record = 留档（经新份）、case = 不生效（留档），以文件实际为准）；只给表内真实存在
 * to='archive' 行的机配映射，无映射的机遇到 archive 解析器 = 设施错误
 * （离集端点必须 ∈ 该机 states ∪ {exitSet}，I2.16 ⑤）。dropFromScope → 移出需求清单 为全机通用，不在此表。
 * @type {Partial<Record<MachineName, string>>}
 */
const MACHINE_EXIT_LABELS = /** @type {Partial<Record<MachineName, string>>} */ (Object.freeze({
  design: "作废（留档）",
  "impl-record": "留档（经新份）",
  case: "不生效（留档）",
}));

/**
 * 层名 → 补全态显式映射（SMR-10 / E）：键 = lib/types.d.ts LayerName（模型 / 用例 / 接口 / 流程）。
 * 目标态固化自 transitions/design.json「修订所属层（模型补全中 / 三层补全中）」与
 * 「缺口所属层（模型补全中 / 三层补全中）」多目标行的实际 to 值（docs/1 §4.3
 * 对齐②中「用户要求修订或新增候选」/ 检查中「详细设计检查判红（…非全部因 I3.4 偏离）」/
 * 已冻结「设计修订已发起（…）」三组）：模型 → 模型补全中，用例 / 接口 / 流程（三层）→ 三层补全中。
 * @type {Record<string, string>}
 */
const LAYER_TARGETS = /** @type {Record<string, string>} */ (Object.freeze({
  "模型": "模型补全中",
  "用例": "三层补全中",
  "接口": "三层补全中",
  "流程": "三层补全中",
}));

/** 表 to 列的动态目标解析器名（出现这些值 = 目标须经 resolveTarget 求值，不是具体状态名）。 */
const RESOLVER_TARGETS = new Set(["self", "blockedFrom", "revisionLayer", "gapLayer", "archive", "dropFromScope", "revisionFrom", "handoffExit"]);

/**
 * 日志行白名单（SMR-5 / D）：载荷键只有 ∈ 此集合才允许进日志行，未知键 = 用法错误退 2。
 * 来源 = schema/transition-log-entry.json properties（含 required 内核字段；载荷同名键由展开后内核最终赋值兜底，不可能覆盖）
 * ∪ 转移内核分支键（blockedFromState / revisionLayer / gapLayer / revisionFrom / acceptedAsResidual /
 * agentJudgment / checkKind / planId / candidateId / layer / nodeId / caseId / attemptRef / userQuoteRefs /
 * snapshotRef / handling / delegatedHandlingRef / delegatedHandling / gateRecordId / redItemRefs / gateTrigger /
 * gateStage / gateExpectedHead / quoteSelectedAt）。
 * runDir / currentState 在 applyTransition 入口已删，不在此集合（进白名单即进日志）。
 * @type {ReadonlySet<string>}
 */
const LOG_ENTRY_ALLOWED_KEYS = new Set([
  // schema/transition-log-entry.json properties（本批同步增补的内核分支键已并入该 schema，此处两处来源保持字面一致）
  "seq", "machine", "event", "from", "to", "at", "planId", "nodeId", "caseId", "gateRecordId", "gateRecordIds",
  "checkRoundRef", "checkRoundRefs", "attemptRef", "leaseRef", "presentationRef", "snapshotRef", "delegatedHandlingRef",
  "confirmationRef", "redItemRefs", "gapRefs", "revisionRefs", "revisionLayer", "gateTrigger", "tableRow", "conditions", "note",
  "userMessageRef",
  // 转移内核分支键（schema 增补前先落此处，增补后与 schema properties 互为镜像）
  "blockedFromState", "gapLayer", "revisionFrom", "acceptedAsResidual", "agentJudgment", "checkKind", "candidateId",
  "layer", "userQuoteRefs", "handling", "delegatedHandling", "gateStage", "gateExpectedHead", "quoteSelectedAt",
]);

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
/**
 * 读当前态（SMR-3 / C）：options.allowPayloadState = true 时才认 payload.currentState（纯查表 dry-run
 * 目标求值预览的旧语义）；否则只读磁盘 state 视图，载荷声明一律不看。落盘管线（applyFlow /
 * applyTransition）入口先显式拒绝携带 currentState（rejectDeclaredCurrentState），再走本函数读视图。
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
 * 某机转移表行 from 值集合（SMR-6 / A：来源参数的合法状态枚举基准）。
 * @param {MachineName} machine
 * @returns {string[]}
 */
function fromStateEnum(machine) {
  const seen = new Set();
  for (const rule of tableOf(machine)) seen.add(rule.from);
  return [...seen];
}

/**
 * 某机合法转移端点全集（SMR-6 / A：动态目标求出后必须落在此集合）
 * = 表行 from 值 ∪ 具体 to 值 ∪ 离集白名单（archive 标签 / 移出需求清单）。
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
 * blockedFromState 来源参数核（SMR-6 / A）：∈ 该机表行 from 值集合 ∩ 非阻塞 ∩ 非（初始）
 * 终态（已交付 / 已放弃）不在任何表行 from 值集合里，天然被排除（docs/1 §3.1：
 * blockedFromState 是 DeliveryState 除 阻塞待用户 / 已交付 / 已放弃 的子集，从表行核对）。
 * @param {MachineName} machine
 * @param {string} value
 * @param {string} fieldName 载荷字段名（报错定位用）
 * @returns {void}
 */
function validateBlockedSource(machine, value, fieldName) {
  const excluded = new Set(["阻塞待用户", "（初始）"]);
  const allowed = fromStateEnum(machine).filter((state) => !excluded.has(state));
  if (allowed.includes(value)) return;
  throw new Error("用法错误（退出码 2）：" + fieldName + "=" + JSON.stringify(value) + " 不是合法来源状态；合法值域（该机表行 from 值 ∩ 非终态非阻塞，docs/1 §3.1）=" + allowed.join(" / "));
}

/**
 * 登记快照回退（SMR-2 / B 的视图缺失窗口）：state 视图缺失时读聚合记录的登记 state。
 * 为何存在：DR-9 / PG-41 窗口——init 只写聚合记录不写视图，视图由首个转移写入；走查样本
 * 给子机只落聚合登记快照（cli judgeStage19 同款口径：聚合 state 只作缺视图回退）。
 * 单值来源不明的机（requirement-item / impl-record 多实例、assertion-change）不回退。
 * @param {MachineName} machine
 * @param {Record<string, unknown>} payload
 * @returns {Promise<string | null>}
 */
async function readRegisteredState(machine, payload) {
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
  const record = /** @type {{ state?: unknown } | null} */ (await readJson(join(runDir, file)));
  const state = record !== null && typeof record.state === "string" && record.state.length > 0 ? record.state : null;
  if (state === null) return null;
  return fromStateEnum(machine).includes(state) ? state : null;
}

/**
 * 多目标同事件行的分支定位（SMR-10 / E）：层名键（revisionLayer / gapLayer）经 LAYER_TARGETS
 * 显式映射到补全态目标名，不许拿层参数直接比状态名；分支键给了但映射不中 = 用法错误退 2。
 * blockedFromState / revisionFrom 本义即状态名（来源态 = 目标态），与 r.to 全等是语义正确的；
 * 它们的合法性枚举核在 resolveTarget（validateBlockedSource / fromStateEnum）。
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
 * 落盘管线（runDir 在场）的视图缺失定位（SMR-2 / B）：currentState === null 时不再全表通配——
 * ① 仅允许 from='（初始）' 的表行（首步唯一入口，scoped 收窄）；② 登记快照回退（readRegisteredState，
 * DR-9 / PG-41 窗口 + cli judgeStage19 同款口径）；③ 两者皆不中 → rule = null（调用方抛缺视图设施错误）。
 * runDir 缺席 = 纯查表 dry-run 预览（既有调用方依赖通配收窄），不走本函数。
 * @param {MachineName} machine
 * @param {TransitionRule[]} rules
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ rule: TransitionRule | null, fromState: string | null }>}
 */
async function locatePipelineRule(machine, rules, event, payload) {
  const initRule = matchRule(rules.filter((r) => r.from === "（初始）"), event, null, payload);
  if (initRule) return { rule: initRule, fromState: initRule.from };
  const registered = await readRegisteredState(machine, payload);
  if (registered !== null) return { rule: matchRule(rules, event, registered, payload), fromState: registered };
  return { rule: null, fromState: null };
}

/**
 * 定位失败分流（SMR-2 / B）：登记快照 / 视图给出过状态而事件不命中 = 表外退 1；
 * 落盘管线下既无视图也无登记快照 = 设施错误退 2（提示缺 state/<machine>.json 需先 init 或修复）；
 * runDir 缺席的 dry-run 预览保持旧口径（当前态未知表外退 1）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {string | null} fromState 视图 / 登记快照给出的状态；null = 无任何权威来源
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
 * SMR-3 / C：落盘管线入口显式拒绝载荷携带 currentState——当前态唯一权威 = state 视图 + 转移日志重放，
 * 调用方陈旧快照不得驱动跨态转移；dry-run 目标求值预览用 transition()（allowPayloadState）。
 * @param {Record<string, unknown>} payload
 * @param {string} entry 入口名（报错定位用）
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
 * 加载 transitions/ 下的全部转移表（docs/3 §3.2：表由 scripts/gen-transitions.mjs 从 docs/1 §4 生成）。
 * @param {string} tablesDir transitions 目录绝对路径
 * @returns {Promise<Record<MachineName, { transitions: Array<{ from: string; event: string; to: string }> }>>}
 */
export async function loadTransitionTables(tablesDir) {
  return loadTables(tablesDir);
}

/**
 * 求一条转移的目标状态（动态目标走解析器名，I1.16 / docs/3 §3.2）。
 * SMR-6 / A：动态目标求出后必须校验合法性——来源参数（blockedFromState / revisionFrom）
 * ∈ 该机表行 from 值集合，目标 ∈ 该机表行 from ∪ 具体 to ∪ 离集白名单；
 * machine 缺席（旧三参调用形态）时跳过枚举核，archive 解析器无 machine 上下文则直接设施错误。
 * @param {{ from: string; event: string; to: string }} rule
 * @param {string} currentState
 * @param {Record<string, unknown>} payload 事件载荷（blockedFromState / revisionFrom / agentJudgment 等）
 * @param {MachineName} [machine] 所属状态机（枚举核必需；内部管线必传）
 * @returns {Promise<string>}
 */
export async function resolveTarget(rule, currentState, payload, machine) {
  const to = rule.to;
  if (to === "self") return currentState;
  if (to === "blockedFrom") {
    const blockedFromState = requirePayloadState(payload, "blockedFromState");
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
    const blockedFromState = requirePayloadState(payload, "blockedFromState");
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

/**
 * 唯一转移入口：表外转移 fail-fast（退出码 1，不猜「最接近」）。
 * 双形态（SMR-3 / C、SMR-2 / B）：载荷带 runDir = 落盘管线同口径（payload.currentState 已在 applyFlow /
 * applyTransition 入口被拒；视图缺失时只走（初始）行 + 登记快照回退，见 locatePipelineRule）；
 * 载荷无 runDir = 纯查表 dry-run 目标求值预览（保留 payload.currentState 与旧通配收窄语义，既有调用方依赖）。
 * 首句核 requiresGateRecord（N1 待落实现）：表 requiresGateRecord = true 的事件缺 gateRecordId = 退出 2 不落盘，任何调用方逃不过，且在 matchRule 之前；
 * requiresGateRecord 只按事件名匹配、不依赖当前态，不得复用 matchRule 的 scoped-by-currentState 过滤
 * （否则门禁驱动事件会因当前态未命中返回 false 而绕过退 2）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ from: string; to: string; evidenceResult?: string; requiredRedCategory?: string }>} evidenceResult /
 *   requiredRedCategory 以非枚举自有键带出（仅 gated 行）：既有调用方 assert.deepEqual(整对象, {from, to}) 断言不可改，
 *   字段需可读（点读 / 解构）但不可枚举（G 向后兼容口径）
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
 * 重放转移日志，重建各机当前态（崩溃恢复 O39）。逐行核（SMR-1 / A）：
 * ① seq 严格 = 行序号（1 基、连续不重复，空行不计序）；② 每机首条 entry.from ∈ {null, '（初始）'} ∪ 该机初始态集合
 * （（初始）行 to 值集）∪ 该机表行 from 值集（后者两条是既有合法管线的现实起点：宿主手工登记视图与登记快照回退
 * DR-9/PG-41 均可从任意表内态起步，cli.test.mjs 种视图无日志、UC2 case 机登记态 已放行 即此形态）；
 * ③ 同机后续每条 entry.from === 该机上一条 entry.to（断裂 = 日志行缺失或手改）；
 * ④ entry.to ∈ 该机合法端点全集（targetStateUniverse）。任一不符抛设施错误（O39）带行号与机名，拒读。
 * @param {string[]} logLines log/transitions.jsonl 的逐行内容
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitions(logLines) {
  /** @type {Record<string, string>} */
  const state = {};
  /** @type {Record<string, string>} */
  const lastTo = {};
  /** 非空行计数（1 基）：seq 的比对基准（空行不占序号） */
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
    applyReplayEntry(/** @type {Record<string, unknown>} */ (parsed), where, ordinal, lastTo, state);
  }
  return /** @type {Record<MachineName, string>} */ (state);
}

/**
 * 单行重放核（replayTransitions / replayTransitionsFile 共享行核；检查与文案两处完全一致）。
 * @param {Record<string, unknown>} entry 已信封验证的日志行
 * @param {string} where 行定位文案
 * @param {number} ordinal 该行序号（1 基）
 * @param {Record<string, string>} lastTo 同机末态（实例映射机不写入）
 * @param {Record<string, string>} state 单态推导结果（实例映射机不写入）
 */
function applyReplayEntry(entry, where, ordinal, lastTo, state) {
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
    throw new Error("设施错误（退出码 2）：转移日志 seq 与行序号不符（O39，须 1 基连续不重复）：" + where + " seq=" + String(entry.seq) + " 应为 " + String(ordinal) + " machine=" + machine);
  }
  if (!machineReplayTargets(/** @type {MachineName} */ (machine)).includes(to)) {
    throw new Error("设施错误（退出码 2）：转移日志行目标态不在该机合法端点集合（O39）：" + where + " machine=" + machine + " to=" + JSON.stringify(to));
  }
  // 集成裁决（RS-119）：在档真实日志存在实例型机器（case/impl-record 按实例交错）与解析后来源态行
  // （handoffExit/修订回环记录 resolved from 而非 rule.from），同机串链核会把 241 处合法形态误判断裂——
  // 降为逐行 from 合法性核（首条同款起点集合），伪账拦截由 seq 连续性 + from/to 合法性 + 信封 + 重放末态比对承担。
  const fromLegal = from === null || from === "（初始）" || fromStateEnum(/** @type {MachineName} */ (machine)).includes(from) || machineInitialTargets(/** @type {MachineName} */ (machine)).includes(from);
  if (!fromLegal) {
    throw new Error("设施错误（退出码 2）：转移日志 entry.from 不在该机合法起点/来源集合（O39）：" + where + " machine=" + machine + " from=" + JSON.stringify(from));
  }
  // 实例映射机器不进单态推导（重放末态会覆盖实例图，RS-119）
  if (!INSTANCE_MAP_MACHINES.has(/** @type {MachineName} */ (machine))) {
    lastTo[machine] = to;
    state[machine] = to;
  }
}

/** @type {Map<string, { verifiedSize: number, prefixHash: string, ordinal: number, lastTo: Record<string, string>, state: Record<string, string> }>} */
const REPLAY_FILE_MEMO = new Map();
const REPLAY_FILE_MEMO_MAX = 16;

/** @param {string} text @returns {string} */
function replaySha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * 文件级增量重放（RS-119 性能约束）：转移日志追加式，逐次转移 / status 都全量重验 594+ 行是纯重复成本——
 * 以「已验证前缀字节数 + 前缀 sha256」作比对基准，前缀逐字节一致（哈希等价）时只验新增行，链状态从 memo 续；
 * 任何前缀改动（手改 / 截断）都会哈希失配 → 全量重验。返回值语义与 replayTransitions 一致。
 * @param {string} logFile log/transitions.jsonl 绝对路径
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitionsFile(logFile) {
  let raw;
  try {
    raw = readFileSync(logFile, "utf8");
  } catch (cause) {
    if (cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ENOENT") return /** @type {Record<MachineName, string>} */ ({});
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
  let ordinal = base !== null ? base.ordinal : 0;
  let cursor = base !== null ? base.verifiedSize : 0;
  let verifiedSize = cursor;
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
      applyReplayEntry(/** @type {Record<string, unknown>} */ (parsed), where, ordinal, lastTo, state);
    }
    if (hasNewline) {
      cursor = nl + 1;
      verifiedSize = cursor;
    } else {
      break; // 无换行尾段：已验证但不入前缀比对基准（下轮它要么补完换行要么仍在尾部重验）
    }
  }
  if (REPLAY_FILE_MEMO.size >= REPLAY_FILE_MEMO_MAX) {
    const oldest = REPLAY_FILE_MEMO.keys().next().value;
    if (oldest !== undefined) REPLAY_FILE_MEMO.delete(oldest);
  }
  REPLAY_FILE_MEMO.set(memoKey, { verifiedSize, prefixHash: replaySha256(raw.slice(0, verifiedSize)), ordinal, lastTo: { ...lastTo }, state: { ...state } });
  return /** @type {Record<MachineName, string>} */ (state);
}

/** @param {unknown} value @returns {boolean} ISO 时间字符串判定（M / X6：快照 exportedAt 与 quoteSelectedAt 用） */
function isIsoTimeString(value) {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读快照并取原话文本与导出时间（M / X6 供 requireQuotesInSnapshot 与托管切换核共用）。
 * exportedAt 在场须为 ISO 字符串，否则设施错误退 2；旧样本快照无 exportedAt（PG-39 前手工样本）→ 放行，
 * 导出时间核无比较基准跳过（quoteSelectedAt 核仅在两侧都在场时比较）。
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
  // M / X6（I2.14）：原话选择时间早于快照导出时间 = 选自更早的会话，不作为本次确认
  if (isIsoTimeString(payload.quoteSelectedAt) && exportedAt !== null && /** @type {string} */ (payload.quoteSelectedAt) < exportedAt) {
    throw new Error("用法错误（退出码 2）：quoteSelectedAt 早于快照 exportedAt，不作为确认（I2.14）：选择=" + /** @type {string} */ (payload.quoteSelectedAt) + " 快照导出=" + exportedAt + " snapshotRef=" + snapshotRef);
  }
  for (const quote of quotes) {
    const text = typeof quote === "string" ? quote : String(quote);
    if (!messages.some((m) => m.includes(text))) {
      throw new Error("原话引用不在对话快照（I1.2，拒绝转移）：引用=" + JSON.stringify(text) + " snapshotRef=" + snapshotRef);
    }
  }
}

/**
 * 门禁驱动事件的命中表行（SMR-8 / G）：主按事件全名，退而按 normalizeEvent；只在 requiresGateRecord = true 的行里找。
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

/**
 * 事件极性（SMR-8 / G）：优先读表行 evidenceResult 列（生成器按负向语义清单固化，不再按事件名硬猜）；
 * 缺 machine 上下文（旧三 / 四参调用形态）或表行无该列时回退旧口径 event.includes("判红")。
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

/**
 * 事件声明的红项类别（CD-3 / E ③）：命中表行带 requiredRedCategory 列时返回该列值，否则 null。
 * @param {MachineName | undefined} machine
 * @param {string} event
 * @returns {Promise<string | null>}
 */
async function requiredRedCategoryOf(machine, event) {
  const row = await gatedRowOf(machine, event);
  return row !== null && typeof row.requiredRedCategory === "string" && row.requiredRedCategory.length > 0 ? row.requiredRedCategory : null;
}

/**
 * 门禁证据核验（整条共享管线只在 applyTransition 跑这一次）：门禁记录在场 ∧ 结果值域合法 ∧ 结果与事件一致 ∧
 * 红项类别与表行声明一致 ∧（CD-6）门禁记录未过期后返回证据键，不写盘。
 * 查键：主键 = gateId（schema/gate-record.json 必填，与 TransitionKernelApi 口径一致）；id 只是别名，容忍只带 id 不带 gateId 的记录，两者任一全等即命中。
 * @param {string} runDir
 * @param {string} gateRecordId
 * @param {string} event
 * @param {string} [gateTrigger]
 * @param {MachineName} [machine] 事件所属状态机（SMR-8 / G：极性从表行 evidenceResult 列读；缺省回退事件名硬猜旧口径）
 * @param {{ gateStage?: string; gateExpectedHead?: string }} [opts] CD-6：门禁阶段与输入指纹头核（applyTransition 从载荷透传）
 * @returns {Promise<import('../types/interfaces.d.ts').TransitionEvidenceKeys>}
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
  // E ②（SMR-8）：结果值域外的记录（如 设施错误）一律拒绝驱动转移——门禁自己都没跑成，不能当通过 / 判红证据
  if (gateView.result !== "通过" && gateView.result !== "判红") {
    throw new Error("设施错误记录不驱动转移（I1.21），请重跑门禁（退出码 2）：gateRecordId=" + gateRecordId + " result=" + String(gateView.result) + " 事件=" + event);
  }
  const expected = await evidencePolarity(machine, event);
  if (gateView.result !== expected) {
    throw new Error("门禁记录与事件不一致（退出码 2）：事件=" + event + " 要求记录结果=" + expected + "，实际=" + String(gateView.result) + "（gateRecordId=" + gateRecordId + "）");
  }
  // E ③（CD-3）：表行声明了红项类别时，记录必须含 ≥1 条该类别红项，redItemRefs 只收该类别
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
  // E ④（CD-6）：门禁记录过期核——同阶段已有更新记录 / 输入指纹头不符 = 旧记录充当证据，退 2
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
  rejectDeclaredCurrentState(payload, "applyTransition");
  const gateRecordId = payload.gateRecordId;
  const keys = typeof gateRecordId === "string" && gateRecordId.length > 0
    ? await recordEvidence(runDir, gateRecordId, event, typeof payload.gateTrigger === "string" ? payload.gateTrigger : undefined, machine, {
      gateStage: typeof payload.gateStage === "string" ? payload.gateStage : undefined,
      gateExpectedHead: typeof payload.gateExpectedHead === "string" ? payload.gateExpectedHead : undefined,
    })
    : null;
  // runDir 注入载荷（SMR-2 / B）：transition 内部按落盘管线口径定位当前态（视图缺失 → （初始）行 + 登记快照回退）；
  // 落日志前 rest 已删除 runDir，不进日志行。
  const moved = await transition(machine, event, { ...payload, runDir });
  const rest = { ...payload };
  delete rest.runDir;
  delete rest.currentState;
  // SMR-5 / D：白名单构造——载荷键只有 ∈ LOG_ENTRY_ALLOWED_KEYS 才允许进日志行，未知键 = 用法错误退 2 不落盘；
  // 内核字段（seq/machine/event/from/to/at）在展开后最终赋值，载荷同名键不可能覆盖。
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
  const receipt = await appendRecord(runDir, "TransitionLogEntry", row);
  // SMR-6 / F：blockedFromState 视图持久化语义唯一来源 = 转移本身——进 阻塞待用户 记来源态（moved.from），离开阻塞即清除；
  // payload.blockedFromState 只作 blockedFrom / handoffExit / 分支求值输入（resolveTarget），不再透写视图。
  const blockedFromState = moved.to === "阻塞待用户" ? moved.from : null;
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: moved.to, updatedAt: new Date().toISOString(), blockedFromState });
  return { from: moved.from, to: moved.to, logSeq: Number(receipt) };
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
    const target = await readJson(join(runDir, dir, value + ".json"));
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
  const delivery = await readJson(join(runDir, "records", "delivery.json"));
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

/** @param {unknown} aggregate @returns {unknown[]} 聚合的 delegationTransitions（缺失 / 非数组 = 空数组 = 用户接管） */
function delegationTransitionsOf(aggregate) {
  return aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegationTransitions) ? aggregate.delegationTransitions : [];
}

/**
 * 托管开关读数（G / SMW-1 的纯函数部分）：delegationTransitions 为空 → false，否则末条 toState = 授权托管。
 * @param {unknown} aggregate
 * @returns {boolean}
 */
function authorityOf(aggregate) {
  return delegatedAuthority(/** @type {import('./types.d.ts').Delivery} */ (/** @type {unknown} */ ({ delegationTransitions: delegationTransitionsOf(aggregate) })));
}

/**
 * 进阻塞即暂停托管（SMW-3 / I，I1.8 派生口径）：state/delivery.json 视图 state === 阻塞待用户（视图是转移权威，
 * 不读聚合 state）；活动红项 = delivery 聚合 gateRecords 每阶段最新一条中 result ∈ {判红, 设施错误} 的红项、
 * 扣除 handlings 已处理（queries.pausedDelegation 同一口径）；聚合无 gateRecords / handlings = 无活动红项 → false。
 * @param {string} runDir
 * @param {unknown} aggregate delivery 聚合（applyFlow 已读一次的同一读数）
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
 * inline 托管处置载荷的 id 等价字段（SMW-4 / K）：decisionPointRef.id 或 handlingId / id。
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
 * inline 托管处置载荷的处置内容（SMW-4 / K）：处置 / decision / ruling 任一非空。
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
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegatedBranch(ctx) {
  // W1a 表列不在窄 TransitionRule 类型里（evidenceResult / requiredRedCategory / requiresDelegatedAuthority 同）——读列走宽视图，fix-w1a 测试同口径
  const ruleView = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ctx.rule));
  const declared = typeof ruleView.requiresDelegatedAuthority === "boolean" ? ruleView.requiresDelegatedAuthority : undefined;
  const authority = ctx.authority === true;
  // H / SMW-2：表行托管前提消费——requiresDelegatedAuthority = true 的事件声明须授权托管为真，开关为假不得回退原话核。
  if (declared === true && !authority) {
    throw new Error("用法错误（退出码 2）：事件声明须授权托管为真（表列 requiresDelegatedAuthority = true），当前托管开关为假，不得回退用户原话核（I1.8）：事件=" + ctx.event);
  }
  // H / SMW-2：requiresDelegatedAuthority = false 且事件文本显式声明「授权托管 = 假」（表内单分支行）而开关为真 →
  // 事件声明须用户接管，退 2；false 且无显式声明的行是「不限托管」双分支行（如「…不限托管，I1.8」括注），
  // 开关为真时走托管分支核处置引用，不拒绝（cli.test.mjs RS-59 / 双分支场景是既有合法路径）。
  if (declared === false && authority && ctx.event.includes("授权托管 = 假")) {
    throw new Error("用法错误（退出码 2）：事件声明须用户接管（授权托管 = 假），当前托管开关为真，不得走该行（I1.8）：事件=" + ctx.event);
  }
  const aggregate = ctx.deliveryAggregate !== undefined ? ctx.deliveryAggregate : await readJson(join(ctx.runDir, "records", "delivery.json"));
  if (authority) {
    // I / SMW-3：进阻塞即暂停托管生效——托管已因 设施错误 / 环境阻塞 暂停时，目标态仍为 阻塞待用户 的托管行拒绝；
    // 离开阻塞的行（托管切换·开 / handoffExit 出口等）放行且按托管分支核处置引用。
    if (await pausedDelegationOf(ctx.runDir, aggregate)) {
      const target = await resolveTarget(ctx.rule, ctx.rule.from, ctx.payload, ctx.machine);
      if (target === "阻塞待用户") {
        throw new Error("用法错误（退出码 2）：托管已因 设施错误 / 环境阻塞 暂停（I1.8），活动红项待用户处理，目标态仍为 阻塞待用户 的托管行拒绝：事件=" + ctx.event + "；恢复动作 = 先处理活动红项，或走离开阻塞的出口（托管切换·开 / 用户已处理红项）");
      }
    }
    const ref = ctx.payload.delegatedHandlingRef;
    if (typeof ref !== "string" || ref.length === 0) {
      throw new Error("用法错误（退出码 2）：授权托管 = 真 的托管转移载荷必带 delegatedHandlingRef（I1.8 托管分支核）");
    }
    if (ref.includes("#")) {
      await resolveRef(ctx.runDir, ref);
      return;
    }
    assertSafeRefId("delegatedHandlingRef", ref);
    for (const candidate of ["run/gates/" + ref + ".json", "records/cases/" + ref + ".json", "records/plans/" + ref + ".json"]) {
      if (await readJson(join(ctx.runDir, candidate)) !== null) return;
    }
    const handlings = aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegatedHandlings) ? aggregate.delegatedHandlings : [];
    if (handlings.some((entry) => isPlainObject(entry) && entry.handlingId === ref)) return;
    // K / SMW-4：inline 载荷不再是任意非空对象即过——必须含 id 等价字段（decisionPointRef.id / handlingId / id）
    // 与非空处置内容（处置 / decision / ruling 任一），否则退 2 不落盘。
    const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
    if (inline !== null && inlineHandlingIdOf(inline).length > 0 && inlineHandlingContentOf(inline).length > 0) return;
    throw new Error("托管处置引用不在场（I1.8，拒绝转移）：delegatedHandlingRef=" + ref + " 未命中 run/gates、records/cases、records/plans 文件候选、Delivery.delegatedHandlings 聚合；载荷 delegatedHandling 对象须含 id 等价字段（decisionPointRef.id / handlingId / id）与非空处置内容（处置 / decision / ruling 任一，SMW-4）");
  }
  await requireQuotesInSnapshot(ctx.runDir, ctx.payload);
}

/**
 * 转移日志重放修复（SMR-4 / B，interrupt 复用 / C）：以日志重放结果为唯一事实源，定位表行前将 state 视图拉回与日志一致。
 * 重放该机当前态 ≠ 视图 → 用重放结果原子重写视图后继续；重放本身抛错（日志行非法，A）→ 设施错误（修复不了才阻塞）。
 * readFileSync 的 catch 只吞 ENOENT，其余 IO 错误原样抛设施错误（不吞真故障）。
 * 日志文件不存在（ENOENT）→ 空重放：该机视图也不存在 = （初始）流程，一致放行；视图态 ∈ 该机表行 from 值集
 * = 宿主登记的合法起点（cli.test.mjs 种视图无日志形态，A ② 同口径）放行；否则设施错误。
 * 日志存在但无该机任何行而视图存在 → 设施错误（该机从未转移过，视图无日志依据，日志 = 唯一事实源）。
 * @param {string} runDir
 * @param {MachineName} machine
 * @returns {Promise<void>}
 */
async function repairReplayView(runDir, machine) {
  // 实例映射机器（RS-119）：视图为实例图，不按单态修复/比对；权威 = 实例图 + 各实例登记快照
  if (INSTANCE_MAP_MACHINES.has(machine)) return;
  const logFile = join(runDir, "log", "transitions.jsonl");
  let logExists = true;
  try {
    logExists = readdirSync(join(runDir, "log")).includes("transitions.jsonl");
  } catch {
    logExists = false;
  }
  const replayed = await replayTransitionsFile(logFile);
  const replayedState = Object.prototype.hasOwnProperty.call(replayed, machine) ? replayed[machine] : null;
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
  const viewState = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.state === "string" && view.state.length > 0 ? view.state : null;
  if (replayedState === viewState) return;
  if (!logExists) {
    if (viewState !== null && fromStateEnum(machine).includes(viewState)) return;
    throw new Error("设施错误（退出码 2）：转移日志不存在而 state 视图态不是该机合法起点（O39，日志 = 唯一事实源）：machine=" + machine + " 视图=" + String(viewState) + "；合法起点 = 该机表行 from 值集（docs/3 §3.2）");
  }
  if (replayedState === null) {
    throw new Error("设施错误（退出码 2）：转移日志无该机任何行而 state 视图存在（O39，日志 = 唯一事实源）：machine=" + machine + " 视图=" + String(viewState) + "；恢复动作 = 删除无日志依据的 state 视图或补写日志行后重试");
  }
  const blockedFromState = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.blockedFromState === "string" ? view.blockedFromState : null;
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: replayedState, updatedAt: new Date().toISOString(), blockedFromState });
}

/**
 * interrupt 类别前置核（SMR-9 / C）：不再「不一致即拒绝死锁」，改按 SMR-4 的重放修复语义先把视图归位再继续；
 * 修复后仍不一致（重放本身抛错）才设施错误。保证日志/视图不一致时 interrupt 自环（派发中断）可以落盘归位。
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
  const design = await readJson(join(ctx.runDir, "records", "design.json"));
  const plan = /** @type {import('./types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (null));
  const nodes = design !== null && typeof design === "object" && !Array.isArray(design)
    ? effectiveNodes(/** @type {import('./types.d.ts').DetailedDesign} */ (design), plan)
    : [];
  nodeLayer(nodes, nodeId);
}

/**
 * 托管切换事件 → 开关目标态（SMW-7 / L）：「托管切换·开」→ 授权托管，「托管切换·关」→ 用户接管；
 * 其余托管切换事件文本 = 设施错误（受控写入只认两种，防事件措辞漂移静默写错开关态）。
 * transitions/delivery.json 现有 托管切换 事件行全文：
 *   「托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决」（阻塞待用户 → handoffExit / blockedFrom 两行）
 * @param {string} event
 * @returns {"授权托管" | "用户接管"}
 */
function delegationSwitchTargetOf(event) {
  if (event.includes("托管切换·开")) return "授权托管";
  if (event.includes("托管切换·关")) return "用户接管";
  throw new Error("设施错误（退出码 2）：托管切换事件文本不含「托管切换·开 / 托管切换·关」，无法解析开关目标态（SMW-7）：事件=" + event);
}

/**
 * 托管切换前置核（SMW-7 / L）：userMessageRef 必填 ∈ 快照原话且未被更早切换记录使用过（I1.11 一句原话只触发一次）；
 * 缺失或不合法退 2 不落盘（判拒前置，与 J 同口径——post 只做受控写入）。
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegationSwitchQuote(ctx) {
  if (!ctx.event.includes("托管切换")) return;
  const userMessageRef = ctx.payload.userMessageRef;
  if (typeof userMessageRef !== "string" || userMessageRef.length === 0) {
    throw new Error("用法错误（退出码 2）：托管切换载荷必带 userMessageRef（SMW-7 / I1.11，切换记录须绑定用户原话）");
  }
  const snapshotRef = ctx.payload.snapshotRef;
  if (typeof snapshotRef !== "string" || snapshotRef.length === 0) {
    throw new Error("用法错误（退出码 2）：托管切换载荷必带 snapshotRef（SMW-7 / I2.14，原话归属快照）");
  }
  const { messages } = await snapshotQuoteMessages(ctx.runDir, snapshotRef);
  if (!messages.some((m) => m.includes(userMessageRef))) {
    throw new Error("原话引用不在对话快照（I1.2，拒绝转移）：引用=" + JSON.stringify(userMessageRef) + " snapshotRef=" + snapshotRef);
  }
  const aggregate = ctx.deliveryAggregate !== undefined ? ctx.deliveryAggregate : await readJson(join(ctx.runDir, "records", "delivery.json"));
  const transitions = delegationTransitionsOf(aggregate);
  if (transitions.some((entry) => isPlainObject(entry) && entry.userMessageRef === userMessageRef)) {
    throw new Error("用法错误（退出码 2）：该句用户原话已触发过托管切换（I1.11 一句原话只触发一次）：userMessageRef=" + JSON.stringify(userMessageRef));
  }
  delegationSwitchTargetOf(ctx.event);
}

/**
 * 托管切换受控写入（SMW-7 / L）：前置核已过后追加一条 DelegationTransition 到 Delivery.delegationTransitions。
 * toState = 事件解析出的开关目标态（不是转移的 to——schema/ delivery.json DelegationTransition.toState 枚举 =
 * 授权托管 / 用户接管）；transitionId = dt-<序号>（序号 = 现有切换条数 + 1，切换幂等同值切换也留痕）。
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function writeDelegationTransition(ctx) {
  if (!ctx.event.includes("托管切换")) return;
  const userMessageRef = typeof ctx.payload.userMessageRef === "string" ? ctx.payload.userMessageRef : "";
  if (userMessageRef.length === 0) {
    throw new Error("设施错误（退出码 2）：托管切换 post 写入缺 userMessageRef（前置核漏跑，管线顺序被改坏）：事件=" + ctx.event);
  }
  const delivery = await readDeliveryAggregate(ctx.runDir);
  const transitions = Array.isArray(delivery.delegationTransitions) ? /** @type {Record<string, unknown>[]} */ (delivery.delegationTransitions) : [];
  transitions.push({
    transitionId: "dt-" + String(transitions.length + 1),
    toState: delegationSwitchTargetOf(ctx.event),
    userMessageRef,
    occurredAt: new Date().toISOString(),
  });
  delivery.delegationTransitions = transitions;
  await appendRecord(ctx.runDir, "Delivery", delivery);
}

/**
 * 托管处置引用的决策点来源（SMW-4 / K 写侧）：ref 命中来源决定 decisionPointRef.kind——
 * run/gates → gateRecord；records/cases → case；records/plans → plan；Delivery.delegatedHandlings 聚合 → handling；
 * 带 # 的路径引用按 relPath 前缀归同类；都不命中（inline 合格）→ inline。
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
 * @returns {Promise<void>}
 */
async function writeDelegatedHandling(ctx) {
  // G / SMW-1：托管开关读数单一来源（applyFlow pre 前读一次入 ctx），不再二次读聚合算开关（消除在途翻转窗口）
  if (ctx.authority !== true) return;
  const delivery = await readDeliveryAggregate(ctx.runDir);
  const entries = Array.isArray(delivery.delegatedHandlings) ? /** @type {Record<string, unknown>[]} */ (delivery.delegatedHandlings) : [];
  const ref = typeof ctx.payload.delegatedHandlingRef === "string" ? ctx.payload.delegatedHandlingRef : "";
  const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
  const point = await decisionPointRefOf(ctx.runDir, ref, delivery);
  // SMW-4 / K：entry 统一带 handlingId 与 decisionPointRef{kind,id}（inline 时 id 取载荷 id 等价字段）
  const inlineId = inline !== null ? inlineHandlingIdOf(inline) : "";
  const handlingId = point.kind === "inline" ? inlineId : ref;
  const id = point.kind === "inline" ? inlineId : point.id;
  /** @type {Record<string, unknown>} */
  const entry = { event: ctx.event, to: ctx.to ?? "", at: new Date().toISOString(), handlingId, decisionPointRef: { kind: point.kind, id } };
  if (ref.length > 0) entry.delegatedHandlingRef = ref;
  entries.push(entry);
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
    const aggregate = await readJson(join(runDir, rel));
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

/**
 * 类别检查对（docs/1 §4.8 五个类别）：每个类别只登记它独有的核，共享管线 applyFlow 只写一份。
 * pre = 落盘之前必须成立的核；post = applyTransition 之后的产物写与派生核。值 = 承载该核的函数。
 * 门禁证据核验 recordEvidence 只在 applyTransition 内跑一次（gated 的前置核只核「表要门禁记录 ∧ 载荷带 gateRecordId」）；
 * 目标态为 阻塞待用户 的托管行是 delegated 类的一个条件（授权托管 = 真 → 托管处置引用在场；= 假 → requireQuotesInSnapshot），不是第六个内核。
 * @type {Readonly<Record<import('../types/outline-fill.d.ts').TransitionFamily, { pre: ReadonlyArray<FamilyCheck>, post: ReadonlyArray<FamilyCheck> }>>}
 */
export const FAMILY_CHECKS = Object.freeze({
  gated: Object.freeze({ pre: Object.freeze([checkGatedGateRecord]), post: Object.freeze([]) }),
  user: Object.freeze({ pre: Object.freeze([checkUserQuoteRefs]), post: Object.freeze([]) }),
  delegated: Object.freeze({ pre: Object.freeze([checkDelegatedBranch, checkDelegationSwitchQuote]), post: Object.freeze([writeDelegatedHandling, writeDelegationTransition]) }),
  // J / SMW-5：artifact 节点归属核前置（判拒不落盘，核不过退 2 且日志 / 视图无痕迹）；post 是写产物的类别保持 post
  artifact: Object.freeze({ pre: Object.freeze([checkArtifactNodeMembership]), post: Object.freeze([]) }),
  interrupt: Object.freeze({ pre: Object.freeze([checkReplayConsistent]), post: Object.freeze([writeInterruptHandling]) }),
});

/**
 * 转移流程共享管线（所有类别同一入口；类别 = 命中表行的 family 列，不按事件文本判定）：
 * 前置核（先按事件名查表核门禁记录需求：需门禁记录 ∧ 载荷缺 gateRecordId → 2 不落盘，不限当前态；再定位表行，
 * 表外 → 1（SMR-2/B：视图缺失且无登记快照 → 设施错误退 2）；本类别 FAMILY_CHECKS.pre，不成立 → 2）→ applyTransition（含 recordEvidence，一次）
 * → 本类别 FAMILY_CHECKS.post → checkRoundVerdict（gated / artifact 类：最新轮 ∧ 判据全符合 = 符合，无轮 = null）
 * → renderStatus。全部核在落盘之前。
 * 返回值：from / to / logSeq 来自 applyTransition；family = 命中表行的 family 列（docs/1 §4.8 唯一来源，调用方不得二次读表）；
 * roundVerdict = checkRoundVerdict 的派生值（派生不落盘，随回执透出；gated / artifact 类以外 = null）。
 * @param {MachineName} machine
 * @param {string} event
 * @param {Record<string, unknown>} payload 含 runDir（执行目录绝对路径）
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
  // SMR-4 / B：定位表行前先以转移日志重放为权威修复 state 视图（不一致 → 重写；日志非法 → 设施错误）
  await repairReplayView(runDir, machine);
  // SMW-1 / G：托管开关读数单一来源——pre 前读一次聚合进 ctx（含开关数据），后续 checkDelegatedBranch /
  // writeDelegatedHandling / checkDelegationSwitchQuote 消费 ctx.authority，不再各自二次读（消除在途翻转窗口）
  const deliveryAggregate = await readJson(join(runDir, "records", "delivery.json"));
  const aggregate = deliveryAggregate !== null && isPlainObject(deliveryAggregate) ? deliveryAggregate : null;
  const authority = authorityOf(aggregate);
  const rules = tableOf(machine);
  // 落盘管线必带 runDir（上方已验）：currentState null 时走（初始）行 + 登记快照回退（SMR-2/B），不再全表通配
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
