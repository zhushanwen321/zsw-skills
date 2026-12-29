// 骨架（设计期，设计代理写）：端到端用例骨架（import 入口模块 cli/trellis.mjs，I8.15）；断言为行为级，待实现后去掉 skip 立即生效。
// 文件级隔离助手（9a 第 2 轮修订，G-3L-r3-1）：每条 case 在自己的执行目录里跑——存储根 = TRELLIS_HOME 指临时目录（docs/3 §4.1），
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/trellis.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, resolveRunDir } from "../lib/store.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { currentHead } from "../lib/git.mjs";
import { legalEvents, replayTransitions } from "../lib/state-machine.mjs";

const TODO = { skip: "待阶段 1–5 实现（端到端全链；13b 与验收各执行一次，I8.8）" };

/** trellis-annotation: RS-28 挂载①——隔离改用临时 git 仓作 repoDir，REPO_DIR（= process.cwd()）不再作任务仓用；技能文件路径从本文件位置推导 */
const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRANCH = "main";
/** 注入位：类型检查用 shell 内建 true，不起 node 子进程（RunCliOptions.typecheckCommand） */
const LIGHT_TYPECHECK = { typecheckCommand: "true" };
/** 走查样本里唯一登记的 case（真实 UUID，I8.10）：命令 = 本技能一份真实测试文件（无 skip、不依赖标题） */
const SAMPLE_CASE_ID = "3f2a9c1e-7b4d-4e8a-9c6d-1b2c3d4e5f60";
const SAMPLE_CASE_COMMAND = "node --test test/fixtures.test.mjs";
const SAMPLE_CASE_ESTIMATE_MS = 150;
const NOW = () => new Date().toISOString();

/**
 * 跑一条 CLI 命令并断言退出码与输出（stdout + stderr 合并匹配）。
 * @param {string[]} argv
 * @param {number} expectedCode
 * @param {RegExp} [pattern]
 * @param {{ typecheckCommand?: string }} [options]
 * @returns {Promise<string>} 合并后的输出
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
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @param {string} [delivery]
 * @returns {Promise<T>}
 */
async function withRunDir(fn, delivery = "d-e2e") {
  /** trellis-annotation: RS-28 ③ 删 !existsSync(.test) 断言 → 改为断言临时仓 HEAD 多出 testArchiveCommitHash（见 UC2 内 finish 前） */
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-e2e-home-"));
  /** trellis-annotation: RS-28 挂载①——隔离改用临时 git 仓作 repoDir（tmpdir 下 git init + 最小任务仓文件 + seed commit），claimActiveDelivery / resolveRunDir / currentHead / contentHash 全指向它；替代原「!existsSync(.test)」前置断言（RS-28 挂载③） */
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-e2e-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# trellis e2e task repo\n");
  spawnSync("git", ["add", "README.md"], { cwd: repoDir });
  spawnSync("git", ["-c", "user.email=trellis-e2e@example.invalid", "-c", "user.name=trellis-e2e", "commit", "-q", "-m", "trellis e2e seed"], { cwd: repoDir });
  const seeded = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" });
  assert.equal(seeded.status, 0, "隔离用临时 git 仓 seed commit 失败：" + seeded.stderr);
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    /** trellis-annotation: RS-28 ① resolveRunDir / claimActiveDelivery 的 repoDir 从 process.cwd()（REPO_DIR）改指临时 git 仓 */
    const { runDir } = await resolveRunDir({ repoDir, branch: BRANCH, delivery }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: BRANCH, createdAt: NOW() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    mkdirSync(join(runDir, "state"), { recursive: true });
    return await fn(runDir);
  } finally {
    /** trellis-annotation: RS-28 ① 隔离收尾新增：还原 cwd（process.chdir 进临时仓的配对动作）并删除临时 git 仓 */
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/**
 * 技能配置草稿（docs/3 §4.2 布局：runDir/config.json = SkillConfig 五项 + 档位声明 + 基线）：init 读它、校验并锁定（I1.13）
 * @param {string} runDir
 */
async function plantConfig(runDir) {
  /** trellis-annotation: RS-28 ① config-sample 模板读取改指技能根 SKILL_DIR（REPO_DIR 已让位给临时 git 仓） */
  /** @type {Record<string, unknown>} */
  const sample = JSON.parse(readFileSync(join(SKILL_DIR, "templates", "config-sample.json"), "utf8"));
  const { note, ...skillConfig } = sample;
  await atomicWriteJson(join(runDir, "config.json"), { ...skillConfig, testCommand: "node --test test/*.test.mjs", baselineCommit: "HEAD" });
}

/**
 * 追加转移日志（续 seq）。行格式与本交付真实日志一致：seq / machine / event / from / to / at（+ 证据引用）。
 * @param {string} runDir
 * @param {Array<[machine: string, from: string, event: string, to: string]>} steps
 */
async function appendLog(runDir, steps) {
  const file = join(runDir, "log", "transitions.jsonl");
  const prior = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "") : [];
  let seq = prior.length === 0 ? 0 : /** @type {{ seq: number }} */ (JSON.parse(prior[prior.length - 1])).seq;
  /** trellis-annotation: DR-3 前置（G-9a-np-1）：样本日志行与真实日志同构——每行经 store.hashEnvelope，replayTransitions 逐行 verifyEnvelope */
  const lines = steps.map(([machine, from, event, to]) => JSON.stringify(hashEnvelope({ seq: ++seq, machine, event, from, to, at: NOW() })));
  appendFileSync(file, lines.join("\n") + "\n");
}

/**
 * 写一台状态机的 state 视图（哈希信封，docs/3 §4.3）
 * @param {string} runDir
 * @param {string} machine
 * @param {string} state
 */
async function writeStateView(runDir, machine, state) {
  await atomicWriteJson(join(runDir, "state", machine + ".json"), hashEnvelope({ machine, state, updatedAt: NOW() }));
}

/**
 * 读日志行
 * @param {string} runDir
 * @returns {string[]}
 */
function readLog(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  return (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter((l) => l.trim() !== "");
}

/** trellis-annotation: P0-1 设计修订（外层审查 outer-review-p8.json#P0-1，最小设计修订待 9a 放行）——走查样本四类聚合载荷补齐到 schema 相容（currentModels / typeCheckRecordId / candidateCode ≥1 / 轮次 candidatesCommitHash / criteria ≥1 / units.nodeId / anchorCheck / layer / 不适用判据 notApplicableReason），并同修 UC2③ 与 UC3 的 Requirement 载荷同病；测试样本数据修订，断言未改（I9.3）。OUTLINE_A 改为 buildOutlineA(head)：candidateCode.codeLink.commitHash 取真实 HEAD，designFingerprint 与冻结候选一致 */
/**
 * 走查样本的最小合法概要候选构造（I2.16 ①②④⑤⑥：无关系、所属实体在候选内、初始态在状态集、转移端点在状态集、非初始态有入边）
 * @param {string} head 任务仓当前 HEAD（candidateCode.codeLink.commitHash 用）
 */
function buildOutlineA(head) {
  return {
    outlineId: "A",
    status: "在选",
    approach: "单上下文单实体两态状态机",
    contexts: [{ name: "交付", responsibility: "推进一次交付", type: "核心域", rationale: "唯一上下文", comparisonToCurrent: "新增" }],
    coreModels: [{ domain: "交付", entities: [{ name: "交付", coreFields: ["state: 需求|已交付"] }], stateMachines: [{ ownerEntity: "交付", states: ["需求", "已交付"], initialState: "需求", transitions: [{ from: "需求", to: "已交付", event: "验收已通过" }] }] }],
    modelChanges: [],
    relations: [],
    candidateCode: [{ nodeType: "声明", symbolName: "buildOutlineA", candidateMarker: { markerForm: "trellis-annotation: 走查样本概要候选代码骨架（P0-1 设计修订，指向本文件构造函数声明）", candidateId: "A" }, codeLink: { file: "skills/self/dev-workflow/trellis/test/e2e-delivery.test.mjs", symbolName: "buildOutlineA", lineCount: 15, commitHash: head, astLocator: { type: "函数", name: "buildOutlineA" } } }],
  };
}

/** 走查样本：需求 → 对齐① → 详细设计 → 对齐② → 执行计划 → 停等 → 开发（docs/1 §4.1、§4.2、§4.3；对齐① / 对齐② / 停等 走托管边，证据由样本记录承载） */
const WALKTHROUGH = /** @type {Array<[string, string, string, string]>} */ ([
  ["delivery", "需求", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", "对齐①"],
  ["delivery", "对齐①", "呈报已发送·授权托管为真", "详细设计"],
  ["delivery", "详细设计", "详细设计检查已通过（符合候选集非空）·待裁决需求已处置", "对齐②"],
  ["delivery", "对齐②", "呈报已发送·授权托管为真", "执行计划"],
  ["delivery", "执行计划", "执行计划检查已通过·当前份 = 首份（scope = 全量）或 范围已变（basedOnRevision.scopeChanged = 是）", "停等"],
  ["delivery", "停等", "呈报已发送·授权托管为真", "开发"],
  ["requirement", "需求检查中", "需求梳理检查已通过·待裁决需求已处置", "概要设计中"],
  ["requirement", "概要设计中", "概要设计候选已产出·候选已 commit", "概要检查中"],
  ["requirement", "概要检查中", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", "对齐①中"],
  ["requirement", "对齐①中", "呈报已发送·授权托管为真", "已冻结"],
  ["design", "（初始）", "需求已冻结·概要设计已选定", "模型补全中"],
  ["design", "模型补全中", "全部在选候选模型层已补全·已 commit", "模型检查中"],
  ["design", "模型检查中", "模型层检查通过（该层符合候选集非空）", "三层补全中"],
  ["design", "三层补全中", "全部在选候选 用例层 + 接口层 + 代码流程层 已补全·已 commit", "三层检查中"],
  ["design", "三层检查中", "三层检查通过（符合候选集非空）", "耗时协商中"],
  ["design", "耗时协商中", "每个骨架协商完成（末轮第 ④ 步 = 放过）·主 agent 终审 = 认可·改骨架候选已按 recheckFromLayer = 骨架所属层 重检通过·候选最终 commit", "检查中"],
  ["design", "检查中", "详细设计检查通过（符合候选集非空）·待裁决需求已处置·首次 或 自上次对齐② 后候选集 / 在选候选指纹已变", "对齐②中"],
  ["design", "对齐②中", "呈报已发送·授权托管为真", "已冻结"],
]);

/**
 * 种入走查样本的中段：转移日志（续 seq）+ 三台有视图的状态机 + 开发期记录（唯一节点 N1 已集成、层末集成记录六项通过）+ 执行计划 + 详细设计已冻结。
 * 每节点 / 每 case 的机器（实现记录、case）没有 state 视图，状态在记录里（本交付真实执行目录同此布局）。
 * @param {string} runDir
 * @param {string} head
 */
async function plantWalkthrough(runDir, head) {
  await appendLog(runDir, WALKTHROUGH);
  await writeStateView(runDir, "delivery", "开发");
  await writeStateView(runDir, "requirement", "已冻结");
  await writeStateView(runDir, "design", "已冻结");
  const designFingerprint = hashEnvelope(buildOutlineA(head)).hash;
  await appendRecord(runDir, "Requirement", { currentModels: [], statedGoals: [{ requirementId: "R1", intentRef: "walkthrough:m-1", excerpt: "用技能自己开发自己", state: "已接住" }], useCases: [], pendingRulings: [], outlines: [buildOutlineA(head)], candidatesCommitHash: head, selectedOutline: { candidateId: "A" }, cleanupCommitHash: head, typeCheckRecordId: "walkthrough:类型检查", state: "已冻结" });
  await appendRecord(runDir, "DetailedDesign", { outlineRef: { outlineId: "A" }, candidates: [{ candidateId: "A", approach: "单节点", status: "在选" }], selectedVariant: { candidateId: "A" }, candidatesCommitHash: head, cleanupCommitHash: head, typeCheckRecordId: "walkthrough:类型检查", state: "已冻结", rounds: [{ checkKind: "详细设计检查", roundNo: 1, candidateId: "A", candidatesCommitHash: head, reason: "走查样本：检查通过", criteria: [{ criterion: "走查样本：选定候选 A 详细设计检查通过（I1.3 ①）", result: "符合", reason: "走查样本：单节点候选，模型层无偏离" }], designFingerprint }] });
  const planId = "plan-e2e-0001";
  await appendRecord(runDir, "ExecutionPlan", { planId, generatedAt: NOW(), leases: [], configDiff: [], units: [{ unitId: "u-01", kind: "节点", nodeId: "N1", nodes: ["N1"], rationale: "走查样本：单节点" }], rounds: [{ checkKind: "执行计划检查", roundNo: 1, planId, reason: "走查样本：检查通过", criteria: [{ criterion: "走查样本：唯一节点单元 goal 非空、必动 ∪ 新建非空（9.4 ⑧）", result: "符合", reason: "走查样本：单节点单元" }], designFingerprint }] });
  /** @type {Array<{ item: "类型检查" | "引用图接缝" | "互斥资源" | "组末合并" | "跨节点 case 实测" | "本层 case 无 已超预估", result: "通过" | "不适用", evidenceRef: string, notApplicableReason?: string }>} */
  const criteria = [
    { item: "类型检查", result: "通过", evidenceRef: "walkthrough:类型检查" },
    { item: "引用图接缝", result: "通过", evidenceRef: "walkthrough:引用图接缝" },
    { item: "互斥资源", result: "通过", evidenceRef: "walkthrough:互斥资源" },
    { item: "组末合并", result: "不适用", evidenceRef: "walkthrough:单节点无节点组", notApplicableReason: "走查样本：单节点层，无节点组可合并（I5.8 不适用）" },
    { item: "跨节点 case 实测", result: "不适用", evidenceRef: "walkthrough:无跨节点 case", notApplicableReason: "走查样本：本层无跨节点 case" },
    { item: "本层 case 无 已超预估", result: "通过", evidenceRef: "walkthrough:case 未超预估" },
  ];
  await appendRecord(runDir, "Development", { records: [{ planId, nodeId: "N1", state: "已集成", anchorCheck: { unchangedRequiredTouchFiles: [{ reason: "走查样本：单节点样本无必动共享文件，不存在越界改动面（I6.3 形式登记）" }] } }], rounds: [{ checkKind: "实现检查", roundNo: 1, layer: 1, reason: "走查样本：检查通过", criteria: [{ criterion: "走查样本：唯一节点 N1 已集成且层末集成六项判据通过（I6.4）", result: "符合", reason: "走查样本：单节点层" }], designFingerprint, planId }], integrations: [{ recordId: "int-e2e-1", planId, layer: 1, nodeGroups: ["N1"], commitHash: head, criteria, occurredAt: NOW() }] });
  await appendRecord(runDir, "Case", { caseId: SAMPLE_CASE_ID, caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fixtures.test.mjs", symbolName: "样本 case（E2E 隔离助手登记，指向一份真实测试文件）", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "样本 case" } }, scope: "节点内", requirementIds: ["R1"], order: 1, command: SAMPLE_CASE_COMMAND, estimatedMs: SAMPLE_CASE_ESTIMATE_MS, state: "已放行", nodeId: "N1", shellAuthors: [{ platform: "pi", sessionId: "sa-822b7704-f210-454a-b49c-70aa2550ad92" }] });
  await appendRecord(runDir, "CaseBook", { testArchive: { manifestRef: "manifest-e2e", profileRefs: [], caseIdRegistryRef: "case-ids-e2e", stagedSamples: { startBlobHashes: {} }, initialRun: { status: "无需初始化" } } });
  return designFingerprint;
}

/** trellis-case:9eb845db-6f1d-41e8-b3e7-c34c3e9a9760 (caseId 9eb845db-6f1d-41e8-b3e7-c34c3e9a9760) */
test("UC1 用 trellis 对自身做一次交付（离线复放：手工等价路径还原期望状态序列）", TODO, async () => {
  await withRunDir(async (runDir) => {
    // 手工等价路径的记录样本：宿主手工落盘第一条转移（配置已填写·对话快照已导出 → 需求），视图与日志一致
    await appendLog(runDir, [["delivery", "（初始）", "配置已填写·对话快照已导出", "需求"]]);
    await writeStateView(runDir, "delivery", "需求");
    await cli(["--help"], 0, /transition/);
    await cli(["status"], 0, /需求|交付/, undefined);
    await cli(["transition", "delivery", "表外事件"], 1, /合法事件/);
    await cli(["status"], 0, /需求|交付/);
    assert.equal(readLog(runDir).length, 1, "表外转移不落盘：日志仍只有样本那一行");
  });
});

/** trellis-annotation: DR-9 乙（外层裁决 A-DR9-1）——测试辅助脚本：在 CLI 导出的最新快照之后再种一份含 ≥1 条用户原话的快照（n + 1），模拟宿主会话读取器的文本提取；CLI exportSnapshot 暂无会话 text 入口（PG-39 开放，另立 DR） */
/** @param {string} runDir @param {string} printedPath @returns {Promise<string>} */
async function plantUserSnapshot(runDir, printedPath) {
  const latest = Number((printedPath.match(/snapshot\/(\d+)\.json/) || [null, "0"])[1]);
  await atomicWriteJson(join(runDir, "snapshot", String(latest + 1) + ".json"), hashEnvelope({
    snapshotVersion: 1, exportedAt: NOW(),
    sources: [{ sessionId: "uc2-user", platform: "pi", relationNote: "UC2 测试样本：用户原话一条" }],
    userMessages: [{ messageId: "uc2-m-1", text: "用技能自己开发自己", sessionId: "uc2-user", timestamp: NOW() }],
    agentEntries: [],
  }));
  return join(runDir, "snapshot", String(latest + 1) + ".json");
}

/** trellis-case:825cf456-e70c-4029-b54a-6e2741d1d996 (caseId 825cf456-e70c-4029-b54a-6e2741d1d996) */
test("UC2 任一任务仓用 CLI 做一次完整交付：snapshot → init → transition → gate → diagram → runCase → finish = 已交付", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    /** trellis-annotation: DR-9 乙——①② 对调（docs/4 步骤 1 快照先于步骤 2 配置）：init 的交付记录初态须含 ≥1 条用户原话（schema conversation.userMessages minItems 1），快照在前 */
    // ① 对话快照导出（CLI 导出 sources；用户原话由测试辅助脚本补种最新快照）
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath);
    // ② 配置门禁：init 校验 runDir/config.json 草稿（技能配置五项 + 档位声明 + 基线 HEAD），读最新快照填 conversation，落配置期门禁记录与交付记录初态；类型检查走注入位
    await plantConfig(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const deliveryInitial = /** @type {{ conversation?: { userMessages?: unknown[] } } | undefined} */ (/** @type {unknown[]} */ (await readRecords(runDir, "Delivery"))[0]);
    assert.ok(deliveryInitial && Array.isArray(deliveryInitial.conversation?.userMessages) && (deliveryInitial.conversation.userMessages.length >= 1), "init 落交付记录初态且 conversation 含用户原话（schema minItems 1；最新快照）");
    // ③ 唯一转移入口推进主机与需求子机；需求梳理产物（目标 + 候选概要设计 A）经 record 登记（schema 校验失败拒写）
    await cli(["transition", "delivery", "配置已填写·对话快照已导出"], 0);
    await cli(["transition", "requirement", "进入需求"], 0);
    await cli(["record", "Requirement", JSON.stringify({ currentModels: [], statedGoals: [{ requirementId: "R1", intentRef: "walkthrough:m-1", excerpt: "用技能自己开发自己", state: "已接住" }], useCases: [], pendingRulings: [], outlines: [buildOutlineA(head)], candidatesCommitHash: head, state: "需求梳理中" })], 0);
    await cli(["transition", "requirement", "需求已梳理"], 0);
    // ④ gate 4b 落门禁执行记录（类型检查走注入位轻量命令，真实 tsc 只在本 case 跑一次的口径不变，I8.8）
    const gate4bText = await cli(["gate", "4b"], 0, /run\/gates\/.*4b\.json/, LIGHT_TYPECHECK);
    /** trellis-annotation: 外层甲案裁决（13b r3）——docs/1 §4.8 case 实跑类事件需门禁记录 = 是（L1193/L1197）：下两条 case 转移 payload 补 gateRecordId（引本步 4b 门禁记录）；动作数据补齐，断言零改动（I9.3） */
    const gateRecordId = (gate4bText.match(/run\/gates\/([^\s)]+)\.json/) || [])[1] ?? "";
    // ⑤ 领域全景图：0.16 新协议 = 任务仓源码静态提取 DomainModelIR（先落合规模型源码，九项门禁零红后生成）
    mkdirSync(join(process.cwd(), "src"), { recursive: true });
    writeFileSync(join(process.cwd(), "src", "order.ts"), [
      "export const ORDER_STATES = ['draft', 'paid'] as const;",
      "export const CONTEXTS = [{ name: 'fulfillment', kind: 'core', memberEntities: ['Order'] }] as const;",
      "export interface Order { status: (typeof ORDER_STATES)[number]; }",
      "defineStateMachine({",
      "  id: 'orderLifecycle', ownerEntity: 'Order', stateField: 'status',",
      "  states: ORDER_STATES, initialState: 'draft',",
      "  transitions: [{ from: 'draft', to: 'paid', event: 'pay' }],",
      "});",
      "",
    ].join("\n"), "utf8");
    await cli(["diagram", "outline", "A"], 0, /artifacts\/domain-panorama-A\.html/);
    // 中段（需求 → 对齐① → 详细设计 → 对齐② → 执行计划 → 停等 → 开发）：LLM 驱动的设计期按走查样本种入，开发期 = 唯一节点已集成
    await plantWalkthrough(runDir, head);
    await cli(["status"], 0, /开发/);
    // 开发 → 验收：以门禁执行记录为证据（docs/3 §3.2 门禁驱动的转移引门禁记录 id）
    const gate13 = await appendRecord(runDir, "GateRecord", { stage: "开发", result: "通过", duration: { wallMs: 1, budgetMs: 10000 }, inputFingerprint: { head, changedFiles: [] } });
    await cli(["transition", "delivery", "实现检查已通过·全部层已完成·端到端实测通过（档位 core）", "--payload", JSON.stringify({ gateRecordId: gate13 })], 0);
    // ⑥ runCase：跑样本里登记的真实 caseId（唯一触发入口，经租约、落 CaseAttempt）
    await cli(["runCase", SAMPLE_CASE_ID], 0, /run\/attempts\/.*\.jsonl/);
    const attempt = /** @type {{ attemptId: string, codeHash: string } | undefined} */ (/** @type {Array<{ attemptId: string, codeHash: string }>} */ (await readRecords(runDir, "CaseAttempt")).at(-1));
    const attemptRef = /** @type {string} */ (attempt?.attemptId);
    assert.ok(attemptRef, "CaseAttempt 落盘并带 attemptId");
    // case 子机：已放行 → 已转绿 → 实测通过（事件名取自转移表，不手写含 markdown 的那条）
    await cli(["transition", "case", "本 case 实跑通过", "--payload", JSON.stringify({ caseId: SAMPLE_CASE_ID, attemptRef, gateRecordId })], 0);
    const passEvent = (await legalEvents("case", "已转绿")).find((e) => e.includes("cpuMs") && e.includes("≤"));
    assert.ok(passEvent, "转移表须有 已转绿 → 实测通过 的事件");
    await cli(["transition", "case", /** @type {string} */ (passEvent), "--payload", JSON.stringify({ caseId: SAMPLE_CASE_ID, attemptRef, gateRecordId })], 0);
    // 验收记录：最新 AcceptanceRun 哈希信封有效，重跑结果通过并引用上面这次真实 attempt（I1.3 以最新且哈希匹配的 AcceptanceRun 为准）
    // codeHash 取上一条 runCase 的 CaseAttempt：同一工作树、L216 同一口径，不重复取样（省一次内容哈希），并证验收记录与执行尝试同源
    const codeHash = /** @type {{ codeHash: string }} */ (attempt).codeHash;
    await appendRecord(runDir, "Acceptance", { runs: [{ runId: "acc-e2e-1", enteredAt: NOW(), enteredContentHash: codeHash, reruns: [{ codeHash, executionScope: "验收全量重跑", caseResults: [{ caseId: SAMPLE_CASE_ID, attemptRef }], designConformanceRef: "dc-e2e-1", verdict: "通过", redItemRefs: [], occurredAt: NOW() }] }], designConformance: [{ round: 1, frozenDesignFingerprint: hashEnvelope(buildOutlineA(head)).hash, items: [], rulings: [] }], changes: [], checks: [], attackRecords: [] });
    /** trellis-annotation: RS-28 挂载②——UC2 finish 前补 archive writeback（步骤 18，I1.12）：终态写回落 testArchiveCommitHash，finish 的五合取核它 */
    const headBeforeArchive = await currentHead();
    await cli(["archive", "writeback"], 0, /testArchiveCommitHash/);
    /** trellis-annotation: RS-28 挂载③——替代原「!existsSync(.test)」断言：临时仓 HEAD 多出 archive writeback 的 testArchiveCommitHash commit */
    assert.ok((await currentHead()) !== headBeforeArchive, "archive writeback 在临时仓 HEAD 多出 testArchiveCommitHash（步骤 18，I1.12）");
    // ⑦ finish：核 I1.3 五合取 → proof.json 与 已交付 同一事务（I1.19）
    await cli(["finish"], 0, /proof\.json/);
    const rendered = await cli(["status", "--render"], 0, /已交付/);
    assert.match(rendered, /已交付/, "终态 = 已交付（确定性断言）");
    // 期望状态序列 = 日志里 delivery 机的 to 序列（docs/1 §4.1 唯一路径：已交付 只能从 验收 进入）
    const deliverySeq = readLog(runDir).map((l) => /** @type {{ machine: string, to: string }} */ (JSON.parse(l))).filter((l) => l.machine === "delivery").map((l) => l.to);
    assert.deepEqual(deliverySeq, ["需求", "对齐①", "详细设计", "对齐②", "执行计划", "停等", "开发", "验收", "已交付"], "期望状态序列");
    const replayed = await replayTransitions(readLog(runDir));
    assert.equal(replayed.delivery, "已交付", "重放日志末态与终态一致（O39）");
  });
});

/** trellis-case:0d3c5308-acc8-4624-86d5-602104b7185e (caseId 0d3c5308-acc8-4624-86d5-602104b7185e) */
test("UC3 概要设计后生成领域全景图供对齐①呈报（I2.16 零红退出 0 并报产物路径；红退出 1 不生成）", TODO, async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    await appendLog(runDir, [["delivery", "（初始）", "配置已填写·对话快照已导出", "需求"]]);
    await writeStateView(runDir, "delivery", "需求");
    // 不合法候选：转移端点 ghost 不在状态集（I2.16 ⑤），模型门禁必红
    const invalid = { ...buildOutlineA(head), outlineId: "不合法的候选", coreModels: [{ domain: "交付", entities: [{ name: "交付", coreFields: ["state"] }], stateMachines: [{ ownerEntity: "交付", states: ["需求", "已交付"], initialState: "需求", transitions: [{ from: "需求", to: "ghost", event: "x" }] }] }] };
    await cli(["record", "Requirement", JSON.stringify({ currentModels: [], statedGoals: [{ requirementId: "R3", intentRef: "walkthrough:m-3", excerpt: "通过概要设计后，直接可以生成这样的图", state: "已接住" }], useCases: [], pendingRulings: [], outlines: [buildOutlineA(head), invalid], candidatesCommitHash: head, state: "概要检查中" })], 0);
    await cli(["diagram", "outline", "A"], 0, /views\/domain-panorama-A\.html/);
    await cli(["diagram", "outline", "不合法的候选"], 1, /I2\.16|模型一致性/);
    assert.equal(existsSync(join(runDir, "views", "domain-panorama-不合法的候选.html")), false, "红 = 不生成视图");
  });
});

/** trellis-case:0419a436-a89c-4e31-a0ef-d314615ac083 (caseId 0419a436-a89c-4e31-a0ef-d314615ac083) */
test("UC4 表外转移退出 1 不落盘；重启后 status 重放 log/transitions.jsonl 与 state/*.json 比对一致", TODO, async () => {
  await withRunDir(async (runDir) => {
    await appendLog(runDir, [["delivery", "（初始）", "配置已填写·对话快照已导出", "需求"]]);
    await writeStateView(runDir, "delivery", "需求");
    await cli(["transition", "delivery", "表外事件"], 1, /合法事件/);
    assert.equal(readLog(runDir).length, 1, "表外转移不落盘");
    await cli(["status", "--render"], 0, /一致性|七机|记录/);
  });
});
