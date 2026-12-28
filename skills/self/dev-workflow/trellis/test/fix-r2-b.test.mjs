// 修复轮 2 批次 B 回归测试：状态机与记录管线面（R2-SMR-1/3/4/5/7/9、R2-SMW-2/3/5、R2-INJ-3 管线侧）。
// 参照 test/fix-w1b.test.mjs 风格：直调 lib 导出函数、临时目录 fixture、不碰真实执行目录；
// 双进程并发用例经临时探针脚本 spawn 真实 node 子进程（路径由 import.meta.url 运行时推导，无本机绝对路径）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyFlow, applyTransition, replayTransitions, replayTransitionsFile } from "../lib/state-machine.mjs";
import { appendRecord } from "../lib/records.mjs";
import { atomicWriteJson, hashEnvelope, readEnvelopeJson, readJson } from "../lib/store.mjs";

const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE_BIN = (/** @type {{ execPath?: string }} */ (/** @type {unknown} */ (process))).execPath ?? "node";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-r2b-"));
}

const NOW = () => new Date().toISOString();

/**
 * 种转移日志（哈希信封行，seq 由调用方给）。
 * @param {string} runDir
 * @param {Array<{ seq: number, machine: string, event: string, from: string | null, to: string }>} rows
 * @returns {void}
 */
function seedLog(runDir, rows) {
  mkdirSync(join(runDir, "log"), { recursive: true });
  const lines = rows.map((row) => JSON.stringify(hashEnvelope({ at: NOW(), ...row })));
  writeFileSync(join(runDir, "log", "transitions.jsonl"), lines.join("\n") + "\n", "utf8");
}

/**
 * 种门禁执行记录（run/gates/<gateId>.json 一条一文件）。
 * @param {string} runDir
 * @param {string} gateId
 * @param {Record<string, unknown>} [extra]
 */
async function seedGate(runDir, gateId, extra) {
  await atomicWriteJson(join(runDir, "run", "gates", gateId + ".json"), hashEnvelope({
    gateId, stage: "需求", result: "通过", duration: { wallMs: 0 },
    inputFingerprint: { head: "0".repeat(40), changedFiles: [] }, ...extra,
  }));
}

/**
 * 种过 Delivery schema 校验的最小聚合（参照 cli.test.mjs / fix-w1b seedDelivery 字段集）。
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 */
async function seedDelivery(runDir, state, extra) {
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
  // schema/delivery.json allOf：state ∈ 执行计划/停等/开发/缺陷攻击/验收 时 plans 必填
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope({
    deliveryId: "d-r2b", name: "d-r2b", taskRepo: runDir, runDir, skillVersion: "r2b", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "r2b" }], userMessages: [{ messageId: "m-1", text: "放弃本次交付", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    ...extra,
  }));
}

/**
 * 种对话快照（snapshot/<ref>.json）。
 * @param {string} runDir
 * @param {Record<string, unknown>} [extra]
 */
async function seedSnapshot(runDir, extra) {
  await atomicWriteJson(join(runDir, "snapshot", "1.json"), {
    userMessages: [{ messageId: "m-1", text: "放弃本次交付", sessionId: "s-1", timestamp: NOW() }, { messageId: "m-2", text: "继续托管下去", sessionId: "s-1", timestamp: NOW() }],
    ...extra,
  });
}

/** @param {string} runDir @returns {string[]} 日志非空行 */
function logLines(runDir) {
  const file = join(runDir, "log", "transitions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
}

/** 种物化 state 视图 @param {string} runDir @param {string} machine @param {string} state */
async function seedView(runDir, machine, state) {
  await atomicWriteJson(join(runDir, "state", machine + ".json"), { machine, state, updatedAt: NOW(), blockedFromState: null });
}

const GATED_EVENT = "概要设计检查已通过（符合候选集非空）·待裁决需求已处置";
const BLOCK_EVENT = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
const DOUBLE_BRANCH_EVENT = "红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）";
const EVENT_29 = "缺陷攻击已判红·红项类别 = 实现类 ∧ 同轮无设计类红项·不须补 case";
const AUTH_ON = [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() }];

/**
 * 双进程并发探针：写探针脚本后同时 spawn 两个真实 node 子进程（lib 路径运行时推导，无本机绝对路径入参）。
 * @param {string} libModule 探针 import 的 lib 模块名（state-machine.mjs / records.mjs）
 * @param {string} scriptBody 探针脚本 import 之后的正文（LIB_URL 占位由本函数替换；runDir = argv[2]）
 * @param {string} runDir
 * @returns {Promise<Array<{ code: number, out: string, err: string }>>}
 */
async function spawnTwoProbes(libModule, scriptBody, runDir) {
  const libUrl = pathToFileURL(join(SKILL_ROOT, "lib", libModule)).href;
  const scriptPath = join(mkdtempSync(join(tmpdir(), "trellis-fix-r2b-probe-")), "probe.mjs");
  writeFileSync(scriptPath, 'import * as lib from "' + libUrl + '";\n' + scriptBody, "utf8");
  const launch = () => new Promise((resolve, reject) => {
    const child = spawn(NODE_BIN, [scriptPath, runDir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdio[1]?.on("data", (chunk) => { out += String(chunk); });
    child.stdio[2]?.on("data", (chunk) => { err += String(chunk); });
    child.on("close", (code) => resolve({ code: code ?? -1, out: out.trim(), err: err.trim() }));
    child.on("error", reject);
  });
  return Promise.all([launch(), launch()]);
}

const APPEND_PROBE_BODY = `
const runDir = process.argv[2];
const seqs = [];
for (let i = 0; i < 3; i += 1) {
  seqs.push(await lib.appendRecord(runDir, "TransitionLogEntry", {
    seq: 1, machine: "delivery", event: "并发追加探针 " + String(i), from: "（初始）", to: "需求", at: new Date().toISOString(),
  }));
}
console.log(JSON.stringify(seqs));
`;

const TRANSITION_PROBE_BODY = `
const runDir = process.argv[2];
try {
  const moved = await lib.applyTransition(runDir, "delivery", "配置已填写·对话快照已导出", {});
  console.log(JSON.stringify({ ok: true, seq: moved.logSeq }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: String(error && error.message) }));
}
`;

test("R2-SMR-1：双进程并发 appendRecord——唯一写者锁下 6 笔追加 seq 连续不重复（不产生重复 seq / 断链）", async () => {
  const runDir = tmpRunDir();
  const results = await spawnTwoProbes("records.mjs", APPEND_PROBE_BODY, runDir);
  for (const result of results) {
    assert.equal(result.code, 0, "两个子进程都成功（锁串行化而非失败）：stderr=" + result.err);
  }
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq).sort((a, b) => Number(a) - Number(b));
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6], "六笔追加 seq = 1..6 连续不重复");
  const replayed = await replayTransitionsFile(join(runDir, "log", "transitions.jsonl"));
  assert.equal(replayed.delivery, "需求", "日志重放一致（无断链检出）");
});

test("R2-SMR-1：真实双进程并发同一（初始）转移——只允许一个成功，另一明确失败，日志恰 1 行", async () => {
  const runDir = tmpRunDir();
  const results = await spawnTwoProbes("state-machine.mjs", TRANSITION_PROBE_BODY, runDir);
  const outcomes = results.map((result) => /** @type {{ ok?: boolean }} */ (JSON.parse(result.out)));
  assert.equal(outcomes.filter((outcome) => outcome.ok === true).length, 1, "并发同事件恰一个成功");
  assert.equal(outcomes.filter((outcome) => outcome.ok === false).length, 1, "另一个明确失败（非静默双写）");
  const lines = logLines(runDir);
  assert.equal(lines.length, 1, "日志恰 1 行（修复前 12/12 双写重复 seq）");
  assert.equal(/** @type {{ seq?: unknown }} */ (JSON.parse(lines[0])).seq, 1);
  const view = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(view.state, "需求");
});

test("R2-SMR-1：同进程 Promise.all 在途并发经锁串行化——两机各自落盘，seq 连续且重放一致", async () => {
  const runDir = tmpRunDir();
  const [a, b] = await Promise.all([
    applyTransition(runDir, "delivery", "配置已填写·对话快照已导出", {}),
    applyTransition(runDir, "requirement", "进入需求", {}),
  ]);
  assert.ok(a.logSeq !== b.logSeq, "两笔转移 seq 互不重复");
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq).sort((x, y) => Number(x) - Number(y));
  assert.deepEqual(seqs, [1, 2], "两笔转移 seq 连续（不再按陈旧视图各写一行断链日志）");
  const replayed = await replayTransitionsFile(join(runDir, "log", "transitions.jsonl"));
  assert.equal(replayed.delivery, "需求");
  assert.equal(replayed.requirement, "需求梳理中");
});

test("R2-SMR-1：O39 恢复路径——并发遗留「重复 seq ∧ 两行 from 相同」受控重铸后转移恢复；其它形态仍拒且文案带恢复动作", async () => {
  const runDir = tmpRunDir();
  const dupRow = { seq: 1, machine: "assertion-change", event: "派发中断（I1.27）", from: "一致性检查中", to: "已注解" };
  mkdirSync(join(runDir, "log"), { recursive: true });
  const dupLine = JSON.stringify(hashEnvelope({ at: NOW(), ...dupRow }));
  writeFileSync(join(runDir, "log", "transitions.jsonl"), dupLine + "\n" + dupLine + "\n", "utf8");
  await seedView(runDir, "assertion-change", "已注解");
  const moved = await applyFlow("assertion-change", "派发中断（I1.27）", { runDir });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已注解", to: "已注解" }, "受控重铸后不再无限锁死");
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq);
  assert.deepEqual(seqs, [1, 2, 3], "重铸按行序号重排（1,2）+ 新落盘行 3");
  const replayed = await replayTransitionsFile(join(runDir, "log", "transitions.jsonl"));
  assert.equal(replayed["assertion-change"], "已注解", "重铸行过信封与逐行核");
  const bad = tmpRunDir();
  seedLog(bad, [
    { seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求" },
    { seq: 3, machine: "delivery", event: "用户已放弃", from: "需求", to: "已放弃" },
  ]);
  await assert.rejects(
    () => applyFlow("delivery", "用户已放弃", { runDir: bad }),
    /seq 与行序号不符[\s\S]*恢复动作[\s\S]*repairReplayView/,
    "非重铸形态维持设施错误，文案带受控恢复路径",
  );
});

test("R2-SMR-3：REPLAY_FILE_MEMO 无换行尾行——同进程连续两次重放一致；尾行补换行后仍一致（不再重复计序）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-fix-r2b-memo-"));
  const file = join(dir, "transitions.jsonl");
  const line1 = JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求", at: NOW() }));
  writeFileSync(file, line1, "utf8");
  const first = await replayTransitionsFile(file);
  assert.deepEqual(first, { delivery: "需求" });
  const second = await replayTransitionsFile(file);
  assert.deepEqual(second, { delivery: "需求" }, "第二次重放不再把同一尾行再计一次序（修复前误报第 2 行 seq=1 应为 2）");
  const line2 = JSON.stringify(hashEnvelope({ seq: 2, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中", at: NOW() }));
  writeFileSync(file, line1 + "\n" + line2, "utf8");
  const third = await replayTransitionsFile(file);
  assert.deepEqual(third, { delivery: "需求", requirement: "需求梳理中" }, "两行且末行无换行：首次重放正确");
  writeFileSync(file, line1 + "\n" + line2 + "\n", "utf8");
  const fourth = await replayTransitionsFile(file);
  assert.deepEqual(fourth, { delivery: "需求", requirement: "需求梳理中" }, "尾行补上换行后 seq=2 仍 = 行序 2（修复前误报第 3 行）");
});

test("R2-SMR-4：日志在但该机无行 + 宿主登记视图（（初始）行起点）→ 以视图态继续；非起点态与 status 同判据报红", async () => {
  const runDir = tmpRunDir();
  seedLog(runDir, [{ seq: 1, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中" }]);
  await seedView(runDir, "design", "模型补全中");
  const moved = await applyFlow("design", "派发中断（I1.27）", { runDir });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "模型补全中", to: "模型补全中" }, "宿主登记起点放行（修复前退 2 死锁且与 status 结论相反）");
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq);
  assert.deepEqual(seqs, [1, 2], "design 首行落日志");
  const foreign = tmpRunDir();
  seedLog(foreign, [{ seq: 1, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中" }]);
  await seedView(foreign, "design", "已冻结");
  await assert.rejects(
    () => applyFlow("design", "派发中断（I1.27）", { runDir: foreign }),
    /转移日志无该机任何行[\s\S]*（初始）行起点[\s\S]*status 同形态同判据报红/,
    "（初始）行起点集之外的登记态：转移与 status 一致报红（都报红）",
  );
});

test("R2-SMR-5：视图缺失时登记快照先行——登记态收窄，（初始）行不再抢匹配；登记态合法行照常放行", async () => {
  const runDir = tmpRunDir();
  await atomicWriteJson(join(runDir, "records", "design.json"), hashEnvelope({ designId: "d-r2b", state: "已冻结" }));
  await assert.rejects(
    () => applyTransition(runDir, "design", "需求已冻结·概要设计已选定", {}),
    /表外转移[\s\S]*当前态=已冻结/,
    "登记态 已冻结 的机不再经（初始）行回跳（修复前 init 行抢先命中，日志 from=（初始）洗白回退）",
  );
  assert.deepEqual(logLines(runDir), [], "判拒不落盘");
  const registered = tmpRunDir();
  await atomicWriteJson(join(registered, "records", "design.json"), hashEnvelope({ designId: "d-r2b", state: "已冻结" }));
  const moved = await applyTransition(registered, "design", "派发中断（I1.27）", {});
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已冻结", to: "已冻结" }, "登记态命中该态合法行放行");
  // 未起步登记形态（CLI init 把聚合登记为初态，如 delivery state=需求）：首步仍走（初始）行
  const freshInit = tmpRunDir();
  await atomicWriteJson(join(freshInit, "records", "delivery.json"), hashEnvelope({ deliveryId: "d-fresh", state: "需求" }));
  const firstStep = await applyTransition(freshInit, "delivery", "配置已填写·对话快照已导出", {});
  assert.deepEqual({ from: firstStep.from, to: firstStep.to }, { from: "（初始）", to: "需求" }, "登记态 = （初始）行起点：首步不登记态劫持（fix-b1 / UC2 形态）");
  // （初始）行不命中时再按登记态收窄（如 design 登记初态 模型补全中 走自环）
  const regInit = tmpRunDir();
  await atomicWriteJson(join(regInit, "records", "design.json"), hashEnvelope({ designId: "d-init", state: "模型补全中" }));
  const selfLoop = await applyTransition(regInit, "design", "派发中断（I1.27）", {});
  assert.deepEqual({ from: selfLoop.from, to: selfLoop.to }, { from: "模型补全中", to: "模型补全中" }, "（初始）行不命中 → 按登记初态收窄");
});

test("R2-SMR-7：「实现类 ∧ 同轮无设计类红项」行拒混合类别判红（设计类红项不再静默丢失）；单类别照常放行", async () => {
  const runDir = tmpRunDir();
  await seedView(runDir, "delivery", "缺陷攻击");
  await seedGate(runDir, "g-mix", {
    stage: "缺陷攻击", result: "判红",
    redItems: [
      { redItemId: "ri-impl", category: "实现类", recoveryAction: "修复后重跑" },
      { redItemId: "ri-design", category: "设计类", recoveryAction: "回详细设计" },
    ],
  });
  await assert.rejects(
    () => applyFlow("delivery", EVENT_29, { runDir, gateRecordId: "g-mix" }),
    /声明排除的红项类别[\s\S]*混合类别判红不得走该行[\s\S]*排除类别=设计类/,
    "混合类别判红不得走「同轮无设计类红项」行（应走含设计类的对应行）",
  );
  assert.deepEqual(logLines(runDir), [], "混合类别判拒不落盘");
  await seedGate(runDir, "g-impl", { stage: "缺陷攻击", result: "判红", redItems: [{ redItemId: "ri-impl-2", category: "实现类", recoveryAction: "修复后重跑" }] });
  const moved = await applyFlow("delivery", EVENT_29, { runDir, gateRecordId: "g-impl" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "缺陷攻击", to: "执行计划" }, "纯实现类判红照常走该行");
  const row = /** @type {{ redItemRefs?: string[] }} */ (JSON.parse(logLines(runDir)[0]));
  assert.deepEqual(row.redItemRefs, ["ri-impl-2"], "redItemRefs 由门禁记录派生");
});

test("R2-SMW-2：文本启发式删除——双分支行托管下按托管分支放行（设施错误可进阻塞），开关假走非托管分支；declared=true 开关假仍拒", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "需求", { delegationTransitions: AUTH_ON });
  await seedView(runDir, "delivery", "需求");
  await seedGate(runDir, "g-r2", { stage: "需求" });
  const moved = await applyFlow("delivery", DOUBLE_BRANCH_EVENT, { runDir, delegatedHandlingRef: "g-r2" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "需求", to: "阻塞待用户" }, "开关真时双分支行按托管分支放行（修复前被 includes(授权托管 = 假) 整行误拒）");
  const view = /** @type {{ state?: unknown, blockedFromState?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(view.state, "阻塞待用户");
  assert.equal(view.blockedFromState, "需求");
  const takeover = tmpRunDir();
  await seedDelivery(takeover, "需求");
  await seedView(takeover, "delivery", "需求");
  await assert.rejects(
    () => applyFlow("delivery", "收敛上限触发（I7.12）·授权托管 = 真", { runDir: takeover }),
    /事件声明须授权托管为真[\s\S]*不得回退用户原话核/,
    "requiresDelegatedAuthority = true 且开关假：结构化列裁决保留",
  );
  assert.deepEqual(logLines(takeover), [], "判拒不落盘");
  const offSwitch = tmpRunDir();
  await seedDelivery(offSwitch, "停等");
  await seedView(offSwitch, "delivery", "停等");
  await seedSnapshot(offSwitch);
  const moved2 = await applyFlow("delivery", DOUBLE_BRANCH_EVENT, { runDir: offSwitch, userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  assert.deepEqual({ from: moved2.from, to: moved2.to }, { from: "停等", to: "阻塞待用户" }, "开关假时双分支行按非托管分支放行（原话核）");
});

test("R2-SMW-3：interrupt handling 结构核前置——判拒退 2 且日志/视图零痕迹；delegated 聚合写预演前置（在档漂移不推进日志）", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "开发");
  await seedView(runDir, "design", "模型检查中");
  await assert.rejects(
    () => applyFlow("design", "派发中断（I1.27）", { runDir, handling: { redItemId: 123, userAction: "x" } }),
    /handlings\[0\][\s\S]*userMessageRef/,
    "handling 结构核前置（修复前日志已推进才在后置写判拒）",
  );
  assert.deepEqual(logLines(runDir), [], "后置核前置化：日志无行");
  const view = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "design.json")));
  assert.equal(view.state, "模型检查中", "视图未推进");
  const drifted = tmpRunDir();
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
  await atomicWriteJson(join(drifted, "records", "delivery.json"), hashEnvelope({
    deliveryId: "d-drift", name: "d-drift", taskRepo: drifted, runDir: drifted, skillVersion: "r2b", state: "开发",
    config: { languageType: ["mjs"] },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [], userMessages: [] },
    plans: [{ planId: "p-1", generatedAt: NOW() }],
    delegationTransitions: AUTH_ON, designRevisions: [], confirmations: [],
  }));
  await seedView(drifted, "delivery", "开发");
  await seedGate(drifted, "g-d", { stage: "开发" });
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir: drifted, delegatedHandlingRef: "g-d" }),
    /schema 校验[\s\S]*tierThresholds/,
    "聚合写预演前置：在档 schema 漂移在任何落盘之前判拒（修复前日志 1 行 + 视图已推进）",
  );
  assert.deepEqual(logLines(drifted), [], "delegated 预演奏拒不落盘");
  const driftedView = /** @type {{ state?: unknown }} */ (await readJson(join(drifted, "state", "delivery.json")));
  assert.equal(driftedView.state, "开发", "视图未推进");
});

test("R2-SMW-5：托管处置引用与当轮红项绑定——无关信封字段拒绝；# 须 run/gates 红项字段且当轮；裸引用收窄", async () => {
  const fresh = async () => {
    const runDir = tmpRunDir();
    await seedDelivery(runDir, "开发", { delegationTransitions: AUTH_ON });
    await seedView(runDir, "delivery", "开发");
    await seedGate(runDir, "g-1-old", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-0", category: "设施错误" }] });
    await seedGate(runDir, "g-2-new", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] });
    return runDir;
  };
  const unrelated = await fresh();
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir: unrelated, delegatedHandlingRef: "records/delivery.json#name" }),
    /红项字段[\s\S]*run\/gates[\s\S]*一律拒绝/,
    "任意无关信封字段的放行收紧为拒绝",
  );
  assert.deepEqual(logLines(unrelated), [], "无关引用判拒不落盘");
  const stale = await fresh();
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir: stale, delegatedHandlingRef: "run/gates/g-1-old.json#redItems[0].redItemId" }),
    /非当轮门禁/,
    "# 引用非当轮门禁（同阶段已有更新记录）拒绝",
  );
  const hashOk = await fresh();
  const moved = await applyFlow("delivery", BLOCK_EVENT, { runDir: hashOk, delegatedHandlingRef: "run/gates/g-2-new.json#redItems[0].redItemId" });
  assert.equal(moved.to, "阻塞待用户", "# 引用指向当轮门禁红项字段放行");
  const delivery1 = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(hashOk, "records", "delivery.json")));
  const entry1 = /** @type {Record<string, unknown>} */ ((delivery1.delegatedHandlings ?? []).at(-1));
  assert.equal(entry1.handlingId, "run/gates/g-2-new.json#redItems[0].redItemId", "handlingId 非空");
  assert.deepEqual(entry1.decisionPointRef, { kind: "gateRecord", id: "run/gates/g-2-new.json#redItems[0].redItemId" });
  const bareGate = await fresh();
  const moved2 = await applyFlow("delivery", BLOCK_EVENT, { runDir: bareGate, delegatedHandlingRef: "g-2-new" });
  assert.equal(moved2.to, "阻塞待用户", "裸引用指向当轮门禁记录文件本身放行");
  const bareStale = await fresh();
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir: bareStale, delegatedHandlingRef: "g-1-old" }),
    /非当轮门禁/,
    "裸引用非当轮门禁拒绝",
  );
  const bareCase = await fresh();
  await atomicWriteJson(join(bareCase, "records", "cases", "c-9.json"), hashEnvelope({ caseId: "c-9", state: "已放行" }));
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir: bareCase, delegatedHandlingRef: "c-9" }),
    /托管处置引用不在场或不与当轮红项绑定/,
    "裸引用指向无关 case 文件拒绝（旧口径放行形态收紧）",
  );
  const redItemId = await fresh();
  const moved3 = await applyFlow("delivery", BLOCK_EVENT, { runDir: redItemId, delegatedHandlingRef: "r-1" });
  assert.equal(moved3.to, "阻塞待用户", "裸引用 = 当轮门禁红项内声明的 redItemId 放行");
  const delivery2 = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readEnvelopeJson(join(redItemId, "records", "delivery.json")));
  const entry2 = /** @type {Record<string, unknown>} */ ((delivery2.delegatedHandlings ?? []).at(-1));
  assert.equal(entry2.handlingId, "r-1", "redItemId 形态 entry.handlingId 非空（不再写空串占位）");
  const handlingId = await fresh();
  await atomicWriteJson(join(handlingId, "records", "delivery.json"), hashEnvelope({
    ...( /** @type {Record<string, unknown>} */ (await readEnvelopeJson(join(handlingId, "records", "delivery.json")))),
    delegatedHandlings: [{ handlingId: "dh-1", at: NOW() }],
  }));
  const moved4 = await applyFlow("delivery", BLOCK_EVENT, { runDir: handlingId, delegatedHandlingRef: "dh-1" });
  assert.equal(moved4.to, "阻塞待用户", "裸引用 = 已落盘托管处置 id 放行（发现修复口径保留）");
});

test("R2-INJ-3：管线读记录严格信封——缺 hash 的聚合不再驱动托管开关/登记回退（损坏即设施错误）", async () => {
  const runDir = tmpRunDir();
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
  await atomicWriteJson(join(runDir, "records", "delivery.json"), {
    deliveryId: "d-nohash", name: "d-nohash", taskRepo: runDir, runDir, skillVersion: "r2b", state: "开发",
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [], conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [], userMessages: [] },
    plans: [{ planId: "p-1", generatedAt: NOW() }],
    delegationTransitions: AUTH_ON, designRevisions: [], confirmations: [],
  });
  await seedView(runDir, "delivery", "开发");
  await seedGate(runDir, "g-x", { stage: "开发" });
  await assert.rejects(
    () => applyFlow("delivery", BLOCK_EVENT, { runDir, delegatedHandlingRef: "g-x" }),
    /哈希信封不符[\s\S]*缺 hash/,
    "手删 hash 的聚合拒读（修复前宽容读按它判 authority = true 继续转移）",
  );
  assert.deepEqual(logLines(runDir), [], "严格读判拒先于任何落盘");
  const reg = tmpRunDir();
  await atomicWriteJson(join(reg, "records", "design.json"), { designId: "d-x", state: "已冻结" });
  await assert.rejects(
    () => applyTransition(reg, "design", "派发中断（I1.27）", {}),
    /哈希信封不符/,
    "登记快照回退同样严格：缺 hash 的登记不回退放行",
  );
  const refs = tmpRunDir();
  await atomicWriteJson(join(refs, "records", "cases", "c-nohash.json"), { caseId: "c-nohash", state: "已放行" });
  await assert.rejects(
    () => applyFlow("case", "本 case 实跑通过", { runDir: refs, caseId: "c-nohash", gateRecordId: "g-any" }),
    /哈希信封不符/,
    "载荷引用在场核（resolvePayloadRefs）不再宽容读 records/",
  );
});

test("R2-SMR-9：证据键只由门禁记录派生——通过记录无红项不落 redItemRefs/gateRecordIds 占位，载荷伪引用不透写", async () => {
  const runDir = tmpRunDir();
  await seedView(runDir, "delivery", "需求");
  await seedGate(runDir, "g-green", { stage: "需求", result: "通过" });
  const moved = await applyFlow("delivery", GATED_EVENT, { runDir, gateRecordId: "g-green", redItemRefs: ["ghost-red-1"], gateRecordIds: ["fake-1"] });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "需求", to: "对齐①" });
  const row = /** @type {Record<string, unknown>} */ (JSON.parse(logLines(runDir)[0]));
  assert.equal(row.gateRecordId, "g-green", "gateRecordId 由记录层派生");
  assert.equal("redItemRefs" in row, false, "通过记录无红项：不落空数组/伪引用占位");
  assert.equal("gateRecordIds" in row, false, "载荷 gateRecordIds 不透写日志");
  const runDir2 = tmpRunDir();
  await seedView(runDir2, "delivery", "缺陷攻击");
  await seedGate(runDir2, "g-red", { stage: "缺陷攻击", result: "判红", redItems: [{ redItemId: "ri-1", category: "实现类" }] });
  await applyFlow("delivery", EVENT_29, { runDir: runDir2, gateRecordId: "g-red" });
  const row2 = /** @type {{ redItemRefs?: string[] }} */ (JSON.parse(logLines(runDir2)[0]));
  assert.deepEqual(row2.redItemRefs, ["ri-1"], "判红记录的红项照常派生落日志");
});

test("R2-SMR-1（记录层）：appendRecord('TransitionLogEntry') 直调同样持锁——同进程双路并写 seq 连续", async () => {
  const runDir = tmpRunDir();
  const mkRow = /** @param {number} n @returns {Record<string, unknown>} */ (n) => ({ seq: 1, machine: "delivery", event: "直调追加 " + String(n), from: "（初始）", to: "需求", at: NOW() });
  await Promise.all([
    appendRecord(runDir, "TransitionLogEntry", mkRow(1)),
    appendRecord(runDir, "TransitionLogEntry", mkRow(2)),
    applyTransition(runDir, "delivery", "配置已填写·对话快照已导出", {}),
  ]);
  const seqs = logLines(runDir).map((line) => /** @type {{ seq?: unknown }} */ (JSON.parse(line)).seq).sort((a, b) => Number(a) - Number(b));
  assert.deepEqual(seqs, [1, 2, 3], "锁内三路并写（直调两笔 + 转移一笔）seq 连续不重复");
  const replayed = await replayTransitionsFile(join(runDir, "log", "transitions.jsonl"));
  assert.equal(replayed.delivery, "需求");
});
