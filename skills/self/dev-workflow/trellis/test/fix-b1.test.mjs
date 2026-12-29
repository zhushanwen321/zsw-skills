// fix-b1：cli 层门禁与命令缺陷修复批次的回归（修复清单 1–21 中要求 cli 侧落地的条目）。
// 隔离同 e2e 口径：TRELLIS_HOME 指临时目录 + 临时 git 仓作 repoDir（docs/3 §4.1），不读不写真实执行目录。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCaseRun, runCli } from "../cli/trellis.mjs";
import { activeDeliveryPath, atomicWriteJson, claimActiveDelivery, hashEnvelope, resolveRunDir } from "../lib/store.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { contentHash, currentHead } from "../lib/git.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
/** 注入位：类型检查用 shell 内建 true，不起 node 子进程（RunCliOptions.typecheckCommand） */
const LIGHT_TYPECHECK = { typecheckCommand: "true" };
const NOW = () => new Date().toISOString();
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };

/**
 * 跑一条 CLI 命令并断言退出码与输出（stdout + stderr 合并匹配）。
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

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @param {string} [delivery]
 * @returns {Promise<T>}
 */
async function withRunDir(fn, delivery = "d-b1") {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-b1-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-b1-repo-"));
  spawnGit(repoDir, ["init", "-q"]);
  writeFileSync(join(repoDir, "README.md"), "# trellis fix-b1 task repo\n");
  spawnGit(repoDir, ["add", "README.md"]);
  spawnGit(repoDir, ["-c", "user.email=b1@example.invalid", "-c", "user.name=b1", "commit", "-q", "-m", "b1 seed"]);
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

/** @param {string} cwd @param {string[]} args @returns {void} */
function spawnGit(cwd, args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if ((run.status ?? -1) !== 0) throw new Error("git " + args.join(" ") + " 失败：" + run.stderr);
}

/**
 * 配置草稿（docs/3 §4.2：SkillConfig 五项 + 档位声明 + 基线；config-sample 为模板）。
 * @param {string} runDir
 * @param {Record<string, unknown>} [overrides]
 */
async function plantConfig(runDir, overrides = {}) {
  /** @type {Record<string, unknown>} */
  const sample = JSON.parse(readFileSync(join(SKILL_DIR, "templates", "config-sample.json"), "utf8"));
  const { note, ...skillConfig } = sample;
  await atomicWriteJson(join(runDir, "config.json"), { ...skillConfig, testCommand: "node --test test/fixtures.test.mjs", baselineCommit: "HEAD", ...overrides });
}

/**
 * 在 CLI 导出的最新快照之后再种一份含 ≥1 条用户原话的快照（模拟宿主会话读取器，e2e 同款助手）。
 * @param {string} runDir
 * @param {string} printedPath
 * @returns {Promise<string>}
 */
async function plantUserSnapshot(runDir, printedPath) {
  const latest = Number((printedPath.match(/snapshot\/(\d+)\.json/) || [null, "0"])[1]);
  await atomicWriteJson(join(runDir, "snapshot", String(latest + 1) + ".json"), hashEnvelope({
    snapshotVersion: 1, exportedAt: NOW(),
    sources: [{ sessionId: "b1-user", platform: "pi", relationNote: "fix-b1 测试样本：用户原话一条" }],
    userMessages: [{ messageId: "b1-m-1", text: "用技能自己开发自己", sessionId: "b1-user", timestamp: NOW() }],
    agentEntries: [],
  }));
  return join(runDir, "snapshot", String(latest + 1) + ".json");
}

/**
 * schema 合法的最小 Delivery 聚合（cli.test deliveryRecord 同源形态）。
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 * @returns {Record<string, unknown>}
 */
function deliveryRecord(runDir, state, extra = {}) {
  const now = NOW();
  const plans = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state) ? [{ planId: "p-b1", generatedAt: now }] : [];
  return {
    deliveryId: "d-b1",
    name: "d-b1",
    taskRepo: process.cwd(),
    runDir,
    skillVersion: "0.0.0",
    state,
    config: { languageType: ["mjs"], tierThresholds: BASIS },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: BASIS, occurredAt: now }],
    conversation: { snapshotVersion: 1, exportedAt: now, sources: [{ sessionId: "s-1", platform: "pi", relationNote: "主会话" }], userMessages: [{ messageId: "m-1", text: "用 trellis 对自身做一次交付", sessionId: "s-1", timestamp: now }] },
    plans,
    delegationTransitions: [],
    designRevisions: [],
    confirmations: [],
    ...extra,
  };
}

/**
 * I2.16 零红的最小概要候选（e2e buildOutlineA 同款六项判据）。
 * @param {string} head 任务仓当前 HEAD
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
    candidateCode: [{ nodeType: "声明", symbolName: "buildOutlineA", candidateMarker: { markerForm: "trellis-annotation: fix-b1 概要候选样本", candidateId: "A" }, codeLink: { file: "skills/self/dev-workflow/trellis/test/fix-b1.test.mjs", symbolName: "buildOutlineA", lineCount: 12, commitHash: head, astLocator: { type: "函数", name: "buildOutlineA" } } }],
  };
}

/**
 * 登记一个已放行的最小 case（runCase 各用例共用）。
 * @param {string} runDir
 * @param {string} caseId
 * @param {string} command
 * @returns {Promise<string>} 任务仓 HEAD
 */
async function plantCase(runDir, caseId, command) {
  const head = /** @type {string} */ (await currentHead());
  await appendRecord(runDir, "Case", {
    caseId,
    caseIdMarker: { file: "skills/self/dev-workflow/trellis/test/fix-b1.test.mjs", symbolName: "fix-b1 样本 case", lineCount: 1, commitHash: head, astLocator: { type: "it", name: "fix-b1 样本 case" } },
    scope: "节点内",
    requirementIds: ["R1"],
    order: 1,
    command,
    estimatedMs: 150,
    state: "已放行",
    nodeId: "N1",
    shellAuthors: [{ platform: "pi", sessionId: "sa-b1" }],
  });
  return head;
}

/** @param {string} runDir @param {string} machine @param {string} state @returns {Promise<void>} */
async function writeStateView(runDir, machine, state) {
  await atomicWriteJson(join(runDir, "state", machine + ".json"), hashEnvelope({ machine, state, updatedAt: NOW() }));
}

/** @param {string} runDir @returns {string[]} run/gates 下记录文件名 */
function gateFileNames(runDir) {
  const dir = join(runDir, "run", "gates");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

/** 修复清单 2（SMR-2 cli 侧） */
test("fix-b1 SMR-2：init 后七机初始视图在场（无（初始）行机跳过并注明），且不抢首步（初始）行", async () => {
  await withRunDir(async (runDir) => {
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath.text);
    await plantConfig(runDir);
    const { text } = await cli(["init"], 0, /初始视图跳过：impl-record/, LIGHT_TYPECHECK);
    assert.match(text, /初始视图跳过：impl-record（表无（初始）行/, "无（初始）行的机跳过并注明");
    const expectInitial = {
      delivery: ["需求"],
      requirement: ["需求梳理中"],
      "requirement-item": ["未接住"],
      design: ["模型补全中"],
      case: ["已登记"],
    };
    for (const [machine, initial] of Object.entries(expectInitial)) {
      const view = /** @type {{ state?: unknown; initialStates?: unknown }} */ (JSON.parse(readFileSync(join(runDir, "state", machine + ".json"), "utf8")));
      assert.equal(view.state, null, machine + " 初始视图 state 置空（不抢首步（初始）行，lib repairReplayView 兼容）");
      assert.deepEqual(view.initialStates, initial, machine + " 初始视图带 to 值集");
    }
    assert.ok(!existsSync(join(runDir, "state", "impl-record.json")), "impl-record 无（初始）行 → 跳过");
    // 视图在场不破坏转移：首步仍走（初始）行，退 0 落日志
    await cli(["transition", "delivery", "配置已填写·对话快照已导出"], 0);
    assert.ok(readFileSync(join(runDir, "log", "transitions.jsonl"), "utf8").includes("配置已填写"), "首步转移落日志（视图未劫持（初始）行）");
  });
});

/** 修复清单 4（CD-4）：judge 抛设施错误 → 幂等重试一次仍失败 → result='设施错误' 红项 + 退 2，不判红 */
test("fix-b1 CD-4：judge 设施错误重试一次仍失败 → 设施错误门禁记录退 2，不判红", async () => {
  await withRunDir(async (runDir) => {
    mkdirSync(join(runDir, "records"), { recursive: true });
    writeFileSync(join(runDir, "records", "requirement.json"), "{\"broken\":", "utf8");
    const { text } = await cli(["gate", "15b"], 2, /设施错误/);
    assert.ok(!/门禁判红/.test(text), "设施错误不写判红文案（I1.21 不驱动交付状态）");
    const names = gateFileNames(runDir);
    assert.equal(names.length, 1, "重试后落一条设施错误门禁记录：" + names.join(","));
    const record = /** @type {{ result?: unknown; redItems?: Array<{ category?: unknown; recoveryAction?: unknown }> }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", names[0]), "utf8")));
    assert.equal(record.result, "设施错误", "result = 设施错误（不判红）");
    assert.equal(record.redItems?.[0]?.category, "设施错误", "红项类别 = 设施错误");
    assert.match(String(record.redItems?.[0]?.recoveryAction), /I1\.21/, "红项带恢复动作与重试语义");
  });
});

/** 修复清单 5（INJ-3） */
test("fix-b1 INJ-3：record 拒 TransitionLogEntry / GateRecord（唯一入口 transition / gate）；Delivery 改 delegationTransitions 退 2", async () => {
  await withRunDir(async (runDir) => {
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath.text);
    await plantConfig(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    await cli(["record", "TransitionLogEntry", JSON.stringify({ machine: "delivery", event: "x", from: "（初始）", to: "需求" })], 2, /唯一入口/);
    await cli(["record", "GateRecord", JSON.stringify({ gateId: "g-x", stage: "需求", result: "通过", duration: { wallMs: 1 }, inputFingerprint: { head: "", changedFiles: [] } })], 2, /唯一入口/);
    await cli(["record", "Delivery", JSON.stringify(deliveryRecord(runDir, "需求", { delegationTransitions: [{ transitionId: "dt-x", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() }] }))], 2, /delegationTransitions/);
    const deliveries = await readRecords(runDir, "Delivery");
    assert.equal((/** @type {{ delegationTransitions?: unknown[] }} */ (deliveries[0])).delegationTransitions?.length ?? 0, 0, "拒绝不落盘：聚合托管切换记录不变（I1.11）");
  });
});

/** 修复清单 6（INJ-5） */
test("fix-b1 INJ-5：commit --hash 与 init baselineCommit 非法形态 = 用法错误退 2", async () => {
  await withRunDir(async (runDir) => {
    await cli(["commit", "candidate", "--step", "4b", "--hash", "ZZZ; rm -rf /"], 2, /hex 小写 6–40 位/);
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求"));
    const ok = await cli(["commit", "candidate", "--step", "4b", "--hash", "a1b2c3d"], 0);
    assert.ok(ok.out.includes("a1b2c3d"), "合法 hash 退 0（形态校验与位置参数回填不误伤）");
  });
});

test("fix-b1 INJ-5：init config baselineCommit 非法形态退 2（HEAD 字面量与 hex 放行）", async () => {
  await withRunDir(async (runDir) => {
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath.text);
    await plantConfig(runDir, { baselineCommit: "HEAD; curl evil.example" });
    await cli(["init"], 2, /hex 小写 6–40 位/);
    await plantConfig(runDir, { baselineCommit: "not-a-hash" });
    await cli(["init"], 2, /hex 小写 6–40 位/);
  });
});

/** 修复清单 7（OOB-6） */
test("fix-b1 OOB-6：统一解析——flag 值缺失 / 未知 flag 退 2；已识别 flag 剥离后位置参数按序回填", async () => {
  await withRunDir(async (runDir) => {
    await cli(["transition", "delivery", "事件", "--payload", "--output"], 2, /需要一个值/);
    await cli(["gate", "4b", "--nope"], 2, /未知 flag/);
    await cli(["gate", "4b", "--output", "x.json"], 2, /未知 flag/, LIGHT_TYPECHECK);
    // flag 已剥离：位置参数 = [candidate]，--hash / --step 乱序也按序回填 → 正常登记退 0
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求"));
    const ok = await cli(["commit", "candidate", "--hash", "a1b2c3d", "--step", "4b"], 0);
    assert.ok(ok.out.includes("a1b2c3d"), "flag 乱序不吞位置参数：commit 正常落 commits");
  });
});

/** 修复清单 17（ATB-3）：类型检查 runner 起不来 = 设施错误退 2，不再判设计类类型错误 */
test("fix-b1 ATB-3：类型检查命令起不来 → 设施错误记录退 2（红项类别 = 设施错误，非设计类）", async () => {
  await withRunDir(async (runDir) => {
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath.text);
    await plantConfig(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const head = /** @type {string} */ (await currentHead());
    await appendRecord(runDir, "Requirement", { statedGoals: [{ requirementId: "R1", intentRef: "b1:m-1", excerpt: "目标", state: "已接住" }], useCases: [], pendingRulings: [], candidatesCommitHash: head, state: "概要检查中", currentModels: [], constraints: [] });
    await cli(["gate", "4b"], 2, /设施错误/, { typecheckCommand: "trellis-missing-runner-b1-xyz" });
    const names = gateFileNames(runDir);
    const record = /** @type {{ result?: unknown; redItems?: Array<{ category?: unknown }> }} */ (JSON.parse(readFileSync(join(runDir, "run", "gates", names.at(-1) ?? ""), "utf8")));
    assert.equal(record.result, "设施错误", "命令起不来 = 设施错误记录（不是设计类判红）");
    assert.equal(record.redItems?.[0]?.category, "设施错误", "红项类别 = 设施错误");
  });
});

/** 修复清单 8（CD-10） */
test("fix-b1 CD-10：status O39 不一致退 2 带恢复动作；--render 经重放核对后写 views/status.md；七机固定全集", async () => {
  await withRunDir(async (runDir) => {
    const lines = [JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", from: "（初始）", event: "配置已填写·对话快照已导出", to: "需求", at: NOW() }))];
    writeFileSync(join(runDir, "log", "transitions.jsonl"), lines.join("\n") + "\n", "utf8");
    await writeStateView(runDir, "delivery", "对齐①");
    const { text } = await cli(["status"], 2, /设施错误|不一致/);
    assert.match(text, /下一次转移将按日志重放自动修复视图/, "O39 不一致带恢复动作");
    await writeStateView(runDir, "delivery", "需求");
    const ok = await cli(["status", "--render"], 0, /七机当前态/);
    assert.match(ok.text, /delivery 当前态：需求/, "重放一致后输出七机全集当前态");
    assert.match(ok.text, /requirement 当前态：/, "七机固定全集（不止日志里出现过的机）");
    assert.ok(existsSync(join(runDir, "views", "status.md")), "--render 经重放核对后写 views/status.md");
    assert.match(readFileSync(join(runDir, "views", "status.md"), "utf8"), /status/, "视图文件内容在场");
  });
});

/** 修复清单 9（CD-11） */
test("fix-b1 CD-11：snapshot 版本递增 + 与上一份 diff 摘要；Delivery.conversation 更新为当前版本", async () => {
  await withRunDir(async (runDir) => {
    const first = await cli(["snapshot"], 0, /首份快照（版本 1），无 diff/);
    assert.match(first.text, /snapshot\/1\.json/);
    await plantUserSnapshot(runDir, first.text.match(/snapshot\/1\.json/) ? join(runDir, "snapshot", "1.json") : "");
    await plantConfig(runDir);
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const third = await cli(["snapshot"], 0, /snapshot\/3\.json/);
    assert.match(third.text, /diff：added 0 removed 1 changed 0/, "与版本 2 的差分摘要（重导出少一条原话）");
    const deliveries = await readRecords(runDir, "Delivery");
    const conversation = /** @type {{ conversation?: { snapshotVersion?: number } }} */ (deliveries[0])?.conversation;
    assert.equal(conversation?.snapshotVersion, 3, "Delivery.conversation 更新为当前快照版本号");
    const snapshot3 = /** @type {{ snapshotVersion?: number }} */ (JSON.parse(readFileSync(join(runDir, "snapshot", "3.json"), "utf8")));
    assert.equal(snapshot3.snapshotVersion, 3, "快照文件版本号单调递增（不再恒为 1）");
  });
});

/** 修复清单 10（CD-12） */
test("fix-b1 CD-12：diagram 单参按交付当前态推导种类（需求 → outline）；无法唯一确定退 2", async () => {
  await withRunDir(async (runDir) => {
    // 0.16 新协议：图从任务仓源码静态提取 DomainModelIR——先在临时仓落合规模型源码（九项零红）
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
    const head = /** @type {string} */ (await currentHead());
    writeFileSync(join(runDir, "log", "transitions.jsonl"), JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", from: "（初始）", event: "配置已填写·对话快照已导出", to: "需求", at: NOW() })) + "\n", "utf8");
    await writeStateView(runDir, "delivery", "需求");
    await appendRecord(runDir, "Requirement", { currentModels: [], statedGoals: [], useCases: [], pendingRulings: [], outlines: [buildOutlineA(head)], candidatesCommitHash: head, state: "概要检查中" });
    await cli(["diagram", "A"], 0, /artifacts\/domain-panorama-A\.html/);
    await writeStateView(runDir, "delivery", "已放弃");
    await cli(["diagram", "A"], 2, /无法唯一确定/);
    await cli(["diagram", "outline", "A"], 0, /artifacts\/domain-panorama-A\.html/, undefined);
  });
});

/** 修复清单 12（MPI-2 / SMW-10） */
test("fix-b1 MPI-2/SMW-10：runCase 防重入（占位行 pid 存活）退 2；HEAD 前进 → 过期", async () => {
  await withRunDir(async (runDir) => {
    const caseId = "b1-reentry-case";
    await plantCase(runDir, caseId, "node -e \"\"");
    await appendRecord(runDir, "CaseAttempt", { attemptId: "attempt-b1-stale", caseId, startedAt: NOW(), headAtStart: "", codeHash: "", triggerSource: "runCase 命令", command: "node -e \"\"", pid: (/** @type {{ pid?: number }} */ (/** @type {unknown} */ (process))).pid ?? 0 });
    await cli(["runCase", caseId], 2, /I8\.13 防重入/);
    // 过期：case 命令在任务仓 HEAD 上前进 → 完成时 currentHead ≠ headAtStart → result='过期' 退 1
    const driftCase = "b1-drift-case";
    process.env.TRELLIS_B1_REPO = process.cwd();
    try {
      await plantCase(runDir, driftCase, 'git -C "$TRELLIS_B1_REPO" -c user.email=b1@example.invalid -c user.name=b1 commit -q --allow-empty -m drift');
      const { text } = await cli(["runCase", driftCase], 1, /过期/);
      assert.match(text, /恢复动作/, "过期红项带恢复动作");
      const attempts = /** @type {Array<{ caseId: string; result?: string }>} */ (await readRecords(runDir, "CaseAttempt"));
      assert.equal(attempts.filter((entry) => entry.caseId === driftCase).at(-1)?.result, "过期", "过期结果如实落 attempt 行");
    } finally {
      delete process.env.TRELLIS_B1_REPO;
    }
  });
});

/** 修复清单 13（MPI-5 / MPI-6）：三路结构化分类 + 集成（超时注入位 / 计量缺失） */
test("fix-b1 MPI-5/6：classifyCaseRun 三路（spawnFailed / timedOut / cpuRawMs null）", () => {
  assert.deepEqual({ r: classifyCaseRun({ exitCode: null, timedOut: false, spawnFailed: true, cpuRawMs: null, cpuMs: 0 }).result, c: classifyCaseRun({ exitCode: null, timedOut: false, spawnFailed: true, cpuRawMs: null, cpuMs: 0 }).code }, { r: "执行错误", c: 2 });
  const timeout = classifyCaseRun({ exitCode: null, timedOut: true, spawnFailed: false, cpuRawMs: null, cpuMs: 0 });
  assert.equal(timeout.result, "超时");
  assert.equal(timeout.code, 1);
  assert.equal(timeout.facility, false);
  const noCpu = classifyCaseRun({ exitCode: 0, timedOut: false, spawnFailed: false, cpuRawMs: null, cpuMs: 0 });
  assert.deepEqual({ r: noCpu.result, c: noCpu.code, f: noCpu.facility }, { r: "执行错误", c: 2, f: true }, "计量缺失 = 设施错误退 2");
  const pass = classifyCaseRun({ exitCode: 0, timedOut: false, spawnFailed: false, cpuRawMs: 100, cpuMs: 100 });
  assert.deepEqual({ r: pass.result, c: pass.code }, { r: "通过", c: 0 });
});

test("fix-b1 MPI-5/6 集成：caseTimeoutMs 注入位 → timedOut 超时退 1；逃逸后代 → cpuRawMs null 执行错误退 2", async () => {
  await withRunDir(async (runDir) => {
    await plantCase(runDir, "b1-timeout-case", "sleep 5");
    const { text } = await cli(["runCase", "b1-timeout-case"], 1, /超时/, { caseTimeoutMs: 300 });
    assert.match(text, /只认 executor timedOut/, "超时只认结构化 timedOut（不再 stderr 正则）");
    const attempts = /** @type {Array<{ caseId: string; result?: string }>} */ (await readRecords(runDir, "CaseAttempt"));
    assert.equal(attempts.filter((entry) => entry.caseId === "b1-timeout-case").at(-1)?.result, "超时", "超时结果如实落 attempt 行");
    await plantCase(runDir, "b1-escape-case", "(sleep 2 &); exit 0");
    const escaped = await cli(["runCase", "b1-escape-case"], 2, /设施错误/);
    assert.match(escaped.text, /CPU 计量缺失|重跑 runCase/, "计量缺失设施错误带恢复动作");
    const rows = /** @type {Array<{ caseId: string; result?: string; cpuNote?: string }>} */ (await readRecords(runDir, "CaseAttempt"));
    const last = rows.filter((entry) => entry.caseId === "b1-escape-case").at(-1);
    assert.equal(last?.result, "执行错误", "计量缺失结果如实落 attempt 行");
    assert.ok(last?.cpuNote !== undefined && last.cpuNote !== "", "cpuNote 写进 CaseAttempt 字段");
  });
});

/** 修复清单 2（CD-2 gate 13 真判据 I6.4） */
test("fix-b1 CD-2：gate 13 核 I6.4 六项判据（逐项通过/不适用+理由/证据可解析）；缺判据判红", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    const criteria = [
      { item: "类型检查", result: "通过", evidenceRef: "g-ev-1" },
      { item: "引用图接缝", result: "通过", evidenceRef: "g-ev-2" },
      { item: "互斥资源", result: "通过", evidenceRef: "g-ev-3" },
      { item: "组末合并", result: "不适用", evidenceRef: "g-ev-4", notApplicableReason: "单节点层无节点组" },
      { item: "跨节点 case 实测", result: "不适用", evidenceRef: "g-ev-5", notApplicableReason: "本层无跨节点 case" },
      { item: "本层 case 无 已超预估", result: "通过", evidenceRef: "g-ev-6" },
    ];
    const plantDevelopment = /** @param {typeof criteria} items @returns {Promise<void>} */ async (items) => {
      await appendRecord(runDir, "Development", { records: [], integrations: [{ recordId: "int-b1-1", planId: "p-b1", layer: 1, nodeGroups: ["N1"], commitHash: head, criteria: items, occurredAt: NOW() }] });
    };
    for (let index = 1; index <= 6; index += 1) {
      // resolveRef 走 readEnvelopeJson：证据文件必须带哈希信封（半截 / 无信封 = 拒读 = 判红证据缺失）
      await atomicWriteJson(join(runDir, "run", "gates", "g-ev-" + String(index) + ".json"), hashEnvelope({ gateId: "g-ev-" + String(index), note: "证据样本" }));
    }
    await plantDevelopment(criteria);
    const ok = await cli(["gate", "13", "--payload", JSON.stringify({ layer: 1 })], 0, /run\/gates\/g-\d+-13\.json/);
    assert.match(ok.text, /run\/gates\/g-\d+-13\.json/, "铸号形态 g-<序号>-13（不再 Date.now() 撞名）");
        const priorDevelopment = /** @type {{ integrations?: unknown[] }} */ (/** @type {unknown[]} */ ((await readRecords(runDir, "Development")))[0]);
    await appendRecord(runDir, "Development", { records: [], integrations: [.../** @type {unknown[]} */ (priorDevelopment.integrations ?? []), { recordId: "int-b1-2", planId: "p-b1", layer: 2, nodeGroups: ["N2"], commitHash: head, criteria: criteria.slice(0, 4), occurredAt: NOW() }] });
    const { text } = await cli(["gate", "13", "--payload", JSON.stringify({ layer: 2 })], 1, /判红/);
    assert.match(text, /组末合并|跨节点 case 实测/, "缺判据逐条红项带类别与恢复动作");
  });
});

/** 修复清单 15（MPI-4 / SMW-8 cli） */
test("fix-b1 MPI-4/SMW-8：finish 到已交付后释放单活跃登记；status 终态回退可定位并渲染", async () => {
  await withRunDir(async (runDir) => {
    const head = /** @type {string} */ (await currentHead());
    const chain = [
      ["delivery", "（初始）", "配置已填写·对话快照已导出", "需求"],
      ["delivery", "需求", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", "对齐①"],
      ["delivery", "对齐①", "呈报已发送·授权托管为真", "详细设计"],
      ["delivery", "详细设计", "详细设计检查已通过（符合候选集非空）·待裁决需求已处置", "对齐②"],
      ["delivery", "对齐②", "呈报已发送·授权托管为真", "执行计划"],
      ["delivery", "执行计划", "执行计划检查已通过·当前份 = 首份（scope = 全量）或 范围已变（basedOnRevision.scopeChanged = 是）", "停等"],
      ["delivery", "停等", "呈报已发送·授权托管为真", "开发"],
      ["delivery", "开发", "实现检查已通过·全部层已完成·端到端实测通过（档位 core）", "验收"],
    ];
    let seq = 0;
    writeFileSync(join(runDir, "log", "transitions.jsonl"), chain.map(([machine, from, event, to]) => JSON.stringify(hashEnvelope({ seq: ++seq, machine, event, from, to, at: NOW() }))).join("\n") + "\n", "utf8");
    await writeStateView(runDir, "delivery", "验收");
    const fingerprint = hashEnvelope(buildOutlineA(head)).hash;
    await appendRecord(runDir, "DetailedDesign", { outlineRef: { outlineId: "A" }, candidates: [{ candidateId: "A", approach: "单节点", status: "在选" }], selectedVariant: { candidateId: "A" }, candidatesCommitHash: head, cleanupCommitHash: head, typeCheckRecordId: "b1:类型检查", state: "已冻结", rounds: [{ checkKind: "详细设计检查", roundNo: 1, candidateId: "A", candidatesCommitHash: head, reason: "样本：检查通过", criteria: [{ criterion: "样本：唯一候选检查通过", result: "符合", reason: "样本" }], designFingerprint: fingerprint }] });
    const codeHash = await contentHash("HEAD", process.cwd());
    await appendRecord(runDir, "Acceptance", { runs: [{ runId: "acc-b1", enteredAt: NOW(), enteredContentHash: codeHash, reruns: [{ codeHash, executionScope: "验收全量重跑", caseResults: [], designConformanceRef: "dc-b1", verdict: "通过", redItemRefs: [], occurredAt: NOW() }] }], designConformance: [{ round: 1, frozenDesignFingerprint: fingerprint, items: [], rulings: [] }], changes: [], checks: [], attackRecords: [] });
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "验收", { testArchiveCommitHash: head, baselineCommit: { hash: head, source: "配置时 HEAD", lockedAt: NOW() } }));
    const registrationFile = activeDeliveryPath(process.cwd());
    assert.ok(existsSync(registrationFile), "前置：单活跃登记在场");
    await cli(["finish"], 0, /proof\.json/);
    assert.equal(existsSync(registrationFile), false, "已交付后单活跃登记释放（docs/3 §4.1）");
    assert.equal((/** @type {{ state?: string } | undefined} */ ((await readRecords(runDir, "Delivery")).at(-1)))?.state, "已交付", "finish 原子转移已交付");
    // status 终态回退：登记已释放仍可定位（存储根扫描）并渲染
    const rendered = await cli(["status", "--render"], 0, /已交付/);
    assert.match(rendered.text, /delivery 当前态：已交付/, "status 终态回退输出七机态");
    assert.match(rendered.text, /已释放/, "status 注明登记已释放（终态回退）");
    assert.ok(existsSync(join(runDir, "views", "status.md")), "终态回退 --render 仍写视图");
  });
});

/** 修复清单 19（15b config 五键 + CD-7 testCommand 空串） */
test("fix-b1 15b/CD-7：init 落 Delivery.config 五键（tier 留文件侧）；testCommand 显式空串 = 无既有套件通过", async () => {
  await withRunDir(async (runDir) => {
    const snapshotPath = await cli(["snapshot"], 0, /snapshot\//);
    await plantUserSnapshot(runDir, snapshotPath.text);
    await plantConfig(runDir, { testCommand: "", attackCards: [{ cardId: "c1", reason: "full 档样本" }], tier: "full" });
    await cli(["init"], 0, undefined, LIGHT_TYPECHECK);
    const deliveries = await readRecords(runDir, "Delivery");
    const config = /** @type {Record<string, unknown>} */ ((/** @type {{ config?: Record<string, unknown> }} */ (deliveries[0])).config ?? {});
    assert.deepEqual(Object.keys(config).sort(), ["attackCards", "languageType", "testCommand", "testExcludeArgs", "tierThresholds"], "Delivery.config 只落 SkillConfig 五键（tier / note / baselineCommit 不入）");
    const draft = /** @type {{ tier?: string; baselineCommit?: string }} */ (JSON.parse(readFileSync(join(runDir, "config.json"), "utf8")));
    assert.equal(draft.tier, "full", "config.json 草稿保持全量（tier 留在文件侧）");
    assert.ok(typeof draft.baselineCommit === "string" && /^[0-9a-f]{40}$/.test(draft.baselineCommit), "config.json 侧基线解析为完整 hash（I1.13）");
    const attempts = await readRecords(runDir, "CaseAttempt");
    assert.equal(attempts.length, 0, "空 testCommand 跳过可执行探测（无既有套件，I9.8），不产生探测残留");
  });
});

/** 修复清单 20（15b I1.11 提示词） */
test("fix-b1 I1.11：托管态命令返回携带逐字固定提示词；非托管不附加；不写交付字段", async () => {
  await withRunDir(async (runDir) => {
    const delegatedSwitch = { transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() };
    await appendRecord(runDir, "Delivery", deliveryRecord(runDir, "需求", { delegationTransitions: [delegatedSwitch] }));
    const delegated = await cli(["snapshot"], 0, undefined);
    assert.ok(delegated.out.includes("当前处于授权托管：你可自行裁决待裁决项与候选选择，不得伪造用户原话；每项处置必须登记托管处置并进入残余清单。"), "托管态逐字提示词（I1.11 原文）");
    // 切回用户接管（在既有记录上追加，不清历史）：末条 = 用户接管 → 非托管不附加
    const last = (await readRecords(runDir, "Delivery")).at(-1);
    await appendRecord(runDir, "Delivery", { .../** @type {Record<string, unknown>} */ (last), delegationTransitions: [delegatedSwitch, { transitionId: "dt-2", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }] });
    const released = await cli(["snapshot"], 0, undefined);
    assert.ok(!released.out.some((line) => line.includes("当前处于授权托管")), "非托管不附加提示词");
    const deliveries = await readRecords(runDir, "Delivery");
    assert.deepEqual(Object.keys(/** @type {Record<string, unknown>} */ (deliveries.at(-1))).filter((key) => key.includes("提示词") || key.includes("prompt")), [], "提示词不写交付字段");
  });
});
