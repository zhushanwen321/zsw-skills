// 0.16 门禁判据收回：阶段 15（断言改动检查）。判据对象按规格 0.16 不变（对测试基线 diff），实现口径：
// 结构表示模块 structure-rep 在并行开发，断言级 diff 以源码文本哈希对比承载（ctx 传入基线快照，
// 即上次实测 / 测试基线时点的文本哈希）。判据项（reference/gate-criteria-inventory.json stage 15 + 规格 §4.1 / §4.4）：
// ①扫描：测试文件集逐文件对比基线哈希，哈希不同 = 发现断言改动（删 = 基线有而仓内无）；
// ②登记齐全核（双向）：扫描发现的改动必须已被 AssertionChange 覆盖（缺 = 红项类别「模型一致性」），
//   已登记 changeId 也必须能在扫描结果中找到对应改动（扫描结果 ⊇ 全部节点 changeIds 并集，缺 = 模型一致性红）；
// ③4.7 违例核：实现期改动类型 = 改 且无注解 = 红项类别「实现类」；类型只认 增 / 删 / 改；
// ④空差异通过：无断言 diff 且无登记 = 通过。

import { collectCtxInputProblems, facilityResult, fileTextHash, passResult, redResult } from "./shared-b2.mjs";

/** AssertionChange 改动类型值域（4.7：实现期 改 分 有注解 / 无注解；增 / 删 不要求注解）。 */
const CHANGE_TYPES = /** @type {const} */ (["增", "删", "改"]);

/**
 * @typedef {object} Stage15Change
 * @property {string} changeId 断言改动登记标识
 * @property {string} path 测试文件相对路径
 * @property {"增" | "删" | "改"} type 改动类型
 * @property {boolean} annotated 是否带注解（type = 改 时必须为 true）
 * @property {string} [nodeId] 登记节点（changeIds 归属，只作证据）
 */

/**
 * @typedef {object} Stage15Ctx
 * @property {string} repoDir 任务仓根
 * @property {string[]} testFiles 参与断言扫描的测试文件（相对路径）
 * @property {Record<string, string>} baselineHashes 断言基线快照（相对路径 → 源码文本 sha256，测试基线时点）
 * @property {Stage15Change[]} assertionChanges 已登记 AssertionChange（15 在 15b 之前登记全部差异）
 */

/**
 * 阶段 15（断言改动检查）门禁判定。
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

    // ① 扫描：哈希不同或仓内缺失（基线有而仓内无 = 删）= 发现断言改动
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

    // ② 登记齐全核（双向）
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

    // ③ 4.7 违例核：实现期 改 且无注解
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

/** 阶段 15 模块契约（合同测试核对）。 */
export const STAGE_15_CONTRACT = Object.freeze({ stage: "15", api: ["judgeStage15"], changeTypes: CHANGE_TYPES, gateStage: "验收" });
