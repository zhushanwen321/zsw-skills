// 任务仓 .test/ 档案（docs/3 §4.1 历史测试档案；git 跟踪）：manifest（suite、命令、timeoutMs）、
// 按 caseId 分文件样本（唯一 ID、CPU / 墙钟）、case-ids.json（不复用）；终态写回走专用 commit（步骤 18）。
import fs from "node:fs";
import path from "node:path";
import { commitPaths } from "./git.mjs";

/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').StagedSamples} StagedSamples */
/** @typedef {import('./types.d.ts').TestSample} TestSample */

const TEST_DIR = ".test";
const PROFILES_DIR = "profiles";
const MANIFEST_FILE = "manifest.json";
const CASE_IDS_FILE = "case-ids.json";
const NO_CASE_GROUP = "runner-baseline";

/** @param {string} repoDir @returns {string} */
function testDirPath(repoDir) {
  return path.join(repoDir, TEST_DIR);
}

/** @param {string} raw @returns {Record<string, unknown>} */
function parseJsonObject(raw) {
  const parsed = JSON.parse(raw);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? /** @type {Record<string, unknown>} */ (parsed) : {};
}

/** @param {string} file @returns {Record<string, unknown>} 文件缺失或损坏 → {}（档案是读优化数据，损坏按空处理不阻塞） */
function readJsonObject(file) {
  try {
    return parseJsonObject(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** @param {string} dir @returns {string[]} */
function listJsonFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

/**
 * 读任务仓 .test/ 档案（manifest + 样本 + case-ids；缺失 → null）。
 * @param {string} repoDir
 * @returns {Promise<TestArchive | null>}
 */
export async function readTestArchive(repoDir) {
  const manifestPath = path.join(testDirPath(repoDir), MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = readJsonObject(manifestPath);
  const suites = Array.isArray(manifest.suites) ? manifest.suites : [];
  /** @type {Record<string, string>} */
  const startBlobHashes = {};
  const commandBySuite = /** @type {Record<string, string>} */ ({});
  for (const suite of suites) {
    if (suite === null || typeof suite !== "object" || Array.isArray(suite)) continue;
    const entry = /** @type {Record<string, unknown>} */ (suite);
    const suiteId = typeof entry.suiteId === "string" ? entry.suiteId : null;
    if (suiteId === null) continue;
    commandBySuite[suiteId] = typeof entry.command === "string" ? entry.command : "";
    const startBlobHash = typeof entry.startBlobHash === "string" ? entry.startBlobHash : "";
    startBlobHashes[suiteId] = startBlobHash;
  }
  /** @type {TestSample[]} */
  const samples = [];
  for (const name of listJsonFiles(path.join(testDirPath(repoDir), PROFILES_DIR))) {
    const profile = readJsonObject(path.join(testDirPath(repoDir), PROFILES_DIR, name));
    const entries = Array.isArray(profile.entries) ? profile.entries : [];
    for (const entry of entries) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        samples.push(/** @type {TestSample} */ (entry));
      }
    }
  }
  const caseIds = readJsonObject(path.join(testDirPath(repoDir), CASE_IDS_FILE));
  return {
    manifestRef: TEST_DIR + "/" + MANIFEST_FILE,
    profileRefs: listJsonFiles(path.join(testDirPath(repoDir), PROFILES_DIR)).map((name) => TEST_DIR + "/" + PROFILES_DIR + "/" + name),
    caseIdRegistryRef: TEST_DIR + "/" + CASE_IDS_FILE,
    stagedSamples: { startBlobHashes, samples },
    initialRun: { status: "已完成", command: Object.values(commandBySuite).find((command) => command !== "") ?? undefined },
  };
}

/**
 * 首次后台初始化（非 E2E；不能排除 E2E 时不启动）。
 * @param {{ repoDir: string; command: string }} args
 * @returns {Promise<{ started: boolean; reason: string }>}
 */
export async function initTestArchive(args) {
  const manifestPath = path.join(testDirPath(args.repoDir), MANIFEST_FILE);
  if (fs.existsSync(manifestPath)) {
    return { started: false, reason: "档案已存在（" + TEST_DIR + "/" + MANIFEST_FILE + "），无需初始化" };
  }
  if (process.env.TRELLIS_E2E !== undefined || process.env.TRELLIS_HOME !== undefined) {
    return { started: false, reason: "不能排除 E2E / 测试环境（TRELLIS_E2E 或 TRELLIS_HOME 在场，D126），不启动后台初始化" };
  }
  const { spawn } = await import("node:child_process");
  const child = spawn("sh", ["-c", args.command], { cwd: args.repoDir, detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  return { started: true, reason: "首次建档（" + TEST_DIR + "/ 不存在）：后台初始化已按命令启动（2a，docs/3 §3.1）" };
}

/**
 * 终态写回（18：暂存样本 + caseId 分组写回 .test/ 并专用 commit）。
 * @param {{ repoDir: string; staged: StagedSamples }} args
 * @returns {Promise<{ commitHash: string }>}
 */
export async function writebackTestArchive(args) {
  const profilesDir = path.join(testDirPath(args.repoDir), PROFILES_DIR);
  fs.mkdirSync(profilesDir, { recursive: true });
  const suites = Object.keys(args.staged.startBlobHashes).map((suiteId) => ({
    suiteId,
    command: "",
    timeoutMs: 300000,
    startBlobHash: args.staged.startBlobHashes[suiteId],
  }));
  const manifestPath = path.join(testDirPath(args.repoDir), MANIFEST_FILE);
  const priorManifest = readJsonObject(manifestPath);
  const priorSuites = Array.isArray(priorManifest.suites) ? priorManifest.suites : [];
  /** @type {Record<string, Record<string, unknown>>} */
  const suiteByName = {};
  for (const prior of priorSuites) {
    if (prior !== null && typeof prior === "object" && !Array.isArray(prior) && typeof (/** @type {Record<string, unknown>} */ (prior)).suiteId === "string") {
      suiteByName[String((/** @type {Record<string, unknown>} */ (prior)).suiteId)] = /** @type {Record<string, unknown>} */ (prior);
    }
  }
  for (const suite of suites) suiteByName[suite.suiteId] = suite;
  const mergedSuites = Object.keys(suiteByName).sort().map((suiteId) => suiteByName[suiteId]);
  fs.writeFileSync(manifestPath, JSON.stringify({ suites: mergedSuites, updatedAt: new Date().toISOString() }, null, 1), "utf8");
  const samples = Array.isArray(args.staged.samples) ? args.staged.samples : [];
  /** @type {Record<string, TestSample[]>} */
  const grouped = {};
  for (const sample of samples) {
    const group = typeof sample.caseId === "string" ? sample.caseId : NO_CASE_GROUP;
    if (!Array.isArray(grouped[group])) grouped[group] = [];
    grouped[group].push(sample);
  }
  for (const group of Object.keys(grouped)) {
    fs.writeFileSync(path.join(profilesDir, group + ".json"), JSON.stringify({ group, entries: grouped[group] }, null, 1), "utf8");
  }
  const caseIdsPath = path.join(testDirPath(args.repoDir), CASE_IDS_FILE);
  const priorCaseIds = Array.isArray(readJsonObject(caseIdsPath).caseIds) ? /** @type {unknown[]} */ (readJsonObject(caseIdsPath).caseIds) : [];
  const caseIdSet = new Set(priorCaseIds.filter((id) => typeof id === "string"));
  for (const sample of samples) {
    if (typeof sample.caseId === "string") caseIdSet.add(sample.caseId);
  }
  fs.writeFileSync(caseIdsPath, JSON.stringify({ caseIds: Array.from(caseIdSet).sort() }, null, 1), "utf8");
  const commitHash = await commitPaths([TEST_DIR], "trellis: archive writeback（步骤 18 终态写回：manifest + caseId 分组样本 + case-ids）", args.repoDir);
  return { commitHash };
}

const ARCHIVE_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["readTestArchive", "initTestArchive", "writebackTestArchive"] });
