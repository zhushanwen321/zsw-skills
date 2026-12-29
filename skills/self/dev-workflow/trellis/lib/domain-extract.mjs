// W10 工作包（0.16 代码即设计）：静态领域模型提取 + 九项模型门禁（规格 code-as-design-integration §3.3.1 / §3.3.2）。
// 职责：①对任务仓源码做静态 AST 字面量提取（不执行模块代码）——`defineStateMachine({...})` 与
// `CONTEXTS` 字面量直接求值（同文件常量内联一层，支持 `as const`），非字面量项报「未静态可读」
// 诊断（报文件与符号）而不是执行代码；②组装语言无关的 DomainModelIR（限界上下文 / 模型 /
// 状态机 / 关联），支持候选后缀过滤：传 candidateId 时只保留无后缀声明 + 该候选切片（文件名级
// `__<id>` 整文件、声明标识符级 `__<id>`），过滤其它候选后缀声明；③checkModelInvariants 九项
// 模型门禁（纯函数，输入 IR，输出逐项检查结果）。
// 语言事实经 js-ts 适配层取（candidateSuffixPattern / notImplementedPattern / resolveTypescript），
// 不本地硬编码；适配层的 extractDomainModel（规格 3.3.1 形状）不含方法、标记节点归属与聚合根
// 信息，本模块按 W10 IR 形状自持提取器，不改适配层契约。候选归属标注只在传 candidateId 时生效
// （规格 3.4.1：候选身份 = 后缀 id ∈ 登记集 C；不传时 C 未知，一律标 null）。

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { jsTsAdapter, resolveTypescript, walkSourceFiles } from "./languages/js-ts.mjs";

/** 模型字段。
 * @typedef {object} DomainField
 * @property {string} name 字段名
 * @property {string} type 字段类型文本（printer 平铺，空白折叠）
 * @property {boolean} optional 是否可选（`?` / JSDoc 方括号）
 */

/** 模型方法（含未实现标记的节点归属：骨架期标记 = 方法体首条无条件语句 throw notImplemented("<节点 id>")）。
 * @typedef {object} DomainMethod
 * @property {string} name 方法名
 * @property {boolean} hasMarker 方法体首条无条件语句是否为 throw notImplemented(...) 标记
 * @property {string | null} nodeId 标记参数为字符串字面量时的节点 id；非字面量参数 = null（九项门禁 m9 判红）
 */

/** 领域模型（实体 / 值对象卡片）。
 * @typedef {object} DomainModel
 * @property {string} name 模型名（声明名；带候选后缀时含后缀，如 DiscountRule__a）
 * @property {string} kind 领域角色：entity（实体）/ valueObject（值对象，来自 CONTEXTS.valueObjects）
 * @property {string} file 相对任务仓根的声明所在文件
 * @property {string} declKind 声明形态：interface / type / class / typedef
 * @property {DomainField[]} fields 字段清单
 * @property {DomainMethod[]} methods 方法清单（接口取方法签名；类取方法 / 访问器）
 * @property {string | null} candidateId 候选归属（null = 无后缀公共声明；仅过滤态标注）
 */

/** 状态机（defineStateMachine 字面量的静态求值结果）。
 * @typedef {object} DomainStateMachine
 * @property {string} id 状态机标识
 * @property {string | null} ownerEntity 所属实体名
 * @property {string | null} stateField 实体上的状态字段名
 * @property {string[]} states 状态集合（保序）
 * @property {string[]} events 事件集合（转移表首次出现序去重）
 * @property {Array<{ from: string, to: string, event: string, condition?: string }>} transitions 转移表（保序）
 * @property {string} initialState 初始状态
 * @property {string} [exitSet] 离集（可选；仅透传给图展示，门禁按 states 判）
 * @property {string[]} [terminalStates] 显式终态集合（可选；m5 判定优先用它）
 * @property {string | null} candidateId 候选归属（null = 无后缀公共声明）
 */

/** 限界上下文（CONTEXTS 常量元素的静态求值结果）。
 * @typedef {object} BoundedContext
 * @property {string} name 上下文名
 * @property {string | undefined} kind 分类：core / supporting / generic（图按此配色）
 * @property {string[]} aggregateRoots 聚合根名清单
 * @property {string[]} entities 成员实体名清单（memberEntities 同义）
 * @property {string[]} valueObjects 值对象名清单
 */

/** 领域模型中间表示（W10 形状，语言无关；spec 3.3.1 的提取形态 + W10 扩展字段）。
 * @typedef {object} DomainModelIR
 * @property {BoundedContext[]} boundedContexts 限界上下文
 * @property {DomainModel[]} models 模型清单
 * @property {DomainStateMachine[]} stateMachines 状态机清单
 * @property {Array<{ from: string, to: string, kind: string, label: string }>} relations 关联（去重后）
 * @property {string[]} diagnostics 静态提取诊断（未静态可读 / 声明不合法；报文件与符号，不执行不推测）
 */

/** 九项门禁单项检查结果。
 * @typedef {object} InvariantCheck
 * @property {string} id 检查编号 m1..m9
 * @property {string} name 规则名
 * @property {boolean} pass 是否通过
 * @property {string[]} problems 违例清单（可操作：指明对象与恢复动作）
 */

/** 提取器的 ts 形状：适配层 TsApi + 本模块额外用到的类型判定入口（适配层未锁这些入口，
 * 本模块自适配，不改适配层契约；实际安装的 typescript 包均提供这些判定）。
 * @typedef {import("./languages/js-ts.mjs").TsApi & {
 *   isThrowStatement: (node: any) => boolean;
 *   isMethodSignature: (node: any) => boolean;
 *   isGetAccessorDeclaration: (node: any) => boolean;
 * }} ExtractorTs
 */

/**
 * 取提取器形状的 ts（resolveTypescript 返回 TsApi，经 unknown 中转收窄扩展判定入口）。
 * @param {string} anchorDir 基准目录（先试任务仓 node_modules，再回退技能仓依赖）
 * @returns {ExtractorTs}
 */
function resolveExtractorTs(anchorDir) {
  const resolved = resolveTypescript(anchorDir);
  return /** @type {ExtractorTs} */ (/** @type {unknown} */ (resolved.ts));
}

/**
 * 标识符候选后缀（`__<小写候选 id>` 结尾）捕获；不带登记集核对，仅供过滤态判「其它候选」。
 * @param {string} name
 * @returns {string | null} 后缀 id；无后缀 = null
 */
function identifierSuffixOf(name) {
  const matched = String(name).match(/__([a-z][a-z0-9]{0,15})$/);
  return matched !== null ? matched[1] : null;
}

/**
 * 声明的候选切片裁决：文件级后缀优先（整文件归候选），再声明标识符后缀。
 * @param {string | null} candidateId 过滤候选 id（null = 不过滤，一律保留且不标注）
 * @param {string | null} fileCandidate 声明所在文件的候选归属（文件名带 `__<candidateId>` 时 = candidateId）
 * @param {string} declarationName 声明名（模型名 / 状态机 id / 上下文名）
 * @returns {{ keep: boolean, candidateId: string | null }} keep=false = 其它候选切片声明，过滤掉
 */
function sliceDecision(candidateId, fileCandidate, declarationName) {
  if (candidateId === null) return { keep: true, candidateId: null };
  if (fileCandidate !== null) return fileCandidate === candidateId ? { keep: true, candidateId: fileCandidate } : { keep: false, candidateId: null };
  const suffix = identifierSuffixOf(declarationName);
  if (suffix === null) return { keep: true, candidateId: null };
  return suffix === candidateId ? { keep: true, candidateId: suffix } : { keep: false, candidateId: null };
}

/**
 * 静态领域模型提取（W10 入口）：默认全仓源文件；传 options.files 时按给定文件集提取。
 * 不执行模块代码：defineStateMachine / CONTEXTS 只做字面量求值（同文件常量内联一层），
 * 求值不到的诊断进 diagnostics（「未静态可读」），不抛异常、不推测、不判死。
 * @param {string} repoDir 任务仓根目录
 * @param {{ files?: string[], candidateId?: string, adapter?: typeof jsTsAdapter }} [options]
 *   files 相对任务仓根的源文件集合（缺省 walkSourceFiles 全仓，跳过依赖目录）；
 *   candidateId 传值时启用候选过滤（只留无后缀声明 + 该候选切片）；adapter 语言事实契约（缺省 js-ts 适配层）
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
 * 关联派生：字段类型文本引用另一实体名 → 生成一条 ref 关联（同字段命中多实体各一条），
 * 去重后按 from/to/label 排序保证确定性。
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

/**
 * 收集 defineStateMachine 调用（语法形态识别，参数必须是对象字面量；非字面量报诊断不执行）。
 * 声明级候选裁决：先文件归属，再核 id / ownerEntity 的 `__<id>` 后缀。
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
 * 求值对象 → DomainStateMachine（缺必填字段报诊断并跳过该台，不产半台）。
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
 * 收集 CONTEXTS 常量（数组字面量，元素为对象；非字面量报诊断）。
 * 声明级候选裁决按上下文名后缀；成员清单同步过滤其它候选后缀成员，保持切片内引用一致。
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
 * 收集类型声明（interface / type alias / class / JSDoc typedef）：名字、字段、方法与候选归属。
 * 同名声明先到先得（文件集已排序，结果确定）。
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
            // @property 形态产 JSDocTypeLiteral（成员是 JSDocPropertyTag）；{{...}} 双花括号形态产 TypeLiteralNode（成员是 PropertySignature），两种都收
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
 * 顶层常量初始化表（字面量求值的同文件常量内联输入；只收字面量 / as const 包裹的声明）。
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

/**
 * 字面量静态求值：字符串 / 数值 / 布尔 / null / 数组 / 对象 / as const 包裹 / 同文件常量标识符一层内联（防环）。
 * 求值不到返回 undefined 并经 report 报「未静态可读」（报文件与符号）；不执行模块代码。
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @param {Map<string, any>} constMap
 * @param {(message: string) => void} report
 * @param {string} symbol 诊断定位用符号名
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
 * @param {string} field 诊断定位用字段名
 * @param {(message: string) => void} report
 * @returns {string[]}
 */
function stringArrayOf(value, field, report) {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((entry) => typeof entry === "string").map((/** @type {unknown} */ entry) => String(entry));
  if (strings.length !== value.length) report("字段 " + field + " 含非字符串元素，已按字符串元素提取；恢复动作：改成纯字符串数组");
  return strings;
}

/** 九项模型门禁的规则名（编号 m1..m9，对照规格 §3.3.2 一致性核对在 W10 IR 形状上的落地）。 */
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

/**
 * 九项模型门禁（纯函数）：对 DomainModelIR 逐项检查，任一不过 = ok false（模型一致性红）。
 * m5 终态判定：显式 terminalStates 优先；未声明时「有入边且零出边」的状态视为终态；
 * 零入边且零出边且未显式声明的状态不是终态（孤立状态），判红。
 * @param {unknown} ir extractDomainModel 的产物（或手工构造的同形状 IR）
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
 * 门禁 m3–m9 判定（m1/m2 在形状清点时已记 problem）。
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
      // 有出边 = 非终态，有出边即满足本门禁；有入边零出边 = 隐式终态，放行；孤立状态判红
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
