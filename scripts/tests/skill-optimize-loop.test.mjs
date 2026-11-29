import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { runCaptured, setSqlRunnerForTests, setPorcelainRunnerForTests } from "../../skills/self/dev-workflow/skill-optimize-loop/scripts/skill-optimize.mjs";
import { runMjsScript } from "./helpers/mjs-runner.mjs";

const SKILL_DIR = fileURLToPath(new URL("../../skills/self/dev-workflow/skill-optimize-loop/", import.meta.url));
const CLI = join(SKILL_DIR, "scripts", "skill-optimize.mjs");
const GUARD = join(SKILL_DIR, "scripts", "pretooluse-guard.mjs");
const CHECK = fileURLToPath(new URL("../check-skill-optimize-guard.mjs", import.meta.url));
const ASSIGNMENTS = { a: "assignments/subagent-workflow/assignment.md", b: "assignments/autoresearch/assignment.md", c: "assignments/memory-system.md" };
const MIN = 60_000;
const HOUR = 3_600_000;

// ---------- 进程内注入（仅有的两个产品注入口 + runCaptured，共三个测试缝隙） ----------

// sqlite 注入：node:sqlite 只读直读替代 sqlite3 CLI 子进程。连接按库路径缓存；
// 输出按 sqlite3 CLI 的单列单行格式拼（值 + 换行，NULL 打成空行）。库里没有的表或坏查询按
// sqlite3 CLI 的失败形态返回（非零退出码 + stderr 文案）。真读路径保留：库不存在的
// verdict=db-missing 分支在程序里先被 dbExists 拦下，注入根本不会被调到；4 个 watch 真进程内部
// 仍走真 sqlite3（它们是独立子进程，注入装不进去）。
const sqlConns = new Map();
const injectedSql = (db, sql) => {
  try {
    let conn = sqlConns.get(db);
    if (!conn) { conn = new DatabaseSync(db, { readOnly: true }); sqlConns.set(db, conn); }
    const row = conn.prepare(sql).get();
    const value = row === undefined ? "" : Object.values(row)[0];
    return { status: 0, stdout: `${value === null || value === undefined ? "" : String(value)}\n`, stderr: "", error: undefined };
  } catch (e) {
    return { status: 1, stdout: "", stderr: String(e?.message ?? e), error: undefined };
  }
};
setSqlRunnerForTests(injectedSql);

// porcelain 注入：默认所有目录干净。真 git 只保留 2 处 close（评测目录散落文件红的那条、
// 通过路径的那条），跑之前用 realPorcelain 临时关注入；要模拟脏目录的用例把目录登记进 porcelainDirtyDirs。
const porcelainDirtyDirs = new Set();
const injectedPorcelain = (dir) => porcelainDirtyDirs.has(dir)
  ? { status: 0, stdout: " M someone-left-this.txt\n", stderr: "", error: undefined }
  : { status: 0, stdout: "", stderr: "", error: undefined };
setPorcelainRunnerForTests(injectedPorcelain);
const withRealPorcelain = (fn) => {
  setPorcelainRunnerForTests(null);
  try { return fn(); } finally { setPorcelainRunnerForTests(injectedPorcelain); }
};

/** 真进程运行（保留给进程语义的被测对象：watch 生命周期与超时、SIGTERM、入口 --version、
 * batch 自身的 writeSync 直写、锁并发对、guard 抽样、check 真暂存）。 */
function run(args, env = {}, { cli = CLI } = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env } });
}

/** 进程内捕获式运行一条子命令（不起进程）：临时设好环境变量再直调 runCaptured，用完恢复。
 * 返回 { code, outs, error, text }：code 是退出码，outs[0] 是成功命令的 JSON 输出，
 * error 是失败时 fail 生成的输出对象（error.error 是文案），text 是 prompt 这类纯文本 stdout
 * （watch 的退出轮 JSON 收在 outs，batch 的 stdout 行收在 text）。 */
function rc(args, env = {}, captured = runCaptured) {
  const merged = { ...process.env, ...env };
  const prev = {};
  for (const [k, v] of Object.entries(merged)) { prev[k] = process.env[k]; process.env[k] = v; }
  try { return captured(args); }
  finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const json = (r) => r.outs[0];
/** 失败输出的可读文本（error 文案 + help 行）：等价于原来真进程 stdout 里的 JSON 内容 */
const failText = (r) => `${r.error?.error ?? ""}\n${(r.error?.help ?? []).join("\n")}`;

/**
 * 进程内跑一轮「必然超时」的 watch。单轮直调里前段与检查常落在同一毫秒（Date.now() 粒度 1ms，
 * 实测 0 出现率六成以上），max-hours 无论多小都无法确定触发 watch-timeout。走假时钟：
 * 注入的 sqlite 读被调到时（单轮检查 verdictOf 的第一跳）把 Date.now 前移 1 秒，
 * 之后的 elapsed 判定稳定成立；只包住这一次 rc 调用，用完恢复真时钟。
 */
function rcWatchTimeout(args, env = {}) {
  const realNow = Date.now;
  let shifted = false;
  Date.now = () => realNow() + (shifted ? 1000 : 0);
  setSqlRunnerForTests((db, sql) => { shifted = true; return injectedSql(db, sql); });
  try { return rc(args, env); }
  finally { Date.now = realNow; setSqlRunnerForTests(injectedSql); }
}

// 程序每次拿锁都往进程上挂一个退出时的锁清理监听器（单命令进程最多一两个；进程内直调几百条命令
// 就会超 Node 默认的 10 个上限）。清理本身无害（锁目录早已随事务结束删掉），这里解除告警上限。
process.setMaxListeners(0);

const GIT = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const git = (dir, ...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 15_000 });
const gitOut = (dir, ...args) => git(dir, ...args).stdout.trim();

/** 一次模型请求：开始、结束时间是毫秒时间戳，end 为 null 表示还没写结束时间；model 是该请求用的模型 */
const request = (id, session, start, end, input = 0, output = 0, reasoning = 0, model = "test-model") => ({ id, session, start, end, input, output, reasoning, model });

const insertUsage = (db, usage) => {
  const stmt = db.prepare("insert into model_usage values (?,?,?,?,?,?,?,?,?)");
  for (const r of usage) stmt.run(r.id, r.session, "completed", r.start, r.end ?? null, r.input, r.output, r.reasoning, r.model);
};

/** 往会话数据库里补几条请求（模拟评测会话后来又有活动） */
const addRequests = (dbPath, usage) => {
  const db = new DatabaseSync(dbPath);
  insertUsage(db, usage);
  db.close();
};

function makeFixtureDb(path, { sessionRows, messages, tools, inputs, runs, usage, usageTable }) {
  const db = new DatabaseSync(path);
  db.exec(`create table session (id text primary key, parent_id text, title text, task_type text, last_outcome text, time_created integer, time_updated integer);
    create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text, sequence integer);
    create table tool_usage (id text primary key, session_id text, status text, started_at integer);
    create table session_input (id text primary key, session_id text, status text, delivery text);
    create table dwf_run (id text primary key, parent_session_id text, cwd text, status text);`);
  if (usageTable) {
    db.exec(`create table model_usage (id text primary key, session_id text, status text, started_at integer, completed_at integer,
      input_tokens integer, output_tokens integer, reasoning_tokens integer, model_id text);`);
  }
  for (const r of sessionRows) db.prepare("insert into session values (?,?,?,?,?,?,?)").run(...r);
  for (const r of messages) db.prepare("insert into message values (?,?,?,?,?,?)").run(...r);
  for (const r of tools) db.prepare("insert into tool_usage values (?,?,?,?)").run(...r);
  for (const r of inputs) db.prepare("insert into session_input values (?,?,?,?)").run(...r);
  for (const r of runs) db.prepare("insert into dwf_run values (?,?,?,?)").run(...r);
  if (usageTable) insertUsage(db, usage);
  db.close();
}

// ---------- 仓库模板：每个测试进程建一次，之后只做 cpSync 复制（原来每个工作区逐仓 git init/add/commit） ----------

let TPL = null;
/** 三个模板：主仓（两提交历史：skill/ 先提交，other/ 后提交，所以 skillCommit ≠ head）、
 * 评测目录仓（身份文件 level=a + skill=sv9 随首次提交入库，供保真 close 的评测目录复制，复制件天生
 * dirty=0 且身份文件与 addField 的核对一致）、提交前检查仓（真暂存场景用）。模板 .git 无绝对路径依赖，
 * 复制件可以独立提交（已实测：提交号、archive 字节一致）。 */
function templates() {
  if (TPL) return TPL;
  const root = mkdtempSync(join(tmpdir(), "skill-optimize-tpl-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "other"), { recursive: true });
  mkdirSync(join(repo, "skill"), { recursive: true });
  writeFileSync(join(repo, "skill", "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody\n");
  writeFileSync(join(repo, "other", "README.md"), "other\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, ...GIT, "commit", "-q", "-m", "add skill");
  const skillCommit = gitOut(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "other", "README.md"), "other v2\n");
  git(repo, "add", "-A");
  git(repo, ...GIT, "commit", "-q", "-m", "touch other only");
  const head = gitOut(repo, "rev-parse", "HEAD");
  const evalRepo = join(root, "evalrepo");
  mkdirSync(join(evalRepo, ".run"), { recursive: true });
  writeFileSync(join(evalRepo, ".gitignore"), ".run/\n");
  writeFileSync(join(evalRepo, "eval-session.json"), JSON.stringify({ eval: "committed-identity", level: "a", skill: "sv9" }));
  git(evalRepo, "init", "-q");
  git(evalRepo, "add", "-A");
  git(evalRepo, ...GIT, "commit", "-q", "-m", "init");
  const checkRepo = join(root, "checkrepo");
  mkdirSync(checkRepo, { recursive: true });
  writeFileSync(join(checkRepo, "README.md"), "init\n");
  git(checkRepo, "init", "-q");
  git(checkRepo, "add", "-A");
  git(checkRepo, ...GIT, "commit", "-q", "-m", "init");
  TPL = { root, repo, skillCommit, head, evalRepo, checkRepo };
  return TPL;
}

/**
 * 临时评测工作区：会话数据库 + 放被测技能的 git 仓库（cpSync 主仓模板）+ 每条评测的工作目录 + 评分目录。
 * 评测目录默认只建目录和文件、不再是 git 仓：close 的 porcelain 已注入，只有保真 close 的评测目录
 * （cfg.realGit）才复制评测目录仓模板拿到真 git。评分目录只建目录：score-ready 的 porcelain 同样已注入。
 * 真仓模板的提交号（skillCommit / head）取模板值，复制件与模板同号。
 */
function makeWorkspace({ sessions = {}, messages = [], tools = [], inputs = [], runs = [], usage = [], usageTable = true, worktrees = {}, rubricDirty = false } = {}) {
  const tpl = templates();
  const ws = mkdtempSync(join(tmpdir(), "skill-optimize-test-"));
  const dbPath = join(ws, "db.sqlite");
  const now = Date.now();
  const sessionRows = Object.entries(sessions).map(([id, s]) => [
    id, s.parent ?? null, s.title ?? `t-${id}`, "interactive", s.outcome ?? null,
    now - HOUR, s.updated ?? now - 10 * MIN,
  ]);
  makeFixtureDb(dbPath, { sessionRows, messages, tools, inputs, runs, usage, usageTable });
  mkdirSync(join(ws, "scripts"), { recursive: true });
  const repo = join(ws, "repo");
  cpSync(tpl.repo, repo, { recursive: true });
  const skill = join(repo, "skill");
  const skillCommit = tpl.skillCommit;
  const head = tpl.head;
  for (const [name, cfg] of Object.entries(worktrees)) {
    const dir = join(ws, name);
    if (cfg.realGit) {
      // 保真 close 的评测目录：复制评测目录仓模板（身份文件已提交，porcelain 走真 git 时 dirty=0）
      cpSync(tpl.evalRepo, dir, { recursive: true });
    } else {
      mkdirSync(join(dir, ".run"), { recursive: true });
      writeFileSync(join(dir, ".gitignore"), ".run/\n");
      writeFileSync(join(dir, "eval-session.json"), JSON.stringify({ eval: name, level: name.match(/^eval-([abc])-/)?.[1] ?? "a", skill: cfg.skill ?? "sv1" }));
    }
    if (cfg.terminalFile) writeFileSync(join(dir, ".run", cfg.terminalFile), JSON.stringify({ terminal: cfg.terminalState ?? "delivered", pass: cfg.terminalState !== "blocked-needs-user" }));
    if (cfg.stray) writeFileSync(join(dir, cfg.stray), "x");
  }
  const rubric = join(ws, "rubric");
  mkdirSync(join(rubric, "scores", "experiments"), { recursive: true });
  writeFileSync(join(rubric, "scores", "experiments", ".keep"), "");
  if (rubricDirty) writeFileSync(join(rubric, "scores", "eval-someone-else.json"), "{}");
  return { ws, dbPath, repo, skill, skillCommit, head, rubric, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

/** 往技能目录提交一次改动（复制仓可独立提交）。返回值没人读，不再多跑一次 rev-parse。 */
function commitSkill(f, text = "body v2\n") {
  writeFileSync(join(f.skill, "SKILL.md"), `---\nname: fake\ndescription: x\nversion: 9.9.9\n---\n${text}`);
  git(f.repo, "add", "-A");
  git(f.repo, ...GIT, "commit", "-q", "-m", "change skill");
}

// 默认所有命令都以协调者 sess_main 执行（setupV4 把 sess_main 登记成协调写者）；
// 模拟其他会话用 envSession(f, "sess_x")，模拟没有会话身份用 envAnon(f)
const envOf = (f) => ({ EVAL_WORKSPACE: f.ws, EVAL_DB: f.dbPath, EVAL_SESSION: "sess_main" });
const envAnon = (f) => ({ EVAL_WORKSPACE: f.ws, EVAL_DB: f.dbPath });
const registryPath = (f) => join(f.ws, "scripts", "field-registry.json");
const registryOf = (f) => JSON.parse(readFileSync(registryPath(f), "utf8"));
const recordOf = (f, name) => registryOf(f).fields.find((x) => x.name === name);

/** 顺序执行多条子命令（准备测试数据用：进程内逐条直调，省掉每条命令各起一个进程）。任一条失败即让测试失败。 */
function runItems(f, items, env = envOf(f)) {
  for (const item of items) {
    const r = rc(item, env);
    assert.equal(r.code, 0, `子命令执行失败：${item.join(" ")} —— ${r.error?.error ?? JSON.stringify(r.outs[0] ?? null)}`);
  }
}

function addField(f, name, { type = "full", level, batch = "b1", session = "sess_s1", brief = "测 full 完整流程：自动检查项 10/10", commit, iteration } = {}) {
  const args = ["add", name, "--level", level ?? name.match(/^eval-([abc])-/)?.[1] ?? "a", "--type", type, "--batch", batch, "--host-model", "test-model"];
  if (session) args.push("--session", session);
  if (brief) args.push("--brief", brief);
  // 非 bare 评测要先有一个处于 evaluating 的回合，add --iteration 从它的候选提交物化快照
  if (type !== "bare") {
    const itId = iteration ?? `it-${name}`;
    ensureIteration(f, itId, commit ?? f.skillCommit);
    args.push("--iteration", itId);
  }
  args.push("--skill-path", f.skill);
  const r = rc(args, envOf(f));
  assert.equal(r.code, 0, `${name} add 失败：${r.error?.error ?? ""}`);
  return r;
}

/** 给非 bare 评测用的回合：建到 evaluating（幂等——已是 evaluating 且候选提交一致就直接复用）。 */
function ensureIteration(f, id, commit) {
  const reg = registryOf(f);
  const existing = (reg.iterations ?? []).find((it) => it.id === id);
  if (existing && existing.state === "evaluating" && existing.candidateCommit === commit) return;
  writeRecord(f, `${id}.json`, goodRecord(id));
  runItems(f, [
    ["iteration", "create", "--record", `${id}.json`],
    ["iteration", "approve", id],
    ["iteration", "implementation-start", id, "--worker-type", "worker"],
    ["iteration", "register-worker", id, "--worker-session", "sess_w1"],
    ["iteration", "evaluation-start", id, "--candidate-commit", commit],
  ], envSession(f, "sess_main"));
}

/** dispatch 并断言通过。 */
function dispatchField(f, name) {
  const r = rc(["dispatch", name], envOf(f));
  assert.equal(r.code, 0, `${name} dispatch 失败：${r.error?.error ?? ""}`);
  return r;
}

// ---------- 快照缓存：真实物化一次，之后 addFieldCached 只复制快照目录并克隆这条真实记录 ----------

let SNAPSHOT_CACHE = null;
/** 进程内第一次需要时真实物化一次（gitRepoOf + cat-file + archive + tar），缓存快照目录和
 * add 写进记录的整条记录。缓存工作区不清理（快照目录要一直当复制源）。 */
function snapshotCache() {
  if (SNAPSHOT_CACHE) return SNAPSHOT_CACHE;
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-cache-20261126-r1": { skill: "sv9" } } });
  setupV4(f);
  addField(f, "eval-a-cache-20261126-r1");
  const field = recordOf(f, "eval-a-cache-20261126-r1");
  SNAPSHOT_CACHE = { dir: join(f.ws, "snapshots", "eval-a-cache-20261126-r1"), field };
  return SNAPSHOT_CACHE;
}

/**
 * 非物化断言用的 add：复制缓存快照目录 + 克隆真实 add 写进记录的那条记录（只改名/批次/级别/类型/
 * 会话/说明/回合/快照路径，其余字段——包括快照校验码和提交号——原样来自真实 add，不手写字段），
 * 手写记录后用 init --resign 重算校验码。与真实 add 的差别只剩快照从模板提交而不是本仓提交物化，
 * 断言快照物化细节的用例（add 参数校验、快照测试）继续走真实 addField。
 */
function addFieldCached(f, name, { type = "full", level, batch = "b1", session = "sess_s1", brief = "测 full 完整流程：自动检查项 10/10", iteration } = {}) {
  const cache = snapshotCache();
  const resolvedLevel = level ?? name.match(/^eval-([abc])-/)?.[1] ?? "a";
  const reg = registryOf(f);
  assert.equal(reg.fields.some((x) => x.name === name), false, `评测已记录过：${name}`);
  const field = JSON.parse(JSON.stringify(cache.field));
  field.name = name;
  field.batch = batch;
  field.level = resolvedLevel;
  field.cell = `${resolvedLevel}:${type}`;
  field.variant = type;
  field.sessionId = session ?? null;
  field.sessionIds = session ? [session] : [];
  field.definitionCard = type === "bare" ? "裸跑对照：不用技能" : brief.trim();
  field.iterationId = type === "bare" ? null : (iteration ?? `it-${name}`);
  if (type === "bare") {
    field.snapshot = null;
    field.skillPath = null;
    field.skillRef = "bare";
    field.skillVersion = "none";
    field.skillCommit = null;
  } else {
    mkdirSync(join(f.ws, "snapshots"), { recursive: true });
    const dest = join(f.ws, "snapshots", name);
    rmSync(dest, { recursive: true, force: true });
    cpSync(cache.dir, dest, { recursive: true });
    field.snapshot = { ...field.snapshot, path: dest };
    field.skillPath = f.skill;
  }
  reg.fields.push(field);
  writeFileSync(registryPath(f), `${JSON.stringify(reg, null, 2)}\n`);
  const r = rc(["init", "--resign"], envOf(f));
  assert.equal(r.code, 0, `${name} 缓存克隆失败：${failText(r)}`);
  return {
    code: 0,
    outs: [{ added: name, batch, status: "created", skillVersion: field.skillVersion, skillCommit: field.skillCommit, iterationId: field.iterationId, snapshot: field.snapshot ? { path: field.snapshot.path, commit: field.snapshot.commit, hash: field.snapshot.hash } : null }],
  };
}

/** 建分类基准（默认三条流程同一组值：墙钟 1 小时、输出 100、输入 1000）。 */
function initBaselines(f, level, { wallHours = 1, outputTokens = 100, inputTokens = 1000, paths = ["core", "upgraded", "full"] } = {}) {
  runItems(f, paths.map((path) => ["baseline", "init", level, "--path", path, "--values", `${wallHours},${outputTokens},${inputTokens}`, "--user-ruling", `测试基准 ${level}:${path}`]), envSession(f, "sess_main"));
}

/** 把一条评测的状态依次改过去 */
function setStatus(f, name, ...statuses) {
  runItems(f, statuses.map((s) => ["set", name, "--status", s]));
}

const statusOf = (f) => json(rc(["status", "--json"], envOf(f)));
const rowOf = (st, name) => st.fields.find((x) => x.field === name);

const quietSessions = (ids) => Object.fromEntries(ids.map((id) => [id, { outcome: "completed", updated: Date.now() - 10 * MIN }]));

test("init 与 config：重复执行不改动、文件损坏后从备份恢复、配置读写", () => {
  const f = makeWorkspace();
  try {
    const created = json(rc(["init"], envOf(f)));
    assert.equal(created.created, true);
    assert.equal(created.schemaVersion, 4);
    // v4 新增的顶层事实：初始都不预设有效
    const fresh = registryOf(f);
    assert.equal(fresh.revision, 0);
    assert.equal(fresh.coordinator, null);
    assert.equal(fresh.stableCommit, "unknown");
    assert.equal(fresh.goal, null);
    assert.deepEqual(fresh.iterations, []);
    const again = json(rc(["init"], envOf(f)));
    assert.match(again.note, /未改动/);
    assert.equal(again.historical, false);
    // 改配置是写命令：先登记协调写者
    assert.equal(rc(["takeover", "--session", "sess_main", "--user-ruling", "本会话协调"], envSession(f, "sess_main")).code, 0);
    const cfg = rc(["config", "--scorer-model", "scorer-x", "--parallel-cap", "2", "--last-seen-scoring-commit", "abc1234"], envOf(f));
    assert.equal(json(cfg).applied.scorerModel, "scorer-x");
    assert.equal(json(cfg).applied.lastSeenRubricCommit, "abc1234");
    const read = json(rc(["config"], envOf(f)));
    assert.equal(read.parallelCap, "2");
    assert.equal(read.lastSeenRubricCommit, "abc1234");
    const reg = registryOf(f);
    assert.equal(reg.schemaVersion, 4);
    assert.match(reg.contentHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(reg.baselines, { a: null, b: null, c: null });
    // 每次成功写入 revision 加一（takeover 是第一次写入，config 是第二次）
    assert.equal(reg.revision, 2);
    writeFileSync(registryPath(f), "{broken");
    const broken = rc(["status"], envOf(f));
    assert.equal(broken.code, 1);
    assert.match(failText(broken), /评测记录文件损坏/);
    assert.match(failText(broken), /init --repair/);
    const repaired = rc(["init", "--repair"], envOf(f));
    assert.equal(repaired.code, 0);
    // 恢复回来的是上一次保存之前的版本
    assert.equal(json(rc(["config"], envOf(f))).scorerModel, null);
    assert.equal(rc(["status"], envOf(f)).code, 0);
  } finally { f.cleanup(); }
});

test("校验码：手改评测记录后读取失败；init --resign 后恢复；init --repair 恢复上一版；两个办法不能混用", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-h1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-h1-20261126-r1");
    rc(["set", "eval-a-h1-20261126-r1", "--note", "备注一"], envOf(f));
    // 备份里是上一次保存之前的版本：有这条评测，还没有备注
    const backupBefore = JSON.parse(readFileSync(`${registryPath(f)}.bak`, "utf8"));
    assert.equal(backupBefore.fields[0].status, "created");
    assert.deepEqual(backupBefore.fields[0].notes, []);
    // 手改状态，校验码没跟着变：读取失败，提示里写明两个恢复办法
    handEdit(f, (reg) => { reg.fields[0].status = "running"; });
    const tampered = rc(["status"], envOf(f));
    assert.equal(tampered.code, 1);
    assert.match(failText(tampered), /校验码对不上/);
    assert.match(failText(tampered), /从上一版恢复：skill-optimize init --repair/);
    assert.match(failText(tampered), /确认当前内容无误后重新计算校验码：skill-optimize init --resign/);
    assert.equal(rc(["show", "eval-a-h1-20261126-r1"], envOf(f)).code, 1);
    // 改记录的命令同样被拦，不会去动文件
    assert.equal(rc(["set", "eval-a-h1-20261126-r1", "--note", "x"], envOf(f)).code, 1);
    assert.equal(registryOf(f).fields[0].status, "running");
    // 办法二：确认内容无误，重新计算校验码。备份不被手改过的内容覆盖
    const resigned = rc(["init", "--resign"], envOf(f));
    assert.equal(resigned.code, 0, failText(resigned));
    assert.equal(json(resigned).resigned, true);
    assert.equal(registryOf(f).contentHash, json(resigned).contentHash);
    assert.equal(rc(["status"], envOf(f)).code, 0);
    assert.equal(recordOf(f, "eval-a-h1-20261126-r1").status, "running");
    const backup = JSON.parse(readFileSync(`${registryPath(f)}.bak`, "utf8"));
    assert.equal(backup.contentHash, hashOf(backup));
    assert.deepEqual(backup.fields[0].notes, []);
    // 再手改一次，办法一：从备份恢复上一版
    handEdit(f, (reg) => { reg.fields[0].status = "archived"; });
    assert.equal(rc(["status"], envOf(f)).code, 1);
    assert.equal(rc(["init", "--repair", "--resign"], envOf(f)).code, 2);
    const repaired = rc(["init", "--repair"], envOf(f));
    assert.equal(repaired.code, 0, failText(repaired));
    assert.equal(recordOf(f, "eval-a-h1-20261126-r1").status, "created");
    assert.deepEqual(registryOf(f).fields[0].notes, []);
    // 校验码被整个删掉，同样算对不上
    handEdit(f, (reg) => { delete reg.contentHash; });
    assert.equal(rc(["status"], envOf(f)).code, 1);
    assert.equal(rc(["init", "--repair"], envOf(f)).code, 0);
    assert.equal(rc(["status"], envOf(f)).code, 0);
    // --resign 救不了损坏的 JSON
    writeFileSync(registryPath(f), "{broken");
    assert.equal(rc(["init", "--resign"], envOf(f)).code, 1);
    assert.equal(rc(["status"], envOf(f)).code, 1);
  } finally { f.cleanup(); }
});

/** 绕过程序直接改评测记录文件（模拟有人手改），校验码不跟着变 */
function handEdit(f, mutate) {
  const reg = registryOf(f);
  mutate(reg);
  writeFileSync(registryPath(f), JSON.stringify(reg, null, 2));
}

/** 和程序同样的算法：去掉 contentHash 和 updatedAt 之后做 JSON.stringify，再算 sha256 */
function hashOf(reg) {
  const { contentHash, updatedAt, ...rest } = reg;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

test("旧版记录（v2/v3）只读不写回：status 照常工作、写命令拒绝并提示 migrate-v4、文件字节不变", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-h2-20261126-r1": { skill: "sv9" }, "eval-a-h2c-20261126-r1": { skill: "sv9" } } });
  try {
    const old = {
      schemaVersion: 2,
      workspace: f.ws,
      createdAt: "2026-11-26T00:00:00.000Z",
      scorerModel: null,
      lastSeenRubricCommit: "2519f3a",
      fields: [{
        name: "eval-a-h2-20261126-r1", batch: "", level: "a", variant: "full", cell: "a:full",
        sessionId: "sess_s1", sessionIds: ["sess_s1"], skillPath: null, skillRef: "sv14", skillVersion: null, skillCommit: null,
        hostModel: "m", definitionCard: "旧记录", status: "scored", needsUser: null, excluded: true, notes: [],
        dispatchedAt: null, terminalAt: null, scoredBatch: null, someoneElsesKey: "别的脚本写的键",
      }, {
        name: "eval-a-h2b-20261126-r1", batch: "", level: "a", variant: "bare", cell: "a:bare",
        sessionId: null, skillPath: null, skillRef: "bare", hostModel: "m", definitionCard: "旧记录", status: "created", notes: [],
      }],
    };
    mkdirSync(join(f.ws, "scripts"), { recursive: true });
    writeFileSync(registryPath(f), JSON.stringify(old, null, 2));
    const bytesBefore = readFileSync(registryPath(f), "utf8");
    // 只读命令照常工作，缺省键在内存里补齐供展示，文件一个字节都不动
    const st = rc(["status"], envOf(f));
    assert.equal(st.code, 0, failText(st));
    assert.equal(rowOf(json(st), "eval-a-h2-20261126-r1").verdict, "closed");
    assert.equal(readFileSync(registryPath(f), "utf8"), bytesBefore);
    const regNow = registryOf(f);
    assert.equal(regNow.schemaVersion, 2);
    assert.equal("contentHash" in regNow, false);
    assert.equal(regNow.fields[0].someoneElsesKey, "别的脚本写的键");
    assert.equal(rc(["show", "eval-a-h2-20261126-r1"], envOf(f)).code, 0);
    const initAgain = json(rc(["init"], envOf(f)));
    assert.match(initAgain.note, /未改动.*旧版记录.*migrate-v4/s);
    assert.equal(initAgain.historical, true);
    assert.equal(readFileSync(registryPath(f), "utf8"), bytesBefore);
    // 写命令一律拒绝，提示先迁移
    for (const args of [
      ["set", "eval-a-h2b-20261126-r1", "--note", "x"],
      ["add", "eval-a-h2c-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd"],
      ["config", "--scorer-model", "m"],
      ["exclude", "eval-a-h2b-20261126-r1", "--note", "x"],
      ["goal", "set", "targetScore", "9.5", "--user-ruling", "x"],
      ["takeover", "--session", "sess_s1", "--user-ruling", "x"],
      ["init", "--resign"],
    ]) {
      const r = rc(args, envOf(f));
      assert.equal(r.code, 1, `${args[0]} 遇到 v2 应该退出 1：${failText(r)}`);
      assert.match(failText(r), /migrate-v4/);
      assert.equal(readFileSync(registryPath(f), "utf8"), bytesBefore, `${args[0]} 不许写文件`);
    }
  } finally { f.cleanup(); }
});

test("migrate-v4：先备份 .v3.bak、缺失的新事实写 unknown / historical、迁移后写命令可用、重复迁移不动文件", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-h3-20261126-r1": { skill: "sv9" } } });
  try {
    const v3 = {
      schemaVersion: 3,
      workspace: f.ws,
      createdAt: "2026-11-26T00:00:00.000Z",
      scorerModel: "scorer-old",
      lastSeenRubricCommit: "2519f3a",
      baselines: { a: { netHours: 1.5, outputTokens: 100, inputTokens: 200 } },
      fields: [{
        name: "eval-a-h3-20261126-r1", batch: "b1", level: "a", variant: "core", cell: "a:core",
        sessionId: "sess_s1", sessionIds: ["sess_s1"], skillPath: null, skillRef: "v9", skillVersion: "9.9.9", skillCommit: null,
        skillDirty: false, hostModel: "m", definitionCard: "v3 记录", status: "created", needsUser: null,
        excluded: false, excludedAt: null, aborted: null, cost: null, score: null, settledAt: null, notes: [],
        dispatchedAt: null, terminalAt: null, scoredBatch: null, someoneElsesKey: "别的脚本写的键",
      }],
    };
    mkdirSync(join(f.ws, "scripts"), { recursive: true });
    // v3 记录带校验码（旧版程序保存时算的，算法和现在相同）
    const withHash = { ...v3, contentHash: hashOf(v3) };
    writeFileSync(registryPath(f), JSON.stringify(withHash, null, 2));
    const v3Bytes = readFileSync(registryPath(f), "utf8");
    const m = json(rc(["migrate-v4"], envOf(f)));
    assert.equal(m.migrated, true);
    assert.equal(m.from, 3);
    assert.equal(m.schemaVersion, 4);
    assert.equal(m.revision, 0);
    assert.equal(m.stableCommit, "unknown");
    assert.equal(m.goal, null);
    assert.equal(m.iterations, 0);
    // 备份是迁移前的原样内容，之后所有保存都不碰它
    const bak = readFileSync(`${registryPath(f)}.v3.bak`, "utf8");
    assert.equal(JSON.parse(bak).schemaVersion, 3);
    assert.equal(bak, v3Bytes);
    // 备份是旧版记录时，init --repair 不把文件恢复回旧版：提示先手工恢复再迁移
    writeFileSync(registryPath(f), "{broken");
    const repairOld = rc(["init", "--repair"], envOf(f));
    assert.equal(repairOld.code, 1);
    assert.match(failText(repairOld), /备份文件（.*）是旧版记录（v3）/);
    assert.match(failText(repairOld), /migrate-v4/);
    writeFileSync(registryPath(f), v3Bytes);
    // 只读命令对迁移前的 v3 也能展示（goal show 是 v4 概念，如实输出「没有目标」并提示迁移）
    const v3Goal = json(rc(["goal", "show"], envOf(f)));
    assert.equal(v3Goal.goal, null);
    assert.match(v3Goal.note, /v3 历史记录.*migrate-v4/s);
    // 再迁一次回到 v4，继续检查迁移结果
    assert.equal(rc(["migrate-v4"], envOf(f)).code, 0);
    const reg = registryOf(f);
    assert.equal(reg.schemaVersion, 4);
    assert.equal(reg.revision, 0);
    assert.equal(reg.coordinator, null);
    assert.equal(reg.stableCommit, "unknown");
    assert.equal(reg.goal, null);
    assert.deepEqual(reg.iterations, []);
    assert.equal(reg.scorerModel, "scorer-old");
    assert.equal(reg.createdAt, v3.createdAt);
    // 缺失的新事实：unknown / historical，不默认有效
    const field = reg.fields[0];
    assert.equal(field.actualPath, "unknown");
    assert.equal(field.capSet, "unknown");
    assert.equal(field.historical, true);
    assert.equal(field.someoneElsesKey, "别的脚本写的键");
    // v3 基准保留数值，来源标 unknown（不知道出处，不能当合格来源），并标临时（provisional）：
    // 只作兼容展示，不能当合格下调来源，也不能作为下调起点
    assert.deepEqual(reg.baselines.a, { netHours: 1.5, outputTokens: 100, inputTokens: 200, source: "unknown", provisional: true });
    // 分类基准从空开始：dispatch 和预算比较只认它
    assert.deepEqual(reg.categorizedBaselines, {});
    // 迁移后：读照常，写要先 takeover
    assert.equal(rc(["status"], envOf(f)).code, 0);
    const noCoordinator = rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "x"], envOf(f));
    assert.equal(noCoordinator.code, 1);
    assert.match(failText(noCoordinator), /还没有登记协调写者/);
    assert.equal(rc(["takeover", "--session", "sess_new", "--user-ruling", "接手"], { ...envOf(f), EVAL_SESSION: "sess_new" }).code, 0);
    assert.deepEqual(registryOf(f).coordinator, { sessionId: "sess_new", epoch: 1 });
    assert.equal(registryOf(f).revision, 1);
    // 再次迁移：v4 不动文件
    const beforeAgain = readFileSync(registryPath(f), "utf8");
    const again = json(rc(["migrate-v4"], envOf(f)));
    assert.equal(again.migrated, false);
    assert.equal(readFileSync(registryPath(f), "utf8"), beforeAgain);
    // 迁移时校验码对不上（手改过的 v3）会被拦：带着旧校验码改内容
    writeFileSync(registryPath(f), JSON.stringify({ ...withHash, schemaVersion: 3, scorerModel: "手改过" }, null, 2));
    const tampered2 = rc(["migrate-v4"], envOf(f));
    assert.equal(tampered2.code, 1);
    assert.match(failText(tampered2), /校验码对不上/);
  } finally { f.cleanup(); }
});

test("读到 schemaVersion 比 4 高的记录：读和写都直接拒绝，不碰文件", () => {
  const f = makeWorkspace();
  try {
    rc(["init"], envOf(f));
    handEdit(f, (reg) => { reg.schemaVersion = 5; });
    const bytesBefore = readFileSync(registryPath(f), "utf8");
    for (const args of [["status"], ["show", "x"], ["goal", "show"], ["iteration", "status"], ["set", "eval-a-x-20261126-r1", "--note", "x"], ["migrate-v4"]]) {
      const r = rc(args, envOf(f));
      assert.equal(r.code, 1, `${args.join(" ")} 遇到 v5 应该退出 1：${failText(r)}`);
      assert.match(failText(r), /schemaVersion（5）比本程序认识的（4）新/);
      assert.equal(readFileSync(registryPath(f), "utf8"), bytesBefore);
    }
  } finally { f.cleanup(); }
});

test("升级前记录、还在跑的评测：迁移后能确认结束（根模型按登记值核对）；源技能目录后来变了不再拦（内容身份由快照承担）", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2"]),
    usage: [request("seed-s1", "sess_s1", T0, T0, 0, 0, 0, "m"), request("seed-s2", "sess_s2", T0, T0, 0, 0, 0, "m")],
    worktrees: { "eval-a-old1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" }, "eval-a-old2-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" } },
  });
  try {
    // 旧版程序写的记录：有 skillCommit，没有 skillDirty；宿主模型是 m
    const oldRecord = (name, session) => ({
      name, batch: "b1", level: "a", variant: "full", cell: "a:full", sessionId: session, sessionIds: [session],
      skillPath: f.skill, skillRef: "v9", skillVersion: "9.9.9", skillCommit: f.skillCommit, hostModel: "m",
      definitionCard: "升级前记录的评测", status: "running", needsUser: null, excluded: false, notes: [],
      dispatchedAt: null, terminalAt: null, scoredBatch: null,
    });
    mkdirSync(join(f.ws, "scripts"), { recursive: true });
    const oldReg = { schemaVersion: 2, workspace: f.ws, scorerModel: null, lastSeenRubricCommit: null, fields: [oldRecord("eval-a-old1-20261126-r1", "sess_s1"), oldRecord("eval-a-old2-20261126-r1", "sess_s2")] };
    writeFileSync(registryPath(f), JSON.stringify(oldReg, null, 2));
    // 迁移前 close 是写命令，被拒绝
    const closedOnV2 = rc(["close", "eval-a-old1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(closedOnV2.code, 1);
    assert.match(failText(closedOnV2), /migrate-v4/);
    assert.equal(rc(["migrate-v4"], envOf(f)).code, 0);
    // 迁移后的记录没有协调写者：写命令（close 等）先接管
    assert.equal(rc(["takeover", "--session", "sess_main", "--user-ruling", "迁移后接管"], envSession(f, "sess_main")).code, 0);
    assert.equal(recordOf(f, "eval-a-old1-20261126-r1").status, "running");
    assert.equal(recordOf(f, "eval-a-old1-20261126-r1").skillDirty, false);
    assert.equal(recordOf(f, "eval-a-old1-20261126-r1").historical, true);
    const ok = rc(["close", "eval-a-old1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(ok.code, 0, failText(ok));
    assert.equal(recordOf(f, "eval-a-old1-20261126-r1").status, "terminal");
    // 结束时按结果文件记下实际流程（v4）：full 记录交出 full 结果文件 = full
    assert.equal(recordOf(f, "eval-a-old1-20261126-r1").actualPath, "full");
    // 源技能目录后来有了未提交的改动：不再影响在跑评测（评测内容身份由快照承担，旧记录没有快照）
    writeFileSync(join(f.skill, "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody 改过了\n");
    const afterSourceChange = rc(["close", "eval-a-old2-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(afterSourceChange.code, 0, failText(afterSourceChange));
    assert.equal(recordOf(f, "eval-a-old2-20261126-r1").status, "terminal");
    // 根会话模型和登记值不一致时 close 被拦
    const f2 = makeWorkspace({
      sessions: quietSessions(["sess_m1"]),
      usage: [request("seed-m1", "sess_m1", T0, T0, 0, 0, 0, "other-model")],
      worktrees: { "eval-a-old3-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" } },
    });
    try {
      mkdirSync(join(f2.ws, "scripts"), { recursive: true });
      writeFileSync(registryPath(f2), JSON.stringify({ ...oldReg, workspace: f2.ws, fields: [oldRecord("eval-a-old3-20261126-r1", "sess_m1")] }, null, 2));
      assert.equal(rc(["migrate-v4"], envOf(f2)).code, 0);
      assert.equal(rc(["takeover", "--session", "sess_main", "--user-ruling", "迁移后接管"], envSession(f2, "sess_main")).code, 0);
      const mismatch = rc(["close", "eval-a-old3-20261126-r1", "--quiet-sec", "5"], envOf(f2));
      assert.equal(mismatch.code, 1);
      assert.match(failText(mismatch), /根会话的实际模型和登记的宿主模型一致/);
      assert.match(failText(mismatch), /other-model/);
      assert.equal(recordOf(f2, "eval-a-old3-20261126-r1").status, "running");
    } finally { f2.cleanup(); }
  } finally { f.cleanup(); }
});

test("缺少 EVAL_WORKSPACE 时退出 2", () => {
  const saved = process.env.EVAL_WORKSPACE;
  delete process.env.EVAL_WORKSPACE;
  try {
    const r = rc(["status"]);
    assert.equal(r.code, 2);
    assert.match(failText(r), /EVAL_WORKSPACE/);
  } finally { if (saved !== undefined) process.env.EVAL_WORKSPACE = saved; }
});

test("add：参数全量校验；非 bare 绑定 evaluating 回合并物化快照；安装目录的未提交改动不再拦；bare 不绑回合", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" }, "eval-a-g2-20261126-r1": { skill: "bare" } } });
  try {
    setupV4(f);
    assert.equal(rc(["add"], envOf(f)).code, 2);
    assert.equal(rc(["add", "../evil", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).code, 2);
    assert.equal(rc(["add", "eval-b-g3-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).code, 2);
    assert.equal(rc(["add", "eval-a-g4-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).code, 2);
    assert.equal(rc(["add", "eval-a-g5-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd"], envOf(f)).code, 1);
    assert.equal(rc(["add", "eval-a-g2-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd"], envOf(f)).code, 1);
    // 非 bare 必须绑定回合
    const noIteration = rc(["add", "eval-a-g1-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd", "--skill-path", f.skill], envOf(f));
    assert.equal(noIteration.code, 2);
    assert.match(failText(noIteration), /--iteration/);
    // bare 不绑回合
    const bareWithIt = rc(["add", "eval-a-g2-20261126-r1", "--level", "a", "--type", "bare", "--batch", "b1", "--host-model", "m", "--iteration", "it-x", "--skill-path", f.skill], envOf(f));
    assert.equal(bareWithIt.code, 2);
    assert.match(failText(bareWithIt), /bare 评测不绑定回合/);
    // 改名前的参数不再被接受
    const oldType = rc(["add", "eval-a-g1-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m"], envOf(f));
    assert.equal(oldType.code, 2);
    assert.match(failText(oldType), /不认识的参数：--variant/);
    assert.equal(rc(["add", "eval-a-g1-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--card", "abcd"], envOf(f)).code, 2);
    const full = json(addField(f, "eval-a-g1-20261126-r1", { session: null }));
    assert.equal(full.skillVersion, "9.9.9");
    assert.equal(full.skillCommit, f.skillCommit);
    assert.equal(full.iterationId, "it-eval-a-g1-20261126-r1");
    assert.equal(full.snapshot.commit, f.skillCommit);
    assert.match(full.snapshot.hash, /^[0-9a-f]{64}$/);
    assert.equal(full.snapshot.path, join(f.ws, "snapshots", "eval-a-g1-20261126-r1"));
    assert.equal(existsSync(join(full.snapshot.path, "SKILL.md")), true);
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").sessionId, null);
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").skillDirty, null);
    const bare = json(addField(f, "eval-a-g2-20261126-r1", { type: "bare", brief: null }));
    assert.equal(bare.skillVersion, "none");
    assert.equal(bare.snapshot, null);
    assert.equal(recordOf(f, "eval-a-g2-20261126-r1").iterationId, null);
    assert.equal(recordOf(f, "eval-a-g2-20261126-r1").definitionCard, "裸跑对照：不用技能");
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").definitionCard, "测 full 完整流程：自动检查项 10/10");
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").cell, "a:full");
    assert.equal(rc(["add", "eval-a-g1-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd"], envOf(f)).code, 1);
    // 安装目录有未提交的改动：不再拦——快照固定的是候选提交里的内容，不是工作区内容
    writeFileSync(join(f.skill, "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody 未提交的改动\n");
    const f2 = makeWorkspace({ sessions: quietSessions(["sess_s2"]), worktrees: { "eval-a-g6-20261126-r1": { skill: "sv9" } } });
    try {
      setupV4(f2);
      writeFileSync(join(f2.skill, "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody 未提交\n");
      const dirty = json(addField(f2, "eval-a-g6-20261126-r1", { session: "sess_s2", commit: f2.skillCommit }));
      assert.equal(dirty.snapshot.commit, f2.skillCommit);
      // 快照内容来自提交，不含工作区里未提交的改动
      assert.match(readFileSync(join(dirty.snapshot.path, "SKILL.md"), "utf8"), /body\n/);
      assert.doesNotMatch(readFileSync(join(dirty.snapshot.path, "SKILL.md"), "utf8"), /未提交/);
    } finally { f2.cleanup(); }
  } finally { f.cleanup(); }
});

test("set：重复设同一个状态不改记录、不认识的状态退出 2、状态只能按顺序改、属性可改", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-g1-20261126-r1");
    assert.equal(rc(["set", "eval-a-g1-20261126-r1", "--status", "toString"], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-g1-20261126-r1"], envOf(f)).code, 2);
    setStatus(f, "eval-a-g1-20261126-r1", "dispatched", "running");
    const again = rc(["set", "eval-a-g1-20261126-r1", "--status", "running"], envOf(f));
    assert.equal(again.code, 0);
    assert.equal(json(again).idempotent, true);
    const withFlag = rc(["set", "eval-a-g1-20261126-r1", "--status", "running", "--needs-user", "有遗留"], envOf(f));
    assert.equal(withFlag.code, 0);
    assert.equal(json(withFlag).needsUser, "有遗留");
    const rebrief = rc(["set", "eval-a-g1-20261126-r1", "--brief", "新的评测说明"], envOf(f));
    assert.equal(json(rebrief).status, "running");
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").definitionCard, "新的评测说明");
    assert.equal(rc(["set", "eval-a-g1-20261126-r1", "--brief", "  "], envOf(f)).code, 2);
    setStatus(f, "eval-a-g1-20261126-r1", "terminal");
    assert.equal(rc(["set", "eval-a-g1-20261126-r1", "--status", "running"], envOf(f)).code, 1);
    assert.equal(rc(["set", "eval-a-g1-20261126-r1", "--status", "archived"], envOf(f)).code, 1);
    const scoredOk = rc(["set", "eval-a-g1-20261126-r1", "--status", "scored", "--note", "评完了"], envOf(f));
    assert.equal(scoredOk.code, 0);
    assert.equal(json(scoredOk).scoredBatch, "b1-a");
    const clear = rc(["set", "eval-a-g1-20261126-r1", "--needs-user", ""], envOf(f));
    assert.equal(clear.code, 0);
    assert.equal(json(clear).needsUser, null);
  } finally { f.cleanup(); }
});

test("set --session 把新会话 id 加进 sessionIds；show 输出整条记录；exclude 记下排除时间", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1", "sess_s2"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-g1-20261126-r1");
    setStatus(f, "eval-a-g1-20261126-r1", "dispatched");
    const re = rc(["set", "eval-a-g1-20261126-r1", "--session", "sess_s2"], envOf(f));
    assert.equal(re.code, 0);
    assert.deepEqual(json(re).sessionIds, ["sess_s1", "sess_s2"]);
    const shown = json(rc(["show", "eval-a-g1-20261126-r1"], envOf(f)));
    assert.equal(shown.sessionId, "sess_s2");
    assert.equal(shown.status, "dispatched");
    assert.equal(rc(["exclude", "eval-a-g1-20261126-r1"], envOf(f)).code, 2);
    const excluded = rc(["exclude", "eval-a-g1-20261126-r1", "--note", "用户指示排除"], envOf(f));
    assert.equal(excluded.code, 0);
    assert.equal(recordOf(f, "eval-a-g1-20261126-r1").excludedAt, json(excluded).excludedAt);
    assert.deepEqual(recordOf(f, "eval-a-g1-20261126-r1").notes.at(-1).note, "排除：用户指示排除");
    const st = statusOf(f);
    assert.equal(rowOf(st, "eval-a-g1-20261126-r1").verdict, "closed");
    assert.equal(st.summary.normal, true);
    assert.equal(rc(["show", "no-such-run"], envOf(f)).code, 1);
  } finally { f.cleanup(); }
});

test("status 的程序判断结果：blocked、bare、interrupted、scored-active、子会话在途、陈旧的 running 行", () => {
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_ok", "sess_bare", "sess_scq", "sess_sca", "sess_par"]),
      sess_int: { outcome: "interrupted", updated: Date.now() - 10 * MIN },
      sess_busy_child: { parent: "sess_par", outcome: null, updated: Date.now() - 10 * MIN },
    },
    tools: [
      ["t-child", "sess_busy_child", "running", Date.now() - 5_000],
      ["t-stale", "sess_ok", "running", 1000],
      ["t-fresh", "sess_sca", "running", Date.now() - 5_000],
    ],
    worktrees: {
      "eval-a-ok-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-blk-20261126-r1": { skill: "sv9", terminalFile: "harvest.json", terminalState: "blocked-needs-user" },
      "eval-a-bare-20261126-r1": { skill: "bare" },
      "eval-a-int-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-scq-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-sca-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-par-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-ok-20261126-r1", { session: "sess_ok" });
    addFieldCached(f, "eval-a-blk-20261126-r1", { session: "sess_ok", brief: "测 blocked 识别" });
    addFieldCached(f, "eval-a-bare-20261126-r1", { type: "bare", session: "sess_bare", brief: null });
    addFieldCached(f, "eval-a-int-20261126-r1", { session: "sess_int", brief: "测 interrupted 识别" });
    addFieldCached(f, "eval-a-scq-20261126-r1", { session: "sess_scq", brief: "测已评分且无活动" });
    addFieldCached(f, "eval-a-sca-20261126-r1", { session: "sess_sca", brief: "测已评分但又有活动" });
    addFieldCached(f, "eval-a-par-20261126-r1", { session: "sess_par", brief: "测子会话在途" });
    // scq、sca 推进到 scored；par 推进到 running
    setStatus(f, "eval-a-scq-20261126-r1", "dispatched", "running", "terminal");
    setStatus(f, "eval-a-sca-20261126-r1", "dispatched", "running", "terminal");
    setStatus(f, "eval-a-par-20261126-r1", "dispatched", "running");
    runItems(f, ["eval-a-scq-20261126-r1", "eval-a-sca-20261126-r1"].map((n) => ["set", n, "--status", "scored", "--note", "评完了"]));
    const st = statusOf(f);
    const by = Object.fromEntries(st.fields.map((x) => [x.field, x]));
    assert.equal(by["eval-a-ok-20261126-r1"].verdict, "finished");
    assert.equal(by["eval-a-blk-20261126-r1"].verdict, "blocked");
    assert.match(by["eval-a-blk-20261126-r1"].needsUser, /blocked-needs-user/);
    assert.equal(by["eval-a-bare-20261126-r1"].verdict, "finished-bare");
    assert.equal(by["eval-a-int-20261126-r1"].verdict, "finished-outcome-interrupted");
    assert.equal(by["eval-a-scq-20261126-r1"].verdict, "closed");
    assert.equal(by["eval-a-sca-20261126-r1"].verdict, "scored-active");
    assert.equal(by["eval-a-par-20261126-r1"].verdict, "running");
    assert.equal(by["eval-a-par-20261126-r1"].childCount, 1);
    // 没有请求数据的评测，耗时是 null
    assert.equal(by["eval-a-ok-20261126-r1"].cost, null);
    assert.equal(by["eval-a-ok-20261126-r1"].budget, null);
    assert.equal(st.summary.normal, false);
    // 结束检查通过了、但会话结果是 interrupted 的评测不能评分，也要人处理
    assert.deepEqual(st.summary.actionable, ["eval-a-blk-20261126-r1(blocked)", "eval-a-int-20261126-r1(finished-outcome-interrupted)", "eval-a-sca-20261126-r1(scored-active)"]);
  } finally { f.cleanup(); }
});

test("dispatch：检查通过才改状态并存基准快照；没建分类基准、上一批没评完、会话不存在、超过并行上限都会被拦", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s2", "sess_s3"]),
    worktrees: { "eval-a-d1-20261126-r1": { skill: "sv9" }, "eval-a-d2-20261126-r1": { skill: "sv9" }, "eval-a-d3-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-d1-20261126-r1", { batch: "old" });
    // 没建分类基准：dispatch 被拦，提示建基准的命令
    const noBaseline = rc(["dispatch", "eval-a-d1-20261126-r1"], envOf(f));
    assert.equal(noBaseline.code, 1);
    assert.match(failText(noBaseline), /基准还没有建立/);
    assert.match(failText(noBaseline), /baseline init a --path/);
    assert.equal(recordOf(f, "eval-a-d1-20261126-r1").status, "created");
    initBaselines(f, "a");
    setStatus(f, "eval-a-d1-20261126-r1", "dispatched");
    addFieldCached(f, "eval-a-d2-20261126-r1", { batch: "new", session: "sess_absent" });
    const prevOpen = rc(["dispatch", "eval-a-d2-20261126-r1"], envOf(f));
    assert.equal(prevOpen.code, 1);
    assert.match(failText(prevOpen), /上一批次 old 未评完/);
    assert.equal(recordOf(f, "eval-a-d2-20261126-r1").status, "created");
    assert.equal(rc(["set", "eval-a-d1-20261126-r1", "--status", "archived", "--note", "用户停用"], envOf(f)).code, 0);
    const gone = rc(["dispatch", "eval-a-d2-20261126-r1"], envOf(f));
    assert.equal(gone.code, 1);
    assert.match(failText(gone), /会话在会话数据库里不存在/);
    rc(["set", "eval-a-d2-20261126-r1", "--session", "sess_s2"], envOf(f));
    const dispatched = json(dispatchField(f, "eval-a-d2-20261126-r1"));
    assert.equal(recordOf(f, "eval-a-d2-20261126-r1").dispatchedAt !== null, true);
    // dispatch 存下这条评测自己的基准快照（full 存 full 一套）
    assert.deepEqual(dispatched.baselineSnapshot.full.version, 1);
    assert.deepEqual(dispatched.baselineSnapshot.full.values, { wallHours: 1, outputTokens: 100, inputTokens: 1000 });
    // 已经启动过的不能重复启动
    assert.equal(rc(["dispatch", "eval-a-d2-20261126-r1"], envOf(f)).code, 1);
    rc(["config", "--parallel-cap", "1"], envOf(f));
    addFieldCached(f, "eval-a-d3-20261126-r1", { batch: "new", session: "sess_s3" });
    const cap = rc(["dispatch", "eval-a-d3-20261126-r1"], envOf(f));
    assert.equal(cap.code, 1);
    assert.match(failText(cap), /并行上限/);
    assert.equal(rc(["verify-dispatch", "--batch", "new"], envOf(f)).code, 1);
  } finally { f.cleanup(); }
});

test("dispatch：上一批次里被排除的评测不算「没评完」，不拦新批次", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2"]),
    worktrees: { "eval-a-e1-20261126-r1": { skill: "sv9" }, "eval-a-e2-20261126-r1": { skill: "sv9" }, "eval-a-e3-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-e1-20261126-r1", { batch: "old" });
    addFieldCached(f, "eval-a-e2-20261126-r1", { batch: "old", session: "sess_s2" });
    setStatus(f, "eval-a-e1-20261126-r1", "dispatched", "running", "terminal");
    setStatus(f, "eval-a-e2-20261126-r1", "dispatched", "running", "terminal");
    // e1 的状态停在 terminal（没评完），但它被排除了；e2 评完了
    assert.equal(rc(["set", "eval-a-e2-20261126-r1", "--status", "scored", "--note", "评完了"], envOf(f)).code, 0);
    rc(["exclude", "eval-a-e1-20261126-r1", "--note", "用户指示排除"], envOf(f));
    addFieldCached(f, "eval-a-e3-20261126-r1", { batch: "new" });
    const d = rc(["dispatch", "eval-a-e3-20261126-r1"], envOf(f));
    assert.equal(d.code, 0, `被排除的评测不应拦新批次：${failText(d)}`);
    assert.equal(recordOf(f, "eval-a-e1-20261126-r1").status, "terminal");
    const vd = json(rc(["verify-dispatch", "--batch", "new"], envOf(f)));
    assert.ok(!vd.blockers.some((b) => b.includes("上一批次")), `被排除的评测不应算作批次没评完：${vd.blockers.join("；")}`);
  } finally { f.cleanup(); }
});

test("close：会话还在活动、工作目录有未提交改动、结束检查结果文件、bare 的通过路径、blocked 的回填", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_ok", "sess_bare", "sess_blocked"]),
      sess_recent: { outcome: "completed", updated: Date.now() - 10_000 },
    },
    usage: [
      request("seed-ok", "sess_ok", T0, T0, 0, 0, 0),
      request("seed-bare", "sess_bare", T0, T0, 0, 0, 0),
      request("seed-recent", "sess_recent", T0, T0, 0, 0, 0),
    ],
    worktrees: {
      "eval-a-c1-20261126-r1": { skill: "sv9", stray: "stray.txt", realGit: true },
      "eval-a-c2-20261126-r1": { skill: "bare" },
      "eval-a-c3-20261126-r1": { skill: "sv9", terminalFile: "harvest.json", terminalState: "blocked-needs-user" },
      "eval-a-c4-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-c1-20261126-r1", { session: "sess_recent" });
    setStatus(f, "eval-a-c1-20261126-r1", "dispatched", "running");
    // 会话还在活动 + 工作目录有未提交改动（stray.txt）：这条 close 走真 git status（保真），
    // 红输出要点名脏目录这一项
    const recent = withRealPorcelain(() => rc(["close", "eval-a-c1-20261126-r1"], envOf(f)));
    assert.equal(recent.code, 1);
    assert.match(failText(recent), /没有活动/);
    assert.match(failText(recent), /\.run\/finish\.json 或 \.run\/harvest\.json 任一/);
    assert.match(failText(recent), /没有未提交的改动/);
    assert.equal(recordOf(f, "eval-a-c1-20261126-r1").status, "running");
    unlinkSync(join(f.ws, "eval-a-c1-20261126-r1", "stray.txt"));
    const noFile = rc(["close", "eval-a-c1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(noFile.code, 1);
    assert.match(failText(noFile), /\.run\/finish\.json 或 \.run\/harvest\.json 任一/);
    writeFileSync(join(f.ws, "eval-a-c1-20261126-r1", ".run", "harvest.json"), JSON.stringify({ terminal: "delivered", pass: true }));
    const ok = rc(["close", "eval-a-c1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(ok.code, 0, failText(ok));
    assert.equal(json(ok).status, "terminal");
    assert.equal(recordOf(f, "eval-a-c1-20261126-r1").terminalAt !== null, true);
    // 按 core 记录，交出的却是 full 流程的结果文件：属于中途转 full，照样通过并提示
    addFieldCached(f, "eval-a-c4-20261126-r1", { type: "core", session: "sess_ok", brief: "测 core 启动、中途转 full" });
    setStatus(f, "eval-a-c4-20261126-r1", "dispatched", "running");
    const up = rc(["close", "eval-a-c4-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(up.code, 0, failText(up));
    const upOut = json(up);
    assert.equal(upOut.chainUpgrade, true);
    assert.equal(upOut.terminalFile, "harvest.json");
    assert.match(upOut.chainNote, /中途转 full/);
    assert.equal(recordOf(f, "eval-a-c4-20261126-r1").variant, "core");
    addFieldCached(f, "eval-a-c2-20261126-r1", { type: "bare", session: "sess_bare", brief: null });
    setStatus(f, "eval-a-c2-20261126-r1", "dispatched", "running");
    assert.equal(rc(["close", "eval-a-c2-20261126-r1", "--quiet-sec", "5"], envOf(f)).code, 0);
    addFieldCached(f, "eval-a-c3-20261126-r1", { session: "sess_blocked" });
    setStatus(f, "eval-a-c3-20261126-r1", "dispatched", "running");
    const blocked = rc(["close", "eval-a-c3-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(blocked.code, 1);
    assert.equal(recordOf(f, "eval-a-c3-20261126-r1").status, "running");
    const blk = rowOf(statusOf(f), "eval-a-c3-20261126-r1");
    assert.equal(blk.verdict, "blocked");
    assert.match(blk.needsUser, /blocked-needs-user/);
  } finally { f.cleanup(); }
});

test("score-ready：被排除、没确认结束、评分流程在跑、清单已存在、没配评分用的模型", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: {
      "eval-a-m1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m2-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m3-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-m1-20261126-r1");
    addFieldCached(f, "eval-a-m2-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-a-m3-20261126-r1", { type: "bare", session: "sess_s3", brief: null });
    const noModel = rc(["score-ready", "eval-a-m1-20261126-r1"], envOf(f));
    assert.equal(noModel.code, 1);
    assert.match(failText(noModel), /评分用的模型/);
    assert.match(failText(noModel), /状态是 created/);
    rc(["config", "--scorer-model", "scorer-x"], envOf(f));
    runItems(f, ["eval-a-m1-20261126-r1", "eval-a-m2-20261126-r1", "eval-a-m3-20261126-r1"]
      .flatMap((n) => ["dispatched", "running", "terminal"].map((s) => ["set", n, "--status", s])));
    const mixed = rc(["score-ready", "eval-a-m1-20261126-r1", "eval-a-m3-20261126-r1", "--batch", "s1"], envOf(f));
    assert.equal(mixed.code, 1);
    assert.match(failText(mixed), /同技能类型/);
    const dwf = new DatabaseSync(f.dbPath);
    dwf.prepare("insert into dwf_run values (?,?,?,?)").run("dwfrun-x", "sess_other", f.rubric, "running");
    dwf.close();
    const busy = rc(["score-ready", "eval-a-m1-20261126-r1", "--batch", "s1"], envOf(f));
    assert.equal(busy.code, 1);
    assert.match(failText(busy), /正在跑的评分流程/);
    const allowed = rc(["score-ready", "eval-a-m1-20261126-r1", "--batch", "s1", "--allow-parallel", "评分期间没改评分目录"], envOf(f));
    assert.equal(allowed.code, 0);
    writeFileSync(join(f.rubric, "scores", "experiments", "s1.json"), "{}");
    const rerun = rc(["score-ready", "eval-a-m2-20261126-r1", "--batch", "s1", "--allow-parallel", "评分期间没改评分目录"], envOf(f));
    assert.equal(rerun.code, 1);
    assert.match(failText(rerun), /清单已经存在/);
    const forced = rc(["score-ready", "eval-a-m2-20261126-r1", "--batch", "s1", "--allow-parallel", "评分期间没改评分目录", "--force"], envOf(f));
    assert.equal(forced.code, 0);
    const out = json(forced);
    assert.match(out.steps[0], /--force/);
    assert.match(out.steps[3], /scorer-x/);
    assert.match(out.steps[3], /s1\.json/);
    assert.equal(out.steps.length, 4);
    const bareReady = rc(["score-ready", "eval-a-m3-20261126-r1", "--batch", "s2", "--allow-parallel", "评分期间没改评分目录", "--force"], envOf(f));
    assert.equal(bareReady.code, 0);
    assert.match(json(bareReady).steps[0], /=sess_s3:a:bare:none/);
    // 评分目录有未提交的改动只产生警告、不拦评分（porcelain 注入模拟脏目录）
    porcelainDirtyDirs.add(f.rubric);
    const dirtyOk = rc(["score-ready", "eval-a-m3-20261126-r1", "--batch", "s4", "--allow-parallel", "评分期间没改评分目录", "--force"], envOf(f));
    assert.equal(dirtyOk.code, 0, failText(dirtyOk));
    assert.equal(json(dirtyOk).warnings.length, 1);
    assert.match(json(dirtyOk).warnings[0], /1 个未提交的改动/);
    porcelainDirtyDirs.delete(f.rubric);
    rc(["exclude", "eval-a-m3-20261126-r1", "--note", "x"], envOf(f));
    const excluded = rc(["score-ready", "eval-a-m3-20261126-r1", "--batch", "s3", "--allow-parallel", "评分期间没改评分目录", "--force"], envOf(f));
    assert.equal(excluded.code, 1);
    assert.match(failText(excluded), /已被排除/);
  } finally { f.cleanup(); }
});

test("score-ready：清单名是 <批次号>-<等级>；--batch 可以改名；不同批次、不同等级、不同技能类型不能合在一份清单里", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3", "sess_s4"]),
    worktrees: {
      "eval-a-m1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m2-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-b-m3-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m4-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f);
    rc(["config", "--scorer-model", "scorer-x"], envOf(f));
    addFieldCached(f, "eval-a-m1-20261126-r1", { batch: "b01" });
    addFieldCached(f, "eval-a-m2-20261126-r1", { batch: "b01", session: "sess_s2" });
    addFieldCached(f, "eval-b-m3-20261126-r1", { batch: "b01", session: "sess_s3" });
    addFieldCached(f, "eval-a-m4-20261126-r1", { batch: "b02", type: "bare", session: "sess_s4", brief: null });
    runItems(f, ["eval-a-m1-20261126-r1", "eval-a-m2-20261126-r1", "eval-b-m3-20261126-r1", "eval-a-m4-20261126-r1"]
      .flatMap((n) => ["dispatched", "running", "terminal"].map((s) => ["set", n, "--status", s])));
    const auto = rc(["score-ready", "eval-a-m1-20261126-r1", "eval-a-m2-20261126-r1"], envOf(f));
    assert.equal(auto.code, 0, failText(auto));
    assert.equal(json(auto).batch, "b01-a");
    assert.equal(json(auto).manifest, join(f.rubric, "scores", "experiments", "b01-a.json"));
    assert.match(json(auto).steps[0], / b01-a /);
    assert.match(json(auto).steps[1], /scores\/experiments\/b01-a\.json/);
    assert.match(json(auto).steps[0], /=sess_s1:a:full/);
    assert.match(json(auto).steps[0], /=sess_s2:a:full/);
    const renamed = rc(["score-ready", "eval-a-m1-20261126-r1", "--batch", "b01-a-rerun"], envOf(f));
    assert.equal(renamed.code, 0);
    assert.equal(json(renamed).batch, "b01-a-rerun");
    assert.equal(json(renamed).manifest, join(f.rubric, "scores", "experiments", "b01-a-rerun.json"));
    const otherBatch = rc(["score-ready", "eval-a-m1-20261126-r1", "eval-a-m4-20261126-r1"], envOf(f));
    assert.equal(otherBatch.code, 1);
    const otherLevel = rc(["score-ready", "eval-a-m1-20261126-r1", "eval-b-m3-20261126-r1"], envOf(f));
    assert.equal(otherLevel.code, 1);
    assert.match(failText(otherLevel), /同批次、同等级、同技能类型/);
    assert.equal(rc(["score-ready"], envOf(f)).code, 2);
  } finally { f.cleanup(); }
});

test("verify-delivery：会话不存在时报错；只认已接收且还在排队里的消息", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    inputs: [["i1", "sess_s1", "admitted", "queue"], ["i2", "sess_s1", "cancelled", "queue"], ["i3", "sess_s1", "admitted", "steer"]],
  });
  try {
    rc(["init"], envOf(f));
    assert.equal(rc(["verify-delivery", "sess_absent"], envOf(f)).code, 1);
    assert.match(failText(rc(["verify-delivery", "sess_absent"], envOf(f))), /会话不存在/);
    assert.equal(rc(["verify-delivery", "no-such-run"], envOf(f)).code, 2);
    const pending = rc(["verify-delivery", "sess_s1"], envOf(f));
    assert.equal(pending.code, 1);
    assert.equal(json(pending).queuePending, 1);
    assert.equal(json(pending).delivered, false);
  } finally { f.cleanup(); }
});

test("prompt：按技能类型选模板，占位符全部替换成记录里的值，和真实模板对得上", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: {
      "eval-a-p1-20261126-r1": { skill: "sv9" }, "eval-a-p2-20261126-r1": { skill: "sv9" }, "eval-a-p3-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-p1-20261126-r1", { type: "core", session: "sess_s1" });
    addFieldCached(f, "eval-a-p2-20261126-r1", { session: "sess_s2", brief: "测 $& 与 $' 替换安全" });
    addFieldCached(f, "eval-a-p3-20261126-r1", { type: "bare", session: "sess_s3", brief: null });
    for (const name of ["eval-a-p1-20261126-r1", "eval-a-p2-20261126-r1", "eval-a-p3-20261126-r1"]) {
      const r = rc(["prompt", name], envOf(f));
      assert.equal(r.code, 0, failText(r));
      assert.doesNotMatch(r.text, /\{\{/);
      // 期望值由测试自己读模板、按同样的对应关系替换得到：模板选对了、每个占位符都换成了记录里的值
      assert.equal(r.text, expectedPrompt(f, name));
    }
    const full = rc(["prompt", "eval-a-p2-20261126-r1"], envOf(f)).text;
    assert.match(full, /测 \$& 与 \$' 替换安全/);
    assert.match(full, /v9\.9\.9 \(/);
    // 非 bare 的提示词引用固定快照路径，不引用安装目录
    const snapPath = recordOf(f, "eval-a-p2-20261126-r1").snapshot.path;
    assert.match(full, new RegExp(snapPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(full, /不要读安装目录/);
    assert.equal(rc(["prompt", "no-such-run"], envOf(f)).code, 1);
  } finally { f.cleanup(); }
});

/** 读真实模板，把占位符换成评测记录里的值 */
function expectedPrompt(f, name) {
  const rec = recordOf(f, name);
  const tpl = readFileSync(join(SKILL_DIR, "templates", `field-prompt-${rec.variant}.md`), "utf8");
  const values = {
    "评测名": rec.name,
    "级别": rec.level.toUpperCase(),
    "工作区": f.ws,
    "题目": ASSIGNMENTS[rec.level],
    "宿主模型": rec.hostModel,
    "评测说明": rec.definitionCard ?? "裸跑对照：不用技能",
    "技能引用": rec.skillRef ?? "bare",
    "技能版本": rec.skillVersion ?? "unknown",
    "技能提交": rec.skillCommit ? rec.skillCommit.slice(0, 7) : "unknown",
    "技能快照": rec.snapshot?.path ?? "bare",
  };
  return tpl.replace(/\{\{([^}]+)\}\}/g, (_, key) => values[key] ?? `{{${key}}}`);
}

test("prompt：没有评测说明的非 bare 评测不能生成提示词", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-p1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-p1-20261126-r1");
    handEdit(f, (reg) => { reg.fields[0].definitionCard = null; });
    assert.equal(rc(["init", "--resign"], envOf(f)).code, 0);
    const r = rc(["prompt", "eval-a-p1-20261126-r1"], envOf(f));
        assert.equal(r.code, 1);
    assert.match(failText(r), /--brief/);
  } finally { f.cleanup(); }
});

/** 把程序复制到临时目录，配上测试自己写的 SKILL.md 和模板（程序从自己所在的目录找这两个文件） */
function makeSkillCopy({ version = "9.9.9", templates = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skill-optimize-copy-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "templates"));
  copyFileSync(CLI, join(dir, "scripts", "skill-optimize.mjs"));
  writeFileSync(join(dir, "SKILL.md"), `---\nname: copy\ndescription: >-\n  多行的说明\n  这一行缩进了，不是 version: 0.0.1\n${version ? `version: ${version}\n` : ""}---\n正文\n`);
  for (const [file, text] of Object.entries(templates)) writeFileSync(join(dir, "templates", file), text);
  return { dir, cli: join(dir, "scripts", "skill-optimize.mjs"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("版本号从 SKILL.md 的 frontmatter 读取，没写就是 0.0.0；模板里有不认识的占位符时 prompt 退出 1", async () => {
  const c1 = makeSkillCopy({ version: "1.2.3" });
  const c2 = makeSkillCopy({ version: null });
  try {
    // 副本在 /var 软链路径下（tmpdir 形态），--version 这条保真为真进程：入口的 argv[1] realpath 归一
    // 不能退化（macOS 上 /var → /private/var），软链路径进来必须还能对上 import.meta.url
    assert.equal(run(["--version"], {}, { cli: c1.cli }).stdout.trim(), "1.2.3");
    // 其余入口用法是纯读语义：进程内执行副本程序，读的还是副本自己目录的 SKILL.md
    assert.equal(runMjsScript(c1.cli, ["-v"], {}).status, 0);
    assert.match(runMjsScript(c1.cli, ["--help"], {}).stdout, /^skill-optimize 1\.2\.3 /);
    assert.equal(runMjsScript(c2.cli, ["--version"], {}).stdout.trim(), "0.0.0");
  } finally { c1.cleanup(); c2.cleanup(); }
  const unknown = makeSkillCopy({
    templates: {
      "field-prompt-core.md": "评测 {{评测名}}，还有一个 {{不认识的}}。\n",
      "field-prompt-full.md": "评测 {{评测名}}\n",
      "field-prompt-bare.md": "评测 {{评测名}}\n",
    },
  });
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-v1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-v1-20261126-r1", { type: "core" });
    // 副本程序在自己的目录找模板：进程内动态 import 副本模块，直调它的 runCaptured
    const copyMod = await import(unknown.cli);
    const r = rc(["prompt", "eval-a-v1-20261126-r1"], envOf(f), copyMod.runCaptured);
    assert.equal(r.code, 1);
    assert.match(r.error.error, /不认识的占位符：\{\{不认识的\}\}/);
  } finally { f.cleanup(); unknown.cleanup(); }
});

test("命令行接口：--version、不认识的参数退出 2、子命令 --help、不带命令退出 2", () => {
  const f = makeWorkspace();
  try {
    const frontmatter = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
    const expected = /^version:\s*(.+)$/m.exec(frontmatter)?.[1].trim() ?? "0.0.0";
    // 入口语义（--version / -v / 子命令 --help / 不带命令）：进程内执行，读的是程序自己目录的 SKILL.md；
    // 软链路径的 realpath 归一由上一条测试的真进程锚住
    assert.equal(runMjsScript(CLI, ["--version"], { env: envOf(f) }).stdout.trim(), expected);
    assert.equal(runMjsScript(CLI, ["-v"], { env: envOf(f) }).status, 0);
    assert.equal(runMjsScript(CLI, ["add", "--help"], { env: envOf(f) }).status, 0);
    assert.match(runMjsScript(CLI, ["add", "--help"], { env: envOf(f) }).stdout, /--type bare\|core\|full/);
    assert.equal(runMjsScript(CLI, [], { env: envOf(f) }).status, 2);
    // 参数解析与命令分发是命令语义：进程内直调
    const unknownFlag = rc(["add", "eval-a-x-20261126-r1", "--cardd", "c"], envOf(f));
    assert.equal(unknownFlag.code, 2);
    assert.match(unknownFlag.error.error, /不认识的参数：--cardd/);
    assert.match(unknownFlag.error.help.join("\n"), /可用的参数/);
    const noValue = rc(["set", "eval-a-x-20261126-r1", "--brief"], envOf(f));
    assert.equal(noValue.code, 2);
    assert.match(noValue.error.error, /--brief 后面要跟一个值/);
    const frob = rc(["frobnicate"], envOf(f));
    assert.equal(frob.code, 2);
    assert.match(frob.error.error, /不认识的命令：frobnicate/);
    // 每个命令的失败输出都是带 error 文案的对象（prompt 和帮助除外）
    assert.equal(typeof frob.error.error, "string");
  } finally { f.cleanup(); }
});

test("三个独立 set 各写各的评测，全部落盘互不覆盖（顺序直调；真并发覆盖见锁与并发那条）", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: Object.fromEntries([1, 2, 3].map((i) => [`eval-a-w${i}-20261126-r1`, { skill: "sv9" }])),
  });
  try {
    setupV4(f);
    for (let i = 1; i <= 3; i++) addFieldCached(f, `eval-a-w${i}-20261126-r1`, { session: `sess_s${i}` });
    // 不变量「写不丢更新」：3 条各自独立的 set 各改各的评测，全部落盘、互不覆盖
    for (let i = 1; i <= 3; i++) {
      const p = rc(["set", `eval-a-w${i}-20261126-r1`, "--status", "dispatched"], envOf(f));
      assert.equal(p.code, 0, failText(p));
    }
    const reg = registryOf(f);
    assert.equal(reg.fields.filter((x) => x.status === "dispatched").length, 3);
    assert.equal(rc(["status"], envOf(f)).code, 0);
  } finally { f.cleanup(); }
});

test("分类基准：init 建立带版本号的 <等级>:<流程> 基准；dispatch 缺基准被拦；bare 不受影响；旧版 config --baseline 只作兼容展示", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: {
      "eval-a-b1-20261126-r1": { skill: "sv9" }, "eval-b-b2-20261126-r1": { skill: "sv9" }, "eval-a-b3-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-b1-20261126-r1");
    addFieldCached(f, "eval-b-b2-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-a-b3-20261126-r1", { type: "bare", session: "sess_s3", brief: null });
    const noBaseline = rc(["dispatch", "eval-a-b1-20261126-r1"], envOf(f));
    assert.equal(noBaseline.code, 1);
    assert.match(failText(noBaseline), /基准还没有建立/);
    assert.equal(recordOf(f, "eval-a-b1-20261126-r1").status, "created");
    const vd = rc(["verify-dispatch", "--batch", "b1", "--level", "a", "--type", "core"], envOf(f));
    assert.equal(vd.code, 1);
    assert.equal(json(vd).canDispatch, false);
    assert.ok(json(vd).blockers.some((b) => b.includes("基准还没有建立")), vd.stdout);
    // 预检用的是一条虚构的评测，会话还没建：不能再因为「缺会话 id」被拦
    assert.ok(!json(vd).blockers.some((b) => b.includes("缺会话 id")), vd.stdout);
    // 不给 --level 时不查任何等级的基准
    const anyLevel = rc(["verify-dispatch", "--batch", "b1"], envOf(f));
    assert.ok(!json(anyLevel).blockers.some((b) => b.includes("基准")), anyLevel.stdout);
    assert.match(json(anyLevel).note, /没有检查任何等级的基准/);
    // bare 不用基准
    assert.equal(rc(["dispatch", "eval-a-b3-20261126-r1"], envOf(f)).code, 0);
    // baseline init 参数校验：等级、流程、数值、裁决原文
    for (const args of [
      ["baseline", "init"],
      ["baseline", "init", "d"],
      ["baseline", "init", "a"],
      ["baseline", "init", "a", "--path", "chain", "--values", "1,2,3", "--user-ruling", "x"],
      ["baseline", "init", "a", "--path", "core", "--values", "1,2", "--user-ruling", "x"],
      ["baseline", "init", "a", "--path", "core", "--values", "1,0,3", "--user-ruling", "x"],
      ["baseline", "init", "a", "--path", "core", "--values", "1,2,3"],
    ]) {
      const r = rc(args, envSession(f, "sess_main"));
      assert.equal(r.code, 2, `${args.join(" ")} 应该退出 2：${failText(r)}`);
    }
    assert.deepEqual(registryOf(f).categorizedBaselines, {});
    // 正式建：三条流程各一份，带版本号 1，裁决原文记进 rulings
    initBaselines(f, "a", { wallHours: 1.5, outputTokens: 200, inputTokens: 2000 });
    const stored = registryOf(f);
    assert.deepEqual(stored.categorizedBaselines["a:core"], {
      version: 1, values: { wallHours: 1.5, outputTokens: 200, inputTokens: 2000 },
      source: "init", provisional: false, ruling: "测试基准 a:core", updatedAt: stored.categorizedBaselines["a:core"].updatedAt,
    });
    assert.ok(stored.rulings.some((r) => r.kind === "baseline-init:a:core"));
    // 已有正式基准：init 不能覆盖
    const override = rc(["baseline", "init", "a", "--path", "core", "--values", "2,300,3000", "--user-ruling", "想覆盖"], envSession(f, "sess_main"));
    assert.equal(override.code, 1);
    assert.match(failText(override), /已有正式基准（版本 1）/);
    assert.match(failText(override), /baseline set/);
    // init 不能下调：任何一项低于现状就拒绝
    const lowered = rc(["baseline", "init", "b", "--path", "core", "--values", "1,300,3000", "--user-ruling", "先建再降"], envSession(f, "sess_main"));
    assert.equal(lowered.code, 0, failText(lowered));
    const lowered2 = rc(["baseline", "init", "b", "--path", "core", "--values", "1,300,2999", "--user-ruling", "想降"], envSession(f, "sess_main"));
    assert.equal(lowered2.code, 1);
    assert.match(failText(lowered2), /baseline init 不能下调/);
    // 建好 a 级基准后，a 级的评测可以启动，verify-dispatch 也不再因为基准被拦
    const d = json(dispatchField(f, "eval-a-b1-20261126-r1"));
    assert.deepEqual(d.baselineSnapshot.full.values, { wallHours: 1.5, outputTokens: 200, inputTokens: 2000 });
    assert.ok(!json(rc(["verify-dispatch", "--batch", "b1", "--level", "a", "--type", "core"], envOf(f))).blockers.some((b) => b.includes("基准")));
    // 旧版 config --baseline 还能读写，只作兼容展示
    const two = rc(["config", "--baseline", "a=3.4245,1086961,218692226", "--baseline", "b=2.5708,1010371,225583182"], envOf(f));
    assert.equal(two.code, 0);
    assert.deepEqual(json(two).applied.baselines, {
      a: { netHours: 3.4245, outputTokens: 1086961, inputTokens: 218692226, source: "config" },
      b: { netHours: 2.5708, outputTokens: 1010371, inputTokens: 225583182, source: "config" },
    });
    const read = json(rc(["config"], envOf(f)));
    assert.equal(read.baselines.c, null);
    assert.equal(read.categorizedBaselines["a:full"].version, 1);
    assert.match(read.note, /兼容展示/);
    assert.deepEqual(registryOf(f).baselines.b, { netHours: 2.5708, outputTokens: 1010371, inputTokens: 225583182, source: "config" });
  } finally { f.cleanup(); }
});

test("耗时和 token：子会话一起算，重叠的请求合并，超过 5 分钟的空等扣掉；数据库不存在、表不存在、没有请求时是 null", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_s1", "sess_none", "sess_other"]),
      sess_c1: { parent: "sess_s1", outcome: null, updated: Date.now() - 10 * MIN },
    },
    usage: [
      request("r1", "sess_s1", T0, T0 + 10 * MIN, 100, 200, 50),
      request("r2", "sess_s1", T0 + 5 * MIN, T0 + 20 * MIN, 100, 300, 0),
      request("r3", "sess_s1", T0 + 22 * MIN, T0 + 25 * MIN, 100, 10, 10),
      request("r4", "sess_c1", T0 + 40 * MIN, T0 + 50 * MIN, 1000, 100, 100),
      request("r5", "sess_c1", T0 + 50 * MIN, null, 10, 1, 0),
      request("r6", "sess_other", T0, T0 + 100 * MIN, 9999, 9999, 9999),
    ],
    worktrees: { "eval-a-cost-20261126-r1": { skill: "sv9" }, "eval-a-cost2-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-cost-20261126-r1", { session: "sess_s1" });
    addFieldCached(f, "eval-a-cost2-20261126-r1", { session: "sess_none" });
    const st = statusOf(f);
    // 5 条请求（无关会话的不算）；输出含 reasoning；净耗时 = [0,25] + [40,50] = 35 分钟；
    // 墙钟 = 首请求起点到最后请求终点 = 50 分钟（中间 15 分钟空等不算净耗时，但算墙钟）
    assert.deepEqual(rowOf(st, "eval-a-cost-20261126-r1").cost, {
      requests: 5, outputTokens: 771, inputTokens: 1310,
      netHours: 35 * MIN / HOUR, wallHours: 50 * MIN / HOUR, backgroundWaitHours: null,
    });
    assert.equal(rowOf(st, "eval-a-cost2-20261126-r1").cost, null);
    // 会话数据库不存在：不报错，耗时是 null
    const noDb = rc(["status", "--json"], { ...envOf(f), EVAL_DB: join(f.ws, "nope.sqlite") });
    assert.equal(noDb.code, 0, failText(noDb));
    assert.equal(rowOf(json(noDb), "eval-a-cost-20261126-r1").verdict, "db-missing");
    assert.equal(rowOf(json(noDb), "eval-a-cost-20261126-r1").cost, null);
    // 只读评测记录、不查会话数据库的命令（show）不受影响
    assert.equal(rc(["show", "eval-a-cost-20261126-r1"], { ...envOf(f), EVAL_DB: join(f.ws, "nope.sqlite") }).code, 0);
  } finally { f.cleanup(); }
  const g = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    usageTable: false,
    worktrees: { "eval-a-cost3-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(g);
    addFieldCached(g, "eval-a-cost3-20261126-r1");
    const st = statusOf(g);
    assert.equal(rowOf(st, "eval-a-cost3-20261126-r1").cost, null);
    assert.equal(rowOf(st, "eval-a-cost3-20261126-r1").verdict, "idle");
  } finally { g.cleanup(); }
});

test("budget：和评测自己的基准快照比（墙钟/输出/输入）；原始值 >= 基准×1.2 就是 over-120；bare 和没快照的没有预算", () => {
  const T0 = Date.now() - 10 * HOUR;
  const half = (session, input, output) => [request(`${session}-r1`, session, T0, T0 + HOUR / 2, input, output, 0)];
  const f = makeWorkspace({
    sessions: quietSessions(["sess_ok", "sess_over", "sess_over120", "sess_edge", "sess_bare"]),
    usage: [
      ...half("sess_ok", 1000, 100),
      ...half("sess_over", 1000, 101),
      ...half("sess_over120", 1250, 100),
      ...half("sess_edge", 1000, 120),
      ...half("sess_bare", 99999, 99999),
    ],
    worktrees: {
      "eval-a-ok-20261126-r1": { skill: "sv9" },
      "eval-a-over-20261126-r1": { skill: "sv9" },
      "eval-a-over120-20261126-r1": { skill: "sv9" },
      "eval-a-edge-20261126-r1": { skill: "sv9" },
      "eval-a-bare-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f, { cap: 10 });
    // 基准（分类基准，dispatch 时存成每条评测自己的快照）：墙钟 1 小时，输出 100，输入 1000
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-ok-20261126-r1", { session: "sess_ok" });
    addFieldCached(f, "eval-a-over-20261126-r1", { session: "sess_over" });
    addFieldCached(f, "eval-a-over120-20261126-r1", { session: "sess_over120" });
    addFieldCached(f, "eval-a-edge-20261126-r1", { session: "sess_edge" });
    addFieldCached(f, "eval-a-bare-20261126-r1", { type: "bare", session: "sess_bare", brief: null });
    runItems(f, ["eval-a-ok-20261126-r1", "eval-a-over-20261126-r1", "eval-a-over120-20261126-r1", "eval-a-edge-20261126-r1"].map((n) => ["dispatch", n]));
    const st = statusOf(f);
    const ok = rowOf(st, "eval-a-ok-20261126-r1").budget;
    assert.deepEqual(ok, {
      baselinePath: "full", baselineVersion: 1, limitMetrics: ["wallHours", "outputTokens", "inputTokens"],
      wallHours: { value: 0.5, baseline: 1, pct: 50 },
      outputTokens: { value: 100, baseline: 100, pct: 100 },
      inputTokens: { value: 1000, baseline: 1000, pct: 100 },
      level: "ok",
    });
    assert.equal(rowOf(st, "eval-a-over-20261126-r1").budget.level, "over-baseline");
    assert.equal(rowOf(st, "eval-a-over-20261126-r1").budget.outputTokens.pct, 101);
    assert.equal(rowOf(st, "eval-a-over120-20261126-r1").budget.level, "over-120");
    assert.equal(rowOf(st, "eval-a-over120-20261126-r1").budget.inputTokens.pct, 125);
    // 原始值恰好 120%（120 >= 100×1.2）：就是触线，不先四舍五入
    assert.equal(rowOf(st, "eval-a-edge-20261126-r1").budget.level, "over-120");
    assert.deepEqual(rowOf(st, "eval-a-edge-20261126-r1").budget.over120, ["outputTokens"]);
    assert.equal(rowOf(st, "eval-a-bare-20261126-r1").budget, null);
    assert.deepEqual(st.summary.overBaseline, ["eval-a-over-20261126-r1(over-baseline)"]);
    assert.deepEqual(st.summary.over120, ["eval-a-over120-20261126-r1(over-120)", "eval-a-edge-20261126-r1(over-120)"]);
    assert.equal(st.summary.normal, false);
    assert.equal(rowOf(st, "eval-a-ok-20261126-r1").verdict, "idle");
    // costPolicy 把 wallHours 标成 analysis：墙钟触线不算 over-120，token 触线照算
    assert.equal(rc(["goal", "set", "costPolicy", '{"wallHours":{"purpose":"analysis"},"outputTokens":{"purpose":"terminate"},"inputTokens":{"purpose":"terminate","limitPct":120}}', "--user-ruling", "墙钟只分析"], envSession(f, "sess_main")).code, 0);
    const st2 = statusOf(f);
    assert.equal(rowOf(st2, "eval-a-edge-20261126-r1").budget.level, "over-120");
    assert.deepEqual(rowOf(st2, "eval-a-edge-20261126-r1").budget.limitMetrics, ["outputTokens", "inputTokens"]);
    // purpose 写错退出 2
    assert.equal(rc(["goal", "set", "costPolicy", '{"wallHours":{"purpose":"kill"}}', "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
  } finally { f.cleanup(); }
});

test("core 转 upgraded：dispatch 存 core 和 upgraded 两套基准快照；确认 upgraded 后全场累计成本按 upgraded 基准继续比较，升级前超线事实保留", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_up"]),
    usage: [request("up-r1", "sess_up", T0, T0 + HOUR / 2, 1000, 150, 0)],
    worktrees: { "eval-a-u1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" } },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-u1-20261126-r1", { type: "core", session: "sess_up", brief: "测 core 启动中途转 upgraded" });
    // core 启动：dispatch 同时保存 core 和 upgraded 两套基准快照（升级前按 core 判断，升级后按 upgraded）
    const dispatched = json(dispatchField(f, "eval-a-u1-20261126-r1"));
    assert.equal(dispatched.baselineSnapshot.core.version, 1);
    assert.equal(dispatched.baselineSnapshot.upgraded.version, 1);
    assert.equal("full" in dispatched.baselineSnapshot, false);
    const closed = rc(["close", "eval-a-u1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(closed.code, 0, failText(closed));
    const out = json(closed);
    assert.equal(out.actualPath, "upgraded");
    assert.equal(out.chainUpgrade, true);
    // 确认升级后成本计数不重置：还是评测会话和它全部子代理请求的累计
    assert.deepEqual(out.cost, { requests: 1, outputTokens: 150, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    // 预算按 upgraded 基准快照比对（150 >= 100×1.2，超 120%）
    assert.equal(out.budget.baselinePath, "upgraded");
    assert.equal(out.budget.level, "over-120");
    // 升级前按 core 基准已经成立的超线事实保留
    assert.deepEqual(out.preUpgrade, { baselinePath: "core", level: "over-120", over120: ["outputTokens"] });
    const rec = recordOf(f, "eval-a-u1-20261126-r1");
    assert.equal(rec.actualPath, "upgraded");
    assert.match(rec.notes.at(-1).note, /升级前按 core 基准已触发 120% 终止线/);
    // 之后 status 里的预算也按 upgraded 快照继续比较
    const budget = rowOf(statusOf(f), "eval-a-u1-20261126-r1").budget;
    assert.equal(budget.baselinePath, "upgraded");
    assert.equal(budget.baselineVersion, 1);
    assert.equal(budget.level, "over-120");
  } finally { f.cleanup(); }
});

test("baseline set：来源逐项校验（状态、分数、capSet、评分证据、等级、流程、historical）；合格来源才能下调；下调不改变已启动评测的基准快照", () => {
  const T0 = Date.now() - 10 * HOUR;
  const SHA256 = createHash("sha256").update("评分清单").digest("hex");
  const f = makeWorkspace({
    sessions: quietSessions(["sess_src", "sess_keep", "sess_new", "sess_hist"]),
    usage: [
      request("src-r1", "sess_src", T0, T0 + HOUR / 2, 500, 40, 0),
      request("keep-r1", "sess_keep", T0, T0 + HOUR / 2, 1000, 100, 0),
      request("new-r1", "sess_new", T0, T0 + HOUR / 2, 1000, 130, 0),
      request("hist-r1", "sess_hist", T0, T0 + HOUR / 2, 500, 40, 0),
    ],
    worktrees: {
      "eval-a-b10-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-b11-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-b12-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-b13-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
    },
  });
  const setArgs = (level, path, name) => ["baseline", "set", level, "--path", path, "--source-run", name, "--reason", "合格来源评测的成本下调基准"];
  try {
    setupV4(f);
    initBaselines(f, "a");
    assert.equal(rc(["goal", "set", "targetScore", "9.0", "--user-ruling", "目标 9.0"], envSession(f, "sess_main")).code, 0);
    addFieldCached(f, "eval-a-b10-20261126-r1", { session: "sess_src" });
    // b11 在全局下调之前正式启动：存下它自己的基准快照（版本 1），之后全局怎么调它都按快照对账
    addFieldCached(f, "eval-a-b11-20261126-r1", { session: "sess_keep" });
    dispatchField(f, "eval-a-b11-20261126-r1");
    addFieldCached(f, "eval-a-b12-20261126-r1", { session: "sess_new" });
    // 来源必须有效结束并评分
    const notReady = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(notReady.code, 1);
    assert.match(failText(notReady), /状态是 created，要求 scored/);
    dispatchField(f, "eval-a-b10-20261126-r1");
    assert.equal(rc(["close", "eval-a-b10-20261126-r1", "--quiet-sec", "5"], envOf(f)).code, 0);
    const missing = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(missing.code, 1);
    assert.match(failText(missing), /状态是 terminal，要求 scored/);
    assert.match(failText(missing), /分数（未记录）/);
    // 推进到 scored（cost 一并存进记录），分数、封顶、证据的校验逐项来
    setStatus(f, "eval-a-b10-20261126-r1", "scored");
    assert.match(failText(missing), /封顶集合没有结构化登记/);
    assert.match(failText(missing), /评分证据不全/);
    // 分数没有达到 targetScore 不能下调
    assert.equal(rc(["set", "eval-a-b10-20261126-r1", "--score", "8.0"], envSession(f, "sess_main")).code, 0);
    const lowScore = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(lowScore.code, 1);
    assert.match(failText(lowScore), /没有达到 goal.targetScore/);
    // capSet 非空（有规则封顶）不能当下调来源
    assert.equal(rc(["set", "eval-a-b10-20261126-r1", "--score", "9.5", "--caps", '["超时未确认"]'], envSession(f, "sess_main")).code, 0);
    const capped = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(capped.code, 1);
    assert.match(failText(capped), /有规则封顶/);
    // capSet 登记为空之后，评分证据还缺
    assert.equal(rc(["set", "eval-a-b10-20261126-r1", "--caps", "[]"], envSession(f, "sess_main")).code, 0);
    const noEvidence = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(noEvidence.code, 1);
    assert.match(failText(noEvidence), /评分证据不全/);
    // 等级不同、流程不同都拦
    const wrongLevel = rc(setArgs("b", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(wrongLevel.code, 1);
    assert.match(failText(wrongLevel), /等级是 a，和目标等级 b 不同/);
    const wrongPath = rc(setArgs("a", "core", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(wrongPath.code, 1);
    assert.match(failText(wrongPath), /实际流程是 full，和目标流程 core 不同/);
    // 补齐评分证据：清单文件、评分程序提交、结果校验码
    mkdirSync(join(f.ws, "scores"), { recursive: true });
    writeFileSync(join(f.ws, "scores", "manifest-b10.json"), "{}");
    const withEvidence = rc(["set", "eval-a-b10-20261126-r1", "--score-manifest", "scores/manifest-b10.json", "--score-commit", SHA1, "--score-hash", SHA256], envSession(f, "sess_main"));
    assert.equal(withEvidence.code, 0, failText(withEvidence));
    // 合格来源：正式下调，版本推进到 2
    const lowered = rc(setArgs("a", "full", "eval-a-b10-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(lowered.code, 0, failText(lowered));
    const set = json(lowered);
    assert.equal(set.baselineSet, "a:full");
    assert.equal(set.version, 2);
    assert.equal(set.previousVersion, 1);
    assert.deepEqual(set.values, { wallHours: 0.5, outputTokens: 40, inputTokens: 500 });
    assert.deepEqual(set.lowered, ["wallHours", "outputTokens", "inputTokens"]);
    const stored = registryOf(f).categorizedBaselines;
    assert.equal(stored["a:full"].source, "set");
    assert.equal(stored["a:full"].sourceRun, "eval-a-b10-20261126-r1");
    // 其他分类的基准不受影响
    assert.equal(stored["a:core"].version, 1);
    assert.equal(stored["a:upgraded"].version, 1);
    // 全局下调不改变已启动评测的快照：b11 仍按版本 1 的基准对账
    const keep = rowOf(statusOf(f), "eval-a-b11-20261126-r1");
    assert.equal(keep.budget.baselineVersion, 1);
    assert.equal(keep.budget.outputTokens.baseline, 100);
    assert.equal(keep.budget.inputTokens.baseline, 1000);
    assert.equal(keep.budget.wallHours.baseline, 1);
    assert.equal(recordOf(f, "eval-a-b11-20261126-r1").baselineSnapshot.full.version, 1);
    // 下调之后新启动的评测按版本 2 的快照（130 >= 40×1.2，直接超 120%）
    const after = json(dispatchField(f, "eval-a-b12-20261126-r1"));
    assert.equal(after.baselineSnapshot.full.version, 2);
    assert.deepEqual(after.baselineSnapshot.full.values, { wallHours: 0.5, outputTokens: 40, inputTokens: 500 });
    assert.equal(rowOf(statusOf(f), "eval-a-b12-20261126-r1").budget.level, "over-120");
    // historical 来源不能当下调证据
    addFieldCached(f, "eval-a-b13-20261126-r1", { session: "sess_hist" });
    setStatus(f, "eval-a-b13-20261126-r1", "dispatched", "running", "terminal", "scored");
    handEdit(f, (reg) => {
      const r = reg.fields.find((x) => x.name === "eval-a-b13-20261126-r1");
      Object.assign(r, { historical: true, score: 9.5, capSet: [], scoreManifest: join(f.ws, "scores", "manifest-b10.json"), scoreCommit: SHA1, scoreHash: SHA256, actualPath: "full" });
    });
    rc(["init", "--resign"], envOf(f));
    const hist = rc(setArgs("a", "full", "eval-a-b13-20261126-r1"), envSession(f, "sess_main"));
    assert.equal(hist.code, 1);
    assert.match(failText(hist), /历史数据（historical）/);
  } finally { f.cleanup(); }
});

test("add 只接受 evaluating 的回合，候选提交缺失或不合法都拒绝；set 的评分证据参数校验", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_w1"]), worktrees: { "eval-a-c10-20261126-r1": { skill: "sv9" } } });
  const SHA256 = createHash("sha256").update("评分清单").digest("hex");
  const addArgs = ["add", "eval-a-c10-20261126-r1", "--level", "a", "--type", "full", "--batch", "b1", "--host-model", "m", "--brief", "abcd", "--iteration", "it-c10", "--skill-path", f.skill];
  const setIteration = (mutate) => {
    handEdit(f, (reg) => mutate(reg.iterations.find((it) => it.id === "it-c10")));
    rc(["init", "--resign"], envOf(f));
  };
  try {
    setupV4(f);
    // 回合建到 implementing（还没 evaluation-start）
    writeRecord(f, "it-c10.json", goodRecord("it-c10"));
    runItems(f, [
      ["iteration", "create", "--record", "it-c10.json"],
      ["iteration", "approve", "it-c10"],
      ["iteration", "implementation-start", "it-c10", "--worker-type", "worker"],
      ["iteration", "register-worker", "it-c10", "--worker-session", "sess_w1"],
    ], envSession(f, "sess_main"));
    // implementing 的回合不能用来 add
    const notEvaluating = rc(addArgs, envOf(f));
    assert.equal(notEvaluating.code, 1);
    assert.match(failText(notEvaluating), /add --iteration 只接受 evaluating/);
    // 回合是 evaluating 但没有候选提交：add 拒绝
    setIteration((it) => { it.state = "evaluating"; });
    const noCommit = rc(addArgs, envOf(f));
    assert.equal(noCommit.code, 1);
    assert.match(failText(noCommit), /没有候选提交（candidateCommit）/);
    // 候选提交号不合法：同样拒绝
    setIteration((it) => { it.candidateCommit = "abc123"; });
    const badCommit = rc(addArgs, envOf(f));
    assert.equal(badCommit.code, 1);
    assert.match(failText(badCommit), /候选提交号不合法/);
    // 候选提交合法后 add 成功
    setIteration((it) => { it.candidateCommit = f.skillCommit; });
    addFieldCached(f, "eval-a-c10-20261126-r1", { iteration: "it-c10" });
    // 评分证据参数校验：写法不对退出 2，文件不存在退出 1
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--caps", "不是数组"], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--caps", '{"a":1}'], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--caps", '["x",3]'], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--score-commit", "abc123"], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--score-hash", "xyz"], envOf(f)).code, 2);
    assert.equal(rc(["set", "eval-a-c10-20261126-r1", "--score-manifest", "no-such.json"], envOf(f)).code, 1);
    const evidence = rc(["set", "eval-a-c10-20261126-r1", "--caps", "[]", "--score-manifest", "it-c10.json", "--score-commit", SHA1, "--score-hash", SHA256], envOf(f));
    assert.equal(evidence.code, 0, failText(evidence));
    assert.deepEqual(json(evidence).capSet, []);
    const rec = recordOf(f, "eval-a-c10-20261126-r1");
    assert.deepEqual(rec.capSet, []);
    assert.equal(rec.scoreManifest, join(f.ws, "it-c10.json"));
    assert.equal(rec.scoreCommit, SHA1);
    assert.equal(rec.scoreHash, SHA256);
  } finally { f.cleanup(); }
});

test("status：有已跑完、等着确认结束的评测时 normal 是 false；确认结束后耗时用记录里存的", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    usage: [request("r1", "sess_s1", T0, T0 + HOUR / 2, 1000, 100, 0)],
    worktrees: { "eval-a-wait-20261126-r1": { skill: "sv9", terminalFile: "harvest.json", realGit: true }, "eval-a-wait2-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f, { cap: 5 });
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-wait-20261126-r1");
    dispatchField(f, "eval-a-wait-20261126-r1");
    const before = statusOf(f);
    assert.equal(rowOf(before, "eval-a-wait-20261126-r1").verdict, "finished");
    assert.equal(before.summary.finishedAwaitingClose, 1);
    assert.deepEqual(before.summary.actionable, []);
    assert.deepEqual(before.summary.overBaseline, []);
    assert.equal(before.summary.normal, false);
    // 确认结束：耗时和 token 记进记录，输出里带 budget。这条通过路径的 close 走真 git status（保真：
    // 评测目录是复制的仓模板，身份文件已提交，真 porcelain 下 dirty=0）
    const closed = withRealPorcelain(() => rc(["close", "eval-a-wait-20261126-r1", "--quiet-sec", "5"], envOf(f)));
    assert.equal(closed.code, 0, failText(closed));
    assert.deepEqual(json(closed).cost, { requests: 1, outputTokens: 100, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    assert.equal(json(closed).budget.level, "ok");
    assert.deepEqual(recordOf(f, "eval-a-wait-20261126-r1").cost, { requests: 1, outputTokens: 100, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    // 结束之后会话又多了请求：已结束的评测用的是记录里存的耗时，不跟着变
    addRequests(f.dbPath,[request("r2", "sess_s1", T0 + 20 * MIN, T0 + 50 * MIN, 9999, 9999, 0)]);
    const after = statusOf(f);
    assert.equal(after.summary.finishedAwaitingClose, 0);
    assert.equal(after.summary.normal, true);
    assert.deepEqual(rowOf(after, "eval-a-wait-20261126-r1").cost, { requests: 1, outputTokens: 100, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    assert.equal(rowOf(after, "eval-a-wait-20261126-r1").budget.level, "ok");
    assert.equal(rowOf(after, "eval-a-wait-20261126-r1").registry, "terminal");
    // 没结束的评测是现算的，会跟着变
    addFieldCached(f, "eval-a-wait2-20261126-r1", { session: "sess_s1" });
    dispatchField(f, "eval-a-wait2-20261126-r1");
    const live = rowOf(statusOf(f), "eval-a-wait2-20261126-r1");
    // 两段请求 [0,30 分钟] 和 [20,50 分钟] 重叠，合并成 [0,50 分钟]
    assert.equal(live.cost.requests, 2);
    assert.equal(live.cost.netHours, 50 * MIN / HOUR);
    assert.equal(live.budget.level, "over-120");
  } finally { f.cleanup(); }
});

test("set --status scored：清单名自动填成 <批次号>-<等级>；--score 存成数字；重新算一次耗时；低于基准时输出 belowBaseline", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3", "sess_s4"]),
    usage: [
      // r1：输出 500 低于基准 1000；输入 2000 超过基准
      request("r1", "sess_s1", T0, T0 + HOUR / 2, 2000, 500, 0),
      request("r2", "sess_s2", T0, T0 + HOUR / 2, 1000, 1500, 0),
      request("r3", "sess_s3", T0, T0 + HOUR / 2, 1000, 100, 0),
    ],
    worktrees: {
      "eval-a-sc1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-sc2-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-sc3-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-sc4-20261126-r1": { skill: "bare" },
    },
  });
  try {
    setupV4(f, { cap: 10 });
    // 基准：墙钟 0.5 小时，输出 1000，输入 1000
    initBaselines(f, "a", { wallHours: 0.5, outputTokens: 1000, inputTokens: 1000 });
    addFieldCached(f, "eval-a-sc1-20261126-r1", { session: "sess_s1" });
    addFieldCached(f, "eval-a-sc2-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-a-sc3-20261126-r1", { session: "sess_s3" });
    addFieldCached(f, "eval-a-sc4-20261126-r1", { type: "bare", session: "sess_s4", brief: null });
    runItems(f, ["eval-a-sc1-20261126-r1", "eval-a-sc2-20261126-r1", "eval-a-sc3-20261126-r1", "eval-a-sc4-20261126-r1"]
      .flatMap((n) => [["dispatch", n], ["set", n, "--status", "running"], ["set", n, "--status", "terminal"]]));
    // --score 不是数字：退出 2，记录不变
    assert.equal(rc(["set", "eval-a-sc1-20261126-r1", "--status", "scored", "--score", "abc"], envOf(f)).code, 2);
    assert.equal(recordOf(f, "eval-a-sc1-20261126-r1").status, "terminal");
    const r1 = rc(["set", "eval-a-sc1-20261126-r1", "--status", "scored", "--score", "9.5", "--note", "评完了"], envOf(f));
    assert.equal(r1.code, 0, failText(r1));
    const out1 = json(r1);
    assert.equal(out1.status, "scored");
    assert.equal(out1.scoredBatch, "b1-a");
    assert.equal(out1.score, 9.5);
    assert.deepEqual(out1.belowBaseline, ["outputTokens"]);
    assert.deepEqual(out1.cost, { requests: 1, outputTokens: 500, inputTokens: 2000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    assert.equal(out1.budget.level, "over-120");
    const rec1 = recordOf(f, "eval-a-sc1-20261126-r1");
    assert.equal(rec1.score, 9.5);
    assert.equal(rec1.scoredBatch, "b1-a");
    assert.deepEqual(rec1.cost, { requests: 1, outputTokens: 500, inputTokens: 2000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    // 没有低于基准的项：没有 belowBaseline
    const r2 = json(rc(["set", "eval-a-sc2-20261126-r1", "--status", "scored", "--score", "12", "--batch", "b01-a-rerun"], envOf(f)));
    assert.equal(r2.score, 12);
    assert.equal(r2.scoredBatch, "b01-a-rerun");
    assert.equal("belowBaseline" in r2, false);
    assert.deepEqual(recordOf(f, "eval-a-sc2-20261126-r1").cost, { requests: 1, outputTokens: 1500, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    // 已经是 scored 的评测再补一句备注：清单名保持手工起的那个
    const again = json(rc(["set", "eval-a-sc2-20261126-r1", "--status", "scored", "--note", "补记"], envOf(f)));
    assert.equal(again.scoredBatch, "b01-a-rerun");
    // 被排除的评测、bare 评测：不比较基准
    rc(["exclude", "eval-a-sc3-20261126-r1", "--note", "x"], envOf(f));
    const r3 = json(rc(["set", "eval-a-sc3-20261126-r1", "--status", "scored"], envOf(f)));
    assert.equal("belowBaseline" in r3, false);
    const r4 = json(rc(["set", "eval-a-sc4-20261126-r1", "--status", "scored"], envOf(f)));
    assert.equal("belowBaseline" in r4, false);
    assert.equal(r4.budget, null);
    assert.equal(r4.scoredBatch, "b1-a");
  } finally { f.cleanup(); }
});

test("终止入口：旧 abort 拒绝；terminate 首次执行置 stopping 并生成 stopPlan；无宿主证据保持 stopping，不自动 aborted", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    tools: [["t-running", "sess_s1", "running", Date.now() - 5_000]],
    worktrees: {
      "eval-a-ab1-20261126-r1": { skill: "sv9" },
      "eval-a-ab2-20261126-r1": { skill: "sv9" },
      "eval-a-ab3-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-ab1-20261126-r1");
    addFieldCached(f, "eval-a-ab2-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-a-ab3-20261126-r1", { session: "sess_s3" });
    setStatus(f, "eval-a-ab1-20261126-r1", "dispatched", "running");
    setStatus(f, "eval-a-ab2-20261126-r1", "dispatched");
    // 旧 abort 一律拒绝，提示改用 terminate
    const retired = rc(["abort", "eval-a-ab1-20261126-r1", "--note", "净耗时超过基准 120%"], envOf(f));
    assert.equal(retired.code, 2);
    assert.match(failText(retired), /abort 已停用/);
    assert.match(failText(retired), /terminate/);
    assert.equal(recordOf(f, "eval-a-ab1-20261126-r1").aborted, null);
    assert.equal(rc(["abort"], envOf(f)).code, 2);
    // terminate 参数校验：缺名字退出 2，缺原因退出 2，缺会话身份退出 2
    assert.equal(rc(["terminate"], envOf(f)).code, 2);
    assert.equal(rc(["terminate", "eval-a-ab1-20261126-r1"], envOf(f)).code, 2);
    assert.equal(rc(["terminate", "eval-a-ab1-20261126-r1", "--reason", "  "], envOf(f)).code, 2);
    assert.equal(rc(["terminate", "eval-a-ab1-20261126-r1", "--reason", "超线"], envAnon(f)).code, 2);
    assert.equal(rc(["terminate", "no-such-run", "--reason", "x"], envOf(f)).code, 1);
    // 首次终止：置 stopping，生成结构化 stopPlan，标记排除（不计入证据），同一写事务推进 revision
    const revisionBefore = registryOf(f).revision;
    const t = json(rc(["terminate", "eval-a-ab1-20261126-r1", "--reason", "终止指标超 120%", "--actor-session", "sess_watch"], envOf(f)));
    assert.equal(t.state, "stopping");
    assert.match(t.terminationId, /^term-/);
    assert.equal(t.stopAttempt, 1);
    assert.equal(t.actorSession, "sess_watch");
    assert.equal(t.reExecuted, false);
    assert.equal(registryOf(f).revision, revisionBefore + 1);
    const rec = recordOf(f, "eval-a-ab1-20261126-r1");
    assert.equal(rec.stop.state, "stopping");
    assert.equal(rec.stop.reason, "终止指标超 120%");
    assert.equal(rec.stop.actorSession, "sess_watch");
    assert.deepEqual(rec.stop.exceptions, []);
    assert.equal(rec.excluded, true);
    assert.equal(rec.status, "running");
    // stopPlan 六项：interrupt-current-round / background-tasks / child-sessions / queued-inputs /
    // timers-late-notifications / process-groups；每项标当前能力状态，会话库核实得到的事实作辅助证据
    assert.deepEqual(t.pendingStopItems, ["interrupt-current-round", "background-tasks", "child-sessions", "queued-inputs", "timers-late-notifications", "process-groups"]);
    assert.deepEqual(t.stopPlan.map((x) => x.key), ["interrupt-current-round", "background-tasks", "child-sessions", "queued-inputs", "timers-late-notifications", "process-groups"]);
    for (const item of t.stopPlan) {
      assert.ok(["cli-unavailable", "host-action-required"].includes(item.capability), item.key);
      assert.equal(item.evidence, null);
      assert.ok(item.detail.length > 10, item.key);
    }
    const interrupt = t.stopPlan.find((x) => x.key === "interrupt-current-round");
    assert.match(interrupt.detail, /WaitSessions/);
    assert.match(interrupt.detail, /InterruptSession/);
    assert.equal(interrupt.dbFacts.runningTools, 1, "会话库核实到的在途工具数写进辅助证据");
    const children = t.stopPlan.find((x) => x.key === "child-sessions").dbFacts;
    assert.equal(children.subtreeSize, 1);
    for (const key of ["background-tasks", "timers-late-notifications", "process-groups"]) {
      assert.equal(t.stopPlan.find((x) => x.key === key).capability, "cli-unavailable");
    }
    // 没有宿主确认证据：status 列出 stopping（terminationId、stopAttempt、未确认项），不算已停止
    const st = statusOf(f);
    assert.equal(rowOf(st, "eval-a-ab1-20261126-r1").verdict, "stopping");
    assert.deepEqual(st.summary.stopping, [{
      field: "eval-a-ab1-20261126-r1", terminationId: t.terminationId, stopAttempt: 1, pendingStopItems: t.pendingStopItems,
  }]);
    assert.ok(st.summary.actionable.includes("eval-a-ab1-20261126-r1(stopping)"));
    assert.equal(st.summary.normal, false);
    assert.deepEqual(st.summary.unhandledEvents, []);
    // 无证据重复 terminate：有未完成动作就重新执行并递增 stopAttempt，terminationId 不变
    const again = json(rc(["terminate", "eval-a-ab1-20261126-r1", "--reason", "再试一次"], envOf(f)));
    assert.equal(again.state, "stopping");
    assert.equal(again.terminationId, t.terminationId);
    assert.equal(again.stopAttempt, 2);
    assert.equal(again.reExecuted, true);
    // 终止流程里的评测不能确认「正常结束」，也不能评分
    const closing = rc(["close", "eval-a-ab1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(closing.code, 1);
    assert.match(failText(closing), /在终止流程里（stopping/);
    const ready = rc(["score-ready", "eval-a-ab1-20261126-r1"], envOf(f));
    assert.equal(ready.code, 1);
    assert.match(failText(ready), /已被排除/);
    // stopping 的评测还填不了分析文档：要等全部停止证据确认进入 aborted
    mkdirSync(join(f.ws, "analysis"));
    writeFileSync(join(f.ws, "analysis", "ab1.md"), "# 分析\n");
    const analysisEarly = rc(["set", "eval-a-ab1-20261126-r1", "--analysis", "analysis/ab1.md"], envOf(f));
    assert.equal(analysisEarly.code, 1);
    assert.match(failText(analysisEarly), /终止完成（aborted）/);
    // 别的评测没有 stop 记录：reconcile 拒绝
    const noStop = rc(["reconcile", "eval-a-ab2-20261126-r1"], envOf(f));
    assert.equal(noStop.code, 1);
    assert.match(failText(noStop), /没有终止流程记录/);
  } finally { f.cleanup(); }
});

/** 写一份停止证据文件（entries：key 数组或 { key: 额外字段 } 对象），全部 confirmed=true。 */
function writeEvidence(f, name, entries, { confirmed = true } = {}) {
  const keys = Array.isArray(entries) ? entries : Object.keys(entries);
  const extra = Array.isArray(entries) ? {} : entries;
  const items = Object.fromEntries(keys.map((key) => [key, {
    confirmed: confirmed && extra[key]?.confirmed !== false,
    method: extra[key]?.method ?? "测试：宿主确认已完成",
    at: new Date().toISOString(),
    actorSession: "sess_main",
  }]));
  const p = join(f.ws, `${name}.stop-evidence.json`);
  writeFileSync(p, JSON.stringify(items, null, 2));
  return p;
}

/** terminate 之后补齐全套停止证据，走到 aborted（测试里模拟「宿主已确认停止」的快捷路径）。 */
function stopFully(f, name, reason = "测试终止") {
  const t = rc(["terminate", name, "--reason", reason], envOf(f));
  assert.equal(t.code, 0, `${name} terminate 失败：${t.error?.error ?? ""}`);
  const keys = recordOf(f, name).stop.stopPlan.map((x) => x.key);
  const ev = writeEvidence(f, name, keys);
  const done = rc(["terminate", name, "--evidence", ev], envOf(f));
  assert.equal(done.code, 0, `${name} 补停止证据失败：${done.error?.error ?? ""}`);
  assert.equal(json(done).state, "aborted");
  return json(done);
}

test("停止证据：全部 stopPlan 项确认（含迟到通知抑制）才进入 aborted；缺一项保持 stopping；坏证据被拒", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2"]),
    worktrees: { "eval-a-ev1-20261126-r1": { skill: "sv9" }, "eval-a-ev2-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-ev1-20261126-r1");
    addFieldCached(f, "eval-a-ev2-20261126-r1", { session: "sess_s2" });
    setStatus(f, "eval-a-ev1-20261126-r1", "dispatched");
    const t = json(rc(["terminate", "eval-a-ev1-20261126-r1", "--reason", "超线终止"], envOf(f)));
    // 坏证据：文件不存在、JSON 损坏、缺字段、key 对不上，都进不了 aborted
    assert.equal(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", "no-such-evidence.json"], envOf(f)).code, 1);
    const badJson = join(f.ws, "bad-evidence.json");
    writeFileSync(badJson, "{broken");
    assert.equal(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", badJson], envOf(f)).code, 2);
    const missingField = join(f.ws, "missing-field-evidence.json");
    writeFileSync(missingField, JSON.stringify({ "queued-inputs": { confirmed: true, method: "x", at: "2026-01-01T00:00:00Z" } }));
    assert.equal(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", missingField], envOf(f)).code, 2);
    const unknownKey = writeEvidence(f, "unknown-key", ["no-such-key"]);
    const unknown = rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", unknownKey], envOf(f));
    assert.equal(unknown.code, 1);
    assert.match(failText(unknown), /key 不在这条评测的 stopPlan 里/);
    assert.equal(recordOf(f, "eval-a-ev1-20261126-r1").stop.state, "stopping");
    // confirmed=false 的证据只是登记，不算确认
    const denial = writeEvidence(f, "denial", ["queued-inputs"], { confirmed: false });
    const denied = json(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", denial], envOf(f)));
    assert.equal(denied.state, "stopping");
    assert.equal(denied.stopPlan.find((x) => x.key === "queued-inputs").evidence.confirmed, false);
    // 补 5 项（缺 timers-late-notifications）：保持 stopping
    const five = writeEvidence(f, "five", t.pendingStopItems.filter((k) => k !== "timers-late-notifications"));
    const partial = json(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", five], envOf(f)));
    assert.equal(partial.state, "stopping");
    assert.deepEqual(partial.pendingStopItems, ["timers-late-notifications"]);
    assert.equal(recordOf(f, "eval-a-ev1-20261126-r1").stop.state, "stopping");
    assert.deepEqual(statusOf(f).summary.stopping.map((x) => x.pendingStopItems), [["timers-late-notifications"]]);
    // 迟到通知抑制的证据也确认了：才进入 aborted
    const six = writeEvidence(f, "six", ["timers-late-notifications"]);
    const done = json(rc(["terminate", "eval-a-ev1-20261126-r1", "--evidence", six], envOf(f)));
    assert.equal(done.state, "aborted");
    assert.equal(done.pendingStopItems.length, 0);
    const rec = recordOf(f, "eval-a-ev1-20261126-r1");
    assert.equal(rec.stop.state, "aborted");
    assert.equal(rec.stop.abortedAt !== null, true);
    assert.equal(rec.stop.terminationId, t.terminationId, "全程同一个 terminationId");
    assert.deepEqual(rec.aborted, { at: rec.aborted.at, reason: "超线终止", analysis: null });
    assert.equal(rec.excluded, true);
    // aborted 后 status 不再列 stopping；缺分析文档时报 aborted-needs-analysis
    const st = statusOf(f);
    assert.deepEqual(st.summary.stopping, []);
    assert.equal(rowOf(st, "eval-a-ev1-20261126-r1").verdict, "aborted-needs-analysis");
    assert.deepEqual(st.summary.abortedNeedAnalysis, ["eval-a-ev1-20261126-r1(aborted-needs-analysis)"]);
    // 这时才能补分析文档；补完之后回到 closed
    mkdirSync(join(f.ws, "analysis"));
    writeFileSync(join(f.ws, "analysis", "ev1.md"), "# 分析\n");
    const filled = rc(["set", "eval-a-ev1-20261126-r1", "--analysis", "analysis/ev1.md"], envOf(f));
    assert.equal(filled.code, 0, failText(filled));
    assert.equal(rowOf(statusOf(f), "eval-a-ev1-20261126-r1").verdict, "closed");
  } finally { f.cleanup(); }
});

test("重复 terminate 与 reconcile：无活动且无未完成动作只返回现状；新活动回摆并递增；静默不自动 aborted；证据不被清空", () => {
  const T0 = Date.now() - 6 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    usage: [request("seed", "sess_s1", T0, T0 + MIN, 10, 10, 0)],
    worktrees: { "eval-a-rp1-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-rp1-20261126-r1");
    setStatus(f, "eval-a-rp1-20261126-r1", "dispatched", "running");
    const t = json(rc(["terminate", "eval-a-rp1-20261126-r1", "--reason", "超线终止"], envOf(f)));
    assert.equal(t.stopAttempt, 1);
    // 静默（没有新活动）：保持 stopping，stopAttempt 不动，绝不自动改成 aborted
    const r1 = json(rc(["reconcile", "eval-a-rp1-20261126-r1"], envOf(f)));
    assert.equal(r1.reconciled, true);
    assert.equal(r1.newActivity, false);
    assert.equal(r1.state, "stopping");
    assert.equal(r1.stopAttempt, 1);
    assert.equal(recordOf(f, "eval-a-rp1-20261126-r1").stop.lastReconcileAt !== null, true);
    // 终止标记之后出现新在途工具：reconcile 回 stopping（本来就 stopping）、追加异常、递增 stopAttempt
    addTool(f, "t-after", "sess_s1", "running", Date.now());
    const r2 = json(rc(["reconcile", "eval-a-rp1-20261126-r1"], envOf(f)));
    assert.equal(r2.newActivity, true);
    assert.equal(r2.state, "stopping");
    assert.equal(r2.stopAttempt, 2);
    assert.equal(r2.terminationId, t.terminationId);
    assert.equal(r2.stopExceptions.length, 1);
    assert.equal(r2.stopExceptions[0].kind, "new-activity");
    assert.equal(r2.stopExceptions[0].detail.newRunningTools, 1);
    // 宿主把它停了之后再核对：静默，保持 stopping，stopAttempt 不动
    killTool(f, "t-after");
    const r3 = json(rc(["reconcile", "eval-a-rp1-20261126-r1"], envOf(f)));
    assert.equal(r3.newActivity, false);
    assert.equal(r3.state, "stopping");
    assert.equal(r3.stopAttempt, 2);
    assert.equal(recordOf(f, "eval-a-rp1-20261126-r1").stop.state, "stopping");
    // 全证据确认进入 aborted
    const ev = writeEvidence(f, "rp1", ["interrupt-current-round", "background-tasks", "child-sessions", "queued-inputs", "timers-late-notifications", "process-groups"]);
    const done = json(rc(["terminate", "eval-a-rp1-20261126-r1", "--evidence", ev], envOf(f)));
    assert.equal(done.state, "aborted");
    assert.equal(done.stopAttempt, 3);
    const revisionAborted = registryOf(f).revision;
    // 无新活动且无未完成动作：重复 terminate 只返回现状，记录一个字节都不动
    const idle = json(rc(["terminate", "eval-a-rp1-20261126-r1", "--reason", "又来一次"], envOf(f)));
    assert.equal(idle.state, "aborted");
    assert.equal(idle.alreadyAborted, true);
    assert.equal(idle.reExecuted, false);
    assert.equal(registryOf(f).revision, revisionAborted, "现状返回不写记录");
    // 停止之后又有新请求：回摆到 stopping，同一 terminationId，已有证据保留
    const abortedAt = Date.parse(recordOf(f, "eval-a-rp1-20261126-r1").stop.abortedAt);
    addRequests(f.dbPath, [request("late", "sess_s1", abortedAt + 5 * MIN, abortedAt + 6 * MIN, 10, 10, 0)]);
    const revive = json(rc(["terminate", "eval-a-rp1-20261126-r1", "--reason", "停了又动"], envOf(f)));
    assert.equal(revive.state, "stopping");
    assert.equal(revive.newActivity, true);
    assert.equal(revive.terminationId, t.terminationId);
    assert.equal(revive.stopAttempt, 4);
    assert.equal(revive.pendingStopItems.length, 0, "重复 terminate 不清空已有证据");
    assert.ok(revive.stopPlan.every((x) => x.evidence?.confirmed === true));
    assert.equal(recordOf(f, "eval-a-rp1-20261126-r1").aborted.analysis, null, "分析文档的登记不受回摆影响");
    assert.equal(statusOf(f).summary.stopping[0].stopAttempt, 4);
    // 回摆之后必须重新确认：静默的 reconcile 不把它送回 aborted
    const quiet = json(rc(["reconcile", "eval-a-rp1-20261126-r1"], envOf(f)));
    assert.equal(quiet.state, "stopping");
  } finally { f.cleanup(); }
});

/** 往会话数据库补一条工具调用（模拟终止标记之后出现的新在途工具）。 */
function addTool(f, id, session, status, startedAt) {
  const db = new DatabaseSync(f.dbPath);
  db.prepare("insert into tool_usage values (?,?,?,?)").run(id, session, status, startedAt);
  db.close();
}

/** 把指定 id 的在途工具改成已完成（模拟宿主停止了它）。 */
function killTool(f, id) {
  const db = new DatabaseSync(f.dbPath);
  db.prepare("update tool_usage set status = 'completed' where id = ?").run(id);
  db.close();
}

test("reactivated：被排除的评测，会话在标记时间 10 分钟之后又有请求，就报 reactivated", () => {
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_s1", "sess_s2", "sess_s3", "sess_s4", "sess_s5", "sess_s6"]),
      sess_c1: { parent: "sess_s1", outcome: null, updated: Date.now() - 10 * MIN },
    },
    worktrees: {
      "eval-a-re1-20261126-r1": { skill: "sv9" },
      "eval-a-re2-20261126-r1": { skill: "sv9" },
      "eval-a-re3-20261126-r1": { skill: "sv9" },
      "eval-a-re4-20261126-r1": { skill: "sv9" },
      "eval-a-re5-20261126-r1": { skill: "sv9" },
      "eval-a-re6-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-re1-20261126-r1", { session: "sess_s1" });
    addFieldCached(f, "eval-a-re2-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-a-re3-20261126-r1", { session: "sess_s3" });
    addFieldCached(f, "eval-a-re4-20261126-r1", { session: "sess_s4" });
    addFieldCached(f, "eval-a-re5-20261126-r1", { session: "sess_s5" });
    addFieldCached(f, "eval-a-re6-20261126-r1", { session: "sess_s6" });
    runItems(f, ["eval-a-re1-20261126-r1", "eval-a-re2-20261126-r1", "eval-a-re3-20261126-r1", "eval-a-re4-20261126-r1", "eval-a-re5-20261126-r1", "eval-a-re6-20261126-r1"]
      .flatMap((n) => ["dispatched", "running"].map((s) => ["set", n, "--status", s])));
    runItems(f, ["eval-a-re1-20261126-r1", "eval-a-re2-20261126-r1"].map((n) => ["exclude", n, "--note", "用户指示排除"]));
    stopFully(f, "eval-a-re3-20261126-r1", "超时终止");
    assert.equal(statusOf(f).summary.normal, false);
    const mark1 = Date.parse(recordOf(f, "eval-a-re1-20261126-r1").excludedAt);
    const mark2 = Date.parse(recordOf(f, "eval-a-re2-20261126-r1").excludedAt);
    // re1：子会话在标记时间 10 分钟零 1 秒之后又有请求
    const wake = mark1 + 10 * MIN + 1_000;
    addRequests(f.dbPath,[request("w1", "sess_c1", wake, wake + MIN, 10, 10, 0)]);
    // re2：标记时间 10 分钟之内又有请求，不算
    addRequests(f.dbPath,[request("w2", "sess_s2", mark2 + 10 * MIN - 1_000, mark2 + 11 * MIN, 10, 10, 0)]);
    // re3：被 abort 的评测又被叫醒：报 reactivated，不再算「缺分析」
    const mark3 = Date.parse(recordOf(f, "eval-a-re3-20261126-r1").aborted.at);
    addRequests(f.dbPath,[request("w3", "sess_s3", mark3 + 11 * MIN, mark3 + 12 * MIN, 10, 10, 0)]);
    const st = statusOf(f);
    const re1 = rowOf(st, "eval-a-re1-20261126-r1");
    assert.equal(re1.verdict, "reactivated");
    assert.equal(re1.reactivatedAt, new Date(wake).toISOString());
    assert.equal(rowOf(st, "eval-a-re2-20261126-r1").verdict, "closed");
    assert.equal(rowOf(st, "eval-a-re3-20261126-r1").verdict, "reactivated");
    assert.deepEqual(st.summary.reactivated, ["eval-a-re1-20261126-r1(reactivated)", "eval-a-re3-20261126-r1(reactivated)"]);
    assert.deepEqual(st.summary.abortedNeedAnalysis, []);
    // reactivated 也进待处理清单（actionable）
    assert.deepEqual(st.summary.actionable.filter((x) => x.includes("reactivated")), ["eval-a-re1-20261126-r1(reactivated)", "eval-a-re3-20261126-r1(reactivated)"]);
    assert.equal(st.summary.normal, false);
    // 没被排除、还在跑的评测有新请求：按原来的办法判断，不报 reactivated
    addRequests(f.dbPath, [request("w4", "sess_s4", Date.now() - 5 * MIN, Date.now() - 4 * MIN, 10, 10, 0)]);
    const re4 = rowOf(statusOf(f), "eval-a-re4-20261126-r1");
    assert.notEqual(re4.verdict, "reactivated");
    assert.equal(re4.cost.requests, 1);
    // 标记时间取最晚的一个：re5、re6 都是 2 小时前确认结束（terminalAt），1 小时前才被排除（excludedAt）
    const marks = { terminalAt: new Date(Date.now() - 2 * HOUR).toISOString(), excludedAt: new Date(Date.now() - HOUR).toISOString() };
    runItems(f, ["eval-a-re5-20261126-r1", "eval-a-re6-20261126-r1"].map((n) => ["exclude", n, "--note", "用户指示排除"]));
    handEdit(f, (reg) => {
      for (const r of reg.fields) if (["eval-a-re5-20261126-r1", "eval-a-re6-20261126-r1"].includes(r.name)) Object.assign(r, marks);
    });
    rc(["init", "--resign"], envOf(f));
    // 确认结束 10 分钟之后、但排除时间 10 分钟之内的请求：以最晚的排除时间为准，不算
    addRequests(f.dbPath, [request("w5", "sess_s5", Date.now() - 90 * MIN, Date.now() - 89 * MIN, 10, 10, 0)]);
    // 排除时间 10 分钟之后的请求：算
    addRequests(f.dbPath, [request("w6", "sess_s6", Date.now() - 40 * MIN, Date.now() - 39 * MIN, 10, 10, 0)]);
    const st2 = statusOf(f);
    assert.equal(rowOf(st2, "eval-a-re5-20261126-r1").verdict, "closed");
    assert.equal(rowOf(st2, "eval-a-re6-20261126-r1").verdict, "reactivated");
    assert.deepEqual(st2.summary.reactivated, ["eval-a-re1-20261126-r1(reactivated)", "eval-a-re3-20261126-r1(reactivated)", "eval-a-re6-20261126-r1(reactivated)"]);
  } finally { f.cleanup(); }
});

test("快照：add 从候选提交物化独立快照；源技能目录后来提交/改脏都不影响在跑评测；快照被改时 dispatch 拦、close 判无效并阻止评分（无放行入口）", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: { ...quietSessions(["sess_s1", "sess_s2"]), sess_s3: { outcome: "completed", updated: Date.now() - 10 * MIN } },
    usage: [
      request("seed-s1", "sess_s1", T0, T0, 0, 0, 0),
      request("seed-s2", "sess_s2", T0, T0, 0, 0, 0),
      request("seed-s3", "sess_s3", T0, T0, 0, 0, 0),
    ],
    worktrees: { "eval-a-s1-20261126-r1": { skill: "sv9" }, "eval-a-s2-20261126-r1": { skill: "sv9" }, "eval-a-s3-20261126-r1": { skill: "sv9", terminalFile: "finish.json" } },
  });
  const snapshotHashOf = (dir) => {
    const manifest = [];
    const walk = (base, rel = "") => {
      for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(base, child);
        else if (e.isFile()) manifest.push(`${child}:${createHash("sha256").update(readFileSync(join(base, child))).digest("hex")}`);
      }
    };
    walk(dir);
    manifest.sort();
    return createHash("sha256").update(manifest.join("\n")).digest("hex");
  };
  try {
    setupV4(f);
    const out = json(addField(f, "eval-a-s1-20261126-r1"));
    // 快照从候选提交物化：内容校验码和盘上目录一致，和记录一致
    const rec = recordOf(f, "eval-a-s1-20261126-r1");
    assert.equal(rec.snapshot.commit, f.skillCommit);
    assert.equal(rec.snapshot.hash, snapshotHashOf(rec.snapshot.path));
    assert.match(rec.snapshot.hash, /^[0-9a-f]{64}$/);
    assert.match(rec.skillRef, new RegExp(f.skillCommit.slice(0, 7)));
    // 源技能目录产生未提交改动、再产生新提交：在跑评测不受影响（读的是快照，close 也不再看源目录）
    writeFileSync(join(f.skill, "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody 未提交\n");
    setStatus(f, "eval-a-s1-20261126-r1", "dispatched", "running");
    writeFileSync(join(f.ws, "eval-a-s1-20261126-r1", ".run", "finish.json"), JSON.stringify({ terminal: "delivered", pass: true }));
    commitSkill(f, "body v2\n");
    const untouched = rc(["close", "eval-a-s1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(untouched.code, 0, failText(untouched));
    assert.equal(recordOf(f, "eval-a-s1-20261126-r1").status, "terminal");
    // dispatch 时快照被改：拦下，记录不变
    addFieldCached(f, "eval-a-s2-20261126-r1", { session: "sess_s2" });
    writeFileSync(join(recordOf(f, "eval-a-s2-20261126-r1").snapshot.path, "SKILL.md"), "---\nname: fake\nversion: 9.9.9\n---\n被人改了\n");
    const tamperedDispatch = rc(["dispatch", "eval-a-s2-20261126-r1"], envOf(f));
    assert.equal(tamperedDispatch.code, 1);
    assert.match(failText(tamperedDispatch), /技能快照校验不一致/);
    assert.match(failText(tamperedDispatch), /没有放行入口/);
    assert.equal(recordOf(f, "eval-a-s2-20261126-r1").status, "created");
    // 快照被删：同样拦
    rmSync(join(recordOf(f, "eval-a-s2-20261126-r1").snapshot.path), { recursive: true, force: true });
    assert.match(failText(rc(["dispatch", "eval-a-s2-20261126-r1"], envOf(f))), /技能快照校验不一致/);
    // 重建快照后 dispatch 通过；之后快照再被改：close 判无效（标记排除、阻止评分、退出 1）
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-s3-20261126-r1", { session: "sess_s3" });
    dispatchField(f, "eval-a-s3-20261126-r1");
    const snap3 = recordOf(f, "eval-a-s3-20261126-r1").snapshot;
    writeFileSync(join(snap3.path, "SKILL.md"), "---\nname: fake\nversion: 9.9.9\n---\n评测期间被人改了\n");
    const invalid = rc(["close", "eval-a-s3-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(invalid.code, 1);
    const invalidOut = json(invalid);
    assert.equal(invalidOut.invalid, true);
    assert.equal(invalidOut.reason, "技能快照校验不一致");
    assert.equal(invalidOut.excluded, true);
    const rec3 = recordOf(f, "eval-a-s3-20261126-r1");
    assert.equal(rec3.excluded, true);
    assert.notEqual(rec3.status, "terminal");
    assert.ok(rec3.notes.at(-1).note.includes("判定这次评测无效"), JSON.stringify(rec3.notes));
    // 无放行入口：重复 close 也一样判无效，--accept-skill-change 已不存在
    assert.equal(rc(["close", "eval-a-s3-20261126-r1", "--quiet-sec", "5", "--accept-skill-change", "想放行"], envOf(f)).code, 2);
    // 被判无效的评测不能进评分清单
    const ready = rc(["score-ready", "eval-a-s3-20261126-r1"], envOf(f));
    assert.equal(ready.code, 1);
    assert.match(failText(ready), /已被排除/);
    // 源目录恢复干净也救不回无效判定：排除是终局标记（重新评测要换名字重新 add）
  } finally { f.cleanup(); }
});

test("watch：评测已跑完时第一轮检查就退出，只交出一行 JSON；参数校验走前段", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    usage: [request("r1", "sess_s1", T0, T0 + HOUR / 2, 1000, 100, 0)],
    worktrees: { "eval-a-w1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" } },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-w1-20261126-r1");
    dispatchField(f, "eval-a-w1-20261126-r1");
    const started = Date.now();
    // 前段 + 一轮检查（runCaptured 的 watch 形态）：跑完的评测在这一轮就交出退出行
    const r = rc(["watch", "eval-a-w1-20261126-r1"], envOf(f));
    assert.equal(r.code, 0, JSON.stringify(r.error));
    assert.ok(Date.now() - started < 5_000, "已跑完的评测应该立刻退出");
    const lines = r.outs;
    assert.equal(lines.length, 1, JSON.stringify(r.outs));
    const out = lines[0];
    assert.equal(out.run, "eval-a-w1-20261126-r1");
    assert.equal(out.reason, "finished");
    assert.equal(out.verdict, "finished");
    assert.ok(Math.abs(Date.parse(out.at) - Date.now()) < 30_000);
    assert.deepEqual(out.cost, { requests: 1, outputTokens: 100, inputTokens: 1000, netHours: 0.5, wallHours: 0.5, backgroundWaitHours: null });
    assert.equal(out.budget.level, "ok");
    assert.equal("baselineMissing" in out, false);
    // 参数校验走拆分后的前段（直测入口拒绝）
    assert.equal(rc(["watch"], envOf(f)).code, 2);
    // 无记录退出保留真进程：生命周期里的 fail 语义（评测没有记录）由独立进程锚一次
    assert.equal(run(["watch", "no-such-run", "--interval-min", "0.01"], envOf(f)).status, 1);
    assert.equal(rc(["watch", "eval-a-w1-20261126-r1", "--interval-min", "0"], envOf(f)).code, 2);
    assert.equal(rc(["watch", "eval-a-w1-20261126-r1", "--max-hours", "abc"], envOf(f)).code, 2);
  } finally { f.cleanup(); }
});

/** 后台起一个 watch，收集它的 stdout。done 在进程退出后得到 { code, stdout }；进程 15 秒还不退出就强杀 */
function startWatch(f, args, extraEnv = {}) {
  const child = spawn(process.execPath, [CLI, "watch", ...args], { env: { ...process.env, ...envOf(f), ...extraEnv } });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 15_000);
    child.once("error", () => { clearTimeout(timer); resolve({ code: -1, stdout }); });
    child.once("exit", (code) => { clearTimeout(timer); resolve({ code, stdout }); });
  });
  return { done, stdout: () => stdout, kill: () => child.kill("SIGKILL") };
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const singleLine = (text) => {
  const lines = text.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, text);
  return JSON.parse(lines[0]);
};

test("watch 生命周期：超基准记幂等事件不退出（事件通道可选，重复轮询不重复记发）；注入请求跨 120% 直接启动终止流程退出（terminate-requested）；已 stopping 再挂立刻交出现状；b 级没基准只等结束（baselineMissing）", async () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_over", "sess_nobase"]),
    usage: [
      // 输出 101：开局就跨过基准（>100%），监控只记事件不退出；输入恰好 100%，不算超
      request("over-r1", "sess_over", T0, T0 + HOUR / 2, 1000, 101, 0),
      request("nobase-r1", "sess_nobase", T0, T0 + HOUR / 2, 99999, 99999, 0),
    ],
    worktrees: {
      "eval-a-w2-20261126-r1": { skill: "sv9" }, "eval-b-w4-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-w2-20261126-r1", { session: "sess_over" });
    addFieldCached(f, "eval-b-w4-20261126-r1", { session: "sess_nobase" });
    // w2 用 dispatch 正式启动（存下自己的基准快照）；w4 走 set（b 级没建基准，相当于旧记录）
    runItems(f, [["dispatch", "eval-a-w2-20261126-r1"]]);
    setStatus(f, "eval-b-w4-20261126-r1", "dispatched");
    // 可选事件通道：超基准事件同时发给 SKILL_OPTIMIZE_EVENT_COMMAND（事件 JSON 作为第一个参数）
    const eventLog = join(f.ws, "events.log");
    const hook = join(f.ws, "event-hook.sh");
    writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${eventLog}'\n`);
    chmodSync(hook, 0o755);
    // 一只 watch 走完整生命周期。开始时输出已超基准：记幂等事件、不退出；轮询只落记录、不重复记发
    const goalBefore = registryOf(f).goal;
    const baselinesBefore = JSON.stringify(registryOf(f).categorizedBaselines);
    const iterationsBefore = JSON.stringify(registryOf(f).iterations);
    const coordinatorBefore = JSON.stringify(registryOf(f).coordinator);
    const revisionBefore = registryOf(f).revision;
    const w = startWatch(f, ["eval-a-w2-20261126-r1", "--interval-min", "0.002", "--max-hours", "0.05"],
      { SKILL_OPTIMIZE_EVENT_COMMAND: hook });
    try {
      // 等第一轮轮询把事件记下来（超基准不退出：watch 全程活着，直到下面跨 120% 才结束）
      const deadline = Date.now() + 5_000;
      while (recordOf(f, "eval-a-w2-20261126-r1").events?.length !== 1 && Date.now() < deadline) await sleep(50);
      const w2 = recordOf(f, "eval-a-w2-20261126-r1");
      assert.deepEqual(w2.events.map((e) => e.id), ["over-baseline:outputTokens"]);
      const event = w2.events[0];
      assert.equal(event.type, "over-baseline");
      assert.equal(event.metric, "outputTokens");
      assert.equal(event.value, 101);
      assert.equal(event.baseline, 100);
      assert.equal(event.handled, false);
      assert.equal(event.notified, true);
      assert.equal(event.thresholdMetAt, new Date(T0 + HOUR / 2).toISOString(), "阈值成立时间按跨过基准的那条请求推算");
      assert.equal(event.firstObservedAt !== null, true);
      const logLines = readFileSync(eventLog, "utf8").trim().split("\n");
      assert.equal(logLines.length, 1);
      assert.deepEqual(JSON.parse(logLines[0]), { ...event, notified: false, notifyAt: null }, "事件通道收到的是发送时的事件 JSON");
      assert.equal(w.stdout(), "", "退出之前不向 stdout 写任何东西");
      let st = statusOf(f);
      assert.deepEqual(st.summary.unhandledEvents, [{ field: "eval-a-w2-20261126-r1", id: "over-baseline:outputTokens", type: "over-baseline", metric: "outputTokens", firstObservedAt: event.firstObservedAt }]);
      assert.equal(st.summary.normal, false);
      const phase1 = rowOf(st, "eval-a-w2-20261126-r1");
      assert.equal(phase1.verdict, "idle");
      assert.equal(phase1.budget.level, "over-baseline");
      // 同一只 watch 再轮询几轮（间隔 0.002 分钟 = 120 毫秒，250 毫秒覆盖两轮以上）：同一事件不重复记、不重复发
      await sleep(250);
      const w2again = recordOf(f, "eval-a-w2-20261126-r1");
      assert.equal(w2again.events.length, 1, "重复轮询不重复写同一阈值事件");
      assert.equal(w2again.events[0].firstObservedAt, event.firstObservedAt);
      assert.equal(readFileSync(eventLog, "utf8").trim().split("\n").length, 1, "同一事件只发一次");
      // 评测跑的过程中输入 token 涨到恰好 120%（原始值 >= 基准×1.2，不四舍五入）：
      // 监控直接启动终止流程，进入 stopping 后退出
      addRequests(f.dbPath, [request("over-r2", "sess_over", T0 + 10 * MIN, T0 + 11 * MIN, 200, 0, 0)]);
      const res = await w.done;
      assert.equal(res.code, 0, res.stdout);
      const out = singleLine(res.stdout);
      assert.equal(out.reason, "terminate-requested");
      assert.equal(out.budget.inputTokens.pct, 120);
      assert.equal(out.budget.outputTokens.pct, 101);
      assert.equal(out.cost.requests, 2);
      assert.match(out.terminationId, /^term-/);
      assert.equal(out.stopAttempt, 1);
      assert.equal(out.stoppingAt !== null, true);
      assert.deepEqual(out.pendingStopItems, ["interrupt-current-round", "background-tasks", "child-sessions", "queued-inputs", "timers-late-notifications", "process-groups"]);
      // 监控服务只改目标评测的停止状态和事件：目标/回合/基准/协调者都不动
      assert.equal(registryOf(f).goal, goalBefore);
      assert.equal(JSON.stringify(registryOf(f).categorizedBaselines), baselinesBefore);
      assert.equal(JSON.stringify(registryOf(f).iterations), iterationsBefore);
      assert.equal(JSON.stringify(registryOf(f).coordinator), coordinatorBefore);
      assert.ok(registryOf(f).revision > revisionBefore);
      const w2final = recordOf(f, "eval-a-w2-20261126-r1");
      assert.equal(w2final.stop.state, "stopping");
      assert.equal(w2final.stop.terminationId, out.terminationId);
      assert.match(w2final.stop.reason, /120%/);
      assert.equal(w2final.stop.via ?? w2final.stop.history[0].via, "watch");
      assert.deepEqual(w2final.events.map((e) => e.id), ["over-baseline:outputTokens", "over-baseline:inputTokens"], "跨 120% 前先补记超基准事件");
      assert.equal(w2final.events[1].thresholdMetAt, new Date(T0 + 11 * MIN).toISOString());
      // 已进入 stopping：再挂监控第一轮检查就退出并交出终止现状（前段 + 一轮）
      const stoppingRound = rc(["watch", "eval-a-w2-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.05"], envOf(f));
      assert.equal(stoppingRound.code, 0, JSON.stringify(stoppingRound.error));
      assert.equal(stoppingRound.outs.length, 1);
      const stoppingWatch = stoppingRound.outs[0];
      assert.equal(stoppingWatch.reason, "stopping");
      assert.equal(stoppingWatch.terminationId, out.terminationId);
      assert.equal(stoppingWatch.stopAttempt, 1);
      assert.equal(statusOf(f).summary.stopping.length, 1);
    } finally { w.kill(); }
    // b 级没配基准：不等超线，只等结束；输出里写明 baselineMissing。
    // 进程内单轮 + 假时钟：verdictOf 的第一跳之后时钟前移 1 秒，等满上限的判定稳定成立
    const noBaseRound = rcWatchTimeout(["watch", "eval-b-w4-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envOf(f));
    assert.equal(noBaseRound.code, 0, JSON.stringify(noBaseRound.error));
    assert.equal(noBaseRound.outs.length, 1);
    const noBase = noBaseRound.outs[0];
    assert.equal(noBase.reason, "watch-timeout");
    assert.equal(noBase.budget, null);
    assert.equal(noBase.baselineMissing, true);
  } finally { f.cleanup(); }
});

test("watch：等满 max-hours 退出，reason 是 watch-timeout；评测中途跑完时下一轮检查就退出；被 SIGTERM 打断时退出 130 且不输出", async () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2"]),
    worktrees: { "eval-a-w5-20261126-r1": { skill: "sv9" }, "eval-a-w6-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-w5-20261126-r1", { session: "sess_s1" });
    addFieldCached(f, "eval-a-w6-20261126-r1", { session: "sess_s2" });
    setStatus(f, "eval-a-w5-20261126-r1", "dispatched");
    setStatus(f, "eval-a-w6-20261126-r1", "dispatched");
    // 等待上限 0.00004 小时 ≈ 0.144 秒（能证明「等满窗口才退出」的最小窗口；立即退出 ≈ 5 毫秒过不了下限）
    const started = Date.now();
    const timeout = run(["watch", "eval-a-w5-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.00004"], envOf(f));
    assert.equal(timeout.status, 0, timeout.stdout);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 130 && elapsed < 5_000, `应该等满 0.144 秒左右才退出，实际 ${elapsed} 毫秒`);
    const out = singleLine(timeout.stdout);
    assert.equal(out.reason, "watch-timeout");
    assert.equal(out.verdict, "idle");
    assert.equal(timeout.stderr, "");
    // 评测中途跑完：下一轮检查发现并退出。进程内分两轮直调：第一轮没有结果文件（继续轮），
    // 写入结果文件后第二轮退出（finished），第一轮没向 stdout 交出任何行
    const early = rc(["watch", "eval-a-w6-20261126-r1", "--interval-min", "0.005", "--max-hours", "0.05"], envOf(f));
    assert.equal(early.code, 0, JSON.stringify(early.error));
    assert.equal(early.text, "");
    assert.deepEqual(early.outs, [], "退出之前不向 stdout 写任何东西");
    writeFileSync(join(f.ws, "eval-a-w6-20261126-r1", ".run", "harvest.json"), JSON.stringify({ terminal: "delivered", pass: true }));
    const finished = rc(["watch", "eval-a-w6-20261126-r1", "--interval-min", "0.005", "--max-hours", "0.05"], envOf(f));
    assert.equal(finished.code, 0, JSON.stringify(finished.error));
    assert.equal(finished.outs.length, 1);
    assert.equal(finished.outs[0].reason, "finished");
    // 被 SIGTERM 打断：退出 130，不输出（窗口 0.4 秒足够完成前段并进入轮询）
    const killed = spawnSync(process.execPath, [CLI, "watch", "eval-a-w5-20261126-r1", "--interval-min", "0.01", "--max-hours", "1"], { encoding: "utf8", timeout: 400, env: { ...process.env, ...envOf(f) } });
    assert.equal(killed.status, 130, `signal=${killed.signal} stdout=${killed.stdout} stderr=${killed.stderr}`);
    assert.equal(killed.stdout, "");
  } finally { f.cleanup(); }
});

test("verify-dispatch：上一批都已处理、该等级该流程已建分类基准时通过；--level 决定查哪个等级；等级和类型写错退出 2", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-b1-20261126-r1": { skill: "sv9" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-b1-20261126-r1");
    // 上一批的这条评测已经排除，不再拦新批次
    assert.equal(rc(["exclude", "eval-a-b1-20261126-r1", "--note", "测试用：让上一批评完"], envOf(f)).code, 0);
    // a 级还没建分类基准：被拦
    const noBase = rc(["verify-dispatch", "--batch", "b9", "--level", "a", "--type", "core"], envOf(f));
    assert.equal(noBase.code, 1);
    assert.equal(json(noBase).canDispatch, false);
    assert.ok(json(noBase).blockers.some((b) => b.includes("等级 a 的 core、upgraded 基准还没有建立")), noBase.stdout);
    // 预检用的是一条虚构的评测，会话还没建：不因为「缺会话 id」被拦
    assert.ok(!json(noBase).blockers.some((b) => b.includes("缺会话 id")), noBase.stdout);
    initBaselines(f, "a", { wallHours: 3.4245, outputTokens: 1086961, inputTokens: 218692226 });
    const ok = rc(["verify-dispatch", "--batch", "b9", "--level", "a", "--type", "core"], envOf(f));
    assert.equal(ok.code, 0, failText(ok));
    assert.equal(json(ok).canDispatch, true);
    assert.deepEqual(json(ok).blockers, []);
    // full 型只查 full 基准：已经建了，通过
    assert.equal(rc(["verify-dispatch", "--batch", "b9", "--level", "a", "--type", "full"], envOf(f)).code, 0);
    // b 级没建基准：查 b 级就被拦
    const levelB = rc(["verify-dispatch", "--batch", "b9", "--level", "b", "--type", "core"], envOf(f));
    assert.equal(levelB.code, 1);
    assert.match(JSON.stringify(json(levelB)), /等级 b 的 core、upgraded 基准还没有建立/);
    // bare 不需要基准
    assert.equal(rc(["verify-dispatch", "--batch", "b9", "--level", "b", "--type", "bare"], envOf(f)).code, 0);
    // 等级、类型写错：退出 2
    assert.equal(rc(["verify-dispatch", "--batch", "b9", "--level", "d"], envOf(f)).code, 2);
    assert.equal(rc(["verify-dispatch", "--batch", "b9", "--type", "fast"], envOf(f)).code, 2);
  } finally { f.cleanup(); }
});

test("reactivated：已确认结束的评测后来又有请求就报 reactivated，评分前检查也拦；set --settled 记下已处理后清除", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    usage: [request("r1", "sess_s1", Date.now() - 6 * HOUR, Date.now() - 6 * HOUR + MIN, 10, 10, 0)],
    worktrees: { "eval-a-rw-20261126-r1": { skill: "sv9", terminalFile: "finish.json" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-rw-20261126-r1", { type: "core" });
    setStatus(f, "eval-a-rw-20261126-r1", "dispatched", "running", "terminal");
    // 把确认结束的时间改成一小时前（手改评测记录后用 init --resign 重新计算校验码）
    const reg = registryOf(f);
    reg.fields.find((x) => x.name === "eval-a-rw-20261126-r1").terminalAt = new Date(Date.now() - HOUR).toISOString();
    writeFileSync(registryPath(f), JSON.stringify(reg));
    assert.equal(rc(["init", "--resign"], envOf(f)).code, 0);
    // 结束之后没有新请求：还是 finished
    assert.equal(rowOf(statusOf(f), "eval-a-rw-20261126-r1").verdict, "finished");
    // 结束之后会话又有请求
    addRequests(f.dbPath, [request("r2", "sess_s1", Date.now() - 20 * MIN, Date.now() - 19 * MIN, 1, 1, 0)]);
    let st = statusOf(f);
    assert.equal(rowOf(st, "eval-a-rw-20261126-r1").verdict, "reactivated");
    assert.deepEqual(st.summary.reactivated, ["eval-a-rw-20261126-r1(reactivated)"]);
    assert.equal(st.summary.normal, false);
    // 答卷可能已经变了：评分前检查不放行
    const sr = rc(["score-ready", "eval-a-rw-20261126-r1"], envOf(f));
    assert.equal(sr.code, 1);
    assert.match(failText(sr), /reactivated/);
    // 已处理必须写说明
    assert.equal(rc(["set", "eval-a-rw-20261126-r1", "--settled", "  "], envOf(f)).code, 2);
    const settled = rc(["set", "eval-a-rw-20261126-r1", "--settled", "已中断：是它之前启动的后台命令把它叫醒的"], envOf(f));
    assert.equal(settled.code, 0, failText(settled));
    const rec = recordOf(f, "eval-a-rw-20261126-r1");
    assert.equal(rec.settledAt, json(settled).settledAt);
    assert.match(rec.notes.at(-1).note, /已处理：已中断/);
    // 记下已处理之后，之前那次活动不再算被叫醒
    st = statusOf(f);
    assert.equal(rowOf(st, "eval-a-rw-20261126-r1").verdict, "finished");
    assert.deepEqual(st.summary.reactivated, []);
  } finally { f.cleanup(); }
});

test("超线清单只列还没评完的评测；已评分的旧记录没有存 cost 时现算补上，只展示、不进清单（没有基准快照就没有预算）", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    usage: [
      request("r1", "sess_s1", T0, T0 + 5 * HOUR, 10, 10, 0),
      request("r2", "sess_s2", T0, T0 + 30 * MIN, 10, 10, 0),
      request("r3", "sess_s3", T0, T0 + 4 * HOUR, 10, 10, 0),
    ],
    worktrees: {
      "eval-a-old-20261126-r1": { skill: "sv9", terminalFile: "finish.json" },
      "eval-b-run-20261126-r1": { skill: "sv9" }, "eval-b-run2-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    setupV4(f, { cap: 5 });
    initBaselines(f, "b");
    addFieldCached(f, "eval-a-old-20261126-r1", { type: "core" });
    setStatus(f, "eval-a-old-20261126-r1", "dispatched", "running", "terminal", "scored");
    // 升级前的记录没有存 cost：去掉之后用 init --resign 重新计算校验码
    const reg = registryOf(f);
    reg.fields.find((x) => x.name === "eval-a-old-20261126-r1").cost = null;
    writeFileSync(registryPath(f), JSON.stringify(reg));
    assert.equal(rc(["init", "--resign"], envOf(f)).code, 0);
    addFieldCached(f, "eval-b-run-20261126-r1", { session: "sess_s2" });
    addFieldCached(f, "eval-b-run2-20261126-r1", { session: "sess_s3" });
    runItems(f, [["dispatch", "eval-b-run-20261126-r1"], ["dispatch", "eval-b-run2-20261126-r1"]]);
    const st = statusOf(f);
    const old = rowOf(st, "eval-a-old-20261126-r1");
    // 旧记录现算出耗时照样展示；没有基准快照就没有预算比较，不进超线清单
    assert.equal(old.cost.requests, 1);
    assert.equal(old.cost.netHours, 5);
    assert.equal(old.cost.wallHours, 5);
    assert.equal(old.budget, null);
    const within = rowOf(st, "eval-b-run-20261126-r1");
    assert.equal(within.cost.netHours, 0.5);
    assert.equal(within.budget.level, "ok");
    assert.equal(within.budget.baselinePath, "full");
    const over = rowOf(st, "eval-b-run2-20261126-r1");
    assert.equal(over.budget.level, "over-120");
    // 只有还没评完的那条进清单；已评分的只展示
    assert.deepEqual(st.summary.over120, ["eval-b-run2-20261126-r1(over-120)"]);
    assert.deepEqual(st.summary.overBaseline, []);
    assert.equal(st.summary.normal, false);
  } finally { f.cleanup(); }
});

test("watch：等待期间评测被排除就退出，reason 是 closed；结束检查通过但会话结果不是 completed 也退出", () => {
  const f = makeWorkspace({
    sessions: { ...quietSessions(["sess_s1"]), sess_s2: { outcome: "interrupted", updated: Date.now() - 10 * MIN } },
    worktrees: { "eval-a-w7-20261126-r1": { skill: "sv9" }, "eval-a-w8-20261126-r1": { skill: "sv9", terminalFile: "finish.json" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-w7-20261126-r1", { type: "core" });
    setStatus(f, "eval-a-w7-20261126-r1", "dispatched");
    assert.equal(rc(["exclude", "eval-a-w7-20261126-r1", "--note", "测试用：等待期间被排除"], envOf(f)).code, 0);
    const excluded = rc(["watch", "eval-a-w7-20261126-r1", "--interval-min", "0.01"], envOf(f));
    assert.equal(excluded.code, 0, JSON.stringify(excluded.error));
    assert.equal(excluded.outs.length, 1);
    assert.equal(excluded.outs[0].reason, "closed");
    addFieldCached(f, "eval-a-w8-20261126-r1", { type: "core", session: "sess_s2" });
    setStatus(f, "eval-a-w8-20261126-r1", "dispatched");
    const notCompleted = rc(["watch", "eval-a-w8-20261126-r1", "--interval-min", "0.01"], envOf(f));
    assert.equal(notCompleted.code, 0, JSON.stringify(notCompleted.error));
    assert.equal(notCompleted.outs.length, 1);
    assert.equal(notCompleted.outs[0].reason, "finished-outcome-interrupted");
  } finally { f.cleanup(); }
});

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const envSession = (f, session) => ({ ...envOf(f), EVAL_SESSION: session });

/** init + takeover（sess_main）。分类基准和并行上限由调用方按需配（initBaselines / config --parallel-cap）。 */
function setupV4(f, { cap = null } = {}) {
  const items = [["init"], ["takeover", "--session", "sess_main", "--user-ruling", "本会话协调"]];
  if (cap !== null) items.push(["config", "--parallel-cap", String(cap)]);
  runItems(f, items);
}

/** 写一份回合记录文件（路径按评测工作区根解析） */
function writeRecord(f, name, record) {
  const p = join(f.ws, name);
  writeFileSync(p, JSON.stringify(record, null, 2));
  return p;
}

const goodRecord = (id, extra = {}) => ({
  id, kind: "deterministic", hypothesis: "修掉消息矛盾", impact: ["a:core"],
  evidence: "故障注入复现", scope: "scripts/", verificationPlan: "定向测试", costEstimate: "1 小时", ...extra,
});

test("takeover：写者编号递增；旧协调者写被拒、读放行；会话身份不明退出 2", () => {
  const f = makeWorkspace();
  try {
    rc(["init"], envOf(f));
    // 没有协调写者时，goal / iteration 写命令被拦
    const noCoord = rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "x"], envSession(f, "sess_main"));
    assert.equal(noCoord.code, 1);
    assert.match(failText(noCoord), /还没有登记协调写者/);
    // takeover 参数校验
    assert.equal(rc(["takeover", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["takeover", "--session", "sess_main"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["takeover", "--session", "bad_id", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["takeover", "--session", "sess_main", "--user-ruling", "  "], envSession(f, "sess_main")).code, 2);
    // 第一次接管：编号 1
    const t1 = json(rc(["takeover", "--session", "sess_main", "--user-ruling", "第一个会话协调"], envSession(f, "sess_main")));
    assert.deepEqual(t1.coordinator, { sessionId: "sess_main", epoch: 1 });
    assert.equal(registryOf(f).rulings[0].text, "第一个会话协调");
    // 协调者写目标成功
    assert.equal(rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "目标 9.5"], envSession(f, "sess_main")).code, 0);
    // 旧协调者恢复后写被拒（带着过期编号也不行），读照常
    const oldWrite = rc(["goal", "set", "targetScore", "9.0", "--user-ruling", "旧会话改"], envSession(f, "sess_other"));
    assert.equal(oldWrite.code, 1);
    assert.match(failText(oldWrite), /协调写者是 sess_main（写者编号 1）.*来自 sess_other/s);
    assert.equal(rc(["goal", "show"], envSession(f, "sess_other")).code, 0);
    assert.equal(rc(["iteration", "status"], envSession(f, "sess_other")).code, 0);
    // 移交给第二个会话：编号递增到 2，裁决原文记进记录
    const t2 = json(rc(["takeover", "--session", "sess_other", "--user-ruling", "改由 sess_other 协调"], envSession(f, "sess_main")));
    assert.deepEqual(t2.coordinator, { sessionId: "sess_other", epoch: 2 });
    assert.deepEqual(t2.previous, { sessionId: "sess_main", epoch: 1 });
    assert.deepEqual(registryOf(f).coordinator, { sessionId: "sess_other", epoch: 2 });
    const oldAfter = rc(["goal", "set", "targetScore", "9.0", "--user-ruling", "旧会话改"], envSession(f, "sess_main"));
    assert.equal(oldAfter.code, 1);
    assert.match(failText(oldAfter), /写者编号 2/);
    // 新协调者写成功
    assert.equal(rc(["goal", "set", "targetScore", "9.0", "--user-ruling", "新协调者改"], envSession(f, "sess_other")).code, 0);
    assert.equal(registryOf(f).goal.targetScore, 9.0);
    // 会话身份不明（没设 EVAL_SESSION 也没 --coordinator-session）退出 2
    const anonymous = rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "x"], envAnon(f));
    assert.equal(anonymous.code, 2);
    assert.match(failText(anonymous), /会话身份不明/);
    // --coordinator-session 覆盖环境会话
    assert.equal(rc(["goal", "set", "benchmarkModel", "m-1", "--user-ruling", "x", "--coordinator-session", "sess_other"], envSession(f, "sess_main")).code, 0);
  } finally { f.cleanup(); }
});

test("revision：每次写加一、expectedRevision 过期拒绝、校验码随 revision 变化", () => {
  const f = makeWorkspace();
  try {
    setupV4(f);
    // init 是 0，takeover 是第一次写入
    assert.equal(registryOf(f).revision, 1);
    assert.equal(rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).revision, 2);
    const hashAt2 = registryOf(f).contentHash;
    assert.equal(rc(["goal", "set", "qualityFirst", "true", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).revision, 3);
    // 校验码覆盖整个对象：revision 变了，校验码跟着变
    assert.notEqual(registryOf(f).contentHash, hashAt2);
    // 声明的 revision 过期：拒绝且文件不动
    const bytes = readFileSync(registryPath(f), "utf8");
    const stale = rc(["goal", "set", "targetScore", "9.6", "--user-ruling", "x", "--expected-revision", "1"], envSession(f, "sess_main"));
    assert.equal(stale.code, 1);
    assert.match(failText(stale), /revision 已经过期：记录里是 3，命令声明的是 1/);
    assert.equal(readFileSync(registryPath(f), "utf8"), bytes);
    // 写法不对的 expectedRevision 退出 2
    assert.equal(rc(["goal", "set", "targetScore", "9.6", "--user-ruling", "x", "--expected-revision", "abc"], envSession(f, "sess_main")).code, 2);
    // 带当前 revision 写成功；iteration 写命令同样核对
    assert.equal(rc(["goal", "set", "targetScore", "9.6", "--user-ruling", "x", "--expected-revision", "3"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).revision, 4);
    writeRecord(f, "rec.json", goodRecord("it-r"));
    const staleIt = rc(["iteration", "create", "--record", "rec.json", "--expected-revision", "0"], envSession(f, "sess_main"));
    assert.equal(staleIt.code, 1);
    assert.match(failText(staleIt), /revision 已经过期/);
    assert.equal(rc(["iteration", "create", "--record", "rec.json", "--expected-revision", "4"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).revision, 5);
    // 无关写命令（config）也推进 revision
    assert.equal(rc(["config", "--parallel-cap", "5"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).revision, 6);
  } finally { f.cleanup(); }
});

test("goal set/show：字段校验、requiredCombinations 结构、进度按实际流程与分数现算", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3", "sess_s4"]),
    usage: [
      request("seed-g1", "sess_s1", T0, T0, 0, 0, 0),
      request("seed-g2", "sess_s2", T0, T0, 0, 0, 0),
      request("seed-g3", "sess_s3", T0, T0, 0, 0, 0),
      request("seed-g4", "sess_s4", T0, T0, 0, 0, 0),
    ],
    worktrees: {
      "eval-a-g1-20261128-r1": { skill: "sv9", terminalFile: "finish.json" },
      "eval-a-g2-20261128-r1": { skill: "sv9", terminalFile: "finish.json" },
      "eval-a-g3-20261128-r1": { skill: "sv9", terminalFile: "finish.json" },
      "eval-a-g4-20261128-r1": { skill: "sv9", terminalFile: "harvest.json" },
    },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    // 字段与写法校验
    assert.equal(rc(["goal", "set"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "targetScore"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "nope", "1", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "targetScore", "9.5"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "targetScore", "abc", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "levelOrder", '"b"', "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "levelOrder", '["b","z"]', "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "qualityFirst", "maybe", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["goal", "set", "costPolicy", "[]", "--user-ruling", "x"], envSession(f, "sess_main")).code, 2);
    const badCombo = rc(["goal", "set", "requiredCombinations", '[{"level":"b","path":"core"}]', "--user-ruling", "x"], envSession(f, "sess_main"));
    assert.equal(badCombo.code, 2);
    assert.match(failText(badCombo), /minValidRuns/);
    const badPath = rc(["goal", "set", "requiredCombinations", '[{"level":"b","path":"chain","minValidRuns":1}]', "--user-ruling", "x"], envSession(f, "sess_main"));
    assert.equal(badPath.code, 2);
    assert.match(failText(badPath), /core|upgraded|full/);
    // 合法写入
    assert.equal(rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "目标 9.5"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "levelOrder", '["b","c","a"]', "--user-ruling", "顺序"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "requiredCombinations", JSON.stringify([
      { level: "a", path: "core", minValidRuns: 2, countsTowardFinal: true },
      { level: "a", path: "full", minValidRuns: 1 },
    ]), "--user-ruling", "组合"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "qualityFirst", "true", "--user-ruling", "质量优先"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "benchmarkModel", "bench-m", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "scoringModel", "score-m", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "analysisSubagent", "mid-glm", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "implementationSubagent", "worker", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["goal", "set", "costPolicy", '{"netHours":{"purpose":"terminate","limitPct":120}}', "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    const goal = registryOf(f).goal;
    assert.equal(goal.targetScore, 9.5);
    assert.deepEqual(goal.levelOrder, ["b", "c", "a"]);
    assert.equal(goal.qualityFirst, true);
    assert.deepEqual(goal.requiredCombinations[0], { level: "a", path: "core", minValidRuns: 2, countsTowardFinal: true });
    assert.deepEqual(goal.costPolicy, { netHours: { purpose: "terminate", limitPct: 120 } });
    // 裁决原文可追溯
    assert.ok(registryOf(f).rulings.some((r) => r.kind === "goal-set:targetScore" && r.text === "目标 9.5" && r.session === "sess_main"));
    // 还没有任何已结束评测：组合进度全是 0
    const empty = json(rc(["goal", "show"], envSession(f, "sess_main")));
    assert.deepEqual(empty.combinations.map((c) => [c.path, c.validRuns, c.met]), [["core", 0, false], ["full", 0, false]]);
    // 造三条 core + 一条 full：core 里一条达标、一条低分、一条被排除；full 一条达标
    assert.equal(rc(["config", "--parallel-cap", "10"], envSession(f, "sess_main")).code, 0);
    addFieldCached(f, "eval-a-g1-20261128-r1", { type: "core" });
    addFieldCached(f, "eval-a-g2-20261128-r1", { type: "core", session: "sess_s2" });
    addFieldCached(f, "eval-a-g3-20261128-r1", { type: "core", session: "sess_s3" });
    addFieldCached(f, "eval-a-g4-20261128-r1", { type: "full", session: "sess_s4" });
    runItems(f, ["eval-a-g1-20261128-r1", "eval-a-g2-20261128-r1", "eval-a-g3-20261128-r1", "eval-a-g4-20261128-r1"]
      .flatMap((name) => [["dispatch", name], ["close", name, "--quiet-sec", "5"]]), envSession(f, "sess_main"));
    assert.equal(recordOf(f, "eval-a-g1-20261128-r1").actualPath, "core");
    // benchmarkSubagent（写子代理实际用的模型）在 close 之后补设：配置了它，close 就要求子会话模型覆盖目标
    assert.equal(rc(["goal", "set", "benchmarkSubagent", "bench-sub", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    assert.deepEqual(registryOf(f).goal.benchmarkSubagent, ["bench-sub"]);
    assert.equal(rc(["set", "eval-a-g1-20261128-r1", "--score", "9.6"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["set", "eval-a-g2-20261128-r1", "--score", "8.0"], envSession(f, "sess_main")).code, 0);
    // g3 结束了但没记分数；g4 排除掉
    assert.equal(rc(["exclude", "eval-a-g4-20261128-r1", "--note", "测试排除"], envSession(f, "sess_main")).code, 0);
    const show = json(rc(["goal", "show"], envSession(f, "sess_main")));
    const core = show.combinations.find((c) => c.path === "core");
    const full = show.combinations.find((c) => c.path === "full");
    // core：达标 1 条（差 1），低分的进 pending；full：被排除的不计数
    assert.deepEqual(core, {
      level: "a", path: "core", minValidRuns: 2, countsTowardFinal: true,
      validRuns: 1, met: false, runs: ["eval-a-g1-20261128-r1"],
      pending: ["eval-a-g2-20261128-r1(分数8)", "eval-a-g3-20261128-r1(分数未记录)"],
    });
    assert.deepEqual(full, {
      level: "a", path: "full", minValidRuns: 1, countsTowardFinal: null,
      validRuns: 0, met: false, runs: [], pending: [],
    });
    assert.equal(show.stableCommit, "unknown");
    assert.deepEqual(show.coordinator, { sessionId: "sess_main", epoch: 1 });
    // core 补上第二条达标：组合达成
    assert.equal(rc(["set", "eval-a-g3-20261128-r1", "--score", "9.5"], envSession(f, "sess_main")).code, 0);
    const met = json(rc(["goal", "show"], envSession(f, "sess_main")));
    assert.deepEqual(met.combinations.find((c) => c.path === "core"), {
      level: "a", path: "core", minValidRuns: 2, countsTowardFinal: true,
      validRuns: 2, met: true, runs: ["eval-a-g1-20261128-r1", "eval-a-g3-20261128-r1"],
      pending: ["eval-a-g2-20261128-r1(分数8)"],
    });
  } finally { f.cleanup(); }
});

test("iteration：create 校验与 draft 替换、合法全链路、accept 推进 stableCommit、reject 不推进", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_w1"]) });
  try {
    setupV4(f);
    // create 校验
    assert.equal(rc(["iteration", "create"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "create", "--record", "no-such.json"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "bad-kind.json", { id: "it-1", hypothesis: "h", impact: "x" })], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "no-id.json", { kind: "deterministic", hypothesis: "h", impact: "x" })], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "no-hyp.json", { id: "it-1", kind: "deterministic", impact: "x" })], envSession(f, "sess_main")).code, 2);
    // 第一回合从 unknown 起步（工作区还没有 stableCommit）
    const c1 = json(rc(["iteration", "create", "--record", writeRecord(f, "it1.json", goodRecord("it-1"))], envSession(f, "sess_main")));
    assert.equal(c1.state, "draft");
    assert.equal(c1.baseStableCommit, "unknown");
    // draft 可整份替换（补缺失字段），终态后同 id 拒绝
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "it1.json", goodRecord("it-1", { extraKey: "保留" }))], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations[0].extraKey, "保留");
    // 全链路：approve → implementation-start → register-worker → evaluation-start → accept
    assert.equal(rc(["iteration", "approve", "it-1"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations[0].state, "approved");
    assert.equal(rc(["iteration", "implementation-start", "it-1"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "implementation-start", "it-1", "--worker-type", "worker"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations[0].workerType, "worker");
    assert.equal(rc(["iteration", "register-worker", "it-1", "--worker-session", "nope"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "register-worker", "it-1", "--worker-session", "sess_w1"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations[0].state, "implementing");
    assert.equal(rc(["iteration", "evaluation-start", "it-1"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "evaluation-start", "it-1", "--candidate-commit", "abc123"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration", "evaluation-start", "it-1", "--candidate-commit", SHA1], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations[0].state, "evaluating");
    assert.equal(registryOf(f).iterations[0].candidateCommit, SHA1);
    // accept：推进工作区和本回合的 stableCommit
    const acc = json(rc(["iteration", "accept", "it-1"], envSession(f, "sess_main")));
    assert.equal(acc.result, "accepted");
    assert.equal(acc.stableCommit, SHA1);
    assert.equal(acc.previousStableCommit, "unknown");
    const closed = registryOf(f).iterations[0];
    assert.equal(closed.state, "closed");
    assert.equal(closed.result, "accepted");
    assert.equal(closed.stableCommit, SHA1);
    assert.equal(registryOf(f).stableCommit, SHA1);
    // closed 不重开
    assert.equal(rc(["iteration", "cancel", "it-1", "--reason", "x"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "approve", "it-1"], envSession(f, "sess_main")).code, 1);
    // 同 id 再建被拒
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "it1.json", goodRecord("it-1"))], envSession(f, "sess_main")).code, 1);
    // 第二回合：base 是上一回合推进后的 stableCommit；reject 不改 stableCommit
    const c2 = json(rc(["iteration", "create", "--record", writeRecord(f, "it2.json", goodRecord("it-2", { kind: "behavior" }))], envSession(f, "sess_main")));
    assert.equal(c2.baseStableCommit, SHA1);
    assert.equal(rc(["iteration", "approve", "it-2"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "implementation-start", "it-2", "--worker-type", "worker"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "register-worker", "it-2", "--worker-session", "sess_w1"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "evaluation-start", "it-2", "--candidate-commit", SHA2], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "reject", "it-2"], envSession(f, "sess_main")).code, 2);
    const rej = json(rc(["iteration", "reject", "it-2", "--reason", "分数没有上涨"], envSession(f, "sess_main")));
    assert.equal(rej.result, "rejected");
    assert.equal(rej.stableCommit, SHA1);
    assert.equal(registryOf(f).iterations[1].decision.reason, "分数没有上涨");
    assert.equal(registryOf(f).stableCommit, SHA1);
    assert.equal(registryOf(f).iterations[1].stableCommit, undefined);
    // 第三回合：draft 直接取消
    assert.equal(rc(["iteration", "create", "--record", writeRecord(f, "it3.json", goodRecord("it-3"))], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "cancel", "it-3"], envSession(f, "sess_main")).code, 2);
    const can = json(rc(["iteration", "cancel", "it-3", "--reason", "不再修这条"], envSession(f, "sess_main")));
    assert.equal(can.result, "cancelled");
    assert.equal(registryOf(f).stableCommit, SHA1);
    // status：列表和单条
    const list = json(rc(["iteration", "status"], envSession(f, "sess_main")));
    assert.deepEqual(list.iterations.map((it) => [it.id, it.state, it.result]), [
      ["it-1", "closed", "accepted"], ["it-2", "closed", "rejected"], ["it-3", "closed", "cancelled"],
    ]);
    assert.equal(list.stableCommit, SHA1);
    const one = json(rc(["iteration", "status", "it-2"], envSession(f, "sess_main")));
    assert.equal(one.decision.reason, "分数没有上涨");
    assert.equal(rc(["iteration", "status", "no-such"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "frobnicate"], envSession(f, "sess_main")).code, 2);
    assert.equal(rc(["iteration"], envSession(f, "sess_main")).code, 2);
  } finally { f.cleanup(); }
});

test("iteration：非法转移全部被拒；revise 回 draft 保留交付物；worker 还在跑时 revise / cancel 被拦", () => {
  const f = makeWorkspace({
    sessions: { ...quietSessions(["sess_w1"]), sess_busy: { outcome: null, updated: Date.now() - MIN } },
    tools: [["t1", "sess_busy", "running", Date.now() - MIN]],
  });
  try {
    setupV4(f);
    writeRecord(f, "rec.json", goodRecord("it-x"));
    // approve 前置条件：evidence / scope / verificationPlan / costEstimate
    writeRecord(f, "thin.json", { id: "it-thin", kind: "deterministic", hypothesis: "h", impact: "x" });
    assert.equal(rc(["iteration", "create", "--record", "thin.json"], envSession(f, "sess_main")).code, 0);
    const thin = rc(["iteration", "approve", "it-thin"], envSession(f, "sess_main"));
    assert.equal(thin.code, 1);
    assert.match(failText(thin), /缺 evidence、scope、verificationPlan、costEstimate/);
    // 逐个非法转移
    assert.equal(rc(["iteration", "implementation-start", "it-thin", "--worker-type", "worker"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "approve", "no-such"], envSession(f, "sess_main")).code, 1);
    // 正常走一回合到 implementing
    assert.equal(rc(["iteration", "create", "--record", "rec.json"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "approve", "it-x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "approve", "it-x"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "register-worker", "it-x", "--worker-session", "sess_w1"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "evaluation-start", "it-x", "--candidate-commit", SHA1], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "implementation-start", "it-x", "--worker-type", "worker"], envSession(f, "sess_main")).code, 0);
    // implementing 且没登记 worker：evaluation-start 被拦
    assert.match(failText(rc(["iteration", "evaluation-start", "it-x", "--candidate-commit", SHA1], envSession(f, "sess_main"))), /还没有登记实际 worker 会话/);
    assert.equal(rc(["iteration", "accept", "it-x"], envSession(f, "sess_main")).code, 1);
    assert.equal(rc(["iteration", "reject", "it-x", "--reason", "x"], envSession(f, "sess_main")).code, 1);
    // implementing → revise → draft：这一回合还没登记过 worker（前面 register 被拒），字段原样保留
    assert.equal(rc(["iteration", "revise", "it-x"], envSession(f, "sess_main")).code, 0);
    const revised = registryOf(f).iterations.find((it) => it.id === "it-x");
    assert.equal(revised.state, "draft");
    assert.equal(revised.workerType, "worker");
    assert.equal(revised.workerSessionId, null);
    // revise 后重新批准走一遍，这次把 worker 换成还在跑的会话，revise 被拦
    assert.equal(rc(["iteration", "approve", "it-x"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "implementation-start", "it-x", "--worker-type", "worker"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "register-worker", "it-x", "--worker-session", "sess_busy"], envSession(f, "sess_main")).code, 0);
    const busyRevise = rc(["iteration", "revise", "it-x"], envSession(f, "sess_main"));
    assert.equal(busyRevise.code, 1);
    assert.match(failText(busyRevise), /worker 会话还在跑/);
    // 还在跑的 worker 也拦住取消；换成已停止的 worker 后可取消
    const busyCancel = rc(["iteration", "cancel", "it-x", "--reason", "x"], envSession(f, "sess_main"));
    assert.equal(busyCancel.code, 1);
    assert.match(failText(busyCancel), /worker 会话还在跑/);
    assert.equal(rc(["iteration", "register-worker", "it-x", "--worker-session", "sess_w1"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "cancel", "it-x", "--reason", "先停一停"], envSession(f, "sess_main")).code, 0);
    assert.equal(registryOf(f).iterations.find((it) => it.id === "it-x").result, "cancelled");
  } finally { f.cleanup(); }
});

test("锁与并发：活跃锁不删直接报忙；声明的 revision 过期被拒；真并发的两个写不互相覆盖", async () => {
  const f = makeWorkspace();
  try {
    setupV4(f);
    // 60 秒内的活跃锁：不删，写命令报忙
    mkdirSync(`${registryPath(f)}.lock`);
    const busy = rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "x"], envSession(f, "sess_main"));
    assert.equal(busy.code, 1);
    assert.match(failText(busy), /正被另一个 skill-optimize 进程写入/);
    assert.match(failText(busy), /稍等再试/);
    assert.equal(existsSync(`${registryPath(f)}.lock`), true, "活跃锁不能被别人的命令删掉");
    rmSync(`${registryPath(f)}.lock`, { recursive: true, force: true });
    const runAsync = (args) => new Promise((done) => {
      const p = spawn(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, ...envSession(f, "sess_main") } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("close", (code) => done({ status: code, stdout: out }));
    });
    // 第一个写命令声明当前 revision，成功；第二个拿着同一个 revision 再来，因过期被拒（顺序核对，进程内直调）
    const at = JSON.parse(readFileSync(registryPath(f), "utf8")).revision;
    const first = rc(["goal", "set", "targetScore", "9.5", "--user-ruling", "并发一", "--expected-revision", String(at)], envSession(f, "sess_main"));
    assert.equal(first.code, 0, failText(first));
    const second = rc(["goal", "set", "targetScore", "9.6", "--user-ruling", "并发二", "--expected-revision", String(at)], envSession(f, "sess_main"));
    assert.equal(second.code, 1);
    assert.match(failText(second), /revision 已经过期：记录里是 2，命令声明的是 1/);
    assert.equal(registryOf(f).goal.targetScore, 9.5);
    assert.equal(registryOf(f).revision, at + 1);
    // 真并发：两个写命令同时启动。撞上活跃锁的一方按提示重试（锁冲突是瞬时的）；最终两次写入都不丢
    const at2 = registryOf(f).revision;
    const pair = [
      ["goal", "set", "benchmarkModel", "m-a", "--user-ruling", "x"],
      ["goal", "set", "scoringModel", "m-b", "--user-ruling", "x"],
    ];
    const outcomes = [];
    for (const args of pair) {
      // 先同时发出去
      outcomes.push(runAsync(args));
    }
    // 撞锁失败的一方重试到成功（上限 6 次，正常一次就过）
    const settled = [];
    for (const [i, pending] of outcomes.entries()) {
      let r = await pending;
      for (let retry = 0; r.status !== 0 && retry < 6; retry++) {
        assert.match(r.stdout, /正被另一个 skill-optimize 进程写入/, `只有锁冲突可以重试：${r.stdout}`);
        r = await runAsync(pair[i]);
      }
      assert.equal(r.status, 0, r.stdout);
      settled.push(r);
    }
    const final = registryOf(f);
    assert.equal(final.goal.benchmarkModel, "m-a");
    assert.equal(final.goal.scoringModel, "m-b");
    assert.equal(final.revision, at2 + 2);
  } finally { f.cleanup(); }
});

test("取消/拒绝要求相关评测已结束：字段按 iterationId 关联，没结束的评测拦住 cancel / reject / accept", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    worktrees: { "eval-a-l1-20261128-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    writeRecord(f, "rec.json", goodRecord("it-c"));
    assert.equal(rc(["iteration", "create", "--record", "rec.json"], envSession(f, "sess_main")).code, 0);
    // 手工造一条关联到回合、还没结束的评测（评测与回合的正式绑定 add --iteration 由下一阶段接入）
    const reg = registryOf(f);
    reg.fields.push({
      name: "eval-a-l1-20261128-r1", batch: "b1", level: "a", variant: "core", cell: "a:core",
      sessionId: "sess_s1", sessionIds: ["sess_s1"], iterationId: "it-c",
      status: "dispatched", excluded: false, historical: false, actualPath: "unknown", capSet: "unknown",
      notes: [],
    });
    reg.contentHash = hashOf(reg);
    writeFileSync(registryPath(f), JSON.stringify(reg, null, 2));
    const blockedCancel = rc(["iteration", "cancel", "it-c", "--reason", "x"], envSession(f, "sess_main"));
    assert.equal(blockedCancel.code, 1);
    assert.match(failText(blockedCancel), /还有正在运行的相关评测.*eval-a-l1-20261128-r1\(dispatched\)/s);
    // 关联评测被排除后不再拦：排除的评测不算在跑
    assert.equal(rc(["exclude", "eval-a-l1-20261128-r1", "--note", "测试排除"], envSession(f, "sess_main")).code, 0);
    const cancelled = json(rc(["iteration", "cancel", "it-c", "--reason", "排除后取消"], envSession(f, "sess_main")));
    assert.equal(cancelled.result, "cancelled");
    // reject 的同类检查：回合到 evaluating，关联评测还没结束，reject 被拦
    writeRecord(f, "rec2.json", goodRecord("it-d", { kind: "behavior" }));
    assert.equal(rc(["iteration", "create", "--record", "rec2.json"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "approve", "it-d"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "implementation-start", "it-d", "--worker-type", "worker"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "register-worker", "it-d", "--worker-session", "sess_s1"], envSession(f, "sess_main")).code, 0);
    assert.equal(rc(["iteration", "evaluation-start", "it-d", "--candidate-commit", SHA1], envSession(f, "sess_main")).code, 0);
    const reg2 = registryOf(f);
    reg2.fields[0].excluded = false;
    reg2.fields[0].excludedAt = null;
    reg2.fields[0].iterationId = "it-d";
    reg2.contentHash = hashOf(reg2);
    writeFileSync(registryPath(f), JSON.stringify(reg2, null, 2));
    const blockedReject = rc(["iteration", "reject", "it-d", "--reason", "x"], envSession(f, "sess_main"));
    assert.equal(blockedReject.code, 1);
    assert.match(failText(blockedReject), /还有没结束的相关评测/);
  } finally { f.cleanup(); }
});

test("协调写者收紧：add / set / exclude / dispatch / close / config 写命令也要协调者；身份不明退出 2；--coordinator-session 可临时覆盖", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    worktrees: { "eval-a-tw1-20261126-r1": { skill: "bare" }, "eval-a-tw2-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-tw2-20261126-r1");
    // 协调者之外的会话：写命令全部被拒（goal / iteration / baseline 之外，评测状态命令同样收紧）
    for (const args of [
      ["set", "eval-a-tw2-20261126-r1", "--note", "旧会话改"],
      ["exclude", "eval-a-tw2-20261126-r1", "--note", "旧会话排除"],
      ["dispatch", "eval-a-tw2-20261126-r1"],
      ["close", "eval-a-tw2-20261126-r1", "--quiet-sec", "5"],
      ["config", "--parallel-cap", "9"],
      ["add", "eval-a-tw1-20261126-r1", "--level", "a", "--type", "bare", "--batch", "b1", "--host-model", "m"],
    ]) {
      const r = rc(args, envSession(f, "sess_old"));
      assert.equal(r.code, 1, `${args[0]} 应该被协调者校验拦下：${failText(r)}`);
      assert.match(failText(r), /协调写者是 sess_main（写者编号 1）.*来自 sess_old/s);
    }
    assert.equal(registryOf(f).fields.length, 1, "被拒的命令不写记录");
    // 没有会话身份：退出 2
    const anonymous = rc(["set", "eval-a-tw2-20261126-r1", "--note", "x"], envAnon(f));
    assert.equal(anonymous.code, 2);
    assert.match(failText(anonymous), /会话身份不明/);
    // --coordinator-session 临时覆盖：旧会话借协调者身份执行成功
    assert.equal(rc(["set", "eval-a-tw2-20261126-r1", "--note", "借协调者身份"], envSession(f, "sess_old")).code, 1);
    const overridden = rc(["set", "eval-a-tw2-20261126-r1", "--note", "借协调者身份", "--coordinator-session", "sess_main"], envSession(f, "sess_old"));
    assert.equal(overridden.code, 0, failText(overridden));
    // 协调者本人照常写
    assert.equal(rc(["config", "--parallel-cap", "4"], envOf(f)).code, 0);
  } finally { f.cleanup(); }
});

test("监控服务边界：terminate / reconcile / watch 认身份不认协调者；只改目标评测的停止状态和事件，不动目标/回合/基准", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    worktrees: { "eval-a-sv1-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    writeRecord(f, "rec.json", goodRecord("it-sv"));
    runItems(f, [
      ["iteration", "create", "--record", "rec.json"],
      ["iteration", "approve", "it-sv"],
      ["iteration", "implementation-start", "it-sv", "--worker-type", "worker"],
      ["iteration", "register-worker", "it-sv", "--worker-session", "sess_s1"],
      ["iteration", "evaluation-start", "it-sv", "--candidate-commit", SHA1],
    ], envOf(f));
    addFieldCached(f, "eval-a-sv1-20261126-r1");
    dispatchField(f, "eval-a-sv1-20261126-r1");
    const before = registryOf(f);
    // 监控会话不是协调写者： terminate / reconcile 照常执行（身份用 EVAL_SESSION）
    const t = json(rc(["terminate", "eval-a-sv1-20261126-r1", "--reason", "超线自动终止"], envSession(f, "sess_monitor")));
    assert.equal(t.state, "stopping");
    assert.equal(t.actorSession, "sess_monitor");
    const after = registryOf(f);
    assert.deepEqual(after.goal, before.goal, "监控服务不改目标");
    assert.deepEqual(after.iterations, before.iterations, "监控服务不改回合");
    assert.deepEqual(after.categorizedBaselines, before.categorizedBaselines, "监控服务不改基准");
    assert.deepEqual(after.coordinator, before.coordinator, "监控服务不改协调写者");
    const field = after.fields.find((x) => x.name === "eval-a-sv1-20261126-r1");
    assert.equal(field.stop.state, "stopping");
    assert.deepEqual(before.fields.find((x) => x.name === "eval-a-sv1-20261126-r1").baselineSnapshot, field.baselineSnapshot, "基准快照不动");
    // 监控会话仍然做不了协调者才能做的事：写评测属性、改基准、改回合都被拒
    assert.equal(rc(["set", "eval-a-sv1-20261126-r1", "--note", "监控越权"], envSession(f, "sess_monitor")).code, 1);
    assert.equal(rc(["baseline", "init", "b", "--path", "core", "--values", "1,100,1000", "--user-ruling", "越权"], envSession(f, "sess_monitor")).code, 1);
    assert.equal(rc(["iteration", "approve", "it-sv"], envSession(f, "sess_monitor")).code, 1);
    // reconcile 同样只认身份：静默核对后保持 stopping
    const r = json(rc(["reconcile", "eval-a-sv1-20261126-r1"], envSession(f, "sess_monitor")));
    assert.equal(r.newActivity, false);
    assert.equal(r.state, "stopping");
    assert.equal(recordOf(f, "eval-a-sv1-20261126-r1").stop.lastReconcile.by, "sess_monitor");
    // 监控登记也是服务字段：watch 起停一轮后自己摘掉（前段登记 + 单轮检查交出 stopping 后摘除）
    const wRound = rc(["watch", "eval-a-sv1-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envSession(f, "sess_monitor"));
    assert.equal(wRound.code, 0, JSON.stringify(wRound.error));
    assert.equal(wRound.outs.length, 1);
    assert.equal(wRound.outs[0].reason, "stopping");
    assert.equal(recordOf(f, "eval-a-sv1-20261126-r1").monitor, null);
  } finally { f.cleanup(); }
});

test("一个评测最多一个监控任务：别人的登记拒绝、同会话可重挂、24 小时外的登记视为残留可接管、退出后登记清除", async () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    worktrees: { "eval-a-mo1-20261126-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-mo1-20261126-r1");
    setStatus(f, "eval-a-mo1-20261126-r1", "dispatched");
    // sess_a 挂一个长跑监控（持有者保真为常驻真进程）；等它的登记写进记录再继续（确定性等待）
    const w = startWatch(f, ["eval-a-mo1-20261126-r1", "--interval-min", "1", "--max-hours", "1", "--actor-session", "sess_a"]);
    try {
      const deadline = Date.now() + 2_000;
      while (recordOf(f, "eval-a-mo1-20261126-r1").monitor?.sessionId !== "sess_a" && Date.now() < deadline) await sleep(20);
      assert.equal(recordOf(f, "eval-a-mo1-20261126-r1").monitor?.sessionId, "sess_a", "持有者的监控登记应在启动后落进记录");
      // 别的会话再挂：被拒（一个评测同时只有一个监控任务），记录不动（前段校验直接拒绝）
      const revisionBefore = registryOf(f).revision;
      const refused = rc(["watch", "eval-a-mo1-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envSession(f, "sess_b"));
      assert.equal(refused.code, 1);
      assert.match(failText(refused), /已有监控任务（sess_a/);
      assert.match(failText(refused), /一个评测同时只有一个监控任务/);
      assert.equal(registryOf(f).revision, revisionBefore, "被拒不写记录");
      // 同会话（sess_a）重挂：允许（前段重挂后单轮检查等满上限退出）
      const same = rcWatchTimeout(["watch", "eval-a-mo1-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envSession(f, "sess_a"));
      assert.equal(same.code, 0, JSON.stringify(same.error));
      assert.equal(same.outs.length, 1);
      assert.equal(same.outs[0].reason, "watch-timeout");
    } finally { w.kill(); }
    // 模拟 sess_a 被强杀后留下的残留登记（登记时间改到 25 小时前）：别的会话可以直接接管
    handEdit(f, (reg) => {
      reg.fields.find((x) => x.name === "eval-a-mo1-20261126-r1").monitor = { sessionId: "sess_a", startedAt: new Date(Date.now() - 25 * HOUR).toISOString() };
    });
    assert.equal(rc(["init", "--resign"], envOf(f)).code, 0);
    const takeover = rcWatchTimeout(["watch", "eval-a-mo1-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envSession(f, "sess_b"));
    assert.equal(takeover.code, 0, JSON.stringify(takeover.error));
    assert.equal(takeover.outs.length, 1);
    assert.equal(takeover.outs[0].reason, "watch-timeout");
    // 退出时登记被清除：之后任何会话都能挂
    assert.equal(recordOf(f, "eval-a-mo1-20261126-r1").monitor, null);
    // 再挂一次（sess_c）：登记落在 sess_c，下一轮退出时同样自己摘掉
    const fresh = rcWatchTimeout(["watch", "eval-a-mo1-20261126-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envSession(f, "sess_c"));
    assert.equal(fresh.code, 0, JSON.stringify(fresh.error));
    assert.equal(recordOf(f, "eval-a-mo1-20261126-r1").monitor, null);
  } finally { f.cleanup(); }
});

// ---------- 事件处置（event handle） ----------

test("event handle：协调者处置超基准事件；不存在/已处理/非协调者拒绝；status 的 unhandledEvents 随之消失", () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_over"]),
    usage: [request("r1", "sess_over", T0, T0 + HOUR / 2, 1000, 101, 0)],
    worktrees: { "eval-a-eh1-20261128-r1": { skill: "sv9" } },
  });
  try {
    setupV4(f);
    initBaselines(f, "a");
    addFieldCached(f, "eval-a-eh1-20261128-r1", { session: "sess_over" });
    dispatchField(f, "eval-a-eh1-20261128-r1");
    // 进程内两轮：第一轮记下超线事件后继续（超基准不退出）；第二轮等满上限退出（watch-timeout）
    const firstRound = rc(["watch", "eval-a-eh1-20261128-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envOf(f));
    assert.equal(firstRound.code, 0, JSON.stringify(firstRound.error));
    assert.deepEqual(firstRound.outs, [], "超基准的一轮不退出、不交行");
    const wRound = rcWatchTimeout(["watch", "eval-a-eh1-20261128-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envOf(f));
    assert.equal(wRound.code, 0, JSON.stringify(wRound.error));
    assert.equal(wRound.outs.length, 1);
    const w = wRound.outs[0];
    assert.equal(w.reason, "watch-timeout");
    assert.deepEqual(recordOf(f, "eval-a-eh1-20261128-r1").events.map((e) => e.id), ["over-baseline:outputTokens"]);
    assert.equal(statusOf(f).summary.unhandledEvents.length, 1);
    // 用法与权限：缺 --note 退出 2；非协调者退出 1；评测或事件不存在退出 1
    assert.equal(rc(["event", "handle", "eval-a-eh1-20261128-r1", "over-baseline:outputTokens"], envOf(f)).code, 2);
    const notCoordinator = rc(["event", "handle", "eval-a-eh1-20261128-r1", "over-baseline:outputTokens", "--note", "x"], envSession(f, "sess_other"));
    assert.equal(notCoordinator.code, 1);
    assert.match(failText(notCoordinator), /协调写者是 sess_main/);
    const missingField = rc(["event", "handle", "eval-a-nope-20261128-r1", "over-baseline:outputTokens", "--note", "x"], envOf(f));
    assert.equal(missingField.code, 1);
    assert.match(failText(missingField), /评测没有记录/);
    const missingEvent = rc(["event", "handle", "eval-a-eh1-20261128-r1", "over-baseline:inputTokens", "--note", "x"], envOf(f));
    assert.equal(missingEvent.code, 1);
    assert.match(failText(missingEvent), /事件不存在/);
    // 正常处置：handled=true + handledAt/handledBy/note，unhandledEvents 清空
    const handled = json(rc(["event", "handle", "eval-a-eh1-20261128-r1", "over-baseline:outputTokens", "--note", "已派 mid-glm 分析输出构成：重试循环导致，在本回合内修复"], envOf(f)));
    assert.equal(handled.handled, true);
    assert.equal(handled.handledBy, "sess_main");
    assert.equal(handled.note, "已派 mid-glm 分析输出构成：重试循环导致，在本回合内修复");
    assert.equal(typeof handled.handledAt, "string");
    const event = recordOf(f, "eval-a-eh1-20261128-r1").events[0];
    assert.equal(event.handled, true);
    assert.equal(event.handledAt, handled.handledAt);
    assert.equal(event.handledBy, "sess_main");
    assert.equal(event.note, handled.note);
    assert.deepEqual(statusOf(f).summary.unhandledEvents, []);
    // 已处理的事件再处置：拒绝
    const again = rc(["event", "handle", "eval-a-eh1-20261128-r1", "over-baseline:outputTokens", "--note", "再处理"], envOf(f));
    assert.equal(again.code, 1);
    assert.match(failText(again), /已经处理过/);
  } finally { f.cleanup(); }
});


// ---------- batch：一个进程顺序执行多条子命令 ----------

test("batch：全部成功退出 0；单条失败不中断批次，失败之后的条目仍执行；末尾汇总失败命令与错误提示，退出 1", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-bt1-20261126-r1": { skill: "bare" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-bt1-20261126-r1", { type: "bare", brief: null });
    // 全部成功：每条一行简要，退出 0，没有失败汇总（进程内直调，stdout 行收在 text）
    const allOk = rc(["batch", "--input", JSON.stringify([
      ["set", "eval-a-bt1-20261126-r1", "--note", "第一条"],
      ["set", "eval-a-bt1-20261126-r1", "--note", "第二条"],
    ])], envOf(f));
    assert.equal(allOk.code, 0, allOk.text);
    assert.match(allOk.text, /\[1\/2\] 完成: set eval-a-bt1-20261126-r1 --note 第一条/);
    assert.match(allOk.text, /\[2\/2\] 完成: set eval-a-bt1-20261126-r1 --note 第二条/);
    assert.match(allOk.text, /batch 结束：共 2 条，成功 2 条，失败 0 条/);
    assert.doesNotMatch(allOk.text, /失败汇总/);
    assert.equal(recordOf(f, "eval-a-bt1-20261126-r1").notes.at(-1).note, "第二条");
    // 中间一条失败：不中断批次，第三条的效果写进记录；汇总给出失败命令和该条自己的错误提示；
    // 退出 1。这条保真为真进程：batch 的行由 writeSync 直写 fd，进程内拦不到真写出的字节
    const mixed = run(["batch", "--input", JSON.stringify([
      ["set", "eval-a-bt1-20261126-r1", "--note", "失败前写入"],
      ["set", "no-such-run", "--note", "必然失败"],
      ["set", "eval-a-bt1-20261126-r1", "--note", "失败后写入"],
    ])], envOf(f));
    assert.equal(mixed.status, 1);
    assert.match(mixed.stdout, /\[1\/3\] 完成: set eval-a-bt1-20261126-r1 --note 失败前写入/);
    assert.match(mixed.stdout, /\[3\/3\] 完成: set eval-a-bt1-20261126-r1 --note 失败后写入/);
    assert.match(mixed.stdout, /batch 结束：共 3 条，成功 2 条，失败 1 条/);
    assert.match(mixed.stdout, /失败汇总/);
    assert.match(mixed.stdout, /\[2\] set no-such-run --note 必然失败 —— 评测没有记录：no-such-run/);
    const notes = recordOf(f, "eval-a-bt1-20261126-r1").notes.map((n) => n.note);
    assert.ok(notes.includes("失败前写入"));
    assert.ok(notes.includes("失败后写入"), "失败条目之后的条目仍被执行并写进记录");
  } finally { f.cleanup(); }
});

test("batch：每条失败独立进汇总（含用法错误的两条）；入口错误（缺 --input、空数组、非法 JSON、未知名、嵌套 batch、watch、帮助参数）退出 2 且不执行任何条目", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-bt2-20261126-r1": { skill: "bare" } } });
  try {
    setupV4(f);
    addFieldCached(f, "eval-a-bt2-20261126-r1", { type: "bare", brief: null });
    // 两条失败（评测不存在、状态名不认识）各自独立出现在汇总里
    const twoBad = rc(["batch", "--input", JSON.stringify([
      ["set", "no-such-a", "--note", "x"],
      ["set", "eval-a-bt2-20261126-r1", "--status", "toString"],
      ["set", "no-such-b", "--note", "y"],
    ])], envOf(f));
    assert.equal(twoBad.code, 1);
    assert.match(twoBad.text, /失败 3 条/);
    assert.match(twoBad.text, /\[1\] set no-such-a --note x —— 评测没有记录：no-such-a/);
    assert.match(twoBad.text, /\[2\] set eval-a-bt2-20261126-r1 --status toString —— 不认识的状态：toString/);
    assert.match(twoBad.text, /\[3\] set no-such-b --note y —— 评测没有记录：no-such-b/);
    // 入口错误按用法错误退出 2，此时还没有执行任何条目
    assert.equal(rc(["batch"], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", "[]"], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", "{broken"], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", '{"a":1}'], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", JSON.stringify([["set", "eval-a-bt2-20261126-r1"], ["frobnicate"]])], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", JSON.stringify([["set", "eval-a-bt2-20261126-r1", 42]])], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", JSON.stringify([["batch", "--input", "[]"]])], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", JSON.stringify([["watch", "eval-a-bt2-20261126-r1"]])], envOf(f)).code, 2);
    assert.equal(rc(["batch", "--input", JSON.stringify([["set", "eval-a-bt2-20261126-r1", "--help"]])], envOf(f)).code, 2);
    // 入口校验在执行之前：上面那批被拒的条目没有一条落进记录
    assert.equal(recordOf(f, "eval-a-bt2-20261126-r1").notes.length, 0);
  } finally { f.cleanup(); }
});


// ---------- PreToolUse guard（scripts/pretooluse-guard.mjs） ----------

const runGuard = (hook, env = {}) => runMjsScript(GUARD, [], {
  env: { ...process.env, ...env },
  input: typeof hook === "string" ? hook : JSON.stringify(hook),
});
/** 保真真进程：stdin 读取（readFileSync(0)）与退出码契约由真进程各锚一条（拒绝、放行） */
const runGuardReal = (hook, env = {}) => spawnSync(process.execPath, [GUARD], {
  encoding: "utf8",
  timeout: 15_000,
  input: typeof hook === "string" ? hook : JSON.stringify(hook),
  env: { ...process.env, ...env },
});
/** guard 拦截：退出 0，stdout 是 ZCode hook 的 deny JSON */
const guardDenied = (r, expectInReason) => {
  assert.equal(r.status, 0, `guard 应以退出 0 报告拦截：${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(out.hookSpecificOutput.permissionDecisionReason.length > 10, "reason 要给出恢复动作");
  if (expectInReason) assert.match(out.hookSpecificOutput.permissionDecisionReason, expectInReason);
  return out.hookSpecificOutput.permissionDecisionReason;
};
/** guard 放行：退出 0 且无输出 */
const guardAllowed = (r) => {
  assert.equal(r.status, 0, `guard 退出码 ${r.status}：${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "", `guard 放行时不输出：${r.stdout}`);
};
const agentHook = (prompt, subagentType, sessionId = "sess_main") => ({
  session_id: sessionId, tool_name: "Agent",
  tool_input: subagentType === undefined ? { prompt } : { prompt, subagent_type: subagentType },
});
const markOf = (id, role) => `skill-optimize-guard: ${JSON.stringify({ iteration: id, role })}`;

/** guard 测试用的目标环境：goal 登记 mid-glm / worker / bench-m，回合 it-ap(approved) it-im(implementing) it-ev(evaluating) */
function makeGuardWorkspace({ sessions = {}, worktrees = {} } = {}) {
  const f = makeWorkspace({ sessions, worktrees });
  setupV4(f);
  runItems(f, [["analysisSubagent", "mid-glm"], ["implementationSubagent", "worker"], ["benchmarkModel", "bench-m"]]
    .map(([field, value]) => ["goal", "set", field, value, "--user-ruling", "x"]), envSession(f, "sess_main"));
  writeRecord(f, "it-ap.json", goodRecord("it-ap", { scope: "scripts/" }));
  writeRecord(f, "it-im.json", goodRecord("it-im", { scope: ["SKILL.md", "references/"] }));
  runItems(f, [
    ["iteration", "create", "--record", "it-ap.json"],
    ["iteration", "approve", "it-ap"],
    ["iteration", "create", "--record", "it-im.json"],
    ["iteration", "approve", "it-im"],
    ["iteration", "implementation-start", "it-im", "--worker-type", "worker"],
  ], envSession(f, "sess_main"));
  return f;
}

test("PreToolUse guard：只拦协调者；Agent 缺标记/角色类型不符/回合状态不符都 deny；匹配时放行", () => {
  const f = makeGuardWorkspace({ sessions: quietSessions(["sess_s1"]) });
  const env = { EVAL_WORKSPACE: f.ws };
  try {
    ensureIteration(f, "it-ev", f.skillCommit);
    // 前提不满足一律放行
    guardAllowed(runGuard("这不是 JSON", env));
    guardAllowed(runGuard({ session_id: "sess_main", tool_name: "Bash", tool_input: { command: "ls" } }, env));
    const noWsEnv = { ...process.env };
    delete noWsEnv.EVAL_WORKSPACE;
    guardAllowed(runGuard(agentHook("随便", "worker"), noWsEnv));
    // 非协调者（worker 会话等）完全不受检查：无标记的 Agent 也放行
    guardAllowed(runGuard(agentHook("任务书没有标记", "mid-glm", "sess_worker"), env));
    // Agent：缺标记 deny（这条保真为真进程：stdin 读取 + 退出码契约的锚）
    guardDenied(runGuardReal(agentHook("任务书首行没有机器可读标记", "worker"), env), /skill-optimize-guard/);
    guardDenied(runGuard(agentHook(`${markOf("it-im", "implementation")}\n第二行才是内容`, "not-the-mark"), { EVAL_WORKSPACE: f.ws }), undefined);
    // Agent：role=implementation 用了分析类型 mid-glm（mid 被当 worker 的历史故障）→ deny
    guardDenied(runGuard(agentHook(`${markOf("it-im", "implementation")}\n任务`, "mid-glm"), env), /goal\.implementationSubagent/);
    // Agent：role=analysis 用了 worker 类型 → deny
    guardDenied(runGuard(agentHook(`${markOf("it-ap", "analysis")}\n任务`, "worker"), env), /goal\.analysisSubagent/);
    // Agent：回合不存在 / 标记 JSON 坏 / role 不认识 → deny
    guardDenied(runGuard(agentHook(`${markOf("no-such", "analysis")}\n任务`, "mid-glm"), env), /回合不存在/);
    guardDenied(runGuard(agentHook("skill-optimize-guard: {broken\n任务", "mid-glm"), env), /标记/);
    guardDenied(runGuard(agentHook(`skill-optimize-guard: {"iteration":"it-ap","role":"boss"}\n任务`, "mid-glm"), env), /role/);
    // Agent：回合状态不符（implementation 只能 approved/implementing；cost 也可以 evaluating）→ deny
    guardDenied(runGuard(agentHook(`${markOf("it-ev", "implementation")}\n任务`, "worker"), env), /evaluating/);
    guardDenied(runGuard(agentHook(`${markOf("it-ev", "analysis")}\n任务`, "mid-glm"), env), /approved\/implementing/);
    // 匹配时放行：implementation=worker、analysis/counter/cost=mid-glm，回合状态对应（放行这条保真为真进程）
    guardAllowed(runGuardReal(agentHook(`${markOf("it-im", "implementation")}\n任务书正文`, "worker"), env));
    guardAllowed(runGuard(agentHook(`${markOf("it-ap", "analysis")}\n任务书正文`, "mid-glm"), env));
    guardAllowed(runGuard(agentHook(`${markOf("it-ap", "counter")}\n任务书正文`, "mid-glm"), env));
    guardAllowed(runGuard(agentHook(`${markOf("it-ev", "cost")}\n任务书正文`, "mid-glm"), env));
  } finally { f.cleanup(); }
});

test("PreToolUse guard：Write/Edit 拦协调者直改受保护路径（活跃 scope、非活跃 scope、本技能自身文件）；worker 与无关路径放行", () => {
  const f = makeGuardWorkspace({ sessions: quietSessions(["sess_s1"]) });
  const env = { EVAL_WORKSPACE: f.ws };
  const writeHook = (file_path, sessionId = "sess_main") => ({ session_id: sessionId, tool_name: "Write", tool_input: { file_path } });
  try {
    ensureIteration(f, "it-ev", f.skillCommit);
    // 协调者写活跃回合 scope 内的文件：deny（必须派 worker 实施）
    guardDenied(runGuard(writeHook(join(SKILL_DIR, "scripts", "skill-optimize.mjs")), env), /it-ap.*scope/);
    guardDenied(runGuard(writeHook(join(SKILL_DIR, "references", "lifecycle.md")), env), /it-im/);
    // 协调者写本技能自身文件但不在活跃 scope（templates/ 不在任何回合 scope 内）：deny（提示加进 scope 或派 worker）
    guardDenied(runGuard(writeHook(join(SKILL_DIR, "templates", "field-prompt-core.md")), env), /不在当前活跃回合/);
    // worker 会话不是协调者：完全放行
    guardAllowed(runGuard(writeHook(join(SKILL_DIR, "scripts", "skill-optimize.mjs"), "sess_worker"), env));
    // 无关路径（评测工作区里的分析文档等）：放行
    guardAllowed(runGuard(writeHook(join(f.ws, "analysis", "notes.md")), env));
    // 没有活跃回合时，本技能自身文件也拦：提示先建回合（goal 已设，只是没有任何回合）
    const g = makeWorkspace();
    const envG = { EVAL_WORKSPACE: g.ws };
    try {
      setupV4(g);
      runItems(g, [["analysisSubagent", "mid-glm"], ["implementationSubagent", "worker"]]
        .map(([field, value]) => ["goal", "set", field, value, "--user-ruling", "x"]), envSession(g, "sess_main"));
      guardDenied(runGuard(writeHook(join(SKILL_DIR, "SKILL.md")), envG), /没有处于 approved\/implementing 的回合/);
      guardDenied(runGuard(writeHook(join(SKILL_DIR, "scripts", "skill-optimize.mjs")), envG), /没有处于 approved\/implementing 的回合/);
    } finally { g.cleanup(); }
  } finally { f.cleanup(); }
});

test("PreToolUse guard：CreateSession 只查带 skill-optimize-eval 标记的调用（预登记 + 根模型）；普通会话放行；坏 JSON 放行", () => {
  const f = makeGuardWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-cs1-20261128-r1": { skill: "sv9" } } });
  const env = { EVAL_WORKSPACE: f.ws };
  const csHook = (tool_input, sessionId = "sess_main") => ({ session_id: sessionId, tool_name: "CreateSession", tool_input });
  try {
    ensureIteration(f, "it-ev", f.skillCommit);
    addFieldCached(f, "eval-a-cs1-20261128-r1", { iteration: "it-ev" });
    // 不带标记的普通会话：放行（即使没有评测、模型任意）
    guardAllowed(runGuard(csHook({ project: "/tmp/whatever", model: "any-m" }), env));
    guardAllowed(runGuard(csHook({ project: join(f.ws, "not-an-eval"), description: "普通调试会话" }), env));
    // 带标记但评测未登记：deny
    guardDenied(runGuard(csHook({ project: join(f.ws, "eval-b-none-20261128-r1"), model: "bench-m", "skill-optimize-eval": true }), env), /预登记/);
    // 描述文本里带标记也触发检查：未登记 → deny
    guardDenied(runGuard(csHook({ project: join(f.ws, "eval-b-none-20261128-r1"), description: "skill-optimize-eval 跑题评测" }), env), /预登记/);
    // 已登记但根模型不是 goal.benchmarkModel：deny
    guardDenied(runGuard(csHook({ project: join(f.ws, "eval-a-cs1-20261128-r1"), model: "other-m", "skill-optimize-eval": true }), env), /goal\.benchmarkModel/);
    guardDenied(runGuard(csHook({ project: join(f.ws, "eval-a-cs1-20261128-r1"), "skill-optimize-eval": true }), env), /goal\.benchmarkModel/);
    // 已登记 + 根模型一致：放行
    guardAllowed(runGuard(csHook({ project: join(f.ws, "eval-a-cs1-20261128-r1"), model: "bench-m", "skill-optimize-eval": true }), env));
  } finally { f.cleanup(); }
});

// ---------- Git 提交前检查（scripts/check-skill-optimize-guard.mjs） ----------

/** 独立的临时 git 仓库（保真真进程的检查以它为 cwd 读真 staged 列表；其余检查注入暂存清单，不需要真仓） */
function makeCheckRepo() {
  const repo = mkdtempSync(join(tmpdir(), "sol-check-repo-"));
  cpSync(templates().checkRepo, repo, { recursive: true });
  return repo;
}

const runCheck = (repo, env) => spawnSync(process.execPath, [CHECK], {
  encoding: "utf8", timeout: 15_000, cwd: repo,
  env: env === undefined ? { ...process.env } : env,
});
/** 进程内执行检查：spawn 选项接管 check 脚本内部的 git diff --cached，暂存清单由测试直接喂入
 *  （staged 就是 git diff --cached --name-only 会输出的那组相对路径）。 */
const runCheckStaged = (repo, env, staged) => runMjsScript(CHECK, [], {
  cwd: repo,
  env: env === undefined ? { ...process.env } : env,
  spawn: (cmd, args, opts = {}) => {
    const a = args ?? [];
    if (cmd === "git" && a[0] === "diff" && a[1] === "--cached") {
      return { status: 0, stdout: `${staged.join("\n")}\n`, stderr: "", error: undefined };
    }
    return spawnSync(cmd, a, { encoding: "utf8", cwd: repo, ...opts });
  },
});

test("Git 提交前检查：无环境/无关提交直接通过；staged 命中保护范围时缺回合、缺 worker、缺交付物、scope 外文件都拒绝；齐全通过", () => {
  const f = makeWorkspace();
  const repoSelf = join(tmpdir(), `sol-check-self-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const repoOther = join(tmpdir(), `sol-check-other-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const repoPkg = makeCheckRepo();
  mkdirSync(repoSelf, { recursive: true });
  mkdirSync(repoOther, { recursive: true });
  try {
    setupV4(f);
    assert.equal(rc(["goal", "set", "implementationSubagent", "worker", "--user-ruling", "x"], envSession(f, "sess_main")).code, 0);
    const envWs = { ...process.env, EVAL_WORKSPACE: f.ws };
    const envNoWs = { ...process.env };
    delete envNoWs.EVAL_WORKSPACE;
    // 1. 无 EVAL_WORKSPACE：即使 staged 命中本技能文件也直接通过（暂存清单注入）
    const noWs = runCheckStaged(repoSelf, envNoWs, ["skills/self/dev-workflow/skill-optimize-loop/SKILL.md"]);
    assert.equal(noWs.status, 0, noWs.stdout + noWs.stderr);
    assert.match(noWs.stdout, /EVAL_WORKSPACE/);
    // 2. 有环境、有目标、staged 命中本技能文件，但没有活跃回合：拒绝
    const noIteration = runCheckStaged(repoSelf, envWs, ["skills/self/dev-workflow/skill-optimize-loop/SKILL.md"]);
    assert.equal(noIteration.status, 1);
    assert.match(noIteration.stderr, /没有处于 approved\/implementing 的优化回合/);
    assert.match(noIteration.stderr, /iteration create/);
    // 3. staged 全部无关文件：不启用，通过
    const unrelated = runCheckStaged(repoOther, envWs, ["docs/x.md"]);
    assert.equal(unrelated.status, 0, unrelated.stdout + unrelated.stderr);
    assert.match(unrelated.stdout, /与优化回合和本技能无关/);
    // 4. 活跃回合 + staged 命中 scope：缺 workerSessionId / 缺 delivery 拒绝，齐全后通过。
    //    真暂存场景只保留一次 git add：missing（拒）与 complete（过）两条真进程读同一份真 staged
    mkdirSync(join(repoPkg, "pkg"), { recursive: true });
    writeFileSync(join(repoPkg, "pkg", "impl.js"), "x\n");
    git(repoPkg, "add", "pkg/impl.js");
    writeRecord(f, "it-gw.json", goodRecord("it-gw", { scope: [join(repoPkg, "pkg/")] }));
    rc(["iteration", "create", "--record", "it-gw.json"], envSession(f, "sess_main"));
    rc(["iteration", "approve", "it-gw"], envSession(f, "sess_main"));
    rc(["iteration", "implementation-start", "it-gw", "--worker-type", "worker"], envSession(f, "sess_main"));
    const missing = runCheck(repoPkg, envWs);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /it-gw 没有登记实际 worker 会话/);
    assert.match(missing.stderr, /it-gw 没有登记 worker 交付物/);
    assert.match(missing.stderr, /register-delivery/);
    rc(["iteration", "register-worker", "it-gw", "--worker-session", "sess_w1"], envSession(f, "sess_main"));
    const stillMissing = runCheckStaged(repoPkg, envWs, ["pkg/impl.js"]);
    assert.equal(stillMissing.status, 1);
    assert.match(stillMissing.stderr, /没有登记 worker 交付物/);
    assert.doesNotMatch(stillMissing.stderr, /workerSessionId/);
    writeRecord(f, "delivery-gw.json", { patch: "pkg.patch", contentHash: "a".repeat(64), tests: "node --test" });
    rc(["iteration", "register-delivery", "it-gw", "--delivery", "delivery-gw.json"], envSession(f, "sess_main"));
    const complete = runCheck(repoPkg, envWs);
    assert.equal(complete.status, 0, complete.stdout + complete.stderr);
    assert.match(complete.stdout, /it-gw/);
    // 5. staged 文件命中本技能目录但不在活跃回合 scope：拒绝并点名文件
    const uncovered = runCheckStaged(repoPkg, envWs, ["pkg/impl.js", "skills/self/dev-workflow/skill-optimize-loop/scripts/extra.mjs"]);
    assert.equal(uncovered.status, 1);
    assert.match(uncovered.stderr, /不能对应任何 approved\/implementing 回合的 scope/);
    assert.match(uncovered.stderr, /skill-optimize-loop\/scripts\/extra\.mjs/);
  } finally {
    for (const repo of [repoSelf, repoOther, repoPkg]) rmSync(repo, { recursive: true, force: true });
    f.cleanup();
  }
});


// ---------- 历史故障重放（合成 fixture，不读真实历史会话） ----------
// 每个场景对应一类真实发生过的问题：先在最早可检查的位置复现旧错误形态，再断言新流程拒绝/保持未确认/明确报警。

test("历史故障重放：mid 当 worker、主会话直改受保护文件、单次证据直接实施、错误耗时口径、监控空窗、终止误报、基准中途变化", async () => {
  const T0 = Date.now() - 10 * HOUR;
  const f = makeWorkspace({
    sessions: quietSessions(["sess_wall", "sess_over", "sess_rp3"]),
    // 两段请求中间空等 1.5 小时（阻塞等后台任务的形态）：净耗时扣掉空隙，墙钟照走
    usage: [
      request("rp-a", "sess_wall", T0, T0 + HOUR / 2, 1000, 60, 0),
      request("rp-b", "sess_wall", T0 + 2 * HOUR, T0 + 2.3 * HOUR, 1000, 60, 0),
      request("rp-over", "sess_over", T0, T0 + HOUR / 2, 1000, 101, 0),
    ],
    worktrees: {
      "eval-a-rp1-20261128-r1": { skill: "sv9" },
      "eval-a-rp2-20261128-r1": { skill: "sv9" },
      "eval-a-rp3-20261128-r1": { skill: "sv9" },
      "eval-a-rp4-20261128-r1": { skill: "sv9" },
    },
  });
  const guardEnv = { EVAL_WORKSPACE: f.ws };
  const repo = mkdtempSync(join(tmpdir(), "sol-check-replay-"));
  try {
    setupV4(f, { cap: 10 });
    initBaselines(f, "a");
    runItems(f, [["analysisSubagent", "mid-glm"], ["implementationSubagent", "worker"]]
      .map(([field, value]) => ["goal", "set", field, value, "--user-ruling", "x"]), envSession(f, "sess_main"));
    // 场景一：错误耗时 / 净耗时漏等待——终止指标必须用墙钟
    assert.equal(rc(["goal", "set", "costPolicy", '{"netHours":{"purpose":"analysis"},"wallHours":{"purpose":"terminate"}}', "--user-ruling", "终止指标只有墙钟"], envSession(f, "sess_main")).code, 0);
    addFieldCached(f, "eval-a-rp1-20261128-r1", { session: "sess_wall" });
    dispatchField(f, "eval-a-rp1-20261128-r1");
    const rp1 = rowOf(statusOf(f), "eval-a-rp1-20261128-r1");
    // 一次评测的耗时里墙钟和净耗时同时存在：净耗时 0.8 小时（空等被扣），墙钟 2.3 小时（空等照算）
    assert.ok(rp1.cost.wallHours > 0 && rp1.cost.netHours > 0 && rp1.cost.wallHours > rp1.cost.netHours);
    assert.equal(rp1.cost.wallHours, 2.3);
    assert.equal(rp1.cost.netHours, 0.8);
    assert.deepEqual(rp1.budget.limitMetrics, ["wallHours"], "costPolicy 终止用 wallHours");
    assert.equal(rp1.budget.level, "over-120");
    assert.deepEqual(rp1.budget.over120, ["wallHours"]);
    // 场景二：监控退出空窗——超基准不退出（第一轮记下事件后继续），事件落记录，等满上限才退
    addFieldCached(f, "eval-a-rp2-20261128-r1", { session: "sess_over" });
    dispatchField(f, "eval-a-rp2-20261128-r1");
    const overRound = rc(["watch", "eval-a-rp2-20261128-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envOf(f));
    assert.equal(overRound.code, 0, JSON.stringify(overRound.error));
    assert.deepEqual(overRound.outs, [], "超基准的一轮不退出、不交行");
    const wRound = rcWatchTimeout(["watch", "eval-a-rp2-20261128-r1", "--interval-min", "0.01", "--max-hours", "0.0002"], envOf(f));
    assert.equal(wRound.code, 0, JSON.stringify(wRound.error));
    assert.equal(wRound.outs.length, 1);
    const w = wRound.outs[0];
    assert.equal(w.reason, "watch-timeout", "超基准不退出监控");
    assert.equal(w.budget.level, "over-baseline");
    assert.deepEqual(recordOf(f, "eval-a-rp2-20261128-r1").events.map((e) => e.id), ["over-baseline:outputTokens"]);
    // 场景三：单次证据直接实施——approve 在既有校验处拒绝
    writeRecord(f, "thin.json", { id: "it-thin", kind: "deterministic", hypothesis: "顺手改一下", impact: "a:core" });
    rc(["iteration", "create", "--record", "thin.json"], envSession(f, "sess_main"));
    const thin = rc(["iteration", "approve", "it-thin"], envSession(f, "sess_main"));
    assert.equal(thin.code, 1);
    assert.match(failText(thin), /缺 evidence、scope、verificationPlan、costEstimate/);
    // 场景四：终止误报——无证据保持 stopping；归档不等于 aborted；迟到活动回摆并递增 stopAttempt
    addFieldCached(f, "eval-a-rp3-20261128-r1", { session: "sess_rp3" });
    setStatus(f, "eval-a-rp3-20261128-r1", "dispatched");
    const t = json(rc(["terminate", "eval-a-rp3-20261128-r1", "--reason", "误报重放：以为会话已停"], envOf(f)));
    assert.equal(t.state, "stopping");
    const quiet = json(rc(["reconcile", "eval-a-rp3-20261128-r1"], envOf(f)));
    assert.equal(quiet.state, "stopping", "静默不作为停止证据");
    assert.equal(quiet.stopAttempt, 1);
    rc(["set", "eval-a-rp3-20261128-r1", "--status", "archived", "--note", "误报后停用"], envOf(f));
    assert.equal(recordOf(f, "eval-a-rp3-20261128-r1").stop.state, "stopping", "归档不是停止证据");
    assert.equal(rowOf(statusOf(f), "eval-a-rp3-20261128-r1").verdict, "stopping");
    const stoppingMs = Date.parse(recordOf(f, "eval-a-rp3-20261128-r1").stop.startedAt);
    addRequests(f.dbPath, [request("rp3-late", "sess_rp3", stoppingMs + 60_000, stoppingMs + 90_000, 10, 10, 0)]);
    const late = json(rc(["reconcile", "eval-a-rp3-20261128-r1"], envOf(f)));
    assert.equal(late.state, "stopping", "迟到活动回摆");
    assert.equal(late.newActivity, true);
    assert.equal(late.stopAttempt, 2, "迟到活动递增 stopAttempt");
    assert.equal(late.terminationId, t.terminationId);
    // 场景五：基准中途变化——已 dispatch 的评测仍用自己的旧快照
    addFieldCached(f, "eval-a-rp4-20261128-r1", { session: "sess_over" });
    dispatchField(f, "eval-a-rp4-20261128-r1");
    handEdit(f, (reg) => {
      reg.categorizedBaselines["a:full"] = { ...reg.categorizedBaselines["a:full"], version: 2, values: { wallHours: 0.1, outputTokens: 10, inputTokens: 100 } };
    });
    rc(["init", "--resign"], envOf(f));
    const rp4 = rowOf(statusOf(f), "eval-a-rp4-20261128-r1");
    assert.equal(rp4.budget.baselineVersion, 1, "在跑评测不跟全局基准变动");
    assert.equal(rp4.budget.wallHours.baseline, 1);
    assert.equal(rp4.budget.outputTokens.baseline, 100);
    // 场景六：mid 被当 worker——guard 在派发处 deny
    writeRecord(f, "it-rp.json", goodRecord("it-rp", { scope: ["SKILL.md"] }));
    rc(["iteration", "create", "--record", "it-rp.json"], envSession(f, "sess_main"));
    rc(["iteration", "approve", "it-rp"], envSession(f, "sess_main"));
    rc(["iteration", "implementation-start", "it-rp", "--worker-type", "worker"], envSession(f, "sess_main"));
    guardDenied(runGuard(agentHook(`${markOf("it-rp", "implementation")}\n直接改吧`, "mid-glm"), guardEnv), /goal\.implementationSubagent/);
    // worker 类型 + 带标记：放行
    guardAllowed(runGuard(agentHook(`${markOf("it-rp", "implementation")}\n直接改吧`, "worker"), guardEnv));
    // 场景七：主会话直改受保护文件——guard deny；Git guard 缺 worker/交付物拒绝（staged 命中回合 scope，暂存清单注入）
    guardDenied(runGuard({ session_id: "sess_main", tool_name: "Write", tool_input: { file_path: join(SKILL_DIR, "SKILL.md") } }, guardEnv), /it-rp/);
    const envWs = { ...process.env, EVAL_WORKSPACE: f.ws };
    const gitGuard = runCheckStaged(repo, envWs, ["SKILL.md"]);
    assert.equal(gitGuard.status, 1);
    assert.match(gitGuard.stderr, /it-rp 没有登记实际 worker 会话/);
    assert.match(gitGuard.stderr, /it-rp 没有登记 worker 交付物/);
    rc(["iteration", "register-worker", "it-rp", "--worker-session", "sess_w1"], envSession(f, "sess_main"));
    writeRecord(f, "delivery-rp.json", { patch: "rp.patch", contentHash: "b".repeat(64), tests: "node --test" });
    rc(["iteration", "register-delivery", "it-rp", "--delivery", "delivery-rp.json"], envSession(f, "sess_main"));
    const gitGuardOk = runCheckStaged(repo, envWs, ["SKILL.md"]);
    assert.equal(gitGuardOk.status, 0, gitGuardOk.stdout + gitGuardOk.stderr);
    assert.match(gitGuardOk.stdout, /it-rp/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    f.cleanup();
  }
});
