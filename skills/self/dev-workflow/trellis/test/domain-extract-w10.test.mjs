// W10 工作包测试：静态领域模型提取 + 九项模型门禁 + 八面板 HTML 领域图（规格 code-as-design-integration §3.3 / §5.6 矩阵相关项）。
// 覆盖：①多候选样例源码（.ts 含 as const 表、.mjs 含 JSDoc 类型与 CONTEXTS、defineStateMachine 字面量与
// 非字面量、文件级与声明级候选后缀并存）的静态提取字段断言；②候选切片过滤（candidateId 只留无后缀
// 声明 + 该候选声明，过滤其它候选后缀声明）；③九项门禁正例与 m1..m9 逐项反例；④八面板 HTML：
// 标题齐全、无外部 script src、无外链、含模型名与状态名、同输入两次字节级相同、落盘非空。
// 样例源码只做 AST 解析不执行（提取器不 import 样例模块），文件放临时目录，跑完删除。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { checkModelInvariants, extractDomainModel } from "../lib/domain-extract.mjs";
import { renderDiagramHtml, writeDiagramHtml } from "../lib/diagram-html.mjs";

/** 样例源码：共享主文件（.ts，含 as const 表、CONTEXTS、三台状态机、声明级候选 a/b 变体）。 */
const DOMAIN_TS = [
  "export const ORDER_STATES = [\"draft\", \"placed\", \"paid\", \"shipped\"] as const;",
  "",
  "export const CONTEXTS = [",
  "  { name: \"fulfillment\", kind: \"core\", memberEntities: [\"Order\", \"OrderLine\", \"OrderRepository\"], valueObjects: [\"Money\"], aggregateRoots: [\"Order\"] },",
  "  { name: \"discount__a\", kind: \"supporting\", memberEntities: [\"DiscountRule__a\"], aggregateRoots: [\"DiscountRule__a\"] },",
  "  { name: \"shipping__b\", kind: \"supporting\", memberEntities: [\"Shipment__b\"], aggregateRoots: [\"Shipment__b\"] },",
  "] as const;",
  "",
  "export interface Money {",
  "  amount: number;",
  "  currency: string;",
  "}",
  "",
  "export interface OrderLine {",
  "  product: string;",
  "  quantity: number;",
  "}",
  "",
  "export interface Order {",
  "  status: (typeof ORDER_STATES)[number];",
  "  total: Money;",
  "  lines: OrderLine[];",
  "  coupon?: string;",
  "  estimate(): number;",
  "}",
  "",
  "export class OrderRepository {",
  "  load(id: string): Order {",
  "    throw notImplemented(\"w10-node-repo-load\");",
  "  }",
  "",
  "  count(): number {",
  "    return 0;",
  "  }",
  "",
  "  purge(config: { nodeId: string }): void {",
  "    throw notImplemented(config.nodeId);",
  "  }",
  "}",
  "",
  "export interface DiscountRule__a {",
  "  percent: number;",
  "}",
  "",
  "export interface Shipment__b {",
  "  address: string;",
  "}",
  "",
  "defineStateMachine({",
  "  id: \"orderLifecycle\",",
  "  ownerEntity: \"Order\",",
  "  stateField: \"status\",",
  "  states: ORDER_STATES,",
  "  initialState: \"draft\",",
  "  transitions: [",
  "    { from: \"draft\", to: \"placed\", event: \"place\" },",
  "    { from: \"placed\", to: \"paid\", event: \"pay\" },",
  "    { from: \"paid\", to: \"shipped\", event: \"ship\" },",
  "    { from: \"shipped\", to: \"shipped\", event: \"noop\" },",
  "  ],",
  "});",
  "",
  "defineStateMachine({",
  "  id: \"discountLifecycle__a\",",
  "  ownerEntity: \"DiscountRule__a\",",
  "  stateField: \"stage\",",
  "  states: [\"idle\", \"armed\"],",
  "  initialState: \"idle\",",
  "  transitions: [{ from: \"idle\", to: \"armed\", event: \"arm\" }],",
  "});",
  "",
  "defineStateMachine({",
  "  id: \"shipmentLifecycle__b\",",
  "  ownerEntity: \"Shipment__b\",",
  "  stateField: \"state\",",
  "  states: [\"pending\", \"sent\"],",
  "  initialState: \"pending\",",
  "  transitions: [{ from: \"pending\", to: \"sent\", event: \"send\" }],",
  "});",
  "",
].join("\n");

/** 样例源码：文件级候选 a（.mjs，JSDoc typedef + CONTEXTS + defineStateMachine 字面量）。 */
const PRICING_A_MJS = [
  "/** @typedef {{ tier: string, factor: number }} PricePolicy__a */",
  "export const PRICE_STATES = [\"draft\", \"active\"];",
  "",
  "export const CONTEXTS = [",
  "  { name: \"pricing__a\", memberEntities: [\"PricePolicy__a\"], aggregateRoots: [\"PricePolicy__a\"] },",
  "];",
  "",
  "defineStateMachine({",
  "  id: \"pricingLifecycle\",",
  "  ownerEntity: \"PricePolicy__a\",",
  "  stateField: \"state\",",
  "  states: PRICE_STATES,",
  "  initialState: \"draft\",",
  "  transitions: [{ from: \"draft\", to: \"active\", event: \"publish\" }],",
  "});",
  "",
].join("\n");

/** 样例源码：既有 .mjs（JSDoc typedef + CONTEXTS + 两处非字面量状态机，提取须报诊断不执行）。 */
const LEGACY_MJS = [
  "/** @typedef {{ name: string, value: string }} Tag */",
  "export const CONTEXTS = [",
  "  { name: \"shared\", memberEntities: [\"Tag\"], aggregateRoots: [\"Tag\"] },",
  "];",
  "",
  "const LEGACY_STATES = [\"opened\", \"closed\"];",
  "",
  "defineStateMachine(resolveMachineConfig());",
  "",
  "defineStateMachine({",
  "  id: \"legacyLifecycle\",",
  "  ownerEntity: \"Tag\",",
  "  stateField: \"state\",",
  "  states: LEGACY_STATES,",
  "  initialState: buildInitial(),",
  "  transitions: [{ from: \"opened\", to: \"closed\", event: \"close\" }],",
  "});",
  "",
].join("\n");

/**
 * 造样例任务仓（临时目录，含 src/ 下三个样例文件），返回目录绝对路径。
 * @returns {string}
 */
function makeSampleRepo() {
  const dir = mkdtempSync(join(tmpdir(), "w10-domain-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "domain.ts"), DOMAIN_TS, "utf8");
  writeFileSync(join(dir, "src", "pricing__a.mjs"), PRICING_A_MJS, "utf8");
  writeFileSync(join(dir, "src", "legacy.mjs"), LEGACY_MJS, "utf8");
  return dir;
}

/**
 * 门禁反例构造器：以干净 IR 为底，按覆盖项合成最小违规 IR。
 * @param {Partial<{ models: unknown[], stateMachines: unknown[], relations: unknown[], boundedContexts: unknown[] }>} overrides
 * @returns {unknown}
 */
function irWith(overrides) {
  return { ...CLEAN_IR, ...overrides };
}

/** 门禁正例用的干净 IR（九项全过：closed 为隐式终态——有入边无出边）。 */
const CLEAN_IR = {
  boundedContexts: [
    { name: "fulfillment", kind: "core", aggregateRoots: ["Order"], entities: ["Order"], valueObjects: ["Money"] },
  ],
  models: [
    {
      name: "Order",
      kind: "entity",
      file: "src/order.ts",
      declKind: "interface",
      fields: [{ name: "total", type: "Money", optional: false }],
      methods: [{ name: "estimate", hasMarker: false, nodeId: null }],
      candidateId: null,
    },
    {
      name: "Money",
      kind: "valueObject",
      file: "src/order.ts",
      declKind: "interface",
      fields: [],
      methods: [],
      candidateId: null,
    },
  ],
  stateMachines: [
    {
      id: "orderLifecycle",
      ownerEntity: "Order",
      stateField: "status",
      states: ["draft", "placed", "closed"],
      events: ["place", "close"],
      transitions: [
        { from: "draft", to: "placed", event: "place" },
        { from: "placed", to: "closed", event: "close" },
      ],
      initialState: "draft",
      candidateId: null,
    },
  ],
  relations: [{ from: "Order", to: "Money", kind: "ref", label: "total" }],
  diagnostics: [],
};

/**
 * 清单里取唯一目标项（找不到直接让测试失败，同时收窄 undefined）。
 * @template T
 * @param {T[]} list
 * @param {(item: T) => boolean} predicate
 * @param {string} label
 * @returns {T}
 */
function mustFind(list, predicate, label) {
  const found = list.find(predicate);
  if (found === undefined) throw new Error("测试前置失败：" + label);
  return found;
}

/**
 * 从九项门禁结果取指定编号的检查项。
 * @param {{ checks: Array<{ id: string, pass: boolean, problems: string[] }> }} gate
 * @param {string} id
 * @returns {{ id: string, pass: boolean, problems: string[] }}
 */
function checkOf(gate, id) {
  return mustFind(gate.checks, (entry) => entry.id === id, "门禁结果缺检查项 " + id);
}

test("静态提取正例：.ts（as const 表）与 .mjs（JSDoc 类型）双形态，字段 / 方法 / 标记 / 关联 / 状态机 / 上下文齐备", async () => {
  const repo = makeSampleRepo();
  try {
    const ir = await extractDomainModel(repo);
    const names = ir.models.map((model) => model.name).sort();
    assert.deepEqual(names, ["DiscountRule__a", "Money", "Order", "OrderLine", "OrderRepository", "PricePolicy__a", "Shipment__b", "Tag"], "实体集 = ownerEntity ∪ CONTEXTS 实体 ∪ CONTEXTS 值对象");
    const order = mustFind(ir.models, (model) => model.name === "Order", "Order 模型");
    assert.equal(order.kind, "entity");
    assert.equal(order.declKind, "interface");
    const statusField = mustFind(order.fields, (field) => field.name === "status", "status 字段");
    assert.equal(statusField.optional, false);
    assert.ok(statusField.type.includes("ORDER_STATES"), "字段类型取 printer 平铺文本：" + statusField.type);
    assert.equal(mustFind(order.fields, (field) => field.name === "coupon", "coupon 字段").optional, true, "可选符 → optional");
    assert.deepEqual(order.methods.map((method) => method.name), ["estimate"], "接口方法签名进 methods");
    const money = mustFind(ir.models, (model) => model.name === "Money", "Money 模型");
    assert.equal(money.kind, "valueObject", "CONTEXTS.valueObjects 成员 → 值对象模型");
    const repo2 = mustFind(ir.models, (model) => model.name === "OrderRepository", "OrderRepository 模型");
    assert.equal(repo2.declKind, "class");
    const load = mustFind(repo2.methods, (method) => method.name === "load", "load 方法");
    assert.equal(load.hasMarker, true);
    assert.equal(load.nodeId, "w10-node-repo-load", "首条无条件 throw notImplemented(\"<字面量>\") → 挂节点 id");
    const purge = mustFind(repo2.methods, (method) => method.name === "purge", "purge 方法");
    assert.equal(purge.hasMarker, true);
    assert.equal(purge.nodeId, null, "标记参数非字面量 → nodeId null（m9 判红素材）");
    const count = mustFind(repo2.methods, (method) => method.name === "count", "count 方法");
    assert.equal(count.hasMarker, false);
    const tag = mustFind(ir.models, (model) => model.name === "Tag", "Tag 模型");
    assert.equal(tag.declKind, "typedef", ".mjs 的 JSDoc typedef 可提取");
    const machine = mustFind(ir.stateMachines, (entry) => entry.id === "orderLifecycle", "orderLifecycle 状态机");
    assert.deepEqual(machine.states, ["draft", "placed", "paid", "shipped"], "as const 同文件常量内联一层求值");
    assert.deepEqual(machine.events, ["place", "pay", "ship", "noop"], "事件 = 转移表首次出现序去重");
    assert.equal(machine.initialState, "draft");
    assert.equal(machine.ownerEntity, "Order");
    assert.equal(machine.candidateId, null, "无后缀声明候选归属标 null（过滤态才标注）");
    assert.ok(ir.stateMachines.some((entry) => entry.id === "pricingLifecycle"), ".mjs 文件里的 defineStateMachine 字面量可提取");
    const fulfillment = mustFind(ir.boundedContexts, (context) => context.name === "fulfillment", "fulfillment 上下文");
    assert.deepEqual(fulfillment.aggregateRoots, ["Order"]);
    assert.deepEqual(fulfillment.valueObjects, ["Money"]);
    const shared = mustFind(ir.boundedContexts, (context) => context.name === "shared", "shared 上下文");
    assert.ok(shared !== undefined, ".mjs 的 CONTEXTS 常量可提取");
    assert.deepEqual(ir.relations, [
      { from: "Order", to: "Money", kind: "ref", label: "total" },
      { from: "Order", to: "OrderLine", kind: "ref", label: "lines" },
    ], "字段类型引用实体名 → ref 关联，去重排序");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("候选切片过滤：candidateId=\"a\" 只留无后缀声明 + a 切片，过滤 b 后缀声明并标注归属", async () => {
  const repo = makeSampleRepo();
  try {
    const ir = await extractDomainModel(repo, { candidateId: "a" });
    const names = ir.models.map((model) => model.name).sort();
    assert.ok(names.includes("DiscountRule__a"), "声明级 a 变体保留");
    assert.ok(names.includes("PricePolicy__a"), "文件级 a 文件整份保留");
    assert.ok(!names.includes("Shipment__b"), "声明级 b 变体被过滤");
    const discount = mustFind(ir.models, (model) => model.name === "DiscountRule__a", "DiscountRule__a 模型");
    assert.equal(discount.candidateId, "a", "声明级切片标注候选归属");
    const pricing = mustFind(ir.models, (model) => model.name === "PricePolicy__a", "PricePolicy__a 模型");
    assert.equal(pricing.candidateId, "a", "文件级切片标注候选归属");
    const order = mustFind(ir.models, (model) => model.name === "Order", "Order 模型（过滤视图）");
    assert.equal(order.candidateId, null, "无后缀声明标 null");
    assert.ok(!ir.stateMachines.some((entry) => entry.id === "shipmentLifecycle__b"), "ownerEntity / id 带 b 后缀的状态机被过滤");
    assert.ok(ir.stateMachines.some((entry) => entry.id === "discountLifecycle__a"), "id 带 a 后缀的状态机保留");
    assert.ok(ir.boundedContexts.some((context) => context.name === "discount__a"), "a 后缀上下文保留");
    assert.ok(!ir.boundedContexts.some((context) => context.name === "shipping__b"), "b 后缀上下文被过滤");
    const filtered = await extractDomainModel(repo, { candidateId: "b" });
    assert.ok(filtered.models.some((model) => model.name === "Shipment__b"), "切到 b 时 b 声明保留");
    assert.ok(!filtered.models.some((model) => model.name === "DiscountRule__a"), "切到 b 时 a 声明被过滤");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("非字面量项报「未静态可读」诊断，不执行模块、不推测、不产半台状态机", async () => {
  const repo = makeSampleRepo();
  try {
    const ir = await extractDomainModel(repo);
    assert.equal(ir.diagnostics.length, 3, "非字面量实参 ×1 + 字面量内非字面量字段 ×1 + 缺必填字段 ×1");
    assert.ok(ir.diagnostics.every((message) => message.startsWith("src/legacy.mjs")), "诊断报文件定位");
    assert.ok(ir.diagnostics.some((message) => message.includes("未静态可读") && message.includes("对象字面量")), "非字面量实参诊断");
    assert.ok(ir.diagnostics.some((message) => message.includes("未静态可读") && message.includes("buildInitial")), "字面量内函数调用诊断报符号");
    assert.ok(ir.diagnostics.some((message) => message.includes("缺必填字段")), "求值失败字段进声明不合法诊断");
    assert.ok(!ir.stateMachines.some((entry) => entry.id === "legacyLifecycle"), "求值不完整的状态机不产半台");
    assert.ok(ir.stateMachines.some((entry) => entry.id === "orderLifecycle"), "同仓合法状态机不受影响");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("九项门禁正例：干净 IR 九项全过", () => {
  const gate = checkModelInvariants(CLEAN_IR);
  assert.equal(gate.checks.length, 9, "九项检查逐项给出");
  assert.equal(gate.ok, true);
  for (const check of gate.checks) assert.equal(check.pass, true, check.id + " 应通过：" + check.problems.join("；"));
});

test("门禁反例 m1/m2：模型集为空、声明不合法、标识重复各判红", () => {
  const empty = checkModelInvariants(irWith({ models: [] }));
  assert.equal(empty.ok, false);
  assert.equal(checkOf(empty, "m1").pass, false);
  assert.ok(checkOf(empty, "m1").problems.some((problem) => problem.includes("模型集为空")));
  const illegal = checkModelInvariants(irWith({
    stateMachines: [{ id: "m", ownerEntity: "Order", stateField: "status", states: [], initialState: "", transitions: [] }],
  }));
  assert.equal(checkOf(illegal, "m1").pass, false);
  assert.ok(checkOf(illegal, "m1").problems.some((problem) => problem.includes("states 必须是非空字符串数组")));
  const duplicated = checkModelInvariants(irWith({
    models: [...CLEAN_IR.models, JSON.parse(JSON.stringify(CLEAN_IR.models[0]))],
  }));
  assert.equal(duplicated.ok, false);
  assert.equal(checkOf(duplicated, "m2").pass, false);
  assert.ok(checkOf(duplicated, "m2").problems.some((problem) => problem.includes("模型标识重复：Order")));
});

test("门禁反例 m3/m4：初始状态不在 states、转移端点越界各判红", () => {
  const badInitial = checkModelInvariants(irWith({
    stateMachines: [{ ...CLEAN_IR.stateMachines[0], initialState: "draftx" }],
  }));
  assert.equal(checkOf(badInitial, "m3").pass, false);
  assert.ok(checkOf(badInitial, "m3").problems.some((problem) => problem.includes("initialState 不在 states")));
  const badEndpoint = checkModelInvariants(irWith({
    stateMachines: [{
      ...CLEAN_IR.stateMachines[0],
      transitions: [{ from: "draft", to: "heaven", event: "place" }],
    }],
  }));
  assert.equal(checkOf(badEndpoint, "m4").pass, false);
  assert.ok(checkOf(badEndpoint, "m4").problems.some((problem) => problem.includes("转移端点越界")));
  assert.equal(checkOf(badEndpoint, "m3").pass, true, "初始状态仍合法，m3 不误报");
});

test("门禁反例 m5：孤立状态判红，隐式终态与显式 terminalStates 放行", () => {
  const isolated = checkModelInvariants(irWith({
    stateMachines: [{
      ...CLEAN_IR.stateMachines[0],
      initialState: "a",
      states: ["a", "b", "c"],
      transitions: [{ from: "a", to: "b", event: "go" }],
    }],
  }));
  assert.equal(checkOf(isolated, "m5").pass, false, "c 无入边无出边且未声明终态 = 孤立状态");
  assert.ok(checkOf(isolated, "m5").problems.some((problem) => problem.includes("孤立状态")));
  assert.equal(checkOf(isolated, "m3").pass, true, "初始 a 仍在 states");
  const declared = checkModelInvariants(irWith({
    stateMachines: [{
      ...CLEAN_IR.stateMachines[0],
      initialState: "a",
      states: ["a", "b", "c"],
      terminalStates: ["c"],
      transitions: [{ from: "a", to: "b", event: "go" }],
    }],
  }));
  assert.equal(checkOf(declared, "m5").pass, true, "显式 terminalStates 覆盖孤立判定");
});

test("门禁反例 m6/m7：悬空关联与聚合根缺失各判红", () => {
  const dangling = checkModelInvariants(irWith({
    relations: [{ from: "Order", to: "Ghost", kind: "ref", label: "x" }],
  }));
  assert.equal(checkOf(dangling, "m6").pass, false);
  assert.ok(checkOf(dangling, "m6").problems.some((problem) => problem.includes("悬空关联") && problem.includes("Ghost")));
  const missingRoot = checkModelInvariants(irWith({
    boundedContexts: [{ name: "fulfillment", kind: "core", aggregateRoots: ["Ghost"], entities: ["Order"], valueObjects: ["Money"] }],
  }));
  assert.equal(checkOf(missingRoot, "m7").pass, false);
  assert.ok(checkOf(missingRoot, "m7").problems.some((problem) => problem.includes("聚合根不在模型清单")));
});

test("门禁反例 m8：from+event 重复且无条件消歧判红，条件齐全放行", () => {
  const ambiguous = checkModelInvariants(irWith({
    stateMachines: [{
      ...CLEAN_IR.stateMachines[0],
      transitions: [
        { from: "draft", to: "placed", event: "advance" },
        { from: "draft", to: "closed", event: "advance" },
      ],
    }],
  }));
  assert.equal(checkOf(ambiguous, "m8").pass, false);
  assert.ok(checkOf(ambiguous, "m8").problems.some((problem) => problem.includes("分支条件消歧")));
  const disambiguated = checkModelInvariants(irWith({
    stateMachines: [{
      ...CLEAN_IR.stateMachines[0],
      transitions: [
        { from: "draft", to: "placed", event: "advance", condition: "amount > 0" },
        { from: "draft", to: "closed", event: "advance", condition: "amount <= 0" },
      ],
    }],
  }));
  assert.equal(checkOf(disambiguated, "m8").pass, true, "重复行各带非空 condition = 可消歧");
});

test("门禁反例 m9：模型方法的未实现标记未挂节点 id 判红；整仓提取后仅 m9 红（purge 标记非字面量）", () => {
  const unattached = checkModelInvariants(irWith({
    models: [{
      ...CLEAN_IR.models[0],
      methods: [{ name: "load", hasMarker: true, nodeId: null }],
    }],
  }));
  assert.equal(checkOf(unattached, "m9").pass, false);
  assert.ok(checkOf(unattached, "m9").problems.some((problem) => problem.includes("未挂节点 id")));
  const detached = checkModelInvariants(irWith({
    models: [{
      ...CLEAN_IR.models[0],
      methods: [{ name: "save", hasMarker: false, nodeId: null }],
    }],
  }));
  assert.equal(checkOf(detached, "m9").pass, true, "无标记方法不触发 m9");
});

test("整仓提取 × 九项门禁：真实样例仅 m9 红（purge 标记未挂字面量节点 id），其余八项绿", async () => {
  const repo = makeSampleRepo();
  try {
    const ir = await extractDomainModel(repo);
    const gate = checkModelInvariants(ir);
    assert.equal(gate.ok, false);
    const failed = gate.checks.filter((check) => !check.pass).map((check) => check.id);
    assert.deepEqual(failed, ["m9"], "其余八项在合法样例上不误报，实际失败：" + JSON.stringify(gate.checks.filter((check) => !check.pass)));
    assert.ok(checkOf(gate, "m9").problems.some((problem) => problem.includes("purge")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/** 八面板渲染输入（领域本体 IR + 面板②–⑧数据，覆盖各面板渲染分支）。 */
const SAMPLE_IR = {
  boundedContexts: [{ name: "fulfillment", kind: "core", aggregateRoots: ["Order"], entities: ["Order", "OrderLine"], valueObjects: ["Money"] }],
  models: [
    { name: "Order", kind: "entity", file: "src/domain.ts", declKind: "interface", fields: [{ name: "status", type: "OrderState", optional: false }], methods: [], candidateId: null },
    { name: "Money", kind: "valueObject", file: "src/domain.ts", declKind: "interface", fields: [{ name: "amount", type: "number", optional: false }], methods: [], candidateId: null },
  ],
  stateMachines: [{
    id: "orderLifecycle",
    ownerEntity: "Order",
    stateField: "status",
    states: ["draft", "placed", "paid"],
    events: ["place", "pay"],
    transitions: [
      { from: "draft", to: "placed", event: "place" },
      { from: "placed", to: "paid", event: "pay" },
    ],
    initialState: "draft",
    candidateId: null,
  }],
  relations: [{ from: "Order", to: "Money", kind: "ref", label: "total" }],
  diagnostics: [],
};

const SAMPLE_PANELS = {
  modules: [{ path: "src/domain.ts", exports: ["CONTEXTS", "ORDER_STATES"], nodes: ["node-a"] }],
  skeletonStats: { files: 3, exports: 6, types: 5, enums: 1, tables: 2, schemas: 0, markersByNode: [{ nodeId: "node-a", count: 2 }] },
  candidates: [
    { candidateId: "a", models: ["Order"], stateMachines: ["orderLifecycle"], signatures: ["classifyTarget__a"], rejectionReason: null, score: null, selected: true },
    { candidateId: "b", models: ["Shipment__b"], stateMachines: ["shipmentLifecycle__b"], signatures: ["classifyTarget__b"], rejectionReason: "状态机少一条核心转移", score: "3.5", selected: false },
  ],
  specTests: [
    { title: "[行为规格][@c:a] 订单支付后状态转 paid", category: "behavior", verdict: "pass" },
    { title: "[结构规格][@c:b] 状态机表含发货转移", category: "structure", verdict: "fail" },
  ],
  symbolMap: [{ symbol: "OrderRepository.load", nodeId: "node-a", file: "src/domain.ts" }],
  risks: [{ kind: "待裁决", text: "候选 a 与 b 的离集语义待用户裁决" }],
  evidence: {
    commits: [{ label: "基线", hash: "0123456789abcdef" }, { label: "候选 a", hash: "fedcba9876543210" }],
    diffCommand: "git diff 0123456..fedcba9",
    gateRecordIds: ["gate-record-0001"],
    adrPaths: ["docs/adr/ADR-0001-lifecycle.md"],
  },
};

test("八面板 HTML：标题齐全、无外部 script src、无外链、含模型名与状态名，同输入两次字节级相同", () => {
  const html = renderDiagramHtml({ modelIr: SAMPLE_IR, panels: SAMPLE_PANELS, title: "W10 领域图", generatedAt: "2026-12-25 10:00" });
  for (const panelTitle of ["① 领域本体", "② 模块与职责", "③ 骨架统计", "④ 候选对比", "⑤ 规格测试清单", "⑥ 节点 ↔ 符号映射", "⑦ 风险与待裁决", "⑧ 证据入口"]) {
    assert.ok(html.includes(panelTitle), "缺面板标题：" + panelTitle);
  }
  assert.ok(!/<script[^>]*\ssrc=/.test(html), "无外部 script src（渲染库与交互全内联）");
  assert.ok(!/https?:\/\//.test(html), "无外部网络引用");
  assert.ok(html.includes("Order"), "含模型名");
  assert.ok(html.includes("placed"), "含状态名");
  assert.ok(html.includes("orderLifecycle"), "含状态机 id");
  assert.ok(html.includes("已选中"), "候选对比含选中标记");
  assert.ok(html.includes("gate-record-0001"), "证据面板含门禁记录 id");
  assert.ok(html.includes("SVG") || html.includes("<svg"), "状态机有图形示意");
  assert.ok(html.includes("<svg"), "状态机 SVG 内联");
  const again = renderDiagramHtml({ modelIr: SAMPLE_IR, panels: SAMPLE_PANELS, title: "W10 领域图", generatedAt: "2026-12-25 10:00" });
  assert.equal(html, again, "同输入两次渲染字节级相同（确定性输出）");
});

test("八面板 HTML：缺省面板显示占位、无 CONTEXTS / 状态机时不判红不编造", () => {
  const bare = renderDiagramHtml({ modelIr: { boundedContexts: [], models: [], stateMachines: [], relations: [], diagnostics: [] } });
  assert.ok(bare.includes("源码未声明 CONTEXTS 常量"));
  assert.ok(bare.includes("源码未声明状态机表"));
  assert.ok(bare.includes("未提供 modules 数据"), "缺省面板占位");
  const noIr = renderDiagramHtml({ panels: {} });
  assert.ok(noIr.includes("未提供 DomainModelIR"));
});

test("writeDiagramHtml：落盘非空、返回绝对路径、两次写入内容字节相同、非法文件名判参数错误", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "w10-diagram-"));
  try {
    const written = await writeDiagramHtml(outDir, "domain-panorama-w10.html", { modelIr: SAMPLE_IR, panels: SAMPLE_PANELS, title: "W10 落盘" });
    assert.ok(isAbsolute(written), "返回绝对路径：" + written);
    assert.ok(written.endsWith(join("domain-panorama-w10.html")));
    const first = readFileSync(written, "utf8");
    assert.ok(statSync(written).size > 0, "写入非空");
    assert.equal(first, renderDiagramHtml({ modelIr: SAMPLE_IR, panels: SAMPLE_PANELS, title: "W10 落盘" }), "落盘内容 = 渲染输出");
    const second = await writeDiagramHtml(outDir, "domain-panorama-w10-2.html", { modelIr: SAMPLE_IR, panels: SAMPLE_PANELS, title: "W10 落盘" });
    assert.equal(readFileSync(second, "utf8"), first, "相同入参两次落盘字节级相同");
    await assert.rejects(() => writeDiagramHtml(outDir, "sub/dir.html", { modelIr: SAMPLE_IR }), /参数错误/, "文件名含路径分隔符判参数错误");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
