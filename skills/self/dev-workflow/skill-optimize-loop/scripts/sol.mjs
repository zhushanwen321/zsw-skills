#!/usr/bin/env node
// skill-optimize-loop 命令行入口：评测场登记的唯一写入点 + 门禁与写入绑定的状态机。
// 设计要点（经对抗式审查修复）：
// - 门禁与写入是同一条命令：dispatch / close / score-ready 先检查后写入，检查不过不改登记。
// - variant 是派发处理组（实验设计变量，派发前锁定、冻结不可变更）；实际走的链是运行时事实，
//   终态门禁按盘上产物判定：finish.json / harvest.json 任一 delivered 即过，升链样本保留原处理组登记。
// - 批次是一等模型：同批多场并行，上一批全部评完才放行下一批。
// - 现状裁定取整棵会话树信号 + 静默期 + 终态文件内容（delivered / blocked-needs-user），
//   判据与 zsession-wait 的权威实现同源（会话树 CTE、running 行按行龄分新鲜/陈旧、
//   排队只认 admitted+queue）；最终停判仍以 zsession-wait 为准。
// - 登记文件写法 = 锁 + 备份 + 临时文件改名（原子）；并发写不丢更新，损坏可从备份恢复。
// - stdout 只输出可整体 JSON.parse 的对象；退出码 0=成功（含幂等无操作），
//   1=门禁拒绝/检查不过，2=用法错误。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(HERE, "..");
const VERSION = "0.3.3";
const REGISTRY_REL = join("scripts", "field-registry.json");
const PARALLEL_CAP = 3;
const QUIET_MS_DEFAULT = 180_000;
const STALE_RUNNING_MS_DEFAULT = 24 * 3600_000;
const FIELD_NAME_RE = /^eval-[a-z0-9][a-z0-9._-]*$/;
const TERMINAL_FILES = { core: "finish.json", full: "harvest.json" };

const USAGE = `sol ${VERSION} — 技能优化闭环的场登记与门禁（门禁与写入绑定：检查不过不改登记）

用法: sol <命令> [参数]      全局环境变量: SOL_WORKSPACE（评测工作区根）、SOL_DB（会话库路径）

环境与配置:
  sol init                                          建登记文件（schemaVersion 2；损坏时 --repair 从 .bak 恢复）
  sol config [--scorer-model <模型>] [--last-seen-rubric-commit <sha>] [--parallel-cap <n>]   读/写全局配置
  sol doctor [--session <会话id>]                   环境自检（登记可解析、库可探测、终态文件约定、守望提示）

登记与状态:
  sol add <场名> --level a|b|c --variant bare|core|full --batch <批次>
        [--session <sessId>] [--skill-path <路径>] [--host-model <模型>]
        [--card <一句话定义卡>]                      登记新场（查重；非 bare 必填 --card；技能版本与提交号现场读取固定；
                                                    variant 是派发处理组，渐进技能升链不改此值，升链事实写 note）
  sol set <场名> [--status <状态>] [--note <说明>] [--needs-user <说明|空串清除>]
        [--session <新会话id>（追加到 sessionIds）] [--card <新定义卡>]
        [--batch <批次号>（scored 转移必填，写入 scoredBatch）]      状态/属性变更（同状态无其他变更是幂等成功；
                                                    无 --variant：处理组派发后冻结，升链事实用 --note 登记）
  sol show <场名>                                   单场完整记录（JSON）
  sol exclude <场名> --note <原因>                  标记排除（不进证据、不可评分、状态折叠为已关闭）

门禁+写入（检查不过则登记不变，退出 1）:
  sol dispatch <场名>                               派出门禁：批次规则 + 并行上限 + 定义卡 + 会话存在，通过则置 dispatched
  sol close <场名> [--quiet-sec <秒>]               终态门禁：静默期 + 无在途（整棵会话树）+ worktree 干净 + 终态文件 delivered（finish.json/harvest.json 任一，按实际走的链），通过则置 terminal
  sol score-ready <场名...> --batch <批次> [--allow-parallel <理由>] [--force]
                                                    评分门禁：completed + delivered + 未排除 + 无同仓异清单评分运行 + 重跑检测，通过后打印四步命令

只读查询:
  sol status [--json]                               全场机器裁定（唯一合法的现状陈述来源；按登记状态折叠）
  sol verify-delivery <场名|会话id>                 送达校验：会话存在 + 排队只认 admitted+queue
  sol prompt <场名>                                 生成本场派场提示词（含技能版本与提交号；stdout 纯文本）
  sol verify-dispatch --batch <批次>                只读预检：本批次再派一场能否通过 dispatch 门禁`;

const fail = (msg, code = 1, help = null) => {
  const out = { error: msg };
  if (help) out.help = Array.isArray(help) ? help : [help];
  console.log(JSON.stringify(out, null, 2));
  process.exit(code);
};
const okOut = (obj) => { console.log(JSON.stringify(obj, null, 2)); };

// ---------- 参数解析（每命令旗标白名单；未知名退出 2） ----------

const COMMAND_FLAGS = {
  init: ["--workspace", "--repair"],
  config: ["--workspace", "--scorer-model", "--last-seen-rubric-commit", "--parallel-cap"],
  doctor: ["--workspace", "--db", "--session"],
  add: ["--workspace", "--db", "--level", "--variant", "--batch", "--session", "--skill-path", "--host-model", "--card"],
  set: ["--workspace", "--status", "--note", "--needs-user", "--session", "--card", "--batch"],
  show: ["--workspace"],
  exclude: ["--workspace", "--note"],
  status: ["--workspace", "--db", "--json"],
  dispatch: ["--workspace", "--db"],
  close: ["--workspace", "--db", "--quiet-sec"],
  "score-ready": ["--workspace", "--db", "--batch", "--allow-parallel", "--force"],
  "verify-delivery": ["--workspace", "--db"],
  prompt: ["--workspace"],
  "verify-dispatch": ["--workspace", "--db", "--batch"],
};

function parseArgs(cmd, argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const base = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (!COMMAND_FLAGS[cmd].includes(base)) {
        fail(`未知旗标：${base}（命令 ${cmd}）`, 2, [`合法旗标：${COMMAND_FLAGS[cmd].join(" ")}`, "sol <命令> --help 查看用法"]);
      }
      if (a.includes("=")) { flags[base] = a.slice(a.indexOf("=") + 1); continue; }
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) { flags[base] = true; continue; }
      flags[base] = v;
      i++;
    } else positional.push(a);
  }
  return { flags, positional };
}

const sessEsc = (id) => String(id).replace(/'/g, "''");

// ---------- 登记文件（锁 + 备份 + 原子改名） ----------

const registryPath = (ws) => join(ws, REGISTRY_REL);

function migrateField(f) {
  return {
    name: f.name, batch: f.batch ?? "", level: f.level, variant: f.variant,
    cell: f.cell ?? `${f.level}:${f.variant}`,
    sessionId: f.sessionId ?? null, sessionIds: f.sessionIds ?? (f.sessionId ? [f.sessionId] : []),
    skillPath: f.skillPath ?? null, skillRef: f.skillRef ?? null,
    skillVersion: f.skillVersion ?? null, skillCommit: f.skillCommit ?? null,
    hostModel: f.hostModel ?? null, definitionCard: f.definitionCard ?? null,
    status: f.status ?? "created", needsUser: f.needsUser ?? null,
    excluded: f.excluded ?? false, notes: f.notes ?? [],
    dispatchedAt: f.dispatchedAt ?? null, terminalAt: f.terminalAt ?? null, scoredBatch: f.scoredBatch ?? null,
  };
}

function loadRegistry(ws) {
  const p = registryPath(ws);
  if (!existsSync(p)) fail(`登记文件不存在：${p}`, 1, ["先执行 sol init"]);
  let reg;
  try {
    reg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    const bak = `${p}.bak`;
    fail(`登记文件损坏（${e.message}）`, 1, existsSync(bak)
      ? [`备份存在：sol init --repair 从 ${bak} 恢复`]
      : ["无备份可恢复——若 git 可追溯则回滚，否则手工修复 JSON 后重试"]);
  }
  if (!reg || !Array.isArray(reg.fields)) fail("登记文件结构不符（缺 fields 数组）", 1, ["重新 init（保留人工迁移）或从 .bak 恢复"]);
  if (reg.schemaVersion !== 2) reg = { ...reg, schemaVersion: 2, fields: reg.fields.map(migrateField) };
  for (const f of reg.fields) {
    if (!FIELD_NAME_RE.test(f.name ?? "")) fail(`登记含非法场名：${f.name}`, 1, ["登记文件只能经 sol 命令写入"]);
    if (f.sessionId && !/^sess_[A-Za-z0-9._-]+$/.test(f.sessionId)) fail(`登记含非法会话 id（场 ${f.name}）`, 1, ["登记文件被手工修改——从 .bak 恢复或修正该字段"]);
  }
  return reg;
}

function saveRegistry(ws, reg) {
  const p = registryPath(ws);
  mkdirSync(dirname(p), { recursive: true });
  const lock = `${p}.lock`;
  if (existsSync(lock)) {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age < 60_000) fail(`登记文件被其他 sol 进程持有（锁龄 ${Math.round(age / 1000)}s）`, 1, ["稍等重试；超过 60s 的陈旧锁会被自动清理"]);
    rmSync(lock, { recursive: true, force: true });
  }
  mkdirSync(lock);
  try {
    if (existsSync(p)) copyFileSync(p, `${p}.bak`);
    reg.updatedAt = new Date().toISOString();
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
    renameSync(tmp, p);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const findField = (reg, name) => reg.fields.find((f) => f.name === name) ?? null;

// ---------- 会话树信号（判据与 zsession-wait 同源；最终停判仍以 zsession-wait 为准） ----------

function dbExists(dbPath) { return existsSync(dbPath); }

function treeSignals(dbPath, sessionId) {
  const now = Date.now();
  const id = sessEsc(sessionId);
  const staleCutoff = now - STALE_RUNNING_MS_DEFAULT;
  const r = spawnSync("sqlite3", ["-readonly", dbPath, `
with recursive tree(id) as (
  select id from session where id = '${id}'
  union all
  select s.id from session s join tree t on s.parent_id = t.id
)
select json_object(
  'found', (select count(*) from session where id = '${id}'),
  'title', (select title from session where id = '${id}'),
  'lastOutcome', (select last_outcome from session where id = '${id}'),
  'subtreeSize', (select count(*) from tree),
  'childCount', (select count(*) from session where id in (select id from tree) and parent_id is not null),
  'lastActivityMs', (select coalesce(max(time_updated), 0) from session where id in (select id from tree)),
  'runningTools', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at >= ${staleCutoff}),
  'runningToolsStale', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at < ${staleCutoff}),
  'pendingInputs', (select count(*) from session_input where session_id in (select id from tree) and status = 'admitted' and delivery = 'queue'),
  'activeRuns', (select count(*) from dwf_run where parent_session_id in (select id from tree) and status in ('pending','running'))
);`], { encoding: "utf8", timeout: 15_000 });
  if (r.error) fail("无法查询会话库（sqlite3 不可用）", 1, ["核对 sqlite3 在 PATH 中、SOL_DB 路径正确"]);
  if (r.status !== 0) fail("会话库查询失败（库结构或路径问题）", 1, ["核对 SOL_DB 指向 zcode 会话库；用 sol doctor 检查"]);
  if (!r.stdout.trim()) return { found: false };
  return JSON.parse(r.stdout);
}

/** 单场机器裁定：登记状态折叠 + 会话树硬指标 + 终态文件内容。 */
function verdictOf(field, dbPath, ws, quietMs = QUIET_MS_DEFAULT) {
  const v = { field: field.name, batch: field.batch ?? "", registry: field.status, excluded: field.excluded, needsUser: field.needsUser ?? null };
  if (field.status === "archived" || field.status === "superseded" || field.excluded) { v.verdict = "closed"; return v; }
  const dir = join(ws, field.name);
  // 终态文件按运行时产物判定：登记 variant 是派发处理组，渐进式技能可能升链，实际走的链以盘上
  // 终态文件为准——两条链的终点都探测，任一 delivered 即命中（都存在时登记链的文件优先）。
  let terminalHit = null;
  let terminalState = null;
  if (field.variant !== "bare") {
    const probes = (field.variant === "full" ? ["full", "core"] : ["core", "full"]).map((k) => {
      const file = TERMINAL_FILES[k];
      const path = join(dir, ".run", file);
      if (!existsSync(path)) return null;
      let state;
      try { state = JSON.parse(readFileSync(path, "utf8")).terminal ?? "unknown"; }
      catch { state = "unreadable"; }
      return { variant: k, file, state };
    }).filter(Boolean);
    terminalHit = probes.find((p) => p.state === "delivered") ?? probes[0] ?? null;
    terminalState = terminalHit ? terminalHit.state : null;
  }
  v.terminalFile = terminalHit ? terminalHit.file : (field.variant !== "bare" ? "missing" : "n/a-bare");
  v.terminalState = terminalState;
  if (terminalHit && terminalHit.variant !== field.variant) {
    v.chainUpgrade = true;
    v.chainNote = terminalHit.variant === "full"
      ? `core 登记交出 full 终态（${terminalHit.file}）——升链样本：升链事实用 sol set --note 写进登记，分析时按升链样本单列`
      : `full 登记交出 core 终态（${terminalHit.file}）——登记链与实际链分叉（罕见）：把实际情况用 sol set --note 写进登记，分析时单列`;
  }
  v.worktreeExists = existsSync(dir);
  if (!dbExists(dbPath)) { v.verdict = "db-missing"; return v; }
  const sig = treeSignals(dbPath, field.sessionId ?? "");
  if (!sig.found) { v.verdict = "session-not-found"; return v; }
  v.sessionTitle = sig.title; v.lastOutcome = sig.lastOutcome;
  v.childCount = sig.childCount; v.runningToolsStale = sig.runningToolsStale;
  const idle = sig.lastActivityMs > 0 ? Date.now() - sig.lastActivityMs : Number.POSITIVE_INFINITY;
  v.quiet = idle >= quietMs;
  if (field.status === "scored") {
    v.verdict = (sig.runningTools > 0 || sig.activeRuns > 0 || sig.pendingInputs > 0 || !v.quiet) ? "scored-active" : "closed";
    return v;
  }
  if (sig.runningTools > 0 || sig.activeRuns > 0) v.verdict = "running";
  else if (sig.pendingInputs > 0) v.verdict = "queued-input";
  else if (!v.quiet) v.verdict = field.status === "created" ? "preparing" : "active-recent";
  else if (terminalState === "delivered") v.verdict = v.lastOutcome === "completed" ? "finished" : `finished-outcome-${v.lastOutcome ?? "unknown"}`;
  else if (terminalState === "blocked-needs-user") { v.verdict = "blocked"; v.needsUser = v.needsUser ?? `终态文件 ${terminalHit.file} 记录 blocked-needs-user`; }
  else if (field.variant === "bare") v.verdict = v.lastOutcome === "completed" ? "finished-bare" : v.lastOutcome === "interrupted" ? "interrupted" : "idle";
  else if (v.lastOutcome === "interrupted") v.verdict = "interrupted";
  else v.verdict = "idle";
  return v;
}

const ACTIONABLE = new Set(["queued-input", "blocked", "interrupted", "idle", "session-not-found", "scored-active", "db-missing"]);

// ---------- 技能版本固定（登记时现场读取版本与提交号） ----------

function resolveSkillVersion(skillPath, variant) {
  if (variant === "bare") return { version: "none", commit: null };
  if (!skillPath || !existsSync(skillPath)) fail(`技能路径不存在：${skillPath}`, 2, ["用 --skill-path 指向已安装的技能目录"]);
  const skm = readFileSync(join(skillPath, "SKILL.md"), "utf8");
  const m = /^version:\s*(.+)$/m.exec(skm);
  if (!m) fail(`技能 SKILL.md 缺 version 字段：${skillPath}`, 2);
  const g = spawnSync("git", ["-C", skillPath, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 15_000 });
  return { version: m[1].trim(), commit: g.status === 0 ? g.stdout.trim() : null };
}

// ---------- 命令实现 ----------

function workspaceOf(flags) {
  const ws = flags["--workspace"] ?? process.env.SOL_WORKSPACE;
  if (!ws) fail("缺少评测工作区：设置环境变量 SOL_WORKSPACE 或传 --workspace <目录>", 2, ["例：export SOL_WORKSPACE=<评测工作区根目录>"]);
  return resolve(ws);
}
const dbOf = (flags) => flags["--db"] ?? process.env.SOL_DB ?? join(homedir(), ".zcode", "cli", "db", "db.sqlite");

function cmdInit({ flags }) {
  const ws = workspaceOf(flags);
  const p = registryPath(ws);
  if (existsSync(p)) {
    if (flags["--repair"]) {
      const bak = `${p}.bak`;
      if (!existsSync(bak)) fail("无可用的 .bak 备份", 1, ["登记文件损坏且无备份——手工修复 JSON"]);
      copyFileSync(bak, p);
      loadRegistry(ws);
      okOut({ repaired: p, from: bak });
      return;
    }
    loadRegistry(ws);
    okOut({ registry: p, note: "已存在，未改动（损坏恢复用 sol init --repair）" });
    return;
  }
  saveRegistry(ws, { schemaVersion: 2, workspace: ws, scorerModel: null, lastSeenRubricCommit: null, parallelCap: PARALLEL_CAP, fields: [] });
  okOut({ registry: p, created: true });
}

function cmdConfig({ flags }) {
  const ws = workspaceOf(flags);
  const reg = loadRegistry(ws);
  const sets = {};
  for (const [flag, key] of [["--scorer-model", "scorerModel"], ["--last-seen-rubric-commit", "lastSeenRubricCommit"], ["--parallel-cap", "parallelCap"]]) {
    if (flags[flag] !== undefined) { reg[key] = flags[flag]; sets[key] = flags[flag]; }
  }
  if (Object.keys(sets).length > 0) saveRegistry(ws, reg);
  okOut({ scorerModel: reg.scorerModel, lastSeenRubricCommit: reg.lastSeenRubricCommit, parallelCap: reg.parallelCap ?? PARALLEL_CAP, ...(Object.keys(sets).length ? { applied: sets } : {}) });
}

function cmdAdd({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  // variant 是派发处理组（实验设计变量）：登记后冻结，渐进技能升链不改此值；升链事实用 --note 登记。
  const level = flags["--level"];
  const variant = flags["--variant"];
  const batch = flags["--batch"];
  const session = flags["--session"];
  const card = flags["--card"];
  if (!name) fail("缺少场名", 2, ["sol add <场名> --level a|b|c --variant bare|core|full --batch <批次> [--session <sessId>] [--card <定义卡>]"]);
  if (!FIELD_NAME_RE.test(name)) fail(`场名不合法：${name}`, 2, ["模板 eval-<级别>-<模型短名>-<技能标识>-<yyyymmdd>-r<N>（与 start-eval.sh 同一正则）"]);
  if (!level || !["a", "b", "c"].includes(level)) fail("--level 必须是 a|b|c", 2);
  if (level !== name.match(/^eval-([abc])-/)?.[1]) fail(`--level ${level} 与场名前缀不符`, 2);
  if (!variant || !["bare", "core", "full"].includes(variant)) fail("--variant 必须是 bare|core|full", 2);
  if (!batch) fail("缺少 --batch <批次号>（同批多场用同一批次号）", 2);
  if (session !== undefined && !/^sess_[A-Za-z0-9._-]+$/.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2);
  if (variant !== "bare" && (!card || !card.trim() || card.trim().length < 4)) fail("非 bare 场必须带 --card <一句话定义卡>（本格测什么/技能版本/可证伪预期）", 2);
  const identity = join(ws, name, "eval-session.json");
  if (!existsSync(join(ws, name)) || !existsSync(identity)) fail(`worktree 或身份标识缺失：${identity}`, 1, ["先用 scripts/start-eval.sh <场名> 建场（唯一合法入口）"]);
  let ident;
  try { ident = JSON.parse(readFileSync(identity, "utf8")); }
  catch { fail(`eval-session.json 不可解析：${identity}`, 1); }
  if (ident.level !== level || (variant === "bare") !== (ident.skill === "bare")) {
    fail(`eval-session.json 与登记参数不符（level=${ident.level}, skill=${ident.skill}）`, 1, ["核对 --level/--variant 与建场参数一致"]);
  }
  const reg = loadRegistry(ws);
  if (findField(reg, name)) fail(`场已登记：${name}`, 1, ["改属性用 sol set；换名重新建场"]);
  const skillPath = variant === "bare" ? null : (flags["--skill-path"] ?? join(homedir(), ".agents", "skills", "tree-plant"));
  const { version, commit } = resolveSkillVersion(skillPath, variant);
  const hostModel = flags["--host-model"];
  if (!hostModel) fail("缺少 --host-model <模型>", 2, ["建场宿主模型（创建会话时也用它）"]);
  const field = migrateField({
    name, batch, level, variant, sessionId: session ?? null,
    skillPath, skillRef: variant === "bare" ? "bare" : null,
    skillVersion: version, skillCommit: commit, hostModel,
    definitionCard: variant === "bare" ? "裸跑对照：不用技能" : card.trim(),
    status: "created",
  });
  if (variant !== "bare" && !field.skillRef) field.skillRef = `v${version} (${(commit ?? "unknown").slice(0, 7)})`;
  reg.fields.push(field);
  saveRegistry(ws, reg);
  okOut({ added: name, batch, status: field.status, skillVersion: version, skillCommit: commit, note: commit ? null : "技能仓不是 git 仓库，提交号未固定——评分清单将缺提交号" });
}

const TRANSITIONS = {
  created: ["dispatched", "archived", "superseded"],
  dispatched: ["running", "archived", "superseded"],
  running: ["terminal", "archived", "superseded"],
  terminal: ["scored", "archived", "superseded"],
  scored: ["archived", "superseded"],
  archived: [],
  superseded: [],
};

function cmdSet({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  // variant 冻结：处理组是派发前锁定的实验设计变量，本命令不提供 --variant；
  // 升链事实用 --note 登记（终态门禁按盘上终态产物判定，不依赖登记 variant）。
  if (!name) fail("缺少场名", 2, ["sol set <场名> [--status <状态>] [--note <说明>] [--needs-user <说明>] [--session <新id>] [--card <新卡>] [--batch <批次>]"]);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`, 1, ["sol status 查看已登记的场"]);
  const status = flags["--status"];
  const note = flags["--note"];
  const needsUser = flags["--needs-user"];
  const session = flags["--session"];
  const card = flags["--card"];
  const batch = flags["--batch"];
  if (status === undefined && note === undefined && needsUser === undefined && session === undefined && card === undefined) {
    fail("没有任何变更（--status/--note/--needs-user/--session/--card 至少一个）", 2);
  }
  let newStatus = null;
  if (status !== undefined) {
    if (typeof status !== "string" || !Object.hasOwn(TRANSITIONS, status)) fail(`未知状态：${status}`, 2, [`合法：${Object.keys(TRANSITIONS).join("/")}`]);
    if (status !== field.status && !TRANSITIONS[field.status].includes(status)) {
      fail(`状态转移被拒绝：${field.status} → ${status}`, 1, [`合法出口：${TRANSITIONS[field.status].join("/") || "无"}`]);
    }
    if ((status === "archived" || status === "superseded") && !note) fail(`${status} 必须带 --note <原因>`);
    if (status === "scored" && !batch) fail("scored 转移必须带 --batch <批次号>", 2, ["批次号写入 scoredBatch，是派场门禁的评完判据"]);
    newStatus = status;
  }
  if (card !== undefined && (!card || !card.trim())) fail("--card 不能为空", 2);
  if (session !== undefined && !/^sess_[A-Za-z0-9._-]+$/.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2);
  const idempotent = newStatus !== null && newStatus === field.status && note === undefined && needsUser === undefined && session === undefined && card === undefined && batch === undefined;
  if (idempotent) { okOut({ field: name, status: field.status, idempotent: true, note: "目标状态已存在，无其他变更" }); return; }
  if (newStatus === "dispatched") field.dispatchedAt = new Date().toISOString();
  if (newStatus === "terminal") field.terminalAt = new Date().toISOString();
  if (newStatus === "scored") field.scoredBatch = batch;
  if (newStatus !== null) field.status = newStatus;
  if (card !== undefined) field.definitionCard = card.trim();
  if (needsUser !== undefined) field.needsUser = needsUser === "" ? null : needsUser;
  if (session !== undefined) {
    field.sessionIds = [...new Set([...(field.sessionIds ?? []), session])];
    field.sessionId = session;
  }
  if (note !== undefined) field.notes.push({ at: new Date().toISOString(), note });
  saveRegistry(ws, reg);
  okOut({ field: name, status: field.status, needsUser: field.needsUser, sessionIds: field.sessionIds, scoredBatch: field.scoredBatch });
}

function cmdShow({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  if (!name) fail("缺少场名", 2);
  const field = findField(loadRegistry(ws), name);
  if (!field) fail(`场未登记：${name}`, 1);
  okOut(field);
}

function cmdExclude({ flags, positional }) {
  const [name] = positional;
  const note = flags["--note"];
  const ws = workspaceOf(flags);
  if (!name || !note) fail("用法: sol exclude <场名> --note <原因>", 2);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`, 1);
  field.excluded = true;
  field.notes.push({ at: new Date().toISOString(), note: `排除：${note}` });
  saveRegistry(ws, reg);
  okOut({ field: name, excluded: true, note: "该场从证据与评分门禁中排除；评分仓侧声明由评分侧主体流程处理" });
}

/** dispatch 门禁（读部分）。 */
function dispatchGate(reg, field, db, cap) {
  const blockers = [];
  if (!field.definitionCard || !field.definitionCard.trim()) blockers.push("缺定义卡——sol set --card 补齐（本格测什么/技能版本/可证伪预期）");
  if (!field.sessionId) blockers.push("缺会话 id——CreateSession 后 sol set --session <id> 回填");
  const previousBatches = {};
  for (const f of reg.fields) {
    if (f.name === field.name || !f.batch || f.batch === field.batch) continue;
    (previousBatches[f.batch] ??= []).push(f);
  }
  for (const [b, fs] of Object.entries(previousBatches)) {
    const open = fs.filter((f) => !["scored", "archived", "superseded"].includes(f.status) && !f.excluded);
    if (open.length > 0) blockers.push(`上一批次 ${b} 未评完（${open.map((f) => `${f.name}:${f.status}`).join("、")}）——上批全部 scored/archived（或 excluded）才放行新批`);
  }
  const sameBatchOpen = reg.fields.filter((f) => f.batch === field.batch && f.name !== field.name && !["scored", "archived", "superseded"].includes(f.status) && !f.excluded).length;
  if (sameBatchOpen + 1 > cap) blockers.push(`批次 ${field.batch} 在场数将达 ${sameBatchOpen + 1}，超过并行上限 ${cap}（调整用 sol config --parallel-cap）`);
  if (field.sessionId && dbExists(db)) {
    const sig = treeSignals(db, field.sessionId);
    if (!sig.found) blockers.push("会话在会话库不存在——核对 sol set --session 是否写错");
  }
  return blockers;
}

function cmdDispatch({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  if (!name) fail("缺少场名", 2);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`, 1);
  if (field.status !== "created") fail(`状态为 ${field.status}，只能从 created 派出`, 1);
  const cap = Number(reg.parallelCap) || PARALLEL_CAP;
  const blockers = dispatchGate(reg, field, db, cap);
  if (blockers.length > 0) fail("派出门禁未通过（登记未改动）", 1, blockers);
  field.status = "dispatched";
  field.dispatchedAt = new Date().toISOString();
  saveRegistry(ws, reg);
  okOut({ field: name, status: "dispatched", next: ["评测会话第一轮回复入库后跑 experiment-preflight --session；随后挂 zsession-wait 守望"] });
}

function cmdVerifyDispatch({ flags }) {
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  const batch = flags["--batch"];
  if (!batch) fail("缺少 --batch <批次号>", 2);
  const reg = loadRegistry(ws);
  const cap = Number(reg.parallelCap) || PARALLEL_CAP;
  const probe = migrateField({ name: `eval-a-probe-${batch}`, batch, level: "a", variant: "full", definitionCard: "probe", sessionId: null });
  const blockers = dispatchGate(reg, probe, db, cap).filter((b) => !b.includes("会话在会话库不存在"));
  okOut({ batch, canDispatch: blockers.length === 0, blockers, note: "本命令只读；实际派出用 sol dispatch <场名>" });
  if (blockers.length > 0) process.exitCode = 1;
}

/** close 门禁（读部分）：终态四查。 */
function closeGate(field, dbPath, ws, quietMs) {
  const v = verdictOf(field, dbPath, ws, quietMs);
  const checks = [];
  checks.push({ check: "会话存在且静默达标", ok: !["session-not-found", "db-missing"].includes(v.verdict) && v.quiet === true, detail: { verdict: v.verdict, quiet: v.quiet } });
  checks.push({ check: "整棵会话树无在途工具/workflow/排队输入", ok: !["running", "queued-input"].includes(v.verdict), detail: { runningToolsStale: v.runningToolsStale } });
  const terminalOk = field.variant === "bare" ? v.verdict === "finished-bare" : v.terminalState === "delivered";
  checks.push({
    check: field.variant === "bare" ? "bare 格：outcome=completed" : "终态文件 delivered（场 worktree 的 .run/finish.json 或 .run/harvest.json 任一）",
    ok: terminalOk,
    detail: { terminalFile: v.terminalFile, terminalState: v.terminalState, ...(v.chainUpgrade ? { chainUpgrade: true, chainNote: v.chainNote } : {}), outcome: v.lastOutcome },
  });
  checks.push({ check: "会话 outcome=completed（interrupted/error 不可评分）", ok: v.lastOutcome === "completed", detail: { outcome: v.lastOutcome } });
  const git = spawnSync("git", ["-C", join(ws, field.name), "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  const dirty = git.status === 0 ? git.stdout.split("\n").filter((l) => l.length > 0).length : null;
  checks.push({ check: "worktree 干净（dirty=0）", ok: dirty === 0, detail: { dirty } });
  return { checks, v, allOk: checks.every((c) => c.ok) };
}

function cmdClose({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  if (!name) fail("缺少场名", 2);
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`场未登记：${name}`, 1);
  if (!["dispatched", "running"].includes(field.status)) fail(`状态为 ${field.status}，只有 dispatched/running 可收尾`, 1, ["评分用 sol score-ready；关闭用 sol set --status archived --note"]);
  const quietMs = Number(flags["--quiet-sec"] ?? QUIET_MS_DEFAULT / 1000) * 1000;
  const { checks, v, allOk } = closeGate(field, db, ws, quietMs);
  if (!allOk) fail("终态门禁未通过（登记未改动）", 1, checks.filter((c) => !c.ok).map((c) => `${c.check} —— ${JSON.stringify(c.detail)}`).concat(["停判疑虑用 zsession-wait 做最终停判后再试"]));
  field.status = "terminal";
  field.terminalAt = new Date().toISOString();
  if (v.needsUser && !field.needsUser) field.needsUser = v.needsUser;
  saveRegistry(ws, reg);
  okOut({
    field: name, status: "terminal", needsUser: field.needsUser, childCount: v.childCount,
    terminalFile: v.terminalFile,
    ...(v.chainUpgrade ? { chainUpgrade: true, chainNote: v.chainNote } : {}),
  });
}

function cmdScoreReady({ flags, positional }) {
  const names = positional;
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  const batch = flags["--batch"];
  const rubric = join(ws, "rubric");
  if (names.length === 0) fail("缺少场名（可多个，同题同变体合成一份清单）", 2);
  if (!batch) fail("缺少 --batch <批次号>", 2);
  const reg = loadRegistry(ws);
  const fields = names.map((n) => {
    const f = findField(reg, n);
    if (!f) fail(`场未登记：${n}`, 1);
    return f;
  });
  const blockers = [];
  for (const f of fields) {
    if (f.excluded) blockers.push(`${f.name} 已被排除（sol exclude 记录），不进证据`);
    if (f.status !== "terminal") blockers.push(`${f.name} 登记状态 ${f.status}（需 terminal——先 sol close）`);
    const v = verdictOf(f, db, ws);
    if (!["finished", "finished-bare"].includes(v.verdict)) blockers.push(`${f.name} 机器裁定 ${v.verdict}（需 finished/finished-bare）`);
  }
  if (new Set(fields.map((f) => f.level)).size > 1 || new Set(fields.map((f) => f.variant)).size > 1) {
    blockers.push("一份清单只能同题同变体（level/variant 必须一致）");
  }
  const runs = spawnSync("sqlite3", ["-readonly", db,
    `select count(*) from dwf_run where cwd = '${sessEsc(rubric)}' and status in ('pending','running');`], { encoding: "utf8", timeout: 15_000 });
  const activeRuns = Number((runs.stdout || "0").trim());
  if (activeRuns > 0 && !flags["--allow-parallel"]) {
    blockers.push(`评分仓有 ${activeRuns} 个在跑评分 workflow——同冻结点并行需 --allow-parallel <理由>`);
  }
  const manifestPath = join(rubric, "scores", "experiments", `${batch}.json`);
  if (existsSync(manifestPath) && !flags["--force"]) {
    blockers.push(`清单已存在：${manifestPath}——确属重跑（上次失败且无评分记录）时加 --force`);
  }
  if (!reg.scorerModel) blockers.push("未配置评分员模型——sol config --scorer-model <模型>");
  const warnings = [];
  const dirty = spawnSync("git", ["-C", rubric, "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  if (dirty.status !== 0) warnings.push("评分仓不是 git 仓库或不可读——入库步骤将不可用");
  else {
    const n = dirty.stdout.split("\n").filter((l) => l.length > 0).length;
    if (n > 0) warnings.push(`评分仓有 ${n} 个未提交改动（含他人/往期遗留）——入库只暂存本批次文件，禁整目录暂存`);
  }
  if (blockers.length > 0) fail("评分门禁未通过", 1, blockers);
  const bare = fields[0].variant === "bare";
  const skillVersionSpec = bare ? "none" : `tree-plant ${fields[0].skillVersion}${fields[0].skillCommit ? ` (${fields[0].skillCommit.slice(0, 7)})` : ""}`;
  const specs = fields.map((f) => `${f.name}=${f.sessionId}:${f.level}:${f.variant}:${skillVersionSpec}`);
  okOut({
    batch, ok: true, manifest: manifestPath, warnings,
    steps: [
      `cd ${rubric} && node experiment-manifest-from-sessions.mjs ${batch} ${db} ${specs.map((s) => `"${s}"`).join(" ")}${flags["--force"] ? " --force" : ""}`,
      `cd ${rubric} && node experiment-analysis.mjs validate scores/experiments/${batch}.json`,
      `cd ${rubric} && node experiment-preflight.mjs scores/experiments/${batch}.json`,
      `CreateWorkflow: path=<rubric>/.zcode/workflows/skill-optimization-round.dwf.ts, args={manifest:"${manifestPath}", finalize:true, analyze:true}, subagent_model:"${reg.scorerModel}"`,
    ],
    note: "清单生成后到 workflow 结束期间评分仓不提交（冻结点=生成时刻 HEAD）",
  });
}

function cmdStatus({ flags }) {
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  const reg = loadRegistry(ws);
  const rows = reg.fields.map((f) => verdictOf(f, db, ws));
  const actionable = rows.filter((r) => ACTIONABLE.has(r.verdict));
  const summary = {
    total: rows.length,
    inFlight: rows.filter((r) => ["running", "queued-input", "preparing", "active-recent"].includes(r.verdict)).length,
    finishedAwaitingClose: rows.filter((r) => ["dispatched", "running"].includes(r.registry) && ["finished", "finished-bare"].includes(r.verdict)).length,
    blocked: rows.filter((r) => r.verdict === "blocked").length,
    actionableCount: actionable.length,
    actionable: actionable.map((r) => `${r.field}(${r.verdict})`),
    closed: rows.filter((r) => r.verdict === "closed").length,
    normal: actionable.length === 0,
  };
  okOut({ summary, fields: rows, note: "现状陈述只允许引用本命令输出；running/active-recent 场的最终停判用 zsession-wait" });
}

function cmdVerifyDelivery({ flags, positional }) {
  const [target] = positional;
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  if (!target) fail("用法: sol verify-delivery <场名|会话id>", 2);
  let sessionId = target;
  if (!target.startsWith("sess_")) {
    const field = findField(loadRegistry(ws), target);
    if (!field) fail(`既不是场名也不是会话 id：${target}`, 2);
    if (!field.sessionId) fail(`场 ${target} 尚无会话 id`, 1);
    sessionId = field.sessionId;
  } else if (!/^sess_[A-Za-z0-9._-]+$/.test(target)) fail(`会话 id 非法：${target}`, 2);
  const sig = treeSignals(db, sessionId);
  if (!sig.found) fail(`会话不存在：${sessionId}`, 1, ["核对 id；换会话后先 sol set --session 更新登记"]);
  const r = spawnSync("sqlite3", ["-readonly", db,
    `select json_object('pending', count(*)) from session_input where session_id='${sessEsc(sessionId)}' and status='admitted' and delivery='queue';`],
    { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) fail("会话库查询失败", 1, ["用 sol doctor 检查库"]);
  const pending = JSON.parse(r.stdout || "{}").pending ?? 0;
  okOut({
    sessionId, queuePending: pending, delivered: pending === 0,
    note: pending === 0
      ? "队列已空=已投递；「宿主已按消息行动」需人工读投递时间之后的回复核对"
      : "仍有待投递消息——入队不等于送达；要立刻生效先打断再发",
  });
  if (pending !== 0) process.exitCode = 1;
}

function cmdPrompt({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf(flags);
  if (!name) fail("缺少场名", 2);
  const field = findField(loadRegistry(ws), name);
  if (!field) fail(`场未登记：${name}`, 1);
  if (!field.definitionCard && field.variant !== "bare") fail(`场缺定义卡：${name}`, 1, ["sol set --card <一句话定义卡> 补齐"]);
  const tplFile = field.variant === "bare" ? "field-prompt-bare.md" : field.variant === "core" ? "field-prompt-core.md" : "field-prompt-full.md";
  const tpl = readFileSync(join(SKILL_DIR, "templates", tplFile), "utf8");
  const rep = (s) => s
    .replaceAll("{{场名}}", () => field.name)
    .replaceAll("{{级别}}", () => field.level.toUpperCase())
    .replaceAll("{{工作区}}", () => ws)
    .replaceAll("{{题面}}", () => ({ a: "assignments/subagent-workflow/assignment.md", b: "assignments/autoresearch/assignment.md", c: "assignments/memory-system.md" }[field.level]))
    .replaceAll("{{宿主模型}}", () => field.hostModel ?? "")
    .replaceAll("{{定义卡}}", () => field.definitionCard ?? "裸跑对照：不用技能")
    .replaceAll("{{技能引用}}", () => field.skillRef ?? "bare")
    .replaceAll("{{技能版本}}", () => field.skillVersion ?? "unknown")
    .replaceAll("{{技能提交}}", () => field.skillCommit ? field.skillCommit.slice(0, 7) : "unknown");
  const out = rep(tpl);
  const leftover = out.match(/{{[^}]*}}/);
  if (leftover) fail(`模板存在未替换占位符：${leftover[0]}`, 1, ["模板与登记字段不匹配——检查模板文件"]);
  process.stdout.write(out);
}

function cmdDoctor({ flags }) {
  const ws = workspaceOf(flags);
  const db = dbOf(flags);
  const session = flags["--session"];
  const checks = [];
  const p = registryPath(ws);
  if (!existsSync(p)) checks.push({ check: "登记文件", ok: false, detail: `${p} 不存在（sol init）` });
  else {
    try { loadRegistry(ws); checks.push({ check: "登记文件", ok: true, detail: p }); }
    catch (e) { checks.push({ check: "登记文件", ok: false, detail: e.message }); }
  }
  if (!dbExists(db)) checks.push({ check: "会话库", ok: false, detail: `${db} 不存在` });
  else {
    const r = spawnSync("sqlite3", ["-readonly", db, "select count(*) from session limit 1;"], { encoding: "utf8", timeout: 15_000 });
    checks.push({ check: "会话库探测查询", ok: r.status === 0, detail: r.status === 0 ? db : (r.stderr || "查询失败") });
  }
  const tpMjs = join(homedir(), ".agents", "skills", "tree-plant", "tree-plant.mjs");
  if (existsSync(tpMjs)) {
    const src = readFileSync(tpMjs, "utf8");
    const conventionOk = Object.values(TERMINAL_FILES).every((f) => src.includes(f.replace(".json", "")));
    checks.push({ check: "终态文件约定与 tree-plant 一致", ok: conventionOk, detail: Object.values(TERMINAL_FILES).join("/") });
  }
  if (session) {
    const ps = spawnSync("ps", ["aux"], { encoding: "utf8", timeout: 15_000 });
    const mine = ps.status === 0
      ? ps.stdout.split("\n").filter((l) => l.includes("zqw-watch") && l.includes(session) && !l.includes(" grep "))
      : [];
    checks.push({ check: "额度守望（本会话）", ok: mine.length > 0, detail: mine.length > 0 ? `${mine.length} 个本会话守望进程` : "本会话无守望——有在途场或额度紧张时按 quota-wait 重挂", advisory: true });
  }
  const hardFail = checks.filter((c) => c.ok === false && !c.advisory);
  okOut({ ok: hardFail.length === 0, checks, note: "守望检查是提示性（advisory）；无在途场时不需要挂守望" });
  if (hardFail.length > 0) process.exitCode = 1;
}

// ---------- 入口 ----------

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--version" || cmd === "-v" || cmd === "-V") { console.log(VERSION); process.exit(0); }
if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(USAGE);
  process.exit(cmd ? 0 : 2);
}
if (rest.includes("--help")) { console.log(USAGE); process.exit(0); }
const dispatchTable = { init: cmdInit, config: cmdConfig, doctor: cmdDoctor, add: cmdAdd, set: cmdSet, show: cmdShow, exclude: cmdExclude, status: cmdStatus, dispatch: cmdDispatch, close: cmdClose, "score-ready": cmdScoreReady, "verify-delivery": cmdVerifyDelivery, prompt: cmdPrompt, "verify-dispatch": cmdVerifyDispatch };
if (!Object.hasOwn(dispatchTable, cmd)) fail(`未知命令：${cmd}`, 2, ["sol --help 查看命令清单"]);
try {
  dispatchTable[cmd](parseArgs(cmd, rest));
} catch (error) {
  fail(`执行失败：${error.message}`, 1, ["登记文件问题先 sol init --repair；会话库问题先 sol doctor"]);
}
