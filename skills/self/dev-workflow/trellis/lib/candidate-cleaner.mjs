// 0.16「代码即设计」W8：多候选命名机制核 + cleanup 候选原子清理（规格 code-as-design-integration.md §3.4、§5.6 第 3/7 条合同矩阵）。
// 三个入口：
//   validateCandidateLayout——候选命名与接线模板静态核：候选 id 形态与登记集、文件后缀位置（后缀须在 .test / .spec 段之前）、
//     路径大小写冲突（大小写不敏感文件系统上 Foo__a.ts 与 foo__a.ts 算冲突）、同文件多变体声明重名、跨文件同名变体归属不明、
//     接线点最终名与候选最终名的同名重复声明冲突、路由模板核（键集合 == 登记候选集、selected ∈ 登记集、非字面量映射判红）、
//     未登记变体引用判红、候选相关文件里的非字面量动态 import 判红（不可静态追踪）。
//   buildCleanupPlan——纯内存变换、先算完不落盘：删落选候选（整文件与文件内声明）、接线声明删除后把选中候选变体重命名为
//     无后缀最终名（先消除声明再重命名引用，杜绝重名死循环）、接线拼接（文件级候选整文件移入接线模块）、跨文件 import 路径
//     改写、package.json / 测试配置 / JSON $ref 矩阵改写、非 TS 字符串字面量只报告不盲改（manualReview）。
//   applyCleanupPlan——plan.ok 才执行：全部写入先写临时文件再改名替换，执行后跑验证回调（默认后缀残留扫描为零），
//     验证不过用落盘前内存快照回滚并报失败。
// 语言事实经 js-ts 适配层取（candidateSuffixPattern / resolveTypescript / walkSourceFiles）；
// AST 节点一律 any：形状随 typescript 版本浮动，取值前经 isXxx 类型判定收窄（与 lib/languages/js-ts.mjs 同一口径）。

import { basename, dirname, join, relative, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// @ts-ignore 仓库 node-shim 未声明 node:module（禁改既有 shim）；typescript 包根推导用
import { createRequire } from "node:module";
import { jsTsAdapter, resolveTypescript, walkSourceFiles } from "./languages/js-ts.mjs";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** js-ts 源码后缀集合（与 lib/languages/js-ts.mjs SOURCE_EXTENSIONS 同口径） */
const SOURCE_EXTENSIONS = ["ts", "mts", "js", "mjs"];

/** js-ts 测试文件命名（与适配层 TEST_FILE_NAME 同口径） */
const TEST_FILE_MARKER = /\.(test|spec)\.(ts|mts|js|mjs)$/;

/** 清理中间态的接线洞占位标识符（唯一前缀 + 序号，保证不与源码标识符相撞） */
const WIRING_HOLE_PREFIX = "TrellisWiringHole";

/** 临时文件后缀用序号源（node-shim 的 process 未声明 pid，用单调计数器 + 时间戳保证唯一） */
let cleanupTempCounter = 0;

/**
 * @returns {string}
 */
function cleanupTempSuffix() {
  cleanupTempCounter += 1;
  return Date.now().toString(36) + "-" + cleanupTempCounter;
}

/**
 * 清理模块用到的 typescript API 形状：适配层 TsApi + 本模块额外类型判定入口
 * （适配层未锁这些入口，本模块自适配不改适配层契约；实际安装的 typescript 均提供）。
 * @typedef {import("./languages/js-ts.mjs").TsApi & {
 *   isCaseClause: (node: any) => boolean;
 *   isDefaultClause: (node: any) => boolean;
 *   isImportSpecifier: (node: any) => boolean;
 *   isExportSpecifier: (node: any) => boolean;
 *   isTemplateLiteral: (node: any) => boolean;
 *   isVariableDeclarationList: (node: any) => boolean;
 *   isClassExpression: (node: any) => boolean;
 *   isNamedImports: (node: any) => boolean;
 *   isNoSubstitutionTemplateLiteral: (node: any) => boolean;
 *   isSwitchStatement: (node: any) => boolean;
 *   isArrayLiteralExpression: (node: any) => boolean;
 * }} CleanerTs
 */

/**
 * 取清理模块形状的 ts（resolveTypescript 先试 anchorDir 所在仓，再回退技能仓依赖）。
 * @param {string} anchorDir
 * @returns {CleanerTs}
 */
function resolveCleanerTs(anchorDir) {
  const resolved = resolveTypescript(anchorDir);
  return /** @type {CleanerTs} */ (/** @type {unknown} */ (resolved.ts));
}

/** 清理模块全程可用的 ts（以技能仓自身依赖为基准解析，纯内存变换不依赖任务仓装没装 typescript） */
const TS = resolveCleanerTs(MODULE_DIR);

/**
 * 判断是否 js-ts 源码扩展名。
 * @param {string} fileName
 * @returns {boolean}
 */
function hasSourceExt(fileName) {
  const dot = fileName.lastIndexOf(".");
  return dot !== -1 && SOURCE_EXTENSIONS.includes(fileName.slice(dot + 1));
}

/**
 * 绝对路径 → POSIX 相对路径（路径分隔符归一为 /，内存文件表统一用 POSIX 键）。
 * @param {string} rootDir
 * @param {string} fileName
 * @returns {string}
 */
function toPosixRel(rootDir, fileName) {
  const rel = relative(rootDir, fileName);
  return rel.split("\\").join("/");
}

/**
 * POSIX 语义路径拼接（只做段级归一，不触盘）。
 * @param {...string} parts
 * @returns {string}
 */
function posixJoin(...parts) {
  const out = [];
  for (const segment of parts.join("/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return out.join("/");
}

/**
 * 从相对路径取 POSIX 目录段。
 * @param {string} relPath
 * @returns {string}
 */
function posixDirname(relPath) {
  const segments = relPath.split("/");
  segments.pop();
  return segments.join("/");
}

/**
 * fromFile 所在目录到 toFile 的相对 import 说明符（POSIX，保证 ./ 或 ../ 开头，带扩展名）。
 * @param {string} fromFile
 * @param {string} toFile
 * @returns {string}
 */
function posixImportSpecifier(fromFile, toFile) {
  const fromSegments = posixDirname(fromFile).split("/").filter((segment) => segment !== "");
  const toSegments = toFile.split("/");
  let shared = 0;
  while (shared < fromSegments.length && shared < toSegments.length - 1 && fromSegments[shared] === toSegments[shared]) shared++;
  const ups = fromSegments.length - shared;
  const downs = toSegments.slice(shared).join("/");
  const prefix = ups === 0 ? "./" : "../".repeat(ups);
  return prefix + downs;
}

/**
 * 标识符候选后缀 id：形如 foo__a 且后缀 id 在登记集 C 才算候选（基线同名后缀不算，规格 3.4.1）。
 * @param {string} name
 * @param {string[]} registeredIds
 * @returns {string | null}
 */
function suffixIdOf(name, registeredIds) {
  const matched = name.match(/^([A-Za-z_$][\w$]*)__([a-z][a-z0-9]{0,15})$/);
  return matched !== null && registeredIds.includes(matched[2]) ? matched[2] : null;
}

/**
 * 路径清单大小写冲突检测（纯函数）：大小写不敏感文件系统（macOS APFS 默认）上两个仅大小写不同的路径是同一位置，
 * 同时出现 = 冲突。键 = POSIX 相对路径全小写。
 * @param {string[]} relPaths POSIX 相对路径
 * @returns {Array<{ first: string; second: string }>}
 */
export function detectCaseConflicts(relPaths) {
  /** @type {Map<string, string[]>} */
  const byCaseKey = new Map();
  for (const relPath of relPaths) {
    const key = relPath.toLowerCase();
    const bucket = byCaseKey.get(key);
    if (bucket === undefined) byCaseKey.set(key, [relPath]);
    else bucket.push(relPath);
  }
  /** @type {Array<{ first: string; second: string }>} */
  const conflicts = [];
  for (const bucket of byCaseKey.values()) {
    for (let i = 1; i < bucket.length; i++) conflicts.push({ first: bucket[0], second: bucket[i] });
  }
  return conflicts;
}

/**
 * 按候选文件名解析结果去掉候选后缀得到最终文件名（foo__a.test.mjs → foo.test.mjs）。
 * @param {string} fileName 文件名或路径（取 basename）
 * @param {string[]} registeredIds
 * @returns {{ from: string; to: string; candidateId: string } | null} 非登记候选文件返回 null
 */
function deSuffixFileName(fileName, registeredIds) {
  const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(fileName, registeredIds);
  if (parsed.kind === null || !parsed.registered || parsed.candidateId === null) return null;
  const restored = parsed.base + (parsed.marker !== null ? "." + parsed.marker : "") + "." + parsed.ext;
  return { from: basename(fileName), to: restored, candidateId: parsed.candidateId };
}

/** 声明事实（模块顶层声明名与所在语句；变量声明可能一条语句多个声明，逐个登记）。
 * @typedef {{ file: string; name: string; stmt: any; decl: any; nameStart: number; exported: boolean; suffixId: string | null; base: string }} DeclFact
 */

/** import / export-from / 字面量动态 import 事实。
 * @typedef {{ file: string; text: string; stmt: any; kind: "static-import" | "static-export" | "dynamic-import"; specifier: string; defaultName: string | null; namespaceName: string | null; named: Array<{ imported: string; local: string; element: any }> }} ImportFact
 */

/** 单文件语法事实（声明 / import / 标识符 / 字符串字面量 / 测试调用 / 动态 import 调用）。
 * @typedef {{
 *   file: string; text: string; sf: any;
 *   decls: DeclFact[];
 *   imports: ImportFact[];
 *   identifiers: Array<{ text: string; start: number; node: any }>;
 *   stringLiterals: Array<{ text: string; start: number; end: number; inImport: boolean }>;
 *   testCalls: Array<{ title: string; stmt: any; start: number; end: number; candidateMarks: string[] }>;
 *   nonLiteralDynamicImports: Array<{ start: number }>;
 * }} FileFacts
 */

/**
 * 收集单文件语法事实（声明名 / import / 标识符 / 字符串字面量 / 测试调用 / 非字面量动态 import）。
 * @param {string} relPath
 * @param {string} text
 * @returns {FileFacts}
 */
function collectFileFacts(relPath, text) {
  const ts = TS;
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  /** @type {FileFacts} */
  const facts = { file: relPath, text, sf, decls: [], imports: [], identifiers: [], stringLiterals: [], testCalls: [], nonLiteralDynamicImports: [] };
  const exportedOf = (/** @type {any} */ node) => (node.modifiers ?? []).some((/** @type {any} */ modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const isTopLevel = (/** @type {any} */ node) => node.parent === undefined || node.parent === sf;
  const pushDecl = (/** @type {any} */ decl, /** @type {any} */ stmt) => {
    if (decl.name === undefined || !ts.isIdentifier(decl.name)) return;
    facts.decls.push({ file: relPath, name: decl.name.text, stmt, decl, nameStart: decl.name.getStart(sf), exported: exportedOf(stmt), suffixId: null, base: decl.name.text });
  };
  const visit = (/** @type {any} */ node) => {
    if (isTopLevel(node) && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node))) {
      pushDecl(node, node);
    } else if (isTopLevel(node) && ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) pushDecl(decl, node);
    } else if (ts.isImportDeclaration(node) && node.importClause !== undefined) {
      const clause = node.importClause;
      /** @type {Array<{ imported: string; local: string; element: any }>} */
      const named = [];
      if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) named.push({ imported: (element.propertyName ?? element.name).text, local: element.name.text, element });
      }
      facts.imports.push({
        file: relPath, text, stmt: node, kind: "static-import", specifier: ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "",
        defaultName: clause.name !== undefined ? clause.name.text : null,
        namespaceName: clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name.text : null,
        named,
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      /** @type {Array<{ imported: string; local: string; element: any }>} */
      const named = [];
      if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) named.push({ imported: (element.propertyName ?? element.name).text, local: element.name.text, element });
      }
      facts.imports.push({ file: relPath, text, stmt: node, kind: "static-export", specifier: node.moduleSpecifier.text, defaultName: null, namespaceName: null, named });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (node.arguments.length === 1 && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
        facts.imports.push({ file: relPath, text, stmt: node.parent !== undefined && node.parent.kind === ts.SyntaxKind.ExpressionStatement ? node.parent : node, kind: "dynamic-import", specifier: node.arguments[0].text, defaultName: null, namespaceName: null, named: [] });
      } else {
        facts.nonLiteralDynamicImports.push({ start: node.getStart(sf) });
      }
    } else if ((ts.isCallExpression(node)) && ts.isIdentifier(node.expression) && (node.expression.text === "it" || node.expression.text === "test") && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      const title = node.arguments[0].text;
      const marks = [...title.matchAll(/\[@c:([a-z][a-z0-9]{0,15})\]/g)].map((match) => match[1]);
      const stmt = walkUpStatement(ts, node);
      const removal = statementRemovalRange(ts, sf, stmt, text);
      facts.testCalls.push({ title, stmt, start: removal.start, end: removal.end, candidateMarks: marks });
    }
    if (ts.isIdentifier(node)) facts.identifiers.push({ text: node.text, start: node.getStart(sf), node });
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const inImport = ts.isImportDeclaration(node.parent) || (ts.isExportDeclaration(node.parent) && node.parent.moduleSpecifier === node)
        || (ts.isCallExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.ImportKeyword && node.parent.arguments[0] === node);
      facts.stringLiterals.push({ text: node.text, start: node.getStart(sf), end: node.getEnd(), inImport });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return facts;
}

/**
 * 从任意节点向上找最近的顶层语句（SourceFile 直接子节点）。
 * @param {CleanerTs} ts
 * @param {any} node
 * @returns {any}
 */
function walkUpStatement(ts, node) {
  let current = node;
  while (current.parent !== undefined && current.parent.kind !== ts.SyntaxKind.SourceFile) current = current.parent;
  return current.parent === undefined ? node : current.parent;
}

/**
 * 在源文件里找「声明名」标识符位置（函数 / 类 / 变量 / 方法 / 访问器 / 接口 / 类型别名 / 枚举）。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} symbolName
 * @returns {number | null}
 */
function findDeclNamePosition(ts, sourceFile, symbolName) {
  /** @type {number | null} */
  let found = null;
  const isDeclNode = (/** @type {any} */ node) => ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isVariableDeclaration(node)
    || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
    || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node);
  const visit = (/** @type {any} */ node) => {
    if (found !== null) return;
    if (node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === symbolName && isDeclNode(node)) {
      found = node.name.getStart(sourceFile);
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

/**
 * 全树遍历（forEachChild 递归包装：visit 对子树内每个节点各调一次，含节点自身）。
 * @param {CleanerTs} ts
 * @param {any} node
 * @param {(node: any) => void} visit
 * @returns {void}
 */
function forEachNode(ts, node, visit) {
  const walk = (/** @type {any} */ current) => {
    visit(current);
    ts.forEachChild(current, walk);
  };
  walk(node);
}

/**
 * 编辑区间按起点倒序套用到文本；区间重叠 = 内部错误拒绝（防错位改写）。
 * @param {string} text
 * @param {Array<{ start: number; end: number; replacement: string }>} edits
 * @returns {string}
 */
function applyTextEdits(text, edits) {
  const ordered = [...edits].sort((first, second) => second.start - first.start);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1].start < ordered[i].end) {
      throw new Error("内部错误：清理编辑区间重叠（[" + ordered[i].start + "," + ordered[i].end + ") 与 [" + ordered[i - 1].start + "," + ordered[i - 1].end + ")）；恢复动作：缩减候选批次后重试，或报给 trellis 维护者");
    }
  }
  let out = text;
  for (const edit of ordered) out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  return out;
}

/**
 * 变量声明条目的删除区间（连带前导逗号；孤立声明由语句级删除处理）。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} text
 * @param {any} decl
 * @returns {{ start: number; end: number }}
 */
function declSliceRange(ts, sourceFile, text, decl) {
  let start = decl.getStart(sourceFile);
  let end = decl.getEnd();
  if (text[start - 1] === ",") start -= 1;
  else if (text[end] === ",") end += 1;
  return { start, end };
}

/**
 * import 具名元素的删除区间（连带前导逗号）。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} text
 * @param {any} element
 * @returns {{ start: number; end: number }}
 */
function importElementRange(ts, sourceFile, text, element) {
  return declSliceRange(ts, sourceFile, text, element);
}

/**
 * 语句整行删除区间：从语句起点到所在行行尾（含换行），保留前一行尾换行，避免删除后相邻行拼接。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} text
 * @param {any} stmt
 * @returns {{ start: number; end: number }}
 */
function statementRemovalRange(ts, sourceFile, stmt, text) {
  const start = stmt.getStart(sourceFile);
  let end = stmt.getEnd();
  const newlineIndex = text.indexOf("\n", end);
  if (newlineIndex !== -1) end = newlineIndex + 1;
  return { start, end };
}

/** 接线事实（规格 3.4.2 / 3.4.4：唯一接线形态 = 字面量候选路由）。
 * @typedef {{
 *   routers: Array<{ file: string; base: string; decl: DeclFact; stmt: any; form: "table" | "switch" | "none"; keys: string[]; selected: string | null; variantRefCount: number }>;
 *   routeTables: Array<{ file: string; base: string; decl: DeclFact; keys: string[] }>;
 *   families: Map<string, Map<string, DeclFact>>;
 *   duplicateVariantDecls: Array<{ file: string; name: string }>;
 *   ambiguousVariantDecls: Array<{ name: string; files: string[] }>;
 * }} WiringFacts
 */

/**
 * 路由函数体分析：候选表字面量 / switch 标准模板 / selected 常量 / 变体引用计数。
 * @param {FileFacts} facts
 * @param {DeclFact} declFact
 * @param {string[]} registeredIds
 * @returns {{ form: "table" | "switch" | "none"; keys: string[]; selected: string | null; variantRefCount: number }}
 */
function analyzeRouterBody(facts, declFact, registeredIds) {
  const ts = TS;
  const sf = facts.sf;
  const fnNode = ts.isFunctionDeclaration(declFact.decl) ? declFact.decl : ts.isVariableStatement(declFact.stmt) ? declFact.decl.initializer : undefined;
  const body = fnNode !== undefined && fnNode.body !== undefined ? fnNode.body : undefined;
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {Set<number>} */
  const excludedLiteralPositions = new Set();
  /** @type {string | null} */
  let switchSelectorName = null;
  /** @type {"table" | "switch" | "none"} */
  let form = "none";
  let variantRefCount = 0;
  if (body !== undefined) {
    const variantPrefix = declFact.base + "__";
    const visit = (/** @type {any} */ node) => {
      if (ts.isObjectLiteralExpression(node)) {
        /** @type {Set<string>} */
        const literalKeys = new Set();
        let allLiteral = true;
        let boundBase = null;
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop) || prop.name === undefined) { allLiteral = false; break; }
          const keyText = ts.isIdentifier(prop.name) ? prop.name.text : ts.isStringLiteral(prop.name) ? prop.name.text : null;
          if (keyText === null || !registeredIds.includes(keyText)) { allLiteral = false; break; }
          const valueText = ts.isIdentifier(prop.initializer) ? prop.initializer.text : null;
          if (valueText === null || !valueText.startsWith(variantPrefix)) { allLiteral = false; break; }
          const targetBase = valueText.slice(0, valueText.length - keyText.length - 2);
          if (targetBase !== declFact.base) { allLiteral = false; break; }
          literalKeys.add(keyText);
          if (boundBase === null) boundBase = targetBase;
        }
        if (allLiteral && literalKeys.size > 0 && boundBase === declFact.base) {
          form = "table";
          for (const key of literalKeys) keys.add(key);
          for (const prop of node.properties) excludedLiteralPositions.add(prop.name.getStart(sf));
        }
      } else if (ts.isSwitchStatement(node)) {
        if (ts.isIdentifier(node.expression)) switchSelectorName = node.expression.text;
        /** @type {Set<string>} */
        const caseKeys = new Set();
        let allLiteralCases = true;
        for (const clause of node.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) continue;
          if (!ts.isCaseClause(clause) || !ts.isStringLiteral(clause.expression) || !registeredIds.includes(clause.expression.text)) { allLiteralCases = false; break; }
          const variantName = variantPrefix + clause.expression.text;
          let referencesVariant = false;
          for (const statement of clause.statements) forEachNode(ts, statement, (/** @type {any} */ inner) => {
            if (ts.isIdentifier(inner) && inner.text === variantName) referencesVariant = true;
          });
          if (!referencesVariant) { allLiteralCases = false; break; }
          caseKeys.add(clause.expression.text);
          excludedLiteralPositions.add(clause.expression.getStart(sf));
        }
        if (allLiteralCases && caseKeys.size > 0) {
          form = form === "table" ? "table" : "switch";
          for (const key of caseKeys) keys.add(key);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(body, visit);
    const bodyStart = body.getStart(sf);
    const bodyEnd = body.getEnd();
    for (const identifier of facts.identifiers) {
      if (identifier.start < bodyStart || identifier.start >= bodyEnd) continue;
      const id = suffixIdOf(identifier.text, registeredIds);
      if (id !== null && identifier.text === variantPrefix + id) variantRefCount++;
    }
    for (const literal of facts.stringLiterals) {
      if (excludedLiteralPositions.has(literal.start) || literal.start < bodyStart || literal.start >= bodyEnd) continue;
      if (registeredIds.includes(literal.text)) return finalize(form, keys, literal.text, variantRefCount);
    }
    if (switchSelectorName !== null) {
      const selectorDecl = facts.decls.find((entry) => entry.name === switchSelectorName);
      const initializer = selectorDecl !== undefined && ts.isVariableStatement(selectorDecl.stmt) ? selectorDecl.decl.initializer : undefined;
      if (initializer !== undefined && ts.isStringLiteral(initializer) && registeredIds.includes(initializer.text)) {
        return finalize(form, keys, initializer.text, variantRefCount);
      }
    }
  }
  return finalize(form, keys, null, variantRefCount);

  /** @param {"table" | "switch" | "none"} shape @param {Set<string>} keySet @param {string | null} selected @param {number} refCount */
  function finalize(shape, keySet, selected, refCount) {
    return { form: shape, keys: [...keySet].sort(), selected, variantRefCount: refCount };
  }
}

/**
 * 接线事实分析（声明归属 / 路由函数 / 独立路由表 / 重复与歧义变体声明）。
 * @param {Map<string, FileFacts>} factsByFile POSIX 相对路径 → 文件事实
 * @param {string[]} registeredIds
 * @param {{ wiringModules?: Set<string> }} [options] wiringModules 提供时路由只在指定文件里识别
 * @returns {WiringFacts}
 */
function analyzeWiring(factsByFile, registeredIds, options = {}) {
  const ts = TS;
  /** @type {Map<string, Map<string, DeclFact>>} */
  const families = new Map();
  /** @type {WiringFacts["duplicateVariantDecls"]} */
  const duplicateVariantDecls = [];
  /** @type {Map<string, string[]>} */
  const declFilesByName = new Map();
  for (const facts of factsByFile.values()) {
    /** @type {Set<string>} */
    const seenNamesInFile = new Set();
    for (const declFact of facts.decls) {
      const id = suffixIdOf(declFact.name, registeredIds);
      declFact.suffixId = id;
      declFact.base = id !== null ? declFact.name.slice(0, declFact.name.length - id.length - 2) : declFact.name;
      if (id !== null) {
        if (seenNamesInFile.has(declFact.name)) duplicateVariantDecls.push({ file: facts.file, name: declFact.name });
        seenNamesInFile.add(declFact.name);
        const group = families.get(declFact.base);
        const bucket = group !== undefined ? group : new Map();
        if (group === undefined) families.set(declFact.base, bucket);
        bucket.set(id, declFact);
      }
      const files = declFilesByName.get(declFact.name);
      if (files === undefined) declFilesByName.set(declFact.name, [facts.file]);
      else files.push(facts.file);
    }
  }
  /** @type {WiringFacts["ambiguousVariantDecls"]} */
  const ambiguousVariantDecls = [];
  for (const [name, files] of declFilesByName) {
    if (suffixIdOf(name, registeredIds) !== null && files.length > 1) ambiguousVariantDecls.push({ name, files: [...files].sort() });
  }
  /** @type {WiringFacts["routers"]} */
  const routers = [];
  /** @type {WiringFacts["routeTables"]} */
  const routeTables = [];
  for (const [file, facts] of factsByFile) {
    if (options.wiringModules !== undefined && !options.wiringModules.has(file)) continue;
    for (const declFact of facts.decls) {
      if (declFact.suffixId !== null || !families.has(declFact.base)) continue;
      if (ts.isFunctionDeclaration(declFact.decl) || ts.isVariableStatement(declFact.stmt)) {
        // 与候选组同名的全部无后缀函数式声明都进 routers，由调用方分类：字面量路由 / 非字面量映射 / 与变体无关的占用声明
        const body = analyzeRouterBody(facts, declFact, registeredIds);
        routers.push({ file, base: declFact.base, decl: declFact, stmt: declFact.stmt, ...body });
      }
      if (ts.isVariableStatement(declFact.stmt)) {
        const table = analyzeRouteTableDecl(facts, declFact, families, registeredIds);
        if (table !== null) routeTables.push({ file, base: table.base, decl: declFact, keys: table.keys });
      }
    }
  }
  return { routers, routeTables, families, duplicateVariantDecls, ambiguousVariantDecls };
}

/**
 * 独立路由表声明分析（const ROUTE = { a: foo__a, b: foo__b } 形态）。
 * @param {FileFacts} facts
 * @param {DeclFact} declFact
 * @param {Map<string, Map<string, DeclFact>>} families
 * @param {string[]} registeredIds
 * @returns {{ base: string; keys: string[] } | null}
 */
function analyzeRouteTableDecl(facts, declFact, families, registeredIds) {
  const ts = TS;
  const initializer = declFact.decl.initializer;
  if (initializer === undefined || !ts.isObjectLiteralExpression(initializer)) return null;
  if (families.has(declFact.base)) return null;
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {string | null} */
  let boundBase = null;
  for (const prop of initializer.properties) {
    if (!ts.isPropertyAssignment(prop) || prop.name === undefined) return null;
    const keyText = ts.isIdentifier(prop.name) ? prop.name.text : ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (keyText === null || !registeredIds.includes(keyText)) return null;
    const valueText = ts.isIdentifier(prop.initializer) ? prop.initializer.text : null;
    if (valueText === null) return null;
    const id = suffixIdOf(valueText, registeredIds);
    if (id === null || id !== keyText) return null;
    const targetBase = valueText.slice(0, valueText.length - id.length - 2);
    if (boundBase === null) boundBase = targetBase;
    else if (boundBase !== targetBase) return null;
    keys.add(keyText);
  }
  if (boundBase === null || !families.has(boundBase) || keys.size === 0) return null;
  return { base: boundBase, keys: [...keys].sort() };
}

/** 清理核问题项。
 * @typedef {{ code: string; file: string | null; message: string }} CleanupProblem
 */

/** 候选命名布局核结果。
 * @typedef {{
 *   ok: boolean;
 *   problems: CleanupProblem[];
 *   scannedFiles: number;
 *   routers: Array<{ file: string; base: string; form: string; keys: string[]; selected: string | null }>;
 *   routeTables: Array<{ file: string; base: string; keys: string[] }>;
 *   families: Array<{ base: string; candidateIds: string[] }>;
 * }} LayoutValidation
 */

/**
 * 候选命名机制核（规格 3.4.1 / 3.4.2）：后缀规则、路由模板、重名冲突、动态 import 静态可追踪性。
 * @param {string} repoDir 任务仓根目录（options.files 提供时仅作路径归属基准）
 * @param {{ candidates: string[]; adapter?: unknown; files?: Array<string | { rel: string; text: string }> }} options
 *   candidates = 当前批次登记候选集 C；files 缺省时走 walkSourceFiles 扫全仓，给字符串数组 = 指定仓内相对路径，
 *   给 { rel, text } 数组 = 直接注入文本（不读盘，供大小写冲突等无法在大小写不敏感盘上摆出物理双文件的情形核验）。
 * @returns {LayoutValidation}
 */
export function validateCandidateLayout(repoDir, options) {
  const candidates = options.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("参数错误：validateCandidateLayout 的 candidates 必须是非空数组（登记候选集 C），收到 " + JSON.stringify(candidates) + "；恢复动作：传当前批次登记的候选 id 数组");
  }
  /** @type {CleanupProblem[]} */
  const problems = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  for (const id of candidates) {
    if (typeof id !== "string" || !jsTsAdapter.candidateSuffixPattern.candidateId.test(id)) {
      problems.push({ code: "CANDIDATE_ID_INVALID", file: null, message: "候选 id " + JSON.stringify(id) + " 不匹配 ^[a-z][a-z0-9]{0,15}$（规格 3.4.1：全小写字母数字、字母开头、1–16 位）；恢复动作：改用全小写候选 id 重新登记" });
    }
    if (seenIds.has(id)) problems.push({ code: "CANDIDATE_ID_DUPLICATED", file: null, message: "候选 id " + JSON.stringify(id) + " 在登记集里重复；恢复动作：一个候选 id 只登记一次" });
    seenIds.add(id);
  }
  /** @type {Array<{ rel: string; text: string }>} */
  const files = [];
  if (options.files === undefined) {
    for (const abs of walkSourceFiles(repoDir)) files.push({ rel: toPosixRel(repoDir, abs), text: readFileSync(abs, "utf8") });
  } else {
    for (const entry of options.files) {
      if (typeof entry === "string") files.push({ rel: entry, text: readFileSync(join(repoDir, entry), "utf8") });
      else files.push({ rel: entry.rel, text: entry.text });
    }
  }
  /** @type {Map<string, FileFacts>} */
  const factsByFile = new Map();
  for (const entry of files) {
    const facts = collectFileFacts(entry.rel, entry.text);
    factsByFile.set(entry.rel, facts);
    const parseDiagnostics = facts.sf.parseDiagnostics ?? [];
    if (parseDiagnostics.length > 0) {
      const first = parseDiagnostics[0];
      problems.push({ code: "PARSE_ERROR", file: entry.rel, message: "源文件语法解析失败：" + entry.rel + "（" + TS.flattenDiagnosticMessageText(first.messageText, "●") + "）；恢复动作：先修语法错误再清理" });
    }
    const loose = basename(entry.rel).match(/^(.+)__([a-z][a-z0-9]{0,15})\.(ts|mts|js|mjs)$/);
    if (loose !== null && candidates.includes(loose[2])) {
      const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(basename(entry.rel), candidates);
      if (parsed.kind === null) {
        problems.push({ code: "SUFFIX_POSITION", file: entry.rel, message: "候选文件后缀位置错误：" + entry.rel + "（候选后缀必须落在 .test / .spec 段之前，如 scan__a.test.mjs；后缀缀在测试标志段之后无法按候选归属定位）；恢复动作：把候选后缀移到 .test / .spec 之前" });
      }
    }
  }
  for (const conflict of detectCaseConflicts(files.map((entry) => entry.rel))) {
    problems.push({ code: "PATH_CASE_CONFLICT", file: conflict.second, message: "路径大小写冲突：" + conflict.first + " 与 " + conflict.second + " 在大小写不敏感文件系统上是同一位置；恢复动作：合并为同一个文件名拼写" });
  }
  const relSet = new Set(files.map((entry) => entry.rel));
  for (const entry of files) {
    const desuffixed = deSuffixFileName(basename(entry.rel), candidates);
    if (desuffixed === null) continue;
    const targetRel = posixJoin(posixDirname(entry.rel), desuffixed.to);
    if (relSet.has(targetRel)) continue;
    const targetCaseKey = targetRel.toLowerCase();
    for (const other of files) {
      if (other.rel === entry.rel) continue;
      if (other.rel.toLowerCase() === targetCaseKey) {
        problems.push({ code: "PATH_CASE_CONFLICT_TARGET", file: entry.rel, message: "候选最终路径大小写冲突：" + entry.rel + " 去后缀目标 " + targetRel + " 与既有文件 " + other.rel + " 在大小写不敏感文件系统上相撞（清理会覆盖既有文件）；恢复动作：改候选文件主名拼写或改名既有文件" });
      }
    }
  }
  const wiring = analyzeWiring(factsByFile, candidates);
  for (const duplicate of wiring.duplicateVariantDecls) {
    problems.push({ code: "DUPLICATE_VARIANT_DECL", file: duplicate.file, message: "同文件多变体声明重名冲突：" + duplicate.name + " 在 " + duplicate.file + " 里声明了多次；恢复动作：同名候选变体在一个模块里只声明一次" });
  }
  for (const ambiguous of wiring.ambiguousVariantDecls) {
    problems.push({ code: "AMBIGUOUS_VARIANT_DECL", file: ambiguous.files[0], message: "同名变体声明归属不明：" + ambiguous.name + " 同时声明于 " + ambiguous.files.join(" / ") + "；恢复动作：一个候选变体（同 base 同候选 id）只在归属文件里声明一次" });
  }
  for (const router of wiring.routers) problems.push(...routerTemplateProblems(router, wiring.families.get(router.base), candidates));
  for (const table of wiring.routeTables) {
    if (sortedEqual(table.keys, candidates)) continue;
    problems.push({ code: "ROUTER_TEMPLATE", file: table.file, message: "路由表模板不合规：" + table.decl.name + "（" + table.file + "）键集合 [" + table.keys.join(", ") + "] ≠ 登记候选集 [" + [...candidates].sort().join(", ") + "]（规格 3.4.2：全部候选都引用）；恢复动作：路由表补齐全部候选键" });
  }
  problems.push(...unregisteredVariantReferenceProblems(factsByFile, wiring, candidates));
  problems.push(...dynamicImportProblems(factsByFile, wiring, candidates));
  problems.sort(compareProblems);
  /** @type {Array<{ base: string; candidateIds: string[] }>} */
  const familyList = [...wiring.families.entries()].map(([base, bucket]) => ({ base, candidateIds: [...bucket.keys()].sort() })).sort(compareBy("base"));
  return {
    ok: problems.length === 0,
    problems,
    scannedFiles: files.length,
    routers: wiring.routers.map((router) => ({ file: router.file, base: router.base, form: router.form, keys: router.keys, selected: router.selected })).sort(compareBy("file")),
    routeTables: wiring.routeTables.map((table) => ({ file: table.file, base: table.base, keys: table.keys })).sort(compareBy("file")),
    families: familyList,
  };
}

/**
 * 路由函数模板核问题（规格 3.4.2 三条机器核对的前两条 + 非字面量映射判红 + 接线点同名重复声明冲突）。
 * @param {WiringFacts["routers"][number]} router
 * @param {Map<string, DeclFact> | undefined} familyBucket
 * @param {string[]} registeredIds
 * @returns {CleanupProblem[]}
 */
function routerTemplateProblems(router, familyBucket, registeredIds) {
  const problems = [];
  const location = router.base + "（" + router.file + "）";
  if (router.form === "none" && router.variantRefCount === 0) {
    problems.push({ code: "FINAL_NAME_CONFLICT", file: router.file, message: "接线点同名重复声明冲突：无后缀最终名 " + location + " 已被一个与候选变体无关的声明占用，清理后选中变体重命名到最终名会产生两份同名声明；恢复动作：删除或改名该无后缀声明，让路由声明独占最终名" });
    return problems;
  }
  if (router.form === "none") {
    problems.push({ code: "ROUTER_NON_LITERAL", file: router.file, message: "路由声明 " + location + " 不是字面量映射（候选表字面量或 switch 标准模板），无法静态替换；恢复动作：改写为 { a: base__a, b: base__b } 候选表字面量 + selected 常量的标准模板（规格 3.4.2 唯一接线形态）" });
    return problems;
  }
  if (!sortedEqual(router.keys, registeredIds)) {
    problems.push({ code: "ROUTER_TEMPLATE", file: router.file, message: "路由函数 " + location + " 候选表键集合 [" + router.keys.join(", ") + "] ≠ 登记候选集 [" + [...registeredIds].sort().join(", ") + "]（规格 3.4.2：全部候选都引用）；恢复动作：候选表补齐全部候选键，或为缺失候选补变体声明" });
  }
  if (router.selected === null || !registeredIds.includes(router.selected)) {
    problems.push({ code: "ROUTER_TEMPLATE", file: router.file, message: "路由函数 " + location + " 的 selected 常量缺失或不在登记候选集 C（规格 3.4.2：selected ∈ C）；恢复动作：函数体里放一个字符串字面量 selected 常量，取值取登记候选 id" });
  }
  if (familyBucket !== undefined) {
    for (const key of router.keys) {
      if (!familyBucket.has(key)) {
        problems.push({ code: "ROUTER_TEMPLATE", file: router.file, message: "路由函数 " + location + " 引用的候选键 " + key + " 没有对应变体声明 " + router.base + "__" + key + "；恢复动作：补变体声明，或从候选表删掉该键" });
      }
    }
  }
  return problems;
}

/**
 * 未登记变体引用核（规格 3.4.2 第三条）：变体标识符的直接引用只允许出现在候选自有文件、路由 / 路由表 / 另一变体
 * 声明内部、import 语句、以及标题带对应 [@c:<候选 id>] 的测试调用里。
 * @param {Map<string, FileFacts>} factsByFile
 * @param {WiringFacts} wiring
 * @param {string[]} registeredIds
 * @returns {CleanupProblem[]}
 */
function unregisteredVariantReferenceProblems(factsByFile, wiring, registeredIds) {
  const ts = TS;
  /** @type {Set<string>} */
  const variantNames = new Set();
  for (const [base, bucket] of wiring.families) {
    for (const id of bucket.keys()) variantNames.add(base + "__" + id);
  }
  if (variantNames.size === 0) return [];
  /** @type {CleanupProblem[]} */
  const problems = [];
  for (const [file, facts] of factsByFile) {
    const owned = jsTsAdapter.candidateSuffixPattern.parseFileName(basename(file), registeredIds).kind !== null;
    if (owned) continue;
    /** @type {Array<{ start: number; end: number; candidateId: string | null }>} */
    const allowed = [];
    for (const importFact of facts.imports) allowed.push({ start: importFact.stmt.getFullStart(facts.sf), end: importFact.stmt.getEnd(), candidateId: null });
    for (const router of wiring.routers) {
      if (router.file !== file) continue;
      allowed.push({ start: router.stmt.getFullStart(facts.sf), end: router.stmt.getEnd(), candidateId: null });
    }
    for (const table of wiring.routeTables) {
      if (table.file !== file) continue;
      allowed.push({ start: table.decl.stmt.getFullStart(facts.sf), end: table.decl.stmt.getEnd(), candidateId: null });
    }
    for (const declFact of facts.decls) {
      if (declFact.suffixId !== null) allowed.push({ start: declFact.stmt.getFullStart(facts.sf), end: declFact.stmt.getEnd(), candidateId: null });
    }
    for (const testCall of facts.testCalls) {
      for (const mark of testCall.candidateMarks) allowed.push({ start: testCall.start, end: testCall.end, candidateId: mark });
    }
    for (const identifier of facts.identifiers) {
      if (!variantNames.has(identifier.text)) continue;
      const id = suffixIdOf(identifier.text, registeredIds);
      const hit = allowed.find((range) => identifier.start >= range.start && identifier.start < range.end && (range.candidateId === null || range.candidateId === id));
      if (hit === undefined) {
        problems.push({ code: "UNREGISTERED_VARIANT_REFERENCE", file, message: "未登记变体引用：" + file + " 里直接引用变体标识符 " + identifier.text + "（规格 3.4.2：变体直接引用只允许出现在候选自有文件、路由 / 变体内部、import 语句或 [@c:" + id + "] 标记的测试调用里）；恢复动作：改经路由函数引用，或移入候选自有文件 / 候选测试调用" });
      }
    }
  }
  return problems;
}

/**
 * 非字面量动态 import 判红（规格 3.4.4 第 5 条 / I5.10：接线相关文件只允许静态可追踪引用）。
 * 只核候选相关文件：候选自有文件，或标识符集里出现任一登记变体名的共享文件。
 * @param {Map<string, FileFacts>} factsByFile
 * @param {WiringFacts} wiring
 * @param {string[]} registeredIds
 * @returns {CleanupProblem[]}
 */
function dynamicImportProblems(factsByFile, wiring, registeredIds) {
  /** @type {Set<string>} */
  const variantNames = new Set();
  for (const [base, bucket] of wiring.families) {
    for (const id of bucket.keys()) variantNames.add(base + "__" + id);
  }
  /** @type {CleanupProblem[]} */
  const problems = [];
  for (const [file, facts] of factsByFile) {
    const scoped = jsTsAdapter.candidateSuffixPattern.parseFileName(basename(file), registeredIds).kind !== null
      || facts.identifiers.some((identifier) => variantNames.has(identifier.text));
    if (!scoped || facts.nonLiteralDynamicImports.length === 0) continue;
    problems.push({ code: "DYNAMIC_IMPORT_NON_LITERAL", file, message: "非字面量动态 import（" + file + " 第 " + (facts.nonLiteralDynamicImports.length) + " 处）：import 参数不是字符串字面量，清理无法静态追踪该引用（接线相关文件只允许静态引用）；恢复动作：改为字面量 import(\"./path.mjs\")，或把该动态加载移出候选相关文件" });
  }
  return problems;
}

/**
 * @param {CleanupProblem} first
 * @param {CleanupProblem} second
 * @returns {number}
 */
function compareProblems(first, second) {
  const fileOrder = (first.file ?? "").localeCompare(second.file ?? "");
  return fileOrder !== 0 ? fileOrder : first.code.localeCompare(second.code);
}

/**
 * @param {string} field
 * @returns {(first: Record<string, any>, second: Record<string, any>) => number}
 */
function compareBy(field) {
  return (first, second) => String(first[field]).localeCompare(String(second[field]));
}

/**
 * @param {string[]} first
 * @param {string[]} second
 * @returns {boolean}
 */
function sortedEqual(first, second) {
  const a = [...first].sort();
  const b = [...second].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** 候选清理计划（先算完不落盘；fileOps 只在 ok = true 时非空）。
 * @typedef {{
 *   ok: boolean;
 *   problems: CleanupProblem[];
 *   manualReview: Array<{ file: string; text: string; reason: string }>;
 *   fileOps: { deleteFiles: string[]; writeFiles: Array<{ path: string; content: string }>; renameSymbols: Array<{ file: string; from: string; to: string; replacements: number }> };
 *   previewDiffSummary: { filesDeleted: string[]; filesRenamed: Array<{ from: string; to: string }>; filesWritten: string[]; symbolRenames: Array<{ file: string; from: string; to: string; replacements: number }>; lineDelta: Array<{ path: string; before: number; after: number }> };
 *   retiredCandidates: string[];
 * }} CleanupPlan
 */

/**
 * 候选清理计划构建（纯内存、先算完不落盘；规格 3.4.4 原子声明替换顺序）。
 * @param {{ filesMap: Record<string, string>; candidates: string[]; selectedId: string; wiringModule?: string | string[] }} options
 *   filesMap = POSIX 相对路径 → 源码文本的内存快照（含源码与 package.json / 测试配置 / JSON）；
 *   wiringModule = 接线声明所在模块（限定的路由识别范围），缺省在全部文件里识别。
 * @returns {CleanupPlan}
 */
export function buildCleanupPlan(options) {
  const filesMap = options.filesMap;
  if (filesMap === null || typeof filesMap !== "object" || Object.keys(filesMap).length === 0) {
    throw new Error("参数错误：buildCleanupPlan 的 filesMap 必须是非空对象（POSIX 相对路径 → 源码文本），收到 " + JSON.stringify(filesMap) + "；恢复动作：把任务仓全部源码文本读进内存快照后传入");
  }
  const candidates = options.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0 || candidates.some((id) => typeof id !== "string" || !jsTsAdapter.candidateSuffixPattern.candidateId.test(id))) {
    throw new Error("参数错误：buildCleanupPlan 的 candidates 必须是全部匹配 ^[a-z][a-z0-9]{0,15}$ 的非空 id 数组，收到 " + JSON.stringify(candidates) + "；恢复动作：传当前批次登记候选集 C");
  }
  const selectedId = options.selectedId;
  if (typeof selectedId !== "string" || !candidates.includes(selectedId)) {
    throw new Error("参数错误：buildCleanupPlan 的 selectedId=" + JSON.stringify(selectedId) + " 不在登记候选集 [" + candidates.join(", ") + "]；恢复动作：selectedId 取登记候选集里的一个 id");
  }
  const losers = candidates.filter((id) => id !== selectedId);
  const wiringModules = options.wiringModule === undefined ? undefined : new Set(Array.isArray(options.wiringModule) ? options.wiringModule : [options.wiringModule]);
  /** @type {Map<string, string>} */
  const texts = new Map();
  for (const [path, content] of Object.entries(filesMap)) texts.set(path.replace(/\\/g, "/"), String(content));
  /** @type {Map<string, FileFacts>} */
  const factsByFile = new Map();
  for (const [path, text] of texts) {
    if (!hasSourceExt(path)) continue;
    factsByFile.set(path, collectFileFacts(path, text));
  }
  const originalRelSet = new Set(texts.keys());
  const originalTexts = new Map(texts);
  const wiring = analyzeWiring(factsByFile, candidates, wiringModules === undefined ? {} : { wiringModules });
  /** @type {CleanupProblem[]} */
  const problems = [];
  const fileOwnedKind = (/** @type {string} */ path) => jsTsAdapter.candidateSuffixPattern.parseFileName(basename(path), candidates).kind;
  const loserOwned = (/** @type {string} */ path) => {
    const id = ownedCandidateIdOf(path, candidates);
    return id !== null && id !== selectedId;
  };
  /** @type {Set<string>} */
  const deletedFiles = new Set();
  /** @type {Map<string, string>} */
  const movedOrRenamed = new Map();
  for (const path of texts.keys()) if (loserOwned(path)) deletedFiles.add(path);
  for (const duplicate of wiring.duplicateVariantDecls) {
    problems.push({ code: "DUPLICATE_VARIANT_DECL", file: duplicate.file, message: "同文件多变体声明重名冲突：" + duplicate.name + " 在 " + duplicate.file + " 里声明了多次；恢复动作：同名候选变体在一个模块里只声明一次" });
  }
  for (const ambiguous of wiring.ambiguousVariantDecls) {
    problems.push({ code: "AMBIGUOUS_VARIANT_DECL", file: ambiguous.files[0], message: "同名变体声明归属不明：" + ambiguous.name + " 同时声明于 " + ambiguous.files.join(" / ") + "；恢复动作：一个候选变体只声明一次" });
  }
  for (const path of factsByFile.keys()) {
    const facts = factsByFile.get(path);
    if (facts === undefined) continue;
    const parseDiagnostics = facts.sf.parseDiagnostics ?? [];
    if (parseDiagnostics.length > 0) {
      problems.push({ code: "PARSE_ERROR", file: path, message: "源文件语法解析失败：" + path + "；恢复动作：先修语法错误再清理" });
    }
  }
  const cleaningFamilies = [...wiring.families.entries()].filter(([, bucket]) => bucket.has(selectedId)).map(([base, bucket]) => ({ base, bucket }));
  for (const router of wiring.routers) {
    const bucket = wiring.families.get(router.base);
    problems.push(...routerTemplateProblems(router, bucket, candidates));
    if (router.form !== "none" && bucket !== undefined && !bucket.has(selectedId)) {
      problems.push({ code: "SELECTED_VARIANT_MISSING", file: router.file, message: "路由 " + router.base + "（" + router.file + "）覆盖了候选 " + selectedId + "，但没有 " + router.base + "__" + selectedId + " 变体声明；恢复动作：补变体声明或修正路由表" });
    }
  }
  for (const table of wiring.routeTables) {
    if (!sortedEqual(table.keys, candidates)) {
      problems.push({ code: "ROUTER_TEMPLATE", file: table.file, message: "路由表 " + table.decl.name + "（" + table.file + "）键集合 ≠ 登记候选集；恢复动作：路由表补齐全部候选键" });
    }
  }
  if (problems.length === 0) {
    problems.push(...unregisteredVariantReferenceProblems(factsByFile, wiring, candidates));
  }
  problems.sort(compareProblems);
  /** @type {CleanupPlan["manualReview"]} */
  const manualReview = [];
  if (problems.length > 0) return emptyPlan(problems, manualReview, candidates);
  /** @type {Map<string, Array<{ start: number; end: number; replacement: string }>>} */
  const editsByFile = new Map();
  const pushEdit = (/** @type {string} */ file, /** @type {{ start: number; end: number; replacement: string }} */ edit) => {
    const list = editsByFile.get(file);
    if (list === undefined) editsByFile.set(file, [edit]);
    else list.push(edit);
  };
  /** @type {Map<string, string>} */
  const holeByBase = new Map();
  wiring.routers.forEach((router, index) => {
    const token = WIRING_HOLE_PREFIX + index;
    holeByBase.set(router.base, token);
    const facts = factsByFile.get(router.file);
    if (facts === undefined) return;
    const range = statementRemovalRange(TS, facts.sf, router.stmt, facts.text);
    pushEdit(router.file, { start: range.start, end: range.end, replacement: token + ";" });
  });
  for (const router of wiring.routers) {
    const facts = factsByFile.get(router.file);
    if (facts === undefined) continue;
    const stmtText = router.stmt.getText(facts.sf);
    for (const declFact of facts.decls) {
      if (declFact.suffixId !== null || declFact.stmt === router.stmt) continue;
      if (!TS.isVariableStatement(declFact.stmt) || declFact.exported) continue;
      const namePattern = new RegExp("\\b" + escapeRegExp(declFact.name) + "\\b");
      if (!namePattern.test(stmtText)) continue;
      const range = statementRemovalRange(TS, facts.sf, declFact.stmt, facts.text);
      pushEdit(router.file, { start: range.start, end: range.end, replacement: "" });
    }
  }
  for (const table of wiring.routeTables) {
    const facts = factsByFile.get(table.file);
    if (facts === undefined) continue;
    const range = statementRemovalRange(TS, facts.sf, table.decl.stmt, facts.text);
    pushEdit(table.file, { start: range.start, end: range.end, replacement: "" });
  }
  /** @type {Map<string, Set<string>>} */
  const prunedLocalsByFile = new Map();
  const rememberPruned = (/** @type {string} */ file, /** @type {string} */ localName) => {
    const bucket = prunedLocalsByFile.get(file);
    if (bucket === undefined) prunedLocalsByFile.set(file, new Set([localName]));
    else bucket.add(localName);
  };
  for (const family of cleaningFamilies) {
    for (const [id, declFact] of family.bucket) {
      if (id === selectedId || !losers.includes(id)) continue;
      if (deletedFiles.has(declFact.file)) continue;
      const facts = factsByFile.get(declFact.file);
      if (facts === undefined) continue;
      const multiDecl = TS.isVariableStatement(declFact.stmt) && declFact.stmt.declarationList.declarations.length > 1;
      if (multiDecl) {
        const range = declSliceRange(TS, facts.sf, facts.text, declFact.decl);
        pushEdit(declFact.file, { start: range.start, end: range.end, replacement: "" });
      } else {
        const range = statementRemovalRange(TS, facts.sf, declFact.stmt, facts.text);
        pushEdit(declFact.file, { start: range.start, end: range.end, replacement: "" });
      }
    }
  }
  for (const [file, facts] of factsByFile) {
    if (deletedFiles.has(file)) continue;
    for (const testCall of facts.testCalls) {
      if (!testCall.candidateMarks.some((mark) => losers.includes(mark))) continue;
      pushEdit(file, { start: testCall.start, end: testCall.end, replacement: "" });
    }  }
  for (const [file, facts] of factsByFile) {
    if (deletedFiles.has(file)) continue;
    for (const importFact of facts.imports) {
      if (importFact.kind === "dynamic-import") continue;
      const resolved = resolveSpecifier(originalRelSet, file, importFact.specifier);
      const targetsDeleted = resolved !== null && deletedFiles.has(resolved);
      const loserNamedIds = importFact.named.map((element) => suffixIdOf(element.imported, candidates));
      const loserNamed = importFact.named.filter((element, index) => loserNamedIds[index] !== null && losers.includes(loserNamedIds[index]));
      const hasKeeperBinding = importFact.defaultName !== null || importFact.namespaceName !== null || importFact.named.length > loserNamed.length;
      if (targetsDeleted) {
        for (const element of importFact.named) rememberPruned(file, element.local);
        if (importFact.defaultName !== null) rememberPruned(file, importFact.defaultName);
        if (importFact.namespaceName !== null) rememberPruned(file, importFact.namespaceName);
        const range = statementRemovalRange(TS, facts.sf, importFact.stmt, facts.text);
        pushEdit(file, { start: range.start, end: range.end, replacement: "" });
        continue;
      }
      if (loserNamed.length === 0) continue;
      if (!hasKeeperBinding) {
        for (const element of loserNamed) rememberPruned(file, element.local);
        const range = statementRemovalRange(TS, facts.sf, importFact.stmt, facts.text);
        pushEdit(file, { start: range.start, end: range.end, replacement: "" });
        continue;
      }
      for (const element of loserNamed) {
        rememberPruned(file, element.local);
        pushEdit(file, { start: importElementRange(TS, facts.sf, facts.text, element.element).start, end: importElementRange(TS, facts.sf, facts.text, element.element).end, replacement: "" });
      }
    }
  }
  for (const [file, list] of editsByFile) texts.set(file, applyTextEdits(texts.get(file) ?? "", list));
  for (const text of originalTexts.values()) {
    if (text.includes(WIRING_HOLE_PREFIX)) {
      problems.push({ code: "WIRING_HOLE_COLLISION", file: null, message: "接线洞占位标识符与源码现有标识符相撞（" + WIRING_HOLE_PREFIX + " 前缀）；恢复动作：报给 trellis 维护者调整占位前缀" });
      break;
    }
  }
  if (problems.length > 0) return emptyPlan(problems.sort(compareProblems), manualReview, candidates);
  /** 第二轮：选中候选变体符号重命名到最终名（路由声明已在第一轮删除，最终名此刻空闲——先消除声明再重命名引用）。 */
  /** @type {CleanupPlan["fileOps"]["renameSymbols"]} */
  const renameSymbols = [];
  for (const family of cleaningFamilies.sort(compareBy("base"))) {
    const variant = family.bucket.get(selectedId);
    if (variant === undefined) continue;
    const from = family.base + "__" + selectedId;
    const facts = factsByFile.get(variant.file);
    if (facts === undefined) {
      problems.push({ code: "SELECTED_VARIANT_MISSING", file: variant.file, message: "选中变体声明所在文件不在源码集合：" + variant.file + "；恢复动作：核对 filesMap 是否包含该文件" });
      continue;
    }
    const currentText = texts.get(variant.file) ?? "";
    const sf = TS.createSourceFile(variant.file, currentText, TS.ScriptTarget.Latest, true);
    if (findDeclNamePosition(TS, sf, from) === null) {
      problems.push({ code: "SELECTED_VARIANT_MISSING", file: variant.file, message: "选中变体声明 " + from + " 在 " + variant.file + " 里找不到（第一轮编辑后丢失）；恢复动作：核对候选声明归属扫描结果" });
      continue;
    }
    const rename = renameSymbolInMemory(TS, MODULE_DIR, texts, variant.file, from, family.base);
    if (rename.replacements === 0) {
      problems.push({ code: "RENAME_FAILED", file: variant.file, message: "符号重命名零替换：" + from + " → " + family.base + "（" + variant.file + "）；恢复动作：核对变体声明与引用形态后重试" });
      continue;
    }
    renameSymbols.push({ file: variant.file, from, to: family.base, replacements: rename.replacements });
  }
  /** 第三轮：接线拼接——把选中候选变体（已改名最终名）搬进路由声明的位置。 */
  for (const family of cleaningFamilies.sort(compareBy("base"))) {
    const router = wiring.routers.find((entry) => entry.base === family.base);
    const variant = family.bucket.get(selectedId);
    if (variant === undefined || router === undefined) continue;
    const routerFile = router.file;
    const token = holeByBase.get(family.base);
    if (token === undefined) continue;
    const variantOwned = fileOwnedKind(variant.file) !== null;
    /** @type {string} */
    let spliceText;
    /** @type {{ start: number; end: number } | null} */
    let variantRemoval = null;
    if (variantOwned) {
      deletedFiles.add(variant.file);
      movedOrRenamed.set(variant.file, routerFile);
      spliceText = variantFileSpliceText(texts, routerFile, variant.file, texts.get(variant.file) ?? "", originalRelSet, manualReview);
    } else {
      const sf = TS.createSourceFile(variant.file, texts.get(variant.file) ?? "", TS.ScriptTarget.Latest, true);
      const statement = findStatementOfDecl(TS, sf, family.base);
      if (statement === null) {
        problems.push({ code: "SELECTED_VARIANT_MISSING", file: variant.file, message: "选中变体声明 " + family.base + "（" + variant.file + "）在重命名后找不到；恢复动作：核对第一、二轮编辑结果" });
        continue;
      }
      spliceText = sf.text.slice(statement.getStart(sf), statement.getEnd());
      const variantText = texts.get(variant.file) ?? "";
      variantRemoval = statementRemovalRange(TS, sf, statement, variantText);
    }
    const holeToken = token + ";";
    const routerText = texts.get(routerFile) ?? "";
    const holeIndex = routerText.indexOf(holeToken);
    if (holeIndex === -1) {
      problems.push({ code: "WIRING_HOLE_RESIDUE", file: routerFile, message: "路由接线洞占位符缺失：" + family.base + "（" + routerFile + "）；恢复动作：报给 trellis 维护者" });
      continue;
    }
    texts.set(routerFile, routerText.replace(holeToken, spliceText));
    if (variantRemoval !== null) {
      const delta = spliceText.length - holeToken.length;
      const startShift = variant.file === routerFile && variantRemoval.start > holeIndex ? delta : 0;
      const endShift = variant.file === routerFile && variantRemoval.end > holeIndex ? delta : 0;
      const after = texts.get(variant.file) ?? "";
      texts.set(variant.file, applyTextEdits(after, [{ start: variantRemoval.start + startShift, end: variantRemoval.end + endShift, replacement: "" }]));
    }
  }
  /** 第三轮补充：无路由函数的文件级候选回退为文件改名（去后缀目标必须空闲，含大小写不敏感检查）。 */
  for (const family of cleaningFamilies.sort(compareBy("base"))) {
    const router = wiring.routers.find((entry) => entry.base === family.base);
    const variant = family.bucket.get(selectedId);
    if (variant === undefined || router !== undefined || fileOwnedKind(variant.file) === null || deletedFiles.has(variant.file)) continue;
    const desuffixed = deSuffixFileName(basename(variant.file), candidates);
    if (desuffixed === null) continue;
    const targetRel = posixJoin(posixDirname(variant.file), desuffixed.to);
    const surviving = [...texts.keys()].filter((path) => !deletedFiles.has(path));
    const collision = surviving.find((path) => path !== variant.file && path.toLowerCase() === targetRel.toLowerCase());
    if (collision !== undefined) {
      problems.push({ code: "TARGET_PATH_EXISTS", file: variant.file, message: "候选最终路径冲突：" + variant.file + " → " + targetRel + " 与现存文件 " + collision + " 相撞（大小写不敏感文件系统上会覆盖）；恢复动作：改名冲突文件或调整候选文件主名" });
      continue;
    }
    deletedFiles.add(variant.file);
    movedOrRenamed.set(variant.file, targetRel);
  }
  /** 选中候选的自有测试文件一律去后缀改名（整文件属于该候选）。 */
  for (const path of [...texts.keys()].sort()) {
    if (deletedFiles.has(path) || movedOrRenamed.has(path)) continue;
    if (fileOwnedKind(path) !== "test") continue;
    const desuffixed = deSuffixFileName(basename(path), candidates);
    if (desuffixed === null) continue;
    movedOrRenamed.set(path, posixJoin(posixDirname(path), desuffixed.to));
  }
  /** 第四轮：跨文件 import 路径改写（被移动模块的引用改指接线模块；被改名模块的引用改指新路径）。 */
  for (const [file, facts] of factsByFile) {
    if (deletedFiles.has(file)) continue;
    /** @type {Map<string, string>} */
    const dynamicRewrites = new Map();
    for (const importFact of facts.imports) {
      if (importFact.kind !== "dynamic-import") continue;
      const resolved = resolveSpecifier(originalRelSet, file, importFact.specifier);
      if (resolved === null || !movedOrRenamed.has(resolved)) continue;
      const target = movedOrRenamed.get(resolved);
      if (target === undefined) continue;
      dynamicRewrites.set(resolved, target);
    }
    for (const [resolvedOld, target] of dynamicRewrites) {
      rewriteDynamicImportSpecifiers(texts, file, resolvedOld, target, originalRelSet);
    }
    const currentText = texts.get(file) ?? "";
    const sf = TS.createSourceFile(file, currentText, TS.ScriptTarget.Latest, true);
    /** @type {Array<{ start: number; end: number; replacement: string }>} */
    const edits = [];
    for (const statement of sf.statements) {
      if (!TS.isImportDeclaration(statement) && !TS.isExportDeclaration(statement)) continue;
      const specifierNode = statement.moduleSpecifier;
      if (specifierNode === undefined || !TS.isStringLiteral(specifierNode)) continue;
      const resolved = resolveSpecifier(originalRelSet, file, specifierNode.text);
      if (resolved === null) continue;
      const localBindingNames = importClauseLocalNames(TS, statement);
      const target = movedOrRenamed.get(resolved);
      if (target !== undefined) {
        if (target === file) {
          edits.push({ start: statement.getStart(sf), end: statement.getEnd(), replacement: "" });
          continue;
        }
        const quote = currentText[specifierNode.getStart(sf)];
        edits.push({ start: specifierNode.getStart(sf), end: specifierNode.getEnd(), replacement: quote + posixImportSpecifier(file, target) + quote });
        continue;
      }
      if (deletedFiles.has(resolved)) {
        edits.push({ start: statement.getStart(sf), end: statement.getEnd(), replacement: "" });
        for (const local of localBindingNames) rememberPruned(file, local);
        continue;
      }
    }
    if (edits.length > 0) texts.set(file, applyTextEdits(currentText, edits));
  }
  /** 第五轮：引用矩阵——package.json 入口 / 测试配置 glob / JSON $ref（规格 3.4.4 第 5 条）。 */
  const packageJsonPath = [...texts.keys()].find((path) => path === "package.json");
  if (packageJsonPath !== undefined) {
    const result = rewritePackageJsonEntry(texts.get(packageJsonPath) ?? "", deletedFiles, movedOrRenamed, losers, selectedId, cleaningFamilies.map((family) => family.base));
    if (result.problem !== null) problems.push(result.problem);
    for (const review of result.manualReview) manualReview.push(review);
    if (result.changed) texts.set(packageJsonPath, result.text);
  }
  for (const path of [...texts.keys()].sort()) {
    if (deletedFiles.has(path) || movedOrRenamed.has(path) || !/^(vitest|jest)\.config\.(ts|mts|js|mjs)$/.test(basename(path))) continue;
    const result = rewriteTestConfigGlobs(texts.get(path) ?? "", path, deletedFiles, movedOrRenamed);
    for (const review of result.manualReview) manualReview.push(review);
    if (result.changed) texts.set(path, result.text);
  }
  for (const path of [...texts.keys()].sort()) {
    if (deletedFiles.has(path) || movedOrRenamed.has(path) || !path.endsWith(".json") || path === packageJsonPath) continue;
    const result = rewriteJsonRefs(texts.get(path) ?? "", path, losers, selectedId, cleaningFamilies.map((family) => family.base));
    if (result.problem !== null) problems.push(result.problem);
    if (result.changed) texts.set(path, result.text);
  }
  /** 第六轮：终检（残留标识符 / 最终名唯一 / 悬空引用 / 占位残留 / 语法解析）。 */
  /** @type {Array<{ path: string; before: number; after: number }>} */
  const lineDelta = [];
  /** @type {Array<{ path: string; content: string }>} */
  const writeFiles = [];
  /** @type {string[]} */
  const retiredNames = [];
  for (const family of cleaningFamilies) {
    for (const id of family.bucket.keys()) retiredNames.push(family.base + "__" + id);
  }
  for (const path of [...texts.keys()].sort()) {
    if (deletedFiles.has(path)) continue;
    const finalText = texts.get(path) ?? "";
    if (hasSourceExt(path)) {
    const sf = TS.createSourceFile(path, finalText, TS.ScriptTarget.Latest, true);
    const parseDiagnostics = sf.parseDiagnostics ?? [];
    if (parseDiagnostics.length > 0) {
      problems.push({ code: "PARSE_ERROR", file: path, message: "清理后语法解析失败：" + path + "（" + TS.flattenDiagnosticMessageText(parseDiagnostics[0].messageText, "●") + "）；恢复动作：核对清理计划，报给 trellis 维护者" });
    }
    const visitIdentifier = (/** @type {any} */ node) => {
      if (TS.isIdentifier(node)) {
        const id = suffixIdOf(node.text, candidates);
        if (id !== null) problems.push({ code: "RESIDUAL_SUFFIX", file: path, message: "清理后残留候选标识符：" + node.text + "（" + path + "）；恢复动作：核对清理计划，报给 trellis 维护者" });
      }
      TS.forEachChild(node, visitIdentifier);
    };
    TS.forEachChild(sf, visitIdentifier);
    if (finalText.includes(WIRING_HOLE_PREFIX)) {
      problems.push({ code: "WIRING_HOLE_RESIDUE", file: path, message: "接线洞占位符残留：" + path + "；恢复动作：核对路由拼接结果，报给 trellis 维护者" });
    }
    const pruned = prunedLocalsByFile.get(path);
    if (pruned !== undefined) {
      for (const local of pruned) {
        if (new RegExp("\\b" + escapeRegExp(local) + "\\b").test(finalText)) {
          problems.push({ code: "DANGLING_REFERENCE", file: path, message: "清理后悬空引用：" + local + "（" + path + "）的 import 已删除但标识符仍被使用；恢复动作：先移除该使用点或改为路由引用再清理" });
        }
      }
    }
    for (const literal of collectFileFacts(path, finalText).stringLiterals) {
      if (literal.inImport) continue;
      const retiredHits = [...retiredNames, ...retiredNames.map((name) => name + ".mjs"), ...retiredNames.map((name) => name + ".js"), ...retiredNames.map((name) => name + ".ts")];
      const hit = retiredHits.find((name) => literal.text === name)
        ?? [...deletedFiles, ...movedOrRenamed.keys()].find((old) => literal.text === old || literal.text === basename(old) || literal.text === "./" + old);
      if (hit !== undefined) {
        manualReview.push({ file: path, text: literal.text, reason: "与落选候选 / 已清理路径同名的字符串字面量（只报告不盲改，供外层检查者核对）" });
      }
    }
    for (const family of cleaningFamilies) {
      const declCount = countDeclsNamed(TS, sf, family.base);
      if (declCount > 1) problems.push({ code: "DUPLICATE_FINAL_DECL", file: path, message: "清理后最终名重复声明：" + family.base + " 在 " + path + " 里声明 " + declCount + " 次；恢复动作：核对路由替换结果，报给 trellis 维护者" });
    }
    }
    const originalLineCount = (originalTexts.get(path) ?? "").split("\n").length;
    const finalLineCount = finalText.split("\n").length;
    if (!movedOrRenamed.has(path) && finalText !== originalTexts.get(path)) {
      writeFiles.push({ path, content: finalText });
      lineDelta.push({ path, before: originalLineCount, after: finalLineCount });
    }
  }
  for (const family of cleaningFamilies) {
    const holders = [...texts.keys()].filter((path) => !deletedFiles.has(path) && hasSourceExt(path) && countDeclsNamed(TS, TS.createSourceFile(path, texts.get(path) ?? "", TS.ScriptTarget.Latest, true), family.base) > 0);
    if (holders.length === 0) {
      problems.push({ code: "MISSING_FINAL_DECL", file: null, message: "清理后最终名声明缺失：" + family.base + " 全树无声明；恢复动作：核对选中变体与路由替换结果，报给 trellis 维护者" });
    }
  }
  for (const [oldPath, target] of [...movedOrRenamed.entries()].sort(compareBy2)) {
    if (deletedFiles.has(oldPath)) continue;
    const content = texts.get(oldPath);
    if (content === undefined) continue;
    writeFiles.push({ path: target, content });
    lineDelta.push({ path: target, before: (originalTexts.get(oldPath) ?? "").split("\n").length, after: content.split("\n").length });
  }
  problems.sort(compareProblems);
  if (problems.length > 0) {
    return { ok: false, problems, manualReview, fileOps: { deleteFiles: [], writeFiles: [], renameSymbols: [] }, previewDiffSummary: { filesDeleted: [], filesRenamed: [], filesWritten: [], symbolRenames: [], lineDelta: [] }, retiredCandidates: [...candidates] };
  }
  return {
    ok: problems.length === 0,
    problems,
    manualReview,
    fileOps: {
      deleteFiles: [...new Set([...deletedFiles, ...movedOrRenamed.keys()])].sort(),
      writeFiles: writeFiles.sort((first, second) => first.path.localeCompare(second.path)),
      renameSymbols,
    },
    previewDiffSummary: {
      filesDeleted: [...new Set([...deletedFiles, ...movedOrRenamed.keys()])].sort(),
      filesRenamed: [...movedOrRenamed.entries()].map(([from, to]) => ({ from, to })).sort((first, second) => first.from.localeCompare(second.from)),
      filesWritten: writeFiles.map((entry) => entry.path),
      symbolRenames: renameSymbols,
      lineDelta,
    },
    retiredCandidates: [...candidates],
  };
}

/**
 * 文件级候选归属 id（parseFileName 登记命中才返回；基线同名后缀不算）。
 * @param {string} path
 * @param {string[]} registeredIds
 * @returns {string | null}
 */
function ownedCandidateIdOf(path, registeredIds) {
  const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(basename(path), registeredIds);
  return parsed.kind !== null && parsed.registered && parsed.candidateId !== null ? parsed.candidateId : null;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 相对说明符 → 内存文件表里的 POSIX 相对路径（先精确命中，再按源码后缀探测，最后 index 探测）。
 * @param {Set<string>} relSet
 * @param {string} fromFile
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveSpecifier(relSet, fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = posixJoin(posixDirname(fromFile), specifier);
  const candidates = [base];
  for (const ext of SOURCE_EXTENSIONS) candidates.push(base + "." + ext);
  const indexBase = posixJoin(base, "index");
  for (const ext of SOURCE_EXTENSIONS) candidates.push(indexBase + "." + ext);
  return candidates.find((candidate) => relSet.has(candidate)) ?? null;
}

/**
 * @param {CleanupProblem[]} problems
 * @param {CleanupPlan["manualReview"]} manualReview
 * @param {string[]} candidates
 * @returns {CleanupPlan}
 */
function emptyPlan(problems, manualReview, candidates) {
  return {
    ok: false,
    problems,
    manualReview,
    fileOps: { deleteFiles: [], writeFiles: [], renameSymbols: [] },
    previewDiffSummary: { filesDeleted: [], filesRenamed: [], filesWritten: [], symbolRenames: [], lineDelta: [] },
    retiredCandidates: [...candidates],
  };
}

/**
 * @param {[string, string]} first
 * @param {[string, string]} second
 * @returns {number}
 */
function compareBy2(first, second) {
  return first[0].localeCompare(second[0]);
}

/**
 * 内存符号重命名：typescript 语言服务 findRenameLocations 定位全部引用（含跨文件 import 绑定与递归自引用），
 * 只改传入的内存文本表，不落盘（清理先算完不落盘的合同要求）。
 * @param {CleanerTs} ts
 * @param {string} rootDir 内存文件表的虚拟根（路径推导用，不触盘）
 * @param {Map<string, string>} filesMap POSIX 相对路径 → 当前文本（原地更新）
 * @param {string} declFileRel 声明所在文件（相对路径）
 * @param {string} symbolName 现名（含候选后缀形态）
 * @param {string} newName 最终名
 * @returns {{ changedFiles: string[]; replacements: number }}
 */
function renameSymbolInMemory(ts, rootDir, filesMap, declFileRel, symbolName, newName) {
  const rootNames = [...filesMap.keys()].filter((path) => hasSourceExt(path)).map((path) => join(rootDir, path));
  const targetAbs = join(rootDir, declFileRel);
  const compilerOptions = { allowJs: true, checkJs: false, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext };
  const languageService = ts.createLanguageService({
    getScriptFileNames: () => rootNames,
    getScriptVersion: () => "w8",
    getScriptSnapshot(/** @type {string} */ fileName) {
      const memory = filesMap.get(toPosixRel(rootDir, fileName));
      if (memory !== undefined) return ts.ScriptSnapshot.fromString(memory);
      if (existsSync(fileName)) return ts.ScriptSnapshot.fromString(readFileSync(fileName, "utf8"));
      return ts.ScriptSnapshot.fromString("");
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: () => join(typescriptLibRoot(ts), "lib.esnext.d.ts"),
    fileExists: (/** @type {string} */ fileName) => filesMap.has(toPosixRel(rootDir, fileName)) || ts.sys.fileExists(fileName),
    readFile: (/** @type {string} */ fileName) => {
      const memory = filesMap.get(toPosixRel(rootDir, fileName));
      return memory !== undefined ? memory : ts.sys.readFile(fileName);
    },
    readDirectory: ts.sys.readDirectory,
    getDirectories: ts.sys.getDirectories,
  });
  const declText = filesMap.get(declFileRel) ?? "";
  const declSf = ts.createSourceFile(declFileRel, declText, ts.ScriptTarget.Latest, true);
  const position = findDeclNamePosition(ts, declSf, symbolName);
  if (position === null) {
    throw new Error("参数错误：内存重命名在 " + declFileRel + " 找不到符号 " + symbolName + " 的声明名；恢复动作：核对符号名（含候选后缀形态）");
  }
  const spans = languageService.findRenameLocations(targetAbs, position, false, false, false) || [];
  let replacements = 0;
  /** @type {Map<string, string>} */
  const changed = new Map();
  for (const span of [...spans].sort((first, second) => second.textSpan.start - first.textSpan.start)) {
    const rel = toPosixRel(rootDir, span.fileName);
    const current = changed.get(rel) ?? filesMap.get(rel);
    if (current === undefined) continue;
    changed.set(rel, current.slice(0, span.textSpan.start) + newName + current.slice(span.textSpan.start + span.textSpan.length));
    replacements++;
  }
  for (const [rel, text] of changed) filesMap.set(rel, text);
  return { changedFiles: [...changed.keys()].sort(), replacements };
}

/**
 * typescript 包根目录（语言服务默认 lib 定位用）。
 * @param {CleanerTs} ts
 * @returns {string}
 */
function typescriptLibRoot(ts) {
  const mainEntry = ts.main ?? createRequire(import.meta.url).resolve("typescript");
  return dirname(dirname(mainEntry));
}

/**
 * 顶层声明名为 name 的语句。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} name
 * @returns {any} null = 未找到
 */
function findStatementOfDecl(ts, sourceFile, name) {
  for (const statement of sourceFile.statements) {
    const declared = statementDeclarationNames(ts, statement);
    if (declared.includes(name)) return statement;
  }
  return null;
}

/**
 * 文件级候选整文件拼接的拼接文本与 import 合并：变体文件里的 import 语句不随正文拼接进路由文件，
 * 与路由文件说明符相同的 import 合并具名绑定（本地名已占用的元素跳过并登记 manualReview），
 * 其余 import 原样并进拼接文本头部。
 * @param {Map<string, string>} texts
 * @param {string} routerFile
 * @param {string} variantFile
 * @param {string} variantText
 * @param {Set<string>} originalRelSet
 * @param {CleanupPlan["manualReview"]} manualReview
 * @returns {string} 拼接正文（非 import 语句，保序）
 */
function variantFileSpliceText(texts, routerFile, variantFile, variantText, originalRelSet, manualReview) {
  const sf = TS.createSourceFile(variantFile, variantText, TS.ScriptTarget.Latest, true);
  const routerText = texts.get(routerFile) ?? "";
  const routerSf = TS.createSourceFile(routerFile, routerText, TS.ScriptTarget.Latest, true);
  /** @type {string[]} */
  const importTexts = [];
  /** @type {string[]} */
  const bodyTexts = [];
  for (const statement of sf.statements) {
    if (TS.isImportDeclaration(statement)) {
      const specifier = TS.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      const resolved = specifier !== null ? resolveSpecifier(originalRelSet, variantFile, specifier) : null;
      const twin = resolved !== null ? findRouterImportBySpecifier(routerSf, routerFile, resolved, originalRelSet) : null;
      if (twin === null || mergeImportBindings(texts, routerFile, routerText, twin, statement, variantText, sf, manualReview) === "appended") {
        importTexts.push(variantText.slice(statement.getStart(sf), statement.getEnd()));
      }
      continue;
    }
    bodyTexts.push(variantText.slice(statement.getStart(sf), statement.getEnd()));
  }
  return [...importTexts, ...bodyTexts].join("\n");
}

/**
 * 路由文件里说明符解析到同一目标的 import 语句。
 * @param {any} routerSf
 * @param {string} routerFile
 * @param {string} resolved
 * @param {Set<string>} originalRelSet
 * @returns {any} null = 无同说明符 import
 */
function findRouterImportBySpecifier(routerSf, routerFile, resolved, originalRelSet) {
  for (const statement of routerSf.statements) {
    if (!TS.isImportDeclaration(statement) || !TS.isStringLiteral(statement.moduleSpecifier)) continue;
    if (resolveSpecifier(originalRelSet, routerFile, statement.moduleSpecifier.text) === resolved) return statement;
  }
  return null;
}

/**
 * 同说明符 import 的具名绑定合并：变体侧元素在路由侧缺失且本地名未占用时插入路由侧花括号；
 * 返回 "merged"（不重复拼接）或 "appended"（路由侧无可合并绑定，调用方原样拼接整条 import）。
 * @param {Map<string, string>} texts
 * @param {string} routerFile
 * @param {string} routerText
 * @param {any} twin
 * @param {any} variantImport
 * @param {string} variantText
 * @param {any} variantSf
 * @param {CleanupPlan["manualReview"]} manualReview
 * @returns {"merged" | "appended"}
 */
function mergeImportBindings(texts, routerFile, routerText, twin, variantImport, variantText, variantSf, manualReview) {
  const clause = variantImport.importClause;
  if (clause === undefined) return "merged";
  const hasDefaultOrNamespace = clause.name !== undefined || (clause.namedBindings !== undefined && TS.isNamespaceImport(clause.namedBindings));
  const namedBindings = clause.namedBindings !== undefined && TS.isNamedImports(clause.namedBindings) ? clause.namedBindings : null;
  if (namedBindings === null || namedBindings.elements.length === 0) {
    return hasDefaultOrNamespace && !localNameOccupied(routerText, clause.name?.text ?? "") ? "appended" : "merged";
  }
  const missing = namedBindings.elements.filter((/** @type {any} */ element) => !localNameOccupied(routerText, element.name.text));
  const skipped = namedBindings.elements.length - missing.length;
  if (skipped > 0) {
    manualReview.push({ file: routerFile, text: variantText.slice(variantImport.getStart(variantSf), variantImport.getEnd(variantSf)), reason: "变体文件 import 与路由文件本地名占用冲突，被跳过的元素需人工核对（只报告不盲改）" });
  }
  if (missing.length === 0) return "merged";
  const openBrace = routerText.indexOf("{", twin.getStart());
  const closeBrace = routerText.indexOf("}", openBrace);
  if (openBrace === -1 || closeBrace === -1) return "appended";
  const joined = missing.map((/** @type {any} */ element) => variantText.slice(element.getStart(variantSf), element.getEnd(variantSf))).join(", ");
  const insertAt = routerText[closeBrace - 1].trim() === "" ? closeBrace - 1 : closeBrace;
  const insertion = (routerText[insertAt - 1] === "{" ? " " : " ") + joined;
  texts.set(routerFile, routerText.slice(0, insertAt) + insertion + routerText.slice(insertAt));
  return "merged";
}

/**
 * 本地名是否已在文本里被占用（词边界匹配）。
 * @param {string} text
 * @param {string} localName
 * @returns {boolean}
 */
function localNameOccupied(text, localName) {
  if (localName === undefined || localName === null || localName === "") return true;
  return new RegExp("\\b" + escapeRegExp(localName) + "\\b").test(text);
}

/**
 * 语句直接声明名清单（函数 / 类 / 接口 / 类型别名 / 枚举 / 变量声明列表，标识符名）。
 * @param {CleanerTs} ts
 * @param {any} statement
 * @returns {string[]}
 */
function statementDeclarationNames(ts, statement) {
  const direct = (/** @type {any} */ node) => node.name !== undefined && ts.isIdentifier(node.name) ? [node.name.text] : [];
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) return direct(statement);
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.filter((/** @type {any} */ decl) => ts.isIdentifier(decl.name)).map((/** @type {any} */ decl) => decl.name.text);
  }
  return [];
}

/**
 * 语句里声明名为 name 的顶层声明个数。
 * @param {CleanerTs} ts
 * @param {any} sourceFile
 * @param {string} name
 * @returns {number}
 */
function countDeclsNamed(ts, sourceFile, name) {
  let count = 0;
  const visit = (/** @type {any} */ node) => {
    const isDecl = ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isVariableDeclaration(node);
    if (isDecl && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === name) count++;
  };
  for (const statement of sourceFile.statements) forEachNode(ts, statement, visit);
  return count;
}

/**
 * import / export-from 语句绑定的本地名清单（export-from 无本地绑定）。
 * @param {CleanerTs} ts
 * @param {any} statement
 * @returns {string[]}
 */
function importClauseLocalNames(ts, statement) {
  if (ts.isExportDeclaration(statement)) return [];
  const clause = statement.importClause;
  if (clause === undefined) return [];
  /** @type {string[]} */
  const names = [];
  if (clause.name !== undefined) names.push(clause.name.text);
  if (clause.namedBindings !== undefined) {
    if (ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text);
    else for (const element of clause.namedBindings.elements) names.push(element.name.text);
  }
  return names;
}

/**
 * 字面量动态 import 的说明符改写（在当前文本里重找调用点，避免陈旧偏移）。
 * @param {Map<string, string>} texts
 * @param {string} file
 * @param {string} resolvedOld 原说明符解析到的旧相对路径
 * @param {string} target 新目标相对路径
 * @param {Set<string>} originalRelSet
 * @returns {void}
 */
function rewriteDynamicImportSpecifiers(texts, file, resolvedOld, target, originalRelSet) {
  const currentText = texts.get(file) ?? "";
  const sf = TS.createSourceFile(file, currentText, TS.ScriptTarget.Latest, true);
  /** @type {Array<{ start: number; end: number; replacement: string }>} */
  const edits = [];
  const visit = (/** @type {any} */ node) => {
    if (TS.isCallExpression(node) && node.expression.kind === TS.SyntaxKind.ImportKeyword && node.arguments.length === 1 && TS.isStringLiteral(node.arguments[0])) {
      if (resolveSpecifier(originalRelSet, file, node.arguments[0].text) === resolvedOld) {
        const literal = node.arguments[0];
        const quote = currentText[literal.getStart(sf)];
        edits.push({ start: literal.getStart(sf), end: literal.getEnd(), replacement: quote + posixImportSpecifier(file, target) + quote });
      }
    }
    TS.forEachChild(node, visit);
  };
  TS.forEachChild(sf, visit);
  if (edits.length > 0) texts.set(file, applyTextEdits(currentText, edits));
}

/**
 * package.json 入口矩阵改写（main / module / bin / exports）：选中候选路径改指清理后目标；落选路径引用判红；
 * scripts.test 里的落选文件名字面量只报告不盲改。
 * @param {string} text
 * @param {Set<string>} deletedFiles
 * @param {Map<string, string>} movedOrRenamed
 * @param {string[]} losers
 * @param {string} selectedId
 * @param {string[]} bases
 * @returns {{ text: string; changed: boolean; problem: CleanupProblem | null; manualReview: Array<{ file: string; text: string; reason: string }> }}
 */
function rewritePackageJsonEntry(text, deletedFiles, movedOrRenamed, losers, selectedId, bases) {
  /** @type {any} */
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return { text, changed: false, problem: null, manualReview: [{ file: "package.json", text: "", reason: "package.json 不是合法 JSON，入口矩阵未改写（只报告）；恢复动作：手工核对 main / module / bin / exports 是否引用候选文件" }] };
  }
  /** @type {CleanupProblem | null} */
  let problem = null;
  /** @type {Array<{ file: string; text: string; reason: string }>} */
  const manualReview = [];
  let changed = false;
  /** @type {(value: any) => any} */
  const rewriteValue = (/** @type {any} */ value) => {
    if (typeof value === "string") {
      let out = value;
      for (const [oldPath, target] of movedOrRenamed) {
        const variants = [[oldPath, target], ["./" + oldPath, "./" + target]];
        for (const [variant, replacement] of variants) {
          if (out === variant) { out = replacement; changed = true; break; }
          if (out.includes(variant)) { out = out.split(variant).join(replacement); changed = true; }
        }
      }
      for (const oldPath of deletedFiles) {
        if (out.includes(oldPath) || out.includes("./" + oldPath)) {
          problem = { code: "PACKAGE_LOSER_REFERENCE", file: "package.json", message: "package.json 引用落选候选文件：" + out + "（" + oldPath + " 已删除）；恢复动作：先移除该入口引用再清理" };
        }
      }
      return out;
    }
    if (Array.isArray(value)) return value.map(rewriteValue);
    if (value !== null && typeof value === "object") {
      /** @type {Record<string, any>} */
      const out = {};
      for (const [key, entry] of Object.entries(value)) out[key] = rewriteValue(entry);
      return out;
    }
    return value;
  };
  for (const field of ["main", "module", "bin", "exports"]) {
    if (pkg[field] === undefined) continue;
    pkg[field] = rewriteValue(pkg[field]);
  }
  const scripts = pkg.scripts;
  const retiredNames = bases.flatMap((base) => losers.map((id) => base + "__" + id));
  if (scripts !== undefined && typeof scripts.test === "string") {
    const retiredFileHits = [...deletedFiles, ...movedOrRenamed.keys()].filter((oldPath) => scripts.test.includes(oldPath) || scripts.test.includes(basename(oldPath)));
    if (retiredFileHits.length > 0 || retiredNames.some((name) => scripts.test.includes(name)) || new RegExp("__(" + losers.join("|") + ")\\b").test(scripts.test)) {
      manualReview.push({ file: "package.json", text: scripts.test, reason: "scripts.test 含落选候选文件名字面量（只报告不盲改 shell 字符串，供外层检查者核对）" });
    }
  }
  const nextText = changed ? JSON.stringify(pkg, null, 2) + "\n" : text;
  return { text: problem === null ? nextText : text, changed: changed && problem === null, problem, manualReview };
}

/**
 * 测试配置 glob 改写（vitest / jest config 的字符串数组元素）：被删文件元素删除，改名文件元素改指新路径；
 * 其余含候选后缀的字面量只报告。
 * @param {string} text
 * @param {string} path
 * @param {Set<string>} deletedFiles
 * @param {Map<string, string>} movedOrRenamed
 * @returns {{ text: string; changed: boolean; manualReview: Array<{ file: string; text: string; reason: string }> }}
 */
function rewriteTestConfigGlobs(text, path, deletedFiles, movedOrRenamed) {
  const sf = TS.createSourceFile(path, text, TS.ScriptTarget.Latest, true);
  /** @type {Array<{ start: number; end: number; replacement: string }>} */
  const edits = [];
  /** @type {Array<{ file: string; text: string; reason: string }>} */
  const manualReview = [];
  const visit = (/** @type {any} */ node) => {
    if (TS.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        if (!TS.isStringLiteral(element)) continue;
        const value = element.text;
        const renamedTarget = [...movedOrRenamed.entries()].find(([oldPath]) => value === oldPath || value === "./" + oldPath);
        if (renamedTarget !== undefined) {
          const quote = text[element.getStart(sf)];
          edits.push({ start: element.getStart(sf), end: element.getEnd(), replacement: quote + renamedTarget[1] + quote });
          continue;
        }
        const deletedHit = [...deletedFiles].find((oldPath) => value === oldPath || value === "./" + oldPath || value === basename(oldPath));
        if (deletedHit !== undefined) {
          let start = element.getStart(sf);
          let end = element.getEnd();
          if (text[start - 1] === ",") start -= 1;
          else if (text[end] === ",") end += 1;
          edits.push({ start, end, replacement: "" });
          continue;
        }
        if (/__[a-z][a-z0-9]{0,15}\b/.test(value)) {
          manualReview.push({ file: path, text: value, reason: "测试配置字面量含候选后缀但未精确匹配被清理文件（只报告不盲改，供外层检查者核对）" });
        }
      }
    }
    TS.forEachChild(node, visit);
  };
  TS.forEachChild(sf, visit);
  const changed = edits.length > 0;
  return { text: changed ? applyTextEdits(text, edits) : text, changed, manualReview };
}

/**
 * JSON $ref 矩阵改写：指向落选候选名的 $defs 键 / $ref 值判红；指向改名候选（X__<selected> → X）的批量改写。
 * @param {string} text
 * @param {string} path
 * @param {string[]} losers
 * @param {string} selectedId
 * @param {string[]} bases
 * @returns {{ text: string; changed: boolean; problem: CleanupProblem | null }}
 */
function rewriteJsonRefs(text, path, losers, selectedId, bases) {
  /** @type {any} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { text, changed: false, problem: null };
  }
  /** @type {CleanupProblem | null} */
  let problem = null;
  let changed = false;
  /** @type {Array<[string, string | null]>} */
  const renames = [];
  for (const base of bases) {
    for (const loser of losers) renames.push([base + "__" + loser, null]);
    renames.push([base + "__" + selectedId, base]);
  }
  const walkObject = (/** @type {any} */ node) => {
    if (Array.isArray(node)) { node.forEach(walkValue); return; }
    if (node === null || typeof node !== "object") return;
    /** @type {Record<string, any>} */
    const next = {};
    for (const [key, entry] of Object.entries(node)) {
      let nextKey = key;
      for (const [from, to] of renames) {
        if (to === null && key.includes(from)) {
          problem = { code: "SCHEMA_LOSER_REFERENCE", file: path, message: "JSON 键引用落选候选名：" + key + "；恢复动作：先解引用或删除该落选 $defs 条目再清理" };
        }
        if (to !== null && key.includes(from)) { nextKey = nextKey.split(from).join(to); changed = true; }
      }
      next[nextKey] = walkValue(entry);
    }
    for (const key of Object.keys(node)) delete node[key];
    Object.assign(node, next);
  };
  const walkValue = (/** @type {any} */ entry) => {
    if (typeof entry === "string") {
      let out = entry;
      for (const [from, to] of renames) {
        if (to === null && (out === "#/$defs/" + from || out.includes("/" + from))) {
          problem = { code: "SCHEMA_LOSER_REFERENCE", file: path, message: "$ref 指向落选候选定义：" + out + "；恢复动作：先解引用或删除该落选 $defs 条目再清理" };
        }
        if (to !== null && out.includes(from)) { out = out.split(from).join(to); changed = true; }
      }
      return out;
    }
    if (Array.isArray(entry) || (entry !== null && typeof entry === "object")) { walkObject(entry); return entry; }
    return entry;
  };
  walkObject(value);
  return { text: problem === null && changed ? JSON.stringify(value, null, 2) + "\n" : text, changed: changed && problem === null, problem };
}

/**
 * 清理计划默认验证：退役候选后缀残留扫描（AST 标识符级 + 候选后缀文件名级），返回残留清单（零 = 通过）。
 * @param {string} repoDir
 * @param {string[]} retiredCandidates
 * @returns {string[]}
 */
export function defaultCleanupVerify(repoDir, retiredCandidates) {
  if (!Array.isArray(retiredCandidates) || retiredCandidates.length === 0) return [];
  /** @type {string[]} */
  const residue = [];
  for (const abs of walkSourceFiles(repoDir)) {
    const rel = toPosixRel(repoDir, abs);
    const name = basename(abs);
    const suffixPattern = new RegExp("__(" + retiredCandidates.join("|") + ")\\b");
    const nameHit = name.match(/^(.+)__([a-z][a-z0-9]{0,15})\.(ts|mts|js|mjs)$/);
    if (nameHit !== null && retiredCandidates.includes(nameHit[2])) residue.push(rel + ": 文件名候选后缀残留 " + nameHit[2]);
    const text = readFileSync(abs, "utf8");
    const sf = TS.createSourceFile(rel, text, TS.ScriptTarget.Latest, true);
    const visit = (/** @type {any} */ node) => {
      if (TS.isIdentifier(node) && suffixPattern.test(node.text)) {
        const line = text.slice(0, node.getStart(sf)).split("\n").length;
        residue.push(rel + ":" + line + ": 标识符候选后缀残留 " + node.text);
      }
      TS.forEachChild(node, visit);
    };
    TS.forEachChild(sf, visit);
  }
  return residue;
}

/**
 * 执行清理计划：plan.ok 才落盘；全部写入先写临时文件再改名替换（原子），删除先改名到临时名再移除；
 * 执行后跑验证回调，验证不过用落盘前内存快照回滚（恢复全部原内容、删除新建文件）并抛错报失败。
 * @param {string} repoDir 任务仓根目录
 * @param {CleanupPlan} plan
 * @param {{ verify?: (dir: string) => string[] | boolean | { ok: boolean } | Promise<string[] | boolean | { ok: boolean }> }} [options]
 *   verify 缺省 = defaultCleanupVerify（按 plan.retiredCandidates 扫描后缀残留）；返回数组（空 = 通过）、
 *   布尔或 { ok } 均可。验证抛错视为不过。
 * @returns {Promise<{ ok: true; residue: string[]; applied: { writtenFiles: number; deletedFiles: number } }>}
 */
export async function applyCleanupPlan(repoDir, plan, options = {}) {
  const root = resolve(repoDir);
  if (plan === null || typeof plan !== "object" || plan.ok !== true) {
    const detail = plan !== null && typeof plan === "object" && Array.isArray(plan.problems) ? plan.problems.map((entry) => entry.code + " " + (entry.file ?? "") + " " + entry.message).join("；") : String(plan);
    throw new Error("参数错误：清理计划未通过核验（ok ≠ true），拒绝落盘。问题清单：" + detail);
  }
  const containmentCheck = (/** @type {string} */ relPath) => {
    const abs = resolve(root, relPath);
    if (abs !== root && !abs.startsWith(root + "/")) {
      throw new Error("参数错误：清理计划含越界路径：" + relPath + "；恢复动作：fileOps 只允许任务仓内相对路径");
    }
    return abs;
  };
  /** 落盘前快照（内存快照恢复的唯一依据）。 */
  /** @type {Map<string, { existed: boolean; content: string | null }>} */
  const snapshot = new Map();
  const record = (/** @type {string} */ relPath) => {
    const abs = containmentCheck(relPath);
    if (snapshot.has(abs)) return;
    const existed = existsSync(abs);
    snapshot.set(abs, { existed, content: existed ? readFileSync(abs, "utf8") : null });
  };
  for (const entry of plan.fileOps.writeFiles) record(entry.path);
  for (const relPath of plan.fileOps.deleteFiles) record(relPath);
  let written = 0;
  for (const entry of plan.fileOps.writeFiles) {
    const abs = resolve(root, entry.path);
    const dir = abs.slice(0, abs.lastIndexOf("/"));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = abs + ".trellis-cleanup-" + cleanupTempSuffix() + ".tmp";
    writeFileSync(tmp, entry.content);
    renameSync(tmp, abs);
    written++;
  }
  let deleted = 0;
  for (const relPath of plan.fileOps.deleteFiles) {
    const abs = resolve(root, relPath);
    if (!existsSync(abs)) continue;
    const tmp = abs + ".trellis-cleanup-del-" + cleanupTempSuffix();
    renameSync(abs, tmp);
    rmSync(tmp, { force: true });
    deleted++;
  }
  const verify = options.verify ?? ((/** @type {string} */ dir) => defaultCleanupVerify(dir, plan.retiredCandidates ?? []));
  /** @type {string[]} */
  const residue = [];
  let verifyFailed = false;
  let verifyNote = "";
  try {
    const outcome = await verify(root);
    if (Array.isArray(outcome)) {
      residue.push(...outcome);
      verifyFailed = residue.length > 0;
    } else if (typeof outcome === "boolean") {
      verifyFailed = !outcome;
      if (verifyFailed) verifyNote = "验证回调返回 false";
    } else if (outcome !== null && typeof outcome === "object") {
      verifyFailed = outcome.ok !== true;
      if (verifyFailed) verifyNote = "验证回调返回 ok ≠ true";
    } else {
      verifyFailed = !outcome;
      if (verifyFailed) verifyNote = "验证回调返回假值";
    }
  } catch (cause) {
    verifyFailed = true;
    verifyNote = "验证回调抛错：" + (cause instanceof Error ? cause.message : String(cause));
  }
  if (!verifyFailed) return { ok: true, residue: [], applied: { writtenFiles: written, deletedFiles: deleted } };
  /** 回滚：按落盘前快照恢复（内存快照恢复），收集回滚自身的问题一并报出。 */
  /** @type {string[]} */
  const rollbackIssues = [];
  for (const [abs, state] of snapshot) {
    try {
      if (state.existed) {
        const dir = abs.slice(0, abs.lastIndexOf("/"));
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(abs, state.content ?? "");
      } else if (existsSync(abs)) {
        rmSync(abs, { force: true });
      }
    } catch (cause) {
      rollbackIssues.push(abs + "：" + (cause instanceof Error ? cause.message : String(cause)));
    }
  }
  const detail = verifyNote !== "" ? verifyNote : "残留清单：" + (residue.length > 0 ? residue.join("；") : "（空）");
  const rollbackNote = rollbackIssues.length > 0 ? "回滚自身失败项：" + rollbackIssues.join("；") : "已回滚到落盘前快照";
  throw new Error("清理验证未通过，已拒绝该次清理（" + detail + "）。" + rollbackNote + "；恢复动作：先解决残留 / 验证回调报告的问题，重新构建清理计划后再执行");
}
