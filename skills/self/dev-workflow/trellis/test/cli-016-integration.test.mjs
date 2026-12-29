// 0.16 CLI 接线验收（规格报告 code-as-design-integration.md §4.5 / §3.6 / §3.3）：
// gate 新阶段接线（含真实子进程命令行）、runCase --candidate、sync-cases dry-run / --apply、
// diagram 从源码静态提取产 artifacts/*.html（九项门禁）、init 语言配置校验接线。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, runCli, splitCommandArgs, usageText } from "../cli/trellis.mjs";
import { currentHead } from "../lib/git.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { atomicWriteJson, claimActiveDelivery, resolveRunDir } from "../lib/store.mjs";

const SKILL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(SKILL_ROOT, "cli", "trellis.mjs");

/** @returns {string} */
const now = () => new Date().toISOString();

/**
 * 读记录并收窄为对象视图（lib readRecords 返回 unknown[]，本文件按记录体字段断言）。
 * @param {string} runDir
 * @param {string} kind
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function recordsOf(runDir, kind) {
  return /** @type {Array<Record<string, unknown>>} */ (/** @type {unknown} */ (await readRecords(runDir, /** @type {import('../lib/types.d.ts').RecordKind} */ (kind))));
}

/** @returns {{ io: { stdout: (line: string) => void; stderr: (line: string) => void }; out: string[]; err: string[] }} */
function collectIo() {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  return { io: { stdout: (/** @type {string} */ line) => out.push(line), stderr: (/** @type {string} */ line) => err.push(line) }, out, err };
}

/**
 * 按 stage 词取门禁执行记录（找不到即断言失败）。
 * @param {Array<Record<string, unknown>>} records
 * @param {string} stage
 * @returns {Record<string, unknown>}
 */
function gateRecordOf(records, stage) {
  const hit = records.find((entry) => entry.stage === stage);
  if (hit === undefined) throw new Error("应存在 stage=" + stage + " 的门禁执行记录");
  return hit;
}

/** @param {Record<string, unknown>} gate @returns {Array<Record<string, unknown>>} */
function redItemsOf(gate) {
  return Array.isArray(gate.redItems) ? /** @type {Array<Record<string, unknown>>} */ (gate.redItems) : [];
}

/**
 * 临时任务仓 + 执行目录（git 种子提交 + 单活跃交付登记 + chdir）。
 * @template T
 * @param {(context: { runDir: string; repoDir: string; home: string }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTaskRepo(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-016-home-"));
  process.env.TRELLIS_HOME = home;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-016-repo-"));
  const spawnGit = (/** @type {string[]} */ args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  spawnGit(["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis 0.16 cli wiring task repo\n");
  spawnGit(["add", "README.md"]);
  spawnGit(["-c", "user.email=c016@example.invalid", "-c", "user.name=c016", "commit", "-q", "-m", "seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-016" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: now() });
    return await fn({ runDir, repoDir, home });
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/** 以真实子进程命令行调用 cli/trellis.mjs。 @param {string} cwd @param {string} home @param {string[]} args */
function spawnCli(cwd, home, args) {
  const run = spawnSync("node", [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, TRELLIS_HOME: home },
    encoding: "utf8",
  });
  if (run.error) throw run.error;
  return { code: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
}

/**
 * @param {string} repo
 * @param {string} rel
 * @param {string} text
 */
function writeRepoFile(repo, rel, text) {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
}

/**
 * @param {string} head
 * @param {string} caseId
 * @param {string} [candidateId]
 * @returns {Record<string, unknown>}
 */
function caseRecordOf(head, caseId, candidateId) {
  /** @type {Record<string, unknown>} */
  const record = {
    caseId,
    caseIdMarker: { file: "test/cli-016-integration.test.mjs", symbolName: "caseId " + caseId, lineCount: 1, commitHash: head, astLocator: { type: "字段", name: caseId, parent: "CASE_META" } },
    scope: "节点内",
    requirementIds: ["R1"],
    order: 10,
    command: 'node -e ""',
    estimatedMs: 1000,
    state: "已放行",
    nodeId: "N1",
    shellAuthors: [{ platform: "pi", sessionId: "sess-016" }],
  };
  if (candidateId !== undefined && candidateId !== "") record.candidateId = candidateId;
  return record;
}

test("sync-cases 注册：COMMANDS 含 sync-cases，--help 用法文本收录，flag 解析器认 --apply 与 JSON flag", () => {
  assert.ok(COMMANDS.some((c) => c.name === "sync-cases"), "sync-cases 应在命令表（规格 §3.6 case 记录唯一生成链）");
  assert.ok(usageText().includes("sync-cases"));
  const parsed = splitCommandArgs("sync-cases", ["--apply", "--candidate", "a", "--estimates", JSON.stringify({ u: 1 })]);
  assert.equal(parsed.flags["--apply"], true);
  assert.equal(parsed.flags["--candidate"], "a");
  assert.deepEqual(JSON.parse(/** @type {string} */ (parsed.flags["--estimates"])), { u: 1 });
  assert.deepEqual(parsed.positionals, []);
});

test("gate 接线：gate 11 判据判红退 1；缺输入退 2 设施错误", async () => {
  await withTaskRepo(async ({ runDir }) => {
    const payload = {
      precheck: { i814: true, i215: true, i118: true, i214: true },
      confirmations: [{ source: "宿主", quote: "按这个方案办" }],
      pendingRulings: [{ rulingId: "p-1" }],
    };
    const red = collectIo();
    assert.equal(await runCli(["gate", "11", "--payload", JSON.stringify(payload)], red.io), 1);
    assert.match(red.err.join("\n"), /门禁判红（11）/);
    const missing = collectIo();
    assert.equal(await runCli(["gate", "11"], missing.io), 2);
    assert.match(missing.err.join("\n"), /设施错误/);
    const gates = (await recordsOf(runDir, "GateRecord")).filter((entry) => entry.stage === "停等");
    const redGate = gates.find((entry) => entry.result === "判红");
    const facilityGate = gates.find((entry) => entry.result === "设施错误");
    if (!redGate || !facilityGate) throw new Error("应同时存在判红与设施错误门禁记录");
    assert.equal(redItemsOf(redGate)[0].category, "设计类");
    assert.match(String(redItemsOf(redGate)[0].recoveryAction), /p-1/);
    assert.equal(redItemsOf(facilityGate)[0].category, "设施错误");
    assert.match(String(redItemsOf(facilityGate)[0].recoveryAction), /precheck/);
  });
});

test("gate 接线：6b 批一逐条分类（缺基线退 2 / 注释违规退 1）与 15a core 通过退 0", async () => {
  await withTaskRepo(async ({ runDir, repoDir }) => {
    assert.equal(await runCli(["gate", "6b"], collectIo().io), 2);
    writeRepoFile(repoDir, "src/links.mjs", "// 步骤说明（违规注释样本）\nexport function scanLinks() {\n  return 1;\n}\n");
    const head = await currentHead();
    const red = collectIo();
    assert.equal(await runCli(["gate", "6b", "--payload", JSON.stringify({ candidatesCommitHash: head })], red.io, { typecheckCommand: "true" }), 1);
    const pass = collectIo();
    const payload = { deliveryTier: "core", effectiveAttackCardIds: [], attackRounds: [], triageEntries: [], replays: [], preAttackContentHash: "a".repeat(40), preAttackStructureHashes: {} };
    assert.equal(await runCli(["gate", "15a", "--payload", JSON.stringify(payload)], pass.io), 0);
    assert.match(pass.out.join("\n"), /gates/);
    const gates = await recordsOf(runDir, "GateRecord");
    const detailGates = gates.filter((entry) => entry.stage === "详细设计");
    const results = detailGates.map((entry) => entry.result).sort();
    assert.deepEqual(results, ["判红", "设施错误"]);
    const commentGate = detailGates.find((entry) => entry.result === "判红");
    if (!commentGate) throw new Error("应存在注释违规判红记录");
    assert.ok(redItemsOf(commentGate).some((item) => String(item.recoveryAction).includes("注释零核失败")));
    assert.equal(gateRecordOf(gates, "缺陷攻击").result, "通过");
  });
});

test("gate 命令行（真实子进程）：跨阶段跑通 7i / 11 / 12 / 14 / 15a / 17b 新阶段分发", async () => {
  await withTaskRepo(async ({ runDir, repoDir, home }) => {
    const cases = [
      {
        stage: "7i",
        code: 2,
        payload: {},
        check: (/** @type {Record<string, unknown>} */ gate) => {
          assert.equal(gate.result, "设施错误");
          assert.match(String(redItemsOf(gate)[0].recoveryAction), /durationNegotiation|checkRounds/);
        },
      },
      {
        stage: "11",
        code: 0,
        payload: {
          precheck: { i814: true, i215: true, i118: true, i214: true },
          confirmations: [{ source: "宿主", quote: "按这个方案办" }],
          pendingRulings: [],
        },
        check: (/** @type {Record<string, unknown>} */ gate) => assert.equal(gate.result, "通过"),
      },
      {
        stage: "12",
        code: 2,
        payload: {
          nodeId: "N1",
          registeredSessionId: "sess-impl-1",
          attemptStartHead: "a".repeat(40),
          chainCommits: [],
          changedPaths: ["src/a.mjs"],
          testChanges: [],
        },
        check: (/** @type {Record<string, unknown>} */ gate) => assert.equal(gate.result, "设施错误"),
      },
      {
        stage: "14",
        code: 2,
        payload: {},
        check: (/** @type {Record<string, unknown>} */ gate) => {
          assert.equal(gate.result, "设施错误");
          assert.match(String(redItemsOf(gate)[0].recoveryAction), /ctx\.scope|ctx\.cases/);
        },
      },
      {
        stage: "15a",
        code: 0,
        payload: { deliveryTier: "core", effectiveAttackCardIds: [], attackRounds: [], triageEntries: [], replays: [], preAttackContentHash: "b".repeat(40), preAttackStructureHashes: {} },
        check: (/** @type {Record<string, unknown>} */ gate) => assert.equal(gate.result, "通过"),
      },
      {
        stage: "17b",
        code: 1,
        payload: { otherTestFiles: ["test/legacy.test.mjs"], registeredCaseTestFiles: ["test/case.test.mjs"], deliveryBaseCommit: String(await currentHead()), baselineFailureKnown: false, testCommand: "node --test test/case.test.mjs test/legacy.test.mjs" },
        check: (/** @type {Record<string, unknown>} */ gate) => assert.equal(gate.result, "判红"),
      },
    ];
    for (const item of cases) {
      const result = spawnCli(repoDir, home, ["gate", item.stage, "--payload", JSON.stringify(item.payload)]);
      assert.equal(result.code, item.code, "gate " + item.stage + " 退出码；stdout=" + result.stdout + " stderr=" + result.stderr);
      assert.ok(result.stderr.includes("门禁执行记录") || result.stdout.includes("gates"), "回执带门禁记录路径");
    }
    const gates = await recordsOf(runDir, "GateRecord");
    assert.equal(gates.length, cases.length, "每次子进程 gate 调用都应落一条门禁记录");
    for (const item of cases) {
      const hit = gates.find((entry) => String(entry.gateId).endsWith("-" + item.stage));
      if (hit === undefined) throw new Error("阶段 " + item.stage + " 缺匹配门禁记录");
      item.check(hit);
    }
  });
});

test("gate 阶段校验：不在 20 阶段的阶段号退 2；--payload 非 JSON 退 2", async () => {
  const bad = collectIo();
  assert.equal(await runCli(["gate", "5"], bad.io), 2);
  assert.match(bad.err.join("\n"), /20 阶段/);
  const badPayload = collectIo();
  assert.equal(await runCli(["gate", "11", "--payload", "not-json"], badPayload.io), 2);
});

test("runCase --candidate：候选上下文筛复合键记录，默认路径与缺候选提示行为不变（规格 §3.6）", async () => {
  await withTaskRepo(async ({ runDir }) => {
    const head = String(await currentHead());
    await appendRecord(runDir, "Case", caseRecordOf(head, "u-cand-base"));
    await appendRecord(runDir, "Case", caseRecordOf(head, "a__u-cand-base", "a"));
    await appendRecord(runDir, "Case", caseRecordOf(head, "b__u-cand-base", "b"));
    assert.equal(await runCli(["runCase", "u-cand-base"], collectIo().io), 0);
    assert.equal(await runCli(["runCase", "u-cand-base", "--candidate", "a"], collectIo().io), 0);
    const attempts = (await recordsOf(runDir, "CaseAttempt")).map((entry) => String(entry.caseId));
    assert.ok(attempts.includes("u-cand-base"), "默认路径跑正式记录");
    assert.ok(attempts.includes("a__u-cand-base"), "--candidate a 跑候选 a 的复合键记录");
    const hint = collectIo();
    assert.equal(await runCli(["runCase", "u-cand-base", "--candidate", "c"], hint.io), 1);
    assert.match(hint.err.join("\n"), /候选上下文 a \/ b/);
    assert.equal(await runCli(["runCase", "u-cand-base", "--candidate", "BAD-ID"], collectIo().io), 2);
    const missing = collectIo();
    assert.equal(await runCli(["runCase", "nope"], missing.io), 1);
    assert.match(missing.err.join("\n"), /未登记/);
  });
});

const SYNC_META_SOURCE = `import test from "node:test";
import assert from "node:assert/strict";

export const CASE_META = {
  "u-sync-1": { file: "src/links.test.mjs", test: "[行为规格] 外链归为 external", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks"] },
  "u-sync-2": { file: "src/links.test.mjs", test: "[行为规格] 内链归为 internal", scope: "节点内", requirementIds: ["R1"], symbols: ["scanLinks"] },
} as const;

test("[行为规格] 外链归为 external", () => { assert.equal(1, 1); });
test("[行为规格] 内链归为 internal", () => { assert.equal(1, 1); });
`;

const SYNC_SKELETON_SOURCE = `export function scanLinks() {
  throw notImplemented("N-links");
}
`;

test("sync-cases：默认预演零落盘；--apply 才落盘；缺终审预估判红不写盘", async () => {
  await withTaskRepo(async ({ runDir, repoDir }) => {
    writeRepoFile(repoDir, "src/links.mjs", SYNC_SKELETON_SOURCE);
    writeRepoFile(repoDir, "src/links.test.mjs", SYNC_META_SOURCE);
    const estimates = JSON.stringify({ "u-sync-1": 120, "u-sync-2": 80 });
    const authors = JSON.stringify([{ platform: "pi", sessionId: "sess-016" }]);
    const dry = collectIo();
    assert.equal(await runCli(["sync-cases", "--estimates", estimates, "--authors", authors], dry.io), 0);
    assert.match(dry.out.join("\n"), /预演/);
    assert.match(dry.out.join("\n"), /组装 2 条 case/);
    assert.deepEqual(await recordsOf(runDir, "Case"), []);
    assert.equal(await runCli(["sync-cases", "--estimates", estimates, "--authors", authors], collectIo().io), 0);
    assert.equal((await recordsOf(runDir, "Case")).length, 0, "重复预演同样零落盘");
    const apply = collectIo();
    assert.equal(await runCli(["sync-cases", "--apply", "--estimates", estimates, "--authors", authors], apply.io), 0);
    const cases = await recordsOf(runDir, "Case");
    assert.equal(cases.length, 2);
    assert.match(apply.out.join("\n"), /实际写 2 条/);
    const first = cases.find((entry) => entry.caseId === "u-sync-1");
    if (!first) throw new Error("应落 u-sync-1 case 记录");
    assert.equal(first.estimatedMs, 120);
    assert.equal(first.state, "已登记");
    assert.match(String(first.command), /node --test/);
    const red = collectIo();
    assert.equal(await runCli(["sync-cases", "--apply"], red.io), 1);
    assert.match(red.err.join("\n"), /缺终审预估 estimatedMs/);
    assert.equal((await recordsOf(runDir, "Case")).length, 2, "判红轮不新增记录");
    assert.equal(await runCli(["sync-cases", "--estimates", "not-json"], collectIo().io), 2);
    assert.equal(await runCli(["sync-cases", "--nope"], collectIo().io), 2);
    assert.equal(await runCli(["sync-cases", "extra"], collectIo().io), 2);
  });
});

test("init 配置门禁：显式带 languageType 走 validateLanguageConfig，旧数组形态不受影响", async () => {
  await withTaskRepo(async ({ runDir }) => {
    const baseConfig = {
      tier: "core",
      testCommand: "",
      testExcludeArgs: "",
      attackCards: [],
      tierThresholds: { nodeCount: 9, layerCount: 9, newModuleCount: 9, requiredTouchFileCount: 9, caseCount: 9, e2eCaseCount: 9 },
      baselineCommit: "HEAD",
    };
    await atomicWriteJson(join(runDir, "config.json"), { ...baseConfig, languageType: "js-ts", testRunner: "nope" });
    const bad = collectIo();
    assert.equal(await runCli(["init"], bad.io), 1);
    assert.match(bad.err.join("\n"), /不在适配层 js-ts 声明的值域/);
    await atomicWriteJson(join(runDir, "config.json"), { ...baseConfig, languageType: "js-ts", testRunner: "node:test" });
    const good = collectIo();
    assert.equal(await runCli(["init"], good.io), 1);
    assert.ok(!good.err.join("\n").includes("不在适配层"), "合法 runner 不产生语言值域红项");
    assert.ok(!good.err.join("\n").includes("TYPECHECK_COMMANDS"), "单值 languageType 走适配层类型检查命令，不查旧 TYPECHECK_COMMANDS");
    await atomicWriteJson(join(runDir, "config.json"), { ...baseConfig, languageType: ["mjs"] });
    const legacy = collectIo();
    assert.equal(await runCli(["init"], legacy.io), 1);
    assert.ok(!legacy.err.join("\n").includes("不在适配层"), "旧数组形态不走新协议校验");
  });
});

const MODEL_TS_SOURCE = [
  "export const ORDER_STATES = ['draft', 'paid', 'shipped'] as const;",
  "export const CONTEXTS = [{ name: 'fulfillment', kind: 'core', memberEntities: ['Order'] }] as const;",
  "export interface Order { status: (typeof ORDER_STATES)[number]; total: number; }",
  "defineStateMachine({",
  "  id: 'orderLifecycle', ownerEntity: 'Order', stateField: 'status',",
  "  states: ORDER_STATES, initialState: 'draft',",
  "  transitions: [{ from: 'draft', to: 'paid', event: 'pay' }, { from: 'paid', to: 'shipped', event: 'ship' }],",
  "});",
  "",
].join("\n");

test("diagram：从样例 ts 源码产 artifacts/*.html（含模型与八面板标题、零 markdown），不依赖旧记录模型", async () => {
  await withTaskRepo(async ({ runDir, repoDir, home }) => {
    writeRepoFile(repoDir, "src/order.ts", MODEL_TS_SOURCE);
    const spawned = spawnCli(repoDir, home, ["diagram", "design", "order-v1"]);
    assert.equal(spawned.code, 0, "diagram 子进程应成功；stderr=" + spawned.stderr);
    const outPath = spawned.stdout.trim().split("\n").at(-1) || "";
    assert.ok(outPath.endsWith("/artifacts/domain-panorama-order-v1.html"), "返回 artifacts/ 下路径，实际 " + outPath);
    const html = readFileSync(outPath, "utf8");
    for (const text of ["Order", "orderLifecycle", "① 领域本体", "② 模块与职责", "③ 骨架统计", "④ 候选对比", "⑤ 规格测试清单", "⑥ 节点 ↔ 符号映射", "⑦ 风险与待裁决", "⑧ 证据入口"]) {
      assert.ok(html.includes(text), "HTML 应包含「" + text + "」");
    }
    /** @param {string} dir @returns {string[]} */
    const findMarkdown = (dir) => readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? findMarkdown(full) : name.endsWith(".md") ? [full] : [];
    });
    const mdFiles = findMarkdown(runDir);
    assert.deepEqual(mdFiles, [], "diagram 不得生成任何 markdown 报告文件");
    assert.equal(await runCli(["diagram", "outline", "no-record-needed"], collectIo().io), 0, "不依赖旧候选记录模型字段也出图");

    // 九项模型门禁反例：孤立状态 / 非法转移端点 → 判红退 1 且不产 HTML
    writeRepoFile(repoDir, "src/bad.ts", [
      "export interface Broken { status: string; }",
      "export const CTX_BAD = 1;",
      "defineStateMachine({",
      "  id: 'brokenSm', ownerEntity: 'Broken', stateField: 'status',",
      "  states: ['init', 'ghost'], initialState: 'nowhere',",
      "  transitions: [{ from: 'init', to: 'lost', event: 'go' }],",
      "});",
      "",
    ].join("\n"));
    const red = collectIo();
    assert.equal(await runCli(["diagram", "design", "broken-model"], red.io), 1);
    assert.match(red.err.join("\n"), /I2\.16 模型一致性红/);
    assert.equal(existsSync(join(runDir, "artifacts", "domain-panorama-broken-model.html")), false, "九项不过不产 HTML");
  });
});

test("cleanup-candidates：dry-run 不删文件、--apply 原子清理无后缀残留且产物可被 node import、默认不 git commit", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-cleanup-cli-"));
  /** @param {string[]} args */
  const git = (args) => spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "cleanup@example.invalid"]);
    git(["config", "user.name", "cleanup-test"]);
    writeRepoFile(repoDir, "foo__a.mjs", "export function foo__a(x) {\n  return x * 2;\n}\n");
    writeRepoFile(repoDir, "foo__b.mjs", "export function foo__b(x) {\n  return x * 3;\n}\n");
    writeRepoFile(repoDir, "foo__a.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { foo__a } from "./foo__a.mjs";\ntest("[行为规格] foo a doubles", () => { assert.equal(foo__a(2), 4); });\n');
    writeRepoFile(repoDir, "foo__b.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { foo__b } from "./foo__b.mjs";\ntest("[行为规格] foo b triples", () => { assert.equal(foo__b(2), 6); });\n');
    writeRepoFile(repoDir, "router.mjs", [
      'import { foo__a } from "./foo__a.mjs";',
      'import { foo__b } from "./foo__b.mjs";',
      'export function foo(x) {',
      '  const candidates = { a: foo__a, b: foo__b };',
      '  const selected = "a";',
      '  return candidates[selected](x);',
      '}',
      '',
    ].join("\n"));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "seed"]);
    const beforeHead = String(git(["rev-parse", "HEAD"]).stdout).trim();

    // 参数校验：缺 --candidate 或非法候选 id 退 2
    assert.equal(spawnCli(repoDir, repoDir, ["cleanup-candidates"]).code, 2);

    // 1. dry-run：打印预演但不删改任何文件、不产生 commit
    const dry = spawnCli(repoDir, repoDir, ["cleanup-candidates", "--candidate", "a", "--candidates", "a,b"]);
    assert.equal(dry.code, 0, "dry-run 应成功；stderr=" + dry.stderr);
    assert.match(dry.stdout, /预演（未写盘/);
    assert.match(dry.stdout, /将删除文件/);
    assert.match(dry.stdout, /foo__b\.mjs/);
    assert.match(dry.stdout, /后缀残留核对项/);
    for (const rel of ["foo__a.mjs", "foo__b.mjs", "foo__a.test.mjs", "foo__b.test.mjs", "router.mjs"]) {
      assert.ok(existsSync(join(repoDir, rel)), "dry-run 后文件仍在：" + rel);
    }
    assert.equal(existsSync(join(repoDir, "foo.test.mjs")), false, "dry-run 不写改名后文件");
    assert.equal(String(git(["rev-parse", "HEAD"]).stdout).trim(), beforeHead, "dry-run 不产生 commit");

    // 2. --apply：删落选与移位文件、写无后缀最终文件，后缀残留为零且不自动 commit
    const apply = spawnCli(repoDir, repoDir, ["cleanup-candidates", "--candidate", "a", "--candidates", "a,b", "--apply"]);
    assert.equal(apply.code, 0, "--apply 应成功；stdout=" + apply.stdout + " stderr=" + apply.stderr);
    assert.match(apply.stdout, /后缀残留为零，未自动 git commit/);
    assert.equal(existsSync(join(repoDir, "foo__b.mjs")), false, "落选 foo__b.mjs 被删");
    assert.equal(existsSync(join(repoDir, "foo__a.mjs")), false, "选中 foo__a.mjs 移位后原路径不残留");
    assert.ok(existsSync(join(repoDir, "foo.test.mjs")) && existsSync(join(repoDir, "router.mjs")), "去后缀文件已写入");
    assert.equal(String(git(["rev-parse", "HEAD"]).stdout).trim(), beforeHead, "未显式 --commit 不自动 commit");
    const testRun = spawnSync("node", ["--test", "foo.test.mjs"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(testRun.status, 0, "清理后 node --test 通过：" + testRun.stdout + testRun.stderr);
    const mod = await import("file://" + join(repoDir, "router.mjs"));
    assert.equal(mod.foo(5), 10, "最终产物可被 import 且选中候选行为正确");

    // 3. 不传 --candidates 时从文件名 __<后缀> 自动推断（另建两候选仓验证）
    const repo2 = mkdtempSync(join(tmpdir(), "trellis-cleanup-infer-"));
    try {
      writeRepoFile(repo2, "bar__a.mjs", "export function bar__a() { return 1; }\n");
      writeRepoFile(repo2, "bar__b.mjs", "export function bar__b() { return 2; }\n");
      writeRepoFile(repo2, "router.mjs", 'import { bar__a } from "./bar__a.mjs";\nimport { bar__b } from "./bar__b.mjs";\nexport function bar() {\n  const candidates = { a: bar__a, b: bar__b };\n  const selected = "a";\n  return candidates[selected]();\n}\n');
      const dryInfer = spawnCli(repo2, repo2, ["cleanup-candidates", "--candidate", "a"]);
      assert.equal(dryInfer.code, 0, "自动推断候选 dry-run 应成功；stderr=" + dryInfer.stderr);
      assert.match(dryInfer.stdout, /退役候选 b/);
      assert.ok(existsSync(join(repo2, "bar__b.mjs")), "推断 dry-run 仍不删文件");
    } finally {
      rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
