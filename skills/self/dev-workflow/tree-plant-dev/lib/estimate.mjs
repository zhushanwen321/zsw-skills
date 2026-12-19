// 设计期总耗时预估（G13/C11）：测试壳写完即重算——串行上界（全部预计墙钟之和）+ 层序静态预排。
// 预排按登记的 关联层 分阶段：trunk/E2E 行先行（与 G12 登记顺序、门禁阶段同构），枝按登记首现序；
// 阶段内按并发度与资源键、前置、独占记号模拟取最慢链（makespan），启动语义对齐 6.x runConcurrent
// 与层序执行器（首适扫描、独占运行期不启他案、同键互斥），planOrder 的前置拓扑序由「前置全部完成
// 才可启动」条件承载。纯静态计算：只读登记的 预算wall，不起进程、不计时——所以预排结果是确定值。
// 与 suiteWallBudgetMs 比较返回是否超支与明细。结构问题（缺预算登记、关联层不可归组、前置悬空/
// 跨阶段/成环、并发度或预算配置非法）→ verdict "undetermined"：无法出具可信预估，建议门禁红出声——
// 缺数按 0 计会让预估失真（宁红不静默）。耗时只登记在 case 上，不读 layers.mjs 节点层级（节点无耗时字段）。
// 并发度缺省 1（6.x 口径：caseConcurrency 不写 = 固定 1）；运行配置为 "auto" 时由调用方决定传入值，
// 本模块只认整数（auto 的静态预排无确定并发度，传 1 = 保守上界）。

const PREREQ_SPLIT = /[,，;；\s]+/;
const EMPTY_CELL = ["", "-", "—"];

const numOr = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const isPosInt = (v) => typeof v === "number" && Number.isInteger(v) && v > 0;

/** 前置解析：字符串按 6.x 并发约束列同源分隔符切开，记号「独占」= 运行期无其他 case 的强约束，
 *  其余记号是前置 case 编号；数组形态防御性支持（schema 正门只放字符串）。非法形态返回 null。 */
export function parsePrereqs(value) {
  let tokens;
  if (value === undefined || value === null) tokens = [];
  else if (typeof value === "string") tokens = EMPTY_CELL.includes(value.trim()) ? [] : value.split(PREREQ_SPLIT);
  else if (Array.isArray(value)) tokens = value;
  else return null;
  const list = tokens.map((t) => String(t).trim()).filter(Boolean);
  return { after: list.filter((t) => t !== "独占"), exclusive: list.includes("独占") };
}

/** 资源键读取：字符串或字符串数组，空白修剪（与 flow-tier 资源键计数同源口径）；非法返回 null */
function resourcesOf(c) {
  const r = c?.["资源"];
  if (r === undefined) return [];
  const list = typeof r === "string" ? (EMPTY_CELL.includes(r.trim()) ? [] : r.split(PREREQ_SPLIT)) : Array.isArray(r) ? r : null;
  if (list === null) return null;
  return list.map((k) => String(k).trim()).filter(Boolean);
}

/** 阶段键：trunk/E2E 归一为 trunk（与 G12 登记顺序核对同一归类口径，比较不区分大小写）；
 *  其余关联层按登记值原样作为阶段名；缺或非字符串返回 null（无法归组）。 */
function stageKeyOf(c) {
  const rel = c?.["关联层"];
  if (typeof rel !== "string" || rel.trim() === "") return null;
  const t = rel.trim().toLowerCase();
  return t === "trunk" || t === "e2e" ? "trunk" : rel.trim();
}

const undetermined = (problems, budgetConfigured) => {
  const result = {
    verdict: "undetermined",
    problems,
    notes: [],
    serialUpperBoundMs: null,
    totalPlannedMs: null,
    stages: [],
    budget: { configured: budgetConfigured, budgetMs: null, overBudget: null, overByMs: null },
    serial: null,
    summary: null,
  };
  result.summary = estimateSummaryLine(result);
  return result;
};

/** 阶段内静态预排：首适扫描 + 事件推进。完成先于同刻启动（零耗时 case 不死循环）；
 *  独占 case 在跑数为 0 才启动、运行期其他 case 不启动（runConcurrent 同语义）；
 *  前置完成时刻 ≤ 当前时刻才可启动。输入已过结构核对（无悬空/成环），返回 { makespanMs, timeline }。 */
function simulateStage(items, concurrency) {
  const finishAt = new Map();
  const timeline = [];
  const running = [];
  const activeKeys = new Set();
  let t = 0;
  for (;;) {
    for (let i = running.length - 1; i >= 0; i--) {
      if (running[i].endMs <= t) {
        for (const k of running[i].keys) activeKeys.delete(k);
        running.splice(i, 1);
      }
    }
    const exclusiveRunning = () => running.some((r) => r.exclusive);
    let startedAny = true;
    while (startedAny) {
      startedAny = false;
      for (const item of items) {
        if (finishAt.has(item.id)) continue;
        const depsOk = item.after.every((d) => (finishAt.get(d) ?? Infinity) <= t);
        // 独占占跑标志每次启动后重算：独占案先起时，同一轮扫描里它后面的普通案不得同跑（runConcurrent 语义）
        const slotOk = item.exclusive ? running.length === 0 : !exclusiveRunning() && running.length < concurrency;
        const keysOk = item.resources.every((k) => !activeKeys.has(k));
        if (depsOk && slotOk && keysOk) {
          const endMs = t + item.wall;
          finishAt.set(item.id, endMs);
          timeline.push({ id: item.id, startMs: t, endMs });
          running.push({ id: item.id, endMs, keys: item.resources, exclusive: item.exclusive });
          for (const k of item.resources) activeKeys.add(k);
          startedAny = true;
        }
      }
    }
    if (running.length === 0) break;
    t = Math.min(...running.map((r) => r.endMs));
  }
  return { makespanMs: t, timeline };
}

/** 总耗时预估主入口。spec = loadSpec 的返回值（用 cases）；concurrency = 生效并发度（整数 ≥1，
 *  缺省 1 = 串行）；suiteWallBudgetMs = 整套墙钟预算（可缺省 = 不启用超支裁决）。
 *  verdict："over"（预排超预算）/ "within"（预排与串行上界都不超）/ "no-budget"（预算未配置，
 *  超支裁决不启用）/ "undetermined"（结构问题，无法出具可信预估——problems 给全原因）。 */
export function estimateSuite(spec, { concurrency = 1, suiteWallBudgetMs } = {}) {
  if (!Array.isArray(spec?.cases) || spec.cases.length === 0) {
    return undetermined(["estimateSuite 收到缺 cases 数组的输入——传入 loadSpec 的返回值"], suiteWallBudgetMs !== undefined && suiteWallBudgetMs !== null);
  }
  const problems = [];
  if (!isPosInt(concurrency)) {
    problems.push(`并发度须为 ≥1 的整数，收到 ${JSON.stringify(concurrency)}——不写 = 固定 1（串行，6.x 口径）`);
  }
  if (suiteWallBudgetMs !== undefined && suiteWallBudgetMs !== null && !isPosInt(suiteWallBudgetMs)) {
    problems.push(`suiteWallBudgetMs 配置非法（${JSON.stringify(suiteWallBudgetMs)}）——须为正整数（api.md 运行配置）`);
  }
  const budgetConfigured = suiteWallBudgetMs !== undefined && suiteWallBudgetMs !== null;

  // 逐条登记解析与登记缺数收集
  const items = [];
  const byId = new Map();
  const idSeen = new Set();
  for (const c of spec.cases) {
    const id = c !== null && typeof c === "object" ? c.id : undefined;
    if (typeof id !== "string" || id.trim() === "") {
      problems.push(`case 缺非空字符串 id，无法纳入预估（行：${JSON.stringify(c)?.slice(0, 120)}）`);
      continue;
    }
    if (idSeen.has(id)) {
      problems.push(`case id 重复：${id}——预估按 id 定位，重复登记无法归位`);
      continue;
    }
    idSeen.add(id);
    const stage = stageKeyOf(c);
    if (stage === null) problems.push(`case ${id} 缺可归组的 关联层（非空字符串）——按层分阶段预估无法归位`);
    const wall = numOr(c["预算wall"]);
    if (wall === null) problems.push(`case ${id} 未登记有效 预算wall——G13 要求测试壳登记预期耗时，缺数不计入会让预估失真`);
    const pre = parsePrereqs(c["前置"]);
    if (pre === null) problems.push(`case ${id} 的 前置 形态非法（${JSON.stringify(c["前置"])}）——须为字符串（分隔符 [,，;；空白]，记号「独占」表独占运行）`);
    const res = resourcesOf(c);
    if (res === null) problems.push(`case ${id} 的 资源 形态非法——须为字符串或字符串数组`);
    const item = { id, stage, wall, after: pre === null ? [] : pre.after, exclusive: pre !== null && pre.exclusive, resources: res === null ? [] : res };
    items.push(item);
    byId.set(id, item);
  }

  // 前置核对：悬空引用、跨阶段（6.x：前置不在同一个关联列报错——跨阶段前置可能从未执行过）
  for (const item of items) {
    for (const dep of item.after) {
      const target = byId.get(dep);
      if (!target) problems.push(`case ${item.id} 的 前置 引用不存在的编号：${dep}——改成登记过的 case id`);
      else if (item.stage !== null && target.stage !== item.stage) {
        problems.push(`case ${item.id} 的 前置 ${dep} 不在同一阶段（${item.id} 关联 ${item.stage}，${dep} 关联 ${target.stage}）——阶段只排自己关联层的 case，跨阶段前置无法在本阶段预排`);
      }
    }
  }
  // 成环检测（after 图 DFS 三色标记；悬空/跨阶段已另行报红，环只可能出现在可解析的边内）
  const color = new Map();
  const cycleAt = [];
  const visit = (item, path) => {
    if (cycleAt.length > 0) return;
    color.set(item.id, 1);
    path.push(item.id);
    for (const dep of item.after) {
      const target = byId.get(dep);
      if (!target || target.stage !== item.stage) continue;
      if (color.get(dep) === 1) cycleAt.push([...path.slice(path.indexOf(dep)), dep].join(" → "));
      else if (!color.has(dep)) visit(target, path);
    }
    path.pop();
    color.set(item.id, 2);
  };
  for (const item of items) if (!color.has(item.id)) visit(item, []);
  if (cycleAt.length > 0) problems.push(`前置存在循环：${cycleAt[0]}——去掉环上的一条前置`);

  if (problems.length > 0) return undetermined(problems, budgetConfigured);

  // 分阶段：trunk 先行，其余按登记首现序（与 G12 层序同构）
  const stageNames = [...new Set(items.map((i) => i.stage))];
  stageNames.sort((a, b) => (a === "trunk" ? -1 : b === "trunk" ? 1 : stageNames.indexOf(a) - stageNames.indexOf(b)));
  const stages = stageNames.map((stage) => {
    const list = items.filter((i) => i.stage === stage);
    const { makespanMs, timeline } = simulateStage(list, concurrency);
    return { stage, caseIds: list.map((i) => i.id), caseCount: list.length, makespanMs, timeline };
  });
  const totalPlannedMs = stages.reduce((s, st) => s + st.makespanMs, 0);
  const serialUpperBoundMs = items.reduce((s, i) => s + i.wall, 0);
  const notes = [];
  let budget = null;
  let serial = null;
  let verdict;
  if (!budgetConfigured) {
    verdict = "no-budget";
    budget = { configured: false, budgetMs: null, overBudget: null, overByMs: null };
    notes.push("suiteWallBudgetMs 未配置——整套预算超支裁决不启用，报告须注明（G13 的规则限制以配置为准）");
  } else {
    budget = {
      configured: true,
      budgetMs: suiteWallBudgetMs,
      overBudget: totalPlannedMs > suiteWallBudgetMs,
      overByMs: totalPlannedMs > suiteWallBudgetMs ? totalPlannedMs - suiteWallBudgetMs : 0,
    };
    serial = { boundMs: serialUpperBoundMs, overBudget: serialUpperBoundMs > suiteWallBudgetMs };
    if (serial.overBudget && !budget.overBudget) {
      notes.push(
        `串行上界 ${serialUpperBoundMs}ms 超预算但预排 ${totalPlannedMs}ms 未超——预排达标以层内并发达成为前提（并发度 ${concurrency}），预算核对应以预排为准并注明该前提`,
      );
    }
    verdict = budget.overBudget ? "over" : "within";
  }
  const summary = estimateSummaryLine({ verdict, totalPlannedMs, serialUpperBoundMs, stages, budget });
  return { verdict, problems, notes, serialUpperBoundMs, totalPlannedMs, stages, budget, serial, summary };
}

/** 一行汇总（绿/红/未配置/不可判定四形态），供门禁结论行直接打印——数字全部来自预估结果，不编数 */
export function estimateSummaryLine({ verdict, totalPlannedMs, serialUpperBoundMs, stages, budget }) {
  const stageCount = Array.isArray(stages) ? stages.length : 0;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? `${v}ms` : "?");
  if (verdict === "undetermined") return "总耗时预估不可判定（结构问题，见明细）——G13 预估以可判定为前提";
  const head = `总耗时预估：预排 ${num(totalPlannedMs)}（${stageCount} 阶段）/ 串行上界 ${num(serialUpperBoundMs)}`;
  if (verdict === "no-budget") return `${head} / suiteWallBudgetMs 未配置——超支裁决不启用`;
  if (verdict === "over") {
    return `${head} / 预算 ${num(budget?.budgetMs)}——超支 ${num(budget?.overByMs)}（G13 设计期报红）`;
  }
  return `${head} / 预算 ${num(budget?.budgetMs)}——预算内（G13）`;
}
