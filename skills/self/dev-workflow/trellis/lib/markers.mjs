const CANDIDATE_MARKER = /@candidate[ \t]+trellis:([^\s*/]+)/;
const CASE_ID_MARKER = /trellis-case:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;
const ANNOTATION_MARKER = /trellis-annotation:/;
const PURE_TYPE_TAGS = ["@param", "@returns", "@type", "@typedef"];
const REGEX_ALLOWED_KEYWORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const IDENT_CHAR = /[A-Za-z0-9_$]/;

/** @typedef {{ start: number; text: string }} CommentToken */

/**
 * @param {string} sourceText
 * @returns {CommentToken[]}
 */
function scanComments(sourceText) {
  /** @type {CommentToken[]} */
  const comments = [];
  const n = sourceText.length;

  /**
   * @param {number} from
   * @param {boolean} stopAtBrace
   * @returns {number}
   */
  function scanCode(from, stopAtBrace) {
    let prev = "";
    let prevKind = "";
    let depth = 0;
    let i = from;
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
        i = skipString(i, c);
        prev = c === '"' ? '""' : "''";
        prevKind = "string";
        continue;
      }
      if (c === "`") {
        i = scanTemplate(i);
        prev = "`";
        prevKind = "template";
        continue;
      }
      if (c === "/") {
        if (regexAllowed()) {
          i = skipRegex(i);
          prev = "/re/";
          prevKind = "string";
        } else {
          prev = "/";
          prevKind = "punct";
          i++;
        }
        continue;
      }
      if (c === "{") {
        depth++;
        prev = "{";
        prevKind = "punct";
        i++;
        continue;
      }
      if (c === "}") {
        if (stopAtBrace && depth === 0) return i;
        depth = Math.max(0, depth - 1);
        prev = "}";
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
    return n;

    /**
     * @returns {boolean}
     */
    function regexAllowed() {
      if (prev === "") return true;
      if (prevKind === "ident") return REGEX_ALLOWED_KEYWORDS.has(prev);
      if (prevKind === "string" || prevKind === "template") return false;
      return prev !== ")" && prev !== "]" && prev !== "++" && prev !== "--";
    }
  }

  /**
   * @param {number} startOfBacktick
   * @returns {number}
   */
  function scanTemplate(startOfBacktick) {
    let i = startOfBacktick + 1;
    while (i < n) {
      const c = sourceText[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") return i + 1;
      if (c === "$" && sourceText[i + 1] === "{") {
        i = scanCode(i + 2, true) + 1;
        continue;
      }
      i++;
    }
    return n;
  }

  /**
   * @param {number} start
   * @param {string} quote
   * @returns {number}
   */
  function skipString(start, quote) {
    let i = start + 1;
    while (i < n) {
      const c = sourceText[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") return Math.min(i + 1, n);
      i++;
    }
    return n;
  }

  /**
   * @param {number} start
   * @returns {number}
   */
  function skipRegex(start) {
    let i = start + 1;
    let inClass = false;
    while (i < n) {
      const c = sourceText[i];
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
        while (i < n && /[a-z]/.test(sourceText[i])) i++;
        return i;
      }
      if (c === "\n") return i + 1;
      i++;
    }
    return n;
  }

  const bodyStart = sourceText.startsWith("#!") ? sourceText.indexOf("\n") + 1 : 0;
  scanCode(bodyStart, false);
  return comments;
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
 * @returns {boolean}
 */
function isPureTypeJsdoc(text) {
  if (!text.startsWith("/**")) return false;
  const contentLines = text
    .slice(3, text.endsWith("*/") ? -2 : text.length)
    .split("\n")
    .map((line) => line.replace(/^\s*\*?/, "").trim())
    .filter((line) => line.length > 0);
  return contentLines.length > 0 && contentLines.every((line) => isTypeAnnotationLine(line));
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function isTypeAnnotationLine(line) {
  const candidates = PURE_TYPE_TAGS.filter((candidate) => line.startsWith(candidate) && (line.length === candidate.length || /\s/.test(line[candidate.length])));
  const tag = candidates.sort((a, b) => b.length - a.length)[0];
  if (!tag) return false;
  let rest = line.slice(tag.length).trim();
  rest = rest.replace(/^\{[^}]*\}/, "").trim();
  rest = rest.replace(/^\[[A-Za-z0-9_$]+\]/, "").trim();
  rest = rest.replace(/^[A-Za-z0-9_$]+/, "").trim();
  return !/[\u4e00-\u9fff]{3,}/.test(rest) && !/[A-Za-z]{4,}/.test(rest);
}

/** @typedef {import('./types.d.ts').CandidateCode} CandidateCode */
/** @typedef {import('./types.d.ts').CandidateMarker} CandidateMarker */

/**
 * 识别候选标记节点（I1.14 / I3.14：标记形态 + candidateId 或候选集[]）。
 * @param {string} sourceText
 * @param {string} file
 * @returns {Promise<Array<{ file: string; line: number; text: string; candidateMarker: CandidateMarker }>>}
 */
export async function scanCandidateMarkers(sourceText, file) {
  /** @type {Array<{ file: string; line: number; text: string; candidateMarker: CandidateMarker }>} */
  const found = [];
  for (const comment of scanComments(sourceText)) {
    const matched = comment.text.match(CANDIDATE_MARKER);
    if (!matched) continue;
    const ids = matched[1].split(",").map((id) => id.trim()).filter((id) => id.length > 0);
    /** @type {CandidateMarker} */
    const marker = { markerForm: "JSDoc 形态" };
    if (ids.length > 1) marker.candidateSet = ids;
    else marker.candidateId = ids[0];
    found.push({ file, line: lineOf(sourceText, comment.start), text: comment.text, candidateMarker: marker });
  }
  return found;
}

/**
 * 识别 caseId 标记（永久 caseId 与骨架链接）。
 * @param {string} sourceText
 * @param {string} file
 * @returns {Promise<Array<{ caseId: string; file: string; line: number }>>}
 */
export async function scanCaseIdMarkers(sourceText, file) {
  /** @type {Array<{ caseId: string; file: string; line: number }>} */
  const found = [];
  for (const comment of scanComments(sourceText)) {
    const matched = comment.text.match(CASE_ID_MARKER);
    if (matched) found.push({ caseId: matched[1], file, line: lineOf(sourceText, comment.start) });
  }
  return found;
}

/**
 * 取解释性注释集（注释基线，I1.4；去掉非解释性注释）。
 * @param {string} sourceText
 * @returns {Promise<string[]>}
 */
export async function collectInterpreterComments(sourceText) {
  return scanComments(sourceText)
    .filter((comment) => !CANDIDATE_MARKER.test(comment.text))
    .filter((comment) => !CASE_ID_MARKER.test(comment.text))
    .filter((comment) => !ANNOTATION_MARKER.test(comment.text))
    .filter((comment) => !isPureTypeJsdoc(comment.text))
    .map((comment) => comment.text);
}

const MARKERS_CONTRACT = Object.freeze({ node: "N3", stage: 2, api: ["scanCandidateMarkers", "scanCaseIdMarkers", "collectInterpreterComments"] });
