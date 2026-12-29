// js-ts 语言适配层实现（规格 §4.7 附录 A）：14 成员逐一给出具体实现，经 lib/language-adapter.mjs 注册。
// typescript 从任务仓解析（任务仓 node_modules 优先），解析不到回退技能仓自身依赖；两处都不可用给可操作错误。

import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
// @ts-ignore 仓库 node-shim 未声明 node:module（禁改既有 shim）；createRequire 是任务仓 typescript 解析的唯一入口
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { collectInterpreterComments } from "../markers.mjs";
import { NOT_IMPLEMENTED_CODE, NOT_IMPLEMENTED_MESSAGE_PREFIX } from "../../runtime/js-ts.mjs";

const SOURCE_EXTENSIONS = ["ts", "mts", "js", "mjs"];
const WALK_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage"]);

/** js-ts 测试文件命名（附录 A）：`*.test.<ext>` 或 `*.spec.<ext>` */
const TEST_FILE_NAME = /\.(test|spec)\.(ts|mts|js|mjs)$/;

/**
 * typescript 包内 lib 目录（语言服务默认 lib 文件定位用）。
 * @param {any} ts
 * @returns {string}
 */
function typescriptLibDir(ts) {
  const mainEntry = /** @type {{ main?: string }} */ (ts).main ?? createRequire(import.meta.url).resolve("typescript");
  return join(dirname(dirname(mainEntry)), "lib");
}

/**
 * typescript 包 API 的最小形状（仓内唯一依赖 typescript 且无官方 d.ts 可引；AST 节点一律 any，
 * 取值前经 isXxx 类型判定收窄——节点形状随 typescript 版本浮动，只锁本适配层用到的调用入口）。
 * @typedef {object} TsApi
 * @property {string} version
 * @property {string | undefined} main 包入口（lib/typescript.js），推导包根用
 * @property {Record<string, number>} SyntaxKind
 * @property {{ Latest: number; ESNext: number }} ScriptTarget
 * @property {{ ESNext: number }} ModuleKind
 * @property {{ Node10: number }} ModuleResolutionKind
 * @property {{ Unspecified: number }} EmitHint
 * @property {{ fromString(text: string): unknown }} ScriptSnapshot
 * @property {{ fileExists(path: string): boolean; readFile(path: string): string | undefined; readDirectory(path: string): string[]; getDirectories(path: string): string[] }} sys
 * @property {(diagnostic: any, format: string) => string} flattenDiagnosticMessageText
 * @property {(node: any, visitor: (node: any) => void) => void} forEachChild
 * @property {(fileName: string, sourceText: string, languageVersion: number, setParentNodes?: boolean) => any} createSourceFile
 * @property {() => { printNode(hint: number, node: any, sourceFile: any): string }} createPrinter
 * @property {(options: { rootNames: string[]; options: any }) => { getSyntacticDiagnostics(): any[]; getSemanticDiagnostics(): any[]; getSourceFile(fileName: string): any; getCompilerOptions(): any }} createProgram
 * @property {(host: any) => { findRenameLocations(fileName: string, position: number, findInStrings: boolean, findInComments: boolean, providePrefixAndSuffixTextForRename: boolean): Array<{ fileName: string; textSpan: { start: number; length: number } }> | undefined }} createLanguageService
 * @property {(options: any) => string} getDefaultLibFileName
 * @property {(node: any) => boolean} isArrowFunction
 * @property {(node: any) => boolean} isAsExpression
 * @property {(node: any) => boolean} isBlock
 * @property {(node: any) => boolean} isCallExpression
 * @property {(node: any) => boolean} isClassDeclaration
 * @property {(node: any) => boolean} isEnumDeclaration
 * @property {(node: any) => boolean} isExportDeclaration
 * @property {(node: any) => boolean} isExpression
 * @property {(node: any) => boolean} isFunctionDeclaration
 * @property {(node: any) => boolean} isFunctionExpression
 * @property {(node: any) => boolean} isGetAccessorDeclaration
 * @property {(node: any) => boolean} isIdentifier
 * @property {(node: any) => boolean} isImportDeclaration
 * @property {(node: any) => boolean} isInterfaceDeclaration
 * @property {(node: any) => boolean} isJSDocPropertyTag
 * @property {(node: any) => boolean} isJSDocTypeLiteral
 * @property {(node: any) => boolean} isJSDocTypedefTag
 * @property {(node: any) => boolean} isMethodDeclaration
 * @property {(node: any) => boolean} isNamedExports
 * @property {(node: any) => boolean} isNamespaceImport
 * @property {(node: any) => boolean} isNumericLiteral
 * @property {(node: any) => boolean} isObjectLiteralExpression
 * @property {(node: any) => boolean} isPropertyAssignment
 * @property {(node: any) => boolean} isPropertyDeclaration
 * @property {(node: any) => boolean} isPropertySignature
 * @property {(node: any) => boolean} isSetAccessorDeclaration
 * @property {(node: any) => boolean} isStringLiteral
 * @property {(node: any) => boolean} isTypeAliasDeclaration
 * @property {(node: any) => boolean} isTypeLiteralNode
 * @property {(node: any) => boolean} isVariableDeclaration
 * @property {(node: any) => boolean} isVariableStatement
 */

/**
 * 解析任务仓可用的 typescript 包（先任务仓 node_modules，再技能仓依赖）。
 * @param {string} repoDir 任务仓根目录
 * @returns {{ ts: TsApi; source: string }}
 */
export function resolveTypescript(repoDir) {
  /** @type {string[]} */
  const attempts = [];
  const repoAnchor = existsSync(join(repoDir, "package.json")) ? join(repoDir, "package.json") : join(repoDir, "index.mjs");
  try {
    const req = createRequire(repoAnchor);
    return { ts: req("typescript"), source: "repo:" + repoDir };
  } catch (cause) {
    attempts.push("任务仓 " + repoDir + "（" + (cause instanceof Error ? cause.message : String(cause)) + "）");
  }
  try {
    const req = createRequire(import.meta.url);
    return { ts: req("typescript"), source: "skill-fallback" };
  } catch (cause) {
    attempts.push("技能仓依赖（" + (cause instanceof Error ? cause.message : String(cause)) + "）");
  }
  throw new Error("设施错误（退出码 2）：typescript 包解析不出（先后试过：" + attempts.join("；") + "）；恢复动作：在任务仓安装 typescript（npm install -D typescript）后重跑，或把任务仓纳入含 typescript 的工作区");
}

/**
 * 按目录递归收集 js-ts 源文件（跳过依赖与产物目录）。
 * @param {string} dir
 * @param {string[]} [acc]
 * @returns {string[]}
 */
export function walkSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (WALK_SKIP_DIRS.has(entry) || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkSourceFiles(full, acc);
    else if (SOURCE_EXTENSIONS.includes(extOf(entry))) acc.push(full);
  }
  return acc;
}

/**
 * @param {string} fileName
 * @returns {string}
 */
function extOf(fileName) {
  const dot = fileName.lastIndexOf(".");
  return dot === -1 ? "" : fileName.slice(dot + 1);
}

/**
 * 规范化测试标题为单选正则片段（转义正则元字符，保持字面匹配）。
 * @param {string} text
 * @returns {string}
 */
function escapeRegexLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 支持的 runner 声明（附录 A 首发两个；其它 runner 未声明 = 配置校验判红）。模块常量供对象成员与各函数共用，避免 this 依赖 */
const TEST_RUNNERS = [
  { id: "node:test", reportKind: "tap", structuredEvents: true, selectByFile: true, selectByTitle: true, selectByCandidate: true },
  { id: "vitest", reportKind: "json", structuredEvents: true, selectByFile: true, selectByTitle: true, selectByCandidate: true },
];

/** TAP 失败类别与未实现 code / 断言错误 / 超时的映射辅助（规格 0.5 A 六种结果的 TAP 通道实现） */
const TAP_TIMEOUT_HINT = /timeout/i;

export const jsTsAdapter = {
  /** 单值字符串（规格 P1-11：首发唯一适配器） */
  id: "js-ts",

  /** 骨架源文件与测试文件匹配（附录 A 后缀集合；测试文件另有 TEST_FILE_NAME 精确识别） */
  sourceGlobs: ["**/*.ts", "**/*.mts", "**/*.js", "**/*.mjs"],

  /**
   * 注释扫描器：语法形态 + 解释性注释提取（复用 lib/markers.mjs 扫描器：
   * 排除机器标记与纯类型标签，规格 3.2 三类白名单）。
   */
  commentSyntax: {
    line: "//",
    block: { open: "/*", close: "*/" },
    /**
     * @param {string} sourceText
     * @returns {Promise<string[]>}
     */
    scanExplanatory(sourceText) {
      return collectInterpreterComments(sourceText);
    },
  },

  /**
   * 标记语句识别（首条无条件 throw 的语句形态；「首条无条件」位置语义归清单扫描器）。
   */
  notImplementedPattern: {
    code: NOT_IMPLEMENTED_CODE,
    callName: "notImplemented",
    messagePrefix: NOT_IMPLEMENTED_MESSAGE_PREFIX,
    statement: /throw\s+notImplemented\(\s*(["'`])([^"'`]+)\1\s*\)/,
    /**
     * @param {string} statementText
     * @returns {boolean}
     */
    matchesStatement(statementText) {
      return /throw\s+notImplemented\(\s*(["'`])([^"'`]+)\1\s*\)/.test(statementText);
    },
  },

  /**
   * 候选后缀识别（规格 3.4.1）：候选 id 全小写（^[a-z][a-z0-9]{0,15}$）消除大小写不敏感
   * 文件系统冲突；测试文件后缀位置在 .test / .spec 段之前；基线同名后缀（id 不在登记集 C）不算候选。
   */
  candidateSuffixPattern: {
    candidateId: /^([a-z][a-z0-9]{0,15})$/,
    sourceFile: /^(.+)__([a-z][a-z0-9]{0,15})\.(ts|mts|js|mjs)$/,
    testFile: /^(.+)__([a-z][a-z0-9]{0,15})\.(test|spec)\.(ts|mts|js|mjs)$/,
    identifier: /^([A-Za-z_$][\w$]*)__([a-z][a-z0-9]{0,15})$/,
    /**
     * 解析文件名候选身份（先按测试文件匹配，保证 .test 前位置规则）。
     * @param {string} fileName 文件名或路径（路径取 basename）
     * @param {string[]} registeredIds 当前批次登记候选集 C
     * @returns {{ kind: "test" | "source" | null; base: string | null; candidateId: string | null; ext: string | null; marker: string | null; registered: boolean }}
     */
    parseFileName(fileName, registeredIds) {
      const name = basename(fileName);
      const asTest = name.match(/^(.+)__([a-z][a-z0-9]{0,15})\.(test|spec)\.(ts|mts|js|mjs)$/);
      if (asTest) {
        return { kind: "test", base: asTest[1], candidateId: asTest[2], ext: asTest[4], marker: asTest[3], registered: registeredIds.includes(asTest[2]) };
      }
      const asSource = name.match(/^(.+)__([a-z][a-z0-9]{0,15})\.(ts|mts|js|mjs)$/);
      if (asSource && !/\.(test|spec)$/.test(asSource[1])) {
        return { kind: "source", base: asSource[1], candidateId: asSource[2], ext: asSource[3], marker: null, registered: registeredIds.includes(asSource[2]) };
      }
      return { kind: null, base: null, candidateId: null, ext: extOf(name) || null, marker: null, registered: false };
    },
    /**
     * 标识符候选后缀判定（id 必须全小写且在登记集 C；`__esModule` 这类大写后缀天然不中）。
     * @param {string} name
     * @param {string[]} registeredIds
     * @returns {boolean}
     */
    matchesIdentifier(name, registeredIds) {
      const matched = name.match(/^([A-Za-z_$][\w$]*)__([a-z][a-z0-9]{0,15})$/);
      return matched !== null && registeredIds.includes(matched[2]);
    },
  },

  /** 未实现标记助手路径（技能包 runtime/js-ts.mjs，按本模块位置推导） */
  // @ts-ignore 全局 URL 不在本仓 lib 集合内（node:url 的 fileURLToPath 接受 URL 对象）
  runtimeHelperPath: fileURLToPath(new URL("../../runtime/js-ts.mjs", import.meta.url)),

  /**
   * 类型检查命令（含语义诊断：tsconfig 模式核全量诊断；裸文件模式显式 --checkJs）。
   * @param {{ repoDir: string; tsconfigPath?: string; filePaths?: string[] }} config
   * @returns {{ command: string; args: string[]; usesTsconfig: boolean; checkJs: boolean }}
   */
  typecheckCommand(config) {
    const { ts } = resolveTypescript(config.repoDir);
    const tsMainEntry = ts.main ?? createRequire(import.meta.url).resolve("typescript");
    const tsPackageRoot = dirname(dirname(tsMainEntry));
    const tscEntry = join(tsPackageRoot, "bin", "tsc");
    if (!existsSync(tscEntry)) {
      throw new Error("设施错误（退出码 2）：typescript 包内 bin/tsc 不存在（包根 " + tsPackageRoot + "）；恢复动作：核对任务仓 typescript 安装完整性（npm reinstall typescript）");
    }
    if (config.tsconfigPath) {
      return { command: "node", args: [tscEntry, "-p", config.tsconfigPath, "--noEmit"], usesTsconfig: true, checkJs: false };
    }
    if (!config.filePaths || config.filePaths.length === 0) {
      throw new Error("参数错误：typecheckCommand 缺 tsconfigPath 时必须给 filePaths（裸文件模式无输入文件无法检查），收到空列表；恢复动作：传 tsconfigPath（推荐）或至少一个源文件相对路径");
    }
    return { command: "node", args: [tscEntry, "--noEmit", "--allowJs", "--checkJs", "--target", "esnext", "--module", "esnext", "--moduleResolution", "node10", ...config.filePaths], usesTsconfig: false, checkJs: true };
  },

  /**
   * 支持的 runner 声明（附录 A 首发两个；其它 runner 未声明 = 配置校验判红）。
   */
  testRunners: TEST_RUNNERS,

  /**
   * 生成单选命令（标题与候选二选一；候选按 `[@c:<id>]` 机器片段过滤，规格 3.4.1）。
   * @param {{ runner: string; file: string; testTitle?: string; candidateId?: string }} options
   * @returns {{ command: string; args: string[] }}
   */
  testSelectCommand(options) {
    const runner = TEST_RUNNERS.find((entry) => entry.id === options.runner);
    if (!runner) {
      throw new Error("参数错误：runner=" + JSON.stringify(options.runner) + " 未在 js-ts 适配层 testRunners 声明（已声明：" + TEST_RUNNERS.map((entry) => entry.id).join(" / ") + "）；恢复动作：testRunner 配置取已声明值域，或适配层扩充声明");
    }
    const patternSource = options.testTitle ? escapeRegexLiteral(options.testTitle) : options.candidateId ? escapeRegexLiteral("[@c:" + options.candidateId + "]") : null;
    if (options.runner === "node:test") {
      const args = ["node", "--test", "--test-reporter", "tap"];
      if (patternSource) args.push("--test-name-pattern", patternSource);
      args.push(options.file);
      return { command: "node", args };
    }
    const args = ["npx", "vitest", "run", "--reporter", "json", options.file];
    if (patternSource) args.push("--testNamePattern", patternSource);
    return { command: "npx", args };
  },

  /**
   * 解析 runner 结构化输出为测试执行记录项（规格 0.5 A：失败类别与 nodeId 读错误对象属性的
   * 结构化呈现——TAP YAML 块的 code / name 字段由 node:test 序列化错误对象属性而得，不解析自由文案；
   * nodeId 经 runtime 助手的受控 message 前缀恢复）。
   * @param {{ runner: string; stdout: string; stderr: string; exitCode: number | null }} raw
   * @returns {{ tests: Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>; collected: number; failed: number; skipped: number; reportKind: string }}
   */
  parseTestReport(raw) {
    const runner = TEST_RUNNERS.find((entry) => entry.id === raw.runner);
    if (!runner) {
      throw new Error("参数错误：runner=" + JSON.stringify(raw.runner) + " 未在 js-ts 适配层 testRunners 声明（已声明：" + TEST_RUNNERS.map((entry) => entry.id).join(" / ") + "）；恢复动作：testRunner 配置取已声明值域，或适配层扩充声明");
    }
    return runner.reportKind === "tap" ? parseTapReport(raw.stdout) : parseVitestJsonReport(raw.stdout);
  },

  /** 符号重命名与 import 引用更新（供清理脚本用；规格 3.4.4 步骤 4） */
  renameSymbol,

  /** 引用图（接缝证明 I5.4 / I5.10 消费） */
  referenceGraph,

  /** 静态提取领域模型表示（规格 3.3.1；九项模型门禁归 W10） */
  extractDomainModel,

  /** 结构表示与哈希（规格 3.5 可用基线；0.5 B 全量规范化与版本兼容重放归 W5） */
  buildStructureRep,
};

/**
 * 解析 node:test TAP 输出（ok / not ok 行 + YAML 详情块 + 末尾统计注释）。
 * @param {string} stdout
 * @returns {{ tests: Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>; collected: number; failed: number; skipped: number; reportKind: string }}
 */
function parseTapReport(stdout) {
  const lines = stdout.split(/\r?\n/);
  /** @type {Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>} */
  const tests = [];
  let collected = 0;
  let reportedFailed = 0;
  let reportedSkipped = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const passMatch = line.match(/^ok\s+\d+\s+-\s+(.*)$/);
    const failMatch = line.match(/^not ok\s+\d+\s+-\s+(.*)$/);
    const statMatch = line.match(/^#\s+(tests|fail|skipped)\s+(\d+)\s*$/);
    if (passMatch !== null) {
      let title = passMatch[1];
      const skipSuffix = title.match(/^(.*?)\s+#\s*SKIP\s*$/);
      const skipped = skipSuffix !== null;
      if (skipSuffix !== null) title = skipSuffix[1];
      tests.push({ title, pass: true, skipped, failureCategory: null, nodeId: null, summary: "" });
      index++;
      continue;
    }
    if (failMatch !== null) {
      const detail = collectTapYamlDetail(lines, index + 1);
      tests.push(tapFailureRecord(failMatch[1], detail));
      index = detail.nextLineIndex;
      continue;
    }
    if (statMatch !== null) {
      if (statMatch[1] === "tests") collected = Number(statMatch[2]);
      if (statMatch[1] === "fail") reportedFailed = Number(statMatch[2]);
      if (statMatch[1] === "skipped") reportedSkipped = Number(statMatch[2]);
    }
    index++;
  }
  const failed = tests.filter((test) => !test.pass).length;
  const skipped = tests.filter((test) => test.skipped).length;
  return { tests, collected, failed: failed > 0 ? failed : reportedFailed, skipped: skipped > 0 ? skipped : reportedSkipped, reportKind: "tap" };
}

/**
 * @typedef {{ code: string | null; name: string | null; errorText: string; failureType: string | null; nextLineIndex: number }} TapYamlDetail
 */

/**
 * 收集 not ok 行之后的 TAP YAML 块（`  ---` 到 `  ...`），提取结构化字段（code / name /
 * failureType 由 node:test 从错误对象属性序列化而得；error 为受控文案块）。
 * @param {string[]} lines
 * @param {number} from
 * @returns {TapYamlDetail}
 */
function collectTapYamlDetail(lines, from) {
  /** @type {TapYamlDetail} */
  const detail = { code: null, name: null, errorText: "", failureType: null, nextLineIndex: from };
  let inYaml = false;
  let inErrorBlock = false;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*---\s*$/.test(line)) { inYaml = true; continue; }
    if (/^\s*\.\.\.\s*$/.test(line)) { detail.nextLineIndex = i + 1; break; }
    if (!inYaml) continue;
    if (inErrorBlock) {
      if (/^\s{4,}\S/.test(line)) { detail.errorText += (detail.errorText ? "\n" : "") + line.trim(); continue; }
      inErrorBlock = false;
    }
    const codeMatch = line.match(/^\s+code:\s*'([^']*)'/);
    const nameMatch = line.match(/^\s+name:\s*'([^']*)'/);
    const typeMatch = line.match(/^\s+failureType:\s*'([^']*)'/);
    const errorInline = line.match(/^\s+error:\s*'([^']*)'\s*$/);
    const errorBlock = line.match(/^\s+error:\s*\|-/);
    if (codeMatch !== null) detail.code = codeMatch[1];
    else if (nameMatch !== null) detail.name = nameMatch[1];
    else if (typeMatch !== null) detail.failureType = typeMatch[1];
    else if (errorInline !== null) detail.errorText = errorInline[1];
    else if (errorBlock !== null) { inErrorBlock = true; detail.errorText = ""; }
    detail.nextLineIndex = i + 1;
  }
  return detail;
}

/**
 * 由 TAP YAML 详情与标题构造失败记录（类别映射：未实现 code → notImplemented；
 * ERR_ASSERTION → 断言失败；failureType 含超时 → 超时；其余 → 执行错误）。
 * @param {string} title
 * @param {TapYamlDetail} detail
 * @returns {{ title: string; pass: boolean; skipped: boolean; failureCategory: string; nodeId: string | null; summary: string }}
 */
function tapFailureRecord(title, detail) {
  const code = detail.code;
  const failureCategory = code === NOT_IMPLEMENTED_CODE ? "notImplemented"
    : code === "ERR_ASSERTION" ? "assertionFailure"
    : detail.failureType !== null && TAP_TIMEOUT_HINT.test(detail.failureType) ? "timeout"
    : "executionError";
  const nodeId = detail.errorText.startsWith(NOT_IMPLEMENTED_MESSAGE_PREFIX)
    ? detail.errorText.slice(NOT_IMPLEMENTED_MESSAGE_PREFIX.length).trim()
    : null;
  return { title, pass: false, skipped: false, failureCategory, nodeId, summary: detail.errorText };
}

/**
 * 解析 vitest `--reporter=json` 输出（jest 兼容形态：testResults[].assertionResults[]）。
 * 标注：本通道按公开 JSON 契约实现，未经 vitest 真机回归；node:test 通道（tap）为首发主通道。
 * @param {string} stdout
 * @returns {{ tests: Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>; collected: number; failed: number; skipped: number; reportKind: string }}
 */
function parseVitestJsonReport(stdout) {
  const start = stdout.indexOf("{");
  if (start === -1) {
    throw new Error("设施错误（退出码 2）：vitest json 报告解析不出（stdout 无 JSON 对象开头）；恢复动作：核对命令带 --reporter json，或改用 node:test（tap）通道");
  }
  const parsed = /** @type {any} */ (JSON.parse(stdout.slice(start)));
  /** @type {Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>} */
  const tests = [];
  for (const fileResult of Array.isArray(parsed.testResults) ? parsed.testResults : []) {
    for (const assertion of Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : []) {
      const failureText = Array.isArray(assertion.failureMessages) ? assertion.failureMessages.join("\n") : "";
      const pass = assertion.status === "passed";
      const skipped = assertion.status === "pending" || assertion.status === "skipped" || assertion.status === "todo";
      const nodeId = failureText.includes(NOT_IMPLEMENTED_MESSAGE_PREFIX)
        ? (failureText.split(NOT_IMPLEMENTED_MESSAGE_PREFIX)[1] || "").trim().split(/\s/)[0]
        : null;
      const failureCategory = !pass && !skipped ? (failureText.includes(NOT_IMPLEMENTED_CODE) || nodeId !== null ? "notImplemented"
        : failureText.includes("AssertionError") ? "assertionFailure"
        : TAP_TIMEOUT_HINT.test(failureText) ? "timeout"
        : "executionError") : null;
      tests.push({ title: String(assertion.fullName ?? assertion.title ?? ""), pass, skipped, failureCategory, nodeId, summary: failureText });
    }
  }
  return { tests, collected: tests.length, failed: tests.filter((test) => !test.pass).length, skipped: tests.filter((test) => test.skipped).length, reportKind: "json" };
}

/**
 * 符号重命名：typescript 语言服务 findRenameLocations 定位全部引用（含跨文件 import
 * 子句标识符），按位置倒序做文本替换后写回；文件路径改名与说明符批量重写归清理工作包。
 * @param {{ repoDir: string; filePath: string; symbolName: string; newName: string }} options
 * @returns {Promise<{ changedFiles: string[]; replacements: number }>}
 */
async function renameSymbol(options) {
  const { ts } = resolveTypescript(options.repoDir);
  const root = resolve(options.repoDir);
  const targetFile = resolve(root, options.filePath);
  if (!existsSync(targetFile)) {
    throw new Error("参数错误：renameSymbol 目标文件不存在：" + options.filePath + "；恢复动作：核对 filePath 相对任务仓根的路径");
  }
  const rootNames = [...new Set([...walkSourceFiles(root).map((file) => resolve(file)), targetFile])];
  const program = ts.createProgram({
    rootNames,
    options: { allowJs: true, checkJs: true, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  const languageService = ts.createLanguageService({
    getScriptFileNames: () => rootNames,
    getScriptVersion: () => "w2",
    getScriptSnapshot(/** @type {string} */ fileName) {
      const full = isAbsolute(fileName) || existsSync(fileName) ? fileName : join(typescriptLibDir(ts), basename(fileName));
      return ts.ScriptSnapshot.fromString(readFileSync(full, "utf8"));
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => program.getCompilerOptions(),
    getDefaultLibFileName: () => join(typescriptLibDir(ts), "lib.esnext.d.ts"),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    getDirectories: ts.sys.getDirectories,
  });
  const sourceFile = program.getSourceFile(targetFile);
  if (!sourceFile) {
    throw new Error("设施错误（退出码 2）：renameSymbol 目标文件未进编译程序：" + options.filePath + "；恢复动作：核对文件扩展名在 js-ts 后缀集合内（ts / mts / js / mjs）");
  }
  const position = findDeclarationIdentifierPosition(ts, sourceFile, options.symbolName);
  if (position === null) {
    throw new Error("参数错误：renameSymbol 在 " + options.filePath + " 找不到符号 " + options.symbolName + " 的声明名；恢复动作：核对符号名（含候选后缀形态）后重试，重命名入口必须传声明所在文件");
  }
  const renameSpans = languageService.findRenameLocations(targetFile, position, false, false, false) || [];
  if (renameSpans.length === 0) {
    throw new Error("设施错误（退出码 2）：renameSymbol 未定位到任何引用（文件 " + options.filePath + "，符号 " + options.symbolName + "）；恢复动作：核对符号在源码中确有引用，或语言服务是否解析到该文件（allowJs 必须开启）");
  }
  const ordered = [...renameSpans].sort((first, second) => second.textSpan.start - first.textSpan.start);
  const changed = new Map();
  for (const span of ordered) {
    const text = changed.get(span.fileName) ?? readFileSync(span.fileName, "utf8");
    changed.set(span.fileName, text.slice(0, span.textSpan.start) + options.newName + text.slice(span.textSpan.start + span.textSpan.length));
  }
  for (const [fileName, text] of changed) writeFileSync(fileName, text);
  return { changedFiles: [...changed.keys()].sort(), replacements: renameSpans.length };
}

/**
 * 在源文件 AST 内找「声明名」标识符的位置（函数 / 类 / 变量 / 方法 / 访问器 / 接口 / 类型别名）。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {string} symbolName
 * @returns {number | null}
 */
function findDeclarationIdentifierPosition(ts, sourceFile, symbolName) {
  /** @type {number | null} */
  let found = null;
  const visit = (/** @type {any} */ node) => {
    if (found !== null) return;
    const name = node.name;
    if (name !== undefined && ts.isIdentifier(name) && name.text === symbolName && isDeclarationNode(ts, node)) {
      found = name.getStart(sourceFile);
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

/**
 * @param {any} ts
 * @param {any} node
 * @returns {boolean}
 */
function isDeclarationNode(ts, node) {
  return ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isVariableDeclaration(node)
    || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
    || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isPropertyDeclaration(node)
    || ts.isFunctionExpression(node);
}

/**
 * 引用图：仓内源文件两两之间的模块引用边（静态 import / export from / require / 字面量动态 import）。
 * 裸包名不建仓内边；相对说明符不带扩展名时按后缀集合探测，探不到记 to = null（未解析，交检查者核对）。
 * 类型检查器符号级闭包（重导出与别名还原）归测试判定工作包深化。
 * @param {string} repoDir
 * @returns {Promise<{ root: string; files: string[]; edges: Array<{ from: string; to: string | null; specifiers: string[]; kind: string }> }>}
 */
async function referenceGraph(repoDir) {
  const { ts } = resolveTypescript(repoDir);
  const root = resolve(repoDir);
  const files = walkSourceFiles(root);
  /** @type {Array<{ from: string; to: string | null; specifiers: string[]; kind: string }>} */
  const edges = [];
  for (const file of files) {
    const sourceFile = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const ref of collectModuleReferences(ts, sourceFile)) {
      edges.push({ from: relative(root, file), to: resolveModuleSpecifier(root, dirname(file), ref.specifier), specifiers: ref.names, kind: ref.kind });
    }
  }
  return { root, files: files.map((file) => relative(root, file)).sort(), edges };
}

/**
 * 收集单文件的模块说明符引用（含 require 与字面量 import() 调用形态）。
 * @param {any} ts
 * @param {any} sourceFile
 * @returns {Array<{ specifier: string; names: string[]; kind: string }>}
 */
function collectModuleReferences(ts, sourceFile) {
  /** @type {Array<{ specifier: string; names: string[]; kind: string }>} */
  const refs = [];
  const visit = (/** @type {any} */ node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      refs.push({ specifier: node.moduleSpecifier.text, names: importClauseNames(ts, node.importClause), kind: "static-import" });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const names = node.exportClause === undefined ? [] : ts.isNamedExports(node.exportClause) ? node.exportClause.elements.map((/** @type {any} */ element) => (element.propertyName ?? element.name).text) : [];
      refs.push({ specifier: node.moduleSpecifier.text, names, kind: "static-export" });
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        refs.push({ specifier: node.arguments[0].text, names: [], kind: "require" });
      } else if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        refs.push({ specifier: node.arguments[0].text, names: [], kind: "dynamic-import" });
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return refs;
}

/**
 * @param {any} ts
 * @param {any} importClause
 * @returns {string[]}
 */
function importClauseNames(ts, importClause) {
  if (importClause === undefined) return [];
  /** @type {string[]} */
  const names = [];
  if (importClause.name !== undefined) names.push("default:" + importClause.name.text);
  const bindings = importClause.namedBindings;
  if (bindings !== undefined) {
    if (ts.isNamespaceImport(bindings)) names.push("*:" + bindings.name.text);
    else for (const element of /** @type {any[]} */ (bindings.elements)) names.push((element.propertyName ?? element.name).text);
  }
  return names;
}

/**
 * 相对说明符 → 仓内规范相对路径；带扩展名直取，不带按后缀集合探测；裸包名与探不到返回 null。
 * @param {string} repoRoot
 * @param {string} fromDir
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveModuleSpecifier(repoRoot, fromDir, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(fromDir, specifier);
  if (existsSync(base) && statSync(base).isFile() && SOURCE_EXTENSIONS.includes(extOf(base))) return relative(repoRoot, base);
  for (const ext of SOURCE_EXTENSIONS) {
    if (existsSync(base + "." + ext)) return relative(repoRoot, base + "." + ext);
  }
  return null;
}

/**
 * 领域模型静态提取（规格 3.3.1）：不执行模块代码——`defineStateMachine` 只识别语法调用形态，
 * 参数必须对象字面量，同文件常量内联一层（顶层 const 初始化为字面量）；提取失败进 diagnostics
 * （报文件、符号、原因），不推测、不判死。九项模型门禁归领域图工作包消费本结果。
 * @param {string} repoDir
 * @param {string[] | null} suffixFilter 候选 id 集（null = 不过滤；无后缀文件恒纳入）
 * @returns {Promise<{ contexts: unknown[]; entities: unknown[]; stateMachines: unknown[]; relations: unknown[]; diagnostics: string[] }>}
 */
async function extractDomainModel(repoDir, suffixFilter) {
  const { ts } = resolveTypescript(repoDir);
  const root = resolve(repoDir);
  const filterIds = Array.isArray(suffixFilter) ? suffixFilter : null;
  const files = walkSourceFiles(root).filter((file) => {
    if (filterIds === null) return true;
    const parsed = jsTsAdapter.candidateSuffixPattern.parseFileName(file, filterIds);
    return parsed.kind === null || parsed.registered;
  });
  /** @type {any[]} */
  const contexts = [];
  /** @type {any[]} */
  const stateMachines = [];
  /** @type {unknown[]} */
  const entities = [];
  /** @type {unknown[]} */
  const relations = [];
  /** @type {string[]} */
  const diagnostics = [];
  const typeInfoByName = new Map();
  const sourceModuleByName = new Map();
  for (const file of files) {
    const rel = relative(root, file);
    const sourceFile = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const constMap = topLevelConstMap(ts, sourceFile);
    const report = (/** @type {string} */ message) => diagnostics.push(rel + "：" + message);
    for (const machine of extractStateMachines(ts, sourceFile, constMap, report, rel)) stateMachines.push(machine);
    for (const context of extractContexts(ts, sourceFile, constMap, report, rel)) contexts.push(context);
    for (const info of extractTypeInfos(ts, sourceFile)) {
      if (!typeInfoByName.has(info.name)) {
        typeInfoByName.set(info.name, info);
        sourceModuleByName.set(info.name, rel);
      }
    }
  }
  const entityNames = new Set();
  for (const machine of stateMachines) if (machine.ownerEntity) entityNames.add(String(machine.ownerEntity));
  for (const context of contexts) for (const member of context.memberEntities ?? []) entityNames.add(String(member));
  for (const name of entityNames) {
    const info = typeInfoByName.get(name);
    if (!info) {
      diagnostics.push("实体声明未找到：" + name + "（ownerEntity / memberEntities 引用了它，但源文件集中没有同名 interface / type / class / typedef）；恢复动作：补实体声明，或修正 ownerEntity / memberEntities 拼写");
      continue;
    }
    entities.push({ name, fields: info.fields, sourceModule: sourceModuleByName.get(name) });
    for (const field of info.fields) {
      for (const other of entityNames) {
        if (other !== name && new RegExp("\\b" + other + "\\b").test(field.type)) relations.push({ from: name, to: other, viaField: field.name, kind: "ref" });
      }
    }
  }
  return { contexts, entities, stateMachines, relations, diagnostics };
}

/**
 * 提取 defineStateMachine 调用字面量（语法形态识别，不执行模块）。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {Map<string, any>} constMap
 * @param {(message: string) => void} report
 * @param {string} rel
 * @returns {unknown[]}
 */
function extractStateMachines(ts, sourceFile, constMap, report, rel) {
  /** @type {unknown[]} */
  const found = [];
  const visit = (/** @type {any} */ node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defineStateMachine") {
      const argument = node.arguments[0];
      if (argument === undefined || !ts.isObjectLiteralExpression(argument)) {
        report("defineStateMachine 参数须为对象字面量（静态提取不执行模块），实参不是对象字面量；恢复动作：调用处直接写对象字面量，状态数组用同文件常量");
      } else {
        const value = literalToPlainValue(ts, argument, sourceFile, constMap, report, rel);
        const required = ["id", "ownerEntity", "stateField", "states", "initialState"];
        const missing = typeof value === "object" && value !== null ? required.filter((key) => !(key in value)) : required;
        if (missing.length > 0) report("defineStateMachine 缺必填字段：" + missing.join(" / "));
        found.push(value);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

/**
 * 提取 CONTEXTS 上下文常量（模型分类的源码事实，规格 3.3.1）。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {Map<string, any>} constMap
 * @param {(message: string) => void} report
 * @param {string} rel
 * @returns {unknown[]}
 */
function extractContexts(ts, sourceFile, constMap, report, rel) {
  /** @type {unknown[]} */
  const found = [];
  const visit = (/** @type {any} */ node) => {
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (declaration.name.getText(sourceFile) === "CONTEXTS" && declaration.initializer !== undefined) {
          const value = literalToPlainValue(ts, declaration.initializer, sourceFile, constMap, report, rel);
          if (Array.isArray(value)) found.push(...value.filter((entry) => entry !== null && typeof entry === "object"));
          else report("CONTEXTS 常量须为数组字面量（元素含 name / kind / memberEntities）；恢复动作：改写成数组字面量");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

/**
 * 顶层常量初始化表（内联求值用：只收字面量初始化的声明）。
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
 * 字面量静态求值（字符串 / 数值 / 布尔 / null / 数组 / 对象 / 同文件常量标识符一层内联，防环）。
 * 求不到走 report（可操作错误），不抛异常、不执行模块。
 * @param {any} ts
 * @param {any} node
 * @param {any} sourceFile
 * @param {Map<string, any>} constMap
 * @param {(message: string) => void} report
 * @param {string} rel
 * @param {Set<string>} [seen]
 * @returns {unknown}
 */
function literalToPlainValue(ts, node, sourceFile, constMap, report, rel, seen = new Set()) {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((/** @type {any} */ element) => literalToPlainValue(ts, element, sourceFile, constMap, report, rel, seen));
  if (ts.isObjectLiteralExpression(node)) {
    /** @type {Record<string, unknown>} */
    const object = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = property.name.getText(sourceFile).replace(/^['"]|['"]$/g, "");
      object[key] = literalToPlainValue(ts, property.initializer, sourceFile, constMap, report, rel, seen);
    }
    return object;
  }
  if (ts.isAsExpression(node)) return literalToPlainValue(ts, node.expression, sourceFile, constMap, report, rel, seen);
  if (ts.isCallExpression(node)) {
    const calleeName = ts.isIdentifier(node.expression) ? node.expression.text : node.expression.getText(sourceFile);
    report("函数调用静态求值不到（只支持同文件常量内联，不执行模块）：" + calleeName + "()；恢复动作：把该值写成同文件字面量，或直接内联进调用参数");
    return undefined;
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) {
      report("常量内联出现循环引用：" + node.text);
      return undefined;
    }
    const initializer = constMap.get(node.text);
    if (initializer === undefined) {
      report("标识符静态求值不到（只支持同文件常量内联，不执行模块）：" + node.text + "；恢复动作：把该值写成同文件字面量，或直接内联进调用参数");
      return undefined;
    }
    seen.add(node.text);
    return literalToPlainValue(ts, initializer, sourceFile, constMap, report, rel, seen);
  }
  report("不支持静态求值的语法形态；恢复动作：改用字面量或同文件常量");
  return undefined;
}

/**
 * 类型读取器（typeReader）：interface / type alias / class / JSDoc typedef 的名字与字段平铺一层。
 * 供 extractDomainModel 与结构工作包复用。
 * @param {any} ts
 * @param {any} sourceFile
 * @returns {Array<{ name: string; kind: string; fields: Array<{ name: string; type: string; optional: boolean }> }>}
 */
function extractTypeInfos(ts, sourceFile) {
  const printer = ts.createPrinter();
  const typeText = (/** @type {any} */ typeNode) => (typeNode === undefined ? "unknown" : printer.printNode(ts.EmitHint.Unspecified, typeNode, sourceFile).replace(/\s+/g, " ").trim());
  const fieldsOfMembers = (/** @type {any[]} */ members) => members
    .filter((/** @type {any} */ member) => ts.isPropertySignature(member) || ts.isPropertyDeclaration(member) || ts.isJSDocPropertyTag(member))
    .map((/** @type {any} */ member) => ({
      name: member.name === undefined ? "" : String(member.name.text ?? member.name.getSourceFile()),
      type: typeText(member.type ?? (member.typeExpression !== undefined && member.typeExpression !== null ? member.typeExpression.type : undefined)),
      optional: Boolean(member.questionToken),
    }));
  /** @type {Array<{ name: string; kind: string; fields: Array<{ name: string; type: string; optional: boolean }> }>} */
  const infos = [];
  const visit = (/** @type {any} */ node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
      infos.push({ name: node.name === undefined ? "" : node.name.text, kind: ts.isInterfaceDeclaration(node) ? "interface" : "class", fields: fieldsOfMembers(node.members) });
    } else if (ts.isTypeAliasDeclaration(node)) {
      infos.push({ name: node.name.text, kind: "type", fields: ts.isTypeLiteralNode(node.type) ? fieldsOfMembers(node.type.members) : [] });
    } else if (ts.isVariableStatement(node)) {
      for (const jsdoc of node.jsDoc ?? []) {
        for (const tag of jsdoc.tags ?? []) {
          if (ts.isJSDocTypedefTag(tag) && tag.name !== undefined && tag.typeExpression !== undefined && ts.isJSDocTypeLiteral(tag.typeExpression.type)) {
            infos.push({ name: tag.name.text, kind: "typedef", fields: fieldsOfMembers(tag.typeExpression.type.properties) });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return infos;
}

/**
 * 结构表示与哈希（规格 3.5 可用基线）：createProgram 核语法与语义诊断（语义错误进
 * diagnostics 交调用方判红）；函数体去体替换占位、类型与表字面量保留、测试文件整文件保留。
 * 0.5 B 的全量分类型规范化（流程调用序列、测试断言规格面）、tsconfig 哈希与版本兼容重放归结构工作包细化。
 * @param {string} repoDir
 * @param {string[]} fileSet 文件相对任务仓根路径集合
 * @returns {Promise<{ algorithmVersion: number; typescriptVersion: string; entries: Array<{ filePath: string; nodePath: string; kind: string; hash: string }>; diagnostics: Array<{ filePath: string; message: string }>; rootHash: string }>}
 */
async function buildStructureRep(repoDir, fileSet) {
  const { ts } = resolveTypescript(repoDir);
  const root = resolve(repoDir);
  const absoluteFiles = fileSet.map((file) => resolve(root, file));
  const missing = absoluteFiles.filter((file) => !existsSync(file));
  if (missing.length > 0) {
    throw new Error("参数错误：buildStructureRep 的 fileSet 含不存在的文件：" + missing.join(" / ") + "；恢复动作：fileSet 传骨架源文件相对任务仓根的路径");
  }
  const program = ts.createProgram({
    rootNames: absoluteFiles,
    options: { allowJs: true, checkJs: true, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Node10 },
  });
  const diagnostics = [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()].map((diagnostic) => ({
    filePath: relative(root, diagnostic.file === undefined ? "(program)" : diagnostic.file.fileName),
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
  const printer = ts.createPrinter();
  const entries = [];
  for (const file of absoluteFiles) {
    const sourceFile = program.getSourceFile(file);
    if (sourceFile !== undefined) entries.push(...structureEntriesForFile(ts, printer, sourceFile, root));
  }
  entries.sort((first, second) => (first.filePath + "\u0000" + first.nodePath).localeCompare(second.filePath + "\u0000" + second.nodePath));
  const rootHash = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  return { algorithmVersion: 1, typescriptVersion: ts.version, entries, diagnostics, rootHash };
}

/**
 * 单文件结构条目：按顶层声明分类（type / function / literal / import / test），函数体去体。
 * @param {any} ts
 * @param {any} printer
 * @param {any} sourceFile
 * @param {string} root
 * @returns {Array<{ filePath: string; nodePath: string; kind: string; hash: string }>}
 */
function structureEntriesForFile(ts, printer, sourceFile, root) {
  const rel = relative(root, sourceFile.fileName);
  const isTestFile = TEST_FILE_NAME.test(basename(sourceFile.fileName));
  const constMap = topLevelConstMap(ts, sourceFile);
  /** @type {Array<{ filePath: string; nodePath: string; kind: string; hash: string }>} */
  const entries = [];
  sourceFile.statements.forEach((/** @type {any} */ statement, /** @type {number} */ statementIndex) => {
    const kind = structureEntryKind(ts, statement, isTestFile);
    const nodePath = declarationNodePath(ts, statement, statementIndex);
    const strippedSource = ts.createSourceFile(sourceFile.fileName, stripBodiesText(ts, sourceFile, statement), ts.ScriptTarget.Latest, true);
    const strippedStatement = strippedSource.statements[statementIndex];
    const text = kind === "test" ? statement.getText(sourceFile) : printer.printNode(ts.EmitHint.Unspecified, strippedStatement, strippedSource);
    let canonical = text.replace(/\s+/g, "");
    if (kind === "literal") {
      const value = literalToPlainValue(ts, statement.declarationList.declarations[0].initializer, sourceFile, constMap, () => {}, rel);
      if (value !== undefined) canonical = JSON.stringify(canonicalJson(value));
    }
    entries.push({ filePath: rel, nodePath, kind, hash: createHash("sha256").update(canonical).digest("hex") });
  });
  return entries;
}

/**
 * 结构条目类别：测试文件整文件 test；类型声明 type；函数（含箭头属性）function；
 * 顶层字面量常量 literal（表常量与枚举数组）；模块引用 import；其余 value。
 * @param {any} ts
 * @param {any} statement
 * @param {boolean} isTestFile
 * @returns {string}
 */
function structureEntryKind(ts, statement, isTestFile) {
  if (isTestFile) return "test";
  if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) return "import";
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) return "type";
  if (ts.isFunctionDeclaration(statement)) return "function";
  if (ts.isVariableStatement(statement)) {
    const initializer = statement.declarationList.declarations[0]?.initializer;
    if (initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) return "function";
    if (initializer !== undefined && (ts.isObjectLiteralExpression(initializer) || ts.isArrayLiteralExpression(initializer))) return "literal";
  }
  return "value";
}

/**
 * 声明的 nodePath：声明限定名（无名时取类别 + 序号），不用行号（行号位移不影响结构哈希）。
 * @param {any} ts
 * @param {any} statement
 * @param {number} statementIndex
 * @returns {string}
 */
function declarationNodePath(ts, statement, statementIndex) {
  const named = ts.isVariableStatement(statement) ? statement.declarationList.declarations.map((/** @type {any} */ declaration) => declaration.name.getText()).join(",") : statement.name?.getText?.();
  return (named !== undefined && named !== "" ? named : statement.kind + "#" + String(statementIndex)).replace(/\s+/g, " ");
}

/**
 * 原文副本上把声明内全部函数体区间替换为固定占位（去体打印的输入；体内容不进结构哈希）。
 * @param {any} ts
 * @param {any} sourceFile
 * @param {any} statement
 * @returns {string}
 */
function stripBodiesText(ts, sourceFile, statement) {
  const sourceText = sourceFile.getFullText();
  /** @type {any[]} */
  const spans = [];
  const visit = (/** @type {any} */ node) => {
    if (node.body !== undefined && (ts.isBlock(node.body) || ts.isExpression(node.body))) spans.push(node.body);
    ts.forEachChild(node, visit);
  };
  visit(statement);
  let out = sourceText;
  for (const body of spans.sort((first, second) => second.getStart(sourceFile) - first.getStart(sourceFile))) {
    out = out.slice(0, body.getStart(sourceFile)) + "<body>" + out.slice(body.getEnd());
  }
  return out;
}

/**
 * 规范 JSON（对象键排序、数组保序——顺序对 states 与转移表有意义）。
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return value.map((entry) => canonicalJson(entry));
  if (value !== null && typeof value === "object") {
    const source = /** @type {Record<string, unknown>} */ (value);
    /** @type {Record<string, unknown>} */
    const object = {};
    for (const key of Object.keys(source).sort()) object[key] = canonicalJson(source[key]);
    return object;
  }
  return value;
}
