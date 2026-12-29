// 0.16 门禁判据收回：阶段 18（测试档案与 caseId 终态写回；已交付 / 已放弃进入前必做）。
// 判据项（reference/gate-criteria-inventory.json stage 18 + I1.12 / I8.10–I8.12 / I1.21）：
// ①写回在场核：testArchiveCommitHash 缺失 = 写回未发生 = 设施错误（宿主先跑 archive writeback，不判红）；
// ②专用 commit 核：写回 commit 的改动文件集只含 .test/（混入其它改动 = 红项「实现类」）；
// ③写回一致核（I8.10–I8.12）：重读 .test/ 档案——暂存样本按 sampleId 全部在档、分配的 caseId 在注册表、
//   删除记录的 caseId 不在注册表；任一不符 = 写回后校验失败 = 设施错误（交付留非终态，阻塞待用户，I1.21）；
// ④blob 哈希核（I1.21）：登记的写回对象 blob 哈希 = 当前 .test/ 文件实算（git hash-object 同式）；不等 = 设施错误退 2；
// ⑤终态准入核：deliveryState 已是已交付 / 已放弃但档案读不出 = 设施错误（终态必须在写回之后，18 在场核）。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffNameStatus, gitText } from "../git.mjs";
import { readTestArchive } from "../archive.mjs";
import { collectCtxInputProblems, facilityResult, gitBlobHashOfText, passResult, redResult } from "./shared-b3.mjs";

/** 档案目录（lib/archive.mjs TEST_DIR 同值；判定对象根）。 */
const TEST_DIR = ".test";

/** @typedef {{ startBlobHashes: Record<string, string>, samples: Array<Record<string, unknown>> }} StagedSamplesShape */

/**
 * @typedef {object} Stage18Ctx
 * @property {string} repoDir 任务仓根（.test/ 与写回 commit 在此核）
 * @property {StagedSamplesShape} stagedSamples 暂存样本与 caseId 分配（writeback 输入的同形态登记）
 * @property {string[]} removedCaseIds caseId 删除记录（写回后注册表不得再含）
 * @property {string} testArchiveCommitHash 写回产生的专用 commit（仅 .test/）
 * @property {Record<string, string>} expectedBlobHashes 写回对象登记（.test/ 相对路径 → 写回时点 blob 哈希）
 * @property {string} [deliveryState] 当前交付状态（终态值 = 已交付 / 已放弃）
 */

/**
 * 阶段 18（终态写回）门禁判定。
 * @param {Stage18Ctx} ctx
 * @returns {Promise<import("./shared-b3.mjs").GateJudgeResult>}
 */
export async function judgeStage18(ctx) {
  const inputProblems = collectCtxInputProblems("18", [
    { name: "repoDir", value: ctx === undefined || ctx === null ? undefined : ctx.repoDir, predicate: (value) => typeof value === "string" && value.length > 0, expect: "任务仓根目录" },
    { name: "stagedSamples", value: ctx === undefined || ctx === null ? undefined : ctx.stagedSamples, predicate: (value) => typeof value === "object" && value !== null && Array.isArray(/** @type {{samples?: unknown}} */ (value).samples), expect: "对象（startBlobHashes + samples，writeback 输入同形态）" },
    { name: "removedCaseIds", value: ctx === undefined || ctx === null ? undefined : ctx.removedCaseIds, predicate: (value) => Array.isArray(value), expect: "数组（caseId 删除记录，可为空数组）" },
    { name: "testArchiveCommitHash", value: ctx === undefined || ctx === null ? undefined : ctx.testArchiveCommitHash, predicate: (value) => typeof value === "string" && /^[0-9a-f]{6,40}$/.test(value), expect: "写回专用 commit（6–40 位十六进制；缺失 = 先跑 archive writeback）" },
    { name: "expectedBlobHashes", value: ctx === undefined || ctx === null ? undefined : ctx.expectedBlobHashes, predicate: (value) => typeof value === "object" && value !== null && Object.keys(value).length > 0, expect: "非空对象（.test/ 相对路径 → 写回时点 blob 哈希）" },
  ]);
  if (inputProblems.length > 0) return facilityResult(inputProblems, { stage: "18" });

  try {
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const categories = [];

    // ② 专用 commit 核：改动文件集只含 .test/（父提交先经 rev-parse 解析，hash^ 形态过不了 git 参数防御）
    const parentCommit = (await gitText(["rev-parse", ctx.testArchiveCommitHash + "^"], { cwd: ctx.repoDir })).trim();
    const changed = await diffNameStatus(parentCommit, ctx.testArchiveCommitHash, ctx.repoDir);
    /** @type {string[]} */
    const mixedPaths = [];
    for (const entry of changed) {
      if (entry.path !== TEST_DIR && !entry.path.startsWith(TEST_DIR + "/")) mixedPaths.push(entry.path + ":" + entry.status);
    }
    if (mixedPaths.length > 0) {
      categories.push("实现类");
      problems.push("写回 commit 混入非 .test/ 改动（" + mixedPaths.join("、") + "）——testArchiveCommitHash 是 .test/ 专用 commit；恢复动作：拆分提交（档案重写回出专用 commit，其它改动单独提交）后重跑 gate 18");
    }

    // ③ 写回一致核：重读档案对暂存样本 / caseId 分配与删除记录
    const archive = await readTestArchive(ctx.repoDir);
    if (archive === null) {
      return facilityResult([".test/ 档案读不出（manifest 缺失或不可解析），写回后校验无法进行；恢复动作：重跑 archive writeback 后再跑 gate 18（写回后校验失败交付留非终态，I1.21）"], { stage: "18", repoDir: ctx.repoDir });
    }
    const archivedSampleIds = new Set((archive.stagedSamples.samples ?? []).map((sample) => String(/** @type {{sampleId?: unknown}} */ (sample).sampleId)));
    const stagedSamples = ctx.stagedSamples.samples;
    const missingSamples = stagedSamples.map((sample) => String(/** @type {{sampleId?: unknown}} */ (sample).sampleId)).filter((sampleId) => !archivedSampleIds.has(sampleId));
    const registry = /** @type {{ caseIds?: unknown }} */ (readRegistryOrEmpty(ctx.repoDir));
    const registryIds = new Set(Array.isArray(registry.caseIds) ? registry.caseIds.map((entry) => String(entry)) : []);
    const assignedCaseIds = stagedSamples.map((sample) => String(/** @type {{caseId?: unknown}} */ (sample).caseId)).filter((caseId) => caseId !== "");
    const missingCaseIds = [...new Set(assignedCaseIds)].filter((caseId) => !registryIds.has(caseId));
    const lingeringRemoved = ctx.removedCaseIds.filter((caseId) => registryIds.has(caseId));
    if (missingSamples.length > 0 || missingCaseIds.length > 0 || lingeringRemoved.length > 0) {
      return facilityResult([
        ...(missingSamples.length > 0 ? ["暂存样本未全部在档（缺 sampleId：" + missingSamples.join("、") + "）"] : []),
        ...(missingCaseIds.length > 0 ? ["分配的 caseId 不在注册表（缺：" + missingCaseIds.join("、") + "）"] : []),
        ...(lingeringRemoved.length > 0 ? ["删除记录的 caseId 仍在注册表（" + lingeringRemoved.join("、") + "）"] : []),
        "——写回后校验失败 = 设施错误（I1.21）：交付留非终态，阻塞待用户；恢复动作：核对写回输入与 .test/ 内容后重跑 archive writeback，再跑 gate 18",
      ], { stage: "18", repoDir: ctx.repoDir });
    }

    // ④ blob 哈希核：登记值 = 当前 .test/ 文件实算
    /** @type {string[]} */
    const blobMismatches = [];
    /** @type {string[]} */
    const blobMissing = [];
    for (const [relPath, expectedHash] of Object.entries(ctx.expectedBlobHashes)) {
      let actualHash;
      try {
        actualHash = gitBlobHashOfText(readFileSync(join(ctx.repoDir, relPath), "utf8"));
      } catch {
        blobMissing.push(relPath);
        continue;
      }
      if (actualHash !== expectedHash) blobMismatches.push(relPath);
    }
    if (blobMissing.length > 0 || blobMismatches.length > 0) {
      return facilityResult([
        ...(blobMissing.length > 0 ? ["登记的写回对象读不到（" + blobMissing.join("、") + "）"] : []),
        ...(blobMismatches.length > 0 ? [".test/ blob 哈希 ≠ 登记值（" + blobMismatches.join("、") + "）——写回后 .test/ 又被改动或登记过期"] : []),
        "——写回后校验失败 = 设施错误（I1.21）：退出码 2、交付留非终态、阻塞待用户；恢复动作：重跑 archive writeback 刷新登记后重跑 gate 18",
      ], { stage: "18", repoDir: ctx.repoDir });
    }

    // ⑤ 终态准入核：终态必须在档案在场之后（档案已在 ③ 读出 = 状态写回一致成立）

    const evidence = {
      stage: "18",
      checks: {
        dedicatedCommit: { passed: mixedPaths.length === 0, mixedPaths, changedPathCount: changed.length },
        writebackConsistency: { passed: true, sampleCount: stagedSamples.length, assignedCaseIds: [...new Set(assignedCaseIds)], removedCaseIds: ctx.removedCaseIds, deliveryState: ctx.deliveryState ?? "验收中" },
        blobVerification: { passed: true, verifiedPaths: Object.keys(ctx.expectedBlobHashes).length },
      },
      categories,
    };
    return problems.length > 0 ? redResult(problems, evidence) : passResult(evidence);
  } catch (cause) {
    return facilityResult(["终态写回判定设施故障：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓 git 状态与 .test/ 档案后重跑 gate 18"], { stage: "18", repoDir: ctx.repoDir });
  }
}

/**
 * 读 caseId 注册表（读不到 / 坏 JSON 返回空对象，一致核按缺值处理，不掩盖注册表缺失——③ 会报 caseId 缺失）。
 * @param {string} repoDir
 * @returns {Record<string, unknown>}
 */
function readRegistryOrEmpty(repoDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(repoDir, TEST_DIR, "case-ids.json"), "utf8"));
    return parsed !== null && typeof parsed === "object" ? /** @type {Record<string, unknown>} */ (parsed) : {};
  } catch {
    return {};
  }
}

/** 阶段 18 模块契约（合同测试核对）。 */
export const STAGE_18_CONTRACT = Object.freeze({ stage: "18", api: ["judgeStage18"], gateStage: "验收", archiveDir: TEST_DIR, terminalStates: ["已交付", "已放弃"] });
