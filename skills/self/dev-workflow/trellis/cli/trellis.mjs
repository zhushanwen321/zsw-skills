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
import { activeDeliveryPath, artifactsDir, atomicWriteJson, ensureRunDir, hashEnvelope, latestExistingSequence, nextSequence, peekVerifiedBody, readJson, releaseActiveDelivery } from "../lib/store.mjs";
import { applyFlow, checkRecordedHandlings, INSTANCE_MAP_MACHINES, legalEvents, loadTransitionTables, replayTransitions, replayTransitionsFile, transition } from "../lib/state-machine.mjs";
import { appendRecord, readRecords, resolveRef, validateRecord } from "../lib/records.mjs";
import { contentHash, currentHead, diffNameStatus, isAncestor } from "../lib/git.mjs";
import { CONCURRENCY, DEFAULT_CASE_TIMEOUT_MS, GATE_WALL_BUDGET_MS, SKILL_VERSION, STORAGE_ROOT_DEFAULT } from "../lib/constants.mjs";
import { runCaseProcess, resourceConflictChains, runWithConcurrency } from "../lib/executor.mjs";
import { estimateSuite } from "../lib/estimate.mjs";
import { judgeHardLimit } from "../lib/timing.mjs";
import { resolveTypecheckCommand, runTypecheck } from "../lib/typecheck.mjs";
import { diffSnapshots, exportSnapshot } from "../lib/snapshot.mjs";
import { initTestArchive, readTestArchive, writebackTestArchive } from "../lib/archive.mjs";
import { renderStatus, writeView } from "../lib/views.mjs";
import { extractDomainModel, checkModelInvariants } from "../lib/domain-extract.mjs";
import { renderDiagramHtml, writeDiagramHtml } from "../lib/diagram-html.mjs";
import { finishDelivery } from "../lib/proof.mjs";
import { checkRoundVerdict, effectiveNodes, nodeLayer } from "../lib/queries.mjs";
import { scanMarkers } from "../lib/markers-scanner.mjs";
import { extractCaseMeta, syncCases } from "../lib/case-sync.mjs";
import { readDesignBaseline } from "../lib/design-baseline.mjs";
import { compareStructure, skeletonTreeHash } from "../lib/structure-rep.mjs";
import { resolveRepoTs, structureHashesOfWorktree } from "../lib/gates/shared-b3.mjs";
import { listLanguageAdapters, registerLanguageAdapter, validateLanguageConfig } from "../lib/language-adapter.mjs";
import { jsTsAdapter, walkSourceFiles } from "../lib/languages/js-ts.mjs";
import { validateCandidateLayout, buildCleanupPlan, applyCleanupPlan, defaultCleanupVerify } from "../lib/candidate-cleaner.mjs";
import { judgeStage6b } from "../lib/gates/stage-6b.mjs";
import { judgeStage7a } from "../lib/gates/stage-7a.mjs";
import { judgeStage7i } from "../lib/gates/stage-7i.mjs";
import { judgeStage8b } from "../lib/gates/stage-8b.mjs";
import { judgeStage9 } from "../lib/gates/stage-9.mjs";
import { judgeStage9a } from "../lib/gates/stage-9a.mjs";
import { judgeStage11 } from "../lib/gates/stage-11.mjs";
import { judgeStage12 } from "../lib/gates/stage-12.mjs";
import { judgeStage12a } from "../lib/gates/stage-12a.mjs";
import { judgeStage13b } from "../lib/gates/stage-13b.mjs";
import { judgeStage14 } from "../lib/gates/stage-14.mjs";
import { judgeStage15 } from "../lib/gates/stage-15.mjs";
import { judgeStage15a } from "../lib/gates/stage-15a.mjs";
import { judgeStage16 } from "../lib/gates/stage-16.mjs";
import { judgeStage17 } from "../lib/gates/stage-17.mjs";
import { judgeStage17b } from "../lib/gates/stage-17b.mjs";
import { judgeStage18 } from "../lib/gates/stage-18.mjs";

/** @typedef {import('../lib/types.d.ts').RedItem} RedItem */
/** @typedef {import('../lib/types.d.ts').ChangedFileEntry} ChangedFileEntry */

const SKILL_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// CLI 进程装载语言适配层（规格 §4.7 首发 "js-ts" 单适配器）：validateLanguageConfig 的值域核读注册表，
// 注册是显式动作（重复注册抛错），故守卫登记一次；新语言适配器落盘后在此按同一形态补登记。
if (!listLanguageAdapters().includes("js-ts")) registerLanguageAdapter(jsTsAdapter);

/** commit hash 形态（INJ-5：hex 小写 6–40 位；防 --output 注入与选项误吞，入交付字段 / git 操作前必核） */
const COMMIT_HASH_PATTERN = /^[0-9a-f]{6,40}$/;

/** 当前进程 pid（node-shim 类型无 pid 字段，取进程真实值；I8.13 防重入占位行用） */
const CURRENT_PID = (/** @type {{ pid?: number }} */ (/** @type {unknown} */ (process))).pid ?? 0;

/** I1.11 托管态提示词（逐字用 docs/1 I1.11 原文；只进 stdout，不写交付字段） */
const DELEGATED_PROMPT = "当前处于授权托管：你可自行裁决待裁决项与候选选择，不得伪造用户原话；每项处置必须登记托管处置并进入残余清单。";

/** 七机转移表（SMR-2 初始视图全集与 status 七机固定全集的唯一来源；进程内加载一次） */
const TRANSITION_TABLES = await loadTransitionTables(path.join(SKILL_ROOT, "transitions"));
const ALL_MACHINES = Object.freeze(Object.keys(TRANSITION_TABLES).sort());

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
  { name: "runCase", usage: "runCase <caseId> [--candidate <id>]", stage: 2, purpose: "跑一个 case 并落一条 CaseAttempt（候选共存期用 --candidate 指定候选上下文）" },
  { name: "sync-cases", usage: "sync-cases [--candidate <id>] [--estimates <json>] [--authors <json>] [--apply]", stage: 3, purpose: "读源码 CASE_META 生成 case 记录（规格 §3.6 唯一生成链；默认预演，--apply 才落盘）" },
  { name: "cleanup-candidates", usage: "cleanup-candidates --candidate <id> [--candidates a,b] [--apply] [--commit <msg>]", stage: 3, purpose: "原子清理落选候选并改选中变体为最终名（规格 §3.4.4 唯一清理入口；默认预演，--apply 落盘且不自动 git commit）" },
  { name: "snapshot", usage: "snapshot", stage: 5, purpose: "导出对话快照与重导出差分" },
  { name: "record", usage: "record <type> <json>", stage: 1, purpose: "登记一条追加式记录（schema 校验失败拒写）" },
  { name: "diagram", usage: "diagram <outline|design> <id>", stage: 3, purpose: "从任务仓源码静态提取领域模型生成八面板图 artifacts/domain-panorama-<id>.html（只读视图）" },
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
 * 各命令的 flag 规格（OOB-6 统一解析器）：value = 带值的 flag；boolean = 无值 flag。
 * 不在规格里的 --flag 一律用法错误退 2，不再被当位置参数静默吞掉。
 * @type {Record<string, { value: ReadonlyArray<string>; boolean: ReadonlyArray<string> }>}
 */
const COMMAND_FLAG_SPECS = Object.freeze({
  transition: Object.freeze({ value: Object.freeze(["--payload"]), boolean: Object.freeze([]) }),
  gate: Object.freeze({ value: Object.freeze(["--payload"]), boolean: Object.freeze([]) }),
  commit: Object.freeze({ value: Object.freeze(["--step", "--hash"]), boolean: Object.freeze([]) }),
  runCase: Object.freeze({ value: Object.freeze(["--candidate"]), boolean: Object.freeze([]) }),
  "sync-cases": Object.freeze({ value: Object.freeze(["--candidate", "--estimates", "--authors"]), boolean: Object.freeze(["--apply"]) }),
  "cleanup-candidates": Object.freeze({ value: Object.freeze(["--candidate", "--candidates", "--commit"]), boolean: Object.freeze(["--apply"]) }),
  snapshot: Object.freeze({ value: Object.freeze(["--sources"]), boolean: Object.freeze([]) }),
  status: Object.freeze({ value: Object.freeze([]), boolean: Object.freeze(["--render"]) }),
});

/**
 * 统一 argv 解析（OOB-6）：已识别 flag 与其值先剥离、位置参数按序回填；
 * flag 值以下一 token 以 -- 开头 = 用法错误退 2（防 --output 类选项误吞）；未知 --flag = 用法错误退 2 列合法用法。
 * @param {string} commandName
 * @param {string[]} args
 * @returns {{ positionals: string[]; flags: Record<string, string | boolean> }}
 */
export function splitCommandArgs(commandName, args) {
  const spec = Object.hasOwn(COMMAND_FLAG_SPECS, commandName)
    ? COMMAND_FLAG_SPECS[commandName]
    : { value: [], boolean: [] };
  /** @type {string[]} */
  const positionals = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith("--")) {
      if (spec.boolean.includes(token)) {
        flags[token] = true;
        continue;
      }
      if (spec.value.includes(token)) {
        const value = args[index + 1];
        if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) {
          throw new Error("用法错误（退出码 2）：" + token + " 需要一个值（下一个参数不能再是 flag）：node cli/trellis.mjs " + usageText().split("\n")[0]);
        }
        flags[token] = value;
        index += 1;
        continue;
      }
      throw new Error("用法错误（退出码 2）：未知 flag " + token + "（" + commandName + " 的合法 flag：" + [...spec.value, ...spec.boolean].join(" ") + "）：node cli/trellis.mjs " + usageText().split("\n")[0]);
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

/**
 * 从统一解析结果取 --payload 载荷（无 flag = 空对象）。
 * @param {Record<string, string | boolean>} flags
 * @returns {Record<string, unknown>}
 */
function payloadOf(flags) {
  const raw = flags["--payload"];
  if (typeof raw !== "string") return {};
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
 * INJ-5：载荷里的 commit hash 字段入 git 操作 / 交付字段前核形态（hex 小写 6–40 位）。
 * @param {Record<string, unknown>} payload
 * @param {string[]} keys
 * @returns {void}
 */
function validatePayloadCommitHashes(payload, keys) {
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !COMMIT_HASH_PATTERN.test(value)) {
      throw new Error("用法错误（退出码 2）：载荷 " + key + " 须为 hex 小写 6–40 位 commit hash（如 " + "a1b2c3d" + " 或完整 40 位），实际：" + JSON.stringify(value === null ? "null" : String(value)));
    }
  }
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
 * status 的执行目录定位（docs/3 §4.4 ③ + 终态回退）：单活跃登记在场 → 校归属后用；
 * 登记已释放（已交付 / 已放弃，docs/3 §4.1）→ 扫描存储根找本仓最新终态交付（状态非终态 = 登记缺失设施错误）。
 * @returns {Promise<{ runDir: string; registrationNote: string } | null>}
 */
async function resolveStatusRunContext() {
  const repoDir = process.cwd();
  const registered = await readJson(activeDeliveryPath(repoDir));
  if (registered !== null && typeof registered === "object" && !Array.isArray(registered)) {
    const body = /** @type {{ runDir?: unknown; repoDir?: unknown; branch?: unknown }} */ (registered);
    const runDir = typeof body.runDir === "string" && body.runDir.length > 0 ? body.runDir : null;
    if (runDir === null) return null;
    if (typeof body.repoDir === "string" && body.repoDir.length > 0) {
      let sameRepo = false;
      try {
        sameRepo = fs.realpathSync(body.repoDir) === fs.realpathSync(repoDir);
      } catch {
        sameRepo = false;
      }
      if (!sameRepo) throw new Error("设施错误（退出码 2）：单活跃交付登记与当前任务仓不一致（docs/3 §4.4 ③）：登记 repoDir=" + body.repoDir + " ≠ 当前仓 " + repoDir + "；恢复动作 = 核对 active 登记文件，错则删除后重跑 init");
    }
    const repoSegment = path.basename(path.dirname(path.dirname(runDir)));
    if (repoSegment !== path.basename(fs.realpathSync(repoDir))) {
      throw new Error("设施错误（退出码 2）：登记 runDir 与当前任务仓不一致（docs/3 §4.4 ③）：runDir 仓段=" + repoSegment + " ≠ 当前仓名 " + path.basename(fs.realpathSync(repoDir)) + "；恢复动作 = 核对 active 登记文件后重跑 status");
    }
    if (typeof body.branch === "string" && body.branch.length > 0 && path.basename(path.dirname(runDir)) !== body.branch) {
      throw new Error("设施错误（退出码 2）：登记 runDir 分支段与登记 branch 不一致（docs/3 §4.4 ③）：runDir 分支段=" + path.basename(path.dirname(runDir)) + " ≠ 登记 branch=" + body.branch + "；恢复动作 = 核对 active 登记文件后重跑 status（分支改名不漂移，I1.23：以登记为准）");
    }
    return { runDir, registrationNote: "单活跃交付登记：在库且归属一致（登记分支 " + String(body.branch ?? "?") + "，I1.23 分支改名不漂移）" };
  }
  const storageRoot = process.env.TRELLIS_HOME ? process.env.TRELLIS_HOME : STORAGE_ROOT_DEFAULT;
  const repoRoot = path.join(storageRoot, path.basename(fs.realpathSync(repoDir)));
  /** @type {Array<{ runDir: string; mtimeMs: number; state: string }>} */
  const candidates = [];
  /** @type {string[]} */
  let branches = [];
  try {
    branches = fs.readdirSync(repoRoot);
  } catch {
    branches = [];
  }
  for (const branch of branches) {
    let deliveries = [];
    try {
      deliveries = fs.readdirSync(path.join(repoRoot, branch));
    } catch {
      continue;
    }
    for (const delivery of deliveries) {
      const runDir = path.join(repoRoot, branch, delivery);
      let aggregate = null;
      try {
        aggregate = await readJson(path.join(runDir, "records", "delivery.json"));
      } catch {
        continue;
      }
      if (aggregate === null || typeof aggregate !== "object" || Array.isArray(aggregate)) continue;
      const body = /** @type {{ taskRepo?: unknown; state?: unknown }} */ (aggregate);
      if (typeof body.taskRepo !== "string") continue;
      let sameRepo = false;
      try {
        sameRepo = fs.realpathSync(body.taskRepo) === fs.realpathSync(repoDir);
      } catch {
        sameRepo = false;
      }
      if (!sameRepo) continue;
      const state = typeof body.state === "string" ? body.state : "";
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(path.join(runDir, "records", "delivery.json")).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      candidates.push({ runDir, mtimeMs, state });
    }
  }
  if (candidates.length === 0) return null;
  const latest = candidates.reduce((a, b) => (b.mtimeMs >= a.mtimeMs ? b : a));
  if (latest.state !== "已交付" && latest.state !== "已放弃") {
    // R2-CD-10 / R2-SMW-4：聚合 state 未回写的已放弃形态（早期放弃时 schema 要求 testArchiveCommitHash，聚合不回写）——
    // 按转移视图（state/delivery.json，applyTransition 落盘）末态判终态，不再设施错误退 2
    let viewState = "";
    try {
      const view = await readJson(path.join(latest.runDir, "state", "delivery.json"));
      viewState = typeof recordView(view).state === "string" ? /** @type {string} */ (recordView(view).state) : "";
    } catch {
      viewState = "";
    }
    if (viewState !== "已交付" && viewState !== "已放弃") {
      throw new Error("设施错误（退出码 2）：交付未到终态（state=" + latest.state + "）而单活跃登记缺失（docs/3 §4.1：登记只在已交付 / 已放弃 时删）；恢复动作 = 重跑 init 重建登记，或核对该 runDir 是否手改：" + latest.runDir);
    }
    return { runDir: latest.runDir, registrationNote: "单活跃交付登记：已释放（转移视图终态 " + viewState + "，聚合 state=" + latest.state + " 未回写，docs/3 §4.1），status 按存储根最新终态交付定位" };
  }
  return { runDir: latest.runDir, registrationNote: "单活跃交付登记：已释放（终态 " + latest.state + "，docs/3 §4.1），status 按存储根最新终态交付定位" };
}

/**
 * 七机固定全集与各机初始态集合（SMR-2 初始视图的同一来源：各表 from === '（初始）' 行的 to 值集）。
 * @param {import('../lib/types.d.ts').MachineName} machine
 * @returns {string[]}
 */
function initialStatesOf(machine) {
  const rules = Object.hasOwn(TRANSITION_TABLES, machine) ? TRANSITION_TABLES[machine].transitions : [];
  const seen = new Set();
  for (const rule of rules) {
    if (rule.from === "（初始）" && typeof rule.to === "string") seen.add(rule.to);
  }
  return [...seen];
}
/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdStatus(command, args, io) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：status 不收位置参数（用法 node cli/trellis.mjs " + command.usage + "）");
  const context = await resolveStatusRunContext();
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）：" + command.usage);
  }
  const { runDir } = context;
  const repoDir = process.cwd();
  io.stdout(context.registrationNote);
  // ① 按 schema 校验各聚合（docs/3 §4.4 ①）：历史漂移在档（PG-21 / RS-52）只列计数与样例，不改退码
  const AGGREGATE_KINDS = ["Delivery", "Requirement", "DetailedDesign", "ExecutionPlan", "Development", "Case", "CaseBook", "Acceptance"];
  /** @type {string[]} */
  const recordProblems = [];
  let recordCount = 0;
  for (const kind of AGGREGATE_KINDS) {
    try {
      const records = await readRecords(runDir, /** @type {import('../lib/types.d.ts').RecordKind} */ (kind));
      for (const record of records) {
        recordCount += 1;
        const verdict = await validateRecord(/** @type {import('../lib/types.d.ts').RecordKind} */ (kind), record);
        if (!verdict.ok) recordProblems.push(kind + "：" + verdict.problems[0]);
      }
    } catch (cause) {
      recordProblems.push(kind + "：读回失败（半截或手改拒读）" + (cause instanceof Error ? "：" + cause.message : ""));
    }
  }
  io.stdout("记录校验：" + (recordProblems.length === 0 ? "全部通过（" + String(recordCount) + " 条聚合记录）" : String(recordProblems.length) + " 条问题（样例：" + recordProblems.slice(0, 3).join("；") + "）"));
  // ② 重放 log/transitions.jsonl 与 state 视图逐机比对（O39；RS-119：文件级增量重放，前缀哈希比对基准只验新增行）
  const replayed = await replayTransitionsFile(path.join(runDir, "log", "transitions.jsonl"));
  const stateDir = path.join(runDir, "state");
  /** @type {Record<string, string>} */
  const viewStates = {};
  try {
    for (const name of fs.readdirSync(stateDir).filter((name) => name.endsWith(".json"))) {
      const view = await readJson(path.join(stateDir, name));
      const state = view !== null && typeof view === "object" && !Array.isArray(view) && typeof (/** @type {{ state?: unknown }} */ (view)).state === "string" && /** @type {{ state?: unknown }} */ (view).state.length > 0 ? /** @type {{ state: string }} */ (view).state : null;
      if (state !== null) viewStates[name.slice(0, -".json".length)] = state;
    }
  } catch {
    /* state 目录缺失 = 全部机无视图（未起步），由下方全集口径补 */
  }
  for (const machine of ALL_MACHINES) {
    const machineName = /** @type {import('../lib/types.d.ts').MachineName} */ (machine);
    const replayState = Object.prototype.hasOwnProperty.call(replayed, machine) ? replayed[machineName] : null;
    const viewState = Object.prototype.hasOwnProperty.call(viewStates, machine) ? viewStates[machine] : null;
    // 实例映射机器（RS-119）：视图为实例图、重放不推导单态，两侧皆不按单态比对
    if (INSTANCE_MAP_MACHINES.has(machineName)) continue;
    if (viewState === null && replayState !== null) {
      // RS-119 配套裁决：真实执行目录在档形态——部分子机从未物化视图（requirement-item / assertion-change）；
      // 不计不一致，该机下次转移时 repairReplayView 会按日志自动物化视图
      io.stdout("  视图未物化（在档形态，不计不一致）：" + machine + " 重放末态=" + replayState + "；该机下次转移将按日志自动物化视图");
      continue;
    }
    if (replayState === viewState) continue;
    const machineInitial = initialStatesOf(/** @type {import('../lib/types.d.ts').MachineName} */ (machine));
    const viewIsUnstarted = replayState === null && viewState !== null && (viewState === "（初始）" || machineInitial.includes(viewState));
    if (viewIsUnstarted) continue;
    throw new Error("设施错误（退出码 2）：转移日志重放与 state 视图不一致（docs/3 §4.4 ②，O39）：" + machine + " 重放=" + String(replayState) + " / 视图=" + String(viewState) + "；恢复动作 = 下一次转移将按日志重放自动修复视图；或经 interrupt 自环归位；也可核对 log/transitions.jsonl 与 state/" + machine + ".json 哪个是事实后重跑 status");
  }
  io.stdout("一致性核对：转移日志重放与 state 视图逐机一致（O39 通过，经重放核对后渲染" + (flags["--render"] === true ? "并写 views/status.md）" : "）"));
  // ④ 基线在链核（I1.25）：交付聚合带 baselineCommit 时核 HEAD 仍是其后代
  const deliveryAggregate = await readAggregateHead(runDir, "Delivery");
  const baselineBody = recordView(deliveryAggregate).baselineCommit;
  const baselineHash = typeof baselineBody === "string" ? baselineBody : typeof recordView(baselineBody).hash === "string" ? /** @type {string} */ (recordView(baselineBody).hash) : "";
  if (baselineHash.length > 0) {
    let anchored = false;
    let anchorNote = "";
    try {
      const head = await currentHead();
      anchored = head !== null && (baselineHash === head || await isAncestor(baselineHash, head, repoDir));
      anchorNote = "HEAD=" + String(head);
    } catch (cause) {
      anchorNote = "git 核对不可用（" + (cause instanceof Error ? cause.message : String(cause)) + "），本轮跳过";
    }
    if (!anchored && !anchorNote.includes("不可用")) {
      throw new Error("设施错误（退出码 2）：基线不在当前 HEAD 历史链上（I1.25）：baselineCommit=" + baselineHash + "；恢复动作 = 用户经 I1.10 作废当前交付后重开并在步骤 2 重新指定基线");
    }
    io.stdout("基线在链核（I1.25）：" + (anchorNote.includes("不可用") ? anchorNote : "通过（baseline=" + baselineHash.slice(0, 12) + "…）"));
  } else {
    io.stdout("基线在链核（I1.25）：交付聚合无 baselineCommit，本轮跳过");
  }
  // ⑤ 七机固定全集当前态 + 每机合法事件 + 缺失记录提示（docs/3 §3.1 / §4.4 ⑤）
  io.stdout("七机当前态（重放核对后）：");
  for (const machine of ALL_MACHINES) {
    const machineName = /** @type {import('../lib/types.d.ts').MachineName} */ (machine);
    const replayState = Object.prototype.hasOwnProperty.call(replayed, machine) ? replayed[machineName] : null;
    const initial = initialStatesOf(machineName);
    // 实例映射机器（RS-119）：展示实例图计数而非单态
    if (INSTANCE_MAP_MACHINES.has(machineName)) {
      const mapView = await readJson(path.join(runDir, "state", machine + ".json"));
      const statesObj = mapView !== null && typeof mapView === "object" && !Array.isArray(mapView) ? /** @type {{ states?: unknown }} */ (mapView).states : null;
      const mapped = statesObj !== null && typeof statesObj === "object" && !Array.isArray(statesObj) ? Object.keys(/** @type {Record<string, unknown>} */ (statesObj)).length : 0;
      io.stdout("  " + machine + " 当前态：实例映射视图（" + mapped + " 实例在册；态以各实例登记快照为准，RS-119）");
      continue;
    }
    const state = typeof replayState === "string" ? replayState : viewStates[machine] ?? (initial.length > 0 ? "（初始）〔可起步态：" + initial.join(" / ") + "〕" : "（初始）〔表无（初始）行，态以登记快照 / 记录为准〕");
    const events = state.startsWith("（初始）") ? await legalEvents(machineName, "（初始）") : await legalEvents(machineName, state);
    io.stdout("  " + machine + " 当前态：" + state);
    io.stdout("    合法事件：" + (events.length > 0 ? events.join(" / ") : "（无）"));
  }
  for (const hint of missingRecordHints(runDir, typeof replayed.delivery === "string" ? replayed.delivery : viewStates.delivery ?? "（初始）")) io.stdout("  缺失记录提示：" + hint);
  for (const hint of await inFlightAttemptHints(runDir)) io.stdout("  " + hint);
  if (flags["--render"] === true) {
    const deliveryView = await readJson(path.join(runDir, "state", "delivery.json"));
    const delivery = deliveryView !== null && typeof deliveryView === "object" && !Array.isArray(deliveryView) ? deliveryView : { state: "（初始）" };
    const text = await renderStatus(/** @type {import('../lib/types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery)));
    const written = await writeView(path.join(runDir, "views"), "status.md", text);
    io.stdout("视图已渲染（经重放核对后）：" + written);
  }
  return 0;
}

/**
 * 缺失记录提示（docs/3 §4.4 ⑤）：按交付当前态列出应落在场的聚合文件，缺则提示。
 * @param {string} runDir
 * @param {string} deliveryState
 * @returns {string[]}
 */
function missingRecordHints(runDir, deliveryState) {
  /** @type {Record<string, string[]>} */
  const expected = {
    "需求": ["records/requirement.json"],
    "对齐①": ["records/requirement.json"],
    "详细设计": ["records/requirement.json", "records/design.json"],
    "对齐②": ["records/requirement.json", "records/design.json"],
    "执行计划": ["records/requirement.json", "records/design.json", "records/plans/"],
    "停等": ["records/requirement.json", "records/design.json", "records/plans/"],
    "开发": ["records/requirement.json", "records/design.json", "records/plans/", "records/development.json"],
    "缺陷攻击": ["records/requirement.json", "records/design.json", "records/plans/", "records/development.json"],
    "验收": ["records/requirement.json", "records/design.json", "records/plans/", "records/development.json", "records/acceptance.json"],
  };
  const wanted = Object.hasOwn(expected, deliveryState) ? expected[/** @type {keyof typeof expected} */ (deliveryState)] : [];
  /** @type {string[]} */
  const hints = [];
  for (const relPath of wanted) {
    if (relPath.endsWith("/")) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(runDir, relPath));
      } catch {
        entries = [];
      }
      if (entries.length === 0) hints.push("交付当前态 " + deliveryState + " 应有执行计划，records/plans/ 为空");
      continue;
    }
    if (!fs.existsSync(path.join(runDir, relPath))) hints.push("交付当前态 " + deliveryState + " 缺 " + relPath);
  }
  return hints;
}

/** pid 探活（I8.13 防重入）：kill(pid, 0) 非 ESRCH 即视为存活；pid ≤ 0 有特殊 kill 语义，不当普通 pid
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && /** @type {{code?: string}} */ (cause).code === "ESRCH");
  }
}

/**
 * 进行中 attempt 行提示（MPI-2 / SMW-10）：占位（result 缺省）无完成行时，pid 存活 = 进行中，
 * pid 不在 = 建议结案：中断（只提示，不自动写结案行）。
 * @param {string} runDir
 * @returns {Promise<string[]>}
 */
async function inFlightAttemptHints(runDir) {
  let attempts = [];
  try {
    attempts = await readRecords(runDir, "CaseAttempt");
  } catch {
    return [];
  }
  const hints = [];
  const seen = new Set();
  // R2-OOB-1：占位行是否「建议结案：中断」按 attemptId 配对判定——同 attemptId 已有完成行（result 在场）= 已结案，不报
  const completedAttemptIds = new Set(attempts.filter((entry) => recordView(entry).result !== undefined).map((entry) => stringIdOf(entry, "attemptId")));
  for (const entry of attempts) {
    const body = recordView(entry);
    if (body.result !== undefined) continue;
    const attemptId = stringIdOf(body, "attemptId");
    if (completedAttemptIds.has(attemptId)) continue;
    const caseId = stringIdOf(body, "caseId");
    if (caseId.length === 0 || seen.has(attemptId)) continue;
    seen.add(attemptId);
    const pid = typeof body.pid === "number" ? body.pid : null;
    if (pid !== null && pidAlive(pid)) hints.push("case " + caseId + " attempt " + stringIdOf(body, "attemptId") + " 进行中（pid " + String(pid) + "）");
    else hints.push("case " + caseId + " attempt " + stringIdOf(body, "attemptId") + " 建议结案：中断（占位无完成行，pid " + String(pid ?? "?") + " 已不在；只提示，不自动写）");
  }
  return hints;
}

/**
 * CD-12：diagram 种类可缺省——单参形态按交付当前态推导（docs/3 §3.1 diagram 行「不带 种类 时按当前最前阶段选」：
 * 需求侧（5 / 6 / 8a / 11 步视图）→ outline；详细设计侧（15b）→ design；来源 docs/1 §4.1 阶段表）。
 * @type {Record<string, "outline" | "design">}
 */
const DIAGRAM_KIND_BY_DELIVERY_STATE = Object.freeze({
  "需求": "outline",
  "对齐①": "outline",
  "详细设计": "design",
  "对齐②": "design",
  "执行计划": "design",
  "停等": "design",
  "开发": "design",
  "缺陷攻击": "design",
  "验收": "design",
});

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdDiagram(command, args, io) {
  const { positionals } = splitCommandArgs(command.name, args);
  /** @type {"outline" | "design" | null} */
  let kind = null;
  /** @type {string} */
  let id;
  if (positionals.length >= 2) {
    const given = positional(positionals, 0, command.usage);
    if (given !== "outline" && given !== "design") {
      throw new Error("用法错误（退出码 2）：diagram 种类须为 outline / design，实际：" + given + "：" + command.usage);
    }
    kind = given;
    id = positional(positionals, 1, command.usage);
  } else if (positionals.length === 1) {
    id = positional(positionals, 0, command.usage);
    const context = await resolveRunContext();
    const deliveryView = context === null ? null : await readJson(path.join(context.runDir, "state", "delivery.json"));
    const state = deliveryView !== null && typeof deliveryView === "object" && !Array.isArray(deliveryView) && typeof (/** @type {{ state?: unknown }} */ (deliveryView)).state === "string" ? /** @type {{ state: string }} */ (deliveryView).state : "";
    if (state === "" || !Object.hasOwn(DIAGRAM_KIND_BY_DELIVERY_STATE, state)) {
      throw new Error("用法错误（退出码 2）：diagram 单参形态按交付当前态推导种类（当前态 " + (state === "" ? "未知（无 state/delivery.json 或无登记）" : state) + " 不在映射内，无法唯一确定）；恢复动作 = 显式调用 diagram outline|design <id>");
    }
    kind = DIAGRAM_KIND_BY_DELIVERY_STATE[/** @type {keyof typeof DIAGRAM_KIND_BY_DELIVERY_STATE} */ (state)];
  } else {
    throw new Error("用法错误（退出码 2）：用法 node cli/trellis.mjs " + command.usage + "（两参 outline|design + id，或单参 id 按交付当前态推导种类）");
  }
  const context = await requireRunContext(command.usage);
  // 0.16（规格 §3.3 / §4.5）：图来源 = 任务仓源码静态提取 DomainModelIR，不再依赖候选记录模型字段；
  // kind / id 位置参数形态保留兼容（kind 只作来源侧标签，id 作图文件名标识与可选候选切片 id）。
  const result = await renderSourceDiagram({ repoDir: process.cwd(), runDir: context.runDir, kind, id });
  if (!result.ok || result.path === undefined) {
    io.stderr("✗ I2.16 模型一致性红（源码静态提取或九项不变量不满足，规格 §3.3.2），未生成视图：" + (result.problems ?? []).join("；"));
    return 1;
  }
  io.stdout(result.path);
  return 0;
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
 * 源码出图（W10 lib 直调，规格 §3.3.2 / §3.3.3）：从任务仓源码静态提取 DomainModelIR →
 * checkModelInvariants 九项一致性核（不过 = 判红返回 problems，不写 HTML）→ 经 writeDiagramHtml
 * 写 <runDir>/artifacts/domain-panorama-<id>.html（内部调 renderDiagramHtml 原子落盘，纯函数无时钟随机源）。
 * 全程静态语法提取不执行模块代码；不产生任何 markdown 报告文件。
 * @param {{ repoDir: string; runDir: string; kind?: "outline" | "design"; id: string; candidateId?: string; files?: string[] }} inputs
 * @returns {Promise<{ ok: boolean; path?: string; relativePath?: string; problems?: string[] }>}
 */
export async function renderSourceDiagram(inputs) {
  if (typeof inputs.id !== "string" || inputs.id.length === 0 || inputs.id.includes("/") || inputs.id.includes("\\") || inputs.id === "." || inputs.id === "..") {
    return { ok: false, problems: ["图 id 不合法（须为非空文件名标识，不含路径分隔符）：" + String(inputs.id) + "；恢复动作 = 传合法候选 / 版本标识后重跑 diagram"] };
  }
  try {
    const modelIr = await extractDomainModel(inputs.repoDir, {
      ...(inputs.candidateId !== undefined && inputs.candidateId !== "" ? { candidateId: inputs.candidateId } : {}),
      ...(inputs.files !== undefined ? { files: inputs.files } : {}),
    });
    const verdict = checkModelInvariants(modelIr);
    if (!verdict.ok) {
      const problems = verdict.checks
        .filter((check) => !check.pass)
        .flatMap((check) => (check.problems.length > 0 ? check.problems : [check.name + " 不满足"]).map((problem) => check.id + " " + check.name + "：" + problem));
      return { ok: false, problems: problems.length > 0 ? problems : ["I2.16 九项模型不变量未通过；恢复动作 = 修正源码模型声明后重试"] };
    }
    const outDir = await artifactsDir(inputs.runDir);
    const filename = "domain-panorama-" + inputs.id + ".html";
    const target = await writeDiagramHtml(outDir, filename, {
      modelIr,
      title: "领域设计全景图（" + inputs.id + "）",
    });
    // 渲染确定性自检：同 IR 再渲染一次须字节级一致（renderDiagramHtml 纯函数契约）
    if (fs.readFileSync(target, "utf8") !== renderDiagramHtml({ modelIr, title: "领域设计全景图（" + inputs.id + "）" })) {
      return { ok: false, problems: ["领域图渲染确定性自检失败（同输入两次输出不一致）；恢复动作 = 检查入参是否含未固定值后重试"] };
    }
    return { ok: true, path: target, relativePath: "artifacts/" + filename };
  } catch (cause) {
    return { ok: false, problems: ["源码出图失败（I2.16 源码静态提取 / 渲染）：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = 按提取器或渲染器报错修正源码声明后重试"] };
  }
}

/**
 * baselineCommit 归一为 hash 串（字符串 / {hash} 对象两种登记形态通用；R2-CD-2 等值检查与 I1.25 祖先核用）。
 * @param {unknown} value
 * @returns {string}
 */
function baselineHashOf(value) {
  if (typeof value === "string") return value;
  return stringIdOf(value, "hash");
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdTransition(command, args, io) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  const machine = /** @type {import('../lib/types.d.ts').MachineName} */ (positional(positionals, 0, command.usage));
  const event = positional(positionals, 1, command.usage);
  const payload = payloadOf(flags);
  delete payload.currentState;
  // INJ-5：载荷里的 commit hash 字段入 git 操作 / 交付字段前核形态
  validatePayloadCommitHashes(payload, ["candidatesCommitHash", "baselineCommit", "commitHash"]);
  const context = await resolveRunContext();
  if (context === null && typeof payload.gateRecordId !== "string") {
    await transition(machine, event, payload);
  }
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）：" + command.usage);
  }
  const moved = await applyFlow(machine, event, { ...payload, runDir: context.runDir });
  // MPI-4 / SMW-8：交付到终态即释放单活跃登记（docs/3 §4.1 已交付 / 已放弃 时删）；与 cmdFinish 各自触发一次，释放幂等
  if (machine === "delivery" && (moved.to === "已交付" || moved.to === "已放弃")) {
    // R2-CD-10 / R2-SMW-4：已放弃 转移同步回写聚合 state 并落 abandonment（转移表条件「写 abandonment」，原话引用来自载荷）；
    // 原实现只写日志 / 视图，status 终态回退按聚合 state 判「未到终态而登记缺失」永久退 2。
    // schema 要求 已放弃 时 testArchiveCommitHash 在场且不得带 proof：尚未 archive writeback 的早期放弃不满足该约束，
    // 聚合不回写（status 经转移视图末态终态回退定位，见 resolveStatusRunContext）
    if (moved.to === "已放弃") {
      const deliveries = await readRecords(context.runDir, "Delivery");
      const latest = deliveries.length > 0 ? deliveries[deliveries.length - 1] : null;
      if (latest !== null && typeof latest === "object" && !Array.isArray(latest)) {
        const body = /** @type {Record<string, unknown>} */ (latest);
        const archiveHash = typeof body.testArchiveCommitHash === "string" ? body.testArchiveCommitHash : "";
        if (archiveHash.length > 0 && body.proof === undefined) {
          const quotesRaw = Array.isArray(payload.userQuoteRefs) ? payload.userQuoteRefs : [];
          const firstQuote = quotesRaw.find((entry) => typeof entry === "string" && entry.length > 0);
          await appendRecord(context.runDir, "Delivery", {
            ...body,
            state: "已放弃",
            abandonment: {
              fromState: moved.from,
              reason: typeof firstQuote === "string" && firstQuote.length > 0 ? firstQuote : "用户已放弃",
              userMessageRef: typeof payload.snapshotRef === "string" ? payload.snapshotRef : "",
              occurredAt: new Date().toISOString(),
            },
          });
        }
      }
    }
    await releaseActiveDelivery(process.cwd(), context.runDir);
  }
  io.stdout(JSON.stringify({ machine, from: moved.from, to: moved.to, logSeq: moved.logSeq, family: moved.family, roundVerdict: moved.roundVerdict ?? null }));
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
/** record 拒写的内核记录类型（INJ-3 / R2-INJ-2）：转移日志 / 门禁记录 / 执行尝试只经受控入口写入 */
const RECORD_FORBIDDEN_KINDS = Object.freeze(["TransitionLogEntry", "GateRecord", "CaseAttempt"]);

/** record 拒写类型的唯一受控入口文案（逐类型可操作） */
const RECORD_FORBIDDEN_ENTRY_OF = Object.freeze({
  TransitionLogEntry: "转移日志经 transition 受控写入",
  GateRecord: "门禁记录经 gate / finish 受控写入",
  CaseAttempt: "执行尝试只能由 runCase 命令产生并受控写入（I8.13 不可改）",
});

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdRecord(command, args, io) {
  const { positionals } = splitCommandArgs(command.name, args);
  const kind = /** @type {import('../lib/types.d.ts').RecordKind} */ (positional(positionals, 0, command.usage));
  // INJ-3 / R2-INJ-2：转移日志、门禁记录、执行尝试是事实源，唯一写入入口 = transition / gate / runCase；
  // record 直写 = 绕过证据核与受控载荷（伪造 通过 尝试进 finish 证据链、占位行长期占住防重入）
  if (RECORD_FORBIDDEN_KINDS.includes(kind)) {
    const soleEntry = Object.hasOwn(RECORD_FORBIDDEN_ENTRY_OF, kind) ? RECORD_FORBIDDEN_ENTRY_OF[/** @type {keyof typeof RECORD_FORBIDDEN_ENTRY_OF} */ (kind)] : "受控入口受控写入";
    throw new Error("用法错误（退出码 2）：record 拒绝 " + kind + "（唯一入口：" + soleEntry + "）：" + command.usage);
  }
  const json = positional(positionals, 1, command.usage);
  const { runDir } = await requireRunContext(command.usage);
  let body;
  try {
    body = JSON.parse(json);
  } catch {
    throw new Error("用法错误（退出码 2）：record 载荷不是合法 JSON：" + command.usage);
  }
  // OOB-7：非 null 对象校验（数组 / 原始值退 2），不给 schema 校验前的隐式炸点
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("用法错误（退出码 2）：record 载荷应为 JSON 对象（收到 " + (body === null ? "null" : Array.isArray(body) ? "数组" : typeof body) + "）：" + command.usage);
  }
  if (kind === "Delivery") {
    const deliveries = await readRecords(runDir, "Delivery");
    const existing = deliveries.length > 0 ? recordView(deliveries[deliveries.length - 1]).delegationTransitions : [];
    const incoming = Array.isArray(body.delegationTransitions) ? body.delegationTransitions : [];
    if (JSON.stringify(incoming) !== JSON.stringify(Array.isArray(existing) ? existing : [])) {
      throw new Error("用法错误（退出码 2）：record Delivery 不得改写 delegationTransitions（托管切换只经 transition 受控写入，I1.11；磁盘现值 " + String(Array.isArray(existing) ? existing.length : 0) + " 条 ≠ 载荷 " + String(incoming.length) + " 条）：" + command.usage);
    }
    // R4-5：delegatedHandlings 与 delegationTransitions 同款等值检查——R3-4 未处理核的「已处理」判定建立在
    // 该数组上，宿主经 record 直写追加 {handlingId:<红项 id>} 即可把活动红项从已处理集抹掉再走出阻塞行；
    // 托管处置与托管切换同为「只经受控入口写入」语义（delegated 类 transition post 写入，I1.8），字段级锁
    // 必须覆盖（schema 不改：schema/delivery.json items 约束留给后续批次）
    const existingHandlings = deliveries.length > 0 ? recordView(deliveries[deliveries.length - 1]).delegatedHandlings : [];
    const incomingHandlings = Array.isArray(body.delegatedHandlings) ? body.delegatedHandlings : [];
    if (JSON.stringify(incomingHandlings) !== JSON.stringify(Array.isArray(existingHandlings) ? existingHandlings : [])) {
      throw new Error("用法错误（退出码 2）：record Delivery 不得改写 delegatedHandlings（托管处置只经 delegated 类 transition 受控写入，I1.8 / R4-5；磁盘现值 " + String(Array.isArray(existingHandlings) ? existingHandlings.length : 0) + " 条 ≠ 载荷 " + String(incomingHandlings.length) + " 条）：" + command.usage);
    }
    // R2-CD-2 / R2-INJ-4 / R3-1：受保护字段级检查——磁盘现值非空时载荷必须带键且解析值全等（缺键 = 删字段，
    // 与改写同拒，堵「省略键两步绕过：先省略删基线再录 HEAD」）；现值为空时允许首次登记，但值解析后须为
    // 合法 hex commit hash（I1.13 基线一经解析永久锁定；runDir / taskRepo 登记后与磁盘现值绑定，放行改写 =
    // proof / diff 写到执行目录外任意路径、在他仓执行）
    const existingBody = deliveries.length > 0 ? recordView(deliveries[deliveries.length - 1]) : null;
    // R5-4：handlings 三道核（红项待处理全集 / 快照原话 / 设施类 userAction 限已修复环境）——record 是
    // 处理记录的唯一自由通道（user 类行只核转移载荷 userQuoteRefs，与 handlings 无关联），判定在 lib
    //（checkRecordedHandlings）只核新增条目，等值重录放行
    await checkRecordedHandlings(runDir, body.handlings, existingBody === null ? undefined : existingBody.handlings);
    const lockedBaseline = existingBody === null ? "" : baselineHashOf(existingBody.baselineCommit);
    if (lockedBaseline.length > 0) {
      if (baselineHashOf(body.baselineCommit) !== lockedBaseline) {
        throw new Error("用法错误（退出码 2）：record Delivery 不得改写或省略 baselineCommit（解析后永久锁定，I1.13；磁盘现值 " + JSON.stringify(lockedBaseline) + " ≠ 载荷解析值 " + JSON.stringify(baselineHashOf(body.baselineCommit)) + "，载荷缺键按空串比对必拒，R3-1）：" + command.usage);
      }
    } else if (body.baselineCommit !== undefined) {
      const firstHash = baselineHashOf(body.baselineCommit);
      if (!COMMIT_HASH_PATTERN.test(firstHash)) {
        throw new Error("用法错误（退出码 2）：record Delivery 首次登记 baselineCommit 须解析为 hex 小写 6–40 位 commit hash（字符串或 {hash} 形态，I1.13；实际：" + JSON.stringify(body.baselineCommit ?? null) + "，R3-1）：" + command.usage);
      }
    }
    for (const protectedKey of ["runDir", "taskRepo"]) {
      const currentValue = existingBody === null || typeof existingBody[protectedKey] !== "string" ? "" : /** @type {string} */ (existingBody[protectedKey]);
      if (currentValue.length > 0 && body[protectedKey] !== currentValue) {
        throw new Error("用法错误（退出码 2）：record Delivery 不得改写或省略 " + protectedKey + "（登记后与磁盘现值绑定，R2-INJ-4；磁盘现值 " + JSON.stringify(currentValue) + " ≠ 载荷 " + JSON.stringify(body[protectedKey] ?? null) + "，载荷缺键同拒，R3-1）：" + command.usage);
      }
    }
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
  const { positionals, flags } = splitCommandArgs(command.name, args);
  const kind = positional(positionals, 0, command.usage);
  if (!COMMIT_KINDS.includes(kind)) {
    throw new Error("用法错误（退出码 2）：commit 种类须为 " + COMMIT_KINDS.join(" / ") + " 之一，实际：" + kind);
  }
  const step = flags["--step"];
  if (typeof step !== "string" || step.length === 0) {
    throw new Error("用法错误（退出码 2）：commit 登记必带 --step（docs/4 §9.1 步骤号，如 4b / 13 / 18 / 停等）：" + command.usage);
  }
  // INJ-5：显式 --hash 入交付字段前核形态（防 --output 注入与选项误吞）
  const flaggedHash = flags["--hash"];
  if (flaggedHash !== undefined && (typeof flaggedHash !== "string" || !COMMIT_HASH_PATTERN.test(flaggedHash))) {
    throw new Error("用法错误（退出码 2）：--hash 须为 hex 小写 6–40 位 commit hash（如 a1b2c3d 或完整 40 位），实际：" + JSON.stringify(String(flaggedHash)) + "：" + command.usage);
  }
  const { runDir } = await requireRunContext(command.usage);
  const hash = typeof flaggedHash === "string" ? flaggedHash : await currentHead();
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

/**
 * CD-2：docs/3 §3.1 gate 行 20 阶段全集（唯一口径）→ 门禁记录 stage 词（schema GateStage 枚举）。
 * 词源 = docs/4 步骤表该步骤所在的交付状态（4b 在需求侧；6b–8b 在详细设计期；9 / 9a 在执行计划；11 停等；
 * 12–15 在开发与验收；15a 缺陷攻击；15b–18 验收收尾段）。
 * @type {Record<string, import('../lib/types.d.ts').GateStage>}
 */
const GATE_STAGE_SUPPORT = Object.freeze({
  "4b": "需求",
  "6b": "详细设计",
  "7a": "详细设计",
  "7i": "详细设计",
  "8b": "详细设计",
  "9": "执行计划",
  "9a": "执行计划",
  "11": "停等",
  "12": "开发",
  "12a": "开发",
  "13": "开发",
  "13b": "开发",
  "14": "开发",
  "15": "验收",
  "15a": "缺陷攻击",
  "15b": "验收",
  "16": "验收",
  "17": "验收",
  "17b": "验收",
  "18": "验收",
});

/** CD-2 / 0.16 W11(b) 已收编：cmdGate 机器判据已实现阶段全集（20 个 = GATE_STAGE_SUPPORT 全集；其中 17 个走 STAGE_JUDGES 判据模块，4b / 13 / 15b 走本文件原有判据函数） */
const GATE_IMPL_STAGES = Object.freeze(["4b", "6b", "7a", "7i", "8b", "9", "9a", "11", "12", "12a", "13", "13b", "14", "15", "15a", "15b", "16", "17", "17b", "18"]);

/** 遗留先例阶段（CD-2 判定 3a 不在 docs/3 §3.1 清单）：既有测试钉住 gate 3a 的 I2.13 负例行为（零改断言），
 * 故不在 GATE_STAGE_SUPPORT 中、仅作别名保留 judgeStage3a；删除它需先改既有测试，另立残余。 */
const GATE_LEGACY_STAGES = Object.freeze({ "3a": "需求" });

/**
 * 0.16 判据接线表（规格报告 §4.5 判据对象表）：阶段 → lib/gates 纯判据模块（17 个收编阶段）。
 * 与 GATE_IMPL_STAGES 的关系：GATE_IMPL_STAGES = 原有 4b / 13 / 15b ∪ STAGE_JUDGES 键（20 阶段全集），
 * 原有 4b / 13 / 15b（含遗留 3a）代码路径不动。值参声明为 never（底型）：各判据 ctx 具体类型在逆变位可赋值。
 * @type {Record<string, (ctx: never) => Promise<unknown>>}
 */
const STAGE_JUDGES = Object.freeze({
  "6b": judgeStage6b,
  "7a": judgeStage7a,
  "7i": judgeStage7i,
  "8b": judgeStage8b,
  "9": judgeStage9,
  "9a": judgeStage9a,
  "11": judgeStage11,
  "12": judgeStage12,
  "12a": judgeStage12a,
  "13b": judgeStage13b,
  "14": judgeStage14,
  "15": judgeStage15,
  "15a": judgeStage15a,
  "16": judgeStage16,
  "17": judgeStage17,
  "17b": judgeStage17b,
  "18": judgeStage18,
});

/**
 * 接线阶段的判红默认类别（RedItemCategory 枚举内取值）：判据 problems 只带聚合 failureClass，
 * 逐条类别无法从 problems[] 对齐，按阶段所在交付期给默认（详细设计 / 执行计划 / 停等 = 设计类；
 * 开发 / 缺陷攻击 / 验收 = 实现类）；evidence.failureClass = 设施错误时恒用「设施错误」
 * （writeGateRecord 据此把记录降为 result=设施错误，不判红不驱动交付状态，I1.21 / I1.24）。
 * @type {Record<string, "设计类" | "实现类">}
 */
const STAGE_RED_CATEGORY = Object.freeze({
  "6b": "设计类", "7a": "设计类", "7i": "设计类", "8b": "设计类", "9": "设计类", "9a": "设计类", "11": "设计类",
  "12": "实现类", "12a": "实现类", "13b": "实现类", "14": "实现类", "15": "实现类", "15a": "实现类",
  "16": "实现类", "17": "实现类", "17b": "实现类", "18": "实现类",
});

/**
 * 接线阶段 ctx 的聚合预读字段（键 = 阶段，值 = 字段名 → 记录种类）：字段名与判据模块 ctx 契约同名，
 * CLI 先读先填，payload 同名键优先（宿主可显式覆盖）；不在表内的阶段不预读——避免无关聚合损坏
 * 牵连本不依赖它的门禁。
 * @type {Record<string, Record<string, string>>}
 */
const STAGE_CTX_AGGREGATES = Object.freeze({
  "7i": Object.freeze({ design: "DetailedDesign" }),
  "9": Object.freeze({ plan: "ExecutionPlan" }),
});

/** 接线阶段的 case 记录视图预读字段（8b / 9 用 cases；9a 用 caseRecords——字段名随各判据 ctx 契约）。 @type {Record<string, "cases" | "caseRecords">} */
const STAGE_CTX_CASES_FIELD = Object.freeze({ "8b": "cases", "9": "cases", "9a": "caseRecords" });

/** 接线阶段其余按记录种类预读的 ctx 字段（checkRounds 供 7i 重检核对）。 @type {Record<string, Record<string, string>>} */
const STAGE_CTX_RECORD_FIELDS = Object.freeze({
  "7i": Object.freeze({ checkRounds: "CheckRound" }),
});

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
 * 0.16 判据接线：lib/gates 判据结果（{ pass, problems, evidence }）→ writeGateRecord 的红项清单。
 * pass = true → 空清单（记录走 通过）；失败按 evidence.failureClass 分流——设施错误逐条标「设施错误」
 * （writeGateRecord 据此降为 result=设施错误，退 2，不驱动交付状态），红项逐条标阶段默认类别
 * （STAGE_RED_CATEGORY，记录 result=判红，退 1）。批一模块（GateJudgement）的 evidence.items 带
 * 逐条 failureClass 与 ref，优先逐条映射；批二 / 批三（GateJudgeResult）problems 与聚合
 * failureClass 映射。结果字段与既有 GateRecord schema 一致（红项不产生「红项」这种表外类别）。
 * @param {string} stageKey
 * @param {unknown} judgement
 * @returns {RedItem[]}
 */
function gateJudgeToRedItems(stageKey, judgement) {
  const view = judgement !== null && typeof judgement === "object" && !Array.isArray(judgement) ? /** @type {Record<string, unknown>} */ (judgement) : {};
  if (view.pass === true) return [];
  const problems = Array.isArray(view.problems) ? /** @type {unknown[]} */ (view.problems).filter((entry) => typeof entry === "string") : [];
  const evidence = view.evidence !== null && typeof view.evidence === "object" && !Array.isArray(view.evidence) ? /** @type {Record<string, unknown>} */ (view.evidence) : {};
  const items = Array.isArray(evidence.items) ? /** @type {unknown[]} */ (evidence.items) : [];
  const redCategory = Object.hasOwn(STAGE_RED_CATEGORY, stageKey) ? STAGE_RED_CATEGORY[/** @type {keyof typeof STAGE_RED_CATEGORY} */ (stageKey)] : "实现类";
  const facility = evidence.failureClass === "设施错误";
  const fallbackRef = { kind: /** @type {"候选"} */ ("候选"), id: stageKey };
  /** @type {RedItem[]} */
  const redItems = [];
  for (const entry of items) {
    const item = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? /** @type {Record<string, unknown>} */ (entry) : {};
    const text = typeof item.problem === "string" ? item.problem : typeof problems[redItems.length] === "string" ? /** @type {string} */ (problems[redItems.length]) : "判据失败（无问题描述）";
    const category = item.failureClass === "设施错误" ? "设施错误" : redCategory;
    const refView = item.ref !== null && typeof item.ref === "object" && !Array.isArray(item.ref) ? /** @type {Record<string, unknown>} */ (item.ref) : {};
    const ref = typeof refView.kind === "string" && typeof refView.id === "string" ? { kind: /** @type {import('../lib/types.d.ts').RedItemRef["kind"]} */ (refView.kind), id: refView.id } : fallbackRef;
    redItems.push(redItemOf(stageKey, /** @type {import('../lib/types.d.ts').RedItemCategory} */ (category), text, ref));
  }
  for (let index = redItems.length; index < problems.length; index += 1) {
    redItems.push(redItemOf(stageKey, facility ? "设施错误" : /** @type {import('../lib/types.d.ts').RedItemCategory} */ (redCategory), /** @type {string} */ (problems[index]), fallbackRef));
  }
  return redItems;
}

/**
 * 0.16 判据接线：构造 lib/gates 判据模块的 ctx（CLI 只做接线不判定，docs/3 §一）。payload
 * （--payload JSON）为宿主显式输入；聚合预读字段按 STAGE_CTX_AGGREGATES / STAGE_CTX_CASES_FIELD
 * 补齐且 payload 同名键优先；repoDir / runDir / inputFingerprint 恒由 CLI 产出（不信任 payload 伪造
 * 运行位置）；typecheckCommand 走 RunCliOptions 注入位（与 4b 同款覆盖语义）。
 * @param {string} stageKey
 * @param {{ runDir: string; repoDir: string; payload: Record<string, unknown>; options?: { typecheckCommand?: string; caseTimeoutMs?: number } }} inputs
 * @returns {Promise<Record<string, unknown>>}
 */
async function buildStageJudgeCtx(stageKey, inputs) {
  const head = await currentHead();
  /** @type {Record<string, unknown>} */
  const ctx = { ...inputs.payload };
  const aggregateFields = Object.hasOwn(STAGE_CTX_AGGREGATES, stageKey) ? STAGE_CTX_AGGREGATES[/** @type {keyof typeof STAGE_CTX_AGGREGATES} */ (stageKey)] : {};
  for (const [field, kind] of Object.entries(aggregateFields)) {
    if (ctx[field] === undefined) ctx[field] = await readAggregateHead(inputs.runDir, /** @type {import('../lib/types.d.ts').RecordKind} */ (/** @type {unknown} */ (kind)));
  }
  const casesField = Object.hasOwn(STAGE_CTX_CASES_FIELD, stageKey) ? STAGE_CTX_CASES_FIELD[/** @type {keyof typeof STAGE_CTX_CASES_FIELD} */ (stageKey)] : undefined;
  if (casesField !== undefined && ctx[casesField] === undefined) {
    ctx[casesField] = await readRecords(inputs.runDir, "Case");
  }
  const recordFields = Object.hasOwn(STAGE_CTX_RECORD_FIELDS, stageKey) ? STAGE_CTX_RECORD_FIELDS[/** @type {keyof typeof STAGE_CTX_RECORD_FIELDS} */ (stageKey)] : {};
  for (const [field, kind] of Object.entries(recordFields)) {
    if (ctx[field] === undefined) ctx[field] = await readRecords(inputs.runDir, /** @type {import('../lib/types.d.ts').RecordKind} */ (/** @type {unknown} */ (kind)));
  }
  ctx.repoDir = inputs.repoDir;
  ctx.runDir = inputs.runDir;
  if (inputs.options !== undefined && typeof inputs.options.typecheckCommand === "string" && inputs.options.typecheckCommand.length > 0) {
    ctx.typecheckCommand = inputs.options.typecheckCommand;
  }
  ctx.inputFingerprint = { head: head ?? "", changedFiles: [] };
  await enrichStageJudgeCtx(stageKey, ctx, inputs);
  return ctx;
}

/**
 * 0.16 判据接线：9a / 13b 真实数据自动补齐（payload 同名键优先，缺省才从任务仓 / 执行目录推导）。
 * @param {string} stageKey
 * @param {Record<string, unknown>} ctx
 * @param {{ runDir: string; repoDir: string; payload: Record<string, unknown> }} inputs
 * @returns {Promise<void>}
 */
async function enrichStageJudgeCtx(stageKey, ctx, inputs) {
  if (stageKey === "9a") await enrichStage9aCtx(ctx, inputs);
  if (stageKey === "13b") await enrichStage13bCtx(ctx, inputs);
}

/**
 * 执行计划节点集（units 的 nodeId / 组 nodes 并集，去重保序）。
 * @param {Record<string, unknown>} plan
 * @returns {string[]}
 */
function planNodeIdsOf(plan) {
  /** @type {string[]} */
  const ids = [];
  for (const raw of listView(plan.units)) {
    const unit = recordView(raw);
    if (typeof unit.nodeId === "string" && unit.nodeId.length > 0) ids.push(unit.nodeId);
    for (const node of listView(unit.nodes)) if (typeof node === "string" && node.length > 0) ids.push(node);
  }
  return [...new Set(ids)];
}

/**
 * 需求条目 id（Requirement.statedGoals[].requirementId，与 lib/proof.mjs 同源口径）。
 * @param {Record<string, unknown>} requirement
 * @returns {string[]}
 */
function statedRequirementIdsOf(requirement) {
  /** @type {string[]} */
  const ids = [];
  for (const raw of listView(requirement.statedGoals)) {
    const id = stringIdOf(recordView(raw), "requirementId");
    if (id.length > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * case 记录 → 预估认可值映射（caseId → estimatedMs，已过终审 sync 落盘的值）。
 * @param {unknown[]} cases
 * @returns {Record<string, number>}
 */
function approvedMsMapOf(cases) {
  /** @type {Record<string, number>} */
  const map = {};
  for (const record of cases) {
    const view = recordView(record);
    const caseId = stringIdOf(view, "caseId");
    if (caseId !== "" && typeof view.estimatedMs === "number" && Number.isFinite(view.estimatedMs)) map[caseId] = view.estimatedMs;
  }
  return map;
}

/**
 * case 记录 → 骨架作者映射（首个含 shellAuthors 的记录，供 syncCases 预演组装）。
 * @param {unknown[]} cases
 * @returns {Array<Record<string, unknown>> | undefined}
 */
function shellAuthorsOf(cases) {
  for (const record of cases) {
    const authors = listView(recordView(record).shellAuthors).map((entry) => recordView(entry));
    if (authors.length > 0) return authors;
  }
  return undefined;
}

/**
 * 交付基线 → HEAD 改动文件集（9a 改动范围测试圈定输入；无基线 / 无 HEAD = 空集）。
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<string[]>}
 */
async function changedFilesSinceBaseline(runDir, repoDir) {
  try {
    const delivery = await readAggregateHead(runDir, "Delivery");
    const baselineBody = recordView(delivery).baselineCommit;
    const baseline = typeof baselineBody === "string" ? baselineBody : typeof recordView(baselineBody).hash === "string" ? /** @type {string} */ (recordView(baselineBody).hash) : "";
    const head = await currentHead();
    if (baseline === "" || head === null) return [];
    return (await diffNameStatus(baseline, head, repoDir)).map((entry) => entry.path);
  } catch {
    return [];
  }
}

/**
 * gate 9a 真实数据补齐：CASE_META 静态解析、执行计划节点集、已接住需求、预估认可值、
 * 改动文件集、syncCases 预演（规格 §4.2 第 1 项：9a 前必跑 sync-cases，预演问题在判据里判红）。
 * @param {Record<string, unknown>} ctx
 * @param {{ runDir: string; repoDir: string }} inputs
 * @returns {Promise<void>}
 */
async function enrichStage9aCtx(ctx, inputs) {
  const { runDir, repoDir } = inputs;
  const sourceFiles = walkSourceFiles(repoDir).map((file) => path.relative(repoDir, file));
  if (ctx.caseMeta === undefined && sourceFiles.length > 0) {
    const extracted = extractCaseMeta(sourceFiles, { repoDir });
    /** @type {Record<string, unknown>} */
    const caseMeta = {};
    for (const entry of extracted.entries) caseMeta[entry.caseId] = entry;
    ctx.caseMeta = caseMeta;
  }
  if (ctx.planNodeIds === undefined) {
    const plan = await readAggregateHead(runDir, "ExecutionPlan");
    if (plan !== null) {
      const ids = planNodeIdsOf(plan);
      if (ids.length > 0) ctx.planNodeIds = ids;
    }
  }
  if (ctx.requirementIds === undefined) {
    const requirement = await readAggregateHead(runDir, "Requirement");
    if (requirement !== null) ctx.requirementIds = statedRequirementIdsOf(requirement);
  }
  if (ctx.approvedMsByCaseId === undefined) {
    ctx.approvedMsByCaseId = approvedMsMapOf(await readRecords(runDir, "Case"));
  }
  if (ctx.changedFiles === undefined) {
    ctx.changedFiles = await changedFilesSinceBaseline(runDir, repoDir);
  }
  if (ctx.syncDryRun === undefined && sourceFiles.length > 0) {
    try {
      const cases = await readRecords(runDir, "Case");
      const scanResult = await scanMarkers(repoDir, { filePaths: sourceFiles });
      ctx.syncDryRun = await syncCases({
        runDir,
        repoDir,
        sourceFiles,
        scanResult,
        adapter: jsTsAdapter,
        estimatedMsMap: approvedMsMapOf(cases),
        shellAuthors: shellAuthorsOf(cases),
        dryRun: true,
      });
    } catch (cause) {
      ctx.syncDryRun = { ok: false, problems: ["sync-cases 预演设施故障：" + (cause instanceof Error ? cause.message : String(cause))] };
    }
  }
}

/**
 * gate 13b 真实数据补齐：结构基线（9a 落盘的 records/design-baseline.json 结构哈希表）。
 * @param {Record<string, unknown>} ctx
 * @param {{ runDir: string }} inputs
 * @returns {Promise<void>}
 */
async function enrichStage13bCtx(ctx, inputs) {
  if (ctx.structureBaselineStructure !== undefined) return;
  try {
    const baseline = readDesignBaseline(path.join(inputs.runDir, "records", "design-baseline.json"));
    ctx.structureBaselineStructure = baseline.structureHashes;
  } catch {
    // 基线不在场：保持既有文本基线通道（payload 提供 structureBaseline，否则按缺输入设施错误）
  }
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
 * 落门禁执行记录（MPI-7 + ATB-1 + R2-CD-1）：gateId = "g-<序号>-<阶段号>"，自动铸号与 appendRecord 同源
 * （nextSequence 扫描 g-<n>-<slug>.json 形态；latestExistingSequence 对该形态恒 0 → 恒 g-1-<阶段> 覆盖上一条），
 * 同阶段每次执行递增份号 + existsSync 撞名防重（I1.7 每道门禁每次执行一条，追加式门禁历史不可覆盖）；
 * 调用方显式给 id 时撞名追加序号后缀。落盘前核：墙钟超预算（I1.24）与基线不在链（I1.25，R2-CD-7）
 * 均为设施错误红项（不判红、不自动重试）；红项含设施错误 / 环境阻塞类别 → result = 设施错误（R2-CD-6，I1.21）。
 * @param {string} runDir
 * @param {string} repoDir
 * @param {string} stageKey
 * @param {import('../lib/types.d.ts').GateStage} stageWord
 * @param {RedItem[]} redItems
 * @param {number} startedAt
 * @param {{ gateId?: string; forcedResult?: "设施错误" }} [options]
 * @returns {Promise<{ path: string; gateId: string; result: "通过" | "判红" | "设施错误"; redItems: RedItem[] }>}
 */
async function writeGateRecord(runDir, repoDir, stageKey, stageWord, redItems, startedAt, options) {
  const budgets = /** @type {Record<string, number>} */ (GATE_WALL_BUDGET_MS);
  const budgetMs = Object.hasOwn(budgets, stageKey) ? budgets[stageKey] : budgets["default"];
  const gatesDir = path.join(runDir, "run", "gates");
  /** @type {string} */
  let gateId;
  const explicitId = typeof options?.gateId === "string" && options.gateId.length > 0 ? options.gateId : "";
  if (explicitId !== "") {
    gateId = explicitId;
    for (let suffix = 2; fs.existsSync(path.join(gatesDir, gateId + ".json")); suffix += 1) {
      gateId = explicitId + "-" + String(suffix);
    }
  } else {
    let seq = await nextSequence(gatesDir, "g-");
    gateId = "g-" + String(seq) + "-" + stageKey;
    while (fs.existsSync(path.join(gatesDir, gateId + ".json"))) {
      seq += 1;
      gateId = "g-" + String(seq) + "-" + stageKey;
    }
  }
  const head = await currentHead();
  const delivery = await readAggregateHead(runDir, "Delivery");
  const baseline = baselineHashOf(recordView(delivery).baselineCommit);
  /** @type {ChangedFileEntry[]} */
  let changedFiles = [];
  /** @type {RedItem[]} */
  const gateRedItems = [];
  if (baseline.length > 0 && head !== null && baseline !== head) {
    // R2-CD-7（I1.25 每次门禁）：以基线做 diff 前核基线在当前 HEAD 历史链上；不为真 = 设施错误红项，不产出无意义改动集
    let anchored = false;
    try {
      anchored = await isAncestor(baseline, head, repoDir);
    } catch (cause) {
      gateRedItems.push(redItemOf(stageKey, "设施错误", "基线在链核失败（I1.25）：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = 核对任务仓 git 状态与交付 baselineCommit 后重跑 gate " + stageKey, { kind: "候选", id: "records/delivery.json#baselineCommit" }));
    }
    if (!anchored) {
      gateRedItems.push(redItemOf(stageKey, "设施错误", "基线不在当前 HEAD 历史链上（I1.25 每次门禁核），改动集指纹不产出：baselineCommit=" + baseline + "；恢复动作 = 用户经 I1.10 作废当前交付后重开并在步骤 2 重新指定基线", { kind: "候选", id: "records/delivery.json#baselineCommit" }));
    } else {
      changedFiles = await diffNameStatus(baseline, head, repoDir);
    }
  }
  const wallMs = Date.now() - startedAt;
  /** @type {"通过" | "判红" | "设施错误"} */
  let result = options?.forcedResult === "设施错误" ? "设施错误" : redItems.length > 0 ? "判红" : "通过";
  let items = [...redItems, ...gateRedItems];
  // ATB-1（I1.24）：门禁自身耗时超登记预算 = 设施错误（不判红、不自动重试），红项类别 = 设施错误
  if (wallMs > budgetMs) {
    result = "设施错误";
    items = [redItemOf(stageKey, "设施错误", "恢复动作 = 核对本机负载后重跑 gate；门禁墙钟 " + String(wallMs) + "ms 超预算 " + String(budgetMs) + "ms（I1.24 技能常量），设施错误不判红、不自动重试", { kind: "候选", id: stageKey })];
  }
  // R2-CD-6（I1.21）：判据产出的设施错误 / 环境阻塞红项 → result=设施错误（不判红；recordEvidence 只认
  // 通过 / 判红 记录驱动转移，设施错误记录不充当转移证据），调用方按 result 退 2
  if (result !== "设施错误" && items.some((item) => item.category === "设施错误" || item.category === "环境阻塞")) {
    result = "设施错误";
  }
  await appendRecord(runDir, "GateRecord", {
    gateId,
    stage: stageWord,
    result,
    duration: { wallMs, budgetMs },
    redItems: items,
    inputFingerprint: { head: head ?? "", changedFiles },
  });
  return { path: path.join(gatesDir, gateId + ".json"), gateId, result, redItems: items };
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
  // ATB-3：类型检查走 lib 结构化调用（runTypecheck），不再 cli 自拼 spawnSync——命令起不来 / 超时是设施错误，
  // 抛给 cmdGate 分类（I1.21 幂等重试 → 设施错误记录退 2），不再判成设计类类型红项；
  // facilityError / timeout 字段由并行批次增量加入，防御式读取（缺字段 = 走既有返回形态）
  const check = await runTypecheck({ command: typecheckCommand, cwd: repoDir, stage: "需求" });
  const checkView = /** @type {{ facilityError?: unknown; timeout?: unknown; redItems?: RedItem[] }} */ (/** @type {unknown} */ (check));
  if (checkView.facilityError === true || checkView.timeout === true) {
    throw new Error("设施错误（退出码 2）：类型检查执行设施错误（超时或 runner 起不来）：命令 " + typecheckCommand + "；恢复动作 = 核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令后重跑 gate 4b");
  }
  return Array.isArray(checkView.redItems) ? checkView.redItems : [];
}

/** I6.4 层末集成六项判据（docs/1 §3.5 / docs/3 §3.4，枚举口径固定） */
const LAYER_INTEGRATION_ITEMS = Object.freeze(["类型检查", "引用图接缝", "互斥资源", "组末合并", "跨节点 case 实测", "本层 case 无 已超预估"]);

/**
 * CD-2 gate 13 真判据（I6.4）：读当前 planId 最新执行计划的 Development.integrations——
 * 按 payload.layer（缺省取最新一条 integration）取集成记录，核存在 ∧ 六项判据逐项 result ∈ {通过, 不适用(带理由)}
 * ∧ evidenceRef 经 resolveRef 可解析；不满足 = 判红（红项逐条带类别与恢复动作）。
 * @param {string} runDir
 * @param {Record<string, unknown>} payload gate --payload（layer / planId 可选）
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage13(runDir, payload) {
  const development = await readAggregateHead(runDir, "Development");
  if (development === null) {
    return [redItemOf("13", "实现类", "先完成层末集成记录（record Development 的 integrations，I6.4 六项判据逐项落 L103）再重跑 gate 13", { kind: "节点", id: "records/development.json" })];
  }
  const integrations = listView(development.integrations).map((entry) => recordView(entry));
  if (integrations.length === 0) {
    return [redItemOf("13", "实现类", "Development 聚合无 integrations（I6.4：层末集成记录缺失 = 未集成）——完成层末集成并登记后再重跑 gate 13", { kind: "节点", id: "records/development.json#integrations" })];
  }
  // 当前 planId = 最新执行计划（docs/3 §4.2 plans/；能算多少算多少：无计划记录时不按 planId 收窄，红项注明）
  const plans = await readRecords(runDir, "ExecutionPlan");
  const latestPlan = plans.length > 0 ? recordView(plans[plans.length - 1]) : null;
  const latestPlanId = stringIdOf(latestPlan, "planId");
  let pool = integrations;
  if (latestPlanId.length > 0) {
    pool = integrations.filter((entry) => stringIdOf(entry, "planId") === latestPlanId);
    if (pool.length === 0) {
      return [redItemOf("13", "实现类", "当前执行计划 " + latestPlanId + " 下无层末集成记录（I6.4）——完成本计划层末集成后再重跑 gate 13", { kind: "节点", id: "records/development.json#integrations" })];
    }
  }
  const requestedLayer = typeof payload.layer === "number" ? payload.layer : null;
  const target = requestedLayer === null
    ? pool[pool.length - 1]
    : pool.filter((entry) => entry.layer === requestedLayer).slice(-1)[0];
  if (target === undefined) {
    return [redItemOf("13", "实现类", "层 " + String(requestedLayer) + " 无层末集成记录（I6.4：该层不得已集成）——完成该层组末合并并登记后再重跑 gate 13", { kind: "节点", id: "records/development.json#integrations" })];
  }
  const criteria = Array.isArray(target.criteria) ? target.criteria : [];
  /** @type {RedItem[]} */
  const redItems = [];
  for (const expectedItem of LAYER_INTEGRATION_ITEMS) {
    const entry = criteria.map((item) => recordView(item)).find((item) => item.item === expectedItem);
    if (entry === undefined) {
      redItems.push(redItemOf("13", "实现类", "层末集成记录缺判据「" + expectedItem + "」（I6.4 六项判据须逐项落 L103）——补齐集成记录后重跑 gate 13", { kind: "节点", id: stringIdOf(target, "recordId") || "records/development.json#integrations" }));
      continue;
    }
    const result = typeof entry.result === "string" ? entry.result : "";
    if (result !== "通过" && result !== "不适用") {
      redItems.push(redItemOf("13", "实现类", "判据「" + expectedItem + "」result = " + (result === "" ? "（缺）" : result) + " ∉ {通过, 不适用}（I6.4）——修复该判据对应产物后重跑 gate 13", { kind: "节点", id: stringIdOf(target, "recordId") || "records/development.json#integrations" }));
      continue;
    }
    if (result === "不适用" && isNonEmptyString(entry.notApplicableReason) === false) {
      redItems.push(redItemOf("13", "实现类", "判据「" + expectedItem + "」result = 不适用但缺 notApplicableReason（不适用须带理由，I6.4）——补齐后重跑 gate 13", { kind: "节点", id: stringIdOf(target, "recordId") || "records/development.json#integrations" }));
      continue;
    }
    const evidenceRef = typeof entry.evidenceRef === "string" ? entry.evidenceRef : "";
    if (evidenceRef.length === 0) {
      redItems.push(redItemOf("13", "实现类", "判据「" + expectedItem + "」缺 evidenceRef（I6.4 判据须带证据引用）——补齐后重跑 gate 13", { kind: "节点", id: stringIdOf(target, "recordId") || "records/development.json#integrations" }));
      continue;
    }
    try {
      await resolveRef(runDir, evidenceRef);
    } catch {
      redItems.push(redItemOf("13", "实现类", "判据「" + expectedItem + "」evidenceRef 悬空（引用不可解析）：" + evidenceRef + "——补齐证据产物或修正引用后重跑 gate 13", { kind: "节点", id: evidenceRef }));
    }
  }
  // R2-CD-3（I6.4）：机器可核三项补真实核，不得只核自登记形态。
  // ① 类型检查：判据证据指向宿主聚合记录（自指）= 红（I6.4 类型检查记录 = 指向门禁执行记录，docs/1 L370）；
  //    引用的记录带 result 且 ≠ 通过 = 红；run/gates 里提交点类型检查门禁（gateId 含 -4b/-6b/-7a/-7i/-8b）
  //    最新一条 result ≠ 通过 = 红
  const typecheckEntry = criteria.map((item) => recordView(item)).find((item) => item.item === "类型检查");
  const typecheckResult = typecheckEntry === undefined ? "" : typeof typecheckEntry.result === "string" ? typecheckEntry.result : "";
  if (typecheckEntry !== undefined && typecheckResult === "通过") {
    const typecheckEvidence = typeof typecheckEntry.evidenceRef === "string" ? typecheckEntry.evidenceRef : "";
    if (typecheckEvidence.startsWith("records/")) {
      redItems.push(redItemOf("13", "实现类", "判据「类型检查」evidenceRef 指向宿主聚合记录（自登记形态，不可机器核，I6.4 类型检查记录 = 指向门禁执行记录）：" + typecheckEvidence + "——改为引用类型检查门禁执行记录后重跑 gate 13", { kind: "节点", id: typecheckEvidence }));
    } else if (typecheckEvidence.length > 0) {
      let resolved = null;
      try {
        resolved = await resolveRef(runDir, typecheckEvidence);
      } catch {
        resolved = null; // 悬空已由上方逐项核判红，此处只做结果核
      }
      const resolvedResult = typeof recordView(resolved).result === "string" ? /** @type {string} */ (recordView(resolved).result) : null;
      if (resolvedResult !== null && resolvedResult !== "通过") {
        redItems.push(redItemOf("13", "实现类", "判据「类型检查」引用的记录最新结果 = " + resolvedResult + " ≠ 通过（I6.4 类型检查 = 通过）——类型检查转绿后更新集成记录再重跑 gate 13", { kind: "节点", id: typecheckEvidence }));
      }
    }
    const gatesForTypecheck = await readRecords(runDir, "GateRecord");
    const latestTypecheckGate = gatesForTypecheck.filter((gate) => /-(4b|6b|7a|7i|8b)(-\d+)?$/.test(stringIdOf(gate, "gateId"))).at(-1);
    if (latestTypecheckGate !== undefined && stringIdOf(latestTypecheckGate, "result") !== "通过") {
      redItems.push(redItemOf("13", "实现类", "提交点类型检查门禁最新记录结果 = " + (stringIdOf(latestTypecheckGate, "result") || "（缺）") + " ≠ 通过（I6.4 / I3.15）——修复类型错误重新 commit 并重跑提交点类型检查门禁后重跑 gate 13", { kind: "候选", id: stringIdOf(latestTypecheckGate, "gateId") }));
    }
  }
  // ② 跨节点 case 实测 + ③ 无 已超预估：design 与最新执行计划在场时，把 case.nodeId 映射到层后逐 case 核——
  //    跨节点 / 端到端 case 须有 result=通过 的尝试在场（I6.4 跨节点 case 实测），任何本层 case 不得有
  //    cpuMs > estimatedMs 的已超预估尝试（I6.4 ②⑥ / I8.8）；映射不了（无设计 / 无计划 / 节点不在当前份）不硬造红项
  const designForCases = await readAggregateHead(runDir, "DetailedDesign");
  const casePlans = await readRecords(runDir, "ExecutionPlan");
  const caseLatestPlan = casePlans.length > 0 ? recordView(casePlans[casePlans.length - 1]) : null;
  if (designForCases !== null && caseLatestPlan !== null) {
    const nodesForCases = effectiveNodes(/** @type {import('../lib/types.d.ts').DetailedDesign} */ (/** @type {unknown} */ (designForCases)), /** @type {import('../lib/types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (caseLatestPlan)));
    const allCases = (await readRecords(runDir, "Case")).map((entry) => recordView(entry));
    const attemptsForCases = await readRecords(runDir, "CaseAttempt");
    /** @type {Array<Record<string, unknown>>} */
    const layerCases = [];
    for (const caseRecord of allCases) {
      const nodeId = stringIdOf(caseRecord, "nodeId");
      if (nodeId.length === 0) continue;
      let layer = null;
      try {
        layer = nodeLayer(nodesForCases, nodeId);
      } catch {
        continue; // 节点不在当前份生效节点集（旧份 case）——不归属本层
      }
      if (layer === target.layer) layerCases.push(caseRecord);
    }
    for (const caseRecord of layerCases) {
      const caseId = stringIdOf(caseRecord, "caseId");
      const caseAttempts = attemptsForCases.filter((entry) => stringIdOf(entry, "caseId") === caseId);
      const scope = stringIdOf(caseRecord, "scope");
      if ((scope === "跨节点" || scope === "端到端") && !caseAttempts.some((entry) => stringIdOf(entry, "result") === "通过")) {
        redItems.push(redItemOf("13", "实现类", "跨节点 case " + caseId + " 无 result=通过 的实测尝试在场（I6.4 跨节点 case 实测 = 该层全部跨节点 case 有效尝试通过）——runCase 实测转绿后重跑 gate 13", { kind: "case", id: caseId }));
      }
      const estimatedMs = numOf(caseRecord.estimatedMs);
      const overBudget = estimatedMs > 0 ? caseAttempts.find((entry) => numOf(recordView(entry).cpuMs) > estimatedMs) : undefined;
      if (overBudget !== undefined) {
        redItems.push(redItemOf("13", "实现类", "case " + caseId + " 存在已超预估尝试：cpuMs " + String(numOf(recordView(overBudget).cpuMs)) + " > 预估 " + String(estimatedMs) + "（I6.4 本层 case 无 已超预估 / I8.8）——优化实现或按耗时协商改预估后重跑 gate 13", { kind: "case", id: caseId }));
      }
    }
  }
  return redItems;
}

/**
 * B4 显式不做路径提取（R2-CD-4）：从否定约束描述提取路径片段并归一——去尾部 glob 与分隔符后与禁改路径集合
 * 精确 / 前缀比对；支持三种写法：`path/**`（前缀匹配）、含中文 / 非 ASCII 段路径、仓根文件（无 /）。
 * @param {string} description
 * @returns {string[]}
 */
function exclusionPathsOf(description) {
  /** @type {string[]} */
  const paths = [];
  for (const matched of description.matchAll(/[^\s"'`，。；：、！（）【】「」『』,;:!()\[\]]+/gu)) {
    const raw = matched[0];
    if (!raw.includes("/") && !raw.includes(".")) continue;
    const normalized = raw.replace(/[*]+$/, "").replace(/[/]+$/, "");
    if (normalized.length === 0 || paths.includes(normalized)) continue;
    paths.push(normalized);
  }
  return paths;
}

/**
 * CD-1 gate 15b 真判据（docs/3 §3.4 设计对照核验行）：
 * B4 = diffNameStatus(baseline→HEAD) ∩ 显式不做路径（Requirement 聚合 constraints 否定项，docs/1 L15 约束归需求聚合持有）非空 → 红项（列出触碰路径）；
 * B5 = 各层最新 integration.commitHash 的 git diff --name-only 改动清单，按 I9.6 公式核偏离（能算多少算多少，数据缺失 = 红项注明缺什么，不得静默绿）；
 * I9.6 完整性 = 最新 designConformance 轮存在 ∧ 五核验项覆盖 ∧ 每条偏离有裁决，缺 = 红项（模型一致性）。
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage15b(runDir, repoDir) {
  /** @type {RedItem[]} */
  const redItems = [];
  // B4：显式不做路径集 = Requirement 聚合 constraints（否定项）；聚合缺失 = 模型一致性红（不静默绿）
  const requirement = await readAggregateHead(runDir, "Requirement");
  if (requirement === null) {
    redItems.push(redItemOf("15b", "模型一致性", "需求聚合缺失，B4 显式不做路径集无从取得（约束归需求聚合持有，docs/1 L15）——先 record Requirement 登记 constraints 后重跑 gate 15b", { kind: "需求条目", id: "records/requirement.json" }));
  }
  /** @type {string[]} */
  const exclusionPaths = [];
  for (const entry of listView(requirement === null ? undefined : requirement.constraints)) {
    const constraint = recordView(entry);
    if (constraint.form !== "否定" || typeof constraint.description !== "string") continue;
    for (const exclusionPath of exclusionPathsOf(constraint.description)) {
      if (!exclusionPaths.includes(exclusionPath)) exclusionPaths.push(exclusionPath);
    }
  }
  const delivery = await readAggregateHead(runDir, "Delivery");
  const baselineBody = recordView(delivery).baselineCommit;
  const baseline = typeof baselineBody === "string" ? baselineBody : typeof recordView(baselineBody).hash === "string" ? /** @type {string} */ (recordView(baselineBody).hash) : null;
  const head = await currentHead();
  if (baseline === null || head === null) {
    redItems.push(redItemOf("15b", "模型一致性", "交付聚合缺 baselineCommit 或任务仓无 HEAD，B4 改动集 diff 无基线——先 init 锁基线（I1.13）后重跑 gate 15b", { kind: "候选", id: "records/delivery.json#baselineCommit" }));
  } else if (exclusionPaths.length > 0) {
    // R2-CD-7（I1.25 每次门禁）：B4 改动集 diff 前核基线在链；不为真 = 设施错误红项，不产出无意义改动集
    let baselineAnchored = baseline === head;
    if (!baselineAnchored) {
      try {
        baselineAnchored = await isAncestor(baseline, head, repoDir);
      } catch (cause) {
        redItems.push(redItemOf("15b", "设施错误", "B4 基线在链核失败（I1.25）：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = 核对任务仓 git 状态与交付 baselineCommit 后重跑 gate 15b", { kind: "候选", id: "records/delivery.json#baselineCommit" }));
      }
    }
    if (baselineAnchored) {
      const changed = await diffNameStatus(baseline, head, repoDir);
      for (const entry of changed) {
        const hit = exclusionPaths.find((exclusionPath) => entry.path === exclusionPath || entry.path.startsWith(exclusionPath + "/") || exclusionPath.startsWith(entry.path + "/"));
        if (hit !== undefined) {
          redItems.push(redItemOf("15b", "实现类", "恢复动作 = 还原对显式不做路径的改动 " + entry.path + "（B4 改动集 ∩ 显式不做路径 = 红，I9.6：触碰一律实现偏离）后重跑 gate 15b", { kind: "断言改动", id: entry.path }));
        }
      }
    } else {
      redItems.push(redItemOf("15b", "设施错误", "基线不在当前 HEAD 历史链上（I1.25 每次门禁核），B4 改动集 diff 不执行：baselineCommit=" + baseline + "；恢复动作 = 用户经 I1.10 作废当前交付后重开并在步骤 2 重新指定基线", { kind: "候选", id: "records/delivery.json#baselineCommit" }));
    }
  }
  // B5（I9.6）：各层最新层末集成 commitHash 快照对比——当前结构事实 = 对该 commit 的 git diff --name-only（I1.22）
  const development = await readAggregateHead(runDir, "Development");
  const integrations = listView(development === null ? undefined : development.integrations).map((entry) => recordView(entry));
  const design = await readAggregateHead(runDir, "DetailedDesign");
  const plans = await readRecords(runDir, "ExecutionPlan");
  const latestPlan = plans.length > 0 ? recordView(plans[plans.length - 1]) : null;
  const nodes = /** @type {Array<Record<string, unknown>>} */ (/** @type {unknown} */ (design === null ? [] : effectiveNodes(/** @type {import('../lib/types.d.ts').DetailedDesign} */ (/** @type {unknown} */ (design)), /** @type {import('../lib/types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (latestPlan)))));
  if (development === null || integrations.length === 0) {
    redItems.push(redItemOf("15b", "模型一致性", "B5 层末快照对比缺数据：Development.integrations 不在场（层末集成记录 = 快照点，I9.6 / L103）——完成层末集成登记后重跑 gate 15b", { kind: "节点", id: "records/development.json#integrations" }));
  } else if (design === null || latestPlan === null) {
    redItems.push(redItemOf("15b", "模型一致性", "B5 层末快照对比缺数据：详细设计 / 最新执行计划不在场（当前份节点集与后续层必动文件无从取得，I9.6）——补齐记录后重跑 gate 15b", { kind: "候选", id: "records/design.json" }));
  } else {
    const latestByLayer = new Map();
    for (const integration of integrations) {
      if (typeof integration.layer !== "number") continue;
      latestByLayer.set(integration.layer, integration);
    }
    const nodeIdsByLayer = new Map();
    for (const node of nodes) {
      const layer = nodeLayer(/** @type {import('../lib/types.d.ts').NodeDeclaration[]} */ (/** @type {unknown} */ (nodes)), String(node.nodeId));
      const bucket = nodeIdsByLayer.get(layer);
      if (bucket === undefined) nodeIdsByLayer.set(layer, [String(node.nodeId)]);
      else bucket.push(String(node.nodeId));
    }
    const filesByLayer = new Map();
    for (const node of nodes) {
      const layer = nodeLayer(/** @type {import('../lib/types.d.ts').NodeDeclaration[]} */ (/** @type {unknown} */ (nodes)), String(node.nodeId));
      const paths = ["requiredTouchFiles", "newModules"].flatMap((key) => listView(recordView(node)[key]).map((entry) => stringIdOf(entry, "path"))).filter((entry) => entry.length > 0);
      const bucket = filesByLayer.get(layer);
      if (bucket === undefined) filesByLayer.set(layer, new Set(paths));
      else for (const entry of paths) bucket.add(entry);
    }
    for (const [layer, integration] of [...latestByLayer.entries()].sort((a, b) => a[0] - b[0])) {
      const commitHash = typeof integration.commitHash === "string" ? integration.commitHash : "";
      if (commitHash.length === 0) {
        redItems.push(redItemOf("15b", "模型一致性", "B5：层 " + String(layer) + " 最新层末集成记录缺 commitHash（快照点缺失，I9.6 / L103）——补齐集成记录后重跑 gate 15b", { kind: "节点", id: stringIdOf(integration, "recordId") || "records/development.json#integrations" }));
        continue;
      }
      if (!COMMIT_HASH_PATTERN.test(commitHash)) {
        // R2-INJ-1：记录来源引用入 git 前核 hash 形态（--output= 等选项注入），非法 = 该层红项，不进 diff 命令
        const shown = commitHash.length > 40 ? commitHash.slice(0, 40) + "…" : commitHash;
        redItems.push(redItemOf("15b", "模型一致性", "B5：层 " + String(layer) + " 最新层末集成记录 commitHash 非 hex 小写 6–40 位 hash 形态（" + JSON.stringify(shown) + "），拒绝进 git diff（INJ-1 选项注入）——修正集成记录 commitHash 后重跑 gate 15b", { kind: "节点", id: stringIdOf(integration, "recordId") || "records/development.json#integrations" }));
        continue;
      }
      const diff = spawnSync("git", ["diff", "--name-only", commitHash], { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (diff.error !== undefined && diff.error !== null) {
        throw new Error("设施错误（退出码 2）：B5 层末快照对比 git diff 失败（commit " + commitHash + "）：" + diff.error.message + "；恢复动作 = 核对任务仓 git 状态后重跑 gate 15b");
      }
      const changedFiles = (diff.stdout ?? "").split("\n").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      if (changedFiles.length === 0) continue;
      const layerNodeIds = nodeIdsByLayer.get(layer) ?? [];
      const currentPlanNodeIds = new Set((/** @type {Array<Record<string, unknown>>} */ (/** @type {unknown} */ (effectiveNodes(/** @type {import('../lib/types.d.ts').DetailedDesign} */ (/** @type {unknown} */ (design)), /** @type {import('../lib/types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (latestPlan)))))).map((/** @type {Record<string, unknown>} */ node) => String(node.nodeId)));
      const layerStillInPlan = layerNodeIds.some((/** @type {string} */ nodeId) => currentPlanNodeIds.has(nodeId));
      if (layerStillInPlan) continue;
      const laterFiles = new Set();
      for (const [laterLayer, laterNodeIds] of nodeIdsByLayer.entries()) {
        if (laterLayer <= layer) continue;
        for (const nodeId of laterNodeIds) {
          const node = nodes.find((entry) => String(entry.nodeId) === nodeId);
          const paths = node === undefined ? [] : ["requiredTouchFiles", "newModules"].flatMap((key) => listView(recordView(node)[key]).map((entry) => stringIdOf(entry, "path")));
          for (const entry of paths) if (entry.length > 0) laterFiles.add(entry);
        }
      }
      const stray = changedFiles.filter((entry) => !laterFiles.has(entry));
      if (stray.length > 0) {
        redItems.push(redItemOf("15b", "实现类", "B5 跨层再偏离：层 " + String(layer) + " 已不在当前份节点集，但相对其层末快照 " + commitHash.slice(0, 12) + "… 仍有未覆盖改动（I9.6 公式）：" + stray.join(", ") + "——还原改动或按实现偏离裁决后重跑 gate 15b", { kind: "断言改动", id: stray[0] }));
      }
    }
  }
  // I9.6 完整性：最新 designConformance 轮存在 ∧ 五核验项覆盖 ∧ 每条偏离有裁决
  const acceptance = await readAggregateHead(runDir, "Acceptance");
  const conformanceRecords = listView(acceptance === null ? undefined : acceptance.designConformance).map((entry) => recordView(entry));
  const latestConformance = conformanceRecords.length > 0 ? conformanceRecords[conformanceRecords.length - 1] : null;
  if (latestConformance === null) {
    redItems.push(redItemOf("15b", "模型一致性", "缺设计对照记录（designConformance，I9.6：每次进入验收必须有一条覆盖 B1–B5）——完成 15b 设计对照核验登记后重跑 gate 15b", { kind: "候选", id: "records/acceptance.json#designConformance" }));
  } else {
    const covered = new Set(listView(latestConformance.items).map((entry) => stringIdOf(entry, "item")));
    for (const expected of ["B1 模型层", "B2 接口层", "B3 流程层", "B4 节点边界", "B5 跨层再偏离"]) {
      if (!covered.has(expected)) {
        redItems.push(redItemOf("15b", "模型一致性", "设计对照记录缺核验项「" + expected + "」（I9.6 五核验项须全覆盖，每项至少零偏离或有偏离清单）——补齐后重跑 gate 15b", { kind: "候选", id: "records/acceptance.json#designConformance" }));
      }
    }
    const deviations = [];
    for (const item of listView(latestConformance.items)) {
      for (const deviation of listView(recordView(item).deviations)) deviations.push(recordView(deviation));
    }
    const rulings = listView(latestConformance.rulings).map((entry) => recordView(entry));
    const ruledDeviations = new Set(rulings.map((ruling) => JSON.stringify(ruling.deviation)));
    for (const deviation of deviations) {
      if (!ruledDeviations.has(JSON.stringify(deviation))) {
        redItems.push(redItemOf("15b", "模型一致性", "设计对照偏离缺裁决（偏离位置 " + stringIdOf(recordView(deviation.location), "file") + "，I9.6：每条偏离必须有裁决 ∈ {实现偏离, 设计该改, 允许偏离}）——裁决后重跑 gate 15b", { kind: "候选", id: stringIdOf(recordView(deviation.location), "file") }));
      }
    }
  }
  // 0.16 AST 结构对比核（structure-rep）：records/design-baseline.json 在场才核（9a 未跑 = 无基线，登记跳过不阻断既有判据）；
  // 结构基线外改动且未登记 AssertionChange = 实现类红；已登记且未被 16 打回（state ≠ 已打回）的断言差异豁免，
  // 16 裁决接受后把差异纳入基线（更新 records/design-baseline.json）即复检绿。
  const structureBaselinePath = path.join(runDir, "records", "design-baseline.json");
  /** @type {import('../lib/design-baseline.mjs').DesignBaseline | null} */
  let designBaseline = null;
  try {
    designBaseline = readDesignBaseline(structureBaselinePath);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (!message.includes("读不到")) {
      redItems.push(redItemOf("15b", "设施错误", "结构基线读取失败（" + message + "）；恢复动作 = 按当前算法重建 records/design-baseline.json 后重跑 gate 15b", { kind: "候选", id: "records/design-baseline.json" }));
    }
  }
  if (designBaseline !== null) {
    try {
      const bundle = resolveRepoTs(repoDir);
      const baselinePaths = Object.keys(designBaseline.structureHashes);
      const current = structureHashesOfWorktree(repoDir, baselinePaths, bundle);
      const registeredFiles = await registeredAssertionFiles(runDir);
      for (const filePath of current.missing) {
        redItems.push(redItemOf("15b", "实现类", "结构基线文件缺失（" + filePath + "，基线含该文件但仓内已不存在）——AST 结构对比核；恢复动作 = 恢复该文件，或经修订重建结构基线后重跑 gate 15b", { kind: "断言改动", id: filePath }));
      }
      const structureDiff = compareStructure(designBaseline.structureHashes, current.hashes);
      for (const entry of structureDiff.changed) {
        if (entry.reason === "missing") continue;
        if (registeredFiles.has(entry.path)) continue;
        redItems.push(redItemOf("15b", "实现类", "结构基线外改动未登记断言差异（" + entry.path + "，" + entry.reason + "）——AST 结构对比核：函数体填充不改变结构哈希，此处是签名 / 断言 / 状态机表级改动；恢复动作 = 还原该改动，或经 gate 15 登记 AssertionChange（16 裁决接受后更新 records/design-baseline.json）再重跑 gate 15b", { kind: "断言改动", id: entry.path }));
      }
    } catch (cause) {
      redItems.push(redItemOf("15b", "设施错误", "结构对比设施故障（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 核对任务仓源文件在场与 typescript 可解析后重跑 gate 15b", { kind: "候选", id: "records/design-baseline.json" }));
    }
  }
  return redItems;
}

/**
 * 已登记且未被 16 打回的断言差异文件集（Acceptance.changes 的 testFile，state ≠ 已打回）。
 * @param {string} runDir
 * @returns {Promise<Set<string>>}
 */
async function registeredAssertionFiles(runDir) {
  /** @type {Set<string>} */
  const files = new Set();
  try {
    const acceptance = await readAggregateHead(runDir, "Acceptance");
    for (const raw of listView(acceptance === null ? undefined : acceptance.changes)) {
      const change = recordView(raw);
      if (typeof change.testFile === "string" && change.testFile.length > 0 && change.state !== "已打回") files.add(change.testFile);
    }
  } catch {
    // Acceptance 聚合未在场 = 零登记，结构改动一律不豁免
  }
  return files;
}

/**
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<RedItem[]>}
 */
async function judgeStage19(runDir, repoDir, /** @type {string} */ currentHash) {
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

  // CD-9 cli 接线：不做候选级 / 种类级预滤——全量 rounds 交给 checkRoundVerdict（重检记录由 lib 侧 I7.8 按层合并参与判定），
  // key 按 checkKind 语境传齐（详细设计检查 → candidateId；planId / layer 留空由 query 忽略）
  const designRounds = listView(design === null ? undefined : design.rounds).map((entry) => recordView(entry));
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
 * CD-4 / ATB-1 cmdGate 失败分类：judge 抛错按消息分类——非「用法错误」即设施错误类（IO / 记录缺失 / 引用悬空），
 * 幂等重试一次（I1.21）仍失败 → 写 result='设施错误' 门禁记录 + 设施错误红项 + 退 2（不判红，不驱动交付状态）；
 * 判据不满足 = result='判红' + 红项 + 退 1；墙钟超预算在 writeGateRecord 落盘前拦（ATB-1，退 2）。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string; caseTimeoutMs?: number }} [options]
 * @returns {Promise<number>}
 */
async function cmdGate(command, args, io, options) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  const stageKey = positional(positionals, 0, command.usage);
  const payload = payloadOf(flags);
  validatePayloadCommitHashes(payload, ["candidatesCommitHash", "commitHash", "attemptStartHead", "cleanupBaseCommit", "deliveryBaseCommit"]);
  const docStageWord = Object.hasOwn(GATE_STAGE_SUPPORT, stageKey) ? GATE_STAGE_SUPPORT[/** @type {keyof typeof GATE_STAGE_SUPPORT} */ (stageKey)] : undefined;
  const legacyStageWord = Object.hasOwn(GATE_LEGACY_STAGES, stageKey) ? GATE_LEGACY_STAGES[/** @type {keyof typeof GATE_LEGACY_STAGES} */ (stageKey)] : undefined;
  const stageWord = docStageWord ?? legacyStageWord;
  if (stageWord === undefined) {
    throw new Error("用法错误（退出码 2）：gate 阶段须 ∈ docs/3 §3.1 的 20 阶段（" + Object.keys(GATE_STAGE_SUPPORT).join(" / ") + "）：实际：" + stageKey);
  }
  // 0.16 W11(b) 已收编：20 阶段全部在 GATE_IMPL_STAGES；17 个新阶段走 wiredJudge，4b / 13 / 15b 走原有分支
  const wiredJudge = Object.hasOwn(STAGE_JUDGES, stageKey) ? STAGE_JUDGES[/** @type {keyof typeof STAGE_JUDGES} */ (stageKey)] : undefined;
  if (docStageWord !== undefined && !GATE_IMPL_STAGES.includes(stageKey)) {
    throw new Error("用法错误（退出码 2）：gate " + stageKey + " 的机器判据未收编（已实现阶段：" + GATE_IMPL_STAGES.join(" / ") + "）：" + command.usage);
  }
  let context;
  try {
    context = await requireRunContext(command.usage);
  } catch (e) {
    // 无执行目录 = 重试与落记录都无从谈起，直接设施错误退 2
    throwFacility(e, "定位执行目录失败");
  }
  const repoDir = process.cwd();
  const startedAt = Date.now();
  const runJudge = /** @returns {Promise<RedItem[]>} */ () => {
    const runDir = /** @type {{ runDir: string }} */ (context).runDir;
    if (stageKey === "3a") return judgeStage3a(runDir);
    if (stageKey === "4b") return judgeStage4b(runDir, repoDir, options);
    if (stageKey === "13") return judgeStage13(runDir, payload);
    if (stageKey === "15b") return judgeStage15b(runDir, repoDir);
    // 0.16 判据接线（STAGE_JUDGES 阶段）：构造 ctx → 判据模块判定 → 统一转红项 → 走 writeGateRecord 落盘
    return buildStageJudgeCtx(stageKey, { runDir, repoDir, payload, options }).then((ctx) => /** @type {(ctx: Record<string, unknown>) => Promise<unknown>} */ (wiredJudge)(ctx)).then((judgement) => gateJudgeToRedItems(stageKey, judgement));
  };
  let redItems;
  try {
    redItems = await runJudge();
  } catch (first) {
    if (first instanceof Error && first.message.startsWith("用法错误")) throw first;
    // I1.21：设施错误幂等重试一次（门禁判定只读，重试安全）
    try {
      redItems = await runJudge();
    } catch (second) {
      const message = second instanceof Error ? second.message : String(second);
      if (second instanceof Error && message.startsWith("用法错误")) throw second;
      const facilityItems = [redItemOf(stageKey, "设施错误", "恢复动作 = 修复设施问题后重跑 gate " + stageKey + "（I1.21：设施错误不驱动交付状态，自动重试一次仍失败）：" + message, { kind: "候选", id: stageKey })];
      const facilityWritten = await writeGateRecord(/** @type {{ runDir: string }} */ (context).runDir, repoDir, stageKey, stageWord, facilityItems, startedAt, { forcedResult: "设施错误" });
      io.stderr("✗ 门禁设施错误（" + stageKey + "，重试一次仍失败）：门禁执行记录（result=设施错误，不判红）：" + facilityWritten.path);
      for (const item of facilityWritten.redItems) {
        io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
      }
      return 2;
    }
  }
  const written = await writeGateRecord(/** @type {{ runDir: string }} */ (context).runDir, repoDir, stageKey, stageWord, redItems, startedAt, { gateId: typeof payload.gateId === "string" ? payload.gateId : undefined });
  if (written.result === "设施错误") {
    // ATB-1 / R2-CD-6：墙钟超预算或红项含设施错误 / 环境阻塞类别 → result=设施错误 + 退 2（I1.21 / I1.24，不驱动交付状态）
    io.stderr("✗ 门禁设施错误（" + stageKey + "，设施错误不判红、不驱动交付状态，I1.21 / I1.24）：门禁执行记录：" + written.path);
    for (const item of written.redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 2;
  }
  if (redItems.length > 0) {
    io.stderr("✗ 门禁判红（" + stageKey + "）：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of written.redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 1;
  }
  if (stageKey === "6b" || stageKey === "8b") {
    // 清理门禁通过：候选级指纹回执（磁盘 records/candidate-fingerprints.json + stdout JSON 行）
    try {
      const fingerprintLine = await echoCandidateFingerprints(/** @type {{ runDir: string }} */ (context).runDir, repoDir);
      if (fingerprintLine !== null) io.stdout(fingerprintLine);
    } catch (cause) {
      io.stderr("候选指纹落盘失败（门禁已通过，指纹为附加证据）：" + (cause instanceof Error ? cause.message : String(cause)));
    }
  }
  io.stdout(written.path);
  return 0;
}

/**
 * 结构化结果分类（MPI-5 / MPI-6 + ATB-5）：只认 executor 的结构化字段，不再 stderr 正则猜——
 * spawnFailed → 执行错误（设施类，退 2）；timedOut → 超时（退 1）；cpuRawMs = null → 执行错误（计量缺失，设施类，退 2）；
 * exitCode = 0 → judgeHardLimit（D49 硬拦截，NaN 安全：非有限 cpu 视作计量缺失）不拦截才通过；其余 → 断言失败。
 * @param {{ exitCode: number | null; timedOut: boolean; spawnFailed: boolean; cpuRawMs: number | null; cpuMs: number }} run
 * @returns {{ result: "通过" | "断言失败" | "超时" | "执行错误"; code: 0 | 1 | 2; facility: boolean; hardLimitBlocked: boolean; hardLimitReason: string }}
 */
export function classifyCaseRun(run) {
  if (run.spawnFailed) return { result: "执行错误", code: 2, facility: true, hardLimitBlocked: false, hardLimitReason: "" };
  if (run.timedOut) return { result: "超时", code: 1, facility: false, hardLimitBlocked: false, hardLimitReason: "" };
  if (run.cpuRawMs === null || !Number.isFinite(run.cpuRawMs)) return { result: "执行错误", code: 2, facility: true, hardLimitBlocked: false, hardLimitReason: "" };
  if (run.exitCode === 0) {
    const verdict = judgeHardLimit(run.cpuRawMs);
    return { result: verdict.blocked ? "断言失败" : "通过", code: verdict.blocked ? 1 : 0, facility: false, hardLimitBlocked: verdict.blocked, hardLimitReason: verdict.reason };
  }
  return { result: "断言失败", code: 1, facility: false, hardLimitBlocked: false, hardLimitReason: "" };
}

/**
 * 单 case 预估候选（ATB-5）：档案里有该命令的最新成功样本 → 用之；否则用登记预估值（只读参考，不改登记）。
 * @param {string} repoDir
 * @param {Record<string, unknown>} caseRecord
 * @returns {Promise<{ estimatedMs: number; source: string }>}
 */
async function resolveCaseEstimate(repoDir, caseRecord) {
  const registered = numOf(caseRecord.estimatedMs);
  const command = typeof caseRecord.command === "string" ? caseRecord.command : "";
  let archive = null;
  try {
    archive = await readTestArchive(repoDir);
  } catch {
    archive = null;
  }
  const guess = await estimateSuite(archive, command);
  if (guess.source.startsWith("archive:")) return { estimatedMs: guess.estimatedMs, source: guess.source };
  return { estimatedMs: registered > 0 ? registered : guess.estimatedMs, source: registered > 0 ? "case.estimatedMs（登记预估值，档案无匹配成功样本）" : guess.source };
}

/**
 * 跑单个 case：占位行（MPI-2 / SMW-10 防重入依据）→ 真实执行 → 完成行（同 attemptId，结果如实）。
 * @param {string} runDir
 * @param {Record<string, unknown>} caseRecord
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ caseTimeoutMs?: number }} [options]
 * @returns {Promise<{ code: number; result: string }>}
 */
async function runOneCase(runDir, caseRecord, io, options) {
  const caseId = stringIdOf(caseRecord, "caseId");
  const caseCommand = typeof caseRecord.command === "string" ? caseRecord.command : "";
  const attemptId = "attempt-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2);
  const startedAt = new Date().toISOString();
  const head = await currentHead();
  const codeHash = await contentHash("HEAD", process.cwd());
  // 占位行（MPI-2）：result 缺省（schema 可选），pid = 本进程；I8.13 防重入与 status 建议结案都读它
  await appendRecord(runDir, "CaseAttempt", {
    attemptId,
    caseId,
    startedAt,
    headAtStart: head ?? "",
    codeHash,
    triggerSource: "runCase 命令",
    command: caseCommand,
    pid: CURRENT_PID,
  });
  const attemptPath = path.join(runDir, "run", "attempts", caseId + ".jsonl");
  /** @type {Awaited<ReturnType<typeof runCaseProcess>>} */
  let run;
  try {
    run = await runCaseProcess(caseCommand, { cwd: SKILL_ROOT, timeoutMs: typeof options?.caseTimeoutMs === "number" && Number.isFinite(options.caseTimeoutMs) ? options.caseTimeoutMs : DEFAULT_CASE_TIMEOUT_MS });
  } catch (cause) {
    // 参数错误（timeout 非法）= 设施错误；完成行照落（结果如实），再抛给 runCli 退 2
    await appendRecord(runDir, "CaseAttempt", {
      attemptId, caseId, startedAt, headAtStart: head ?? "", codeHash, triggerSource: "runCase 命令", command: caseCommand, pid: CURRENT_PID,
      result: "执行错误", cpuMs: 0, wallMs: 0, finishedAt: new Date().toISOString(),
    });
    io.stdout(attemptPath);
    throw new Error("设施错误（退出码 2）：case 进程启动参数错误：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  const verdict = classifyCaseRun(run);
  const estimate = await resolveCaseEstimate(process.cwd(), caseRecord);
  // SMW-10 过期核：执行期间 HEAD 前进 → 本次尝试过期（结果不可信）
  const headNow = await currentHead();
  const expired = (head ?? "") !== (headNow ?? "");
  const result = expired ? "过期" : verdict.result;
  /** @type {Record<string, unknown>} */
  const completion = {
    attemptId,
    caseId,
    startedAt,
    headAtStart: head ?? "",
    codeHash,
    triggerSource: "runCase 命令",
    command: caseCommand,
    pid: CURRENT_PID,
    result,
    cpuMs: run.cpuMs,
    wallMs: run.wallMs,
    finishedAt: new Date().toISOString(),
    estimatedMs: estimate.estimatedMs,
    estimateSource: estimate.source,
    headAtEnd: headNow ?? "",
  };
  if (run.cpuNote !== "") completion.cpuNote = run.cpuNote;
  if (verdict.hardLimitBlocked || verdict.hardLimitReason !== "") completion.hardLimitReason = verdict.hardLimitReason;
  await appendRecord(runDir, "CaseAttempt", completion);
  io.stdout(attemptPath);
  if (expired) {
    io.stderr("✗ 红项：case " + caseId + " attempt " + attemptId + " 过期（执行期间 HEAD 自 " + String(head ?? "").slice(0, 12) + " 前进至 " + String(headNow ?? "").slice(0, 12) + "，结果不可信，I8.3 只认最新且哈希匹配的尝试）；恢复动作 = 在当前 HEAD 重跑 runCase");
    return { code: 1, result };
  }
  if (verdict.facility) {
    io.stderr("✗ 设施错误：case " + caseId + " result=" + verdict.result + "（" + (run.spawnFailed ? "runner 起不来（spawn 失败）" : "CPU 计量缺失（times 未输出或进程组残留）") + "）；恢复动作 = " + (run.spawnFailed ? "核对执行环境 shell 可用后重跑 runCase" : "重跑 runCase；连续出现则核对 runner 基线与执行环境") + "；已如实落 attempt 行（含 cpuNote）");
    return { code: 2, result };
  }
  if (verdict.result === "超时") {
    io.stderr("✗ 红项：case " + caseId + " 超时（只认 executor timedOut，已按进程组终止）；恢复动作 = 优化实现或按耗时协商改预估后重跑 runCase");
    return { code: 1, result };
  }
  return { code: verdict.code, result };
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ caseTimeoutMs?: number }} [options]
 * @returns {Promise<number>}
 */
async function cmdRunCase(command, args, io, options) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  const rawCaseIds = positional(positionals, 0, command.usage);
  // ATB-5：逗号分隔多 caseId → 层内并发池（CONCURRENCY），资源键冲突对串行
  const caseIds = [...new Set(rawCaseIds.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
  if (caseIds.length === 0) {
    throw new Error("用法错误（退出码 2）：runCase 至少需要一个 caseId：" + command.usage);
  }
  // 0.16 候选共存期（规格 §3.6）：--candidate 按候选上下文筛 case 记录——记录顶层 candidateId 字段
  // 或复合键编码前缀（"<candidateId>__<caseId>"）二者其一命中即入集；不传 = 默认行为不变
  // （全部记录按 caseId 精确匹配，候选维度不过滤，13b / UC2 既有路径不受影响）。
  const candidateId = typeof flags["--candidate"] === "string" && flags["--candidate"].length > 0 ? flags["--candidate"] : "";
  if (candidateId !== "" && !jsTsAdapter.candidateSuffixPattern.candidateId.test(candidateId)) {
    throw new Error("用法错误（退出码 2）：--candidate 须为候选 id（全小写字母开头，^[a-z][a-z0-9]{0,15}$），实际：" + candidateId);
  }
  const { runDir } = await requireRunContext(command.usage);
  let cases;
  try {
    cases = await readRecords(runDir, "Case");
  } catch (e) {
    throwFacility(e, "读取 case 记录失败");
  }
  const wanted = /** @type {Record<string, unknown>[]} */ ([]);
  const missing = [];
  /** @type {Map<string, string[]>} */
  const candidateHints = new Map();
  for (const caseId of caseIds) {
    const sameCase = cases.filter((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && (candidateId === ""
      ? (/** @type {Record<string, unknown>} */ (entry)).caseId === caseId
      : candidateContextOf(entry) === candidateId && pureCaseIdOf(entry) === caseId));
    const caseRecord = sameCase[0];
    if (caseRecord === undefined) {
      missing.push(caseId);
      // 规格 §3.6：候选共存期不默认猜——传错 / 未传候选时列出该 caseId 已登记的候选上下文
      if (candidateId !== "") {
        const hints = [...new Set(cases
          .filter((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && pureCaseIdOf(entry) === caseId)
          .map((entry) => candidateContextOf(entry))
          .filter((context) => context !== ""))];
        if (hints.length > 0) candidateHints.set(caseId, hints);
      }
      continue;
    }
    wanted.push(/** @type {Record<string, unknown>} */ (caseRecord));
  }
  if (missing.length > 0) {
    if (candidateHints.size > 0) {
      const hintLines = [...candidateHints.entries()].map(([caseId, hints]) => "  - case " + caseId + " 在候选上下文 " + hints.join(" / ") + " 有登记；恢复动作 = --candidate 指定其一后重跑（不默认猜，规格 §3.6）");
      io.stderr("✗ 红项：--candidate " + candidateId + " 下未命中 case " + [...candidateHints.keys()].join(", ") + " 的登记：\n" + hintLines.join("\n"));
      return 1;
    }
    io.stderr("✗ 红项：case " + missing.join(", ") + " 未登记——runCase 是唯一触发入口，未登记 case 不执行、不落 CaseAttempt（docs/3 §3.1）；恢复动作 = 先经 record Case 登记该 case 再重跑");
    return 1;
  }
  for (const caseRecord of wanted) {
    if (typeof caseRecord.command !== "string" || caseRecord.command.length === 0) {
      throw new Error("设施错误（退出码 2）：case 记录缺 command 字段（记录层校验拒过占位，疑似手改）：" + stringIdOf(caseRecord, "caseId"));
    }
  }
  // I8.13 防重入 / R3-5：同 caseId 的占位行按 attemptId 配对完成行判定（与 status 的 inFlightAttemptHints
  // 同一口径）——占位行已有同 attemptId 完成行（result 在场）= 已结案，不再拦同进程重跑（验收全量重跑 I9.7、
  // 修复后重跑）；仅未配对占位行且 pid 存活才判在途退 2；pid 不存活 = 中断残留，放行新执行
  const priorAttempts = await readRecords(runDir, "CaseAttempt");
  const completedAttemptIds = new Set(priorAttempts.filter((entry) => recordView(entry).result !== undefined).map((entry) => stringIdOf(entry, "attemptId")));
  const inFlight = wanted.filter((caseRecord) => {
    const caseId = stringIdOf(caseRecord, "caseId");
    return priorAttempts.some((entry) => {
      const body = recordView(entry);
      return body.result === undefined && !completedAttemptIds.has(stringIdOf(body, "attemptId")) && stringIdOf(body, "caseId") === caseId && typeof body.pid === "number" && pidAlive(/** @type {number} */ (body.pid));
    });
  });
  if (inFlight.length > 0) {
    io.stderr("✗ 红项：case " + inFlight.map((entry) => stringIdOf(entry, "caseId")).join(", ") + " 已有进行中的尝试未回填结果（I8.13 防重入，占位行 pid 存活）；恢复动作 = 等该尝试收尾或核对 run/attempts 残留后重跑");
    return 2;
  }
  // 资源键（I5.6）：生效节点的 resourceKeys；冲突 case 串成链，链间才进并发池
  const design = await readAggregateHead(runDir, "DetailedDesign");
  const nodes = /** @type {Array<Record<string, unknown>>} */ (/** @type {unknown} */ (design === null ? [] : effectiveNodes(/** @type {import('../lib/types.d.ts').DetailedDesign} */ (/** @type {unknown} */ (design)), /** @type {import('../lib/types.d.ts').ExecutionPlan} */ (/** @type {unknown} */ (null)))));
  const keysOf = (/** @type {Record<string, unknown>} */ caseRecord) => {
    const nodeId = stringIdOf(caseRecord, "nodeId");
    const node = nodeId === "" ? undefined : nodes.find((entry) => String(entry.nodeId) === nodeId);
    return node === undefined ? [] : listView(recordView(node).resourceKeys).filter((entry) => typeof entry === "string");
  };
  // I5.6 / ATB-4：资源键冲突链 = 冲突图连通分量（R2-ATB-4）：与多条链都冲突的桥接成员把链迭代合并，
  // 互斥才不失效（贪心 find 只并入首条命中链，星形 / 分叉形态会拆散互斥）；链内串行、链间才进并发池。
  const chains = resourceConflictChains(wanted.map((caseRecord) => {
    const entry = { record: caseRecord, keys: keysOf(caseRecord) };
    return { entry, keys: entry.keys };
  }));
  const results = await runWithConcurrency(chains.map((chain) => async () => {
    /** @type {Array<{ code: number; result: string }>} */
    const outputs = [];
    for (const member of chain) outputs.push(await runOneCase(runDir, member.record, io, options));
    return outputs;
  }), CONCURRENCY);
  const codes = results.flat().map((entry) => entry.code);
  return codes.length > 0 ? Math.max(...codes) : 0;
}

/**
 * case 记录的候选上下文（规格 §3.6 复合主键）：顶层 candidateId 字段优先，缺省按复合键编码的
 * caseId 前缀（"<candidateId>__<caseId>"，lib/case-sync 落盘形态）识别；纯 caseId 正式记录返回空串。
 * @param {unknown} entry
 * @returns {string}
 */
function candidateContextOf(entry) {
  const top = stringIdOf(entry, "candidateId");
  if (top !== "") return top;
  const caseId = stringIdOf(entry, "caseId");
  const separator = caseId.indexOf("__");
  return separator === -1 ? "" : caseId.slice(0, separator);
}

/**
 * case 记录的纯 caseId（规格 §3.6 永久键）：候选共存期复合键编码 "<candidateId>__<caseId>" 剥掉
 * 候选前缀后还原；无候选上下文的记录原样返回。
 * @param {unknown} entry
 * @returns {string}
 */
function pureCaseIdOf(entry) {
  const recordCaseId = stringIdOf(entry, "caseId");
  const context = candidateContextOf(entry);
  return context !== "" && recordCaseId.startsWith(context + "__") ? recordCaseId.slice(context.length + 2) : recordCaseId;
}

/**
 * JSON 值 flag 解析（sync-cases 的 --estimates / --authors）：缺失返回 null；非法 JSON 或类型不符
 * = 用法错误退 2。
 * @param {Record<string, string | boolean>} flags
 * @param {string} name
 * @param {"object" | "array"} kind
 * @param {string} expect
 * @returns {Record<string, unknown> | Array<Record<string, unknown>> | null}
 */
function jsonFlagOf(flags, name, kind, expect) {
  const raw = flags[name];
  if (typeof raw !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("用法错误（退出码 2）：" + name + " 不是合法 JSON");
  }
  const shaped = kind === "object"
    ? parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    : Array.isArray(parsed);
  if (!shaped) {
    throw new Error("用法错误（退出码 2）：" + name + " 应为 " + expect);
  }
  return /** @type {Record<string, unknown> | Array<Record<string, unknown>>} */ (parsed);
}

/**
 * sync-cases（规格 §3.6 case 记录唯一生成链，0.16 接线）：读源码 CASE_META → syncCases 全量预演 →
 * --apply 才落盘（安全默认：无 --apply 只预演不写任何盘）。estimates / authors 是宿主侧输入
 * （耗时终审认可值与骨架作者记录不在执行目录记录里），经 JSON flag 传入；缺失时 syncCases 判红
 * 并给出恢复动作，不猜测。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdSyncCases(command, args, io) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：sync-cases 不收位置参数：" + command.usage);
  const candidateId = typeof flags["--candidate"] === "string" && flags["--candidate"].length > 0 ? flags["--candidate"] : "";
  if (candidateId !== "" && !jsTsAdapter.candidateSuffixPattern.candidateId.test(candidateId)) {
    throw new Error("用法错误（退出码 2）：--candidate 须为候选 id（全小写字母开头，^[a-z][a-z0-9]{0,15}$），实际：" + candidateId);
  }
  const estimates = /** @type {Record<string, unknown> | null} */ (jsonFlagOf(flags, "--estimates", "object", "caseId → 毫秒的 JSON 对象（终审认可值）"));
  const authors = /** @type {Array<Record<string, unknown>> | null} */ (jsonFlagOf(flags, "--authors", "array", "[{ platform, sessionId }] 的 JSON 数组（骨架作者会话记录）"));
  const { runDir } = await requireRunContext(command.usage);
  const repoDir = process.cwd();
  const sourceFiles = walkSourceFiles(repoDir).map((file) => path.relative(repoDir, file));
  if (sourceFiles.length === 0) {
    io.stderr("✗ 红项：仓内无可扫描源文件（walkSourceFiles 零命中），CASE_META 无从读起；恢复动作 = 核对当前目录是否任务仓根、骨架源文件已落盘后重跑 sync-cases");
    return 1;
  }
  const scanResult = await scanMarkers(repoDir);
  const report = await syncCases({
    runDir,
    repoDir,
    sourceFiles,
    scanResult,
    adapter: jsTsAdapter,
    candidateId: candidateId === "" ? undefined : candidateId,
    estimatedMsMap: estimates ?? undefined,
    shellAuthors: authors ?? undefined,
    dryRun: flags["--apply"] !== true,
  });
  const mode = flags["--apply"] === true ? "落盘" : "预演（加 --apply 才写）";
  if (!report.ok) {
    io.stderr("✗ sync-cases 判红（" + mode + "，未写任何盘）：问题 " + String(report.problems.length) + " 条");
    for (const problem of report.problems) io.stderr("  - " + problem);
    return 1;
  }
  io.stdout("sync-cases " + mode + "：组装 " + String(report.records.length) + " 条 case，计划写 " + String(report.plannedWriteCount) + " 条，幂等跳过 " + String(report.skippedCount) + " 条，实际写 " + String(report.writtenCount) + " 条");
  for (const record of report.records) {
    const marker = record.caseIdMarker !== null && typeof record.caseIdMarker === "object" && !Array.isArray(record.caseIdMarker) ? /** @type {Record<string, unknown>} */ (record.caseIdMarker) : {};
    io.stdout("  - " + String(record.caseId) + "（永久键 " + String(marker.symbolName ?? "-") + "，scope " + String(record.scope) + "，command " + String(record.command) + "）");
  }
  return 0;
}

/**
 * 递归收集引用矩阵文件（package.json / *.json / 测试配置），跳过 node_modules、.git 与执行目录。
 * @param {string} dir
 * @param {string[]} acc
 * @returns {string[]}
 */
function walkCleanupMetaFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === ".trellis" || entry.startsWith(".")) continue;
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) walkCleanupMetaFiles(full, acc);
    else if (entry.endsWith(".json") || /^(vitest|jest)\.config\.(ts|mts|js|mjs)$/.test(entry)) acc.push(full);
  }
  return acc;
}

/**
 * 候选级指纹落盘（0.16 清理门禁证据）：每个候选算 skeletonTreeHash（共享文件走
 * computeCandidateSliceHash 切片、候选自有文件整文件结构哈希），写
 * <runDir>/records/candidate-fingerprints.json（候选 id → 指纹 + 基线 commit + 选定候选）。
 * @param {string} runDir 执行目录
 * @param {Record<string, string>} slices 相对任务仓根的源文件 → 源码文本
 * @param {string[]} candidateIds 候选 id 集
 * @param {string} baseCommit 指纹对应的基线 commit（清理前 HEAD / 清理 commit）
 * @param {string} [selectedId] 选中候选 id
 * @returns {Promise<string>} 落盘文件路径
 */
async function writeCandidateFingerprints(runDir, slices, candidateIds, baseCommit, selectedId) {
  /** @type {Record<string, { skeletonTreeHash: string }>} */
  const fingerprints = {};
  for (const candidateId of [...candidateIds].sort()) {
    fingerprints[candidateId] = { skeletonTreeHash: skeletonTreeHash(slices, candidateId).hash };
  }
  const filePath = path.join(runDir, "records", "candidate-fingerprints.json");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await atomicWriteJson(filePath, { generatedAt: new Date().toISOString(), baseCommit, selectedId: selectedId ?? null, fingerprints });
  return filePath;
}

/**
 * gate 6b / 8b 通过后的候选指纹回执：工作区还有候选后缀文件（清理前状态）就重算落盘；
 * 已清理（无后缀文件）回显 cleanup-candidates --apply 落盘的既有指纹文件；两者都无 = 不出回执行。
 * @param {string} runDir
 * @param {string} repoDir
 * @returns {Promise<string | null>} stdout JSON 行
 */
async function echoCandidateFingerprints(runDir, repoDir) {
  const filePath = path.join(runDir, "records", "candidate-fingerprints.json");
  /** @type {Record<string, string>} */
  const slices = {};
  /** @type {Set<string>} */
  const candidateIds = new Set();
  for (const abs of walkSourceFiles(repoDir)) {
    const rel = path.relative(repoDir, abs).split(path.sep).join("/");
    slices[rel] = fs.readFileSync(abs, "utf8");
    const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(rel, []);
    if (parsed.candidateId !== null) candidateIds.add(parsed.candidateId);
  }
  if (candidateIds.size === 0) {
    return fs.existsSync(filePath) ? JSON.stringify({ candidateFingerprints: filePath, source: "cleanup-candidates" }) : null;
  }
  const head = await currentHead();
  const writtenPath = await writeCandidateFingerprints(runDir, slices, [...candidateIds], head ?? "");
  return JSON.stringify({ candidateFingerprints: writtenPath, source: "worktree", baseCommit: head ?? "" });
}

/**
 * cleanup-candidates（规格 §2.2 / §3.4.4 唯一 CLI 清理入口）：布局核 → 内存构建清理计划 →
 * 默认 dry-run 只打印预演（删 / 写 / 改名 / 后缀残留核对项）；--apply 才调 applyCleanupPlan 原子落盘
 * 并跑 defaultCleanupVerify 后缀残留核对（内部失败自动回滚）。落盘成功默认不 git commit，仅当显式
 * 传 --commit <msg> 且未传 --apply 时视为用法错误（git commit 只随 --apply 执行）。
 * 不要求任务仓已 init（可在临时任务仓直接跑）。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdCleanupCandidates(command, args, io) {
  const { positionals, flags } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：cleanup-candidates 不收位置参数，请用 --candidate 指定选中 id：" + command.usage);
  const selectedId = typeof flags["--candidate"] === "string" ? flags["--candidate"].trim() : "";
  const candidatePattern = jsTsAdapter.candidateSuffixPattern.candidateId;
  if (!candidatePattern.test(selectedId)) {
    throw new Error("用法错误（退出码 2）：cleanup-candidates 必带合法 --candidate <选中 id>（^[a-z][a-z0-9]{0,15}$），实际：" + JSON.stringify(flags["--candidate"] ?? null));
  }
  const commitMessage = typeof flags["--commit"] === "string" ? flags["--commit"].trim() : "";
  if (flags["--commit"] !== undefined && (commitMessage === "" || flags["--apply"] !== true)) {
    throw new Error("用法错误（退出码 2）：--commit <msg> 须非空且与 --apply 同用（预演模式不产生 commit）：" + command.usage);
  }
  const repoDir = process.cwd();
  const sourceAbs = walkSourceFiles(repoDir);
  const sourceFiles = sourceAbs.map((file) => path.relative(repoDir, file).split(path.sep).join("/"));
  const inferred = new Set();
  for (const file of sourceFiles) {
    const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(file, []);
    if (parsed.candidateId !== null) inferred.add(parsed.candidateId);
  }
  const givenCandidates = typeof flags["--candidates"] === "string"
    ? flags["--candidates"].split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0)
    : [];
  if (flags["--candidates"] !== undefined && givenCandidates.length === 0) {
    throw new Error("用法错误（退出码 2）：--candidates 须为逗号分隔非空候选 id 列表（如 a,b）：" + command.usage);
  }
  const candidates = [...new Set([...(givenCandidates.length > 0 ? givenCandidates : [...inferred]), selectedId])].sort();
  if (!candidates.includes(selectedId)) {
    throw new Error("用法错误（退出码 2）：--candidate " + selectedId + " 不在 --candidates 内：" + candidates.join(", "));
  }
  for (const id of candidates) {
    if (!candidatePattern.test(id)) throw new Error("用法错误（退出码 2）：候选 id 形态非法（^[a-z][a-z0-9]{0,15}$）：" + id);
  }
  const retiredCandidates = candidates.filter((id) => id !== selectedId);
  const layout = validateCandidateLayout(repoDir, { candidates });
  if (!layout.ok) {
    io.stderr("✗ cleanup-candidates 布局核验判红（未写任何盘）：问题 " + String(layout.problems.length) + " 条");
    for (const problem of layout.problems) io.stderr("  - [" + problem.code + "] " + (problem.file !== null ? problem.file + "：" : "") + problem.message);
    return 1;
  }
  /** @type {Record<string, string>} */
  const filesMap = {};
  for (const abs of sourceAbs) filesMap[path.relative(repoDir, abs).split(path.sep).join("/")] = fs.readFileSync(abs, "utf8");
  for (const abs of walkCleanupMetaFiles(repoDir)) {
    const rel = path.relative(repoDir, abs).split(path.sep).join("/");
    if (!Object.hasOwn(filesMap, rel)) filesMap[rel] = fs.readFileSync(abs, "utf8");
  }
  let plan;
  try {
    plan = buildCleanupPlan({ filesMap, candidates, selectedId });
  } catch (cause) {
    io.stderr("✗ cleanup-candidates 计划构建失败（未写任何盘）：" + (cause instanceof Error ? cause.message : String(cause)));
    return 1;
  }
  if (!plan.ok) {
    io.stderr("✗ cleanup-candidates 清理计划判红（未写任何盘）：问题 " + String(plan.problems.length) + " 条");
    for (const problem of plan.problems) io.stderr("  - [" + problem.code + "] " + (problem.file !== null ? problem.file + "：" : "") + problem.message);
    return 1;
  }
  const mode = flags["--apply"] === true ? "落盘" : "预演（未写盘，加 --apply 才执行）";
  io.stdout("cleanup-candidates " + mode + "：选中候选 " + selectedId + "，退役候选 " + retiredCandidates.join(", ") + "，布局核通过（扫描 " + String(layout.scannedFiles) + " 文件）");
  io.stdout("将删除文件（" + String(plan.previewDiffSummary.filesDeleted.length) + "）：");
  for (const file of plan.previewDiffSummary.filesDeleted) io.stdout("  - " + file);
  io.stdout("将写入文件（" + String(plan.fileOps.writeFiles.length) + "）：");
  for (const entry of plan.fileOps.writeFiles) io.stdout("  - " + entry.path + "（" + String(entry.content.split("\n").length) + " 行）");
  io.stdout("文件改名（" + String(plan.previewDiffSummary.filesRenamed.length) + "）：");
  for (const entry of plan.previewDiffSummary.filesRenamed) io.stdout("  - " + entry.from + " -> " + entry.to);
  io.stdout("后缀残留核对项：" + (retiredCandidates.length > 0 ? retiredCandidates.map((id) => "__" + id).join(" / ") : "（无退役候选）") + "（文件名与标识符后缀零残留）");
  for (const item of plan.manualReview) io.stdout("  - 待人工核对（只报告不盲改） " + item.file + "：" + item.text + "（" + item.reason + "）");
  if (flags["--apply"] !== true) return 0;
  const runContext = await resolveRunContext();
  const headBefore = await currentHead();
  /** @type {Record<string, string>} */
  const candidateSlices = {};
  for (const file of sourceFiles) candidateSlices[file] = filesMap[file];
  let applied;
  try {
    applied = await applyCleanupPlan(repoDir, plan, { verify: (dir) => defaultCleanupVerify(dir, plan.retiredCandidates) });
  } catch (cause) {
    io.stderr("✗ cleanup-candidates 落盘验证失败（已自动回滚，磁盘恢复原状）：" + (cause instanceof Error ? cause.message : String(cause)));
    return 1;
  }
  const afterResidue = defaultCleanupVerify(repoDir, retiredCandidates);
  if (afterResidue.length > 0) {
    io.stderr("✗ cleanup-candidates 后缀残留核对未过：\n  - " + afterResidue.join("\n  - "));
    return 1;
  }
  io.stdout("cleanup-candidates 落盘完成：写入 " + String(applied.applied.writtenFiles) + " 文件、删除 " + String(applied.applied.deletedFiles) + " 文件，后缀残留为零，未自动 git commit");
  if (runContext !== null && headBefore !== null) {
    try {
      const fingerprintPath = await writeCandidateFingerprints(runContext.runDir, candidateSlices, candidates, headBefore, selectedId);
      io.stdout(JSON.stringify({ candidateFingerprints: fingerprintPath, baseCommit: headBefore, selectedId }));
    } catch (cause) {
      io.stderr("✗ cleanup-candidates 候选指纹落盘失败（清理已落盘，指纹为附加证据）：" + (cause instanceof Error ? cause.message : String(cause)));
    }
  }
  if (commitMessage !== "") {
    const commitRun = spawnSync("git", ["add", "-A"], { cwd: repoDir, encoding: "utf8" });
    if ((commitRun.status ?? -1) !== 0) {
      io.stderr("✗ cleanup-candidates git add 失败（文件已落盘未回滚，请手工核对 git 状态）：" + commitRun.stderr);
      return 2;
    }
    const commitCreated = spawnSync("git", ["commit", "-m", commitMessage], { cwd: repoDir, encoding: "utf8" });
    if ((commitCreated.status ?? -1) !== 0) {
      io.stderr("✗ cleanup-candidates git commit 失败（已 git add，文件已落盘）：" + commitCreated.stderr + commitCreated.stdout);
      return 2;
    }
    const head = await currentHead();
    io.stdout("cleanup-candidates 已提交 commit：" + String(head));
  }
  return 0;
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
  const { positionals, flags } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：snapshot 不收位置参数：" + command.usage);
  const { runDir } = await requireRunContext(command.usage);
  const rawSources = flags["--sources"];
  /** @type {unknown[]} */
  let sources = [];
  if (rawSources !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(typeof rawSources === "string" ? rawSources : "");
    } catch {
      throw new Error("用法错误（退出码 2）：--sources 不是合法 JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("用法错误（退出码 2）：--sources 应为 JSON 数组");
    }
    sources = parsed;
  }
  const snapshot = await exportSnapshot(/** @type {import('../lib/types.d.ts').SessionManifestEntry[]} */ (/** @type {unknown} */ (sources)));
  const snapshotDir = path.join(runDir, "snapshot");
  // CD-11：版本 = 最新现存快照序号 + 1（单调递增；首份 = 版本 1 无 diff）；旧文件按 docs/3 §4.2 布局保留为历史版本
  const latestSeq = await latestExistingSequence(snapshotDir);
  const version = latestSeq + 1;
  let diff = null;
  if (latestSeq >= 1) {
    const before = await readJson(path.join(snapshotDir, String(latestSeq) + ".json"));
    if (before !== null && typeof before === "object" && !Array.isArray(before)) {
      diff = await diffSnapshots(/** @type {import('../lib/types.d.ts').ConversationSnapshot} */ (/** @type {unknown} */ (before)), /** @type {import('../lib/types.d.ts').ConversationSnapshot} */ (/** @type {unknown} */ (snapshot)));
    }
  }
  snapshot.snapshotVersion = version;
  const file = path.join(snapshotDir, String(version) + ".json");
  await atomicWriteJson(file, hashEnvelope(snapshot));
  // CD-11：Delivery.conversation 更新为当前快照引用与版本号（conversation 非追加字段，可整体替换；无交付聚合时静默跳过）
  try {
    const deliveries = await readRecords(runDir, "Delivery");
    const delivery = deliveries.length > 0 ? recordView(deliveries[deliveries.length - 1]) : null;
    if (delivery !== null) {
      const priorConversation = recordView(delivery.conversation);
      const carriedMessages = listView(priorConversation.userMessages).length > 0 ? priorConversation.userMessages : snapshot.userMessages;
      await appendRecord(runDir, "Delivery", { ...delivery, conversation: { ...snapshot, userMessages: carriedMessages } });
    }
  } catch {
    // 快照本体已落盘；交付聚合不在场 / 新 runDir = 无可更新，静默跳过
  }
  io.stdout(file);
  io.stdout("diff：" + (diff === null ? "首份快照（版本 1），无 diff" : "added " + String(diff.added) + " removed " + String(diff.removed) + " changed " + String(diff.changed) + "（相对版本 " + String(latestSeq) + "）"));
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
  const { positionals } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：init 不收位置参数：" + command.usage);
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
  // 配置门禁显式带 languageType（任何形态，非空单值或数组）即挂 validateLanguageConfig：
  // 单值非空字符串走适配器值域 + testRunner 校验；数组等旧形态不触发改校验，保持旧数组规则。
  const languageTypeSingle = typeof languageType === "string" && languageType.length > 0;
  if (configDraft !== null && configDraft.languageType !== undefined && !Array.isArray(languageType)) {
    const languageVerdict = validateLanguageConfig({ languageType, testRunner: configDraft.testRunner }, { repoDir });
    for (const message of languageVerdict.errors) {
      redItems.push(redItemOf("2", "模型一致性", message, { kind: "需求条目", id: "languageType" }));
    }
  }
  const languageTypeLegal = languageTypeSingle || (Array.isArray(languageType) && languageType.length > 0 && languageType.every((entry) => typeof entry === "string" && entry.length > 0));
  if (!languageTypeLegal) {
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.languageType（非空字符串数组，或单值字符串 + testRunner 走语言适配层校验）后重跑 init", { kind: "需求条目", id: "languageType" }));
  }
  const testCommandLegal = configDraft !== null && typeof configDraft.testCommand === "string";
  if (!testCommandLegal) {
    // CD-7：显式空串 = 无既有套件（I9.8），不再判非空红项
    redItems.push(redItemOf("2", "模型一致性", "修正 SkillConfig.testCommand（字符串；显式空串 = 无既有套件，I9.8）后重跑 init", { kind: "需求条目", id: "testCommand" }));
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
    await materializeInitialViews(runDir, io);
    io.stdout("已初始化：" + path.join(runDir, "config.json") + "（单活跃交付幂等 I1.23，不重复写）");
    return 0;
  }
  const rawBaseline = configDraft !== null && isNonEmptyString(configDraft.baselineCommit) ? /** @type {string} */ (configDraft.baselineCommit).trim() : "";
  // INJ-5：baselineCommit 入 git 操作 / 交付字段前核形态（HEAD 字面量除外），非法 = 用法错误退 2
  if (rawBaseline !== "" && rawBaseline !== "HEAD" && !COMMIT_HASH_PATTERN.test(rawBaseline)) {
    throw new Error("用法错误（退出码 2）：config.json 的 baselineCommit 须为 HEAD 字面量或 hex 小写 6–40 位 commit hash（如 a1b2c3d 或完整 40 位），实际：" + JSON.stringify(rawBaseline));
  }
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
      if (languageTypeSingle) {
        const sources = walkSourceFiles(repoDir).map((file) => path.relative(repoDir, file));
        const built = jsTsAdapter.typecheckCommand({ repoDir, filePaths: sources });
        typecheckCommand = [built.command, ...built.args].map((token) => "'" + String(token).replaceAll("'", "'\\''") + "'").join(" ");
      } else {
        typecheckCommand = (await resolveTypecheckCommand(/** @type {import('../lib/types.d.ts').SkillConfig} */ (/** @type {unknown} */ (configDraft)))).command;
      }
    } catch (cause) {
      redItems.push(redItemOf("2", "模型一致性", "" + (cause instanceof Error ? cause.message : String(cause)), { kind: "需求条目", id: "languageType" }));
    }
  }
  if (typecheckCommand !== "") {
    const typecheckRun = spawnSync("sh", ["-c", typecheckCommand], { cwd: repoDir, encoding: "utf8" });
    // ATB-3：命令起不来 = 设施错误（不判设计类类型错误）
    if (typecheckRun.error) {
      throw new Error("设施错误（退出码 2）：配置期类型检查命令起不来（command=" + JSON.stringify(typecheckCommand) + "）：" + typecheckRun.error.message + "；恢复动作 = 核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令后重跑 init");
    }
    if ((typecheckRun.status ?? -1) !== 0) {
      redItems.push(redItemOf("2", "设计类", "修复类型错误（I3.15 同口径，配置阶段清零）后重跑 init；类型检查命令：" + typecheckCommand, { kind: "候选", id: typecheckCommand }));
    }
  }
  if (testCommandLegal && typeof configDraft?.testCommand === "string" && configDraft.testCommand.trim() !== "") {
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
    // R2-CD-6 / R2-ATB-1：红项含设施错误 / 环境阻塞类别（执行目录不可写 / testCommand 不在 PATH 等）→ result=设施错误退 2；纯判红退 1
    const configGateFacility = written.result === "设施错误";
    io.stderr((configGateFacility ? "✗ 配置门禁设施错误" : "✗ 配置门禁判红") + "：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return configGateFacility ? 2 : 1;
  }
  const gateWritten = await writeGateRecord(runDir, repoDir, "2", "配置", [], startedAt);
  // R2-ATB-1（I1.24）：配置门禁墙钟超登记预算 = 设施错误 → init 退非 0（2）且不写 config.json、不建 Delivery
  // （原实现退 0 照建：门禁记录说设施错误而交付已建立并进入 需求 态，I1.24「超预算 = 红，不是警告」形同虚设）
  if (gateWritten.result === "设施错误") {
    io.stderr("✗ 配置门禁设施错误（2，设施错误不判红、不驱动交付状态，I1.21 / I1.24）：门禁执行记录：" + gateWritten.path);
    for (const item of gateWritten.redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 2;
  }
  const normalizedConfig = { .../** @type {Record<string, unknown>} */ (configDraft), baselineCommit: resolvedBaseline };
  await atomicWriteJson(path.join(runDir, "config.json"), normalizedConfig);
  // 15b：Delivery.config 只落 SkillConfig 五键（tier / note / baselineCommit 等档位声明留在 config.json 文件侧）
  const configSource = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (normalizedConfig));
  const deliveryConfig = /** @type {Record<string, unknown>} */ ({});
  for (const key of ["languageType", "testCommand", "testExcludeArgs", "attackCards", "tierThresholds"]) {
    if (configSource[key] !== undefined) deliveryConfig[key] = configSource[key];
  }
  // 单值 languageType（0.16 P1-11）落 Delivery.config 时归一为数组形态（schema config.languageType 仍为 string[]）
  if (typeof deliveryConfig.languageType === "string") deliveryConfig.languageType = [deliveryConfig.languageType];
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
    config: deliveryConfig,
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
  await materializeInitialViews(runDir, io);
  io.stdout(path.join(runDir, "config.json"));
  return 0;
}

/**
 * SMR-2 cli 侧：init 成功后物化七机初始 state 视图（机集合 = transitions/ 表全集；初始态 = 各表
 * from === '（初始）' 行的 to 值集；无（初始）行的机跳过并注明）。
 * 为什么 state 落 null 而不是初始态值：转移管线定位表行前先按视图收窄——视图写死初态会让首步（初始）行
 * 永不命中（表外退 1），也让 lib repairReplayView（日志无该机行而视图存在）设施错误；
 * 视图记录可起步态集合、state 置空 = 视图在场可供 status 七机全集展示，而转移语义仍走（初始）行 + 登记快照回退。
 * 已存在的视图不覆盖（幂等）。
 * @param {string} runDir
 * @param {{ stdout: (line: string) => void }} io
 * @returns {Promise<void>}
 */
async function materializeInitialViews(runDir, io) {
  for (const machine of ALL_MACHINES) {
    const initial = initialStatesOf(/** @type {import('../lib/types.d.ts').MachineName} */ (machine));
    const viewFile = path.join(runDir, "state", machine + ".json");
    if (initial.length === 0) {
      io.stdout("初始视图跳过：" + machine + "（表无（初始）行，态以登记快照 / 记录为准）");
      continue;
    }
    if (fs.existsSync(viewFile)) continue;
    await atomicWriteJson(viewFile, { machine, state: null, initialStates: initial, updatedAt: new Date().toISOString() });
  }
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdArchive(command, args, io) {
  const { positionals } = splitCommandArgs(command.name, args);
  const mode = positional(positionals, 0, command.usage);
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
  // ATB-6：单次写回语义——commitPaths 返回值即 testArchiveCommitHash（lib nothing-to-commit 返回当前 HEAD）；
  // 失败分类直接透出（身份缺失 / 非仓库 / index.lock 各带恢复动作），无「失败→自动重试」循环
  let writeback;
  try {
    writeback = await writebackTestArchive({ repoDir, staged });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    /** @type {string} */
    let recovery;
    if (message.includes("index.lock")) recovery = "恢复动作 = 确认无并发 git 进程后删除 " + path.join(repoDir, ".git", "index.lock") + " 再重跑 archive writeback";
    else if (message.includes("not a git repository")) recovery = "恢复动作 = 在任务仓根目录（.git 在场）重跑 archive writeback";
    else if (message.includes("Please tell me who you are")) recovery = "恢复动作 = 配置 git user.name / user.email（git config）后重跑 archive writeback";
    else recovery = "恢复动作 = 核对任务仓 git 状态后重跑 archive writeback";
    throw new Error("设施错误（退出码 2）：archive writeback 失败：" + message + "；" + recovery);
  }
  const { commitHash, skipped } = writeback;
  // R2-SFE-5：lib 写回对 caseId 不合安全形态的样本跳过并计入 skipped（不静默）——CLI 逐条透出到 stdout + 汇总行，
  // 不再只取 commitHash 让样本无声消失（静默跳过 = 未完成）
  for (const entry of skipped) {
    io.stdout("跳过样本 " + entry.caseId + "：" + entry.reason);
  }
  if (skipped.length > 0) {
    io.stdout("writeback 跳过 " + String(skipped.length) + " 条样本（档案与 case-ids 不含这些 caseId，逐条原因见上；恢复动作 = 修正 CaseBook 样本 caseId 形态后重跑 archive writeback）");
  }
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
  const { positionals } = splitCommandArgs(command.name, args);
  if (positionals.length > 0) throw new Error("用法错误（退出码 2）：finish 不收位置参数：" + command.usage);
  const { runDir } = await requireRunContext(command.usage);
  const repoDir = process.cwd();
  const startedAt = Date.now();
  // RS-119 性能约束：currentHash 本次 finish 只算一次（judgeStage19 的 I1.3 ⑤ 核与 proof 有效尝试过滤共用同一值）
  const currentHash = await contentHash("HEAD", repoDir);
  const redItems = await judgeStage19(runDir, repoDir, currentHash);
  const written = await writeGateRecord(runDir, repoDir, "19", "验收", redItems, startedAt);
  if (written.result === "设施错误") {
    // ATB-1 / R2-CD-6：墙钟超预算或红项含设施错误 / 环境阻塞类别（如交付聚合缺失）→ result=设施错误 + 退 2（不再映射判红退 1）
    io.stderr("✗ 门禁设施错误（19，设施错误不判红、不驱动交付状态，I1.21 / I1.24）：门禁执行记录：" + written.path);
    for (const item of written.redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 2;
  }
  if (redItems.length > 0) {
    io.stderr("✗ 门禁判红（19）：红项 " + String(redItems.length) + " 条，门禁执行记录：" + written.path);
    for (const item of written.redItems) {
      io.stderr("  - 红项 " + item.redItemId + "：类别 = " + item.category + "；恢复动作 = " + item.recoveryAction);
    }
    return 1;
  }
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = deliveries[deliveries.length - 1];
  if (delivery === null || delivery === undefined || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：finish 需要交付记录在场（先 init 配置交付）");
  }
  const { proofPath } = await finishDelivery(/** @type {import('../lib/types.d.ts').Delivery} */ (/** @type {unknown} */ (delivery)), { currentHash });
  await applyFlow("delivery", "验收已通过", { runDir, gateRecordId: written.gateId });
  // MPI-4 / SMW-8：已交付后释放单活跃交付登记（docs/3 §4.1；cmdFinish 内部走 applyFlow，不重复经 cmdTransition 释放）
  await releaseActiveDelivery(repoDir, runDir);
  io.stdout(proofPath);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string; caseTimeoutMs?: number }} [options]
 * @returns {Promise<number>}
 */
async function dispatchCommand(command, args, io, options) {
  if (command.name === "transition") return cmdTransition(command, args, io);
  if (command.name === "status") return cmdStatus(command, args, io);
  if (command.name === "diagram") return cmdDiagram(command, args, io);
  if (command.name === "record") return cmdRecord(command, args, io);
  if (command.name === "commit") return cmdCommit(command, args, io);
  if (command.name === "gate") return cmdGate(command, args, io, options);
  if (command.name === "runCase") return cmdRunCase(command, args, io, options);
  if (command.name === "sync-cases") return cmdSyncCases(command, args, io);
  if (command.name === "cleanup-candidates") return cmdCleanupCandidates(command, args, io);
  if (command.name === "init") return cmdInit(command, args, io, options);
  if (command.name === "archive") return cmdArchive(command, args, io);
  if (command.name === "snapshot") return cmdSnapshot(command, args, io);
  if (command.name === "finish") return cmdFinish(command, args, io);
  throw notImplemented("cli." + command.name + "（阶段 " + command.stage + "）");
}

/**
 * I1.11（15b）：托管态提示词——读交付聚合 delegationTransitions 末条；toState = 授权托管 → 返回固定提示词，
 * 非托管 / 无聚合 / 新 runDir / 读取失败 → null（静默跳过）；提示词只进 stdout，不写交付字段。
 * @returns {Promise<string | null>}
 */
async function delegatedPromptIfAny() {
  try {
    const context = await resolveRunContext();
    if (context === null) return null;
    // RS-119 性能约束：同进程刚写过的交付聚合命中已验证体缓存（此处只读 delegationTransitions 末条），未命中回退真读真验
    const deliveryFile = path.join(context.runDir, "records", "delivery.json");
    const cached = await peekVerifiedBody(deliveryFile);
    let delivery = null;
    if (cached !== null) {
      delivery = cached;
    } else {
      const deliveries = await readRecords(context.runDir, "Delivery");
      delivery = deliveries.length > 0 ? recordView(deliveries[deliveries.length - 1]) : null;
    }
    const switches = listView(delivery === null ? undefined : delivery.delegationTransitions).map((entry) => recordView(entry));
    const lastSwitch = switches[switches.length - 1];
    if (lastSwitch !== undefined && lastSwitch.toState === "授权托管") return DELEGATED_PROMPT;
  } catch {
    return null;
  }
  return null;
}

/**
 * 跑一条命令并返回退出码（测试直接调它，不 spawn）。
 * stdout 先缓后冲：托管提示词按 I1.11 在返回结果携带，且不得挤掉命令回执的末行位置（既有调用方按末行回执解析）。
 * @param {string[]} argv
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string; caseTimeoutMs?: number }} [options] 注入位：typecheckCommand 覆盖 gate 阶段类型检查命令（缺省 = languageType 映射，I3.15）；caseTimeoutMs 覆盖单 case 超时（缺省 = DEFAULT_CASE_TIMEOUT_MS；轻量路径供单测用，真实 tsc 只在 UC2 端到端跑一次，I8.8）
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
  /** @type {string[]} */
  const bufferedStdout = [];
  const bufferedIo = { stdout: (/** @type {string} */ line) => bufferedStdout.push(line), stderr: io.stderr };
  /** @type {string | null} */
  let delegatedPrompt = null;
  try {
    const code = await dispatchCommand(command, parsed.args, bufferedIo, options);
    delegatedPrompt = await delegatedPromptIfAny();
    if (delegatedPrompt !== null) io.stdout(delegatedPrompt);
    for (const line of bufferedStdout) io.stdout(line);
    return code;
  } catch (e) {
    for (const line of bufferedStdout) io.stdout(line);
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
