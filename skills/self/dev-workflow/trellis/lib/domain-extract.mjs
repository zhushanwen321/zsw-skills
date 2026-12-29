
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { jsTsAdapter, resolveTypescript, walkSourceFiles } from "./languages/js-ts.mjs";

/**
 * @typedef {object} DomainField
 * @property {string} name
 * @property {string} type
 * @property {boolean} optional
 */

/**
 * @typedef {object} DomainMethod
 * @property {string} name
 * @property {boolean} hasMarker
 * @property {string | null} nodeId
 */

/**
 * @typedef {object} DomainModel
 * @property {string} name
 * @property {string} kind
 * @property {string} file
 * @property {string} declKind
 * @property {DomainField[]} fields
 * @property {DomainMethod[]} methods
 * @property {string | null} candidateId
 */

/**
 * @typedef {object} DomainStateMachine
 * @property {string} id
 * @property {string | null} ownerEntity
 * @property {string | null} stateField
 * @property {string[]} states
 * @property {string[]} events
 * @property {Array<{ from: string, to: string, event: string, condition?: string }>} transitions
 * @property {string} initialState
 * @property {string} [exitSet]
 * @property {string[]} [terminalStates]
 * @property {string | null} candidateId
 */

/**
 * @typedef {object} BoundedContext
 * @property {string} name
 * @property {string | undefined} kind
 * @property {string[]} aggregateRoots
 * @property {string[]} entities
 * @property {string[]} valueObjects
 */

/**
 * @typedef {object} DomainModelIR
 * @property {BoundedContext[]} boundedContexts
 * @property {DomainModel[]} models
 * @property {DomainStateMachine[]} stateMachines
 * @property {Array<{ from: string, to: string, kind: string, label: string }>} relations
 * @property {string[]} diagnostics
 */

/**
 * @typedef {object} InvariantCheck
 * @property {string} id
 * @property {string} name
 * @property {boolean} pass
 * @property {string[]} problems
 */

/**
 * @typedef {import("./languages/js-ts.mjs").TsApi & {
 *    isThrowStatement: (node: any) => boolean;
 *    isMethodSignature: (node: any) => boolean;
 *    isGetAccessorDeclaration: (node: any) => boolean;
 *  }} ExtractorTs
 */

/**
 * @param {string} anchorDir
 * @returns {ExtractorTs}
 */
function resolveExtractorTs(anchorDir) {
  const resolved = resolveTypescript(anchorDir);
  return /** @type {ExtractorTs} */ (/** @type {unknown} */ (resolved.ts));
}

/**
 * @param {string} name
 * @returns {string | null}
 */
function identifierSuffixOf(name) {
  const matched = String(name).match(/__([a-z][a-z0-9]{0,15})$/);
  return matched !== null ? matched[1] : null;
}

/**
 * @param {string | null} candidateId
 * @param {string | null} fileCandidate
 * @param {string} declarationName
 * @returns {{ keep: boolean, candidateId: string | null }}
 */
function sliceDecision(candidateId, fileCandidate, declarationName) {
  if (candidateId === null) return { keep: true, candidateId: null };
  if (fileCandidate !== null) return fileCandidate === candidateId ? { keep: true, candidateId: fileCandidate } : { keep: false, candidateId: null };
  const suffix = identifierSuffixOf(declarationName);
  if (suffix === null) return { keep: true, candidateId: null };
  return suffix === candidateId ? { keep: true, candidateId: suffix } : { keep: false, candidateId: null };
}

// why(ADR-022): 不执行模块代码：defineStateMachine / CONTEXTS 只做字面量求值
/**
 * @param {string} repoDir
 * @param {{ files?: string[], candidateId?: string, adapter?: typeof jsTsAdapter }} [options]
 * @returns {Promise<DomainModelIR>}
 */
export async function extractDomainModel(repoDir, options = {}) {
  const adapter = options.adapter ?? jsTsAdapter;
  const candidateId = typeof options.candidateId === "string" && options.candidateId.length > 0 ? options.candidateId : null;
  const root = resolve(repoDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error("参数错误：extractDomainModel 的 repoDir 不存在或不是目录：" + repoDir + "；恢复动作：传任务仓根目录");
  }
  const ts = resolveExtractorTs(root);
  const providedFiles = Array.isArray(options.files) ? options.files : null;
  const missing = providedFiles === null ? [] : providedFiles.filter((file) => !existsSync(resolve(root, file)));
  if (missing.length > 0) {
    throw new Error("参数错误：extractDomainModel 的 files 含不存在的文件：" + missing.join(" / ") + "；恢复动作：files 传相对任务仓根且已落盘的源文件路径");
  }
  const allFiles = providedFiles !== null
    ? providedFiles.map((file) => relative(root, resolve(root, file))).filter((file) => file.length > 0)
    : walkSourceFiles(root).map((file) => relative(root, file));
  const files = allFiles.filter((file) => {
    if (candidateId === null) return true;
    const parsed = adapter.candidateSuffixPattern.parseFileName(file, [candidateId]);
    return parsed.kind === null || parsed.registered;
  }).sort();
  /** @type {BoundedContext[]} */
  const boundedContexts = [];
  /** @type {DomainStateMachine[]} */
  const stateMachines = [];
  /** @type {Map<string, { name: string, declKind: string, file: string, candidateId: string | null, fields: DomainField[], methods: DomainMethod[] }>} */
  const typeInfoByName = new Map();
  /** @type {Set<string>} */
  const valueObjectNames = new Set();
  /** @type {string[]} */
  const diagnostics = [];
  for (const file of files) {
    const full = resolve(root, file);
    const sourceFile = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true);
    const fileParsed = adapter.candidateSuffixPattern.parseFileName(file, candidateId === null ? [] : [candidateId]);
    const fileCandidate = fileParsed.registered && candidateId !== null ? fileParsed.candidateId : null;
    const report = (/** @type {string} */ message) => diagnostics.push(file + "：" + message);
    collectStateMachines(ts, adapter, sourceFile, file, fileCandidate, candidateId, stateMachines, report);
    collectContexts(ts, sourceFile, file, fileCandidate, candidateId, boundedContexts, valueObjectNames, report);
    collectTypeInfos(ts, adapter, sourceFile, file, fileCandidate, candidateId, typeInfoByName);
  }
  const entityNames = new Set();
  for (const machine of stateMachines) if (typeof machine.ownerEntity === "string" && machine.ownerEntity.length > 0) entityNames.add(machine.ownerEntity);
  for (const context of boundedContexts) {
    for (const name of context.entities) entityNames.add(name);
    for (const name of context.valueObjects) { entityNames.add(name); valueObjectNames.add(name); }
  }
  /** @type {DomainModel[]} */
  const models = [];
  for (const name of [...entityNames].sort()) {
    const info = typeInfoByName.get(name);
    if (info === undefined) {
      diagnostics.push("实体声明未找到：" + name + "（ownerEntity / CONTEXTS 引用了它，但文件集里没有同名 interface / type / class / typedef）；恢复动作：补实体声明，或修正引用拼写");
      continue;
    }
    models.push({
      name: info.name,
      kind: valueObjectNames.has(info.name) ? "valueObject" : "entity",
      file: info.file,
      declKind: info.declKind,
      fields: info.fields,
      methods: info.methods,
      candidateId: info.candidateId,
    });
  }
  return {
    boundedContexts: boundedContexts.sort((first, second) => first.name.localeCompare(second.name)),
    models,
    stateMachines: stateMachines.sort((first, second) => first.id.localeCompare(second.id)),
    relations: buildRelations(models, entityNames),
    diagnostics,
  };
}

/**
 * @param {DomainModel[]} models
 * @param {Set<string>} entityNames
 * @returns {Array<{ from: string, to: string, kind: string, label: string }>}
 */
function buildRelations(models, entityNames) {
  /** @type {Array<{ from: string, to: string, kind: string, label: string }>} */
  const found = [];
  for (const model of models) {
    for (const field of model.fields) {
      for (const other of entityNames) {
        if (other === model.name) continue;
        if (new RegExp("\\b" + escapeRegexText(other) + "\\b").test(field.type)) {
          found.push({ from: model.name, to: other, kind: "ref", label: field.name });
        }
      }
    }
  }
  const seen = new Set();
  /** @type {Array<{ from: string, to: string, kind: string, label: string }>} */
  const unique = [];
  for (const relation of found) {
    const key = relation.from + "\u0000" + relation.to + "\u0000" + relation.label;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(relation);
  }
  return unique.sort((first, second) => (first.from + "\u0000" + first.to + "\u0000" + first.label).localeCompare(second.from + "\u0000" + second.to + "\u0000" + second.label));
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegexText(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// why(ADR-022): 只识别语法调用形态，参数必须对象字面量
/**
 * @param {any} ts
 * @param {typeof jsTsAdapter} adapter
 * @param {any} sourceFile
 * @param {string} file
 * @param {string | null} fileCandidate
 * @param {string | null} candidateId
 * @param {DomainStateMachine[]} out
 * @param {(message: string) => void} report
 */
function collectStateMachines(ts, adapter, sourceFile, file, fileCandidate, candidateId, out, report) {
  const visit = (/** @type {any} */ node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defineStateMachine") {
      const argument = node.arguments[0];
      if (argument === undefined || !ts.isObjectLiteralExpression(argument)) {
        report("defineStateMachine 参数未静态可读（实参不是对象字面量，静态提取不执行模块）；恢复动作：调用处直接写对象字面量，状态数组用同文件常量");
      } else {
        const value = literalValue(ts, argument, sourceFile, topLevelConstMap(ts, sourceFile), report, node.expression.text);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          const machine = plainToMachine(/** @type {Record<string, unknown>} */ (value), file, fileCandidate, candidateId, report);
          if (machine !== null) out.push(machine);
        } else if (value === undefined) {
          report("defineStateMachine 参数未静态可读（字面量求值失败，见前一条诊断）；恢复动作：把参数各字段写成字面量或同文件常量引用");
        } else {
          report("defineStateMachine 参数未静态可读（实参求值结果不是对象字面量）；恢复动作：实参写成对象字面量");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
}

/**
 * @param {Record<string, unknown>} value
 * @param {string} file
 * @param {string | null} fileCandidate
 * @param {string | null} candidateId
 * @param {(message: string) => void} report
 * @returns {DomainStateMachine | null}
 */
function plainToMachine(value, file, fileCandidate, candidateId, report) {
  const required = ["id", "ownerEntity", "stateField", "states", "initialState", "transitions"];
  const missing = required.filter((key) => typeof value[key] !== "string" && !Array.isArray(value[key]));
  if (missing.length > 0) {
    report("defineStateMachine 声明不合法，缺必填字段：" + missing.join(" / ") + "；恢复动作：补齐对象字面量字段（id / ownerEntity / stateField / states / initialState / transitions）");
    return null;
  }
  const id = String(value.id);
  const ownerEntity = String(value.ownerEntity);
  for (const name of [id, ownerEntity]) {
    if (sliceDecision(candidateId, fileCandidate, name).keep === false) return null;
  }
  const states = stringArrayOf(value.states, "states", report);
  const transitions = [];
  for (const entry of Array.isArray(value.transitions) ? value.transitions : []) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      report("defineStateMachine.transitions 含非对象元素，未静态可读；恢复动作：每条转移写成 { from, to, event } 对象字面量");
      continue;
    }
    const row = /** @type {Record<string, unknown>} */ (entry);
    if (typeof row.from !== "string" || typeof row.to !== "string" || typeof row.event !== "string") {
      report("defineStateMachine.transitions 元素缺 from / to / event 字符串字段；恢复动作：每条转移写成 { from, to, event } 对象字面量");
      continue;
    }
    transitions.push(typeof row.condition === "string" ? { from: row.from, to: row.to, event: row.event, condition: row.condition } : { from: row.from, to: row.to, event: row.event });
  }
  /** @type {string[]} */
  const events = [];
  for (const transition of transitions) {
    if (!events.includes(transition.event)) events.push(transition.event);
  }
  const declared = sliceDecision(candidateId, fileCandidate, id);
  return {
    id,
    ownerEntity,
    stateField: String(value.stateField),
    states,
    events,
    transitions,
    initialState: String(value.initialState),
    exitSet: typeof value.exitSet === "string" ? value.exitSet : undefined,
    terminalStates: Array.isArray(value.terminalStates) ? stringArrayOf(value.terminalStates, "terminalStates", report) : undefined,
    candidateId: declared.candidateId,
  };
}

/**
 * @param {any} ts
 * @param {any} sourceFile
 * @param {string} file
 * @param {string | null} fileCandidate
 * @param {string | null} candidateId
 * @param {BoundedContext[]} out
 * @param {Set<string>} valueObjectNames
 * @param {(message: string) => void} report
 */
function collectContexts(ts, sourceFile, file, fileCandidate, candidateId, out, valueObjectNames, report) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(sourceFile) !== "CONTEXTS" || declaration.initializer === undefined) continue;
      const value = literalValue(ts, declaration.initializer, sourceFile, topLevelConstMap(ts, sourceFile), report, "CONTEXTS");
      if (!Array.isArray(value)) {
        report("CONTEXTS 常量未静态可读（须为数组字面量，元素含 name / memberEntities 等）；恢复动作：CONTEXTS 改写为数组字面量（可用 as const）");
        continue;
      }
      for (const entry of value) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry) || typeof (/** @type {Record<string, unknown>} */ (entry)).name !== "string") {
          report("CONTEXTS 元素未静态可读（缺 name 字符串字段）；恢复动作：每个元素写成 { name, kind, memberEntities } 对象字面量");
          continue;
        }
        const plain = /** @type {Record<string, unknown>} */ (entry);
        const name = String(plain.name);
        const decided = sliceDecision(candidateId, fileCandidate, name);
        if (decided.keep === false) continue;
        const memberNames = Array.isArray(plain.memberEntities) ? stringArrayOf(plain.memberEntities, "memberEntities", report) : [];
        const entityNames = Array.isArray(plain.entities) ? stringArrayOf(plain.entities, "entities", report) : memberNames;
        const roots = Array.isArray(plain.aggregateRoots) ? stringArrayOf(plain.aggregateRoots, "aggregateRoots", report) : [];
        const valueObjects = Array.isArray(plain.valueObjects) ? stringArrayOf(plain.valueObjects, "valueObjects", report) : [];
        const keepName = (/** @type {string} */ member) => candidateId === null || identifierSuffixOf(member) === null || identifierSuffixOf(member) === candidateId;
        out.push({
          name,
          kind: typeof plain.kind === "string" ? plain.kind : undefined,
          aggregateRoots: roots.filter(keepName),
          entities: entityNames.filter(keepName),
          valueObjects: valueObjects.filter(keepName),
        });
      }
    }
  }
}

/**
 * @param {any} ts
 * @param {typeof jsTsAdapter} adapter
 * @param {any} sourceFile
 * @param {string} file
 * @param {string | null} fileCandidate
 * @param {string | null} candidateId
 * @param {Map<string, { name: string, declKind: string, file: string, candidateId: string | null, fields: DomainField[], methods: DomainMethod[] }>} out
 */
function collectTypeInfos(ts, adapter, sourceFile, file, fileCandidate, candidateId, out) {
  const printer = ts.createPrinter();
  const typeText = (/** @type {any} */ typeNode) => (typeNode === undefined ? "unknown" : printer.printNode(ts.EmitHint.Unspecified, typeNode, sourceFile).replace(/\s+/g, " ").trim());
  const nodeTypeText = (/** @type {any} */ member) => typeText(member.type ?? (member.typeExpression !== undefined && member.typeExpression !== null ? member.typeExpression.type : undefined));
  /** @type {(members: any[]) => DomainField[]} */
  const fieldsOfMembers = (members) => members
    .filter((/** @type {any} */ member) => ts.isPropertySignature(member) || ts.isPropertyDeclaration(member) || ts.isJSDocPropertyTag(member))
    .map((/** @type {any} */ member) => ({
      name: member.name === undefined ? "" : String(member.name.text ?? member.name.getSourceFile()),
      type: nodeTypeText(member),
      optional: Boolean(member.questionToken),
    }));
  const markerCallPattern = new RegExp("throw\\s+" + adapter.notImplementedPattern.callName + "\\s*\\(");
  /** @type {(member: any) => DomainMethod} */
  const methodOf = (member) => {
    const body = member.body;
    if (body === undefined || !ts.isBlock(body) || body.statements.length === 0 || !ts.isThrowStatement(body.statements[0])) {
      return { name: member.name === undefined ? "" : String(member.name.text), hasMarker: false, nodeId: null };
    }
    const statementText = body.statements[0].getText(sourceFile);
    if (!markerCallPattern.test(statementText)) return { name: String(member.name.text), hasMarker: false, nodeId: null };
    const literal = statementText.match(adapter.notImplementedPattern.statement);
    return { name: String(member.name.text), hasMarker: true, nodeId: literal !== null ? literal[2] : null };
  };
  /** @type {(members: any[]) => DomainMethod[]} */
  const methodsOfMembers = (members) => members
    .filter((/** @type {any} */ member) => ts.isMethodDeclaration(member) || ts.isMethodSignature(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member))
    .map(methodOf);
  const push = (/** @type {string} */ name, /** @type {string} */ declKind, /** @type {DomainField[]} */ fields, /** @type {DomainMethod[]} */ methods) => {
    if (typeof name !== "string" || name.length === 0 || out.has(name)) return;
    const decided = sliceDecision(candidateId, fileCandidate, name);
    if (decided.keep === false) return;
    out.set(name, { name, declKind, file, candidateId: decided.candidateId, fields, methods });
  };
  const visit = (/** @type {any} */ node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
      push(node.name === undefined ? "" : node.name.text, ts.isInterfaceDeclaration(node) ? "interface" : "class", fieldsOfMembers(node.members), methodsOfMembers(node.members));
    } else if (ts.isTypeAliasDeclaration(node)) {
      push(node.name.text, "type", ts.isTypeLiteralNode(node.type) ? fieldsOfMembers(node.type.members) : [], []);
    } else if (ts.isVariableStatement(node)) {
      for (const jsdoc of node.jsDoc ?? []) {
        for (const tag of jsdoc.tags ?? []) {
          if (ts.isJSDocTypedefTag(tag) && tag.name !== undefined && tag.typeExpression !== undefined && tag.typeExpression.type !== undefined) {
            const typeNode = tag.typeExpression.type;
            if (ts.isJSDocTypeLiteral(typeNode)) push(tag.name.text, "typedef", fieldsOfMembers(typeNode.properties), []);
            else if (ts.isTypeLiteralNode(typeNode)) push(tag.name.text, "typedef", fieldsOfMembers(typeNode.members), []);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
}

/**
 * @param {any} ts
 * @param {any} sourceFile
 * @returns {Map<string, any>}
 */
function topLevelConstMap(ts, sourceFile) {
  const map = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (initializer === undefined) continue;
      const literal = ts.isAsExpression(initializer) ? initializer.expression : initializer;
      if (ts.isArrayLiteralExpression(literal) || ts.isObjectLiteralExpression(literal) || ts.isStringLiteral(literal) || ts.isNumericLiteral(literal)) {
        map.set(declaration.name.getText(sourceFile), literal);
      }
    }
  }
  return map;
}

// why(ADR-022): 字面量与同文件常量内联一层，求不到进 diagnostics
/**
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @param {Map<string, any>} constMap
 * @param {(message: string) => void} report
 * @param {string} symbol
 * @param {Set<string>} [seen]
 * @returns {unknown}
 */
function literalValue(ts, node, sourceFile, constMap, report, symbol, seen = new Set()) {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isAsExpression(node)) return literalValue(ts, node.expression, sourceFile, constMap, report, symbol, seen);
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((/** @type {any} */ element) => literalValue(ts, element, sourceFile, constMap, report, symbol, seen));
  if (ts.isObjectLiteralExpression(node)) {
    /** @type {Record<string, unknown>} */
    const object = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = property.name.getText(sourceFile).replace(/^['"]|['"]$/g, "");
      object[key] = literalValue(ts, property.initializer, sourceFile, constMap, report, symbol + "." + key, seen);
    }
    return object;
  }
  if (ts.isCallExpression(node)) {
    const calleeName = ts.isIdentifier(node.expression) ? node.expression.text : node.expression.getText(sourceFile);
    report(symbol + " 未静态可读（函数调用 " + calleeName + "() 只支持同文件常量内联，静态提取不执行模块）；恢复动作：把该值写成字面量，或改为同文件常量引用");
    return undefined;
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) {
      report(symbol + " 未静态可读（常量内联出现循环引用：" + node.text + "）；恢复动作：解开同文件常量的循环引用");
      return undefined;
    }
    const initializer = constMap.get(node.text);
    if (initializer === undefined) {
      report(symbol + " 未静态可读（标识符 " + node.text + " 不是同文件字面量常量，静态提取不执行模块）；恢复动作：把该值写成同文件字面量常量后引用");
      return undefined;
    }
    seen.add(node.text);
    return literalValue(ts, initializer, sourceFile, constMap, report, symbol, seen);
  }
  report(symbol + " 未静态可读（不支持静态求值的语法形态）；恢复动作：改用字面量或同文件常量");
  return undefined;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {(message: string) => void} report
 * @returns {string[]}
 */
function stringArrayOf(value, field, report) {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((entry) => typeof entry === "string").map((/** @type {unknown} */ entry) => String(entry));
  if (strings.length !== value.length) report("字段 " + field + " 含非字符串元素，已按字符串元素提取；恢复动作：改成纯字符串数组");
  return strings;
}

export const MODEL_INVARIANT_RULES = Object.freeze([
  { id: "m1", name: "候选模型集非空且声明合法" },
  { id: "m2", name: "模型标识唯一无重复" },
  { id: "m3", name: "初始状态属于状态集合" },
  { id: "m4", name: "转移端点在状态集合内" },
  { id: "m5", name: "非终态状态至少一条出边" },
  { id: "m6", name: "关联两端模型都存在" },
  { id: "m7", name: "聚合根都在模型清单内" },
  { id: "m8", name: "同状态机 from+event 组合可消歧" },
  { id: "m9", name: "模型方法的未实现标记已挂节点 id" },
]);

// why(ADR-022): 九项门禁纯函数：输入模型 IR 输出逐项结论
/**
 * @param {unknown} ir
 * @returns {{ ok: boolean, checks: InvariantCheck[] }}
 */
export function checkModelInvariants(ir) {
  const record = ir !== null && typeof ir === "object" && !Array.isArray(ir) ? /** @type {Record<string, unknown>} */ (ir) : {};
  /** @type {Map<string, InvariantCheck>} */
  const checks = new Map(MODEL_INVARIANT_RULES.map((rule) => [rule.id, { id: rule.id, name: rule.name, pass: true, problems: [] }]));
  const fail = (/** @type {string} */ id, /** @type {string} */ problem) => {
    const check = checks.get(id);
    if (check === undefined) return;
    check.pass = false;
    check.problems.push(problem);
  };
  const boundedContexts = Array.isArray(record.boundedContexts) ? record.boundedContexts : null;
  const models = Array.isArray(record.models) ? record.models : null;
  const stateMachines = Array.isArray(record.stateMachines) ? record.stateMachines : null;
  const relations = Array.isArray(record.relations) ? record.relations : null;
  if (boundedContexts === null || models === null || stateMachines === null || relations === null) {
    fail("m1", "IR 形状不合法：boundedContexts / models / stateMachines / relations 必须都是数组；恢复动作：用 extractDomainModel 产出 IR，或补齐四个数组字段");
    return { ok: false, checks: [...checks.values()] };
  }
  const modelNames = new Set();
  for (const model of models) {
    const item = /** @type {Record<string, unknown>} */ (model);
    const name = typeof item.name === "string" ? item.name : "";
    if (name.length === 0) {
      fail("m1", "模型声明不合法：存在缺 name 的模型项；恢复动作：每个模型补 name（声明名）");
      continue;
    }
    if (!Array.isArray(item.fields) || !Array.isArray(item.methods)) {
      fail("m1", "模型 " + name + " 声明不合法：fields / methods 必须是数组；恢复动作：补齐两数组（无内容给空数组）");
    }
    if (modelNames.has(name)) fail("m2", "模型标识重复：" + name + "；恢复动作：同一名称只保留一份模型（同候选切片内重名须先改名）");
    modelNames.add(name);
  }
  if (models.length === 0) fail("m1", "模型集为空（限界上下文与状态机都引用不到模型）；恢复动作：源码补实体声明并在 ownerEntity / CONTEXTS 里引用，或检查候选过滤条件");
  for (const context of boundedContexts) {
    const item = /** @type {Record<string, unknown>} */ (context);
    if (typeof item.name !== "string" || item.name.length === 0) {
      fail("m1", "限界上下文声明不合法：存在缺 name 的上下文项；恢复动作：CONTEXTS 每个元素补 name");
      continue;
    }
    for (const key of ["aggregateRoots", "entities", "valueObjects"]) {
      if (!Array.isArray(item[key])) fail("m1", "限界上下文 " + item.name + " 声明不合法：" + key + " 必须是数组；恢复动作：补齐数组（无内容给空数组）");
    }
    for (const root of Array.isArray(item.aggregateRoots) ? item.aggregateRoots : []) {
      if (typeof root === "string" && !modelNames.has(root)) {
        fail("m7", "限界上下文 " + item.name + " 的聚合根不在模型清单：" + root + "；恢复动作：补该实体声明（或修正 CONTEXTS.aggregateRoots 拼写）");
      }
    }
  }
  /** @type {Array<{ machine: Record<string, unknown>, states: string[], transitions: Array<Record<string, unknown>> }>} */
  const shapeValid = [];
  for (const machine of stateMachines) {
    const item = /** @type {Record<string, unknown>} */ (machine);
    const id = typeof item.id === "string" ? item.id : "";
    const states = (Array.isArray(item.states) ? item.states : []).filter((state) => typeof state === "string");
    const transitions = (Array.isArray(item.transitions) ? item.transitions : []).filter((row) => row !== null && typeof row === "object" && !Array.isArray(row)).map((/** @type {unknown} */ row) => /** @type {Record<string, unknown>} */ (row));
    if (id.length === 0) {
      fail("m1", "状态机声明不合法：存在缺 id 的状态机项；恢复动作：defineStateMachine 补 id");
      continue;
    }
    if (typeof item.initialState !== "string" || item.initialState.length === 0) {
      fail("m1", "状态机 " + id + " 声明不合法：缺 initialState 字符串；恢复动作：补 initialState");
    }
    if (!Array.isArray(item.states) || item.states.length === 0 || states.length !== item.states.length) {
      fail("m1", "状态机 " + id + " 声明不合法：states 必须是非空字符串数组；恢复动作：states 改为非空字符串数组");
    }
    if (!Array.isArray(item.transitions)) {
      fail("m1", "状态机 " + id + " 声明不合法：transitions 必须是数组；恢复动作：补 transitions 数组（无内容给空数组）");
    }
    shapeValid.push({ machine: item, states, transitions });
  }
  return finalizeChecks(checks, shapeValid, modelNames, relations, models);
}

/**
 * @param {Map<string, InvariantCheck>} checks
 * @param {Array<{ machine: Record<string, unknown>, states: string[], transitions: Array<Record<string, unknown>> }>} shapeValid
 * @param {Set<string>} modelNames
 * @param {unknown[]} relations
 * @param {Record<string, unknown>[]} models
 * @returns {{ ok: boolean, checks: InvariantCheck[] }}
 */
function finalizeChecks(checks, shapeValid, modelNames, relations, models) {
  const fail = (/** @type {string} */ id, /** @type {string} */ problem) => {
    const check = checks.get(id);
    if (check === undefined) return;
    check.pass = false;
    check.problems.push(problem);
  };
  const rowReady = (/** @type {Record<string, unknown>} */ row) => typeof row.from === "string" && typeof row.to === "string" && typeof row.event === "string";
  for (const entry of shapeValid) {
    const id = String(entry.machine.id);
    const states = entry.states;
    const stateSet = new Set(states);
    const inEdges = new Set(entry.transitions.filter(rowReady).map((/** @type {Record<string, unknown>} */ row) => String(row.to)));
    const outEdges = new Set(entry.transitions.filter(rowReady).map((/** @type {Record<string, unknown>} */ row) => String(row.from)));
    const declaredTerminals = new Set(Array.isArray(entry.machine.terminalStates) ? entry.machine.terminalStates.filter((state) => typeof state === "string") : []);
    if (!stateSet.has(String(entry.machine.initialState))) {
      fail("m3", "状态机 " + id + " 的 initialState 不在 states：" + String(entry.machine.initialState) + "（states：" + states.join("、") + "）；恢复动作：initialState 取 states 里的状态名");
    }
    for (const row of entry.transitions) {
      if (!rowReady(row)) continue;
      const from = String(row.from);
      const to = String(row.to);
      if (!stateSet.has(from) || !stateSet.has(to)) {
        fail("m4", "状态机 " + id + " 转移端点越界：" + from + " → " + to + "（事件 " + String(row.event) + "；states：" + states.join("、") + "）；恢复动作：from / to 改为 states 里的状态名");
      }
    }
    for (const state of states) {
      if (declaredTerminals.has(state)) continue;
      // why(ADR-022): 有入边零出边为隐式终态；孤立状态判红
      if (outEdges.has(state) || inEdges.has(state)) continue;
      fail("m5", "状态机 " + id + " 的状态 " + state + " 无出边且非终态（孤立状态：无入边、未在 terminalStates 声明）；恢复动作：补出边转移、或声明进 terminalStates、或删除该状态");
    }
    /** @type {Map<string, number[]>} */
    const combos = new Map();
    entry.transitions.forEach((row, index) => {
      if (!rowReady(row)) return;
      const key = String(row.from) + "\u0000" + String(row.event);
      const bucket = combos.get(key) ?? [];
      bucket.push(index);
      combos.set(key, bucket);
    });
    for (const [key, indexes] of combos) {
      if (indexes.length < 2) continue;
      const ambiguous = indexes.filter((index) => {
        const condition = entry.transitions[index].condition;
        return typeof condition !== "string" || condition.length === 0;
      });
      if (ambiguous.length > 0) {
        const parts = indexes.map((index) => {
          const row = entry.transitions[index];
          return "#" + String(index + 1) + " " + String(row.from) + " → " + String(row.to) + "（条件：" + (typeof row.condition === "string" && row.condition.length > 0 ? row.condition : "无") + "）";
        });
        fail("m8", "状态机 " + id + " 的 from+event 组合重复且未用分支条件消歧：" + key.replace("\u0000", " @ ") + "；恢复动作：重复行补非空 condition（如 " + parts.join("；") + "），或合并为一行");
      }
    }
  }
  for (const relation of relations) {
    const item = relation !== null && typeof relation === "object" && !Array.isArray(relation) ? /** @type {Record<string, unknown>} */ (relation) : {};
    const from = typeof item.from === "string" ? item.from : "";
    const to = typeof item.to === "string" ? item.to : "";
    if (from.length === 0 || to.length === 0) {
      fail("m6", "关联声明不合法：存在缺 from / to 的关联项；恢复动作：每条关联补 from / to 模型名");
      continue;
    }
    const missing = [from, to].filter((endpoint) => !modelNames.has(endpoint));
    if (missing.length > 0) {
      fail("m6", "关联端点模型不存在（悬空关联）：" + from + " → " + to + "（缺：" + missing.join("、") + "）；恢复动作：补该模型声明，或删除这条悬空关联");
    }
  }
  for (const model of models) {
    const item = model;
    const name = typeof item.name === "string" ? item.name : "";
    const methods = Array.isArray(item.methods) ? item.methods : [];
    for (const method of methods) {
      const entry = method !== null && typeof method === "object" && !Array.isArray(method) ? /** @type {Record<string, unknown>} */ (method) : {};
      if (entry.hasMarker !== true) continue;
      if (typeof entry.nodeId !== "string" || entry.nodeId.length === 0) {
        fail("m9", "模型 " + name + " 的方法 " + String(entry.name) + " 带未实现标记但未挂节点 id（参数非字符串字面量）；恢复动作：标记参数写成预声明节点 id 字符串字面量");
      }
    }
  }
  const list = [...checks.values()];
  return { ok: list.every((check) => check.pass), checks: list };
}
