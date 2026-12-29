import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/trellis.mjs";
import { activeDeliveryPath, atomicWriteJson, claimActiveDelivery, hashEnvelope, resolveRunDir } from "../lib/store.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { currentHead } from "../lib/git.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIGHT_TYPECHECK = { typecheckCommand: "true" };
const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
const selfPid = /** @type {{ pid?: number }} */ (/** @type {unknown} */ (process)).pid ?? 0;

/**
 * @param {string[]} argv
 * @param {number} expectedCode
 * @param {RegExp} [pattern]
 * @param {{ typecheckCommand?: string; caseTimeoutMs?: number }} [options]
 * @returns {Promise<{ text: string; out: string[]; err: string[] }>}
 */
async function cli(argv, expectedCode, pattern, options) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(argv, { stdout: (/** @type {string} */ l) => out.push(l), stderr: (/** @type {string} */ l) => err.push(l) }, options);
  const text = out.join("\n") + "\n" + err.join("\n");
  assert.equal(code, expectedCode, argv.join(" ") + " 的退出码（输出：" + text.slice(0, 400) + "）");
  if (pattern) assert.match(text, pattern, argv.join(" ") + " 的输出");
  return { text, out, err };
}

/** @param {string} cwd @param {string[]} args @returns {void} */
function spawnGit(cwd, args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
}

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @param {string} [delivery]
 * @returns {Promise<T>}
 */
async function withRunDir(fn, delivery = "d-r2a") {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-r2a-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-r2a-repo-"));
  spawnGit(repoDir, ["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-r2a task repo\n");
  spawnGit(repoDir, ["add", "README.md"]);
  spawnGit(repoDir, ["-c", "user.email=r2a@example.invalid", "-c", "user.name=r2a", "commit", "-q", "-m", "r2a seed"]);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: NOW() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    mkdirSync(join(runDir, "state"), { recursive: true });
    return await fn(runDir);
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} [overrides]
 */
async function plantConfig(runDir, overrides = {}) {
  /** @type {Record<string, unknown>} */
  const sample = JSON.parse(readFileSync(join(SKILL_DIR, "templates", "config-sample.json"), "utf8"));
  const { note, ...skillConfig } = sample;
  await atomicWriteJson(join(runDir, "config.json"), { ...skillConfig, testCommand: "", baselineCommit: "HEAD", ...overrides });
}

/**
 * @param {string} runDir
 * @param {string} printedPath
 * @returns {Promise<string>}
 */
async function plantUserSnapshot(runDir, printedPath) {
  const latest = Number((printedPath.match(/snapshot\/(\d+)\.json/) || [null, "0"])[1]);
  await atomicWriteJson(join(runDir, "snapshot", String(latest + 1) + ".json"), hashEnvelope({
    snapshotVersion: 1, exportedAt: NOW(),
    sources: [{ sessionId: "r2a-user", platform: "pi", relationNote: "fix-r2a 测试样本：用户原话一条" }],
    userMessages: [{ messageId: "r2a-m-1", text: "用技能自己开发自己", sessionId: "r2a-user", timestamp: NOW() }],
    agentEntries: [],
  }));
  return join(runDir, "snapshot", String(latest + 1) + ".json");
}

/**
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 * @returns {Record<string, unknown>}
 */
function deliveryRecord(runDir, state, extra = {}) {
  const now = NOW();
  const plans = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state) ? [{ planId: "p-r2a", generatedAt: now }] : [];
  return {
    deliveryId: "d-r2a",
    name: "d-r2a",
    taskRepo: process.cwd(),
    runDir,
    skillVersion: "0.0.0",
    state,
    config: { languageType: ["mjs"], tierThresholds: BASIS },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: BASIS, occurredAt: now }],
    conversation: { snapshotVersion: 1, exportedAt: now, sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r2a" }], userMessages: [{ messageId: "m-1", text: "用 trellis 对自身做一次交付", sessionId: "s-1", timestamp: now }] },
    plans,
    delegationTransitions: [],
    designRevisions: [],
    confirmations: [],
    ...extra,
  };
}

/** @param {string} runDir @param {string} machine @param {string} state @returns {Promise<void>} */
async function writeStateView(runDir, machine, state) {
  await atomicWriteJson(join(runDir, "state", machine + ".json"), hashEnvelope({ machine, state, updatedAt: NOW() }));
}

/**
 * @param {string} runDir
 * @returns {string[]}
 */
function gateFileNames(runDir) {
  const dir = join(runDir, "run", "gates");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

/** @param {string} runDir @param {string} gateId @param {Record<string, unknown>} [extra] @returns {Promise<void>} */
async function plantGateFile(runDir, gateId, extra = {}) {
  await atomicWriteJson(join(runDir, "run", "gates", gateId + ".json"), hashEnvelope({
    gateId, stage: "需求", result: "通过", duration: { wallMs: 1, budgetMs: 10000 },
    inputFingerprint: { head: "", changedFiles: [] }, ...extra,
  }));
}

/**
 * @param {string} runDir
 * @returns {Promise<void>}
 */
async function plantInitPreconditions(runDir) {
  const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
  await plantUserSnapshot(runDir, snapshotPath.text);
  await plantConfig(runDir);
}

/**
 * @param {string} runDir
 * @param {string} head
 * @param {string} planId
 * @returns {Promise<void>}
 */
async function plantDesignAndPlan(runDir, head, planId = "p-r2a-1") {
  await appendRecord(runDir, "DetailedDesign", {
    outlineRef: { outlineId: "A" },
    candidates: [{
      candidateId: "A", approach: "单节点两态状态机", status: "在选",
      nodes: [
        { nodeId: "N0", goal: "r2a 样本根节点", requiredTouchFiles: [{ path: "lib/n0.js", justification: "r2a 样本" }] },
        { nodeId: "N1", parentId: "N0", goal: "r2a 样本层一节点", requiredTouchFiles: [{ path: "lib/n1.js", justification: "r2a 样本" }] },
      ],
    }],
    selectedVariant: { candidateId: "A" },
    candidatesCommitHash: head, cleanupCommitHash: head, typeCheckRecordId: "r2a:类型检查",
    state: "已冻结", rounds: [],
  });
  await appendRecord(runDir, "ExecutionPlan", { planId, generatedAt: NOW(), leases: [], configDiff: [], units: [{ unitId: "u-01", kind: "节点", nodeId: "N1", nodes: ["N1"], rationale: "r2a 样本：单节点单元" }], rounds: [] });
}

/**
 * @param {string} typecheckRef
 * @returns {Array<{ item: string; result: "通过" | "不适用"; evidenceRef: string; notApplicableReason?: string }>}
 */
function sixCriteria(typecheckRef) {
  return [
    { item: "类型检查", result: "通过", evidenceRef: typecheckRef },
    { item: "引用图接缝", result: "通过", evidenceRef: "g-ev-2" },
    { item: "互斥资源", result: "通过", evidenceRef: "g-ev-3" },
    { item: "组末合并", result: "不适用", evidenceRef: "g-ev-4", notApplicableReason: "r2a 样本：单节点层无节点组" },
    { item: "跨节点 case 实测", result: "通过", evidenceRef: "g-ev-5" },
    { item: "本层 case 无 已超预估", result: "通过", evidenceRef: "g-ev-6" },
  ];
}

/**
 * @param {string} runDir
 * @param {string} caseId
 * @param {string} command
 * @param {Partial<{ scope: "节点内" | "跨节点" | "端到端"; estimatedMs: number; nodeId: string }>} [overrides]
 * @returns {Promise<void>}
 */
async function plantCase(runDir, caseId, command, overrides = {}) {
  const head = /** @type {string} */ (await currentHead());
  await appendRecord(runDir, "Case", {
    caseId,
    caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fix-r2-a.test.mjs", symbolName: "r2a 样本 case", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "r2a 样本 case" } },
    scope: "节点内",
    requirementIds: ["R1"],
    order: 1,
    command,
    estimatedMs: 150,
    state: "已放行",
    nodeId: "N1",
    shellAuthors: [{ platform: "pi", sessionId: "sa-r2a" }],
    ...overrides,
  });
}

/**
 * @param {string} runDir
 * @param {string} attemptId
 * @param {string} caseId
 * @param {Record<string, unknown>} [extra]
 * @returns {Promise<void>}
 */
async function plantAttempt(runDir, attemptId, caseId, extra = {}) {
  await appendRecord(runDir, "CaseAttempt", {
    attemptId, caseId, startedAt: NOW(), headAtStart: "", codeHash: "", triggerSource: "runCase 命令", command: 'node -e ""',
    ...extra,
  });
}

test("fix-r2a CD-1/MPI-1+CD-3：同阶段两次 gate 13 两份文件且 gateId 递增；类型检查 / 跨节点实测 / 无超预估真实核齐备退 0", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    await plantDesignAndPlan(runDir, head);
    for (let index = 1; index <= 6; index += 1) {
      await plantGateFile(runDir, "g-ev-" + String(index), { note: "r2a 证据样本（自由证据形态，无 result 字段）" });
    }
    await plantCase(runDir, "cx-r2a", 'node -e ""', { scope: "跨节点" });
    await plantAttempt(runDir, "att-r2a-pass", "cx-r2a", { result: "通过", cpuMs: 50, wallMs: 60, finishedAt: NOW() });
    await appendRecord(runDir, "Development", { records: [], integrations: [{ recordId: "int-r2a-1", planId: "p-r2a-1", layer: 1, nodeGroups: ["N1"], commitHash: head, criteria: sixCriteria("g-ev-1"), occurredAt: NOW() }] });
    await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 0, /run\/gates\/g-\d+-13\.json/);
    await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 0, /run\/gates\/g-\d+-13\.json/);
    const names = gateFileNames(runDir).filter((name) => /-\d+\.json$/.test(name) && name.includes("13"));
    assert.equal(names.length, 2, "同阶段两次 gate 13 = 两份文件：" + names.join(","));
    const gateRecords = await readRecords(runDir, "GateRecord");
    const gate13Ids = gateRecords.map((entry) => /** @type {{ gateId?: string }} */ (entry).gateId ?? "").filter((id) => /^g-\d+-13$/.test(id));
    assert.equal(gate13Ids.length, 2, "同阶段铸号两份门禁记录均可读：" + gate13Ids.join(","));
    assert.equal(new Set(gate13Ids).size, 2, "gateId 互异（追加式门禁历史不被覆盖）：" + gate13Ids.join(","));
  });
});

test("fix-r2a CD-3：gate 13 真实核红路径（自指证据 / 引用记录判红 / 跨节点无通过尝试 / 已超预估）", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    await plantDesignAndPlan(runDir, head);
    for (let index = 1; index <= 6; index += 1) {
      await plantGateFile(runDir, "g-ev-" + String(index));
    }
    await plantCase(runDir, "cx-r2a", 'node -e ""', { scope: "跨节点" });
    await appendRecord(runDir, "Development", { records: [], integrations: [{ recordId: "int-r2a-1", planId: "p-r2a-1", layer: 1, nodeGroups: ["N1"], commitHash: head, criteria: sixCriteria("records/development.json"), occurredAt: NOW() }] });
    const selfRef = await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 1, /类型检查/);
    assert.match(selfRef.text, /自登记形态|不可机器核/, "自指宿主聚合的类型检查证据判红（I6.4 类型检查记录 = 指向门禁执行记录）");
    await plantGateFile(runDir, "g-ev-tc-red", { gateId: "g-ev-tc-red", result: "判红", note: "r2a：类型检查判红记录" });
    const prior = /** @type {{ integrations?: unknown[] }} */ (/** @type {unknown[]} */ ((await readRecords(runDir, "Development")))[0]);
    await appendRecord(runDir, "Development", { records: [], integrations: [.../** @type {unknown[]} */ (prior.integrations ?? []), { recordId: "int-r2a-2", planId: "p-r2a-1", layer: 1, nodeGroups: ["N1"], commitHash: head, criteria: sixCriteria("g-ev-tc-red"), occurredAt: NOW() }] });
    const judgedRed = await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 1, /≠ 通过/);
    assert.match(judgedRed.text, /类型检查/, "引用的类型检查记录 result=判红 ≠ 通过 = 红");
    await plantAttempt(runDir, "att-r2a-fail", "cx-r2a", { result: "断言失败", cpuMs: 300, wallMs: 310, finishedAt: NOW() });
    const crossRed = await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 1, /cx-r2a/);
    assert.match(crossRed.text, /无 result=通过 的实测尝试在场/, "跨节点 case 只有断言失败尝试 = 红（不得只核自登记形态）");
    assert.match(crossRed.text, /已超预估尝试/, "cpuMs 300 > 预估 150 的尝试 = 红（I6.4 ②⑥ / I8.8）");
  });
});

test("fix-r2a CD-2/INJ-4：record Delivery 改 baselineCommit / runDir / taskRepo 退 2；等值重录退 0", async () => {
  await withRunDir(async (runDir) => {
    await plantInitPreconditions(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const base = /** @type {Record<string, unknown>} */ ((await readRecords(runDir, "Delivery"))[0]);
    assert.ok(baselineHashForTest(base).length > 0, "前置：init 已登记非空 baselineCommit（I1.13）");
    await cli(["record", "Delivery", JSON.stringify({ ...base, baselineCommit: { hash: "b".repeat(40), source: "改写", lockedAt: NOW() } })], 2, /baselineCommit/);
    const deliveriesAfterBaseline = await readRecords(runDir, "Delivery");
    assert.equal(baselineHashForTest(/** @type {Record<string, unknown>} */ (deliveriesAfterBaseline[0])), baselineHashForTest(base), "拒绝改写不落盘：基线不变（I1.13 永久锁定）");
    await cli(["record", "Delivery", JSON.stringify({ ...base, runDir: "/tmp/trellis-r2a-elsewhere" })], 2, /runDir/);
    await cli(["record", "Delivery", JSON.stringify({ ...base, taskRepo: "/tmp" })], 2, /taskRepo/);
    await cli(["record", "Delivery", JSON.stringify(base)], 0, undefined, undefined);
  });
});

/**
 * @param {unknown} delivery
 * @returns {string}
 */
function baselineHashForTest(delivery) {
  const body = delivery !== null && typeof delivery === "object" ? /** @type {Record<string, unknown>} */ (delivery) : {};
  const value = body.baselineCommit;
  if (typeof value === "string") return value;
  return value !== null && typeof value === "object" && typeof (/** @type {{ hash?: unknown }} */ (value)).hash === "string" ? /** @type {string} */ (/** @type {{ hash: string }} */ (value).hash) : "";
}

test("fix-r2a INJ-2：record CaseAttempt 退 2 不落盘（伪造通过与占位占行两类直写都封）", async () => {
  await withRunDir(async (runDir) => {
    await plantInitPreconditions(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    await cli(["record", "CaseAttempt", JSON.stringify({ attemptId: "forged-r2a", caseId: "fast-r2a", result: "通过", cpuMs: 0, startedAt: NOW(), headAtStart: "", codeHash: "", triggerSource: "runCase 命令", command: 'node -e ""' })], 2, /拒绝 CaseAttempt/);
    await cli(["record", "CaseAttempt", JSON.stringify({ attemptId: "stuck-r2a", caseId: "fast-r2a", pid: 1, startedAt: NOW(), headAtStart: "", codeHash: "", triggerSource: "runCase 命令", command: 'node -e ""' })], 2, /runCase/);
    assert.ok(!existsSync(join(runDir, "run", "attempts", "fast-r2a.jsonl")), "拒绝不落盘：attempts 文件不存在（I8.13 执行尝试不可经 record 伪造）");
  });
});

test("fix-r2a INJ-1：commitHash = --output=… → 该层红项（模型一致性），注入路径文件不落盘", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    await plantDesignAndPlan(runDir, head);
    const pwnedPath = join(tmpdir(), "trellis-r2a-pwned-" + String(selfPid) + ".txt");
    await appendRecord(runDir, "Development", { records: [], integrations: [{ recordId: "int-r2a-inj", planId: "p-r2a-1", layer: 1, nodeGroups: ["N1"], commitHash: "--output=" + pwnedPath, criteria: sixCriteria("g-ev-1"), occurredAt: NOW() }] });
    const { text } = await cli(["gate", "15b"], 1, /commitHash 非 hex 小写 6–40 位/);
    assert.match(text, /拒绝进 git diff/, "非法 commitHash 红项注明拒绝进 git（INJ-1）");
    assert.ok(!existsSync(pwnedPath), "注入路径文件不得落盘（diff 命令未执行）");
    const injRecord = /** @type {{ redItems?: Array<{ ref?: { id?: unknown }; recoveryAction?: unknown }> }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", gateFileNames(runDir).at(-1) ?? ""), "utf8")));
    const injRed = (injRecord.redItems ?? []).find((item) => /commitHash 非 hex/.test(String(item.recoveryAction)));
    assert.equal(injRed?.ref?.id, "int-r2a-inj", "红项引用指回涉事集成记录（记录层可核，stderr 不印 ref）");
  });
});

test("fix-r2a CD-4：B4 对 lib/legacy/**、文档/README.md、根说明.txt 三种显式不做写法判红", async () => {
  await withRunDir(async (runDir) => {
    const repoDir = process.cwd();
    const baseline = /** @type {string} */ (await currentHead());
    mkdirSync(join(repoDir, "lib", "legacy"), { recursive: true });
    mkdirSync(join(repoDir, "文档"), { recursive: true });
    writeFileSync(join(repoDir, "lib", "legacy", "x.js"), "// r2a 触碰样本\n");
    writeFileSync(join(repoDir, "文档", "README.md"), "# r2a 触碰样本\n");
    writeFileSync(join(repoDir, "根说明.txt"), "r2a 触碰样本\n");
    spawnGit(repoDir, ["add", "-A"]);
    spawnGit(repoDir, ["-c", "user.email=r2a@example.invalid", "-c", "user.name=r2a", "commit", "-q", "-m", "r2a 触碰显式不做路径"]);
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求", { baselineCommit: { hash: baseline, source: "配置时 HEAD", lockedAt: NOW() } }));
    const constraint = (/** @type {string} */ id, /** @type {string} */ description) => ({ constraintId: id, description, userMessageRef: "r2a:m-1", form: "否定", confirmSource: "初始原话" });
    await appendRecord(runDir, "Requirement", {
      currentModels: [],
      state: "需求梳理中",
      constraints: [
        constraint("C1", "不做：lib/legacy/** 下任何文件"),
        constraint("C2", "不做：文档/README.md"),
        constraint("C3", "不做：根说明.txt"),
      ],
    });
    const { text } = await cli(["gate", "15b"], 1, /显式不做路径/);
    assert.match(text, /lib\/legacy\/x\.js/, "glob 写法 lib/legacy/** 归一后前缀命中（R2-CD-4）");
    assert.match(text, /文档\/README\.md/, "含中文段路径命中");
    assert.match(text, /根说明\.txt/, "仓根文件（无 /）命中");
  });
});

test("fix-r2a CD-6：finish 缺 Delivery 退 2（记录 result=设施错误）；设施错误门禁记录驱动转移被拒退 2", async () => {
  await withRunDir(async (runDir) => {
    const { text } = await cli(["finish"], 2, /设施错误/);
    assert.ok(!/门禁判红/.test(text), "设施错误不写判红文案（I1.21）");
    const names = gateFileNames(runDir);
    assert.equal(names.length, 1, "finish 落一条门禁记录：" + names.join(","));
    const record = /** @type {{ result?: unknown; redItems?: Array<{ category?: unknown }> }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", names[0]), "utf8")));
    assert.equal(record.result, "设施错误", "record result = 设施错误（不再映射判红退 1）");
    assert.equal(/** @type {Array<{category?: unknown}>} */ (record.redItems)[0]?.category, "设施错误", "红项类别 = 设施错误");
    writeFileSync(join(runDir, "log", "transitions.jsonl"), JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", from: "（初始）", event: "配置已填写·对话快照已导出", to: "需求", at: NOW() })) + "\n", "utf8");
    await writeStateView(runDir, "delivery", "需求");
    await plantGateFile(runDir, "g-fac-r2a", { gateId: "g-fac-r2a", result: "设施错误" });
    await cli(["transition", "delivery", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", "--payload", JSON.stringify({ gateRecordId: "g-fac-r2a" })], 2, /设施错误记录不驱动转移/);
  });
});

test("fix-r2a CD-7：基线改写到孤儿历史后 gate 3a 退 2（基线不在链红项，改动集不产出）", async () => {
  await withRunDir(async (runDir) => {
    await plantInitPreconditions(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const repoDir = process.cwd();
    spawnGit(repoDir, ["checkout", "--orphan", "r2a-orphan"]);
    spawnGit(repoDir, ["-c", "user.email=r2a@example.invalid", "-c", "user.name=r2a", "commit", "-q", "-m", "r2a 孤儿根提交"]);
    const { text } = await cli(["gate", "3a"], 2, /基线不在当前 HEAD 历史链上/);
    assert.match(text, /I1\.25/, "红项注明 I1.25 每次门禁核");
    const record = /** @type {{ result?: unknown; inputFingerprint?: { changedFiles?: unknown[] } }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", gateFileNames(runDir).at(-1) ?? ""), "utf8")));
    assert.equal(record.result, "设施错误", "基线不在链 = 设施错误记录（不判红退 1）");
    assert.deepEqual(record.inputFingerprint?.changedFiles, [], "非祖先基线不产出改动集指纹");
  });
});

test("fix-r2a CD-10/SMW-4：已放弃转移回写聚合（有 testArchiveCommitHash）；未回写形态 status 经转移视图定位终态", async () => {
  const abandonPayload = JSON.stringify({ userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  const plantAbandonScene = async (/** @type {string} */ runDir, /** @type {boolean} */ withArchiveHash) => {
    const head = /** @type {string} */ (await currentHead());
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求", withArchiveHash ? { testArchiveCommitHash: head } : {}));
    await writeStateView(runDir, "delivery", "需求");
    await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
      exportedAt: NOW(),
      userMessages: [{ messageId: "m-giveup", text: "放弃本次交付", sessionId: "s-r2a", timestamp: NOW() }],
    });
  };
  await withRunDir(async (runDir) => {
    await plantAbandonScene(runDir, true);
    await cli(["transition", "delivery", "用户已放弃", "--payload", abandonPayload], 0, /已放弃/);
    assert.equal(existsSync(activeDeliveryPath(process.cwd())), false, "已放弃后单活跃登记释放（docs/3 §4.1）");
    const deliveries = await readRecords(runDir, "Delivery");
    const latest = /** @type {{ state?: unknown; abandonment?: { fromState?: unknown; reason?: unknown } }} */ (deliveries.at(-1));
    assert.equal(latest.state, "已放弃", "聚合 state 同步回写（不再只写日志 / 视图）");
    assert.equal(latest.abandonment?.fromState, "需求", "abandonment.fromState = 转移前状态");
    assert.equal(latest.abandonment?.reason, "放弃本次交付", "abandonment.reason 来自载荷原话引用");
    const rendered = await cli(["status"], 0, /已放弃/);
    assert.match(rendered.text, /已释放（终态 已放弃/, "status 终态回退按回写后的聚合定位（不再退 2）");
  }, "d-r2a-abandon-a");
  await withRunDir(async (runDir) => {
    await plantAbandonScene(runDir, false);
    await cli(["transition", "delivery", "用户已放弃", "--payload", abandonPayload], 0, /已放弃/);
    const deliveries = await readRecords(runDir, "Delivery");
    assert.equal(/** @type {{ state?: unknown }} */ (deliveries.at(-1)).state, "需求", "缺 testArchiveCommitHash 时不回写聚合（schema 已放弃 要求其在场，不伪造）");
    const rendered = await cli(["status"], 0, /已放弃/);
    assert.match(rendered.text, /转移视图终态 已放弃/, "聚合未回写形态：status 按转移视图末态判终态定位（不再设施错误退 2）");
  }, "d-r2a-abandon-b");
});

test("fix-r2a ATB-1：init 墙钟超预算 → 设施错误退 2，config / Delivery 不落", async () => {
  await withRunDir(async (runDir) => {
    await plantInitPreconditions(runDir);
    const realNow = Date.now;
    let seenFirstCall = false;
    /** @returns {number} */
    const patchedNow = () => {
      if (!seenFirstCall) {
        seenFirstCall = true;
        return realNow();
      }
      return realNow() + 60_000;
    };
    Date.now = patchedNow;
    /** @type {string[]} */
    const err = [];
    let code = 0;
    try {
      code = await runCli(["init"], { stdout: () => {}, stderr: (/** @type {string} */ l) => err.push(l) }, LIGHT_TYPECHECK);
    } finally {
      Date.now = realNow;
    }
    assert.equal(code, 2, "init 墙钟超预算退出 2（原实现退 0 照建）");
    assert.match(err.join("\n"), /配置门禁设施错误|设施错误/, "stderr 注明配置门禁设施错误");
    const names = gateFileNames(runDir).filter((name) => name.endsWith("-2.json") || name.includes("-2-"));
    assert.equal(names.length, 1, "配置门禁记录已落：" + names.join(","));
    const record = /** @type {{ result?: unknown; duration?: { wallMs?: number; budgetMs?: number } }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", names[0]), "utf8")));
    assert.equal(record.result, "设施错误", "配置门禁记录 result = 设施错误（I1.24）");
    assert.ok((record.duration?.wallMs ?? 0) > (record.duration?.budgetMs ?? 0), "记录的墙钟超预算字段如实");
    assert.equal(existsSync(join(runDir, "records", "delivery.json")), false, "不建 Delivery（设施错误不驱动交付状态）");
    const draft = /** @type {{ baselineCommit?: unknown }} */ (JSON.parse(readFileSync(join(runDir, "config.json"), "utf8")));
    assert.equal(draft.baselineCommit, "HEAD", "不写 config.json（草稿保持未解析形态）");
  });
});

test("fix-r2a OOB-1：已完成尝试不误报建议结案；未配对占位仍提示", async () => {
  await withRunDir(async (runDir) => {
    await plantCase(runDir, "fast-r2a", 'node -e ""');
    await cli(["runCase", "fast-r2a"], 0, /run\/attempts\/fast-r2a\.jsonl/, { caseTimeoutMs: 5000 });
    const paired = await cli(["status"], 0, undefined);
    assert.ok(!paired.text.includes("fast-r2a") || !paired.text.includes("建议结案"), "占位 + 完成行成对（同 attemptId）不再误报建议结案");
    await plantAttempt(runDir, "att-r2a-stale", "slow-r2a", { pid: 2147483000 });
    const hinted = await cli(["status"], 0, /建议结案：中断/);
    assert.match(hinted.text, /slow-r2a/, "未配对占位（无完成行）仍提示建议结案（只提示不自动写）");
  });
});

test("fix-r2a SFE-5：不合安全形态 caseId 的样本逐条可见（stdout），汇总行计数", async () => {
  await withRunDir(async (runDir) => {
    await plantConfig(runDir);
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求"));
    const sample = (/** @type {string} */ sampleId, /** @type {string} */ caseId) => ({ sampleId, caseId, command: "c", codeHash: "h", result: "通过", cpuMs: 1, wallMs: 1, measuredAt: NOW(), sourceRunId: "r2a" });
    await appendRecord(runDir, "CaseBook", {
      testArchive: {
        manifestRef: ".test/manifest.json",
        profileRefs: [],
        caseIdRegistryRef: ".test/case-ids.json",
        stagedSamples: { startBlobHashes: {}, samples: [sample("s-ok", "ok-r2a-1"), sample("s-evil", "../evil-r2a"), sample("s-space", "a b-r2a")] },
        initialRun: { status: "无需初始化" },
      },
    });
    const { out } = await cli(["archive", "writeback"], 0, /testArchiveCommitHash/);
    assert.ok(out.some((line) => line.includes("../evil-r2a")), "路径穿越形态样本逐条输出（stdout 可见）");
    assert.ok(out.some((line) => line.includes("a b-r2a")), "含空白样本逐条输出");
    assert.ok(out.some((line) => /跳过 2 条样本/.test(line)), "skipped 非空输出汇总行");
    const repoDir = process.cwd();
    const profilesDir = join(repoDir, ".test", "profiles");
    const profileNames = existsSync(profilesDir) ? readdirSync(profilesDir) : [];
    assert.deepEqual(profileNames.sort(), ["ok-r2a-1.json"], "profiles 只含合法形态样本（两个跳过样本不入档案）");
  });
});
