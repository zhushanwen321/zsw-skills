// 0.16「代码即设计」工作包 W6：case 记录唯一生成链（规格 §3.6 字段来源表、§4.2 9a 判据 1）。
// 三个导出：extractCaseMeta（静态 AST 读 CASE_META，不执行模块）→ buildCaseRecords（9 必填字段
// 逐字段组装，纯内存）→ syncCases（全量内存预演，dryRun:false 且 ok 才经 appendRecord("Case") 落盘）。
// 集成边界：cli 子命令接线、schema/case.json 加 candidateId 字段、records.mjs 复合主键路径归集成
// 工作包；本模块只新建，不改任何既有文件，case 记录写盘只走 appendRecord("Case") 单一通道（R-5）。
// 候选共存期编码（规格 §3.6 第 4 条）：case 记录主键 = (candidateId, caseId)。当前 records.mjs 的
// Case 落盘路径按 caseId 单键派生（records/cases/<caseId>.json），同 caseId 的两条候选记录会落同一
// 文件互覆——本模块把复合键编码进记录 caseId 字段（"<candidateId>__<caseId>"，schema 的 caseId
// pattern 允许），落盘文件名即规格要求的 records/cases/<candidateId>__<caseId>.json。永久 meta 键
// 保存在 caseIdMarker.astLocator.name（机器定位 = 元数据表模块 + caseId 键），候选维度同时落记录
// 顶层 candidateId 字段（case.json 未声明 additionalProperties:false，集成包补字段声明后语义无缝
// 衔接）。候选清理后条目无 candidateId → 纯 caseId 正式记录，state 初始 已登记（规格 §3.6 第 4 条）。

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { jsTsAdapter, resolveTypescript } from "./languages/js-ts.mjs";
import { appendRecord, readRecords, validateRecord } from "./records.mjs";

/** @typedef {import("./language-adapter.mjs").LanguageAdapter} LanguageAdapter */

const CASE_META_NAME = "CASE_META";
// schema/case.json 的 caseId pattern 原样（集成包改 schema 前后一致）
const CASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// 候选 id 与 structure-rep.mjs 的 CANDIDATE_ID_PATTERN 同式
const CANDIDATE_ID_PATTERN = /^[a-z][a-z0-9]{0,15}$/;
// 单选模式串的取词来源：it / test 标题（describe 只作容器，不作单选词源）
const TEST_FN_NAMES = new Set(["it", "test"]);
const SCOPES = new Set(["节点内", "跨节点", "端到端"]);
// order 派生（§3.6：端到端 = 30，跨节点 = 20，节点内 = 10；同 scope 内按元数据声明顺序给次序号）
const SCOPE_ORDER = /** @type {Record<string, number>} */ ({ "节点内": 10, "跨节点": 20, "端到端": 30 });
const INITIAL_STATE = "已登记";

/**
 * CASE_META 条目（extractCaseMeta 产出，buildCaseRecords 消费）。
 * @typedef {object} CaseMetaEntry
 * @property {string} caseId 元数据表键（永久 case 身份）
 * @property {string} file 元数据表所在文件（调用方给定路径形态原样保留）
 * @property {number} line 条目对象起始行（1 起）
 * @property {number} lineCount 条目对象行跨度
 * @property {Record<string, unknown>} fields 条目字面量字段（规格形态：file / test / scope /
 *   requirementIds；扩展位：symbols 骨架符号闭包、nodeId、candidateId、runner）
 * @property {string} [resolvedTitle] 定位到的 it / test 完整标题（syncCases 回填；缺省时 command
 *   以 fields.test 前缀作单选模式）
 */

/**
 * 静态解析 CASE_META 元数据表（规格 §3.6：纯字面量常量，静态 AST 可读，不执行模块）。
 * 支持对象映射形态（键 = caseId）与对象数组形态（条目 caseId 字符串字段 = caseId）。
 * @param {string[]} sourceFiles 待扫描源文件（相对 repoDir 或绝对路径；给定的路径形态原样进 entry.file）
 * @param {{ repoDir?: string }} [options] repoDir 兼作 typescript 解析基准目录（模块解析从它起走，缺省取首文件所在目录）
 * @returns {{ entries: CaseMetaEntry[]; problems: string[] }} problems 非空 = 判红（重复 caseId、
 *   非字面量、文件读不到等）；无 CASE_META 的文件静默跳过（扫描集允许含非用例文件）
 */
export function extractCaseMeta(sourceFiles, options = {}) {
  if (!Array.isArray(sourceFiles) || sourceFiles.length === 0) {
    throw new Error("参数错误：extractCaseMeta 的 sourceFiles 须为非空文件列表；恢复动作：传待扫描源文件路径（相对 repoDir 或绝对路径）");
  }
  const anchor = typeof options.repoDir === "string" && options.repoDir.length > 0 ? options.repoDir : dirname(resolve(String(sourceFiles[0])));
  const { ts } = resolveTypescript(anchor);
  /** @type {CaseMetaEntry[]} */
  const entries = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, { caseId: string; candidateId: string; files: string[] }>} */
  const caseIdFiles = new Map();
  for (const file of sourceFiles) {
    const given = String(file);
    const abs = resolve(String(anchor), given);
    let text;
    try {
      text = readFileSync(abs, "utf8");
    } catch (cause) {
      problems.push("文件读不到：" + given + "：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = sourceFiles 传已落盘源文件路径");
      continue;
    }
    const sourceFile = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
    const statement = findCaseMetaStatement(ts, sourceFile);
    if (statement.duplicate) problems.push("重复的 CASE_META 声明：" + given + "；恢复动作 = 每个文件至多一个 CASE_META 常量");
    if (statement.node === null) continue;
    const declaration = statement.node.declarationList.declarations.find((/** @type {any} */ decl) => ts.isIdentifier(decl.name) && decl.name.escapedText === CASE_META_NAME);
    collectCaseMetaEntries(ts, declaration?.initializer ?? null, sourceFile, given, entries, problems, caseIdFiles);
  }
  for (const slot of caseIdFiles.values()) {
    if (slot.files.length > 1) {
      const context = slot.candidateId !== "" ? "（候选 " + slot.candidateId + "）" : "";
      problems.push("重复 caseId：" + slot.caseId + context + "（" + slot.files.join(" / ") + "）；恢复动作 = 键即永久身份，同候选上下文内全局唯一，去掉多余声明只留一处");
    }
  }
  return { entries, problems };
}

/**
 * 找顶层 const CASE_META 声明（export 与否都收；一文件至多一个）。
 * @param {any} ts
 * @param {any} sourceFile
 * @returns {{ node: any; duplicate: boolean }}
 */
function findCaseMetaStatement(ts, sourceFile) {
  /** @type {any} */
  let found = null;
  let duplicate = false;
  ts.forEachChild(sourceFile, (/** @type {any} */ node) => {
    if (!ts.isVariableStatement(node)) return;
    for (const decl of node.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.escapedText !== CASE_META_NAME) continue;
      if (found === null) found = node;
      else duplicate = true;
    }
  });
  return { node: found, duplicate };
}

/**
 * 从 CASE_META 初始化式收条目（对象映射 / 对象数组两形态；条目值必须是纯对象字面量）。
 * @param {any} ts
 * @param {any} initializer
 * @param {any} sourceFile
 * @param {string} file
 * @param {CaseMetaEntry[]} entries
 * @param {string[]} problems
 * @param {Map<string, { caseId: string; candidateId: string; files: string[] }>} caseIdFiles
 * @returns {void}
 */
function collectCaseMetaEntries(ts, initializer, sourceFile, file, entries, problems, caseIdFiles) {
  const object = unwrapLiteralWrapper(ts, initializer);
  /** @type {Array<{ caseId: string | null; value: any; line: number; lineCount: number }>} */
  const rawEntries = [];
  if (object !== null && ts.isObjectLiteralExpression(object)) {
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property)) {
        problems.push("非字面量：" + file + " " + CASE_META_NAME + " 含非 PropertyAssignment 成员（展开 / 访问器 / 方法不是字面量）；恢复动作 = CASE_META 只收键值对字面量");
        continue;
      }
      const key = propertyNameText(ts, property.name, sourceFile, problems, file + " " + CASE_META_NAME);
      if (key === null) continue;
      rawEntries.push({ caseId: key, value: property.initializer, ...spanOf(ts, property.initializer, sourceFile) });
    }
  } else if (object !== null && ts.isArrayLiteralExpression(object)) {
    for (const element of object.elements) {
      rawEntries.push({ caseId: null, value: element, ...spanOf(ts, element, sourceFile) });
    }
  } else {
    problems.push("CASE_META 非字面量：" + file + "（初始化式必须是对象或数组字面量，静态 AST 可读、不执行模块）；恢复动作 = 按规格 §3.6 形态写纯字面量常量");
    return;
  }
  for (const raw of rawEntries) {
    const at = file + " " + CASE_META_NAME + (raw.caseId !== null ? "[\"" + raw.caseId + "\"]" : "[]");
    const extracted = literalValue(ts, raw.value, sourceFile, problems, at);
    if (!extracted.ok || extracted.value === null || typeof extracted.value !== "object" || Array.isArray(extracted.value)) {
      if (extracted.ok) problems.push("非字面量：" + at + "（条目必须是纯对象字面量）；恢复动作 = 每条目按规格 §3.6 形态收 file / test / scope / requirementIds 字面量字段");
      continue;
    }
    const fields = /** @type {Record<string, unknown>} */ (extracted.value);
    const caseId = raw.caseId ?? (typeof fields.caseId === "string" && fields.caseId.length > 0 ? fields.caseId : null);
    if (caseId === null) {
      problems.push("条目缺 caseId：" + at + "（数组形态条目须带 caseId 字符串字面量字段）；恢复动作 = 条目补 caseId 字面量或改对象映射形态");
      continue;
    }
    if (!CASE_ID_PATTERN.test(caseId)) {
      problems.push("caseId 不合法：" + caseId + "（" + at + "；须匹配 schema pattern ^[A-Za-z0-9][A-Za-z0-9._-]*$）；恢复动作 = 换合法键（UUID 或等价稳定标识）");
      continue;
    }
    // 候选共存期同 caseId 跨候选文件是合法形态（主键 = (candidateId, caseId)），重复判定按候选上下文分组
    const dupKey = caseId + "::" + (typeof fields.candidateId === "string" ? fields.candidateId : "");
    const slot = caseIdFiles.get(dupKey) ?? { caseId, candidateId: typeof fields.candidateId === "string" ? fields.candidateId : "", files: [] };
    slot.files.push(file);
    caseIdFiles.set(dupKey, slot);
    entries.push({ caseId, file, line: raw.line, lineCount: raw.lineCount, fields });
  }
}

/**
 * 剥字面量包装（as const / 类型断言 / satisfies / 括号），露出内层表达式。
 * @param {any} ts
 * @param {any} node
 * @returns {any} 无可剥内层时原样返回；输入 null 返回 null
 */
function unwrapLiteralWrapper(ts, node) {
  let current = node;
  while (current !== null && current !== undefined && (ts.isAsExpression(current) || ts.isTypeAssertionExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current))) {
    current = current.expression;
  }
  return current ?? null;
}

/**
 * 属性键静态文本（标识符 / 字符串 / 数字字面量；计算属性键判非字面量）。
 * @param {any} ts
 * @param {any} name
 * @param {any} sourceFile
 * @param {string[]} problems
 * @param {string} at 问题定位前缀（文件 + CASE_META 路径）
 * @returns {string | null}
 */
function propertyNameText(ts, name, sourceFile, problems, at) {
  const K = ts.SyntaxKind;
  if (name !== null && name !== undefined) {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return String(name.escapedText ?? name.text);
    if (name.kind === K.ComputedPropertyName) {
      problems.push("非字面量：" + at + " 计算属性键（键须静态可读）；恢复动作 = 键改字符串字面量");
      return null;
    }
  }
  problems.push("非字面量：" + at + " 不支持的属性键形态；恢复动作 = 键改标识符或字符串字面量");
  return null;
}

/**
 * 纯字面量求值（字符串 / 数字 / 布尔 / null / 数组 / 纯对象，逐层只收字面量；
 * 标识符引用、调用、带替换模板等须执行模块才能求值，静态链一律判非字面量）。
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @param {string[]} problems
 * @param {string} at 问题定位前缀
 * @returns {{ ok: boolean; value: unknown }}
 */
function literalValue(ts, node, sourceFile, problems, at) {
  const unwrapped = unwrapLiteralWrapper(ts, node);
  if (unwrapped === null) return { ok: false, value: null };
  const K = ts.SyntaxKind;
  if (ts.isStringLiteral(unwrapped) || unwrapped.kind === K.NoSubstitutionTemplateLiteral) return { ok: true, value: String(unwrapped.text) };
  if (ts.isNumericLiteral(unwrapped)) return { ok: true, value: Number(unwrapped.text) };
  if (unwrapped.kind === K.TrueKeyword) return { ok: true, value: true };
  if (unwrapped.kind === K.FalseKeyword) return { ok: true, value: false };
  if (unwrapped.kind === K.NullKeyword) return { ok: true, value: null };
  if (ts.isArrayLiteralExpression(unwrapped)) {
    /** @type {unknown[]} */
    const items = [];
    for (const element of unwrapped.elements) {
      const item = literalValue(ts, element, sourceFile, problems, at + "[]");
      if (!item.ok) return { ok: false, value: null };
      items.push(item.value);
    }
    return { ok: true, value: items };
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const property of unwrapped.properties) {
      if (!ts.isPropertyAssignment(property)) {
        problems.push("非字面量：" + at + " 含非 PropertyAssignment 成员（展开 / 访问器 / 方法不是字面量）；恢复动作 = 只收键值对字面量");
        return { ok: false, value: null };
      }
      const key = propertyNameText(ts, property.name, sourceFile, problems, at);
      if (key === null) return { ok: false, value: null };
      const value = literalValue(ts, property.initializer, sourceFile, problems, at + "." + key);
      if (!value.ok) return { ok: false, value: null };
      out[key] = value.value;
    }
    return { ok: true, value: out };
  }
  problems.push("非字面量：" + at + "（只收字符串 / 数字 / 布尔 / null / 数组 / 纯对象字面量）；恢复动作 = 值改纯字面量，静态读不执行模块");
  return { ok: false, value: null };
}

/**
 * AST 节点行跨度（1 起行号）。
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @returns {{ line: number; lineCount: number }}
 */
function spanOf(ts, node, sourceFile) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { line: start, lineCount: end - start + 1 };
}

/**
 * 按规格 §3.6 字段来源表逐字段组装 case 记录（9 必填 + candidateId 维度；纯内存，不写盘）。
 * 字段来源：caseId = CASE_META 键（候选共存期编码 "<candidateId>__<caseId>"，见文件头）；
 * caseIdMarker = 元数据表机器定位（file + CASE_META 导出名 + 条目键 + 元数据文件内容指纹）；
 * scope / requirementIds = 元数据条目声明；nodeId = fields.nodeId 显式，或 fields.symbols 经
 * nodes（清单项符号 → 节点 id 映射，冻结清单快照形态）推导（节点内须恰 1 节点、跨节点须 ≥ 2
 * 节点，端到端免 nodeId）；order = scope 基数（节点内 10 / 跨节点 20 / 端到端 30）+ 同 scope 内
 * 元数据声明序号；command = adapter.testSelectCommand(runner, 条目 file, 定位标题) 拼接；runner
 * 取条目 fields.runner，缺省取适配层首个声明 runner；estimatedMs = estimatedMsMap[纯 caseId]
 * （终审认可值，缺则红并报缺哪个 caseId）；state = 已登记（初态）；shellAuthors = 传入宿主记录。
 * @param {{
 *   metaEntries: CaseMetaEntry[];
 *   scanResult?: { markers?: Array<{ symbol?: unknown }> } | null;
 *   nodes?: Record<string, unknown> | null;
 *   estimatedMsMap?: Record<string, unknown> | null;
 *   shellAuthors?: Array<Record<string, unknown>>;
 *   repoDir?: string;
 *   runDir?: string;
 *   adapter?: LanguageAdapter;
 * }} input runDir 为集成包诊断上下文预留位（本模块不读不写 runDir）
 * @returns {{ records: Array<Record<string, unknown>>; problems: string[] }} 判红条目不产记录，
 *   问题全量收集（全量预演后统一裁决，不边算边写）
 */
export function buildCaseRecords(input) {
  const adapter = input.adapter ?? jsTsAdapter;
  /** @type {string[]} */
  const problems = [];
  /** @type {Array<Record<string, unknown>>} */
  const records = [];
  const nodes = input.nodes ?? {};
  const markerSymbols = new Set((Array.isArray(input.scanResult?.markers) ? input.scanResult.markers : []).map((/** @type {{ symbol?: unknown }} */ marker) => String(marker.symbol)));
  const declaredRunners = Array.isArray(adapter.testRunners) && adapter.testRunners.length > 0 ? adapter.testRunners : null;
  const defaultRunner = declaredRunners !== null ? String(declaredRunners[0].id) : null;
  /** @type {Map<string, string>} */
  const metaTextCache = new Map();
  /** @type {Record<string, number>} */
  const scopeSeq = { "节点内": 0, "跨节点": 0, "端到端": 0 };
  if (!Array.isArray(input.shellAuthors) || input.shellAuthors.length === 0) {
    problems.push("shellAuthors 缺失（须 ≥ 1 条宿主会话记录）；恢复动作 = 传骨架作者记录（宿主从派发回执复制，格式 { platform, sessionId }，不手填）");
  }
  for (const [index, author] of (input.shellAuthors ?? []).entries()) {
    const platform = typeof author?.platform === "string" ? author.platform : "";
    if ((platform !== "pi" && platform !== "zcode") || typeof author?.sessionId !== "string" || author.sessionId.length === 0) {
      problems.push("shellAuthors[" + String(index) + "] 非法（platform 须 pi / zcode，sessionId 须非空字符串）；恢复动作 = 宿主从派发回执复制会话身份");
    }
  }
  for (const entry of input.metaEntries) {
    const caseId = typeof entry.caseId === "string" ? entry.caseId : "";
    const fields = (entry.fields ?? /** @type {Record<string, unknown>} */ ({}));
    /** @type {string[]} */
    const entryProblems = [];
    const candidateId = typeof fields.candidateId === "string" && fields.candidateId.length > 0 ? fields.candidateId : "";
    if (candidateId !== "" && !CANDIDATE_ID_PATTERN.test(candidateId)) {
      entryProblems.push("candidateId 不合法：" + candidateId + "（须匹配 ^[a-z][a-z0-9]{0,15}$，与登记候选集 C 同式）");
    }
    if (!CASE_ID_PATTERN.test(caseId)) entryProblems.push("caseId 不合法：" + caseId + "（须匹配 schema pattern）");
    const file = typeof fields.file === "string" && fields.file.length > 0 ? fields.file : "";
    if (file === "") entryProblems.push("缺字段 file（规格 §3.6 来源表：关联规格测试路径）");
    const testPrefix = typeof fields.test === "string" && fields.test.length > 0 ? fields.test : "";
    if (testPrefix === "") entryProblems.push("缺字段 test（规格 §3.6 来源表：规格测试标题前缀）");
    const scope = typeof fields.scope === "string" && SCOPES.has(fields.scope) ? fields.scope : "";
    if (scope === "") entryProblems.push("scope 非法或缺：" + JSON.stringify(fields.scope ?? null) + "（值域 节点内 / 跨节点 / 端到端）");
    const requirementIds = Array.isArray(fields.requirementIds) ? fields.requirementIds.filter((/** @type {unknown} */ item) => typeof item === "string" && item.length > 0) : [];
    if (requirementIds.length === 0) entryProblems.push("requirementIds 须 ≥ 1 条（每条 case ≥ 1 需求，I8.14 双向核对）");
    const estimatedMs = input.estimatedMsMap?.[caseId];
    if (typeof estimatedMs !== "number" || !Number.isFinite(estimatedMs) || estimatedMs <= 0) {
      entryProblems.push("缺终审预估 estimatedMs：caseId " + caseId + "（终审映射须含该元数据键；9a 前每个 case 须有协商与终审记录，缺则红并报缺哪个 caseId）");
    }
    if (scope !== "") {
      scopeSeq[scope] += 1;
    }
    const order = scope !== "" ? (SCOPE_ORDER[scope] ?? 0) + scopeSeq[scope] : 0;
    const entryRunner = typeof fields.runner === "string" && fields.runner.length > 0 ? fields.runner : "";
    const command = commandTextOf(adapter, entryRunner !== "" ? entryRunner : defaultRunner, file, typeof entry.resolvedTitle === "string" && entry.resolvedTitle.length > 0 ? entry.resolvedTitle : testPrefix, entryProblems, caseId);
    const nodeId = deriveNodeId(fields, nodes, markerSymbols, scope, entryProblems, caseId);
    const commitHash = metaFileFingerprint(input.repoDir ?? process.cwd(), entry.file, metaTextCache, entryProblems);
    if (entryProblems.length > 0) {
      problems.push(...entryProblems.map((/** @type {string} */ problem) => "caseId " + caseId + "：" + problem));
      continue;
    }
    /** @type {Record<string, unknown>} */
    const record = {
      caseId: candidateId !== "" ? candidateId + "__" + caseId : caseId,
      caseIdMarker: {
        file: entry.file,
        symbolName: CASE_META_NAME,
        lineCount: entry.lineCount,
        commitHash,
        astLocator: { type: "字段", name: caseId, parent: CASE_META_NAME },
      },
      scope,
      requirementIds,
      order,
      command,
      estimatedMs,
      state: INITIAL_STATE,
      shellAuthors: input.shellAuthors,
    };
    if (nodeId !== null) record.nodeId = nodeId;
    if (candidateId !== "") record.candidateId = candidateId;
    records.push(record);
  }
  return { records, problems };
}

/**
 * 单选命令文本（testSelectCommand 结果 command + args 空格拼接；runCase 按该字符串执行）。
 * @param {LanguageAdapter} adapter
 * @param {string | null} runner 条目 fields.runner，缺省适配层首声明 runner
 * @param {string} file
 * @param {string} title 定位到的完整 it / test 标题（缺省 fields.test 前缀，同样可单选）
 * @param {string[]} entryProblems
 * @param {string} caseId
 * @returns {string}
 */
function commandTextOf(adapter, runner, file, title, entryProblems, caseId) {
  if (runner === null || runner === "") {
    entryProblems.push("runner 未定（条目缺 fields.runner 且适配层未声明 testRunners）；恢复动作 = 用声明了 testRunners 的语言适配层，或条目补 runner 字段");
    return "";
  }
  try {
    const selected = adapter.testSelectCommand({ runner, file, testTitle: title });
    // 适配层 args[0] 已含可执行名（node / npx）时不再重拼 command，避免整行 shell 命令重复可执行名
    const full = selected.args.length > 0 && selected.args[0] === selected.command ? selected.args : [selected.command, ...selected.args];
    return full.join(" ");
  } catch (cause) {
    entryProblems.push("command 生成失败：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = runner 取适配层 testRunners 已声明值域");
    return "";
  }
}

/**
 * nodeId 推导：fields.nodeId 显式优先；否则 fields.symbols 逐个经 nodes（清单项符号 → 节点 id）
 * 解析。scope 一致性核（I8.15 口径）：节点内须恰命中 1 个节点，跨节点须命中 ≥ 2 个节点，
 * 端到端免 nodeId（可填入口节点）。声明与闭包的完整一致性核归 9a 独立检查者，此处只做机器核。
 * @param {Record<string, unknown>} fields
 * @param {Record<string, unknown>} nodes
 * @param {Set<string>} markerSymbols 骨架清单符号集（scanResult 缺省或清单为空时跳过成员核）
 * @param {string} scope
 * @param {string[]} entryProblems
 * @param {string} caseId
 * @returns {string | null}
 */
function deriveNodeId(fields, nodes, markerSymbols, scope, entryProblems, caseId) {
  void caseId;
  const explicit = typeof fields.nodeId === "string" && fields.nodeId.length > 0 ? fields.nodeId : "";
  const symbols = Array.isArray(fields.symbols) ? fields.symbols.map((/** @type {unknown} */ item) => String(item)) : [];
  /** @type {string[]} */
  const derived = [];
  if (explicit === "" && symbols.length > 0) {
    /** @type {string[]} */
    const unresolved = [];
    for (const symbol of symbols) {
      if (markerSymbols.size > 0 && !markerSymbols.has(symbol)) unresolved.push(symbol + "（不在骨架清单）");
      const hit = nodes[symbol];
      if (typeof hit !== "string" || hit.length === 0) unresolved.push(symbol + "（不在节点映射）");
      else if (!derived.includes(hit)) derived.push(hit);
    }
    if (unresolved.length > 0) {
      entryProblems.push("符号核不过：symbols " + unresolved.join(" / ") + "；恢复动作 = nodes 传清单项符号 → 节点 id 映射（冻结清单快照形态），条目 symbols 须指向清单内骨架符号");
    }
  }
  if (scope === "端到端") return explicit !== "" ? explicit : (derived.length > 0 ? derived[0] : null);
  if (explicit !== "") return explicit;
  // 同一节点多次命中去重后按 nodes 映射插入序排（插入序近似层序，与规格「取层序最小节点」同向）
  const nodeOrder = Object.keys(nodes);
  derived.sort((/** @type {string} */ first, /** @type {string} */ second) => nodeOrder.indexOf(first) - nodeOrder.indexOf(second));
  if (scope === "节点内") {
    if (derived.length !== 1) entryProblems.push("节点内 scope 须恰命中 1 个节点，实际 " + String(derived.length) + "（I8.15 一致性核）；恢复动作 = 条目 symbols 收敛到单节点骨架符号，或显式给 nodeId");
    return derived.length === 1 ? derived[0] : null;
  }
  if (derived.length < 2) {
    entryProblems.push("跨节点 scope 须命中 ≥ 2 个节点，实际 " + String(derived.length) + "（I8.15 一致性核）；恢复动作 = 条目 symbols 覆盖 ≥ 2 个节点的骨架符号，或显式给 nodeId");
    return null;
  }
  // 规格 §3.6：跨节点 ≥ 2 节点时记录归属取层序最小节点（nodes 映射插入序近似层序）
  return derived[0];
}

/**
 * 元数据文件内容指纹（caseIdMarker.commitHash 字段值：W6 纯库期用文件内容 sha256 充当版本指纹，
 * 不依赖 git 工作区；字段语义 =「该机器定位所在版本」，集成包接 git 后可换真实 commit hash）。
 * @param {string} repoDir
 * @param {string} file
 * @param {Map<string, string>} cache
 * @param {string[]} entryProblems
 * @returns {string}
 */
function metaFileFingerprint(repoDir, file, cache, entryProblems) {
  const abs = resolve(String(repoDir), String(file));
  const cached = cache.get(abs);
  if (cached !== undefined) return cached;
  let text = "";
  try {
    text = readFileSync(abs, "utf8");
  } catch (cause) {
    entryProblems.push("元数据文件读不到：" + file + "：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作 = entry.file 指向已落盘元数据表文件");
    cache.set(abs, "");
    return "";
  }
  const fingerprint = createHash("sha256").update(text).digest("hex");
  cache.set(abs, fingerprint);
  return fingerprint;
}

/**
 * sync-cases 生成入口（规格 §3.6 步骤 1–3；7i 后首跑、7g 改骨架后重跑、9a 机器判据前必跑）。
 * 全量内存预演：提取 → 定位 → 组装 → 幂等对账 → schema 预校验，问题全量收集后统一裁决，
 * 不边算边写；dryRun:false 且 ok 才经 appendRecord("Case") 落盘，其余情况不写任何盘。
 * 幂等语义：已存在同 (caseId, candidateId) 且内容一致的记录跳过；同键但内容有差的改写时继承
 * 磁盘既有 attempts 前缀（CD-5 追加式）与已推进 state（状态机不回退）。
 * @param {{
 *   runDir: string;
 *   repoDir: string;
 *   sourceFiles?: string[];
 *   metaEntries?: CaseMetaEntry[];
 *   scanResult?: { markers?: Array<{ symbol?: unknown; nodeId?: unknown }> } | null;
 *   nodes?: Record<string, unknown> | null;
 *   estimatedMsMap?: Record<string, unknown>;
 *   shellAuthors?: Array<Record<string, unknown>>;
 *   adapter?: LanguageAdapter;
 *   runner?: string;
 *   candidateId?: string;
 *   dryRun?: boolean;
 * }} options sourceFiles / metaEntries 二选一（前者走 extractCaseMeta 扫描）；runner 覆盖全部条目；
 *   candidateId 给无条目级 candidateId 的条目补候选上下文；nodes 缺省由 scanResult.markers 派生
 * @returns {Promise<{ ok: boolean; records: Array<Record<string, unknown>>; problems: string[];
 *   plannedWriteCount: number; writtenCount: number; skippedCount: number }>}
 *   records = 本源组装出的全部记录（预演全集）；plannedWriteCount = ok 时本轮将写条数（幂等跳过
 *   不计，判红为 0）；writtenCount = 实际落盘条数（dryRun 恒 0）；skippedCount = 幂等跳过条数
 */
export async function syncCases(options) {
  if (typeof options.runDir !== "string" || options.runDir.length === 0) {
    throw new Error("参数错误：syncCases 缺 runDir；恢复动作：传执行目录（records/ 落点在其下）");
  }
  if (typeof options.repoDir !== "string" || options.repoDir.length === 0) {
    throw new Error("参数错误：syncCases 缺 repoDir；恢复动作：传任务仓根目录（元数据与测试文件相对它的路径）");
  }
  const adapter = options.adapter ?? jsTsAdapter;
  /** @type {string[]} */
  const problems = [];
  /** @type {CaseMetaEntry[]} */
  let entries;
  if (Array.isArray(options.metaEntries) && options.metaEntries.length > 0) {
    entries = options.metaEntries.map((/** @type {CaseMetaEntry} */ entry) => ({ ...entry, fields: { ...entry.fields } }));
  } else {
    if (!Array.isArray(options.sourceFiles) || options.sourceFiles.length === 0) {
      throw new Error("参数错误：syncCases 缺 sourceFiles 且缺 metaEntries（二选一）；恢复动作：传待扫描源文件列表，或传已提取条目");
    }
    const extracted = extractCaseMeta(options.sourceFiles, { repoDir: options.repoDir });
    entries = extracted.entries;
    problems.push(...extracted.problems);
  }
  if (typeof options.runner === "string" && options.runner.length > 0) {
    for (const entry of entries) entry.fields = { ...entry.fields, runner: options.runner };
  }
  if (typeof options.candidateId === "string" && options.candidateId.length > 0) {
    for (const entry of entries) {
      const current = entry.fields.candidateId;
      if (typeof current !== "string" || current.length === 0) entry.fields = { ...entry.fields, candidateId: options.candidateId };
    }
  }
  locateSpecTests(options.repoDir, entries, problems);
  const nodes = options.nodes ?? nodesFromScanResult(options.scanResult);
  const built = buildCaseRecords({ metaEntries: entries, scanResult: options.scanResult, nodes, estimatedMsMap: options.estimatedMsMap ?? {}, shellAuthors: options.shellAuthors ?? [], repoDir: options.repoDir, runDir: options.runDir, adapter });
  problems.push(...built.problems);
  const existing = await readRecords(options.runDir, "Case");
  const existingByKey = new Map(existing.map((/** @type {unknown} */ record) => [recordKeyOf(/** @type {Record<string, unknown>} */ (record)), record]));
  /** @type {Array<Record<string, unknown>>} */
  const toWrite = [];
  let skipped = 0;
  for (const record of built.records) {
    const priorRaw = existingByKey.get(recordKeyOf(record));
    const prior = priorRaw !== null && typeof priorRaw === "object" ? /** @type {Record<string, unknown>} */ (priorRaw) : undefined;
    if (prior === undefined) {
      toWrite.push(record);
      continue;
    }
    const merged = mergeForRewrite(record, prior);
    if (canonicalJson(merged) === canonicalJson(stripHash(prior))) {
      skipped += 1;
      continue;
    }
    toWrite.push(merged);
  }
  for (const record of toWrite) {
    const verdict = await validateRecord("Case", record);
    if (!verdict.ok) problems.push(...verdict.problems.map((/** @type {string} */ problem) => "schema 预校验：caseId " + String(record.caseId) + "：" + problem));
  }
  const ok = problems.length === 0;
  const plannedWriteCount = ok ? toWrite.length : 0;
  let written = 0;
  if (options.dryRun === false && ok) {
    for (const record of toWrite) {
      await appendRecord(options.runDir, "Case", record);
      written += 1;
    }
  }
  return { ok, records: built.records, problems, plannedWriteCount, writtenCount: written, skippedCount: skipped };
}

/**
 * 定位校验（规格 §3.6 步骤 1 后半）：读条目 fields.file 测试文件的 it / test 调用标题，标题须以
 * 条目 test 字段开头（可带 [@c:c] 候选段）；命中即回填 resolvedTitle（command 单选模式用）。
 * @param {string} repoDir
 * @param {CaseMetaEntry[]} entries
 * @param {string[]} problems
 * @returns {void}
 */
function locateSpecTests(repoDir, entries, problems) {
  /** @type {Map<string, string[]>} */
  const titlesByFile = new Map();
  for (const entry of entries) {
    const file = typeof entry.fields.file === "string" ? entry.fields.file : "";
    if (file === "") continue; // 缺 file 归组装阶段判红
    if (!titlesByFile.has(file)) titlesByFile.set(file, testTitlesOf(repoDir, file));
    const titles = /** @type {string[]} */ (titlesByFile.get(file));
    const prefix = typeof entry.fields.test === "string" ? entry.fields.test : "";
    if (prefix === "") continue; // 缺 test 归组装阶段判红
    const hit = titles.find((/** @type {string} */ title) => title === prefix) ?? titles.find((/** @type {string} */ title) => title.startsWith(prefix));
    if (hit === undefined) {
      problems.push("定位不到规格测试：caseId " + entry.caseId + " 的 test 前缀「" + prefix + "」在 " + file + " 的 it / test 标题中无以它开头的标题；恢复动作 = CASE_META 条目 test 与规格测试标题对齐（标题须以 test 字段开头，可带 [@c:c] 候选段）");
      continue;
    }
    entry.resolvedTitle = hit;
  }
}

/**
 * 收集测试文件的 it / test 标题（首参字符串字面量；含 describe 内嵌套调用；
 * 文件读不到返回空表，定位判红兜住）。与结构表示的调用名识别口径独立：这里只为找标题。
 * @param {string} repoDir
 * @param {string} file
 * @returns {string[]}
 */
function testTitlesOf(repoDir, file) {
  const abs = resolve(String(repoDir), String(file));
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    return [];
  }
  const { ts } = resolveTypescript(String(repoDir));
  const sourceFile = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
  /** @type {string[]} */
  const titles = [];
  const visit = (/** @type {any} */ node) => {
    if (ts.isCallExpression(node)) {
      const titleArg = node.arguments.length > 0 ? unwrapLiteralWrapper(ts, node.arguments[0]) : null;
      if (TEST_FN_NAMES.has(calleeBaseName(ts, node.expression)) && titleArg !== null && (ts.isStringLiteral(titleArg) || titleArg.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral)) {
        titles.push(String(titleArg.text));
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return titles;
}

/**
 * 被调表达式基名（test.only → test）。
 * @param {any} ts
 * @param {any} expression
 * @returns {string}
 */
function calleeBaseName(ts, expression) {
  if (expression === null || expression === undefined) return "";
  if (ts.isIdentifier(expression)) return String(expression.escapedText ?? expression.text);
  if (ts.isPropertyAccessExpression(expression)) return calleeBaseName(ts, expression.expression);
  return "";
}

/**
 * nodes 缺省派生：scanResult.markers（清单项：file + symbol + nodeId）→ 符号 → 节点 id 映射。
 * @param {{ markers?: Array<{ symbol?: unknown; nodeId?: unknown }> } | null | undefined} scanResult
 * @returns {Record<string, string>}
 */
function nodesFromScanResult(scanResult) {
  /** @type {Record<string, string>} */
  const nodes = {};
  const markers = scanResult !== null && scanResult !== undefined && Array.isArray(scanResult.markers) ? scanResult.markers : [];
  for (const marker of markers) {
    const symbol = typeof marker.symbol === "string" ? marker.symbol : "";
    const nodeId = typeof marker.nodeId === "string" ? marker.nodeId : "";
    if (symbol !== "" && nodeId !== "" && !(symbol in nodes)) nodes[symbol] = nodeId;
  }
  return nodes;
}

/**
 * 记录身份键：(caseId, candidateId) 复合（候选共存期记录 caseId 已编码复合键，见文件头；
 * 集成包未来改成纯 caseId + candidateId 字段后本键式依旧成立）。
 * @param {Record<string, unknown>} record
 * @returns {string}
 */
function recordKeyOf(record) {
  const caseId = typeof record.caseId === "string" ? record.caseId : "";
  const candidateId = typeof record.candidateId === "string" ? record.candidateId : "";
  return candidateId === "" ? caseId : caseId + "::" + candidateId;
}

/** @param {Record<string, unknown>} record @returns {Record<string, unknown>} 去哈希信封副本 */
function stripHash(record) {
  const copy = { ...record };
  delete copy.hash;
  return copy;
}

/**
 * 改写前合并：继承磁盘既有 attempts 前缀（CD-5 追加式拒清空）与已推进 state（状态机不回退）。
 * @param {Record<string, unknown>} record
 * @param {Record<string, unknown>} prior
 * @returns {Record<string, unknown>}
 */
function mergeForRewrite(record, prior) {
  const merged = { ...record };
  if (Array.isArray(prior.attempts)) merged.attempts = prior.attempts.slice();
  if (typeof prior.state === "string" && prior.state.length > 0) merged.state = prior.state;
  return merged;
}

/** 规范 JSON（键排序递归；幂等内容比对用，与 store.mjs 哈希口径同式）
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((/** @type {unknown} */ item) => canonicalJson(item)).join(",") + "]";
  const record = /** @type {Record<string, unknown>} */ (value);
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}
