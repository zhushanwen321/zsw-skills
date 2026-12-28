import crypto from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeRefId, atomicWriteJson, hashEnvelope, readEnvelopeJson, readJson, verifyEnvelope } from "./store.mjs";
import { renderStatus, writeView } from "./views.mjs";
import { appendRecord, appendTransitionLogLineLocked, prevalidateRecord, readRecords, resolveRef, withTransitionLock } from "./records.mjs";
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
 * blockedFromState 来源参数合法值域（SMR-6 / A）：∈ 该机表行 from 值集合 ∩ 非阻塞 ∩ 非（初始）
 * 终态（已交付 / 已放弃）不在任何表行 from 值集合里，天然被排除（docs/1 §3.1：
 * blockedFromState 是 DeliveryState 除 阻塞待用户 / 已交付 / 已放弃 的子集，从表行核对）。
 * validateBlockedSource 的枚举核与 repairReplayView 取视图值 / 登记快照值时的同源校验（R7F-2）共用。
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
 * @param {string} fieldName 载荷字段名（报错定位用）
 * @returns {void}
 */
function validateBlockedSource(machine, value, fieldName) {
  const allowed = legalBlockedSources(machine);
  if (allowed.includes(value)) return;
  throw new Error("用法错误（退出码 2）：" + fieldName + "=" + JSON.stringify(value) + " 不是合法来源状态；合法值域（该机表行 from 值 ∩ 非终态非阻塞，docs/1 §3.1）=" + allowed.join(" / "));
}

/**
 * 非抛出形态的来源态校验（R7F-2）：合法 → 原值；非字符串 / 空串 / 非法态名（含 阻塞待用户 毒值）→ null，
 * 调用方据此回退或判无值，不把毒值写回视图。
 * @param {MachineName} machine
 * @param {unknown} value
 * @returns {string | null}
 */
function legalBlockedSourceOrNull(machine, value) {
  return typeof value === "string" && legalBlockedSources(machine).includes(value) ? value : null;
}

/**
 * state/delivery.json 视图的 blockedFromState（R5-2）：视图是阻塞来源态的唯一持久化权威（SMR-6 / F），
 * blockedFrom / handoffExit 解析、R4-4 / R5-1 阶段集核一律读本值；只在视图 state = 阻塞待用户 时返回
 *（R6-4：非阻塞态视图上的该字段是出阻塞前的陈旧残留，回空串防陈旧值被当权威），无值（视图缺失 / 不在阻塞）返回空串。
 * @param {string} runDir
 * @returns {Promise<string>}
 */
async function viewBlockedFromStateOf(runDir) {
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", "delivery.json")));
  return view !== null && typeof view === "object" && !Array.isArray(view) && view.state === "阻塞待用户" && typeof view.blockedFromState === "string" && view.blockedFromState.length > 0 ? view.blockedFromState : "";
}

/**
 * 阻塞来源态求值（R5-2，resolveTarget 专用）：落盘管线（payload.runDir 在场）下 state/delivery.json
 * 视图值在场时载荷 blockedFromState 必须与其全等（不等退 2）——载荷伪造来源态可跨期引用另期门禁 /
 * 让 handoffExit 直达任期目标，跳过中途用户决策点（4.1 表内转移拓扑被载荷参数击穿）；视图值缺失
 * （dry-run 无 runDir / 视图不在场）才回退载荷值（枚举核由调用方跑）。返回值 = 可用的来源态。
 * @param {Record<string, unknown>} payload
 * @param {MachineName} [machine]
 * @returns {Promise<string>}
 */
async function blockedFromStateForTarget(payload, machine) {
  const payloadState = requirePayloadState(payload, "blockedFromState");
  if (machine === undefined || typeof payload.runDir !== "string" || payload.runDir.length === 0) return payloadState;
  // 全等比对已由 resolveTarget 开头的总则核统一执行（覆盖具体目标行），此处直接钳制为视图值
  const viewState = await viewBlockedFromStateOf(payload.runDir);
  return viewState.length > 0 ? viewState : payloadState;
}

/**
 * 登记快照读数（SMR-2 / B 的视图缺失窗口）：按机器定位聚合记录文件并严格信封读，缺失 / 非法态名由调用方判。
 * 为何存在：DR-9 / PG-41 窗口——init 只写聚合记录不写视图，视图由首个转移写入；走查样本
 * 给子机只落聚合登记快照（cli judgeStage19 同款口径：聚合 state 只作缺视图回退）。
 * 单值来源不明的机（requirement-item / impl-record 多实例、assertion-change）不回退。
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
  // R2-INJ-3：管线读记录一律严格信封读（宽容读只作 status 诊断，docs/3 §3.3）——缺 / 坏 hash = 设施错误拒读
  return /** @type {Record<string, unknown> | null} */ (await readEnvelopeJson(join(runDir, file)));
}

/**
 * 登记快照回退（SMR-2 / B 的视图缺失窗口）：state 视图缺失时读聚合记录的登记 state（读数见 registeredRecordOf）。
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
 * 落盘管线（runDir 在场）的视图缺失定位（SMR-2 / B + R2-SMR-5）：currentState === null 时不再全表通配——
 * ① 登记快照先行（readRegisteredState，DR-9 / PG-41 窗口 + cli judgeStage19 同款口径）：登记态存在且不是该机
 * （初始）行起点时只按登记态收窄，（初始）行不参与，防任何登记态经（初始）行回跳初态并把日志源态写成（初始）；
 * ② 登记态 = （初始）行起点（CLI init 把聚合登记为初态，如 delivery state=需求）= 未起步形态：首步仍走
 * （初始）行；（初始）行不命中再按该登记态收窄；③ 登记快照缺失才单独走（初始）行；④ 皆不中 → rule = null
 * （调用方抛缺视图设施错误）。runDir 缺席 = 纯查表 dry-run 预览（既有调用方依赖通配收窄），不走本函数。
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
  // R5-2 总则：阻塞待用户 态下载荷 blockedFromState 键在场时必须与视图全等（不等退 2；键不在场不核——
  // 出阻塞行的分支定位必带键，self 行不带）；覆盖具体目标行（P2b：user 行 to=开发 / 缺陷攻击 / 验收 的
  // 分支定位吃伪值，不经 blockedFrom / handoffExit 分支的求值钳制）。dry-run（无 runDir / 无 machine）
  // 回退枚举核旧口径。
  if (currentState === "阻塞待用户" && typeof payload.blockedFromState === "string" && machine !== undefined && typeof payload.runDir === "string" && payload.runDir.length > 0) {
    const viewState = await viewBlockedFromStateOf(payload.runDir);
    if (viewState.length > 0 && payload.blockedFromState !== viewState) {
      throw new Error("用法错误（退出码 2）：blockedFromState 与 state/delivery.json 视图不一致（R5-2：阻塞来源态以视图为唯一权威，载荷值只作比对不作来源；伪造来源态可跨期引用门禁 / 直达任期目标，跳过中途用户决策点）：载荷=" + JSON.stringify(payload.blockedFromState) + " 视图=" + JSON.stringify(viewState) + "；恢复动作 = 载荷 blockedFromState 改为视图值后重试");
    }
  }
  if (to === "self") return currentState;
  if (to === "blockedFrom") {
    // R5-2：来源态按视图求值（载荷只作比对，见 blockedFromStateForTarget）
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
    // R5-2：出口分流同源按视图求值——伪造来源态可把需求期阻塞直达 开发 / 验收（agentJudgment 分流也被伪值操纵）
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
  /** @type {Record<string, string>} */
  const blockedFrom = {};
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
    applyReplayEntry(/** @type {Record<string, unknown>} */ (parsed), where, ordinal, lastTo, state, blockedFrom);
  }
  return /** @type {Record<MachineName, string>} */ (state);
}

/**
 * 逐行核断链（O39）统一恢复动作文案（R2-SMR-1）：检出不得等于永久锁死，
 * 错误文案必须指向受控恢复路径（repairReplayView 的受控重铸 / repair 流程）。
 * @returns {string}
 */
function o39LineRecoveryNote() {
  return "；恢复动作 = 重新发起同一转移（转移管线经 repairReplayView 受控修复后自动恢复；受控修复只认「重复 seq 且两行 from 相同」的并发遗留形态，按行序号重铸 seq 并重封哈希信封）；仍失败时人工核对 log/transitions.jsonl 并经 repair 流程处理，其余形态禁止手改哈希记录";
}

/**
 * 单行重放核（replayTransitions / replayTransitionsFile 共享行核；检查与文案两处完全一致）。
 * @param {Record<string, unknown>} entry 已信封验证的日志行
 * @param {string} where 行定位文案
 * @param {number} ordinal 该行序号（1 基）
 * @param {Record<string, string>} lastTo 同机末态（实例映射机不写入）
 * @param {Record<string, string>} state 单态推导结果（实例映射机不写入）
 * @param {Record<string, string>} blockedFrom 每机最后一条 to=阻塞待用户 ∧ from≠阻塞待用户 行的 from（R6-4：repairReplayView 以日志派生视图 blockedFromState 的依据；关 自环行不算，配合 R6-1；实例映射机不写入）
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
  // 集成裁决（RS-119）：在档真实日志存在实例型机器（case/impl-record 按实例交错）与解析后来源态行
  // （handoffExit/修订回环记录 resolved from 而非 rule.from），同机串链核会把 241 处合法形态误判断裂——
  // 降为逐行 from 合法性核（首条同款起点集合），伪账拦截由 seq 连续性 + from/to 合法性 + 信封 + 重放末态比对承担。
  const fromLegal = from === null || from === "（初始）" || fromStateEnum(/** @type {MachineName} */ (machine)).includes(from) || machineInitialTargets(/** @type {MachineName} */ (machine)).includes(from);
  if (!fromLegal) {
    throw new Error("设施错误（退出码 2）：转移日志 entry.from 不在该机合法起点/来源集合（O39）：" + where + " machine=" + machine + " from=" + JSON.stringify(from) + o39LineRecoveryNote());
  }
  // 实例映射机器不进单态推导（重放末态会覆盖实例图，RS-119）
  if (!INSTANCE_MAP_MACHINES.has(/** @type {MachineName} */ (machine))) {
    lastTo[machine] = to;
    state[machine] = to;
    // R6-4：非自环进阻塞行刷新派生值（取最后一条；出阻塞后该值仅作中间记录，repair 只在重放末态 = 阻塞待用户 时取用）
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

/**
 * 文件级增量重放（RS-119 性能约束）：转移日志追加式，逐次转移 / status 都全量重验 594+ 行是纯重复成本——
 * 以「已验证前缀字节数 + 前缀 sha256」作比对基准，前缀逐字节一致（哈希等价）时只验新增行，链状态从 memo 续；
 * 任何前缀改动（手改 / 截断）都会哈希失配 → 全量重验。返回末态与每机派生 blockedFromState（R6-4）。
 * @param {string} logFile log/transitions.jsonl 绝对路径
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
  // R2-SMR-3：memo 基准只落在换行边界——无换行尾行计入本次返回值但不得入前缀比对基准，
  // 否则同进程第二次重放把同一行再计一次序（尾行补上换行后同理）；快照跟随每个换行边界推进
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
      break; // 无换行尾段：已验证并计入返回值，但不入 memo 基准（下轮从最后一个换行边界起重验该行）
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
 * 文件级重放（对外语义不变，返回末态）：repairReplayView 取派生 blockedFromState 走 Detailed 版（R6-4）。
 * @param {string} logFile log/transitions.jsonl 绝对路径
 * @returns {Promise<Record<MachineName, string>>}
 */
export async function replayTransitionsFile(logFile) {
  return (await replayTransitionsFileDetailed(logFile)).state;
}

/**
 * 不可见字符判定（R8F-1 / R7F-1 三通道空判的单数据源）：Unicode White_Space ∪ Cf 格式字符 ∪ Cc 控制字符 ∪ Mn / Me 组合符
 * ∪ 渲染为空的填充 / 空白符号（谚文填充 U+115F / U+1160 / U+3164 / U+FFA0、盲文空白 U+2800、空心音符头 U+1D159）。
 * 为何不用 String.prototype.trim：trim 只去 ECMAScript WhiteSpace / LineTerminator，U+200B 零宽空格、U+2060、U+00AD、U+0085、
 * U+001B、U+2800、U+3164 等零内容字符 trim 后长度仍为 1（R8A-1 实测 18 字符）；正则 \p{White_Space} 同样不含 U+200B（它是 Cf），
 * 故按属性类并集逐码点判。只用属性类 + 显式填充符号，不手抄区间表（属性类即引擎自带的区间表）。
 * @type {RegExp}
 */
const INVISIBLE_CHAR = /[\p{White_Space}\p{Cf}\p{Cc}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u2800\u{1D159}]/u;

/**
 * 引用文本是否含至少一个可见字符（R8F-1）：requireQuotesInSnapshot（user 行 userQuoteRefs）/ checkDelegationSwitchQuote
 * （托管切换 userMessageRef）/ checkRecordedHandlings（record 与 interrupt 两通道的 userMessageRef）三处空判共用本谓词——
 * 不含可见字符的串是含同字符的快照消息的子串，子串匹配恒放行；I1.11 一句一次按全等比对，每个不同不可见字符各算一句
 * 可无限供给。匹配仍用原值（本谓词只作空判，不改匹配语义）。
 * @param {string} text
 * @returns {boolean}
 */
function hasVisibleChar(text) {
  for (const ch of text) {
    if (!INVISIBLE_CHAR.test(ch)) return true;
  }
  return false;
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
    // R7F-1（R7A-1）/ R8F-1：不含可见字符的引用是含同字符的快照消息的子串，子串匹配恒放行——先按「含至少一个可见字符」
    // 判退 2（hasVisibleChar，三通道单数据源）；匹配仍用原值（空判不改匹配语义）
    if (!hasVisibleChar(text)) {
      throw new Error("原话引用不在对话快照（I1.2，拒绝转移；不含可见字符的引用不作原话，不以子串匹配放行）：引用=" + JSON.stringify(text) + " snapshotRef=" + snapshotRef + "；恢复动作 = 改用快照中的真实用户原话");
    }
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
 * 事件声明排除的红项类别（R2-SMR-7）：表行带 forbidRedCategory 结构列时以列为准（生成器按负向语义
 * 「同轮无 X 红项」→ 列值 X 固化，R5-5）；列缺席时回退改读命中表行的规范事件并去空白后比对——
 * 不再读宿主原始 ctx.event（原始文本可含空白变体，正则捕获带空格后 actualCategories.includes 恒假，
 * 排除核静默失效，R5-5 探针形态）；规范事件是表行自身声明，与列派生同源。两者皆无 = null。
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
  // R2-SMR-7：「红项类别 = X ∧ 同轮无 Y 红项」行补全另一半核——记录含声明排除的 Y 类别 = 混合类别判红，
  // 不得走该行（应走含 Y 类别的对应行，如 设计类 → 回 详细设计），防 Y 类红项从 redItemRefs 静默丢失
  const forbiddenCategory = await forbiddenRedCategoryOf(machine, event);
  if (forbiddenCategory !== null && actualCategories.includes(forbiddenCategory)) {
    throw new Error("门禁记录含事件声明排除的红项类别（退出码 2，混合类别判红不得走该行）：事件=" + event + " 声明类别=" + (requiredCategory ?? "（无）") + " 排除类别=" + forbiddenCategory + "，实际类别集合=[" + actualCategories.join(", ") + "]（gateRecordId=" + gateRecordId + "）；恢复动作 = 按记录完整类别集合改走对应行（排除类别的红项随该行处置，如 设计类 → 回 详细设计）");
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
  // R2-SMR-1：唯一写者锁覆盖「读视图 → 日志追加 → 视图写回」全程（MPI-7）——真实双进程与同进程在途并发
  // 在此串行化；后进者按锁内新读数定位表行，不再产生重复 seq / 断链日志。门禁证据核是只读，放锁外。
  const outcome = await withTransitionLock(runDir, async () => {
    // runDir 注入载荷（SMR-2 / B）：transition 内部按落盘管线口径定位当前态（视图缺失 → 登记快照回退 + （初始）行）；
    // 落日志前 rest 已删除 runDir，不进日志行。
    const moved = await transition(machine, event, { ...payload, runDir });
    const rest = { ...payload };
    delete rest.runDir;
    delete rest.currentState;
    // R2-SMR-9：证据派生键一律由门禁记录派生值落日志，不从载荷透写——通过记录无红项不落空数组占位，
    // 伪红项引用 / 伪门禁 id 不进事实源（白名单仍含这些键：派生写入路径需要它们）
    delete rest.gateRecordId;
    delete rest.gateRecordIds;
    delete rest.redItemRefs;
    delete rest.gateTrigger;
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
    const receipt = await appendTransitionLogLineLocked(runDir, row);
    // SMR-6 / F：blockedFromState 视图持久化语义唯一来源 = 转移本身——进 阻塞待用户 记来源态（moved.from），离开阻塞即清除；
    // payload.blockedFromState 只作 blockedFrom / handoffExit / 分支求值输入（resolveTarget），不再透写视图。
    // R6-1：阻塞态自环（from = to = 阻塞待用户，如 托管切换·关）保留既有视图值——把 阻塞待用户 本身写进
    // blockedFromState 是毒值（R5-2 以视图值为唯一权威后，毒值让出阻塞行全部退 2，只剩 用户已放弃）。
    // 既有视图值在锁内读：唯一写者锁保证无并发窗口——并发方的视图写回只有本处与 repairReplayViewLocked，
    // 后者同在该锁内（R7F-3），锁外没有第二个写者。
    const previousView = /** @type {{ blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
    // R8F-2（R8B-1）：只保留合法来源态——毒值（阻塞待用户 / 非法态名）经 R6-1 原样回写会把权威损坏传播到下一轮；
    // 经 applyFlow 的转移已由 repairReplayView 保证视图合法，此处兜直调 applyTransition 的调用方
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
    // R2-INJ-3：records/ 引用在场核走严格信封读（损坏 / 缺 hash = 设施错误而非悬空）；snapshot/ 非记录类型，保持 readJson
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
  // R2-INJ-3：聚合是管线决策与受控写的基准，严格信封读（缺 / 坏 hash = 设施错误拒读）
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
 * 不读聚合 state）；暂停核数据源 = delivery 聚合 gateRecords（宿主镜像，queries.pausedDelegation 原口径）。
 * 与下方 activeRedItemsOf（run/gates 门禁文件读数）是两个数据源，为何保留两套：镜像先行、文件未落盘的窗口
 * 不得拦离开阻塞的托管行（fix-w1b 固化的放行形态）；离开阻塞侧的设施错误 / 环境阻塞拦截由 R4-3 类别前置核
 * （run/gates 门禁文件读数）承担——文件是绑定与类别核的权威（B10 反向盲区由文件侧堵住）。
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
 * 当轮门禁判定（R2-SMW-5，与 recordEvidence / R2-SMW-6 活动红项同一读数）：readRecords 顺序 = 追加序，
 * 同 stage 末条 = 当轮；旧一轮门禁不得充当托管处置依据（I1.7 同源语义）。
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



/**
 * 交付状态 → 门禁阶段词集（R4-4 来源态阶段集核）：门禁记录 stage 词 = schema GateStage 枚举（状态词：
 * 需求 / 详细设计 / 执行计划 / 停等 / 开发 / 缺陷攻击 / 验收，cli GATE_STAGE_SUPPORT 的值域）；设计期六态
 * 共用设计环阶段词（同一环内互为处置依据），开发期按态收窄（开发只认本阶段——B6：验收期门禁不构成
 * 开发期阻塞的处置依据）。与 cli 表漂移由本测试的阶段集断言钉住。
 * @type {Record<string, string[]>}
 */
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
 * 门禁阶段是否属于某交付状态所在期（R4-4）；状态无阶段集登记（非法来源态等）= 不构成依据，返回 false 交由
 * resolveTarget 的 blockedFromSource 枚举核出更准确的错。
 * @param {string} state
 * @param {string} stage
 * @returns {boolean}
 */
function stateStageCovers(state, stage) {
  const set = STATE_STAGE_SETS[state];
  return set !== undefined && set.includes(stage);
}

/**
 * 按 id 找门禁记录（gateId 主键，id 别名兼容，recordEvidence 同口径）。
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
 * 红项待处理全集（R5-3 拆出共用）：run/gates 门禁文件追加序每阶段取最新一条判红 / 设施错误门禁的
 * redItems（id → 类别）；activeRedItemsOf 与非阻塞态行的红项 id 禁令（R5-3 binding 收紧）共用同一读数。
 * @param {unknown[]} gates
 * @returns {Map<string, string>} 红项 id → 类别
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
 * 活动红项读数（R4-2① / R4-3② 单一函数）：门禁源只读 run/gates 门禁文件，活动红项集与绑定核 /
 * 类别前置核共用同一读数与扣除规则；红项待处理全集见 redItemUniverseOf。已处理 =
 * Delivery.handlings[].redItemId（用户处理记录）∪ Delivery.delegatedHandlings 中出阻塞行写的条目
 * （R5-3 收紧：条目 from = 阻塞待用户 ∧ to ≠ 阻塞待用户——进阻塞行 / 非阻塞态行写的条目是决策点留痕
 * 或非处置写入，不算已处理；无 from 的历史条目（R5-3 前落盘形态）回退 to ≠ 阻塞待用户 旧口径，
 * 宿主可写的聚合写通道（record）已被 R4-5 等值检查锁死，无法靠缺 from 重开洗白通道；
 * handlingId ∉ 全集或缺决策点引用的条目不吸收，防任意 id 直写已处理语义，R4-5 同源收紧）。
 * @param {unknown[]} gates
 * @param {Record<string, unknown> | null} aggregate
 * @returns {Map<string, string>} 活动红项 id → 类别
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
 * 事件文本是否只声明「授权托管 = 假」单分支（R3-2 / R2-SMW-2 结构化判据，按表行事件文本的分支声明形态）：
 * 文本含 假 声明（授权托管 = 假 / 授权托管为假）且无双分支声明——双分支行在同一事件文本里把 假 限定在
 * 「类别 ∈ 需用户授权 / 需用户裁决 时要求」并另声明「设施错误 / 环境阻塞 不限」的托管分支；无双分支声明
 * = 整行只覆盖开关假场景，开关真时走它会在事实源日志写出与开关状态矛盾的事件文本。
 * 入参必须是表行规范事件 ctx.rule.event（R4-1：normalizeEvent 容忍空白 / 换行变体，宿主原始文本
 * 与表行可不同，判据以表行声明为准，才不会被变体整体绕过）。
 * @param {string} event
 * @returns {boolean}
 */
function declaresSingleFakeAuthorityBranch(event) {
  if (!/授权托管 = 假|授权托管为假/.test(event)) return false;
  return !/设施错误 \/ 环境阻塞 不限/.test(event);
}

/**
 * 引用所在门禁的阶段 ∈ 阻塞来源态所在期阶段集（R4-4 / R5-1 共用核）：裸 gateId 形态与 # 形态统一执行，
 * 另期当轮判红门禁不构成处置依据（B6 形态两种引用形态同拦）；阻塞来源态由调用方传视图值
 * （R5-2：载荷值只作比对不作来源），来源态未知（非阻塞上下文，如进阻塞行的决策点留痕）时跳过。
 * @param {Record<string, unknown>} gate
 * @param {string} blockedFromState 视图读数（viewBlockedFromStateOf）
 * @param {string} ref 报错定位用引用原串
 * @returns {void}
 */
function gateStageCovers(gate, blockedFromState, ref) {
  if (blockedFromState.length === 0) return;
  const stage = typeof gate.stage === "string" ? gate.stage : "";
  if (stateStageCovers(blockedFromState, stage)) return;
  throw new Error("用法错误（退出码 2）：托管处置引用指向的门禁阶段不在阻塞来源态所在期的阶段集（R4-4 / R5-1：与阻塞无关阶段的判红不构成处置依据）：ref=" + ref + " stage=" + JSON.stringify(stage) + " blockedFromState=" + JSON.stringify(blockedFromState) + " 该期阶段集=" + (STATE_STAGE_SETS[blockedFromState] ?? []).join(" / "));
}

/**
 * # 引用绑定核（R2-SMW-5 / R3-4 / R5-1 收紧）：只接受 run/gates/<gateId>.json#redItems[<序号>]…（当轮门禁记录内
 * 具体红项），无关信封文件 / 字段 / 不带序号的红项数组收紧为退 2；且解析到的 redItemId 必须是未处理活动
 * 红项（已处理红项不得再充当处置依据，否则活动红项未处置即可离开阻塞，R3-4）；所在门禁阶段 ∈ 阻塞来源态
 * 所在期阶段集（R5-1：与裸 gateId 分支共用 gateStageCovers，另期当轮判红不构成处置依据）。
 * 字段路径悬空由 resolveRef 拒绝。
 * @param {FamilyCheckContext} ctx
 * @param {string} ref
 * @param {unknown[]} gates run/gates 门禁文件读数（调用方与活动集共用同一份，R4-3② 同一读数）
 * @param {Map<string, string>} active 活动红项 id → 类别（activeRedItemsOf 同一读数）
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
  // R5-1：阶段集核与裸 gateId 分支共用同一核（R4-4 语义对 # 形态补齐）；来源态读视图值（R5-2）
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
 * 裸引用绑定核（R2-SMW-5 / R3-4 / R4-4 / R5-1 / R5-2 收紧）：可接受 = ① 当轮门禁记录文件本身（离开阻塞的行
 * 另要求 result ∈ {判红, 设施错误} 且 redItems 非空（R3-4）∧ 门禁阶段 ∈ 来源态所在期阶段集（共用核
 * gateStageCovers，来源态读视图值）∧ redItems ∩ 活动红项 ≠ ∅（R4-4，一张顶 N 条的残余由 fix-r3 断言固化，
 * 两道核堵住跨阶段与已处理门禁形态））；② 离开阻塞的行：当轮未处理活动红项的 redItemId；进阻塞行保持
 * 当轮门禁 redItems 内声明的 redItemId（作为决策点引用来源的 R2 原语义）；③ 已落盘托管处置 id
 * （Delivery.delegatedHandlings.handlingId；离开阻塞的行不复用进阻塞行写的决策点留痕条目，R4-2③）。
 * 其余（任意 case / plan 文件等）返回 false，由调用方走 inline 核或拒绝。
 * @param {FamilyCheckContext} ctx
 * @param {string} ref
 * @param {Record<string, unknown> | null} aggregate
 * @param {unknown[]} gates run/gates 门禁文件读数（与活动集同一份，R4-3② 同一读数）
 * @param {Map<string, string>} active 活动红项 id → 类别（activeRedItemsOf 同一读数）
 * @param {boolean} leavingBlocking 该行是否离开阻塞待用户（from = 阻塞待用户 ∧ 目标 ≠ 阻塞待用户，R3-4 / R4-2 收紧作用域）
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
      // R4-4 ① 阶段集核抽成共用核 gateStageCovers（R5-1：# 形态同核）；来源态改读视图值（R5-2：
      // 载荷 blockedFromState 只作比对，不再作阶段集核的来源）；② redItems ∩ 活动红项 ≠ ∅
      //（全部已处理 / 已被更新轮次取代的门禁不构成处置依据）。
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
    // 离开阻塞的行（R3-4）：引用必须落到未处理活动红项；已处理红项由此不命中，落到下方 ③
    if (active.has(ref)) return true;
  } else {
    // 进阻塞的行（R2-SMW-5 原语义）：当轮门禁 redItems 内声明的 redItemId 即可（作为决策点引用来源）
    const redItemHit = gates.some((g) => {
      const record = /** @type {{ redItems?: unknown }} */ (g);
      if (!Array.isArray(record.redItems)) return false;
      if (!isCurrentRoundGate(gates, /** @type {Record<string, unknown>} */ (g))) return false;
      return record.redItems.some((item) => isPlainObject(item) && /** @type {{ redItemId?: unknown }} */ (item).redItemId === ref);
    });
    if (redItemHit) return true;
  }
  const handlings = aggregate !== null && isPlainObject(aggregate) && Array.isArray(aggregate.delegatedHandlings) ? aggregate.delegatedHandlings : [];
  // R4-2③：离开阻塞的行复用已落盘 handlingId 时，进阻塞行写的决策点留痕条目（to = 阻塞待用户）不算已落盘
  // 处置——活动集侧复用已由调用方前置检查拦截，此处兜住非活动形态的留痕 id
  return handlings.some((entry) => isPlainObject(entry) && entry.handlingId === ref && (!leavingBlocking || entry.to !== "阻塞待用户"));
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
  // R2-SMW-2：裁决只按表列结构化语义，事件文本启发式（includes("授权托管 = 假")）删除——
  // 列 = true：须授权托管为真（开关假 → 退 2，不回退原话核）；列 = false / 缺省：行不限托管或按开关分流，
  // 开关真 → 托管分支（核托管处置引用），开关假 → 非托管分支（核用户原话）。行内双分支事件（同事件含
  // 托管 / 非托管 两分支条件，如 6 条「…类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假…」行）
  // 开关真时按托管分支放行（设施错误 / 环境阻塞托管下也进阻塞，I1.8），不再整行误拒。
  if (declared === true && !authority) {
    throw new Error("用法错误（退出码 2）：事件声明须授权托管为真（表列 requiresDelegatedAuthority = true），当前托管开关为假，不得回退用户原话核（I1.8）：事件=" + ctx.event);
  }
  // R3-2 / R4-1：事件文本只声明「授权托管 = 假」单分支的行只覆盖开关假场景——开关真时走它
  // 会在事实源日志写出与开关状态矛盾的事件文本，退 2 指明改走双分支行；双分支行不受影响（上方按列分流）。
  // 判据读表行规范事件 ctx.rule.event（matchRule 已按 normalizeEvent 容忍空白 / 换行变体定位到命中行），
  // 不读宿主原始 ctx.event——原始文本与表行可相差空白，判据必须以表行声明为准（R4-1）。
  if (authority && declaresSingleFakeAuthorityBranch(ctx.rule.event)) {
    const switchOffRows = (await legalEvents(ctx.machine, ctx.rule.from)).filter((eventText) => eventText.includes("托管切换·关"));
    throw new Error("用法错误（退出码 2）：事件文本只声明「授权托管 = 假」单分支（无双分支结构），该行只覆盖开关假场景，托管开关为真时不得走（R2-SMW-2 / R3-2 / R4-1 表行判据）：事件=" + ctx.rule.event + "；恢复动作 = 待裁决红项改走「红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）」双分支行的托管分支（登记托管处置），或先经当前态在场的 托管切换·关 行切回用户接管再走非托管行（当前态=" + ctx.rule.from + " 在场切换行：" + (switchOffRows.length > 0 ? switchOffRows.join(" / ") : "无——先走用户处理路径") + "）");
  }
  const aggregate = ctx.deliveryAggregate !== undefined ? ctx.deliveryAggregate : /** @type {Record<string, unknown> | null} */ (await readEnvelopeJson(join(ctx.runDir, "records", "delivery.json")));
  if (authority) {
    // R3-3 / R4-1：托管切换·关 = 决策权交还用户（I1.11 / D87 可反复切换）——判定读表行规范事件（R4-1：
    // 宿主原始事件文本不可作判据）；自环留阻塞不是托管行继续处置，暂停检查与托管处置引用核都不适用
    // （那是托管替用户决策的核）；切换自身合法性由 checkDelegationSwitchQuote 原话核把关，post 只追加
    // 托管切换记录（writeDelegatedHandling 同步跳过 关）。
    if (ctx.rule.event.includes("托管切换·关")) return;
    const target = await resolveTarget(ctx.rule, ctx.rule.from, ctx.payload, ctx.machine);
    // I / SMW-3：进阻塞即暂停托管生效——托管已因 设施错误 / 环境阻塞 暂停时，目标态仍为 阻塞待用户 的托管行拒绝
    // （数据源 = 聚合 gateRecords 镜像，pausedDelegationOf 注释）；离开阻塞的行（托管切换·开 / handoffExit 出口等）
    // 放行，设施错误 / 环境阻塞活动红项由下方 R4-3 类别前置核拦（run/gates 门禁文件读数）。
    if (await pausedDelegationOf(ctx.runDir, aggregate)) {
      if (target === "阻塞待用户") {
        throw new Error("用法错误（退出码 2）：托管已因 设施错误 / 环境阻塞 暂停（I1.8），活动红项待用户处理，目标态仍为 阻塞待用户 的托管行拒绝：事件=" + ctx.rule.event + "；恢复动作 = 先处理活动红项，或走离开阻塞的出口（托管切换·开 / 用户已处理红项）");
      }
    }
    // R4-3②：活动红项单一读数（run/gates 门禁文件 + 同一扣除规则）——绑定核 / 类别前置核共用同一读数。
    const gates = await readRecords(ctx.runDir, "GateRecord");
    const active = activeRedItemsOf(gates, aggregate);
    // R3-4 / R4-2：离开阻塞的行 = from 阻塞待用户 ∧ 目标 ≠ 阻塞待用户（收敛上限等非阻塞态自环行不改作用域）。
    const leavingBlocking = ctx.rule.from === "阻塞待用户" && target !== "阻塞待用户";
    if (leavingBlocking) {
      // R4-3①：活动红项类别前置核（设施错误 / 环境阻塞不是托管可代决的决策点，I1.8 暂停语义机器化）——
      // 类别混合即整行退 2；集为空不拦（镜像先行、文件未落盘窗口，fix-w1b 固化），绑定核自身仍要求引用
      // 落到真实红项 / 已落盘处置。
      for (const [redItemId, category] of active) {
        if (category !== "需用户授权" && category !== "需用户裁决") {
          throw new Error("用法错误（退出码 2）：离开阻塞的托管行要求活动红项全部 ∈ 需用户授权 / 需用户裁决（R4-3 / I1.8，设施错误 / 环境阻塞 待用户修复后重跑原门禁，不得由托管处置）：活动红项 " + redItemId + " 类别=" + JSON.stringify(category) + "；恢复动作 = 活动红项改走 用户已处理红项 行（用户处理记录），事件=" + ctx.rule.event);
        }
      }
      // R4-2：进阻塞行写的决策点引用条目（to = 阻塞待用户）只是留痕不是处置——其 id 已在进阻塞当刻消费过，
      // 再充当出阻塞处置引用 = 活动红项零真实处置离开阻塞（B1 两步绕过），退 2。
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
    // R5-3：既不进也不出阻塞的托管行（非阻塞态自环 / 中间态行）不得以红项 id 作托管处置 handlingId——
    // 该形态条目曾被无条件吸收（P3 写入向量：设施错误红项零处置即被洗成已处理，吸收条件已同源收紧为
    // from = 阻塞待用户）；此类行的托管处置引用只接受决策点留痕形态与非红项 ref（红项处置 = 阻塞待用户
    // 态出阻塞行 / 用户已处理红项 行专属）。# 形态 handlingId 为引用原串（含路径），天然非红项 id。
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
    // K / SMW-4：inline 载荷不再是任意非空对象即过——必须含 id 等价字段（decisionPointRef.id / handlingId / id）
    // 与非空处置内容（处置 / decision / ruling 任一），否则退 2 不落盘。
    const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
    if (inline !== null && inlineHandlingIdOf(inline).length > 0 && inlineHandlingContentOf(inline).length > 0) return;
    throw new Error("托管处置引用不在场或不与当轮红项绑定（I1.8 / R2-SMW-5 / R3-4 / R4-2 / R4-4，拒绝转移）：delegatedHandlingRef=" + ref + " 可接受形态 = 当轮门禁记录文件 id（run/gates/<gateId>.json，离开阻塞的行另要求 result ∈ {判红, 设施错误} 且 redItems 非空 ∧ 阶段 ∈ 来源态所在期 ∧ redItems ∩ 活动红项 ≠ ∅）、当轮未处理活动红项的 redItemId（离开阻塞的行）、已落盘托管处置 id（Delivery.delegatedHandlings.handlingId，进阻塞行留痕条目除外）；载荷 delegatedHandling 对象须含 id 等价字段（decisionPointRef.id / handlingId / id）与非空处置内容（处置 / decision / ruling 任一，SMW-4）");
  }
  await requireQuotesInSnapshot(ctx.runDir, ctx.payload);
}

/**
 * 转移日志重放修复（SMR-4 / B，interrupt 复用 / C）：以日志重放结果为唯一事实源，定位表行前将 state 视图拉回与日志一致；
 * blockedFromState 同步以日志派生值校正（R6-4，见下）。重放该机当前态 ≠ 视图 → 用重放结果原子重写视图后继续；
 * 重放本身抛错（日志行非法，A）→ 设施错误（修复不了才阻塞）。
 * readFileSync 的 catch 只吞 ENOENT，其余 IO 错误原样抛设施错误（不吞真故障）。
 * 日志文件不存在（ENOENT）→ 空重放：该机视图也不存在 = （初始）流程，一致放行；视图态 ∈ 该机表行 from 值集
 * = 宿主登记的合法起点（cli.test.mjs 种视图无日志形态，A ② 同口径）放行；否则设施错误。
 * 日志存在但无该机任何行而视图存在（R2-SMR-4）：视图态 ∈ 该机（初始）行起点集（与 cli status 的
 * viewIsUnstarted 同判据，都认可或都报红）= 宿主登记起点形态，以视图态为当前态继续（日志无该机行 = 无需逐行核）；
 * 之外的视图态设施错误（status 同形态同样报红，两者判定一致）。
 * 阻塞起点的来源态（R7F-2 / R8F-2）：当前态 = 阻塞待用户 时视图 blockedFromState 必须合法——日志派生 > 阻塞态视图合法值 >
 * （视图缺失 / 缺来源态 / 非阻塞态视图 → 登记快照物化，否则设施错误）；阻塞态视图带毒值 = 权威损坏，设施错误指明视图值；
 * 任何形态都不静默写 null（写 null 让 R5-2 总则核与阶段集核静默跳过，伪载荷可直达验收）。
 * R7F-3（R7B-2）：[读日志 → 读视图 → 写视图] 三步（含 recastConcurrentDuplicateSeq 的日志重写）在转移写锁内完成——
 * 锁外写会与持锁 applyTransition 的 [追加日志 → 写视图] 交错：后进者 repair 以旧日志末态覆写先进者刚写的视图，
 * 持锁转移按陈旧视图定位表行并追加断链行（R2-SMR-1 写者锁被绕过）。调用点（applyFlow / interrupt 前置核）都在
 * applyTransition 的锁外，无嵌套；锁不可重入，锁内实现 repairReplayViewLocked 不得再取锁。
 * @param {string} runDir
 * @param {MachineName} machine
 * @returns {Promise<void>}
 */
async function repairReplayView(runDir, machine) {
  // 实例映射机器（RS-119）：视图为实例图，不按单态修复/比对；权威 = 实例图 + 各实例登记快照
  if (INSTANCE_MAP_MACHINES.has(machine)) return;
  await withTransitionLock(runDir, () => repairReplayViewLocked(runDir, machine));
}

/**
 * repairReplayView 的锁内实现（调用方已持有 runDir 的转移写锁，R7F-3）。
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
    // R2-SMR-1 恢复路径：并发遗留的「重复 seq 且两行 from 相同」形态受控重铸后重放；其余形态维持原设施错误 + 恢复动作
    if (!(await recastConcurrentDuplicateSeq(logFile))) {
      throw new Error((cause instanceof Error ? cause.message : String(cause)));
    }
    replayed = await replayTransitionsFileDetailed(logFile);
  }
  const replayedState = Object.prototype.hasOwnProperty.call(replayed.state, machine) ? replayed.state[machine] : null;
  // R6-4：视图 blockedFromState 同样以日志为唯一事实源派生（每机最后一条 to=阻塞待用户 ∧ from≠阻塞待用户
  // 行的 from，关 自环行不算，R6-1 同源）；只在重放末态 = 阻塞待用户 时取用，否则写 null（离开阻塞即清除）。
  // 不派生则崩溃窗（日志行已落、视图未写）后 repair 以旧视图回填 null / 陈旧值：进阻塞后 R5-2 总则核静默
  // 跳过（载荷伪造来源态跨期引用复发），出阻塞后 R5-1 按陈旧来源态误拒合法进阻塞 # 引用。
  // R8F-2 ②：派生值合法才采信（合法修正路径保留——日志有进阻塞行时派生值覆写毒值 / 陈旧视图值）。
  const derivedBlockedFrom = legalBlockedSourceOrNull(machine, replayedState === "阻塞待用户" ? replayed.blockedFrom[machine] : null);
  const view = /** @type {{ state?: unknown; blockedFromState?: unknown } | null} */ (await readJson(join(runDir, "state", machine + ".json")));
  const viewState = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.state === "string" && view.state.length > 0 ? view.state : null;
  const viewBlockedFromRaw = view !== null && typeof view === "object" && !Array.isArray(view) && typeof view.blockedFromState === "string" ? view.blockedFromState : null;
  const viewBlockedFrom = viewBlockedFromRaw !== null && viewBlockedFromRaw.length > 0 ? viewBlockedFromRaw : null;
  // 视图来源态只认 阻塞待用户 态视图上的合法值（R6-4 同源：非阻塞态视图上的该字段是出阻塞前的陈旧残留，不作本阻塞期的来源）
  const viewSource = viewState === "阻塞待用户" ? legalBlockedSourceOrNull(machine, viewBlockedFrom) : null;
  // R7F-2 ①（R7B-1）：来源态优先级 = 日志派生 > 视图合法值——重放末态 = 阻塞待用户 而日志无进阻塞行（该机只有自环行，
  // 如 托管切换·关）时来源态取视图自身合法值，与 R6-1「自环保留既有值」同源，日志对此不构成反证。
  const expectedBlockedFrom = replayedState === "阻塞待用户" ? (derivedBlockedFrom ?? viewSource) : null;
  // 无日志的宿主登记阻塞态视图：来源态只能来自视图自身合法值（R7F-2 ① 同源，与 R6-1 自环保留一致）
  const noLogBlockedView = !logExists && replayedState === null && viewState === "阻塞待用户";
  const resolvedSource = noLogBlockedView ? viewSource : expectedBlockedFrom;
  // 阻塞起点（当前态 = 阻塞待用户：重放末态 / 无日志时的视图态 / 视图缺失时的登记快照态）而无合法来源态（R7F-2 ② / R8F-2）——
  // 同一事实「阻塞起点无来源态」不得因视图形态不同而处置不同（修复前只有视图缺失一支 fail-fast，视图在场缺键 / 毒值 / 非阻塞态
  // 三种形态静默洗 null，R8B-1）：
  //   视图缺失 / 视图在场但缺 blockedFromState（宿主只写了 state，R8F-2 ①）/ 视图在场但非阻塞态（对本阻塞期无来源信息）
  //     → 与视图缺失同口径：登记快照 blockedFromState 合法 → 物化 {阻塞待用户, 来源态}；否则设施错误 fail-fast；
  //   视图在场 = 阻塞待用户 而 blockedFromState 为毒值（阻塞待用户 / 非法态名，R8F-2 ②）→ 视图是唯一权威（SMR-6 / F），权威损坏
  //     不拿登记快照覆盖、不洗 null，fail-fast 指明视图值。
  const registeredBlockedStart = viewState === null && replayedState === null && (await readRegisteredState(machine, { runDir })) === "阻塞待用户";
  if (resolvedSource === null && (replayedState === "阻塞待用户" || registeredBlockedStart || noLogBlockedView)) {
    const logForm = !logExists ? "无转移日志" : replayedState === "阻塞待用户" ? "只有自环行，无进阻塞行，来源态不在日志里" : "无该机任何行";
    const legal = "合法来源态须 ∈ 该机表行 from 值 ∩ 非终态非阻塞 = " + legalBlockedSources(machine).join(" / ") + "，docs/1 §3.1";
    const recovery = "恢复动作 = 按阻塞起点的真实来源态重写 state/" + machine + ".json 视图（{state: 阻塞待用户, blockedFromState: <来源态>}）后重试";
    if (viewState === "阻塞待用户" && viewBlockedFrom !== null) {
      throw new Error("设施错误（退出码 2）：state/" + machine + ".json 视图 state=阻塞待用户 而 blockedFromState=" + JSON.stringify(viewBlockedFromRaw) + " 不是合法来源态（R8F-2：" + legal + "；日志：" + logForm + "，无从派生）：不静默洗 null（洗 null 让 R5-2 总则核与阶段集核静默跳过，伪载荷可直达验收）；" + recovery);
    }
    // 登记快照是视图缺失窗口的唯一回退（SMR-2 / B）：blockedFromState 合法 → 物化；否则 fail-fast。文案按实际读数报（R8B-2）：
    // 登记快照 state 是什么就报什么，日志形态按实情报；恢复动作只列宿主可执行项（重写无信封的 state 视图——
    // 登记快照的 blockedFromState 没有 CLI 写入口，不列为恢复动作）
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
    // R2-SMR-4：宿主登记起点形态（判据与 cli status viewIsUnstarted 字面一致：都认可或都报红）
    if (viewState !== null && (viewState === "（初始）" || machineInitialTargets(machine).includes(viewState))) return;
    throw new Error("设施错误（退出码 2）：转移日志无该机任何行而 state 视图存在，且视图态不是该机（初始）行起点（O39，日志 = 唯一事实源；status 同形态同判据报红）：machine=" + machine + " 视图=" + String(viewState) + "；恢复动作 = 删除无日志依据的 state 视图或补写日志行后重试");
  }
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state: replayedState, updatedAt: new Date().toISOString(), blockedFromState: expectedBlockedFrom });
}

/**
 * 并发重复 seq 受控重铸（R2-SMR-1 恢复路径）：唯一写者锁（MPI-7）落地前的历史遗留形态——
 * 「重复 seq 且两行 from 相同」（双进程同时读到同一 lastTransitionSeq 各写一行）。只重铸该形态：
 * 按行序号重铸 seq 并重封哈希信封；其它任何形态返回 false（调用方维持原设施错误 + 恢复动作文案）。
 * 为什么在 repairReplayView 做而不是重放里：重放是只读路径，改写历史行只能发生在受控修复入口。
 * @param {string} logFile
 * @returns {Promise<boolean>} true = 已重铸落盘（调用方须重新重放）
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
  // R8B-3：tmp + rename 原子写（与 store.atomicWriteJson 同范式）——整文件覆写中途被杀只会留下 .tmp- 残留（无人读），
  // 不留下截断的 transitions.jsonl（截断态下重放 O39 设施错误且 recast 对半截行返回 false，无自动恢复路径）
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
  // R2-INJ-3：严格信封读（宽容读只作 status 诊断）
  const design = await readEnvelopeJson(join(ctx.runDir, "records", "design.json"));
  const plan = /** @type {import('./types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (null));
  const nodes = design !== null && typeof design === "object" && !Array.isArray(design)
    ? effectiveNodes(/** @type {import('./types.d.ts').DetailedDesign} */ (design), plan)
    : [];
  nodeLayer(nodes, nodeId);
}

/**
 * 托管切换事件 → 开关目标态（SMW-7 / L）：「托管切换·开」→ 授权托管，「托管切换·关」→ 用户接管；
 * 其余托管切换事件文本 = 设施错误（受控写入只认两种，防事件措辞漂移静默写错开关态）。
 * 入参必须是表行规范事件（R4-1：宿主原始事件文本可含空白变体，normalizeEvent 已定位到命中行，
 * 判据一律读 ctx.rule.event）；transitions/delivery.json 现有 托管切换 事件行全文：
 *   「托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决」（阻塞待用户 → handoffExit / blockedFrom 两行）
 *   「托管切换·开·非阻塞态开启授权托管」「托管切换·关·用户接管原话」（R4-6 非终态通用行 → self）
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
  // R4-1：切换行判定读表行规范事件——空白变体经 normalizeEvent 命中同一表行，原始文本 includes 会漏判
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
  // R7F-1（R7A-1 扩散面）/ R8F-1：不含可见字符的 userMessageRef 是含同字符的快照消息的子串，子串匹配恒放行，
  // 且 I1.11 一句一次按全等比对——" " / "\n" / 零宽空格 / 词连接符 互为不同串可无限供给；先按「含至少一个可见字符」
  // 判退 2（hasVisibleChar，三通道单数据源），匹配仍用原值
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
 * 托管切换受控写入（SMW-7 / L）：前置核已过后追加一条 DelegationTransition 到 Delivery.delegationTransitions。
 * toState = 事件解析出的开关目标态（不是转移的 to——schema/ delivery.json DelegationTransition.toState 枚举 =
 * 授权托管 / 用户接管）；transitionId = dt-<序号>（序号 = 现有切换条数 + 1，切换幂等同值切换也留痕）。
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
 * 托管处置条目构造（R2-SMW-3：pre 预演与 post 写入共用同一构造，保证预演 = 实际写）。
 * @param {FamilyCheckContext} ctx
 * @param {Record<string, unknown>} delivery 聚合（裸引用的 handling 归属判定用）
 * @param {string} to 转移目标态（pre 用 resolveTarget 求值，post 用 applyTransition 回执）
 * @returns {Promise<Record<string, unknown>>}
 */
async function delegatedHandlingEntryFor(ctx, delivery, to) {
  const ref = typeof ctx.payload.delegatedHandlingRef === "string" ? ctx.payload.delegatedHandlingRef : "";
  const inline = isPlainObject(ctx.payload.delegatedHandling) ? /** @type {Record<string, unknown>} */ (ctx.payload.delegatedHandling) : null;
  const point = await decisionPointRefOf(ctx.runDir, ref, delivery);
  // SMW-4 / K + R2-SMW-5：entry 统一带非空 handlingId 与 decisionPointRef{kind,id}；inline 时 id 取
  // 载荷 id 等价字段，无 inline id 时回退 ref 本身（如 redItemId 形态裸引用）——空 handlingId = 归属断裂
  const inlineId = inline !== null ? inlineHandlingIdOf(inline) : "";
  const handlingId = point.kind === "inline" ? (inlineId.length > 0 ? inlineId : ref) : ref;
  const id = point.kind === "inline" ? (inlineId.length > 0 ? inlineId : ref) : point.id;
  if (handlingId.length === 0) {
    throw new Error("设施错误（退出码 2）：托管处置条目 handlingId 为空（决策点解析失败，归属断裂），拒写 Delivery.delegatedHandlings（R2-SMW-5）：delegatedHandlingRef=" + JSON.stringify(ref));
  }
  // R5-3：条目登记来源态 from（pre 预演用表行 from，post 写入用转移回执 from，两者同值）——
  // activeRedItemsOf 只吸收 from = 阻塞待用户 的条目（出阻塞行写的才算已处理）
  /** @type {Record<string, unknown>} */
  const entry = { event: ctx.event, from: ctx.from ?? ctx.rule.from, to, at: new Date().toISOString(), handlingId, decisionPointRef: { kind: point.kind, id } };
  if (ref.length > 0) entry.delegatedHandlingRef = ref;
  return entry;
}

/**
 * 托管切换登记条目构造（R2-SMW-3：pre 预演与 post 写入共用同一构造）。
 * @param {FamilyCheckContext} ctx
 * @param {number} existingCount 既有切换条数（transitionId 序号 = 条数 + 1）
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
 * R2-SMW-3 前置预演（delegated）：托管处置 / 托管切换登记的聚合写，在转移落盘之前按 post 将写的
 * 确切内容做 schema 校验 + 追加式前缀核——判拒发生在任何写盘之前，后置写失败不再留下已推进的日志/视图。
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkDelegatedWritesRehearsal(ctx) {
  // R3-3 / R4-1：托管切换·关 只写切换记录——把决策权交还用户，不产生托管处置（处置是托管替用户决策的产物，
  // 无引用无 inline id 的关行若进处置预演会在 handlingId 为空处误判设施错误）；判定读表行规范事件（R4-1）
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
 * R2-SMW-3 前置预演（interrupt）：处理记录（handling）的结构核（Delivery.handlings 条目 schema）与
 * 追加式前缀核在转移落盘之前完成；结构不合格退 2 不落盘（不再后置判拒留下已推进的日志 / 视图）。
 * R6-2：派发中断 行是 Delivery.handlings 的第二条写入通道，写前与 record 同源核（R5-4 三道：id ∈ 当轮
 * 红项全集 / 原话 ⊆ 快照 / 设施类限 已修复环境）——不核则设施错误红项以伪造原话 + 已裁决 洗成已处理，
 * R4-3 吸收规则随之被绕过。
 * @param {FamilyCheckContext} ctx
 * @returns {Promise<void>}
 */
async function checkInterruptHandlingRehearsal(ctx) {
  const handling = ctx.payload.handling;
  if (handling === null || typeof handling !== "object" || Array.isArray(handling)) return;
  const aggregate = await readDeliveryAggregate(ctx.runDir);
  const existing = Array.isArray(aggregate.handlings) ? aggregate.handlings : [];
  // 同源核只判新增条目（等值重录不重核，与 record 通道增量口径一致）；核不过在此抛错，任何写盘不发生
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
  // G / SMW-1：托管开关读数单一来源（applyFlow pre 前读一次入 ctx），不再二次读聚合算开关（消除在途翻转窗口）；
  // R3-3 / R4-1：托管切换·关 只写切换记录，不写托管处置（预演侧同口径）；判定读表行规范事件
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
 * record Delivery 的 handlings 追加核（R5-4，cmdRecord 接线；判定在 lib，CLI 只接线）：只核新增条目
 *（载荷 − 现值按 JSON 全等去重，等值重录与历史条目不重核，防历史红项被更新轮次取代后全量登记误拒），
 * 三道——① redItemId ∈ 当轮红项待处理全集（redItemUniverseOf 与 activeRedItemsOf 同源读数，防任意 id
 * 直写已处理语义，R4-5 同源）；② userMessageRef ⊆ 某快照用户消息（复用 snapshotQuoteMessages，I1.2 /
 * I1.6：处理记录通道此前无机器核，宿主可伪造原话把设施错误红项洗成已处理绕过 R4-3）；R6-3 / R7F-1 / R8F-1：非字符串、空串、
 * 不含可见字符的串（空白 / 零宽 / 控制 / 组合等不可见字符——真实快照消息含这些字符，子串匹配对其恒放行，R7A-1 / R8A-1）同样退 2
 * （零原话处理记录不需要伪造即可洗白；判据 = hasVisibleChar 三通道单数据源）；③ 红项类别 ∈
 * 设施错误 / 环境阻塞 时 userAction 限 已修复环境（I1.8：这两类不是裁决 / 授权 / 残余决策，只能修复后
 * 重跑原门禁）。字段形态不对的条目交 schema 拒（appendRecord validateRecord）。
 * @param {string} runDir
 * @param {unknown} incomingHandlings 载荷 handlings
 * @param {unknown} existingHandlings 磁盘现值 handlings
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
    // R6-3 / R7F-1 / R8F-1：空串 / 缺键 / 不含可见字符的串一律退 2——这类串是含空白 / 零宽 / 控制字符的快照消息的子串，
    // 只判 length === 0 时一个空格即可把设施错误红项洗成已处理（R7A-1），只判 trim 时一个零宽空格即可（R8A-1）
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
    // R2-INJ-3：严格信封读（宽容读只作 status 诊断）；轮次归属聚合不在场 = 无轮，损坏 = 设施错误拒读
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
  // R2-SMW-3：delegated / interrupt 的聚合写预演前置——schema 核与追加式前缀核全部在任何写盘之前完成
  delegated: Object.freeze({ pre: Object.freeze([checkDelegatedBranch, checkDelegationSwitchQuote, checkDelegatedWritesRehearsal]), post: Object.freeze([writeDelegatedHandling, writeDelegationTransition]) }),
  // J / SMW-5：artifact 节点归属核前置（判拒不落盘，核不过退 2 且日志 / 视图无痕迹）；post 是写产物的类别保持 post
  artifact: Object.freeze({ pre: Object.freeze([checkArtifactNodeMembership]), post: Object.freeze([]) }),
  interrupt: Object.freeze({ pre: Object.freeze([checkInterruptHandlingRehearsal, checkReplayConsistent]), post: Object.freeze([writeInterruptHandling]) }),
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
  // SMR-4 / B：定位表行前先以转移日志重放为权威修复 state 视图（不一致 → 重写；日志非法 → 设施错误）；
  // 读日志 → 读视图 → 写视图 在转移写锁内（R7F-3，见 repairReplayView）
  await repairReplayView(runDir, machine);
  // SMW-1 / G：托管开关读数单一来源——pre 前读一次聚合进 ctx（含开关数据），后续 checkDelegatedBranch /
  // writeDelegatedHandling / checkDelegationSwitchQuote 消费 ctx.authority，不再各自二次读（消除在途翻转窗口）
  // R2-INJ-3：聚合是托管开关权威数据源，严格信封读（缺 / 坏 hash = 设施错误拒读，不作宽容降级）
  const deliveryAggregate = await readEnvelopeJson(join(runDir, "records", "delivery.json"));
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
