
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { scanCaseIdMarkers } from "../markers.mjs";
import { checkNodeOwnership, declarePreNodes, scanMarkers, snapshotMarkerInventory } from "../markers-scanner.mjs";
import { classifyTestRun, computeAffectedTests, parseRunnerEvents } from "../test-verdict.mjs";
import { ALGORITHM_VERSION, buildStructureRep, frozenSkeletonHash, skeletonTreeHash, structureHash } from "../structure-rep.mjs";
import { writeDesignBaseline } from "../design-baseline.mjs";
import { jsTsAdapter, resolveTypescript } from "../languages/js-ts.mjs";
import { createJudgement, gitHeadOf, listSourceFiles, quoteShellArg, runCommandLimited, asRecord, asString, asNumber, asArray, asStringArray, addCommentZeroCheck, typecheckCheck } from "./shared.mjs";

const TEST_FILE_NAME = /\.(test|spec)\.(ts|mts|js|mjs)$/;
const ASSERT_CALL = /\bassert(?:ion)?\s*\.\s*\w+\s*\(/g;
const IT_HEAD = /(?:^|\n)[ \t]*(?:it|test)\s*\(\s*["'`]([^"'`]+)["'`]/g;

/**
 * @typedef {Object} Stage9aContext
 * @property {string} repoDir
 * @property {string[]} [planNodeIds]
 * @property {Array<string | { id: string; title?: string; declares?: { types?: string[]; schemas?: string[]; tables?: string[] } }>} [preNodes]
 * @property {unknown[]} [caseRecords]
 * @property {Record<string, unknown>} [caseMeta]
 * @property {Record<string, unknown>} [approvedMsByCaseId]
 * @property {string[]} [requirementIds]
 * @property {string} [tier]
 * @property {unknown[]} [attackCards]
 * @property {unknown[]} [nonFunctional]
 * @property {{ nodeIds?: unknown }} [importClosure]
 * @property {((options: { repoDir: string }) => Promise<{ caseIds?: unknown; markerNodeIds?: unknown }> | { caseIds?: unknown; markerNodeIds?: unknown })} [scanMarkers]
 * @property {string} [typecheckCommand]
 * @property {number} [typecheckTimeoutMs]
 * @property {unknown} [inputFingerprint]
 * @property {string} [runDir]
 * @property {{ runnerEvents?: unknown; events?: unknown }} [testRun]
 * @property {number} [testRunTimeoutMs]
 * @property {string[]} [changedFiles]
 * @property {{ ok?: unknown; problems?: unknown }} [syncDryRun]
 */

/**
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
  checkSyncDryRun(j, ctx);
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

  const scan = await resolveMarkerScan(ctx, files, testFiles);
  const codeCaseIds = scan.caseIds;
  const markerNodeIds = scan.markerNodeIds;
  checkCaseIdConsistency(j, recordIds, Object.keys(caseMeta), codeCaseIds);
  checkAssertionsPerIt(j, ctx.repoDir, testFiles);
  checkRequirementCoverage(j, records, requirementIds);
  checkApprovedEstimates(j, records, approvedMs);
  if (scan.scanResult === null) {
    checkNodeAttribution(j, planNodeIds, markerNodeIds);
  } else {
    checkNodeOwnershipReal(j, scan.scanResult, Array.isArray(ctx.preNodes) && ctx.preNodes.length > 0 ? ctx.preNodes : planNodeIds);
  }
  checkNonFunctional(j, ctx.nonFunctional, recordIds);
  checkImportClosure(j, ctx.importClosure, planNodeIds);
  checkAttackCards(j, ctx.tier, ctx.attackCards);

  const headResult = await gitHeadOf(ctx.repoDir);
  const head = headResult.ok && typeof headResult.head === "string" ? headResult.head : null;
  await recordMarkerSnapshot(j, ctx, scan.scanResult, head);
  await judgeTestVerdict(j, ctx, testFiles, head);
  await recordStructureBaseline(j, ctx, files, head);

  addCommentZeroCheck(j, ctx.repoDir, files);
  await typecheckCheck(j, ctx, ctx.repoDir, files);
  return j.finish();
}

/** @typedef {Awaited<ReturnType<typeof scanMarkers>>} MarkerScanResult */

/**
 * @param {Stage9aContext} ctx
 * @param {string[]} files
 * @param {string[]} testFiles
 * @returns {Promise<{ caseIds: string[]; markerNodeIds: string[]; scanResult: MarkerScanResult | null }>}
 */
async function resolveMarkerScan(ctx, files, testFiles) {
  const scanFn = ctx.scanMarkers;
  if (typeof scanFn === "function") {
    const scan = await scanFn({ repoDir: ctx.repoDir });
    const caseIds = asStringArray(scan.caseIds);
    const markerNodeIds = asStringArray(scan.markerNodeIds);
    return { caseIds: caseIds ?? [], markerNodeIds: markerNodeIds ?? [], scanResult: null };
  }
  const scanResult = await scanMarkers(ctx.repoDir, { filePaths: files });
  const caseIds = [];
  for (const relPath of testFiles) {
    const found = await scanCaseIdMarkers(readFileSync(join(ctx.repoDir, relPath), "utf8"), relPath);
    caseIds.push(...found.map((hit) => hit.caseId));
  }
  return { caseIds, markerNodeIds: scanResult.markers.map((marker) => marker.nodeId), scanResult };
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {MarkerScanResult} scanResult
 * @param {Array<string | { id: string; title?: string; declares?: { types?: string[]; schemas?: string[]; tables?: string[] } }> | string[]} ownershipEntries
 * @returns {void}
 */
function checkNodeOwnershipReal(j, scanResult, ownershipEntries) {
  let ownership;
  try {
    ownership = checkNodeOwnership(scanResult, declarePreNodes(ownershipEntries));
  } catch (cause) {
    j.facility("node-attribution", "设施错误（退出码 2）：节点预声明集核失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 核对执行计划节点集（id 非空且无重复）后重跑 gate 9a");
    return;
  }
  j.facts["node-attribution"] = {
    markerCount: scanResult.markers.length,
    ok: ownership.ok,
    nodeStatuses: ownership.nodeStatuses,
    unknownMarkers: ownership.unknownMarkers.map((marker) => ({ file: marker.file, line: marker.line, symbol: marker.symbol, nodeId: marker.nodeId })),
  };
  for (const error of ownership.errors) {
    j.add("node-attribution", error.message, "红项", { kind: "节点", id: error.nodeId });
  }
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Stage9aContext} ctx
 * @returns {void}
 */
function checkSyncDryRun(j, ctx) {
  const dryRun = asRecord(ctx.syncDryRun);
  if (dryRun === null) {
    j.facts["sync-dry-run"] = { checkSkipped: "未注入 syncCases 预演结果（cli 接线在 gate 9a 前自动预演）" };
    return;
  }
  const problems = asArray(dryRun.problems)?.filter((entry) => typeof entry === "string") ?? [];
  const ok = dryRun.ok === true && problems.length === 0;
  j.facts["sync-dry-run"] = { ok, problems, plannedWriteCount: dryRun.plannedWriteCount, writtenCount: dryRun.writtenCount };
  if (!ok) {
    j.add("sync-cases", "sync-cases 预演判红（" + String(problems.length) + " 条，规格 §4.2 第 1 项 9a 前必跑 sync-cases）：" + problems.join("；") + "；恢复动作 = 修正 CASE_META / 终审预估 / case 记录后重跑 sync-cases 再重跑 gate 9a", "红项", { kind: "case", id: "sync-cases" });
  }
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Stage9aContext} ctx
 * @param {MarkerScanResult | null} scanResult
 * @param {string | null} head
 * @returns {Promise<void>}
 */
async function recordMarkerSnapshot(j, ctx, scanResult, head) {
  if (scanResult === null) {
    j.facts["marker-snapshot"] = { checkSkipped: "ctx.scanMarkers 注入通道——清单快照由注入方落盘" };
    return;
  }
  const snapshot = { ...snapshotMarkerInventory(scanResult), capturedAt: new Date().toISOString(), head, excludedFiles: scanResult.excludedFiles };
  if (typeof ctx.runDir === "string" && ctx.runDir.length > 0) {
    const snapshotPath = join(ctx.runDir, "snapshots", "marker-inventory-9a.json");
    mkdirSync(join(ctx.runDir, "snapshots"), { recursive: true });
    writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    j.facts["marker-snapshot"] = { snapshotPath, markerCount: scanResult.markers.length, head };
  } else {
    j.facts["marker-snapshot"] = { snapshotPath: null, snapshot };
  }
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Stage9aContext} ctx
 * @param {string[]} testFiles
 * @param {string | null} head
 * @returns {Promise<void>}
 */
async function judgeTestVerdict(j, ctx, testFiles, head) {
  if (testFiles.length === 0) {
    j.facts.testVerdict = { checkSkipped: "仓内无规格测试文件（*.test.* / *.spec.*）——四类测试试跑不适用" };
    return;
  }
  /** @type {import("../test-verdict.mjs").RunnerEvents | import("../test-verdict.mjs").RunnerTestRecord[] | null} */
  let events = null;
  /** @type {Record<string, unknown> | null} */
  let runInfo = null;
  let source = "";
  const provided = asRecord(ctx.testRun);
  if (provided !== null) {
    const runnerEvents = provided.runnerEvents !== undefined ? provided.runnerEvents : provided.events;
    if (Array.isArray(runnerEvents)) {
      events = /** @type {import("../test-verdict.mjs").RunnerTestRecord[]} */ (runnerEvents);
      source = "ctx.testRun";
    } else if (runnerEvents !== null && typeof runnerEvents === "object" && Array.isArray(/** @type {{ tests?: unknown }} */ (runnerEvents).tests)) {
      events = /** @type {import("../test-verdict.mjs").RunnerEvents} */ (runnerEvents);
      source = "ctx.testRun";
    }
  }
  if (events === null) {
    const command = "env -u NODE_TEST_CONTEXT node --test --test-reporter=tap " + testFiles.map(quoteShellArg).join(" ");
    const timeoutMs = typeof ctx.testRunTimeoutMs === "number" && Number.isFinite(ctx.testRunTimeoutMs) && ctx.testRunTimeoutMs > 0 ? ctx.testRunTimeoutMs : 8000;
    const run = await runCommandLimited({ command, cwd: ctx.repoDir, timeoutMs });
    runInfo = { command, exitCode: run.exitCode, wallMs: run.wallMs, timedOut: run.timedOut };
    if (run.facilityError) {
      j.facts.testVerdict = { source: "spawn", ...runInfo, stderr: run.stderr };
      j.facility("test-verdict", "设施错误（退出码 2）：四类测试试跑失败（" + run.message + "，command=" + command + "）；恢复动作 = 核对 node --test 可用与测试文件在场后重跑 gate 9a");
      return;
    }
    try {
      events = parseRunnerEvents(run.stdout, { runner: "node:test" });
    } catch (cause) {
      j.facts.testVerdict = { source: "spawn", ...runInfo, stdout: run.stdout, stderr: run.stderr };
      j.facility("test-verdict", "设施错误（退出码 2）：node --test 输出解析失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 确认 runner 输出 TAP（--test-reporter tap）后重跑 gate 9a");
      return;
    }
    source = "spawn";
  }
  const classification = classifyTestRun(events);
  /** @type {Record<string, unknown> | undefined} */
  let affected;
  const changedFiles = collectChangedFiles(ctx);
  if (changedFiles.length > 0) {
    try {
      const baselineCommit = typeof head === "string" && head.length > 0 ? head : "";
      const computed = computeAffectedTests(ctx.repoDir, { baselineCommit, sourceFiles: changedFiles, testsFiles: testFiles });
      affected = {
        changedSymbolCount: computed.changedSymbolCount,
        markerCount: computed.markerCount,
        missingFiles: computed.missingFiles,
        pendingIndependentChecker: computed.pendingIndependentChecker,
        tests: computed.tests.map((entry) => ({ testFile: entry.testFile, affected: entry.affected, changedHits: entry.changedHits, markerHits: entry.markerHits.length })),
      };
    } catch (cause) {
      j.facility("test-verdict", "设施错误（退出码 2）：改动范围测试圈定失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 核对改动文件集与测试文件在场后重跑 gate 9a");
      return;
    }
  }
  j.facts.testVerdict = {
    source,
    run: runInfo,
    summary: classification.summary,
    overall: classification.overall,
    tests: classification.tests,
    uncollected: classification.uncollected,
    zeroCollection: classification.zeroCollection,
    affected,
  };
  for (const entry of classification.zeroCollection) {
    j.facility("test-verdict", "设施错误（退出码 2）：" + entry.reason + "；恢复动作 = 核对 runner 收集配置与测试文件名后重跑 gate 9a");
  }
  for (const entry of classification.uncollected) {
    j.add("test-verdict", "期望测试未被 runner 收集（" + entry.title + (entry.file !== null ? " @ " + entry.file : "") + "，类别 " + entry.kind + "）；恢复动作 = 修测试文件 / 单选命令使 runner 收集到该测试后重跑 gate 9a", "红项", { kind: "case", id: entry.file ?? entry.title });
  }
  for (const row of classification.tests) {
    if (row.qualified) continue;
    j.add("test-verdict", "四类测试判定不合格（" + row.category + "「" + row.title + "」verdict=" + row.verdict + "，" + (row.file ?? "文件未知") + "）：" + row.reason + "；恢复动作 = 按判定理由修正测试 / 实现后重跑 gate 9a", "红项", { kind: "case", id: row.file ?? row.title });
  }
}

/**
 * @param {Stage9aContext} ctx
 * @returns {string[]}
 */
function collectChangedFiles(ctx) {
  const direct = asStringArray(ctx.changedFiles);
  if (direct !== null) return direct;
  const fingerprint = asRecord(ctx.inputFingerprint);
  if (fingerprint === null || !Array.isArray(fingerprint.changedFiles)) return [];
  /** @type {string[]} */
  const paths = [];
  for (const entry of fingerprint.changedFiles) {
    const record = asRecord(entry);
    const filePath = record === null ? null : asString(record.path);
    if (filePath !== null) paths.push(filePath);
  }
  return paths;
}

/**
 * @param {import("./shared.mjs").GateJudgementCollector} j
 * @param {Stage9aContext} ctx
 * @param {string[]} files
 * @param {string | null} head
 * @returns {Promise<void>}
 */
async function recordStructureBaseline(j, ctx, files, head) {
  try {
    const bundle = resolveTypescript(ctx.repoDir);
    const tsVersion = typeof bundle.ts.version === "string" ? bundle.ts.version : "";
    /** @type {Record<string, string>} */
    const structureHashes = {};
    /** @type {Record<string, string>} */
    const slices = {};
    for (const relPath of files) {
      const sourceText = readFileSync(join(ctx.repoDir, relPath), "utf8");
      slices[relPath] = sourceText;
      structureHashes[relPath] = structureHash(buildStructureRep(sourceText, relPath, { ts: bundle.ts, version: tsVersion })).hash;
    }
    const sortedPaths = [...files].sort();
    const treeHash = createHash("sha256").update([ALGORITHM_VERSION, ...sortedPaths.map((relPath) => structureHashes[relPath])].join("\n")).digest("hex");
    /** @type {Record<string, string>} */
    const candidateTreeHashes = {};
    const candidateIds = [...new Set(sortedPaths.map((relPath) => jsTsAdapter.candidateSuffixPattern.parseFileName(relPath, []).candidateId).filter((candidateId) => candidateId !== null))];
    for (const candidateId of candidateIds) {
      candidateTreeHashes[candidateId] = skeletonTreeHash(slices, candidateId, { ts: bundle.ts, version: tsVersion }).hash;
    }
    /** @type {Record<string, unknown>} */
    let frozen;
    if (head === null) {
      frozen = { unavailable: "任务仓无 HEAD commit——冻结骨架指纹只能对已提交字节计算（frozenSkeletonHash 语义）" };
    } else {
      try {
        frozen = frozenSkeletonHash(ctx.repoDir, head, sortedPaths);
      } catch (cause) {
        frozen = { unavailable: "冻结骨架指纹计算失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 提交骨架文件后重跑 gate 9a" };
      }
    }
    const skeletonFacts = /** @type {Record<string, unknown>} */ ({ algorithmVersion: ALGORITHM_VERSION, skeletonTreeHash: treeHash, candidateTreeHashes, frozenSkeletonHash: frozen, structureHashes, parserVersion: tsVersion, tsSource: bundle.source, head });
    j.facts.skeleton = skeletonFacts;
    if (typeof ctx.runDir === "string" && ctx.runDir.length > 0 && head !== null) {
      const baselinePath = join(ctx.runDir, "records", "design-baseline.json");
      mkdirSync(join(ctx.runDir, "records"), { recursive: true });
      await writeDesignBaseline(baselinePath, { algorithmVersion: ALGORITHM_VERSION, structureHashes, createdAt: new Date().toISOString(), sourceCommit: head, parserVersion: tsVersion });
      const merged = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(baselinePath, "utf8")));
      merged.skeletonTreeHash = treeHash;
      merged.candidateTreeHashes = candidateTreeHashes;
      merged.frozenSkeletonHash = frozen;
      writeFileSync(baselinePath, JSON.stringify(merged, null, 2) + "\n", "utf8");
      skeletonFacts.baselinePath = baselinePath;
    }
  } catch (cause) {
    j.facility("structure-baseline", "设施错误（退出码 2）：结构基线计算失败（" + (cause instanceof Error ? cause.message : String(cause)) + "）；恢复动作 = 核对任务仓源文件在场与 typescript 可解析后重跑 gate 9a");
  }
}

/**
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
