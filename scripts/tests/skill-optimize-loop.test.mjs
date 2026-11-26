import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SOL = new URL("../../skills/self/dev-workflow/skill-optimize-loop/scripts/sol.mjs", import.meta.url).pathname;

function run(args, env = {}) {
  return spawnSync(process.execPath, [SOL, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
}

function makeFixtureDb(path, rows) {
  const db = new DatabaseSync(path);
  db.exec(`create table session (id text primary key, parent_id text, title text, task_type text, last_outcome text, time_created integer, time_updated integer);
    create table tool_usage (id text primary key, session_id text, status text, started_at integer);
    create table session_input (id text primary key, session_id text, status text, delivery text);
    create table dwf_run (id text primary key, parent_session_id text, status text);`);
  for (const r of rows.sessions ?? []) db.prepare("insert into session values (?,?,?,?,?,?,?)").run(...r);
  for (const r of rows.tools ?? []) db.prepare("insert into tool_usage values (?,?,?,?)").run(...r);
  for (const r of rows.inputs ?? []) db.prepare("insert into session_input values (?,?,?,?)").run(...r);
  for (const r of rows.runs ?? []) db.prepare("insert into dwf_run values (?,?,?)").run(...r);
  db.close();
}

/** 建临时工作区：登记文件 + 会话库 + 可选的场 worktree（带 .run/finish.json）与 rubric git 仓 */
function makeWorkspace({ sessions = {}, tools = [], inputs = [], runs = [], worktrees = [], withRubric = false } = {}) {
  const ws = mkdtempSync(join(tmpdir(), "sol-test-"));
  const dbPath = join(ws, "db.sqlite");
  const sessionRows = Object.entries(sessions).map(([id, s], i) => [
    id, null, s.title ?? `t-${id}`, "interactive", s.outcome ?? null,
    1000 + i, s.updated ?? 5000,
  ]);
  makeFixtureDb(dbPath, { sessions: sessionRows, tools, inputs, runs });
  mkdirSync(join(ws, "scripts"), { recursive: true });
  for (const name of worktrees) {
    mkdirSync(join(ws, name, ".run"), { recursive: true });
    writeFileSync(join(ws, name, ".run", "finish.json"), "{}");
    writeFileSync(join(ws, name, ".gitignore"), ".run/\n");
    spawnSync("git", ["-C", join(ws, name), "init", "-q"]);
    spawnSync("git", ["-C", join(ws, name), "add", "-A"]);
    spawnSync("git", ["-C", join(ws, name), "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  }
  mkdirSync(join(ws, "rubric"), { recursive: true });
  writeFileSync(join(ws, "scripts", "start-eval.sh"), "#!/bin/sh\n");
  if (withRubric) {
    const rubric = join(ws, "rubric");
    spawnSync("git", ["-C", rubric, "init", "-q"]);
    spawnSync("git", ["-C", rubric, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  }
  return { ws, dbPath, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

const envOf = (f) => ({ SOL_WORKSPACE: f.ws, SOL_DB: f.dbPath });

test("init 建登记文件且幂等", () => {
  const f = makeWorkspace();
  try {
    const r1 = run(["init"], envOf(f));
    assert.equal(r1.status, 0);
    const r2 = run(["init"], envOf(f));
    assert.equal(r2.status, 0);
    assert.match(r2.stdout, /未改动/);
  } finally { f.cleanup(); }
});

test("add 校验参数并查重；set 走状态机，跳步拒绝，archived 必须带 note", () => {
  const f = makeWorkspace();
  try {
    run(["init"], envOf(f));
    const bad = run(["add", "eval-a-x-20261126-r1", "--level", "z", "--variant", "full", "--session", "sess_a"], envOf(f));
    assert.equal(bad.status, 2);
    const ok = run(["add", "eval-a-x-20261126-r1", "--level", "a", "--variant", "full", "--session", "sess_a", "--card", "测 full 链"], envOf(f));
    assert.equal(ok.status, 0);
    const dup = run(["add", "eval-a-x-20261126-r1", "--level", "a", "--variant", "full", "--session", "sess_b"], envOf(f));
    assert.equal(dup.status, 1);
    const skip = run(["set", "eval-a-x-20261126-r1", "--status", "terminal"], envOf(f));
    assert.equal(skip.status, 1);
    assert.match(skip.stdout, /状态转移被拒绝/);
    const noNote = run(["set", "eval-a-x-20261126-r1", "--status", "archived"], envOf(f));
    assert.equal(noNote.status, 1);
    const good = run(["set", "eval-a-x-20261126-r1", "--status", "dispatched"], envOf(f));
    assert.equal(good.status, 0);
    const badSession = run(["set", "eval-a-x-20261126-r1", "--status", "running", "--session", "not-a-session"], envOf(f));
    assert.equal(badSession.status, 2);
  } finally { f.cleanup(); }
});

test("status 按硬指标裁定 running / queued-input / finished / interrupted", () => {
  const f = makeWorkspace({
    sessions: {
      sess_run: { outcome: "completed" },
      sess_queue: { outcome: "completed" },
      sess_done: { outcome: "completed" },
      sess_interrupt: { outcome: "interrupted" },
    },
    tools: [["t1", "sess_run", "running", 4000]],
    inputs: [["i1", "sess_queue", "admitted", "queue"]],
    worktrees: ["eval-a-done-20261126-r1"],
  });
  try {
    run(["init"], envOf(f));
    run(["add", "eval-a-run-20261126-r1", "--level", "a", "--variant", "full", "--session", "sess_run", "--card", "c"], envOf(f));
    run(["add", "eval-a-queue-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_queue"], envOf(f));
    run(["add", "eval-a-done-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_done"], envOf(f));
    run(["add", "eval-a-interrupt-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_interrupt"], envOf(f));
    const r = run(["status", "--json"], envOf(f));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    const verdicts = Object.fromEntries(out.fields.map((x) => [x.field, x.verdict]));
    assert.equal(verdicts["eval-a-run-20261126-r1"], "running");
    assert.equal(verdicts["eval-a-queue-20261126-r1"], "queued-input");
    assert.equal(verdicts["eval-a-done-20261126-r1"], "finished");
    assert.equal(verdicts["eval-a-interrupt-20261126-r1"], "interrupted-no-terminal");
  } finally { f.cleanup(); }
});

test("verify-dispatch：上批未收口、并行上限、缺定义卡都会拦截", () => {
  const f = makeWorkspace({
    sessions: {
      sess_s1: { outcome: "completed" }, sess_s2: { outcome: "completed" }, sess_s3: { outcome: "completed" },
      sess_s4: { outcome: "completed" },
    },
    worktrees: ["eval-a-1-20261126-r1", "eval-a-2-20261126-r1", "eval-a-3-20261126-r1"],
  });
  try {
    run(["init"], envOf(f));
    const args = (n, s) => ["add", n, "--level", "a", "--variant", "bare", "--session", s];
    run(args("eval-a-1-20261126-r1", "sess_s1"), envOf(f));
    run(args("eval-a-2-20261126-r1", "sess_s2"), envOf(f));
    run(args("eval-a-3-20261126-r1", "sess_s3"), envOf(f));
    // 三场推进到 terminal（有终态文件 + completed），未评分 → 应拦截
    for (const n of ["eval-a-1-20261126-r1", "eval-a-2-20261126-r1", "eval-a-3-20261126-r1"]) {
      run(["set", n, "--status", "dispatched"], envOf(f));
      run(["set", n, "--status", "running"], envOf(f));
      run(["set", n, "--status", "terminal"], envOf(f));
    }
    const blocked = run(["verify-dispatch"], envOf(f));
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /上批未评完/);
    // 收口到 scored、缺卡的新场在跑 → 仍拦截（缺卡 + 并行=3）
    for (const n of ["eval-a-1-20261126-r1", "eval-a-2-20261126-r1", "eval-a-3-20261126-r1"]) {
      run(["set", n, "--status", "scored", "--note", "done"], envOf(f));
    }
    run(args("eval-a-4-20261126-r1", "sess_s4"), envOf(f));
    run(["set", "eval-a-4-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-4-20261126-r1", "--status", "running"], envOf(f));
    const stillBlocked = run(["verify-dispatch"], envOf(f));
    assert.equal(stillBlocked.status, 1);
    assert.match(stillBlocked.stdout, /定义卡/);
    // 关闭缺卡场后放行
    run(["set", "eval-a-4-20261126-r1", "--status", "archived", "--note", "测试关闭"], envOf(f));
    const ok = run(["verify-dispatch"], envOf(f));
    assert.equal(ok.status, 0);
  } finally { f.cleanup(); }
});

test("confirm-terminal：终态三件套 + worktree 干净", () => {
  const f = makeWorkspace({
    sessions: { sess_s1: { outcome: "completed" } },
    worktrees: ["eval-a-clean-20261126-r1"],
  });
  try {
    run(["init"], envOf(f));
    run(["add", "eval-a-clean-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_s1"], envOf(f));
    writeFileSync(join(f.ws, "eval-a-clean-20261126-r1", "stray.txt"), "x");
    const dirty = run(["confirm-terminal", "eval-a-clean-20261126-r1"], envOf(f));
    assert.equal(dirty.status, 1);
    assert.match(dirty.stdout, /dirty/);
    rmSync(join(f.ws, "eval-a-clean-20261126-r1", "stray.txt"));
    const ok = run(["confirm-terminal", "eval-a-clean-20261126-r1"], envOf(f));
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /"ok": true/);
  } finally { f.cleanup(); }
});

test("verify-delivery：有排队输入即拒绝，空队列判已投递", () => {
  const f = makeWorkspace({
    sessions: { sess_s1: { outcome: "completed" }, sess_s2: { outcome: "completed" } },
    inputs: [["i1", "sess_s1", "admitted", "queue"]],
  });
  try {
    run(["init"], envOf(f));
    run(["add", "eval-a-p-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_s1"], envOf(f));
    run(["add", "eval-a-q-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_s2"], envOf(f));
    const pending = run(["verify-delivery", "eval-a-p-20261126-r1"], envOf(f));
    assert.equal(pending.status, 1);
    assert.equal(JSON.parse(pending.stdout).delivered, false);
    const clean = run(["verify-delivery", "eval-a-q-20261126-r1"], envOf(f));
    assert.equal(clean.status, 0);
    assert.equal(JSON.parse(clean.stdout).delivered, true);
  } finally { f.cleanup(); }
});

test("score-prep：非终态或在跑 workflow 拦截；干净场给出四步命令", () => {
  const f = makeWorkspace({
    sessions: { sess_s1: { outcome: "completed" }, sess_s2: { outcome: "completed" } },
    runs: [["dwfrun-1", "sess_s2", "running"]],
    worktrees: ["eval-a-go-20261126-r1"],
    withRubric: true,
  });
  try {
    run(["init"], envOf(f));
    run(["add", "eval-a-go-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_s1"], envOf(f));
    run(["add", "eval-a-other-20261126-r1", "--level", "a", "--variant", "bare", "--session", "sess_s2"], envOf(f));
    const notTerminal = run(["score-prep", "eval-a-go-20261126-r1"], envOf(f));
    assert.equal(notTerminal.status, 1);
    run(["set", "eval-a-go-20261126-r1", "--status", "dispatched"], envOf(f));
    run(["set", "eval-a-go-20261126-r1", "--status", "running"], envOf(f));
    run(["set", "eval-a-go-20261126-r1", "--status", "terminal"], envOf(f));
    const activeRun = run(["score-prep", "eval-a-go-20261126-r1"], envOf(f));
    assert.equal(activeRun.status, 1);
    assert.match(activeRun.stdout, /在跑 workflow/);
    spawnSync("sqlite3", [f.dbPath, "delete from dwf_run;"]);
    const ok = run(["score-prep", "eval-a-go-20261126-r1"], envOf(f));
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /experiment-manifest-from-sessions\.mjs/);
    assert.match(ok.stdout, /skill-optimization-round/);
  } finally { f.cleanup(); }
});

test("prompt：bare 模板不含技能指令、full 模板含深评配置；缺卡拒绝", () => {
  const f = makeWorkspace({ sessions: { sess_s1: { outcome: "completed" } } });
  try {
    run(["init"], envOf(f));
    run(["add", "eval-b-nocard-20261126-r1", "--level", "b", "--variant", "full", "--session", "sess_s1"], envOf(f));
    const noCard = run(["prompt", "eval-b-nocard-20261126-r1"], envOf(f));
    assert.equal(noCard.status, 1);
    run(["set", "eval-b-nocard-20261126-r1", "--status", "archived", "--note", "重建"], envOf(f));
    run(["add", "eval-b-bare-20261126-r1", "--level", "b", "--variant", "bare", "--session", "sess_s1", "--card", "裸跑对照"], envOf(f));
    const bare = run(["prompt", "eval-b-bare-20261126-r1"], envOf(f));
    assert.equal(bare.status, 0);
    assert.match(bare.stdout, /eval-b-bare-20261126-r1/);
    assert.match(bare.stdout, /不使用任何技能/);
    assert.doesNotMatch(bare.stdout, /subagentRoles/);
    run(["add", "eval-b-full-20261126-r1", "--level", "b", "--variant", "full", "--session", "sess_s1", "--card", "测 full 全链"], envOf(f));
    const full = run(["prompt", "eval-b-full-20261126-r1"], envOf(f));
    assert.match(full.stdout, /subagentRoles\.deepReview = "benchmark"/);
    assert.match(full.stdout, /assignments\/autoresearch\/assignment\.md/);
  } finally { f.cleanup(); }
});

test("doctor：缺登记文件或缺会话库时非零退出", () => {
  const f = makeWorkspace();
  try {
    const noRegistry = run(["doctor"], envOf(f));
    assert.equal(noRegistry.status, 1);
    run(["init"], envOf(f));
    const ok = run(["doctor"], envOf(f));
    assert.equal(JSON.parse(ok.stdout).ok, true);
  } finally { f.cleanup(); }
});
