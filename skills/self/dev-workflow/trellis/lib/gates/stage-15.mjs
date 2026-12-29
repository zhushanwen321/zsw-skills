
import { collectCtxInputProblems, facilityResult, fileTextHash, passResult, redResult } from "./shared-b2.mjs";

const CHANGE_TYPES = /** @type {const} */ (["增", "删", "改"]);

/**
 * @typedef {object} Stage15Change
 * @property {string} changeId
 * @property {string} path
 * @property {"增" | "删" | "改"} type
 * @property {boolean} annotated
 * @property {string} [nodeId]
 */

/**
 * @typedef {object} Stage15Ctx
 * @property {string} repoDir
 * @property {string[]} testFiles
 * @property {Record<string, string>} baselineHashes
 * @property {Stage15Change[]} assertionChanges
 */

/**
 * @param {Stage15Ctx} ctx
 * @returns {Promise<import("./shared-b2.mjs").GateJudgeResult>}
 */
export async function judgeStage15(ctx) {
  const inputProblems = collectCtxInputProblems("15", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "testFiles", value: ctx === undefined || ctx === null ? undefined : ctx.testFiles, predicate: (value) => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"), expect: "非空字符串数组（参与断言扫描的测试文件相对路径）" },
    { name: "baselineHashes", value: ctx === undefined || ctx === null ? undefined : ctx.baselineHashes, predicate: (value) => typeof value === "object" && value !== null, expect: "对象（相对路径 → 源码文本 sha256 的断言基线快照）" },
    { name: "assertionChanges", value: ctx === undefined || ctx === null ? undefined : ctx.assertionChanges, predicate: Array.isArray, expect: "数组（已登记 AssertionChange，可为空数组 = 空差异）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "15" });

  try {
    const badType = ctx.assertionChanges.filter((change) => !CHANGE_TYPES.includes(/** @type {any} */ (change.type)));
    if (badType.length > 0) {
      return facilityResult(["ctx.assertionChanges 含未知改动类型（" + badType.map((change) => change.changeId + ":" + String(change.type)).join("、") + "），只认 增 / 删 / 改"], { stage: "15" });
    }
    const outsideScan = ctx.assertionChanges.filter((change) => !ctx.testFiles.includes(change.path));
    if (outsideScan.length > 0) {
      return facilityResult(["ctx.assertionChanges 引用了扫描范围之外的文件（" + outsideScan.map((change) => change.path).join("、") + "）；恢复动作：把该文件加进 ctx.testFiles 扫描范围后重跑 gate 15"], { stage: "15" });
    }

    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];

    /** @type {Array<{ path: string, baselineHash: string | null, currentHash: string | null }>} */
    const scanFound = [];
    for (const path of ctx.testFiles) {
      const baselineHash = path in ctx.baselineHashes ? ctx.baselineHashes[path] : null;
      const currentHash = fileTextHash(ctx.repoDir, path);
      if (baselineHash === null && currentHash === null) {
        return facilityResult(["ctx.testFiles 的 " + path + " 既不在基线快照也不在仓内（扫描对象不存在）；恢复动作：核对测试文件清单与基线快照的路径后重跑 gate 15"], { stage: "15" });
      }
      if (currentHash !== baselineHash) {
        scanFound.push({ path, baselineHash, currentHash });
      }
    }

    const registeredPaths = new Set(ctx.assertionChanges.map((change) => change.path));
    const unregistered = scanFound.filter((entry) => !registeredPaths.has(entry.path));
    if (unregistered.length > 0) {
      categories.push("模型一致性");
      problems.push("扫描发现断言改动但未登记 AssertionChange（" + unregistered.map((entry) => entry.path).join("、") + "）——模型一致性核（15 须在 15b 之前登记全部差异）；恢复动作：逐条登记 AssertionChange（changeId + 类型 + 注解 + nodeId 归属）后重跑 gate 15");
    }
    const scanPaths = new Set(scanFound.map((entry) => entry.path));
    const stale = ctx.assertionChanges.filter((change) => !scanPaths.has(change.path));
    if (stale.length > 0) {
      categories.push("模型一致性");
      problems.push("已登记 AssertionChange 在扫描结果中无对应改动（" + stale.map((change) => change.changeId + " @ " + change.path).join("、") + "）——扫描结果 ⊇ 全部节点 changeIds 并集核（缺 = 模型一致性红）；恢复动作：核对登记与实际 diff，撤销过期登记或重扫后重跑 gate 15");
    }

    const unannotatedEdits = ctx.assertionChanges.filter((change) => change.type === "改" && change.annotated !== true);
    if (unannotatedEdits.length > 0) {
      categories.push("实现类");
      problems.push("实现期断言改动类型 = 改 且无注解（" + unannotatedEdits.map((change) => change.changeId + " @ " + change.path).join("、") + "）——4.7 违例；恢复动作：为该改动补注解（写明断言改动的依据与影响）后重跑 gate 15");
    }

    const evidence = {
      stage: "15",
      checks: {
        scan: { changedFiles: scanFound.map((entry) => entry.path), scannedCount: ctx.testFiles.length },
        registration: { passed: unregistered.length === 0 && stale.length === 0, registeredCount: ctx.assertionChanges.length, unregistered: unregistered.map((entry) => entry.path), staleIds: stale.map((change) => change.changeId) },
        annotation: { passed: unannotatedEdits.length === 0, unannotatedIds: unannotatedEdits.map((change) => change.changeId) },
      },
      emptyDiff: scanFound.length === 0 && ctx.assertionChanges.length === 0,
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["断言扫描设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对测试文件与基线快照路径后重跑 gate 15"], { stage: "15", repoDir: ctx.repoDir });
  }
}

export const STAGE_15_CONTRACT = Object.freeze({ stage: "15", api: ["judgeStage15"], changeTypes: CHANGE_TYPES, gateStage: "验收" });
