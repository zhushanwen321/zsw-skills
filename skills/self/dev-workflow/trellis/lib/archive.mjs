import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { commitPaths } from "./git.mjs";
import { activeDeliveryPath, atomicWriteJson } from "./store.mjs";

/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').StagedSamples} StagedSamples */
/** @typedef {import('./types.d.ts').TestSample} TestSample */

const TEST_DIR = ".test";
const PROFILES_DIR = "profiles";
const MANIFEST_FILE = "manifest.json";
const CASE_IDS_FILE = "case-ids.json";
const NO_CASE_GROUP = "runner-baseline";

const ARCHIVE_INIT_TIMEOUT_MS = 600_000;
const INIT_RECORD_FILE = "archive-init.json";
const CASE_ID_SAFE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** @typedef {{ status: "后台执行中" | "已结束（结果未知）" | "失败（超时终止）" | "启动失败" | "无登记"; pid?: number; pgid?: number; startedAt?: string; startLstart?: string; command?: string; note?: string; probedAt?: string }} ArchiveInitRecord */

/** @param {Record<string, unknown>} record @returns {ArchiveInitRecord} */
function asInitRecord(record) {
  return /** @type {ArchiveInitRecord} */ (/** @type {unknown} */ (record));
}

/** @param {string} runDir @returns {string} */
function initRecordPath(runDir) {
  return path.join(runDir, "run", INIT_RECORD_FILE);
}

/**
 * @param {string} manifestPath
 * @returns {boolean}
 */
function manifestUsable(manifestPath) {
  if (!fs.existsSync(manifestPath)) return false;
  return Array.isArray(readJsonObject(manifestPath).suites);
}

// why(ADR-012): pid 探活只认 kill(pid,0) 的 ESRCH / EPERM 语义，pid ≤ 0 不作普通 pid 处理
/**
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && (/** @type {{code?: string}} */ (cause)).code === "ESRCH");
  }
}

// why(ADR-012): 启动时刻指纹防 pid 复用；ps 失败视为不在
/**
 * @param {number} pid
 * @returns {string | null}
 */
function processLstart(pid) {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const text = (result.stdout ?? "").trim();
  return result.status === 0 && text !== "" ? text : null;
}

/**
 * @param {string} repoDir
 * @returns {string | null}
 */
function deriveRunDir(repoDir) {
  try {
    const raw = readJsonObject(activeDeliveryPath(repoDir));
    const runDir = raw.runDir;
    return typeof runDir === "string" && runDir !== "" ? runDir : null;
  } catch {
    return null;
  }
}

/** @param {string} repoDir @returns {string} */
function testDirPath(repoDir) {
  return path.join(repoDir, TEST_DIR);
}

/** @param {string} raw @returns {Record<string, unknown>} */
function parseJsonObject(raw) {
  const parsed = JSON.parse(raw);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? /** @type {Record<string, unknown>} */ (parsed) : {};
}

/** @param {string} file @returns {Record<string, unknown>} */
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
 * @param {string} repoDir
 * @returns {Promise<TestArchive | null>}
 */
export async function readTestArchive(repoDir) {
  const manifestPath = path.join(testDirPath(repoDir), MANIFEST_FILE);
  if (!manifestUsable(manifestPath)) return null;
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
 * @param {{ repoDir: string; command: string; runDir?: string }} args
 * @returns {Promise<{ started: boolean; reason: string }>}
 */
export async function initTestArchive(args) {
  const manifestPath = path.join(testDirPath(args.repoDir), MANIFEST_FILE);
  if (manifestUsable(manifestPath)) {
    return { started: false, reason: "档案已存在（" + TEST_DIR + "/" + MANIFEST_FILE + "），无需初始化" };
  }
  if (process.env.TRELLIS_HOME !== undefined) {
    return { started: false, reason: "不能排除测试 / 隔离环境（TRELLIS_HOME 在场，D126），不启动后台初始化" };
  }
  const runDir = args.runDir ?? deriveRunDir(args.repoDir);
  if (runDir !== null) {
    const prior = readJsonObject(initRecordPath(runDir));
    const priorPid = typeof prior.pid === "number" ? prior.pid : null;
    if (prior.status === "后台执行中" && priorPid !== null && pidAlive(priorPid)) {
      return { started: false, reason: "后台初始化已在执行（pid=" + String(priorPid) + "，登记 run/" + INIT_RECORD_FILE + "），不重复启动第二个全量测试进程（ATB-2 防重）；恢复动作：等待其在跑初始化结束（archive writeback 会先探活并按预算终止）或核对登记文件后处理" };
    }
  }
  const { spawn } = await import("node:child_process");
  const child = spawn("sh", ["-c", args.command], { cwd: args.repoDir, detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.on("error", (cause) => {
    const pid = child.pid;
    if (runDir === null || typeof pid !== "number") return;
    void atomicWriteJson(initRecordPath(runDir), {
      pid,
      pgid: pid,
      startedAt: new Date().toISOString(),
      command: args.command,
      status: "启动失败",
      note: "spawn error：" + (cause instanceof Error ? cause.message : String(cause)) + "；恢复动作：核对任务仓目录在场与 testCommand 可执行后重跑 archive init",
    }).catch(() => {});
  });
  child.unref();
  if (typeof child.pid !== "number") {
    return { started: false, reason: "后台初始化启动失败（spawn 未返回 pid），未登记未执行；恢复动作：核对 testCommand 在本机可执行后重跑 archive init" };
  }
  // why(ADR-012): detached 子进程即自身进程组组长，登记紧随 spawn 落盘
  if (runDir !== null) {
    const startLstart = processLstart(child.pid) ?? "";
    try {
      await atomicWriteJson(initRecordPath(runDir), {
        pid: child.pid,
        pgid: child.pid,
        startedAt: new Date().toISOString(),
        startLstart,
        command: args.command,
        status: "后台执行中",
      });
    } catch (cause) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
      }
      throw new Error("设施错误（退出码 2）：archive init 登记写盘失败（" + (cause instanceof Error ? cause.message : String(cause)) + "），已按进程组终止刚启动的后台初始化（pid=" + String(child.pid) + "），不留无登记进程（ATB-2）；恢复动作：排除 run/ 目录只读 / 磁盘满后重跑 archive init");
    }
  }
  return { started: true, reason: "首次建档（" + TEST_DIR + "/ 不存在）：后台初始化已按命令启动（2a，docs/3 §3.1）" + (runDir !== null ? "，pid/pgid 已登记 run/" + INIT_RECORD_FILE + "（ATB-2），可探活可超时终止" : "") };
}

/**
 * @param {string} runDir
 * @returns {Promise<ArchiveInitRecord>}
 */
export async function probeArchiveInit(runDir) {
  const file = initRecordPath(runDir);
  const record = readJsonObject(file);
  if (record.status !== "后台执行中") {
    return Object.keys(record).length > 0 ? asInitRecord(record) : { status: "无登记" };
  }
  const pid = typeof record.pid === "number" ? record.pid : null;
  const startedAt = typeof record.startedAt === "string" ? record.startedAt : "";
  const startedMs = Date.parse(startedAt);
  if (pid === null || !Number.isFinite(startedMs)) {
    // why(ADR-012): 登记残缺按不可观测处理为已结束，避免状态卡在后台执行中
    const broken = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString() });
    await atomicWriteJson(file, broken);
    return broken;
  }
  const fingerprint = typeof record.startLstart === "string" ? record.startLstart : "";
  if (!pidAlive(pid)) {
    const finished = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString() });
    await atomicWriteJson(file, finished);
    return finished;
  }
  if (fingerprint !== "" && processLstart(pid) !== fingerprint) {
    const reused = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString(), note: "pid 启动指纹与登记不符（原初始化进程已退出，pid 被复用），按已结束收尾不终止" });
    await atomicWriteJson(file, reused);
    return reused;
  }
  if (Date.now() - startedMs <= ARCHIVE_INIT_TIMEOUT_MS) {
    return asInitRecord({ ...record, status: "后台执行中" });
  }
  const pgid = typeof record.pgid === "number" && record.pgid > 0 ? record.pgid : pid;
  if (fingerprint !== "" && processLstart(pid) !== fingerprint) {
    // why(ADR-012): 终止前重核启动时刻，不符则不杀，防误杀复用 pid
    const reused = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString(), note: "超时终止前 pid 启动指纹与登记不符（pid 被复用），取消终止按已结束收尾" });
    await atomicWriteJson(file, reused);
    return reused;
  }
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
  }
  await new Promise((/** @type {(value: void) => void} */ resolve) => {
    setTimeout(() => resolve(), 1000);
  });
  if (pidAlive(pid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
    }
  }
  const killed = asInitRecord({ ...record, status: "失败（超时终止）", probedAt: new Date().toISOString() });
  await atomicWriteJson(file, killed);
  return killed;
}

/**
 * @param {{ repoDir: string; staged: StagedSamples; runDir?: string }} args
 * @returns {Promise<{ commitHash: string; skipped: Array<{ caseId: string; reason: string }> }>}
 */
export async function writebackTestArchive(args) {
  const runDir = args.runDir ?? deriveRunDir(args.repoDir);
  if (runDir !== null) {
    const probe = await probeArchiveInit(runDir);
    if (probe.status === "后台执行中") {
      throw new Error("设施错误（退出码 2）：后台初始化未结束（pid=" + String(probe.pid ?? "?") + "，run/" + INIT_RECORD_FILE + "），此时写回会与在途初始化并发覆写 .test/（SMW-9）；恢复动作：等初始化结束后重跑 archive writeback（重跑会再次探活，超时会按进程组终止后放行）");
    }
  }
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
  for (const suite of suites) {
    const prior = suiteByName[suite.suiteId];
    if (prior === undefined) {
      suiteByName[suite.suiteId] = suite;
      continue;
    }
    suiteByName[suite.suiteId] = {
      ...prior,
      ...suite,
      command: suite.command !== "" ? suite.command : typeof prior.command === "string" ? prior.command : "",
      timeoutMs: typeof prior.timeoutMs === "number" ? prior.timeoutMs : suite.timeoutMs,
    };
  }
  const mergedSuites = Object.keys(suiteByName).sort().map((suiteId) => suiteByName[suiteId]);
  fs.writeFileSync(manifestPath, JSON.stringify({ ...priorManifest, suites: mergedSuites, updatedAt: new Date().toISOString() }, null, 1), "utf8");
  const samples = Array.isArray(args.staged.samples) ? args.staged.samples : [];
  /** @type {Array<{ caseId: string; reason: string }>} */
  const skipped = [];
  /** @type {Record<string, TestSample[]>} */
  const grouped = {};
  for (const sample of samples) {
    const caseId = typeof sample.caseId === "string" ? sample.caseId : "";
    if (caseId !== "" && !CASE_ID_SAFE_PATTERN.test(caseId)) {
      skipped.push({ caseId, reason: "caseId 不合安全形态 ^[A-Za-z0-9][A-Za-z0-9._-]*$（禁 / \\ .. 空白），样本未写入档案" });
      continue;
    }
    const group = caseId === "" ? NO_CASE_GROUP : caseId;
    if (!Array.isArray(grouped[group])) grouped[group] = [];
    grouped[group].push(sample);
  }
  for (const group of Object.keys(grouped)) {
    const profilePath = path.join(profilesDir, group + ".json");
    const priorProfile = readJsonObject(profilePath);
    const priorEntries = Array.isArray(priorProfile.entries) ? priorProfile.entries : [];
    /** @type {Record<string, unknown>} */
    const priorBySampleId = {};
    for (const entry of priorEntries) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof (/** @type {Record<string, unknown>} */ (entry)).sampleId === "string") {
        priorBySampleId[String((/** @type {Record<string, unknown>} */ (entry)).sampleId)] = entry;
      }
    }
    const mergedEntries = priorEntries.slice();
    for (const sample of grouped[group]) {
      const sampleId = typeof sample.sampleId === "string" ? sample.sampleId : "";
      if (sampleId !== "" && priorBySampleId[sampleId] !== undefined) continue;
      mergedEntries.push(sample);
    }
    fs.writeFileSync(profilePath, JSON.stringify({ group, entries: mergedEntries }, null, 1), "utf8");
  }
  const caseIdsPath = path.join(testDirPath(args.repoDir), CASE_IDS_FILE);
  const priorCaseIds = Array.isArray(readJsonObject(caseIdsPath).caseIds) ? /** @type {unknown[]} */ (readJsonObject(caseIdsPath).caseIds) : [];
  const caseIdSet = new Set(priorCaseIds.filter((id) => typeof id === "string"));
  for (const sample of samples) {
    const caseId = typeof sample.caseId === "string" ? sample.caseId : "";
    if (caseId !== "" && CASE_ID_SAFE_PATTERN.test(caseId)) caseIdSet.add(caseId);
  }
  fs.writeFileSync(caseIdsPath, JSON.stringify({ caseIds: Array.from(caseIdSet).sort() }, null, 1), "utf8");
  const commitHash = await commitPaths([TEST_DIR], "trellis: archive writeback（步骤 18 终态写回：manifest + caseId 分组样本 + case-ids）", args.repoDir);
  return { commitHash, skipped };
}

const ARCHIVE_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["readTestArchive", "initTestArchive", "probeArchiveInit", "writebackTestArchive"] });
