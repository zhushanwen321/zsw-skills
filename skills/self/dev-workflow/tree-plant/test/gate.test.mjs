// 7.0 门禁壳的单测：配置解析矩阵（纯函数）、范围核对、预期判据解析与核对、阶段键归类、运行目录推导、
// CLI 分派（explain 只读 / 未知命令 / 用法错误）。只驱动本模块（cli/gate.mjs 导出的纯函数与进程内入口），
// 不起真实门禁轮——门禁红绿由探针与 smoke 覆盖。

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeGitRepo } from "./helpers.mjs";
import {
  caseConcurrencyValue,
  caseFailureProblems,
  computePruneInputHash,
  internalErrorLines,
  parseRunnerOut,
  runnerConcurrencyRecord,
  writesUnclaimedProblems,
  parseExpectations,
  parseGateConfig,
  renderDeliveryMarkdown,
  runCliEntry,
  runDirPathFor,
  scopeProblems,
  slugifyRunName,
  stageKeyOf,
  verdictProblems,
} from "../cli/gate.mjs";

const okConfig = {
  specVersion: 1,
  flowTier: "core",
  subagentRoles: { deepReview: "mid-glm" },
  testCommand: "node --test test/",
};

const parse = (cfg) => parseGateConfig(JSON.stringify(cfg), "tree-plant.json");

test("parseGateConfig：合法配置解析出缺省值（specDir=spec、slowTestThresholdMs=500、suiteWallLimitMs 未配置保持 undefined）", () => {
  const cfg = parse(okConfig);
  assert.equal(cfg.specVersion, 1);
  assert.equal(cfg.flowTier, "core");
  assert.equal(cfg.specDir, "spec");
  assert.equal(cfg.slowTestThresholdMs, 500);
  assert.equal(cfg.suiteWallLimitMs, undefined);
});

test("parseGateConfig：specVersion 与 flowTier 必填无缺省、不做类型转换", () => {
  for (const cfg of [{ ...okConfig, specVersion: undefined }, { ...okConfig, specVersion: "1" }, { ...okConfig, specVersion: 2 }]) {
    assert.throws(() => parse(cfg), /specVersion/, `specVersion=${JSON.stringify(cfg.specVersion)} 应红`);
  }
  for (const tier of [undefined, "Core", "auto", ""]) {
    assert.throws(() => parse({ ...okConfig, flowTier: tier }), /flowTier/, `flowTier=${JSON.stringify(tier)} 应红`);
  }
});

test("parseGateConfig：无法识别的键报错并列出合法键（拼写错误在这里拦下）", () => {
  assert.throws(() => parse({ ...okConfig, specdir: "spec" }), /无法识别的配置键.*specdir/);
});

test("parseGateConfig：specDir 形态校验——相对路径、不得位于扫描目录、拒绝绝对路径与 ..", () => {
  assert.equal(parse({ ...okConfig, specDir: "design/spec" }).specDir, "design/spec");
  for (const bad of ["test", "test/sub", "__tests__", "/abs/spec", "../esc", ""]) {
    assert.throws(() => parse({ ...okConfig, specDir: bad }), /specDir/, `specDir=${JSON.stringify(bad)} 应红`);
  }
});

test("parseGateConfig：slowTestThresholdMs / suiteWallLimitMs / caseConcurrency / 超时键值域校验", () => {
  assert.equal(parse({ ...okConfig, slowTestThresholdMs: 250 }).slowTestThresholdMs, 250);
  for (const key of ["slowTestThresholdMs", "suiteWallLimitMs", "caseTimeoutMs", "testTimeoutMs"]) {
    assert.throws(() => parse({ ...okConfig, [key]: 0 }), new RegExp(key), `${key}=0 应红`);
    assert.throws(() => parse({ ...okConfig, [key]: "500" }), new RegExp(key), `${key}="500" 不做类型转换应红`);
  }
  assert.equal(parse({ ...okConfig, caseConcurrency: 3 }).caseConcurrency, 3);
  assert.throws(() => parse({ ...okConfig, caseConcurrency: 0 }), /caseConcurrency/);
});

test("parseGateConfig：session 形态校验（{id, cmd 含 {id}}）；caseRunner 非空字符串合法、非字符串红、与 caseConcurrency≠1 冲突红；evidenceRoots 配置即红（7.0 门禁不读）", () => {
  assert.doesNotThrow(() => parse({ ...okConfig, session: { id: "s", cmd: "extract {id} --json" } }));
  assert.throws(() => parse({ ...okConfig, session: { id: "s", cmd: "没有占位" } }), /session/);
  const runner = parse({ ...okConfig, caseRunner: "node scripts/gate-runner.mjs" });
  assert.equal(runner.caseRunner, "node scripts/gate-runner.mjs");
  assert.equal(parse({ ...okConfig, caseRunner: "node r.mjs", caseConcurrency: 1 }).caseConcurrency, 1, "caseConcurrency=1 与 caseRunner 可共存");
  for (const bad of ["", "  ", 42, { cmd: "x" }]) {
    assert.throws(() => parse({ ...okConfig, caseRunner: bad }), /caseRunner 须为非空字符串/, `caseRunner=${JSON.stringify(bad)} 应红`);
  }
  for (const cc of [2, 3, "auto"]) {
    assert.throws(() => parse({ ...okConfig, caseRunner: "node r.mjs", caseConcurrency: cc }), /caseRunner 与 caseConcurrency 冲突/, `caseConcurrency=${JSON.stringify(cc)} 应红`);
  }
  assert.throws(() => parse({ ...okConfig, evidenceRoots: { upstream: "../upstream" } }), /evidenceRoots 在 7.0 门禁不读.*从运行配置删除该键/);
});

test("parseRunnerOut / runnerConcurrencyRecord：数组与 { concurrency, cases } 两形态；缺省回落 { mode: runner, cap: 1 }，透传优先", () => {
  const arr = parseRunnerOut(JSON.stringify([{ id: "C1", exit: 0, ms: 12, stdout: "" }, { id: "C2", exit: 1, ms: 3 }]));
  assert.deepEqual([...arr.entries.keys()], ["C1", "C2"]);
  assert.equal(arr.concurrency, null);
  const obj = parseRunnerOut(JSON.stringify({ concurrency: { mode: "pool", cap: 4, peak: 3 }, cases: [{ id: "C1", exit: 0, ms: 1 }] }));
  assert.deepEqual(obj.concurrency, { mode: "pool", cap: 4, peak: 3 });
  assert.equal(parseRunnerOut("not json"), null);
  assert.equal(parseRunnerOut(JSON.stringify({ nope: true })), null);
  assert.deepEqual(runnerConcurrencyRecord(arr), { mode: "runner", cap: 1 });
  assert.deepEqual(runnerConcurrencyRecord(obj), { mode: "pool", cap: 4, peak: 3 }, "透传优先，缺省键只在运行器少报时补");
  assert.deepEqual(runnerConcurrencyRecord(null), { mode: "runner", cap: 1 });
});

test("caseFailureProblems：未通过 case 的判据收进阶段红项（只打印 ✗ 行而阶段仍绿 = 结论与红行矛盾）", () => {
  const r = caseFailureProblems([
    { id: "C1", pass: true, verdicts: [{ check: "exit:0", ok: true, note: "" }] },
    { id: "C2", pass: false, verdicts: [{ check: "exit:0", ok: false, note: "exit 3 ≠ 0" }, { check: "contains:OK", ok: true, note: "" }] },
  ]);
  assert.equal(r.length, 1);
  assert.match(r[0], /^case C2 未通过：exit:0（exit 3 ≠ 0）——修实现或核对该 case 的预期判据后重跑$/);
});

test("parseGateConfig：损坏 JSON 与非对象顶层给修复提示", () => {
  assert.throws(() => parseGateConfig("{bad", "tree-plant.json"), /解析失败/);
  assert.throws(() => parseGateConfig("[]", "tree-plant.json"), /顶层须是对象/);
});

test("caseConcurrencyValue：整数照用、auto=3、缺省 1", () => {
  assert.equal(caseConcurrencyValue({ caseConcurrency: 2 }), 2);
  assert.equal(caseConcurrencyValue({ caseConcurrency: "auto" }), 3);
  assert.equal(caseConcurrencyValue({}), 1);
});

test("scopeProblems：越出任务根与命中禁改路径逐条点名；规格目录自动计入；路径段级比较不误判同前缀兄弟目录", () => {
  const problems = scopeProblems({
    changed: ["src/a.mjs", "spec/layers.mjs", "docs/notes.md", "vendor/x", "srcx/b.mjs"],
    taskRoots: ["src/"],
    forbiddenPaths: ["vendor/"],
    specDir: "spec",
  });
  // vendor/x 同时越出任务根并命中禁改路径——两类问题都报（信息完整），共 4 行
  assert.equal(problems.length, 4, `docs/srcx 越界 + vendor 越界与禁改：${problems.join("；")}`);
  assert.equal(problems.filter((p) => p.includes("改动越出任务根：docs/notes.md")).length, 1);
  assert.equal(problems.filter((p) => p.includes("改动越出任务根：srcx/b.mjs")).length, 1, "srcx 不被 src/ 误匹配（路径段级比较）");
  assert.equal(problems.filter((p) => p.includes("改动命中禁改路径：vendor/x")).length, 1);
  assert.deepEqual(scopeProblems({ changed: ["src/a.mjs", "spec/tests.mjs"], taskRoots: ["src/"], forbiddenPaths: [], specDir: "spec" }), []);
});

test("parseExpectations：三形态 + 缺省 exit:0 + 非法判据记 invalid 不抛", () => {
  assert.deepEqual(parseExpectations(undefined).map((e) => e.kind), ["exit"]);
  assert.deepEqual(parseExpectations("exit:1;contains:OK;not-contains:FAIL").map((e) => e.kind), ["exit", "contains", "not-contains"]);
  assert.equal(parseExpectations("").length, 1);
  assert.deepEqual(parseExpectations("hello").map((e) => e.kind), ["invalid"]);
  assert.deepEqual(parseExpectations("exit:abc").map((e) => e.kind), ["invalid"]);
});

test("verdictProblems：exit / contains / not-contains 三判据的对外可观察事实核对", () => {
  const out = "path: /x\nOK done";
  const r = verdictProblems({ status: 0, output: out }, parseExpectations("exit:0;contains:OK;not-contains:FAIL"));
  assert.equal(r.filter((v) => v.ok).length, 3);
  const bad = verdictProblems({ status: 1, output: "FAIL happened" }, parseExpectations("exit:0;contains:OK;not-contains:FAIL"));
  assert.equal(bad.filter((v) => !v.ok).length, 3);
  const killed = verdictProblems({ status: null, output: "" }, parseExpectations("exit:0"));
  assert.match(killed[0].note, /被杀/);
});

test("stageKeyOf：trunk/E2E 归一为 trunk（大小写不敏感）、其余原样、缺关联层 null", () => {
  assert.equal(stageKeyOf({ 关联层: "trunk" }), "trunk");
  assert.equal(stageKeyOf({ 关联层: "E2E" }), "trunk");
  assert.equal(stageKeyOf({ 关联层: " executor " }), "executor");
  assert.equal(stageKeyOf({}), null);
});

test("slugifyRunName / runDirPathFor：slug 规则与目录段推导（来源 6.x 同款语义）", () => {
  assert.equal(slugifyRunName("Fix Login"), "fix-login");
  assert.equal(slugifyRunName("重构--七个枝"), "重构-七个枝");
  assert.equal(slugifyRunName("--a--"), "a");
  const dir = runDirPathFor({ repoDir: "/x/repo", branch: "main", runName: "Fix Login", home: "/h", now: new Date("2026-12-19T10:00:00") });
  assert.match(dir, /^\/h\/repo\/main\/fix-login-20261219$/);
});

test("runCliEntry：explain 只读返回 0；未知命令与缺命令返回 2；explain 未知命令返回 1；不落任何盘", async () => {
  const sink = (msg) => {
    void msg;
  };
  assert.equal(await runCliEntry({ argv: ["explain", "root"], cwd: "/tmp", stdout: sink, stderr: sink }), 0);
  assert.equal(await runCliEntry({ argv: ["nonsense"], cwd: "/tmp", stdout: sink, stderr: sink }), 2);
  assert.equal(await runCliEntry({ argv: [], cwd: "/tmp", stdout: sink, stderr: sink }), 2);
  assert.equal(await runCliEntry({ argv: ["explain", "nonsense"], cwd: "/tmp", stdout: sink, stderr: sink }), 1);
});

test("renderDeliveryMarkdown：确定性渲染——不含时间戳、逐 case 行、攻击三态与累计计数在場", () => {
  const report = {
    cases: [{ id: "C1", ok: true, wallMs: 30, cpuMs: 20, "上限wall": 5000, reasons: [] }],
    attack: { queue: [], validExemptions: [{ id: "C1" }], invalidExemptions: [] },
    estimateVsMeasured: { plannedTotalMs: 5000, measuredTotalMs: 30, deltaMs: -4970, plannedScheduledMs: 5000 },
    unverifiedRisks: [],
    limitations: ["scripts/tool.py（非 js/ts 扩展名不解析）"],
    counters: { timeLimitChecks: { total: 2 }, exemptionInvalidations: { total: 0 } },
  };
  const md = renderDeliveryMarkdown(report);
  assert.match(md, /终态：delivered/);
  assert.match(md, /\| C1 \| 通过 \| 30 \| 20 \| 5000 \|/);
  assert.match(md, /有效豁免：1 条/);
  assert.match(md, /上限核对：2 次/);
  assert.match(md, /^# 完成证明视图（由 run\/finish\.json 渲染；同一记录渲染结果确定，finish 重跑会刷新实测数字）$/m, "pass 标题只述现状");
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(md), "完成证明视图不含时间戳（同一记录渲染逐字节一致）");
  assert.equal(renderDeliveryMarkdown(report), renderDeliveryMarkdown(JSON.parse(JSON.stringify(report))), "同输入渲染逐字节一致");
});

test("renderDeliveryMarkdown：事实核查记录（E9）节在未核实风险后——环境盘点逐行、论据计数、虚构行带处置、自由文本压平，只读 report.evidence", () => {
  const report = {
    cases: [],
    evidence: {
      envInventory: [
        { 项: "真机验证入口", 内容: "node probe/e2e/a.mjs | 竖线", 依据: "docs/verification.md:1" },
        { 项: "登记清单", 内容: "无——本项目不要求", 依据: "AGENTS.md 已读全篇" },
      ],
      assumptions: {
        推断: 2,
        虚构: 1,
        rows: [
          { id: "A1", 论据: "推断一", 分类: "推断", 说明: "核实后删行" },
          { id: "A3", 论据: "推断二", 分类: "推断" },
          { id: "A2", 论据: "虚构前提", 分类: "虚构", 说明: "来源：早期口述", 处置: "删除节点 B2\n改用 Y 事件" },
        ],
      },
    },
  };
  const md = renderDeliveryMarkdown(report);
  const iRisk = md.indexOf("## 未核实风险（E9）");
  const iFact = md.indexOf("## 事实核查记录（E9）");
  assert.ok(iRisk >= 0 && iFact > iRisk, "事实核查记录节在未核实风险节之后");
  assert.match(md, /- 真机验证入口：node probe\/e2e\/a\.mjs \| 竖线（依据：docs\/verification\.md:1）/);
  assert.match(md, /- 登记清单：无——本项目不要求（依据：AGENTS\.md 已读全篇）/);
  assert.match(md, /- 论据：推断 2 条（A1、A3） \/ 虚构 1 条/);
  assert.match(md, /  - A2 虚构：虚构前提（处置：删除节点 B2 改用 Y 事件）/, "虚构行逐条带处置，换行压平");
  assert.ok(!md.includes("\n改用 Y 事件"), "处置换行不得破坏列表");
  // 无 evidence 时出空登记文案（只读 report.evidence，不直读 run/evidence 文件）
  const empty = renderDeliveryMarkdown({ cases: [] });
  assert.match(empty, /（环境盘点无登记——run\/evidence\/env-inventory\.json 不在场或为空）/);
  assert.match(empty, /推断 0 条 \/ 虚构 0 条/);
});

// ---- 第七轮：设计对齐（pruneInputHash 载荷） ----

test("computePruneInputHash：技能版本与攻击者落盘清单进指纹（任一变化指纹即变，同输入指纹确定）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tp-dev-hash-"));
  try {
    const base = { runDir: tmp, frozenNow: { "src/a.mjs": "h1" }, findingsFile: join(tmp, "none.json"), reviewFiles: [{ path: "run/reviews/a.md", sha256: "r1" }] };
    const h1 = computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [] });
    assert.equal(computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [] }), h1, "同输入指纹确定");
    assert.notEqual(computePruneInputHash({ ...base, skillVersion: "7.0.1", attackFiles: [] }), h1, "技能版本变化 → 指纹变（full 的 prune 证据随技能升级失效）");
    // T4：定向复审记录 run/re-review.md 进指纹（末次 prune 之后改动 → finish 红「prune 证据过期」）
    mkdirSync(join(tmp, "run"), { recursive: true });
    writeFileSync(join(tmp, "run", "re-review.md"), "# 定向复审记录\n");
    assert.notEqual(computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [] }), h1, "run/re-review.md 在场 → 进 run 映射");
    // T1：慢测试伴生清单经 reviewFiles 入列（清单改写 → 指纹变）
    assert.notEqual(
      computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [], reviewFiles: [{ path: "run/reviews/slow-attack.json", sha256: "s1" }] }),
      computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [], reviewFiles: [{ path: "run/reviews/slow-attack.json", sha256: "s2" }] }),
      "伴生清单 slow-attack.json 的 sha256 进 run 映射",
    );
    assert.notEqual(computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [{ path: "run/prune-attacks/g1.json", sha256: "a1" }] }), h1, "攻击者清单进指纹");
    assert.notEqual(
      computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [{ path: "run/prune-attacks/g1.json", sha256: "a2" }] }),
      computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [{ path: "run/prune-attacks/g1.json", sha256: "a1" }] }),
      "清单内容改写 → 指纹变",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- T6（F16）：内部错误退出码 2 + stderr 首行「内部错误」+ 保留堆栈 ----

const GATE_CLI = fileURLToPath(new URL("../cli/gate.mjs", import.meta.url));

function internalErrorFixture() {
  const repo = mkdtempSync(join(tmpdir(), "tp-dev-f16-repo-"));
  const runDir = mkdtempSync(join(tmpdir(), "tp-dev-f16-run-"));
  const home = mkdtempSync(join(tmpdir(), "tp-dev-f16-home-"));
  mkdirSync(join(repo, "spec"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "spec", "layers.mjs"), `export const layers = [
  [{ id: "n1", goal: "契约" }],
  [{ id: "n2", goal: "承接 n1" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`);
  writeFileSync(join(repo, "spec", "tests.mjs"), `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 命令: "true", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },
];
`);
  writeFileSync(join(repo, "src", "lib.mjs"), "export const x = 1;\n");
  writeFileSync(join(repo, "test", "a.test.mjs"), "export {};\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo, timeout: 20000 });
  mkdirSync(join(runDir, "run"), { recursive: true });
  writeFileSync(join(runDir, "tree-plant.json"), JSON.stringify({ specVersion: 1, flowTier: "core", subagentRoles: { deepReview: "mid-glm" }, testCommand: "true" }));
  // 有效 intent 与降级登记：未注入时 root 本身是绿的（浮动拒绝用例需要 stderr 保持干净，才能断言首行）
  writeFileSync(join(runDir, "run", "intent.json"), JSON.stringify({ version: 1, session: { id: "s1" }, messages: [{ id: "intent-01", turn: 1, text: "用户原话" }] }));
  writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([{ node: "d1", reason: "流程级 fixture 未派发攻击" }]));
  return { repo, runDir, home, cleanup: () => { for (const d of [repo, runDir, home]) rmSync(d, { recursive: true, force: true }); } };
}

function runGateWithPreload(fx, preloadBody) {
  const preload = join(fx.home, "preload.mjs");
  writeFileSync(preload, preloadBody);
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, GATE_CLI, "--run-dir", fx.runDir, "--cwd", fx.repo, "root"], {
    encoding: "utf8",
    env: { ...process.env, TP_HOME: fx.home, TP_RUN: "" },
    timeout: 30000,
  });
  return { status: r.status, stderr: r.stderr ?? "", stdout: r.stdout ?? "" };
}

test("T6（F16）：未处理异常冒泡出 runCliEntry → 退出码 2、stderr 首行「内部错误」并带堆栈（子进程故障注入）", () => {
  const fx = internalErrorFixture();
  try {
    const r = runGateWithPreload(fx, `import fs from "node:fs";
const orig = fs.existsSync;
fs.existsSync = (p, ...rest) => {
  if (String(p).replace(/\\\\/g, "/").endsWith("run/root.json")) throw new Error("injected");
  return orig.call(fs, p, ...rest);
};
`);
    assert.equal(r.status, 2, `内部错误退出码须为 2（与门禁失败 1 分码）：stderr=${r.stderr.slice(0, 400)}`);
    const first = r.stderr.split("\n")[0];
    assert.match(first, /内部错误/, `stderr 首行须标内部错误：${first}`);
    assert.match(first, /injected/, `首行须带 message：${first}`);
    assert.match(r.stderr, /\n\s+at /, "保留堆栈供报告门禁缺陷");
  } finally {
    fx.cleanup();
  }
});

test("T6（F16）：浮动 promise 拒绝（未冒泡到 runCliEntry）→ process.on 捕获，退出码 2、stderr 首行「内部错误」", () => {
  const fx = internalErrorFixture();
  try {
    const r = runGateWithPreload(fx, `import fs from "node:fs";
const orig = fs.existsSync;
let fired = false;
// keepalive：不让进程在 Node 发 unhandledRejection 前自然退出（真实门禁有 in-flight 句柄）
setTimeout(() => {}, 2000);
fs.existsSync = (p, ...rest) => {
  if (!fired && String(p).replace(/\\\\/g, "/").endsWith("run/root.json")) {
    fired = true;
    Promise.reject(new Error("injected-floating"));
    return true;
  }
  return orig.call(fs, p, ...rest);
};
`);
    assert.equal(r.status, 2, `浮动拒绝须走内部错误退出码 2：stderr=${r.stderr.slice(0, 400)}`);
    const first = r.stderr.split("\n")[0];
    assert.match(first, /内部错误/, `stderr 首行须标内部错误：${first}`);
    assert.match(first, /injected-floating/, `首行须带 message：${first}`);
  } finally {
    fx.cleanup();
  }
});

test("T6（F16）：internalErrorLines 纯函数——首行「内部错误」+ message、次行退出码 2、末行堆栈", () => {
  const lines = internalErrorLines(new Error("boom"));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^✗ 内部错误（门禁自身缺陷，不是任务仓问题）：boom$/);
  assert.match(lines[1], /退出码 2/);
  assert.match(lines[2], /\n\s+at /);
});

// ---- 第四轮：writes 认领核对（纯函数矩阵） ----

test("writesUnclaimedProblems：无认领改动点名；命中认领集/specDir/越出任务根不红；无 writes 声明不启用", () => {
  const spec = {
    layers: [
      [{ id: "n1", goal: "g", writes: ["src/a/**"] }],
      [{ id: "n2", goal: "承接 n1", writes: ["src/b/**"] }],
    ],
    taskRoots: ["src/"],
    specDir: "spec",
  };
  const tmp = makeGitRepo({ files: { "src/a/f1.js": "x", "src/b/f2.js": "y", "src/c/f3.js": "z", "spec/layers.mjs": "s" } });
  try {
    const r1 = writesUnclaimedProblems(["src/c/f3.js"], spec, tmp.root);
    assert.equal(r1.problems.length, 1);
    assert.match(r1.problems[0], /改动无节点认领：src\/c\/f3\.js/);
    assert.deepEqual(writesUnclaimedProblems(["src/a/f1.js", "src/b/f2.js"], spec, tmp.root).problems, []);
    assert.deepEqual(writesUnclaimedProblems(["spec/layers.mjs"], spec, tmp.root).problems, [], "specDir 改动不走认领核对");
    assert.deepEqual(writesUnclaimedProblems(["docs/x.md"], spec, tmp.root).problems, [], "越出任务根由 scopeProblems 管，此处不重复报");
    const noWrites = { layers: [[{ id: "n1", goal: "g" }]], taskRoots: ["src/"], specDir: "spec" };
    const r2 = writesUnclaimedProblems(["src/anything.js"], noWrites, tmp.root);
    assert.equal(r2.claimed, null);
    assert.deepEqual(r2.problems, [], "全部节点无 writes 声明 = 未启用该粒度");
  } finally {
    tmp.cleanup();
  }
});
