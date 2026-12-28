#!/usr/bin/env node
// trellis CLI（阶段 0 骨架）：命令解析、退出码契约与内部错误格式已定，各命令实现待后续阶段。
// 为什么只做接线不做判定：判定全在 lib/*（docs/3 §一「CLI 是唯一脚本，只做接线与落盘」）。
// 用法：node cli/trellis.mjs <命令> [...参数]；--help / -h 列命令。
// 退出码：0 通过；1 门禁红或表外转移；2 用法或设施错误（含「未实现」骨架阶段）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { notImplemented } from "../lib/not-implemented.mjs";
import { activeDeliveryPath, atomicWriteJson, ensureRunDir, hashEnvelope, nextSequence, readJson } from "../lib/store.mjs";
import { applyFlow, replayTransitions, transition } from "../lib/state-machine.mjs";
import { appendRecord, readRecords, resolveRef } from "../lib/records.mjs";
import { contentHash, currentHead, diffNameStatus, isAncestor } from "../lib/git.mjs";
import { runCaseProcess } from "../lib/executor.mjs";
import { DEFAULT_CASE_TIMEOUT_MS, GATE_WALL_BUDGET_MS, SKILL_VERSION } from "../lib/constants.mjs";
import { resolveTypecheckCommand } from "../lib/typecheck.mjs";
import { exportSnapshot } from "../lib/snapshot.mjs";
import { initTestArchive, readTestArchive, writebackTestArchive } from "../lib/archive.mjs";
import { renderStatus } from "../lib/views.mjs";
import { writePanorama } from "../lib/diagram.mjs";
import { finishDelivery } from "../lib/proof.mjs";
import { checkRoundVerdict } from "../lib/queries.mjs";

/** @typedef {import('../lib/types.d.ts').RedItem} RedItem */
/** @typedef {import('../lib/types.d.ts').ChangedFileEntry} ChangedFileEntry */

const SKILL_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 命令表：以 docs/3 §3.1 命令集为唯一源；stage = 落地它的实施阶段（docs/3 §七），
 * 骨架期 --help 据此告诉调用者这条命令什么时候可用。
 * @type {Array<{ name: string; usage: string; stage: number; purpose: string }>}
 */
export const COMMANDS = [
  { name: "init", usage: "init", stage: 5, purpose: "配置门禁：读技能配置与档位声明，落 config.json 与交付记录初态" },
  { name: "transition", usage: "transition <machine> <event> [--payload <json>]", stage: 1, purpose: "唯一转移入口：按转移表推进一台状态机" },
  { name: "gate", usage: "gate <stage>", stage: 2, purpose: "跑一道门禁并落门禁执行记录" },
  { name: "commit", usage: "commit <kind>", stage: 2, purpose: "唯一写 commit 的入口（候选 / 清理 / 集成 / 档案 / 用户保留 …）" },
  { name: "archive", usage: "archive <init|writeback>", stage: 5, purpose: "任务仓 .test/ 初始化与终态写回" },
  { name: "runCase", usage: "runCase <caseId>", stage: 2, purpose: "跑一个 case 并落一条 CaseAttempt" },
  { name: "snapshot", usage: "snapshot", stage: 5, purpose: "导出对话快照与重导出差分" },
  { name: "record", usage: "record <type> <json>", stage: 1, purpose: "登记一条追加式记录（schema 校验失败拒写）" },
  { name: "diagram", usage: "diagram <outline|design> <id>", stage: 3, purpose: "生成领域全景图 views/domain-panorama-<id>.html（只读视图）" },
  { name: "status", usage: "status [--render]", stage: 1, purpose: "七机当前态、下一步建议、一致性核对（只读）" },
  { name: "finish", usage: "finish", stage: 4, purpose: "生成完成证明并做已交付原子转移" },
  { name: "explain", usage: "explain <check>", stage: 1, purpose: "解释一条检查：输入 / 产物 / 常见失败 / 恢复动作（只读）" },
];

/** 用法文本（--help 与未知命令共用）。 @returns {string} */
export function usageText() {
  const lines = ["用法：node cli/trellis.mjs <命令> [...参数]", "", "命令（括号内为实现阶段）:"];
  for (const c of COMMANDS) lines.push("  " + c.usage.padEnd(44) + "（阶段 " + c.stage + "） " + c.purpose);
  lines.push("", "退出码：0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误");
  return lines.join("\n");
}

/**
 * 解析 argv（不含 node 与脚本路径）。
 * @param {string[]} argv
 * @returns {{ help: boolean; command: string | null; args: string[] }}
 */
export function parseArgv(argv) {
  const [first, ...rest] = argv;
  if (!first || first === "--help" || first === "-h") return { help: true, command: null, args: [] };
  return { help: false, command: first, args: rest };
}

const LAYER_FILL_ORDER = Object.freeze({
  1: Object.freeze(["transition", "record", "status", "explain"]),
  2: Object.freeze(["gate", "commit", "runCase"]),
  3: Object.freeze(["diagram"]),
  4: Object.freeze(["finish"]),
  5: Object.freeze(["init", "archive", "snapshot", "templates", "cards", "fixtures", "reference"]),
});

const COMMAND_DISPATCH = Object.freeze({
  defaultCandidateId: "A",
  A: LAYER_FILL_ORDER,
});

/**
 * @param {string[]} args
 * @param {number} index
 * @param {string} usage
 * @returns {string}
 */
function positional(args, index, usage) {
  const value = args[index];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("用法错误（退出码 2）：用法 node cli/trellis.mjs " + usage);
  }
  return value;
}

/**
 * @param {string[]} args
 * @param {string} flag
 * @returns {string | undefined}
 */
function flagValue(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("用法错误（退出码 2）：" + flag + " 需要一个值");
  }
  return value;
}

/**
 * @param {string[]} args
 * @returns {Record<string, unknown>}
 */
function payloadOf(args) {
  const raw = flagValue(args, "--payload");
  if (raw === undefined) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("用法错误（退出码 2）：--payload 不是合法 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("用法错误（退出码 2）：--payload 应为 JSON 对象");
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * @returns {Promise<{ runDir: string } | null>}
 */
async function resolveRunContext() {
  const registered = await readJson(activeDeliveryPath(process.cwd()));
  if (registered === null || typeof registered !== "object" || Array.isArray(registered)) return null;
  const runDir = /** @type {{ runDir?: unknown }} */ (registered).runDir;
  return typeof runDir === "string" && runDir.length > 0 ? { runDir } : null;
}

/**
 * @param {string} usage
 * @returns {Promise<{ runDir: string }>}
 */
async function requireRunContext(usage) {
  const context = await resolveRunContext();
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）" + (usage ? "：" + usage : ""));
  }
  return context;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdStatus(command, args, io) {
  const { runDir } = await requireRunContext(command.usage);
  /** @type {unknown[]} */
  let logEntries = [];
  try {
    logEntries = await readRecords(runDir, "TransitionLogEntry");
  } catch (cause) {
    throw new Error("设施错误（退出码 2）：转移日志读回失败，重放核对无法进行：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  const replayed = await replayTransitions(logEntries.map((entry) => JSON.stringify(entry)));
  const stateDir = path.join(runDir, "state");
  /** @type {string[]} */
  let viewMachines = [];
  try {
    viewMachines = fs.readdirSync(stateDir).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
  } catch {
    viewMachines = [];
  }
  const machines = [...new Set([...Object.keys(replayed), ...viewMachines])].sort();
  for (const machine of machines) {
    const view = await readJson(path.join(stateDir, machine + ".json"));
    const viewState = view !== null && typeof view === "object" && !Array.isArray(view) ? stateWordOf(view) : null;
    const replayState = Object.prototype.hasOwnProperty.call(replayed, machine) ? replayed[/** @type {import('../lib/types.d.ts').MachineName} */ (machine)] : null;
    if (viewState !== replayState) {
      throw new Error("设施错误（退出码 2）：转移日志重放与 state 视图不一致（docs/3 §4.4 ②，O39 阻塞待用户）：" + machine + " 重放=" + String(replayState) + " / 视图=" + String(viewState) + "；核对 log/transitions.jsonl 与 state/" + machine + ".json 哪个是事实，修一致后重跑 status");
    }
  }
  for (const machine of Object.keys(replayed).sort()) {
    io.stdout(machine + " 当前态：" + replayed[/** @type {import('../lib/types.d.ts').MachineName} */ (machine)]);
  }
  const deliveryView = await readJson(path.join(stateDir, "delivery.json"));
  const delivery = deliveryView !== null && typeof deliveryView === "object" && !Array.isArray(deliveryView) ? deliveryView : { state: "（初始）" };
  io.stdout(await renderStatus(/** @type {import('../lib/types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery))));
  return 0;
}

/**
 * @param {object} view
 * @returns {string | null}
 */
function stateWordOf(view) {
  const state = /** @type {{ state?: unknown }} */ (view).state;
  return typeof state === "string" && state.length > 0 ? state : null;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdDiagram(command, args, io) {
  const kind = positional(args, 0, command.usage);
  const id = positional(args, 1, command.usage);
  if (kind !== "outline" && kind !== "design") {
    throw new Error("用法错误（退出码 2）：diagram 种类须为 outline / design，实际：" + kind + "：" + command.usage);
  }
  const context = await resolveRunContext();
  const runDir = context === null ? null : context.runDir;
  const present = await candidateRecordPresent(runDir, kind, id);
  if (!present) {
    io.stderr("✗ I2.16 模型一致性红（docs/3 §3.6：候选记录缺失或不合法，不推测）：候选 " + id + " 不在" + (kind === "outline" ? "需求聚合候选概要设计" : "详细设计聚合候选") + "中，未生成任何视图；先核对候选 id，或先产出候选记录");
    return 1;
  }
  const result = await writePanorama(/** @type {string} */ (runDir), kind, id);
  if (!result.ok) {
    io.stderr("✗ I2.16 模型一致性红（六项门禁不满足，docs/3 §3.6），未生成视图：" + result.problems.join("；"));
    return 1;
  }
  io.stdout(result.path);
  return 0;
}

/**
 * @param {string | null} runDir
 * @param {"outline" | "design"} kind
 * @param {string} id
 * @returns {Promise<boolean>}
 */
async function candidateRecordPresent(runDir, kind, id) {
  if (runDir === null) return false;
  try {
    if (kind === "outline") {
      const records = await readRecords(runDir, "Requirement");
      const first = records[0];
      const outlines = first === undefined ? [] : /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (first)).outlines ?? []);
      return outlines.some((entry) => stringIdOf(entry, "outlineId") === id);
    }
    const records = await readRecords(runDir, "DetailedDesign");
    const first = records[0];
    const candidates = first === undefined ? [] : /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (first)).candidates ?? []);
    return candidates.some((entry) => stringIdOf(entry, "candidateId") === id);
  } catch {
    return false;
  }
}

/**
 * @param {unknown} entry
 * @param {string} key
 * @returns {string}
 */
function stringIdOf(entry, key) {
  const record = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? /** @type {Record<string, unknown>} */ (entry) : {};
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdTransition(command, args, io) {
  const machine = /** @type {import('../lib/types.d.ts').MachineName} */ (positional(args, 0, command.usage));
  const event = positional(args, 1, command.usage);
  const payload = payloadOf(args);
  delete payload.currentState;
  const context = await resolveRunContext();
  if (context === null && typeof payload.gateRecordId !== "string") {
    await transition(machine, event, payload);
  }
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）：" + command.usage);
  }
  const moved = await applyFlow(machine, event, { ...payload, runDir: context.runDir });
  io.stdout(JSON.stringify({ machine, from: moved.from, to: moved.to, logSeq: moved.logSeq, family: moved.family, roundVerdict: moved.roundVerdict ?? null }));
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdRecord(command, args, io) {
  const kind = /** @type {import('../lib/types.d.ts').RecordKind} */ (positional(args, 0, command.usage));
  const json = positional(args, 1, command.usage);
  const { runDir } = await requireRunContext(command.usage);
  let body;
  try {
    body = JSON.parse(json);
  } catch {
    throw new Error("用法错误（退出码 2）：record 载荷不是合法 JSON：" + command.usage);
  }
  const id = await appendRecord(runDir, kind, body);
  io.stdout(String(id));
  return 0;
}

const COMMIT_KINDS = Object.freeze(["candidate", "cleanup", "annotate-cleanup", "integration", "archive", "restore", "user-keep"]);

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdCommit(command, args, io) {
  const kind = positional(args, 0, command.usage);
  if (!COMMIT_KINDS.includes(kind)) {
    throw new Error("用法错误（退出码 2）：commit 种类须为 " + COMMIT_KINDS.join(" / ") + " 之一，实际：" + kind);
  }
  const step = flagValue(args, "--step");
  if (step === undefined) {
    throw new Error("用法错误（退出码 2）：commit 登记必带 --step（docs/4 §9.1 步骤号，如 4b / 13 / 18 / 停等）：" + command.usage);
  }
  const { runDir } = await requireRunContext(command.usage);
  const flaggedHash = flagValue(args, "--hash");
  const hash = flaggedHash !== undefined ? flaggedHash : await currentHead();
  if (typeof hash !== "string" || hash.length === 0) {
    throw new Error("设施错误（退出码 2）：commit 登记取不到 commit hash（--hash 未给且当前 HEAD 为空）");
  }
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = deliveries[0];
  if (delivery === null || delivery === undefined || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：commit 登记需要交付记录在场（先 init 配置交付）");
  }
  const body = /** @type {Record<string, unknown>} */ (delivery);
  const commits = Array.isArray(body.commits) ? /** @type {unknown[]} */ (body.commits) : [];
  commits.push({ commitKind: kind, hash, step, at: new Date().toISOString() });
  await appendRecord(runDir, "Delivery", { ...body, commits });
  io.stdout(hash);
  return 0;
}

const GATE_STAGE_SUPPORT = Object.freeze({ "3a": "需求", "4b": "需求", "13": "开发", "15b": "开发" });

/**
 * @param {unknown} cause
 * @param {string} action
 * @returns {never}
 */
function throwFacility(cause, action) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.startsWith("用法错误")) throw cause;
  throw new Error("设施错误（退出码 2）：" + action + "：" + message);
}

/**
 * @param {string} runDir
 * @param {import('../lib/types.d.ts').RecordKind} kind
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function readAggregateHead(runDir, kind) {
  try {
    const records = await readRecords(runDir, kind);
    const first = records[0];
    return first !== null && typeof first === "object" && !Array.isArray(first) ? /** @type {Record<string, unknown>} */ (first) : null;
  } catch (e) {
    throwFacility(e, "读取记录 " + String(kind) + " 失败");
  }
}

/**
 * @param {string} stageKey
 * @param {"实现类"|"设计类"|"方向类"|"需用户授权"|"需用户裁决"|"环境阻塞"|"设施错误"|"模型一致性"} category
 * @param {string} recoveryAction
 * @param {{ kind: "case"|"节点"|"断言改动"|"需求条目"|"候选", id: string }} ref
 * @returns {RedItem}
 */
function redItemOf(stageKey, category, recoveryAction, ref) {
  return {
    redItemId: stageKey + "-" + Math.random().toString(16).slice(2, 10),
    category,
    recoveryAction,
    ref,
  };
}

/**
 * @param {Record<string, unknown> | null} requirement
 * @returns {Array<{ pendingId: string }>}
 */
function unresolvedRulingsOf(requirement) {
  if (requirement === null) return [];
  const pending = Array.isArray(requirement.pendingRulings) ? requirement.pendingRulings : [];
  /** @type {Array<{ pendingId: string }>}
   */
  const unresolved = [];
  for (const entry of pending) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const ruling = /** @type {Record<string, unknown>} */ (entry);
    if (ruling.resolutionState === "未处置" && typeof ruling.pendingId === "string") {
      unresolved.push({ pendingId: ruling.pendingId });
    }
  }
  return unresolved;
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function recordView(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** @param {unknown} value @returns {unknown[]} */
function listView(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {unknown} value @returns {number} */
function numOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * @param {Record<string, unknown>} delivery
 * @param {unknown[]} gates
 * @returns {{ handled: Set<string>; residualCases: Set<string> }}
 */
function handledRedItemsOf(delivery, gates) {
  const refById = new Map();
  for (const gate of gates) {
    for (const item of listView(recordView(gate).redItems)) {
      const body = recordView(item);
      const id = stringIdOf(body, "redItemId");
      if (id.length > 0) refById.set(id, recordView(body.ref));
    }
  }
  const handled = new Set();
  const residualCases = new Set();
  const absorb = (/** @type {string} */ id) => {
    if (id.length === 0) return;
    handled.add(id);
    const ref = refById.get(id);
    const refId = ref === undefined ? "" : stringIdOf(ref, "id");
    if (ref !== undefined && ref.kind === "case" && refId.length > 0) residualCases.add(refId);
  };
  for (const handling of listView(delivery.handlings)) absorb(stringIdOf(handling, "redItemId"));
  for (const delegated of listView(delivery.delegatedHandlings)) absorb(stringIdOf(recordView(delegated).decisionPointRef, "id"));
  return { handled, residualCases };
}

/**
 * @param {string} runDir
 * @param {string} repoDir
 * @param {string} stageKey
 * @param {import('../lib/types.d.ts').GateStage} stageWord
 * @param {RedItem[]} redItems
 * @param {number} startedAt
 * @returns {Promise<{ path: string; gateId: string }>}
 */
async function writeGateRecord(runDir, repoDir, stageKey, stageWord, redItems, startedAt) {
  const budgets = /** @type {Record<string, number>} */ (GATE_WALL_BUDGET_MS);
  const budgetMs = budgets[stageKey] !== undefined ? budgets[stageKey] : budgets["default"];
  const gateId = "g-" + String(Date.now()) + "-" + stageKey;
  const head = await currentHead();
  const delivery = await readAggregateHead(runDir, "Delivery");
  const baseline = delivery !== null && typeof delivery.baselineCommit === "string" ? delivery.baselineCommit : null;
  /** @type {ChangedFileEntry[]} */
  let changedFiles = [];
  if (baseline !== null && head !== null && baseline !== head) {
    changedFiles = await diffNameStatus(baseline, head, repoDir);
  }
  await appendRecord(runDir, "GateRecord", {
    gateId,
    stage: stageWord,
    result: redItems.length > 0 ? "判红" : "通过",
    duration: { wallMs: Date.now() - startedAt, budgetMs },
    redItems,
    inputFingerprint: { head: head ?? "", changedFiles },
  });
  return { path: path.join(runDir, "run", "gates", gateId + ".json"), gateId };
}

/**
 * @param {string} runDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage3a(runDir) {
  const requirement = await readAggregateHead(runDir, "Requirement");
  if (requirement === null) {
    return [redItemOf("3a", "设计类", "恢复动作 = 先经 record Requirement 登记需求聚合，再重跑 gate 3a", { kind: "需求条目", id: "records/requirement.json" })];
  }
  return unresolvedRulingsOf(requirement).map((ruling) => redItemOf("3a", "需用户裁决", "恢复动作 = 处置待裁决项 " + ruling.pendingId + "（用户裁决后更新 resolutionState）再重跑 gate 3a（I2.13 未处置待裁决项阻断设计出口）", { kind: "需求条目", id: ruling.pendingId }));
}

/**
 * @param {string} runDir
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<string>}
 */
async function resolveGateTypecheckCommand(runDir, options) {
  if (options !== undefined && typeof options.typecheckCommand === "string") return options.typecheckCommand;
  const config = await readJson(path.join(runDir, "config.json"));
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("设施错误（退出码 2）：gate 4b 缺类型检查命令（typecheckCommand 未注入且执行目录无 config.json）；恢复动作 = 先 init 或经 RunCliOptions.typecheckCommand 注入");
  }
  const resolved = await resolveTypecheckCommand(/** @type {import('../lib/types.d.ts').SkillConfig} */ (/** @type {unknown} */ (config)));
  return resolved.command;
}

/**
 * @param {string} runDir
 * @param {string} repoDir
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage4b(runDir, repoDir, options) {
  const requirement = await readAggregateHead(runDir, "Requirement");
  if (requirement === null) {
    return [redItemOf("4b", "设计类", "恢复动作 = 先经 record Requirement 登记需求聚合，再重跑 gate 4b", { kind: "需求条目", id: "records/requirement.json" })];
  }
  /** @type {RedItem[]} */
  const redItems = [];
  const head = await currentHead();
  const candidatesCommitHash = typeof requirement.candidatesCommitHash === "string" ? requirement.candidatesCommitHash : null;
  if (candidatesCommitHash === null) {
    redItems.push(redItemOf("4b", "设计类", "恢复动作 = 先 commit 全部候选代码并登记 candidatesCommitHash（4b 概要候选 commit），再重跑 gate 4b", { kind: "候选", id: "candidatesCommitHash" }));
  } else {
    const anchored = head !== null && (candidatesCommitHash === head || await isAncestor(candidatesCommitHash, head, repoDir));
    if (!anchored) {
      redItems.push(redItemOf("4b", "设计类", "恢复动作 = 候选 commit 不在当前 HEAD 历史链上（每次候选代码改动后重新 commit，I7.9），重新 commit 候选并重跑 gate 4b", { kind: "候选", id: candidatesCommitHash }));
    }
  }
  for (const ruling of unresolvedRulingsOf(requirement)) {
    redItems.push(redItemOf("4b", "需用户裁决", "恢复动作 = 处置待裁决项 " + ruling.pendingId + " 后再重跑 gate 4b（I2.13）", { kind: "需求条目", id: ruling.pendingId }));
  }
  if (redItems.length > 0) return redItems;
  const typecheckCommand = await resolveGateTypecheckCommand(runDir, options);
  const run = spawnSync("sh", ["-c", typecheckCommand], { cwd: repoDir, encoding: "utf8" });
  if ((run.status ?? -1) !== 0) {
    redItems.push(redItemOf("4b", "设计类", "恢复动作 = 查看类型检查输出修复类型错误后重新 commit 候选并重跑 gate 4b（I3.15 判红 = 设计类）；类型检查命令：" + typecheckCommand, { kind: "候选", id: typecheckCommand }));
  }
  return redItems;
}

/**
 * @param {string} runDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage13(runDir) {
  const development = await readAggregateHead(runDir, "Development");
  if (development === null) {
    return [redItemOf("13", "实现类", "先完成节点实现记录（record Development）与层末集成所需记录，再重跑 gate 13（I6.4）", { kind: "节点", id: "records/development.json" })];
  }
  return [];
}

/**
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage15b(runDir, repoDir) {
  const design = await readAggregateHead(runDir, "DetailedDesign");
  if (design === null) {
    return [redItemOf("15b", "设计类", "先完成详细设计（records/design.json）再对照，再重跑 gate 15b（15b 设计对照核验）", { kind: "候选", id: "records/design.json" })];
  }
  const constraints = Array.isArray(design.constraints) ? design.constraints : [];
  /** @type {string[]} */
  const exclusionPaths = [];
  for (const entry of constraints) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const constraint = /** @type {Record<string, unknown>} */ (entry);
    if (constraint.form !== "否定" || typeof constraint.description !== "string") continue;
    for (const matched of constraint.description.matchAll(/[\w@][\w@./-]*\/[\w@./-]*/g)) {
      exclusionPaths.push(matched[0]);
    }
  }
  const delivery = await readAggregateHead(runDir, "Delivery");
  const baseline = delivery !== null && typeof delivery.baselineCommit === "string" ? delivery.baselineCommit : null;
  const head = await currentHead();
  if (baseline === null || head === null || exclusionPaths.length === 0) return [];
  const changed = await diffNameStatus(baseline, head, repoDir);
  /** @type {RedItem[]} */
  const redItems = [];
  for (const entry of changed) {
    const hit = exclusionPaths.find((exclusionPath) => entry.path === exclusionPath || entry.path.startsWith(exclusionPath + "/") || exclusionPath.startsWith(entry.path + "/"));
    if (hit !== undefined) {
      redItems.push(redItemOf("15b", "设计类", "恢复动作 = 还原对显式不做路径的改动 " + entry.path + "（B4 改动集 ∩ 显式不做路径 = 红）后重跑 gate 15b", { kind: "断言改动", id: entry.path }));
    }
  }
  return redItems;
}

/**
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage19(runDir, repoDir) {
  const delivery = await readAggregateHead(runDir, "Delivery");
  if (delivery === null) {
    return [redItemOf("19", "设施错误", "先 init 配置交付（交付记录在场是收尾前提），再重跑 finish", { kind: "需求条目", id: "records/delivery.json" })];
  }
  /** @type {RedItem[]} */
  const redItems = [];
  const design = await readAggregateHead(runDir, "DetailedDesign");
  const acceptance = await readAggregateHead(runDir, "Acceptance");
  const gates = await readRecords(runDir, "GateRecord");
  const attempts = await readRecords(runDir, "CaseAttempt");
  const cases = (await readRecords(runDir, "Case")).map((entry) => recordView(entry));
  /** trellis-annotation: 13b r4 红项修复（CA-4 finish 判红定位；r5 修正）——case 机态权威 = 转移日志 + state 视图（docs/1 §4.6；applyTransition 只落日志与视图，不回写聚合记录），19 ② 判「实测通过」须读机态视图的单值 state 字段（applyTransition 落盘形态 {machine, state, updatedAt}，readCurrentState 同款读法），聚合记录 state 字段（登记快照）只作缺视图时的回退 */
  const caseStateView = await readJson(path.join(runDir, "state", "case.json"));
  const { handled, residualCases } = handledRedItemsOf(delivery, gates);
  const runs = listView(acceptance === null ? undefined : acceptance.runs).map((entry) => recordView(entry));
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;
  const reruns = latestRun === null ? [] : listView(latestRun.reruns).map((entry) => recordView(entry));
  const latestRerun = reruns.length > 0 ? reruns[reruns.length - 1] : null;
  const rerunCaseResults = latestRerun === null ? [] : listView(latestRerun.caseResults).map((entry) => recordView(entry));
  const passedAttemptIds = new Set(attempts.filter((entry) => stringIdOf(entry, "result") === "通过").map((entry) => stringIdOf(entry, "attemptId")));

  const designRounds = listView(design === null ? undefined : design.rounds).map((entry) => recordView(entry)).filter((round) => round.checkKind === "详细设计检查");
  const selectedCandidateId = stringIdOf(design === null ? undefined : design.selectedVariant, "candidateId");
  const selectedCandidate = listView(design === null ? undefined : design.candidates).map((entry) => recordView(entry)).find((entry) => stringIdOf(entry, "candidateId") === selectedCandidateId);
  // P2-3 收敛：① 与 lib/queries.checkRoundVerdict 同源推导（原条数判定对 criteria:[] 与 checkRoundVerdict 的 every 判定结论相反），并补核选定候选 ∈ 在选（I1.3 ①「选定候选 ∈ 符合候选集」）
  const designRoundVerdict = design === null || selectedCandidateId.length === 0 ? null : checkRoundVerdict(/** @type {import('../lib/types.d.ts').CheckRound[]} */ (/** @type {unknown} */ (designRounds)), { checkKind: "详细设计检查", candidateId: selectedCandidateId });
  if (design === null || selectedCandidateId.length === 0 || designRoundVerdict === null) {
    redItems.push(redItemOf("19", "设计类", "补齐详细设计选定候选与最新详细设计检查通过轮（I1.3 ①）后重跑 finish", { kind: "候选", id: "records/design.json#selectedVariant" }));
  } else if (designRoundVerdict !== "符合" || selectedCandidate === undefined || stringIdOf(selectedCandidate, "status") !== "在选") {
    redItems.push(redItemOf("19", "设计类", "最新详细设计检查轮判定 ≠ 符合 或 选定候选 ∉ 在选（符合候选集为空，I1.3 ①），补齐检查轮次后重跑 finish", { kind: "候选", id: selectedCandidateId }));
  }

  for (const caseRecord of cases) {
    const caseId = stringIdOf(caseRecord, "caseId");
    if (residualCases.has(caseId)) continue;
    const machineStates = caseStateView !== null && typeof caseStateView === "object" && !Array.isArray(caseStateView) ? recordView(caseStateView).state : undefined;
    const machineState = typeof machineStates === "string" ? machineStates : undefined;
    const effectiveState = typeof machineState === "string" && machineState.length > 0 ? machineState : stringIdOf(caseRecord, "state");
    if (effectiveState !== "实测通过") {
      redItems.push(redItemOf("19", "实现类", "修复实现使 case " + caseId + " 实测转绿（I1.3 ②；用户已裁决接受为残余的按处理记录登记后重跑）", { kind: "case", id: caseId }));
      continue;
    }
    if (stringIdOf(caseRecord, "scope") === "端到端") {
      const ref = rerunCaseResults.find((result) => stringIdOf(result, "caseId") === caseId);
      const attemptRef = ref === undefined ? "" : stringIdOf(ref, "attemptRef");
      if (attemptRef.length === 0 || !passedAttemptIds.has(attemptRef)) {
        redItems.push(redItemOf("19", "实现类", "重跑验收全量重跑（步骤 17）使端到端 case " + caseId + " 在最新 AcceptanceRun reruns 中通过（I1.3 ②）后重跑 finish", { kind: "case", id: caseId }));
      } else {
        // P2-3 ②补核：I1.3 ②全文含 cpuMs ≤ 预估（I8.8 ②），端到端 case 不再只核通过集合
        const attemptEntry = attempts.find((entry) => stringIdOf(entry, "attemptId") === attemptRef);
        const estimatedMs = numOf(recordView(caseRecord).estimatedMs);
        const cpuMs = attemptEntry === undefined ? 0 : numOf(recordView(attemptEntry).cpuMs);
        if (attemptEntry !== undefined && estimatedMs > 0 && cpuMs > estimatedMs) {
          redItems.push(redItemOf("19", "实现类", "端到端 case " + caseId + " 最新实测 cpuMs " + String(cpuMs) + " > 预估 " + String(estimatedMs) + "（I1.3 ② / I8.8 ②）：优化实现或改预估（改预估 = 设计类红项 → 4.1 详细设计）后重跑验收全量重跑与 finish", { kind: "case", id: caseId }));
        }
      }
    }
  }

  const conformanceRecords = listView(acceptance === null ? undefined : acceptance.designConformance).map((entry) => recordView(entry));
  if (conformanceRecords.length === 0) {
    redItems.push(redItemOf("19", "设计类", "先完成设计对照核验（步骤 15b）登记 records/acceptance.json 的 designConformance（I1.3 ③）后重跑 finish", { kind: "候选", id: "records/acceptance.json" }));
  } else {
    const latestConformance = conformanceRecords[conformanceRecords.length - 1];
    const deviations = [];
    for (const item of listView(latestConformance.items)) {
      for (const deviation of listView(recordView(item).deviations)) deviations.push(recordView(deviation));
    }
    const rulings = listView(latestConformance.rulings).map((entry) => recordView(entry));
    const ruledDeviations = new Set(rulings.map((ruling) => JSON.stringify(ruling.deviation)));
    for (const deviation of deviations) {
      if (!ruledDeviations.has(JSON.stringify(deviation))) {
        redItems.push(redItemOf("19", "设计类", "对设计对照偏离逐条裁决（偏离位置 " + stringIdOf(recordView(deviation.location), "file") + "，I1.3 ③）后重跑 finish", { kind: "候选", id: stringIdOf(recordView(deviation.location), "file") }));
      }
    }
    for (const ruling of rulings) {
      const locationId = stringIdOf(recordView(ruling.deviation).location, "file");
      if (ruling.ruling === "允许偏离") {
        if (stringIdOf(ruling, "reason").length === 0 || stringIdOf(ruling, "checker").length === 0) {
          redItems.push(redItemOf("19", "设计类", "允许偏离补齐理由与检查者（I1.3 ③）后重跑 finish", { kind: "候选", id: locationId }));
        }
        continue;
      }
      const rulingRedItem = stringIdOf(ruling, "redItemRef");
      if (rulingRedItem.length === 0 || !handled.has(rulingRedItem)) {
        redItems.push(redItemOf("19", "设计类", "裁决 " + stringIdOf(ruling, "ruling") + " 对应红项 " + (rulingRedItem.length > 0 ? rulingRedItem : "（缺引用）") + " 未处置（对应红项须已清，I1.3 ③），处置后重跑 finish", { kind: "候选", id: rulingRedItem.length > 0 ? rulingRedItem : locationId }));
      }
    }
  }

  // I1.3 ④ 省略项声明（RO-N7-r8 / 外层 P2-3）：两段基线归属核（I3.16：设计期改动对 baselineCommit、实现期改动对重建测试基线 commit）由步骤 15 一致性检查闭环与 gate 15b 改动集 diff（baselineCommit..HEAD ∩ 显式不做路径）承载，19 处只核状态枚举
  for (const change of listView(acceptance === null ? undefined : acceptance.changes).map((entry) => recordView(entry))) {
    if (change.state !== "已登记设计期" && change.state !== "已关闭") {
      redItems.push(redItemOf("19", "实现类", "断言改动 " + stringIdOf(change, "changeId") + " 状态 = " + stringIdOf(change, "state") + " ∉ {已登记设计期, 已关闭}（I1.3 ④），完成一致性检查闭环或按裁决处置后重跑 finish", { kind: "断言改动", id: stringIdOf(change, "changeId") }));
    }
  }

  if (stringIdOf(delivery, "testArchiveCommitHash").length === 0) {
    redItems.push(redItemOf("19", "实现类", "先 archive writeback（步骤 18，I1.12）登记 testArchiveCommitHash 后重跑 finish", { kind: "候选", id: "records/delivery.json#testArchiveCommitHash" }));
  }

  if (latestRerun === null) {
    redItems.push(redItemOf("19", "实现类", "重跑验收全量重跑（步骤 17）落最新 AcceptanceRun 重跑记录（I1.3 ⑤）后重跑 finish", { kind: "候选", id: "records/acceptance.json" }));
  } else {
    const currentHash = await contentHash("HEAD", repoDir);
    if (stringIdOf(latestRerun, "codeHash") !== currentHash) {
      redItems.push(redItemOf("19", "实现类", "最新重跑代码内容哈希 ≠ 当前任务仓内容哈希（I9.7 / I1.3 ⑤），重跑验收全量重跑（步骤 17）后重跑 finish", { kind: "候选", id: "records/acceptance.json" }));
    }
    const legacyRunRef = stringIdOf(latestRerun, "legacyRunRef");
    if (legacyRunRef.length > 0) {
      const legacyRun = recordView(await resolveRef(runDir, legacyRunRef));
      if (stringIdOf(legacyRun, "noExistingSuite") !== "是" && numOf(legacyRun.failureCount) > 0) {
        redItems.push(redItemOf("19", "实现类", "既有套件失败 " + String(numOf(legacyRun.failureCount)) + " 条（I1.3 ⑤ / I9.8），按 17b 处置（新份追加 历史测试修复 节点）后重跑 finish", { kind: "断言改动", id: legacyRunRef }));
      }
    }
  }
  return redItems;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<number>}
 */
async function cmdGate(command, args, io, options) {
  const stageKey = positional(args, 0, command.usage);
  const stages = /** @type {Record<string, import('../lib/types.d.ts').GateStage>} */ (GATE_STAGE_SUPPORT);
  const stageWord = stages[stageKey];
  if (stageWord === undefined) {
    throw new Error("用法错误（退出码 2）：gate 已支持阶段：" + Object.keys(GATE_STAGE_SUPPORT).join(" / ") + "（其余阶段值待后续批次）；实际：" + stageKey);
  }
  let context;
  try {
    context = await requireRunContext(command.usage);
  } catch (e) {
    throwFacility(e, "定位执行目录失败");
  }
  const repoDir = process.cwd();
  const startedAt = Date.now();
  let redItems;
  if (stageKey === "3a") redItems = await judgeStage3a(context.runDir);
  else if (stageKey === "4b") redItems = await judgeStage4b(context.runDir, repoDir, options);
  else if (stageKey === "13") redItems = await judgeStage13(context.runDir);
  else redItems = await judgeStage15b(context.runDir, repoDir);
  const written = await writeGateRecord(context.runDir, repoDir, stageKey, stageWord, redItems, startedAt);
  if (redItems.length > 0) {
    io.stderr("✗ 门禁判红（" + stageKey + "）：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 1;
  }
  io.stdout(written.path);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdRunCase(command, args, io) {
  const caseId = positional(args, 0, command.usage);
  const { runDir } = await requireRunContext(command.usage);
  let cases;
  try {
    cases = await readRecords(runDir, "Case");
  } catch (e) {
    throwFacility(e, "读取 case 记录失败");
  }
  const caseRecord = cases.find((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && (/** @type {Record<string, unknown>} */ (entry)).caseId === caseId);
  if (caseRecord === undefined) {
    io.stderr("✗ 红项：case " + caseId + " 未登记——runCase 是唯一触发入口，未登记 case 不执行、不落 CaseAttempt（docs/3 §3.1）；恢复动作 = 先经 record Case 登记该 case 再重跑");
    return 1;
  }
  const caseBody = /** @type {Record<string, unknown>} */ (caseRecord);
  const caseCommand = typeof caseBody.command === "string" ? caseBody.command : null;
  if (caseCommand === null) {
    throw new Error("设施错误（退出码 2）：case 记录缺 command 字段（记录层校验拒过占位，疑似手改）：" + caseId);
  }
  const priorAttempts = await readRecords(runDir, "CaseAttempt");
  const running = priorAttempts.some((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && (/** @type {Record<string, unknown>} */ (entry)).caseId === caseId && (/** @type {Record<string, unknown>} */ (entry)).result === undefined);
  if (running) {
    io.stderr("✗ 红项：case " + caseId + " 已有进行中的尝试未回填结果（I8.13 防重入）；恢复动作 = 等该尝试收尾或核对 run/attempts 残留后重跑");
    return 1;
  }
  const startedAt = new Date().toISOString();
  const head = await currentHead();
  const run = await runCaseProcess(caseCommand, { cwd: SKILL_ROOT, timeoutMs: DEFAULT_CASE_TIMEOUT_MS });
  const codeHash = await contentHash("HEAD", process.cwd());
  const result = run.exitCode === 0 ? "通过" : run.exitCode === null ? (/超时/.test(run.stderr) ? "超时" : "执行错误") : "断言失败";
  await appendRecord(runDir, "CaseAttempt", {
    attemptId: "attempt-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2),
    caseId,
    startedAt,
    headAtStart: head ?? "",
    codeHash,
    triggerSource: "runCase 命令",
    command: caseCommand,
    result,
    cpuMs: run.cpuMs,
    wallMs: run.wallMs,
    finishedAt: new Date().toISOString(),
  });
  io.stdout(path.join(runDir, "run", "attempts", caseId + ".jsonl"));
  return run.exitCode === 0 ? 0 : 1;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

const TIER_THRESHOLD_KEYS = Object.freeze(["nodeCount", "layerCount", "newModuleCount", "requiredTouchFileCount", "caseCount", "e2eCaseCount"]);

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdSnapshot(command, args, io) {
  const { runDir } = await requireRunContext(command.usage);
  const rawSources = flagValue(args, "--sources");
  /** @type {unknown[]} */
  let sources = [];
  if (rawSources !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(rawSources);
    } catch {
      throw new Error("用法错误（退出码 2）：--sources 不是合法 JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("用法错误（退出码 2）：--sources 应为 JSON 数组");
    }
    sources = parsed;
  }
  const snapshot = await exportSnapshot(/** @type {import('../lib/types.d.ts').SessionManifestEntry[]} */ (/** @type {unknown} */ (sources)));
  const seq = await nextSequence(path.join(runDir, "snapshot"), "");
  const file = path.join(runDir, "snapshot", String(seq) + ".json");
  await atomicWriteJson(file, hashEnvelope(snapshot));
  io.stdout(file);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<number>}
 */
async function cmdInit(command, args, io, options) {
  const context = await resolveRunContext();
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（单活跃交付登记由宿主在步骤 1 前经 resolveRunDir + claimActiveDelivery 建立，init 不建登记；docs/3 §4.1）：" + command.usage);
  }
  const { runDir } = context;
  const repoDir = process.cwd();
  const startedAt = Date.now();
  /** @type {RedItem[]} */
  const redItems = [];
  const registration = await readJson(activeDeliveryPath(repoDir));
  if (registration !== null && typeof registration === "object" && !Array.isArray(registration)) {
    const registeredRepo = /** @type {{ repoDir?: unknown }} */ (registration).repoDir;
    if (typeof registeredRepo === "string" && registeredRepo.length > 0 && registeredRepo !== repoDir) {
      let sameRepo = false;
      try {
        sameRepo = fs.realpathSync(registeredRepo) === fs.realpathSync(repoDir);
      } catch {
        sameRepo = false;
      }
      if (!sameRepo) {
        throw new Error("设施错误（退出码 2）：单活跃交付登记错位（登记 repoDir=" + registeredRepo + " ≠ 当前仓 " + repoDir + "，I1.23）；恢复动作 = 核对登记文件后重跑 init");
      }
    }
  }
  try {
    await ensureRunDir(runDir);
  } catch {
    redItems.push(redItemOf("2", "设施错误", "修执行目录写权限（" + runDir + "）后重跑 init", { kind: "需求条目", id: runDir }));
  }
  /** @type {Record<string, unknown> | null} */
  let configDraft = null;
  try {
    const read = await readJson(path.join(runDir, "config.json"));
    if (read !== null && typeof read === "object" && !Array.isArray(read)) configDraft = /** @type {Record<string, unknown>} */ (read);
  } catch (cause) {
    redItems.push(redItemOf("2", "模型一致性", "修复 runDir/config.json 草稿（合法 JSON，SkillConfig 五项 + 档位声明 + 基线）后重跑 init：" + (cause instanceof Error ? cause.message : String(cause)), { kind: "需求条目", id: "config.json" }));
  }
  if (configDraft === null && redItems.length === 0) {
    redItems.push(redItemOf("2", "模型一致性", "先落 runDir/config.json 草稿（SkillConfig 五项 + 档位声明 + 基线，参照 templates/config-sample.json）后重跑 init", { kind: "需求条目", id: "config.json" }));
  }
  const tier = configDraft === null ? null : configDraft.tier;
  const tierLegal = tier === "core" || tier === "full";
  if (!tierLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 config.json 档位声明 tier ∈ {core, full} 后重跑 init", { kind: "需求条目", id: "tier" }));
  }
  const languageType = configDraft === null ? null : configDraft.languageType;
  const languageTypeLegal = Array.isArray(languageType) && languageType.length > 0 && languageType.every((entry) => typeof entry === "string" && entry.length > 0);
  if (!languageTypeLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.languageType（非空字符串数组）后重跑 init", { kind: "需求条目", id: "languageType" }));
  }
  const testCommandLegal = configDraft !== null && isNonEmptyString(configDraft.testCommand);
  if (!testCommandLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.testCommand（非空字符串）后重跑 init", { kind: "需求条目", id: "testCommand" }));
  }
  if (configDraft !== null && typeof configDraft.testExcludeArgs !== "string") {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.testExcludeArgs（字符串，可为空串）后重跑 init", { kind: "需求条目", id: "testExcludeArgs" }));
  }
  const attackCards = configDraft !== null && Array.isArray(configDraft.attackCards) ? /** @type {unknown[]} */ (configDraft.attackCards) : null;
  const attackCardsLegal = attackCards !== null && attackCards.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && isNonEmptyString((/** @type {Record<string, unknown>} */ (entry)).cardId) && isNonEmptyString((/** @type {Record<string, unknown>} */ (entry)).reason));
  if (!attackCardsLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.attackCards（数组，每项带非空 cardId 与 reason）后重跑 init", { kind: "需求条目", id: "attackCards" }));
  } else if (tier === "full" && attackCards !== null && attackCards.length === 0) {
    redItems.push(redItemOf("2", "模型一致性", "full 档缺陷清单集须 ≥1 份且带选定理由（L102 / I1.17），补 attackCards 后重跑 init", { kind: "需求条目", id: "attackCards" }));
  }
  const thresholds = configDraft !== null && configDraft.tierThresholds !== null && typeof configDraft.tierThresholds === "object" && !Array.isArray(configDraft.tierThresholds) ? /** @type {Record<string, unknown>} */ (configDraft.tierThresholds) : null;
  const thresholdsLegal = thresholds !== null && TIER_THRESHOLD_KEYS.every((key) => typeof thresholds[key] === "number" && Number.isFinite(thresholds[key]));
  if (!thresholdsLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.tierThresholds 六键（" + TIER_THRESHOLD_KEYS.join(" / ") + "，数值）后重跑 init", { kind: "需求条目", id: "tierThresholds" }));
  }
  let deliveries = [];
  try {
    deliveries = await readRecords(runDir, "Delivery");
  } catch (e) {
    throwFacility(e, "读取交付记录失败");
  }
  if (deliveries.length > 0) {
    io.stdout("已初始化：" + path.join(runDir, "config.json") + "（单活跃交付幂等 I1.23，不重复写）");
    return 0;
  }
  const rawBaseline = configDraft !== null && isNonEmptyString(configDraft.baselineCommit) ? /** @type {string} */ (configDraft.baselineCommit).trim() : "";
  let resolvedBaseline = "";
  let baselineSource = "用户指定";
  /** @type {Record<string, unknown> | null} */
  let snapshot = null;
  if (rawBaseline.length === 0) {
    redItems.push(redItemOf("2", "模型一致性", "在 config.json 填 baselineCommit（字面 HEAD 或用户指定完整 commit hash，I1.13）后重跑 init", { kind: "需求条目", id: "baselineCommit" }));
  } else if (rawBaseline === "HEAD") {
    const head = await currentHead();
    if (head === null) {
      redItems.push(redItemOf("2", "模型一致性", "当前仓无 HEAD commit（空仓），先产生初始 commit 后重跑 init（I1.13）", { kind: "需求条目", id: "baselineCommit" }));
    } else {
      resolvedBaseline = head;
      baselineSource = "配置时 HEAD";
    }
  } else {
    const verify = spawnSync("git", ["rev-parse", "--verify", rawBaseline + "^{commit}"], { cwd: repoDir, encoding: "utf8" });
    if ((verify.status ?? -1) !== 0) {
      redItems.push(redItemOf("2", "模型一致性", "baselineCommit 不存在（rev-parse 失败，I1.13 配置期红），指定存在的完整 commit hash 后重跑 init", { kind: "需求条目", id: rawBaseline }));
    } else {
      resolvedBaseline = verify.stdout.trim();
      const head = await currentHead();
      const anchored = head !== null && (resolvedBaseline === head || await isAncestor(resolvedBaseline, head, repoDir));
      if (!anchored) {
        resolvedBaseline = "";
        redItems.push(redItemOf("2", "模型一致性", "基线不在当前历史链上（I1.25），用户经 I1.10 作废当前交付后重开并在步骤 2 重新指定基线，再重跑 init", { kind: "需求条目", id: rawBaseline }));
      }
    }
  }
  let typecheckCommand = options !== undefined && typeof options.typecheckCommand === "string" ? options.typecheckCommand : "";
  if (typecheckCommand === "" && languageTypeLegal && configDraft !== null) {
    try {
      typecheckCommand = (await resolveTypecheckCommand(/** @type {import('../lib/types.d.ts').SkillConfig} */ (/** @type {unknown} */ (configDraft)))).command;
    } catch (cause) {
      redItems.push(redItemOf("2", "模型一致性", "" + (cause instanceof Error ? cause.message : String(cause)), { kind: "需求条目", id: "languageType" }));
    }
  }
  if (typecheckCommand !== "") {
    const typecheckRun = spawnSync("sh", ["-c", typecheckCommand], { cwd: repoDir, encoding: "utf8" });
    if ((typecheckRun.status ?? -1) !== 0) {
      redItems.push(redItemOf("2", "设计类", "修复类型错误（I3.15 同口径，配置阶段清零）后重跑 init；类型检查命令：" + typecheckCommand, { kind: "候选", id: typecheckCommand }));
    }
  }
  if (testCommandLegal) {
    const firstWord = (/** @type {string} */ (configDraft === null ? "" : configDraft.testCommand)).trim().split(/\s+/)[0];
    const probe = spawnSync("sh", ["-c", "command -v \"$1\"", "sh", firstWord], { encoding: "utf8" });
    if ((probe.status ?? -1) !== 0) {
      redItems.push(redItemOf("2", "设施错误", "testCommand 首词程序不在 PATH（" + firstWord + "），安装依赖或修正 config.json 后重跑 init", { kind: "需求条目", id: "testCommand" }));
    }
  }
  if (redItems.length === 0) {
    const snapshotDir = path.join(runDir, "snapshot");
    const latestSeq = (await nextSequence(snapshotDir, "")) - 1;
    let snapshotProblem = "";
    if (latestSeq < 1) {
      snapshotProblem = "执行目录无快照";
    } else {
      try {
        const read = await readJson(path.join(snapshotDir, String(latestSeq) + ".json"));
        if (read !== null && typeof read === "object" && !Array.isArray(read)) snapshot = /** @type {Record<string, unknown>} */ (read);
        else snapshotProblem = "最新快照不是对象";
      } catch (cause) {
        snapshotProblem = "最新快照不可读（哈希信封拒读）：" + (cause instanceof Error ? cause.message : String(cause));
      }
    }
    const userMessages = snapshot !== null && Array.isArray(snapshot.userMessages) ? /** @type {unknown[]} */ (snapshot.userMessages) : [];
    if (snapshot === null || userMessages.length === 0) {
      redItems.push(redItemOf("2", "模型一致性", "先导出含用户原话的快照（snapshot 命令 + 宿主会话读取器补种 userMessages）后重跑 init：" + (snapshotProblem !== "" ? snapshotProblem : "最新快照 userMessages 为空（snapshot/" + String(latestSeq) + ".json）"), { kind: "需求条目", id: latestSeq >= 1 ? "snapshot/" + String(latestSeq) + ".json" : "snapshot/" }));
    }
  }
  if (redItems.length > 0) {
    const written = await writeGateRecord(runDir, repoDir, "2", "配置", redItems, startedAt);
    io.stderr("✗ 配置门禁判红：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 1;
  }
  await writeGateRecord(runDir, repoDir, "2", "配置", [], startedAt);
  const normalizedConfig = { .../** @type {Record<string, unknown>} */ (configDraft), baselineCommit: resolvedBaseline };
  await atomicWriteJson(path.join(runDir, "config.json"), normalizedConfig);
  const deliveryId = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
  const occurredAt = new Date().toISOString();
  const thresholdValues = /** @type {Record<string, number>} */ (/** @type {unknown} */ (thresholds));
  await appendRecord(runDir, "Delivery", {
    deliveryId,
    name: path.basename(runDir),
    taskRepo: repoDir,
    runDir,
    config: normalizedConfig,
    tierChanges: [{
      changeId: "tier-" + deliveryId,
      previousTier: /** @type {"core" | "full"} */ (tier),
      nextTier: /** @type {"core" | "full"} */ (tier),
      trigger: "配置",
      basisValues: { nodeCount: thresholdValues.nodeCount, layerCount: thresholdValues.layerCount, newModuleCount: thresholdValues.newModuleCount, requiredTouchFileCount: thresholdValues.requiredTouchFileCount, caseCount: thresholdValues.caseCount, e2eCaseCount: thresholdValues.e2eCaseCount },
      occurredAt,
    }],
    state: "需求",
    conversation: snapshot,
    delegationTransitions: [],
    designRevisions: [],
    skillVersion: SKILL_VERSION,
    confirmations: [],
    baselineCommit: { hash: resolvedBaseline, source: baselineSource, lockedAt: occurredAt },
  });
  io.stdout(path.join(runDir, "config.json"));
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdArchive(command, args, io) {
  const mode = positional(args, 0, command.usage);
  if (mode !== "init" && mode !== "writeback") {
    throw new Error("用法错误（退出码 2）：archive 种类须为 init / writeback，实际：" + mode + "：" + command.usage);
  }
  const { runDir } = await requireRunContext(command.usage);
  const repoDir = process.cwd();
  const config = await readJson(path.join(runDir, "config.json"));
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("设施错误（退出码 2）：archive 需要配置在场（先 init 落 config.json）");
  }
  if (mode === "init") {
    const testCommand = isNonEmptyString((/** @type {Record<string, unknown>} */ (config)).testCommand) ? /** @type {string} */ ((/** @type {Record<string, unknown>} */ (config)).testCommand) : "";
    const existing = await readTestArchive(repoDir);
    /** @type {import('../lib/types.d.ts').TestArchive} */
    const testArchive = existing !== null ? existing : {
      manifestRef: ".test/manifest.json",
      profileRefs: [],
      caseIdRegistryRef: ".test/case-ids.json",
      stagedSamples: { startBlobHashes: {}, samples: [] },
      initialRun: (await initTestArchive({ repoDir, command: testCommand })).started
        ? { status: "后台执行中", command: testCommand, startedAt: new Date().toISOString() }
        : { status: "无需初始化" },
    };
    await appendRecord(runDir, "CaseBook", { testArchive });
    io.stdout("archive init：" + (existing !== null ? "任务仓 .test/ 档案已存在，快照已登记 CaseBook" : "档案缺失，已按 I8.12 处置（initialRun.status = " + testArchive.initialRun.status + "）；CaseBook：" + path.join(runDir, "records", "casebook.json")));
    return 0;
  }
  const caseBooks = await readRecords(runDir, "CaseBook");
  const latestBook = caseBooks.length > 0 ? recordView(caseBooks[caseBooks.length - 1]) : null;
  const bookArchive = latestBook === null ? null : recordView(latestBook.testArchive);
  const archived = bookArchive === null || Object.keys(bookArchive).length === 0 ? await readTestArchive(repoDir) : null;
  const stagedView = bookArchive !== null && Object.keys(bookArchive).length > 0 ? recordView(bookArchive.stagedSamples) : recordView(archived === null ? null : archived.stagedSamples);
  const staged = {
    startBlobHashes: /** @type {Record<string, string>} */ (/** @type {unknown} */ (recordView(stagedView.startBlobHashes))),
    samples: /** @type {import('../lib/types.d.ts').TestSample[]} */ (/** @type {unknown} */ (listView(stagedView.samples))),
  };
  const { commitHash } = await writebackTestArchive({ repoDir, staged });
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = deliveries[deliveries.length - 1];
  if (delivery === null || delivery === undefined || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：archive writeback 需要交付记录在场（先 init 配置交付）");
  }
  const body = /** @type {Record<string, unknown>} */ (delivery);
  const commits = Array.isArray(body.commits) ? /** @type {unknown[]} */ (body.commits) : [];
  commits.push({ commitKind: "archive", hash: commitHash, step: "18", at: new Date().toISOString() });
  await appendRecord(runDir, "Delivery", { ...body, commits, testArchiveCommitHash: commitHash });
  io.stdout("testArchiveCommitHash：" + commitHash);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdFinish(command, args, io) {
  const { runDir } = await requireRunContext(command.usage);
  const repoDir = process.cwd();
  const startedAt = Date.now();
  const redItems = await judgeStage19(runDir, repoDir);
  const written = await writeGateRecord(runDir, repoDir, "19", "验收", redItems, startedAt);
  if (redItems.length > 0) {
    io.stderr("✗ 门禁判红（19）：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 1;
  }
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = deliveries[deliveries.length - 1];
  if (delivery === null || delivery === undefined || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：finish 需要交付记录在场（先 init 配置交付）");
  }
  const { proofPath } = await finishDelivery(/** @type {import('../lib/types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery)));
  await applyFlow("delivery", "验收已通过", { runDir, gateRecordId: written.gateId });
  io.stdout(proofPath);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<number>}
 */
async function dispatchCommand(command, args, io, options) {
  if (command.name === "transition") return cmdTransition(command, args, io);
  if (command.name === "status") return cmdStatus(command, args, io);
  if (command.name === "diagram") return cmdDiagram(command, args, io);
  if (command.name === "record") return cmdRecord(command, args, io);
  if (command.name === "commit") return cmdCommit(command, args, io);
  if (command.name === "gate") return cmdGate(command, args, io, options);
  if (command.name === "runCase") return cmdRunCase(command, args, io);
  if (command.name === "init") return cmdInit(command, args, io, options);
  if (command.name === "archive") return cmdArchive(command, args, io);
  if (command.name === "snapshot") return cmdSnapshot(command, args, io);
  if (command.name === "finish") return cmdFinish(command, args, io);
  throw notImplemented("cli." + command.name + "（阶段 " + command.stage + "）");
}

/**
 * 跑一条命令并返回退出码（测试直接调它，不 spawn）。
 * @param {string[]} argv
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options] 注入位：typecheckCommand 覆盖 gate 阶段类型检查命令（缺省 = languageType 映射，I3.15）；轻量路径供单测用，真实 tsc 只在 UC2 端到端跑一次（I8.8）
 * @returns {Promise<number>}
 */
export async function runCli(argv, io, options) {
  const parsed = parseArgv(argv);
  if (parsed.help) {
    io.stdout(usageText());
    return 0;
  }
  const command = COMMANDS.find((c) => c.name === parsed.command);
  if (!command) {
    io.stderr("✗ 未知命令：" + String(parsed.command));
    io.stderr(usageText());
    return 2;
  }
  try {
    return await dispatchCommand(command, parsed.args, io, options);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith("notImplemented:")) {
      io.stderr("✗ 未实现：" + message.slice("notImplemented:".length).trim());
      io.stderr("  这条命令在 docs/3-实现设计 第七节「实施顺序」的对应阶段落地，当前是阶段 0 骨架。");
      return 2;
    }
    if (message.startsWith("表外转移")) {
      io.stderr("✗ " + message);
      return 1;
    }
    io.stderr("✗ " + message);
    return 2;
  }
}

const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  process.on("unhandledRejection", (e) => {
    process.stderr.write("✗ 内部错误（CLI 自身缺陷，不是任务仓问题）：" + String(e instanceof Error ? e.message : e) + "\n");
    process.exit(2);
  });
  const code = await runCli(process.argv.slice(2), {
    stdout: (line) => process.stdout.write(line + "\n"),
    stderr: (line) => process.stderr.write(line + "\n"),
  });
  if (code !== 0) process.exitCode = code;
}
