#!/usr/bin/env node
// skill-optimize-loop 命令行入口：评测场登记的唯一写入点 + 全流程机器门禁。
// 原则：一切陈述来自本命令的即时查询（会话库 + worktree 终态文件 + 登记文件），
// 禁止把上一轮查询结果当现状汇报。登记文件是场状态的唯一权威，手工改登记文件
// 视为绕过门禁。所有写操作经状态机校验，跳步转移直接拒绝。
//
// 输出纪律：stdout 承载数据与错误（含 help 提示），stderr 只放进度诊断；退出码
// 0 = 成功（含零匹配空态），1 = 门禁拒绝/检查不过，2 = 用法错误。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(HERE, "..");
const VERSION = "0.1.0";
const DEFAULT_WS = process.env.SOL_WORKSPACE ?? "/Users/zhushanwen/Code/benchmark-eval-workspace";
const DEFAULT_DB = process.env.SOL_DB ?? `${process.env.HOME}/.zcode/cli/db/db.sqlite`;
const REGISTRY_REL = "scripts/field-registry.json";
const PARALLEL_CAP = 3;

// 登记状态机：表外转移一律拒绝（fail-fast）。needs-user 是旗标不是状态，可与任何状态并存。
const TRANSITIONS = {
  created: ["dispatched", "archived", "superseded"],
  dispatched: ["running", "archived", "superseded"],
  running: ["terminal", "archived", "superseded"],
  terminal: ["scored", "archived", "superseded"],
  scored: ["archived", "superseded"],
  archived: [],
  superseded: [],
};

const USAGE = `sol ${VERSION} — 技能优化闭环的场登记与门禁

用法: sol <命令> [参数]

登记与状态:
  sol init [--workspace <目录>]                    建登记文件（已存在则校验后原样退出）
  sol add <场名> --level a|b|c --variant bare|core|full --session <sessId>
           [--cell a:full] [--skill-path <路径>] [--skill-ref sv14]
           [--card <一句话定义卡>] [--host-model <模型>]     登记新场（查重，created 起步）
  sol set <场名> --status <状态> [--note <说明>] [--needs-user <说明>]
           [--session <新会话id>]                  状态转移（表外转移拒绝；archived/superseded 需 --note）
  sol show <场名>                                  单场完整记录（JSON）

门禁与查询:
  sol status [--json]                              全部在场逐行机器裁定（唯一合法的现状陈述来源）
  sol verify-dispatch                              派场门禁：上批收口 + 并行上限 + 定义卡齐全
  sol confirm-terminal <场名>                      终态三件套：进程外证据(终态文件) + 会话停止 + 工作区干净
  sol verify-delivery <场名>                       消息送达校验：session_input 已提升 + 宿主其后有新动作
  sol score-prep <场名>                            评分准备：冻结点/在跑workflow/评分仓脏文件检查 + 命令清单
  sol prompt <场名>                                从模板生成本场派场提示词（stdout）
  sol doctor                                       环境自检：登记文件/会话库/守望进程

全局环境变量: SOL_WORKSPACE（缺省 benchmark-eval-workspace）、SOL_DB（缺省 ~/.zcode/cli/db/db.sqlite）`;

const fail = (msg, code = 1, hint = null) => {
  const out = { error: msg };
  if (hint) out.help = hint;
  console.log(JSON.stringify(out, null, 2));
  process.exit(code);
};

// ---------- 登记文件（唯一写入点） ----------

const registryPath = (ws) => join(ws, REGISTRY_REL);

function loadRegistry(ws) {
  const p = registryPath(ws);
  if (!existsSync(p)) fail(`登记文件不存在：${p}`, 1, `Run \`sol init --workspace ${ws}\` first`);
  const reg = JSON.parse(readFileSync(p, "utf8"));
  if (reg.schemaVersion !== 1) fail(`登记文件 schemaVersion 不支持：${reg.schemaVersion}`);
  return reg;
}

function saveRegistry(ws, reg) {
  reg.updatedAt = new Date().toISOString();
  const p = registryPath(ws);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(reg, null, 2)}\n`);
}

const findField = (reg, name) => reg.fields.find((f) => f.name === name) ?? null;

// ---------- 会话库硬指标（只读短连接，WAL 安全） ----------

function dbSignals(dbPath, sessionId) {
  if (!existsSync(dbPath)) fail(`会话库不存在：${dbPath}`, 1, "传 SOL_DB 指定会话库路径");
  const r = spawnSync("sqlite3", ["-readonly", dbPath,
    `select json_object(
      'title', s.title,
      'lastOutcome', s.last_outcome,
      'timeUpdated', s.time_updated,
      'children', (select count(*) from session c where c.parent_id = s.id),
      'runningTools', (select count(*) from tool_usage t where t.session_id = s.id and t.status = 'running'),
      'pendingInputs', (select count(*) from session_input i where i.session_id = s.id and i.status = 'admitted' and i.delivery = 'queue'),
      'activeRuns', (select count(*) from dwf_run d where d.parent_session_id = s.id and d.status in ('pending','running'))
    ) from session s where s.id = '${sessionId}';`],
    { encoding: "utf8", timeout: 15_000 });
  if (r.error || r.status !== 0) fail(`会话库查询失败：${r.stderr ?? r.error?.message}`, 1);
  if (!r.stdout.trim()) return null;
  return JSON.parse(r.stdout);
}

/** 单场机器裁定：登记状态 × 硬指标，不掺杂记忆里的旧结论。 */
function verdictOf(field, dbPath, ws) {
  const v = { field: field.name, registry: field.status, needsUser: field.needsUser ?? null };
  const row = dbSignals(dbPath, field.sessionId);
  if (!row) { v.verdict = "session-not-found"; return v; }
  v.sessionTitle = row.title;
  v.lastOutcome = row.lastOutcome;
  const dir = join(ws, field.name);
  const terminalFiles = ["finish.json", "harvest.json"].filter((f) => existsSync(join(dir, ".run", f)));
  v.terminalFiles = terminalFiles;
  v.worktreeExists = existsSync(dir);
  if (row.runningTools > 0 || row.activeRuns > 0) v.verdict = "running";
  else if (row.pendingInputs > 0) v.verdict = "queued-input";
  else if (terminalFiles.length > 0 && (row.lastOutcome === "completed" || row.lastOutcome === "interrupted")) v.verdict = "finished";
  else if (terminalFiles.length > 0) v.verdict = "finished-outcome-unknown";
  else if (row.lastOutcome === "interrupted") v.verdict = "interrupted-no-terminal";
  else if (field.status === "archived" || field.status === "superseded") v.verdict = "closed-by-" + field.status;
  else v.verdict = "idle-no-terminal";
  return v;
}

// ---------- 命令实现 ----------

function cmdInit(argv) {
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const p = registryPath(ws);
  if (existsSync(p)) {
    loadRegistry(ws);
    console.log(JSON.stringify({ registry: p, note: "已存在，未改动" }));
    return;
  }
  saveRegistry(ws, { schemaVersion: 1, workspace: ws, createdAt: new Date().toISOString(), fields: [] });
  console.log(JSON.stringify({ registry: p, created: true }));
}

function cmdAdd(argv) {
  const [name] = argv;
  if (!name || name.startsWith("--")) fail("缺少场名", 2, USAGE);
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const level = option(argv, "--level");
  const variant = option(argv, "--variant");
  const session = option(argv, "--session");
  if (!level || !["a", "b", "c"].includes(level)) fail("--level 必须是 a|b|c", 2, USAGE);
  if (!variant || !["bare", "core", "full"].includes(variant)) fail("--variant 必须是 bare|core|full", 2, USAGE);
  if (!session || !/^sess_[A-Za-z0-9._-]+$/.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2, USAGE);
  const reg = loadRegistry(ws);
  if (findField(reg, name)) fail(`场已登记：${name}（换名重试，或用 sol set 改既有场）`);
  const field = {
    name, level, variant,
    cell: option(argv, "--cell") ?? `${level}:${variant}`,
    sessionId: session,
    skillPath: option(argv, "--skill-path") ?? (variant === "bare" ? null : `${process.env.HOME}/.agents/skills/tree-plant`),
    skillRef: option(argv, "--skill-ref") ?? null,
    hostModel: option(argv, "--host-model") ?? "stepfun-step-plan/step-5-preview",
    definitionCard: option(argv, "--card") ?? null,
    status: "created",
    needsUser: null,
    notes: [],
    dispatchedAt: null, terminalAt: null, scoredBatch: null,
  };
  reg.fields.push(field);
  saveRegistry(ws, reg);
  console.log(JSON.stringify({ added: name, status: field.status, cell: field.cell }));
}

function cmdSet(argv) {
  const [name] = argv;
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const status = option(argv, "--status");
  const note = option(argv, "--note");
  const needsUser = option(argv, "--needs-user");
  const session = option(argv, "--session");
  if (!name || !status) fail("用法: sol set <场名> --status <状态> [--note <说明>] [--needs-user <说明>] [--session <新会话id>]", 2, USAGE);
  if (session !== undefined && !/^sess_[A-Za-z0-9._-]+$/.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2, USAGE);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`);
  if (!(status in TRANSITIONS)) fail(`未知状态：${status}（合法：${Object.keys(TRANSITIONS).join("/")}）`, 2, USAGE);
  if (!TRANSITIONS[field.status].includes(status)) {
    fail(`状态转移被拒绝：${field.status} → ${status}（合法出口：${TRANSITIONS[field.status].join("/")}）`,
      1, `如确需关闭本场：--status archived --note <原因>`);
  }
  if ((status === "archived" || status === "superseded") && !note) fail(`${status} 必须带 --note <原因>`);
  field.status = status;
  if (note) field.notes.push({ at: new Date().toISOString(), note });
  if (needsUser !== undefined) field.needsUser = needsUser;
  if (status === "dispatched") field.dispatchedAt = new Date().toISOString();
  if (status === "terminal") field.terminalAt = new Date().toISOString();
  if (session) field.sessionId = session;
  saveRegistry(ws, reg);
  console.log(JSON.stringify({ field: name, status, needsUser: field.needsUser }));
}

function cmdStatus(argv) {
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  const reg = loadRegistry(ws);
  const rows = reg.fields.map((f) => verdictOf(f, db, ws));
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const summary = {
    total: rows.length,
    running: count("running"),
    queuedInput: count("queued-input"),
    finished: count("finished"),
    interrupted: count("interrupted-no-terminal"),
    idleNoTerminal: count("idle-no-terminal"),
    needsUser: rows.filter((r) => r.needsUser).map((r) => r.field),
  };
  if (argv.includes("--json")) console.log(JSON.stringify({ summary, fields: rows }, null, 2));
  else {
    console.log(JSON.stringify(summary));
    for (const r of rows) {
      console.log(`${r.field}\t${r.registry}\t${r.verdict}\tterm=${r.terminalFiles?.join("+") || "-"}\toutcome=${r.lastOutcome ?? "-"}\tneeds-user=${r.needsUser ?? "-"}`);
    }
    console.log("help[1]: 现状陈述只允许引用本命令输出；running/idle 场的最终停判用 zsession-wait 技能");
  }
}

function cmdVerifyDispatch(argv) {
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  const reg = loadRegistry(ws);
  const rows = reg.fields.map((f) => verdictOf(f, db, ws));
  const blockers = [];
  const unscored = reg.fields.filter((f) => ["dispatched", "running", "terminal"].includes(f.status) && !f.scoredBatch);
  if (unscored.length > 0) blockers.push(`上批未评完（派出/在跑/已终态但未评分）：${unscored.map((f) => f.name).join("、")}——批次纪律：上批派场数=终态数=已评分数相等才放行下一批`);
  const active = rows.filter((r) => r.verdict === "running").length;
  if (active >= PARALLEL_CAP) blockers.push(`在跑 ${active} 场已达并行上限 ${PARALLEL_CAP}`);
  const noCard = reg.fields.filter((f) => !f.definitionCard && ["dispatched", "running", "terminal"].includes(f.status));
  if (noCard.length > 0) blockers.push(`以下场缺定义卡（本格测什么/技能版本/可证伪预期）：${noCard.map((f) => f.name).join("、")}`);
  console.log(JSON.stringify({ ok: blockers.length === 0, active, blockers }, null, 2));
  if (blockers.length > 0) process.exitCode = 1;
}

function cmdConfirmTerminal(argv) {
  const [name] = argv;
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  if (!name) fail("用法: sol confirm-terminal <场名>", 2, USAGE);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`);
  const v = verdictOf(field, db, ws);
  const checks = [
    { check: "终态文件（.run/finish.json 或 harvest.json）", ok: v.terminalFiles.length > 0 },
    { check: "会话无在途工具/workflow/排队输入", ok: !["running", "queued-input"].includes(v.verdict) },
    { check: "会话 last_outcome 已收敛（completed/interrupted）", ok: ["completed", "interrupted"].includes(v.lastOutcome ?? "") },
  ];
  const git = spawnSync("git", ["-C", join(ws, name), "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  const dirty = git.status === 0 ? git.stdout.trim().split("\n").filter(Boolean).length : null;
  checks.push({ check: "worktree 干净（dirty=0）", ok: dirty === 0, dirty });
  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ field: name, verdict: v.verdict, ok, checks }, null, 2));
  if (ok) console.log("help[1]: 三件套全绿——用 zsession-wait 做最终停判后即可 sol set --status terminal → 评分");
  if (!ok) process.exitCode = 1;
}

function cmdVerifyDelivery(argv) {
  const [name] = argv;
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  if (!name) fail("用法: sol verify-delivery <场名>", 2, USAGE);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`);
  const r = spawnSync("sqlite3", ["-readonly", db,
    `select json_object('pending', count(*)) from session_input where session_id='${field.sessionId}' and status<>'promoted';`],
    { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) fail(`会话库查询失败：${r.stderr}`);
  const pending = JSON.parse(r.stdout || "{}").pending ?? 0;
  const sig = dbSignals(db, field.sessionId);
  const acted = sig && sig.runningTools === 0 && sig.pendingInputs === 0 && sig.timeUpdated > 0;
  console.log(JSON.stringify({
    field: name,
    queuePending: pending,
    delivered: pending === 0,
    sessionQuietAfterDelivery: Boolean(acted),
    note: pending === 0
      ? "队列已空=已投递；「宿主已按消息行动」需人工读该会话投递时间之后的回复核对"
      : "队列仍有待投递消息——入队不等于送达，需要立刻生效就先打断再发",
  }, null, 2));
  if (pending !== 0) process.exitCode = 1;
}

function cmdScorePrep(argv) {
  const [name] = argv;
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  const rubric = join(ws, "rubric");
  if (!name) fail("用法: sol score-prep <场名>", 2, USAGE);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`);
  const blockers = [];
  const v = verdictOf(field, db, ws);
  if (!["finished", "finished-outcome-unknown"].includes(v.verdict)) blockers.push(`机器裁定 ${v.verdict}（不是终态完成）——先 sol confirm-terminal`);
  const runs = spawnSync("sqlite3", ["-readonly", db,
    `select count(*) from dwf_run where status in ('pending','running');`], { encoding: "utf8", timeout: 15_000 });
  const activeRuns = Number((runs.stdout || "0").trim());
  if (activeRuns > 0) blockers.push(`评分仓有 ${activeRuns} 个在跑 workflow——评分运行期间评分仓不提交，且清单冻结点要求 HEAD 不动`);
  const dirty = spawnSync("git", ["-C", rubric, "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  const dirtyCount = dirty.status === 0 ? dirty.stdout.split("\n").filter((l) => l.startsWith(" M") || l.startsWith("M")).length : -1;
  if (dirtyCount > 0) blockers.push(`评分仓有 ${dirtyCount} 个已跟踪脏文件——先提交或确认与本场无关`);
  const batch = field.skillRef
    ? `${field.skillRef}-${field.level}${field.variant === "full" ? "" : `-${field.variant}`}-${field.name.match(/\d{8}/)?.[0] ?? ""}-${field.name.match(/-r\d+$/)?.[0] ?? ""}`
    : field.name.replace(/^eval-/, "");
  console.log(JSON.stringify({ field: name, batch, ok: blockers.length === 0, blockers }, null, 2));
  console.log("help[" + (blockers.length === 0 ? 4 : 1) + "]: 放行后按序执行——\n" +
    `  1. cd ${rubric} && node experiment-manifest-from-sessions.mjs ${batch} ${db} "${field.name}=${field.sessionId}:${field.level}:${field.variant}:${field.skillPath ? `tree-plant 现行版（技能仓 HEAD 待填）` : "裸跑对照"}"\n` +
    `  2. node experiment-analysis.mjs validate scores/experiments/${batch}.json\n` +
    `  3. node experiment-preflight.mjs scores/experiments/${batch}.json\n` +
    `  4. CreateWorkflow: path=rubric/.zcode/workflows/skill-optimization-round.dwf.ts, args={manifest, finalize:true, analyze:true}, subagent_model=评分员指定模型`);
  if (blockers.length > 0) process.exitCode = 1;
}

function cmdPrompt(argv) {
  const [name] = argv;
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  if (!name) fail("用法: sol prompt <场名>", 2, USAGE);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`);
  if (!field.definitionCard) fail(`场缺定义卡：${name}`, 1, "sol set 未支持改卡时重新 add；定义卡 = 本格测什么/技能版本/可证伪预期");
  const tplFile = field.variant === "bare" ? "field-prompt-bare.md" : "field-prompt-full.md";
  const tpl = readFileSync(join(SKILL_DIR, "templates", tplFile), "utf8");
  const assignments = { a: "assignments/subagent-workflow/assignment.md", b: "assignments/autoresearch/assignment.md", c: "assignments/memory-system.md" };
  const out = tpl
    .replaceAll("{{场名}}", field.name)
    .replaceAll("{{级别}}", field.level.toUpperCase())
    .replaceAll("{{工作区}}", ws)
    .replaceAll("{{题面}}", assignments[field.level])
    .replaceAll("{{宿主模型}}", field.hostModel)
    .replaceAll("{{定义卡}}", field.definitionCard)
    .replaceAll("{{技能引用}}", field.skillRef ?? "（bare 格无）");
  console.log(out);
}

function cmdDoctor(argv) {
  const ws = option(argv, "--workspace") ?? DEFAULT_WS;
  const db = option(argv, "--db") ?? DEFAULT_DB;
  const checks = [
    { check: "登记文件", ok: existsSync(registryPath(ws)), path: registryPath(ws) },
    { check: "会话库", ok: existsSync(db), path: db },
    { check: "评分仓", ok: existsSync(join(ws, "rubric")), path: join(ws, "rubric") },
    { check: "start-eval.sh", ok: existsSync(join(ws, "scripts", "start-eval.sh")), path: join(ws, "scripts", "start-eval.sh") },
  ];
  const ps = spawnSync("ps", ["aux"], { encoding: "utf8", timeout: 15_000 });
  const watchers = ps.status === 0 ? ps.stdout.split("\n").filter((l) => l.includes("zqw-watch")).length : -1;
  checks.push({ check: "额度守望进程", ok: watchers > 0, count: watchers, hint: watchers > 0 ? null : "后台挂起: node <zcode-plugin-cache>/z-quota-watch/0.1.0/bin/zqw-watch.js --session <本会话id> --agent zcode --provider <provider>" });
  console.log(JSON.stringify({ ok: checks.every((c) => c.ok), checks }, null, 2));
  if (!checks.every((c) => c.ok)) process.exitCode = 1;
}

// ---------- 参数解析与分发 ----------

function option(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) fail(`${flag} 缺值`, 2, USAGE);
  return v;
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log(USAGE);
  process.exit(cmd ? 0 : 2);
}
const dispatch = { init: cmdInit, add: cmdAdd, set: cmdSet, status: cmdStatus, "verify-dispatch": cmdVerifyDispatch, "confirm-terminal": cmdConfirmTerminal, "verify-delivery": cmdVerifyDelivery, "score-prep": cmdScorePrep, prompt: cmdPrompt, doctor: cmdDoctor };
if (!(cmd in dispatch)) fail(`未知命令：${cmd}`, 2, USAGE);
try {
  dispatch[cmd](rest);
} catch (error) {
  fail(`执行失败：${error.message}`, 1);
}
