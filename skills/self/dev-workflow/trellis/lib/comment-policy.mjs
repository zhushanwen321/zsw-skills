import { readFileSync, readdirSync } from "node:fs";

/** @typedef {{ start: number, text: string }} CommentToken */
/** @typedef {"explanatory" | "jsdoc-prose" | "adr-dangling"} CommentProblemKind */
/** @typedef {{ line: number, kind: CommentProblemKind, text: string, reason: string }} CommentProblem */
/** @typedef {{ total: number, machine: number, pureType: number, why: number, explanatory: number, jsdocProse: number, adrDangling: number }} CommentCounts */
/** @typedef {{ ok: boolean, problems: CommentProblem[], counts: CommentCounts }} CommentReport */
/** @typedef {{ filePath: string, ok: boolean, problems: CommentProblem[], counts: CommentCounts }} FileCommentReport */
/** @typedef {CommentProblem & { filePath: string }} RepoCommentProblem */
/** @typedef {{ ok: boolean, files: FileCommentReport[], problems: RepoCommentProblem[], counts: CommentCounts }} RepoCommentReport */
/** @typedef {{ ids: Set<string> | null, error: string }} AdrIndex */

const MACHINE_MARKER = /^\/\/[ \t]*@?trellis(?![A-Za-z0-9_$])[ \t:\-]?/;
const WHY_ADR = /\bwhy\s*\(\s*ADR-(\d{3})\s*\)\s*:/;
const ADR_FILE = /^ADR-(\d{3})(?!\d).*\.md$/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;
const PROSE_CHAR = /[\p{L}]/u;
const TAG_AT = new RegExp("@(param|returns|type|typedef|template|property)(?![A-Za-z0-9_$])", "y");
const NAME_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/;
const BRACKET_TOKEN = /^\[[^\]]*\]/;
const REGEX_ALLOWED_KEYWORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * @param {string} sourceText
 * @returns {CommentToken[]}
 */
function scanCommentTokens(sourceText) {
  const comments = [];
  const n = sourceText.length;
  let prev = "";
  let prevKind = "";
  let i = sourceText.startsWith("#!") ? sourceText.indexOf("\n") + 1 : 0;
  while (i < n) {
    const c = sourceText[i];
    const next = i + 1 < n ? sourceText[i + 1] : "";
    if (c === "/" && next === "/") {
      const found = sourceText.indexOf("\n", i);
      const end = found === -1 ? n : found;
      comments.push({ start: i, text: sourceText.slice(i, end) });
      i = end;
      continue;
    }
    if (c === "/" && next === "*") {
      const close = sourceText.indexOf("*/", i + 2);
      const stop = close === -1 ? n : close + 2;
      comments.push({ start: i, text: sourceText.slice(i, stop) });
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipString(sourceText, i, c);
      prev = "";
      prevKind = "string";
      continue;
    }
    if (c === "`") {
      i = skipTemplate(sourceText, i);
      prev = "";
      prevKind = "template";
      continue;
    }
    if (c === "/") {
      if (regexAllowed(prev, prevKind)) {
        i = skipRegex(sourceText, i);
        prev = "";
        prevKind = "string";
      } else {
        prev = "/";
        prevKind = "punct";
        i++;
      }
      continue;
    }
    if (c === "{" || c === "}") {
      prev = c;
      prevKind = "punct";
      i++;
      continue;
    }
    if (IDENT_CHAR.test(c) || c.charCodeAt(0) > 127) {
      let end = i + 1;
      while (end < n && (IDENT_CHAR.test(sourceText[end]) || sourceText.charCodeAt(end) > 127)) end++;
      prev = sourceText.slice(i, end);
      prevKind = "ident";
      i = end;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if ((c === "+" || c === "-") && next === c) {
      prev = c + c;
      prevKind = "punct";
      i += 2;
      continue;
    }
    prev = c;
    prevKind = "punct";
    i++;
  }
  return comments;
}

/**
 * @param {string} prev
 * @param {string} prevKind
 * @returns {boolean}
 */
function regexAllowed(prev, prevKind) {
  if (prev === "") return true;
  if (prevKind === "ident") return REGEX_ALLOWED_KEYWORDS.has(prev);
  if (prevKind === "string" || prevKind === "template") return false;
  return prev !== ")" && prev !== "]" && prev !== "++" && prev !== "--";
}

/**
 * @param {string} text
 * @param {number} start
 * @param {string} quote
 * @returns {number}
 */
function skipString(text, start, quote) {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote || c === "\n") return Math.min(i + 1, text.length);
    i++;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {number} startOfBacktick
 * @returns {number}
 */
function skipTemplate(text, startOfBacktick) {
  let i = startOfBacktick + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i + 1;
    if (c === "$" && text[i + 1] === "{") {
      i = skipInterpolation(text, i + 2) + 1;
      continue;
    }
    i++;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipInterpolation(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (c === "`") {
      i = skipTemplate(text, i);
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipString(text, i, c);
      continue;
    }
    if (c === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (c === "/" && next === "/") {
      const found = text.indexOf("\n", i);
      i = found === -1 ? text.length : found + 1;
      continue;
    }
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") {
      inClass = true;
      i++;
      continue;
    }
    if (c === "]") {
      inClass = false;
      i++;
      continue;
    }
    if (c === "/" && !inClass) {
      i++;
      while (i < text.length && /[a-z]/.test(text[i])) i++;
      return i;
    }
    if (c === "\n") return i + 1;
    i++;
  }
  return text.length;
}

/**
 * @param {string} sourceText
 * @param {number} offset
 * @returns {number}
 */
function lineOf(sourceText, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < sourceText.length; i++) {
    if (sourceText[i] === "\n") line++;
  }
  return line;
}

/**
 * @param {string} text
 * @returns {string}
 */
function stripClosedBraces(text) {
  let out = "";
  let depth = 0;
  for (const c of text) {
    if (c === "{") {
      depth++;
      out += c;
      continue;
    }
    if (c === "}" && depth > 0) {
      const open = out.lastIndexOf("{");
      out = out.slice(0, open);
      depth--;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * @param {string} text
 * @returns {string}
 */
function collapseWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * @param {string} text
 * @returns {string}
 */
function stripNameList(text) {
  let i = 0;
  while (i < text.length) {
    if (text[i] === " " || text[i] === "\t") {
      i++;
      continue;
    }
    const rest = text.slice(i);
    const bracket = BRACKET_TOKEN.exec(rest);
    const name = NAME_TOKEN.exec(rest);
    const token = bracket ? bracket[0] : name ? name[0] : "";
    if (token === "") break;
    i += token.length;
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === ",") {
      i = j + 1;
      continue;
    }
    break;
  }
  return text.slice(i);
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function jsdocBody(text) {
  if (!text.startsWith("/**")) return null;
  const end = text.endsWith("*/") ? text.length - 2 : text.length;
  return text
    .slice(3, end)
    .split("\n")
    .map((line) => line.replace(/^\s*\*/, ""))
    .join("\n");
}

/**
 * @param {string} body
 * @returns {{ freeText: string, segments: Array<{ tag: string, rest: string }> }}
 */
function splitJsdocSegments(body) {
  /** @type {Array<{ tag: string, rest: string }>} */
  const segments = [];
  /** @type {{ tag: string, rest: string } | null} */
  let current = null;
  let freeText = "";
  let depth = 0;
  let i = 0;
  /**
   * @param {string} c
   * @returns {void}
   */
  function appendChar(c) {
    if (current) current.rest += c;
    else freeText += c;
  }
  while (i < body.length) {
    const c = body[i];
    if (c === "{") {
      depth++;
      appendChar(c);
      i++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      appendChar(c);
      i++;
      continue;
    }
    if (c === "@" && depth === 0) {
      TAG_AT.lastIndex = i;
      const matched = TAG_AT.exec(body);
      if (matched) {
        current = { tag: matched[1], rest: "" };
        segments.push(current);
        i += matched[0].length;
        continue;
      }
    }
    appendChar(c);
    i++;
  }
  return { freeText, segments };
}

/**
 * @param {string} text
 * @returns {{ ok: boolean, residue: string }}
 */
function checkPureTypeJsdoc(text) {
  const body = jsdocBody(text);
  if (body === null) return { ok: false, residue: "" };
  const parts = splitJsdocSegments(body);
  if (parts.segments.length === 0) {
    return { ok: false, residue: collapseWhitespace(stripClosedBraces(parts.freeText)) };
  }
  let residue = stripClosedBraces(parts.freeText);
  for (const segment of parts.segments) {
    residue += " " + stripNameList(stripClosedBraces(segment.rest));
  }
  residue = collapseWhitespace(residue);
  return { ok: !PROSE_CHAR.test(residue), residue };
}

/**
 * @param {string} sourceText
 * @param {CommentToken} comment
 * @returns {boolean}
 */
function isMachineMarkerLine(sourceText, comment) {
  const lineStart = sourceText.lastIndexOf("\n", comment.start - 1) + 1;
  const before = sourceText.slice(lineStart, comment.start);
  return /^\s*$/.test(before) && MACHINE_MARKER.test(comment.text);
}

/**
 * @param {string | undefined} adrDir
 * @returns {AdrIndex}
 */
function collectAdrIndex(adrDir) {
  if (!adrDir) return { ids: null, error: "adrDir-missing" };
  /** @type {string[]} */
  let entries = [];
  try {
    entries = readdirSync(adrDir);
  } catch {
    return { ids: null, error: "adrDir-unreadable" };
  }
  const ids = new Set();
  for (const entry of entries) {
    const matched = ADR_FILE.exec(entry);
    if (matched) ids.add(matched[1]);
  }
  return { ids, error: "" };
}

/**
 * @param {string | undefined} adrDir
 * @param {string} error
 * @param {string} adrId
 * @returns {string}
 */
function adrReason(adrDir, error, adrId) {
  if (error === "adrDir-missing") return "why 注释引用 ADR-" + adrId + "，但调用未提供 adrDir，无法核对应 ADR 文件";
  if (error === "adrDir-unreadable") return "why 注释引用 ADR-" + adrId + "，但 adrDir 不存在或不可读：" + (adrDir || "");
  return "why 注释引用 ADR-" + adrId + "，但 adrDir 下没有 ADR-" + adrId + " 编号开头的 .md 文件：" + (adrDir || "");
}

/**
 * @param {string} sourceText
 * @param {string} filePath
 * @param {{ adrDir?: string }} [options]
 * @returns {CommentReport}
 */
export function evaluateComments(sourceText, filePath, options = {}) {
  const adrDir = options.adrDir;
  /** @type {AdrIndex | null} */
  let adrIndex = null;
  const getAdrIndex = () => {
    if (adrIndex === null) adrIndex = collectAdrIndex(adrDir);
    return adrIndex;
  };
  /** @type {CommentProblem[]} */
  const problems = [];
  const counts = { total: 0, machine: 0, pureType: 0, why: 0, explanatory: 0, jsdocProse: 0, adrDangling: 0 };
  for (const comment of scanCommentTokens(sourceText)) {
    counts.total++;
    const line = lineOf(sourceText, comment.start);
    if (isMachineMarkerLine(sourceText, comment)) {
      counts.machine++;
      continue;
    }
    const whyMatch = WHY_ADR.exec(comment.text);
    if (whyMatch) {
      const adr = getAdrIndex();
      if (adr.ids !== null && adr.ids.has(whyMatch[1])) {
        counts.why++;
        continue;
      }
      counts.adrDangling++;
      problems.push({ line, kind: "adr-dangling", text: comment.text, reason: adrReason(adrDir, adr.error, whyMatch[1]) });
      continue;
    }
    if (comment.text.startsWith("/**")) {
      const verdict = checkPureTypeJsdoc(comment.text);
      if (verdict.ok) {
        counts.pureType++;
        continue;
      }
      counts.jsdocProse++;
      problems.push({
        line,
        kind: "jsdoc-prose",
        text: comment.text,
        reason: verdict.residue === "" ? "JSDoc 块不含类型标签，也不含 why(ADR-NNN)，不属纯类型白名单" : "JSDoc 标签结构外残留说明文字（残余：" + verdict.residue + "）",
      });
      continue;
    }
    counts.explanatory++;
    problems.push({
      line,
      kind: "explanatory",
      text: comment.text,
      reason: "注释不属于三类白名单（行首机器标记 / 纯类型 JSDoc / why(ADR-NNN)），0.16 注释纪律判违规",
    });
  }
  return { ok: problems.length === 0, problems, counts };
}

/**
 * @param {{ files: Array<string | { filePath: string, sourceText: string }>, adrDir?: string }} spec
 * @returns {RepoCommentReport}
 */
export function evaluateRepoComments(spec) {
  /** @type {FileCommentReport[]} */
  const files = [];
  /** @type {RepoCommentProblem[]} */
  const allProblems = [];
  const counts = { total: 0, machine: 0, pureType: 0, why: 0, explanatory: 0, jsdocProse: 0, adrDangling: 0 };
  for (const entry of spec.files) {
    const filePath = typeof entry === "string" ? entry : entry.filePath;
    const sourceText = typeof entry === "string" ? readFileSync(entry, "utf8") : entry.sourceText;
    const report = evaluateComments(sourceText, filePath, { adrDir: spec.adrDir });
    files.push({ filePath, ok: report.ok, problems: report.problems, counts: report.counts });
    for (const problem of report.problems) {
      allProblems.push({ line: problem.line, kind: problem.kind, text: problem.text, reason: problem.reason, filePath });
    }
    counts.total += report.counts.total;
    counts.machine += report.counts.machine;
    counts.pureType += report.counts.pureType;
    counts.why += report.counts.why;
    counts.explanatory += report.counts.explanatory;
    counts.jsdocProse += report.counts.jsdocProse;
    counts.adrDangling += report.counts.adrDangling;
  }
  return { ok: allProblems.length === 0, files, problems: allProblems, counts };
}

export const COMMENT_POLICY_CONTRACT = Object.freeze({
  policy: "0.16",
  whitelist: ["machine-marker", "pure-type-jsdoc", "why-adr"],
  problemKinds: ["explanatory", "jsdoc-prose", "adr-dangling"],
  api: ["evaluateComments", "evaluateRepoComments"],
});
