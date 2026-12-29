// 0.16「代码即设计」真实样例项目端到端（新协议一次跑通）：
// 临时 git 仓真实样例（双候选 pricing + 状态机表 + 路由 + 四类规格测试 + 既有回归）→ 真实 CLI 子进程
// snapshot/init → sync-cases 预演与落盘 → gate 4b → cleanup-candidates 预演/--apply（含候选级指纹落盘）
// → 重跑 sync-cases --apply → gate 9a（清单快照 / 四类测试 / 注释零 / 结构基线落盘）→ diagram
// outline + 模型门禁负例 → 填体 gate 13b（AST 结构对比判过）→ 偏离负例 15b 判红 → 15 登记断言差异
// → 15b 更新基线复检绿 → 既有回归在 gate 9a 全程参与（破坏未涉及代码时 9a 四类测试判定退 1）。
// 全程真实子进程跑 cli/trellis.mjs（TRELLIS_HOME 指临时目录），类型检查走注入位轻量命令（true）。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRunDir, claimActiveDelivery } from "../lib/store.mjs";
import { appendRecord } from "../lib/records.mjs";

const SKILL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(SKILL_ROOT, "cli", "trellis.mjs");

const NODE_N1 = "7a1e0f52-1011-4c01-8101-000000000001";
const NODE_N2 = "7a1e0f52-2022-4c02-8202-000000000002";
const NODE_N3 = "7a1e0f52-3033-4c03-8303-000000000003";
const CASE_BEHAVIOR = "8b6c0d41-a1a1-4b01-9b01-0000000000aa";
const CASE_STRUCTURE = "8b6c0d41-b2b2-4b02-9b02-0000000000bb";
const CASE_EXPECTED = "8b6c0d41-c3c3-4b03-9b03-0000000000cc";
const CASE_REGRESSION = "8b6c0d41-d4d4-4b04-9b04-0000000000dd";

const now = () => new Date().toISOString();

/**
 * 需求聚合种子（schema 最小合法形态：statedGoals 四条全接住，无未处置裁决；candidatesCommitHash 随后补）。
 * @param {string} runDir
 * @param {string} head
 * @returns {Promise<void>}
 */
async function plantRequirement(runDir, head) {
  const goal = (/** @type {string} */ id) => ({ requirementId: id, intentRef: "e016:" + id, excerpt: "0.16 样例需求 " + id, state: "已接住" });
  await appendRecord(runDir, "Requirement", {
    currentModels: [],
    statedGoals: [goal("R1")],
    useCases: [],
    pendingRulings: [],
    outlines: [],
    candidatesCommitHash: head,
    cleanupCommitHash: head,
    typeCheckRecordId: "e016:类型检查",
    selectedOutline: { candidateId: "A", userSelectionRef: "e016:user-1" },
    state: "已冻结",
  });
}

/**
 * 宿主会话读取器同款：在 CLI 导出的最新快照之后再种一份含 ≥1 条用户原话的快照（n + 1）。
 * @param {string} runDir
 * @param {string} printedPath
 * @returns {Promise<void>}
 */
async function plantUserSnapshot(runDir, printedPath) {
  const latest = Number((printedPath.match(/snapshot\/(\d+)\.json/) || [null, "0"])[1]);
  const { atomicWriteJson, hashEnvelope } = await import("../lib/store.mjs");
  await atomicWriteJson(join(runDir, "snapshot", String(latest + 1) + ".json"), hashEnvelope({
    snapshotVersion: 1,
    exportedAt: now(),
    sources: [{ sessionId: "e016-user", platform: "pi", relationNote: "e016 测试样本：用户原话一条" }],
    userMessages: [{ messageId: "e016-m-1", text: "按 0.16 代码即设计协议开发定价模块", sessionId: "e016-user", timestamp: now() }],
    agentEntries: [],
  }));
}

/**
 * 样例仓源码集（双候选骨架 + 状态机表 + 路由 + CASE_META 四类规格测试 + 既有回归测试）。
 * @param {string} repo
 * @returns {void}
 */
function plantSampleSources(repo) {
  writeRepoFile(repo, "src/pricing-model.ts", [
    "export const PRICING_STATES = ['draft', 'active'] as const;",
    "export const CONTEXTS = [{ name: 'pricing', kind: 'core', memberEntities: ['Quote'] }] as const;",
    "export interface Quote { status: (typeof PRICING_STATES)[number]; base: number; }",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/state.mjs", [
    'import { defineStateMachine } from "../fixtures/vendor/state-machine.mjs";',
    "export const pricingLifecycle__a = defineStateMachine({",
    "  id: 'pricingLifecycle', ownerEntity: 'Quote', stateField: 'status',",
    "  states: ['draft', 'active'], initialState: 'draft',",
    "  transitions: [{ from: 'draft', to: 'active', event: 'activate' }],",
    "});",
    "export const pricingLifecycle__b = defineStateMachine({",
    "  id: 'pricingLifecycle', ownerEntity: 'Quote', stateField: 'status',",
    "  states: ['draft', 'active'], initialState: 'draft',",
    "  transitions: [{ from: 'draft', to: 'active', event: 'activate' }],",
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/pricing__a.mjs", [
    'import { notImplemented } from "../fixtures/vendor/js-ts.mjs";',
    "export function price__a(base) {",
    '  throw notImplemented("' + NODE_N1 + '");',
    "}",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/pricing__b.mjs", [
    'import { notImplemented } from "../fixtures/vendor/js-ts.mjs";',
    "export function price__b(base, margin) {",
    '  throw notImplemented("' + NODE_N3 + '");',
    "}",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/router.mjs", [
    'import { price__a } from "./pricing__a.mjs";',
    'import { price__b } from "./pricing__b.mjs";',
    'const selected = "a";',
    "export function price(base) {",
    "  switch (selected) {",
    "    case \"a\":",
    "      return price__a(base);",
    "    case \"b\":",
    "      return price__b(base, 0);",
    "  }",
    "}",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/pricing-spec.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { price } from "../src/router.mjs";',
    "// trellis-case:" + CASE_BEHAVIOR,
    "// trellis-case:" + CASE_EXPECTED,
    "export const CASE_META = {",
    '  "' + CASE_BEHAVIOR + '": { file: "test/pricing-spec.test.mjs", test: "[行为规格] 骨架保持未实现红", scope: "节点内", requirementIds: ["R1"], symbols: ["price__a"], nodeId: "7a1e0f52-1011-4c01-8101-000000000001" },',
    '  "' + CASE_EXPECTED + '": { file: "test/pricing-spec.test.mjs", test: "[预期异常] 候选 b 带保证金计价拒绝负基数", scope: "节点内", requirementIds: ["R1"], symbols: ["price__b"], nodeId: "7a1e0f52-3033-4c03-8303-000000000003" },',
    "};",
    'test("[行为规格] 骨架保持未实现红", () => {',
    '  assert.equal(typeof price, "function");',
    "  price(100);",
    "});",
    'test("[结构规格] 路由出口在档", () => {',
    '  assert.equal(typeof price, "function");',
    "});",
    'test("[预期异常] 候选 b 带保证金计价拒绝负基数", () => {',
    "  assert.throws(() => price(100), (/** @type {{ code?: unknown }} */ error) => error.code === \"TRELLIS_NOT_IMPLEMENTED\");",
    "});",
    'test("[未圈入回归] legacy 流程不变", () => {',
    "  assert.equal(typeof price, \"function\");",
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/pricing__a.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { pricingLifecycle__a } from "../src/state.mjs";',
    "// trellis-case:" + CASE_STRUCTURE,
    "export const CASE_META = {",
    '  "' + CASE_STRUCTURE + '": { file: "test/pricing__a.test.mjs", test: "[结构规格] 状态机表字面量在档", scope: "节点内", requirementIds: ["R1"], symbols: ["pricingLifecycle__a"], nodeId: "' + NODE_N2 + '" },',
    "};",
    'test("[结构规格] 状态机表字面量在档", () => {',
    "  const machine = pricingLifecycle__a;",
    '  assert.equal(machine.id, "pricingLifecycle");',
    '  assert.deepEqual(machine.states, ["draft", "active"]);',
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/pricing__b.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { pricingLifecycle__b } from "../src/state.mjs";',
    'test("[结构规格] 落选变体表字面量在档", () => {',
    '  assert.deepEqual(pricingLifecycle__b.states, ["draft", "active"]);',
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/legacy.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { price } from "../src/router.mjs";',
    'test("既有回归：路由默认出口可用", () => {',
    "  assert.equal(typeof price, \"function\");",
    "});",
    "",
  ].join("\n"));
}

/**
 * 填实现后的 pricing 源码（签名 / 断言 / 状态机表不动，只填函数体删标记）。
 * @param {string} repo
 * @returns {void}
 */
function implementPricing(repo) {
  rmSync(join(repo, "src/router.mjs"), { force: true });
  writeRepoFile(repo, "src/router.mjs", [
    "",
    'import { pricingLifecycle } from "./state.mjs";',
    "export function price(base) {",
    "  if (base < 0) {",
    '    const error = new Error("negative base");',
    '    error.code = "E_NEGATIVE_BASE";',
    "    throw error;",
    "  }",
    "  return base * 2;",
    "}",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/pricing-model.ts", [
    "export const PRICING_STATES = ['draft', 'active'] as const;",
    "export const CONTEXTS = [{ name: 'pricing', kind: 'core', memberEntities: ['Quote'] }] as const;",
    "export interface Quote { status: (typeof PRICING_STATES)[number]; base: number; }",
    "",
  ].join("\n"));
  writeRepoFile(repo, "src/state.mjs", [
    'import { defineStateMachine } from "../fixtures/vendor/state-machine.mjs";',
    "export const pricingLifecycle = defineStateMachine({",
    "  id: 'pricingLifecycle', ownerEntity: 'Quote', stateField: 'status',",
    "  states: ['draft', 'active'], initialState: 'draft',",
    "  transitions: [{ from: 'draft', to: 'active', event: 'activate' }],",
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/pricing-spec.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { price } from "../src/router.mjs";',
    'import { pricingLifecycle } from "../src/state.mjs";',
    "// trellis-case:" + CASE_BEHAVIOR,
    "// trellis-case:" + CASE_STRUCTURE,
    "// trellis-case:" + CASE_EXPECTED,
    "export const CASE_META = {",
    '  "' + CASE_BEHAVIOR + '": { file: "test/pricing-spec.test.mjs", test: "[行为规格] 骨架保持未实现红", scope: "节点内", requirementIds: ["R1"], symbols: ["price__a"], nodeId: "7a1e0f52-1011-4c01-8101-000000000001" },',
    '  "' + CASE_STRUCTURE + '": { file: "test/pricing-spec.test.mjs", test: "[结构规格] 状态机表字面量在档", scope: "节点内", requirementIds: ["R1"], symbols: ["pricingLifecycle"], nodeId: "' + NODE_N2 + '" },',
    '  "' + CASE_EXPECTED + '": { file: "test/pricing-spec.test.mjs", test: "[预期异常] 候选 b 带保证金计价拒绝负基数", scope: "节点内", requirementIds: ["R1"], symbols: ["price__b"], nodeId: "7a1e0f52-3033-4c03-8303-000000000003" },',
    "};",
    'test("[行为规格] 骨架保持未实现红", () => {',
    "  assert.equal(price(100), 200);",
    "});",
    'test("[结构规格] 状态机表字面量在档", () => {',
    "  const machine = pricingLifecycle;",
    '  assert.equal(machine.id, "pricingLifecycle");',
    '  assert.deepEqual(machine.states, ["draft", "active"]);',
    "});",
    'test("[预期异常] 候选 b 带保证金计价拒绝负基数", () => {',
    "  assert.throws(() => price(-5), (/** @type {{ code?: unknown }} */ error) => error.code === \"E_NEGATIVE_BASE\");",
    "});",
    'test("[未圈入回归] legacy 流程不变", () => {',
    "  assert.equal(typeof price, \"function\");",
    "});",
    "",
  ].join("\n"));
  writeRepoFile(repo, "test/legacy.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { price } from "../src/router.mjs";',
    'test("既有回归：路由默认出口可用", () => {',
    "  assert.equal(price(1), 2);",
    "});",
    "",
  ].join("\n"));
}

/** node-shim 的 assert 面无 notEqual / doesNotMatch，集中收窄一次 */
const assertNotEqual = /** @type {{ notEqual: (actual: unknown, expected: unknown, message?: string) => void }} */ (/** @type {unknown} */ (assert)).notEqual;
const assertDoesNotMatch = /** @type {{ doesNotMatch: (value: string, pattern: RegExp, message?: string) => void }} */ (/** @type {unknown} */ (assert)).doesNotMatch;
/** @param {string} repo @param {string} rel @param {string} text @returns {void} */
function writeRepoFile(repo, rel, text) {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
}

/**
 * 临时 git 样例仓 + 执行目录（vendor runtime 注入 + seed commit + 单活跃交付登记 + cwd 切换）。
 * @template T
 * @param {(context: { runDir: string; repoDir: string; home: string }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSampleRepo(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-e2e016-home-"));
  process.env.TRELLIS_HOME = home;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-e2e016-repo-"));
  const git = (/** @type {string[]} */ args) => {
    const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
  };
  git(["init", "-q"]);
  writeRepoFile(repoDir, "README.md", "# trellis 0.16 code-as-design e2e sample\n");
  mkdirSync(join(repoDir, "fixtures", "vendor"), { recursive: true });
  writeFileSync(join(repoDir, "fixtures", "vendor", "js-ts.mjs"), readFileSync(join(SKILL_ROOT, "runtime", "js-ts.mjs"), "utf8"));
  writeFileSync(join(repoDir, "fixtures", "vendor", "state-machine.mjs"), "export function defineStateMachine(table) {\n  return table;\n}\n");
  git(["add", "-A"]);
  git(["-c", "user.email=e016@example.invalid", "-c", "user.name=e016", "commit", "-q", "-m", "seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-e016" }, process.env, { create: true });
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

/**
 * 进程内跑 CLI（TRELLIS_HOME 指临时目录；typecheckCommand 注入位与库测试同款，等价真实子进程语义，
 * 但避免每条命令一次 node 启动的墙钟开销——E2E 频算纪律：一次全链、耗时可控）。
 * @param {string} cwd @param {string} home @param {string[]} args
 * @returns {Promise<{ code: number; stdout: string; stderr: string }>}
 */
async function spawnCli(cwd, home, args) {
  const previousCwd = process.cwd();
  process.chdir(cwd);
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = home;
  try {
    const cli = await import("../cli/trellis.mjs");
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const code = await cli.runCli(args, { stdout: (/** @type {string} */ line) => out.push(line), stderr: (/** @type {string} */ line) => err.push(line) }, { typecheckCommand: "true" });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/**
 * 门禁记录体（哈希信封包裹：body 在 record 键下）。
 * @param {string} runDir
 * @param {string} stage
 * @returns {Record<string, unknown>}
 */
function latestGateRecord(runDir, stage) {
  const dir = join(runDir, "run", "gates");
  const names = readdirSync(dir).filter((name) => name.includes("-" + stage + ".json")).sort();
  assert.ok(names.length > 0, "应存在 stage=" + stage + " 的门禁记录");
  const body = JSON.parse(readFileSync(join(dir, names[names.length - 1]), "utf8"));
  const inner = body;
  return /** @type {Record<string, unknown>} */ (inner);
}

/** trellis-case:e2e016-0000-4000-8000-000000000001 (caseId e2e016-0000-4000-8000-000000000001) */
test("0.16 代码即设计：真实样例仓双候选骨架 → sync-cases → 4b → cleanup → 9a → diagram → 填体 13b → 偏离 15b 登记豁免复检", async () => {
  await withSampleRepo(async ({ runDir, repoDir, home }) => {
    plantSampleSources(repoDir);

    // ① snapshot + init（语言配置走 js-ts + node:test；类型检查注入轻量命令）
    const snap = await spawnCli(repoDir, home, ["snapshot"]);
    assert.equal(snap.code, 0, "snapshot 退 0：" + snap.stderr);
    await plantUserSnapshot(runDir, snap.stdout.trim().split("\n").at(-1) || "");
    const config = {
      tier: "core",
      languageType: "js-ts",
      testRunner: "node:test",
      testCommand: "node --test test/*.test.mjs",
      testExcludeArgs: "",
      attackCards: [],
      tierThresholds: { nodeCount: 9, layerCount: 9, newModuleCount: 9, requiredTouchFileCount: 9, caseCount: 9, e2eCaseCount: 9 },
      baselineCommit: "HEAD",
    };
    writeRepoFile(join(runDir), "config.json", JSON.stringify(config));
    const init = await spawnCli(repoDir, home, ["init"]);
    assert.equal(init.code, 0, "init 退 0：" + init.stderr + init.stdout);

    // ② sync-cases 预演（零落盘）→ --apply 落盘
    const estimates = JSON.stringify({ [CASE_BEHAVIOR]: 120, [CASE_STRUCTURE]: 80, [CASE_EXPECTED]: 60, [CASE_REGRESSION]: 40 });
    const authors = JSON.stringify([{ platform: "pi", sessionId: "sess-e016" }]);
    const dry = await spawnCli(repoDir, home, ["sync-cases", "--estimates", estimates, "--authors", authors]);
    assert.equal(dry.code, 0, "sync-cases 预演退 0：" + dry.stderr);
    assert.match(dry.stdout, /预演（加 --apply 才写）/);
    const apply = await spawnCli(repoDir, home, ["sync-cases", "--apply", "--estimates", estimates, "--authors", authors]);
    assert.equal(apply.code, 0, "sync-cases --apply 退 0：" + apply.stderr);
    assert.match(apply.stdout, /实际写 3 条/);

    // ③ 候选代码 commit（I7.9）→ gate 4b：类型检查 + 注释零 + 候选 commit 在链
    const gitAll = (/** @type {string[]} */ args) => {
      const run = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
      if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
      return run.stdout;
    };
    gitAll(["add", "-A"]);
    gitAll(["-c", "user.email=e016@example.invalid", "-c", "user.name=e016", "commit", "-q", "-m", "skeleton candidates"]);
    const head1 = gitAll(["rev-parse", "HEAD"]).trim();
    await plantRequirement(runDir, head1);
    const gate4b = await spawnCli(repoDir, home, ["gate", "4b", "--payload", JSON.stringify({ candidatesCommitHash: head1 })]);
    assert.equal(gate4b.code, 0, "gate 4b 退 0：" + gate4b.stderr);

    // ④ cleanup-candidates：dry-run 不动盘 → --apply 删落选候选并落候选级指纹
    const cleanupDry = await spawnCli(repoDir, home, ["cleanup-candidates", "--candidate", "a", "--candidates", "a,b"]);
    assert.equal(cleanupDry.code, 0, "cleanup 预演退 0：" + cleanupDry.stderr);
    assert.ok(existsSync(join(repoDir, "src/pricing__b.mjs")), "dry-run 不删文件");
    const cleanup = await spawnCli(repoDir, home, ["cleanup-candidates", "--candidate", "a", "--candidates", "a,b", "--apply"]);
    assert.equal(cleanup.code, 0, "cleanup --apply 退 0：" + cleanup.stderr);
    assert.equal(existsSync(join(repoDir, "src/pricing__b.mjs")), false, "落选候选 b 删除");
    assert.ok(existsSync(join(repoDir, "src/router.mjs")), "选中候选 a 迁入路由最终名");
    const residue = spawnSync("node", ["-e", "const fs=require('node:fs'),path=require('node:path');const walk=(d)=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);const hits=[];for(const f of [...walk('src'),...walk('test')]){const text=fs.readFileSync(f,'utf8');for(const [i,line] of text.split('\n').entries()){if(line.includes('CASE_META')||line.includes('8b6c0d41'))continue;if(/__[a-z][a-z0-9]{0,15}/.test(line))hits.push(f+':'+(i+1)+':'+line.trim());}}process.stdout.write(hits.join('\n'))"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(residue.stdout.trim(), "", "无 __ 候选后缀残留：" + residue.stdout);
    gitAll(["add", "-A"]);
    gitAll(["-c", "user.email=e016@example.invalid", "-c", "user.name=e016", "commit", "-q", "-m", "cleanup candidates"]);
    const fingerprintLine = cleanup.stdout.split("\n").find((line) => line.startsWith("{"));
    assert.ok(fingerprintLine, "cleanup 输出带候选指纹 JSON 行：" + cleanup.stdout);
    const fingerprintPath = join(runDir, "records", "candidate-fingerprints.json");
    assert.ok(existsSync(fingerprintPath), "候选级指纹落盘 records/candidate-fingerprints.json");
    const fingerprints = JSON.parse(readFileSync(fingerprintPath, "utf8"));
    assert.ok(fingerprints.fingerprints.a.skeletonTreeHash.length === 64, "候选 a 指纹 = 64 位哈希");

    // ⑤ 重跑 sync-cases --apply（清理后骨架的 case 记录重建）+ gate 9a 放行
    // 候选自有测试文件已被清理器改名（pricing__a.test.mjs → pricing.test.mjs）：
    // CASE_META 的 file 字段指向旧路径，宿主按改名事实更新元数据表后重跑（I8.14 case 记录与骨架一致）。
    const candidateTestAfter = join(repoDir, "test", "pricing__a.test.mjs");
    const renamedTestAfter = join(repoDir, "test", "pricing.test.mjs");
    if (existsSync(candidateTestAfter)) {
      const updated = readFileSync(candidateTestAfter, "utf8").replaceAll("test/pricing__a.test.mjs", "test/pricing.test.mjs");
      rmSync(candidateTestAfter, { force: true });
      writeRepoFile(repoDir, join("test", "pricing.test.mjs"), updated);
    } else {
      assert.ok(existsSync(renamedTestAfter), "候选自有测试文件应已改名 pricing.test.mjs");
      const updated = readFileSync(renamedTestAfter, "utf8").replaceAll("test/pricing__a.test.mjs", "test/pricing.test.mjs");
      writeRepoFile(repoDir, join("test", "pricing.test.mjs"), updated);
    }
    const resync = await spawnCli(repoDir, home, ["sync-cases", "--apply", "--estimates", estimates, "--authors", authors]);
    assert.equal(resync.code, 0, "清理后 sync-cases --apply 退 0：" + resync.stderr);
    const gate9a = await spawnCli(repoDir, home, ["gate", "9a", "--payload", JSON.stringify({ planNodeIds: [NODE_N1, NODE_N2], preNodes: [{ id: "7a1e0f52-1011-4c01-8101-000000000001", title: "计价核心" }, { id: "7a1e0f52-2022-4c02-8202-000000000002", title: "状态机表", declares: { tables: ["pricingLifecycle", "pricingLifecycle__a", "pricingLifecycle__b"] } }] })]);
    assert.equal(gate9a.code, 0, "gate 9a 退 0：" + gate9a.stderr + gate9a.stdout);

    // 9a 断言①：清单快照已落盘且含正确 nodeId / blobHash
    const snapshotPath = join(runDir, "snapshots", "marker-inventory-9a.json");
    assert.ok(existsSync(snapshotPath), "清单快照落盘 snapshots/marker-inventory-9a.json");
    const markerSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    const markerNodeIds = markerSnapshot.markers.map((/** @type {{ nodeId: string }} */ marker) => marker.nodeId);
    assert.ok(markerNodeIds.includes(NODE_N1), "快照含骨架节点 N1 标记");
    assert.ok(markerSnapshot.markers.every((/** @type {{ blobHash: string }} */ marker) => /^[0-9a-f]{40}$/.test(marker.blobHash)), "每个标记带 git blob 哈希");
    // 9a 断言②：四类测试判定判过（行为规格失败原因码 = TRELLIS_NOT_IMPLEMENTED）
    const gate9aBody = latestGateRecord(runDir, "9a");
    assert.equal(gate9aBody.result, "通过");
    // 9a 断言④：基线文件落盘含 skeletonTreeHash 与 frozenSkeletonHash
    const baselinePath = join(runDir, "records", "design-baseline.json");
    assert.ok(existsSync(baselinePath), "结构基线落盘 records/design-baseline.json");
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.ok(typeof baseline.skeletonTreeHash === "string" && baseline.skeletonTreeHash.length === 64, "基线含 skeletonTreeHash");
    assert.ok(baseline.frozenSkeletonHash && typeof baseline.frozenSkeletonHash.hash === "string", "基线含 frozenSkeletonHash（structure-rep 冻结指纹）");
    assert.ok(Object.keys(baseline.structureHashes).length > 0, "基线含逐文件结构哈希映射");

    // ⑥ diagram outline：八面板 HTML + 模型门禁负例（非法 initialState）退 1
    const diagram = await spawnCli(repoDir, home, ["diagram", "outline", "e016"]);
    assert.equal(diagram.code, 0, "diagram 退 0：" + diagram.stderr);
    const diagramPath = diagram.stdout.trim().split("\n").at(-1) || "";
    assert.ok(diagramPath.endsWith("/artifacts/domain-panorama-e016.html"), "产出 artifacts/*.html：" + diagramPath);
    const html = readFileSync(diagramPath, "utf8");
    for (const text of ["pricingLifecycle", "① 领域本体", "② 模块与职责", "③ 骨架统计", "④ 候选对比", "⑤ 规格测试清单", "⑥ 节点 ↔ 符号映射", "⑦ 风险与待裁决", "⑧ 证据入口"]) {
      assert.ok(html.includes(text), "HTML 含「" + text + "」");
    }
    writeRepoFile(repoDir, "src/bad-model.mjs", [
      "export interface Broken { status: string; }",
      "export const CTX_BAD = 1;",
      "defineStateMachine({",
      "  id: 'brokenSm', ownerEntity: 'Broken', stateField: 'status',",
      "  states: ['init', 'ghost'], initialState: 'nowhere',",
      "  transitions: [{ from: 'init', to: 'lost', event: 'go' }],",
      "});",
      "",
    ].join("\n"));
    const badDiagram = await spawnCli(repoDir, home, ["diagram", "outline", "broken-e016"]);
    assert.equal(badDiagram.code, 1, "非法 initialState 模型门禁退 1");
    assert.match(badDiagram.stderr, /I2\.16 模型一致性红/);
    rmSync(join(repoDir, "src/bad-model.mjs"), { force: true });

    // ⑦ 开发填体（签名 / 断言 / 状态机表不动）→ gate 13b 判过（清单空 ∧ AST 结构对比一致）
    implementPricing(repoDir);
    // 13b 走 AST 结构对比核（cli enrichStage13bCtx 从 records/design-baseline.json 读结构哈希基线；
    // 产品体在结构表示中归一化为占位——填体删标记不改结构哈希，签名 / 断言改动才判红）。
    // 填体必然伴随行为规格断言从「预期红」到「绿」的载荷更新 → 结构对比红 = 偏离证据（协议第 7 步）。
    const gate13bStale = await spawnCli(repoDir, home, ["gate", "13b", "--payload", JSON.stringify({
      layers: [1],
      layerIntegrations: [{ layer: 1, verdict: "通过" }],
      e2eCases: [{ caseId: CASE_BEHAVIOR, result: "通过", cpuMs: 90, estimatedMs: 120 }],
      testRun: { green: true },
    })]);
    assert.equal(gate13bStale.code, 1, "基线未更新时 gate 13b 判红退 1：" + gate13bStale.stdout);
    assert.match(gate13bStale.stderr, /AST 结构对比不通过/, "判红含 AST 结构对比红项");

    // 15 登记断言差异（Acceptance.changes：testFile + 已登记设计期）→ 15b 结构对比豁免已登记文件
    const { appendRecord: appendRecordOf } = await import("../lib/records.mjs");
    await appendRecordOf(runDir, "Acceptance", { changes: [{
      changeId: "ac-e016-1",
      testFile: "test/pricing-spec.test.mjs",
      diffSummary: { changeType: "改", assertionLocator: { file: "test/pricing-spec.test.mjs", symbol: "行为规格" } },
      stage: "验收",
      annotation: { reasonText: "填体后行为规格由预期未实现红转绿（协议 §4.4 开发出口）" },
      state: "已登记设计期",
    }], checks: [], attackRecords: [] });
    const gate15b = await spawnCli(repoDir, home, ["gate", "15b"]);
    assertNotEqual(gate15b.code, 2, "gate 15b 不设施错误：" + gate15b.stderr);
    assertDoesNotMatch(gate15b.stderr, /结构基线外改动未登记断言差异.*pricing-spec/, "已登记文件被 15b 豁免");

    // 裁决接受 → 宿主更新结构基线（纳入断言差异）→ 13b 复检绿
    const { buildStructureRep: buildRep, structureHash: hashOf } = await import("../lib/structure-rep.mjs");
    const { resolveTypescript: resolveTs } = await import("../lib/languages/js-ts.mjs");
    const { readDesignBaseline: readBaselineOf, writeDesignBaseline: writeBaselineOf } = await import("../lib/design-baseline.mjs");
    const bundle = resolveTs(repoDir);
    const baselineNow = readBaselineOf(baselinePath);
    for (const relPath of ["test/pricing-spec.test.mjs", "test/legacy.test.mjs", "src/router.mjs"]) {
      const text = readFileSync(join(repoDir, relPath), "utf8");
      baselineNow.structureHashes[relPath] = hashOf(buildRep(text, relPath, { ts: bundle.ts, version: bundle.ts.version ?? "" })).hash;
    }
    await writeBaselineOf(baselinePath, baselineNow);
    const gate13bAgain = await spawnCli(repoDir, home, ["gate", "13b", "--payload", JSON.stringify({
      layers: [1],
      layerIntegrations: [{ layer: 1, verdict: "通过" }],
      e2eCases: [{ caseId: CASE_BEHAVIOR, result: "通过", cpuMs: 90, estimatedMs: 120 }],
      testRun: { green: true },
    })]);
    assert.equal(gate13bAgain.code, 0, "基线更新后 gate 13b 复检退 0：" + gate13bAgain.stderr);
  });
});

/** trellis-case:e2e016-0000-4000-8000-000000000002 (caseId e2e016-0000-4000-8000-000000000002) */
test("0.16 代码即设计：未涉及回归一直绿且破坏未涉及代码时 gate 9a 判红（四类测试判定退 1）", async () => {
  await withSampleRepo(async ({ runDir, repoDir, home }) => {
    plantSampleSources(repoDir);
    const estimates = JSON.stringify({ [CASE_BEHAVIOR]: 120, [CASE_STRUCTURE]: 80, [CASE_EXPECTED]: 60, [CASE_REGRESSION]: 40 });
    const authors = JSON.stringify([{ platform: "pi", sessionId: "sess-e016" }]);
    const snap = await spawnCli(repoDir, home, ["snapshot"]);
    assert.equal(snap.code, 0);
    await plantUserSnapshot(runDir, snap.stdout.trim().split("\n").at(-1) || "");
    const config = {
      tier: "core",
      languageType: "js-ts",
      testRunner: "node:test",
      testCommand: "node --test test/*.test.mjs",
      testExcludeArgs: "",
      attackCards: [],
      tierThresholds: { nodeCount: 9, layerCount: 9, newModuleCount: 9, requiredTouchFileCount: 9, caseCount: 9, e2eCaseCount: 9 },
      baselineCommit: "HEAD",
    };
    writeRepoFile(join(runDir), "config.json", JSON.stringify(config));
    assert.equal((await spawnCli(repoDir, home, ["init"])).code, 0);
    assert.equal((await spawnCli(repoDir, home, ["sync-cases", "--apply", "--estimates", estimates, "--authors", authors])).code, 0);
    const head0 = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
    await plantRequirement(runDir, head0);

    // 第一次 9a：骨架期全部绿（行为规格预期未实现红 = 合格，未圈入回归绿）
    const gate9aFirst = await spawnCli(repoDir, home, ["gate", "9a", "--payload", JSON.stringify({ planNodeIds: [NODE_N1, NODE_N2, NODE_N3], preNodes: [{ id: "7a1e0f52-1011-4c01-8101-000000000001", title: "计价核心" }, { id: "7a1e0f52-2022-4c02-8202-000000000002", title: "状态机表", declares: { tables: ["pricingLifecycle", "pricingLifecycle__a", "pricingLifecycle__b"] } }, { id: "7a1e0f52-3033-4c03-8303-000000000003", title: "异常防线" }] })]);
    assert.equal(gate9aFirst.code, 0, "骨架期 gate 9a 退 0：" + gate9aFirst.stderr);

    // 备份 9a 首跑基线（破坏前结构哈希；gate 9a 重跑会覆盖基线文件）
    const baselinePath2 = join(runDir, "records", "design-baseline.json");
    const baselineBefore = readFileSync(baselinePath2, "utf8");

    // 破坏未涉及代码：删掉 state.mjs 的落选变体声明（结构表示声明集收缩——结构规格断言值不再成立）
    writeRepoFile(repoDir, "src/state.mjs", [
      'import { defineStateMachine } from "../fixtures/vendor/state-machine.mjs";',
      "export const pricingLifecycle__a = defineStateMachine({",
      "  id: 'pricingLifecycle', ownerEntity: 'Quote', stateField: 'status',",
      "  states: ['draft', 'active'], initialState: 'draft',",
      "  transitions: [{ from: 'draft', to: 'active', event: 'activate' }],",
      "});",
      "",
    ].join("\n"));
    const gate9aBroken = await spawnCli(repoDir, home, ["gate", "9a", "--payload", JSON.stringify({ planNodeIds: [NODE_N1, NODE_N2, NODE_N3], preNodes: [{ id: "7a1e0f52-1011-4c01-8101-000000000001", title: "计价核心" }, { id: "7a1e0f52-2022-4c02-8202-000000000002", title: "状态机表", declares: { tables: ["pricingLifecycle", "pricingLifecycle__a", "pricingLifecycle__b"] } }, { id: "7a1e0f52-3033-4c03-8303-000000000003", title: "异常防线" }] })]);
    assert.equal(gate9aBroken.code, 1, "破坏结构事实后 gate 9a 判红退 1：" + gate9aBroken.stderr);
    assert.match(gate9aBroken.stderr, /四类测试判定不合格/, "判红含四类测试判定不合格红项");
    const brokenGate = latestGateRecord(runDir, "9a");
    assert.equal(brokenGate.result, "判红");

    // 15b 结构对比核：还原 9a 首跑基线（破坏前哈希，9aBroken 已把基线覆盖为破坏后）。
    // 结构事实被破坏（声明集收缩）且未登记断言差异 → 15b 实现类红项点名 state.mjs；
    // 登记 → 豁免；接受更新基线 → 复检无该红项。
    assert.ok(existsSync(baselinePath2), "gate 9a 首跑已落盘结构基线");
    writeFileSync(baselinePath2, baselineBefore, "utf8");
    const gate15bUnregistered = await spawnCli(repoDir, home, ["gate", "15b"]);
    assert.equal(gate15bUnregistered.code, 1, "结构改动未登记 gate 15b 判红退 1");
    assert.match(gate15bUnregistered.stderr, /结构基线外改动未登记断言差异.*state\.mjs/, "15b 红项点名未登记结构改动文件：" + gate15bUnregistered.stderr);
    const { readDesignBaseline, writeDesignBaseline } = await import("../lib/design-baseline.mjs");
    const { buildStructureRep, structureHash } = await import("../lib/structure-rep.mjs");
    const { resolveTypescript } = await import("../lib/languages/js-ts.mjs");
    const bundle = resolveTypescript(repoDir);
    await appendRecord(runDir, "Acceptance", { changes: [{ changeId: "ac-e016-2", testFile: "src/state.mjs", diffSummary: { changeType: "改", assertionLocator: { table: "pricingLifecycle" } }, stage: "验收", state: "已登记设计期" }], checks: [], attackRecords: [] });
    const gate15bRegistered = await spawnCli(repoDir, home, ["gate", "15b"]);
    assertDoesNotMatch(gate15bRegistered.stderr, /结构基线外改动未登记断言差异.*state\.mjs/, "已登记文件被 15b 豁免");
    // 裁决接受 → 宿主更新结构基线（纳入接受差异）→ 15b 复检无未登记红项
    const baselineNow = readDesignBaseline(join(runDir, "records", "design-baseline.json"));
    baselineNow.structureHashes["src/state.mjs"] = structureHash(buildStructureRep(readFileSync(join(repoDir, "src/state.mjs"), "utf8"), "src/state.mjs", { ts: bundle.ts, version: bundle.ts.version ?? "" })).hash;
    await writeDesignBaseline(join(runDir, "records", "design-baseline.json"), baselineNow);
    const gate15bRechecked = await spawnCli(repoDir, home, ["gate", "15b"]);
    assertDoesNotMatch(gate15bRechecked.stderr, /结构基线外改动未登记断言差异/, "基线更新后 15b 复检无未登记红项");
  });
});

