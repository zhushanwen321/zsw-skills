// W7 工作包：测试判定引擎——依赖闭包 + 四类测试判定 + 设计期执行记录（规格 §0.5 A、§3.1.2 附注、§5.6 合同矩阵第 1/4/5/6 条）。
// 职责四件：①computeAffectedTests 用 typescript 包 Program/TypeChecker 做符号传递引用闭包（别名 import、
// re-export 链、共享 helper 间接调用都还原到声明符号），圈出「引用改动符号」与「引用未实现标记骨架符号」的测试；
// 动态分派（非字面量 import / 非字面量索引访问）标 unknownEdges 并纳入待独立检查者列表，不默认归入未涉及回归。
// ②parseRunnerEvents 解析 node --test 的 TAP 结构化输出为逐测试记录。reporter 选型实测依据（Node v24.11.1）：
// --test-reporter=json 在 v24 已移除（传入即按自定义 reporter 包名 import 而失败），tap 是 node 原生稳定
// 结构化格式；错误对象的 code / name / failureType / location 由 node:test 序列化进 TAP YAML 块，本模块按
// 真实输出样例核对后解析，不解析自由文案。③classifyTestRun 按四类规则逐条判定并给整体结论。
// ④buildDesignTestRunRecord 造设计期测试执行记录合法对象（字段对齐规格 §0.5 A；schema/ 目录无本记录类型的
// schema 名：gate-record.json 是门禁记录、case-attempt.json 是 case 执行记录，都不是它；落盘归后续接线工作包）。
// 与语言适配层的分工：jsTsAdapter.parseTestReport 面向 runner 配置的通用解析；本模块面向判定所需的记录形状
// （failureCode / file / fileLevelWrapper）与四类判定，node:test 通道。
// 改动符号集口径：sourceFiles 是本次改动骨架文件集，集合内全部顶层具名声明按改动符号计；逐符号的签名级
// diff 归结构对比工作包，本模块按文件级粒度圈定，不重算基线 diff。

import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { jsTsAdapter, resolveTypescript } from "./languages/js-ts.mjs";
import { classifyTestTitle } from "./markers-scanner.mjs";
import { NOT_IMPLEMENTED_CODE, NOT_IMPLEMENTED_MESSAGE_PREFIX } from "../runtime/js-ts.mjs";

/** node:test 的 TAP 通道是本模块唯一解析通道（选型依据见文件头） */
const NODE_TEST_RUNNER = "node:test";

/** 测试文件名形态（文件级包装记录识别：node --test 对空文件 / 全被 name-pattern 过滤的文件发文件名标题记录） */
const TEST_FILE_TITLE = /\.(test|spec)\.(ts|mts|js|mjs)$/;

/**
 * 逐测试记录（parseRunnerEvents 产出；classifyTestRun 消费）。
 * @typedef {object} RunnerTestRecord
 * @property {string} title 测试标题（runner 收集的完整标题）
 * @property {boolean} pass 是否通过
 * @property {boolean} skipped 是否跳过（SKIP / TODO 指令都算未执行）
 * @property {string | null} skipReason 跳过理由（TAP 指令携带时取到）
 * @property {boolean} todo 是否 todo 指令
 * @property {string | null} failureCode 失败错误码（YAML code 字段；导入失败时用崩溃 trace 里的底层码细化）
 * @property {string | null} failureName 失败错误名（YAML name 字段）
 * @property {string | null} failureType node:test 失败类型（testCodeFailure / hookFailed / testTimeoutFailure 等）
 * @property {string | null} failureKind 失败类别判定：notImplemented / assertionFailure / timeout / hookFailure / importError / executionError
 * @property {string} failureMessage 失败信息（YAML error 字段，含多行块）
 * @property {string | null} file 测试文件（YAML location 去行列，或 options.file 兜底）
 * @property {boolean} fileLevelWrapper 文件级包装记录（标题是测试文件名的整文件收集结果）
 * @property {boolean} suite 套件级记录（describe 本体失败时保留，pass 的套件不产出记录）
 */

/**
 * parseRunnerEvents 结果。
 * @typedef {object} RunnerEvents
 * @property {"node:test"} runner
 * @property {"tap"} format
 * @property {RunnerTestRecord[]} tests 逐测试记录（不含 pass 的套件与 pass 的文件级包装）
 * @property {{ tests: number; pass: number; fail: number; skipped: number; todo: number; cancelled: number }} stats TAP 末尾统计注释
 */

/**
 * 解析 node --test 的 TAP 结构化输出为逐测试记录。
 * 未实现失败经 failureCode === "TRELLIS_NOT_IMPLEMENTED" 与普通 AssertionError / 超时 / 导入失败区分
 * （assert.throws 内被拦下的未实现错误经 failureMessage 含错误码识别——错误名 code 均为受控常量，不解析文案）。
 * @param {string} rawOutput runner 标准输出原文（TAP 全文）
 * @param {{ runner: string; file?: string }} options runner 声明；file 兜底归属文件（location 缺失的记录用它）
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
 * TAP YAML 详情块字段（not ok / ok 行之后 `  ---` 到 `  ...` 的结构化字段）。
 * @typedef {object} TapYamlDetailW7
 * @property {string | null} code
 * @property {string | null} name
 * @property {string | null} failureType
 * @property {string | null} location
 * @property {string | null} yamlType 记录类型（test / suite）
 * @property {string} errorText error 字段（行内引号值或多行块）
 * @property {number} nextLineIndex
 */

/**
 * 收集 TAP YAML 详情块结构化字段；字段由 node:test 从错误对象属性序列化而得。
 * @param {string[]} lines
 * @param {number} from not ok / ok 行的下一行下标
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
 * 解析标题行的 SKIP / TODO 指令后缀（`# SKIP`、`# SKIP <理由>`、`# TODO`）。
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
 * 由 ok/not ok 行与 YAML 详情构造逐测试记录；文件级包装记录按标题是测试文件名识别
 * （空文件与全被 name-pattern 过滤的文件由 node --test 发文件名标题的整文件记录）。
 * @param {boolean} pass
 * @param {string} titleAndDirective
 * @param {TapYamlDetailW7} detail
 * @param {string} traceText 本记录之前的崩溃 trace 行（导入失败等整文件失败的底层错误码来源）
 * @param {string | undefined} fallbackFile options.file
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
 * 从崩溃 trace（`# ` 注释行）提取底层错误码：整文件加载失败时 YAML 里只有通用 ERR_TEST_FAILURE，
 * 真实码（ERR_MODULE_NOT_FOUND 等）在 trace 行的 `Error [CODE]` 形态里。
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
 * 失败类别判定：未实现 code → notImplemented；断言 → assertionFailure；超时 / 钩子 / 导入失败 → 各自类别；其余 → executionError。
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
 * YAML location（`<文件>:<行>:<列>`）取文件路径。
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
 * 四类测试分类条目（调用方经 classifyTestTitle 前缀解析 + computeAffectedTests 闭包圈定后传入；
 * 未列条目的记录按标题前缀解析，再缺省按既有回归处理）。
 * @typedef {object} TestClassification
 * @property {string} title 测试标题（与 runner 记录标题精确相等）
 * @property {string} [file] 文件（同标题多文件时消歧）
 * @property {"behavior" | "structure" | "expected-failure" | "unwrapped-regression" | "regression"} category 类别；regression = 无前缀缺省既有回归
 * @property {string[]} [expectedErrorCodes] 预期异常规格声明的业务错误码（CASE_META / 测试声明提取）
 * @property {string} [skipReason] 设计内显式跳过的登记理由（仅未圈入回归 / 既有回归有意义）
 */

/**
 * classifyTestRun 逐测试判定行。
 * @typedef {object} TestVerdictRow
 * @property {string} title
 * @property {string | null} file
 * @property {string} category
 * @property {boolean} pass
 * @property {boolean} skipped
 * @property {string | null} failureCode
 * @property {string | null} failureKind
 * @property {string | null} failedNodeId 从失败信息恢复的未实现节点 id（仅未实现失败有值）
 * @property {string} verdict 判定值域见文件头六种结果：expectedNotImplementedRed / implementedEarlyViolation / unexpectedRed / qualifiedGreen / designStructureViolation / expectedBusinessFailure / fakePassBlocked / skipViolation / registeredSkipOk / regressionViolation
 * @property {boolean} qualified 是否合格
 * @property {"设计" | "设施/配置"} accountability 归责（非预期红与违规归设计；零收集归设施/配置）
 * @property {string} reason 判定理由（可操作，指向成因）
 */

/**
 * 四类规则判定（规格 §0.5 A 六种结果）：
 * 行为规格：未实现红 = 设计期合格；提前绿 = 设计期违规；断言 / 超时 / 导入 / 钩子失败 = 非预期红。
 * 结构规格：绿 = 合格；红 = 设计结构违规。预期异常规格：业务错误码红 = 合格；未实现错误 = 假通过被拦不合格。
 * 未圈入回归 / 既有回归：绿 = 合格；显式跳过带登记理由 = 合格；红或无理由跳过 = 违规。
 * @param {RunnerEvents | RunnerTestRecord[]} runnerEvents parseRunnerEvents 结果或逐测试记录数组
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
 * 分类条目匹配：title 精确相等；条目带 file 时按 file 消歧。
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
 * 单条记录判定（四类规则；跳过一律先判——改动处跳过不是绿）。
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
 * 记录是否携带未实现证据：failureCode 直接是未实现码（裸 throw），或失败信息含该码
 * （assert.throws 的验证函数不认未实现错误时，node:test 把「收到的错误」序列化进失败信息）。
 * @param {RunnerTestRecord} record
 * @returns {boolean}
 */
function isNotImplementedEvidence(record) {
  if (record.failureCode === NOT_IMPLEMENTED_CODE) return true;
  return typeof record.failureMessage === "string" && record.failureMessage.includes(NOT_IMPLEMENTED_CODE);
}

/**
 * 失败信息恢复未实现节点 id（runtime 助手的受控 message 前缀「not implemented: <节点 id>」）。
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
 * 失败类别对应的非预期红理由（超时 / 钩子 / 导入失败单独点名，其余按断言或执行错误说明）。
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
 * 预期异常规格的业务错误码匹配：优先取声明的错误码集合，其次取业务码正则，两者都缺时按
 * 「码形态推定」——非 node 基础设施前缀（ERR_）且非未实现码的失败码推定为业务码。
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
 * 期望标题与实收记录对账，缺的列未收集（设施/配置类——收不到说明选择命令或收集配置有误，不冒充红绿证据）。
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
 * 设计期测试执行记录（规格 §0.5 A 字段：提交号、候选 id、caseId、收集到的测试标题、是否跳过、
 * 失败节点 id、失败类别、runner 退出码；逐测试行补判定结论）。只造合法对象，不落盘。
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
 * 本模块本地适配的 typescript 形状：在适配层 TsApi 最小形状上补闭包用入口（适配层未锁这些入口，
 * 不改适配层契约；实际安装的 typescript 包均提供）。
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
 * 依赖闭包结果（逐测试文件）。
 * @typedef {object} AffectedTestFile
 * @property {string} testFile 仓内相对路径
 * @property {boolean} affected 是否引用改动符号或未实现标记骨架符号
 * @property {Array<{ symbolKey: string; nodeId: string; file: string }>} markerHits 命中的骨架标记符号
 * @property {string[]} changedHits 命中的改动符号键（`相对路径#符号名`）
 * @property {Array<{ kind: string; origin: string; detail: string }>} unknownEdges 静态解析不了的动态分派边
 * @property {boolean} pendingIndependentChecker 存在 unknownEdges 时为真，进待独立检查者列表
 */

/**
 * 符号传递引用闭包圈定改动处测试（规格 §3.1.2 附注）：从测试文件（含钩子）全部标识符出发，
 * 经 TypeChecker 符号解析（别名 import / re-export 链经 getAliasedSymbol 还原）沿声明体传递闭包到声明，
 * 闭包内命中改动符号集或未实现标记符号集的测试属改动处。
 * @param {string} repoDir 任务仓根目录
 * @param {{ baselineCommit: string; sourceFiles: string[]; testsFiles: string[]; tsConfigPath?: string }} options
 *   sourceFiles = 本次改动骨架文件集（新增或修改；集合内顶层具名声明按改动符号计）；
 *   testsFiles = 待圈定的测试文件；tsConfigPath 提供时用其编译选项与文件清单建 Program。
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
 * 登记一个改动文件的顶层具名声明为改动符号；函数形态声明按「首条语句为 throw notImplemented(字符串字面量)」
 * 识别骨架标记（与扫描器同判据），标记符号带节点 id。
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
 * 顶层具名声明枚举：函数、变量（函数 / 箭头初始化）、类（含成员方法与访问器）、接口 / 类型别名 / 枚举。
 * 返回 [名字节点, 声明节点] 对。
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
 * 骨架标记识别：函数体首条语句为 `throw notImplemented("<节点 id>")`（与扫描器「首条无条件语句」判据一致；
 * 构造器与箭头初始化同样按首语句识别）。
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
 * 分析单个测试文件：全文件标识符（含钩子与测试回调）作种子，沿仓内声明体传递闭包；
 * 测试文件与途经声明体里的非字面量 import() 与非字面量索引访问标 unknownEdges。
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
 * 别名链还原（import 重命名、re-export 链）：循环 getAliasedSymbol 到非别名符号，32 层防循环引用。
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
 * 符号首个带源文件声明的文件路径。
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
 * 递归遍历子树全部标识符。
 * @param {any} ts
 * @param {any} node
 * @param {(id: any) => void} visit
 */
function forEachIdentifier(ts, node, visit) {
  if (ts.isIdentifier(node)) visit(node);
  ts.forEachChild(node, /** @param {any} child */ (child) => forEachIdentifier(ts, child, visit));
}

/**
 * 动态分派边收集：非字面量 import() 与非字面量索引访问（静态解析不了的调用边，交独立检查者核对）。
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
