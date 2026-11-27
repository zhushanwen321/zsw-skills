import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SOL = new URL("../../skills/self/dev-workflow/skill-optimize-loop/scripts/sol.mjs", import.meta.url).pathname;

function run(args, env = {}) {
  return spawnSync(process.execPath, [SOL, ...args], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env } });
}

function makeFixtureDb(path, rows) {
  const db = new DatabaseSync(path);
  db.exec(`create table session (id text primary key, parent_id text, title text, task_type text, last_outcome text, time_created integer, time_updated integer);
    create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text, sequence integer);
    create table tool_usage (id text primary key, session_id text, status text, started_at integer);
    create table session_input (id text primary key, session_id text, status text, delivery text);
    create table dwf_run (id text primary key, parent_session_id text, cwd text, status text);`);
  for (const r of rows.sessions ?? []) db.prepare("insert into session values (?,?,?,?,?,?,?)").run(...r);
  for (const r of rows.messages ?? []) db.prepare("insert into message values (?,?,?,?,?,?)").run(...r);
  for (const r of rows.tools ?? []) db.prepare("insert into tool_usage values (?,?,?,?)").run(...r);
  for (const r of rows.inputs ?? []) db.prepare("insert into session_input values (?,?,?,?)").run(...r);
  for (const r of rows.runs ?? []) db.prepare("insert into dwf_run values (?,?,?,?,?)").run(...r);
  db.close();
}

const GIT = ["-c", "user.email=t@t", "-c", "user.name=t"];

/** 临时工作区：会话库 + 被测技能夹具（git 仓，SKILL.md version 9.9.9）+ 场 worktree（git 仓，eval-session.json）+ rubric git 仓 */
function makeWorkspace({ sessions = {}, messages = [], tools = [], inputs = [], runs = [], worktrees = {}, rubricDirty = false } = {}) {
  const ws = mkdtempSync(join(tmpdir(), "sol2-test-"));
  const dbPath = join(ws, "db.sqlite");
  const now = Date.now();
  const sessionRows = Object.entries(sessions).map(([id, s], i) => [
    id, s.parent ?? null, s.title ?? `t-${id}`, "interactive", s.outcome ?? null,
    now - 3_600_000, s.updated ?? now - 600_000,
  ]);
  makeFixtureDb(dbPath, { sessions: sessionRows, messages, tools, inputs, runs });
  mkdirSync(join(ws, "scripts"), { recursive: true });
  const skill = join(ws, "fake-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: fake\ndescription: x\nversion: 9.9.9\n---\nbody\n");
  spawnSync("git", ["-C", skill, "init", "-q"]);
  spawnSync("git", ["-C", skill, "add", "-A"]);
  spawnSync("git", ["-C", skill, ...GIT, "commit", "-q", "-m", "init"]);
  for (const [name, cfg] of Object.entries(worktrees)) {
    const dir = join(ws, name);
    mkdirSync(join(dir, ".run"), { recursive: true });
    if (cfg.terminalFile) writeFileSync(join(dir, ".run", cfg.terminalFile), JSON.stringify({ terminal: cfg.terminalState ?? "delivered", pass: cfg.terminalState !== "blocked-needs-user" }));
    writeFileSync(join(dir, ".gitignore"), ".run/\n");
    writeFileSync(join(dir, "eval-session.json"), JSON.stringify({ eval: name, level: name.match(/^eval-([abc])-/)?.[1] ?? "a", skill: cfg.skill ?? "sv1" }));
    spawnSync("git", ["-C", dir, "init", "-q"]);
    spawnSync("git", ["-C", dir, "add", "-A"]);
    spawnSync("git", ["-C", dir, ...GIT, "commit", "-q", "-m", "init"]);
    if (cfg.stray) writeFileSync(join(dir, cfg.stray), "x");
  }
  const rubric = join(ws, "rubric");
  mkdirSync(join(rubric, "scores", "experiments"), { recursive: true });
  spawnSync("git", ["-C", rubric, "init", "-q"]);
  writeFileSync(join(rubric, "scores", "experiments", ".keep"), "");
  spawnSync("git", ["-C", rubric, "add", "-A"]);
  spawnSync("git", ["-C", rubric, ...GIT, "commit", "-q", "-m", "init"]);
  if (rubricDirty) writeFileSync(join(rubric, "scores", "eval-someone-else.json"), "{}");
  return { ws, dbPath, skill, rubric, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

const envOf = (f) => ({ SOL_WORKSPACE: f.ws, SOL_DB: f.dbPath });

function addField(f, name, { variant = "full", level, batch = "b1", session = "sess_s1", card = "测 full 全链：机器目标 10/10" } = {}) {
  const args = ["add", name, "--level", level ?? name.match(/^eval-([abc])-/)?.[1] ?? "a", "--variant", variant, "--batch", batch, "--host-model", "test-model"];
  if (session) args.push("--session", session);
  if (card) args.push("--card", card);
  args.push("--skill-path", f.skill);
  const r = run(args, envOf(f));
  assert.equal(r.status, 0, `${name} add 失败：${r.stdout}`);
  return r;
}

const quietSessions = (ids) => Object.fromEntries(ids.map((id) => [id, { outcome: "completed", updated: Date.now() - 600_000 }]));

test("init/config：幂等 init、损坏修复、配置读写", () => {
  const f = makeWorkspace();
  try {
    assert.equal(run(["init"], envOf(f)).status, 0);
    assert.match(run(["init"], envOf(f)).stdout, /未改动/);
    const cfg = run(["config", "--scorer-model", "scorer-x", "--parallel-cap", "2", "--last-seen-rubric-commit", "abc1234"], envOf(f));
    assert.equal(JSON.parse(cfg.stdout).applied.scorerModel, "scorer-x");
    assert.equal(JSON.parse(run(["config"], envOf(f)).stdout).parallelCap, "2");
    const reg = join(f.ws, "scripts", "field-registry.json");
    writeFileSync(reg, "{broken");
    const broken = run(["status"], envOf(f));
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /登记文件损坏/);
    const repaired = run(["init", "--repair"], envOf(f));
    assert.equal(repaired.status, 0);
    assert.equal(run(["status"], envOf(f)).status, 0);
  } finally { f.cleanup(); }
});

test("add：全量校验 + 版本/提交号现场固定；bare 版本 none", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" }, "eval-a-g2-20261126-r1": { skill: "bare" } } });
  try {
    run(["init"], envOf(f));
    assert.equal(run(["add"], envOf(f)).status, 2);
    assert.equal(run(["add", "../evil", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).status, 2);
    assert.equal(run(["add", "eval-b-g3-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).status, 2);
    assert.equal(run(["add", "eval-a-g4-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m"], envOf(f)).status, 2);
    assert.equal(run(["add", "eval-a-g5-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m", "--card", "abcd"], envOf(f)).status, 1);
    assert.equal(run(["add", "eval-a-g2-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m", "--card", "abcd"], envOf(f)).status, 1);
    const full = JSON.parse(addField(f, "eval-a-g1-20261126-r1", { session: null }).stdout);
    assert.equal(full.skillVersion, "9.9.9");
    assert.match(full.skillCommit, /^[0-9a-f]{40}$/);
    const bare = JSON.parse(addField(f, "eval-a-g2-20261126-r1", { variant: "bare", card: null }).stdout);
    assert.equal(bare.skillVersion, "none");
    assert.equal(run(["add", "eval-a-g1-20261126-r1", "--level", "a", "--variant", "full", "--batch", "b1", "--host-model", "m", "--card", "abcd"], envOf(f)).status, 1);
  } finally { f.cleanup(); }
});

test("set：幂等同状态、scored 必带批次、原型链状态拒绝、旗标可改", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" } } });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-g1-20261126-r1");
    assert.equal(run(["set", "eval-a-g1-20261126-r1", "--status", "toString"], envOf(f)).status, 2);
    for (const st of ["dispatched", "running"]) assert.equal(run(["set", "eval-a-g1-20261126-r1", "--status", st], envOf(f)).status, 0);
    const again = run(["set", "eval-a-g1-20261126-r1", "--status", "running"], envOf(f));
    assert.equal(again.status, 0);
    assert.match(again.stdout, /idempotent/);
    const withFlag = run(["set", "eval-a-g1-20261126-r1", "--status", "running", "--needs-user", "有遗留"], envOf(f));
    assert.equal(withFlag.status, 0);
    assert.equal(JSON.parse(withFlag.stdout).needsUser, "有遗留");
    run(["set", "eval-a-g1-20261126-r1", "--status", "terminal"], envOf(f));
    assert.equal(run(["set", "eval-a-g1-20261126-r1", "--status", "scored"], envOf(f)).status, 2);
    const scoredOk = run(["set", "eval-a-g1-20261126-r1", "--status", "scored", "--batch", "b1", "--note", "9.9"], envOf(f));
    assert.equal(scoredOk.status, 0);
    assert.equal(JSON.parse(scoredOk.stdout).scoredBatch, "b1");
    const clear = run(["set", "eval-a-g1-20261126-r1", "--needs-user", ""], envOf(f));
    assert.equal(clear.status, 0);
    assert.equal(JSON.parse(clear.stdout).needsUser, null);
  } finally { f.cleanup(); }
});

test("set --session 追加 sessionIds；show/exclude 生效且 status 折叠", () => {
  const f = makeWorkspace({ sessions: quietSessions(["sess_s1", "sess_s2"]), worktrees: { "eval-a-g1-20261126-r1": { skill: "sv9" } } });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-g1-20261126-r1");
    run(["set", "eval-a-g1-20261126-r1", "--status", "dispatched"], envOf(f));
    const re = run(["set", "eval-a-g1-20261126-r1", "--session", "sess_s2"], envOf(f));
    assert.equal(re.status, 0);
    assert.deepEqual(JSON.parse(re.stdout).sessionIds, ["sess_s1", "sess_s2"]);
    const shown = JSON.parse(run(["show", "eval-a-g1-20261126-r1"], envOf(f)).stdout);
    assert.equal(shown.sessionId, "sess_s2");
    assert.equal(run(["exclude", "eval-a-g1-20261126-r1", "--note", "用户指示排除"], envOf(f)).status, 0);
    const st = JSON.parse(run(["status", "--json"], envOf(f)).stdout);
    assert.equal(st.fields[0].verdict, "closed");
    assert.equal(st.summary.normal, true);
  } finally { f.cleanup(); }
});

test("status 折叠与硬指标：blocked、bare、interrupted、scored-active、子会话在途、陈旧 running 行", () => {
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_ok", "sess_bare", "sess_scq", "sess_sca", "sess_par"]),
      sess_int: { outcome: "interrupted", updated: Date.now() - 600_000 },
      sess_busy_child: { parent: "sess_par", outcome: null, updated: Date.now() - 600_000 },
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
    run(["init"], envOf(f));
    addField(f, "eval-a-ok-20261126-r1", { session: "sess_ok" });
    addField(f, "eval-a-blk-20261126-r1", { session: "sess_ok", card: "测 blocked 识别" });
    addField(f, "eval-a-bare-20261126-r1", { variant: "bare", session: "sess_bare", card: null });
    addField(f, "eval-a-int-20261126-r1", { session: "sess_int", card: "测 interrupted" });
    addField(f, "eval-a-scq-20261126-r1", { session: "sess_scq", card: "测 scored 折叠" });
    addField(f, "eval-a-sca-20261126-r1", { session: "sess_sca", card: "测 scored-active" });
    addField(f, "eval-a-par-20261126-r1", { session: "sess_par", card: "测子会话在途" });
    // scq/sca 推进到 scored（测登记折叠），par 推进到 running（测子会话在途）
    for (const [n, finalArgs] of [
      ["eval-a-scq-20261126-r1", ["--status", "scored", "--batch", "b1", "--note", "x"]],
      ["eval-a-sca-20261126-r1", ["--status", "scored", "--batch", "b1", "--note", "x"]],
    ]) {
      for (const st2 of ["dispatched", "running", "terminal"]) run(["set", n, "--status", st2], envOf(f));
      run(["set", n, ...finalArgs], envOf(f));
    }
    run(["set", "eval-a-par-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-par-20261126-r1", "--status", "running"], envOf(f));
    const st = JSON.parse(run(["status", "--json"], envOf(f)).stdout);
    const by = Object.fromEntries(st.fields.map((x) => [x.field, x]));
    assert.equal(by["eval-a-ok-20261126-r1"].verdict, "finished");
    assert.equal(by["eval-a-blk-20261126-r1"].verdict, "blocked");
    assert.match(by["eval-a-blk-20261126-r1"].needsUser, /blocked-needs-user/);
    assert.equal(by["eval-a-bare-20261126-r1"].verdict, "finished-bare");
    assert.equal(by["eval-a-int-20261126-r1"].verdict, "finished-outcome-interrupted");
    assert.equal(by["eval-a-scq-20261126-r1"].verdict, "closed");
    assert.equal(by["eval-a-sca-20261126-r1"].verdict, "scored-active");
    assert.equal(by["eval-a-par-20261126-r1"].verdict, "running");
    assert.equal(st.summary.normal, false);
  } finally { f.cleanup(); }
});

test("dispatch：门禁+写入一体；批次规则、缺会话、上限", () => {
  const f = makeWorkspace({
    sessions: { ...quietSessions(["sess_s2", "sess_s3"]), },
    worktrees: {
      "eval-a-d1-20261126-r1": { skill: "sv9" }, "eval-a-d2-20261126-r1": { skill: "sv9" }, "eval-a-d3-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-d1-20261126-r1", { batch: "old" });
    run(["set", "eval-a-d1-20261126-r1", "--status", "dispatched"], envOf(f));
    addField(f, "eval-a-d2-20261126-r1", { batch: "new", session: "sess_absent" });
    const prevOpen = run(["dispatch", "eval-a-d2-20261126-r1"], envOf(f));
    assert.equal(prevOpen.status, 1);
    assert.match(prevOpen.stdout, /上一批次 old 未评完/);
    run(["set", "eval-a-d1-20261126-r1", "--status", "archived", "--note", "x"], envOf(f));
    const gone = run(["dispatch", "eval-a-d2-20261126-r1"], envOf(f));
    assert.equal(gone.status, 1);
    assert.match(gone.stdout, /会话在会话库不存在/);
    run(["set", "eval-a-d2-20261126-r1", "--session", "sess_s2"], envOf(f));
    assert.equal(run(["dispatch", "eval-a-d2-20261126-r1"], envOf(f)).status, 0);
    run(["config", "--parallel-cap", "1"], envOf(f));
    addField(f, "eval-a-d3-20261126-r1", { batch: "new", session: "sess_s3" });
    const cap = run(["dispatch", "eval-a-d3-20261126-r1"], envOf(f));
    assert.equal(cap.status, 1);
    assert.match(cap.stdout, /并行上限/);
    assert.equal(run(["verify-dispatch", "--batch", "new"], envOf(f)).status, 1);
    assert.equal(run(["set", "eval-a-d2-20261126-r1", "--status", "running"], envOf(f)).status, 0);
  } finally { f.cleanup(); }
});

test("dispatch：上一批次含 excluded 场（未评完）不拦新批——excluded 折叠为已关闭", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2"]),
    worktrees: {
      "eval-a-e1-20261126-r1": { skill: "sv9" }, "eval-a-e2-20261126-r1": { skill: "sv9" }, "eval-a-e3-20261126-r1": { skill: "sv9" },
    },
  });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-e1-20261126-r1", { batch: "old" });
    addField(f, "eval-a-e2-20261126-r1", { batch: "old", session: "sess_s2" });
    for (const n of ["eval-a-e1-20261126-r1", "eval-a-e2-20261126-r1"]) {
      for (const st of ["dispatched", "running", "terminal"]) run(["set", n, "--status", st], envOf(f));
    }
    run(["set", "eval-a-e2-20261126-r1", "--status", "scored", "--batch", "old", "--note", "x"], envOf(f));
    run(["exclude", "eval-a-e1-20261126-r1", "--note", "用户指示排除"], envOf(f));
    // e1 状态仍是 terminal（未评完），修复前会以「上一批次 old 未评完」拦住 new 批
    addField(f, "eval-a-e3-20261126-r1", { batch: "new" });
    const d = run(["dispatch", "eval-a-e3-20261126-r1"], envOf(f));
    assert.equal(d.status, 0, `excluded 场不应拦新批：${d.stdout}`);
    const vd = run(["verify-dispatch", "--batch", "new"], envOf(f));
    const vdOut = JSON.parse(vd.stdout);
    assert.ok(!vdOut.blockers.some((b) => b.includes("上一批次")), `excluded 场不应产生批次未评完 blocker：${vdOut.blockers.join("；")}`);
  } finally { f.cleanup(); }
});

test("close：静默期、脏 worktree、终态文件内容、bare 通过路径、blocked 回填", () => {
  const f = makeWorkspace({
    sessions: {
      ...quietSessions(["sess_ok", "sess_bare", "sess_blocked"]),
      sess_recent: { outcome: "completed", updated: Date.now() - 10_000 },
    },
    worktrees: {
      "eval-a-c1-20261126-r1": { skill: "sv9", stray: "stray.txt" },
      "eval-a-c2-20261126-r1": { skill: "bare" },
      "eval-a-c3-20261126-r1": { skill: "sv9", terminalFile: "harvest.json", terminalState: "blocked-needs-user" },
      "eval-a-c4-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
    },
  });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-c1-20261126-r1", { session: "sess_recent" });
    run(["set", "eval-a-c1-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-c1-20261126-r1", "--status", "running"], envOf(f));
    const recent = run(["close", "eval-a-c1-20261126-r1"], envOf(f));
    assert.equal(recent.status, 1);
    assert.match(recent.stdout, /静默/);
    unlinkSync(join(f.ws, "eval-a-c1-20261126-r1", "stray.txt"));
    const noFile = run(["close", "eval-a-c1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(noFile.status, 1);
    assert.match(noFile.stdout, /finish\.json 或 \.run\/harvest\.json 任一/);
    writeFileSync(join(f.ws, "eval-a-c1-20261126-r1", ".run", "harvest.json"), JSON.stringify({ terminal: "delivered", pass: true }));
    const ok = run(["close", "eval-a-c1-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).status, "terminal");
    addField(f, "eval-a-c4-20261126-r1", { variant: "core", session: "sess_ok", card: "测 core 升链 full 交出" });
    run(["set", "eval-a-c4-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-c4-20261126-r1", "--status", "running"], envOf(f));
    const up = run(["close", "eval-a-c4-20261126-r1", "--quiet-sec", "5"], envOf(f));
    assert.equal(up.status, 0);
    const upOut = JSON.parse(up.stdout);
    assert.equal(upOut.chainUpgrade, true);
    assert.equal(upOut.terminalFile, "harvest.json");
    addField(f, "eval-a-c2-20261126-r1", { variant: "bare", session: "sess_bare", card: null });
    run(["set", "eval-a-c2-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-c2-20261126-r1", "--status", "running"], envOf(f));
    assert.equal(run(["close", "eval-a-c2-20261126-r1", "--quiet-sec", "5"], envOf(f)).status, 0);
    addField(f, "eval-a-c3-20261126-r1", { session: "sess_blocked" });
    run(["set", "eval-a-c3-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-c3-20261126-r1", "--status", "running"], envOf(f));
    assert.equal(run(["close", "eval-a-c3-20261126-r1", "--quiet-sec", "5"], envOf(f)).status, 1);
    const stAfter = JSON.parse(run(["status", "--json"], envOf(f)).stdout);
    const blk = stAfter.fields.find((x) => x.field === "eval-a-c3-20261126-r1");
    assert.equal(blk.verdict, "blocked");
    assert.match(blk.needsUser, /blocked-needs-user/);
  } finally { f.cleanup(); }
});

test("score-ready：排除/未评完/在跑评分/清单已存在/评分员模型/bare=none/合并清单", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: {
      "eval-a-m1-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m2-20261126-r1": { skill: "sv9", terminalFile: "harvest.json" },
      "eval-a-m3-20261126-r1": { skill: "bare" },
    },
  });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-m1-20261126-r1");
    addField(f, "eval-a-m2-20261126-r1", { session: "sess_s2" });
    addField(f, "eval-a-m3-20261126-r1", { variant: "bare", session: "sess_s3", card: null });
    for (const n of ["eval-a-m1-20261126-r1", "eval-a-m2-20261126-r1", "eval-a-m3-20261126-r1"]) {
      for (const st of ["dispatched", "running", "terminal"]) run(["set", n, "--status", st], envOf(f));
    }
    const noModel = run(["score-ready", "eval-a-m1-20261126-r1", "--batch", "s1"], envOf(f));
    assert.equal(noModel.status, 1);
    assert.match(noModel.stdout, /评分员模型/);
    run(["config", "--scorer-model", "scorer-x"], envOf(f));
    const mixed = run(["score-ready", "eval-a-m1-20261126-r1", "eval-a-m3-20261126-r1", "--batch", "s1"], envOf(f));
    assert.equal(mixed.status, 1);
    const dwf = new DatabaseSync(f.dbPath);
    dwf.prepare("insert into dwf_run values (?,?,?,?)").run("dwfrun-x", "sess_other", f.rubric, "running");
    dwf.close();
    const busy = run(["score-ready", "eval-a-m1-20261126-r1", "--batch", "s1"], envOf(f));
    assert.equal(busy.status, 1);
    assert.match(busy.stdout, /在跑评分 workflow/);
    const allowed = run(["score-ready", "eval-a-m1-20261126-r1", "--batch", "s1", "--allow-parallel", "同冻结点"], envOf(f));
    assert.equal(allowed.status, 0);
    writeFileSync(join(f.rubric, "scores", "experiments", "s1.json"), "{}");
    const rerun = run(["score-ready", "eval-a-m2-20261126-r1", "--batch", "s1", "--allow-parallel", "同冻结点"], envOf(f));
    assert.equal(rerun.status, 1);
    assert.match(rerun.stdout, /清单已存在/);
    const forced = run(["score-ready", "eval-a-m2-20261126-r1", "--batch", "s1", "--allow-parallel", "同冻结点", "--force"], envOf(f));
    assert.equal(forced.status, 0);
    const out = JSON.parse(forced.stdout);
    assert.match(out.steps[0], /--force/);
    assert.match(out.steps[3], /scorer-x/);
    assert.match(out.steps[3], /s1\.json/);
    const bareReady = run(["score-ready", "eval-a-m3-20261126-r1", "--batch", "s2", "--allow-parallel", "同冻结点", "--force"], envOf(f));
    assert.equal(bareReady.status, 0);
    assert.match(JSON.parse(bareReady.stdout).steps[0], /=sess_s3:a:bare:none/);
    run(["exclude", "eval-a-m3-20261126-r1", "--note", "x"], envOf(f));
    const excluded = run(["score-ready", "eval-a-m3-20261126-r1", "--batch", "s3", "--allow-parallel", "同冻结点", "--force"], envOf(f));
    assert.equal(excluded.status, 1);
    assert.match(excluded.stdout, /已被排除/);
  } finally { f.cleanup(); }
});

test("verify-delivery：会话不存在报错、只认 admitted+queue", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1"]),
    inputs: [["i1", "sess_s1", "admitted", "queue"], ["i2", "sess_s1", "cancelled", "queue"], ["i3", "sess_s1", "admitted", "steer"]],
  });
  try {
    run(["init"], envOf(f));
    assert.equal(run(["verify-delivery", "sess_absent"], envOf(f)).status, 1);
    assert.match(run(["verify-delivery", "sess_absent"], envOf(f)).stdout, /会话不存在/);
    assert.equal(run(["verify-delivery", "no-such-field"], envOf(f)).status, 2);
    const pending = run(["verify-delivery", "sess_s1"], envOf(f));
    assert.equal(pending.status, 1);
    assert.equal(JSON.parse(pending.stdout).queuePending, 1);
  } finally { f.cleanup(); }
});

test("prompt：变体分模板、版本进提示词、无残留占位符、$& 不生效", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3"]),
    worktrees: {
      "eval-a-p1-20261126-r1": { skill: "sv9" }, "eval-a-p2-20261126-r1": { skill: "sv9" }, "eval-a-p3-20261126-r1": { skill: "bare" },
    },
  });
  try {
    run(["init"], envOf(f));
    addField(f, "eval-a-p1-20261126-r1", { variant: "core", session: "sess_s1" });
    addField(f, "eval-a-p2-20261126-r1", { session: "sess_s2", card: "测 $& 与 $' 替换安全" });
    addField(f, "eval-a-p3-20261126-r1", { variant: "bare", session: "sess_s3", card: null });
    const core = run(["prompt", "eval-a-p1-20261126-r1"], envOf(f));
    assert.equal(core.status, 0);
    assert.match(core.stdout, /9\.9\.9/);
    assert.match(core.stdout, /finish 终裁/);
    assert.match(core.stdout, /升入全链/);
    assert.match(core.stdout, /D1\/D2 两处派发点/);
    assert.doesNotMatch(core.stdout, /三组攻击、定向复审/);
    const full = run(["prompt", "eval-a-p2-20261126-r1"], envOf(f));
    assert.match(full.stdout, /harvest 终裁/);
    assert.match(full.stdout, /测 \$& 与 \$' 替换安全/);
    assert.doesNotMatch(full.stdout, /\{\{/);
    const bare = run(["prompt", "eval-a-p3-20261126-r1"], envOf(f));
    assert.match(bare.stdout, /不使用任何技能/);
    assert.doesNotMatch(bare.stdout, /\{\{/);
    assert.doesNotMatch(bare.stdout, /技能流程/);
  } finally { f.cleanup(); }
});

test("接口纪律：--version、未知旗标退出 2、子命令 --help、无参数退出 2", () => {
  const f = makeWorkspace();
  try {
    assert.ok(run(["--version"], envOf(f)).stdout.trim().length >= 5);
    assert.equal(run(["-v"], envOf(f)).status, 0);
    const unknownFlag = run(["add", "eval-a-x-20261126-r1", "--cardd", "c"], envOf(f));
    assert.equal(unknownFlag.status, 2);
    assert.match(unknownFlag.stdout, /合法旗标/);
    assert.equal(run(["add", "--help"], envOf(f)).status, 0);
    assert.equal(run([], envOf(f)).status, 2);
    assert.equal(run(["frobnicate"], envOf(f)).status, 2);
  } finally { f.cleanup(); }
});

test("并发写不丢更新（8 进程并行 set 不同场）", () => {
  const f = makeWorkspace({
    sessions: quietSessions(["sess_s1", "sess_s2", "sess_s3", "sess_s4", "sess_s5", "sess_s6", "sess_s7", "sess_s8"]),
    worktrees: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`eval-a-w${i}-20261126-r1`, { skill: "sv9" }])),
  });
  try {
    run(["init"], envOf(f));
    for (let i = 1; i <= 8; i++) addField(f, `eval-a-w${i}-20261126-r1`, { session: `sess_s${i}` });
    for (let i = 1; i <= 8; i++) {
      const p = spawnSync(process.execPath, [SOL, "set", `eval-a-w${i}-20261126-r1`, "--status", "dispatched"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...envOf(f) } });
      assert.equal(p.status, 0, p.stdout);
    }
    const reg = JSON.parse(readFileSync(join(f.ws, "scripts", "field-registry.json"), "utf8"));
    assert.equal(reg.fields.filter((x) => x.status === "dispatched").length, 8);
  } finally { f.cleanup(); }
});
