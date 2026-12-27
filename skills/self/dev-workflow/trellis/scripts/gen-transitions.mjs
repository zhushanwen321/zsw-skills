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
    const fromStates = [];
    const toConcrete = [];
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
    /** @type {TransitionRule[]} */
    const rules = [];
    const categoryOf = (/** @type {string} */ eventCell) => {
      const category = categories.get(section)?.get(eventCell);
      if (!category) throw new Error("gen-transitions: §" + CATEGORY_SECTION + " 缺 " + section + " 事件 " + JSON.stringify(eventCell) + " 的类别行");
      usedCategories.add(section + "\u0000" + eventCell);
      return category;
    };
    for (const [fromCell, eventCell, toCell, actorCell, conditionCell] of dataRows) {
      const froms = parseFromStates(fromCell, stateSet, terminalStates);
      const tos = parseToTargets(toCell, stateSet);
      const category = categoryOf(eventCell);
      for (const from of froms) {
        for (const to of tos) {
          rules.push({
            from,
            event: eventCell,
            to,
            actor: actorCell,
            condition: conditionCell,
            requiresGateRecord: category.requiresGateRecord,
            family: category.family,
          });
        }
      }
    }
    tables[machine] = { machine, rules, sourceSection: "docs/1 §" + section };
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
