// 语言适配层注册表与接口契约（规格 §4.7：14 成员定数，工作包 W2）。
// 通用协议不绑定具体语言：语言事实只允许出现在适配层契约与各语言实现里。
// cli / init / schema 接线归集成工作包；本模块只提供库件与注册时校验。
// typescript 包前提核（0.16 配置门禁）：经已注册适配层的 typecheckCommand 构建实测（适配层内
// resolveTypescript + bin/tsc 在场核），requireRepoLocalTypescript 另核解析来源不得回退。

import { resolveTypescript } from "./languages/js-ts.mjs";

/**
 * 适配层 14 成员名单（与规格 §4.7 表逐行对齐，新增成员须先改规格）。
 * @type {readonly string[]}
 */
export const LANGUAGE_ADAPTER_MEMBERS = Object.freeze([
  "id",
  "sourceGlobs",
  "commentSyntax",
  "notImplementedPattern",
  "candidateSuffixPattern",
  "renameSymbol",
  "runtimeHelperPath",
  "typecheckCommand",
  "testRunners",
  "testSelectCommand",
  "parseTestReport",
  "referenceGraph",
  "extractDomainModel",
  "buildStructureRep",
]);

/**
 * @typedef {object} LanguageAdapter
 * @property {string} id 单值字符串（首发 "js-ts"）
 * @property {string[]} sourceGlobs 骨架源文件与测试文件匹配
 * @property {{ line: string; block: { open: string; close: string }; scanExplanatory(sourceText: string): Promise<string[]> }} commentSyntax 注释扫描器
 * @property {{ code: string; callName: string; statement: RegExp; matchesStatement(text: string): boolean }} notImplementedPattern 标记语句识别
 * @property {object} candidateSuffixPattern 候选后缀识别（文件 / 测试文件 / 标识符，按规格 3.4.1）
 * @property {(options: { repoDir: string; filePath: string; symbolName: string; newName: string }) => Promise<{ changedFiles: string[]; replacements: number }>} renameSymbol 符号重命名（含 import 引用更新）
 * @property {string} runtimeHelperPath 未实现标记助手路径（技能包 runtime/<id> 文件）
 * @property {(config: { repoDir: string; tsconfigPath?: string; filePaths?: string[] }) => { command: string; args: string[]; usesTsconfig: boolean; checkJs: boolean }} typecheckCommand 类型检查命令（含语义诊断与 checkJs 选项）
 * @property {Array<{ id: string; reportKind: string; structuredEvents: boolean; selectByFile: boolean; selectByTitle: boolean; selectByCandidate: boolean }>} testRunners 支持的 runner 声明及能力
 * @property {(options: { runner: string; file: string; testTitle?: string; candidateId?: string }) => { command: string; args: string[] }} testSelectCommand 生成单选命令
 * @property {(raw: { runner: string; stdout: string; stderr: string; exitCode: number | null }) => { tests: Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>; collected: number; failed: number; skipped: number; reportKind: string }} parseTestReport 解析 runner 结构化输出为测试执行记录项（未失败项 failureCategory 为 null）
 * @property {(repoDir: string) => Promise<{ root: string; files: string[]; edges: Array<{ from: string; to: string | null; specifiers: string[]; kind: string }> }>} referenceGraph 引用图（接缝证明 I5.4 / I5.10）
 * @property {(repoDir: string, suffixFilter: string[] | null) => Promise<{ contexts: unknown[]; entities: unknown[]; stateMachines: unknown[]; relations: unknown[]; diagnostics: string[] }>} extractDomainModel 静态提取领域模型表示（规格 3.3.1）
 * @property {(repoDir: string, fileSet: string[]) => Promise<{ algorithmVersion: number; typescriptVersion: string; entries: Array<{ filePath: string; nodePath: string; kind: string; hash: string }>; diagnostics: Array<{ filePath: string; message: string }>; rootHash: string }>} buildStructureRep 构建结构表示与哈希（规格 3.5）
 */

/** @type {Map<string, LanguageAdapter>} */
const adapters = new Map();

/**
 * 校验适配器形状：14 成员齐全、函数成员可调用（注册时契约核）。
 * @param {LanguageAdapter} adapter
 * @returns {void} 不合格抛参数错误（列缺失项）
 */
export function validateAdapterShape(adapter) {
  const missing = LANGUAGE_ADAPTER_MEMBERS.filter((member) => !(member in adapter));
  if (missing.length > 0) {
    throw new Error("参数错误：语言适配层缺少成员 " + missing.join(" / ") + "（契约 14 成员见 LANGUAGE_ADAPTER_MEMBERS）；恢复动作：按规格 4.7 表补齐成员后注册");
  }
  const notCallable = LANGUAGE_ADAPTER_MEMBERS.filter((member) => {
    const value = (/** @type {any} */ (adapter))[member];
    return member === "id" || member === "sourceGlobs" || member === "commentSyntax" || member === "notImplementedPattern" || member === "candidateSuffixPattern" || member === "runtimeHelperPath" || member === "testRunners"
      ? false
      : typeof value !== "function";
  });
  if (notCallable.length > 0) {
    throw new Error("参数错误：语言适配层成员不是函数：" + notCallable.join(" / ") + "；恢复动作：成员函数按 JSDoc 形状实现（数据型成员仅 id / sourceGlobs / commentSyntax / notImplementedPattern / candidateSuffixPattern / runtimeHelperPath / testRunners）");
  }
}

/**
 * 注册语言适配层（首发单适配器策略：同 id 重复注册拒绝，防实现漂移）。
 * @param {LanguageAdapter} adapter
 * @returns {void}
 */
export function registerLanguageAdapter(adapter) {
  validateAdapterShape(adapter);
  if (adapters.has(adapter.id)) {
    throw new Error("参数错误：语言适配层 id 已注册：" + adapter.id + "；恢复动作：首发单适配器（规格 P1-11），不允许覆盖注册，核对是否重复 import 装配");
  }
  adapters.set(adapter.id, adapter);
}

/**
 * 取语言适配层；未命中给可操作错误（列已注册 id 与恢复动作）。
 * @param {string} id
 * @returns {LanguageAdapter}
 */
export function getLanguageAdapter(id) {
  const adapter = adapters.get(id);
  if (!adapter) {
    throw new Error("未命中语言适配层：languageType=" + JSON.stringify(id) + " 未注册，已注册：" + (adapters.size > 0 ? [...adapters.keys()].join(" / ") : "（空）") + "；恢复动作：languageType 取已注册单值（首发 \"js-ts\"），新语言按规格 4.7 实现 14 成员并注册");
  }
  return adapter;
}

/**
 * @returns {string[]}
 */
export function listLanguageAdapters() {
  return [...adapters.keys()];
}

/**
 * 校验语言配置单值（规格 P1-11：languageType 从 string[] 改单值，testRunner 值域由适配层核）。
 * schema / init 门禁接线归集成工作包，后续直接挂本函数。
 * options.repoDir 给出时追加 typescript 包前提核（可解析 + bin/tsc 在场，经适配层 typecheckCommand 实测）；
 * options.requireRepoLocalTypescript = true 时禁止技能仓回退，typescript 必须从任务仓本地解析。
 * @param {{ languageType: unknown; testRunner: unknown }} config
 * @param {{ repoDir?: string; requireRepoLocalTypescript?: boolean }} [options]
 * @returns {{ ok: boolean; errors: string[] }}
 */
export function validateLanguageConfig(config, options = {}) {
  /** @type {string[]} */
  const errors = [];
  if (typeof config.languageType !== "string" || config.languageType.length === 0) {
    errors.push("languageType 必须是单值字符串（如 \"js-ts\"），收到 " + JSON.stringify(config.languageType) + "；恢复动作：delivery 配置的 languageType 改单值字符串（规格 P1-11）");
  } else if (!adapters.has(config.languageType)) {
    errors.push("languageType=" + JSON.stringify(config.languageType) + " 未注册适配层，已注册：" + listLanguageAdapters().join(" / ") + "；恢复动作：改用已注册语言，或按规格 4.7 实现新适配层");
  }
  if (typeof config.testRunner !== "string" || config.testRunner.length === 0) {
    errors.push("testRunner 必须是字符串且在适配层 testRunners 声明值域内，收到 " + JSON.stringify(config.testRunner) + "；恢复动作：testRunner 取适配层 testRunners[].id 之一");
  } else if (typeof config.languageType === "string" && adapters.has(config.languageType)) {
    const adapter = /** @type {LanguageAdapter} */ (adapters.get(config.languageType));
    const runnerIds = adapter.testRunners.map((runner) => runner.id);
    if (!runnerIds.includes(config.testRunner)) {
      errors.push("testRunner=" + JSON.stringify(config.testRunner) + " 不在适配层 " + config.languageType + " 声明的值域（" + runnerIds.join(" / ") + "）内；恢复动作：改用已声明 runner，或适配层扩充 testRunners 声明");
    }
  }
  const probeRepoDir = typeof options.repoDir === "string" && options.repoDir.length > 0 ? options.repoDir : null;
  if (errors.length === 0 && probeRepoDir !== null) {
    errors.push(...typescriptPrerequisiteErrors(/** @type {string} */ (config.languageType), { ...options, repoDir: probeRepoDir }));
  }
  return { ok: errors.length === 0, errors };
}

/**
 * typescript 包前提核（0.16 配置门禁判据 2）：经已注册适配层 typecheckCommand 构建实测——
 * 适配层内部先 resolveTypescript（任务仓优先、技能仓回退）再核包内 bin/tsc 在场，任一步失败即判红。
 * requireRepoLocalTypescript = true 时另核解析来源是任务仓本地（禁止回退），回退命中即判红。
 * @param {string} languageType 已通过前置注册核的适配层 id
 * @param {{ repoDir: string; requireRepoLocalTypescript?: boolean }} options
 * @returns {string[]} 错误清单（空 = 前提满足）
 */
function typescriptPrerequisiteErrors(languageType, options) {
  const adapter = adapters.get(languageType);
  if (adapter === undefined) return [];
  /** @type {string[]} */
  const errors = [];
  try {
    adapter.typecheckCommand({ repoDir: options.repoDir, filePaths: ["trellis-typecheck-probe.mjs"] });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    errors.push("typescript 包前提核失败（languageType=" + languageType + "，repoDir=" + options.repoDir + "，" + message + "）；恢复动作：在任务仓安装 typescript（npm install -D typescript）并核对包内 bin/tsc 完整后重跑 init");
  }
  if (options.requireRepoLocalTypescript === true) {
    try {
      const resolved = resolveTypescript(options.repoDir);
      if (resolved.source !== "repo:" + options.repoDir) {
        errors.push("requireRepoLocalTypescript 生效但 typescript 未从任务仓本地解析（实际来源 " + resolved.source + "，repoDir=" + options.repoDir + "）；恢复动作：在任务仓安装 typescript（npm install -D typescript）后重跑 init");
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      errors.push("requireRepoLocalTypescript 生效但任务仓本地 typescript 解析失败（" + message + "）；恢复动作：在任务仓安装 typescript（npm install -D typescript）后重跑 init");
    }
  }
  return errors;
}
