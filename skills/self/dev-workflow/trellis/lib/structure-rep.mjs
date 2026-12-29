// 结构表示与指纹（0.16「代码即设计」W5，规格 code-as-design-integration.md §3.5 / 0.5 B / §4.3 / §3.4.3）。
// 分类型规范化 AST 结构表示：产品体 → 固定占位；测试回调保留断言子树（期望值逐字保留）；
// 流程骨架（FLOW_FNS 声明或 flow__ 前缀）保留有序调用序列与控制结构骨架；表常量 / 枚举 / as const /
// CASE_META / JSON schema 保留字面值结构；notImplemented 协议助手 import 归一化为固定说明符。
// 结构哈希 = 规范化 JSON（递归键排序、数组保序）的 sha256；候选指纹按声明切片（共享文件只取 __<候选 id> 声明）；
// 冻结骨架指纹 = 骨架文件集 blob hash（git rev-parse <commit>:<path>）排序后 sha256。

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { resolveTypescript } from "./languages/js-ts.mjs";

/** 规范化算法版本（写入每个结构表示与基线；算法变更 = 版本变更，旧基线拒读，无兼容层） */
export const ALGORITHM_VERSION = "ast-rep-v1";

/** 产品函数体的固定占位标记（规格 0.5 B：函数体替换为固定占位，体内容不进对比面） */
export const BODY_PLACEHOLDER = "<body>";

/** notImplemented 协议助手的归一化说明符（不同任务仓的相对路径深度不影响对比） */
const RUNTIME_HELPER_SPECIFIER = "<trellis-runtime:js-ts>";

/** 协议助手导入名集合（P0-05：协议保留名，导入名全部落在此集合才归一化） */
const RUNTIME_HELPER_NAMES = new Set(["notImplemented", "NotImplementedError"]);

/** 候选 id 形态（规格 3.4.1：全小写字母数字、字母开头、1–16 位） */
const CANDIDATE_ID_PATTERN = /^[a-z][a-z0-9]{0,15}$/;

/** 标识符候选后缀（规格 3.4.1：标识符以 __<候选 id> 结尾） */
const DECLARATION_SUFFIX_PATTERN = /__([a-z][a-z0-9]{0,15})$/;

/** js-ts 测试文件命名（与 lib/languages/js-ts.mjs TEST_FILE_NAME 同口径） */
const TEST_FILE_NAME = /\.(test|spec)\.(ts|mts|js|mjs)$/;

/** 测试框架入口名（it / test / describe 回调保留断言子树；beforeEach 等钩子保留调用序列） */
const TEST_FRAMEWORK_FNS = new Set(["it", "test", "describe", "suite"]);
const TEST_HOOK_FNS = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll", "before", "after"]);

/** 表常量命名约定：全大写蛇形（枚举 / 转移表 / 配置表按命名约定识别，机器可读、无注释依赖） */
const TABLE_CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * 结构提取用到的 typescript API 清单（语法级 createSourceFile，不建 program）。
 * @typedef {Object} TsApi
 * @property {(fileName: string, sourceText: string, target: number, setParentNodes?: boolean) => RepNode} createSourceFile
 * @property {{ Latest: number }} ScriptTarget
 * @property {Record<string, number>} SyntaxKind
 * @property {string} [version]
 */

/**
 * 语法树节点最小视图：提取只按 kind 分派，动态字段经 nodeAt / nodesAt 收窄。
 * kindName 用 SyntaxKind 反查（别名覆盖在同版本内稳定，快照绑定 parserVersion）。
 * @typedef {{ kind: number, text?: string, getText?: (sourceFile?: RepNode) => string, forEachChild?: (visit: (child: RepNode) => void) => void } & Record<string, unknown>} RepNode
 */

/**
 * 结构表示条目（规格 §3.5：nodePath 用声明限定名，不用行号，行号位移不影响结构哈希）。
 * @typedef {Object} StructureEntry
 * @property {string} nodePath 声明限定名（顶层 = 声明名；类成员 = "类名.成员名"；import = "import"）
 * @property {string} kind 条目类别（import / function / class / interface / type-alias / enum / literal / test-call / flow-fns / json / opaque）
 * @property {string | null} candidateId 候选后缀 id（非候选声明为 null）
 * @property {Record<string, unknown>} rep 规范化表示树
 */

/**
 * 单文件结构表示（快照内存对象；多文件快照由调用方按 entries 聚合，规格 §3.5）。
 * @typedef {Object} StructureRep
 * @property {typeof ALGORITHM_VERSION} algorithmVersion
 * @property {string} filePath 规范化仓内相对路径（POSIX 分隔符）
 * @property {string} parserVersion 解析器版本（快照绑定，升级走重放验证）
 * @property {boolean} isTestFile 是否测试文件（0.5 B：测试回调保留断言子树）
 * @property {StructureEntry[]} entries
 * @property {string} rootHash entries 规范化 JSON 的 sha256
 */

/**
 * 结构哈希结果（哈希与算法版本绑定返回，调用方写入基线时成对落盘）。
 * @typedef {Object} StructureHashResult
 * @property {typeof ALGORITHM_VERSION} algorithmVersion
 * @property {string} hash
 */

/**
 * 结构对比结果（规格 §3.5：不等要能打印哪类结构项不同；reason 标 added / removed / structure-changed）。
 * @typedef {Object} StructureCompareResult
 * @property {boolean} equal
 * @property {Array<{ path: string, reason: string }>} changed
 */

/**
 * @param {unknown} value
 * @returns {RepNode | null}
 */
function nodeAt(value) {
  if (value === null || typeof value !== "object") return null;
  return /** @type {RepNode} */ (value);
}

/**
 * @param {unknown} value
 * @returns {RepNode[]}
 */
function nodesAt(value) {
  if (!Array.isArray(value)) return [];
  return /** @type {RepNode[]} */ (value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function textOf(value) {
  const n = nodeAt(value);
  return n && typeof n.text === "string" ? n.text : "";
}

/**
 * SyntaxKind 数字 → 稳定名（同版本内确定；别名覆盖无碍，快照绑定 parserVersion）。
 * @param {TsApi} ts
 * @param {number} kind
 * @returns {string}
 */
function kindName(ts, kind) {
  const reverse = /** @type {Record<number, string>} */ (/** @type {unknown} */ (ts.SyntaxKind));
  return reverse[kind] ?? String(kind);
}

/**
 * 压缩文本（去全部空白）：opaque 兜底与控制结构条件的规范化形态。
 * @param {unknown} value
 * @param {RepNode} sourceFile
 * @returns {string}
 */
function compressText(value, sourceFile) {
  const node = nodeAt(value);
  if (!node || typeof node.getText !== "function") return "";
  return node.getText(sourceFile).replace(/\s+/g, "");
}

/**
 * 稳定序列化：对象键递归排序，数组保序（顺序对状态表 / 转移表有意义，规格 §3.5）。
 * @param {unknown} value
 * @returns {string}
 */
function stableStringify(value) {
  if (Array.isArray(value)) return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(record[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * @param {string} name
 * @returns {string | null} 候选后缀 id（无后缀 = null）
 */
function candidateIdOf(name) {
  const hit = DECLARATION_SUFFIX_PATTERN.exec(name);
  return hit ? hit[1] : null;
}

/**
 * 规范化相对路径（POSIX 分隔符，剥 "./" 前缀；行号与绝对路径不进对比面）。
 * @param {string} fileName
 * @returns {string}
 */
function normalizeRelPath(fileName) {
  return fileName.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * 文件主名是否以 __<候选 id> 结尾（规格 3.4.1：整文件归属候选；测试后缀段在扩展名判断前剥除）。
 * @param {string} filePath
 * @param {string} candidateId
 * @returns {boolean}
 */
function fileOwnedByCandidate(filePath, candidateId) {
  const base = basename(filePath.replaceAll("\\", "/"));
  const stem = base.replace(/\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/, "").replace(/\.(test|spec)$/, "");
  return stem.endsWith("__" + candidateId);
}

/* ================= 类型节点表示（完整声明保留：类型就是设计，规格 0.5 B） ================= */

/**
 * 类型节点规范化表示：白名单递归；未列形态记 opaque + 压缩文本（压缩后跨格式稳定）。
 * @param {TsApi} ts
 * @param {unknown} typeNode
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown> | null}
 */
function typeRep(ts, typeNode, sourceFile) {
  const node = nodeAt(typeNode);
  if (!node) return null;
  const K = ts.SyntaxKind;
  if (node.kind === K.TypePredicate) return { k: "predicate", param: compressText(node.parameterName, sourceFile), t: typeRep(ts, node.type, sourceFile) };
  if (node.kind === K.ImportType) return { k: "opaque", s: "ImportType", t: compressText(node, sourceFile) };
  switch (node.kind) {
    case K.TypeReference:
      return { k: "ref", name: qualifiedNameText(node.typeName), args: nodesAt(node.typeArguments).map((a) => typeRep(ts, a, sourceFile)) };
    case K.UnionType:
    case K.IntersectionType:
      return { k: node.kind === K.UnionType ? "union" : "intersection", types: nodesAt(node.types).map((t) => typeRep(ts, t, sourceFile)) };
    case K.ArrayType:
      return { k: "array", el: typeRep(ts, node.elementType, sourceFile) };
    case K.TupleType:
      return { k: "tuple", items: nodesAt(node.elements).map((t) => typeRep(ts, t, sourceFile)) };
    case K.FunctionType:
      return { k: "fn", params: parameterReps(ts, node, sourceFile), ret: typeRep(ts, node.type, sourceFile) };
    case K.LiteralType:
      return { k: "lit", v: compressText(nodeAt(node.literal), sourceFile) };
    case K.TypeLiteral:
      return { k: "type-literal", members: nodesAt(node.members).map((m) => memberRep(ts, m, sourceFile)) };
    case K.TypeOperator:
      return { k: "op", op: compressText(node.operator, sourceFile) || kindName(ts, node.kind), t: typeRep(ts, node.type, sourceFile) };
    case K.ParenthesizedType:
      return typeRep(ts, node.type, sourceFile);
    case K.IndexedAccessType:
    case K.ConditionalType:
    case K.MappedType:
    case K.TemplateLiteralType:
    case K.NamedTupleMember:
      return { k: "opaque", s: kindName(ts, node.kind), t: compressText(node, sourceFile) };
    default: {
      const kn = kindName(ts, node.kind);
      if (typeof node.kind === "number" && node.kind >= K.FirstKeyword && node.kind <= K.LastKeyword) return { k: kn.slice(0, -"Keyword".length).toLowerCase() };
      return { k: "opaque", s: kn, t: compressText(node, sourceFile) };
    }
  }
}

/**
 * @param {unknown} nameNode
 * @returns {string}
 */
function qualifiedNameText(nameNode) {
  const node = nodeAt(nameNode);
  if (!node) return "";
  if (typeof node.escapedText === "string") return node.escapedText;
  if (nodeAt(node.left) && nodeAt(node.right)) return qualifiedNameText(node.left) + "." + qualifiedNameText(node.right);
  return textOf(node.name);
}

/* ================= JSDoc 类型标签（白名单 @param / @type / @returns；散文不保留，规格 §3.5） ================= */

/**
 * @param {TsApi} ts
 * @param {unknown} declaration
 * @param {RepNode} sourceFile
 * @returns {Array<Record<string, unknown>>} 空数组 = 无类型标签
 */
function jsdocTypeTags(ts, declaration, sourceFile) {
  const tags = [];
  const K = ts.SyntaxKind;
  for (const jsDoc of nodesAt(nodeAt(declaration)?.jsDoc)) {
    for (const tag of nodesAt(jsDoc.tags)) {
      const kind = tag.kind;
      const typeNode = nodeAt(tag.typeExpression)?.type ?? null;
      if (kind === K.JSDocParameterTag) tags.push({ tag: "param", name: textOf(tag.name), type: typeRep(ts, typeNode, sourceFile) });
      else if (kind === K.JSDocReturnTag) tags.push({ tag: "returns", type: typeRep(ts, typeNode, sourceFile) });
      else if (kind === K.JSDocTypeTag) tags.push({ tag: "type", type: typeRep(ts, typeNode, sourceFile) });
    }
  }
  return tags;
}

/* ================= import / export（模块说明符 + 名字集合；协议助手归一化） ================= */

/**
 * import / export-from 的规范化表示。notImplemented 协议助手（导入名全部落在协议保留名集合）
 * 归一化为固定说明符，任务仓内相对路径深度差异不影响对比（规格 §3.5 import 规范化）。
 * @param {TsApi} ts
 * @param {RepNode} node ImportDeclaration 或带 moduleSpecifier 的 ExportDeclaration
 * @param {string} entryKind
 * @returns {StructureEntry}
 */
function moduleEntry(ts, node, entryKind) {
  const specifier = textOf(node.moduleSpecifier);
  const names = [];
  const clause = nodeAt(node.importClause);
  if (clause) {
    if (nodeAt(clause.name)) names.push("default:" + textOf(clause.name));
    const bindings = nodeAt(clause.namedBindings);
    if (bindings && bindings.elements) {
      for (const el of nodesAt(bindings.elements)) {
        const imported = textOf(el.name);
        const sourceName = textOf(el.propertyName);
        names.push(sourceName ? sourceName + ":" + imported : imported);
      }
    } else if (bindings) {
      names.push("*as:" + textOf(bindings.name));
    }
  }
  const exportClause = nodeAt(node.exportClause);
  if (exportClause && exportClause.elements) {
    for (const el of nodesAt(exportClause.elements)) {
      const exported = textOf(el.name);
      const sourceName = textOf(el.propertyName);
      names.push(sourceName ? sourceName + ":" + exported : exported);
    }
  }
  if (entryKind === "export-star") names.push("*");
  const normalized = names.length > 0 && names.every((n) => {
    const bare = n.includes(":") ? n.split(":")[1] : n;
    return RUNTIME_HELPER_NAMES.has(bare);
  });
  const rep = normalized
    ? { kind: entryKind, specifier: RUNTIME_HELPER_SPECIFIER, names: [...names].sort() }
    : { kind: entryKind, specifier, names: [...names].sort() };
  return { nodePath: entryKind, kind: entryKind, candidateId: null, rep };
}

/* ================= 字面值结构（表常量 / 枚举 / as const / CASE_META / schema；对象键排序、数组保序） ================= */

/**
 * 字面量值规范化表示（规格 §3.5：键排序仅对对象字面量，数组保序）。
 * @param {TsApi} ts
 * @param {unknown} valueNode
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown>}
 */
function literalRep(ts, valueNode, sourceFile) {
  const node = nodeAt(valueNode);
  if (!node) return { k: "null" };
  const K = ts.SyntaxKind;
  switch (node.kind) {
    case K.AsExpression:
    case K.ParenthesizedExpression:
    case K.NonNullExpression:
      return literalRep(ts, node.expression, sourceFile);
    case K.StringLiteral:
    case K.NumericLiteral:
    case K.BigIntLiteral:
    case K.NoSubstitutionTemplateLiteral:
      return { k: "v", v: textOf(node) };
    case K.TrueKeyword:
      return { k: "v", v: true };
    case K.FalseKeyword:
      return { k: "v", v: false };
    case K.NullKeyword:
      return { k: "null" };
    case K.Identifier:
      return { k: "id", n: textOf(node) };
    case K.PropertyAccessExpression:
      return { k: "member", o: literalRep(ts, node.expression, sourceFile), p: textOf(node.name) };
    case K.ObjectLiteralExpression: {
      const props = nodesAt(node.properties).map((p) => {
        const pk = p.kind;
        if (pk === K.SpreadAssignment) return { name: "...", value: literalRep(ts, p.expression, sourceFile) };
        if (pk === K.ShorthandPropertyAssignment) return { name: textOf(p.name), value: { k: "id", n: textOf(p.name) } };
        return { name: computedNameText(ts, p.name, sourceFile), value: literalRep(ts, p.initializer, sourceFile) };
      });
      return { k: "obj", props: props.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
    }
    case K.ArrayLiteralExpression:
      return { k: "arr", items: nodesAt(node.elements).map((e) => literalRep(ts, e, sourceFile)) };
    case K.CallExpression:
      return { k: "call", f: compressText(node.expression, sourceFile), a: nodesAt(node.arguments).map((e) => literalRep(ts, e, sourceFile)) };
    case K.ArrowFunction:
    case K.FunctionExpression:
      return { k: "fn", params: parameterNames(node, sourceFile), body: BODY_PLACEHOLDER };
    case K.TemplateExpression:
      return { k: "tpl", t: compressText(node, sourceFile) };
    case K.SpreadElement:
      return { k: "spread", v: literalRep(ts, node.expression, sourceFile) };
    default:
      return { k: "opaque", s: kindName(ts, node.kind), t: compressText(node, sourceFile) };
  }
}

/**
 * @param {TsApi} ts
 * @param {unknown} nameNode
 * @param {RepNode} sourceFile
 * @returns {string}
 */
function computedNameText(ts, nameNode, sourceFile) {
  const node = nodeAt(nameNode);
  if (!node) return "";
  if (node.kind === ts.SyntaxKind.ComputedPropertyName) return "[" + compressText(node.expression, sourceFile) + "]";
  return textOf(node);
}

/* ================= 测试体规范化（断言子树：期望值逐字保留；普通逻辑语句可规范化，规格 0.5 B） ================= */

/**
 * 测试回调体的语句序列表示。白名单内节点结构化保留（断言调用、期望值字面量、条件、return / throw）；
 * 白名单外记 opaque + 压缩文本兜底（形态变化仍可检出，不漏检）；空语句忽略（分号规范化的一部分）。
 * @param {TsApi} ts
 * @param {unknown} bodyNode Block 或表达式体
 * @param {RepNode} sourceFile
 * @returns {Array<Record<string, unknown>>}
 */
function testBodyRep(ts, bodyNode, sourceFile) {
  const body = nodeAt(bodyNode);
  if (!body) return [];
  if (body.kind === ts.SyntaxKind.Block) {
    return nodesAt(body.statements).map((s) => testStatementRep(ts, s, sourceFile)).filter(isRepRecord);
  }
  return [testNodeRep(ts, body, sourceFile)];
}

/**
 * @param {Record<string, unknown> | null} rep
 * @returns {rep is Record<string, unknown>}
 */
function isRepRecord(rep) {
  return rep !== null;
}

/**
 * @param {TsApi} ts
 * @param {RepNode} node
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown> | null} 空语句返回 null（调用方过滤）
 */
function testStatementRep(ts, node, sourceFile) {
  const K = ts.SyntaxKind;
  if (node.kind === K.VariableStatement) {
    return { k: "let", decls: nodesAt(nodeAt(node.declarationList)?.declarations).map((d) => ({ name: bindingText(d.name, sourceFile), init: nodeAt(d.initializer) ? testNodeRep(ts, d.initializer, sourceFile) : null, type: typeRep(ts, d.type, sourceFile) })) };
  }
  switch (node.kind) {
    case K.EmptyStatement: return null;
    case K.Block: return { k: "block", stmts: nodesAt(node.statements).map((s) => testStatementRep(ts, s, sourceFile)).filter(isRepRecord) };
    case K.ExpressionStatement: return testNodeRep(ts, node.expression, sourceFile);
    case K.IfStatement: {
      const thenStmt = nodeAt(node.thenStatement);
      const elseStmt = nodeAt(node.elseStatement);
      return { k: "if", c: testNodeRep(ts, node.expression, sourceFile), then: thenStmt ? testStatementRep(ts, thenStmt, sourceFile) : null, else: elseStmt ? testStatementRep(ts, elseStmt, sourceFile) : null };
    }
    case K.ReturnStatement: return { k: "return", v: nodeAt(node.expression) ? testNodeRep(ts, node.expression, sourceFile) : null };
    case K.ThrowStatement: return { k: "throw", v: testNodeRep(ts, node.expression, sourceFile) };
    case K.TryStatement: {
      const catchClause = nodeAt(node.catchClause);
      const tryBlock = nodeAt(node.tryBlock);
      const finallyBlock = nodeAt(node.finallyBlock);
      return { k: "try", block: tryBlock ? testStatementRep(ts, tryBlock, sourceFile) : null, catch: catchClause ? { param: compressText(catchClause.variableDeclaration, sourceFile), block: testStatementRep(ts, nodeAt(catchClause.block) ?? node, sourceFile) } : null, final: finallyBlock ? testStatementRep(ts, finallyBlock, sourceFile) : null };
    }
    case K.ForStatement:
    case K.ForOfStatement:
    case K.ForInStatement:
    case K.WhileStatement:
    case K.DoStatement: return loopStatementRep(ts, node, sourceFile);
    case K.SwitchStatement:
      return { k: "switch", c: testNodeRep(ts, node.expression, sourceFile), cases: nodesAt(nodeAt(node.caseBlock)?.clauses).map((cl) => ({ label: nodeAt(cl.expression) ? compressText(cl.expression, sourceFile) : "default", body: nodesAt(cl.statements).map((s) => testStatementRep(ts, s, sourceFile)) })) };
    default: return { k: "opaque", s: kindName(ts, node.kind), t: compressText(node, sourceFile) };
  }
}

/**
 * @param {TsApi} ts
 * @param {RepNode} node
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown>}
 */
function loopStatementRep(ts, node, sourceFile) {
  const K = ts.SyntaxKind;
  const head = nodeAt(node.expression) ?? nodeAt(node.initializer) ?? null;
  const body = nodeAt(node.statement) ?? nodeAt(node.body) ?? node;
  const loopKind = node.kind === K.ForStatement ? "for" : node.kind === K.WhileStatement ? "while" : node.kind === K.DoStatement ? "do" : node.kind === K.ForInStatement ? "for-in" : "for-of";
  return { k: loopKind, head: head ? testNodeRep(ts, head, sourceFile) : compressText(node, sourceFile), body: testStatementRep(ts, body, sourceFile) };
}

/**
 * 测试表达式规范化：断言调用的 callee 与参数表达式结构逐字保留（字符串字面量不忽略值）。
 * @param {TsApi} ts
 * @param {unknown} exprNode
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown>}
 */
function testNodeRep(ts, exprNode, sourceFile) {
  const node = nodeAt(exprNode);
  if (!node) return { k: "null" };
  const K = ts.SyntaxKind;
  switch (node.kind) {
    case K.Identifier: return { k: "id", n: textOf(node) };
    case K.StringLiteral:
    case K.NumericLiteral:
    case K.BigIntLiteral:
    case K.NoSubstitutionTemplateLiteral:
    case K.RegularExpressionLiteral:
      return { k: "v", v: textOf(node) };
    case K.TrueKeyword:
    case K.FalseKeyword:
      return { k: "v", v: node.kind === K.TrueKeyword };
    case K.NullKeyword: return { k: "null" };
    case K.CallExpression: return { k: "call", f: testNodeRep(ts, node.expression, sourceFile), a: nodesAt(node.arguments).map((e) => testNodeRep(ts, e, sourceFile)) };
    case K.NewExpression: return { k: "new", f: testNodeRep(ts, node.expression, sourceFile), a: nodesAt(node.arguments).map((e) => testNodeRep(ts, e, sourceFile)) };
    case K.PropertyAccessExpression: return { k: "member", o: testNodeRep(ts, node.expression, sourceFile), p: textOf(node.name) };
    case K.ElementAccessExpression: return { k: "index", o: testNodeRep(ts, node.expression, sourceFile), i: compressText(node.argumentExpression, sourceFile) };
    case K.ObjectLiteralExpression: {
      const props = nodesAt(node.properties).map((p) => ({ name: computedNameText(ts, p.name ?? p, sourceFile), value: testNodeRep(ts, p.value ?? p.name ?? p, sourceFile) }));
      return { k: "obj", props: props.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
    }
    case K.ArrayLiteralExpression: return { k: "arr", items: nodesAt(node.elements).map((e) => testNodeRep(ts, e, sourceFile)) };
    case K.ArrowFunction:
    case K.FunctionExpression: return { k: "fn", params: parameterNames(node, sourceFile), body: testBodyRep(ts, node.body, sourceFile) };
    case K.BinaryExpression: return { k: "bin", op: compressText(node.operatorToken, sourceFile), l: testNodeRep(ts, node.left, sourceFile), r: testNodeRep(ts, node.right, sourceFile) };
    case K.PrefixUnaryExpression:
    case K.PostfixUnaryExpression: return { k: "un", op: compressText(nodeAt(node.operator) ?? node, sourceFile), v: testNodeRep(ts, node.operand, sourceFile) };
    case K.ConditionalExpression: return { k: "cond", c: testNodeRep(ts, node.condition, sourceFile), t: testNodeRep(ts, node.whenTrue, sourceFile), f: testNodeRep(ts, node.whenFalse, sourceFile) };
    case K.AwaitExpression: return { k: "await", v: testNodeRep(ts, node.expression, sourceFile) };
    case K.SpreadElement: return { k: "spread", v: testNodeRep(ts, node.expression, sourceFile) };
    case K.TemplateExpression: return { k: "tpl", t: compressText(node, sourceFile) };
    case K.AsExpression:
    case K.ParenthesizedExpression:
    case K.NonNullExpression: return testNodeRep(ts, node.expression, sourceFile);
    default: return { k: "opaque", s: kindName(ts, node.kind), t: compressText(node, sourceFile) };
  }
}

/* ================= 流程骨架调用序列（规格 §3.5：有序调用名 + 控制结构骨架，合成为 string[]） ================= */

/**
 * 被调名字解析（别名还原做属性链展开；动态调用不入序列）。notImplemented 入口占位不入序列（规格 §3.5）。
 * @param {TsApi} ts
 * @param {unknown} expression
 * @param {RepNode} sourceFile
 * @returns {string}
 */
function calleeName(ts, expression, sourceFile) {
  const node = nodeAt(expression);
  if (!node) return "";
  const K = ts.SyntaxKind;
  if (node.kind === K.Identifier) return textOf(node);
  if (node.kind === K.PropertyAccessExpression) {
    const base = calleeName(ts, node.expression, sourceFile);
    const prop = textOf(node.name);
    return base ? base + "." + prop : prop;
  }
  return "";
}

/**
 * 流程骨架 callGraphSignature：深度优先遍历函数体，收集调用名与控制结构（进入标记 + 统一结束标记 "}"，
 * 顺序即结构嵌套与执行顺序的近似）；notImplemented 调用本身忽略。
 * @param {TsApi} ts
 * @param {unknown} bodyNode
 * @param {RepNode} sourceFile
 * @returns {string[]}
 */
function flowCallGraph(ts, bodyNode, sourceFile) {
  const seq = /** @type {string[]} */ ([]);
  const K = ts.SyntaxKind;
  const visit = (/** @type {RepNode} */ node) => {
    const kind = node.kind;
    const open = controlOpenMark(ts, node, sourceFile);
    if (open) seq.push(open);
    if (kind === K.CallExpression) {
      const name = calleeName(ts, node.expression, sourceFile);
      if (name && name !== "notImplemented") seq.push(name);
    } else if (kind === K.NewExpression) {
      const name = calleeName(ts, node.expression, sourceFile);
      if (name) seq.push("new " + name);
    } else if (kind === K.CaseClause) {
      seq.push("case(" + compressText(node.expression, sourceFile) + ")");
    } else if (kind === K.DefaultClause) {
      seq.push("case default");
    }
    if (typeof node.forEachChild === "function") node.forEachChild(visit);
    if (open) seq.push("}");
  };
  const body = nodeAt(bodyNode);
  if (body) visit(body);
  return seq;
}

/**
 * 控制结构进入标记（条件表达式压缩文本；开闭括号由进入标记 + 统一结束标记表达）。
 * @param {TsApi} ts
 * @param {RepNode} node
 * @param {RepNode} sourceFile
 * @returns {string | null}
 */
function controlOpenMark(ts, node, sourceFile) {
  const K = ts.SyntaxKind;
  const cond = (/** @type {unknown} */ n) => compressText(nodeAt(n), sourceFile);
  switch (node.kind) {
    case K.IfStatement: return "if(" + cond(node.expression) + ")";
    case K.ForStatement: return "for(" + cond(node.initializer) + ")";
    case K.ForOfStatement:
    case K.ForInStatement: return "for(" + compressText(nodeAt(node.initializer) ?? node, sourceFile) + ")";
    case K.WhileStatement: return "while(" + cond(node.expression) + ")";
    case K.DoStatement: return "do";
    case K.SwitchStatement: return "switch(" + cond(node.expression) + ")";
    case K.TryStatement: return "try";
    case K.CatchClause: return "catch";
    default: return null;
  }
}

/* ================= 函数 / 成员表示（签名 + 分类体） ================= */

/**
 * @param {unknown} parameterNode
 * @param {RepNode} sourceFile
 * @returns {string}
 */
function bindingText(parameterNode, sourceFile) {
  const node = nodeAt(parameterNode);
  if (!node) return "";
  return typeof node.text === "string" ? node.text : compressText(node, sourceFile);
}

/**
 * @param {unknown} fnNode
 * @param {RepNode} sourceFile
 * @returns {string[]}
 */
function parameterNames(fnNode, sourceFile) {
  return nodesAt(nodeAt(fnNode)?.parameters).map((p) => bindingText(p.name, sourceFile));
}

/**
 * 函数形参规范化（名 + 可选性 + rest + 类型；解构参数记压缩文本形态）。
 * @param {TsApi} ts
 * @param {unknown} fnNode
 * @param {RepNode} sourceFile
 * @returns {Array<Record<string, unknown>>}
 */
function parameterReps(ts, fnNode, sourceFile) {
  return nodesAt(nodeAt(fnNode)?.parameters).map((p) => {
    const nameNode = nodeAt(p.name);
    const structured = nameNode && kindName(ts, nameNode.kind) === "Identifier";
    const rep = /** @type {Record<string, unknown>} */ ({ name: structured ? textOf(nameNode) : compressText(nameNode, sourceFile) });
    if (p.questionToken !== undefined) rep.optional = true;
    if (p.dotDotDotToken !== undefined) rep.rest = true;
    const t = typeRep(ts, p.type, sourceFile);
    if (t) rep.type = t;
    return rep;
  });
}

/**
 * 函数 / 方法 / 构造器 / 访问器 / 箭头函数的规范化表示。
 * 体分类（规格 0.5 B）：flow → 调用序列；test → 断言子树；产品 → BODY_PLACEHOLDER 占位。
 * @param {TsApi} ts
 * @param {unknown} fnNode
 * @param {RepNode} sourceFile
 * @param {{ name?: string, bodyKind?: "flow" | "test" | "product" }} options
 * @returns {Record<string, unknown>}
 */
function functionLikeRep(ts, fnNode, sourceFile, options) {
  const fn = nodeAt(fnNode);
  const name = options.name ?? textOf(fn?.name) ?? "";
  const typeParams = nodesAt(fn?.typeParameters).map((tp) => ({ name: textOf(tp.name), constraint: typeRep(ts, tp.constraint, sourceFile), default: typeRep(ts, tp.default, sourceFile) }));
  const rep = /** @type {Record<string, unknown>} */ ({
    kind: "function",
    name,
    params: parameterReps(ts, fnNode, sourceFile),
    returns: typeRep(ts, fn?.type, sourceFile),
  });
  if (typeParams.length > 0) rep.typeParams = typeParams;
  const tags = jsdocTypeTags(ts, fnNode, sourceFile);
  if (tags.length > 0) rep.jsdocTypes = tags;
  const bodyKind = options.bodyKind ?? "product";
  const body = fn?.body ?? null;
  if (bodyKind === "flow") {
    rep.body = { kind: "flow", callGraph: flowCallGraph(ts, body, sourceFile) };
  } else if (bodyKind === "test") {
    rep.body = { kind: "test", stmts: testBodyRep(ts, body, sourceFile) };
  } else {
    rep.body = { kind: "placeholder", marker: BODY_PLACEHOLDER };
  }
  return rep;
}

/**
 * 类成员规范化（属性带可选性 / static / readonly / 类型；方法走 functionLikeRep 占位体）。
 * @param {TsApi} ts
 * @param {unknown} memberNode
 * @param {RepNode} sourceFile
 * @returns {Record<string, unknown>}
 */
function memberRep(ts, memberNode, sourceFile) {
  const m = nodeAt(memberNode);
  const K = ts.SyntaxKind;
  const kind = m ? m.kind : -1;
  if (kind === K.PropertyDeclaration || kind === K.PropertySignature) {
    const rep = /** @type {Record<string, unknown>} */ ({ kind: "prop", name: computedNameText(ts, m?.name, sourceFile) });
    if (m?.questionToken !== undefined) rep.optional = true;
    const hasReadonly = nodesAt(m?.modifiers).some((mod) => {
      const modNode = nodeAt(mod);
      return modNode !== null && modNode.kind === K.ReadonlyKeyword;
    });
    if (hasReadonly) rep.readonly = true;
    const t = typeRep(ts, m?.type, sourceFile);
    if (t) rep.type = t;
    return rep;
  }
  if (kind === K.MethodDeclaration || kind === K.MethodSignature || kind === K.GetAccessor || kind === K.SetAccessor || kind === K.Constructor || kind === K.CallSignature || kind === K.ConstructSignature) {
    const memberName = kind === K.GetAccessor ? "get " + textOf(m?.name) : kind === K.SetAccessor ? "set " + textOf(m?.name) : textOf(m?.name);
    return functionLikeRep(ts, memberNode, sourceFile, { name: memberName });
  }
  if (kind === K.IndexSignature) {
    return { kind: "index", param: parameterReps(ts, memberNode, sourceFile), type: typeRep(ts, m?.type, sourceFile) };
  }
  return { kind: "opaque", s: kindName(ts, kind), t: compressText(m, sourceFile) };
}

/* ================= 顶层遍历与单文件结构表示 ================= */

/**
 * 收集 FLOW_FNS 显式流程名单（规格 §3.5：export const FLOW_FNS = [...] 代码常量，机器可读）。
 * @param {TsApi} ts
 * @param {RepNode} sourceFile
 * @returns {Set<string>}
 */
function collectFlowFns(ts, sourceFile) {
  const names = new Set();
  const variableStatementKind = ts.SyntaxKind.VariableStatement;
  for (const stmt of nodesAt(sourceFile.statements)) {
    if (stmt.kind !== variableStatementKind) continue;
    for (const decl of nodesAt(nodeAt(stmt.declarationList)?.declarations)) {
      if (textOf(decl.name) !== "FLOW_FNS") continue;
      let literal = /** @type {RepNode | null} */ (nodeAt(decl.initializer));
      if (literal && [ts.SyntaxKind.AsExpression, ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.NonNullExpression].includes(literal.kind)) literal = nodeAt(literal.expression);
      if (literal && literal.kind === ts.SyntaxKind.ArrayLiteralExpression) {
        for (const el of nodesAt(literal.elements)) {
          const text = textOf(el);
          if (text) names.add(text);
        }
      }
    }
  }
  return names;
}

/**
 * 值初始化归类判定：表常量（全大写蛇形名 / as const / CASE_META）→ 字面值结构；
 * 函数初始化（箭头 / 函数表达式）→ 函数表示。
 * @param {TsApi} ts
 * @param {RepNode} decl
 * @param {RepNode} sourceFile
 * @returns {"literal" | "function" | "opaque"}
 */
function variableInitKind(ts, decl, sourceFile) {
  const K = ts.SyntaxKind;
  const name = textOf(decl.name);
  const init = nodeAt(decl.initializer);
  if (!init) return name === "FLOW_FNS" ? "literal" : "opaque";
  if (init.kind === K.ArrowFunction || init.kind === K.FunctionExpression) return "function";
  if (name === "CASE_META" || TABLE_CONSTANT_NAME.test(name)) return "literal";
  let literal = /** @type {RepNode | null} */ (init);
  while (literal && [K.AsExpression, K.ParenthesizedExpression, K.NonNullExpression].includes(literal.kind)) literal = nodeAt(literal.expression);
  if (literal && (literal.kind === K.ObjectLiteralExpression || literal.kind === K.ArrayLiteralExpression)) {
    if (init.kind === K.AsExpression) return "literal";
  }
  return "opaque";
}

/**
 * 顶层语句 → 结构条目（一条语句可产出多个条目，如多声明 VariableStatement）。
 * @param {TsApi} ts
 * @param {RepNode} stmt
 * @param {RepNode} sourceFile
 * @param {{ isTestFile: boolean, flowFns: Set<string> }} context
 * @returns {StructureEntry[]}
 */
function statementEntries(ts, stmt, sourceFile, context) {
  const KIND = ts.SyntaxKind;
  const kn = kindName(ts, stmt.kind);
  if (stmt.kind === KIND.ImportDeclaration) return [moduleEntry(ts, stmt, "import")];
  if (stmt.kind === KIND.ExportDeclaration) return [moduleEntry(ts, stmt, nodeAt(stmt.moduleSpecifier) ? (nodeAt(stmt.exportClause)?.elements ? "export" : "export-star") : "export-local")];
  if (stmt.kind === KIND.VariableStatement) {
    const entries = [];
    for (const decl of nodesAt(nodeAt(stmt.declarationList)?.declarations)) {
      const name = textOf(decl.name);
      const candidateId = candidateIdOf(name);
      if (name === "FLOW_FNS") {
        const flowNames = context.flowFns.size > 0 ? [...context.flowFns].sort() : [];
        entries.push({ nodePath: name, kind: "flow-fns", candidateId: null, rep: { kind: "flow-fns", names: flowNames } });
        continue;
      }
      const initKind = variableInitKind(ts, decl, sourceFile);
      if (initKind === "function") {
        entries.push({ nodePath: name, kind: "function", candidateId, rep: functionLikeRep(ts, decl.initializer, sourceFile, { name, bodyKind: "product" }) });
      } else if (initKind === "literal") {
        entries.push({ nodePath: name, kind: "literal", candidateId, rep: { kind: "literal", value: literalRep(ts, decl.initializer, sourceFile), type: typeRep(ts, decl.type, sourceFile) } });
      } else {
        entries.push({ nodePath: name, kind: "opaque", candidateId, rep: { kind: "opaque", s: kn, t: nodeAt(decl.initializer) ? compressText(decl.initializer, sourceFile) : "" } });
      }
    }
    return entries;
  }
  const named = textOf(stmt.name);
  const candidateId = candidateIdOf(named);
  if (stmt.kind === KIND.FunctionDeclaration) {
    const isFlow = context.flowFns.has(named) || named.startsWith("flow__");
    return [{ nodePath: named, kind: "function", candidateId, rep: functionLikeRep(ts, stmt, sourceFile, { bodyKind: isFlow ? "flow" : "product" }) }];
  }
  if (stmt.kind === KIND.ClassDeclaration) {
    const rep = /** @type {Record<string, unknown>} */ ({
      kind: "class",
      name: named,
      members: nodesAt(stmt.members).map((m) => ({ name: computedNameText(ts, nodeAt(m)?.name, sourceFile), rep: memberRep(ts, m, sourceFile) })),
    });
    const heritageClauses = nodesAt(stmt.heritageClauses);
    const extendsClause = heritageClauses.length > 0 ? nodeAt(heritageClauses[0]) : null;
    if (extendsClause) rep.heritage = compressText(extendsClause, sourceFile);
    return [{ nodePath: named, kind: "class", candidateId, rep }];
  }
  if (stmt.kind === KIND.InterfaceDeclaration || stmt.kind === KIND.TypeAliasDeclaration) {
    const entryKind = stmt.kind === KIND.InterfaceDeclaration ? "interface" : "type-alias";
    const rep = /** @type {Record<string, unknown>} */ ({ kind: entryKind, name: named });
    const typeParams = nodesAt(stmt.typeParameters).map((tp) => ({ name: textOf(tp.name), constraint: typeRep(ts, tp.constraint, sourceFile) }));
    if (typeParams.length > 0) rep.typeParams = typeParams;
    if (entryKind === "interface") {
      rep.members = nodesAt(stmt.members).map((m) => ({ name: computedNameText(ts, nodeAt(m)?.name, sourceFile), rep: memberRep(ts, m, sourceFile) }));
      const heritage = nodesAt(stmt.heritageClauses).map((h) => compressText(h, sourceFile));
      if (heritage.length > 0) rep.heritage = heritage;
    } else {
      rep.type = typeRep(ts, stmt.type, sourceFile);
    }
    return [{ nodePath: named, kind: entryKind, candidateId, rep }];
  }
  if (stmt.kind === KIND.EnumDeclaration) {
    const rep = /** @type {Record<string, unknown>} */ ({
      kind: "enum",
      name: named,
      members: nodesAt(stmt.members).map((m) => ({ name: textOf(m.name), value: nodeAt(m.initializer) ? compressText(m.initializer, sourceFile) : null })),
    });
    return [{ nodePath: named, kind: "enum", candidateId, rep }];
  }
  if (stmt.kind === KIND.ExpressionStatement && context.isTestFile) {
    return [testCallEntry(ts, stmt.expression, sourceFile)];
  }
  return [{ nodePath: "<opaque:" + kn + ">", kind: "opaque", candidateId: null, rep: { kind: "opaque", s: kn, t: compressText(stmt, sourceFile) } }];
}

/**
 * 测试文件的顶层调用（describe / it / test 保留标题与断言子树；beforeEach 等钩子保留调用序列）。
 * @param {TsApi} ts
 * @param {unknown} expression
 * @param {RepNode} sourceFile
 * @returns {StructureEntry}
 */
function testCallEntry(ts, expression, sourceFile) {
  const K = ts.SyntaxKind;
  const node = nodeAt(expression);
  const isCall = node !== null && node.kind === K.CallExpression;
  const fnName = isCall ? calleeName(ts, node.expression, sourceFile) : "";
  const args = isCall ? nodesAt(node.arguments) : [];
  const titleArg = args.length > 0 ? nodeAt(args[0]) : null;
  const title = titleArg !== null && (titleArg.kind === K.StringLiteral || titleArg.kind === K.NoSubstitutionTemplateLiteral) ? textOf(titleArg) : "";
  const callback = args.length > 0 ? nodeAt(args[args.length - 1]) : null;
  const isCallback = callback !== null && (callback.kind === K.ArrowFunction || callback.kind === K.FunctionExpression);
  if (TEST_FRAMEWORK_FNS.has(fnName) && isCallback) {
    return { nodePath: fnName + "(" + title + ")", kind: "test-call", candidateId: null, rep: { kind: "test-call", fn: fnName, title, body: testBodyRep(ts, callback.body, sourceFile) } };
  }
  if (TEST_HOOK_FNS.has(fnName) && isCallback) {
    return { nodePath: fnName, kind: "test-hook", candidateId: null, rep: { kind: "test-hook", fn: fnName, body: testBodyRep(ts, callback.body, sourceFile) } };
  }
  const fnArg = nodeAt(node?.expression) ?? node;
  return { nodePath: "<call:" + (fnName || "?") + ">", kind: "test-call", candidateId: null, rep: { kind: "call", f: fnName || compressText(fnArg, sourceFile), a: args.map((e) => testNodeRep(ts, e, sourceFile)) } };
}

/**
 * 分类型规范化结构表示（入口，规格 §3.5）。JSON 文件走 JSON 规范表示（键排序，$schema 保留）；
 * js / ts 文件按 0.5 B 表分类型提取。
 * @param {string} sourceText 源码文本
 * @param {string} fileName 仓内相对路径（决定测试文件判定与 JSON 分支）
 * @param {{ ts: unknown, version?: string }} options ts 为 typescript 模块对象（resolveTypescript 产物），version 为其版本
 * @returns {StructureRep}
 */
export function buildStructureRep(sourceText, fileName, options) {
  const ts = options?.ts;
  if (!ts || typeof ts !== "object") {
    throw new Error("用法错误：buildStructureRep 的 options.ts 必须是 typescript 模块对象（lib/languages/js-ts.mjs resolveTypescript 的产物）");
  }
  const T = /** @type {TsApi} */ (ts);
  const version = options?.version ?? (typeof T.version === "string" ? T.version : "");
  const relPath = normalizeRelPath(fileName);
  if (relPath.endsWith(".json")) return jsonStructureRep(sourceText, relPath, version);
  const sourceFile = T.createSourceFile(relPath, sourceText, T.ScriptTarget.Latest, true);
  const isTestFile = TEST_FILE_NAME.test(basename(relPath));
  const flowFns = collectFlowFns(T, sourceFile);
  const entries = [];
  for (const stmt of nodesAt(sourceFile.statements)) {
    entries.push(...statementEntries(T, stmt, sourceFile, { isTestFile, flowFns }));
  }
  return { algorithmVersion: ALGORITHM_VERSION, filePath: relPath, parserVersion: version, isTestFile, entries, rootHash: hashEntries(entries) };
}

/**
 * JSON 文件结构表示：解析后递归键排序（数组保序，$schema 等全部字段保留——draft 版本影响语义）。
 * @param {string} sourceText
 * @param {string} relPath
 * @param {string} version
 * @returns {StructureRep}
 */
function jsonStructureRep(sourceText, relPath, version) {
  let parsed;
  try {
    parsed = JSON.parse(sourceText);
  } catch (cause) {
    throw new Error("设施错误（退出码 2）：schema JSON 解析失败：" + relPath + "：" + (cause instanceof Error ? cause.message : String(cause)));
  }
  const entry = { nodePath: "$", kind: "json", candidateId: null, rep: { kind: "json", value: jsonValueRep(parsed) } };
  return { algorithmVersion: ALGORITHM_VERSION, filePath: relPath, parserVersion: version, isTestFile: false, entries: [entry], rootHash: hashEntries([entry]) };
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function jsonValueRep(value) {
  if (Array.isArray(value)) return { k: "arr", items: value.map((item) => jsonValueRep(item)) };
  if (value !== null && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    const props = Object.keys(record).sort().map((key) => ({ name: key, value: jsonValueRep(record[key]) }));
    return { k: "obj", props };
  }
  return { k: "v", v: value };
}

/* ================= 结构哈希与对比（§4.3：规范化 JSON 的 sha256；不等要能定位到文件） ================= */

/**
 * @param {StructureEntry[]} entries
 * @returns {string}
 */
function hashEntries(entries) {
  return sha256(stableStringify(entries));
}

/**
 * 结构哈希：对结构表示（或条目数组）的规范化 JSON 做 sha256，算法版本成对返回（基线绑定写入）。
 * @param {StructureRep | StructureEntry[]} target 单文件结构表示或条目数组
 * @returns {StructureHashResult}
 */
export function structureHash(target) {
  const entries = Array.isArray(target) ? target : target?.entries;
  if (!Array.isArray(entries)) {
    throw new Error("用法错误：structureHash 的参数必须是 buildStructureRep 产物或其 entries 数组");
  }
  return { algorithmVersion: ALGORITHM_VERSION, hash: hashEntries(/** @type {StructureEntry[]} */ (entries)) };
}

/**
 * 结构对比（文件路径 → 结构哈希 的映射对比；reason 标 added / removed / structure-changed）。
 * @param {Record<string, string>} baseFiles 基线文件哈希映射
 * @param {Record<string, string>} currentFiles 当前文件哈希映射
 * @returns {StructureCompareResult}
 */
export function compareStructure(baseFiles, currentFiles) {
  const paths = [...new Set([...Object.keys(baseFiles), ...Object.keys(currentFiles)])].sort();
  const changed = [];
  for (const path of paths) {
    const inBase = Object.prototype.hasOwnProperty.call(baseFiles, path);
    const inCurrent = Object.prototype.hasOwnProperty.call(currentFiles, path);
    if (inBase && !inCurrent) changed.push({ path, reason: "removed" });
    else if (!inBase && inCurrent) changed.push({ path, reason: "added" });
    else if (baseFiles[path] !== currentFiles[path]) changed.push({ path, reason: "structure-changed" });
  }
  return { equal: changed.length === 0, changed };
}

/* ================= 候选切片指纹与冻结骨架指纹（§3.4.3 / §4.3 / P1-07） ================= */

/**
 * 共享文件里候选 c 的声明切片哈希：全量 import + 标识符以 __<c> 结尾的顶层声明。
 * 同文件只改候选 B 的声明，候选 A 的切片哈希不变（P1-07 合同）。
 * import 近似取全量（精确到「仅被该声明引用」留给接线重构工作包；import 变化对所有声明同向生效）。
 * @param {string} sourceText 共享文件源码
 * @param {string} candidateId 候选 id（^[a-z][a-z0-9]{0,15}$）
 * @param {{ ts?: unknown, version?: string }} [options] 缺省时经 resolveTypescript 解析
 * @returns {StructureHashResult & { candidateId: string }}
 */
export function computeCandidateSliceHash(sourceText, candidateId, options = {}) {
  assertCandidateId(candidateId);
  const bundle = resolveTsBundle(options);
  const T = /** @type {TsApi} */ (bundle.ts);
  const sourceFile = T.createSourceFile("slice.ts", sourceText, T.ScriptTarget.Latest, true);
  const flowFns = collectFlowFns(T, sourceFile);
  const imports = [];
  const declarations = [];
  for (const stmt of nodesAt(sourceFile.statements)) {
    const stmtKind = stmt.kind;
    if (stmtKind === T.SyntaxKind.ImportDeclaration || stmtKind === T.SyntaxKind.ExportDeclaration) {
      imports.push(moduleEntry(T, stmt, stmtKind === T.SyntaxKind.ImportDeclaration ? "import" : "export"));
      continue;
    }
    declarations.push(...statementEntries(T, stmt, sourceFile, { isTestFile: false, flowFns }).filter((entry) => entry.candidateId === candidateId));
  }
  const slice = { algorithmVersion: ALGORITHM_VERSION, candidateId, imports, declarations };
  return { algorithmVersion: ALGORITHM_VERSION, candidateId, hash: sha256(stableStringify(slice)) };
}

/**
 * 候选级 skeletonTreeHash（规格 §3.4.3 / §4.3）：候选自有文件取整文件结构哈希，
 * 共享文件取候选声明切片哈希；合并路由键（可选）后 sha256。
 * @param {Record<string, string>} slices 文件路径 → 源码文本（候选骨架文件集）
 * @param {string} candidateId
 * @param {{ ts?: unknown, version?: string, routerKeys?: string[] }} [options] routerKeys = 路由中指向该候选的键
 * @returns {StructureHashResult & { candidateId: string }}
 */
export function skeletonTreeHash(slices, candidateId, options = {}) {
  assertCandidateId(candidateId);
  const routerKeys = [...(options.routerKeys ?? [])].sort();
  const sliceHashes = /** @type {Record<string, string>} */ ({});
  const bundle = resolveTsBundle(options);
  for (const filePath of Object.keys(slices).map((p) => normalizeRelPath(p)).sort()) {
    const text = slices[filePath];
    if (!fileOwnedByCandidate(filePath, candidateId)) {
      sliceHashes[filePath] = computeCandidateSliceHash(text, candidateId, options).hash;
      continue;
    }
    const rep = buildStructureRep(text, filePath, { ts: bundle.ts, version: bundle.version });
    sliceHashes[filePath] = structureHash(rep).hash;
  }
  const merged = { algorithmVersion: ALGORITHM_VERSION, candidateId, routerKeys, slices: sliceHashes };
  return { algorithmVersion: ALGORITHM_VERSION, candidateId, hash: sha256(stableStringify(merged)) };
}

/**
 * @param {string} candidateId
 */
function assertCandidateId(candidateId) {
  if (typeof candidateId !== "string" || !CANDIDATE_ID_PATTERN.test(candidateId)) {
    throw new Error("用法错误：候选 id 必须匹配 ^[a-z][a-z0-9]{0,15}$（规格 3.4.1），收到 " + JSON.stringify(candidateId));
  }
}

/** @type {{ ts: unknown, version: string } | null} */
let defaultTsBundle = null;

/**
 * options 带 ts 时直用；缺省时 lazy 解析（任务仓 node_modules 优先，回退技能仓依赖）。
 * @param {{ ts?: unknown, version?: string }} options
 * @returns {{ ts: unknown, version: string }}
 */
function resolveTsBundle(options) {
  if (options.ts !== undefined) {
    const T = /** @type {TsApi} */ (options.ts);
    return { ts: options.ts, version: options.version ?? (typeof T.version === "string" ? T.version : "") };
  }
  if (!defaultTsBundle) {
    const resolved = resolveTypescript(process.cwd());
    const T = /** @type {TsApi} */ (resolved.ts);
    defaultTsBundle = { ts: resolved.ts, version: typeof T.version === "string" ? T.version : "" };
  }
  return defaultTsBundle;
}

/* ================= git blob 读取与冻结骨架指纹（§4.3：blob hash 排序后 sha256） ================= */

/**
 * @param {string} value
 * @param {string} label
 */
function assertGitArg(value, label) {
  if (typeof value !== "string" || value === "" || value.startsWith("-")) {
    throw new Error("用法错误：blobHashAtCommit 的 " + label + " 必须是非空且不以 - 开头的字符串，收到 " + JSON.stringify(value));
  }
}

/**
 * 某提交下文件的 git blob hash（git rev-parse <commit>:<path> 封装；40 位 sha1 / 64 位 sha256 仓库均放行）。
 * @param {string} repoDir 仓库根目录
 * @param {string} commit 提交引用（commit hash / HEAD）
 * @param {string} relPath 仓内相对路径
 * @returns {string}
 */
export function blobHashAtCommit(repoDir, commit, relPath) {
  assertGitArg(commit, "commit");
  assertGitArg(relPath, "relPath");
  const run = spawnSync("git", ["rev-parse", commit + ":" + relPath], { cwd: repoDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (run.error) throw new Error("设施错误（退出码 2）：git 执行失败（" + run.error.message + "）；恢复动作：确认 git 可用后重跑");
  if (run.status !== 0) {
    throw new Error("设施错误（退出码 2）：git rev-parse " + commit + ":" + relPath + " 失败（" + String(run.stderr).trim() + "）；恢复动作：确认该 commit 与文件路径在仓库历史中存在后重跑");
  }
  const hex = run.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(hex) && !/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("设施错误（退出码 2）：git 返回的 blob hash 非 40/64 位十六进制：" + JSON.stringify(hex));
  }
  return hex;
}

/**
 * 某提交下文件的源码文本（git show <commit>:<path>；基线重放读冻结源码字节用）。
 * @param {string} repoDir
 * @param {string} commit
 * @param {string} relPath
 * @returns {string}
 */
export function blobTextAtCommit(repoDir, commit, relPath) {
  assertGitArg(commit, "commit");
  assertGitArg(relPath, "relPath");
  const run = spawnSync("git", ["show", commit + ":" + relPath], { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new Error("设施错误（退出码 2）：git 执行失败（" + run.error.message + "）；恢复动作：确认 git 可用后重跑");
  if (run.status !== 0) {
    throw new Error("设施错误（退出码 2）：git show " + commit + ":" + relPath + " 失败（" + String(run.stderr).trim() + "）；恢复动作：确认该 commit 与文件路径在仓库历史中存在后重跑");
  }
  return run.stdout;
}

/**
 * 冻结骨架指纹：骨架文件集 blob hash 排序后连算法版本一起 sha256（规格 §4.3）。
 * @param {string} repoDir
 * @param {string} commit
 * @param {string[]} files 骨架文件相对路径集合（顺序无关，内部排序）
 * @returns {{ algorithmVersion: typeof ALGORITHM_VERSION, commit: string, fileCount: number, hash: string }}
 */
export function frozenSkeletonHash(repoDir, commit, files) {
  const sorted = [...files].map((f) => normalizeRelPath(f)).sort();
  const blobs = sorted.map((f) => blobHashAtCommit(repoDir, commit, f));
  return { algorithmVersion: ALGORITHM_VERSION, commit, fileCount: blobs.length, hash: sha256([ALGORITHM_VERSION, ...blobs].join("\n")) };
}
