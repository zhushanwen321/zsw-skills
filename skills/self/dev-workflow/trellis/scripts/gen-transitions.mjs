import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionTableFile} TransitionTableFile */
/** @typedef {import('../lib/types.d.ts').MachineName} MachineName */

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

const GATE_KEYWORDS = ["检查已通过", "检查通过", "判红", "门禁", "类型检查", "端到端实测", "全量重跑", "实测", "实跑", "验收已通过"];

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
      current = MACHINE_BY_SECTION[heading[1]] ? heading[1] : null;
      if (current) sectionRows[current] = [];
      continue;
    }
    if (current && /^```mermaid/.test(line.trim())) current = null;
    if (current && line.startsWith("|")) sectionRows[current].push(line);
  }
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
    for (const [fromCell, eventCell, toCell, actorCell, conditionCell] of dataRows) {
      const froms = parseFromStates(fromCell, stateSet, terminalStates);
      const tos = parseToTargets(toCell, stateSet);
      for (const from of froms) {
        for (const to of tos) {
          rules.push({
            from,
            event: eventCell,
            to,
            actor: actorCell,
            condition: conditionCell,
            requiresGateRecord: GATE_KEYWORDS.some((k) => eventCell.includes(k)),
          });
        }
      }
    }
    tables[machine] = { machine, rules, sourceSection: "docs/1 §" + section };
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
