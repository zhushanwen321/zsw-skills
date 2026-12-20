// finish 报告数据层（7.0 finish「程序生成完成证明」）：把既有判定输出收拢为一份自包含、可 JSON
// 落盘的报告数据结构。输入全部是既有模块的产出（复用不重判）：timing 行（executor 的 caseMs）、
// cases 登记、lib/time-limit.mjs judgeTimeLimitReport 的上限判定、lib/slow-tests.mjs reviewExemptions 的
// 攻击队列结果、lib/estimate.mjs estimateSuite 的预估结果、E9 未核实风险清单与事实核查记录（env-inventory /
// assumptions）与 limitations。
// 本模块不重跑任何判定、不起进程：只做聚合、输入结构校验（形态不符红出声——核对没做不能假绿）、
// 「预估 vs 实测」对比与累计计数。
// ok 判据（放行口径）：上限判定全绿（单条三关 + 整套关，由 judgeTimeLimitReport 裁决）、
// 慢测试攻击队列清空且无失效豁免（G6/C4：完成证明要求攻击全部完成，失效豁免须重新攻击）、
// 总耗时预估可判定（undetermined 同红出声）、输入结构无红；实测超登记上限在 timeLimit 判定里
// 已红，这里不重复裁决。预估 over 不在 finish 红——设计期预排超支属 root 门禁（C11）口径，
// 实测放行以单条三关与整套关为准，对比数字原样带出供设计修订参考。
// 累计计数落点（上部分遗留问题）：上限核对次数 = 本轮 perCase 判定数 + 整套关启用数（启用才算
// 一次核对，未配置注明不启用不算）；豁免失效次数 = 本轮 invalidExemptions 条数。prior 由调用方
// 传入（跨阶段累计的持久化属门禁接线），本模块只负责累计语义与前后对比的数字来源。

import { rowCpuMs, rowWallMs } from "./time-limit.mjs";

const numOr = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

const describe = (v) => {
  if (v === undefined) return "undefined";
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

/** prior 计数解析：未传入 = 从 0 起算（首次累计，不红）；显式传入的非法值返回 null（红出声——累计账目损坏不能静默清零） */
const priorCountOf = (v) => {
  if (v === undefined) return 0;
  return Number.isInteger(v) && v >= 0 ? v : null;
};

/** 组装 finish 报告数据结构。入参（单对象）：
 *  - cases：tests.mjs 登记数组；rows：timing 行数组（caseMs，wallMs|ms + cpuMs 双口径）；
 *  - timeLimitReport：judgeTimeLimitReport 返回 { ok, perCase, suite, problems, notes }；
 *  - attack：reviewExemptions 返回 { queue, validExemptions, invalidExemptions, problems, notices }；
 *  - estimate：estimateSuite 返回（verdict/problems/notes/totalPlannedMs/…）；
 *  - unverifiedRisks：E9 未核实风险清单（原样带出）；limitations：限制清单（原样带出）；
 *  - evidence：E9 事实核查记录（已核对后的行）{ envInventory: 行数组|null, assumptions: { 推断, 虚构, rows } }；
 *  - counters：prior 累计 { timeLimitChecks, exemptionInvalidations }（缺省 0）。
 *  返回 { ok, cases, timeLimit, attack, estimate, estimateVsMeasured, unverifiedRisks, evidence,
 *  limitations, counters, problems, notes }，全部字段可 JSON 序列化（落盘即报告，不含时间戳等非确定值——
 *  加盖时间的职责在门禁接线层）。 */
export function buildFinishReport({
  cases,
  rows,
  timeLimitReport,
  attack,
  estimate,
  unverifiedRisks,
  evidence,
  limitations,
  counters,
  gateProblems,
} = {}) {
  const problems = [];
  const notes = [];

  // ---- 输入结构校验（红出声，不静默当空） ----
  const casesOk = Array.isArray(cases);
  const rowsOk = Array.isArray(rows);
  if (!casesOk) problems.push(`buildFinishReport 的 cases 须为数组，收到 ${describe(cases)}`);
  if (!rowsOk) problems.push(`buildFinishReport 的 rows 须为数组（timing 行），收到 ${describe(rows)}`);

  const arr = (v) => (Array.isArray(v) ? v : []);
  const brOk = timeLimitReport !== null && typeof timeLimitReport === "object" && !Array.isArray(timeLimitReport);
  if (!brOk) problems.push(`上限判定结果形态不符（${describe(timeLimitReport)}）——传入 judgeTimeLimitReport 的返回值`);
  const atkOk = attack !== null && typeof attack === "object" && !Array.isArray(attack);
  if (!atkOk) problems.push(`攻击队列结果形态不符（${describe(attack)}）——传入 reviewExemptions 的返回值`);
  const estOk = estimate !== null && typeof estimate === "object" && !Array.isArray(estimate);
  if (!estOk) problems.push(`预估结果形态不符（${describe(estimate)}）——传入 estimateSuite 的返回值`);

  const br = brOk ? timeLimitReport : { ok: false, perCase: [], suite: { enabled: false, ok: false, problems: [] }, problems: [], notes: [] };
  const atk = atkOk
    ? attack
    : { queue: [], validExemptions: [], invalidExemptions: [], problems: [], notices: [] };
  const est = estOk ? estimate : { verdict: "undetermined", problems: ["预估结果缺失"], notes: [], totalPlannedMs: null, summary: null };

  const casesArr = casesOk ? cases : [];
  const rowsArr = rowsOk ? rows : [];
  const rowsById = new Map(
    rowsArr
      .filter((r) => r !== null && typeof r === "object" && typeof r.id === "string")
      .map((r) => [r.id, r]),
  );
  const casesById = new Map(
    casesArr
      .filter((c) => c !== null && typeof c === "object" && typeof c.id === "string")
      .map((c) => [c.id, c]),
  );

  // ---- case 逐条结果：上限判定为骨架，补双口径实测与登记预计 ----
  const srcPerCase = arr(br.perCase);
  if (brOk && !Array.isArray(timeLimitReport.perCase)) {
    problems.push("上限判定结果缺 perCase 数组——case 逐条结果无法出具，报告按红处理");
  }
  const reportCases = srcPerCase.map((v) => {
    const id = v !== null && typeof v === "object" && typeof v.id === "string" ? v.id : "(id 缺失)";
    const row = rowsById.get(id);
    const c = casesById.get(id);
    if (!c) problems.push(`上限判定含登记外 case：${id}——判定与登记的 id 口径不一致，核对没做全`);
    return {
      id,
      ok: v !== null && typeof v === "object" && v.ok === true,
      gates: v !== null && typeof v === "object" && Array.isArray(v.gates) ? v.gates : [],
      reasons: v !== null && typeof v === "object" && Array.isArray(v.reasons) ? v.reasons : [],
      wallMs: row !== undefined ? rowWallMs(row) : null,
      cpuMs: row !== undefined ? rowCpuMs(row) : "unknown",
      上限wall: c !== undefined ? numOr(c["上限wall"]) : null,
    };
  });
  if (brOk && srcPerCase.length > 0 && srcPerCase.length !== casesArr.length) {
    notes.push(`上限判定逐条数（${srcPerCase.length}）与登记 case 数（${casesArr.length}）不一致——以上限判定逐条为准带出，差异见 problems`);
  }

  problems.push(...arr(br.problems)); // 上限红线传导：单条三关与整套关的红行进顶层 problems

  // ---- 慢测试攻击状态与红线 ----
  const statusById = {};
  for (const q of arr(atk.queue)) {
    const id = q !== null && typeof q === "object" ? q.id : undefined;
    if (typeof id !== "string") {
      problems.push(`攻击队列条目缺 id：${describe(q)}——状态无法归位到 case`);
      continue;
    }
    statusById[id] = {
      state:
        q.kind === "指纹不符"
          ? "豁免失效须重新攻击"
          : q.kind === "缺攻击记录"
            ? "缺攻击记录须补登记"
            : q.kind === "证据链接无效"
              ? "证据链接无效须补攻击记录（链接须指向 reviews/ 内在场常规文件、伴生清单 slow-attack.json 条目在场且判定支持、指纹一致、md 判定行与清单同值，F8）"
              : "未审查须攻击",
      reasons: Array.isArray(q.reasons) ? q.reasons : [],
      detail: typeof q.detail === "string" ? q.detail : "",
    };
  }
  for (const v of arr(atk.validExemptions)) {
    const id = v !== null && typeof v === "object" ? v.id : undefined;
    if (typeof id !== "string") {
      problems.push(`有效豁免条目缺 id：${describe(v)}——状态无法归位到 case`);
      continue;
    }
    if (statusById[id] !== undefined) continue;
    statusById[id] = {
      state: "有效豁免",
      reasons: [],
      detail: typeof v.evidenceLink === "string" ? `证据链接：${v.evidenceLink}` : "",
    };
  }
  const queueIds = arr(atk.queue).map((q) => (q !== null && typeof q === "object" ? q.id : "(id 缺失)"));
  const invalidIds = arr(atk.invalidExemptions).map((q) => (q !== null && typeof q === "object" ? q.id : "(id 缺失)"));
  if (arr(atk.queue).length > 0) {
    problems.push(`慢测试攻击队列未清空（${arr(atk.queue).length} 条：${queueIds.join("、")}）——完成证明要求慢测试攻击全部完成（G6/C4）`);
  }
  if (arr(atk.invalidExemptions).length > 0) {
    problems.push(`豁免失效未重新攻击（${arr(atk.invalidExemptions).length} 条：${invalidIds.join("、")}）——上限或依据变更后旧豁免失效（C4）`);
  }
  problems.push(...arr(atk.problems));

  // ---- 预估 vs 实测（登记上限wall 为每条预计；estimate.totalPlannedMs 为静态预排） ----
  const perCaseCompare = [];
  let totalPlannedSum = 0;
  let totalMeasuredSum = 0;
  let plannedMissing = 0;
  let measuredMissing = 0;
  for (const c of casesArr) {
    if (c === null || typeof c !== "object" || typeof c.id !== "string") continue;
    const planned = numOr(c["上限wall"]);
    const row = rowsById.get(c.id);
    const measured = row !== undefined ? rowWallMs(row) : null;
    if (planned === null) plannedMissing += 1;
    if (measured === null) measuredMissing += 1;
    totalPlannedSum += planned ?? 0;
    totalMeasuredSum += measured ?? 0;
    perCaseCompare.push({
      id: c.id,
      plannedWallMs: planned,
      measuredWallMs: measured,
      deltaMs: planned !== null && measured !== null ? measured - planned : null,
    });
  }
  if (plannedMissing > 0) {
    notes.push(`${plannedMissing} 条 case 未登记有效 上限wall——预估 vs 实测对比缺该条预计值，合计不含缺数条目（缺数不冒充 0）`);
  }
  if (measuredMissing > 0) {
    notes.push(`${measuredMissing} 条 case 无有效实测墙钟——预估 vs 实测对比缺该条实测值，合计不含缺数条目（缺数不冒充 0）`);
  }
  const estimateVsMeasured = {
    plannedTotalMs: totalPlannedSum,
    measuredTotalMs: totalMeasuredSum,
    deltaMs: plannedMissing === 0 && measuredMissing === 0 && casesArr.length > 0 ? totalMeasuredSum - totalPlannedSum : null,
    plannedScheduledMs: estOk && typeof estimate.totalPlannedMs === "number" ? estimate.totalPlannedMs : null,
    perCase: perCaseCompare,
  };
  if (estimateVsMeasured.deltaMs !== null) {
    notes.push(
      `预估 vs 实测：登记上限合计 ${totalPlannedSum}ms / 实测合计 ${totalMeasuredSum}ms（差 ${estimateVsMeasured.deltaMs >= 0 ? "+" : ""}${estimateVsMeasured.deltaMs}ms）；静态预排 ${estimateVsMeasured.plannedScheduledMs ?? "?"}ms`,
    );
  }

  // ---- 预估红线与口径 ----
  if (est.verdict === "undetermined") {
    problems.push(`总耗时预估不可判定（${arr(est.problems).join("；")}）——放行口径：undetermined 同红出声，不出预排数字`);
  }
  // 顶层 notes = 全部口径行的一站式打印行（est/br 的 notes 与 atk 的 notices 原样汇入）；
  // 各 section 对象同时原样保留自己的字段——聚合为打印，section 为数据完整性
  // 门禁层红项透传（blocked 终态）：上限/攻击/预估之外的红（范围、清洁度、终态前复查、攻击记录等）
  // 由调用方传入——不透传时 report.ok 与门禁终态脱节，blocked 的完成证明摘要会误写「通过」
  const gateArr = gateProblems === undefined ? [] : Array.isArray(gateProblems) ? gateProblems : null;
  if (gateArr === null) problems.push(`buildFinishReport 的 gateProblems 须为数组或省略，收到 ${describe(gateProblems)}`);
  else problems.push(...gateArr.map((g) => `门禁层：${typeof g === "string" ? g : describe(g)}`));
  notes.push(...arr(est.notes));
  notes.push(...arr(br.notes));
  noticesInto(notes, arr(atk.notices));

  // ---- 未核实风险与 limitations 原样带出 ----
  let risksOut;
  if (unverifiedRisks === undefined || unverifiedRisks === null) risksOut = [];
  else if (!Array.isArray(unverifiedRisks)) {
    problems.push(`未核实风险清单须为数组（E9 原样带出），收到 ${describe(unverifiedRisks)}`);
    risksOut = [];
  } else risksOut = unverifiedRisks;
  let limitsOut;
  if (limitations === undefined || limitations === null) limitsOut = [];
  else if (!Array.isArray(limitations)) {
    problems.push(`limitations 须为数组（原样带出），收到 ${describe(limitations)}`);
    limitsOut = [];
  } else limitsOut = limitations;

  // ---- E9 事实核查记录（带出完成证明视图：视图只读 report.evidence，不直读 run/evidence/ 文件） ----
  const emptyEvidence = { envInventory: null, assumptions: { 推断: 0, 虚构: 0, rows: [] } };
  let evidenceOut;
  if (evidence === undefined || evidence === null) evidenceOut = emptyEvidence;
  else if (typeof evidence !== "object" || Array.isArray(evidence)) {
    problems.push(`事实核查记录 evidence 须为对象 { envInventory, assumptions }（E9 带出），收到 ${describe(evidence)}`);
    evidenceOut = emptyEvidence;
  } else {
    const env = evidence.envInventory;
    if (env !== undefined && env !== null && !Array.isArray(env)) {
      problems.push(`evidence.envInventory 须为行数组或 null（环境盘点两行 {项, 内容, 依据}），收到 ${describe(env)}`);
    }
    const envOut = Array.isArray(env) ? env : null;
    const asm = evidence.assumptions;
    let asmOut = { 推断: 0, 虚构: 0, rows: [] };
    if (asm !== undefined && asm !== null) {
      if (asm === null || typeof asm !== "object" || Array.isArray(asm)) {
        problems.push(`evidence.assumptions 须为 { 推断, 虚构, rows }（论据两类计数与行），收到 ${describe(asm)}`);
      } else {
        const rowsOk = Array.isArray(asm.rows);
        if (!rowsOk) problems.push(`evidence.assumptions.rows 须为数组（论据登记行），收到 ${describe(asm.rows)}`);
        const countOf = (key) => {
          const v = asm[key];
          if (Number.isInteger(v) && v >= 0) return v;
          problems.push(`evidence.assumptions.${key} 须为 ≥0 整数（论据计数），收到 ${describe(v)}`);
          return 0;
        };
        asmOut = { 推断: countOf("推断"), 虚构: countOf("虚构"), rows: rowsOk ? asm.rows : [] };
      }
    }
    evidenceOut = { envInventory: envOut, assumptions: asmOut };
  }

  // ---- 累计计数（acceptance 脚注的落点：上限核对次数、豁免失效次数） ----
  const priorLimitChecks = counters !== null && typeof counters === "object" && !Array.isArray(counters) ? priorCountOf(counters.timeLimitChecks) : null;
  const priorInvalidations = counters !== null && typeof counters === "object" && !Array.isArray(counters) ? priorCountOf(counters.exemptionInvalidations) : null;
  if (counters !== undefined && counters !== null && (typeof counters !== "object" || Array.isArray(counters))) {
    problems.push(`累计计数 counters 须为对象 { timeLimitChecks, exemptionInvalidations }，收到 ${describe(counters)}`);
  } else {
    if (counters !== undefined && counters !== null && priorLimitChecks === null) {
      problems.push(`累计计数 counters.timeLimitChecks 形态非法（${describe(counters.timeLimitChecks)}）——须为 ≥0 整数（累计账目损坏不能静默清零）`);
    }
    if (counters !== undefined && counters !== null && priorInvalidations === null) {
      problems.push(`累计计数 counters.exemptionInvalidations 形态非法（${describe(counters.exemptionInvalidations)}）——须为 ≥0 整数（累计账目损坏不能静默清零）`);
    }
  }
  const suiteEnabled = brOk && timeLimitReport.suite !== null && typeof timeLimitReport.suite === "object" && timeLimitReport.suite.enabled === true;
  const timeLimitChecksDelta = srcPerCase.length + (suiteEnabled ? 1 : 0);
  const invalidationsDelta = arr(atk.invalidExemptions).length;
  const countersOut = {
    timeLimitChecks: { prior: priorLimitChecks ?? 0, delta: timeLimitChecksDelta, total: (priorLimitChecks ?? 0) + timeLimitChecksDelta },
    exemptionInvalidations: { prior: priorInvalidations ?? 0, delta: invalidationsDelta, total: (priorInvalidations ?? 0) + invalidationsDelta },
  };

  return {
    ok: problems.length === 0,
    blockedReason: problems.length > 0
      ? `${problems[0].slice(0, 80)}${problems.length > 1 ? ` 等 ${problems.length} 项红` : ""}`
      : undefined,
    cases: reportCases,
    timeLimit: br,
    attack: { queue: arr(atk.queue), validExemptions: arr(atk.validExemptions), invalidExemptions: arr(atk.invalidExemptions), problems: arr(atk.problems), notices: arr(atk.notices), statusById },
    estimate: est,
    estimateVsMeasured,
    unverifiedRisks: risksOut,
    evidence: evidenceOut,
    limitations: limitsOut,
    counters: countersOut,
    problems,
    notes,
  };
}

const noticesInto = (notes, notices) => {
  for (const n of notices) notes.push(typeof n === "string" ? n : describe(n));
};

/** 一行汇总（供门禁结论行直接打印）：判定、case 通过数、攻击三态、预估对比、风险与限制、累计计数 */
export function finishReportSummaryLine(report) {
  const r = report !== null && typeof report === "object" ? report : {};
  const casesArr = Array.isArray(r.cases) ? r.cases : [];
  const passed = casesArr.filter((c) => c !== null && typeof c === "object" && c.ok === true).length;
  const atk = r.attack !== null && typeof r.attack === "object" ? r.attack : {};
  const count = (v) => (Array.isArray(v) ? v.length : "?");
  const estMeas = r.estimateVsMeasured !== null && typeof r.estimateVsMeasured === "object" ? r.estimateVsMeasured : {};
  const cnt = r.counters !== null && typeof r.counters === "object" ? r.counters : {};
  const est = r.estimate !== null && typeof r.estimate === "object" ? r.estimate : {};
  const ev = r.evidence !== null && typeof r.evidence === "object" ? r.evidence : {};
  const evAsm = ev.assumptions !== null && typeof ev.assumptions === "object" ? ev.assumptions : {};
  const num = (v) => (typeof v === "number" ? String(v) : "?");
  return [
    `finish 判定：${r.ok === true ? "通过" : `不通过${r.blockedReason ? `（blocked-needs-user：${r.blockedReason}）` : ""}`}`,
    `case ${passed}/${casesArr.length} 三关全绿`,
    `慢测试攻击：队列 ${count(atk.queue)}、失效豁免 ${count(atk.invalidExemptions)}、有效豁免 ${count(atk.validExemptions)}`,
    `预估 ${typeof est.verdict === "string" ? est.verdict : "?"}（登记上限合计 ${num(estMeas.plannedTotalMs)}ms vs 实测合计 ${num(estMeas.measuredTotalMs)}ms）`,
    `未核实风险 ${count(r.unverifiedRisks)} 条、limitations ${count(r.limitations)} 条`,
    `论据 推断 ${num(evAsm["推断"])} / 虚构 ${num(evAsm["虚构"])}`,
    `累计：上限核对 ${num(cnt.timeLimitChecks?.total)} 次、豁免失效 ${num(cnt.exemptionInvalidations?.total)} 次`,
  ].join("；");
}
