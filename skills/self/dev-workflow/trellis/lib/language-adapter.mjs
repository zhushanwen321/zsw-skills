// why(ADR-020): 语言事实只允许出现在适配层契约与各语言实现里

import { resolveTypescript } from "./languages/js-ts.mjs";

/** @type {readonly string[]} */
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
 * @property {string} id
 * @property {string[]} sourceGlobs
 * @property {{ line: string; block: { open: string; close: string }; scanExplanatory(sourceText: string): Promise<string[]> }} commentSyntax
 * @property {{ code: string; callName: string; statement: RegExp; matchesStatement(text: string): boolean }} notImplementedPattern
 * @property {object} candidateSuffixPattern
 * @property {(options: { repoDir: string; filePath: string; symbolName: string; newName: string }) => Promise<{ changedFiles: string[]; replacements: number }>} renameSymbol
 * @property {string} runtimeHelperPath
 * @property {(config: { repoDir: string; tsconfigPath?: string; filePaths?: string[] }) => { command: string; args: string[]; usesTsconfig: boolean; checkJs: boolean }} typecheckCommand
 * @property {Array<{ id: string; reportKind: string; structuredEvents: boolean; selectByFile: boolean; selectByTitle: boolean; selectByCandidate: boolean }>} testRunners
 * @property {(options: { runner: string; file: string; testTitle?: string; candidateId?: string }) => { command: string; args: string[] }} testSelectCommand
 * @property {(raw: { runner: string; stdout: string; stderr: string; exitCode: number | null }) => { tests: Array<{ title: string; pass: boolean; skipped: boolean; failureCategory: string | null; nodeId: string | null; summary: string }>; collected: number; failed: number; skipped: number; reportKind: string }} parseTestReport
 * @property {(repoDir: string) => Promise<{ root: string; files: string[]; edges: Array<{ from: string; to: string | null; specifiers: string[]; kind: string }> }>} referenceGraph
 * @property {(repoDir: string, suffixFilter: string[] | null) => Promise<{ contexts: unknown[]; entities: unknown[]; stateMachines: unknown[]; relations: unknown[]; diagnostics: string[] }>} extractDomainModel
 * @property {(repoDir: string, fileSet: string[]) => Promise<{ algorithmVersion: number; typescriptVersion: string; entries: Array<{ filePath: string; nodePath: string; kind: string; hash: string }>; diagnostics: Array<{ filePath: string; message: string }>; rootHash: string }>} buildStructureRep
 */

/** @type {Map<string, LanguageAdapter>} */
const adapters = new Map();

/**
 * @param {LanguageAdapter} adapter
 * @returns {void}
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

// why(ADR-020): 同 id 重复注册拒绝，防实现漂移
/**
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
 * @param {string} languageType
 * @param {{ repoDir: string; requireRepoLocalTypescript?: boolean }} options
 * @returns {string[]}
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
