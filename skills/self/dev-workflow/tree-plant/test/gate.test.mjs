// 7.0 门禁壳的单测：配置解析矩阵（纯函数）、范围核对、预期判据解析与核对、阶段键归类、运行目录推导、
// CLI 分派（explain 只读 / 未知命令 / 用法错误）。只驱动本模块（cli/gate.mjs 导出的纯函数与进程内入口），
// 不起真实门禁轮——门禁红绿由探针与 smoke 覆盖。

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { makeGitRepo } from "./helpers.mjs";
import {
  caseConcurrencyValue,
  caseFailureProblems,
  computePruneInputHash,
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

// ---- 第七轮：设计对齐（pruneInputHash 载荷） ----

test("computePruneInputHash：技能版本与攻击者落盘清单进指纹（任一变化指纹即变，同输入指纹确定）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tp-dev-hash-"));
  try {
    const base = { runDir: tmp, frozenNow: { "src/a.mjs": "h1" }, findingsFile: join(tmp, "none.json"), reviewFiles: [{ path: "run/reviews/a.md", sha256: "r1" }] };
    const h1 = computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [] });
    assert.equal(computePruneInputHash({ ...base, skillVersion: "7.0.0", attackFiles: [] }), h1, "同输入指纹确定");
    assert.notEqual(computePruneInputHash({ ...base, skillVersion: "7.0.1", attackFiles: [] }), h1, "技能版本变化 → 指纹变（full 的 prune 证据随技能升级失效）");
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
