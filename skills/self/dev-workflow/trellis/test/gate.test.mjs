import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli/trellis.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, resolveRunDir } from "../lib/store.mjs";
import { appendRecord } from "../lib/records.mjs";
import { currentHead } from "../lib/git.mjs";
import { runCaseProcess, resourceKeysConflict } from "../lib/executor.mjs";

const REPO_DIR = process.cwd();
const NOW = () => new Date().toISOString();
const LIGHT_TYPECHECK = { typecheckCommand: "true" };
const FAILING_TYPECHECK = { typecheckCommand: "false" };
const SAMPLE_CASE_ID = "3f2a9c1e-7b4d-4e8a-9c6d-1b2c3d4e5f60";

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-gate-home-"));
  try {
    const { runDir } = await resolveRunDir({ repoDir: REPO_DIR, branch: "main", delivery: "d-gate" }, process.env, { create: true });
    await claimActiveDelivery(REPO_DIR, { runDir, branch: "main", createdAt: NOW() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    mkdirSync(join(runDir, "state"), { recursive: true });
    return await fn(runDir);
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withBrokenHome(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const blocker = join(mkdtempSync(join(tmpdir(), "trellis-broken-home-")), "not-a-dir");
  writeFileSync(blocker, "");
  process.env.TRELLIS_HOME = join(blocker, "home");
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/**
 * @param {string[]} argv
 * @param {number} expectedCode
 * @param {RegExp} [pattern]
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<string>}
 */
async function cli(argv, expectedCode, pattern, options) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(argv, { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) }, options);
  const text = out.join("\n") + err.join("\n");
  assert.equal(code, expectedCode, argv.join(" ") + " 的退出码");
  if (pattern) assert.match(text, pattern, argv.join(" ") + " 的输出");
  return text;
}

/**
 * @param {string} runDir
 * @param {Array<[string, string, string, string]>} steps
 */
async function appendLog(runDir, steps) {
  const file = join(runDir, "log", "transitions.jsonl");
  const prior = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "") : [];
  let seq = prior.length === 0 ? 0 : /** @type {{ seq: number }} */ (JSON.parse(prior[prior.length - 1])).seq;
  // trellis-annotation: RS-35 / DR-3 样本数据补哈希信封（G-9a-np-1），断言不变
  appendFileSync(file, steps.map(([machine, from, event, to]) => JSON.stringify(hashEnvelope({ seq: ++seq, machine, event, from, to, at: NOW() }))).join("\n") + "\n");
}

/** @param {string} runDir */
async function plantDeliveryAtRequirement(runDir) {
  await appendLog(runDir, [["delivery", "（初始）", "配置已填写·对话快照已导出", "需求"]]);
  await atomicWriteJson(join(runDir, "state", "delivery.json"), hashEnvelope({ machine: "delivery", state: "需求", updatedAt: NOW() }));
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} [extra]
 */
async function plantCandidateCommitted(runDir, extra) {
  const head = /** @type {string} */ (await currentHead());
  await plantDeliveryAtRequirement(runDir);
  // trellis-annotation: RS-35 种子数据补 schema 必填字段 currentModels（样本数据非断言），断言不变
  await appendRecord(runDir, "Requirement", { statedGoals: [{ requirementId: "R1", intentRef: "fixture:m-1", excerpt: "用技能自己开发自己", state: "已接住" }], useCases: [], pendingRulings: [], candidatesCommitHash: head, state: "概要检查中", currentModels: [{ context: "trellis 技能自开发", responsibility: "交付流程编排与门禁执行", entities: [{ name: "交付", coreFields: ["state"], associations: [] }], stateMachines: [], problems: [] }], ...extra });
}

/** @param {string} runDir */
async function plantSampleCase(runDir) {
  const head = /** @type {string} */ (await currentHead());
  await appendRecord(runDir, "Case", { caseId: SAMPLE_CASE_ID, caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fixtures.test.mjs", symbolName: "样本 case（隔离助手登记，指向一份真实测试文件）", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "样本 case" } }, scope: "节点内", requirementIds: ["R1"], order: 1, command: "node --test test/fixtures.test.mjs", estimatedMs: 150, state: "已放行", nodeId: "N1", shellAuthors: [{ platform: "pi", sessionId: "sa-822b7704-f210-454a-b49c-70aa2550ad92" }] });
  await appendRecord(runDir, "CaseBook", { testArchive: { manifestRef: "manifest-fixture", profileRefs: [], caseIdRegistryRef: "case-ids-fixture", stagedSamples: { startBlobHashes: {} }, initialRun: { status: "无需初始化" } } });
}

// trellis-case:d3a42374-4cd6-4b2b-87de-b93de606e077 (caseId d3a42374-4cd6-4b2b-87de-b93de606e077)
test("门禁：gate <stage> 红场景判红（退出 1 + 红项与恢复动作）/ 绿场景通过（退出 0 + 落门禁执行记录）", async () => {
  await withRunDir(async (runDir) => {
    await cli(["gate", "15b"], 1, /红项|类别|恢复动作/);
    await plantCandidateCommitted(runDir);
    await cli(["gate", "4b"], 0, /run\/gates\/.*4b\.json/, LIGHT_TYPECHECK);
  });
});

// trellis-case:faebeb59-1935-4f4a-af4f-f0a530a30a37 (caseId faebeb59-1935-4f4a-af4f-f0a530a30a37)
test("runCase：唯一触发入口落 CaseAttempt（cpuMs / codeHash / triggerSource），资源键互斥生效", async () => {
  await withRunDir(async (runDir) => {
    await plantSampleCase(runDir);
    await cli(["runCase", SAMPLE_CASE_ID], 0, /run\/attempts\/.*\.jsonl/);
    await cli(["runCase", "不存在的 case"], 1, /未登记|红项|CaseAttempt/);
    const run = await runCaseProcess('node -e ""', { cwd: ".", timeoutMs: 5000 });
    assert.equal(typeof run.cpuMs, "number");
    assert.ok(run.cpuMs >= 0, "cpuMs 已扣 runner 空启动基线（L17、I8.11 runner-baseline）");
    assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/a.mjs", "lib/b.mjs"]), true);
    assert.equal(resourceKeysConflict(["lib/a.mjs"], ["lib/b.mjs"]), false);
  });
});

// trellis-case:4b2ac04a-63a0-444c-98d8-700a562ea548 (caseId 4b2ac04a-63a0-444c-98d8-700a562ea548)
test("负例：未处置待裁决项阻断设计出口 → 门禁判红（退出 1，红项类别 = 需用户裁决，I2.13）；遗留别名 3a 由本用例钉住（见 ADR-043）", async () => {
  await withRunDir(async (runDir) => {
    await plantCandidateCommitted(runDir, { state: "需求检查中", pendingRulings: [{ pendingId: "P-fixture-1", origin: "需求歧义", question: "档位选 core 还是 full", relatedItemRefs: ["R1"], userMessageRef: "fixture:m-2", resolutionState: "未处置" }] });
    const text = await cli(["gate", "3a"], 1, /需用户裁决/, undefined);
    assert.match(text, /恢复动作/);
  });
});

// trellis-case:d3301e2b-ed0d-423f-97a6-c339676414ee (caseId d3301e2b-ed0d-423f-97a6-c339676414ee)
test("负例：设施错误 / 环境阻塞 → 门禁退出 2 报设施错误（托管下同，I1.8、D122、I1.21）", async () => {
  await withBrokenHome(async () => {
    await cli(["gate", "13"], 2, /设施错误|环境阻塞/);
  });
});
