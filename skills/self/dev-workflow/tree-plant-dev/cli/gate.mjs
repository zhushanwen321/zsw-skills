#!/usr/bin/env node
// 7.0 门禁壳（并行新入口）：6.x 副本 tree-plant.mjs / tree-plant-cases.mjs 保持原样作形态参考，本文件
// 不修改它们。职责边界：壳做接线与文件落盘，判定逻辑全部调 lib/*；攻击编排（prune/finish 派 subagent）
// 与生长层的执行编排归宿主，壳只做记录核对（记录在场 + 指纹）。
// 命令（api.md「CLI 命令」）：root / trunk / branch --name <枝名> / prune / finish / explain <命令> / status。
// 用法：node cli/gate.mjs --run <运行名> <命令> [...]（--run-dir <绝对路径> 直指运行目录，供测试与编排）。
// 在任务仓根目录运行（或 --cwd <任务仓根>）。退出码：门禁失败 1、用法/未知命令 2、通过 0。

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SpecError,
  loadSpec,
  registrationOrderProblems,
  coverageProblems,
  globHitProblems,
  enumerateGlobs,
  matchesAnyPath,
  scanNotImplemented,
} from "../lib/spec-contract.mjs";
import { computeFlowMetrics, validateFlowTier } from "../lib/flow-tier.mjs";
import { estimateSuite, parsePrereqs } from "../lib/estimate.mjs";
import { buildCommentBaseline, diffComments } from "../lib/comment-baseline.mjs";
import { loadTestRevisions, revisionProblems, sha256File } from "../lib/test-revisions.mjs";
import { reviewExemptions, fingerprintExemption, DEFAULT_SLOW_THRESHOLD_MS } from "../lib/slow-tests.mjs";
import { judgeBudgetReport } from "../lib/budget.mjs";
import { buildFinishReport, finishReportSummaryLine } from "../lib/finish-report.mjs";
import { runWithTimes } from "../lib/executor.mjs";
import { loadIntentSnapshot, fingerprintIntent } from "../lib/intent.mjs";
import { writeViews } from "../lib/views.mjs";

const DEFAULT_CASE_TIMEOUT_MS = 300_000;

// ---------- 失败信号 ----------

class GateFailure extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

class CliExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function fail(message, hint) {
  throw new GateFailure(message, hint);
}

// ---------- 调用上下文（进程内隔离，直调导出函数前先 applyCall） ----------

let CALL = null;
const cliOut = (...a) => CALL.out(...a);
const cliErr = (...a) => CALL.err(...a);

// ---------- git（一律 core.quotePath=false，来源：6.x tree-plant.mjs git()） ----------

function git(args) {
  return spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: CALL.cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function gitHead() {
  const r = git(["rev-parse", "HEAD"]);
  if (r.status !== 0) {
    fail("任务仓没有 git 提交（rev-parse HEAD 失败）", "任务仓必须是 git 仓库并完成首次提交后再跑门禁");
  }
  return r.stdout.trim();
}

function gitBranch() {
  const r = git(["branch", "--show-current"]);
  if (r.status !== 0) {
    fail("任务仓不是 git 仓库（git branch 失败）", "运行目录按 <仓库目录名>/<分支名> 归档，任务仓必须是 git 仓库");
  }
  const branch = r.stdout.trim();
  if (!branch) {
    fail("当前处于 detached HEAD（没有当前分支）", "运行目录按分支名归档：先开分支再跑门禁");
  }
  return branch;
}

/** status --porcelain=v2 --branch --untracked-files=all 的一次解析（来源：6.x tree-plant.mjs parseStatusV2） */
function parseStatusV2(out) {
  const entries = [];
  let headOid = null;
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# ")) {
      const [key, ...rest] = line.slice(2).split(" ");
      if (key === "branch.oid") headOid = rest.join(" ");
      continue;
    }
    if (line.startsWith("? ")) {
      entries.push({ path: line.slice(2), untracked: true });
      continue;
    }
    if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) {
      const tabbed = line.startsWith("2 ") ? line.split("\t")[0] : line;
      const fields = tabbed.split(" ");
      entries.push({ path: fields.slice(line.startsWith("u ") ? 10 : 8).join(" "), untracked: false });
    }
  }
  return { failed: false, headOid, entries };
}

function statusSnapshot() {
  if (!CALL.snap) CALL.snap = {};
  if (!CALL.snap.statusAll) {
    const r = git(["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);
    CALL.snap.statusAll = r.status !== 0 ? { failed: true, headOid: null, entries: [] } : parseStatusV2(r.stdout);
  }
  return CALL.snap.statusAll;
}

function statusAllPaths() {
  const snap = statusSnapshot();
  return snap.failed ? [] : snap.entries.map((e) => e.path);
}

/** base 提交以来（含工作区未提交改动）的全部改动路径。
 *  来源：6.x tree-plant.mjs changedPaths，7.0 壳简化两点——① 提交侧改用 --no-merges 一次取得普通提交
 *  文件（6.x 用 --diff-merges=first-parent 把合并文件分离出来供完成证明「只列不判」，本壳的合并清单
 *  走 legacyMergeCommitFiles 的 log --merges 形态，见 mergeTouchedFiles；范围核对两形态等价）；② 旧 git
 *  回退路径不搬（git 不支持 --first-parent 时按 git 调用失败红出声）。first-parent 排除合并带入的
 *  上游改动这一语义不变（实证 P5：逐枝基线下合并让上游改动全落进核对区间，枝门禁死锁或误红）。 */
function changedPaths(baseCommit) {
  const paths = new Set();
  const head = gitHead();
  if (head !== baseCommit) {
    const log = git(["log", "--first-parent", "--no-merges", "--name-only", "--format=", `${baseCommit}..HEAD`]);
    if (log.status !== 0) {
      fail(`git log 失败（${(log.stderr || "").trim().slice(0, 160)}）`, "范围核对按 baseCommit 枚举提交侧改动，baseCommit 须为有效提交");
    }
    for (const line of log.stdout.split(/\r?\n/)) {
      const p = line.trim();
      if (p) paths.add(p);
    }
  }
  if (!statusSnapshot().failed) for (const p of statusAllPaths()) paths.add(p);
  return filterIgnored([...paths]);
}

/** 合并提交带入的文件（只列不判；来源：6.x tree-plant.mjs legacyMergeCommitFiles 同款三段形态） */
function mergeTouchedFiles(baseCommit) {
  const rev = git(["log", "--merges", "--format=%H %s", `${baseCommit}..HEAD`]);
  if (rev.status !== 0) return [];
  const out = [];
  for (const line of rev.stdout.split(/\r?\n/).filter(Boolean)) {
    const commit = line.slice(0, 40);
    const subject = line.slice(41).trim();
    const d = git(["diff", "--name-only", `${commit}^1`, commit]);
    const files = d.status === 0 ? d.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    out.push({ commit, subject, files });
  }
  return out;
}

/** gitignore 风格最小匹配（来源：6.x tree-plant.mjs pathMatchesPattern）：尾 / 目录前缀；** 跨层；* 单段内通配 */
function pathMatchesPattern(p, pat) {
  if (pat.endsWith("/")) return p.startsWith(pat);
  const segs = p.split("/");
  const pats = pat.split("/");
  const match = (i, j) => {
    if (i === segs.length && j === pats.length) return true;
    if (j === pats.length) return false;
    if (pats[j] === "**") {
      for (let k = i; k <= segs.length; k++) if (match(k, j + 1)) return true;
      return false;
    }
    if (i === segs.length) return false;
    const rx = new RegExp("^" + pats[j].replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
    return rx.test(segs[i]) && match(i + 1, j + 1);
  };
  return match(0, 0);
}

function filterIgnored(paths) {
  const pats = CALL.config?.ignoreChangedPaths;
  return paths.filter((p) => !(Array.isArray(pats) && pats.some((pat) => pathMatchesPattern(p, String(pat)))));
}

// ---------- 运行目录解析 ----------

/** 运行名 slug（来源：6.x tree-plant.mjs slugifyRunName 同款） */
export function slugifyRunName(raw) {
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

function todayStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
}

/** <home>/<仓库目录名>/<分支名>/<slug>-<日期段>（来源：6.x tree-plant.mjs runDirFor 同款） */
export function runDirPathFor({ repoDir, branch, runName, home, now }) {
  const slug = slugifyRunName(runName);
  return path.join(home, path.basename(repoDir), branch, `${slug}-${todayStamp(now)}`);
}

/** 运行目录解析：--run-dir 直指（测试与编排用）或按 --run 沿 6.x 规则推导（沿用最近 slug-日期 目录，
 *  跨日继续同一次运行）。7.0 不迁移 6.x 旧运行目录（design 显式不做），迁移逻辑不搬。 */
function resolveRunDir(argv, env) {
  const explicit = argValue(argv, "--run-dir");
  if (explicit !== null) {
    const abs = path.resolve(explicit);
    fs.mkdirSync(path.join(abs, "run"), { recursive: true });
    return abs;
  }
  const runName = argValue(argv, "--run") ?? env?.TP_RUN ?? null;
  if (runName === null) {
    cliErr("用法：node cli/gate.mjs --run <运行名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名]");
    cliErr("  或用 --run-dir <运行目录绝对路径> 直指运行目录（测试与编排形态）");
    throw new CliExit(2);
  }
  if (typeof runName !== "string" || runName.trim() === "" || /[/\\\0]/.test(runName)) {
    fail(`运行名非法：「${runName}」`, "运行名不能为空，也不能含路径分隔符（它是运行目录的路径段）");
  }
  const slug = slugifyRunName(runName);
  if (slug === "") fail(`运行名「${runName}」slug 化后为空`, "运行名至少要含一个字母、数字、中文、_ 或 -");
  const branch = gitBranch();
  const home = typeof env?.TP_HOME === "string" && env.TP_HOME.trim() !== "" ? env.TP_HOME : path.join(os.homedir(), ".tree-plant");
  const base = path.join(home, path.basename(CALL.cwd), branch);
  let dir = path.join(base, `${slug}-${todayStamp()}`);
  try {
    const existing = fs.readdirSync(base).filter((n) => n.startsWith(`${slug}-`) && /^\d{8}$/.test(n.slice(slug.length + 1))).sort();
    if (existing.length > 0) dir = path.join(base, existing[existing.length - 1]);
  } catch { /* base 不存在：用今天的日期段 */ }
  fs.mkdirSync(path.join(dir, "run"), { recursive: true });
  return dir;
}

// ---------- 配置 ----------

/** 合法键全集（api.md 运行配置）：6.x 全部键保留 + 7.0 新增五个（specVersion/flowTier/specDir/
 *  slowTestThresholdMs/suiteWallBudgetMs）。无法识别的键立即报错——静默忽略会让拼写错误的检查项
 *  配置失去声明力（6.x 实证）。 */
const CONFIG_KEYS_6X = ["testCommand", "typecheckCommand", "ignoreChangedPaths", "subagentRoles", "caseConcurrency", "caseTimeoutMs", "testTimeoutMs", "evidenceRoots", "caseRunner", "session", "relatedTestCommand"];
const CONFIG_KEYS_7 = [...CONFIG_KEYS_6X, "specVersion", "flowTier", "specDir", "slowTestThresholdMs", "suiteWallBudgetMs"];
const SPEC_SCAN_DIRS = new Set(["test", "tests", "__tests__"]);

const isPosInt = (v) => typeof v === "number" && Number.isInteger(v) && v > 0;
const isFilled = (v) => typeof v === "string" && v.trim() !== "";

/** 配置解析与校验（纯函数，导出给测试）：返回带缺省值的解析结果。
 *  为什么不做类型转换、缺失不回落：specVersion/flowTier 缺失静默回落正是 E10 要消除的风险。 */
export function parseGateConfig(text, configFile) {
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new GateFailure(`${configFile} 解析失败`, `${e.message}——按该位置修正 JSON 语法后重跑（支持字段：${CONFIG_KEYS_7.join("、")}）`);
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new GateFailure(`${configFile} 顶层须是对象`, `支持字段：${CONFIG_KEYS_7.join("、")}`);
  }
  const unknown = Object.keys(cfg).filter((k) => !CONFIG_KEYS_7.includes(k));
  if (unknown.length > 0) {
    throw new GateFailure(`${configFile} 存在无法识别的配置键：${unknown.join("、")}`, `合法键：${CONFIG_KEYS_7.join("、")}——无法识别的键会被静默忽略，配置失去声明力；拼写错误在这里拦下`);
  }
  const problems = [];
  if (!Number.isInteger(cfg.specVersion) || cfg.specVersion !== 1) {
    problems.push(`specVersion 须为 1（本版只接受 1），收到 ${JSON.stringify(cfg.specVersion ?? null)}——必填无缺省（E10）`);
  }
  if (cfg.flowTier !== "core" && cfg.flowTier !== "full") {
    problems.push(`flowTier 须为 "core" 或 "full"，收到 ${JSON.stringify(cfg.flowTier ?? null)}——必填无缺省，缺失不默认 core（E10：静默回落到轻检查表正是要消除的风险）`);
  }
  let specDir = "spec";
  if (cfg.specDir !== undefined) {
    const raw = cfg.specDir;
    if (typeof raw !== "string" || raw.trim() === "" || raw.trim() === ".") {
      problems.push(`specDir 须为非空的任务仓相对路径，收到 ${JSON.stringify(raw)}`);
    } else {
      const norm = raw.trim().replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
      if (raw.startsWith("/") || norm.some((s) => s === "..")) {
        problems.push(`specDir 须为任务仓相对路径且不得含 ..，收到 ${JSON.stringify(raw)}`);
      } else {
        specDir = norm.join("/");
        if (SPEC_SCAN_DIRS.has(norm[0])) {
          problems.push(`specDir 不得位于 test/tests/__tests__ 扫描目录内，收到 ${JSON.stringify(raw)}——测试注册目录与规格目录分离（D2）`);
        }
      }
    }
  }
  let slowTestThresholdMs = DEFAULT_SLOW_THRESHOLD_MS;
  if (cfg.slowTestThresholdMs !== undefined) {
    const v = cfg.slowTestThresholdMs;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      problems.push(`slowTestThresholdMs 须为 >0 的数字（G6 审查阈值），收到 ${JSON.stringify(v)}`);
    } else slowTestThresholdMs = v;
  }
  if (cfg.suiteWallBudgetMs !== undefined && !isPosInt(cfg.suiteWallBudgetMs)) {
    problems.push(`suiteWallBudgetMs 须为正整数（整套墙钟预算），收到 ${JSON.stringify(cfg.suiteWallBudgetMs)}`);
  }
  if (cfg.caseConcurrency !== undefined) {
    const v = cfg.caseConcurrency;
    const ok = v === "auto" || isPosInt(v);
    if (!ok) problems.push(`caseConcurrency 须为 ≥1 的整数或 "auto"，收到 ${JSON.stringify(v)}`);
  }
  for (const key of ["caseTimeoutMs", "testTimeoutMs"]) {
    if (cfg[key] !== undefined && !isPosInt(cfg[key])) {
      problems.push(`${key} 须为正整数毫秒，收到 ${JSON.stringify(cfg[key])}`);
    }
  }
  if (cfg.session !== undefined) {
    const s = cfg.session;
    const okShape = s !== null && typeof s === "object" && !Array.isArray(s) && isFilled(s.id) && isFilled(s.cmd) && String(s.cmd).includes("{id}");
    if (!okShape) {
      problems.push(`session 须是 {"id":"<会话标识>","cmd":"<含 {id} 占位的读取命令>"}，收到 ${JSON.stringify(s)}`);
    }
  }
  if (cfg.subagentRoles !== undefined && (cfg.subagentRoles === null || typeof cfg.subagentRoles !== "object" || Array.isArray(cfg.subagentRoles))) {
    problems.push(`subagentRoles 须是对象（{ deepReview, points?, executor? }），收到 ${JSON.stringify(cfg.subagentRoles)}`);
  }
  if (cfg.ignoreChangedPaths !== undefined && (!Array.isArray(cfg.ignoreChangedPaths) || cfg.ignoreChangedPaths.some((p) => typeof p !== "string"))) {
    problems.push("ignoreChangedPaths 须为字符串数组（gitignore 风格模式）");
  }
  if (cfg.caseRunner !== undefined) {
    problems.push("caseRunner 在 7.0 壳未接线（本版内置并发池执行全部 case）——从运行配置删除该键，或回报接线需求");
  }
  if (problems.length > 0) {
    throw new GateFailure(`${configFile} 配置非法：\n- ${problems.join("\n- ")}`, "逐项修正后重跑；字段语义见运行配置表");
  }
  return { ...cfg, specDir, slowTestThresholdMs, suiteWallBudgetMs: cfg.suiteWallBudgetMs };
}

function readGateConfig() {
  if (CALL.config) return CALL.config;
  const file = path.join(CALL.runDir, "tree-plant.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    fail(`运行配置不存在：${file}`, `在该路径建立运行配置，如 {"specVersion":1,"flowTier":"core","subagentRoles":{"deepReview":"<档位>"},"testCommand":"..."}——7.0 的运行配置含规格声明（specVersion/flowTier/specDir）`);
  }
  CALL.config = parseGateConfig(text, "tree-plant.json");
  return CALL.config;
}

/** 生效并发度：整数照用、"auto" 自适应 1–3 取上限 3、未配置固定 1（6.x 口径） */
export function caseConcurrencyValue(cfg) {
  if (cfg?.caseConcurrency === "auto") return 3;
  if (isPosInt(cfg?.caseConcurrency)) return cfg.caseConcurrency;
  return 1;
}

function resolveCaseTimeout(c, cfg) {
  if (c !== null && typeof c === "object" && isPosInt(c["超时"])) return c["超时"];
  if (isPosInt(cfg?.caseTimeoutMs)) return cfg.caseTimeoutMs;
  return DEFAULT_CASE_TIMEOUT_MS;
}

function testTimeoutValue(cfg) {
  if (isPosInt(cfg?.testTimeoutMs)) return cfg.testTimeoutMs;
  if (isPosInt(cfg?.caseTimeoutMs)) return cfg.caseTimeoutMs;
  return DEFAULT_CASE_TIMEOUT_MS;
}

/** 测试入口：显式 testCommand 优先；缺省读 package.json scripts.test（6.x 缺省形态沿用）。
 *  两处都没有 = 无全量口径（红出声，不静默跳过测试关）。 */
function resolveTestCommand(cfg, cwd) {
  if (isFilled(cfg?.testCommand)) return cfg.testCommand;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (isFilled(pkg?.scripts?.test)) return pkg.scripts.test;
  } catch { /* 无 package.json 或不可读：按缺省缺失处理 */ }
  return null;
}

// ---------- 运行记录（内嵌内容哈希，来源：6.x tree-plant.mjs writeRun/loadRun/readRunTolerant 同款语义） ----------

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function runPath(name) {
  return path.join(CALL.runDir, "run", `${name}.json`);
}

function writeRun(name, payload) {
  fs.mkdirSync(path.join(CALL.runDir, "run"), { recursive: true });
  const body = { phase: name, generatedAt: new Date().toISOString(), runDir: CALL.runDir, flow: CALL.config?.flowTier ?? null, ...payload };
  body.hash = sha256(JSON.stringify({ ...body, hash: undefined }));
  fs.writeFileSync(runPath(name), JSON.stringify(body, null, 2));
  return body;
}

function verifyHash(body) {
  if (body === null || typeof body !== "object") return false;
  return sha256(JSON.stringify({ ...body, hash: undefined })) === body.hash;
}

function loadRun(name) {
  const file = runPath(name);
  if (!fs.existsSync(file)) fail(`run/${name}.json 不存在`, `先运行 cli/gate.mjs ${name.split("-")[0]}${name.startsWith("branch-") ? ` --name ${name.slice("branch-".length)}` : ""}`);
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail(`run/${name}.json 解析失败`, `${e.message}——重跑对应命令`);
  }
  if (!verifyHash(body)) fail(`run/${name}.json 哈希不符，记录被手改`, `重跑对应命令刷新记录`);
  if (!body.pass) fail(`run/${name}.json 记录为未通过`, `查看该文件 checks 字段定位红项后重跑`);
  return body;
}

/** 宽容读记录：缺失、损坏或哈希不符返回 null（诊断与可选基线用；终裁证据走 loadRun 严格口径） */
function readRunTolerant(name) {
  const file = runPath(name);
  if (!fs.existsSync(file)) return null;
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    return verifyHash(body) ? body : null;
  } catch {
    return null;
  }
}

// ---------- timing 记录 ----------

function writeTiming(phase, rows, extra = {}) {
  fs.mkdirSync(path.join(CALL.runDir, "run"), { recursive: true });
  const body = { phase, generatedAt: new Date().toISOString(), caseMs: rows, ...extra };
  fs.writeFileSync(path.join(CALL.runDir, "run", `timing-${phase}.json`), JSON.stringify(body, null, 2));
}

/** 追加流水：extra 增加 flow、cpuTotalMs、cpuUnknownCount（api.md 运行目录布局） */
function appendHistory({ phase, pass, totalMs, rows }) {
  const list = Array.isArray(rows) ? rows : [];
  let cpuTotalMs = 0;
  let cpuUnknownCount = 0;
  for (const r of list) {
    if (typeof r?.cpuMs === "number" && Number.isFinite(r.cpuMs)) cpuTotalMs += r.cpuMs;
    else cpuUnknownCount += 1;
  }
  const rec = { phase, pass, generatedAt: new Date().toISOString(), totalMs, caseCount: list.length, flow: CALL.config?.flowTier ?? null, cpuTotalMs, cpuUnknownCount };
  fs.mkdirSync(path.join(CALL.runDir, "run"), { recursive: true });
  fs.appendFileSync(path.join(CALL.runDir, "run", "timing-history.jsonl"), `${JSON.stringify(rec)}\n`);
}

// ---------- 共用启动前置 ----------

function assertNotAborted() {
  const marker = path.join(CALL.runDir, "run", "ABORTED");
  if (fs.existsSync(marker)) {
    const note = fs.readFileSync(marker, "utf8").trim();
    fail(`运行已中止：${marker} 标记在场${note ? `（标记内容：${note.slice(0, 120)}）` : ""}`, "先处理中止原因，确认要继续时删除该标记文件再重跑——门禁只读标记，不自己删除");
  }
}

async function loadSpecOrFail(specDirAbs) {
  try {
    return await loadSpec(specDirAbs);
  } catch (err) {
    if (err instanceof SpecError) fail(err.message, err.hint);
    throw err;
  }
}

// ---------- 基线（骨架哈希 / 测试注册 / 注释 / intent） ----------

/** 骨架哈希冻结清单 = lockedGlobs 命中集 + 规格入口两文件。为什么规格两文件恒入冻结清单：它们是
 *  唯一权威源本体（G1/G3），root 后改动 = 设计修订必须重跑 root；只靠 lockedGlobs 登记会把「忘了把
 *  规格登记进锁定清单」变成静默漂移。 */
function frozenFiles(specDirRel, lockedGlobs, cwd) {
  const r = enumerateGlobs([...lockedGlobs, `${specDirRel}/layers.mjs`, `${specDirRel}/tests.mjs`], { cwd });
  if (r.error) fail(`骨架哈希基线枚举失败：${r.error}`, "冻结清单依赖 git ls-files 枚举（在任务仓根运行）");
  const out = [];
  for (const p of r.files) {
    const h = sha256File(path.join(cwd, p));
    if (h === null) fail(`骨架文件不可读：${p}`, "冻结清单必须提全，读不到的文件不能静默跳过");
    out.push({ path: p, sha256: h });
  }
  return out;
}

function testFilesBaseline(testGlobs, cwd) {
  const r = enumerateGlobs(testGlobs, { cwd });
  if (r.error) fail(`测试注册基线枚举失败：${r.error}`, "testGlobs 枚举依赖 git ls-files（在任务仓根运行）");
  const out = [];
  for (const p of r.files) {
    const h = sha256File(path.join(cwd, p));
    if (h === null) fail(`测试文件不可读：${p}`, "testFiles 基线必须提全（C7 删除测试同样须修订登记）");
    out.push({ path: p, sha256: h });
  }
  return out;
}

function frozenDrift(frozen, cwd) {
  const changed = [];
  for (const entry of Array.isArray(frozen) ? frozen : []) {
    if (entry === null || typeof entry !== "object" || !isFilled(entry.path) || !isFilled(entry.sha256)) continue;
    if (sha256File(path.join(cwd, entry.path)) !== entry.sha256) changed.push(entry.path);
  }
  return changed;
}

/** 注释基线扫描清单：任务根全部文件 + 规格目录。基线覆盖整个任务面——G9 拦的是开发期在任务根内
 *  新增/改动的解释性注释，不只盯锁定文件。 */
function commentScanFiles(taskRoots, specDirRel, cwd) {
  const patterns = [...taskRoots.map((r) => `${String(r).replace(/\/+$/, "")}/**`), `${specDirRel}/**`];
  const r = enumerateGlobs(patterns, { cwd });
  if (r.error) fail(`注释基线枚举失败：${r.error}`, "扫描清单依赖 git ls-files 枚举（在任务仓根运行）");
  return r.files;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

const intentPath = () => path.join(CALL.runDir, "run", "intent.json");
const commentBaselinePath = () => path.join(CALL.runDir, "run", "comment-baseline.json");
const revisionsPath = () => path.join(CALL.runDir, "run", "test-revisions.json");
const reviewsDir = () => path.join(CALL.runDir, "run", "reviews");

/** 基线复检（trunk/branch/finish 共用）：骨架冻结、intent 指纹、注释比对、测试修订登记。
 *  返回 { problems, notes, limitations }。root 不走这里（root 是基线的建立方）。 */
function verifyBaselines(rootRecord, spec, cfg, cwd) {
  const problems = [];
  const notes = [];
  const limitations = [];
  const drift = frozenDrift(rootRecord.frozenFiles, cwd);
  if (drift.length > 0) {
    problems.push(`骨架已变（root 基线后改动 ${drift.length} 个文件：${drift.slice(0, 5).join("、")}${drift.length > 5 ? "…" : ""}）——设计修订须重跑 root 更新基线再继续`);
  }
  const intent = loadIntentSnapshot(intentPath());
  if (!intent.exists) {
    problems.push("run/intent.json 不在场（root 记录过指纹）——宿主重新导出恢复");
  } else {
    problems.push(...intent.problems);
    if (intent.snapshot && rootRecord.intentFingerprint && fingerprintIntent(intent.snapshot) !== rootRecord.intentFingerprint) {
      problems.push("intent.json 与 root 记录的指纹不符（快照被手工改动）——重新导出覆盖恢复（lib/intent.mjs reexportIntentSnapshot 会登记差异清单），核对差异后重跑受影响门禁");
    }
  }
  const baseline = readJsonFile(commentBaselinePath());
  if (baseline === undefined) {
    problems.push(`run/comment-baseline.json 缺失——注释基线快照由 root 建立并落盘，先重跑 root`);
  } else {
    const diff = diffComments({ baseline, files: commentScanFiles(spec.taskRoots, cfg.specDir, cwd), cwd });
    problems.push(...diff.problems);
    for (const v of diff.violations) {
      problems.push(`开发期${v.kind}解释性注释：${v.file}:${v.line}「${v.text.slice(0, 60)}」——G9/R1 读法 B：实现代理移除该注释，必要解释走设计修订（改规格并重跑 root）`);
    }
    for (const n of diff.notices) notes.push(n);
    limitations.push(...(Array.isArray(diff.limitations) ? diff.limitations : []));
  }
  const rev = loadTestRevisions(revisionsPath());
  problems.push(...rev.problems);
  const rp = revisionProblems({ testFiles: rootRecord.testFiles, revisions: rev.revisions, cwd });
  problems.push(...rp.problems);
  notes.push(...rp.notices);
  return { problems, notes, limitations };
}

// ---------- 范围核对 ----------

/** 范围核对：改动路径须落在任务根 ∪ 规格目录（规格目录自动计入），且不碰禁改路径。
 *  匹配语义用 spec-contract 的 matchesAnyPath（路径段级比较，同前缀兄弟目录不误判）。 */
export function scopeProblems({ changed, taskRoots, forbiddenPaths, specDir }) {
  const problems = [];
  const allowed = [...taskRoots, specDir];
  for (const p of changed) {
    if (!matchesAnyPath(p, allowed)) {
      problems.push(`改动越出任务根：${p}——范围白名单 ${allowed.join("、")}；要改它回 specDir/layers.mjs 改 taskRoots 后重跑 root`);
    }
    if (matchesAnyPath(p, forbiddenPaths)) {
      problems.push(`改动命中禁改路径：${p}——禁改路径不得触碰（G11：任务根声明与范围核对）`);
    }
  }
  return problems;
}

// ---------- case 执行 ----------

/** 预期判据解析（6.x acceptance 表同款三形态）：exit:N / contains:子串 / not-contains:子串，
 *  分号分隔；缺省 exit:0。形态非法的判据按红处理不中断整阶段。 */
export function parseExpectations(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [{ kind: "exit", value: 0, check: "exit:0（缺省）" }];
  const out = [];
  for (const token of String(raw).split(";")) {
    const t = token.trim();
    if (t === "") continue;
    const m = /^(exit|contains|not-contains):(.*)$/s.exec(t);
    if (!m) {
      out.push({ kind: "invalid", value: t, check: t });
      continue;
    }
    if (m[1] === "exit") {
      const n = Number(m[2]);
      out.push(Number.isInteger(n) ? { kind: "exit", value: n, check: t } : { kind: "invalid", value: t, check: t });
    } else {
      out.push({ kind: m[1], value: m[2], check: t });
    }
  }
  if (out.length === 0) return [{ kind: "exit", value: 0, check: "exit:0（缺省）" }];
  return out;
}

/** 判据核对：读对外可观察事实（退出码、stdout+stderr 子串）——真机与轻量同口径。 */
export function verdictProblems({ status, output }, expectations) {
  const problems = [];
  for (const e of expectations) {
    if (e.kind === "invalid") {
      problems.push({ check: e.check, ok: false, note: "预期 判据形态非法——须为 exit:N / contains:子串 / not-contains:子串（分号分隔）" });
    } else if (e.kind === "exit") {
      const ok = status === e.value;
      problems.push({ check: e.check, ok, note: ok ? "" : `exit ${status === null ? "无（被杀/未退出）" : status} ≠ ${e.value}` });
    } else if (e.kind === "contains") {
      const ok = String(output ?? "").includes(e.value);
      problems.push({ check: e.check, ok, note: ok ? "" : `输出不含「${e.value.slice(0, 60)}」` });
    } else {
      const ok = !String(output ?? "").includes(e.value);
      problems.push({ check: e.check, ok, note: ok ? "" : `输出含被禁子串「${e.value.slice(0, 60)}」` });
    }
  }
  return problems;
}

/** 阶段键：与 estimate.mjs / G12 登记顺序核对同一归类口径（trunk/E2E → trunk，比较不区分大小写） */
export function stageKeyOf(c) {
  const rel = c?.["关联层"];
  if (typeof rel !== "string" || rel.trim() === "") return null;
  const t = rel.trim().toLowerCase();
  return t === "trunk" || t === "e2e" ? "trunk" : rel.trim();
}

const tail = (s, n = 500) => {
  const t = String(s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…（截断）` : t;
};

/** 单条命令执行（双口径记账）：墙钟 = 包含 runWithTimes 全程；CPU/超时终止/孤儿残留口径 =
 *  executor.runWithTimes（D3：宁记 unknown 不给偏小的数）。 */
async function runShellCommand(cmd, { timeoutMs, cwd }) {
  const t0 = Date.now();
  const r = await runWithTimes(cmd, { timeoutMs, cwd });
  return { ...r, wallMs: Date.now() - t0, output: `${r.stdout}\n${r.stderr}` };
}

/** 同阶段 case 并发池：首适扫描、独占运行期不启他案、同资源键互斥、前置完成才启动——
 *  启动语义对齐 estimate.simulateStage（静态预排）与 executor.runLayerNodes（层内执行），
 *  预排与实跑同一调度模型，预估对比才可比。前置只表达顺序：前置失败不拦后继（诊断靠 verdict）。 */
async function runCasePool(items, { concurrency, runOne }) {
  const results = new Array(items.length);
  const started = items.map(() => false);
  const doneIds = new Set();
  const activeKeys = new Set();
  let running = 0;
  let wake = null;
  const land = (i, result) => {
    started[i] = true;
    running -= 1;
    doneIds.add(items[i].c.id);
    for (const k of items[i].resources) activeKeys.delete(k);
    results[i] = result;
    const w = wake;
    wake = null;
    w?.();
  };
  const start = (i) => {
    started[i] = true;
    running += 1;
    for (const k of items[i].resources) activeKeys.add(k);
    Promise.resolve().then(() => runOne(items[i])).then(
      (r) => land(i, r),
      (err) => land(i, { id: items[i].c.id, pass: false, exit: null, verdicts: [{ check: "执行", ok: false, note: String(err?.message ?? err) }], row: { id: items[i].c.id, ms: 0, cpuMs: "unknown" }, outputTail: "" }),
    );
  };
  for (;;) {
    const next = items.findIndex((it, i) =>
      !started[i]
      && running < concurrency
      && !(it.exclusive && running > 0)
      && it.resources.every((k) => !activeKeys.has(k))
      && it.after.every((d) => doneIds.has(d)));
    if (next >= 0) {
      start(next);
      continue;
    }
    if (running === 0) break;
    await new Promise((resolve) => { wake = resolve; });
  }
  // 防御：前置悬空/成环时条目永不满足启动条件，不让坏登记把池挂死——按未执行红处理
  //（跨阶段前置应在 root 被 estimateSuite 判 undetermined 拦下，这里保池必定终止）
  for (const [i, it] of items.entries()) {
    if (results[i] === undefined) {
      results[i] = {
        id: it.c.id,
        pass: false,
        exit: null,
        verdicts: [{ check: "执行", ok: false, note: `未执行：前置 ${it.after.join("、")} 在本阶段未完成（悬空或成环）` }],
        row: { id: it.c.id, ms: 0, cpuMs: "unknown", cpuNote: "未执行（前置未满足）" },
        outputTail: "",
      };
    }
  }
  return results;
}

/** 一批 case（同阶段）的执行与记账：返回 { rows, results }。每条落地打一行进度。 */
async function runCases({ cases, cfg, cwd, label }) {
  const concurrency = caseConcurrencyValue(cfg);
  const items = [];
  const invalid = [];
  for (const c of Array.isArray(cases) ? cases : []) {
    if (c === null || typeof c !== "object" || !isFilled(c.id) || !isFilled(c["命令"])) {
      invalid.push(`case 登记缺 id 或 命令（${JSON.stringify(c)?.slice(0, 80)}）——先过 root 规格校验`);
      continue;
    }
    const pre = parsePrereqs(c["前置"]) ?? { after: [], exclusive: false };
    const res = c["资源"];
    const resources = (typeof res === "string" ? res : Array.isArray(res) ? res : []).map((k) => String(k).trim()).filter(Boolean);
    items.push({ c, after: pre.after, exclusive: pre.exclusive, resources, timeoutMs: resolveCaseTimeout(c, cfg) });
  }
  const seenIds = new Set(items.map((it) => it.c.id));
  for (const it of items) {
    for (const d of it.after) {
      if (!seenIds.has(d)) invalid.push(`case ${it.c.id} 的 前置 引用不存在的编号：${d}（须同阶段登记）`);
    }
  }
  const results = items.length > 0
    ? await runCasePool(items, {
        concurrency,
        runOne: async (it) => {
          const r = await runShellCommand(it.c["命令"], { timeoutMs: it.timeoutMs, cwd });
          const expectations = parseExpectations(it.c["预期"]);
          const verdicts = verdictProblems({ status: r.status, output: r.output }, expectations);
          const row = r.cpuNote ? { id: it.c.id, ms: r.wallMs, cpuMs: r.cpuMs, cpuNote: r.cpuNote } : { id: it.c.id, ms: r.wallMs, cpuMs: r.cpuMs };
          return { id: it.c.id, pass: verdicts.every((v) => v.ok), exit: r.status, verdicts, row, outputTail: tail(r.output, 800), timedOut: r.timedOut };
        },
      })
    : [];
  const rows = results.map((r) => r.row);
  for (const r of results) {
    const bad = r.verdicts.filter((v) => !v.ok);
    if (bad.length === 0) cliOut(`  ✓ ${label} ${r.id}（墙钟 ${r.row.ms}ms / CPU ${typeof r.row.cpuMs === "number" ? `${r.row.cpuMs}ms` : "unknown"}）`);
    else cliErr(`  ✗ ${label} ${r.id}：${bad.map((v) => `${v.check}${v.note ? `（${v.note}）` : ""}`).join("；")}\n      输出尾：${r.outputTail.replace(/\n/g, "\n      ")}`);
  }
  return { rows, results, invalid };
}

// ---------- 静态集成核对 ----------

/** 节点关联单测在场核对：节点 tests 字段指向的文件必须存在——关联单测被删/改名是层末集成的
 *  缺口出声（运行期真实集成由宿主经执行器在生长阶段完成，门禁不编排，见枝报告取舍）。 */
function nodeTestsProblems(spec, cwd) {
  const problems = [];
  for (const [li, layer] of spec.layers.entries()) {
    for (const node of Array.isArray(layer) ? layer : []) {
      if (node === null || typeof node !== "object" || !Array.isArray(node.tests)) continue;
      for (const t of node.tests) {
        if (typeof t !== "string") continue;
        if (!fs.existsSync(path.join(cwd, t))) {
          problems.push(`节点 ${node.id} 的关联单测缺失：${t}——文件被删或改名；恢复文件或回 specDir 改节点 tests 后重跑 root`);
        }
      }
      void li;
    }
  }
  return problems;
}

// ---------- 各命令 ----------

/** root：规格加载与全部静态门禁 + 基线建立（骨架哈希/测试注册/注释/intent 指纹）+ 生成视图 + 范围核对 */
async function cmdRoot() {
  const t0 = Date.now();
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL.cwd;
  const problems = [];
  const notes = [];
  if (!(cfg.subagentRoles !== null && typeof cfg.subagentRoles === "object" && isFilled(cfg.subagentRoles?.deepReview))) {
    problems.push('subagentRoles.deepReview 未配置——质量敏感环节（设计/核实/攻击/复审）按深评角色派发，运行配置必配（未配置 root 即红）');
  }
  const head = gitHead();
  const prevRoot = readRunTolerant("root");
  const baseCommit = typeof prevRoot?.baseCommit === "string" && prevRoot.baseCommit ? prevRoot.baseCommit : head;

  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  problems.push(...coverageProblems(spec.layers).map((p) => `层覆盖红：${p}`));
  problems.push(...globHitProblems("lockedGlobs", spec.lockedGlobs, { cwd }));
  problems.push(...globHitProblems("testGlobs", spec.testGlobs, { cwd }));
  if (cfg.flowTier === "full" && spec.lockedGlobs.length === 0) {
    problems.push('full 档位的 lockedGlobs 不得为空——full 的契约漂移检查没有对象（无设计锁定文件时用 core 档位）');
  }
  if (!spec.cases.some((c) => stageKeyOf(c) === "trunk")) {
    problems.push("cases 无任何 trunk/E2E 行——G12 要求 E2E case 壳先于领域流程行登记（层序首层产物的测试）");
  }
  problems.push(...registrationOrderProblems(spec.cases).map((p) => `登记顺序红：${p}`));

  // E10 档位判定（root 只升不降：prevFlow 取上次 root 记录）
  const lockedEnum = enumerateGlobs(spec.lockedGlobs, { cwd });
  if (lockedEnum.error) fail(`lockedGlobs 枚举失败：${lockedEnum.error}`, "规模指标与冻结清单依赖 git ls-files 枚举");
  const metrics = computeFlowMetrics(spec, { lockedFileCount: lockedEnum.files.length, slowTestThresholdMs: cfg.slowTestThresholdMs });
  const tier = validateFlowTier(cfg.flowTier, metrics, prevRoot?.flow);
  if (!tier.ok) problems.push(...tier.problems);
  else cliOut(`  · ${tier.summary}`);

  // 基线建立
  const frozen = frozenFiles(cfg.specDir, spec.lockedGlobs, cwd);
  const testFiles = testFilesBaseline(spec.testGlobs, cwd);
  const baseline = buildCommentBaseline({ files: commentScanFiles(spec.taskRoots, cfg.specDir, cwd), cwd });
  problems.push(...baseline.problems);
  for (const lim of baseline.limitations) notes.push(`注释基线限制：${typeof lim === "string" ? lim : JSON.stringify(lim)}——非 js/ts 扩展名不解析，出声不拦截`);
  fs.mkdirSync(path.join(CALL.runDir, "run"), { recursive: true });
  fs.writeFileSync(commentBaselinePath(), JSON.stringify(baseline, null, 2));

  // intent 在场与指纹
  const intent = loadIntentSnapshot(intentPath());
  if (!intent.exists) {
    problems.push(`run/intent.json 不在场——宿主经会话读取工具导出用户消息（上游 JSON → lib/intent.mjs importIntentExport → reexportIntentSnapshot 落盘 ${intentPath()}），目标攻击与范围溯源按它回对原话`);
  } else {
    problems.push(...intent.problems);
    if (intent.snapshot) notes.push(`intent 快照：会话 ${intent.snapshot.session.id}，消息 ${intent.snapshot.messages.length} 条，指纹 ${fingerprintIntent(intent.snapshot).slice(0, 12)}…`);
  }
  const intentFingerprint = intent.snapshot ? fingerprintIntent(intent.snapshot) : null;

  // 放行口径预检：预算关缺两预算、硬超时关缺超时值 = 无放行依据（红出声，不静默放行）
  for (const c of spec.cases) {
    const hasBudget = typeof c?.["预算wall"] === "number" || typeof c?.["预算cpu"] === "number" || c?.["预算cpu"] === "unknown";
    if (!hasBudget) problems.push(`case ${c?.id ?? "(id 缺失)"} 无放行依据：预算wall 与 预算cpu 都未登记——预算关两分支均不可用，finish 必红`);
    if (resolveCaseTimeout(c, cfg) === DEFAULT_CASE_TIMEOUT_MS && !isPosInt(c?.["超时"]) && !isPosInt(cfg.caseTimeoutMs)) {
      problems.push(`case ${c?.id ?? "(id 缺失)"} 无硬超时依据：超时 未登记且运行配置未配 caseTimeoutMs——硬超时关不可判`);
    }
    for (const v of parseExpectations(c?.["预期"])) {
      if (v.kind === "invalid") problems.push(`case ${c?.id ?? "(id 缺失)"} 的 预期 判据非法：「${v.value}」——须为 exit:N / contains:子串 / not-contains:子串`);
    }
  }

  // G13 总耗时预估（设计期报红：超预算与不可判定都红）
  const estimate = estimateSuite(spec, { concurrency: caseConcurrencyValue(cfg), suiteWallBudgetMs: cfg.suiteWallBudgetMs });
  if (estimate.verdict === "undetermined") problems.push(`总耗时预估不可判定：${estimate.problems.join("；")}——undetermined 同红出声`);
  if (estimate.verdict === "over") problems.push(`总耗时预估超预算（G13）：${estimate.summary}`);
  notes.push(...estimate.notes);

  // 生成视图（C9：覆盖写；手工编辑被下次生成覆盖）
  let optionalExports = {};
  try {
    optionalExports = await import(pathToFileURL(path.join(cwd, cfg.specDir, "layers.mjs")).href);
  } catch { /* loadSpec 已核加载，这里只取可选导出 */ }
  const views = writeViews({
    dir: path.join(CALL.runDir, "run", "views"),
    spec: { ...spec, specDir: cfg.specDir },
    goals: optionalExports.goals,
    exclusions: optionalExports.exclusions,
  });
  notes.push(`生成视图已刷新：${views.map((v) => `run/views/${path.basename(v.path)}${v.replaced && v.changed ? "（覆盖手工编辑）" : ""}`).join("、")}`);

  // 范围核对（root 重跑沿用首次 baseCommit，不前移）
  const changed = changedPaths(baseCommit);
  problems.push(...scopeProblems({ changed, taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));

  const pass = problems.length === 0;
  writeRun("root", {
    pass,
    checks: problems,
    specVersion: cfg.specVersion,
    baseCommit,
    frozenFiles: frozen,
    testFiles,
    intentFingerprint,
    metrics,
    estimateVerdict: estimate.verdict,
    estimateSummary: estimate.summary,
    commentBaselineFile: "run/comment-baseline.json",
    views: views.map((v) => `run/views/${path.basename(v.path)}`),
  });
  writeTiming("root", [], {});
  appendHistory({ phase: "root", pass, totalMs: Date.now() - t0, rows: [] });
  finishPhaseReport({ phase: "root", pass, problems, notes });
  if (!pass) throw new CliExit(1);
}

/** trunk：root 前置（core/full 均需）→ 基线复检 → trunk case + 测试套件 + 类型检查 + 范围核对 */
async function cmdTrunk() {
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL.cwd;
  const root = loadRun("root");
  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  await runDiagnosticPhase({ phase: "trunk", cfg, cwd, sourceRecord: root, spec, stageFilter: "trunk" });
}

/** branch --name <枝名>：trunk 前置 → 该枝 case + relatedTestCommand（none 豁免）+ 基线复检 */
async function cmdBranch(name) {
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL.cwd;
  if (!isFilled(name)) {
    fail("branch 需要 --name 枝名", "node cli/gate.mjs --run <运行名> branch --name <枝名>——枝名与 tests.mjs 的 关联层 值一致");
  }
  if (/[/\\\0]/.test(name)) {
    fail(`枝名非法：「${name}」`, "枝名不能含路径分隔符（它用于记录文件名 branch-<枝名>.json 与关联层匹配）");
  }
  if (stageKeyOf({ 关联层: name }) === "trunk") {
    fail("「trunk」是阶段名不是枝名", "主干 case 用 trunk 命令跑；branch --name 跑领域流程枝");
  }
  const trunk = loadRun("trunk");
  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  const branchCases = spec.cases.filter((c) => typeof c?.["关联层"] === "string" && c["关联层"].trim().toLowerCase() === name.trim().toLowerCase());
  if (branchCases.length === 0) {
    fail(`没有关联层为「${name}」的 case`, `tests.mjs 的 cases 里 关联层 写「${name}」的行数 = 0——核对枝名与登记值`);
  }
  await runDiagnosticPhase({ phase: `branch-${name}`, cfg, cwd, sourceRecord: trunk, spec, branchCases, branchName: name });
}

/** trunk / branch 共用的诊断阶段：基线复检 → 层末静态集成 → case → 测试套件/关联单测 → 范围核对。
 *  sourceRecord = trunk 用 root 记录、branch 用 trunk 记录；基线数据（冻结清单/指纹/修订基线）
 *  恒从 root 记录取——trunk/branch 记录不携带基线，避免两处基线漂移。 */
async function runDiagnosticPhase({ phase, cfg, cwd, sourceRecord, spec, stageFilter, branchCases, branchName }) {
  const t0 = Date.now();
  const problems = [];
  const notes = [];

  const rootRecord = readRunTolerant("root");
  if (rootRecord === null) {
    problems.push("run/root.json 不在场或已损坏——基线核对（骨架冻结/intent/注释/修订登记）无法进行，重跑 root");
  } else {
    const { problems: baseProblems, notes: baseNotes, limitations } = verifyBaselines(rootRecord, spec, cfg, cwd);
    problems.push(...baseProblems);
    notes.push(...baseNotes);
    if (limitations.length > 0) notes.push(`注释基线限制 ${limitations.length} 项（非 js/ts 扩展名不解析）——root 记录有明细`);
  }

  // 层末静态集成：notImplemented 出声（诊断期合法，finish 拦）+ 节点关联单测在场
  const markers = scanNotImplemented(spec.layers);
  if (markers.length > 0) notes.push(`notImplemented 节点 ${markers.length} 个（${markers.join("、")}）——诊断期出声不拦；finish 不计通过（C3）`);
  problems.push(...nodeTestsProblems(spec, cwd));

  let allRows = [];
  let caseInvalid = [];
  if (branchCases !== undefined) {
    const r = await runCases({ cases: branchCases, cfg, cwd, label: `branch:${branchName}` });
    allRows = r.rows;
    caseInvalid = r.invalid;
  } else {
    const trunkCases = spec.cases.filter((c) => stageKeyOf(c) === stageFilter);
    if (trunkCases.length === 0) notes.push("无 trunk 关联 case——主干可执行性由 finish 校验（至少一条 trunk 行）");
    const r = await runCases({ cases: trunkCases, cfg, cwd, label: "trunk" });
    allRows = r.rows;
    caseInvalid = r.invalid;
  }
  problems.push(...caseInvalid);

  // 测试套件 + 类型检查（branch 只跑 relatedTestCommand，不重复全量——全量是 finish 的关）
  if (branchCases === undefined) {
    const testCmd = resolveTestCommand(cfg, cwd);
    if (testCmd === null) {
      problems.push("testCommand 未配置且 package.json 无 scripts.test——测试套件关没有全量口径可跑，配置 testCommand 后重跑");
    } else {
      const suite = await runShellCommand(testCmd, { timeoutMs: testTimeoutValue(cfg), cwd });
      notes.push(`测试套件：exit ${suite.status === null ? "无" : suite.status}，墙钟 ${suite.wallMs}ms，CPU ${typeof suite.cpuMs === "number" ? `${suite.cpuMs}ms` : "unknown"}${suite.timedOut ? "（超时终止）" : ""}`);
      if (suite.status !== 0) problems.push(`测试套件红（exit ${suite.status === null ? "无（被杀/未退出）" : suite.status}）——输出尾：${tail(suite.output, 400).replace(/\n/g, "\n      ")}`);
      if (isFilled(cfg.typecheckCommand)) {
        const tc = await runShellCommand(cfg.typecheckCommand, { timeoutMs: testTimeoutValue(cfg), cwd });
        notes.push(`类型检查：exit ${tc.status === null ? "无" : tc.status}，墙钟 ${tc.wallMs}ms`);
        if (tc.status !== 0) problems.push(`类型检查红（exit ${tc.status === null ? "无" : tc.status}）——输出尾：${tail(tc.output, 400).replace(/\n/g, "\n      ")}`);
      }
    }
  } else if (cfg.relatedTestCommand === undefined) {
    problems.push('relatedTestCommand 未配置——枝完工义务：改动相关单测机器判定必须接线（配命令或显式 "none" 豁免，静默跳过不存在）');
  } else if (cfg.relatedTestCommand === "none") {
    notes.push('relatedTestCommand = "none"：显式豁免关联单测（确无关联单测机制的仓）');
  } else {
    const changed = changedPaths(sourceRecord.headCommit ?? sourceRecord.baseCommit).filter((p) => matchesAnyPath(p, [...spec.taskRoots, cfg.specDir]));
    if (changed.length === 0) {
      notes.push("本枝零改动——关联单测短路不执行（零改动时展开为空会当全量跑，框架层短路）");
    } else {
      const quoted = changed.map((p) => `'${p}'`).join(" ");
      const cmd = cfg.relatedTestCommand.replace("{changed}", quoted).replace("{baseCommit}", sourceRecord.headCommit ?? sourceRecord.baseCommit);
      const r = await runShellCommand(cmd, { timeoutMs: testTimeoutValue(cfg), cwd });
      notes.push(`关联单测（${changed.length} 个改动文件）：exit ${r.status === null ? "无" : r.status}，墙钟 ${r.wallMs}ms`);
      if (r.status !== 0) problems.push(`关联单测红（exit ${r.status === null ? "无" : r.status}）——输出尾：${tail(r.output, 400).replace(/\n/g, "\n      ")}`);
    }
  }

  // 范围核对（诊断阶段沿用 root 基线 baseCommit）
  problems.push(...scopeProblems({ changed: changedPaths(sourceRecord.baseCommit), taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));

  const pass = problems.length === 0;
  writeRun(phase, { pass, checks: problems, branch: branchName ?? null, baseCommit: sourceRecord.baseCommit, caseResults: resultsBrief({ rows: allRows }), headCommit: gitHead() });
  writeTiming(phase, allRows, {});
  appendHistory({ phase, pass, totalMs: Date.now() - t0, rows: allRows });
  finishPhaseReport({ phase, pass, problems, notes });
  if (!pass) throw new CliExit(1);
}

const resultsBrief = ({ rows }) => rows.map((r) => ({ id: r.id, ms: r.ms, cpuMs: r.cpuMs }));

/** prune：仅 full；前置 = 全部枝提交（任务根内工作区干净）；核对攻击记录在场 + 指纹，
 *  攻击编排（派 subagent 攻击骨架与测试注册）归宿主，壳不派发。 */
async function cmdPrune() {
  const t0 = Date.now();
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL.cwd;
  const problems = [];
  const notes = [];
  if (cfg.flowTier !== "full") {
    fail("prune 仅 full 流程", "core 流程没有修剪轮（攻击成本与任务规模相称）；声明 core 但要对抗检查时改 flowTier 为 full 并重跑 root（只升不降）");
  }
  const root = loadRun("root");
  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));

  // 全部枝提交：任务根 ∪ 规格目录内不得有未提交改动
  const dirty = statusAllPaths();
  const dirtyInScope = filterIgnored(dirty).filter((p) => matchesAnyPath(p, [...spec.taskRoots, cfg.specDir]));
  for (const p of dirtyInScope) problems.push(`枝未提交：${p}——prune 前置为全部枝提交（工作区在任务根内干净）`);

  const { problems: baseProblems, notes: baseNotes } = verifyBaselines(root, spec, cfg, cwd);
  problems.push(...baseProblems);
  notes.push(...baseNotes);

  // 修剪发现登记（宿主汇总各清单攻击者的发现后写入；零发现写 []）
  const findingsFile = path.join(CALL.runDir, "run", "prune-findings.json");
  const findingsRaw = readJsonFile(findingsFile);
  if (findingsRaw === undefined) {
    problems.push(`run/prune-findings.json 不在场——修剪轮发现由宿主汇总攻击记录后写入该文件（零发现写 []），门禁核对在场与形态`);
  } else {
    const findings = Array.isArray(findingsRaw) ? findingsRaw : findingsRaw !== null && typeof findingsRaw === "object" && Array.isArray(findingsRaw.findings) ? findingsRaw.findings : null;
    if (findings === null) {
      problems.push("prune-findings.json 形态不符：须为数组或 { \"findings\": [...] }");
    } else {
      for (const [i, f] of findings.entries()) {
        if (f === null || typeof f !== "object" || !isFilled(f.id)) {
          problems.push(`prune-findings[${i}] 不是含非空 id 的对象——发现必须可定位（id）才能逐条响应`);
        }
      }
      notes.push(`修剪发现 ${findings.length} 条`);
    }
  }

  // 攻击记录核对（记录在场 + 指纹）：reviews/ 至少一份记录，逐文件 sha256 入 prune 记录
  let reviewFiles = [];
  try {
    reviewFiles = fs.readdirSync(reviewsDir(), { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort()
      .map((name) => ({ path: `run/reviews/${name}`, sha256: sha256File(path.join(reviewsDir(), name)) ?? "不可读" }));
  } catch { /* 目录不在场 */ }
  if (reviewFiles.length === 0) {
    problems.push(`攻击记录不在场：${reviewsDir()} 为空或不存在——九份清单攻击骨架与测试注册后记录落 run/reviews/；编排归宿主，壳只核对记录`);
  } else {
    notes.push(`攻击记录 ${reviewFiles.length} 份：${reviewFiles.map((r) => r.path).join("、")}`);
  }

  // 慢测试豁免登记核对（指纹不符 = 旧豁免失效；终裁在 finish，prune 出声）
  const exemptions = readJsonFile(path.join(CALL.runDir, "run", "exemptions.json"));
  const records = Array.isArray(exemptions) ? exemptions : exemptions !== null && typeof exemptions === "object" && Array.isArray(exemptions?.records) ? exemptions.records : [];
  const attack = reviewExemptions(spec.cases, records, { rows: [], slowTestThresholdMs: cfg.slowTestThresholdMs });
  problems.push(...attack.problems);
  for (const q of attack.queue) notes.push(`攻击队列（出声，finish 终裁）：${q.id}（${q.kind}）——${q.detail}`);
  notes.push(...attack.notices);
  notes.push(`当前豁免指纹：${spec.cases.filter((c) => isFilled(c?.["豁免证据链接"])).map((c) => `${c.id}=${fingerprintExemption(c).slice(0, 12)}…`).join("、") || "（无豁免登记）"}`);

  const pass = problems.length === 0;
  const pruneInputHash = computePruneInputHash({ frozenNow: frozenDriftlessSnapshot(root.frozenFiles, cwd), findingsFile, reviewFiles });
  writeRun("prune", { pass, checks: problems, baseCommit: root.baseCommit, frozenFiles: root.frozenFiles, findingsFile: findingsRaw !== undefined ? "run/prune-findings.json" : null, reviewFiles, pruneInputHash });
  writeTiming("prune", [], {});
  appendHistory({ phase: "prune", pass, totalMs: Date.now() - t0, rows: [] });
  finishPhaseReport({ phase: "prune", pass, problems, notes });
  if (!pass) throw new CliExit(1);
}

/** 冻结清单的当前哈希快照（供 pruneInputHash；文件缺失记 null 不冒充） */
function frozenDriftlessSnapshot(frozen, cwd) {
  const out = {};
  for (const e of Array.isArray(frozen) ? frozen : []) {
    if (e === null || typeof e !== "object" || !isFilled(e.path)) continue;
    out[e.path] = sha256File(path.join(cwd, e.path));
  }
  return out;
}

/** prune 输入新鲜度指纹：冻结骨架 + findings + 攻击记录 + 登记文件的逐文件哈希。
 *  finish 据它核对「prune 之后这些输入没变」，变了 = 修剪证据过期，须重跑 prune。 */
function computePruneInputHash({ frozenNow, findingsFile, reviewFiles }) {
  const runFiles = {};
  const addIfExists = (abs, key) => {
    const h = sha256File(abs);
    if (h !== null) runFiles[key] = h;
  };
  addIfExists(findingsFile, "prune-findings.json");
  for (const r of reviewFiles) runFiles[r.path.replace(/^run\//, "")] = r.sha256;
  addIfExists(revisionsPath(), "test-revisions.json");
  addIfExists(commentBaselinePath(), "comment-baseline.json");
  addIfExists(path.join(CALL.runDir, "run", "exemptions.json"), "exemptions.json");
  addIfExists(intentPath(), "intent.json");
  return sha256(JSON.stringify({ repo: frozenNow, run: runFiles }));
}

function currentPruneInputHash(pruneRecord, frozenFiles, cwd) {
  const findingsFile = path.join(CALL.runDir, "run", "prune-findings.json");
  let reviewFiles = [];
  try {
    reviewFiles = fs.readdirSync(reviewsDir(), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => ({ path: `run/reviews/${e.name}`, sha256: sha256File(path.join(reviewsDir(), e.name)) ?? "不可读" })).sort((a, b) => a.path.localeCompare(b.path));
  } catch { /* 目录不在场：按空集参与指纹（与 prune 时在场与否自洽——变了就 mismatch） */ }
  return computePruneInputHash({ frozenNow: frozenDriftlessSnapshot(frozenFiles, cwd), findingsFile, reviewFiles });
}

// ---------- finish ----------

/** 完成证明 markdown（程序生成）：只含确定性内容（不含时间戳）——重跑 finish 逐字节一致。 */
export function renderDeliveryMarkdown(report) {
  const lines = [];
  lines.push("# 完成证明（程序生成——finish 通过时写入，重跑逐字节一致）");
  lines.push("");
  lines.push("终态：delivered");
  lines.push("");
  lines.push("## 判定摘要");
  lines.push("");
  lines.push(finishReportSummaryLine(report));
  lines.push("");
  lines.push("## 逐 case 结果（三关判定）");
  lines.push("");
  lines.push("| id | 判定 | 墙钟ms | CPUms | 预算wall(ms) |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const c of report.cases ?? []) {
    lines.push(`| ${c.id} | ${c.ok ? "通过" : "不通过"} | ${c.wallMs ?? "?"} | ${typeof c.cpuMs === "number" ? c.cpuMs : "unknown"} | ${c["预算wall"] ?? ""} |`);
    for (const reason of c.reasons ?? []) lines.push(`  - ${reason}`);
  }
  lines.push("");
  const atk = report.attack ?? {};
  lines.push("## 慢测试攻击（G6/C4）");
  lines.push("");
  const ids = (arr) => (Array.isArray(arr) ? arr.map((q) => q?.id ?? "?").join("、") : "");
  lines.push(`- 攻击队列：${Array.isArray(atk.queue) ? atk.queue.length : "?"} 条${ids(atk.queue) ? `（${ids(atk.queue)}）` : ""}`);
  lines.push(`- 失效豁免：${Array.isArray(atk.invalidExemptions) ? atk.invalidExemptions.length : "?"} 条`);
  lines.push(`- 有效豁免：${Array.isArray(atk.validExemptions) ? atk.validExemptions.length : "?"} 条`);
  lines.push("");
  const em = report.estimateVsMeasured ?? {};
  lines.push("## 预估 vs 实测");
  lines.push("");
  lines.push(`- 登记预算合计 ${em.plannedTotalMs ?? "?"}ms / 实测合计 ${em.measuredTotalMs ?? "?"}ms（差 ${typeof em.deltaMs === "number" ? (em.deltaMs >= 0 ? "+" : "") + em.deltaMs : "?"}ms）；静态预排 ${em.plannedScheduledMs ?? "?"}ms`);
  lines.push("");
  lines.push("## 未核实风险（E9）");
  lines.push("");
  const risks = Array.isArray(report.unverifiedRisks) ? report.unverifiedRisks : [];
  if (risks.length === 0) lines.push("（无登记——run/evidence/unverified-risks.json 不在场或为空）");
  else for (const r of risks) lines.push(`- ${typeof r === "string" ? r : JSON.stringify(r)}`);
  lines.push("");
  lines.push("## limitations");
  lines.push("");
  const lims = Array.isArray(report.limitations) ? report.limitations : [];
  if (lims.length === 0) lines.push("（无）");
  else for (const l of lims) lines.push(`- ${typeof l === "string" ? l : JSON.stringify(l)}`);
  lines.push("");
  lines.push("## 累计计数");
  lines.push("");
  const cnt = report.counters ?? {};
  lines.push(`- 预算核对：${cnt.budgetChecks?.total ?? "?"} 次；豁免失效：${cnt.exemptionInvalidations?.total ?? "?"} 次`);
  lines.push("");
  return lines.join("\n");
}

/** finish：唯一最终命令。测试套件 + 全部 case 重跑 + 双口径预算判定 + 慢测试攻击核对 + 预估对比
 *  + finish-report 聚合落盘；通过时程序生成完成证明 run/delivery.md。 */
async function cmdFinish() {
  const t0 = Date.now();
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL.cwd;
  const problems = [];
  const notes = [];
  const isFull = cfg.flowTier === "full";
  let root = readRunTolerant("root");
  let prune = null;
  if (isFull) {
    root = loadRun("root");
    prune = loadRun("prune");
  } else if (root === null) {
    notes.push("无 root 基线（core 直裁形态）——骨架冻结/intent/注释/修订登记四项基线核对跳过");
  }

  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  let limitations = [];
  if (root !== null) {
    const { problems: baseProblems, notes: baseNotes, limitations: lims } = verifyBaselines(root, spec, cfg, cwd);
    problems.push(...baseProblems);
    notes.push(...baseNotes);
    limitations = lims;
    if (prune !== null) {
      if (currentPruneInputHash(prune, root.frozenFiles ?? [], cwd) !== prune.pruneInputHash) {
        problems.push("prune 证据已过期（pruneInputHash 与当前骨架/发现/攻击记录/登记文件不符）——full 终裁前修剪证据须当前有效，重跑 prune");
      }
    }
  } else {
    const baseline = readJsonFile(commentBaselinePath());
    if (Array.isArray(baseline?.limitations)) limitations = baseline.limitations;
  }

  // C3：含 notImplemented 节点的验收不计通过（finish 拦）
  const markers = scanNotImplemented(spec.layers);
  if (markers.length > 0) problems.push(`含未实现节点 ${markers.length} 个（${markers.join("、")}）——notImplemented 不计通过（C3）：填实现，或确认设计未完成时本运行不得 finish`);
  problems.push(...nodeTestsProblems(spec, cwd));

  // 范围 + 清洁度（任务根之内未提交改动拦终裁）
  if (root !== null) {
    problems.push(...scopeProblems({ changed: changedPaths(root.baseCommit), taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));
    for (const { commit, subject, files } of mergeTouchedFiles(root.baseCommit)) {
      notes.push(`合并提交 ${commit.slice(0, 10)}（${subject}）带入 ${files.length} 个文件（只列不判）：${files.slice(0, 5).join("、")}${files.length > 5 ? "…" : ""}`);
    }
  }
  const dirtyInScope = filterIgnored(statusAllPaths()).filter((p) => matchesAnyPath(p, [...spec.taskRoots, cfg.specDir]));
  for (const p of dirtyInScope) problems.push(`任务根内未提交改动：${p}——finish 前实现改动须入库提交（清洁度按任务根）`);

  // 全部 case 重跑：trunk 阶段先行、其余阶段按登记首现序（与预排模型同构）；旧记录不带来免跑
  const stageNames = [...new Set(spec.cases.map((c) => stageKeyOf(c)))].filter((s) => s !== null);
  stageNames.sort((a, b) => (a === "trunk" ? -1 : b === "trunk" ? 1 : stageNames.indexOf(a) - stageNames.indexOf(b)));
  const allRows = [];
  const passedMap = {};
  for (const stage of stageNames) {
    const stageCases = spec.cases.filter((c) => stageKeyOf(c) === stage);
    const r = await runCases({ cases: stageCases, cfg, cwd, label: stage });
    allRows.push(...r.rows);
    problems.push(...r.invalid);
    for (const res of r.results) passedMap[res.id] = res.pass;
  }

  // 测试套件 + 类型检查重跑
  const testCmd = resolveTestCommand(cfg, cwd);
  if (testCmd === null) {
    problems.push("testCommand 未配置且 package.json 无 scripts.test——终裁测试关没有全量口径可跑");
  } else {
    const suite = await runShellCommand(testCmd, { timeoutMs: testTimeoutValue(cfg), cwd });
    notes.push(`测试套件重跑：exit ${suite.status === null ? "无" : suite.status}，墙钟 ${suite.wallMs}ms，CPU ${typeof suite.cpuMs === "number" ? `${suite.cpuMs}ms` : "unknown"}${suite.timedOut ? "（超时终止）" : ""}`);
    if (suite.status !== 0) problems.push(`测试套件红（exit ${suite.status === null ? "无（被杀/未退出）" : suite.status}）——输出尾：${tail(suite.output, 400).replace(/\n/g, "\n      ")}`);
    if (isFilled(cfg.typecheckCommand)) {
      const tc = await runShellCommand(cfg.typecheckCommand, { timeoutMs: testTimeoutValue(cfg), cwd });
      notes.push(`类型检查重跑：exit ${tc.status === null ? "无" : tc.status}，墙钟 ${tc.wallMs}ms`);
      if (tc.status !== 0) problems.push(`类型检查红（exit ${tc.status === null ? "无" : tc.status}）——输出尾：${tail(tc.output, 400).replace(/\n/g, "\n      ")}`);
    }
  }

  // 判定聚合（判定逻辑全部在 lib：预算关/攻击队列/预估/报告组装）
  const budgetReport = judgeBudgetReport({
    cases: spec.cases,
    rows: allRows,
    passedMap,
    suiteWallBudgetMs: cfg.suiteWallBudgetMs,
    resolveTimeoutMs: (c) => resolveCaseTimeout(c, cfg),
  });
  const exemptions = readJsonFile(path.join(CALL.runDir, "run", "exemptions.json"));
  const records = Array.isArray(exemptions) ? exemptions : exemptions !== null && typeof exemptions === "object" && Array.isArray(exemptions?.records) ? exemptions.records : [];
  const attack = reviewExemptions(spec.cases, records, { rows: allRows, slowTestThresholdMs: cfg.slowTestThresholdMs });
  const estimate = estimateSuite(spec, { concurrency: caseConcurrencyValue(cfg), suiteWallBudgetMs: cfg.suiteWallBudgetMs });

  // E9 未核实风险：run/evidence/unverified-risks.json（可选登记；缺失按无登记出声）
  let unverifiedRisks = [];
  const risksRaw = readJsonFile(path.join(CALL.runDir, "run", "evidence", "unverified-risks.json"));
  if (risksRaw === undefined) {
    notes.push("未核实风险清单不在场（run/evidence/unverified-risks.json）——按无登记出声；有未核实风险时先登记再 finish");
  } else if (Array.isArray(risksRaw)) unverifiedRisks = risksRaw;
  else if (risksRaw !== null && typeof risksRaw === "object" && Array.isArray(risksRaw.unverifiedRisks)) unverifiedRisks = risksRaw.unverifiedRisks;
  else problems.push("unverified-risks.json 形态不符：须为数组或 { \"unverifiedRisks\": [...] }（E9 原样带出）");

  // 累计计数跨阶段持久化：prior 取上次 finish.json 的累计总数
  const prevFinish = readRunTolerant("finish");
  const counters = {
    budgetChecks: prevFinish?.counters?.budgetChecks?.total,
    exemptionInvalidations: prevFinish?.counters?.exemptionInvalidations?.total,
  };
  const report = buildFinishReport({ cases: spec.cases, rows: allRows, budgetReport, attack, estimate, unverifiedRisks, limitations, counters });
  problems.push(...report.problems);
  notes.push(...report.notes);

  const pass = problems.length === 0;
  writeRun("finish", { pass, checks: problems, report });
  writeTiming("finish", allRows, {});
  appendHistory({ phase: "finish", pass, totalMs: Date.now() - t0, rows: allRows });
  if (pass) {
    fs.writeFileSync(path.join(CALL.runDir, "run", "delivery.md"), renderDeliveryMarkdown(report));
    notes.push("完成证明已写入 run/delivery.md（程序生成）");
  } else {
    notes.push("完成证明未写入（本轮未通过）——逐项结果见 run/finish.json");
  }
  cliOut(`  · ${finishReportSummaryLine(report)}`);
  finishPhaseReport({ phase: "finish", pass, problems, notes });
  if (!pass) throw new CliExit(1);
}

// ---------- status / explain ----------

function cmdStatus() {
  const names = ["root", "trunk", "prune", "finish"];
  try {
    for (const f of fs.readdirSync(path.join(CALL.runDir, "run"))) {
      const m = /^branch-(.+)\.json$/.exec(f);
      if (m) names.push(f.replace(/\.json$/, ""));
    }
  } catch { /* run/ 不存在 */ }
  names.sort((a, b) => {
    const order = (n) => (n === "root" ? 0 : n === "trunk" ? 1 : n === "prune" ? 2 : n === "finish" ? 3 : 1.5);
    return order(a) - order(b) || a.localeCompare(b);
  });
  const head = (() => {
    try {
      return gitHead();
    } catch {
      return null;
    }
  })();
  cliOut(`运行目录：${CALL.runDir}`);
  if (fs.existsSync(path.join(CALL.runDir, "run", "ABORTED"))) cliOut("！run/ABORTED 标记在场——全部命令拒跑，处理中止原因后人删标记");
  const nextSteps = [];
  for (const name of names) {
    const body = readRunTolerant(name);
    if (body === null) {
      const exists = fs.existsSync(runPath(name));
      cliOut(`${name}：${exists ? "记录损坏或被手改（哈希不符）" : "未运行"}`);
      if (name === "root" && !exists) nextSteps.push("root");
      continue;
    }
    let line = `${name}：${body.pass ? "通过" : "未通过"}（${(body.generatedAt ?? "").slice(0, 19)}）`;
    if (name === "root" && head !== null) {
      const drift = CALL.config ? frozenDrift(body.frozenFiles ?? [], CALL.cwd) : [];
      line += `；baseCommit ${(body.baseCommit ?? "?").slice(0, 10)}`;
      if (drift.length > 0) {
        line += `；骨架已变（${drift.slice(0, 3).join("、")}${drift.length > 3 ? "…" : ""}）`;
        nextSteps.push("root（骨架已变，须重跑更新基线）");
      } else line += "；骨架基线仍有效";
      const intent = loadIntentSnapshot(intentPath());
      if (intent.snapshot && body.intentFingerprint && fingerprintIntent(intent.snapshot) !== body.intentFingerprint) {
        line += "；intent 已被改动";
        nextSteps.push("intent 重新导出（lib/intent.mjs）→ 重跑受影响门禁");
      }
    }
    if (name !== "root" && head !== null && typeof body.headCommit === "string" && body.headCommit !== head) {
      line += "；HEAD 已前移（诊断记录只作参考，终态以 finish 为准）";
    }
    cliOut(line);
  }
  if (nextSteps.length > 0) cliOut(`下一步：${[...new Set(nextSteps)].join("；")}`);
  else cliOut("下一步：按恢复顺序核对（四文档形态已退役——7.0 变更恢复顺序见 SKILL.md）");
}

const CONTRACTS = {
  root: {
    检查项: "规格目录两文件可加载（loadSpec + schema 校验）、层覆盖核对（C2）、lockedGlobs/testGlobs 每条命中 ≥1、G12 登记顺序（C10，trunk 行先行）、E10 档位判定（specVersion/flowTier 必填 + 六阈值校验，只升不降）、放行口径预检（每 case 须有预算与硬超时依据）、总耗时预估（G13：超预算/不可判定红）、骨架哈希基线冻结（lockedGlobs + 规格两文件 sha256）、测试注册基线（testGlobs sha256）、注释基线快照（run/comment-baseline.json）、intent.json 在场与指纹、生成三视图（run/views/）、范围核对（改动 ⊆ 任务根 ∪ 规格目录，∩ 禁改路径 = ∅）、subagentRoles.deepReview 必配",
    输入: "运行配置 tree-plant.json、<specDir>/layers.mjs 与 tests.mjs、run/intent.json、任务仓 git 状态",
    产物: "run/root.json（内嵌哈希）、run/comment-baseline.json、run/views/{scope,cases,flow}.md、run/timing-root.json",
    常见失败: "规格缺字段或顺序反（错误信息点名行与修复提示）、flowTier 声明 core 但规模达阈值、intent.json 不在场、改动越出任务根、cases 无 trunk 行、无放行依据（缺预算/超时登记）",
  },
  trunk: {
    检查项: "root 记录当前有效（哈希）、骨架冻结复检、intent 指纹复检、注释基线比对（C6 报红）、测试修订登记核对（C7）、trunk 关联 case 全跑（双口径记账 + 预期判据）、testCommand 测试套件 + typecheckCommand（配置时）、层末静态集成（notImplemented 出声、节点关联单测在场）、范围核对",
    输入: "run/root.json、run/comment-baseline.json、run/intent.json、<specDir>/tests.mjs 的 trunk 行",
    产物: "run/trunk.json、run/timing-trunk.json、run/timing-history.jsonl 追加",
    常见失败: "骨架或 intent 漂移须重跑 root、case 预期判据红、测试套件红、改动越出任务根",
  },
  branch: {
    检查项: "trunk 记录当前有效、该枝关联层 case 全跑、relatedTestCommand（未配置红；none 显式豁免；{changed}/{baseCommit} 占位展开、零改动短路）、基线复检与范围核对（同 trunk）",
    输入: "run/trunk.json、tests.mjs 里 关联层 = 枝名的行、本枝改动清单（相对 trunk headCommit）",
    产物: "run/branch-<枝名>.json、run/timing-branch-<枝名>.json",
    常见失败: "枝名与登记的 关联层 不一致（0 行命中）、relatedTestCommand 未接线、关联单测红",
  },
  prune: {
    检查项: "仅 full；全部枝提交（任务根内工作区干净）、基线复检、run/prune-findings.json 在场与形态、run/reviews/ 攻击记录在场 + 逐文件 sha256 指纹、慢测试豁免指纹核对（失效出声，finish 终裁）、pruneInputHash 计算",
    输入: "run/root.json、宿主汇总的攻击发现与攻击记录（编排归宿主，壳不派 subagent）",
    产物: "run/prune.json（含 pruneInputHash 与攻击记录指纹）、run/timing-prune.json",
    常见失败: "core 档位误跑 prune、枝未提交、findings 不在场、reviews/ 空（攻击没做或没落盘）",
  },
  finish: {
    检查项: "core 无前置；full 需 root 与 prune 当前有效（pruneInputHash 复核）。notImplemented 拦（C3）、测试套件与类型检查重跑、全部 case 按阶段重跑（trunk 先行、旧记录不沿用）、双口径预算判定（单条三关 + 整套墙钟关）、慢测试豁免有效性核对（证据链接在场 + 指纹一致，队列未清空红）、预估 vs 实测对比（undetermined 红、超支只出明细）、E9 未核实风险进报告、范围与清洁度（任务根内）、完成证明程序生成",
    输入: "run/root.json、run/prune.json（full）、run/exemptions.json、run/evidence/unverified-risks.json、tests.mjs 全部 cases",
    产物: "run/finish.json（内嵌报告数据）、run/delivery.md（通过时）、run/timing-finish.json",
    常见失败: "测试或 case 红、攻击队列未清空、预算关/硬超时关红、prune 证据过期、任务根内有未提交改动",
  },
  status: {
    检查项: "只读：列出各阶段记录的通过状态、哈希完整性、骨架基线与 intent 漂移、HEAD 前移提示、下一步命令建议",
    输入: "run/ 下全部记录文件、当前任务仓 git 状态",
    产物: "stdout（不写任何文件）",
    常见失败: "无（只读命令）",
  },
  explain: {
    检查项: "只读：打印指定命令的检查项清单、输入、产物与常见失败——不必读源码就知道查什么",
    输入: "命令名",
    产物: "stdout",
    常见失败: "未指定命令名（用法提示）",
  },
};

function cmdExplain(target) {
  if (!isFilled(target) || !CONTRACTS[target]) {
    fail(target ? `explain 没有命令「${target}」的契约` : "explain 需要指定命令", "node cli/gate.mjs explain <root|trunk|branch|prune|finish|status>");
  }
  cliOut(`# ${target} 门禁契约（7.0 cli/gate.mjs）`);
  cliOut(`检查项：${CONTRACTS[target].检查项}`);
  cliOut(`输入：${CONTRACTS[target].输入}`);
  cliOut(`产物：${CONTRACTS[target].产物}`);
  cliOut(`常见失败：${CONTRACTS[target].常见失败}`);
}

// ---------- 汇报与阶段收尾 ----------

/** 先算完、后汇报：notes 出声、problems 逐条打印 + problems.json 落盘（6.x 形态沿用） */
function finishPhaseReport({ phase, pass, problems, notes }) {
  for (const n of notes) cliOut(`  · ${n}`);
  if (pass) {
    cliOut(`✓ ${phase} 通过`);
    return;
  }
  cliErr(`✗ ${phase} 不通过（${problems.length} 项红）：`);
  for (const p of problems) cliErr(`  - ${p}`);
  try {
    fs.mkdirSync(path.join(CALL.runDir, "run"), { recursive: true });
    fs.writeFileSync(path.join(CALL.runDir, "run", `${phase}.problems.json`), JSON.stringify(problems, null, 2));
    cliErr(`  全部失败项另存 run/${phase}.problems.json`);
  } catch { /* 运行目录不可写时保留 stdout 清单 */ }
}

// ---------- 入口 ----------

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : null;
}

function positionals(argv) {
  const flagNames = new Set(["--run", "--run-dir", "--cwd", "--name"]);
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (flagNames.has(argv[i])) {
      i += 1;
      continue;
    }
    if (!argv[i].startsWith("--")) out.push(argv[i]);
  }
  return out;
}

/** CLI 分派：进程内入口（测试直调）传 { argv, cwd, env, stdout, stderr } 按调用隔离；
 *  真实入口用缺省视角。返回退出码：门禁失败 1、用法/未知命令 2。 */
export async function runCliEntry(opts = {}) {
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv.slice(2);
  const sink = opts.stdout ?? console.log;
  const errSink = opts.stderr ?? console.error;
  const prevCall = CALL;
  let status = 0;
  CALL = {
    cwd: path.resolve(opts.cwd ?? argValue(argv, "--cwd") ?? process.cwd()),
    runDir: null,
    config: null,
    snap: null,
    env,
    out: (...a) => sink(a.map(String).join(" ")),
    err: (...a) => errSink(a.map(String).join(" ")),
  };
  try {
    try {
      const [cmd, second] = positionals(argv);
      if (cmd === "leaf" || cmd === "harvest") {
        cliErr(`✗ 子命令「${cmd}」已删除：7.0 统一用 finish 终裁`);
        throw new CliExit(2);
      }
      if (!["root", "trunk", "branch", "prune", "finish", "status", "explain"].includes(cmd)) {
        cliErr("用法：node cli/gate.mjs --run <运行名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名]");
        cliErr("full 流程：root → trunk（诊断）→ branch×N（诊断）→ prune → finish；core 流程：root → trunk（诊断）→ finish");
        cliErr("explain <命令> 打印该命令的检查契约；status 只读列出记录有效性");
        throw new CliExit(2);
      }
      if (cmd === "explain") {
        cmdExplain(second ?? argValue(argv, "--name"));
        return 0;
      }
      CALL.runDir = resolveRunDir(argv, env);
      switch (cmd) {
        case "root": await cmdRoot(); break;
        case "trunk": await cmdTrunk(); break;
        case "branch": await cmdBranch(argValue(argv, "--name") ?? second ?? null); break;
        case "prune": await cmdPrune(); break;
        case "finish": await cmdFinish(); break;
        case "status": cmdStatus(); break;
      }
    } catch (e) {
      if (e instanceof CliExit) status = e.code;
      else if (e instanceof GateFailure) {
        cliErr(`✗ ${e.message}`);
        if (e.hint) cliErr(`  修复：${e.hint}`);
        status = 1;
      } else throw e;
    }
    return status;
  } finally {
    CALL = prevCall;
  }
}

const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await runCliEntry({ realProcess: true });
  if (code !== 0) process.exitCode = code;
}
