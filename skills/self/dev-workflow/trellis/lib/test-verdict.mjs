
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { jsTsAdapter, resolveTypescript } from "./languages/js-ts.mjs";
import { classifyTestTitle } from "./markers-scanner.mjs";
import { NOT_IMPLEMENTED_CODE, NOT_IMPLEMENTED_MESSAGE_PREFIX } from "../runtime/js-ts.mjs";

const NODE_TEST_RUNNER = "node:test";

const TEST_FILE_TITLE = /\.(test|spec)\.(ts|mts|js|mjs)$/;

/**
 * @typedef {object} RunnerTestRecord
 * @property {string} title
 * @property {boolean} pass
 * @property {boolean} skipped
 * @property {string | null} skipReason
 * @property {boolean} todo
 * @property {string | null} failureCode
 * @property {string | null} failureName
 * @property {string | null} failureType
 * @property {string | null} failureKind
 * @property {string} failureMessage
 * @property {string | null} file
 * @property {boolean} fileLevelWrapper
 * @property {boolean} suite
 */

/**
 * @typedef {object} RunnerEvents
 * @property {"node:test"} runner
 * @property {"tap"} format
 * @property {RunnerTestRecord[]} tests
 * @property {{ tests: number; pass: number; fail: number; skipped: number; todo: number; cancelled: number }} stats
 */

/**
 * @param {string} rawOutput
 * @param {{ runner: string; file?: string }} options
 * @returns {RunnerEvents}
 */
export function parseRunnerEvents(rawOutput, options) {
  if (typeof rawOutput !== "string" || rawOutput.length === 0) {
    throw new Error("参数错误：parseRunnerEvents 的 rawOutput 必须是非空字符串（runner 的 TAP 标准输出全文），收到 " + JSON.stringify(rawOutput) + "；恢复动作：经 node --test --test-reporter tap 执行后传 stdout 原文");
  }
  const declared = jsTsAdapter.testRunners.find((entry) => entry.id === options.runner);
  if (!declared) {
    throw new Error("参数错误：runner=" + JSON.stringify(options.runner) + " 未在 js-ts 适配层 testRunners 声明（已声明：" + jsTsAdapter.testRunners.map((entry) => entry.id).join(" / ") + "）；恢复动作：testRunner 配置取已声明值域；vitest 走适配层 parseTestReport，本模块只解析 node:test");
  }
  if (options.runner !== NODE_TEST_RUNNER) {
    throw new Error("参数错误：parseRunnerEvents 只解析 node:test 通道，收到 runner=" + JSON.stringify(options.runner) + "；恢复动作：node:test 用本模块，vitest json 报告用 jsTsAdapter.parseTestReport");
  }
  if (!/^TAP version \d+/.test(rawOutput.trimStart().slice(0, 64))) {
    throw new Error("设施错误（退出码 2）：parseRunnerEvents 收到的输出不是 TAP（开头缺 TAP version 行）；恢复动作：执行命令带 --test-reporter tap，把 stdout 原文传入");
  }
  const lines = rawOutput.split(/\r?\n/);
  /** @type {RunnerTestRecord[]} */
  const tests = [];
  /** @type {Record<string, number>} */
  const stats = {};
  /** @type {string[]} */
  const traceBuffer = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const recordMatch = line.match(/^\s*(ok|not ok)\s+\d+\s+-\s+(.*)$/);
    if (recordMatch !== null) {
      const detail = collectTapYamlDetail(lines, index + 1);
      const record = buildRecord(recordMatch[1] === "ok", recordMatch[2], detail, traceBuffer.join("\n"), options.file);
      traceBuffer.length = 0;
      if (!(record.pass && record.suite) && !(record.suite && record.failureType === "subtestsFailed")) {
        tests.push(record);
      }
      index = detail.nextLineIndex;
      continue;
    }
    const statMatch = line.match(/^#\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/);
    if (statMatch !== null) {
      stats[statMatch[1]] = Number(statMatch[2]);
      index++;
      continue;
    }
    if (/^#\s/.test(line) && !/^#\s+Subtest:/.test(line)) {
      traceBuffer.push(line.slice(2));
    }
    index++;
  }
  return {
    runner: NODE_TEST_RUNNER,
    format: "tap",
    tests,
    stats: {
      tests: stats.tests ?? 0,
      pass: stats.pass ?? 0,
      fail: stats.fail ?? 0,
      skipped: stats.skipped ?? 0,
      todo: stats.todo ?? 0,
      cancelled: stats.cancelled ?? 0,
    },
  };
}

/**
 * @typedef {object} TapYamlDetailW7
 * @property {string | null} code
 * @property {string | null} name
 * @property {string | null} failureType
 * @property {string | null} location
 * @property {string | null} yamlType
 * @property {string} errorText
 * @property {number} nextLineIndex
 */

/**
 * @param {string[]} lines
 * @param {number} from
 * @returns {TapYamlDetailW7}
 */
function collectTapYamlDetail(lines, from) {
  /** @type {TapYamlDetailW7} */
  const detail = { code: null, name: null, failureType: null, location: null, yamlType: null, errorText: "", nextLineIndex: from };
  let inYaml = false;
  /** @type {{ baseIndent: number; capture: boolean } | null} */
  let blockScalar = null;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*---\s*$/.test(line)) { inYaml = true; blockScalar = null; continue; }
    if (/^\s*\.\.\.\s*$/.test(line)) { detail.nextLineIndex = i + 1; return detail; }
    if (!inYaml) {
      if (/^TAP version/.test(line) || /^\s*(ok|not ok)\s/.test(line) || /^#/.test(line)) { detail.nextLineIndex = i; return detail; }
      continue;
    }
    if (blockScalar !== null) {
      if (line.trim().length === 0 || leadingSpaces(line) > blockScalar.baseIndent) {
        if (blockScalar.capture) detail.errorText += (detail.errorText ? "\n" : "") + line.trim();
        detail.nextLineIndex = i + 1;
        continue;
      }
      blockScalar = null;
    }
    const field = line.match(/^(\s+)([A-Za-z][A-Za-z0-9]*):\s*(.*)$/);
    if (field !== null) {
      const [, indent, key, rawValue] = field;
      const quoted = rawValue.match(/^'(.*)'\s*$/);
      if (quoted === null && /^\|-/.test(rawValue.trim())) {
        blockScalar = { baseIndent: indent.length, capture: key === "error" };
        if (key === "error") detail.errorText = "";
      } else {
        const value = quoted !== null ? quoted[1] : rawValue.trim();
        if (key === "code") detail.code = value;
        else if (key === "name") detail.name = value;
        else if (key === "failureType") detail.failureType = value;
        else if (key === "location") detail.location = value;
        else if (key === "type") detail.yamlType = value;
        else if (key === "error") detail.errorText = value;
      }
    }
    detail.nextLineIndex = i + 1;
  }
  return detail;
}

/**
 * @param {string} line
 * @returns {number}
 */
function leadingSpaces(line) {
  const match = line.match(/^ */);
  return match !== null ? match[0].length : 0;
}

/**
 * @param {string} titleAndDirective
 * @returns {{ title: string; skipped: boolean; todo: boolean; skipReason: string | null }}
 */
function splitTapDirective(titleAndDirective) {
  const directive = titleAndDirective.match(/^(.*?)\s+#\s*(SKIP|TODO)(?:\s+(.*?))?\s*$/);
  if (directive === null) return { title: titleAndDirective, skipped: false, todo: false, skipReason: null };
  const isSkip = directive[2] === "SKIP";
  return { title: directive[1], skipped: isSkip, todo: !isSkip, skipReason: isSkip && directive[3] ? directive[3] : null };
}

/**
 * @param {boolean} pass
 * @param {string} titleAndDirective
 * @param {TapYamlDetailW7} detail
 * @param {string} traceText
 * @param {string | undefined} fallbackFile
 * @returns {RunnerTestRecord}
 */
function buildRecord(pass, titleAndDirective, detail, traceText, fallbackFile) {
  const directive = splitTapDirective(titleAndDirective);
  const suite = detail.yamlType === "suite";
  const tracedCode = traceErrorCode(traceText);
  const failureCode = pass ? null : (detail.code === "ERR_TEST_FAILURE" && tracedCode !== null ? tracedCode : detail.code ?? tracedCode);
  const failureKind = pass ? null : judgeFailureKind(failureCode, detail.failureType, detail.errorText);
  const file = fileFromLocation(detail.location) ?? (TEST_FILE_TITLE.test(directive.title) ? directive.title : fallbackFile ?? null);
  return {
    title: directive.title,
    pass: pass && !directive.skipped,
    skipped: directive.skipped || directive.todo,
    skipReason: directive.skipReason,
    todo: directive.todo,
    failureCode,
    failureName: pass ? null : detail.name,
    failureType: pass ? null : detail.failureType,
    failureKind,
    failureMessage: pass ? "" : detail.errorText,
    file,
    fileLevelWrapper: TEST_FILE_TITLE.test(directive.title),
    suite,
  };
}

/**
 * @param {string} traceText
 * @returns {string | null}
 */
function traceErrorCode(traceText) {
  const bracket = traceText.match(/Error \[([A-Z][A-Z0-9_]+)\]/);
  if (bracket !== null) return bracket[1];
  const plain = traceText.match(/\b(ERR_[A-Z][A-Z0-9_]+)\b/);
  return plain !== null ? plain[1] : null;
}

/**
 * @param {string | null} code
 * @param {string | null} failureType
 * @param {string} message
 * @returns {RunnerTestRecord["failureKind"]}
 */
function judgeFailureKind(code, failureType, message) {
  if (code === NOT_IMPLEMENTED_CODE) return "notImplemented";
  if (code === "ERR_ASSERTION") return "assertionFailure";
  if (typeof code === "string" && code.startsWith("ERR_MODULE")) return "importError";
  if (failureType === "testTimeoutFailure" || /timed out/i.test(message)) return "timeout";
  if (failureType === "hookFailed") return "hookFailure";
  if (failureType === "testCodeFailure" && code === "ERR_TEST_FAILURE") {
    const trace = traceErrorCode(message);
    if (trace !== null && trace !== "ERR_TEST_FAILURE") return trace.startsWith("ERR_MODULE") ? "importError" : "executionError";
    return "importError";
  }
  if (failureType !== null && failureType.includes("cancel")) return "executionError";
  return "executionError";
}

/**
 * @param {string | null} location
 * @returns {string | null}
 */
function fileFromLocation(location) {
  if (typeof location !== "string" || location.length === 0) return null;
  const withoutCol = location.slice(0, location.lastIndexOf(":"));
  const file = withoutCol.slice(0, withoutCol.lastIndexOf(":"));
  return file.length > 0 ? file : location;
}

/**
 * @typedef {object} TestClassification
 * @property {string} title
 * @property {string} [file]
 * @property {"behavior" | "structure" | "expected-failure" | "unwrapped-regression" | "regression"} category
 * @property {string[]} [expectedErrorCodes]
 * @property {string} [skipReason]
 */

/**
 * @typedef {object} TestVerdictRow
 * @property {string} title
 * @property {string | null} file
 * @property {string} category
 * @property {boolean} pass
 * @property {boolean} skipped
 * @property {string | null} failureCode
 * @property {string | null} failureKind
 * @property {string | null} failedNodeId
 * @property {string} verdict
 * @property {boolean} qualified
 * @property {"设计" | "设施/配置"} accountability
 * @property {string} reason
 */

/**
 * @param {RunnerEvents | RunnerTestRecord[]} runnerEvents
 * @param {{ testClassifications?: TestClassification[]; uncollectedExpected?: Array<string | { title: string; file?: string }>; businessCodePattern?: string | RegExp }} [options]
 * @returns {{ tests: TestVerdictRow[]; uncollected: Array<{ title: string; file: string | null; kind: string; accountability: string }>; zeroCollection: Array<{ kind: string; accountability: string; reason: string; files: string[] }>; summary: { total: number; qualified: number; unqualified: number; unexpectedRedCount: number; uncollected: number; zeroCollection: number }; overall: { pass: boolean; accountability: string | null } }}
 */
export function classifyTestRun(runnerEvents, options = {}) {
  const records = Array.isArray(runnerEvents) ? runnerEvents : runnerEvents.tests;
  if (!Array.isArray(records)) {
    throw new Error("参数错误：classifyTestRun 的 runnerEvents 须是 parseRunnerEvents 结果或逐测试记录数组，收到 " + typeof runnerEvents + "；恢复动作：先经 parseRunnerEvents 解析再传入");
  }
  const classifications = Array.isArray(options.testClassifications) ? options.testClassifications : [];
  const pattern = options.businessCodePattern instanceof RegExp ? options.businessCodePattern : typeof options.businessCodePattern === "string" ? new RegExp(options.businessCodePattern) : null;
  /** @type {TestVerdictRow[]} */
  const rows = [];
  /** @type {string[]} */
  const wrapperFiles = [];
  let realCount = 0;
  for (const record of records) {
    if (record.suite && record.pass) continue;
    const cls = findClassification(classifications, record);
    if (record.fileLevelWrapper && record.pass) {
      wrapperFiles.push(record.title);
      continue;
    }
    const category = cls !== null ? cls.category : (classifyTestTitle(record.title).category ?? "regression");
    if (record.fileLevelWrapper || record.suite) {
      rows.push({
        title: record.title, file: record.file ?? null, category, pass: record.pass, skipped: record.skipped,
        failureCode: record.failureCode ?? null, failureKind: record.failureKind ?? null, failedNodeId: recoverNodeId(record),
        verdict: "unexpectedRed", qualified: false, accountability: "设计",
        reason: record.fileLevelWrapper
          ? "文件级加载失败（" + (record.failureCode ?? "未知错误码") + "）属非预期红：不得冒充预期红"
          : "套件本体失败（钩子或套件体抛错）属非预期红",
      });
      continue;
    }
    realCount++;
    rows.push(judgeRecord(record, category, cls, pattern));
  }
  const uncollected = collectUncollected(options.uncollectedExpected ?? [], rows);
  const zeroCollection = (options.uncollectedExpected ?? []).length > 0 && realCount === 0
    ? [{
        kind: "zeroCollection",
        accountability: "设施/配置",
        reason: "期望 " + (options.uncollectedExpected ?? []).length + " 条测试，实收 0 条（设施或配置问题，单独列不冒充判定）",
        files: wrapperFiles,
      }]
    : [];
  const qualified = rows.filter((row) => row.qualified).length;
  const unqualified = rows.length - qualified;
  const unexpectedRedCount = rows.filter((row) => row.verdict === "unexpectedRed").length;
  const overallPass = unqualified === 0 && uncollected.length === 0 && zeroCollection.length === 0;
  const accountability = zeroCollection.length > 0 ? "设施/配置" : unqualified === 0 && uncollected.length === 0 ? null : "设计";
  return {
    tests: rows,
    uncollected,
    zeroCollection,
    summary: { total: rows.length, qualified, unqualified, unexpectedRedCount, uncollected: uncollected.length, zeroCollection: zeroCollection.length },
    overall: { pass: overallPass, accountability },
  };
}

/**
 * @param {TestClassification[]} classifications
 * @param {RunnerTestRecord} record
 * @returns {TestClassification | null}
 */
function findClassification(classifications, record) {
  for (const entry of classifications) {
    if (entry.title !== record.title) continue;
    if (typeof entry.file === "string" && record.file !== null && entry.file !== record.file) continue;
    return entry;
  }
  return null;
}

/**
 * @param {RunnerTestRecord} record
 * @param {string} category
 * @param {TestClassification | null} cls
 * @param {RegExp | null} pattern
 * @returns {TestVerdictRow}
 */
function judgeRecord(record, category, cls, pattern) {
  const base = {
    title: record.title,
    file: record.file ?? null,
    category,
    pass: record.pass,
    skipped: record.skipped,
    failureCode: record.failureCode ?? null,
    failureKind: record.failureKind ?? null,
    failedNodeId: recoverNodeId(record),
  };
  const skipReason = record.skipReason ?? (cls !== null && cls.skipReason ? cls.skipReason : null);
  if (record.skipped) {
    if (category === "unwrapped-regression" || category === "regression") {
      if (skipReason !== null) {
        return { ...base, verdict: "registeredSkipOk", qualified: true, accountability: "设计", reason: "设计内显式跳过且带登记理由：" + skipReason };
      }
      return { ...base, verdict: "skipViolation", qualified: false, accountability: "设计", reason: "跳过未登记理由：既有回归新增 skip 也算断言改动，须登记理由" };
    }
    return { ...base, verdict: "skipViolation", qualified: false, accountability: "设计", reason: "改动处跳过判红：跳过不是绿，" + categoryLabel(category) + "必须实际执行" };
  }
  if (!record.pass) {
    if (isNotImplementedEvidence(record)) {
      if (category === "behavior") {
        return { ...base, verdict: "expectedNotImplementedRed", qualified: true, accountability: "设计", reason: "预期未实现红：失败原因是依赖的骨架标记抛出未实现错误" };
      }
      if (category === "expected-failure") {
        return { ...base, verdict: "fakePassBlocked", qualified: false, accountability: "设计", reason: "假通过被拦：预期异常规格拿到未实现错误，断言声明的业务错误码不匹配，不得当作合格" };
      }
      return { ...base, verdict: "unexpectedRed", qualified: false, accountability: "设计", reason: "未实现错误泄漏到" + categoryLabel(category) + "：非预期红" };
    }
    if (category === "behavior") {
      return { ...base, verdict: "unexpectedRed", qualified: false, accountability: "设计", reason: failureKindReason(record) };
    }
    if (category === "structure") {
      return { ...base, verdict: "designStructureViolation", qualified: false, accountability: "设计", reason: "结构规格设计期必须绿：类型、枚举、schema、表字面量在设计期已有真实值，红了说明写错" };
    }
    if (category === "expected-failure") {
      if (matchesBusinessCode(record, cls, pattern)) {
        return { ...base, verdict: "expectedBusinessFailure", qualified: true, accountability: "设计", reason: "预期异常红且失败错误码匹配业务错误码声明（" + (record.failureCode ?? "未知") + "）" };
      }
      return { ...base, verdict: "unexpectedRed", qualified: false, accountability: "设计", reason: "预期异常规格失败错误码（" + (record.failureCode ?? "未知") + "）与业务错误码声明不符，或来自通用基础设施错误" };
    }
    return { ...base, verdict: "regressionViolation", qualified: false, accountability: "设计", reason: "既有回归必须绿：回归变红即断言改动，须走断言改动登记" };
  }
  if (category === "behavior") {
    return { ...base, verdict: "implementedEarlyViolation", qualified: false, accountability: "设计", reason: "行为规格设计期必须红：骨架被提前填体或测试空转（未触达骨架即通过）" };
  }
  if (category === "expected-failure") {
    return { ...base, verdict: "qualifiedGreen", qualified: true, accountability: "设计", reason: "已通过：若目标符号属本次骨架，实现提前或断言过宽，交独立检查者复核归属" };
  }
  return { ...base, verdict: "qualifiedGreen", qualified: true, accountability: "设计", reason: "绿" };
}

/**
 * @param {string} category
 * @returns {string}
 */
function categoryLabel(category) {
  /** @type {Record<string, string>} */
  const labels = { behavior: "行为规格", structure: "结构规格", "expected-failure": "预期异常规格", "unwrapped-regression": "未圈入回归", regression: "既有回归" };
  return labels[category] ?? category;
}

/**
 * @param {RunnerTestRecord} record
 * @returns {boolean}
 */
function isNotImplementedEvidence(record) {
  if (record.failureCode === NOT_IMPLEMENTED_CODE) return true;
  return typeof record.failureMessage === "string" && record.failureMessage.includes(NOT_IMPLEMENTED_CODE);
}

/**
 * @param {RunnerTestRecord} record
 * @returns {string | null}
 */
function recoverNodeId(record) {
  const message = typeof record.failureMessage === "string" ? record.failureMessage : "";
  const at = message.indexOf(NOT_IMPLEMENTED_MESSAGE_PREFIX);
  if (at === -1) return null;
  const rest = message.slice(at + NOT_IMPLEMENTED_MESSAGE_PREFIX.length);
  const firstToken = rest.split(/\s/, 1)[0] ?? "";
  return firstToken.length > 0 ? firstToken : null;
}

/**
 * @param {RunnerTestRecord} record
 * @returns {string}
 */
function failureKindReason(record) {
  const code = record.failureCode ?? "未知错误码";
  switch (record.failureKind) {
    case "timeout":
      return "超时属非预期红：行为规格只允许以未实现错误为原因失败，超时可能是骨架真等待或设施问题";
    case "hookFailure":
      return "前置钩子失败属非预期红：钩子依赖的环境或前置数据缺失，不冒充预期红";
    case "importError":
      return "导入失败属非预期红：模块路径或导出名写错（" + code + "）";
    case "assertionFailure":
      return "断言失败属非预期红（" + code + "）：行为规格只允许以未实现错误为原因失败";
    default:
      return "执行错误属非预期红（" + code + "）";
  }
}

/**
 * @param {RunnerTestRecord} record
 * @param {TestClassification | null} cls
 * @param {RegExp | null} pattern
 * @returns {boolean}
 */
function matchesBusinessCode(record, cls, pattern) {
  const code = record.failureCode ?? "";
  const declared = cls !== null && Array.isArray(cls.expectedErrorCodes) && cls.expectedErrorCodes.length > 0 ? cls.expectedErrorCodes : null;
  if (declared !== null) return declared.includes(code);
  if (pattern !== null) return pattern.test(code) || (typeof record.failureName === "string" && pattern.test(record.failureName));
  return code.length > 0 && !code.startsWith("ERR_") && code !== NOT_IMPLEMENTED_CODE;
}

/**
 * @param {Array<string | { title: string; file?: string }>} expected
 * @param {TestVerdictRow[]} rows
 * @returns {Array<{ title: string; file: string | null; kind: string; accountability: string }>}
 */
function collectUncollected(expected, rows) {
  /** @type {Array<{ title: string; file: string | null; kind: string; accountability: string }>} */
  const out = [];
  for (const entry of expected) {
    const item = typeof entry === "string" ? { title: entry } : entry;
    const hit = rows.some((row) => row.title === item.title && (typeof item.file !== "string" || row.file === item.file));
    if (!hit) out.push({ title: item.title, file: typeof item.file === "string" ? item.file : null, kind: "uncollected", accountability: "设施/配置" });
  }
  return out;
}

/**
 * @param {{ commitHash: string; candidateId?: string; caseId: string; runnerEvents: RunnerEvents | RunnerTestRecord[]; exitCode: number; classified?: ReturnType<typeof classifyTestRun> }} input
 * @returns {{ recordKind: string; commitHash: string; candidateId: string | null; caseId: string; runnerExitCode: number; collectedTitles: string[]; skipped: boolean; failedNodeIds: string[]; failureCategories: string[]; perTest: Array<{ title: string; file: string | null; skipped: boolean; pass: boolean; failureCategory: string | null; failureCode: string | null; failedNodeId: string | null; verdict: string | null; qualified: boolean | null }>; summary: { total: number; failed: number; skipped: number; qualified: number | null; unqualified: number | null } }}
 */
export function buildDesignTestRunRecord(input) {
  const { commitHash, caseId, exitCode } = input;
  if (typeof commitHash !== "string" || commitHash.length === 0) {
    throw new Error("参数错误：buildDesignTestRunRecord 缺 commitHash（设计期执行记录的提交号字段）；恢复动作：传执行时点的基线或工作区提交号");
  }
  if (typeof caseId !== "string" || caseId.length === 0) {
    throw new Error("参数错误：buildDesignTestRunRecord 缺 caseId（执行记录按 case 关联）；恢复动作：传 CASE_META 里该测试的 caseId");
  }
  if (typeof exitCode !== "number") {
    throw new Error("参数错误：buildDesignTestRunRecord 缺 exitCode（number，runner 退出码）；恢复动作：传 runner 进程退出码，取不到时传 1 并在理由里说明");
  }
  const candidateId = input.candidateId;
  if (candidateId !== undefined && (typeof candidateId !== "string" || candidateId.length === 0)) {
    throw new Error("参数错误：buildDesignTestRunRecord 的 candidateId 须是非空字符串或省略；恢复动作：候选共存期传批次登记的候选 id，无候选流程省略该字段");
  }
  const source = Array.isArray(input.runnerEvents) ? input.runnerEvents : input.runnerEvents.tests;
  const records = source.filter((record) => !record.suite && !record.fileLevelWrapper);
  const verdictByTitle = new Map();
  if (input.classified !== undefined) {
    for (const row of input.classified.tests) verdictByTitle.set(row.title + "\u0000" + (row.file ?? ""), row);
  }
  const failed = records.filter((record) => !record.pass && !record.skipped);
  const failedNodeIds = [...new Set(failed.map((record) => recoverNodeId(record)).filter((id) => id !== null))];
  const failureCategories = [...new Set(failed.map((record) => record.failureKind ?? "executionError"))];
  return {
    recordKind: "design-test-run",
    commitHash,
    candidateId: candidateId ?? null,
    caseId,
    runnerExitCode: exitCode,
    collectedTitles: records.map((record) => record.title),
    skipped: records.some((record) => record.skipped),
    failedNodeIds,
    failureCategories,
    perTest: records.map((record) => {
      const row = verdictByTitle.get(record.title + "\u0000" + (record.file ?? "")) ?? null;
      return {
        title: record.title,
        file: record.file ?? null,
        skipped: record.skipped,
        pass: record.pass,
        failureCategory: record.pass ? null : record.failureKind ?? null,
        failureCode: record.pass ? null : record.failureCode ?? null,
        failedNodeId: recoverNodeId(record),
        verdict: row !== null ? row.verdict : null,
        qualified: row !== null ? row.qualified : null,
      };
    }),
    summary: {
      total: records.length,
      failed: failed.length,
      skipped: records.filter((record) => record.skipped).length,
      qualified: input.classified !== undefined ? input.classified.summary.qualified : null,
      unqualified: input.classified !== undefined ? input.classified.summary.unqualified : null,
    },
  };
}

/**
 * @typedef {object} TsProgramW7
 * @property {(fileName: string) => any} getSourceFile
 * @property {() => TsCheckerW7} getTypeChecker
 */
/**
 * @typedef {object} TsCheckerW7
 * @property {(node: any) => any} getSymbolAtLocation
 * @property {(symbol: any) => any} getAliasedSymbol
 */
/**
 * @typedef {Omit<import("./languages/js-ts.mjs").TsApi, "createProgram"> & {
 *   createProgram: (options: { rootNames: string[]; options: any }) => TsProgramW7;
 *   readConfigFile: (fileName: string) => { config?: any; error?: any };
 *   parseJsonConfigFileContent: (config: any, host: any, basePath: string) => { options: any; fileNames: string[]; errors: any[] };
 * }} VerdictTs
 */

/**
 * @typedef {object} AffectedTestFile
 * @property {string} testFile
 * @property {boolean} affected
 * @property {Array<{ symbolKey: string; nodeId: string; file: string }>} markerHits
 * @property {string[]} changedHits
 * @property {Array<{ kind: string; origin: string; detail: string }>} unknownEdges
 * @property {boolean} pendingIndependentChecker
 */

/**
 * @param {string} repoDir
 * @param {{ baselineCommit: string; sourceFiles: string[]; testsFiles: string[]; tsConfigPath?: string }} options
 * @returns {{ baselineCommit: string; repoDir: string; sourceFiles: string[]; testsFiles: string[]; changedSymbolCount: number; markerCount: number; missingFiles: string[]; tests: AffectedTestFile[]; pendingIndependentChecker: string[] }}
 */
export function computeAffectedTests(repoDir, options) {
  const repoDirAbs = resolve(repoDir);
  if (!existsSync(repoDirAbs) || !statSync(repoDirAbs).isDirectory()) {
    throw new Error("参数错误：computeAffectedTests 的 repoDir 不存在或不是目录：" + repoDir + "；恢复动作：传任务仓根目录");
  }
  if (typeof options.baselineCommit !== "string" || options.baselineCommit.length === 0) {
    throw new Error("参数错误：computeAffectedTests 缺 baselineCommit（改动基线提交号，进结果供证据链）；恢复动作：传冻结基线提交号");
  }
  if (!Array.isArray(options.sourceFiles) || options.sourceFiles.length === 0) {
    throw new Error("参数错误：computeAffectedTests 缺 sourceFiles（本次改动骨架文件集，至少一个）；恢复动作：传改动文件相对 repoDir 的路径数组");
  }
  if (!Array.isArray(options.testsFiles) || options.testsFiles.length === 0) {
    throw new Error("参数错误：computeAffectedTests 缺 testsFiles（待圈定测试文件，至少一个）；恢复动作：传测试文件相对 repoDir 的路径数组");
  }
  const resolvedTs = resolveTypescript(repoDirAbs);
  const ts = /** @type {VerdictTs} */ (/** @type {unknown} */ (resolvedTs.ts));
  const absInputs = [...options.sourceFiles, ...options.testsFiles].map((entry) => resolvePath(repoDirAbs, entry));
  let compilerOptions;
  /** @type {string[]} */
  let rootNames = absInputs;
  if (typeof options.tsConfigPath === "string" && options.tsConfigPath.length > 0) {
    const configPath = resolvePath(repoDirAbs, options.tsConfigPath);
    const configFile = ts.readConfigFile(configPath);
    if (configFile.error !== undefined) {
      throw new Error("设施错误（退出码 2）：tsconfig 读不出（" + ts.flattenDiagnosticMessageText(configFile.error, "zh-CN") + "）；恢复动作：核对 " + options.tsConfigPath + " 是合法 tsconfig JSON");
    }
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(configPath));
    const fatal = parsed.errors.find((diagnostic) => diagnostic.category === 1);
    if (fatal !== undefined) {
      throw new Error("设施错误（退出码 2）：tsconfig 解析失败（" + ts.flattenDiagnosticMessageText(fatal, "zh-CN") + "）；恢复动作：先修 tsconfig 再圈闭包");
    }
    compilerOptions = { ...parsed.options, allowJs: true };
    rootNames = [...new Set([...parsed.fileNames, ...absInputs])];
  } else {
    compilerOptions = {
      allowJs: true,
      checkJs: false,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      skipLibCheck: true,
    };
  }
  const program = ts.createProgram({ rootNames, options: compilerOptions });
  const checker = program.getTypeChecker();
  /** @type {Map<string, { nodeId: string; file: string; name: string }>} */
  const markers = new Map();
  /** @type {Set<string>} */
  const changedSymbols = new Set();
  /** @type {string[]} */
  const missingFiles = [];
  for (const entry of options.sourceFiles) {
    const abs = resolvePath(repoDirAbs, entry);
    const ast = program.getSourceFile(abs);
    if (ast === undefined) { missingFiles.push(entry); continue; }
    registerChangedFileSymbols(ts, checker, ast, repoDirAbs, markers, changedSymbols);
  }
  /** @type {AffectedTestFile[]} */
  const tests = [];
  /** @type {string[]} */
  const pendingList = [];
  for (const entry of options.testsFiles) {
    const abs = resolvePath(repoDirAbs, entry);
    const ast = program.getSourceFile(abs);
    if (ast === undefined) { missingFiles.push(entry); tests.push(emptyAffected(relPath(repoDirAbs, entry))); continue; }
    const result = analyzeTestFile(ts, checker, ast, repoDirAbs, markers, changedSymbols);
    tests.push(result);
    if (result.pendingIndependentChecker) pendingList.push(result.testFile);
  }
  return {
    baselineCommit: options.baselineCommit,
    repoDir: repoDirAbs,
    sourceFiles: options.sourceFiles.map((entry) => relPath(repoDirAbs, resolvePath(repoDirAbs, entry))),
    testsFiles: options.testsFiles.map((entry) => relPath(repoDirAbs, resolvePath(repoDirAbs, entry))),
    changedSymbolCount: changedSymbols.size,
    markerCount: markers.size,
    missingFiles,
    tests,
    pendingIndependentChecker: pendingList,
  };
}

/**
 * @param {string} repoDirAbs
 * @param {string} entry
 * @returns {string}
 */
function resolvePath(repoDirAbs, entry) {
  return isAbsolute(entry) ? entry : resolve(repoDirAbs, entry);
}

/**
 * @param {string} repoDirAbs
 * @param {string} abs
 * @returns {string}
 */
function relPath(repoDirAbs, abs) {
  const rel = relative(repoDirAbs, abs);
  return rel.length === 0 ? "." : rel;
}

/**
 * @param {string} testFile
 * @returns {AffectedTestFile}
 */
function emptyAffected(testFile) {
  return { testFile, affected: false, markerHits: [], changedHits: [], unknownEdges: [], pendingIndependentChecker: false };
}

/**
 * @param {any} ts
 * @param {TsCheckerW7} checker
 * @param {any} ast
 * @param {string} repoDirAbs
 * @param {Map<string, { nodeId: string; file: string; name: string }>} markers
 * @param {Set<string>} changedSymbols
 */
function registerChangedFileSymbols(ts, checker, ast, repoDirAbs, markers, changedSymbols) {
  const callName = jsTsAdapter.notImplementedPattern.callName;
  ts.forEachChild(ast, /** @param {any} stmt */ (stmt) => {
    for (const [nameNode, declNode] of topLevelDeclarations(ts, stmt)) {
      const symbol = checker.getSymbolAtLocation(nameNode);
      if (symbol === undefined || symbol === null) continue;
      const canonical = canonicalSymbol(ts, checker, symbol);
      const file = declFileOf(ts, canonical) ?? relPath(repoDirAbs, ast.fileName);
      const key = relPath(repoDirAbs, file) + "#" + canonical.getName();
      changedSymbols.add(key);
      const nodeId = markerNodeIdOf(ts, declNode, callName);
      if (nodeId !== null) markers.set(key, { nodeId, file: relPath(repoDirAbs, file), name: canonical.getName() });
    }
  });
}

/**
 * @param {any} ts
 * @param {any} stmt
 * @returns {Array<[any, any]>}
 */
function topLevelDeclarations(ts, stmt) {
  /** @type {Array<[any, any]>} */
  const out = [];
  if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
    out.push([stmt.name, stmt]);
  } else if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) out.push([decl.name, decl]);
    }
  } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
    out.push([stmt.name, stmt]);
    for (const member of stmt.members) {
      const memberName = ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) ? member.name : undefined;
      if (memberName !== undefined && ts.isIdentifier(memberName)) out.push([memberName, member]);
    }
  } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
    if (stmt.name !== undefined) out.push([stmt.name, stmt]);
  }
  return out;
}

/**
 * @param {any} ts
 * @param {any} declNode
 * @param {string} callName
 * @returns {string | null}
 */
function markerNodeIdOf(ts, declNode, callName) {
  let body = null;
  if (ts.isFunctionDeclaration(declNode) || ts.isMethodDeclaration(declNode) || ts.isGetAccessorDeclaration(declNode) || ts.isSetAccessorDeclaration(declNode) || ts.isConstructorDeclaration(declNode)) {
    body = declNode.body;
  } else if (ts.isVariableDeclaration(declNode)) {
    const init = declNode.initializer;
    if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) body = init.body;
  }
  if (body === undefined || body === null || !ts.isBlock(body) || body.statements.length === 0) return null;
  const first = body.statements[0];
  if (!ts.isThrowStatement(first)) return null;
  const expr = first.expression;
  if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression) || expr.expression.text !== callName) return null;
  const arg0 = expr.arguments.length > 0 ? expr.arguments[0] : undefined;
  return arg0 !== undefined && ts.isStringLiteral(arg0) ? arg0.text : null;
}

/**
 * @param {any} ts
 * @param {TsCheckerW7} checker
 * @param {any} ast
 * @param {string} repoDirAbs
 * @param {Map<string, { nodeId: string; file: string; name: string }>} markers
 * @param {Set<string>} changedSymbols
 * @returns {AffectedTestFile}
 */
function analyzeTestFile(ts, checker, ast, repoDirAbs, markers, changedSymbols) {
  const testFile = relPath(repoDirAbs, ast.fileName);
  /** @type {Set<any>} */
  const visited = new Set();
  /** @type {Map<string, { symbolKey: string; nodeId: string; file: string }>} */
  const markerHits = new Map();
  /** @type {Set<string>} */
  const changedHits = new Set();
  /** @type {Array<{ kind: string; origin: string; detail: string }>} */
  const unknownEdges = [];
  const inRepo = (/** @type {any} */ fileName) => fileName.startsWith(repoDirAbs + "/") && !fileName.includes("node_modules");
  const enqueue = (/** @type {any} */ symbol) => {
    const canonical = canonicalSymbol(ts, checker, symbol);
    if (visited.has(canonical)) return;
    visited.add(canonical);
    const declFile = declFileOf(ts, canonical);
    if (declFile === null || !inRepo(declFile)) return;
    const key = relPath(repoDirAbs, declFile) + "#" + canonical.getName();
    const marker = markers.get(key);
    if (markers.has(key) && marker !== undefined) {
      markerHits.set(key, { symbolKey: key, nodeId: marker.nodeId, file: marker.file });
    }
    if (changedSymbols.has(key)) changedHits.add(key);
    for (const decl of canonical.declarations ?? []) {
      const declSourceFile = decl.getSourceFile !== undefined ? decl.getSourceFile() : null;
      if (declSourceFile === null) continue;
      forEachIdentifier(ts, decl, (id) => {
        const inner = checker.getSymbolAtLocation(id);
        if (inner !== undefined && inner !== null) enqueue(inner);
      });
      if (inRepo(declSourceFile.fileName)) collectUnknownEdges(ts, decl, relPath(repoDirAbs, declSourceFile.fileName), unknownEdges);
    }
  };
  forEachIdentifier(ts, ast, (id) => {
    const symbol = checker.getSymbolAtLocation(id);
    if (symbol !== undefined && symbol !== null) enqueue(symbol);
  });
  collectUnknownEdges(ts, ast, testFile, unknownEdges);
  return {
    testFile,
    affected: markerHits.size > 0 || changedHits.size > 0,
    markerHits: [...markerHits.values()],
    changedHits: [...changedHits],
    unknownEdges,
    pendingIndependentChecker: unknownEdges.length > 0,
  };
}

/**
 * @param {any} ts
 * @param {TsCheckerW7} checker
 * @param {any} symbol
 * @returns {any}
 */
function canonicalSymbol(ts, checker, symbol) {
  let current = symbol;
  for (let depth = 0; depth < 32 && (current.flags & ts.SymbolFlags.Alias); depth++) {
    const next = checker.getAliasedSymbol(current);
    if (next === undefined || next === null || next === current) break;
    current = next;
  }
  return current;
}

/**
 * @param {any} ts
 * @param {any} symbol
 * @returns {string | null}
 */
function declFileOf(ts, symbol) {
  for (const decl of symbol.declarations ?? []) {
    const sourceFile = decl.getSourceFile !== undefined ? decl.getSourceFile() : null;
    if (sourceFile !== null) return sourceFile.fileName;
  }
  return null;
}

/**
 * @param {any} ts
 * @param {any} node
 * @param {(id: any) => void} visit
 */
function forEachIdentifier(ts, node, visit) {
  if (ts.isIdentifier(node)) visit(node);
  ts.forEachChild(node, /** @param {any} child */ (child) => forEachIdentifier(ts, child, visit));
}

/**
 * @param {any} ts
 * @param {any} node
 * @param {string} originFile
 * @param {Array<{ kind: string; origin: string; detail: string }>} out
 */
function collectUnknownEdges(ts, node, originFile, out) {
  if (ts.isImportCall(node) && node.arguments.length > 0) {
    const arg = node.arguments[0];
    if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
      out.push({ kind: "dynamic-import", origin: originFile, detail: node.getText() });
    }
  }
  if (ts.isElementAccessExpression(node) && node.argumentExpression !== undefined) {
    if (!ts.isStringLiteral(node.argumentExpression) && !ts.isNumericLiteral(node.argumentExpression)) {
      out.push({ kind: "computed-member", origin: originFile, detail: node.getText() });
    }
  }
  ts.forEachChild(node, /** @param {any} child */ (child) => collectUnknownEdges(ts, child, originFile, out));
}
