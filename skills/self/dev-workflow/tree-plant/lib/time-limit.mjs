// 双口径上限判定（G7/C5）：单条通过链三关（上限关 → 硬超时关 → 功能断言关）+ 整套第四关
//（全部墙钟累加 ≤ suiteWallLimitMs，D3 §3.4：整套只设墙钟上限、不设 CPU 上限）。
// 为什么上限关之外还要两道绝对上限：G7 的 OR 规则（墙钟或 CPU 任一达上限即放行）拦不住
// 睡眠类长等待 CPU 极低的 case——CPU 分支永远绿，只有硬超时与整套墙钟合计两道绝对上限
// 拦得住（R2 维持现状）。cpuMs 为字面 "unknown" 时 CPU 分支不可用、只走墙钟分支，
// 不默认合格（D3：宁记没测到，不给偏小的数）。
// 输入口径：case 登记（tests.mjs 的 cases 行）+ timing 行（caseMs：{ id, ms|wallMs, cpuMs }，
// executor 记账用 ms、任务书口径为 wallMs，两处都认）+ 功能断言结果。判定函数只裁决不改数据，
// 逐关给出「哪关红、为什么」，供 finish 报告逐条打印；缺上限/缺超时/缺墙钟一律红出声
// （静默放行 = 核对没做），缺省值（如超时回落 caseTimeoutMs）由调用方 resolve 后传入。

/** timing 行的墙钟读取：wallMs 优先、兼容 executor 的 ms 字段；缺失或非法返回 null（缺数不冒充 0） */
export function rowWallMs(row) {
  if (row === null || typeof row !== "object") return null;
  const v = row.wallMs ?? row.ms;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** timing 行的 CPU 读取：数字（≥0，含测得的 0）照返回；字面 "unknown"、缺字段、非法值一律
 *  返回字面 "unknown"——对上限关它们同义：CPU 分支不可用。 */
export function rowCpuMs(row) {
  if (row === null || typeof row !== "object") return "unknown";
  const v = row.cpuMs;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  return "unknown";
}

const numOr = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** 单条通过链三关判定。c = case 登记行；row = timing 行（可缺：全关按缺数处理）；passed = 功能断言结果；
 *  timeoutMs = 调用方 resolve 后的单条超时（不传则用登记的 超时 字段；缺省回落 caseTimeoutMs 是
 *  调用方接线职责）。返回 { id, ok, gates: [{ gate, ok, detail }], reasons }——reasons 是红关的
 *  可打印行（「<id> <关名>红：<为什么>」），绿时为空数组。 */
export function judgeSingle(c, row, passed, { timeoutMs } = {}) {
  const id = typeof c?.id === "string" && c.id.trim() !== "" ? c.id : "(id 缺失)";
  const wallMs = rowWallMs(row);
  const cpuMs = rowCpuMs(row);
  const gates = [];
  const reasons = [];
  const push = (gate, ok, detail) => {
    gates.push({ gate, ok, detail });
    if (!ok) reasons.push(`${id} ${gate}红：${detail}`);
  };

  // ① 上限关：wall ≤ 上限wall 或 cpu ≤ 上限cpu，任一分支放行即绿；分支缺数 = 分支不可用，
  // 两分支都不可用 = 无放行依据（红），不存在「缺数当合格」
  const wallLimit = numOr(c?.["上限wall"]);
  const cpuLimit = numOr(c?.["上限cpu"]);
  const wallBranch = wallLimit !== null && wallMs !== null ? wallMs <= wallLimit : null;
  const cpuBranch = cpuLimit !== null && typeof cpuMs === "number" ? cpuMs <= cpuLimit : null;
  const limitOk = wallBranch === true || cpuBranch === true;
  const wallPart =
    wallBranch === true
      ? `墙钟 ${wallMs}ms ≤ 上限wall ${wallLimit}ms`
      : wallBranch === false
        ? `墙钟 ${wallMs}ms 超上限wall ${wallLimit}ms`
        : wallLimit === null
          ? "墙钟分支不可用（未登记有效 上限wall）"
          : "墙钟分支不可用（无有效墙钟记录）";
  const cpuPart =
    cpuBranch === true
      ? `CPU ${cpuMs}ms ≤ 上限cpu ${cpuLimit}ms`
      : cpuBranch === false
        ? `CPU ${cpuMs}ms 超上限cpu ${cpuLimit}ms`
        : cpuLimit === null
          ? "CPU 分支不可用（上限cpu 未登记数字上限）"
          : 'CPU 分支不可用（cpuMs="unknown"——unknown 不默认合格，D3）';
  push("上限关", limitOk, limitOk ? `${wallPart}；${cpuPart}` : `${wallPart}；${cpuPart}——两分支均未放行`);

  // ② 硬超时关：墙钟 ≤ 单条超时。绝对上限：上限关绿也拦；超时值缺失或非法 = 关不可判（红出声）
  const rawLimit = timeoutMs !== undefined ? timeoutMs : c?.["超时"];
  const limit = numOr(rawLimit);
  if (limit === null || limit <= 0) {
    push("硬超时关", false, `超时值缺失或非法（${JSON.stringify(rawLimit ?? null)}）——硬超时关不可判；调用方应先回落交付配置 caseTimeoutMs`);
  } else if (wallMs === null) {
    push("硬超时关", false, "无有效墙钟记录——硬超时关不可判");
  } else if (wallMs > limit) {
    push("硬超时关", false, `墙钟 ${wallMs}ms 超单条硬超时 ${limit}ms——绝对上限不受上限 OR 规则影响（C5）`);
  } else {
    push("硬超时关", true, `墙钟 ${wallMs}ms ≤ 单条硬超时 ${limit}ms`);
  }

  // ③ 功能断言关：passed === true 才绿；缺断言结果（undefined）= 核对没做（红）
  push("功能断言关", passed === true, passed === true ? "功能断言通过" : `功能断言未通过或缺结果（passed=${JSON.stringify(passed ?? null)}）`);

  return { id, ok: gates.every((g) => g.ok), gates, reasons };
}

/** 整套第四关：全部 timing 行墙钟累加 ≤ suiteWallLimitMs。未配置 = 关不启用（ok true 且带注明，
 *  报告必须把注明带出去）；配置非法或缺行缺墙钟 = 红（合计失真的核对不是核对）。 */
export function judgeSuite(rows, suiteWallLimitMs) {
  const list = Array.isArray(rows) ? rows : [];
  const perCase = list.map((row) => ({ id: row && typeof row === "object" && typeof row.id === "string" ? row.id : "(id 缺失)", wallMs: rowWallMs(row) }));
  const totalWallMs = perCase.reduce((s, r) => s + (r.wallMs ?? 0), 0);
  if (suiteWallLimitMs === undefined || suiteWallLimitMs === null) {
    return {
      enabled: false,
      ok: true,
      totalWallMs,
      limitMs: null,
      overByMs: null,
      problems: [],
      note: "整套墙钟关未启用（未配置 suiteWallLimitMs）——第四关不判，本报告按注明口径出具",
    };
  }
  const limitOk = typeof suiteWallLimitMs === "number" && Number.isInteger(suiteWallLimitMs) && suiteWallLimitMs > 0;
  if (!limitOk) {
    return {
      enabled: false,
      ok: false,
      totalWallMs,
      limitMs: null,
      overByMs: null,
      problems: [`suiteWallLimitMs 配置非法（${JSON.stringify(suiteWallLimitMs)}）——须为正整数（SKILL.md 交付配置），配置错误整套关按红处理`],
      note: undefined,
    };
  }
  const problems = [];
  if (list.length === 0) problems.push(`整套墙钟关收到空 caseMs——没有任何 case 记录，合计 0 ≤ ${suiteWallLimitMs} 不是核对通过的证明`);
  for (const m of perCase.filter((r) => r.wallMs === null)) {
    problems.push(`整套墙钟关缺数：case ${m.id} 无有效墙钟记录——合计不含该条会让整套核对失真，按红处理`);
  }
  const overByMs = totalWallMs > suiteWallLimitMs ? totalWallMs - suiteWallLimitMs : 0;
  if (overByMs > 0) {
    problems.push(
      `整套墙钟关红：${list.length} 条 case 墙钟合计 ${totalWallMs}ms 超整套上限 ${suiteWallLimitMs}ms（超出 ${overByMs}ms）——绝对上限不受单条上限 OR 规则影响（C5）`,
    );
  }
  return { enabled: true, ok: problems.length === 0, totalWallMs, limitMs: suiteWallLimitMs, overByMs: overByMs > 0 ? overByMs : null, problems, note: undefined };
}

/** finish 报告消费的汇总判定：cases + timing 行 + 断言结果 + 整套上限 → 逐条三关 + 第四关 + 汇总。
 *  passedMap：Map 或普通对象（id → boolean）；resolveTimeoutMs(c)：可选，单条超时的回落解析
 * （如 超时 字段缺省时回落 caseTimeoutMs）。返回 { ok, perCase, suite, problems, notes }：
 *  problems 聚合全部红行（登记/记录对不上、单条红关、整套红），notes 是必须随报告注明的口径行。 */
export function judgeTimeLimitReport({ cases, rows, passedMap, suiteWallLimitMs, resolveTimeoutMs } = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const rowList = Array.isArray(rows) ? rows : [];
  const byId = new Map(list.filter((c) => c !== null && typeof c === "object" && typeof c.id === "string").map((c) => [c.id, c]));
  const rowsById = new Map();
  const unmatchedRows = [];
  const duplicateRowIds = [];
  for (const row of rowList) {
    const rid = row !== null && typeof row === "object" ? row.id : undefined;
    if (typeof rid === "string" && byId.has(rid)) {
      if (rowsById.has(rid)) duplicateRowIds.push(rid);
      rowsById.set(rid, row);
    } else unmatchedRows.push(row);
  }
  const passed = passedMap instanceof Map ? passedMap : new Map(Object.entries(passedMap ?? {}));
  const perCase = [];
  const problems = [];
  for (const rid of duplicateRowIds) {
    problems.push(`case ${rid} 有多条耗时记录——同 id 重复记账无法定位哪条是判定依据，按最后一条判定并出声（与 unmatchedRows 同口径不静默）`);
  }
  for (const c of list) {
    const id = typeof c?.id === "string" && c.id.trim() !== "" ? c.id : "(id 缺失)";
    const row = rowsById.get(id);
    if (!row) problems.push(`case ${id} 无耗时记录——未执行或未记账，单条三关按缺数处理（红）`);
    const verdict = judgeSingle(c, row ?? { id }, passed.get(id), { timeoutMs: resolveTimeoutMs ? resolveTimeoutMs(c) : undefined });
    perCase.push(verdict);
    problems.push(...verdict.reasons);
  }
  for (const row of unmatchedRows) {
    const rid = row !== null && typeof row === "object" && typeof row.id === "string" ? row.id : "(id 缺失)";
    problems.push(`耗时记录 ${rid} 无对应登记 case——记账与登记的 id 口径不一致，核对没做全`);
  }
  const suite = judgeSuite(rowList, suiteWallLimitMs);
  problems.push(...suite.problems);
  const notes = suite.note ? [suite.note] : [];
  return { ok: problems.length === 0, perCase, suite, problems, notes };
}
