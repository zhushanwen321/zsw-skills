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

/** 后台初始化墙钟预算（毫秒，ATB-2）：init 跑全量 testCommand，取单 case 默认超时（constants DEFAULT_CASE_TIMEOUT_MS 300s）的 2 倍；constants 归其它批次，本常量落本文件 */
const ARCHIVE_INIT_TIMEOUT_MS = 600_000;
/** archive-init 登记文件名（相对 runDir/run/） */
const INIT_RECORD_FILE = "archive-init.json";
/** caseId 直接拼 profiles 文件名（INJ-4）：只放行首字符为字母数字且不含 / \\ .. 与空白的形态 */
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
 * manifest 真核（SFE-2）：可解析且 suites 为数组才算档案在场；0 字节 / 半截 manifest = 视为不存在。
 * @param {string} manifestPath
 * @returns {boolean}
 */
function manifestUsable(manifestPath) {
  if (!fs.existsSync(manifestPath)) return false;
  return Array.isArray(readJsonObject(manifestPath).suites);
}

/**
 * pid 探活：kill(pid, 0) 不报 ESRCH 即视为存活（EPERM = 存在但无权限发信号，仍算存活）。
 * pid ≤ 0 有特殊 kill 语义（进程组 / 全体进程），绝不能当普通 pid 放行。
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

/**
 * 进程启动时刻指纹（ATB-3）：ps -o lstart= 在 macOS / Linux 都可用；init 时登记、probe 时核对——
 * pid 只在进程存活期唯一，被系统复用后 kill(pid,0) 与误杀进程组都指向无关进程；启动时刻比对是
 * 不依赖 /proc 的跨平台等价核。进程不在（ps 失败）= null。
 * @param {number} pid
 * @returns {string | null}
 */
function processLstart(pid) {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const text = (result.stdout ?? "").trim();
  return result.status === 0 && text !== "" ? text : null;
}

/**
 * 从单活跃交付登记派生 runDir（宿主在步骤 1 前经 claimActiveDelivery 建立，docs/3 §4.1）：
 * 让 lib 层不改 cli 签名也能拿到执行目录；登记不在 / 不可读 = null（调用方跳过登记与探活）。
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
 * 读任务仓 .test/ 档案（manifest + 样本 + case-ids；缺失 → null）。
 * @param {string} repoDir
 * @returns {Promise<TestArchive | null>}
 */
export async function readTestArchive(repoDir) {
  const manifestPath = path.join(testDirPath(repoDir), MANIFEST_FILE);
  // SFE-2：manifest 真核——0 字节 / 半截 manifest 不再被当成已存在的档案（返回 null = 档案不存在，init 可正常初始化）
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
 * 首次后台初始化（非 E2E；不能排除 E2E 时不启动）。
 * ATB-2：启动后把 {pid, pgid, startedAt, command, status:后台执行中} 原子登记进 run/archive-init.json，
 * 使 probeArchiveInit 可按 pid 探活 / 超时按进程组终止；runDir 取显式参数，缺省从单活跃交付登记派生，
 * 两者都拿不到时无从落登记，退回旧的不登记行为（调用方接 runDir 后即生效）。
 * ATB-2 防重：登记在途且 pid 存活 = 已有一个全量测试在跑，重复调用不再起第二个进程（登记不被后者覆盖）。
 * 登记写盘失败：先按进程组终止刚 spawn 的进程再抛设施错误——无登记进程不可探活不可终止 = 永生。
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
  // SFE-6：spawn 失败（cwd 在 spawn 间隙被删 / ENOENT / EMFILE）时 error 事件异步到达——无监听 =
  // 未捕获 'error' 进程退 1，宿主按 1 当门禁红归责实现。监听把失败落登记（pid 已登记时）并吞事件，
  // 保持函数已返回的 started=false 语义；写登记失败不再抛（此处唯一目标是防崩，原因为登记 note）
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
  // detached:true 时子进程即自身进程组组长：child.pid 同时是 pgid；登记紧随 spawn 落盘——pid 只有 spawn 后可得，
  // spawn 与登记间的微小窗口内探活会看到无登记，等价于初始化未开始，无观测空洞
  if (runDir !== null) {
    // ATB-3：登记启动时刻指纹，probe 判活 / 终止前核对，pid 被无关进程复用时不再误杀其它进程组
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
        // 组已不存在 = 终止目标已达成；EPERM 时进程不属本用户，登记失败已抛，不再二次吞错
      }
      throw new Error("设施错误（退出码 2）：archive init 登记写盘失败（" + (cause instanceof Error ? cause.message : String(cause)) + "），已按进程组终止刚启动的后台初始化（pid=" + String(child.pid) + "），不留无登记进程（ATB-2）；恢复动作：排除 run/ 目录只读 / 磁盘满后重跑 archive init");
    }
  }
  return { started: true, reason: "首次建档（" + TEST_DIR + "/ 不存在）：后台初始化已按命令启动（2a，docs/3 §3.1）" + (runDir !== null ? "，pid/pgid 已登记 run/" + INIT_RECORD_FILE + "（ATB-2），可探活可超时终止" : "") };
}

/**
 * 按登记探活后台初始化（ATB-2 / SW-09）：无登记或已终态原样返回（幂等不重写）；
 * 存活且未超时 → 保持 后台执行中；已退出 → 已结束（结果未知）（detached + stdio ignore 拿不到退出码）；
 * 超时 → 按进程组 SIGTERM→1s→SIGKILL 升级终止，标 失败（超时终止）。终态结论原子写回登记。
 * ATB-3：登记带启动时刻指纹（startLstart）时，判活与终止前先比对——pid 存活但指纹不符 =
 * 原进程已退出、pid 被系统复用给无关进程，按 已结束（结果未知） 收尾，绝不向复用者进程组发信号；
 * 旧登记（无指纹）保持原 pid-only 行为。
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
    // 登记残缺（手改 / 旧版半截）：按不可观测处理为已结束，避免状态永远卡在 后台执行中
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
    // pid 复用（ATB-3）：kill(pid,0) 存活但启动时刻与登记不符——按已结束收尾，不判活更不终止
    const reused = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString(), note: "pid 启动指纹与登记不符（原初始化进程已退出，pid 被复用），按已结束收尾不终止" });
    await atomicWriteJson(file, reused);
    return reused;
  }
  if (Date.now() - startedMs <= ARCHIVE_INIT_TIMEOUT_MS) {
    return asInitRecord({ ...record, status: "后台执行中" });
  }
  const pgid = typeof record.pgid === "number" && record.pgid > 0 ? record.pgid : pid;
  if (fingerprint !== "" && processLstart(pid) !== fingerprint) {
    // 终止前重核（ATB-3）：登记到超时可达小时级，pid 可能在窗口内被复用——不符则不杀，防止误杀无关进程组
    const reused = asInitRecord({ ...record, status: "已结束（结果未知）", probedAt: new Date().toISOString(), note: "超时终止前 pid 启动指纹与登记不符（pid 被复用），取消终止按已结束收尾" });
    await atomicWriteJson(file, reused);
    return reused;
  }
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    // 进程组已不存在 = 终止目标已达成，不升级也无需记录
  }
  await new Promise((/** @type {(value: void) => void} */ resolve) => {
    setTimeout(() => resolve(), 1000);
  });
  if (pidAlive(pid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // 同上：ESRCH = 已退出；EPERM = 无权限（进程不属本用户），此时只能上报终态
    }
  }
  const killed = asInitRecord({ ...record, status: "失败（超时终止）", probedAt: new Date().toISOString() });
  await atomicWriteJson(file, killed);
  return killed;
}

/**
 * 终态写回（18：暂存样本 + caseId 分配 → .test/ 并专用 commit）。
 * 入口先探活后台初始化（SMW-9）：仍在跑且未超时 = 设施错误拒写；超时/已结束后放行。
 * manifest 与 profiles 均读—合并—写（SFE-2）：既有 suites / 样本原样保留，新 suite 与新样本幂等合并，不整文件覆盖丢历史。
 * caseId 写路径安全（INJ-4）：不合形态的样本跳过并计入返回 skipped，不静默。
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
    // 同 suiteId：本次测量（startBlobHash）胜出；旧 suite 的 command / timeoutMs 等不被置空丢历史（SFE-2）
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
      // INJ-4：caseId 直接拼 profiles 文件名，不合形态（路径穿越 / 空白）的样本跳过并上报，不静默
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
