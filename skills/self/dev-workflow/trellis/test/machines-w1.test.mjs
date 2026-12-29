import test from "node:test";
import assert from "node:assert/strict";
import {
  loadTransitionTables,
  resolveTarget,
  transition,
  replayTransitions,
  getTransitionTable as smGetTransitionTable,
  TRANSITION_MACHINE_NAMES as smMachineNames,
  TRANSITION_TABLES as smTransitionTables,
  DELIVERY_TRANSITIONS as smDelivery,
  REQUIREMENT_TRANSITIONS as smRequirement,
  DESIGN_TRANSITIONS as smDesign,
  REQUIREMENT_ITEM_TRANSITIONS as smRequirementItem,
  IMPL_RECORD_TRANSITIONS as smImplRecord,
  CASE_TRANSITIONS as smCase,
  ASSERTION_CHANGE_TRANSITIONS as smAssertionChange,
} from "../lib/state-machine.mjs";
import {
  TRANSITION_MACHINE_NAMES,
  TRANSITION_TABLES,
  getTransitionTable,
  DELIVERY_TRANSITIONS,
  REQUIREMENT_TRANSITIONS,
  DESIGN_TRANSITIONS,
  REQUIREMENT_ITEM_TRANSITIONS,
  IMPL_RECORD_TRANSITIONS,
  CASE_TRANSITIONS,
  ASSERTION_CHANGE_TRANSITIONS,
} from "../lib/transition-tables.mjs";
import { hashEnvelope } from "../lib/store.mjs";

/** @typedef {import('../lib/types.d.ts').MachineName} MachineName */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {TransitionRule & { evidenceResult?: "通过" | "判红", requiredRedCategory?: string, forbidRedCategory?: string, requiresDelegatedAuthority?: boolean }} TransitionTableRow */

/** 七台机名（测试侧对齐 lib/transition-tables.mjs TRANSITION_MACHINE_NAMES 的类型）。 */
const MACHINES = /** @type {readonly MachineName[]} */ (TRANSITION_MACHINE_NAMES);

/**
 * 七台表常量按机名索引。
 * @type {Record<MachineName, readonly TransitionTableRow[]>}
 */
const TABLE_BY_MACHINE = {
  "delivery": DELIVERY_TRANSITIONS,
  "requirement": REQUIREMENT_TRANSITIONS,
  "design": DESIGN_TRANSITIONS,
  "requirement-item": REQUIREMENT_ITEM_TRANSITIONS,
  "impl-record": IMPL_RECORD_TRANSITIONS,
  "case": CASE_TRANSITIONS,
  "assertion-change": ASSERTION_CHANGE_TRANSITIONS,
};

/** 表 to 列解析器名值域（types/outline-fill.d.ts TransitionTargetResolver 键） */
const RESOLVER_TARGETS = new Set(["self", "blockedFrom", "revisionLayer", "gapLayer", "archive", "dropFromScope", "revisionFrom", "handoffExit"]);

/**
 * 各机离集标签（state-machine.mjs MACHINE_EXIT_LABELS 的测试侧期望值）。
 * @type {Partial<Record<MachineName, string>>}
 */
const EXIT_LABELS = { "design": "作废（留档）", "impl-record": "留档（经新份）", "case": "不生效（留档）" };

/**
 * 实例映射机（state-machine.mjs INSTANCE_MAP_MACHINES 的测试侧期望值）。
 * @type {ReadonlySet<MachineName>}
 */
const INSTANCE_MAP_MACHINES = new Set(["case", "impl-record"]);

/**
 * @param {readonly TransitionTableRow[]} rows
 * @returns {string[]}
 */
const fromStates = (rows) => [...new Set(rows.map((row) => row.from))];

/**
 * @param {readonly TransitionTableRow[]} rows
 * @returns {string[]}
 */
const literalTargets = (rows) => [...new Set(rows.filter((row) => !RESOLVER_TARGETS.has(row.to)).map((row) => row.to))];

/**
 * 端点全集（targetStateUniverse 同口径：from 值 ∪ 具体 to ∪ 离集标签 ∪ 移出需求清单）。
 * @param {MachineName} machine
 * @returns {Set<string>}
 */
const endpoints = (machine) => {
  const rows = TABLE_BY_MACHINE[machine];
  const set = new Set([...fromStates(rows), ...literalTargets(rows)]);
  const exitLabel = EXIT_LABELS[machine];
  if (rows.some((row) => row.to === "archive") && exitLabel !== undefined) set.add(exitLabel);
  if (rows.some((row) => row.to === "dropFromScope")) set.add("移出需求清单");
  return set;
};

const DRY = { gateRecordId: "dry-run" };

/**
 * resolveTarget 入参行构造（解析器求值只读 to 列，from / event 以占位补齐入参形状）。
 * @param {string} to
 * @returns {{ from: string; event: string; to: string }}
 */
const resolverRule = (to) => ({ from: "（协议核）", event: "（协议核）", to });

test("查询入口 getTransitionTable：七台逐机返回表常量同引用，未知机 fail-fast（退出码 2）", () => {
  for (const machine of MACHINES) {
    assert.equal(getTransitionTable(machine), TABLE_BY_MACHINE[machine]);
  }
  assert.throws(() => getTransitionTable(/** @type {MachineName} */ ("nope")), /未知状态机（退出码 2）：nope/);
});

test("state-machine.mjs 转出口与 transition-tables.mjs 同源：七常量 / 注册表 / 机名清单 / 查询入口逐一同引用", () => {
  assert.equal(smDelivery, DELIVERY_TRANSITIONS);
  assert.equal(smRequirement, REQUIREMENT_TRANSITIONS);
  assert.equal(smDesign, DESIGN_TRANSITIONS);
  assert.equal(smRequirementItem, REQUIREMENT_ITEM_TRANSITIONS);
  assert.equal(smImplRecord, IMPL_RECORD_TRANSITIONS);
  assert.equal(smCase, CASE_TRANSITIONS);
  assert.equal(smAssertionChange, ASSERTION_CHANGE_TRANSITIONS);
  assert.equal(smTransitionTables, TRANSITION_TABLES);
  assert.equal(smMachineNames, TRANSITION_MACHINE_NAMES);
  assert.equal(smGetTransitionTable, getTransitionTable);
});

test("loadTransitionTables 兼容包装内部读表常量：返回注册表同引用，tablesDir 参数不参与读取", async () => {
  assert.equal(await loadTransitionTables("transitions"), smTransitionTables);
  assert.equal(await loadTransitionTables("/tmp/cad-w1-not-a-dir"), smTransitionTables);
});

test("表条数：七台共 255 行（delivery 106 / requirement 26 / design 42 / requirement-item 13 / impl-record 16 / case 29 / assertion-change 23）", () => {
  const counts = TRANSITION_MACHINE_NAMES.map((machine) => TABLE_BY_MACHINE[machine].length);
  assert.deepEqual(counts, [106, 26, 42, 13, 16, 29, 23]);
  assert.equal(counts.reduce((sum, n) => sum + n, 0), 255);
});

test("表常量深度冻结：行、表数组、注册表、机名清单均不可变", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    assert.ok(Object.isFrozen(rows), machine + " 表数组未冻结");
    for (const row of rows) assert.ok(Object.isFrozen(row), machine + " 存在未冻结行");
  }
  assert.ok(Object.isFrozen(TRANSITION_TABLES));
  assert.ok(Object.isFrozen(TRANSITION_MACHINE_NAMES));
});

test("九项之二 owner ∈ 实体名：机名清单七台、注册表键与清单一致，transition() 对表外机名 fail-fast", async () => {
  assert.deepEqual([...TRANSITION_MACHINE_NAMES], ["delivery", "requirement", "design", "requirement-item", "impl-record", "case", "assertion-change"]);
  assert.deepEqual(Object.keys(TRANSITION_TABLES).sort(), [...TRANSITION_MACHINE_NAMES].sort());
  await assert.rejects(() => transition(/** @type {MachineName} */ ("nope"), "任意事件", { currentState: "任意态" }), /未知状态机（退出码 2）/);
});

test("九项之一 关联端点 ∈ 实体名：行端点为非空状态名且离集专属标签不跨机引用", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    for (const row of rows) {
      assert.equal(typeof row.from, "string");
      assert.ok(row.from.length > 0, machine + " 存在空 from 端点");
      assert.equal(typeof row.to, "string");
      assert.ok(row.to.length > 0, machine + " 存在空 to 端点");
    }
    for (const [owner, label] of Object.entries(EXIT_LABELS)) {
      if (owner === machine) continue;
      assert.ok(!rows.some((row) => row.to === label), machine + " 引用了 " + owner + " 的离集专属标签 " + label);
    }
  }
});

test("九项之三 states ⊆ stateField 枚举（表域 = 端点域封闭）：from 与具体 to 均落本机端点全集", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const universe = endpoints(machine);
    for (const from of fromStates(rows)) assert.ok(universe.has(from), machine + " from 端点 " + from + " 越界");
    for (const row of rows) {
      if (!RESOLVER_TARGETS.has(row.to)) {
        assert.ok(universe.has(row.to), machine + " 具体目标 " + row.to + " 不在本机端点全集");
      }
    }
  }
});

test("九项之四 initial ∈ states：非实例映射机必有（初始）行且初始 to 为本机具体端点，impl-record 实例映射机无（初始）行", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const initialRows = rows.filter((row) => row.from === "（初始）");
    if (INSTANCE_MAP_MACHINES.has(machine) && machine === "impl-record") {
      assert.equal(initialRows.length, 0, "impl-record 为实例映射机（登记态起步），无（初始）行");
      continue;
    }
    assert.ok(initialRows.length > 0, machine + " 缺（初始）行");
    const literal = new Set(literalTargets(rows));
    for (const row of initialRows) {
      assert.ok(!RESOLVER_TARGETS.has(row.to), machine + " 初始行 to 为解析器名 " + row.to);
      assert.ok(literal.has(row.to), machine + " 初始 to " + row.to + " 不在本机具体端点");
    }
  }
});

test("九项之五 转移端点 ∈ states ∪ exitSet：每行 to ∈ 解析器名 ∪ 端点全集，archive 行仅在配置离集标签的机", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const universe = endpoints(machine);
    for (const row of rows) {
      assert.ok(RESOLVER_TARGETS.has(row.to) || universe.has(row.to), machine + " 行 to " + row.to + " 既非解析器名也不在本机端点全集");
    }
    const hasArchive = rows.some((row) => row.to === "archive");
    if (EXIT_LABELS[machine] !== undefined) {
      assert.ok(hasArchive, machine + " 配置了离集标签但表内无 archive 行");
      const exitLabel = /** @type {string} */ (EXIT_LABELS[machine]);
      assert.ok(universe.has(exitLabel), machine + " 离集标签不在端点全集");
    } else {
      assert.ok(!hasArchive, machine + " 未配置离集标签却存在 archive 行");
    }
  }
});

test("九项之六 非初始有入边：每个非（初始）from 态有字面入边、初始注入或 revisionFrom 再入通道", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const literalTo = new Set(rows.map((row) => row.to));
    const initialTo = new Set(rows.filter((row) => row.from === "（初始）").map((row) => row.to));
    const hasRevisionFrom = rows.some((row) => row.to === "revisionFrom");
    for (const state of fromStates(rows)) {
      if (state === "（初始）") continue;
      assert.ok(literalTo.has(state) || initialTo.has(state) || hasRevisionFrom, machine + " 状态 " + state + " 无入边");
    }
  }
});

test("九项之七 from×event 唯一：全表无 (from,event,to) 重复行，exact 键重复 = 多目标分支组（无分支依据即拒猜由判定一致性核锁定）", () => {
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const triple = new Set();
    const exact = /** @type {Map<string, TransitionTableRow[]>} */ (new Map());
    for (const row of rows) {
      const tripleKey = row.from + "\u0000" + row.event + "\u0000" + row.to;
      assert.ok(!triple.has(tripleKey), machine + " 存在完全重复行：" + JSON.stringify([row.from, row.event, row.to]));
      triple.add(tripleKey);
      const exactKey = row.from + "\u0000" + row.event;
      const group = exact.get(exactKey);
      if (group !== undefined) group.push(row); else exact.set(exactKey, [row]);
    }
    for (const [key, group] of exact) {
      if (group.length > 1) {
        assert.ok(new Set(group.map((row) => row.to)).size > 1, machine + " exact 重复键 " + JSON.stringify(key) + " 非分支组（同目标冗余行）");
      }
    }
  }
});

test("九项之八 to ∈ states ∪ 解析器名：动态目标逐解析器求值，结果 ∈ 对应机端点全集；求不出 / 无映射 = fail-fast", async () => {
  const designUniverse = endpoints("design");
  assert.equal(await resolveTarget(resolverRule("self"), "检查中", {}, "design"), "检查中");
  assert.equal(await resolveTarget(resolverRule("archive"), "已冻结", {}, "design"), "作废（留档）");
  assert.ok(designUniverse.has(await resolveTarget(resolverRule("revisionLayer"), "检查中", { revisionLayer: "模型" }, "design")));
  assert.ok(designUniverse.has(await resolveTarget(resolverRule("gapLayer"), "检查中", { gapLayer: "用例" }, "design")));
  assert.equal(await resolveTarget(resolverRule("archive"), "已集成", {}, "impl-record"), "留档（经新份）");
  assert.equal(await resolveTarget(resolverRule("archive"), "已放行", {}, "case"), "不生效（留档）");
  await assert.rejects(() => resolveTarget(resolverRule("archive"), "需求梳理中", {}, "requirement"), /设施错误（退出码 2）/);
  assert.equal(await resolveTarget(resolverRule("dropFromScope"), "待裁决", {}, "requirement-item"), "移出需求清单");
  assert.ok(endpoints("requirement-item").has("移出需求清单"));
  assert.ok(endpoints("delivery").has(await resolveTarget(resolverRule("revisionFrom"), "停等", { revisionFrom: "开发" }, "delivery")));
  assert.equal(await resolveTarget(resolverRule("revisionFrom"), "停等", { revisionFrom: "需求" }, "delivery"), "需求");
  await assert.rejects(() => resolveTarget(resolverRule("revisionFrom"), "停等", { revisionFrom: "不存在态" }, "delivery"), /不是该机表行 from 值/);
  assert.equal(await resolveTarget(resolverRule("blockedFrom"), "阻塞待用户", { blockedFromState: "需求" }, "delivery"), "需求");
  assert.equal(await resolveTarget(resolverRule("handoffExit"), "阻塞待用户", { blockedFromState: "需求" }, "delivery"), "需求");
  assert.equal(await resolveTarget(resolverRule("handoffExit"), "阻塞待用户", { blockedFromState: "开发", agentJudgment: "否" }, "delivery"), "执行计划");
  await assert.rejects(() => resolveTarget(resolverRule("handoffExit"), "阻塞待用户", { blockedFromState: "开发" }, "delivery"), /动态目标求不出/);
});

test("九项之九 门禁极性一致性：family 五值域，evidenceResult ⇔ requiresGateRecord，CD-5（要求红类别 ⇒ 判红），托管授权列仅在 delegated 行，红类别列仅在门禁行", () => {
  const families = new Set(["gated", "user", "delegated", "artifact", "interrupt"]);
  let gateRows = 0;
  for (const machine of MACHINES) {
    for (const row of TABLE_BY_MACHINE[machine]) {
      assert.ok(families.has(row.family), machine + " family " + row.family + " 不在五值域");
      const hasEvidence = "evidenceResult" in row;
      assert.equal(hasEvidence, row.requiresGateRecord === true, machine + " 行 " + row.event + " evidenceResult 与 requiresGateRecord 极性不符");
      if (hasEvidence) {
        gateRows += 1;
        assert.ok(row.evidenceResult === "通过" || row.evidenceResult === "判红", machine + " evidenceResult 值域外：" + String(row.evidenceResult));
        if ("requiredRedCategory" in row) {
          assert.equal(row.evidenceResult, "判红", machine + " 行 " + row.event + " 违反 CD-5：要求红类别而证据极性为通过");
        }
      }
      if ("requiredRedCategory" in row || "forbidRedCategory" in row) {
        assert.equal(row.requiresGateRecord, true, machine + " 红类别列出现在非门禁行：" + row.event);
      }
      if ("requiresDelegatedAuthority" in row) {
        assert.equal(row.family, "delegated", machine + " requiresDelegatedAuthority 出现在非 delegated 行：" + row.event);
      }
    }
  }
  assert.equal(gateRows, 74, "门禁行总数与转录期计数不符");
});

test("表 ↔ 状态机判定一致性：全部表行经 transition() dry-run 逐行定位（self/archive 目标按解析器口径求值），exact 分支组无分支依据 = 事件歧义不猜", async () => {
  let driven = 0;
  let branch = 0;
  let resolverSkipped = 0;
  for (const machine of MACHINES) {
    const groups = new Map();
    for (const row of TABLE_BY_MACHINE[machine]) {
      const key = row.from + "\u0000" + row.event;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      const payload = { currentState: group[0].from, ...DRY };
      if (group.length > 1) {
        await assert.rejects(() => transition(machine, group[0].event, payload), /事件歧义/, machine + " 分支组缺分支依据未被拒猜：" + group[0].event);
        branch += group.length;
        continue;
      }
      const row = group[0];
      if (["blockedFrom", "handoffExit", "revisionFrom", "revisionLayer", "gapLayer", "dropFromScope"].includes(row.to)) {
        resolverSkipped += 1;
        continue;
      }
      const moved = await transition(machine, row.event, payload);
      assert.equal(moved.from, row.from, machine + " 事件 " + row.event + " 定位 from 不符");
      const expectedTo = row.to === "self" ? row.from : row.to === "archive" ? EXIT_LABELS[machine] : row.to;
      assert.equal(moved.to, expectedTo, machine + " 事件 " + row.event + " 目标求值不符");
      driven += 1;
    }
  }
  assert.equal(driven + branch + resolverSkipped, 255, "逐行驱动覆盖数与表总行数不符");
  assert.ok(driven > 200, "字面行驱动覆盖不足：driven=" + String(driven));
});

test("重放行为：端点全集与表行 to 原值逐值可重放并回放出同值；表外端点 / 表外来源态 / 未知机 = 设施错误拒读", async () => {
  /**
   * @param {MachineName} machine
   * @param {string} from
   * @param {string} to
   * @param {number} seq
   */
  const replayLine = (machine, from, to, seq) => hashEnvelope({ seq, machine, event: "重放协议核", from, to, at: "2026-01-01T00:00:00.000Z" });
  for (const machine of MACHINES) {
    const rows = TABLE_BY_MACHINE[machine];
    const start = rows.some((row) => row.from === "（初始）") ? "（初始）" : /** @type {string} */ (fromStates(rows).find((state) => state !== "（初始）"));
    const acceptSet = new Set([...endpoints(machine), ...rows.map((row) => row.to)]);
    for (const to of acceptSet) {
      const state = await replayTransitions([JSON.stringify(replayLine(machine, start, to, 1))]);
      if (!INSTANCE_MAP_MACHINES.has(machine)) {
        assert.equal(state[machine], to, machine + " 重放端点 " + to + " 未回放出同值");
      }
    }
    await assert.rejects(() => replayTransitions([JSON.stringify(replayLine(machine, start, "端点域外状态", 1))]), /设施错误（退出码 2）/);
    await assert.rejects(() => replayTransitions([JSON.stringify(replayLine(machine, "域外来来源态", start === "（初始）" ? rows[0].to : start, 1))]), /设施错误（退出码 2）/);
  }
  await assert.rejects(() => replayTransitions([JSON.stringify(replayLine(/** @type {MachineName} */ ("nope"), "（初始）", "需求", 1))]), /未知状态机/);
});
