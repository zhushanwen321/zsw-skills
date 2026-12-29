
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffNameStatus, gitText } from "../git.mjs";
import { readTestArchive } from "../archive.mjs";
import { collectCtxInputProblems, facilityResult, gitBlobHashOfText, passResult, redResult } from "./shared-b3.mjs";

const TEST_DIR = ".test";

/** @typedef {{ startBlobHashes: Record<string, string>, samples: Array<Record<string, unknown>> }} StagedSamplesShape */

/**
 * @typedef {object} Stage18Ctx
 * @property {string} repoDir
 * @property {StagedSamplesShape} stagedSamples
 * @property {string[]} removedCaseIds
 * @property {string} testArchiveCommitHash
 * @property {Record<string, string>} expectedBlobHashes
 * @property {string} [deliveryState]
 */

/**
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

export const STAGE_18_CONTRACT = Object.freeze({ stage: "18", api: ["judgeStage18"], gateStage: "验收", archiveDir: TEST_DIR, terminalStates: ["已交付", "已放弃"] });
