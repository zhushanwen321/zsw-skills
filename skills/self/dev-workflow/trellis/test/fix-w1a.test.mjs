// 修复轮 W1-a 回归测试：状态机表与目标解析缺陷（SMR-2/3/6/7/10、15b archive 与 revisionLayer 偏离、SMR-8/CD-3/SMW-2 表列）。
// 参照 test/state-machine.test.mjs 风格：直调 lib 导出函数、临时目录、无快照依赖。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFlow, applyTransition, loadTransitionTables, recordEvidence, resolveTarget, transition } from "../lib/state-machine.mjs";
import { atomicWriteJson, hashEnvelope, readJson } from "../lib/store.mjs";

/** @returns {string} */
function tmpRunDir() {
  return mkdtempSync(join(tmpdir(), "trellis-fix-w1a-"));
}

/** 表行的宽视图（新列不在 loadTransitionTables 的窄 JSDoc 返回类型里，测试读列用） */
/** @typedef {{ from: unknown, event: unknown, to: unknown, requiresGateRecord?: unknown, evidenceResult?: unknown, requiredRedCategory?: unknown, family?: unknown, requiresDelegatedAuthority?: unknown }} AnyRule */
/** @typedef {Record<string, { transitions: AnyRule[] }>} AnyTables */

/** 旧口径 event.includes('判红') 漏掉的 6 条负向 gated 行（SMR-8）：machine / from / event。 @type {Array<[string, string, string]>} */
const MISSED_NEGATIVE_ROWS = [
  ["delivery", "开发", "端到端实测不通过 / 超预估"],
  ["impl-record", "已实现", "本层层末集成记录判定 = 不通过（类型检查 / 引用图接缝 / 互斥资源 / 跨节点 case 实测 / 本层 case 已超预估任一失败）"],
  ["case", "已放行", "本 case 实跑失败 / 超时 / 执行错误"],
  ["case", "已放行", "步骤 13b 或 验收全量重跑 结果 ≠ 通过 或 cpuMs > 预估时间"],
  ["case", "已转绿", "实测 结果 = 通过 ∧ cpuMs > 预估时间"],
  ["case", "已转绿", "实测 结果 ≠ 通过"],
];

test("SMR-2：落盘管线无视图仅（初始）行可走；普通事件设施错误退 2；登记快照回退；dry-run 预览不受影响", async () => {
  const runDir = tmpRunDir();
  const moved = await transition("delivery", "配置已填写·对话快照已导出", { runDir });
  assert.deepEqual(moved, { from: "（初始）", to: "需求" });
  await assert.rejects(
    () => transition("delivery", "验收已通过", { runDir, gateRecordId: "g-1" }),
    /设施错误（退出码 2）：state\/delivery\.json 视图缺失且无登记快照[\s\S]*init/,
    "普通事件无视图无登记快照 = 设施错误（不再全表通配直达终态）",
  );
  const caseId = "c-w1a-1";
  // R2-INJ-3：登记快照严格信封读（缺 / 坏 hash = 设施错误拒读），fixture 须经 hashEnvelope 封装后写盘
  await atomicWriteJson(join(runDir, "records", "cases", caseId + ".json"), hashEnvelope({ caseId, state: "已放行" }));
  const viaRegistered = await transition("case", "本 case 实跑通过", { runDir, caseId, gateRecordId: "g-2" });
  assert.deepEqual({ from: viaRegistered.from, to: viaRegistered.to }, { from: "已放行", to: "已转绿" }, "登记快照回退（DR-9 / PG-41 窗口）");
  const preview = await transition("delivery", "验收已通过", { currentState: "验收", gateRecordId: "g-1" });
  assert.deepEqual({ from: preview.from, to: preview.to }, { from: "验收", to: "已交付" }, "无 runDir 的 dry-run 预览保持既有语义");
});

test("SMR-3：applyFlow / applyTransition 载荷带 currentState 用法错误退 2；transition() dry-run 预览仍可用", async () => {
  await assert.rejects(
    () => applyFlow("delivery", "配置已填写·对话快照已导出", { runDir: tmpRunDir(), currentState: "需求" }),
    /用法错误（退出码 2）：applyFlow 载荷不得携带 currentState/,
  );
  const runDir = tmpRunDir();
  await atomicWriteJson(join(runDir, "state", "design.json"), { machine: "design", state: "已冻结" });
  await assert.rejects(
    () => applyTransition(runDir, "design", "发现偏离选定概要设计", { currentState: "检查中" }),
    /用法错误（退出码 2）：applyTransition 载荷不得携带 currentState/,
  );
  const preview = await transition("impl-record", "节点已派发·实现尝试已登记·I8.6 预检通过·资源租约已取得", { currentState: "未派发" });
  assert.deepEqual({ from: preview.from, to: preview.to }, { from: "未派发", to: "实现中" }, "纯查表预览的 currentState 语义保留");
});

test("SMR-6：blockedFromState / revisionFrom 非法值用法错误退 2 并列合法值域；合法值放行", async () => {
  const event = "用户已处理红项·来源 ∈ 开发期·类别 ∈ 设施错误 / 环境阻塞";
  await assert.rejects(
    () => transition("delivery", event, { currentState: "阻塞待用户", blockedFromState: "whatever-state" }),
    /用法错误（退出码 2）：blockedFromState[\s\S]*合法值域[\s\S]*开发/,
    "幽灵态不再可达（blockedFromState ∈ 该机表行 from 值 ∩ 非终态非阻塞）",
  );
  const legal = await transition("delivery", event, { currentState: "阻塞待用户", blockedFromState: "开发" });
  assert.deepEqual({ from: legal.from, to: legal.to }, { from: "阻塞待用户", to: "开发" });
  await assert.rejects(
    () => transition("delivery", "attackCards-only 修订闭环（I1.16）", { currentState: "详细设计", revisionFrom: "怪状态" }),
    /用法错误（退出码 2）：revisionFrom/,
  );
  const revision = await transition("delivery", "attackCards-only 修订闭环（I1.16）", { currentState: "详细设计", revisionFrom: "开发" });
  assert.equal(revision.to, "执行计划");
});

test("15b archive：按机离集标签映射（exitSet 逐字一致），无映射机设施错误退 2，落盘写离集标签", async () => {
  assert.equal(await resolveTarget({ from: "已冻结", event: "发现偏离选定概要设计", to: "archive" }, "已冻结", {}, "design"), "作废（留档）");
  assert.equal((await transition("case", "设计修订删 case", { currentState: "已转绿" })).to, "不生效（留档）");
  assert.equal((await transition("impl-record", "设计修订涉及本节点·节点 ∈ 新份节点集", { currentState: "已集成" })).to, "留档（经新份）");
  await assert.rejects(
    () => resolveTarget({ from: "已冻结", event: "x", to: "archive" }, "已冻结", {}, "requirement"),
    /设施错误（退出码 2）：archive 解析器/,
    "无映射的机遇到 archive 解析器 = 设施错误",
  );
  const runDir = tmpRunDir();
  await atomicWriteJson(join(runDir, "state", "design.json"), { machine: "design", state: "已冻结" });
  const moved = await applyTransition(runDir, "design", "发现偏离选定概要设计", {});
  assert.equal(moved.to, "作废（留档）", "I2.16 ⑤：端点 ∈ states ∪ {exitSet}，不再压成泛称「留档」");
  const view = /** @type {{ state?: unknown }} */ (await readJson(join(runDir, "state", "design.json")));
  assert.equal(view.state, "作废（留档）");
});

test("SMR-10：revisionLayer / gapLayer 层名显式映射（模型 → 模型补全中；用例 / 接口 / 流程 → 三层补全中）；非法层名退 2", async () => {
  const model = await transition("design", "用户要求修订或新增候选", { currentState: "对齐②中", gateRecordId: "g", revisionLayer: "模型" });
  assert.deepEqual({ from: model.from, to: model.to }, { from: "对齐②中", to: "模型补全中" }, "层名不再要求传状态名");
  const three = await transition("design", "用户要求修订或新增候选", { currentState: "对齐②中", gateRecordId: "g", revisionLayer: "用例" });
  assert.deepEqual({ from: three.from, to: three.to }, { from: "对齐②中", to: "三层补全中" });
  const gap = await transition("design", "详细设计检查判红（符合候选集为空·非全部因 I3.4 偏离）", { currentState: "检查中", gateRecordId: "g", gapLayer: "流程" });
  assert.equal(gap.to, "三层补全中");
  await assert.rejects(
    () => transition("design", "用户要求修订或新增候选", { currentState: "对齐②中", gateRecordId: "g", revisionLayer: "视觉" }),
    /用法错误（退出码 2）：分支键 revisionLayer[\s\S]*接口/,
    "分支键不在合法值域 = 用法错误并写真实字段名与值域",
  );
});

test("SMR-7：impl-record 已集成 I1.27 边可执行；实现中不再走自环；assertion-change 一致性检查中单一目标已注解", async () => {
  const integrated = await transition("impl-record", "派发中断（I1.27）", { currentState: "已集成" });
  assert.deepEqual({ from: integrated.from, to: integrated.to }, { from: "已集成", to: "已集成" }, "冻结模型声明边（15b B1）可执行");
  const resumed = await transition("impl-record", "派发中断（I1.27）", { currentState: "实现中" });
  assert.deepEqual({ from: resumed.from, to: resumed.to }, { from: "实现中", to: "未派发" }, "不再吞掉回未派发语义（docs/1 §4.5 括注例外）");
  const annotated = await transition("assertion-change", "派发中断（I1.27）", { currentState: "一致性检查中" });
  assert.deepEqual({ from: annotated.from, to: annotated.to }, { from: "一致性检查中", to: "已注解" }, "不再抛事件歧义");
  const tables = await loadTransitionTables("transitions");
  const annotatedRows = (/** @type {AnyTables} */ (/** @type {unknown} */ (tables)))["assertion-change"].transitions.filter((r) => r.from === "一致性检查中" && r.event === "派发中断（I1.27）");
  assert.equal(annotatedRows.length, 1, "（一致性检查中， 派发中断（I1.27））只剩一条精确规则");
  assert.equal(annotatedRows[0].to, "已注解");
  const interruptRows = (/** @type {AnyTables} */ (/** @type {unknown} */ (tables)))["impl-record"].transitions.filter((r) => r.event === "派发中断（I1.27）");
  assert.ok(interruptRows.some((r) => r.from === "已集成" && r.to === "已集成"), "已集成 I1.27 自环行在表内");
  assert.ok(!interruptRows.some((r) => r.from === "实现中"), "实现中的 I1.27 通用自环行已避让（具体行覆盖）");
});

test("SMR-8 / CD-3：gated 行 evidenceResult 列全量存在，旧口径漏掉的 6 条负向行 = 判红，transition 带出极性与红项类别", async () => {
  const tables = /** @type {AnyTables} */ (/** @type {unknown} */ (await loadTransitionTables("transitions")));
  for (const [machine, table] of Object.entries(tables)) {
    for (const rule of table.transitions) {
      if (rule.requiresGateRecord === true) {
        assert.ok(rule.evidenceResult === "通过" || rule.evidenceResult === "判红", machine + " gated 行缺 evidenceResult：" + String(rule.event).slice(0, 24));
      }
    }
  }
  for (const [machine, from, event] of MISSED_NEGATIVE_ROWS) {
    const rule = tables[machine].transitions.find((r) => r.from === from && r.event === event);
    assert.ok(rule, machine + " 行应在表内：" + event.slice(0, 24));
    assert.equal(rule?.evidenceResult, "判红", machine + " " + event.slice(0, 24));
  }
  const planRow = tables.delivery.transitions.find((r) => r.from === "执行计划" && String(r.event).startsWith("执行计划检查已通过·当前份 = 新份"));
  assert.equal(planRow?.evidenceResult, "通过", "条件里的「判红修复」旁注不改变行极性（只扫事件列）");
  const red = await transition("delivery", "端到端实测不通过 / 超预估", { currentState: "开发", gateRecordId: "g" });
  assert.equal(red.evidenceResult, "判红");
  assert.equal(red.requiredRedCategory, "实现类");
  const green = await transition("delivery", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", { gateRecordId: "g" });
  assert.equal(green.evidenceResult, "通过");
});

test("SMR-8：recordEvidence 极性读表行 evidenceResult 列——负向事件引真实判红记录放行，正向事件引判红记录拒绝", async () => {
  const runDir = tmpRunDir();
  const fingerprint = { head: "0".repeat(40), changedFiles: [] };
  await atomicWriteJson(join(runDir, "records", "cases", "c-1.json"), { caseId: "c-1", state: "已放行" });
  await atomicWriteJson(join(runDir, "run", "gates", "g-red.json"), hashEnvelope({ gateId: "g-red", stage: "节点完成门禁", result: "判红", duration: { wallMs: 0 }, inputFingerprint: fingerprint, redItems: [{ redItemId: "red-9", category: "实现类", recoveryAction: "修复后重跑" }] }));
  await atomicWriteJson(join(runDir, "run", "gates", "g-green.json"), hashEnvelope({ gateId: "g-green", stage: "需求", result: "通过", duration: { wallMs: 0 }, inputFingerprint: fingerprint }));
  const keys = await recordEvidence(runDir, "g-red", "本 case 实跑失败 / 超时 / 执行错误", undefined, "case");
  assert.deepEqual(keys, { gateRecordId: "g-red", redItemRefs: ["red-9"] }, "失败恢复边不再要求通过记录");
  await assert.rejects(
    () => recordEvidence(runDir, "g-red", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", undefined, "delivery"),
    /门禁记录与事件不一致/,
    "正向事件引判红记录仍拒绝（极性不反转）",
  );
});

test("SMW-2：delegated 行 requiresDelegatedAuthority 列全量存在且布尔（列与透传，消费归下一批）", async () => {
  const tables = /** @type {AnyTables} */ (/** @type {unknown} */ (await loadTransitionTables("transitions")));
  let delegatedRows = 0;
  for (const [machine, table] of Object.entries(tables)) {
    for (const rule of table.transitions) {
      if (rule.family === "delegated") {
        delegatedRows += 1;
        assert.equal(typeof rule.requiresDelegatedAuthority, "boolean", machine + " delegated 行缺列：" + String(rule.event).slice(0, 24));
      }
    }
  }
  assert.ok(delegatedRows >= 26, "delegated 行数基线");
  const deliveryRules = tables.delivery.transitions;
  // R2-SMW-1 修复后的正确极性：托管开关行本身不要求已授权（开行只表达「正在开启托管」），列 = false
  assert.equal(deliveryRules.find((r) => r.event === "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决")?.requiresDelegatedAuthority, false);
  assert.equal(deliveryRules.find((r) => r.event === "设计出口因待裁决需求判红·授权托管 = 假")?.requiresDelegatedAuthority, false);
  assert.equal(deliveryRules.find((r) => r.event === "红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）")?.requiresDelegatedAuthority, false);
});
