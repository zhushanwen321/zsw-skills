// 修复轮 W1-b 回归测试：转移管线缺陷（SMR-1/4/5/6/8/9、CD-3/CD-6、SMW-1/2/3/4/5/7、15b X6）。
// 参照 test/fix-w1a.test.mjs 风格：直调 lib 导出函数、临时目录、无快照依赖。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFlow, applyTransition, FAMILY_CHECKS, recordEvidence, replayTransitions } from "../lib/state-machine.mjs";
import { atomicWriteJson, hashEnvelope, readJson } from "../lib/store.mjs";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-w1b-"));
}

const NOW = () => new Date().toISOString();

/**
 * 种转移日志（哈希信封行，seq 由调用方给）。
 * @param {string} runDir
 * @param {Array<{ seq: number, machine: string, event: string, from: string | null, to: string }>} rows
 */
function seedLog(runDir, rows) {
  mkdirSync(join(runDir, "log"), { recursive: true });
  const lines = rows.map((row) => JSON.stringify(hashEnvelope({ at: NOW(), ...row })));
  writeFileSync(join(runDir, "log", "transitions.jsonl"), lines.join("\n") + "\n", "utf8");
}

/**
 * 种门禁执行记录（docs/3 §4.2 run/gates/<gateId>.json 一条一文件）。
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
 * 种过 Delivery schema 校验的最小聚合（参照 cli.test.mjs deliveryRecord 字段集）。
 * @param {string} runDir
 * @param {string} state
 * @param {Record<string, unknown>} [extra]
 */
async function seedDelivery(runDir, state, extra) {
  const basis = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
  // schema/delivery.json allOf：state ∈ 执行计划/停等/开发/缺陷攻击/验收 时 plans 必填
  const plansNeedState = ["执行计划", "停等", "开发", "缺陷攻击", "验收"].includes(state);
  await atomicWriteJson(join(runDir, "records", "delivery.json"), hashEnvelope({
    deliveryId: "d-w1b", name: "d-w1b", taskRepo: runDir, runDir, skillVersion: "w1b", state,
    config: { languageType: ["mjs"], tierThresholds: basis },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: basis, occurredAt: NOW() }],
    conversation: { snapshotVersion: 1, exportedAt: NOW(), sources: [{ sessionId: "s-1", platform: "pi", relationNote: "w1b" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW() }] },
    plans: plansNeedState ? [{ planId: "p-1", generatedAt: NOW() }] : [],
    delegationTransitions: [], designRevisions: [], confirmations: [],
    ...extra,
  }));
}

/**
 * 种对话快照（snapshot/<ref>.json；exportedAt 由用例控制）。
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

const GATED_EVENT = "概要设计检查已通过（符合候选集非空）·待裁决需求已处置";

test("A / SMR-1：重放逐行核通过合法多机日志（含（初始）首条与同机链接）", async () => {
  const replayed = await replayTransitions([
    JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求" })),
    JSON.stringify(hashEnvelope({ seq: 2, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中" })),
    JSON.stringify(hashEnvelope({ seq: 3, machine: "delivery", event: "用户已放弃", from: "需求", to: "已放弃" })),
  ]);
  assert.equal(replayed.delivery, "已放弃");
  assert.equal(replayed.requirement, "需求梳理中");
});

test("A / SMR-1：seq 与行序号不符 → 设施错误带行号（O39）", async () => {
  await assert.rejects(
    () => replayTransitions([
      JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求" })),
      JSON.stringify(hashEnvelope({ seq: 3, machine: "delivery", event: "用户已放弃", from: "需求", to: "已放弃" })),
    ]),
    /设施错误（退出码 2）：转移日志 seq 与行序号不符[\s\S]*第 2 行[\s\S]*seq=3 应为 2/,
  );
});

test("A / SMR-1：逐行 from 非法起点 → 设施错误；合法态但不接上一条 to（在档 handoffExit/实例交错形态）→ 接受；to 越端点集 → 设施错误（RS-119 集成裁决：串链核降为逐行合法性核）", async () => {
  const ghost = JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "x", from: "鬼态", to: "需求" }));
  await assert.rejects(() => replayTransitions([ghost]), /entry\.from 不在该机合法起点\/来源集合[\s\S]*machine=delivery[\s\S]*"鬼态"/);
  // 在档历史形态（真实日志 241 处同款）：合法态但不接上一条 to —— 接受（handoffExit 记解析后来源态 / 实例机交错）
  const resolvedFrom = [
    JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "红项需用户", from: "需求", to: "阻塞待用户" })),
    JSON.stringify(hashEnvelope({ seq: 2, machine: "delivery", event: "用户已处理红项", from: "需求", to: "需求" })),
  ];
  const ok = await replayTransitions(resolvedFrom);
  assert.equal(ok.delivery, "需求", "合法态不接上一条 to 接受（RS-119）");
  const ghostTo = JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "x", from: "（初始）", to: "鬼态" }));
  await assert.rejects(() => replayTransitions([ghostTo]), /目标态不在该机合法端点集合[\s\S]*"鬼态"/);
});

test("B / SMR-4：applyFlow 以重放为权威修复陈旧视图后继续（from 取日志末态而非视图）", async () => {
  const runDir = tmpRunDir();
  seedLog(runDir, [{ seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求" }]);
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "对齐①", updatedAt: NOW(), blockedFromState: null });
  await seedGate(runDir, "g-1");
  const moved = await applyFlow("delivery", GATED_EVENT, { runDir, gateRecordId: "g-1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "需求", to: "对齐①" }, "重放末态 需求 是权威，陈旧视图 对齐① 被修复");
  assert.equal(moved.logSeq, 2);
  const view = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(view.state, "对齐①");
});

test("B / SMR-4：日志缺失 + 视图态 ∈ 表行 from 值集 = 宿主登记起点放行；非法态名 = 设施错误；日志无该机行 + 视图 ∈（初始）行起点 = 放行，非起点 = 设施错误带恢复动作（R2-SMR-4）", async () => {
  const runDir = tmpRunDir();
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
  await seedGate(runDir, "g-1");
  const moved = await applyFlow("delivery", GATED_EVENT, { runDir, gateRecordId: "g-1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "需求", to: "对齐①" }, "cli.test.mjs 种视图无日志的既有形态放行");
  const badState = tmpRunDir();
  await atomicWriteJson(join(badState, "state", "delivery.json"), { machine: "delivery", state: "鬼态", updatedAt: NOW() });
  await assert.rejects(() => applyFlow("delivery", GATED_EVENT, { runDir: badState, gateRecordId: "g-x" }), /转移日志不存在而 state 视图态不是该机合法起点/);
  // R2-SMR-4：日志在场但无该机行 + 视图态 ∈ 该机（初始）行起点集 = 宿主登记起点形态，按视图态继续（不再死锁）
  const foreignRow = tmpRunDir();
  seedLog(foreignRow, [{ seq: 1, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中" }]);
  await atomicWriteJson(join(foreignRow, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
  await seedGate(foreignRow, "g-1");
  const foreignMoved = await applyFlow("delivery", GATED_EVENT, { runDir: foreignRow, gateRecordId: "g-1" });
  assert.deepEqual({ from: foreignMoved.from, to: foreignMoved.to }, { from: "需求", to: "对齐①" }, "日志无该机行 + 视图 ∈（初始）行起点 = 宿主登记起点放行");
  // 反例：非起点登记态（对齐① 不在该机（初始）行起点集）仍设施错误，文案带恢复动作（与 cli status 同形态同判据报红一致）
  const foreignNotOrigin = tmpRunDir();
  seedLog(foreignNotOrigin, [{ seq: 1, machine: "requirement", event: "进入需求", from: "（初始）", to: "需求梳理中" }]);
  await atomicWriteJson(join(foreignNotOrigin, "state", "delivery.json"), { machine: "delivery", state: "对齐①", updatedAt: NOW(), blockedFromState: null });
  await assert.rejects(
    () => applyFlow("delivery", GATED_EVENT, { runDir: foreignNotOrigin, gateRecordId: "g-x" }),
    /设施错误（退出码 2）：转移日志无该机任何行而 state 视图存在[\s\S]*不是该机（初始）行起点[\s\S]*恢复动作 = 删除无日志依据的 state 视图或补写日志行后重试/,
  );
});

test("C / SMR-9：非实例机 interrupt 在日志/视图不一致时先修复视图再落盘归位（不再死锁）；重放本身抛错才设施错误", async () => {
  const runDir = tmpRunDir();
  seedLog(runDir, [{ seq: 1, machine: "assertion-change", event: "派发中断（I1.27）", from: "一致性检查中", to: "已注解" }]);
  await atomicWriteJson(join(runDir, "state", "assertion-change.json"), { machine: "assertion-change", state: "一致性检查中", updatedAt: NOW(), blockedFromState: null });
  const moved = await applyFlow("assertion-change", "派发中断（I1.27）", { runDir });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已注解", to: "已注解" }, "陈旧视图 一致性检查中 被日志末态 已注解 归位，自环落盘");
  const view = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "assertion-change.json")));
  assert.equal(view.state, "已注解");
  // RS-119：实例映射机器（impl-record）不进 applyFlow 重放修复（比对/修复跳过），伪账行由直接重放核拒收（from 非法）
  const poisoned = tmpRunDir();
  seedLog(poisoned, [
    { seq: 1, machine: "assertion-change", event: "派发中断（I1.27）", from: "一致性检查中", to: "已注解" },
    { seq: 2, machine: "assertion-change", event: "派发中断（I1.27）", from: "鬼态", to: "已注解" },
  ]);
  await assert.rejects(() => replayTransitions(logLines(poisoned)), /entry\.from 不在该机合法起点\/来源集合[\s\S]*"鬼态"/);
  await assert.rejects(() => applyFlow("assertion-change", "派发中断（I1.27）", { runDir: poisoned }), /设施错误（退出码 2）[\s\S]*鬼态/, "重放本身抛错才设施错误（非实例机不跳过修复）");
});

test("D / SMR-5：载荷未知键 = 用法错误退 2 不落盘；内核字段（seq/machine/from/to）最终赋值不可被载荷覆盖", async () => {
  const runDir = tmpRunDir();
  await assert.rejects(
    () => applyTransition(runDir, "delivery", "配置已填写·对话快照已导出", { typoKey: "x" }),
    /用法错误（退出码 2）：转移载荷含日志行白名单外的未知键 \[typoKey\][\s\S]*schema\/transition-log-entry\.json/,
  );
  assert.deepEqual(logLines(runDir), [], "未知键退 2 不落盘");
  const applied = await applyTransition(runDir, "delivery", "配置已填写·对话快照已导出", { seq: 99, machine: "design", from: "x", to: "y", note: "w1b" });
  assert.equal(applied.logSeq, 1);
  const row = /** @type {Record<string, unknown>} */ (JSON.parse(logLines(runDir)[0]));
  assert.equal(row.seq, 1);
  assert.equal(row.machine, "delivery");
  assert.equal(row.from, "（初始）");
  assert.equal(row.to, "需求");
  assert.equal(row.note, "w1b", "白名单内载荷键原样进日志行");
});

test("D / SMR-5：既有合法载荷键全量过白名单（blockedFromState / userQuoteRefs / snapshotRef / caseId / attemptRef）", async () => {
  const runDir = tmpRunDir();
  // R2-INJ-3：登记快照严格信封读（缺 / 坏 hash = 设施错误拒读），fixture 须经 hashEnvelope 封装后写盘
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), hashEnvelope({ caseId: "c-1", state: "已放行" }));
  await seedGate(runDir, "g-c1", { stage: "节点完成门禁" });
  const caseEvent = "本 case 实跑通过";
  const moved = await applyTransition(runDir, "case", caseEvent, { caseId: "c-1", attemptRef: "attempt-1", gateRecordId: "g-c1" });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "已放行", to: "已转绿" });
  const row = /** @type {Record<string, unknown>} */ (JSON.parse(logLines(runDir)[0]));
  assert.equal(row.caseId, "c-1");
  assert.equal(row.attemptRef, "attempt-1");
  assert.equal(row.gateRecordId, "g-c1");
});

test("E / SMR-8：result ∈ {通过,判红} 之外的门禁记录（设施错误）一律拒绝驱动转移（I1.21）", async () => {
  const runDir = tmpRunDir();
  await seedGate(runDir, "g-broken", { result: "设施错误" });
  await assert.rejects(
    () => recordEvidence(runDir, "g-broken", GATED_EVENT, undefined, "delivery"),
    /设施错误记录不驱动转移（I1.21），请重跑门禁/,
  );
});

test("E / CD-3：表行 requiredRedCategory 收敛 redItemRefs 只收该类别；类别不符退 2 并写明声明与实际集合", async () => {
  const runDir = tmpRunDir();
  const redEvent = "端到端实测不通过 / 超预估";
  await seedGate(runDir, "g-red", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-impl", category: "实现类" }, { redItemId: "r-env", category: "环境阻塞" }] });
  const keys = await recordEvidence(runDir, "g-red", redEvent, undefined, "delivery");
  assert.deepEqual(keys.redItemRefs, ["r-impl"], "只收表行声明类别 实现类 的红项");
  const onlyEnv = tmpRunDir();
  await seedGate(onlyEnv, "g-red", { stage: "开发", result: "判红", redItems: [{ redItemId: "r-env", category: "环境阻塞" }] });
  await assert.rejects(
    () => recordEvidence(onlyEnv, "g-red", redEvent, undefined, "delivery"),
    /声明类别=实现类[\s\S]*实际类别集合=\[环境阻塞\]/,
  );
});

test("E / CD-6：gateStage 非最新记录或 gateExpectedHead 不符 = 门禁记录已过期退 2（I1.7）", async () => {
  const runDir = tmpRunDir();
  await seedGate(runDir, "g-1-旧", { gateId: "g-1-旧", stage: "需求" });
  await seedGate(runDir, "g-2-新", { gateId: "g-2-新", stage: "需求" });
  await assert.rejects(
    () => recordEvidence(runDir, "g-1-旧", GATED_EVENT, undefined, "delivery", { gateStage: "需求" }),
    /门禁记录已过期，请重跑门禁（I1\.7[\s\S]*不是 stage=需求 的最新一条/,
  );
  await assert.rejects(
    () => recordEvidence(runDir, "g-2-新", GATED_EVENT, undefined, "delivery", { gateStage: "需求", gateExpectedHead: "f".repeat(40) }),
    /门禁记录已过期，请重跑门禁（I1\.7[\s\S]*inputFingerprint\.head/,
  );
  const keys = await recordEvidence(runDir, "g-2-新", GATED_EVENT, undefined, "delivery", { gateStage: "需求", gateExpectedHead: "0".repeat(40) });
  assert.equal(keys.gateRecordId, "g-2-新", "最新记录且指纹头全等 = 放行");
});

test("F / SMR-6：进阻塞 blockedFromState = moved.from（payload 同名键只作分支输入不透写视图）；离开阻塞清除", async () => {
  const runDir = tmpRunDir();
  await seedSnapshot(runDir);
  await seedDelivery(runDir, "开发", { delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "开发", updatedAt: NOW(), blockedFromState: null });
  const blockEvent = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
  const moved = await applyFlow("delivery", blockEvent, { runDir, blockedFromState: "需求", userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  assert.equal(moved.to, "阻塞待用户");
  const view = /** @type {{ state?: unknown, blockedFromState?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(view.state, "阻塞待用户");
  assert.equal(view.blockedFromState, "开发", "视图 blockedFromState = moved.from，payload 的 需求 不透写");
  const resume = await applyFlow("delivery", "用户已处理红项·来源 ∈ 开发期·类别 ∈ 设施错误 / 环境阻塞", { runDir, blockedFromState: "开发", userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  assert.equal(resume.to, "开发");
  const after = /** @type {{ state?: unknown, blockedFromState?: unknown }} */ (await readJson(join(runDir, "state", "delivery.json")));
  assert.equal(after.state, "开发");
  assert.equal(after.blockedFromState, null, "离开阻塞即清除");
});

test("G+K / SMW-1+4：post 消费 ctx.authority（false 不写 true 写）；entry 统一带 handlingId 与 decisionPointRef{kind,id}", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "开发", { delegatedHandlings: [{ handlingId: "dh-1", at: NOW() }] });
  const ctx = /** @type {import('../lib/state-machine.mjs').FamilyCheckContext} */ (/** @type {unknown} */ ({ runDir, machine: "delivery", event: "x", payload: { delegatedHandlingRef: "dh-1" }, rule: { from: "开发", event: "x", to: "阻塞待用户" }, to: "阻塞待用户" }));
  const aggregateBefore = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
  assert.equal(/** @type {unknown[]} */ (aggregateBefore.delegatedHandlings ?? []).length, 1);
  await FAMILY_CHECKS.delegated.post[0]({ ...ctx, authority: false });
  const afterFalse = /** @type {{ delegatedHandlings?: unknown[] }} */ (await readJson(join(runDir, "records", "delivery.json")));
  assert.equal(/** @type {unknown[]} */ (afterFalse.delegatedHandlings ?? []).length, 1, "开关读数 = 假 不写托管处置");
  await FAMILY_CHECKS.delegated.post[0]({ ...ctx, authority: true });
  const afterTrue = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readJson(join(runDir, "records", "delivery.json")));
  assert.equal(/** @type {unknown[]} */ (afterTrue.delegatedHandlings ?? []).length, 2);
  const entry = /** @type {Record<string, unknown>} */ ((afterTrue.delegatedHandlings ?? [])[1]);
  assert.equal(entry.handlingId, "dh-1");
  assert.deepEqual(entry.decisionPointRef, { kind: "handling", id: "dh-1" }, "聚合 handlings 命中 → kind=handling");
  assert.equal(entry.delegatedHandlingRef, "dh-1");
});

test("H / SMW-2：requiresDelegatedAuthority=true 且开关假 → 退 2 不得回退原话核；列 = false 行开关假 + 原话核 → 走非托管分支进阻塞待用户（R2-SMW-2 按列分流）", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
  await assert.rejects(
    () => applyFlow("delivery", "收敛上限触发（I7.12）·授权托管 = 真", { runDir }),
    /用法错误（退出码 2）：事件声明须授权托管为真[\s\S]*不得回退用户原话核/,
  );
  // R2-SMW-2：事件文本启发式（includes("授权托管 = 假")）已删，按 requiresDelegatedAuthority 列分流——
  // 该行列 = false，开关假（末条 toState = 用户接管）+ 原话核 → 走非托管分支进 阻塞待用户，不再整行误拒
  const switchOff = tmpRunDir();
  await seedSnapshot(switchOff);
  await seedDelivery(switchOff, "需求", { delegationTransitions: [{ transitionId: "dt-1", toState: "用户接管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await atomicWriteJson(join(switchOff, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
  await seedGate(switchOff, "g-red", { result: "判红", redItems: [{ redItemId: "r-1", category: "需用户裁决" }] });
  const blockedMove = await applyFlow("delivery", "设计出口因待裁决需求判红·授权托管 = 假", { runDir: switchOff, gateRecordId: "g-red", userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" });
  assert.deepEqual({ from: blockedMove.from, to: blockedMove.to }, { from: "需求", to: "阻塞待用户" }, "列 = false 行开关假走非托管分支（原话核）进阻塞待用户");
  assert.equal(logLines(switchOff).length, 1, "放行落盘一行日志");
});

test("I / SMW-3：进阻塞即暂停托管——目标态仍为阻塞待用户的托管行拒绝；离开阻塞行放行；非阻塞态不触发", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "阻塞待用户", {
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() }],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] }],
    delegatedHandlings: [{ handlingId: "dh-1", at: NOW() }],
  });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "阻塞待用户", updatedAt: NOW(), blockedFromState: "开发" });
  const blockedRule = { from: "阻塞待用户", event: "假想托管行", to: "阻塞待用户" };
  const ctx = /** @type {import('../lib/state-machine.mjs').FamilyCheckContext} */ (/** @type {unknown} */ ({ runDir, machine: "delivery", event: "假想托管行", payload: { delegatedHandlingRef: "dh-1" }, rule: blockedRule, authority: true }));
  await assert.rejects(
    () => FAMILY_CHECKS.delegated.pre[0](ctx),
    /托管已因 设施错误 \/ 环境阻塞 暂停（I1\.8）[\s\S]*目标态仍为 阻塞待用户/,
    "视图阻塞 + 设施错误活动红项 = 暂停为真，留在阻塞的托管行拒绝",
  );
  const leaveRule = { from: "阻塞待用户", event: "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决", to: "handoffExit" };
  await FAMILY_CHECKS.delegated.pre[0]({ ...ctx, rule: /** @type {import('../types/outline-fill.d.ts').TransitionRule} */ (/** @type {unknown} */ (leaveRule)), payload: { delegatedHandlingRef: "dh-1", blockedFromState: "对齐①" } });
  const awake = tmpRunDir();
  await seedDelivery(awake, "开发", { delegatedHandlings: [{ handlingId: "dh-1", at: NOW() }] });
  await atomicWriteJson(join(awake, "state", "delivery.json"), { machine: "delivery", state: "开发", updatedAt: NOW(), blockedFromState: null });
  await FAMILY_CHECKS.delegated.pre[0]({ ...ctx, runDir: awake, rule: /** @type {import('../types/outline-fill.d.ts').TransitionRule} */ (/** @type {unknown} */ (blockedRule)), payload: { delegatedHandlingRef: "dh-1" } });
});

test("I+L / SMW-3+7：暂停为真时 托管切换·开 走 handoffExit 出口成功，post 受控追加 DelegationTransition", async () => {
  const runDir = tmpRunDir();
  const now = NOW();
  await seedSnapshot(runDir);
  // R5-2：阻塞来源态以视图为唯一权威，载荷值只作比对——fixture 来源态统一 对齐①（与载荷一致，
  // 原 开发 视图 + 对齐① 载荷的自相矛盾形态现在退 2）；本测试靶心（SMW-3 暂停放行 / SMW-7 切换记录）不变
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "对齐①",
    delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: now }],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] }],
    delegatedHandlings: [{ handlingId: "dh-1", at: now }],
  });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "阻塞待用户", updatedAt: NOW(), blockedFromState: "对齐①" });
  const switchEvent = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
  const moved = await applyFlow("delivery", switchEvent, {
    runDir, blockedFromState: "对齐①", delegatedHandlingRef: "dh-1", userMessageRef: "继续托管下去", snapshotRef: "1",
  });
  assert.deepEqual({ from: moved.from, to: moved.to }, { from: "阻塞待用户", to: "对齐①" }, "暂停时离开阻塞的托管切换放行（handoffExit → blockedFromState）");
  const delivery = /** @type {{ delegationTransitions?: Array<Record<string, unknown>> }} */ (await readJson(join(runDir, "records", "delivery.json")));
  assert.equal(/** @type {unknown[]} */ (delivery.delegationTransitions ?? []).length, 2);
  const appended = /** @type {Record<string, unknown>} */ ((delivery.delegationTransitions ?? [])[1]);
  assert.deepEqual({ transitionId: appended.transitionId, toState: appended.toState, userMessageRef: appended.userMessageRef }, { transitionId: "dt-2", toState: "授权托管", userMessageRef: "继续托管下去" });
});

test("L / SMW-7：托管切换核——一句原话只触发一次（I1.11）；缺 userMessageRef 退 2 不落盘", async () => {
  const runDir = tmpRunDir();
  const now = NOW();
  await seedSnapshot(runDir);
  // R5-2：fixture 来源态统一 对齐①（视图 = 载荷；靶心 = I1.11 原话一次性与缺 userMessageRef 退 2，不变）
  await seedDelivery(runDir, "阻塞待用户", {
    blockedFromState: "对齐①",
    delegationTransitions: [
      { transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: now },
      { transitionId: "dt-2", toState: "授权托管", userMessageRef: "继续托管下去", occurredAt: now },
    ],
    gateRecords: [{ stage: "开发", result: "判红", redItems: [{ redItemId: "r-1", category: "设施错误" }] }],
    delegatedHandlings: [{ handlingId: "dh-1", at: now }],
  });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "阻塞待用户", updatedAt: NOW(), blockedFromState: "对齐①" });
  const switchEvent = "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决";
  const payload = { runDir, blockedFromState: "对齐①", delegatedHandlingRef: "dh-1", userMessageRef: "继续托管下去", snapshotRef: "1" };
  await assert.rejects(() => applyFlow("delivery", switchEvent, payload), /该句用户原话已触发过托管切换（I1\.11 一句原话只触发一次）/);
  assert.deepEqual(logLines(runDir), [], "判拒前置：日志无行");
  const missing = { ...payload, userMessageRef: undefined };
  await assert.rejects(() => applyFlow("delivery", switchEvent, missing), /托管切换载荷必带 userMessageRef/);
  assert.deepEqual(logLines(runDir), [], "缺 userMessageRef 退 2 不落盘");
});

test("J / SMW-5：artifact 节点归属核前置——核不过退 2 且不落盘；nodeId 合法才落盘", async () => {
  const runDir = tmpRunDir();
  await assert.rejects(
    () => applyFlow("design", "需求已冻结·概要设计已选定", { runDir, nodeId: "N-不存在" }),
    /节点不在生效节点集（设施错误）：N-不存在/,
  );
  assert.deepEqual(logLines(runDir), [], "artifact pre 判拒不落盘");
  assert.equal(existsSync(join(runDir, "state", "design.json")), false, "视图无痕迹");
  const withDesign = tmpRunDir();
  // R2-INJ-3：设计聚合严格信封读（缺 / 坏 hash = 设施错误拒读），fixture 须经 hashEnvelope 封装后写盘
  await atomicWriteJson(join(withDesign, "records", "design.json"), hashEnvelope({
    candidates: [{ candidateId: "A", approach: "单节点", status: "在选", nodes: [{ nodeId: "N1", title: "t", goal: "g" }] }],
    selectedVariant: { candidateId: "A" },
  }));
  const moved = await applyFlow("design", "需求已冻结·概要设计已选定", { runDir: withDesign, nodeId: "N1" });
  assert.equal(moved.to, "模型补全中");
  assert.equal(logLines(withDesign).length, 1);
});

test("K / SMW-4：inline 载荷须含 id 等价字段与非空处置内容，缺一退 2；合格 inline 的 entry kind=inline", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "开发", { delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "开发", updatedAt: NOW(), blockedFromState: null });
  const blockEvent = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
  await assert.rejects(
    () => applyFlow("delivery", blockEvent, { runDir, delegatedHandlingRef: "nohit", delegatedHandling: { handlingId: "dh-9" } }),
    /非空处置内容（处置 \/ decision \/ ruling 任一，SMW-4）/),
  "无处置内容 = 退 2";
  assert.deepEqual(logLines(runDir), [], "inline 不合格不落盘");
  const ok = await applyFlow("delivery", blockEvent, { runDir, delegatedHandlingRef: "nohit", delegatedHandling: { handlingId: "dh-9", decision: "按残余处理" } });
  assert.equal(ok.to, "阻塞待用户");
  const delivery = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readJson(join(runDir, "records", "delivery.json")));
  const entry = /** @type {Record<string, unknown>} */ ((delivery.delegatedHandlings ?? []).at(-1));
  assert.deepEqual(entry.decisionPointRef, { kind: "inline", id: "dh-9" });
  assert.equal(entry.handlingId, "dh-9");
});

test("K / SMW-4：ref 命中 run/gates 文件 → entry decisionPointRef kind=gateRecord", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "开发", { delegationTransitions: [{ transitionId: "dt-1", toState: "授权托管", userMessageRef: "m-1", occurredAt: NOW() }] });
  await seedGate(runDir, "g-dh", { stage: "开发" });
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "开发", updatedAt: NOW(), blockedFromState: null });
  const blockEvent = "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）";
  await applyFlow("delivery", blockEvent, { runDir, delegatedHandlingRef: "g-dh" });
  const delivery = /** @type {{ delegatedHandlings?: Array<Record<string, unknown>> }} */ (await readJson(join(runDir, "records", "delivery.json")));
  const entry = /** @type {Record<string, unknown>} */ ((delivery.delegatedHandlings ?? []).at(-1));
  assert.deepEqual(entry.decisionPointRef, { kind: "gateRecord", id: "g-dh" });
});

test("M / 15b X6：快照 exportedAt 非 ISO = 设施错误退 2；quoteSelectedAt 早于 exportedAt 退 2（I2.14）；不早于放行", async () => {
  const runDir = tmpRunDir();
  await seedDelivery(runDir, "需求");
  await atomicWriteJson(join(runDir, "state", "delivery.json"), { machine: "delivery", state: "需求", updatedAt: NOW(), blockedFromState: null });
  await seedSnapshot(runDir, { exportedAt: "昨天" });
  const abandon = { userQuoteRefs: ["放弃本次交付"], snapshotRef: "1" };
  await assert.rejects(
    () => applyFlow("delivery", "用户已放弃", { runDir, ...abandon }),
    /设施错误（退出码 2）：快照 exportedAt 非 ISO 时间字符串/,
  );
  await seedSnapshot(runDir, { exportedAt: "2026-01-02T00:00:00.000Z" });
  await assert.rejects(
    () => applyFlow("delivery", "用户已放弃", { runDir, ...abandon, quoteSelectedAt: "2026-01-01T00:00:00.000Z" }),
    /quoteSelectedAt 早于快照 exportedAt，不作为确认（I2\.14）/,
  );
  const moved = await applyFlow("delivery", "用户已放弃", { runDir, ...abandon, quoteSelectedAt: "2026-01-03T00:00:00.000Z" });
  assert.equal(moved.to, "已放弃", "选择不早于导出 = 放行");
});
