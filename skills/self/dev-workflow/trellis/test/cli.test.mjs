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
/** trellis-annotation: 0.16 集成包新增 sync-cases 子命令（规格 §3.6 case 记录唯一生成链），
 *  并新增 cleanup-candidates 子命令（规格 §3.4.4 唯一清理入口），COMMANDS 12 → 14（新协议命令允许更新的测试点） */
test("CLI 接线：14 条命令分发与退出码契约（0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误）", async () => {
  assert.equal(COMMANDS.length, 14);
  const commandNames = COMMANDS.map((c) => c.name);
  assert.ok(commandNames.includes("sync-cases"), "0.16 命令表含 sync-cases");
  assert.ok(commandNames.includes("cleanup-candidates"), "0.16 命令表含 cleanup-candidates");
  assert.deepEqual(parseArgv(["transition", "delivery", "需求已梳理"]), { help: false, command: "transition", args: ["delivery", "需求已梳理"] });
  const io = { stdout: () => {}, stderr: () => {} };
  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["不存在的命令"], io), 2);
  assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外转移退出 1 且不落盘（docs/3 §3.1）");
  /** trellis-annotation: G-L2-N4-02 负例（12a 实现检查第 1 轮）：payload.currentState 由 CLI 删除（当前态不得声明，R-1）——带 currentState 的表外事件仍退出 1 且不落盘 */
  assert.equal(await runCli(["transition", "delivery", "表外事件", "--payload", JSON.stringify({ currentState: "需求" })], io), 1);
  assert.ok(usageText().includes("diagram"));
});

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
test("CLI transition 前置核路由：门禁驱动事件缺 gateRecordId 退出 2 不落盘 / 用户原话驱动缺引用退出 2 不落盘 / 表外事件退出 1 不落盘 / 带在场且一致的 gateRecordId 退出 0 落盘（DR-6）", async () => {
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
    const text = err.join("\n");
    assert.match(text, /表外转移/, "stderr 指明表外转移（docs/3 §3.1 可操作错误契约）");
    assert.ok(text.includes("当前态=需求"), "stderr 列当前态 = 需求（前两次拒绝不落盘，当前态未变）：" + text);
    assert.ok(text.includes("事件=表外事件"), "stderr 列事件：" + text);
    assert.ok(text.includes("该态合法事件："), "stderr 列该态全部合法事件：" + text);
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
test("CLI transition delegated 类双分支（托管行 to = 阻塞待用户）：授权托管 = 假 缺用户原话 → 退出 2 不落盘 / 授权托管 = 真带托管处置引用 → 阻塞待用户 退出 0 落盘（类别 = 表 family 列，不按事件文本关键词）", async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "delivery", "开发");
    const event = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
    const now = new Date().toISOString();
    const { io, out, err } = captureIo();
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "开发", {
      delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: now }],
    })));
    assert.equal(await runCli(["transition", "delivery", event, "--payload", JSON.stringify({ blockedFromState: "开发" })], io), 2, "授权托管 = 假 走非托管分支：缺 userQuoteRefs / snapshotRef = 退出 2（I1.2 / I2.14）");
    assert.match(err.join("\n"), /userQuoteRefs|snapshotRef/, "退出 2 的报错指向缺的原话引用键");
    assert.deepEqual(transitionLogLines(runDir), [], "拒绝不落盘：log/transitions.jsonl 无新增行");
    assert.equal(/** @type {{ state?: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "开发", "拒绝后 state 视图不变");
    await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope(deliveryRecord(runDir, "开发", {
      delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: now }],
      gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] }],
      delegatedHandlings: [{ handlingId: "dh-1", redItemId: "r-1", at: now }],
    })));
    const payload = { delegatedHandlingRef: "dh-1", delegatedHandling: { handlingId: "dh-2", redItemId: "r-1" }, blockedFromState: "开发" };
    const stderrBefore = err.length;
    assert.equal(await runCli(["transition", "delivery", event, "--payload", JSON.stringify(payload)], io), 0, "授权托管 = 真走托管分支：设施错误 / 环境阻塞 进阻塞待用户 = 退出 0（I1.8；事件文本含「用户」，按事件文本判类别会误退 2）");
    assert.deepEqual(err.slice(stderrBefore), [], "退出 0 无 stderr");
    const lines = transitionLogLines(runDir);
    assert.equal(lines.length, 1, "log/transitions.jsonl 新增 1 行");
    const row = /** @type {{ to: string, delegatedHandlingRef?: string }} */ (JSON.parse(lines[0]));
    assert.equal(row.to, "阻塞待用户", "日志行目标态 = 阻塞待用户");
    assert.equal(row.delegatedHandlingRef, "dh-1", "日志行带托管处置引用键 delegatedHandlingRef");
    const view = /** @type {{ state?: string, blockedFromState?: string }} */ (await readJson(join(runDir, "state", "delivery.json")));
    assert.equal(view.state, "阻塞待用户", "state/delivery.json = 阻塞待用户");
    assert.equal(view.blockedFromState, "开发", "进阻塞语义：state 视图带 blockedFromState");
    const receipt = /** @type {{ family?: string, to?: string }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.family, "delegated", "回执 family = 表 family 列（delegated）");
    assert.equal(receipt.to, "阻塞待用户", "回执 to = 阻塞待用户");
    const delivery = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
    assert.equal(Array.isArray(delivery.delegatedHandlings) ? delivery.delegatedHandlings.length : 0, 2, "托管分支产物写：Delivery.delegatedHandlings 追加 1 条托管处置（applyTransition 之后）");
  });
});

/** trellis-case:f6c19a24-554a-4860-b65f-3045dcdc0069 (caseId f6c19a24-554a-4860-b65f-3045dcdc0069) */
test("CLI transition delegated 类双分支（RS-59）：非托管分支 详细设计 18 协商 cycle ≥ 3 带用户裁决原话 → 退出 0 到 检查中", async () => {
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
    const receipt = /** @type {{ family?: string }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.family, "delegated", "回执 family = 表 family 列（delegated；to ≠ 阻塞待用户，不走托管分支）");
    const delivery = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
    assert.equal(Array.isArray(delivery.delegatedHandlings) ? delivery.delegatedHandlings.length : 0, 0, "非托管分支无独立产物写：Delivery.delegatedHandlings 不追加");
  });
});

/** trellis-case:585dd5c4-68f5-47d6-87aa-88404395aa86 (caseId 585dd5c4-68f5-47d6-87aa-88404395aa86) */
test("CLI transition 载荷引用悬空：caseId / planId 无对应记录文件、snapshotRef 无快照文件 → 退出 2 不落盘（D123 设施错误，I8.14）", async () => {
  await withRunDir(async (runDir) => {
    await plantStateView(runDir, "case", "已登记");
    await plantStateView(runDir, "impl-record", "未派发");
    await plantStateView(runDir, "delivery", "需求");
    const { io, err } = captureIo();
    const rejected = async (/** @type {string[]} */ argv, /** @type {string} */ why) => {
      const before = err.length;
      assert.equal(await runCli(argv, io), 2, why + "：引用悬空 = 退出 2（D123 设施错误），不落盘");
      assert.match(err.slice(before).join("\n"), /悬空|设施错误/, why + "：stderr 指明引用悬空 / 设施错误");
    };
    await rejected(["transition", "case", "预估已修订（设计冻结前）", "--payload", JSON.stringify({ caseId: "c-悬空·无记录文件" })], "caseId 无对应 records/cases 文件");
    await rejected(["transition", "impl-record", "节点已派发·实现尝试已登记·I8.6 预检通过·资源租约已取得", "--payload", JSON.stringify({ planId: "p-悬空·无计划文件" })], "planId 无对应 records/plans 文件");
    await rejected(["transition", "delivery", "用户已放弃", "--payload", JSON.stringify({ userQuoteRefs: ["放弃本次交付"], snapshotRef: "999" })], "snapshotRef 无 snapshot 文件");
    assert.deepEqual(transitionLogLines(runDir), [], "三次拒绝均不落盘：log/transitions.jsonl 无新增行");
    for (const [machine, state] of [["case", "已登记"], ["impl-record", "未派发"], ["delivery", "需求"]]) {
      assert.equal(/** @type {{ state?: string }} */ (await readJson(join(runDir, "state", machine + ".json"))).state, state, "三次拒绝后 state/" + machine + ".json 不变");
    }
  });
});
