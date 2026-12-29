// W4 工作包：标记扫描与节点预声明 + 测试类别前缀解析（规格 §3.1.2 b、§3.1.4、§4.7 附录 A）。
// 职责：①扫源码里「首条无条件语句为 throw notImplemented("<节点 id>")」的骨架标记，产出唯一事实清单；
// ②节点归属校验（未知节点 / 空节点判红）；③清单快照规范化（供记录契约工作包落盘）；
// ④preNodes 预声明结构与步骤 9 删除节点的标记重写；⑤四类测试标题机器前缀解析。
// 语言事实经 js-ts 适配层取（notImplementedPattern.callName / candidateSuffixPattern.identifier / resolveTypescript）；
// 适配层 14 成员未含排除标记项：标记助手文件的文件头机器标记（附录 A 约定值）由本模块自持常量，options 可覆盖。

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsTsAdapter, resolveTypescript, walkSourceFiles } from "./languages/js-ts.mjs";

/** 标记助手调用名（读适配层契约，不本地硬编码） */
const MARKER_CALL_NAME = jsTsAdapter.notImplementedPattern.callName;

/**
 * 扫描器的 ts 形状：适配层 TsApi 最小形状 + 本模块额外用到的三个类型判定入口（适配层未锁这些入口，
 * 本模块自适配，不改适配层契约；实际安装的 typescript 包均提供这三个 isXxx 类型判定）。
 * @typedef {import("./languages/js-ts.mjs").TsApi & {
 *   isThrowStatement: (node: any) => boolean;
 *   isNoSubstitutionTemplateLiteral: (node: any) => boolean;
 *   isConstructorDeclaration: (node: any) => boolean;
 * }} ScannerTs
 */

/**
 * 取扫描器形状的 ts（resolveTypescript 返回 TsApi，扫描器扩展三个类型判定入口，经 unknown 中转收窄）。
 * @param {string} anchorDir 基准目录（resolveTypescript 先试任务仓，再回退技能仓自身依赖）
 * @returns {ScannerTs}
 */
function resolveScannerTs(anchorDir) {
  const resolved = resolveTypescript(anchorDir);
  return /** @type {ScannerTs} */ (/** @type {unknown} */ (resolved.ts));
}

/** 标记助手文件的机器排除标记（规格 §4.7 附录 A：文件头带该标记供扫描排除）；扫描 options.runtimeMarkerText 可覆盖 */
export const RUNTIME_EXCLUSION_MARKER = "trellis:runtime";

/**
 * 四类测试标题固定机器前缀（规格 §3.1.2 附注 + reference/protocol-016-draft.md §4 判据表；
 * 「未圈入回归」为本工作包定死的第四类显式前缀，未标前缀的既有测试不属四类机器前缀，按既有回归缺省类处理）。
 * @type {Readonly<Record<"behavior" | "structure" | "expected-failure" | "unwrapped-regression", string>>}
 */
export const TEST_TITLE_PREFIXES = Object.freeze({
  behavior: "[行为规格]",
  structure: "[结构规格]",
  "expected-failure": "[预期异常]",
  "unwrapped-regression": "[未圈入回归]",
});

/**
 * 解析测试标题的四类固定机器前缀（前缀必须在标题开头；标题中间出现不算）。
 * @param {string} title 测试标题（runner 收集到的完整标题）
 * @returns {{ category: "behavior" | "structure" | "expected-failure" | "unwrapped-regression" | null; prefix: string | null }} category 为 null = 无机器前缀（既有回归缺省类，由测试判定工作包按圈定规则复核）
 */
export function classifyTestTitle(title) {
  if (typeof title !== "string" || title.length === 0) {
    throw new Error("参数错误：classifyTestTitle 的 title 必须是非空字符串（runner 收集的完整测试标题），收到 " + JSON.stringify(title) + "；恢复动作：传测试标题原文，前缀解析不做裁剪与补齐");
  }
  for (const category of /** @type {Array<keyof typeof TEST_TITLE_PREFIXES>} */ (Object.keys(TEST_TITLE_PREFIXES))) {
    const prefix = TEST_TITLE_PREFIXES[category];
    if (title.startsWith(prefix)) return { category, prefix };
  }
  return { category: null, prefix: null };
}

/**
 * 预声明节点（步骤 3 尾 / 步骤 4 开头由宿主预分配；id 永不改值）。
 * @typedef {object} PreNode
 * @property {string} id 宿主预分配的节点 id（UUID），步骤 4 前定，此后不改值
 * @property {string} [title] 节点标题（给人读，机器判定不用它）
 * @property {{ types?: string[]; schemas?: string[]; tables?: string[] }} [declares] 节点承诺的非函数骨架贡献名（类型 / schema / 表），用于「空节点」判定
 */

/**
 * 登记节点预声明集：id 原样保留（UUID 由宿主预分配，本函数不生成、不改写、不去重变形），
 * 重复 id 拒绝（步骤 9 定稿前预声明集是节点归属的唯一事实，重复 = 装配错误）。
 * 步骤 9 删除节点：先把被删节点标记经 rewriteDeletedNodeMarkers 迁到承接节点，再从预声明集移除该节点。
 * @param {Array<string | { id: string; title?: string; declares?: { types?: string[]; schemas?: string[]; tables?: string[] } }>} entries 节点 id 数组或带 title / declares 的对象数组
 * @returns {PreNode[]}
 */
export function declarePreNodes(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("参数错误：declarePreNodes 必须收到非空节点数组（预声明集至少一个节点），收到 " + JSON.stringify(entries) + "；恢复动作：宿主在步骤 4 前预分配节点 id 后再登记");
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {PreNode[]} */
  const out = [];
  for (const entry of entries) {
    const id = typeof entry === "string" ? entry : entry === null || entry === undefined ? undefined : entry.id;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("参数错误：declarePreNodes 的节点 id 必须是非空字符串，收到 " + JSON.stringify(entry) + "；恢复动作：节点写成 id 字符串或 { id } 对象，id 用宿主预分配值");
    }
    if (seen.has(id)) {
      throw new Error("参数错误：declarePreNodes 收到重复节点 id：" + id + "；恢复动作：预声明集里同一节点只登记一次，检查宿主分配与设计代理登记是否重复装配");
    }
    seen.add(id);
    if (typeof entry === "string") {
      out.push({ id });
    } else {
      /** @type {PreNode} */
      const node = { id };
      if (entry.title !== undefined) node.title = entry.title;
      if (entry.declares !== undefined) node.declares = entry.declares;
      out.push(node);
    }
  }
  return out;
}

/**
 * 步骤 9 删除节点的标记重写（纯函数：不读写文件，只返回新文本）。
 * 把文本里所有 `throw notImplemented("<oldNodeId>")` 的节点 id 参数重写为 newNodeId，保留原引号形态；
 * 无命中返回原文。多标记全量重写（删除节点不允许残留指向它的标记）。
 * @param {string} sourceText 源文件全文
 * @param {string} oldNodeId 被删除的节点 id
 * @param {string} newNodeId 承接节点 id（预声明集里仍存在的节点）
 * @returns {string} 重写后的全文（无命中 = 原文）
 */
export function rewriteDeletedNodeMarkers(sourceText, oldNodeId, newNodeId) {
  if (typeof sourceText !== "string") {
    throw new Error("参数错误：rewriteDeletedNodeMarkers 的 sourceText 必须是字符串（源文件全文），收到 " + typeof sourceText + "；恢复动作：readFileSync 后传全文，本函数是纯函数不读文件");
  }
  if (typeof oldNodeId !== "string" || oldNodeId.length === 0 || typeof newNodeId !== "string" || newNodeId.length === 0) {
    throw new Error("参数错误：rewriteDeletedNodeMarkers 的 oldNodeId / newNodeId 必须是非空字符串，收到 " + JSON.stringify(oldNodeId) + " / " + JSON.stringify(newNodeId) + "；恢复动作：oldNodeId 传被删节点 id，newNodeId 传预声明集里承接标记的节点 id");
  }
  if (oldNodeId === newNodeId) {
    throw new Error("参数错误：rewriteDeletedNodeMarkers 的 oldNodeId 与 newNodeId 相同（" + oldNodeId + "），重写无意义；恢复动作：newNodeId 传承接节点的 id，删除节点必须换承接节点");
  }
  const ts = resolveScannerTs(dirname(fileURLToPath(import.meta.url)));
  const sourceFile = ts.createSourceFile("rewrite-input.mjs", sourceText, ts.ScriptTarget.Latest, true);
  /** @type {any[]} */
  const spans = [];
  const visit = /** @param {any} node */ (node) => {
    if (
      ts.isThrowStatement(node)
      && ts.isCallExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === MARKER_CALL_NAME
      && node.expression.arguments.length === 1
    ) {
      const arg = node.expression.arguments[0];
      if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === oldNodeId) spans.push(arg);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  if (spans.length === 0) return sourceText;
  let out = sourceText;
  for (const span of spans.sort((first, second) => second.getStart(sourceFile) - first.getStart(sourceFile))) {
    const quote = span.getText(sourceFile).charAt(0);
    out = out.slice(0, span.getStart(sourceFile)) + quote + newNodeId + quote + out.slice(span.getEnd());
  }
  return out;
}

/**
 * 标记清单项（唯一事实清单：一个骨架标记一行）。
 * @typedef {object} MarkerEntry
 * @property {string} file 相对任务仓根的文件路径
 * @property {string} symbol 符号路径（函数名 / Class.method / obj.prop / Class.prop 变量名，容器链 "." 连接）
 * @property {string} nodeId 标记引用的预声明节点 id
 * @property {string} kind 函数形态：function / method / constructor / getter / setter / arrow-property / object-method / async-function
 * @property {number} line 标记语句所在行（1 起）
 * @property {string} blobHash 文件内容 git blob 标准哈希：sha1("blob <utf8 字节数>\0<全文>")，hex（git hash-object 同式，可交叉核对）
 * @property {string | null} candidateId 标识符候选后缀归属（符号末段形如 foo__a 且后缀 id 在登记集 C 时取 "a"；否则 null）
 */

/**
 * 扫描骨架标记清单：对给定文件集做 AST 解析（不执行模块），收集「函数体首条语句为
 * throw notImplemented("<节点 id>")」的标记，覆盖七种函数形态（普通函数、类方法、构造器、
 * getter/setter、箭头函数属性、对象方法、异步函数）。文件头带排除标记的文件整体跳过（附录 A 排除助手）。
 * 字符串与注释里的同形文本不是 AST 调用节点，天然不误扫。
 * @param {string} repoDir 任务仓根目录
 * @param {{ filePaths?: string[]; candidateIds?: string[]; runtimeMarkerText?: string }} [options] filePaths 相对任务仓根（缺省全仓扫描，跳过依赖目录）；candidateIds 当前批次登记候选集 C；runtimeMarkerText 排除标记（缺省附录 A 约定值）
 * @returns {Promise<{ root: string; markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics: Array<{ file: string; line: number; message: string }>; excludedFiles: string[] }>} declarations 为文件的非函数声明名集（类型 / schema / 表贡献，供节点归属校验）
 */
export async function scanMarkers(repoDir, options = {}) {
  const root = resolve(repoDir);
  if (!existsSync(root)) {
    throw new Error("参数错误：scanMarkers 的 repoDir 不存在：" + repoDir + "；恢复动作：传任务仓根目录（骨架文件集所在目录）");
  }
  const filePaths = options.filePaths ?? walkSourceFiles(root).map((file) => relative(root, file));
  const registeredCandidateIds = options.candidateIds ?? [];
  const runtimeMarkerText = options.runtimeMarkerText ?? RUNTIME_EXCLUSION_MARKER;
  const ts = resolveScannerTs(root);
  /** @type {MarkerEntry[]} */
  const markers = [];
  /** @type {Array<{ file: string; names: string[] }>} */
  const declarations = [];
  /** @type {Array<{ file: string; line: number; message: string }>} */
  const diagnostics = [];
  /** @type {string[]} */
  const excludedFiles = [];
  for (const relPath of filePaths) {
    const full = resolve(root, relPath);
    if (!existsSync(full)) {
      throw new Error("参数错误：scanMarkers 的文件集含不存在的文件：" + relPath + "；恢复动作：filePaths 传骨架源文件相对任务仓根的路径，先核对文件已落盘");
    }
    const sourceText = readFileSync(full, "utf8");
    if (isRuntimeHelperSource(sourceText, runtimeMarkerText)) {
      excludedFiles.push(relPath);
      continue;
    }
    const sourceFile = ts.createSourceFile(full, sourceText, ts.ScriptTarget.Latest, true);
    markers.push(...collectMarkersInFile(ts, sourceFile, relPath, sourceText, registeredCandidateIds, diagnostics));
    declarations.push({ file: relPath, names: collectDeclaredNamesInFile(ts, sourceFile) });
  }
  return { root, markers, declarations, diagnostics, excludedFiles };
}

/**
 * 文件头注释带排除标记 → 该文件是标记助手本身，跳过（否则助手源码里的调用形态会被当成标记）。
 * @param {string} sourceText
 * @param {string} markerText
 * @returns {boolean}
 */
function isRuntimeHelperSource(sourceText, markerText) {
  return sourceText.split(/\r?\n/, 6).some((line) => line.includes(markerText));
}

/**
 * 文本 UTF-8 字节数（git blob 哈希的 size 字段）。仓内 node-shim 未声明 Buffer.byteLength，
 * 按码点长度直接计数：码点值区间决定字节数（1~4），与 Node utf8 编码结果一致。
 * @param {string} text
 * @returns {number}
 */
function utf8ByteLength(text) {
  let length = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    length += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return length;
}

/**
 * 计算文件内容的标准 git blob 哈希（与 git hash-object 同式）：sha1("blob " + utf8 字节数 + "\0" + 全文)。
 * @param {string} sourceText
 * @returns {string}
 */
function gitBlobHash(sourceText) {
  const prefix = "blob " + utf8ByteLength(sourceText) + "\0";
  return createHash("sha1").update(prefix + sourceText).digest("hex");
}

/**
 * 判定函数体是否以未实现标记为首条无条件语句：首条语句是 throw 且表达式为
 * notImplemented("<字面量>") 调用。首条不是该形态（含 if 内条件 throw、第二条才是 throw、
 * 普通业务 throw、参数非字面量）不识别为标记；参数非字面量时记可操作诊断。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {any} body 函数体节点（必须是 Block）
 * @param {string} relPath 诊断定位用相对路径
 * @param {Array<{ file: string; line: number; message: string }>} diagnostics
 * @returns {{ nodeId: string; line: number } | null}
 */
function markerFromBody(ts, sourceFile, body, relPath, diagnostics) {
  if (body === undefined || body === null || !ts.isBlock(body)) return null;
  const first = body.statements[0];
  if (first === undefined || !ts.isThrowStatement(first)) return null;
  const position = first.getStart(sourceFile);
  const line = sourceFile.getLineAndCharacterOfPosition(position).line + 1;
  const expression = first.expression;
  if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression) || expression.expression.text !== MARKER_CALL_NAME) {
    return null;
  }
  if (expression.arguments.length !== 1) {
    diagnostics.push({
      file: relPath,
      line,
      message: "标记调用参数个数必须为 1（形态 throw notImplemented(\"<节点 id>\"）），收到 " + expression.arguments.length + " 个；恢复动作：标记只传节点 id 一个字符串参数",
    });
    return null;
  }
  const arg = expression.arguments[0];
  if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
    diagnostics.push({
      file: relPath,
      line,
      message: "标记参数必须是字符串字面量（形态 throw notImplemented(\"<节点 id>\"）），静态解析不出 nodeId；恢复动作：节点 id 写成引号字面量，不用变量或拼接表达式",
    });
    return null;
  }
  return { nodeId: arg.text, line };
}

/**
 * @param {any} ts
 * @param {any} node
 * @returns {boolean}
 */
function hasAsyncModifier(ts, node) {
  return Array.isArray(node.modifiers) && node.modifiers.some(/** @param {any} modifier */ (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
}

/**
 * 符号末段的候选后缀归属：形如 foo__a 且后缀 id 在登记集 C 才算候选（基线同名后缀不算，规格 3.4.1）。
 * @param {string} symbol
 * @param {string[]} registeredIds
 * @returns {string | null}
 */
function candidateSuffixOf(symbol, registeredIds) {
  const lastSegment = symbol.split(".").pop() ?? "";
  const matched = lastSegment.match(jsTsAdapter.candidateSuffixPattern.identifier);
  if (matched === null) return null;
  return registeredIds.includes(matched[2]) ? matched[2] : null;
}

/**
 * 容器链节点（进入子树时把名字压进符号路径）：类与类表达式、对象属性、类属性、变量声明、对象方法。
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @returns {string | null}
 */
function containerNameOf(ts, node, sourceFile) {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    return node.name === undefined ? "(anonymous-class)" : node.name.text;
  }
  if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) {
    return node.name.getText(sourceFile);
  }
  return null;
}

/**
 * 单文件七形态标记收集（全树遍历；符号路径由容器链构造）。
 * 形态 → kind：FunctionDeclaration（function / 异步 async-function）；类方法 MethodDeclaration（method / 异步
 * async-function）；构造器（constructor）；访问器（getter / setter）；属性与变量声明初始化式为箭头函数
 * （arrow-property）；对象字面量属性值为方法或函数表达式（object-method）；变量声明初始化式为函数表达式（function）。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {string} relPath
 * @param {string} sourceText
 * @param {string[]} registeredIds
 * @param {Array<{ file: string; line: number; message: string }>} diagnostics
 * @returns {MarkerEntry[]}
 */
function collectMarkersInFile(ts, sourceFile, relPath, sourceText, registeredIds, diagnostics) {
  const blobHash = gitBlobHash(sourceText);
  /** @type {MarkerEntry[]} */
  const markers = [];
  const pushMarker = /** @param {any} body @param {string} symbol @param {string} kind */ (body, symbol, kind) => {
    const marker = markerFromBody(ts, sourceFile, body, relPath, diagnostics);
    if (marker === null) return;
    markers.push({
      file: relPath,
      symbol,
      nodeId: marker.nodeId,
      kind,
      line: marker.line,
      blobHash,
      candidateId: candidateSuffixOf(symbol, registeredIds),
    });
  };
  const visit = /** @param {any} node @param {string[]} ownerPath */ (node, ownerPath) => {
    if (ts.isFunctionDeclaration(node)) {
      if (node.name !== undefined && node.body !== undefined) {
        pushMarker(node.body, node.name.text, hasAsyncModifier(ts, node) ? "async-function" : "function");
      }
    } else if (ts.isMethodDeclaration(node)) {
      if (node.name !== undefined && node.body !== undefined) {
        const nameText = node.name.getText(sourceFile);
        const inObjectLiteral = node.parent !== undefined && ts.isObjectLiteralExpression(node.parent);
        const kind = inObjectLiteral ? "object-method" : hasAsyncModifier(ts, node) ? "async-function" : "method";
        pushMarker(node.body, [...ownerPath, nameText].join("."), kind);
      }
    } else if (ts.isConstructorDeclaration(node)) {
      if (node.body !== undefined) pushMarker(node.body, [...ownerPath, "constructor"].join("."), "constructor");
    } else if (ts.isGetAccessorDeclaration(node)) {
      if (node.name !== undefined && node.body !== undefined) {
        pushMarker(node.body, [...ownerPath, node.name.getText(sourceFile)].join("."), "getter");
      }
    } else if (ts.isSetAccessorDeclaration(node)) {
      if (node.name !== undefined && node.body !== undefined) {
        pushMarker(node.body, [...ownerPath, node.name.getText(sourceFile)].join("."), "setter");
      }
    } else if (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
      const nameText = node.name.getText(sourceFile);
      const initializer = node.initializer;
      if (initializer !== undefined && ts.isArrowFunction(initializer)) {
        pushMarker(initializer.body, [...ownerPath, nameText].join("."), "arrow-property");
      } else if (initializer !== undefined && ts.isFunctionExpression(initializer)) {
        const kind = ts.isPropertyAssignment(node) ? "object-method" : "arrow-property";
        pushMarker(initializer.body, [...ownerPath, nameText].join("."), kind);
      }
    } else if (ts.isVariableDeclaration(node)) {
      const nameText = node.name.getText(sourceFile);
      const initializer = node.initializer;
      if (initializer !== undefined && ts.isArrowFunction(initializer)) {
        pushMarker(initializer.body, [...ownerPath, nameText].join("."), "arrow-property");
      } else if (initializer !== undefined && ts.isFunctionExpression(initializer)) {
        pushMarker(initializer.body, nameText, "function");
      }
    }
    let childPath = ownerPath;
    const containerName = containerNameOf(ts, node, sourceFile);
    if (containerName !== null) childPath = [...ownerPath, containerName];
    ts.forEachChild(node, /** @param {any} child */ (child) => visit(child, childPath));
  };
  ts.forEachChild(sourceFile, /** @param {any} child */ (child) => visit(child, []));
  return markers;
}

/**
 * 单文件非函数声明名集（节点「空 vs 非空」判定的贡献事实）：interface / type / class / enum 声明名、
 * JSDoc typedef 名、非函数初始化的顶层常量名（schema 常量与表常量）、defineStateMachine 字面量的 id 值（规格 3.3.1）。
 * 初始化式为箭头函数 / 函数表达式的常量是函数骨架，不算非函数贡献。
 * @param {any} ts
 * @param {any} sourceFile
 * @returns {string[]}
 */
function collectDeclaredNamesInFile(ts, sourceFile) {
  /** @type {string[]} */
  const names = [];
  for (const statement of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
      if (statement.name !== undefined) names.push(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const initializer = declaration.initializer;
        const isFunctionValue = initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
        if (!isFunctionValue) names.push(declaration.name.getText(sourceFile));
        else if (initializer !== undefined && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression) && initializer.expression.text === "defineStateMachine") {
          const stateMachineId = stateMachineLiteralId(ts, initializer);
          if (stateMachineId !== null) names.push(stateMachineId);
        }
      }
    }
    const jsDocs = statement.jsDoc;
    if (Array.isArray(jsDocs)) {
      for (const doc of jsDocs) {
        if (doc.kind === ts.SyntaxKind.JSDocTypedefTag && doc.name !== undefined && typeof doc.name.text === "string") {
          names.push(doc.name.text);
        }
      }
    }
  }
  return names;
}

/**
 * defineStateMachine({ id: "<字面量>", ... }) 的 id 字面量值（参数非对象字面量返回 null，不推测）。
 * @param {any} ts
 * @param {any} callExpression
 * @returns {string | null}
 */
function stateMachineLiteralId(ts, callExpression) {
  const argument = callExpression.arguments[0];
  if (argument === undefined || !ts.isObjectLiteralExpression(argument)) return null;
  for (const property of argument.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "id") {
      const initializer = property.initializer;
      if (initializer !== undefined && (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer))) {
        return initializer.text;
      }
      return null;
    }
  }
  return null;
}

/**
 * 节点归属校验（规格 §3.1.2 b）：
 * 「未知节点」红 = 标记引用的 nodeId 不在预声明集；「空节点」红 = 预声明节点无标记指向，
 * 且其 declares 声明的类型 / schema / 表名字在源码非函数声明集里零命中；
 * 有标记或声明贡献命中的节点 = ok（绿）。
 * @param {{ markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }> }} scanResult scanMarkers 的返回值（或含同名字段的子集）
 * @param {PreNode[]} preNodes 预声明节点集（步骤 4 前定；步骤 9 删除的节点先迁标记再从本集移除）
 * @returns {{ ok: boolean; nodeStatuses: Array<{ id: string; markerCount: number; declaredHits: string[]; status: "ok" | "empty" }>; unknownMarkers: MarkerEntry[]; errors: Array<{ code: "unknown-node" | "empty-node"; nodeId: string; message: string }> }}
 */
export function checkNodeOwnership(scanResult, preNodes) {
  if (!Array.isArray(preNodes)) {
    throw new Error("参数错误：checkNodeOwnership 的 preNodes 必须是数组（declarePreNodes 的返回值），收到 " + typeof preNodes + "；恢复动作：经 declarePreNodes 登记预声明集后传入");
  }
  if (!Array.isArray(scanResult.markers) || !Array.isArray(scanResult.declarations)) {
    throw new Error("参数错误：checkNodeOwnership 的 scanResult 必须含 markers 与 declarations 数组（scanMarkers 返回值）；恢复动作：传 scanMarkers 的完整返回值或等形子集");
  }
  /** @type {Set<string>} */
  const declaredNames = new Set();
  for (const entry of scanResult.declarations) {
    for (const name of entry.names) declaredNames.add(name);
  }
  /** @type {Set<string>} */
  const knownIds = new Set(preNodes.map((node) => node.id));
  /** @type {MarkerEntry[]} */
  const unknownMarkers = [];
  /** @type {Array<{ code: "unknown-node" | "empty-node"; nodeId: string; message: string }>} */
  const errors = [];
  for (const marker of scanResult.markers) {
    if (!knownIds.has(marker.nodeId)) {
      unknownMarkers.push(marker);
      errors.push({
        code: "unknown-node",
        nodeId: marker.nodeId,
        message: "未知节点：" + marker.file + ":" + marker.line + "（符号 " + marker.symbol + "）的标记引用节点 id「" + marker.nodeId + "」不在预声明集；恢复动作：把标记改成预声明节点 id，或设计期把该节点补进预声明集（宿主分配新 UUID）",
      });
    }
  }
  const nodeStatuses = preNodes.map((node) => {
    const markerCount = scanResult.markers.filter((marker) => marker.nodeId === node.id).length;
    const declaredHits = declaredHitsOf(node, declaredNames);
    /** @type {"ok" | "empty"} */
    const status = markerCount > 0 || declaredHits.length > 0 ? "ok" : "empty";
    if (status === "empty") {
      errors.push({
        code: "empty-node",
        nodeId: node.id,
        message: "空节点：预声明节点「" + node.id + "」无任何标记指向，且声明的类型 / schema / 表名字在源码非函数声明集里零命中；恢复动作：给该节点落骨架（带标记函数体或非函数声明），或从预声明集删除该节点（删除前用 rewriteDeletedNodeMarkers 把残留标记迁到承接节点）",
      });
    }
    return { id: node.id, markerCount, declaredHits, status };
  });
  return { ok: errors.length === 0, nodeStatuses, unknownMarkers, errors };
}

/**
 * 节点 declares 名字对源码声明集的命中列表（types / schemas / tables 三类对同一声明并集匹配）。
 * @param {PreNode} node
 * @param {Set<string>} declaredNames
 * @returns {string[]}
 */
function declaredHitsOf(node, declaredNames) {
  const declares = node.declares;
  if (declares === undefined || declares === null) return [];
  const wanted = [...(declares.types ?? []), ...(declares.schemas ?? []), ...(declares.tables ?? [])];
  return wanted.filter((name) => declaredNames.has(name));
}

/**
 * 清单快照对象（sorted 规范化，供记录契约工作包原样落盘）：markers 按 file / line / symbol / kind / nodeId，
 * declarations 按 file 且 names 排序，diagnostics 按 file / line / message。同一输入永远产出同一快照。
 * @param {{ markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics?: Array<{ file: string; line: number; message: string }> }} scanResult scanMarkers 的返回值（diagnostics 可选）
 * @returns {{ algorithmVersion: number; blobHashAlgorithm: string; markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics: Array<{ file: string; line: number; message: string }> }} blobHashAlgorithm 固定 "git-blob-sha1"：sha1("blob <utf8 字节数>\0<全文>")，与 git hash-object 同式
 */
export function snapshotMarkerInventory(scanResult) {
  if (!Array.isArray(scanResult.markers)) {
    throw new Error("参数错误：snapshotMarkerInventory 的 scanResult 必须含 markers 数组（scanMarkers 返回值）；恢复动作：传 scanMarkers 的返回值或含 markers 的等形子集");
  }
  const markers = [...scanResult.markers].sort((first, second) =>
    compareStrings(first.file, second.file)
    || first.line - second.line
    || compareStrings(first.symbol, second.symbol)
    || compareStrings(first.kind, second.kind)
    || compareStrings(first.nodeId, second.nodeId));
  const declarations = [...scanResult.declarations]
    .map((entry) => ({ file: entry.file, names: [...entry.names].sort(compareStrings) }))
    .sort((first, second) => compareStrings(first.file, second.file));
  const diagnostics = [...(scanResult.diagnostics ?? [])].sort((first, second) =>
    compareStrings(first.file, second.file)
    || first.line - second.line
    || compareStrings(first.message, second.message));
  return {
    algorithmVersion: 1,
    blobHashAlgorithm: "git-blob-sha1",
    markers,
    declarations,
    diagnostics,
  };
}

/**
 * @param {string} first
 * @param {string} second
 * @returns {number}
 */
function compareStrings(first, second) {
  return first < second ? -1 : first > second ? 1 : 0;
}
