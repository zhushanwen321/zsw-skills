import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import('../types/outline-fill.d.ts').TransitionFamily} TransitionFamily */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionTableFile} TransitionTableFile */
/** @typedef {import('../lib/types.d.ts').MachineName} MachineName */

/**
 * @typedef {object} TransitionCategory
 * @property {TransitionFamily} family
 * @property {boolean} requiresGateRecord
 */

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const MACHINE_BY_SECTION = /** @type {Record<string, MachineName>} */ ({
  "4.1": "delivery",
  "4.2": "requirement",
  "4.3": "design",
  "4.4": "requirement-item",
  "4.5": "impl-record",
  "4.6": "case",
  "4.7": "assertion-change",
});

const TERMINAL_STATES_BY_MACHINE = /** @type {Record<MachineName, string[]>} */ ({
  delivery: ["已交付", "已放弃"],
  requirement: [],
  design: [],
  "requirement-item": [],
  "impl-record": ["已集成"],
  case: [],
  "assertion-change": [],
});

/** 类别与门禁列所在小节（docs/1）：键 = 状态机 × 事件，值 = family + requiresGateRecord */
const CATEGORY_SECTION = "4.8";

const FAMILIES = /** @type {TransitionFamily[]} */ (["gated", "user", "delegated", "artifact", "interrupt"]);

const RESOLVER_NAMES = ["self", "blockedFrom", "revisionLayer", "gapLayer", "archive", "dropFromScope", "revisionFrom", "handoffExit"];

const DYNAMIC_TARGET_PREFIXES = [...RESOLVER_NAMES, "原状态", "发起修订的状态", "修订所属层", "缺口所属层"];

/** 生成行在 TransitionRule 基础上追加的列（SMR-7 / G、CD-3 / H、SMW-2 / I、R5-5；types/outline-fill.d.ts 不在本批可改清单，生成器用本地交叉类型）。 */
/** @typedef {import('../types/outline-fill.d.ts').TransitionRule & { evidenceResult?: "通过" | "判红", requiredRedCategory?: string, forbidRedCategory?: string, requiresDelegatedAuthority?: boolean }} GeneratedTransitionRule */

/**
 * 冻结设计模型声明边（SMR-7 / F①，15b B1 实现偏离）：records/design.json#candidates[0].stateMachines
 * 中 ImplementationRecord 声明 { from:'已集成', event:'派发中断（I1.27）', to:'已集成' } 为合法自环转移；
 * docs/1 §4.5 表的「全部非终态」通用行因 已集成 ∈ 终态不展开到它，docs 表格增列待最小修订，
 * 生成器按模型声明补常量行（类别 / 门禁列取同机 I1.27 行同款：interrupt + 不需门禁记录）。
 * @type {Partial<Record<MachineName, GeneratedTransitionRule[]>>}
 */
const MODEL_DECLARED_EXTRA_RULES = /** @type {Partial<Record<MachineName, GeneratedTransitionRule[]>>} */ ({
  "impl-record": [{ from: "已集成", event: "派发中断（I1.27）", to: "已集成", actor: "宿主", condition: "I1.27", requiresGateRecord: false, family: "interrupt" }],
});

/**
 * 负向门禁事件识别标记（SMR-8 / G 证据极性）：requiresGateRecord = true 的行，事件或条件文本含任一标记
 * = 判红极性（须引 result='判红' 的门禁记录），否则 = 通过。逐行人工核对 docs/1 §4.1–4.7 全部
 * gated 行后登记；含 event.includes('判红') 旧口径漏掉的 7 条负向行：delivery「端到端实测不通过 / 超预估」、
 * impl-record「本层层末集成记录判定 = 不通过（…）」、case「本 case 实跑失败 / 超时 / 执行错误」、
 * case「步骤 13b 或 验收全量重跑 结果 ≠ 通过 或 cpuMs > 预估时间」、case「实测 结果 = 通过 ∧ cpuMs > 预估时间」、
 * case「实测 结果 ≠ 通过」、delivery「15a 门禁发现红项·类别 = 模型一致性」（CD-5：发现红项与 evidenceResult=通过
 * 语义相反且与 requiredRedCategory 互斥，转移不可达）。新增负向 gated 行时在此补标记。
 * @type {string[]}
 */
const NEGATIVE_EVIDENCE_MARKERS = ["判红", "不通过", "超预估", "≠ 通过", "cpuMs > 预估", "实跑失败", "发现红项"];

/**
 * 判红红项类别值域（docs/1 §4.8 五类别，CD-3 / H requiredRedCategory 推导用）。
 * @type {string[]}
 */
const RED_CATEGORIES = ["实现类", "设计类", "模型一致性", "需用户裁决", "方向类"];

/**
 * 托管前提两可行的显式裁决（SMW-2 / I requiresDelegatedAuthority）：键 = 事件全文（docs/1 原文），
 * 值 = 该行语义核对结论，依据逐条标注。文本标记（授权托管为真 / = 真 / = 假）不在此表的行才走标记推导。
 * @type {Map<string, boolean>}
 */
const DELEGATED_AUTHORITY_OVERRIDES = new Map([
  // docs/1 §4.1 该行：设施错误 / 环境阻塞 不限托管（I1.8），行不要求授权托管为真；需用户类别非托管下走用户原话核
  ["红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）", false],
  // docs/1 §4.1 该行：仅 需用户授权 / 需用户裁决 类别要求 授权托管 = 假，设施错误 / 环境阻塞 不限 → 行主体不限托管
  ["红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）", false],
  // docs/1 §4.4 该行 + I1.8（docs/1 L288）：托管处置仅在授权托管为真时登记，非托管无此事件来源
  ["托管处置已登记（一律按保守读法 仍要做，I1.8）", true],
  // docs/1 §4.3 该行：用户裁决为通例，托管处置为并列分支（或授权托管 = 真 →），行不要求托管为真（事件文本含「授权托管 = 真」但属并列分支，非前提）
  ["协商 cycle ≥ 3·用户裁决 = 接受当前骨架（或授权托管 = 真 → 托管处置 = 接受当前骨架）", false],
]);

/**
 * @param {string} text
 * @returns {string}
 */
function stripParens(text) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  for (const ch of text) {
    if (ch === "（") {
      depth += 1;
      continue;
    }
    if (ch === "）") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0) out.push(ch);
  }
  return out.join("").trim();
}

/**
 * @param {string} cell
 * @returns {string[]}
 */
function splitTopLevelSlash(cell) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < cell.length; i += 1) {
    const ch = cell[i];
    if (ch === "（") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === "）") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (depth === 0 && ch === "/" && (cell[i - 1] === " " || cell[i - 1] === "）") && cell[i + 1] === " ") {
      parts.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts.filter((p) => p.length > 0);
}

/**
 * @param {string} cell
 * @returns {string}
 */
function parenContent(cell) {
  const start = cell.indexOf("（");
  const end = cell.lastIndexOf("）");
  if (start === -1 || end === -1 || end < start) return "";
  return cell.slice(start + 1, end);
}

/**
 * @param {string} cell
 * @returns {string[]}
 */
function splitStatesCell(cell) {
  return parenContent(cell)
    .split("；")[0]
    .split(" / ")
    .map((s) => stripParens(s))
    .filter((s) => s.length > 0);
}

/**
 * @param {string} cell
 * @param {string[]} stateSet
 * @returns {string[]}
 */
function parseToTargets(cell, stateSet) {
  const s = cell.trim();
  if (/^（.*）$/.test(s)) {
    const inner = s.slice(1, -1);
    if (inner.includes("移出需求清单")) return ["移出需求清单"];
    if (inner.includes("留档") || inner.includes("不生效")) return ["archive"];
    throw new Error("gen-transitions: 无法归一的「下一状态」单元格：" + JSON.stringify(s));
  }
  if (s.startsWith("原状态") || parenContent(s) === "自环") return ["self"];
  if (s.startsWith("发起修订的状态")) return ["revisionFrom"];
  if (s.startsWith("修订所属层") || s.startsWith("缺口所属层")) {
    const resolver = s.startsWith("修订所属层") ? "revisionLayer" : "gapLayer";
    const listed = splitStatesCell(s);
    if (listed.length > 0 && listed.every((x) => stateSet.includes(x))) return listed;
    return [resolver];
  }
  if (s.startsWith("handoffExit") || s.startsWith("blockedFromState")) {
    /** @type {string[]} */
    const out = [];
    for (const unit of splitTopLevelSlash(s)) {
      const bare = stripParens(unit);
      if (bare.startsWith("handoffExit")) {
        out.push("handoffExit");
        continue;
      }
      if (bare.startsWith("blockedFromState")) {
        const listed = splitStatesCell(unit);
        if (listed.length > 0 && listed.every((x) => stateSet.includes(x))) out.push(...listed);
        else out.push("blockedFrom");
        continue;
      }
      out.push(...parseToTargets(unit, stateSet));
    }
    return out;
  }
  const units = splitTopLevelSlash(s);
  if (units.length > 1) return units.flatMap((u) => parseToTargets(u, stateSet));
  const bare = stripParens(s);
  if (bare.length === 0 || bare.includes(" / ")) throw new Error("gen-transitions: 无法归一的「下一状态」单元格：" + JSON.stringify(s));
  return [bare];
}

/**
 * @param {string} cell
 * @param {string[]} stateSet
 * @param {string[]} terminalStates
 * @returns {string[]}
 */
function parseFromStates(cell, stateSet, terminalStates) {
  const s = cell.trim();
  if (s === "（初始）") return ["（初始）"];
  if (s === "全部非终态") return stateSet.filter((x) => !terminalStates.includes(x));
  if (s === "全部状态") return [...stateSet];
  return splitTopLevelSlash(s).map((u) => stripParens(u));
}

/**
 * 解析 docs/1 §4.8「转移类别与门禁列」：状态机 × 事件 → { family, requiresGateRecord }。
 * 只读第一张表（第二张「归类判据」表是给人读的，不进机器）；同键出现两次即报错。
 * @param {string[]} rows §4.8 下的表格行
 * @returns {Map<string, Map<string, TransitionCategory>>}
 */
function parseCategories(rows) {
  /** @type {Map<string, Map<string, TransitionCategory>>} */
  const bySection = new Map();
  for (const row of rows) {
    const cells = row.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length !== 4) throw new Error("gen-transitions: §4.8 表行列数 ≠ 4：" + JSON.stringify(row));
    const [machineCell, event, family, gate] = cells;
    const section = /^4\.[1-7](?=\s|$)/.exec(machineCell)?.[0] ?? null;
    if (!section || !MACHINE_BY_SECTION[section]) throw new Error("gen-transitions: §4.8 状态机单元格须以 4.1–4.7 开头：" + JSON.stringify(machineCell));
    if (!FAMILIES.includes(/** @type {TransitionFamily} */ (family))) throw new Error("gen-transitions: §4.8 类别取值非法：" + JSON.stringify(family) + "（事件 " + JSON.stringify(event) + "）");
    if (gate !== "是" && gate !== "否") throw new Error("gen-transitions: §4.8 需门禁记录取值须为 是 / 否：" + JSON.stringify(gate) + "（事件 " + JSON.stringify(event) + "）");
    let events = bySection.get(section);
    if (!events) {
      events = new Map();
      bySection.set(section, events);
    }
    if (events.has(event)) throw new Error("gen-transitions: §4.8 同一状态机内事件重复：" + section + " " + JSON.stringify(event));
    events.set(event, { family: /** @type {TransitionFamily} */ (family), requiresGateRecord: gate === "是" });
  }
  return bySection;
}

/**
 * 门禁证据极性（SMR-8 / G）：事件文本含任一负向标记 = 判红，否则 = 通过。
 * 只扫事件列、不扫条件列（为何：条件里的「判红」多为说明性旁注，如 delivery 执行计划检查已通过新份行的
 * 条件「缺陷攻击 / 判红修复等产生的新份不需用户确认」——行本身引通过记录；负向事件的标记均在事件列）。
 * @param {string} event
 * @param {string} condition
 * @returns {"通过" | "判红"}
 */
function deriveEvidenceResult(event, condition) {
  return NEGATIVE_EVIDENCE_MARKERS.some((marker) => event.includes(marker)) ? "判红" : "通过";
}

/**
 * 判红红项类别（CD-3 / H requiredRedCategory）：按声明强度递减的三级模式逐级扫，
 * 单级命中唯一类别 = 该类别；同级命中多个不同类别 = 无法唯一确定，省略字段；全不中 = 省略字段。
 * @param {string} event
 * @param {string} condition
 * @returns {string | undefined}
 */
function deriveRedCategory(event, condition) {
  const text = event + "；" + condition;
  const alternatives = RED_CATEGORIES.join("|");
  const patterns = [
    new RegExp("类别 = (" + alternatives + ")", "g"),
    new RegExp("红项（(" + alternatives + ")[，）]", "g"),
    new RegExp("(" + alternatives + ")红项", "g"),
  ];
  for (const pattern of patterns) {
    const found = [...new Set([...text.matchAll(pattern)].map((match) => match[1]))];
    if (found.length === 1) return found[0];
    if (found.length > 1) return undefined;
  }
  return undefined;
}

/**
 * 事件声明排除的红项类别（R5-5 forbidRedCategory 派生）：事件或条件文本含负向语义「同轮无 X 红项」→ 列值 X。
 * 固化列值后转移核按表行列拦截混合类别判红（含 X 类红项不得走该行），不再读宿主原始事件文本
 * （空白变体不再使排除核静默失效）；列缺席时的回退读命中表行规范事件（lib forbiddenRedCategoryOf）。
 * @param {string} event
 * @param {string} condition
 * @returns {string | undefined}
 */
function deriveForbiddenRedCategory(event, condition) {
  const match = (event + "；" + condition).match(/同轮无(.+?)红项/);
  return match !== null && match[1] !== undefined && match[1].length > 0 ? match[1] : undefined;
}

/**
 * 托管前提（SMW-2 / I requiresDelegatedAuthority）：先查两可行显式裁决，再按文本标记推导；
 * 都不中（未来新增的 delegated 行）默认 false = 不要求授权托管为真（保守不设限）。
 * 托管切换 行按前缀规则推导 false（SMW-1）：它是托管开关本身的切换动作——「开」的前提恰是当前为假
 * （init 写空列表 = 用户接管），行要求授权托管为真 = sanctioned 路径永远开不了也切不回（自锁）；
 * 切换合法性由 userMessageRef 原话核把关，不靠当前开关布尔。
 * @param {string} event
 * @param {string} condition
 * @returns {boolean}
 */
function deriveDelegatedAuthority(event, condition) {
  if (event.startsWith("托管切换")) return false;
  const overridden = DELEGATED_AUTHORITY_OVERRIDES.get(event);
  if (overridden !== undefined) return overridden;
  const text = event + "；" + condition;
  if (/授权托管为真|授权托管 = 真/.test(text)) return true;
  if (/授权托管 = 假|授权托管为假/.test(text)) return false;
  return false;
}

/**
 * @param {string} docsMarkdownPath
 * @param {string} tablesDirPath
 * @returns {Promise<Record<MachineName, TransitionTableFile>>}
 */
export async function generateTransitionTables(docsMarkdownPath, tablesDirPath) {
  const docsPath = docsMarkdownPath ?? join(SCRIPT_DIR, "..", "docs", "1-领域模型.md");
  const tablesDir = tablesDirPath ?? join(SCRIPT_DIR, "..", "transitions");
  const lines = readFileSync(docsPath, "utf8").split("\n");
  /** @type {Record<string, string[]>} */
  const sectionRows = {};
  let current = null;
  for (const line of lines) {
    const heading = line.match(/^### (4\.\d) /);
    if (heading) {
      current = heading[1];
      sectionRows[current] = [];
      continue;
    }
    if (!current) continue;
    if (/^```mermaid/.test(line.trim())) {
      current = null;
      continue;
    }
    if (line.startsWith("|")) {
      sectionRows[current].push(line);
    } else if (current === CATEGORY_SECTION && sectionRows[current].length > 0) {
      current = null;
    }
  }
  const categoryRows = sectionRows[CATEGORY_SECTION];
  if (!categoryRows || categoryRows.length === 0) throw new Error("gen-transitions: docs/1 找不到 §" + CATEGORY_SECTION + " 转移类别与门禁列表");
  const categories = parseCategories(
    categoryRows.filter((r) => !/^\|\s*状态机/.test(r)).filter((r) => !/^\|[\s|:-]+\|?\s*$/.test(r)),
  );
  /** @type {Set<string>} */
  const usedCategories = new Set();
  /** @type {Record<MachineName, TransitionTableFile>} */
  const tables = /** @type {Record<MachineName, TransitionTableFile>} */ ({});
  for (const [section, machine] of Object.entries(MACHINE_BY_SECTION)) {
    const rows = sectionRows[section];
    if (!rows || rows.length === 0) throw new Error("gen-transitions: docs/1 找不到 §" + section + " 表");
    const dataRows = rows
      .filter((r) => !/^\|\s*当前状态/.test(r))
      .filter((r) => !/^\|[\s|:-]+\|?\s*$/.test(r))
      .filter((r) => !r.includes("说明行"))
      .map((r) => {
        const cells = r.split("|").slice(1, -1).map((c) => c.trim());
        if (cells.length !== 5) throw new Error("gen-transitions: §" + section + " 表行列数 ≠ 5：" + JSON.stringify(r));
        return cells;
      });
    const fromStates = /** @type {string[]} */ ([]);
    const toConcrete = /** @type {string[]} */ ([]);
    for (const [fromCell, , toCell] of dataRows) {
      const fs = fromCell.trim();
      const specialFrom = fs === "（初始）" || fs === "全部非终态" || fs === "全部状态";
      if (!specialFrom) {
        for (const unit of splitTopLevelSlash(fs)) {
          const bare = stripParens(unit);
          if (bare.length > 0 && !fromStates.includes(bare)) fromStates.push(bare);
        }
      }
      for (const unit of splitTopLevelSlash(toCell.trim())) {
        const bare = stripParens(unit);
        if (bare.length > 0 && !DYNAMIC_TARGET_PREFIXES.some((n) => bare.startsWith(n)) && !bare.startsWith("（") && !toConcrete.includes(bare)) toConcrete.push(bare);
      }
    }
    const stateSet = [...fromStates];
    for (const s of toConcrete) if (!stateSet.includes(s)) stateSet.push(s);
    const terminalStates = TERMINAL_STATES_BY_MACHINE[machine];
    /** @type {GeneratedTransitionRule[]} */
    const rules = [];
    const categoryOf = (/** @type {string} */ eventCell) => {
      const category = categories.get(section)?.get(eventCell);
      if (!category) throw new Error("gen-transitions: §" + CATEGORY_SECTION + " 缺 " + section + " 事件 " + JSON.stringify(eventCell) + " 的类别行");
      usedCategories.add(section + "\u0000" + eventCell);
      return category;
    };
    // F(SMR-7)：具体行对 (from, event) 的显式覆盖清单——通用行（全部非终态 / 全部状态）展开时避让
    /** @type {Map<string, Set<string>>} */
    const specificFromsByEvent = new Map();
    for (const [fromCell, eventCell] of dataRows) {
      const fs = fromCell.trim();
      if (fs === "（初始）" || fs === "全部非终态" || fs === "全部状态") continue;
      const covered = specificFromsByEvent.get(eventCell) ?? new Set();
      for (const unit of parseFromStates(fs, stateSet, terminalStates)) covered.add(unit);
      specificFromsByEvent.set(eventCell, covered);
    }
    // (from, event) × 表行溯源（F fail-fast 用：同键多条不同目标且来自不同表行 = 表内静态冲突）
    /** @type {Map<string, { tos: Set<string>, rows: Set<number> }>}> */
    const ruleKeyRows = new Map();
    const pushRule = (/** @type {GeneratedTransitionRule} */ rule, /** @type {number} */ rowIdx) => {
      rules.push(rule);
      const key = rule.from + "\u0000" + rule.event;
      const entry = ruleKeyRows.get(key);
      if (entry) {
        entry.tos.add(rule.to);
        entry.rows.add(rowIdx);
      } else {
        ruleKeyRows.set(key, { tos: new Set([rule.to]), rows: new Set([rowIdx]) });
      }
    };
    for (const [rowIdx, [fromCell, eventCell, toCell, actorCell, conditionCell]] of dataRows.entries()) {
      const category = categoryOf(eventCell);
      let froms = parseFromStates(fromCell, stateSet, terminalStates);
      if (fromCell.trim() === "全部非终态" || fromCell.trim() === "全部状态") {
        const covered = specificFromsByEvent.get(eventCell) ?? new Set();
        /** @type {Set<string>} */
        const excluded = new Set(covered);
        // 「原状态（X → Y …见下方具体行）」括注：X 已被下方具体行显式覆盖（docs/1 §4.5 首行），通用行不再展开它
        if (toCell.trim().startsWith("原状态")) {
          const paren = parenContent(toCell);
          for (const match of paren.matchAll(/([^\s；。，]+)\s*→/g)) {
            const named = match[1];
            if (stateSet.includes(named)) excluded.add(named);
          }
        }
        froms = froms.filter((from) => !excluded.has(from));
      }
      const tos = parseToTargets(toCell, stateSet);
      for (const from of froms) {
        for (const to of tos) {
          /** @type {GeneratedTransitionRule} */
          const rule = {
            from,
            event: eventCell,
            to,
            actor: actorCell,
            condition: conditionCell,
            requiresGateRecord: category.requiresGateRecord,
            family: category.family,
          };
          if (category.requiresGateRecord) {
            rule.evidenceResult = deriveEvidenceResult(eventCell, conditionCell);
            const redCategory = deriveRedCategory(eventCell, conditionCell);
            if (redCategory !== undefined) {
              rule.requiredRedCategory = redCategory;
              if (rule.evidenceResult !== "判红") {
                // CD-5 同型 fail-fast：requiredRedCategory（要求引特定类别红项）与 evidenceResult=通过
                // 互斥——生成的行不可能被任何真实门禁记录满足（转移不可达），生成期报错而非带病落盘
                throw new Error("gen-transitions: 行极性矛盾（CD-5 fail-fast）：requiredRedCategory=" + redCategory + " 而 evidenceResult=" + rule.evidenceResult + "，事件=" + JSON.stringify(eventCell) + "；负向语义标记漏登时补 NEGATIVE_EVIDENCE_MARKERS");
              }
            }
            const forbiddenCategory = deriveForbiddenRedCategory(eventCell, conditionCell);
            if (forbiddenCategory !== undefined) rule.forbidRedCategory = forbiddenCategory;
          }
          if (category.family === "delegated") {
            rule.requiresDelegatedAuthority = deriveDelegatedAuthority(eventCell, conditionCell);
          }
          pushRule(rule, rowIdx);
        }
      }
    }
    for (const extra of MODEL_DECLARED_EXTRA_RULES[machine] ?? []) {
      pushRule({ ...extra }, -1);
    }
    // F(SMR-7)：同 (from, event) 多条不同目标且来自不同表行 = 生成期 fail-fast；
    // 单表行展开的多目标 = 分支行（执行期由载荷分支键定位），不算冲突
    for (const [key, entry] of ruleKeyRows) {
      if (entry.tos.size > 1 && entry.rows.size > 1) {
        const [from, eventText] = key.split("\u0000");
        throw new Error("gen-transitions: 表内静态冲突（SMR-7 fail-fast）：machine=" + machine + " from=" + JSON.stringify(from) + " event=" + JSON.stringify(eventText) + " 多目标=" + [...entry.tos].map((t) => JSON.stringify(t)).join(" / "));
      }
    }
    tables[machine] = { machine, rules: /** @type {TransitionRule[]} */ (rules), sourceSection: "docs/1 §" + section };
  }
  for (const [section, events] of categories) {
    for (const event of events.keys()) {
      if (!usedCategories.has(section + "\u0000" + event)) throw new Error("gen-transitions: §" + CATEGORY_SECTION + " 多余行（4.1–4.7 无此事件）：" + section + " " + JSON.stringify(event));
    }
  }
  mkdirSync(tablesDir, { recursive: true });
  for (const [machine, table] of Object.entries(tables)) {
    writeFileSync(join(tablesDir, machine + ".json"), JSON.stringify(table, null, 2) + "\n");
  }
  return tables;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const tables = await generateTransitionTables(process.argv[2], process.argv[3]);
  for (const [machine, table] of Object.entries(tables)) console.log(machine + ": " + table.rules.length);
}
