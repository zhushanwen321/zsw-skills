
import { collectCtxInputProblems, facilityResult, fileTextHash, passResult, redResult } from "./shared-b2.mjs";
import { resolveRepoTs, structureHashesOfWorktree } from "./shared-b3.mjs";
import { compareStructure } from "../structure-rep.mjs";
import { scanMarkers } from "../markers-scanner.mjs";

const CASE_RESULTS = /** @type {const} */ (["通过", "断言失败", "超时", "执行错误", "过期", "中断"]);

/**
 * @typedef {object} Stage13bCase
 * @property {string} caseId
 * @property {string} result
 * @property {number} cpuMs
 * @property {number} estimatedMs
 */

/**
 * @typedef {object} Stage13bCtx
 * @property {string} repoDir
 * @property {Array<string | number>} layers
 * @property {Array<{ layer: string | number, verdict: string }>} layerIntegrations
 * @property {Stage13bCase[]} e2eCases
 * @property {{ green: boolean, failures?: string[] }} testRun
 * @property {Record<string, string>} structureBaseline
 * @property {Record<string, string>} [structureBaselineStructure]
 * @property {string[]} [scanFilePaths]
 */

/**
 * @param {Stage13bCtx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage13b(ctx) {
  const inputProblems = collectCtxInputProblems("13b", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "layers", value: ctx === undefined || ctx === null ? undefined : ctx.layers, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（层全集）" },
    { name: "layerIntegrations", value: ctx === undefined || ctx === null ? undefined : ctx.layerIntegrations, predicate: (value) => Array.isArray(value) && value.every((entry) => entry !== null && typeof entry === "object" && "layer" in entry && typeof (/** @type {{verdict?: unknown}} */ (entry).verdict) === "string"), expect: "数组，每项含 layer 与 verdict（通过 / 不通过）" },
    { name: "e2eCases", value: ctx === undefined || ctx === null ? undefined : ctx.e2eCases, predicate: (value) => Array.isArray(value) && value.length > 0, expect: "非空数组（端到端 case 聚合，每项含 caseId / result / cpuMs / estimatedMs）" },
    { name: "testRun", value: ctx === undefined || ctx === null ? undefined : ctx.testRun, predicate: (value) => typeof value === "object" && value !== null && typeof (/** @type {{green?: unknown}} */ (value).green) === "boolean", expect: "对象，green 为布尔（全量测试是否全绿）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "13b" });
  const hasTextBaseline = ctx.structureBaseline !== undefined && ctx.structureBaseline !== null && typeof ctx.structureBaseline === "object" && !Array.isArray(ctx.structureBaseline);
  const hasStructureBaseline = ctx.structureBaselineStructure !== undefined && ctx.structureBaselineStructure !== null && typeof ctx.structureBaselineStructure === "object" && !Array.isArray(ctx.structureBaselineStructure);
  if (!hasTextBaseline && !hasStructureBaseline) {
    return facilityResult(["ctx.structureBaseline（源码文本 sha256 快照）与 ctx.structureBaselineStructure（structure-rep 结构哈希基线）至少给一个——恢复动作：先跑 gate 9a 落盘 records/design-baseline.json，或 payload 传入基线快照"], { stage: "13b" });
  }
  if (!hasTextBaseline) {
    ctx.structureBaseline = /** @type {Record<string, string>} */ ({});
  }

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];

    /** @type {string[]} */
    const layersNotPassed = [];
    for (const layer of ctx.layers) {
      const integration = ctx.layerIntegrations.filter((entry) => entry.layer === layer).at(-1);
      if (integration === undefined || integration.verdict !== "通过") {
        layersNotPassed.push(String(layer));
      }
    }
    if (layersNotPassed.length > 0) {
      categories.push("时点");
      problems.push("层末集成未全过（未过层：" + layersNotPassed.join("、") + "）——I8.8① 时点核：13 未全过不允许提前进 13b；恢复动作：先把未过层的层末集成修到通过，再重跑 gate 13b");
    }

    /** @type {Array<{ caseId: string, result: string, withinEstimate: boolean }>} */
    const perCase = [];
    for (const caseEntry of ctx.e2eCases) {
      const withinEstimate = typeof caseEntry.cpuMs === "number" && Number.isFinite(caseEntry.cpuMs) && typeof caseEntry.estimatedMs === "number" && Number.isFinite(caseEntry.estimatedMs) && caseEntry.cpuMs <= caseEntry.estimatedMs;
      perCase.push({ caseId: caseEntry.caseId, result: caseEntry.result, withinEstimate });
      if (!CASE_RESULTS.includes(/** @type {any} */ (caseEntry.result))) {
        return facilityResult(["ctx.e2eCases 的 case " + caseEntry.caseId + " result = " + String(caseEntry.result) + "，不在 CaseAttempt 结果词表内"], { stage: "13b" });
      }
      if (caseEntry.result !== "通过") {
        categories.push("实现类");
        const recovery = caseEntry.result === "超时"
          ? "恢复动作：优化实现降低耗时，或按耗时协商改预估（7g–7i）后重跑 cli runCase"
          : "恢复动作：按失败原因修复实现后重跑 cli runCase";
        problems.push("端到端 case " + caseEntry.caseId + " 结果 = " + caseEntry.result + "（要求全部通过）——" + recovery);
      } else if (!withinEstimate) {
        categories.push("超预估");
        problems.push("端到端 case " + caseEntry.caseId + " 实测 CPU " + String(caseEntry.cpuMs) + "ms 超预估 " + String(caseEntry.estimatedMs) + "ms（I8.8）——恢复动作：优化实现降低耗时，或按耗时协商改预估并经终审认可后重跑 cli runCase");
      }
    }

    const scan = await scanMarkers(ctx.repoDir);
    if (scan.markers.length > 0) {
      categories.push("实现类");
      problems.push("骨架标记清单非空（" + String(scan.markers.length) + " 处，首处：" + scan.markers[0].file + ":" + String(scan.markers[0].line) + " 符号 " + scan.markers[0].symbol + "）——规格 §4.4：13b 清单非空 = 实现类红，不进下一步；恢复动作：填实现删标记后重跑 gate 13b");
    }

    const scanFilePaths = Array.isArray(ctx.scanFilePaths) ? ctx.scanFilePaths : Object.keys(ctx.structureBaseline);
    const outsideBaseline = scanFilePaths.filter((path) => !(path in ctx.structureBaseline));
    if (outsideBaseline.length > 0) {
      return facilityResult(["ctx.structureBaseline 未覆盖对比文件集（缺基线：" + outsideBaseline.join("、") + "）"], { stage: "13b" });
    }
    /** @type {Array<{ path: string, matched: boolean }>}*/
    const structureDiff = [];
    for (const [path, baselineHash] of Object.entries(ctx.structureBaseline)) {
      const currentHash = fileTextHash(ctx.repoDir, path);
      if (currentHash === null) {
        structureDiff.push({ path, matched: false });
        categories.push("实现类");
        problems.push("结构基线文件缺失（" + path + "，基线快照含该文件但仓内已不存在）；恢复动作：恢复该文件，或经修订重导结构基线快照后重跑 gate 13b");
      } else if (currentHash !== baselineHash) {
        structureDiff.push({ path, matched: false });
        categories.push("实现类");
        problems.push("结构对比不通过（" + path + " 源码文本与结构基线快照不一致）——实现期不得改动结构表示里的结构项；恢复动作：回退该文件到结构基线，或经修订登记结构变化后重跑 gate 13b");
      } else {
        structureDiff.push({ path, matched: true });
      }
    }

    /** @type {{ checked: boolean, passed: boolean, diff: Array<{ path: string, reason: string }> }}
     */
    const structureAst = { checked: hasStructureBaseline, passed: true, diff: /** @type {Array<{ path: string, reason: string }>} */ ([]) };
    if (hasStructureBaseline) {
      const bundle = resolveRepoTs(ctx.repoDir);
      const structureBaseline = /** @type {Record<string, string>} */ (ctx.structureBaselineStructure);
      const current = structureHashesOfWorktree(ctx.repoDir, Object.keys(structureBaseline), bundle);
      for (const filePath of current.missing) {
        categories.push("实现类");
        structureAst.passed = false;
        structureAst.diff.push({ path: filePath, reason: "missing" });
        problems.push("结构基线文件缺失（" + filePath + "，结构基线含该文件但仓内已不存在）——AST 结构对比核；恢复动作：恢复该文件，或经修订重建结构基线后重跑 gate 13b");
      }
      const astDiff = compareStructure(structureBaseline, current.hashes);
      if (!astDiff.equal) {
        structureAst.passed = false;
        for (const entry of astDiff.changed) {
          if (entry.reason === "missing") continue;
          structureAst.diff.push({ path: entry.path, reason: entry.reason });
          categories.push("实现类");
          problems.push("AST 结构对比不通过（" + entry.path + "，" + entry.reason + "）——实现期不得改动结构表示里的结构项（函数体填充为占位，不改变结构哈希）；恢复动作：回退该文件的签名 / 断言 / 状态机表改动，或经 15 登记断言差异并在 16 裁决接受后更新结构基线再重跑 gate 13b");
        }
      }
    }

    if (ctx.testRun.green !== true) {
      categories.push("实现类");
      problems.push("全量测试未全绿（失败：" + (ctx.testRun.failures ?? ["未提供失败清单"]).join("、") + "）——规格 §4.4：13b 加测试全绿核；恢复动作：修复失败测试后重跑 gate 13b");
    }

    const evidence = {
      stage: "13b",
      checks: {
        timingPoint: { passed: layersNotPassed.length === 0, layersNotPassed },
        e2eAggregate: { passed: perCase.every((entry) => entry.result === "通过"), perCase },
        cpuWithinEstimate: { passed: perCase.every((entry) => entry.withinEstimate) },
        markerInventoryEmpty: { passed: scan.markers.length === 0, markerCount: scan.markers.length },
        structureComparison: { passed: structureDiff.every((entry) => entry.matched), diff: structureDiff.filter((entry) => !entry.matched) },
        structureAstComparison: { checked: structureAst.checked, passed: structureAst.passed, diff: structureAst.diff },
        testRunGreen: { passed: ctx.testRun.green === true, failures: ctx.testRun.failures ?? [] },
      },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["扫描 / 对比设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓源文件在场与 typescript 依赖可解析后重跑 gate 13b"], { stage: "13b", repoDir: ctx.repoDir });
  }
}

export const STAGE_13B_CONTRACT = Object.freeze({ stage: "13b", api: ["judgeStage13b"], caseResults: CASE_RESULTS });
