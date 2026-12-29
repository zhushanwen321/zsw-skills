
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsTsAdapter, resolveTypescript, walkSourceFiles } from "./languages/js-ts.mjs";

const MARKER_CALL_NAME = jsTsAdapter.notImplementedPattern.callName;

/**
 * @typedef {import("./languages/js-ts.mjs").TsApi & {
 *    isThrowStatement: (node: any) => boolean;
 *    isNoSubstitutionTemplateLiteral: (node: any) => boolean;
 *    isConstructorDeclaration: (node: any) => boolean;
 *  }} ScannerTs
 */

/**
 * @param {string} anchorDir
 * @returns {ScannerTs}
 */
function resolveScannerTs(anchorDir) {
  const resolved = resolveTypescript(anchorDir);
  return /** @type {ScannerTs} */ (/** @type {unknown} */ (resolved.ts));
}

export const RUNTIME_EXCLUSION_MARKER = "trellis:runtime";

/** @type {Readonly<Record<"behavior" | "structure" | "expected-failure" | "unwrapped-regression", string>>} */
export const TEST_TITLE_PREFIXES = Object.freeze({
  behavior: "[行为规格]",
  structure: "[结构规格]",
  "expected-failure": "[预期异常]",
  "unwrapped-regression": "[未圈入回归]",
});

/**
 * @param {string} title
 * @returns {{ category: "behavior" | "structure" | "expected-failure" | "unwrapped-regression" | null; prefix: string | null }}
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
 * @typedef {object} PreNode
 * @property {string} id
 * @property {string} [title]
 * @property {{ types?: string[]; schemas?: string[]; tables?: string[] }} [declares]
 */

/**
 * @param {Array<string | { id: string; title?: string; declares?: { types?: string[]; schemas?: string[]; tables?: string[] } }>} entries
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
 * @param {string} sourceText
 * @param {string} oldNodeId
 * @param {string} newNodeId
 * @returns {string}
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
 * @typedef {object} MarkerEntry
 * @property {string} file
 * @property {string} symbol
 * @property {string} nodeId
 * @property {string} kind
 * @property {number} line
 * @property {string} blobHash
 * @property {string | null} candidateId
 */

/**
 * @param {string} repoDir
 * @param {{ filePaths?: string[]; candidateIds?: string[]; runtimeMarkerText?: string }} [options]
 * @returns {Promise<{ root: string; markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics: Array<{ file: string; line: number; message: string }>; excludedFiles: string[] }>}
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
 * @param {string} sourceText
 * @param {string} markerText
 * @returns {boolean}
 */
function isRuntimeHelperSource(sourceText, markerText) {
  return sourceText.split(/\r?\n/, 6).some((line) => line.includes(markerText));
}

/**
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
 * @param {string} sourceText
 * @returns {string}
 */
function gitBlobHash(sourceText) {
  const prefix = "blob " + utf8ByteLength(sourceText) + "\0";
  return createHash("sha1").update(prefix + sourceText).digest("hex");
}

/**
 * @param {any} ts
 * @param {any} sourceFile
 * @param {any} body
 * @param {string} relPath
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
 * @param {{ markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }> }} scanResult
 * @param {PreNode[]} preNodes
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
 * @param {{ markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics?: Array<{ file: string; line: number; message: string }> }} scanResult
 * @returns {{ algorithmVersion: number; blobHashAlgorithm: string; markers: MarkerEntry[]; declarations: Array<{ file: string; names: string[] }>; diagnostics: Array<{ file: string; line: number; message: string }> }}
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
