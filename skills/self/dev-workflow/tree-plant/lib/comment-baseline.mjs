// 解释性注释基线（G8/G9，C6）：设计期快照 + 开发期语言解析比对，两态 API。
// 为什么按语言扫描而不是按行首文本匹配：`//` 与 `/* */` 会出现在字符串、模板正文、正则字面量里
//（"https://…" 是伪注释），注释数量类扫描器已被 F5 删除——基线比对只认真正的注释。扫描器按
// js/ts 词法状态机推进（字符串/模板/正则/注释/插值），正则与除法的分歧按语言规则判（上一记号
// 是运算符或关键字 → 正则；正则字面量不能含裸行终止符，跨行即回退按除法）；不确定的边界宁可
// 多报不漏报：块注释未终止按注释到文件尾提取，字符串等词法状态未终止红出声（该文件有语法错误）。
// 两态：① buildCommentBaseline 对文件清单提取解释性注释指纹清单（设计期；快照的存档落点 =
// 交付目录，读写由门禁接线完成，本模块不碰 run/）；② diffComments 对当前文件重新提取，与基线
// 按指纹多重集（同一指纹可多条，按条数比对——同文复制一条也算新增）比对：新增/修改的解释性
// 注释即违规清单（文件、行号、内容）；指令注释单独识别不违规（不误伤）；基线内注释被删除只
// 出声不拦截——G9 拦的是新增与修改，注释变少不是回归。
// 第一版支持 js/ts 系扩展名（SKILL.md 口径）；清单里其余扩展名返回 limitations（不红不绿但出声，
// 静默跳过等于未完成）。指令白名单第一版按前缀 + 形态收紧（见 DIRECTIVE_MATCHERS），已知边界：
// 恰好以指令记号开头的人类语句会被放行——这个方向取「不误伤指令」优先（验收判据：新增指令注释
// 样本 exit 0），漏报面登记在本文件头注释与枝报告。

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { regularFileCheck } from "./fs-guard.mjs";

/** 基线快照结构版本：比对入口只认同版本快照，跨版本一律红出声（损坏的基线不能当空基线假绿） */
export const COMMENT_BASELINE_VERSION = 1;

/** 第一版注释解析覆盖的扩展名（js/ts 系；其余登记 limitations） */
export const COMMENT_BASELINE_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];

const extOf = (p) => {
  if (typeof p !== "string") return "";
  const base = p.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
};

export function isCommentBaselineExtension(p) {
  return COMMENT_BASELINE_EXTENSIONS.includes(extOf(p));
}

/** 注释内容指纹：sha256(归一化文本，\r\n 归一为 \n)。同一文本出现在不同行指纹相同——注释
 *  原样挪行不算新增；同文复制出新的一条由多重集计数判为新增。 */
export function fingerprintCommentText(text) {
  return createHash("sha256").update(String(text).replace(/\r\n/g, "\n")).digest("hex");
}

// ---------- 指令注释白名单（第一版） ----------

// 单条匹配规则作用于「去掉注释记号后 trim 的文本」。收紧形态的理由：放宽到裸词前缀会把以
// 该词开头的人类语句误判成指令（漏报违规），带边界记号（- : 空格+规则名）已覆盖现实指令写法。
const DIRECTIVE_MATCHERS = [
  /^oe-exempt:[0-9]{8}:(wip|test|framework):/, // taiji 部署副本的 oe-assert.sh 机器豁免标记（声明行行尾，消费方 .githooks/oe-assert.sh）
  /^eslint(-|:|\b)/, // eslint-disable[-next-line] / eslint-enable / eslint-env / /* eslint 规则名 */
  /^@ts-/, // @ts-check / @ts-nocheck / @ts-expect-error / @ts-ignore
  /^tslint:(disable|enable)/,
  /^jshint(-|\b)/,
  /^jslint(-|\b)/,
  /^prettier-ignore\b/,
  /^biome-ignore\b/,
  /^deno-lint(-|\b)/, // deno-lint-ignore / deno-lint-ignore-file
  /^istanbul\s+ignore\b/,
  /^c8\s+ignore\b/,
  /^v8\s+ignore\b/,
  /^node:coverage\b/,
  /^snyk(-|\b)/,
  /^node\s+--/, // node 运行参数指令（任务口径：// node --）
  /^sourceMappingURL=/,
  /^sourceURL=/,
];
// /* global Foo */ 与 /* exported Foo */ 是 linter 作用域声明，规范形态只在块注释——收窄到块注释
// 防「global variables 一般指…」这类行注释文案被误伤。
const DIRECTIVE_BLOCK_ONLY = [/^global\s+[A-Za-z_$]/, /^exported\s+[A-Za-z_$]/];

function isDirectiveComment(kind, text, line) {
  if (kind === "line" && line === 1 && text.startsWith("#!")) return true; // shebang
  if (DIRECTIVE_MATCHERS.some((re) => re.test(text))) return true;
  if (kind === "block" && DIRECTIVE_BLOCK_ONLY.some((re) => re.test(text))) return true;
  return false;
}

// ---------- 词法扫描 ----------

const WORD_CHAR = /[A-Za-z0-9_$]/;
// 上一记号是这些关键字之一时，/ 应判为正则字面量起点（表达式位置）
const REGEX_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await", "extends",
]);

/** 单文件源码的注释提取（纯函数，不做文件 I/O）：返回 { comments, problems }。
 *  comments 每条 { line, endLine, kind: "line"|"block", text, directive }；text 为去掉注释记号后
 *  trim 的内容（块注释含内部换行）；line/endLine 1 起始。problems = 词法状态异常（未终止的
 *  字符串/块注释），调用方红出声。已知边界：JSX 文本节点里的 `//` 会被当注释（多报方向，
 *  同文本在基线也在时不产生违规）。 */
export function scanSourceComments(source) {
  const comments = [];
  const problems = [];
  if (typeof source !== "string") {
    problems.push("scanSourceComments 输入须为字符串源码文本");
    return { comments, problems };
  }
  const src = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const n = src.length;
  let i = 0;
  let line = 1;
  // 词法上下文栈：code = 普通代码，template = 模板字符串正文。`${` 向 code 压栈、配对 } 弹栈，
  // 插值里的字符串/注释/嵌套模板才能落到正确的状态。
  const stack = [{ t: "code", braceDepth: 0 }];
  const top = () => stack[stack.length - 1];
  // 上一有效记号（空白与注释不更新）：prev = 上一字符、prevWord = 上一标识符词，供 / 分歧判定；
  // postfix = 刚消费过后缀 ++/--（值已结束，下一个 / 是除法）
  let prev = "";
  let prevWord = "";
  let postfix = false;

  const regexAllowed = () => {
    if (postfix) return false;
    if (prev === "") return true;
    if ("([{,;=:!&|?+*/%<>~^".includes(prev)) return true;
    return REGEX_KEYWORDS.has(prevWord);
  };

  while (i < n) {
    const ch = src[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    const mode = top().t;

    if (mode === "template") {
      if (ch === "\\") {
        if (src[i + 1] === "\n") line += 1; // 行延续合法，行号照记
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        prev = "`";
        prevWord = "";
        i += 1;
        continue;
      }
      if (ch === "$" && src[i + 1] === "{") {
        stack.push({ t: "code", braceDepth: 0 });
        prev = "";
        prevWord = "";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // ---- code 模式 ----
    // 空白不是有效记号：只跳过，不动 prev/prevWord（/ 的正则与除法分歧按「上一有效记号」判，
    // 被「 = /」这类带空格的写法打断就误判了）
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (line === 1 && ch === "#" && src[i + 1] === "!") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") j += 1;
      comments.push({ line: 1, endLine: 1, kind: "line", text: src.slice(i, j).trim(), directive: true });
      i = j;
      prev = "";
      prevWord = "";
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const startLine = line;
      let j = i + 2;
      while (j < n && src[j] !== "\n") j += 1;
      const text = src.slice(i + 2, j).trim();
      comments.push({ line: startLine, endLine: startLine, kind: "line", text, directive: isDirectiveComment("line", text, startLine) });
      i = j;
      prev = "";
      prevWord = "";
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const startLine = line;
      let j = i + 2;
      let closed = false;
      while (j < n) {
        if (src[j] === "*" && src[j + 1] === "/") {
          closed = true;
          j += 2;
          break;
        }
        if (src[j] === "\n") line += 1;
        j += 1;
      }
      const text = src.slice(i + 2, closed ? j - 2 : j).trim();
      comments.push({ line: startLine, endLine: line, kind: "block", text, directive: isDirectiveComment("block", text, startLine) });
      if (!closed) problems.push(`第 ${startLine} 行起的块注释未终止（到文件尾）——按注释提取（宁可多报不漏报）；该文件存在语法错误`);
      i = j;
      prev = "";
      prevWord = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const c = src[j];
        if (c === "\\") {
          if (src[j + 1] === "\n") line += 1;
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          j += 1;
          break;
        }
        if (c === "\n") break; // js/ts 字符串不允许裸换行——按未终止处理，换行留给主循环记行号
        j += 1;
      }
      if (!closed) problems.push(`第 ${line} 行的字符串字面量未终止——视为已结束继续；该文件存在语法错误`);
      prev = quote;
      prevWord = "";
      i = j;
      continue;
    }
    if (ch === "`") {
      stack.push({ t: "template" });
      prev = "`";
      prevWord = "";
      i += 1;
      continue;
    }
    if (ch === "{") {
      top().braceDepth += 1;
      prev = "{";
      prevWord = "";
      i += 1;
      continue;
    }
    if (ch === "}") {
      const t = top();
      if (t.braceDepth > 0) t.braceDepth -= 1;
      else if (stack.length > 1) stack.pop(); // 插值结束，回到模板正文
      prev = "}";
      prevWord = "";
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-") {
      const dbl = ch === src[i + 1];
      // ++ / -- 紧跟值结尾记号（标识符、字面量、) ] }）是后缀自反：它之后的 / 是除法不是正则
      //（sum++ / 2 的 / 若误判为正则字面量会吞掉行尾注释，违反「宁可多报不漏报」）
      if (dbl && (WORD_CHAR.test(prev) || prev === ")" || prev === "]" || prev === "}" || prev === '"' || prev === "'" || prev === "`")) {
        postfix = true;
      } else {
        postfix = false;
      }
      prev = ch;
      prevWord = "";
      i += dbl ? 2 : 1;
      continue;
    }
    if (ch === "/") {
      if (!postfix && regexAllowed()) {
        // 按正则字面量尝试：到未转义且不在字符类内的 /；正则字面量不能含裸行终止符（转义也不行），
        // 遇裸换行即判定不是正则、回退按除法——不会吞掉后面的行注释
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const c = src[j];
          if (c === "\\") {
            if (src[j + 1] === "\n") break;
            j += 2;
            continue;
          }
          if (c === "\n") break;
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (closed) {
          prev = "/";
          prevWord = "";
          i = j;
          continue;
        }
      }
      prev = "/";
      prevWord = "";
      i += 1;
      continue;
    }
    if (WORD_CHAR.test(ch)) {
      prevWord = WORD_CHAR.test(prev) ? prevWord + ch : ch;
      prev = ch;
      i += 1;
      continue;
    }
    prev = ch;
    prevWord = "";
    i += 1;
  }
  return { comments, problems };
}

// ---------- 设计期快照 ----------

const describe = (v) => {
  if (v === undefined) return "undefined";
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

const limitationEntry = (path) => ({
  path,
  reason: `扩展名 .${extOf(path) || "(无)"} 不在本版注释解析范围（js/ts 系：${COMMENT_BASELINE_EXTENSIONS.map((e) => `.${e}`).join(" ")}）——不红不绿但出声（G9 第一版口径）`,
});

function readSource(path, cwd) {
  const abs = join(cwd, path);
  const chk = regularFileCheck(abs);
  if (!chk.ok) return { error: { code: chk.code, message: chk.message } };
  try {
    return { source: readFileSync(abs, "utf8") };
  } catch (err) {
    return { error: err };
  }
}

/** 设计期快照：对文件清单逐个提取解释性注释（指令注释不进基线），返回可 JSON 化的基线对象
 *  { version, files: [{ path, comments: [{ line, endLine, kind, text, fingerprint }] }], limitations,
 *  problems, notices }。files = 仓库相对路径数组（lockedGlobs/testGlobs 命中集或调用方清单），
 *  cwd = 任务仓根（相对路径按它解析）。快照的存档落点 = 交付目录：调用方把返回对象落盘，
 *  本模块只做提取（C6 口径）。读不到的文件红出声——基线必须提全，静默跳过等于基线残缺。 */
export function buildCommentBaseline({ files, cwd = process.cwd() } = {}) {
  const problems = [];
  const notices = [];
  const outFiles = [];
  const limitations = [];
  if (!Array.isArray(files)) {
    problems.push(`buildCommentBaseline 的 files 须为路径数组，收到 ${describe(files)}`);
    return { version: COMMENT_BASELINE_VERSION, files: outFiles, limitations, problems, notices };
  }
  const seen = new Set();
  for (const path of files) {
    if (typeof path !== "string" || path.trim() === "") {
      problems.push(`files 条目须为非空字符串路径，收到 ${describe(path)}`);
      continue;
    }
    if (seen.has(path)) {
      notices.push(`文件清单含重复条目：${path}（已去重）`);
      continue;
    }
    seen.add(path);
    if (!isCommentBaselineExtension(path)) {
      limitations.push(limitationEntry(path));
      continue;
    }
    const r = readSource(path, cwd);
    if (r.error !== undefined) {
      problems.push(`基线提取读取失败：${path}（${r.error?.message ?? r.error}）——设计期基线必须提全，读不到的文件不能静默跳过`);
      continue;
    }
    const { comments, problems: scanProblems } = scanSourceComments(r.source);
    for (const p of scanProblems) problems.push(`${path}：${p}`);
    outFiles.push({
      path,
      comments: comments
        .filter((c) => !c.directive)
        .map((c) => ({ line: c.line, endLine: c.endLine, kind: c.kind, text: c.text, fingerprint: fingerprintCommentText(c.text) })),
    });
  }
  return { version: COMMENT_BASELINE_VERSION, files: outFiles, limitations, problems, notices };
}

// ---------- 开发期比对 ----------

/** 开发期比对：当前文件清单重新提取，与基线按指纹多重集比对。返回
 *  { violations, removed, directives, limitations, problems, notices }。
 *  violations = 新增/修改的解释性注释（G9 门禁报红对象，R1 读法 B：报红 + 实现代理移除），
 *  每条 { file, line, endLine, kind: "新增"|"修改", text }；修改的配对口径：先按同行同类精确配对
 *  （原地改写），再按 ±3 行同类就近配对（挪行改写）——配对只影响违规叫新增还是叫修改，
 *  两条路径都判违规，配错不改变红绿。removed = 基线有当前无（出声不拦截）；directives =
 *  当前文件里的指令注释（工具指令不进基线不拦截，出声供人审）；基线外文件与基线文件被删
 *  出 notice（新增文件的范围核对归任务根范围门禁，文件级删除由哈希门禁管）。 */
export function diffComments({ baseline, files, cwd = process.cwd() } = {}) {
  const violations = [];
  const removed = [];
  const directives = [];
  const limitations = [];
  const problems = [];
  const notices = [];
  const shapeError = (msg) => {
    problems.push(msg);
    return { violations, removed, directives, limitations, problems, notices };
  };
  if (baseline === null || typeof baseline !== "object" || Array.isArray(baseline)) {
    return shapeError(`注释基线快照形态不符（${describe(baseline)}）——传入 buildCommentBaseline 的返回值（经交付目录存档读回）`);
  }
  if (baseline.version !== COMMENT_BASELINE_VERSION) {
    problems.push(`注释基线快照版本不符：version=${describe(baseline.version ?? null)}，本模块只认 ${COMMENT_BASELINE_VERSION}——用当前版本的 buildCommentBaseline 重新出基线`);
  }
  if (!Array.isArray(baseline.files)) {
    return shapeError("注释基线快照缺 files 数组——基线存档损坏或形态不符，比对拒绝进行（损坏的基线不能当空基线假绿）");
  }
  for (const [idx, f] of baseline.files.entries()) {
    if (f === null || typeof f !== "object" || typeof f.path !== "string" || !Array.isArray(f.comments)) {
      problems.push(`基线快照 files[${idx}] 形态不符（须 { path, comments: [...] }）：${describe(f)}`);
    }
  }
  if (!Array.isArray(files)) {
    return shapeError(`diffComments 的 files 须为路径数组，收到 ${describe(files)}`);
  }

  const baseByPath = new Map(
    baseline.files
      .filter((f) => f !== null && typeof f === "object" && typeof f.path === "string" && Array.isArray(f.comments))
      .map((f) => [f.path, f]),
  );
  const seen = new Set();
  for (const path of files) {
    if (typeof path !== "string" || path.trim() === "") {
      problems.push(`files 条目须为非空字符串路径，收到 ${describe(path)}`);
      continue;
    }
    if (seen.has(path)) {
      notices.push(`当前文件清单含重复条目：${path}（已去重）`);
      continue;
    }
    seen.add(path);
    if (!isCommentBaselineExtension(path)) {
      limitations.push(limitationEntry(path));
      continue;
    }
    const baseEntry = baseByPath.get(path);
    if (!baseEntry) {
      notices.push(`${path} 不在注释基线内——基线保护只覆盖设计期清单（新增文件的范围核对归任务根范围门禁）`);
      continue;
    }
    const r = readSource(path, cwd);
    if (r.error !== undefined) {
      if (r.error?.code === "ENOENT") {
        notices.push(`基线文件已删除：${path}——注释比对跳过该文件（文件级删除由范围与哈希门禁管，不在此红）`);
      } else {
        problems.push(`比对读取失败：${path}（${r.error?.message ?? r.error}）`);
      }
      continue;
    }
    const { comments, problems: scanProblems } = scanSourceComments(r.source);
    for (const p of scanProblems) problems.push(`${path}：${p}`);
    const curAll = comments.map((c) => ({ ...c, fingerprint: fingerprintCommentText(c.text) }));
    for (const c of curAll) {
      if (c.directive) directives.push({ file: path, line: c.line, kind: c.kind, text: c.text });
    }
    const curExpl = curAll.filter((c) => !c.directive);

    // 指纹多重集消去：同文注释（含挪行）先消掉，剩下的当前条目 = 基线没有的，剩下的基线条目 = 当前没有的
    const baseCounts = new Map();
    for (const c of baseEntry.comments) baseCounts.set(c.fingerprint, (baseCounts.get(c.fingerprint) ?? 0) + 1);
    const unpairedCur = [];
    for (const c of curExpl) {
      const k = c.fingerprint;
      if ((baseCounts.get(k) ?? 0) > 0) baseCounts.set(k, baseCounts.get(k) - 1);
      else unpairedCur.push(c);
    }
    const unpairedBase = [];
    {
      const taken = new Map();
      for (const c of baseEntry.comments) {
        const still = baseCounts.get(c.fingerprint) ?? 0;
        const got = taken.get(c.fingerprint) ?? 0;
        if (got < still) {
          taken.set(c.fingerprint, got + 1);
          unpairedBase.push(c);
        }
      }
    }

    // 修改配对（第一轮同行同类 → 第二轮 ±3 行同类就近），只影响违规的叫法
    const usedBase = new Set();
    const pairedCur = new Map();
    for (const c of unpairedCur) {
      for (let idx = 0; idx < unpairedBase.length; idx++) {
        const b = unpairedBase[idx];
        if (!usedBase.has(idx) && b.kind === c.kind && b.line === c.line) {
          usedBase.add(idx);
          pairedCur.set(c, b);
          break;
        }
      }
    }
    for (const c of unpairedCur) {
      if (pairedCur.has(c)) continue;
      let best = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let idx = 0; idx < unpairedBase.length; idx++) {
        if (usedBase.has(idx)) continue;
        const b = unpairedBase[idx];
        if (b.kind !== c.kind) continue;
        const d = Math.abs(b.line - c.line);
        if (d <= 3 && d < bestDist) {
          best = idx;
          bestDist = d;
        }
      }
      if (best >= 0) {
        usedBase.add(best);
        pairedCur.set(c, unpairedBase[best]);
      }
    }
    for (const c of unpairedCur) {
      violations.push({ file: path, line: c.line, endLine: c.endLine, kind: pairedCur.has(c) ? "修改" : "新增", text: c.text });
    }
    for (let idx = 0; idx < unpairedBase.length; idx++) {
      if (!usedBase.has(idx)) {
        const b = unpairedBase[idx];
        removed.push({ file: path, line: b.line, text: b.text });
      }
    }
  }
  const orderOf = new Map(files.filter((p) => typeof p === "string").map((p, i) => [p, i]));
  const byOrder = (a, b) =>
    (orderOf.get(a.file) ?? 0) !== (orderOf.get(b.file) ?? 0)
      ? (orderOf.get(a.file) ?? 0) - (orderOf.get(b.file) ?? 0)
      : a.line - b.line;
  violations.sort(byOrder);
  removed.sort(byOrder);
  return { violations, removed, directives, limitations, problems, notices };
}
