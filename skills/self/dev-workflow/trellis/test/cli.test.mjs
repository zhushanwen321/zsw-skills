// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS, parseArgv, runCli, usageText } from "../cli/trellis.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readJson, resolveRunDir } from "../lib/store.mjs";

/** trellis-case:e5157b96-1132-4c61-a52b-e8398d9d1e6e (caseId e5157b96-1132-4c61-a52b-e8398d9d1e6e) */
/** trellis-annotation: N4 接通 cli 分发，节点内 case e5157b96 去 skip 转绿（I8.7）；断言一行未改 */
test("CLI 接线：12 条命令分发与退出码契约（0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误）", async () => {
  assert.equal(COMMANDS.length, 12);
  assert.deepEqual(parseArgv(["transition", "delivery", "需求已梳理"]), { help: false, command: "transition", args: ["delivery", "需求已梳理"] });
  const io = { stdout: () => {}, stderr: () => {} };
  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["不存在的命令"], io), 2);
  assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外转移退出 1 且不落盘（docs/3 §3.1）");
  /** trellis-annotation: G-L2-N4-02 负例（12a 实现检查第 1 轮）：payload.currentState 由 CLI 删除（当前态不得声明，R-1）——带 currentState 的表外事件仍退出 1 且不落盘 */
  assert.equal(await runCli(["transition", "delivery", "表外事件", "--payload", JSON.stringify({ currentState: "需求" })], io), 1);
  assert.ok(usageText().includes("diagram"));
});

const TODO = { skip: "待 DR-6 新份 N1 / N4 实现（requiresGateRecord / transitionPrecheck 路由）" };

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-cli-home-"));
  process.env.TRELLIS_HOME = home;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-cli-repo-"));
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-cli" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: new Date().toISOString() });
    return await fn(runDir);
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/** trellis-case:9f70451a-1bf4-415a-80ec-47ae928f9b7a (caseId 9f70451a-1bf4-415a-80ec-47ae928f9b7a) */
test("CLI transition 前置核路由：门禁驱动事件缺 gateRecordId 退出 2 不落盘 / 用户原话驱动缺引用退出 2 不落盘 / 表外事件退出 1 不落盘 / 带在场且一致的 gateRecordId 退出 0 落盘（DR-6）", TODO, async () => {
  await withRunDir(async (runDir) => {
    await atomicWriteJson(join(runDir, "state", "delivery.json"), hashEnvelope({ machine: "delivery", state: "需求", updatedAt: new Date().toISOString() }));
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const io = { stdout: (/** @type {string} */ line) => out.push(line), stderr: (/** @type {string} */ line) => err.push(line) };
    const logFile = join(runDir, "log", "transitions.jsonl");
    const logLines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "").split("\n").filter((line) => line.trim() !== "");
    const gatedEvent = "概要设计检查已通过（符合候选集非空）·待裁决需求已处置";
    assert.equal(await runCli(["transition", "delivery", gatedEvent], io), 2, "门禁驱动事件（表 requiresGateRecord = true）缺 gateRecordId = 退出 2，不落盘（docs/3 §3.2）");
    assert.match(err.join("\n"), /gateRecordId/, "退出 2 的报错指向缺的证据 gateRecordId");
    assert.equal(await runCli(["transition", "delivery", "用户已放弃"], io), 2, "用户原话驱动事件缺 userQuoteRefs / snapshotRef = 退出 2，不落盘（I1.2）");
    assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外事件 = 退出 1，不落盘（docs/3 §3.2）");
    assert.deepEqual(logLines(), [], "三次拒绝均不落盘：log/transitions.jsonl 无新增行");
    assert.equal(/** @type {{ state: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "需求", "三次拒绝后 state/<machine>.json 不变");
    const gateRecordId = "g-1-需求";
    await atomicWriteJson(join(runDir, "run", "gates", gateRecordId + ".json"), hashEnvelope({ gateId: gateRecordId, stage: "需求", result: "通过", duration: { wallMs: 1 }, inputFingerprint: { head: "0".repeat(40), changedFiles: [] } }));
    assert.equal(await runCli(["transition", "delivery", gatedEvent, "--payload", JSON.stringify({ gateRecordId })], io), 0, "带在场且结果一致的 gateRecordId = 退出 0");
    const lines = logLines();
    assert.equal(lines.length, 1, "log/transitions.jsonl 新增 1 行");
    assert.equal(/** @type {{ to: string, gateRecordId: string }} */ (JSON.parse(lines[0])).to, "对齐①", "日志行目标态 = 对齐①");
    assert.equal(/** @type {{ gateRecordId: string }} */ (JSON.parse(lines[0])).gateRecordId, gateRecordId, "日志行带证据键 gateRecordId（按 gateId 查到门禁记录）");
    assert.equal(/** @type {{ state: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "对齐①", "state/<machine>.json 重写为目标态");
    const receipt = /** @type {{ to: string, logSeq: number }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.to, "对齐①", "stdout 回执 to = 目标态");
    assert.equal(receipt.logSeq, 1, "stdout 回执 logSeq = 日志行 seq");
  });
});

const TODO_P6 = { skip: "待 P6 的 N1 / N4 实现（DR-7：表 family 列路由 / 进阻塞内核 / delegated 双分支）" };

/**
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 * @returns {Record<string, unknown>}
 */
function deliveryRecord(runDir, state, extra) {
  const now = new Date().toISOString();
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
  const plans = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state) ? [{ planId: "p-1", generatedAt: now }] : [];
  return {
    deliveryId: "d-cli",
    name: "d-cli",
    taskRepo: process.cwd(),
    runDir,
    skillVersion: "0.15.28",
    state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: now }],
    conversation: { snapshotVersion: 1, exportedAt: now, sources: [{ sessionId: "s-1", platform: "pi", relationNote: "主会话" }], userMessages: [{ messageId: "m-1", text: "用 trellis 对自身做一次交付", sessionId: "s-1", timestamp: now }] },
    plans,
    delegationTransitions: [],
    designRevisions: [],
    confirmations: [],
    ...extra,
  };
}

/**
 * @returns {{ out: string[], err: string[], io: { stdout: (line: string) => void, stderr: (line: string) => void } }}
 */
function captureIo() {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  return { out, err, io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line) } };
}

/**
 * @param {string} runDir
 * @returns {string[]}
 */
function transitionLogLines(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
}

/**
 * @param {string} runDir
 * @param {string} machine
 * @param {string} state
 * @returns {Promise<void>}
 */
async function plantStateView(runDir, machine, state) {
  await atomicWriteJson(join(runDir, "state", machine + ".json"), hashEnvelope({ machine, state, updatedAt: new Date().toISOString() }));
}

/** trellis-case:3381f7a5-aac8-4e9d-be94-6eca59c24c8d (caseId 3381f7a5-aac8-4e9d-be94-6eca59c24c8d) */
test("CLI transition 进阻塞内核（托管分支）：托管下 设施错误 / 环境阻塞 → 阻塞待用户 退出 0 落盘（类别单源 = 表 family 列，不按事件文本关键词）", TODO_P6, async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "delivery", "开发");
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "开发", {
      delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: new Date().toISOString() }],
      gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] }],
      delegatedHandlings: [{ handlingId: "dh-1", redItemId: "r-1", at: new Date().toISOString() }],
    })));
    const { io, out, err } = captureIo();
    const event = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
    const payload = { delegatedHandlingRef: "dh-1", delegatedHandling: { handlingId: "dh-2", redItemId: "r-1" }, blockedFromState: "开发" };
    const code = await runCli(["transition", "delivery", event, "--payload", JSON.stringify(payload)], io);
    assert.equal(code, 0, "托管下 设施错误 / 环境阻塞 进阻塞待用户 = 退出 0（I1.8；事件文本含「用户」，旧关键词表落 user 类必退 2）");
    assert.deepEqual(err, [], "退出 0 无 stderr");
    const lines = transitionLogLines(runDir);
    assert.equal(lines.length, 1, "log/transitions.jsonl 新增 1 行");
    const row = /** @type {{ to: string, delegatedHandlingRef?: string }} */ (JSON.parse(lines[0]));
    assert.equal(row.to, "阻塞待用户", "日志行目标态 = 阻塞待用户");
    assert.equal(row.delegatedHandlingRef, "dh-1", "日志行带托管处置引用键 delegatedHandlingRef");
    const view = /** @type {{ state?: string, blockedFromState?: string }} */ (await readJson(join(runDir, "state", "delivery.json")));
    assert.equal(view.state, "阻塞待用户", "state/delivery.json = 阻塞待用户");
    assert.equal(view.blockedFromState, "开发", "进阻塞语义：state 视图带 blockedFromState");
    const receipt = /** @type {{ family?: string, kernel?: string, to?: string }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.family, "delegated", "回执 family = 表 family 列（delegated）");
    assert.equal(receipt.kernel, "blockedEntry", "回执 kernel = blockedEntry（family = delegated ∧ 规则 to = 阻塞待用户）");
    const delivery = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
    assert.equal(Array.isArray(delivery.delegatedHandlings) ? delivery.delegatedHandlings.length : 0, 2, "托管分支产物写：Delivery.delegatedHandlings 追加 1 条托管处置（applyTransition 之后）");
  });
});

/** trellis-case:532aed71-d627-4aa4-8e79-6938acc6e1d0 (caseId 532aed71-d627-4aa4-8e79-6938acc6e1d0) */
test("CLI transition 进阻塞内核（非托管分支）：需用户裁决 进阻塞缺用户原话 → 退出 2 不落盘", TODO_P6, async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "delivery", "开发");
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "开发", {
      delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: new Date().toISOString() }],
    })));
    const { io, err } = captureIo();
    const event = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
    const code = await runCli(["transition", "delivery", event, "--payload", JSON.stringify({ blockedFromState: "开发" })], io);
    assert.equal(code, 2, "授权托管 = 假 走非托管分支：缺 userQuoteRefs / snapshotRef = 退出 2（I1.2 / I2.14）");
    assert.match(err.join("\n"), /userQuoteRefs|snapshotRef/, "退出 2 的报错指向缺的原话引用键");
    assert.deepEqual(transitionLogLines(runDir), [], "拒绝不落盘：log/transitions.jsonl 无新增行");
    assert.equal(/** @type {{ state?: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "开发", "拒绝后 state 视图不变");
  });
});

/** trellis-case:6b7cb97d-f9c5-4241-9740-9f1fa14ad92f (caseId 6b7cb97d-f9c5-4241-9740-9f1fa14ad92f) */
test("CLI transition 表外事件：退出 1 不落盘，stderr 列当前态 / 事件 / 该态合法事件（docs/3 §3.1 可操作错误契约）", TODO_P6, async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "delivery", "开发");
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "开发")));
    const { io, err } = captureIo();
    const event = "表外事件·不存在的转移";
    const code = await runCli(["transition", "delivery", event], io);
    assert.equal(code, 1, "表外事件 = 退出 1（docs/3 §3.1 退出码契约）");
    const text = err.join("\n");
    assert.match(text, /表外转移/, "stderr 指明表外转移");
    assert.ok(text.includes("当前态=开发"), "stderr 列当前态：" + text);
    assert.ok(text.includes("事件=" + event), "stderr 列事件：" + text);
    assert.ok(text.includes("该态合法事件："), "stderr 列该态合法事件清单：" + text);
    assert.ok(text.includes("用户已放弃"), "合法事件清单含 开发 态的合法事件「用户已放弃」");
    assert.deepEqual(transitionLogLines(runDir), [], "表外事件不落盘：log/transitions.jsonl 无新增行");
    assert.equal(/** @type {{ state?: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "开发", "表外事件后 state 视图不变");
  });
});

/** trellis-case:f6c19a24-554a-4860-b65f-3045dcdc0069 (caseId f6c19a24-554a-4860-b65f-3045dcdc0069) */
test("CLI transition delegated 类双分支（RS-59）：非托管分支 详细设计 18 协商 cycle ≥ 3 带用户裁决原话 → 退出 0 到 检查中", TODO_P6, async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "design", "耗时协商中");
    await atomicWriteJson(join(runDir, "snapshot", "1.json"), { userMessages: [{ messageId: "m-2", text: "接受当前骨架", sessionId: "s-1", timestamp: new Date().toISOString() }] });
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "详细设计", {
      delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: new Date().toISOString() }],
    })));
    const { io, out, err } = captureIo();
    const event = "协商 cycle ≥ 3·用户裁决 = 接受当前骨架（或授权托管 = 真 → 托管处置 = 接受当前骨架）";
    const payload = { userQuoteRefs: ["接受当前骨架"], snapshotRef: "1" };
    const code = await runCli(["transition", "design", event, "--payload", JSON.stringify(payload)], io);
    assert.equal(code, 0, "授权托管 = 假 → 非托管分支 requireQuotesInSnapshot：原话 ⊆ 快照 = 退出 0（旧「授权托管 ≠ true → 退出 2」单支写法已删，RS-59）");
    assert.deepEqual(err, [], "退出 0 无 stderr");
    const lines = transitionLogLines(runDir);
    assert.equal(lines.length, 1, "log/transitions.jsonl 新增 1 行");
    const row = /** @type {{ to: string, snapshotRef?: string }} */ (JSON.parse(lines[0]));
    assert.equal(row.to, "检查中", "日志行目标态 = 检查中");
    assert.equal(row.snapshotRef, "1", "非托管分支原话引用随日志行（snapshotRef 进日志行）");
    assert.equal(/** @type {{ state?: string }} */ (await readJson(join(runDir, "state", "design.json"))).state, "检查中", "state/design.json 重写为 检查中");
    const receipt = /** @type {{ family?: string, kernel?: string }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.family, "delegated", "回执 family = 表 family 列（delegated）");
    assert.equal(receipt.kernel, "delegated", "回执 kernel = delegated（to ≠ 阻塞待用户，非进阻塞内核）");
    const delivery = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
    assert.equal(Array.isArray(delivery.delegatedHandlings) ? delivery.delegatedHandlings.length : 0, 0, "非托管分支无独立产物写：Delivery.delegatedHandlings 不追加");
  });
});
