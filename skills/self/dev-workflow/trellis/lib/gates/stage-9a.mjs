// 0.16 门禁判据收回第一批：9a（执行计划检查）纯判据模块。
// 判据对象（规格报告 §4.2 9a 放行判据的可判项 + 盘点清单 9a 条）：
// sync-cases 前置（case 记录齐全且 schema 合法）、I8.14① caseId 三方一致（case 记录 ↔ CASE_META ↔ 代码标记）、
// I8.14② 每 it ≥1 断言调用、I8.14⑥ requirementIds 双向覆盖（每条已接住需求 ≥1 case ∧ 每条 case ≥1 需求）、
// 预估 = 协商终审认可值、标记清单与节点归属完备（nodeId 双向）、I8.16 非功能性分类完备、
// I8.15 scope 与 import 闭包一致（闭包数据由调用方传入；W7 未接线时登记为待接线）、
// I1.18 规模复核（full 档 ∧ 清单集空 = 红）、注释零（0.16 纪律）、I3.15 类型检查绿。
// 「独立检查者审断言是否证明需求」与 I8.15 闭包核属可判项外，登记待接线不阻断本批。
// 未就绪扫描器的调用抽象为 ctx.scanMarkers 可注入函数；未注入时走本模块轻量扫描兜底。

import { readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { scanCaseIdMarkers } from "../markers.mjs";
import { jsTsAdapter } from "../languages/js-ts.mjs";
import { createJudgement, listSourceFiles, asRecord, asString, asNumber, asArray, asStringArray, addCommentZeroCheck, typecheckCheck } from "./shared.mjs";

const TEST_FILE_NAME = /\.(test|spec)\.(ts|mts|js|mjs)$/;
const ASSERT_CALL = /\bassert(?:ion)?\s*\.\s*\w+\s*\(/g;
const IT_HEAD = /(?:^|\n)[ \t]*(?:it|test)\s*\(\s*["'`]([^"'`]+)["'`]/g;

/**
 * @typedef {Object} Stage9aContext
 * @property {string} repoDir 任务仓根目录。
 * @property {string[]} [planNodeIds] 定稿执行计划节点集（节点归属基准）。
 * @property {unknown[]} [caseRecords] sync-cases 生成的 case 记录。
 * @property {Record<string, unknown>} [caseMeta] CASE_META 元数据表（caseId → 条目）。
 * @property {Record<string, unknown>} [approvedMsByCaseId] 耗时协商终审认可值（caseId → 毫秒）。
 * @property {string[]} [requirementIds] 已接住需求全集。
 * @property {string} [tier] 交付档位（core / full；I1.18 规模复核）。
 * @property {unknown[]} [attackCards] 生效缺陷攻击清单（full 档 I1.18 核对象）。
 * @property {unknown[]} [nonFunctional] 非功能性子项视图（{ id, coveredByCaseIds?, waived?, waivedReason? }）。
 * @property {{ nodeIds?: unknown }} [importClosure] 测试 import 依赖闭包（W7 接线后传入）。
 * @property {((options: { repoDir: string }) => Promise<{ caseIds?: unknown; markerNodeIds?: unknown }> | { caseIds?: unknown; markerNodeIds?: unknown })} [scanMarkers] 清单扫描注入点（markers-scanner 未接线时的可注入替代；缺省走本模块轻量扫描兜底）。
 * @property {string} [typecheckCommand] 注入的类型检查命令。
 * @property {number} [typecheckTimeoutMs] 类型检查子进程墙钟预算。
 * @property {unknown} [inputFingerprint] 输入指纹。
 */

/**
 * gate 9a 纯判据：执行计划检查（先 sync-cases，后可判项全跑）。
 * @param {Stage9aContext} ctx
 * @returns {Promise<import("./shared.mjs").GateJudgement>}
 */
export async function judgeStage9a(ctx) {
  const j = createJudgement("9a");
  if (typeof ctx.repoDir !== "string" || ctx.repoDir.length === 0) {
    j.facility("inputs", "设施错误：ctx.repoDir 缺失，gate 9a 无法定位任务仓；恢复动作 = cli 接线传入任务仓根目录后重跑");
    return j.finish();
  }
  if (ctx.inputFingerprint !== undefined) j.facts.inputFingerprint = ctx.inputFingerprint;
  const caseRecordsRaw = asArray(ctx.caseRecords);
  if (caseRecordsRaw === null || caseRecordsRaw.length === 0) {
    j.facility("inputs", "设施错误：ctx.caseRecords 缺失或为空（规格 §4.2 第 1 项：9a 机器判据前必跑 sync-cases，case 记录是唯一生成链）；恢复动作 = 跑 sync-cases 生成 case 记录后重跑 gate 9a");
    return j.finish();
  }
  const planNodeIds = asStringArray(ctx.planNodeIds);
  if (planNodeIds === null || planNodeIds.length === 0) {
    j.facility("inputs", "设施错误：ctx.planNodeIds 缺失（定稿节点集——节点归属核基准）；恢复动作 = cli 接线传入执行计划节点集后重跑 gate 9a");
    return j.finish();
  }
  const requirementIds = asStringArray(ctx.requirementIds);
  if (requirementIds === null) {
    j.facility("inputs", "设施错误：ctx.requirementIds 缺失（已接住需求全集——I8.14⑥ 双向覆盖核基准）；恢复动作 = cli 接线传入后重跑 gate 9a");
    return j.finish();
  }
  const approvedMs = asRecord(ctx.approvedMsByCaseId);
  if (approvedMs === null) {
    j.facility("inputs", "设施错误：ctx.approvedMsByCaseId 缺失（耗时协商终审认可值——规格 §4.2 第 4 项每个 case 有认可值）；恢复动作 = 完成 7g / 7h 终审登记后重跑 gate 9a");
    return j.finish();
  }
  const caseMeta = asRecord(ctx.caseMeta);
  if (caseMeta === null) {
    j.facility("inputs", "设施错误：ctx.caseMeta 缺失（CASE_META 元数据表——I8.14① 三方一致核基准）；恢复动作 = 任务仓测试文件补 CASE_META 表后重跑 gate 9a");
    return j.finish();
  }
  const files = listSourceFiles(ctx.repoDir);
  const testFiles = files.filter((relPath) => TEST_FILE_NAME.test(basename(relPath)));
  j.facts.scannedFileCount = files.length;
  j.facts.testFileCount = testFiles.length;

  const records = [];
  for (let index = 0; index < caseRecordsRaw.length; index += 1) {
    const rec = asRecord(caseRecordsRaw[index]);
    const caseId = rec === null ? null : asString(rec.caseId);
    const requirementIdsOfCase = rec === null ? null : asStringArray(rec.requirementIds);
    const estimatedMs = rec === null ? null : asNumber(rec.estimatedMs);
    if (caseId === null || requirementIdsOfCase === null || estimatedMs === null) {
      j.add("sync-cases", "case 记录第 " + String(index + 1) + " 条 schema 非法（须含 caseId 字符串 / requirementIds 字符串数组 / estimatedMs 数字，I8.14）；恢复动作 = 修正 sync-cases 生成链后重跑 gate 9a", "红项", { kind: "case", id: caseId ?? "record-" + String(index + 1) });
      continue;
    }
    records.push({ caseId, requirementIds: requirementIdsOfCase, estimatedMs });
  }
  const recordIds = records.map((record) => record.caseId);

  const scan = await resolveMarkerScan(ctx);
  const codeCaseIds = scan.caseIds;
  const markerNodeIds = scan.markerNodeIds;
  checkCaseIdConsistency(j, recordIds, Object.keys(caseMeta), codeCaseIds);
  checkAssertionsPerIt(j, ctx.repoDir, testFiles);
  checkRequirementCoverage(j, records, requirementIds);
  checkApprovedEstimates(j, records, approvedMs);
  checkNodeAttribution(j, planNodeIds, markerNodeIds);
  checkNonFunctional(j, ctx.nonFunctional, recordIds);
  checkImportClosure(j, ctx.importClosure, planNodeIds);
  checkAttackCards(j, ctx.tier, ctx.attackCards);

  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}

/**
 * 清单扫描入口：ctx.scanMarkers 注入优先（对宿主已有清单 / 扫描结果做核对）；
 * 未注入走本模块轻量扫描兜底（caseId 标记扫测试文件；notImplemented 标记语句扫全部源文件）。
 * @param {Stage9aContext} ctx
 * @returns {Promise<{ caseIds: string[]; markerNodeIds: string[] }>}
 */
async function resolveMarkerScan(ctx) {
  const scanFn = ctx.scanMarkers;
  if (typeof scanFn === "function") {
    const scan = await scanFn({ repoDir: ctx.repoDir });
    const caseIds = asStringArray(scan.caseIds);
    const markerNodeIds = asStringArray(scan.markerNodeIds);
    return { caseIds: caseIds ?? [], markerNodeIds: markerNodeIds ?? [] };
  }
  const caseIds = [];
  for (const relPath of listSourceFiles(ctx.repoDir)) {
    if (!TEST_FILE_NAME.test(basename(relPath))) continue;
    const found = await scanCaseIdMarkers(readFileSync(join(ctx.repoDir, relPath), "utf8"), relPath);
    caseIds.push(...found.map((hit) => hit.caseId));
  }
  return { caseIds, markerNodeIds: scanMarkerNodeIdsLight(ctx.repoDir) };
}

/**
 * 轻量标记扫描兜底：按 js-ts 适配层 notImplementedPattern.statement 抽取 `throw notImplemented("<节点 id>")` 的节点 id。
 * @param {string} repoDir
 * @returns {string[]}
 */
function scanMarkerNodeIdsLight(repoDir) {
  const pattern = new RegExp(jsTsAdapter.notImplementedPattern.statement.source, "g");
  const ids = [];
  for (const relPath of listSourceFiles(repoDir)) {
    const sourceText = readFileSync(join(repoDir, relPath), "utf8");
    pattern.lastIndex = 0;
    let match = pattern.exec(sourceText);
    while (match !== null) {
      if (typeof match[2] === "string" && match[2].length > 0) ids.push(match[2]);
      match = pattern.exec(sourceText);
    }
  }
  return ids;
}

/**
 * I8.14① 三方一致：case 记录 ↔ CASE_META ↔ 代码 caseId 标记；缺向逐条列全（无损）。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {string[]} recordIds
 * @param {string[]} metaKeys
 * @param {string[]} codeCaseIds
 * @returns {void}
 */
function checkCaseIdConsistency(j, recordIds, metaKeys, codeCaseIds) {
  const recordSet = new Set(recordIds);
  const metaSet = new Set(metaKeys);
  const codeSet = new Set(codeCaseIds);
  const missingInMeta = recordIds.filter((caseId) => !metaSet.has(caseId));
  const missingInCode = recordIds.filter((caseId) => !codeSet.has(caseId));
  const missingInRecords = codeCaseIds.filter((caseId) => !recordSet.has(caseId)).filter((caseId, index, list) => list.indexOf(caseId) === index);
  j.facts["case-id-consistency"] = { recordCount: recordIds.length, metaCount: metaKeys.length, codeCount: codeCaseIds.length, missingInMeta, missingInCode, missingInRecords };
  if (missingInMeta.length > 0) {
    j.add("case-id-consistency", "caseId 未在 CASE_META 元数据表登记：" + missingInMeta.join(" / ") + "（I8.14① 三方一致）；恢复动作 = 测试文件 CASE_META 表补齐这些 caseId 后重跑 gate 9a", "红项", { kind: "case", id: missingInMeta[0] });
  }
  if (missingInCode.length > 0) {
    j.add("case-id-consistency", "caseId 无代码内标记（trellis-case 注释）：" + missingInCode.join(" / ") + "（I8.14① caseId 在代码内）；恢复动作 = 在对应测试骨架补 caseId 标记后重跑 gate 9a", "红项", { kind: "case", id: missingInCode[0] });
  }
  if (missingInRecords.length > 0) {
    j.add("case-id-consistency", "代码标记的 caseId 无 case 记录：" + missingInRecords.join(" / ") + "（I8.14① case 记录齐全）；恢复动作 = 跑 sync-cases 重建 case 记录后重跑 gate 9a", "红项", { kind: "case", id: missingInRecords[0] });
  }
}

/**
 * I8.14②：每 it ≥1 断言调用（轻量切块扫描：按 it/test 标题切块，块内数断言调用）。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {string} repoDir
 * @param {string[]} testFiles
 * @returns {void}
 */
function checkAssertionsPerIt(j, repoDir, testFiles) {
  /** @type {Array<{ file: string; title: string; assertionCalls: number }>} */
  const zeroBlocks = [];
  /** @type {Array<{ file: string; blockCount: number }>} */
  const perFile = [];
  for (const relPath of testFiles) {
    const sourceText = readFileSync(join(repoDir, relPath), "utf8");
    /** @type {Array<{ title: string; start: number }>} */
    const heads = [];
    IT_HEAD.lastIndex = 0;
    let match = IT_HEAD.exec(sourceText);
    while (match !== null) {
      heads.push({ title: match[1], start: match.index + match[0].length });
      match = IT_HEAD.exec(sourceText);
    }
    perFile.push({ file: relPath, blockCount: heads.length });
    for (let index = 0; index < heads.length; index += 1) {
      const end = index + 1 < heads.length ? heads[index + 1].start : sourceText.length;
      const body = sourceText.slice(heads[index].start, end);
      ASSERT_CALL.lastIndex = 0;
      const assertionCalls = (body.match(ASSERT_CALL) ?? []).length;
      if (assertionCalls === 0) zeroBlocks.push({ file: relPath, title: heads[index].title, assertionCalls });
    }
  }
  j.facts["assertion-per-it"] = { perFile, zeroBlocks };
  for (const block of zeroBlocks) {
    j.add("assertion-per-it", "it「" + block.title + "」回调零断言调用（I8.14② 每 it ≥1 断言，" + block.file + "）；恢复动作 = 为该测试补齐证明需求的断言调用后重跑 gate 9a", "红项", { kind: "case", id: block.file });
  }
}

/**
 * I8.14⑥ requirementIds 双向覆盖：每条 case ≥1 需求 ∧ 引用 ∈ 已接住需求 ∧ 每条已接住需求 ≥1 case。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Array<{ caseId: string; requirementIds: string[]; estimatedMs: number }>} records
 * @param {string[]} requirementIds
 * @returns {void}
 */
function checkRequirementCoverage(j, records, requirementIds) {
  const known = new Set(requirementIds);
  const covered = new Set();
  for (const record of records) {
    if (record.requirementIds.length === 0) {
      j.add("requirement-coverage", "case「" + record.caseId + "」requirementIds 为空（I8.14⑥ 每条 case ≥1 需求）；恢复动作 = 补登记该 case 证明的需求后重跑 gate 9a", "红项", { kind: "case", id: record.caseId });
      continue;
    }
    for (const requirementId of record.requirementIds) {
      covered.add(requirementId);
      if (!known.has(requirementId)) {
        j.add("requirement-coverage", "case「" + record.caseId + "」引用未接住需求「" + requirementId + "」（I8.14⑥）；恢复动作 = 核对需求清单与 case 归属后重跑 gate 9a", "红项", { kind: "case", id: record.caseId });
      }
    }
  }
  const uncovered = requirementIds.filter((requirementId) => !covered.has(requirementId));
  j.facts["requirement-coverage"] = { requirementCount: requirementIds.length, coveredCount: covered.size, uncovered };
  for (const requirementId of uncovered) {
    j.add("requirement-coverage", "已接住需求「" + requirementId + "」零 case（I8.14⑥ 双向覆盖破）；恢复动作 = 为该需求补 case 或修正 requirementIds 清单后重跑 gate 9a", "红项", { kind: "需求条目", id: requirementId });
  }
}

/**
 * 预估 = 协商终审认可值（规格 §4.2 第 4 项：每个 case 有认可值 estimatedMs）。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Array<{ caseId: string; requirementIds: string[]; estimatedMs: number }>} records
 * @param {Record<string, unknown>} approvedMs
 * @returns {void}
 */
function checkApprovedEstimates(j, records, approvedMs) {
  const mismatches = [];
  for (const record of records) {
    const approved = asNumber(approvedMs[record.caseId]);
    if (approved === null) {
      j.add("approved-estimate", "case「" + record.caseId + "」无协商终审认可值（每个 case 有认可值 estimatedMs）；恢复动作 = 完成 7g / 7h 终审登记后重跑 gate 9a", "红项", { kind: "case", id: record.caseId });
    } else if (approved !== record.estimatedMs) {
      mismatches.push({ caseId: record.caseId, approved, recorded: record.estimatedMs });
    }
  }
  j.facts["approved-estimate"] = { mismatches };
  for (const entry of mismatches) {
    j.add("approved-estimate", "case「" + entry.caseId + "」预估 " + String(entry.recorded) + "ms ≠ 协商终审认可值 " + String(entry.approved) + "ms；恢复动作 = 按终审认可值回写 case.estimatedMs 后重跑 gate 9a", "红项", { kind: "case", id: entry.caseId });
  }
}

/**
 * 标记清单与节点归属完备（规格 §4.2 六判据-b）：标记 nodeId ⊆ 执行计划节点集 ∧ 每节点 ≥1 骨架标记。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {string[]} planNodeIds
 * @param {string[]} markerNodeIds
 * @returns {void}
 */
function checkNodeAttribution(j, planNodeIds, markerNodeIds) {
  const markerSet = new Set(markerNodeIds);
  const planSet = new Set(planNodeIds);
  const strayMarkers = [...new Set(markerNodeIds)].filter((nodeId) => !planSet.has(nodeId));
  const uncoveredNodes = planNodeIds.filter((nodeId) => !markerSet.has(nodeId));
  j.facts["node-attribution"] = { markerCount: markerNodeIds.length, strayMarkers, uncoveredNodes };
  for (const nodeId of strayMarkers) {
    j.add("node-attribution", "骨架标记 nodeId「" + nodeId + "」不在执行计划节点集（节点归属核）；恢复动作 = 核对预声明节点集与标记后重跑 gate 9a", "红项", { kind: "节点", id: nodeId });
  }
  for (const nodeId of uncoveredNodes) {
    j.add("node-attribution", "执行计划节点「" + nodeId + "」无骨架标记（标记清单与节点归属不完备，§4.2 六判据-b）；恢复动作 = 为该节点骨架补 throw notImplemented(\"" + nodeId + "\") 标记后重跑 gate 9a", "红项", { kind: "节点", id: nodeId });
  }
}

/**
 * I8.16 非功能性分类完备：每子项 有 case 覆盖 或 有带理由的不验登记。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {unknown} nonFunctionalRaw
 * @param {string[]} recordIds
 * @returns {void}
 */
function checkNonFunctional(j, nonFunctionalRaw, recordIds) {
  const entriesRaw = asArray(nonFunctionalRaw);
  if (entriesRaw === null) {
    j.facts["non-functional"] = { checkSkipped: "未提供非功能性子项清单——I8.16 分类完备核不适用（cli 接线补齐）" };
    return;
  }
  const caseSet = new Set(recordIds);
  const uncovered = [];
  for (const raw of entriesRaw) {
    const rec = asRecord(raw);
    if (rec === null) continue;
    const id = asString(rec.id);
    if (id === null) continue;
    const coveredByCaseIds = asStringArray(rec.coveredByCaseIds) ?? [];
    const waivedReason = asString(rec.waivedReason);
    const hasCoverage = coveredByCaseIds.length > 0 && coveredByCaseIds.every((caseId) => caseSet.has(caseId));
    const hasWaiver = rec.waived === true && waivedReason !== null && waivedReason.trim() !== "";
    if (!hasCoverage && !hasWaiver) uncovered.push(id);
  }
  j.facts["non-functional"] = { entryCount: entriesRaw.length, uncovered };
  for (const id of uncovered) {
    j.add("non-functional", "非功能性子项「" + id + "」既无 case 覆盖也无带理由的不验登记（I8.16 分类完备）；恢复动作 = 补 case 引用（coveredByCaseIds）或登记不验理由（waived + waivedReason）后重跑 gate 9a", "红项", { kind: "case", id });
  }
}

/**
 * I8.15 scope 与测试 import 闭包一致：闭包数据由调用方传入（W7 依赖闭包）；未传入 = 登记待接线。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {{ nodeIds?: unknown } | undefined} importClosure
 * @param {string[]} planNodeIds
 * @returns {void}
 */
function checkImportClosure(j, importClosure, planNodeIds) {
  const closure = importClosure === undefined ? null : asRecord(importClosure);
  if (closure === null) {
    j.facts["import-closure"] = { checkSkipped: "W7 依赖闭包未接线——I8.15 scope 与测试 import 闭包一致核待接线（可判项外，不阻断本批）" };
    return;
  }
  const closureNodeIds = asStringArray(closure.nodeIds) ?? [];
  const planSet = new Set(planNodeIds);
  const outside = closureNodeIds.filter((nodeId) => !planSet.has(nodeId));
  j.facts["import-closure"] = { closureNodeIds, outside };
  for (const nodeId of outside) {
    j.add("import-closure", "测试 import 闭包引用节点「" + nodeId + "」不在执行计划节点集（I8.15 scope 与闭包一致）；恢复动作 = 核对 scope 与依赖闭包派生后重跑 gate 9a", "红项", { kind: "节点", id: nodeId });
  }
}

/**
 * I1.18 规模复核：full 档 ∧ 生效缺陷攻击清单为空 = 红；core 档与未提供档位不适用。
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {string | undefined} tier
 * @param {unknown} attackCardsRaw
 * @returns {void}
 */
function checkAttackCards(j, tier, attackCardsRaw) {
  if (tier === "full") {
    const attackCards = asArray(attackCardsRaw);
    const empty = attackCards === null || attackCards.length === 0;
    j.facts["attack-cards"] = { tier, count: attackCards === null ? 0 : attackCards.length };
    if (empty) {
      j.add("attack-cards", "full 档但生效缺陷攻击清单为空（I1.18 规模复核）；恢复动作 = 补登记缺陷攻击清单或经规模复核降档后重跑 gate 9a", "红项", { kind: "需求条目", id: "attackCards" });
    }
    return;
  }
  j.facts["attack-cards"] = { tier: tier ?? "（未提供）", checkSkipped: "非 full 档——I1.18 清单集空核不适用" };
}
