#!/usr/bin/env node
// 7.0 门禁壳。职责边界：壳做接线与文件落盘，判定逻辑全部调 lib/*；攻击编排（prune/finish 派 subagent）
// 与生长层的执行编排归宿主，壳只做记录核对（记录在场 + 指纹）。
// 命令七个：root / trunk / branch --name <枝名> / prune / finish / explain <命令> / status。
// 用法：node cli/gate.mjs --run <交付名> <命令> [...]（--run-dir <绝对路径> 直指交付目录，供测试与编排）。
// 在任务仓根目录运行（或 --cwd <任务仓根>）。退出码：通过 0、门禁失败 1、用法错误或门禁内部错误 2（内部错误 stderr 首行标「内部错误」并带堆栈）。

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  SpecError,
  loadSpec,
  registrationOrderProblems,
  coverageProblems,
  globHitProblems,
  enumerateGlob,
  enumerateGlobs,
  enumerateGlobRaw,
  matchesAnyPath,
  matchesAnyPathIgnoreCase,
  scanNotImplemented,
} from "../lib/spec-contract.mjs";
import { computeFlowMetrics, validateFlowTier } from "../lib/flow-tier.mjs";
import { estimateSuite, parsePrereqs } from "../lib/estimate.mjs";
import { buildCommentBaseline, diffComments } from "../lib/comment-baseline.mjs";
import { loadTestRevisions, revisionProblems, sha256File, sha256FileStatus } from "../lib/test-revisions.mjs";
import { reviewExemptions, fingerprintExemption, DEFAULT_SLOW_THRESHOLD_MS } from "../lib/slow-tests.mjs";
import { judgeTimeLimitReport } from "../lib/time-limit.mjs";
import { buildFinishReport, finishReportSummaryLine } from "../lib/finish-report.mjs";
import { resolveEofGraceMs, runWithTimes } from "../lib/executor.mjs";
import { loadIntentSnapshot, fingerprintIntent } from "../lib/intent.mjs";
import { writeViews } from "../lib/views.mjs";
import { regularFileCheck } from "../lib/fs-guard.mjs";

const DEFAULT_CASE_TIMEOUT_MS = 300_000;

/** 技能版本取 SKILL.md frontmatter（6.x 沿用项）：root 记录写入；之后的门禁发现版本变了只出声不红——
 *  技能在任务进行中被升级，新增检查追溯打到在途任务，宿主该看到的是「该重跑 root 刷新基线」而不是莫名红灯 */
const SKILL_VERSION = (() => {
  try {
    const md = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md"), "utf8");
    return (md.match(/^version:\s*(\S+)\s*$/m) ?? [])[1] ?? "unknown";
  } catch {
    return "unknown";
  }
})();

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

// ---------- 调用上下文（AsyncLocalStorage 承载，进程内交错驱动多个 runCliEntry 各见各的上下文） ----------

// G2-08：模块级单槽在交错 await 下串扰——A 的续延恢复后读到 B 的 cwd/runDir/输出通道，case 错仓执行、
// 记录错桶、快照跨运行混用且无报警。AsyncLocalStorage 按 async context 绑定，交错形态不变性成立。
const als = new AsyncLocalStorage();
const CALL = () => als.getStore();
const cliOut = (...a) => CALL().out(...a);
const cliErr = (...a) => CALL().err(...a);

// ---------- git（一律 core.quotePath=false，来源：6.x tree-plant.mjs git()） ----------

function git(args) {
  return spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: CALL().cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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
    fail("任务仓不是 git 仓库（git branch 失败）", "交付目录按 <仓库目录名>/<分支名> 归档，任务仓必须是 git 仓库");
  }
  const branch = r.stdout.trim();
  if (!branch) {
    fail("当前处于 detached HEAD（没有当前分支）", "交付目录按分支名归档：先开分支再跑门禁");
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
  if (!CALL().snap) CALL().snap = {};
  if (!CALL().snap.statusAll) {
    const r = git(["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);
    CALL().snap.statusAll = r.status !== 0 ? { failed: true, headOid: null, entries: [] } : parseStatusV2(r.stdout);
  }
  return CALL().snap.statusAll;
}

function statusAllPaths() {
  const snap = statusSnapshot();
  return snap.failed ? [] : snap.entries.map((e) => e.path);
}

/** 长动作后强制重取 git 快照（F2）：statusSnapshot 缓存的是入口时刻状态，case/套件跑完后不失效
 *  就拿不到新快照——终态前复查必须看到动作后的真实状态 */
function invalidateStatusSnapshot() {
  const ctx = CALL();
  if (ctx.snap) ctx.snap.statusAll = null;
}

/** 改动清单中的符号链接出声即红（G3-04 5a）：symlink 指向范围外目标的写入在 git status 里只体现为
 *  link 自身（或不变），范围核对看不到对目标文件的实际写入——链接改动不走设计修订就拦下 */
function symlinkChangedProblems(changed, cwd) {
  const problems = [];
  for (const p of changed) {
    try {
      if (lstatSync(path.join(cwd, p)).isSymbolicLink()) {
        problems.push(`改动含符号链接：${p}——链接可把写入引到范围外目标，范围核对与冻结清单都看不到目标内容（G3-04 5a）；移除链接或走设计修订`);
      }
    } catch { /* 已被删除的路径不在此检查范围 */ }
  }
  return problems;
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
  const pats = CALL().config?.ignoreChangedPaths;
  return paths.filter((p) => !(Array.isArray(pats) && pats.some((pat) => pathMatchesPattern(p, String(pat)))));
}

// ---------- 交付目录解析 ----------

/** 交付名 slug（来源：6.x tree-plant.mjs slugifyRunName 同款） */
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

/** 交付目录解析：--run-dir 直指（测试与编排用）或按 --run 沿 6.x 规则推导（沿用最近 slug-日期 目录，
 *  跨日继续同一个交付批次）。create = 是否建目录：status 只读契约不允许 mkdir（F10），只在写侧命令创建。
 *  7.0 不迁移 6.x 旧交付目录（design 显式不做），迁移逻辑不搬。 */
function resolveRunDir(argv, env, { create = true } = {}) {
  const explicit = argValue(argv, "--run-dir");
  if (explicit !== null) {
    const abs = path.resolve(explicit);
    if (create) fs.mkdirSync(path.join(abs, "run"), { recursive: true });
    return abs;
  }
  const runName = argValue(argv, "--run") ?? env?.TP_RUN ?? null;
  if (runName === null) {
    cliErr("用法：node cli/gate.mjs --run <交付名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名]");
    cliErr("  或用 --run-dir <交付目录绝对路径> 直指交付目录（测试与编排形态）");
    throw new CliExit(2);
  }
  if (typeof runName !== "string" || runName.trim() === "" || /[/\\\0]/.test(runName)) {
    fail(`交付名非法：「${runName}」`, "交付名不能为空，也不能含路径分隔符（它是交付目录的路径段）");
  }
  const slug = slugifyRunName(runName);
  if (slug === "") fail(`交付名「${runName}」slug 化后为空`, "交付名至少要含一个字母、数字、中文、_ 或 -");
  if (slug.length > 96) fail(`交付名 slug 过长（${slug.length} 字符 > 96）`, `交付名是交付目录的路径段，过长会撞文件系统路径长度上限——缩短交付名重跑（G3-10）`);
  const branch = gitBranch();
  const base = path.join(tpHome(env), path.basename(CALL().cwd), branch);
  let dir = path.join(base, `${slug}-${todayStamp()}`);
  try {
    const existing = fs.readdirSync(base).filter((n) => n.startsWith(`${slug}-`) && /^\d{8}$/.test(n.slice(slug.length + 1))).sort();
    if (existing.length > 0) dir = path.join(base, existing[existing.length - 1]);
  } catch { /* base 不存在：用今天的日期段 */ }
  if (create) fs.mkdirSync(path.join(dir, "run"), { recursive: true });
  return dir;
}

/** 存储根：<TP_HOME> 或 ~/.tree-plant（交付目录归档与活跃交付登记共用同一根，测试隔离用 TP_HOME 重定向） */
function tpHome(env) {
  return typeof env?.TP_HOME === "string" && env.TP_HOME.trim() !== "" ? env.TP_HOME : path.join(os.homedir(), ".tree-plant");
}

// ---------- 同一 worktree 单活跃交付（设计遗漏核对 1） ----------

// 骨架是任务仓交付物：同一 worktree 同时只允许一个活跃交付，否则两个交付批次各自 root 冻结的基线互不知晓，
// 任一方改动都会让对方的「骨架已变」判定失真。登记文件按任务仓根 realpath 的哈希命名，落在存储根
// <TP_HOME>/active/；「活跃」= 登记指向的交付目录有 run/root.json 且没有 run/finish.json（任一终态都算收尾）。

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const sameDir = (a, b) => typeof a === "string" && a.trim() !== "" && realOrResolved(a) === realOrResolved(b);

function activeRegistryFile(cwd, env) {
  return path.join(tpHome(env), "active", `${sha256(realOrResolved(cwd)).slice(0, 16)}.json`);
}

/** 读登记：{ ok: true, file, registry: null | { repoDir, runDir, branch, rootedAt } } | { ok: false, file, problem }。
 *  不在场 = 无登记；不可读/损坏/形态不符 = 红出声（损坏不冒充缺失：无法判断是否有别的活跃交付时不能放行）。 */
function readActiveRegistry() {
  const file = activeRegistryFile(CALL().cwd, CALL().env);
  const r = readRegularFileText(file);
  if (r.error) {
    if (r.error.code === "ENOENT") return { ok: true, file, registry: null };
    return { ok: false, file, problem: `活跃交付登记不可读：${file}（${r.error.message}）——恢复可读后重跑；确认本 worktree 无其他活跃交付时删除该文件再重跑 root` };
  }
  let body;
  try {
    body = JSON.parse(r.text);
  } catch (e) {
    return { ok: false, file, problem: `活跃交付登记损坏：${file} 不是合法 JSON（${e.message}）——确认本 worktree 无其他活跃交付时删除该文件再重跑 root` };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) || typeof body.runDir !== "string" || !body.runDir) {
    return { ok: false, file, problem: `活跃交付登记形态不符：${file} 须为 { repoDir, runDir, branch, rootedAt }——确认本 worktree 无其他活跃交付时删除该文件再重跑 root` };
  }
  return { ok: true, file, registry: body };
}

function activeRegistryLine(reg) {
  if (!reg.ok) return `活跃交付登记：${reg.problem}`;
  if (reg.registry === null) return "活跃交付登记：无（本 worktree 无活跃交付）";
  const who = sameDir(reg.registry.runDir, CALL().runDir) ? "本交付批次" : `别的交付批次 ${reg.registry.runDir}`;
  return `活跃交付登记：${who}（分支 ${reg.registry.branch ?? "?"}，root 于 ${reg.registry.rootedAt ?? "?"}；登记文件 ${reg.file}）`;
}

/** root 前置：登记指向别的交付批次且那个交付批次已 root、未 finish → 拒。指向本交付批次 / 目录已不在 / 已 finish = 不活跃，可覆盖 */
function assertNoOtherActiveRun() {
  const reg = readActiveRegistry();
  if (!reg.ok) fail(reg.problem, "登记文件是跨交付批次互斥的唯一依据，读不到就不放行；恢复可读或确认无其他活跃交付后删除它");
  if (reg.registry === null || sameDir(reg.registry.runDir, CALL().runDir)) return;
  const other = reg.registry.runDir;
  const hasRoot = fs.existsSync(path.join(other, "run", "root.json"));
  const hasFinish = fs.existsSync(path.join(other, "run", "finish.json"));
  if (hasRoot && !hasFinish) {
    fail(
      `本 worktree 已有活跃交付：${other}（已 root、未 finish）——同一 worktree 同时只允许一个活跃交付，并行任务走不同 worktree`,
      `若该交付批次已废弃，删除 ${reg.file} 后重跑 root；并行任务改在另一个 worktree 里起交付批次`,
    );
  }
}

/** root 通过后原子写登记（覆盖旧登记） */
function writeActiveRegistry() {
  assertNotAborted();
  const file = activeRegistryFile(CALL().cwd, CALL().env);
  const body = { repoDir: realOrResolved(CALL().cwd), runDir: CALL().runDir, branch: gitBranch(), rootedAt: new Date().toISOString() };
  safeWriteFs("活跃交付登记落盘", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFile(file, JSON.stringify(body, null, 2));
  });
  return file;
}

/** finish 收尾（delivered / blocked 都算）：登记指向本交付目录则删除 */
function clearActiveRegistryIfMine() {
  const reg = readActiveRegistry();
  if (!reg.ok || reg.registry === null || !sameDir(reg.registry.runDir, CALL().runDir)) return;
  safeWriteFs("活跃交付登记清理", () => fs.rmSync(reg.file, { force: true }));
}

// ---------- 配置 ----------

/** 合法键全集（SKILL.md 交付配置合法键）：6.x 全部键保留 + 7.0 新增五个（specVersion/flowTier/specDir/
 *  slowTestThresholdMs/suiteWallLimitMs）。无法识别的键立即报错——静默忽略会让拼写错误的检查项
 *  配置失去声明力（6.x 实证）。 */
const CONFIG_KEYS_6X = ["testCommand", "typecheckCommand", "ignoreChangedPaths", "subagentRoles", "caseConcurrency", "caseTimeoutMs", "testTimeoutMs", "evidenceRoots", "caseRunner", "session", "relatedTestCommand"];
const CONFIG_KEYS_7 = [...CONFIG_KEYS_6X, "specVersion", "flowTier", "specDir", "slowTestThresholdMs", "suiteWallLimitMs"];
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
  if (cfg.suiteWallLimitMs !== undefined && !isPosInt(cfg.suiteWallLimitMs)) {
    problems.push(`suiteWallLimitMs 须为正整数（整套墙钟上限），收到 ${JSON.stringify(cfg.suiteWallLimitMs)}`);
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
    if (typeof cfg.caseRunner !== "string" || cfg.caseRunner.trim() === "") {
      problems.push(`caseRunner 须为非空字符串（整站委托外部运行器的 shell 命令，调用形态 <caseRunner> --cases <in.json> --out <out.json>），收到 ${JSON.stringify(cfg.caseRunner)}`);
    } else if (cfg.caseConcurrency !== undefined && cfg.caseConcurrency !== 1) {
      problems.push(`caseRunner 与 caseConcurrency 冲突（${JSON.stringify(cfg.caseConcurrency)}）——caseRunner 把整站 case 委托给运行器，并发度由运行器回报（concurrency 透传）；删掉 caseConcurrency 或写成 1 后重跑`);
    }
  }
  if (cfg.evidenceRoots !== undefined) {
    problems.push("evidenceRoots 在 7.0 门禁不读（多仓证据别名解析随文档引用检查退役）——从交付配置删除该键；跨仓证据写进骨架注释的 why 并在 run/evidence/unverified-risks.json 登记未核实项");
  }
  if (problems.length > 0) {
    throw new GateFailure(`${configFile} 配置非法：\n- ${problems.join("\n- ")}`, "逐项修正后重跑；字段语义见交付配置表");
  }
  return { ...cfg, specDir, slowTestThresholdMs, suiteWallLimitMs: cfg.suiteWallLimitMs };
}

function readGateConfig() {
  if (CALL().config) return CALL().config;
  const file = path.join(CALL().runDir, "tree-plant.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    // 不在场 / 不可读分口（G3-07）：现象段与实际一致，修复动作才指得对方向
    if (err?.code === "ENOENT") {
      fail(`交付配置不存在：${file}`, `在该路径建立交付配置，如 {"specVersion":1,"flowTier":"core","subagentRoles":{"deepReview":"<档位>"},"testCommand":"..."}——7.0 的交付配置含规格声明（specVersion/flowTier/specDir）`);
    }
    fail(`交付配置不可读：${file}（${err?.code ?? ""} ${err?.message ?? err}）`, "文件在场但读不到（权限/占用/非常规文件）——恢复可读后重跑；新建文件解决不了不可读（G3-07）");
  }
  CALL().config = parseGateConfig(text, "tree-plant.json");
  return CALL().config;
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

// ---------- 交付记录（内嵌内容哈希，来源：6.x tree-plant.mjs writeRun/loadRun/readRunTolerant 同款语义） ----------

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function runPath(name) {
  return path.join(CALL().runDir, "run", `${name}.json`);
}

/** 写侧统一 ABORTED 复查（F1）：中止标记只在命令入口查一次时，在途命令内的剩余阶段照跑、终态产物
 *  照写——delivered 终态与「交付已中止」并存。所有交付记录写动作前复查，中止后不再产生新证据。 */
/** 交付目录写动作降级（G3-02）：EACCES/EISDIR 等不再以未处理异常堆栈崩溃——失败带可操作回执，
 *  红项清单已由 finishPhaseReport 先行打印/落盘（写盘动作排在汇报之后） */
function safeWriteFs(what, fn) {
  try {
    return fn();
  } catch (err) {
    fail(`${what} 失败：${err?.code ?? ""} ${err?.message ?? err}`, `交付目录不可写（权限/占用/路径被目录占位）——处理后重跑该命令；失败项清单已打印并另存 run/<阶段>.problems.json`);
  }
}

/** 原子写（G3-06）：临时文件 + 同目录改名——写入中途被杀/ENOSPC 不留半截 JSON 给读者（读者要么看到
 *  旧完整内容要么看到新完整内容）；改名在写入成功后才发生 */
function atomicWriteFile(absPath, data) {
  const tmp = `${absPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* tmp 清理失败不掩盖原错误 */ }
    throw err;
  }
}

function writeRun(name, payload) {
  assertNotAborted();
  safeWriteFs(`run/${name}.json 落盘`, () => fs.mkdirSync(path.join(CALL().runDir, "run"), { recursive: true }));
  const body = { phase: name, generatedAt: new Date().toISOString(), runDir: CALL().runDir, flow: CALL().config?.flowTier ?? null, ...payload };
  // 终态单字段权威（设计 4.4 T1）：finish 记录 terminal ∈ {delivered, blocked-needs-user} 是唯一判定位，
  // pass 由它派生（兼容读点 loadRun/readRunTolerant/cmdStatus 仍读 body.pass）——写点只有这一处
  if (name === "finish" && typeof body.terminal === "string") body.pass = body.terminal === "delivered";
  body.hash = sha256(JSON.stringify({ ...body, hash: undefined }));
  safeWriteFs(`run/${name}.json 落盘`, () => atomicWriteFile(runPath(name), JSON.stringify(body, null, 2)));
  return body;
}

function verifyHash(body) {
  if (body === null || typeof body !== "object") return false;
  return sha256(JSON.stringify({ ...body, hash: undefined })) === body.hash;
}

function readRegularFileText(file) {
  const chk = regularFileCheck(file);
  if (!chk.ok) return { error: chk };
  try {
    return { text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return { error: { code: err?.code ?? "EUNKNOWN", message: err?.message ?? String(err) } };
  }
}

function loadRun(name) {
  const file = runPath(name);
  if (!fs.existsSync(file)) fail(`run/${name}.json 不存在`, `先运行 cli/gate.mjs ${name.split("-")[0]}${name.startsWith("branch-") ? ` --name ${name.slice("branch-".length)}` : ""}`);
  const r = readRegularFileText(file);
  if (r.error) fail(`run/${name}.json 不可读：${r.error.message}`, "记录文件不可读（权限/占用/非常规文件占用）——恢复可读或重跑对应命令（G3-01：非常规文件不打开）");
  let body;
  try {
    body = JSON.parse(r.text);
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
  const r = readRegularFileText(file);
  if (r.error) return null;
  try {
    const body = JSON.parse(r.text);
    return verifyHash(body) ? body : null;
  } catch {
    return null;
  }
}

// ---------- timing 记录 ----------

function writeTiming(phase, rows, extra = {}) {
  assertNotAborted();
  const body = { phase, generatedAt: new Date().toISOString(), caseMs: rows, ...extra };
  safeWriteFs(`run/timing-${phase}.json 落盘`, () => {
    fs.mkdirSync(path.join(CALL().runDir, "run"), { recursive: true });
    atomicWriteFile(path.join(CALL().runDir, "run", `timing-${phase}.json`), JSON.stringify(body, null, 2));
  });
}

/** 追加流水 timing-history.jsonl（交付目录布局见 SKILL.md）：每行带 flow、cpuTotalMs、cpuUnknownCount */
function appendHistory({ phase, pass, totalMs, rows }) {
  const list = Array.isArray(rows) ? rows : [];
  let cpuTotalMs = 0;
  let cpuUnknownCount = 0;
  for (const r of list) {
    if (typeof r?.cpuMs === "number" && Number.isFinite(r.cpuMs)) cpuTotalMs += r.cpuMs;
    else cpuUnknownCount += 1;
  }
  const rec = { phase, pass, generatedAt: new Date().toISOString(), totalMs, caseCount: list.length, flow: CALL().config?.flowTier ?? null, cpuTotalMs, cpuUnknownCount };
  assertNotAborted();
  safeWriteFs("run/timing-history.jsonl 追加", () => {
    fs.mkdirSync(path.join(CALL().runDir, "run"), { recursive: true });
    fs.appendFileSync(path.join(CALL().runDir, "run", "timing-history.jsonl"), `${JSON.stringify(rec)}\n`);
  });
}

// ---------- 共用启动前置 ----------

function assertNotAborted() {
  const marker = path.join(CALL().runDir, "run", "ABORTED");
  if (fs.existsSync(marker)) {
    const note = fs.readFileSync(marker, "utf8").trim();
    fail(`交付已中止：${marker} 标记在场${note ? `（标记内容：${note.slice(0, 120)}）` : ""}`, "先处理中止原因，确认要继续时删除该标记文件再重跑——门禁只读标记，不自己删除");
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
    const cur = sha256FileStatus(path.join(cwd, p));
    if (cur.sha256 === null) fail(`骨架文件不可读：${p}（${cur.message}）`, "冻结清单必须提全，读不到的文件不能静默跳过；不可读不冒充缺失（G3-08）");
    out.push({ path: p, sha256: cur.sha256 });
  }
  return out;
}

function testFilesBaseline(testGlobs, cwd) {
  const r = enumerateGlobs(testGlobs, { cwd });
  if (r.error) fail(`测试注册基线枚举失败：${r.error}`, "testGlobs 枚举依赖 git ls-files（在任务仓根运行）");
  const out = [];
  for (const p of r.files) {
    const cur = sha256FileStatus(path.join(cwd, p));
    if (cur.sha256 === null) fail(`测试文件不可读：${p}（${cur.message}）`, "testFiles 基线必须提全（C7 删除测试同样须修订登记）；不可读不冒充缺失（G3-08）");
    out.push({ path: p, sha256: cur.sha256 });
  }
  return out;
}

function frozenDrift(frozen, cwd) {
  const changed = [];
  const unreadable = [];
  for (const entry of Array.isArray(frozen) ? frozen : []) {
    if (entry === null || typeof entry !== "object" || !isFilled(entry.path) || !isFilled(entry.sha256)) continue;
    const cur = sha256FileStatus(path.join(cwd, entry.path));
    if (cur.sha256 === entry.sha256) continue;
    if (cur.sha256 === null && cur.code !== "ENOENT") unreadable.push({ path: entry.path, message: cur.message });
    else changed.push(entry.path);
  }
  return { changed, unreadable };
}

/** 注释基线扫描清单：任务根全部文件 + 规格目录。基线覆盖整个任务面——G9 拦的是开发期在任务根内
 *  新增/改动的解释性注释，不只盯锁定文件。 */
function commentScanFiles(taskRoots, specDirRel, cwd) {
  const patterns = [...taskRoots.map((r) => `${String(r).replace(/\/+$/, "")}/**`), `${specDirRel}/**`];
  const r = enumerateGlobs(patterns, { cwd });
  if (r.error) fail(`注释基线枚举失败：${r.error}`, "扫描清单依赖 git ls-files 枚举（在任务仓根运行）");
  return r.files;
}

/** 登记文件读（G3-07）：不在场（ENOENT）、不可读、损坏三分——现象段与实际一致，恢复动作才指得对方向。
 *  返回 { ok: true, value } | { ok: false, absent: boolean, message }。 */
function readJsonFile(file) {
  const r = readRegularFileText(file);
  if (r.error) {
    return { ok: false, absent: r.error.code === "ENOENT", message: r.error.message };
  }
  try {
    return { ok: true, value: JSON.parse(r.text) };
  } catch (err) {
    return { ok: false, absent: false, message: `不是合法 JSON：${err?.message ?? err}` };
  }
}

const intentPath = () => path.join(CALL().runDir, "run", "intent.json");
const commentBaselinePath = () => path.join(CALL().runDir, "run", "comment-baseline.json");
const revisionsPath = () => path.join(CALL().runDir, "run", "test-revisions.json");
const reviewsDir = () => path.join(CALL().runDir, "run", "reviews");
const slowAttackJsonPath = () => path.join(reviewsDir(), "slow-attack.json");
const SLOW_ATTACK_FILE = "run/reviews/slow-attack.json";

// ---------- 节点目标攻击记录核对（规则 11：攻击记录缺失或不完整时对应门禁拒绝） ----------
// 语义 = reference/goal-attack.md：产物 = 伴生清单 run/goal-attack-<node>.json（node/verdict/messages 逐字引用/
// reductionReview，机器对账）+ 叙述 md run/goal-attack-<node>.md（供人读，门禁只核判定行），降级登记
// run/goal-attack-degraded.json（[{node, reason}]，降级 = 已声明的未执行，不红）；root 核 d1、core 档位
// trunk 兜底重核、finish 核 d1 且 full 另核 finish 节点。
// 对账基准 = run/intent.json 冻结快照（设计 5.2 决定二）：门禁不实时读会话、不按报告文本反推引用
// （实时读让判定随会话增长漂移，子串在场证明不了逐字引用）；没有会话读取工具的环境走降级登记，
// 不设 md 兼容路径。

const goalAttackRecordPath = (node) => path.join(CALL().runDir, "run", `goal-attack-${node}.md`);
const goalAttackDegradedPath = () => path.join(CALL().runDir, "run", "goal-attack-degraded.json");
const GOAL_ATTACK_NODES = ["d1", "finish"];

function goalAttackDegradedNodes() {
  const file = goalAttackDegradedPath();
  const r = readRegularFileText(file);
  if (r.error) {
    if (r.error.code === "ENOENT") return { nodes: new Set() };
    return { problem: `run/goal-attack-degraded.json 不可读（${r.error.message}）——恢复可读或删除该文件后重跑` };
  }
  let body;
  try {
    body = JSON.parse(r.text);
  } catch (e) {
    return { problem: `run/goal-attack-degraded.json 解析失败（${e.message}）——修正 JSON 语法后重跑` };
  }
  if (!Array.isArray(body)) return { problem: `run/goal-attack-degraded.json 顶层必须是数组（每条 {"node":"d1"|"finish","reason":"…"}）` };
  const nodes = new Set();
  for (const e of body) {
    if (!e || typeof e !== "object" || !GOAL_ATTACK_NODES.includes(e.node) || typeof e.reason !== "string" || !e.reason.trim()) {
      return { problem: `run/goal-attack-degraded.json 每条登记须 {"node":"d1"|"finish","reason":非空字符串}` };
    }
    nodes.add(e.node);
  }
  return { nodes };
}

/** 叙述 md 的判定行核对（与伴生 JSON 同值）：门禁只解析单独一行的机器可读判定，叙述节留给人读
 *  （设计 5.2）。两个判定位必须同值——叙述与机器记录不同形 = 裁决请求，JSON 为权威。 */
function goalAttackMdVerdictProblems(mdText, jsonVerdict, label) {
  const mdVerdict = (/^\s*(?:[-*]\s*)?(?:\*\*)?判定(?:\*\*)?[:：]\s*(部分覆盖|不符合|符合)/m.exec(mdText) ?? [])[1];
  if (!mdVerdict) return [`${label} 叙述报告缺机器可读判定行——单独一行写「判定：符合 | 部分覆盖 | 不符合」（与伴生 JSON 的 verdict 同值）`];
  if (mdVerdict !== jsonVerdict) {
    return [`${label} 判定不一致：md 判定行「${mdVerdict}」与伴生 JSON verdict「${jsonVerdict}」不同——以 JSON 为权威，修正 md 或 JSON`];
  }
  return [];
}

// ---------- 伴生 JSON 对表（设计 5.2 唯一路径）：攻击者声明 run/goal-attack-<node>.json，期望集 = run/intent.json 冻结快照 ----------

/** 归一化：剥 <taiji-skill-data> 宿主注入块、剥 taiji:msg 注释、空白折叠——quote 与快照 text 都过它再比对 */
function goalAttackNormalize(s) {
  return String(s ?? "")
    .replace(/<taiji-skill-data>[\s\S]*?<\/taiji-skill-data>/gi, "")
    .replace(/<!--\s*taiji:msg:[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 读伴生 JSON：返回 { present: false }（不在场）| { present: true, body } | { present: true, problem } */
function goalAttackJsonLoad(node) {
  const file = path.join(CALL().runDir, "run", `goal-attack-${node}.json`);
  const r = readRegularFileText(file);
  if (r.error) {
    if (r.error.code === "ENOENT") return { present: false };
    return { present: true, problem: `run/goal-attack-${node}.json 不可读（${r.error.message}）——恢复可读后重跑，或删除该文件并登记 run/goal-attack-degraded.json 降级` };
  }
  if (!r.text.trim()) return { present: false };
  try {
    return { present: true, body: JSON.parse(r.text) };
  } catch (e) {
    return { present: true, problem: `run/goal-attack-${node}.json 解析失败（${e.message}）——修正 JSON 语法后重跑` };
  }
}

/** 伴生 JSON schema：node 匹配、verdict 三值、messages[] 非空（intent-NN + turn + quote）、d1 必填 reductionReview[] */
function goalAttackJsonSchemaProblems(body, node) {
  const problems = [];
  const file = `run/goal-attack-${node}.json`;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [`${file} 顶层须是对象（{node, verdict, messages, reductionReview}）`];
  if (body.node !== node) problems.push(`${file} 的 node 字段「${JSON.stringify(body.node ?? null)}」与本节点（${node}）不符`);
  if (!["符合", "部分覆盖", "不符合"].includes(body.verdict)) problems.push(`${file} 的 verdict「${JSON.stringify(body.verdict ?? null)}」非法——三选一：符合 | 部分覆盖 | 不符合`);
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    problems.push(`${file} 缺 messages 数组或为空——伴生清单须覆盖 run/intent.json 快照的全部消息（逐字引用）`);
    return problems;
  }
  for (const [i, m2] of body.messages.entries()) {
    const at = `messages[${i}]`;
    if (m2 === null || typeof m2 !== "object" || Array.isArray(m2)) { problems.push(`${file} ${at} 不是对象（须 {id, turn, quote}）`); continue; }
    if (typeof m2.id !== "string" || !/^intent-\d{2,}$/.test(m2.id)) problems.push(`${file} ${at}.id「${JSON.stringify(m2.id ?? null)}」非法——消息标识 = intent-NN（run/intent.json 词表）`);
    if (!Number.isInteger(m2.turn) || m2.turn < 1) problems.push(`${file} ${at}.turn 须为 ≥1 的整数，收到 ${JSON.stringify(m2.turn ?? null)}`);
    if (typeof m2.quote !== "string" || !m2.quote.trim()) problems.push(`${file} ${at}.quote 缺逐字原文——引用须与 intent 快照原文逐字一致（归一化后比对）`);
  }
  if (node === "d1" && !Array.isArray(body.reductionReview)) {
    problems.push(`${file} 缺 reductionReview 数组（d1 必填）——逐编号复核行（7.0 无删减表来源，可为空数组但字段须在场）`);
  }
  if (Array.isArray(body.reductionReview)) {
    for (const [i, rr] of body.reductionReview.entries()) {
      if (rr === null || typeof rr !== "object" || Array.isArray(rr)) { problems.push(`${file} reductionReview[${i}] 不是对象（须 {id, verdict, reason}）`); continue; }
      if (typeof rr.id !== "string" || !rr.id.trim()) problems.push(`${file} reductionReview[${i}] 缺非空字符串 id`);
      if (!["支持", "反对", "待核实"].includes(rr.verdict)) problems.push(`${file} reductionReview[${i}]（${rr.id ?? "?"}）的判定「${JSON.stringify(rr.verdict ?? null)}」非法——三选一：支持 / 反对 / 待核实`);
      const reason = typeof rr.reason === "string" ? rr.reason.trim() : "";
      if (!reason || ["-", "—", "无", "TODO"].includes(reason)) problems.push(`${file} reductionReview[${i}]（${rr.id ?? "?"}）的理由缺——写用户原话依据或事实依据`);
    }
  }
  if (body.readAfterNode !== undefined && !Array.isArray(body.readAfterNode)) {
    problems.push(`${file} 的 readAfterNode 须为数组（读过节点之后的会话内容逐条写明；没有则空数组）`);
  }
  return problems;
}

/** 集合对表 + 逐字对照：messages[].id 集合 ⊇ intent 快照全集、每条 quote 归一化后与快照原文相等。
 *  返回 { problems, coverage: { expected, covered } }。 */
function goalAttackReconcileProblems(body, node) {
  const file = `run/goal-attack-${node}.json`;
  const intent = loadIntentSnapshot(intentPath());
  if (!intent.snapshot) {
    return { problems: [`${file} 对账无法执行：run/intent.json 快照不在场或损坏（期望集缺失）——先由宿主导出快照，攻击者读全后再产出清单`], coverage: { expected: 0, covered: 0 } };
  }
  const snapshot = new Map(intent.snapshot.messages.map((m2) => [m2.id, m2.text]));
  const listed = new Map();
  for (const m2 of body.messages) {
    if (m2 !== null && typeof m2 === "object" && typeof m2.id === "string") listed.set(m2.id, typeof m2.quote === "string" ? m2.quote : "");
  }
  const problems = [];
  const missing = [...snapshot.keys()].filter((id) => !listed.has(id));
  if (missing.length > 0) problems.push(`${file} 对账缺消息引用：${missing.slice(0, 4).join("、")}${missing.length > 4 ? ` 等 ${missing.length} 条` : ""}（快照 ${snapshot.size} 条、清单 ${listed.size} 条）——攻击前须读全 intent 快照并逐条引用`);
  const extra = [...listed.keys()].filter((id) => !snapshot.has(id));
  if (extra.length > 0) problems.push(`${file} 引用了快照外消息：${extra.slice(0, 3).join("、")}——快照冻结后新增消息须由宿主重新导出（指纹变化）并重跑攻击`);
  let covered = 0;
  for (const [id, quote] of listed) {
    const orig = snapshot.get(id);
    if (orig === undefined) continue;
    if (goalAttackNormalize(quote) === goalAttackNormalize(orig)) covered += 1;
    else problems.push(`${file} 引用与原文不符：${id}——quote 归一化后与快照原文不等（剥 <taiji-skill-data> 块与 taiji:msg 注释、空白折叠后须逐字一致）`);
  }
  return { problems, coverage: { expected: snapshot.size, covered } };
}

/** 节点攻击执行状态：degraded（登记未执行）/ record（报告在场）/ missing（两者皆无）——进 finish.json */
function goalAttackNodeState(node) {
  const deg = goalAttackDegradedNodes();
  if (!deg.problem && deg.nodes.has(node)) return "degraded";
  const chk = regularFileCheck(goalAttackRecordPath(node));
  if (!chk.ok && chk.code !== "ENOENT") return "missing";
  if (chk.ok) {
    try {
      if (fs.readFileSync(goalAttackRecordPath(node), "utf8").trim().length > 0) return "record";
    } catch { /* 读失败按 missing，内容核对路径会再红 */ }
  }
  return "missing";
}

/** 节点目标攻击记录核对：返回 { problems, state, coverage? }。
 *  唯一路径（设计 5.2）：伴生 JSON 集合对表 + quote 逐字对照，期望集 = run/intent.json 冻结快照；
 *  叙述 md 只核判定行且与 JSON verdict 同值。伴生 JSON 不在场 = 记录不在场（md 不是对账依据）；
 *  降级登记 = 已声明的未执行（不红）。 */
function goalAttackNodeProblem(node) {
  const deg = goalAttackDegradedNodes();
  if (deg.problem) return { problems: [deg.problem], state: "missing" };
  if (deg.nodes.has(node)) return { problems: [], state: "degraded" };
  const label = node === "d1" ? "D1 节点攻击记录" : "finish 节点攻击记录";
  const j = goalAttackJsonLoad(node);
  if (j.present && j.problem) return { problems: [j.problem], state: "record" };
  if (j.present) {
    const problems = goalAttackJsonSchemaProblems(j.body, node).map((p2) => `${label} ${p2}`);
    let coverage;
    const reconcile = goalAttackReconcileProblems(j.body, node);
    problems.push(...reconcile.problems.map((p2) => `${label} ${p2}`));
    coverage = reconcile.coverage;
    // 叙述 md：门禁只核判定行与 JSON verdict 同值（叙述节留给人读）
    const md = readRegularFileText(goalAttackRecordPath(node));
    if (md.error) {
      problems.push(`${label}叙述报告不在场：${goalAttackRecordPath(node)}——叙述节（独立复述/覆盖判定正文/提出的问题/局限）仍须写 md 供人读；门禁只核其中的判定行`);
    } else {
      problems.push(...goalAttackMdVerdictProblems(md.text, j.body.verdict, label));
    }
    return { problems, state: "record", coverage };
  }
  // 伴生 JSON 不在场：md 不是对账依据（门禁不读会话、不按报告文本反推）
  const mdOnly = !readRegularFileText(goalAttackRecordPath(node)).error;
  return {
    problems: [
      `${label}不在场：${path.join(CALL().runDir, "run", `goal-attack-${node}.json`)}${mdOnly ? "——只写了叙述 md、未产出伴生清单，md 不是对账依据" : ""}——D1 后（core/full）与 finish 前（full）各派一次独立目标攻击（深评角色，协议见技能 reference/goal-attack.md）；攻击者产出伴生清单 run/goal-attack-${node}.json（node / verdict / messages 逐字引用 / reductionReview）走集合对表 + 逐字对照，或环境没有会话读取工具时在 run/goal-attack-degraded.json 登记 {"node":"${node}","reason":"<原因>"}（降级状态会写进 finish 记录，不与「已执行」同形）`,
    ],
    state: "missing",
  };
}

/** 注释基线内容哈希信封（G3-03）：基线是注释门禁的比对依据，与 <阶段>.json 同一道防线——内嵌内容哈希，
 *  读回校验，手改/损坏即红。篡改基线预埋指纹可洗白注释门禁（violations 被多重集消去），信封让这类
 *  改动必然被发现。 */
function writeCommentBaselineEnvelope(baseline) {
  const body = { ...baseline, hash: sha256(JSON.stringify({ ...baseline, hash: undefined })) };
  safeWriteFs("run/comment-baseline.json 落盘", () => atomicWriteFile(commentBaselinePath(), JSON.stringify(body, null, 2)));
}

/** 基线验证读：缺失（absent=true）、不可读/损坏、哈希不符三分，问题行可操作 */
function readCommentBaselineVerified() {
  const r = readJsonFile(commentBaselinePath());
  if (!r.ok) {
    return { absent: r.absent, problem: r.absent ? "run/comment-baseline.json 缺失——注释基线快照由 root 建立并落盘，先重跑 root" : `run/comment-baseline.json 不可读或损坏（${r.message}）——重跑 root 重建基线`, baseline: null };
  }
  const body = r.value;
  if (body === null || typeof body !== "object" || !verifyHash(body)) {
    return { absent: false, problem: "run/comment-baseline.json 内容哈希不符（被手改或旧格式记录）——重跑 root 重建基线（G3-03：篡改基线可洗白注释门禁，信封校验拒绝）", baseline: null };
  }
  return { absent: false, problem: null, baseline: body };
}

/** 基线复检（trunk/branch/finish 共用）：骨架冻结、intent 指纹、注释比对、测试修订登记。
 *  返回 { problems, notes, limitations }。root 不走这里（root 是基线的建立方）。 */
function verifyBaselines(rootRecord, spec, cfg, cwd) {
  const problems = [];
  const notes = [];
  const limitations = [];
  // 技能版本漂移只出声不红（6.x 沿用）：新增检查会追溯打到在途交付，宿主该看到的是「重跑 root 刷新基线」
  if (rootRecord.skillVersion !== SKILL_VERSION) {
    notes.push(`技能版本已变（root 时 ${typeof rootRecord.skillVersion === "string" ? rootRecord.skillVersion : "未登记"}、当前 ${SKILL_VERSION}）——新增检查会追溯打到本交付批次，重跑 root 刷新基线`);
  }
  const { changed, unreadable } = frozenDrift(rootRecord.frozenFiles, cwd);
  if (unreadable.length > 0) {
    problems.push(`骨架文件不可读 ${unreadable.length} 个（${unreadable.slice(0, 3).map((u) => `${u.path}：${u.message}`).join("；")}）——不可读不冒充漂移（G3-08）：恢复可读后重跑；确认已删除才走 root 更新基线`);
  }
  if (changed.length > 0) {
    problems.push(`骨架已变（root 基线后改动 ${changed.length} 个文件：${changed.slice(0, 5).join("、")}${changed.length > 5 ? "…" : ""}）——设计修订须重跑 root 更新基线再继续`);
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
  const bl = readCommentBaselineVerified();
  if (bl.problem) {
    problems.push(bl.problem);
  } else {
    const diff = diffComments({ baseline: bl.baseline, files: filterIgnored(commentScanFiles(spec.taskRoots, cfg.specDir, cwd)), cwd });
    problems.push(...diff.problems);
    for (const v of diff.violations) {
      problems.push(`开发期${v.kind}解释性注释：${v.file}:${v.line}「${v.text.slice(0, 60)}」——G9/R1 读法 B：实现代理移除该注释，必要解释走设计修订（改规格并重跑 root）`);
    }
    for (const n of diff.notices) notes.push(n);
    // 删除只出声不拦截（G9 只管新增/修改）；指令注释不进基线不拦截，出声供人审——两数组是 diffComments
    // 的既定产出，不接线等于基线注释被删静默无声
    for (const r of diff.removed) {
      notes.push(`基线注释被删：${r.file}:${r.line}「${String(r.text).slice(0, 60)}」——删除只出声不拦截（G9 只管新增/修改）；确认是有意删除`);
    }
    for (const d of diff.directives) {
      notes.push(`指令注释：${d.file}:${d.line}「${String(d.text).slice(0, 60)}」——工具指令不进基线不拦截，出声供人审`);
    }
    limitations.push(...(Array.isArray(diff.limitations) ? diff.limitations : []));
  }
  const rev = loadTestRevisions(revisionsPath());
  problems.push(...rev.problems);
  const ignoredTestPaths = new Set(filterIgnored(rootRecord.testFiles.map((e) => e?.path ?? "")));
  const rp = revisionProblems({ testFiles: rootRecord.testFiles.filter((e) => !ignoredTestPaths.has(e?.path)), revisions: rev.revisions, cwd });
  problems.push(...rp.problems);
  notes.push(...rp.notices);
  return { problems, notes, limitations };
}

// ---------- 范围核对 ----------

/** 节点 writes 认领核对：骨架任一节点声明了 writes 时启用——任务根内的每个改动文件须命中至少一个
 *  节点 writes glob 的枚举命中集，未命中 = 越界红并指认「无节点认领」（templates/skeleton 注释
 *  「范围核对按它裁剪」的实现接线）；规格目录改动不参与（规格入口走设计修订通道）；全部节点均无
 *  writes 声明 = 未启用该粒度，维持 taskRoots 白名单现状。命中集用 git ls-files 枚举（同 glob 语义
 *  与冻结/注释扫描一致），不引入第二套 glob 匹配实现。 */
export function writesUnclaimedProblems(changed, spec, cwd) {
  const writesGlobs = [];
  for (const layer of Array.isArray(spec?.layers) ? spec.layers : []) {
    for (const node of Array.isArray(layer) ? layer : []) {
      if (node === null || typeof node !== "object") continue;
      const w = node.writes;
      if (typeof w === "string" && w.trim()) writesGlobs.push(w.trim());
      else if (Array.isArray(w)) for (const g of w) if (typeof g === "string" && g.trim()) writesGlobs.push(g.trim());
    }
  }
  if (writesGlobs.length === 0) return { problems: [], claimed: null };
  const claimed = new Set();
  const enumErrors = [];
  for (const g of new Set(writesGlobs)) {
    const r = enumerateGlob(g, { cwd });
    if (r.error) { enumErrors.push(`${g}：${r.error}`); continue; }
    for (const f of r.files) claimed.add(f);
  }
  const problems = enumErrors.map((e) => `节点 writes glob 枚举失败：${e}——认领核对按「无法核对」红出声，不静默放行`);
  if (enumErrors.length > 0) return { problems, claimed };
  // 删除文件不进 ls-files 枚举（claimed 集合盲区）：枚举未命中时对 writes glob 做模式直接
  // 匹配（glob→regex），已删/改名的旧路径按其声明的 writes 模式认领（删除是 writes 的合法动作）。
  const globPatternRe = (g) => {
    const esc = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, "[^/]");
    return new RegExp("^" + esc + "$");
  };
  const globRes = writesGlobs.map(globPatternRe);
  for (const p of changed) {
    if (claimed.has(p)) continue;
    if (globRes.some((re) => re.test(p))) continue;
    if (matchesAnyPath(p, [spec?.specDir ?? "spec"])) continue;
    if (!matchesAnyPath(p, Array.isArray(spec?.taskRoots) ? spec.taskRoots : [])) continue; // 越出任务根由 scopeProblems 管
    problems.push(`改动无节点认领：${p}——任务根内改动须命中某个节点 writes（范围核对按它裁剪）；回 specDir/layers.mjs 把该文件纳入对应节点 writes 或调整 taskRoots 后重跑 root`);
  }
  return { problems, claimed };
}

/** 范围核对：改动路径须落在任务根 ∪ 规格目录（规格目录自动计入），且不碰禁改路径。
 *  匹配语义用 spec-contract 的 matchesAnyPath（路径段级比较，同前缀兄弟目录不误判）。 */
export function scopeProblems({ changed, taskRoots, forbiddenPaths, specDir }) {
  const problems = [];
  const allowed = [...taskRoots, specDir];
  for (const p of changed) {
    if (!matchesAnyPath(p, allowed)) {
      problems.push(`改动越出任务根：${p}——范围白名单 ${allowed.join("、")}；要改它回 specDir/layers.mjs 改 taskRoots 后重跑 root`);
    }
    if (matchesAnyPathIgnoreCase(p, forbiddenPaths)) {
      problems.push(`改动命中禁改路径：${p}——禁改路径不得触碰（G11：任务根声明与范围核对；大小写不敏感匹配，大小写不敏感卷上改写大小写也是同一文件）`);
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

/** 诊断阶段的 case 判据红收进阶段红项：trunk/branch 是早期诊断（pass 记录不参与 finish 终态），但本阶段
 *  自己的退出码与记录必须反映 case 判据——只打印 ✗ 行而阶段仍绿，结论行与红行自相矛盾 */
export function caseFailureProblems(results) {
  return (Array.isArray(results) ? results : [])
    .filter((r) => r !== null && typeof r === "object" && !r.pass)
    .map((r) => `case ${r.id} 未通过：${(r.verdicts ?? []).filter((v) => !v.ok).map((v) => `${v.check}${v.note ? `（${v.note}）` : ""}`).join("；")}——修实现或核对该 case 的预期判据后重跑`);
}

const tail = (s, n = 500) => {
  const t = String(s ?? "").trim();
  return t.length > n ? `…（头部 ${t.length - n} 字截断）${t.slice(-n)}` : t;
};

/** POSIX 单引号包裹（导出给测试）：路径含单引号时裸包裹会提前结束字面量（F6 shell 逃逸）——
 *  `'` 替换为 `'\''`（结束字面量、转义单引号、重开字面量） */
export function shellQuotePath(p) {
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}

/** 单条命令执行（双口径记账）：墙钟 = 包含 runWithTimes 全程；CPU/超时终止/孤儿残留口径 =
 *  executor.runWithTimes（D3：宁记 unknown 不给偏小的数）。EOF 宽限经 TP_GRACE_MS 环境覆盖（6.x 沿用项），
 *  非法值在这里红出声——它是每条命令返回上界的一部分，错了不能静默用缺省值。 */
async function runShellCommand(cmd, { timeoutMs, cwd }) {
  const grace = resolveEofGraceMs(CALL().env);
  if (!grace.ok) {
    fail(grace.problem, "TP_GRACE_MS 是 exit 后流 EOF 宽限的环境覆盖（缺省 500ms，测试与慢 IO 环境可调大）；写成正整数毫秒或删除该变量后重跑");
  }
  const t0 = Date.now();
  const r = await runWithTimes(cmd, { timeoutMs, cwd, eofGraceMs: grace.ms });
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
  let exclusiveRunning = false;
  let wake = null;
  const land = (i, result) => {
    started[i] = true;
    running -= 1;
    if (items[i].exclusive) exclusiveRunning = false;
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
    if (items[i].exclusive) exclusiveRunning = true;
    for (const k of items[i].resources) activeKeys.add(k);
    assertNotAborted();
    Promise.resolve().then(() => runOne(items[i])).then(
      (r) => land(i, r),
      (err) => land(i, { id: items[i].c.id, pass: false, exit: null, verdicts: [{ check: "执行", ok: false, note: String(err?.message ?? err) }], row: { id: items[i].c.id, ms: 0, cpuMs: "unknown" }, outputTail: "" }),
    );
  };
  for (;;) {
    // 独占是双向语义（G2-05）：独占案只在空池启动；任一独占案在跑时普通案也不启动——
    // 与 estimate.simulateStage 的 slotOk 同式（独占运行期不启他案），预排与实跑同模型
    const next = items.findIndex((it, i) =>
      !started[i]
      && running < concurrency
      && !(it.exclusive && running > 0)
      && !(exclusiveRunning && !it.exclusive)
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

/** 一批 case（同阶段）的执行与记账：返回 { rows, results, invalid, problems, runner }。每条落地打一行进度。
 *  两条路径：内置并发池（缺省）与 caseRunner 整站委托（配置 caseRunner 后）。 */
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
  if (isFilled(cfg.caseRunner)) return runCasesWithRunner(items, { cfg, cwd, label, invalid });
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
  reportCaseLines(results, label);
  return { rows, results, invalid, problems: [], runner: null };
}

/** 逐 case 进度行：通过打 ✓（墙钟 / CPU），不通过打 ✗（判据 + 输出尾）；两条执行路径同一形态 */
function reportCaseLines(results, label) {
  for (const r of results) {
    const bad = r.verdicts.filter((v) => !v.ok);
    if (bad.length === 0) cliOut(`  ✓ ${label} ${r.id}（墙钟 ${r.row.ms}ms / CPU ${typeof r.row.cpuMs === "number" ? `${r.row.cpuMs}ms` : "unknown"}）`);
    else cliErr(`  ✗ ${label} ${r.id}：${bad.map((v) => `${v.check}${v.note ? `（${v.note}）` : ""}`).join("；")}\n      输出尾：${r.outputTail.replace(/\n/g, "\n      ")}`);
  }
}

/** caseRunner 的 out.json 解析（6.x parseRunnerOut 同形态）：数组 = 逐案行（无并发记录）；对象
 *  { concurrency, cases } = 并行运行器的并发记录 + 逐案行。逐案行每项 { id, exit, ms, cpuMs?, stdout }。
 *  解析不出（缺文件 / 坏 JSON / 两者皆非）= null。导出给测试。 */
export function parseRunnerOut(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const entriesOf = (rows) => new Map((Array.isArray(rows) ? rows : []).filter((e) => e && typeof e === "object" && typeof e.id === "string").map((e) => [e.id, e]));
  if (Array.isArray(parsed)) return { entries: entriesOf(parsed), concurrency: null };
  if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.cases)) {
    return { entries: entriesOf(parsed.cases), concurrency: parsed.concurrency !== null && typeof parsed.concurrency === "object" && !Array.isArray(parsed.concurrency) ? parsed.concurrency : null };
  }
  return null;
}

/** 并发记录：透传运行器回报的 concurrency，缺省回落 { mode: "runner", cap: 1 }（旧运行器数组形态整条回落） */
export function runnerConcurrencyRecord(runnerOut) {
  return { mode: "runner", cap: 1, ...(runnerOut?.concurrency ?? null) };
}

/** caseRunner 整站委托（7.0 契约，6.x runCasesWithRunner 同形态）：写 run/case-runner-<label>-in.json（数组，每项
 *  { id, cmd, verdicts, prereqs, exclusive }）→ 先删残留 out.json → sh -c "<caseRunner> --cases <in> --out <out>"
 *  （cwd = 任务仓根，总超时 = 各 case 超时之和，缺省 caseTimeoutMs）→ 解析 out.json（数组或 { concurrency, cases }，
 *  每项 { id, exit, ms, cpuMs?, stdout }）。判据判定留在本侧（verdictProblems 对 exit/stdout），timing 行与其他路径
 *  同形 { id, ms, cpuMs: number | "unknown", run: "main", alone: true }；运行器自身墙钟/CPU 经 runWithTimes 记进
 *  timing extra（键 runner）。
 *  退出码契约（6.x 沿用）：0 全部通过；1 有案失败（out.json 仍写出，逐案按判据判）；2 运行器环境故障（红，带 stderr
 *  尾部）；4 运行器报 GATE-BUDGET-EXCEEDED（红）。运行器没回报的 case、前置未通过的 case 按「未执行」记失败
 *  （前置未通过不采信运行器回报）。跑完删 in/out 临时文件。
 *  返回 { rows, results, invalid, problems, runner: { label, ms, cpuMs, exit, timedOut, concurrency } }。 */
async function runCasesWithRunner(items, { cfg, cwd, label, invalid }) {
  const fileLabel = label.replace(/[/\\\0:]/g, "_");
  const inPath = path.join(CALL().runDir, "run", `case-runner-${fileLabel}-in.json`);
  const outPath = path.join(CALL().runDir, "run", `case-runner-${fileLabel}-out.json`);
  const expectationsOf = new Map(items.map((it) => [it.c.id, parseExpectations(it.c["预期"])]));
  const payload = items.map((it) => {
    const raw = typeof it.c["预期"] === "string" ? it.c["预期"].trim() : "";
    const verdicts = raw === "" ? ["exit:0"] : raw.split(";").map((t) => t.trim()).filter(Boolean);
    return { id: it.c.id, cmd: it.c["命令"], verdicts, prereqs: it.after, exclusive: it.exclusive };
  });
  // 残留 out.json 必须先删：运行器这次没写出新文件时不得误读旧结果判绿
  safeWriteFs(`run/case-runner-${fileLabel}-in.json 写入`, () => {
    fs.mkdirSync(path.dirname(inPath), { recursive: true });
    fs.rmSync(outPath, { force: true });
    atomicWriteFile(inPath, JSON.stringify(payload, null, 2));
  });
  const totalTimeoutMs = items.reduce((s, it) => s + it.timeoutMs, 0);
  const runnerCmd = cfg.caseRunner.trim();
  cliOut(`— 执行 ${items.length} 条 case（caseRunner：${runnerCmd}；整站总超时 ${totalTimeoutMs}ms）…`);
  const r = await runShellCommand(`${runnerCmd} --cases ${shellQuotePath(inPath)} --out ${shellQuotePath(outPath)}`, { timeoutMs: totalTimeoutMs, cwd });
  let runnerOut = null;
  try {
    runnerOut = parseRunnerOut(fs.readFileSync(outPath, "utf8"));
  } catch { /* 无 out.json：退出码 2 与调用失败形态，逐案按未执行记失败 */ }
  const entries = runnerOut === null ? null : runnerOut.entries;
  const byId = new Map(items.map((it) => [it.c.id, it]));
  const notRunResult = (it, note) => ({
    id: it.c.id, pass: false, exit: null,
    verdicts: [{ check: "未执行", ok: false, note }],
    row: { id: it.c.id, ms: 0, cpuMs: "unknown", cpuNote: note, run: "main", alone: true },
    outputTail: "",
  });
  const results = new Array(items.length);
  const failedOrNotRun = new Set();
  // 第一轮：按登记序采信运行器回报（前置未过的留到第二轮改判）
  for (const [i, it] of items.entries()) {
    const e = entries === null ? undefined : entries.get(it.c.id);
    if (e === undefined) {
      const note = entries === null
        ? `运行器未产出结果文件（exit ${r.status === null ? "无（超时/被杀）" : r.status}），本条按未执行记失败`
        : "运行器未回报本条，按未执行记失败";
      results[i] = notRunResult(it, note);
      failedOrNotRun.add(it.c.id);
      continue;
    }
    const status = Number.isInteger(e.exit) ? e.exit : null;
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    const verdicts = verdictProblems({ status, output: stdout }, expectationsOf.get(it.c.id));
    const ms = Number.isFinite(e.ms) ? Math.max(0, Math.round(e.ms)) : 0;
    const cpuMs = typeof e.cpuMs === "number" && Number.isFinite(e.cpuMs) && e.cpuMs >= 0 ? Math.round(e.cpuMs) : "unknown";
    const result = { id: it.c.id, pass: verdicts.every((v) => v.ok), exit: status, verdicts, row: { id: it.c.id, ms, cpuMs, run: "main", alone: true }, outputTail: tail(stdout, 800), timedOut: false };
    results[i] = result;
    if (!result.pass) failedOrNotRun.add(it.c.id);
  }
  // 第二轮：前置未通过 / 前置悬空 → 不采信回报，记未执行（迭代到不动点，覆盖前置链）
  for (let changed = true; changed;) {
    changed = false;
    for (const [i, it] of items.entries()) {
      if (failedOrNotRun.has(it.c.id) && results[i].verdicts[0]?.check === "未执行") continue;
      const dangling = it.after.filter((d) => !byId.has(d));
      const blockers = it.after.filter((d) => byId.has(d) && failedOrNotRun.has(d));
      if (dangling.length > 0 || blockers.length > 0) {
        const note = dangling.length > 0
          ? `未执行：前置 ${dangling.join("、")} 在本阶段未登记（悬空）`
          : `未执行：前置 ${blockers.join("、")} 未通过，不采信运行器回报`;
        results[i] = notRunResult(it, note);
        failedOrNotRun.add(it.c.id);
        changed = true;
      }
    }
  }
  const rows = results.map((x) => x.row);
  reportCaseLines(results, label);
  // 退出码契约：2 环境故障、4 运行器自身墙钟超限、其他非 0/1 且无结果文件 = 调用失败——站级红项
  const problems = [];
  const stderrTail = tail(r.stderr, 500).replace(/\n/g, "\n      ");
  if (r.status === 4) {
    const secs = (/GATE-BUDGET-EXCEEDED\s+(\S+)/.exec(r.stderr) ?? [])[1] ?? "未知";
    problems.push(`运行器报 GATE-BUDGET-EXCEEDED（${secs}）——运行器自身墙钟超限，整站红；核对运行器的上限口径或拆分 case 后重跑`);
  } else if (r.status === 2) {
    problems.push(`caseRunner 运行器环境故障（exit 2）${stderrTail ? `：${stderrTail}` : ""}——修运行器环境（依赖/路径/权限）后重跑`);
  } else if (entries === null && r.status !== 0 && r.status !== 1) {
    problems.push(`caseRunner 调用失败（exit ${r.status === null ? `无（超时/被杀，整站总超时 ${totalTimeoutMs}ms）` : r.status}）${stderrTail ? `：${stderrTail}` : ""}——核对 caseRunner 命令与 --cases/--out 参数契约后重跑`);
  }
  for (const p of [inPath, outPath]) {
    try { fs.rmSync(p, { force: true }); } catch { /* 临时文件删不掉不影响门禁结论 */ }
  }
  const concurrency = runnerConcurrencyRecord(runnerOut);
  cliOut(`  · 运行器：exit ${r.status === null ? "无" : r.status}，墙钟 ${r.wallMs}ms，CPU ${typeof r.cpuMs === "number" ? `${r.cpuMs}ms` : "unknown"}${r.timedOut ? "（超时终止）" : ""}；并发记录 ${JSON.stringify(concurrency)}`);
  return { rows, results, invalid, problems, runner: { label, ms: r.wallMs, cpuMs: r.cpuMs, exit: r.status, timedOut: r.timedOut, concurrency } };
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
  const cwd = CALL().cwd;
  const problems = [];
  const notes = [];
  assertNoOtherActiveRun();
  if (!(cfg.subagentRoles !== null && typeof cfg.subagentRoles === "object" && isFilled(cfg.subagentRoles?.deepReview))) {
    problems.push('subagentRoles.deepReview 未配置——质量敏感环节（设计/核实/攻击/复审）按深评角色派发，交付配置必配（未配置 root 即红）');
  }
  // D1 节点攻击记录（规则 11：记录缺失或不完整时对应门禁拒绝；core 档位的 trunk 兜底重核）
  const gaD1 = goalAttackNodeProblem("d1");
  problems.push(...gaD1.problems);
  if (gaD1.state === "degraded") notes.push("节点目标攻击降级未执行（d1，run/goal-attack-degraded.json 登记）——已声明的未执行，不与「已执行」同形");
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

  // 基线建立（数据在内存中建立；落盘在 pass 判定后，见下方 F3 块——红 root 不刷新基线）
  const frozen = frozenFiles(cfg.specDir, spec.lockedGlobs, cwd);
  const testFiles = testFilesBaseline(spec.testGlobs, cwd).filter((e) => !filterIgnored([e.path]).length);
  const baseline = buildCommentBaseline({ files: filterIgnored(commentScanFiles(spec.taskRoots, cfg.specDir, cwd)), cwd });
  problems.push(...baseline.problems);
  for (const lim of baseline.limitations) notes.push(`注释基线限制：${typeof lim === "string" ? lim : JSON.stringify(lim)}——非 js/ts 扩展名不解析，出声不拦截`);

  // intent 在场与指纹
  const intent = loadIntentSnapshot(intentPath());
  if (!intent.exists) {
    problems.push(`run/intent.json 不在场——宿主经会话读取工具导出用户消息（上游 JSON → lib/intent.mjs importIntentExport → reexportIntentSnapshot 落盘 ${intentPath()}），目标攻击与范围溯源按它回对原话`);
  } else {
    problems.push(...intent.problems);
    if (intent.snapshot) notes.push(`intent 快照：会话 ${intent.snapshot.session.id}，消息 ${intent.snapshot.messages.length} 条，指纹 ${fingerprintIntent(intent.snapshot).slice(0, 12)}…`);
  }
  const intentFingerprint = intent.snapshot ? fingerprintIntent(intent.snapshot) : null;

  // 放行口径预检：上限关缺两上限、硬超时关缺超时值 = 无放行依据（红出声，不静默放行）
  for (const c of spec.cases) {
    const hasLimit = typeof c?.["上限wall"] === "number" || typeof c?.["上限cpu"] === "number" || c?.["上限cpu"] === "unknown";
    if (!hasLimit) problems.push(`case ${c?.id ?? "(id 缺失)"} 无放行依据：上限wall 与 上限cpu 都未登记——上限关两分支均不可用，finish 必红`);
    if (resolveCaseTimeout(c, cfg) === DEFAULT_CASE_TIMEOUT_MS && !isPosInt(c?.["超时"]) && !isPosInt(cfg.caseTimeoutMs)) {
      problems.push(`case ${c?.id ?? "(id 缺失)"} 无硬超时依据：超时 未登记且交付配置未配 caseTimeoutMs——硬超时关不可判`);
    }
    for (const v of parseExpectations(c?.["预期"])) {
      if (v.kind === "invalid") problems.push(`case ${c?.id ?? "(id 缺失)"} 的 预期 判据非法：「${v.value}」——须为 exit:N / contains:子串 / not-contains:子串`);
    }
  }

  // G13 总耗时预估（设计期报红：超上限与不可判定都红）
  const estimate = estimateSuite(spec, { concurrency: caseConcurrencyValue(cfg), suiteWallLimitMs: cfg.suiteWallLimitMs });
  if (estimate.verdict === "undetermined") problems.push(`总耗时预估不可判定：${estimate.problems.join("；")}——undetermined 同红出声`);
  if (estimate.verdict === "over") problems.push(`总耗时预估超上限（G13）：${estimate.summary}`);
  notes.push(...estimate.notes);

  // G6 设计期慢测试攻击（C4）：伴生清单 run/reviews/slow-attack.json 是机器对账唯一依据（叙述 md 供人
  // 读，门禁核每 case 判定行与清单同值）。root 的豁免记录从清单合格条目构造（通过时再从清单回写
  // run/exemptions.json 快照——机器消费的文件不经人手）；无豁免证据链接时不读清单（不因可选产物红）
  const slowManifest = hasExemptionLink(spec.cases) ? slowAttackFileProblems() : { problems: [], entries: [], raw: [] };
  const designRecords = slowManifest.entries.map((e) => ({ id: e.caseId, fingerprint: e.fingerprint }));
  const designAttack = reviewExemptionsWired(spec.cases, designRecords, { rows: [], slowTestThresholdMs: cfg.slowTestThresholdMs, manifest: slowManifest });
  problems.push(...designAttack.problems);
  for (const q of designAttack.queue) {
    problems.push(`设计期攻击未做/豁免失效：case ${q.id}（${q.kind}；${q.reasons.join("、")}）——${q.detail}`);
  }
  notes.push(...designAttack.notices);

  // E9 事实核查登记（可选；缺失出声、在场核形态、损坏红）——与 finish 共用同一个核对函数
  const evidence = evidenceRecordsProblems();
  problems.push(...evidence.problems);
  notes.push(...evidence.notes);

  // 生成视图的数据准备（落盘在 pass 判定后，见下方 F3 块；C9：覆盖写，手工编辑被下次生成覆盖）
  let optionalExports = {};
  try {
    optionalExports = await import(pathToFileURL(path.join(cwd, cfg.specDir, "layers.mjs")).href);
  } catch { /* loadSpec 已核加载，这里只取可选导出 */ }
  // G3：目标清单与显式不做是 layers.mjs 的可选导出，schema 不强制——至少在 root 出声，范围呈报前提醒宿主补上
  const goalsDeclared = Array.isArray(optionalExports.goals) && optionalExports.goals.length > 0;
  const exclusionsDeclared = Array.isArray(optionalExports.exclusions) && optionalExports.exclusions.length > 0;
  if (!goalsDeclared || !exclusionsDeclared) {
    const missing = [!goalsDeclared ? "goals" : null, !exclusionsDeclared ? "exclusions" : null].filter(Boolean).join("/");
    notes.push(`${missing} 未声明——范围确认视图按未声明渲染；范围呈报须能回答「排除了什么」（在 layers.mjs 增加导出 const goals / const exclusions 后重跑 root）`);
  }

  // 范围核对（root 重跑沿用首次 baseCommit，不前移）；符号链接改动出声即红（G3-04 5a）
  const changed = changedPaths(baseCommit);
  problems.push(...scopeProblems({ changed, taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));
  problems.push(...writesUnclaimedProblems(changed, spec, cwd).problems);
  problems.push(...symlinkChangedProblems(changed, cwd));

  // 锁定 glob 的忽略漂移核对（F12）：--exclude-standard 枚举漏掉被 .gitignore 排除的未跟踪锁定文件——
  // 冻结承诺对它们静默失效；两次枚举差集非空即红点名
  for (const pattern of spec.lockedGlobs) {
    const withIgnore = enumerateGlob(pattern, { cwd });
    const withoutIgnore = enumerateGlobRaw(pattern, { cwd });
    if (withIgnore.error || withoutIgnore.error) continue;
    const missed = withoutIgnore.files.filter((f) => !withIgnore.files.includes(f));
    if (missed.length > 0) {
      problems.push(`锁定 glob「${pattern}」命中 ${missed.length} 个被 .gitignore 排除的文件（${missed.slice(0, 3).join("、")}${missed.length > 3 ? "…" : ""}）——它们不会进哈希冻结清单，锁定承诺对它们静默失效（F12）：移出 ignore、收窄 glob 或改锁定清单`);
    }
  }

  const pass = problems.length === 0;
  // F3：基线与视图只在通过时落盘——红 root 不刷新基线（新增注释不被红 root 重跑吸收进基线，
  // 否则 core finish 采信红 root 基线时构成注释门禁洗白链），视图同理保持上次绿 root 的版本
  let views = [];
  if (pass) {
    // 豁免快照（C4 三处指纹之一）：root 通过时从清单回写，只收 verdict=支持的条目、顺序随清单——
    // 快照只由门禁写，宿主零转写；写盘失败按 writeRun 同一降级口径红出声（safeWriteFs）
    if (hasExemptionLink(spec.cases)) {
      const supported = slowManifest.entries.filter((e) => e.verdict === "支持").map((e) => ({ id: e.caseId, fingerprint: e.fingerprint }));
      const exemptionsFile = path.join(CALL().runDir, "run", "exemptions.json");
      safeWriteFs("run/exemptions.json 回写", () => {
        fs.mkdirSync(path.dirname(exemptionsFile), { recursive: true });
        atomicWriteFile(exemptionsFile, JSON.stringify(supported, null, 2));
      });
      notes.push(`慢测试设计期攻击：有效豁免 ${designAttack.validExemptions.length} 条（${designAttack.validExemptions.map((v) => `${v.id}=${v.fingerprint.slice(0, 8)}…`).join("、") || "无"}）；已回写 run/exemptions.json（${supported.length} 条）`);
    }
    // 先登记再建基线：登记写不进（存储根不可写）时 root 整体红，不留「基线已刷、登记缺失」的半截状态
    const registryFile = writeActiveRegistry();
    notes.push(`活跃交付登记已写：${registryFile}（同一 worktree 同时只允许一个活跃交付；finish 收尾后自动清理）`);
    writeCommentBaselineEnvelope(baseline);
    views = safeWriteFs("run/views/ 生成", () => writeViews({
      dir: path.join(CALL().runDir, "run", "views"),
      spec: { ...spec, specDir: cfg.specDir },
      goals: optionalExports.goals,
      exclusions: optionalExports.exclusions,
    }));
    notes.push(`生成视图已刷新：${views.map((v) => `run/views/${path.basename(v.path)}${v.replaced && v.changed ? "（覆盖手工编辑）" : ""}`).join("、")}`);
  }
  finishPhaseReport({ phase: "root", pass, problems, notes });
  writeRun("root", {
    pass,
    checks: problems,
    specVersion: cfg.specVersion,
    skillVersion: SKILL_VERSION,
    baseCommit,
    frozenFiles: frozen,
    testFiles,
    intentFingerprint,
    metrics,
    estimateVerdict: estimate.verdict,
    estimateSummary: estimate.summary,
    commentBaselineFile: "run/comment-baseline.json",
    // 非 js/ts 扩展名的限制登记进 root 记录（D2 §2.4）：结束报告原样带出，不红不绿但必须出声
    limitations: baseline.limitations,
    views: views.map((v) => `run/views/${path.basename(v.path)}`),
  });
  writeTiming("root", [], {});
  appendHistory({ phase: "root", pass, totalMs: Date.now() - t0, rows: [] });
  if (!pass) throw new CliExit(1);
}

/** trunk：root 前置（core/full 均需）→ 基线复检 → trunk case + 测试套件 + 类型检查 + 范围核对 */
async function cmdTrunk() {
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL().cwd;
  const root = loadRun("root");
  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  await runDiagnosticPhase({ phase: "trunk", cfg, cwd, sourceRecord: root, spec, stageFilter: "trunk" });
}

/** branch --name <枝名>：trunk 前置 → 该枝 case + relatedTestCommand（none 豁免）+ 基线复检 */
async function cmdBranch(name) {
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL().cwd;
  if (!isFilled(name)) {
    fail("branch 需要 --name 枝名", "node cli/gate.mjs --run <交付名> branch --name <枝名>——枝名与 tests.mjs 的 关联层 值一致");
  }
  if (/[/\\\0]/.test(name)) {
    fail(`枝名非法：「${name}」`, "枝名不能含路径分隔符（它用于记录文件名 branch-<枝名>.json 与关联层匹配）");
  }
  if (name.length > 96) {
    fail(`枝名过长（${name.length} 字符 > 96）`, "枝名用于记录文件名 branch-<枝名>.json，过长会撞文件系统路径长度上限——缩短枝名重跑（G3-10）");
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

  // core 档位的 D1 攻击记录由 trunk 兜底重核（goal-attack.md 契约；full 由 root 核过，不重复）
  if (cfg.flowTier === "core") {
    const gaCore = goalAttackNodeProblem("d1");
    problems.push(...gaCore.problems);
  }

  const rootRecord = readRunTolerant("root");
  if (rootRecord === null) {
    problems.push("run/root.json 不在场或已损坏——基线核对（骨架冻结/intent/注释/修订登记）无法进行，重跑 root");
  } else {
    const { problems: baseProblems, notes: baseNotes, limitations } = verifyBaselines(rootRecord, spec, cfg, cwd);
    problems.push(...baseProblems);
    notes.push(...baseNotes);
    if (limitations.length > 0) {
      notes.push(`注释基线限制 ${limitations.length} 项（非 js/ts 扩展名不解析）：${limitations.slice(0, 3).map((l) => (typeof l === "string" ? l : l?.path ?? JSON.stringify(l))).join("、")}${limitations.length > 3 ? "…" : ""}——逐项明细见 run/root.json 的 limitations[]（设计期清单）与本次比对`);
    }
  }

  // 层末静态集成：notImplemented 出声（诊断期合法，finish 拦）+ 节点关联单测在场
  const markers = scanNotImplemented(spec.layers);
  if (markers.length > 0) notes.push(`notImplemented 节点 ${markers.length} 个（${markers.join("、")}）——诊断期出声不拦；finish 不计通过（C3）`);
  problems.push(...nodeTestsProblems(spec, cwd));

  let allRows = [];
  let caseProblems = [];
  const runnerCalls = [];
  if (branchCases !== undefined) {
    const r = await runCases({ cases: branchCases, cfg, cwd, label: `branch:${branchName}` });
    allRows = r.rows;
    caseProblems = [...r.invalid, ...r.problems, ...caseFailureProblems(r.results)];
    if (r.runner !== null) runnerCalls.push(r.runner);
  } else {
    const trunkCases = spec.cases.filter((c) => stageKeyOf(c) === stageFilter);
    if (trunkCases.length === 0) notes.push("无 trunk 关联 case——主干可执行性由 finish 校验（至少一条 trunk 行）");
    const r = await runCases({ cases: trunkCases, cfg, cwd, label: "trunk" });
    allRows = r.rows;
    caseProblems = [...r.invalid, ...r.problems, ...caseFailureProblems(r.results)];
    if (r.runner !== null) runnerCalls.push(r.runner);
  }
  problems.push(...caseProblems);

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
      const quoted = changed.map((p) => shellQuotePath(p)).join(" ");
      const cmd = cfg.relatedTestCommand.replace("{changed}", quoted).replace("{baseCommit}", sourceRecord.headCommit ?? sourceRecord.baseCommit);
      const r = await runShellCommand(cmd, { timeoutMs: testTimeoutValue(cfg), cwd });
      notes.push(`关联单测（${changed.length} 个改动文件）：exit ${r.status === null ? "无" : r.status}，墙钟 ${r.wallMs}ms`);
      if (r.status !== 0) problems.push(`关联单测红（exit ${r.status === null ? "无" : r.status}）——输出尾：${tail(r.output, 400).replace(/\n/g, "\n      ")}`);
    }
  }

  // 范围核对（诊断阶段沿用 root 基线 baseCommit）；符号链接改动出声即红（G3-04 5a）
  const diagChanged = changedPaths(sourceRecord.baseCommit);
  problems.push(...scopeProblems({ changed: diagChanged, taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));
  problems.push(...writesUnclaimedProblems(diagChanged, spec, cwd).problems);
  problems.push(...symlinkChangedProblems(diagChanged, cwd));

  const pass = problems.length === 0;
  finishPhaseReport({ phase, pass, problems, notes });
  // D1 §1.5 第 1 件：core 档位 trunk 红时固定打印升级评估——升级与否是宿主的语义判断（根因是实现困难
  // 还是核错契约），机器不猜，只保证每次红都把这根岔路指出来；full 已是最高档，无升级可评
  if (!pass && phase === "trunk" && cfg.flowTier === "core") {
    cliErr('  升级评估：根因是实现困难 → tree-plant.json 的 flowTier 改成 "full" 并重跑 root（只升不降）；根因是核错契约 → 补核后重跑 trunk（维持 core）');
  }
  writeRun(phase, {
    pass, checks: problems, branch: branchName ?? null, baseCommit: sourceRecord.baseCommit, caseResults: resultsBrief({ rows: allRows }), headCommit: gitHead(),
    // caseRunner 模式：并发记录按阶段标签透传运行器回报（缺省 { mode: "runner", cap: 1 }）
    ...(runnerCalls.length > 0 ? { concurrency: Object.fromEntries(runnerCalls.map((c) => [c.label, c.concurrency])) } : {}),
  });
  writeTiming(phase, allRows, runnerCalls.length > 0 ? { runner: runnerCalls.map(runnerTimingEntry) } : {});
  appendHistory({ phase, pass, totalMs: Date.now() - t0, rows: allRows });
  if (!pass) throw new CliExit(1);
}

/** timing extra 的 runner 条目：运行器自身墙钟/CPU（runWithTimes 口径）与退出码 */
const runnerTimingEntry = ({ label, ms, cpuMs, exit, timedOut }) => ({ label, ms, cpuMs, exit, timedOut });

const resultsBrief = ({ rows }) => rows.map((r) => ({ id: r.id, ms: r.ms, cpuMs: r.cpuMs }));

/** prune：仅 full；前置 = 全部枝提交（任务根内工作区干净）；核对攻击记录在场 + 指纹，
 *  攻击编排（派 subagent 攻击骨架与测试注册）归宿主，壳不派发。 */
async function cmdPrune() {
  const t0 = Date.now();
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL().cwd;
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
  const findingsFile = path.join(CALL().runDir, "run", "prune-findings.json");
  const findingsRead = readJsonFile(findingsFile);
  if (!findingsRead.ok && findingsRead.absent) {
    problems.push(`run/prune-findings.json 不在场——修剪轮发现由宿主汇总攻击记录后写入该文件（零发现写 []），门禁核对在场与形态`);
  } else if (!findingsRead.ok) {
    problems.push(`run/prune-findings.json 不可读或损坏（${findingsRead.message}）——修复该文件后重跑 prune（不在场与损坏的恢复动作不同，G3-07）`);
  } else {
    const findingsRaw = findingsRead.value;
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
  const reviewFiles = listReviewFiles();
  let attackFilesForHash = [];
  if (reviewFiles.length === 0) {
    problems.push(`攻击记录不在场：${reviewsDir()} 为空或不存在——九份清单攻击骨架与测试注册后记录落 run/reviews/；编排归宿主，壳只核对记录`);
  } else {
    notes.push(`攻击记录 ${reviewFiles.length} 份：${reviewFiles.map((r) => r.path).join("、")}`);
  }

  // 慢测试豁免登记核对（指纹不符 = 旧豁免失效；终裁在 finish，prune 出声）：伴生清单文件级问题 prune 只出声
  const records = loadExemptionRecords(problems);
  const attack = reviewExemptionsWired(spec.cases, records, { rows: [], slowTestThresholdMs: cfg.slowTestThresholdMs });
  problems.push(...attack.problems.filter((p) => !attack.manifestProblems.includes(p)));
  notes.push(...attack.manifestProblems);
  for (const q of attack.queue) notes.push(`攻击队列（出声，finish 终裁）：${q.id}（${q.kind}）——${q.detail}`);
  notes.push(...attack.notices);
  notes.push(`当前豁免指纹：${spec.cases.filter((c) => isFilled(c?.["豁免证据链接"])).map((c) => `${c.id}=${fingerprintExemption(c).slice(0, 12)}…`).join("、") || "（无豁免登记）"}`);

  // 攻击者落盘对表（A16/6.x pruneAttackEntryProblems 同语义）：run/prune-attacks/*.json 里带 id 的条目
  // 是攻击者原始回报（结构化伴生清单，宿主不再手转）——findings 的同 id 条目 severity 必须一致、
  // 攻击者报出的发现不得从 findings 消失（删发现 = 绕过处置出口）；findings 多出的条目不拦（复审/升格来源）
  {
    const attackEntries = listAttackFiles();
    const attackFiles = attackEntries.map((e) => path.basename(e.path));
    const findingsNow = [];
    {
      const fr = readJsonFile(findingsFile);
      if (fr.ok) {
        const arr = Array.isArray(fr.value) ? fr.value : fr.value !== null && typeof fr.value === "object" && Array.isArray(fr.value.findings) ? fr.value.findings : [];
        for (const x of arr) if (x !== null && typeof x === "object" && isFilled(x.id)) findingsNow.push(x);
      }
    }
    const byId = new Map(findingsNow.map((x) => [x.id, x]));
    for (const af of attackFiles) {
      const abs = path.join(CALL().runDir, "run", "prune-attacks", af);
      const ar = readJsonFile(abs);
      if (!ar.ok) { problems.push(`run/prune-attacks/${af} 不可读或损坏（${ar.absent ? "不在场" : ar.message}）——攻击者落盘清单是对账基准，修复后重跑 prune`); continue; }
      const arr = Array.isArray(ar.value) ? ar.value : null;
      if (arr === null) { problems.push(`run/prune-attacks/${af} 顶层须为数组（findings[{id,severity,category,finding}]）`); continue; }
      for (const [i, e] of arr.entries()) {
        if (e === null || typeof e !== "object" || !isFilled(e.id)) continue;
        const f2 = byId.get(e.id);
        if (!f2) {
          problems.push(`发现 ${e.id}（run/prune-attacks/${af}[${i}]）没有进 prune-findings.json——攻击者报出的发现不得删除（删发现 = 绕过处置出口）；补进 findings 并给 fixed/refuted/registered 处置`);
          continue;
        }
        if (Number.isInteger(e.severity) && f2.severity !== e.severity) {
          problems.push(`发现 ${e.id} 的 severity 与攻击者落盘不一致（run/prune-attacks/${af} 记 ${e.severity}，findings 记 ${f2.severity}）——severity 是攻击者判读，宿主汇总不得改写；有异议改 refuted 附证据或登记裁决说明`);
        }
      }
    }
    if (attackFiles.length > 0) notes.push(`攻击者结构化清单 ${attackFiles.length} 份已对表（run/prune-attacks/*.json ↔ prune-findings.json ${findingsNow.length} 条）`);
    attackFilesForHash = attackEntries;
  }

  const pass = problems.length === 0;
  const pruneInputHash = computePruneInputHash({ runDir: CALL().runDir, frozenNow: frozenDriftlessSnapshot(root.frozenFiles, cwd), findingsFile, reviewFiles, attackFiles: attackFilesForHash });
  finishPhaseReport({ phase: "prune", pass, problems, notes });
  writeRun("prune", { pass, checks: problems, baseCommit: root.baseCommit, frozenFiles: root.frozenFiles, findingsFile: findingsRead.ok || !findingsRead.absent ? "run/prune-findings.json" : null, reviewFiles, attackFiles: attackFilesForHash, pruneInputHash });
  writeTiming("prune", [], {});
  appendHistory({ phase: "prune", pass, totalMs: Date.now() - t0, rows: [] });
  if (!pass) throw new CliExit(1);
}

/** reviews/ 目录枚举（prune 与 finish 共用，G2-06）：同一排序口径——路径码元序（与 prune 侧完全一致），
 *  两侧指纹逐字节可比；localeCompare 按 ICU 环境变化，两侧各排各的会算出不同指纹（prune→finish 死循环）。 */
function sortReviews(files) {
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function listReviewFiles() {
  let files;
  try {
    files = fs.readdirSync(reviewsDir(), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => ({ path: `run/reviews/${e.name}`, sha256: sha256FileStatus(path.join(reviewsDir(), e.name)).sha256 ?? "不可读" }));
  } catch {
    return []; // 目录不在场：按空集参与指纹
  }
  return sortReviews(files);
}

/** 慢测试攻击伴生清单文件级核对（设计 1.5 F1/F2）：读清单一次，不在场 / 不可读 / 非法 JSON / 顶层非数组
 *  各一条 problem（四种现象分口，带恢复动作），条目 schema 逐条点名下标与字段。
 *  返回 { problems, entries, raw }：entries = schema 合格的条目（root 据此构造豁免记录）；raw = 顶层数组
 *  （case 级按 caseId 筛条目用；文件级损坏时为空）。 */
function slowAttackFileProblems() {
  const file = slowAttackJsonPath();
  const fail = (msg) => ({ problems: [`伴生清单 ${SLOW_ATTACK_FILE} ${msg}`], entries: [], raw: [] });
  const r = readRegularFileText(file);
  if (r.error) {
    if (r.error.code === "ENOENT") {
      return fail("不在场——攻击者须随叙述 md 产出结构化清单 [{caseId, verdict, fingerprint, reason}]，md 不是对账依据");
    }
    return fail(`不可读（${r.error.code ?? "EUNKNOWN"}）——恢复可读或修正后重跑`);
  }
  let body;
  try {
    body = JSON.parse(r.text);
  } catch (e) {
    return fail(`不是合法 JSON（${e.message}）——修正后重跑`);
  }
  if (!Array.isArray(body)) return fail("顶层须为数组——恢复为 [{caseId, verdict, fingerprint, reason}] 后重跑");
  const problems = [];
  const entries = [];
  for (const [i, e] of body.entries()) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) {
      problems.push(`伴生清单 slow-attack.json 条目[${i}] 不是对象（须 {caseId, verdict, fingerprint, reason}）`);
      continue;
    }
    const fieldProblems = slowAttackEntryFieldProblems(e);
    if (fieldProblems.length > 0) {
      for (const fp2 of fieldProblems) problems.push(`伴生清单 slow-attack.json 条目[${i}] 的 ${fp2}`);
      continue;
    }
    entries.push(e);
  }
  return { problems, entries, raw: body };
}

const SLOW_ATTACK_VERDICTS = ["支持", "反对", "待核实"];
const PLACEHOLDER_VALUES = ["-", "—", "无", "TODO"];

/** 清单条目的字段级问题（文件级与 case 级共用一套规则）：caseId 非空、verdict 三值、fingerprint 64 位
 *  十六进制（攻击者对读到的登记行调用 fingerprintExemption 现算）、reason 非空非占位。 */
function slowAttackEntryFieldProblems(e) {
  const out = [];
  if (typeof e.caseId !== "string" || e.caseId.trim() === "") out.push("caseId 须为非空字符串（= tests.mjs 的 cases[].id）");
  if (!SLOW_ATTACK_VERDICTS.includes(e.verdict)) {
    out.push(`verdict「${JSON.stringify(e.verdict ?? null)}」非法：三选一 支持 / 反对 / 待核实`);
  }
  if (typeof e.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(e.fingerprint)) {
    out.push("fingerprint 须为 64 位十六进制（用 fingerprintExemption 对登记行现算，不要手抄）");
  }
  const reason = typeof e.reason === "string" ? e.reason.trim() : "";
  if (reason === "" || PLACEHOLDER_VALUES.includes(reason)) {
    out.push("reason 缺（非占位：支持 = 为何慢且可接受；反对 = 应优化方向；待核实 = 缺什么才能定论）");
  }
  return out;
}

/** 豁免登记读 + 记录解析（prune/finish 共用；G3-07：不在场与不可读/损坏分口出声） */
function loadExemptionRecords(problems) {
  const r = readJsonFile(path.join(CALL().runDir, "run", "exemptions.json"));
  if (!r.ok) {
    if (r.absent) return [];
    problems.push(`run/exemptions.json 不可读或损坏（${r.message}）——按空集处理（豁免全体失效入攻击队列，更严方向不假绿）；修复该文件后重跑`);
    return [];
  }
  const v = r.value;
  if (Array.isArray(v)) return v;
  if (v !== null && typeof v === "object" && Array.isArray(v.records)) return v.records;
  problems.push(`run/exemptions.json 形态不符：须为数组或 { "records": [...] }——按空集处理（更严方向）；修复该文件后重跑`);
  return [];
}

/** F8 豁免证据核验接线（case 级，判定序列见设计 1.5）：链接指向的叙述 md 须在 run/reviews/ 内在场（常规
 *  文件），伴生清单 run/reviews/slow-attack.json 的该 case 条目须判定支持、字段合法、指纹与当前登记一致，
 *  md 判定行与清单同值（以清单为权威）。三处指纹职责：当前登记（基准）= 清单条目「攻击时审的那份」
 *  = run/exemptions.json「root 冻结的那份」——根之后登记被改或攻击后登记变过都在这里拦下。
 *  返回 { ok: true } | { ok: false, kind, detail }，kind 只取「证据链接无效」或「指纹不符」。 */
function evidenceExistsWired(link, caseId, currentFingerprint, manifest = null) {
  const red = (kind, detail) => ({ ok: false, kind, detail });
  if (typeof link !== "string" || link.trim() === "") {
    return red("证据链接无效", "豁免证据链接为空（上游「未豁免」已拦）");
  }
  const abs = path.resolve(CALL().runDir, link);
  const reviewsAbs = path.resolve(reviewsDir());
  if (abs === reviewsAbs || !abs.startsWith(reviewsAbs + path.sep)) {
    return red("证据链接无效", `豁免证据链接指向 run/reviews/ 之外（${link}）——链接须指向 run/reviews/ 内的叙述 md`);
  }
  const chk = regularFileCheck(abs);
  if (!chk.ok) {
    return red("证据链接无效", `豁免证据链接目标不在场或非常规文件（${link}，${chk.code ?? "EARGS"}）——链接须指向 run/reviews/ 内在场常规文件`);
  }
  const manifestNow = manifest ?? slowAttackFileProblems();
  if (manifestNow.problems.length > 0) return red("证据链接无效", "伴生清单文件级问题，见同列红项");
  const matches = manifestNow.raw.filter((e) => e !== null && typeof e === "object" && !Array.isArray(e) && e.caseId === caseId);
  if (matches.length === 0) {
    return red("证据链接无效", `case ${caseId} 缺清单条目——伴生清单无 case ${caseId} 的条目：攻击须覆盖队列全部 case（逐条实跑后写判定）`);
  }
  const entry = matches[matches.length - 1];
  const fieldProblems = slowAttackEntryFieldProblems(entry);
  if (fieldProblems.length > 0) {
    return red("证据链接无效", `伴生清单 slow-attack.json 的 case ${caseId} 条目字段非法（${fieldProblems.join("；")}）——修正清单条目后重跑`);
  }
  if (entry.verdict !== "支持") {
    return red("证据链接无效", `攻击者判定「${entry.verdict}」：${entry.reason.trim()}：不构成豁免——优化该 case，或重攻后在清单改判`);
  }
  if (entry.fingerprint !== currentFingerprint) {
    return red("指纹不符", "攻击记录指纹与当前登记不符：攻击者审的是另一份登记（上限值或依据已变更），重新攻击改写清单条目，再重跑 root 回写 run/exemptions.json");
  }
  let mdText;
  try {
    mdText = fs.readFileSync(abs, "utf8");
  } catch (err) {
    return red("证据链接无效", `豁免证据链接目标不可读（${link}，${err?.code ?? err?.message ?? err}）——恢复可读后重跑`);
  }
  const escaped = caseId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mdVerdict = (new RegExp(`^\\s*[-*]?\\s*${escaped}\\s+判定[:：]\\s*(支持|反对|待核实)`, "m").exec(mdText) ?? [])[1];
  if (!mdVerdict) {
    return red("证据链接无效", `叙述 md 缺 case ${caseId} 判定行：每 case 一行「${caseId} 判定：支持 | 反对 | 待核实」，与清单同值`);
  }
  if (mdVerdict !== entry.verdict) {
    return red("证据链接无效", `md 判定「${mdVerdict}」与清单「${entry.verdict}」不一致：以清单为权威，修正 md 或清单`);
  }
  return { ok: true };
}

/** 豁免核对接线（root / prune / finish 共用）：伴生清单文件级核对一次 + case 级豁免核验；文件级问题
 *  并入返回值的 problems（root / finish 原样推入红项，prune 只出声）——恢复动作只出现一次，不逐 case 重复。
 *  records：root 从清单合格条目构造，prune / finish 读 root 冻结的快照 run/exemptions.json。
 *  无任何 case 登记 豁免证据链接 时不读清单（无豁免就无攻击对象，不因可选产物缺失红）。 */
function reviewExemptionsWired(cases, records, { rows, slowTestThresholdMs, manifest } = {}) {
  const file = manifest ?? (hasExemptionLink(cases) ? slowAttackFileProblems() : { problems: [], entries: [], raw: [] });
  const base = reviewExemptions(cases, records, {
    rows,
    slowTestThresholdMs,
    evidenceExists: (link, caseId, fp) => evidenceExistsWired(link, caseId, fp, file),
  });
  return { ...base, problems: [...file.problems, ...base.problems], manifestProblems: file.problems, manifestEntries: file.entries };
}

const hasExemptionLink = (cases) =>
  (Array.isArray(cases) ? cases : []).some((c) => typeof c?.["豁免证据链接"] === "string" && c["豁免证据链接"].trim() !== "");

const ENV_ITEMS = ["真机验证入口", "登记清单"];
const ASSUMPTION_CATEGORIES = ["推断", "虚构"];

/** E9 事实核查记录核对（root 与 finish 共用，设计 2.3–2.5）：读 run/evidence/ 三份可选登记——
 *  unverified-risks.json（原样带出，契约不变）、env-inventory.json（两行：真机验证入口 / 登记清单）、
 *  assumptions.json（论据两类：推断 / 虚构；不设事实行——事实的唯一表达是骨架 why 注释）。
 *  强度分档：缺失出声不拦（可选登记与 unverified-risks 同口径）；在场核形态逐条点名；读故障红
 *  （登记不能因读故障被静默清零，G3-07）。返回 { problems, notes, unverifiedRisks, envInventory, assumptions }：
 *  envInventory = 行数组 | null；assumptions = { 推断, 虚构, rows }（缺失/损坏时全零）。 */
function evidenceRecordsProblems() {
  const problems = [];
  const notes = [];
  const dir = path.join(CALL().runDir, "run", "evidence");

  // ---- unverified-risks.json（现状契约：数组或 { unverifiedRisks: [...] }，原样带出） ----
  let unverifiedRisks = [];
  const risksRead = readJsonFile(path.join(dir, "unverified-risks.json"));
  if (!risksRead.ok && risksRead.absent) {
    notes.push("未核实风险清单不在场（run/evidence/unverified-risks.json）——按无登记出声；有未核实风险时先登记再 finish");
  } else if (!risksRead.ok) {
    problems.push(`run/evidence/unverified-risks.json 不可读或损坏（${risksRead.message}）——修复后重跑本命令（E9 登记不能因读故障被静默清零，G3-07）`);
  } else if (Array.isArray(risksRead.value)) unverifiedRisks = risksRead.value;
  else if (risksRead.value !== null && typeof risksRead.value === "object" && Array.isArray(risksRead.value.unverifiedRisks)) unverifiedRisks = risksRead.value.unverifiedRisks;
  else problems.push("unverified-risks.json 形态不符：须为数组或 { \"unverifiedRisks\": [...] }（E9 原样带出）");

  // ---- env-inventory.json（两行：真机验证入口 / 登记清单；测试与类型检查入口的权威是交付配置，不设行） ----
  let envInventory = null;
  const envRead = readJsonFile(path.join(dir, "env-inventory.json"));
  if (!envRead.ok && envRead.absent) {
    notes.push("环境盘点不在场（run/evidence/env-inventory.json）——扎根第 1 步盘两行：真机验证入口、登记清单；case 命令优先调用项目既有入口");
  } else if (!envRead.ok) {
    problems.push(`run/evidence/env-inventory.json 不可读或损坏（${envRead.message}）——修复后重跑本命令（E9 登记不能因读故障被静默清零，G3-07）`);
  } else if (!Array.isArray(envRead.value)) {
    problems.push("run/evidence/env-inventory.json 顶层须为数组（两行 {项, 内容, 依据}：真机验证入口、登记清单）——修正后重跑");
  } else {
    const rows = envRead.value;
    envInventory = rows;
    const seen = new Map();
    for (const [i, row] of rows.entries()) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        problems.push(`run/evidence/env-inventory.json 条目[${i}] 不是对象（须 {项, 内容, 依据}）——修正后重跑`);
        continue;
      }
      const item = typeof row["项"] === "string" ? row["项"].trim() : "";
      if (!ENV_ITEMS.includes(item)) {
        problems.push(`run/evidence/env-inventory.json 条目[${i}] 的 项「${JSON.stringify(row["项"] ?? null)}」非法（二选一：${ENV_ITEMS.join(" / ")}）——修正后重跑`);
        continue;
      }
      seen.set(item, (seen.get(item) ?? 0) + 1);
      const content = typeof row["内容"] === "string" ? row["内容"].trim() : "";
      if (content === "") {
        problems.push(`run/evidence/env-inventory.json 行「${item}」缺内容（须非空字符串；确实没有写「无——理由」）——补上后重跑`);
      } else if (PLACEHOLDER_VALUES.includes(content)) {
        problems.push(`run/evidence/env-inventory.json 行「${item}」的内容「${content}」是占位词——写实际入口，确实没有写「无——理由」`);
      } else {
        const dash = /^无\s*——(.*)$/.exec(content);
        if (dash !== null && dash[1].trim() === "") {
          problems.push(`run/evidence/env-inventory.json 行「${item}」的内容写「无——」后缺理由——破折号后须写清为什么没有该入口`);
        }
      }
      const basis = typeof row["依据"] === "string" ? row["依据"].trim() : "";
      if (basis === "") {
        problems.push(`run/evidence/env-inventory.json 行「${item}」的 依据 缺（须非空：<任务仓相对路径>:<行号>、一条命令，或一句话来源）——补上后重跑`);
      }
    }
    for (const item of ENV_ITEMS) {
      const n = seen.get(item) ?? 0;
      if (n === 0) problems.push(`run/evidence/env-inventory.json 缺「${item}」行：两行须齐（确实没有写「无——理由」）`);
      else if (n > 1) problems.push(`run/evidence/env-inventory.json 重复行「${item}」（${n} 行）：真机验证入口 / 登记清单 各恰一行——合并为一行后重跑`);
    }
  }

  // ---- assumptions.json（论据两类：推断 / 虚构；虚构行须有处置；不设事实行） ----
  let assumptions = { 推断: 0, 虚构: 0, rows: [] };
  const asmRead = readJsonFile(path.join(dir, "assumptions.json"));
  if (!asmRead.ok && asmRead.absent) {
    notes.push("论据分类清单不在场（run/evidence/assumptions.json）——设计期的推断与已查虚构按 推断 / 虚构 登记；card-07 探针 0 核对虚构处置");
  } else if (!asmRead.ok) {
    problems.push(`run/evidence/assumptions.json 不可读或损坏（${asmRead.message}）——修复后重跑本命令（E9 登记不能因读故障被静默清零，G3-07）`);
  } else if (!Array.isArray(asmRead.value)) {
    problems.push("run/evidence/assumptions.json 顶层须为数组（每条 {id, 论据, 分类, 说明?, 处置?}）——修正后重跑");
  } else {
    const rows = [];
    const seenIds = new Set();
    for (const [i, row] of asmRead.value.entries()) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        problems.push(`run/evidence/assumptions.json 条目[${i}] 不是对象（须 {id, 论据, 分类, 说明?, 处置?}）——修正后重跑`);
        continue;
      }
      const id = typeof row.id === "string" && row.id.trim() !== "" ? row.id.trim() : null;
      const label = id ?? `[${i}]`;
      if (id === null) problems.push(`run/evidence/assumptions.json 条目[${i}] 缺 id（须非空字符串，文件内唯一）——补上后重跑`);
      else if (seenIds.has(id)) problems.push(`run/evidence/assumptions.json 条目 ${id} 的 id 重复（文件内须唯一）——改编号或合并后重跑`);
      else seenIds.add(id);
      const claim = typeof row["论据"] === "string" ? row["论据"].trim() : "";
      if (claim === "") problems.push(`run/evidence/assumptions.json 条目 ${label} 的 论据 缺（须非空字符串：写本条论据是什么前提）——补上后重跑`);
      if (!ASSUMPTION_CATEGORIES.includes(row["分类"])) {
        problems.push(`run/evidence/assumptions.json 条目 ${label} 分类「${row["分类"] ?? ""}」非法（二选一 推断 / 虚构）——事实写进骨架 why 注释（接口形态 + 文件:行号），不在这里登记`);
      }
      if (row["说明"] !== undefined && typeof row["说明"] !== "string") {
        problems.push(`run/evidence/assumptions.json 条目 ${label} 的 说明 须为字符串（可缺）——修正后重跑`);
      }
      if (row["分类"] === "虚构") {
        const action = typeof row["处置"] === "string" ? row["处置"].trim() : "";
        if (action === "" || PLACEHOLDER_VALUES.includes(action)) {
          problems.push(`run/evidence/assumptions.json 条目 ${label} 分类「虚构」但缺处置：写明删除了哪条依赖它的方案分支（节点 / case / 接口调用点）`);
        }
      }
      rows.push(row);
    }
    assumptions = {
      推断: rows.filter((r) => r["分类"] === "推断").length,
      虚构: rows.filter((r) => r["分类"] === "虚构").length,
      rows,
    };
    const inferIds = rows.filter((r) => r["分类"] === "推断").map((r) => r.id);
    if (inferIds.length > 0) {
      notes.push(`推断 ${inferIds.length} 条（${inferIds.join("、")}）——核实后事实写进骨架 why 注释并删行；仍是风险的登记进 unverified-risks.json`);
    }
    const invented = rows.filter((r) => r["分类"] === "虚构");
    if (invented.length > 0) {
      notes.push(`虚构 ${invented.length} 条：${invented.map((r) => `${r.id}（处置：${typeof r["处置"] === "string" ? r["处置"].trim() : "?"}）`).join("；")}——处置是否落地由 card-07 探针 0 核对`);
    }
  }

  return { problems, notes, unverifiedRisks, envInventory, assumptions };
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

/** 攻击者落盘清单枚举（run/prune-attacks/*.json）：文件名码元序（与 reviews/ 同理不用 localeCompare），
 *  目录不在场按空集参与指纹与对表 */
function listAttackFiles() {
  const dir = path.join(CALL().runDir, "run", "prune-attacks");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((n) => ({ path: `run/prune-attacks/${n}`, sha256: sha256FileStatus(path.join(dir, n)).sha256 ?? "不可读" }));
}

/** prune 输入新鲜度指纹：技能版本 + 冻结骨架 + findings + 攻击记录 + 攻击者落盘清单 + 登记文件的逐文件哈希。
 *  finish 据它核对「prune 之后这些输入没变」，变了 = 修剪证据过期，须重跑 prune。
 *  为什么带技能版本：技能升级后新增的检查会改变判定口径，旧 prune 证据不再证明「新口径下干净」——升级
 *  后按恢复顺序重跑 prune（与 root 记录 skillVersion 的出声同一理由）。
 *  为什么带 prune-attacks：攻击者清单是 findings 的对账基准，prune 后被改写等于对账结论失去依据。 */
export function computePruneInputHash({ runDir, frozenNow, findingsFile, reviewFiles = [], attackFiles = [], skillVersion = SKILL_VERSION }) {
  const runFiles = {};
  const addIfExists = (abs, key) => {
    const h = sha256File(abs);
    if (h !== null) runFiles[key] = h;
  };
  addIfExists(findingsFile, "prune-findings.json");
  for (const r of reviewFiles) runFiles[r.path.replace(/^run\//, "")] = r.sha256;
  for (const a of attackFiles) runFiles[a.path.replace(/^run\//, "")] = a.sha256;
  addIfExists(path.join(runDir, "run", "test-revisions.json"), "test-revisions.json");
  addIfExists(path.join(runDir, "run", "comment-baseline.json"), "comment-baseline.json");
  addIfExists(path.join(runDir, "run", "exemptions.json"), "exemptions.json");
  addIfExists(path.join(runDir, "run", "re-review.md"), "re-review.md");
  addIfExists(path.join(runDir, "run", "intent.json"), "intent.json");
  return sha256(JSON.stringify({ skillVersion, repo: frozenNow, run: runFiles }));
}

function currentPruneInputHash(pruneRecord, frozenFiles, cwd) {
  const findingsFile = path.join(CALL().runDir, "run", "prune-findings.json");
  const reviewFiles = listReviewFiles();
  return computePruneInputHash({ runDir: CALL().runDir, frozenNow: frozenDriftlessSnapshot(frozenFiles, cwd), findingsFile, reviewFiles, attackFiles: listAttackFiles() });
}

// ---------- finish ----------

/** markdown 行内文本压平（F5 同构收口）：竖线切断表格列、换行伪造新行/节标题——可控文本（case id、
 *  reasons、风险、limitations）进完成证明前必须压平；口径与 lib/views.mjs 的 cell/lineText 一致 */
const mdCell = (v) => {
  if (v === undefined || v === null) return "";
  if (typeof v === "number") return String(v);
  return String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
};
const mdLine = (v) => (typeof v === "number" ? String(v) : String(v ?? "").replace(/\r?\n/g, " ").trim());

/** 完成证明 markdown（程序生成）：只含确定性内容（不含时间戳）——同一份 finish.json 重渲染逐字节一致
 *  （finish 重跑会刷新实测数字，那是新记录不是新渲染）。终态两值：pass = delivered；不通过 =
 *  blocked-needs-user（红项清单内嵌，处理后重跑 finish 刷新）。
 *  两个调用点：finish 不通过时落盘 run/delivery.md（pass=false；delivered 不落盘）；status --render 渲染到
 *  stdout（按 finish.json 的 terminal 取 pass，delivered 也走这条渲染）。 */
export function renderDeliveryMarkdown(report, { pass = true, problems = [] } = {}) {
  const lines = [];
  lines.push(pass ? "# 完成证明视图（由 run/finish.json 渲染；同一记录渲染结果确定，finish 重跑会刷新实测数字）" : "# 交付终态（由 run/finish.json 渲染；终态 blocked-needs-user，处理后重跑 finish 刷新记录）");
  lines.push("");
  lines.push(pass ? "终态：delivered" : "终态：blocked-needs-user");
  lines.push("");
  lines.push("## 判定摘要");
  lines.push("");
  lines.push(finishReportSummaryLine(report));
  lines.push("");
  lines.push("## 逐 case 结果（三关判定）");
  lines.push("");
  lines.push("| id | 判定 | 墙钟ms | CPUms | 上限wall(ms) |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const c of report.cases ?? []) {
    lines.push(`| ${mdCell(c.id)} | ${c.ok ? "通过" : "不通过"} | ${c.wallMs ?? "?"} | ${typeof c.cpuMs === "number" ? c.cpuMs : "unknown"} | ${mdCell(c["上限wall"] ?? "")} |`);
    for (const reason of c.reasons ?? []) lines.push(`  - ${mdLine(reason)}`);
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
  lines.push(`- 登记上限合计 ${em.plannedTotalMs ?? "?"}ms / 实测合计 ${em.measuredTotalMs ?? "?"}ms（差 ${typeof em.deltaMs === "number" ? (em.deltaMs >= 0 ? "+" : "") + em.deltaMs : "?"}ms）；静态预排 ${em.plannedScheduledMs ?? "?"}ms`);
  lines.push("");
  lines.push("## 未核实风险（E9）");
  lines.push("");
  const risks = Array.isArray(report.unverifiedRisks) ? report.unverifiedRisks : [];
  if (risks.length === 0) lines.push("（无登记——run/evidence/unverified-risks.json 不在场或为空）");
  else for (const r of risks) lines.push(`- ${mdLine(typeof r === "string" ? r : JSON.stringify(r))}`);
  lines.push("");
  // 事实核查记录（E9）：只读 report.evidence（finish.json 内）——`status --render` 从 finish.json 重渲染
  // 才确定，直读 run/evidence/ 文件会让同一记录渲染出不同结果；自由文本（内容/说明/处置）进视图前压平
  lines.push("## 事实核查记录（E9）");
  lines.push("");
  const ev = report.evidence !== null && typeof report.evidence === "object" ? report.evidence : {};
  const envRows = Array.isArray(ev.envInventory) ? ev.envInventory : [];
  if (envRows.length === 0) lines.push("（环境盘点无登记——run/evidence/env-inventory.json 不在场或为空）");
  else {
    for (const row of envRows) {
      if (row === null || typeof row !== "object") continue;
      lines.push(`- ${mdLine(row["项"])}：${mdLine(row["内容"])}（依据：${mdLine(row["依据"])}）`);
    }
  }
  const asm = ev.assumptions !== null && typeof ev.assumptions === "object" ? ev.assumptions : {};
  const asmRows = Array.isArray(asm.rows) ? asm.rows.filter((r) => r !== null && typeof r === "object") : [];
  const inferIds = asmRows.filter((r) => r["分类"] === "推断").map((r) => r.id).filter((id) => typeof id === "string" && id !== "");
  const inferCount = typeof asm["推断"] === "number" ? asm["推断"] : inferIds.length;
  const madeCount = typeof asm["虚构"] === "number" ? asm["虚构"] : asmRows.filter((r) => r["分类"] === "虚构").length;
  lines.push(`- 论据：推断 ${inferCount} 条${inferIds.length > 0 ? `（${mdLine(inferIds.join("、"))}）` : ""} / 虚构 ${madeCount} 条${madeCount === 0 && inferCount === 0 ? "（run/evidence/assumptions.json 不在场或为空）" : ""}`);
  for (const r of asmRows.filter((x) => x["分类"] === "虚构")) {
    lines.push(`  - ${mdLine(r.id)} 虚构：${mdLine(r["论据"])}（处置：${mdLine(r["处置"])}）`);
  }
  lines.push("");
  lines.push("## limitations");
  lines.push("");
  const lims = Array.isArray(report.limitations) ? report.limitations : [];
  if (lims.length === 0) lines.push("（无）");
  else for (const l of lims) lines.push(`- ${mdLine(typeof l === "string" ? l : JSON.stringify(l))}`);
  if (!pass) {
    lines.push("");
    lines.push("## 红项清单（本轮未通过，处理后重跑 finish）");
    lines.push("");
    const ps = Array.isArray(problems) ? problems : [];
    if (ps.length === 0) lines.push("（无红项——报告层判定未过，逐项见判定摘要）");
    else for (const p of ps) lines.push(`- ${mdLine(p)}`);
  }
  lines.push("");
  lines.push("## 累计计数");
  lines.push("");
  const cnt = report.counters ?? {};
  lines.push(`- 上限核对：${cnt.timeLimitChecks?.total ?? "?"} 次；豁免失效：${cnt.exemptionInvalidations?.total ?? "?"} 次`);
  lines.push("");
  return lines.join("\n");
}

/** finish：唯一最终命令。测试套件 + 全部 case 重跑 + 双口径上限判定 + 慢测试攻击核对 + 预估对比
 *  + finish-report 聚合落盘。完成记录 = run/finish.json（唯一权威：terminal + inputs[]）；通过（delivered）
 *  不落任何 md（残留的 run/delivery.md 顺手清除），不通过（blocked-needs-user）才落 run/delivery.md 红项文件。 */
async function cmdFinish() {
  const t0 = Date.now();
  assertNotAborted();
  const cfg = readGateConfig();
  const cwd = CALL().cwd;
  const problems = [];
  const notes = [];
  const isFull = cfg.flowTier === "full";
  // root 前置对两档一致（impl-decisions S2：core 与 full 都跑 root，无 root 的直裁形态退役）；档位只读
  // root 记录——配置里的 flowTier 在 root 后被改（升级没重跑 / 改回 core 跳过 prune）与基线错档，
  // 终裁按配置判 full/core 会与基线不一致，先于一切动作拦下（D1 §1.4）
  const root = loadRun("root");
  if (root.flow !== cfg.flowTier) {
    fail(
      `flowTier 在 root 后被修改（root 记录 ${root.flow ?? "无"}、配置 ${cfg.flowTier}）：重跑 root`,
      `把 tree-plant.json 的 flowTier 改回 "${root.flow ?? "core"}" 可继续本交付批次；确要换档位则重跑 root（只升不降：full 不得改回 core）`,
    );
  }
  const prune = isFull ? loadRun("prune") : null;

  const spec = await loadSpecOrFail(path.join(cwd, cfg.specDir));
  let limitations = [];
  {
    const { problems: baseProblems, notes: baseNotes, limitations: lims } = verifyBaselines(root, spec, cfg, cwd);
    problems.push(...baseProblems);
    notes.push(...baseNotes);
    limitations = lims;
    if (prune !== null) {
      if (currentPruneInputHash(prune, root.frozenFiles ?? [], cwd) !== prune.pruneInputHash) {
        problems.push("prune 证据已过期（pruneInputHash 与当前骨架/发现/攻击者清单/技能版本/登记文件不符）——full 终裁前修剪证据须当前有效，重跑 prune");
      }
    }
  }

  // 节点目标攻击：d1 恒核（root 后丢失/篡改兜底）；finish 节点仅 full（core 单刀，goal-attack.md）
  const gaFinishD1 = goalAttackNodeProblem("d1");
  problems.push(...gaFinishD1.problems);
  const gaFinishNode = isFull ? goalAttackNodeProblem("finish") : { problems: [], state: "not-required" };
  problems.push(...gaFinishNode.problems);
  if (gaFinishD1.state === "degraded") notes.push("节点目标攻击降级未执行（d1，run/goal-attack-degraded.json 登记）——降级状态写入 finish 记录，不与「已执行」同形");
  if (isFull && gaFinishNode.state === "degraded") notes.push("节点目标攻击降级未执行（finish，run/goal-attack-degraded.json 登记）——降级状态写入 finish 记录，不与「已执行」同形");

  // C3：含 notImplemented 节点的验收不计通过（finish 拦）
  const markers = scanNotImplemented(spec.layers);
  if (markers.length > 0) problems.push(`含未实现节点 ${markers.length} 个（${markers.join("、")}）——notImplemented 不计通过（C3）：填实现，或确认设计未完成时本交付批次不得 finish`);
  problems.push(...nodeTestsProblems(spec, cwd));

  // 范围 + 清洁度（任务根之内未提交改动拦终裁）
  const entryChanged = changedPaths(root.baseCommit);
  problems.push(...scopeProblems({ changed: entryChanged, taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));
  problems.push(...writesUnclaimedProblems(entryChanged, spec, cwd).problems);
  for (const { commit, subject, files } of mergeTouchedFiles(root.baseCommit)) {
    notes.push(`合并提交 ${commit.slice(0, 10)}（${subject}）带入 ${files.length} 个文件（只列不判）：${files.slice(0, 5).join("、")}${files.length > 5 ? "…" : ""}`);
  }
  const dirtyInScope = filterIgnored(statusAllPaths()).filter((p) => matchesAnyPath(p, [...spec.taskRoots, cfg.specDir]));
  for (const p of dirtyInScope) problems.push(`任务根内未提交改动：${p}——finish 前实现改动须入库提交（清洁度按任务根）`);

  // 全部 case 重跑：trunk 阶段先行、其余阶段按登记首现序（与预排模型同构）；旧记录不带来免跑
  const stageNames = [...new Set(spec.cases.map((c) => stageKeyOf(c)))].filter((s) => s !== null);
  stageNames.sort((a, b) => (a === "trunk" ? -1 : b === "trunk" ? 1 : stageNames.indexOf(a) - stageNames.indexOf(b)));
  const allRows = [];
  const passedMap = {};
  const runnerCalls = [];
  for (const stage of stageNames) {
    const stageCases = spec.cases.filter((c) => stageKeyOf(c) === stage);
    const r = await runCases({ cases: stageCases, cfg, cwd, label: stage });
    allRows.push(...r.rows);
    problems.push(...r.invalid, ...r.problems);
    if (r.runner !== null) runnerCalls.push(r.runner);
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

  // 终态前复查（F2）：入口时刻的核对早于最长动作（case/套件可达数十分钟），case 副产物可绕过
  // 清洁度与骨架冻结进入 delivered——写终态前重取 git 快照与文件哈希复核一遍
  invalidateStatusSnapshot();
  const postChanged = changedPaths(root.baseCommit).filter((p) => matchesAnyPath(p, [...spec.taskRoots, cfg.specDir]));
  problems.push(...scopeProblems({ changed: postChanged, taskRoots: spec.taskRoots, forbiddenPaths: spec.forbiddenPaths, specDir: cfg.specDir }));
  problems.push(...writesUnclaimedProblems(postChanged, spec, cwd).problems);
  problems.push(...symlinkChangedProblems(postChanged, cwd));
  for (const p of filterIgnored(statusAllPaths()).filter((pp) => matchesAnyPath(pp, [...spec.taskRoots, cfg.specDir]))) {
    problems.push(`任务根内未提交改动（终态前复查）：${p}——case/套件跑完后工作区必须仍然干净（F2：case 副产物不得进入 delivered）`);
  }
  {
    const post = frozenDrift(root.frozenFiles, cwd);
    if (post.unreadable.length > 0) problems.push(`骨架文件不可读 ${post.unreadable.length} 个（终态前复查）——恢复可读后重跑 finish`);
    if (post.changed.length > 0) problems.push(`骨架在 finish 运行中被改动（终态前复查 ${post.changed.length} 个文件：${post.changed.slice(0, 5).join("、")}${post.changed.length > 5 ? "…" : ""}）——case 不得碰锁定文件；重跑 finish 前先重跑 root 更新基线`);
  }

  // 判定聚合（判定逻辑全部在 lib：上限关/攻击队列/预估/报告组装）
  const timeLimitReport = judgeTimeLimitReport({
    cases: spec.cases,
    rows: allRows,
    passedMap,
    suiteWallLimitMs: cfg.suiteWallLimitMs,
    resolveTimeoutMs: (c) => resolveCaseTimeout(c, cfg),
  });
  const records = loadExemptionRecords(problems);
  const attack = reviewExemptionsWired(spec.cases, records, { rows: allRows, slowTestThresholdMs: cfg.slowTestThresholdMs });
  const estimate = estimateSuite(spec, { concurrency: caseConcurrencyValue(cfg), suiteWallLimitMs: cfg.suiteWallLimitMs });

  // E9 事实核查记录（可选登记：缺失出声、在场核形态、损坏红——与 root 共用同一个核对函数）；两份行
  // 交给报告带出，完成证明视图只读 report.evidence（不直读 run/evidence 文件）
  const evidence = evidenceRecordsProblems();
  problems.push(...evidence.problems);
  notes.push(...evidence.notes);
  const unverifiedRisks = evidence.unverifiedRisks;

  // 累计计数跨阶段持久化：prior 取上次 finish.json 的累计总数
  const prevFinish = readRunTolerant("finish");
  const counters = {
    timeLimitChecks: prevFinish?.counters?.timeLimitChecks?.total,
    exemptionInvalidations: prevFinish?.counters?.exemptionInvalidations?.total,
  };
  const report = buildFinishReport({
    cases: spec.cases,
    rows: allRows,
    timeLimitReport,
    attack,
    estimate,
    unverifiedRisks,
    evidence: { envInventory: evidence.envInventory, assumptions: evidence.assumptions },
    limitations,
    counters,
    gateProblems: [...problems],
  });
  for (const p2 of report.problems) if (!problems.includes(p2)) problems.push(p2);
  notes.push(...report.notes);

  const pass = problems.length === 0;
  // 先算完、后写盘（G3-02）：汇报（含 problems.json 落盘）先行，记录写盘降级失败不再吞掉红项清单
  finishPhaseReport({ phase: "finish", pass, problems, notes });
  // inputs[]（设计 4.2）：finish 判定消费的每份 run 记录（文件名 + sha256）——pruneInputHash 的逐文件展开
  const inputs = [];
  const addInput = (rel) => {
    const abs = path.join(CALL().runDir, rel);
    const cur = sha256FileStatus(abs);
    if (cur.sha256 !== null) inputs.push({ file: rel, sha256: cur.sha256 });
  };
  addInput("run/root.json");
  if (isFull) addInput("run/prune.json");
  addInput("run/prune-findings.json");
  addInput("run/exemptions.json");
  addInput("run/evidence/unverified-risks.json");
  addInput("run/evidence/env-inventory.json");
  addInput("run/evidence/assumptions.json");
  addInput("run/intent.json");
  addInput("run/goal-attack-d1.json");
  if (isFull) addInput("run/goal-attack-finish.json");
  addInput("run/re-review.md");
  writeRun("finish", {
    checks: problems,
    report,
    terminal: pass ? "delivered" : "blocked-needs-user",
    inputs: inputs.length > 0 ? inputs : undefined,
    goalAttack: {
      d1: gaFinishD1.state,
      finish: gaFinishNode.state,
      ...(gaFinishD1.coverage ? { d1Coverage: gaFinishD1.coverage } : {}),
    },
    // caseRunner 模式：并发记录按阶段标签透传运行器回报（缺省 { mode: "runner", cap: 1 }）
    ...(runnerCalls.length > 0 ? { concurrency: Object.fromEntries(runnerCalls.map((c) => [c.label, c.concurrency])) } : {}),
  });
  writeTiming("finish", allRows, runnerCalls.length > 0 ? { runner: runnerCalls.map(runnerTimingEntry) } : {});
  appendHistory({ phase: "finish", pass, totalMs: Date.now() - t0, rows: allRows });
  // 两种终态都算收尾：本交付批次的活跃登记删除，同一 worktree 可以起下一个交付批次
  clearActiveRegistryIfMine();
  // 完成证明去落盘（决定一 C2）：finish.json 是唯一权威完成记录（terminal 权威 + inputs[]），delivered
  // 不落任何 md；人读视图按需 status --render（纯函数渲染 stdout，status 只读语义不写文件）。
  // blocked 终态文件落盘语义保留——那不是完成证明，是红项内嵌的终态文件（处理后重跑 finish 刷新）。
  const deliveryFile = path.join(CALL().runDir, "run", "delivery.md");
  if (pass) {
    if (fs.existsSync(deliveryFile)) safeWriteFs("run/delivery.md 清理", () => fs.rmSync(deliveryFile, { force: true }));
    notes.push("完成证明不落盘 md：finish.json 为权威完成记录（终态 delivered，inputs[] 登记消费记录）；人读视图：node cli/gate.mjs --run <交付名> status --render");
  } else {
    safeWriteFs("run/delivery.md 落盘", () => atomicWriteFile(deliveryFile, renderDeliveryMarkdown(report, { pass, problems })));
    notes.push("终态文件已写入 run/delivery.md（终态 blocked-needs-user，红项内嵌，处理后重跑 finish 刷新）——权威完成记录是 finish.json；人读视图：status --render");
  }
  cliOut(`  · ${finishReportSummaryLine(report)}${pass ? " — 终态 delivered（完成证明：run/finish.json；人读视图 status --render）" : " — 终态 blocked-needs-user（终态文件 run/delivery.md；权威记录 run/finish.json）"}`);
  if (!pass) throw new CliExit(1);
}

// ---------- status / explain ----------

function cmdStatus() {
  if (CALL().argv?.includes("--render")) return cmdStatusRender();
  const names = ["root", "trunk", "prune", "finish"];
  // prune 记录位只在 full 档位列出（core 没有修剪轮）；没有 root 记录时档位未知，保持列出
  if (readRunTolerant("root")?.flow === "core") names.splice(names.indexOf("prune"), 1);
  try {
    for (const f of fs.readdirSync(path.join(CALL().runDir, "run"))) {
      // <阶段>.problems.json 是红项落盘（finishPhaseReport），不是阶段记录
      if (f.endsWith(".problems.json")) continue;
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
  cliOut(`交付目录：${CALL().runDir}`);
  cliOut(activeRegistryLine(readActiveRegistry()));
  if (fs.existsSync(path.join(CALL().runDir, "run", "ABORTED"))) cliOut("！run/ABORTED 标记在场——全部命令拒跑，处理中止原因后人删标记");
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
      const drift = CALL().config ? frozenDrift(body.frozenFiles ?? [], CALL().cwd) : { changed: [], unreadable: [] };
      line += `；baseCommit ${(body.baseCommit ?? "?").slice(0, 10)}`;
      if (drift.unreadable.length > 0) {
        line += `；骨架文件不可读 ${drift.unreadable.length} 个（${drift.unreadable.slice(0, 2).map((u) => u.path).join("、")}）`;
        nextSteps.push("恢复骨架文件可读后重跑受影响门禁");
      } else if (drift.changed.length > 0) {
        line += `；骨架已变（${drift.changed.slice(0, 3).join("、")}${drift.changed.length > 3 ? "…" : ""}）`;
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
  else cliOut("下一步：按 SKILL.md 变更恢复顺序核对");
}

/** status --render：从 run/finish.json 渲染完成证明视图到标准输出（md 不再落盘后的人读通道，
 *  同样只读——不写任何文件）。渲染输入 = finish.json（terminal 权威 + report + checks），与 6.x 同构。 */
function cmdStatusRender() {
  const file = runPath("finish");
  if (!fs.existsSync(file)) {
    cliErr(`✗ run/finish.json 不存在——还没有终态记录（finish 是唯一最终命令）；--render 只渲染已落盘的终态数据`);
    throw new CliExit(1);
  }
  const rr = readRegularFileText(file);
  if (rr.error) {
    cliErr(`✗ run/finish.json 不可读（${rr.error.message}）——终态记录损坏，重跑 finish 生成新记录`);
    throw new CliExit(1);
  }
  let record;
  try {
    record = JSON.parse(rr.text);
  } catch (e) {
    cliErr(`✗ run/finish.json 解析失败（${String(e.message).slice(0, 80)}）——终态记录损坏，重跑 finish 生成新记录`);
    throw new CliExit(1);
  }
  const terminal = record.terminal === "blocked-needs-user" ? "blocked-needs-user" : "delivered";
  cliOut(renderDeliveryMarkdown(record.report ?? {}, { pass: terminal === "delivered", problems: Array.isArray(record.checks) ? record.checks : [] }));
}

const CONTRACTS = {
  root: {
    检查项: "规格目录两文件可加载（loadSpec + schema 校验）、层覆盖核对（C2）、lockedGlobs/testGlobs 每条命中 ≥1、G12 登记顺序（C10，trunk 行先行）、E10 档位判定（specVersion/flowTier 必填 + 六阈值校验，只升不降）、放行口径预检（每 case 须有上限与硬超时依据）、总耗时预估（G13：超上限/不可判定红）、设计期慢测试攻击核对（G6：伴生清单 run/reviews/slow-attack.json 条目在场、判定支持、指纹与当前登记一致、md 逐 case 判定行同值；队列非空红；通过时从清单回写 run/exemptions.json 快照）、骨架哈希基线冻结（lockedGlobs + 规格两文件 sha256）、测试注册基线（testGlobs sha256）、注释基线快照（run/comment-baseline.json）、intent.json 在场与指纹、生成三视图（run/views/）、范围核对（改动 ⊆ 任务根 ∪ 规格目录，∩ 禁改路径 = ∅；节点声明 writes 时改动文件须有节点认领）、D1 节点攻击伴生清单（run/goal-attack-d1.json 集合对表 + quote 逐字对照）+ 叙述 md 判定行；goal-attack-degraded.json 登记降级）、E9 事实核查登记（可选；缺失出声、在场核形态：run/evidence/env-inventory.json 两行、run/evidence/assumptions.json 推断/虚构、unverified-risks.json 形态）、subagentRoles.deepReview 必配、同一 worktree 单活跃交付（<TP_HOME>/active/<仓根哈希>.json 登记指向别的已 root 未 finish 的交付批次 → 拒）",
    输入: "交付配置 tree-plant.json、<specDir>/layers.mjs 与 tests.mjs、run/intent.json、run/reviews/slow-attack.json（有豁免证据链接时）、run/evidence/env-inventory.json 与 run/evidence/assumptions.json（可选）、任务仓 git 状态、活跃交付登记（<TP_HOME>/active/）",
    产物: "run/root.json（内嵌哈希；含 skillVersion、flow、metrics、limitations[]）、run/comment-baseline.json、run/exemptions.json（通过时从伴生清单回写）、run/views/{scope,cases,flow}.md、run/timing-root.json、活跃交付登记 <TP_HOME>/active/<仓根哈希>.json（通过时写）",
    常见失败: "规格缺字段或顺序反（错误信息点名行与修复提示）、flowTier 声明 core 但规模达阈值、intent.json 不在场、改动越出任务根、cases 无 trunk 行、无放行依据（缺上限/超时登记）、设计期慢测试攻击队列未清空（伴生清单缺失/条目判定非支持/指纹不符/md 判定行缺失或不一致）、E9 登记形态不符或损坏、本 worktree 已有活跃交付",
  },
  trunk: {
    检查项: "root 记录当前有效（哈希）、骨架冻结复检、intent 指纹复检、注释基线比对（C6 报红）、测试修订登记核对（C7）、trunk 关联 case 全跑（双口径记账 + 预期判据）、testCommand 测试套件 + typecheckCommand（配置时）、层末静态集成（notImplemented 出声、节点关联单测在场）、范围核对；core 档位不通过时固定打印升级评估行（根因是实现困难 → flowTier 改 full 重跑 root，只升不降；根因是核错契约 → 补核重跑 trunk）",
    输入: "run/root.json、run/comment-baseline.json、run/intent.json、<specDir>/tests.mjs 的 trunk 行",
    产物: "run/trunk.json、run/timing-trunk.json、run/timing-history.jsonl 追加",
    常见失败: "骨架或 intent 漂移须重跑 root、case 预期判据红、测试套件红、改动越出任务根（core 档位未通过时输出带升级评估行）",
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
    检查项: "root 前置（core/full 均需；配置 flowTier 与 root 记录 flow 一致，不一致红）；full 另需 prune 当前有效（pruneInputHash 复核：骨架/发现/攻击记录/攻击者清单/技能版本/登记文件）。notImplemented 拦（C3）、D1 节点攻击伴生清单（run/goal-attack-d1.json 集合对表 + quote 逐字对照）+ 叙述 md 判定行（full 另核 finish 节点清单；goal-attack-degraded.json 登记降级）、测试套件与类型检查重跑、全部 case 按阶段重跑（trunk 先行、旧记录不沿用）、双口径上限判定（单条三关 + 整套墙钟关）、慢测试豁免有效性核对（证据链接指向 run/reviews/ 内在场常规文件 + 伴生清单 run/reviews/slow-attack.json 条目在场且判定支持 + 回写指纹与当前登记一致 + md 判定行与清单同值，队列未清空红）、预估 vs 实测对比（undetermined 红、超支只出明细）、E9 事实核查记录进报告（可选；缺失出声、在场核形态：env-inventory.json 两行 / assumptions.json 推断与虚构 / unverified-risks.json 原样带出）、范围与清洁度（入口时 + 终态前各一次：case/套件跑完后工作区仍须干净、锁定文件仍冻结）、完成证明 = finish.json（terminal 单字段权威：delivered / blocked-needs-user；delivered 不落盘 md，人读视图 status --render；blocked 另落 run/delivery.md 红项内嵌终态文件）",
    输入: "run/root.json、run/prune.json（full）、run/exemptions.json、run/evidence/unverified-risks.json、run/evidence/env-inventory.json、run/evidence/assumptions.json、run/intent.json、run/re-review.md、tests.mjs 全部 cases",
    产物: "run/finish.json（唯一权威完成记录：terminal 唯一判定位、pass 派生、inputs[] 登记视图消费的每份 run 记录逐文件 sha256；人读视图 status --render 按需渲染 stdout，delivered 不落盘 md；blocked 时另落 run/delivery.md 红项内嵌终态文件）、run/timing-finish.json",
    常见失败: "测试或 case 红、攻击队列未清空、上限关/硬超时关红、prune 证据过期、任务根内有未提交改动、豁免证据不可采信（链接缺失/不在 reviews/ 内/md 缺该 case 判定行/清单条目判定非支持或指纹不符/md 与清单不一致）、E9 登记形态不符或损坏、flowTier 与 root 记录不一致（重跑 root）、root 记录不在场",
  },
  status: {
    检查项: "只读：列出各阶段记录的通过状态、哈希完整性、骨架基线与 intent 漂移、HEAD 前移提示、活跃交付登记（本交付批次 / 别的交付批次 / 无）、下一步命令建议；--render 从 run/finish.json 渲染完成证明视图到 stdout（不写任何文件）",
    输入: "run/ 下全部记录文件、当前任务仓 git 状态（--render 只读 finish.json）",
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
    fs.mkdirSync(path.join(CALL().runDir, "run"), { recursive: true });
    fs.writeFileSync(path.join(CALL().runDir, "run", `${phase}.problems.json`), JSON.stringify(problems, null, 2));
    cliErr(`  全部失败项另存 run/${phase}.problems.json`);
  } catch { /* 交付目录不可写时保留 stdout 清单 */ }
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
  let status = 0;
  return als.run(
    {
      cwd: path.resolve(opts.cwd ?? argValue(argv, "--cwd") ?? process.cwd()),
      argv,
      runDir: null,
      config: null,
      snap: null,
      env,
      out: (...a) => sink(a.map(String).join(" ")),
      err: (...a) => errSink(a.map(String).join(" ")),
    },
    async () => {
    try {
      const [cmd, second] = positionals(argv);
      if (cmd === "leaf" || cmd === "harvest") {
        cliErr(`✗ 子命令「${cmd}」已删除：7.0 统一用 finish 终裁`);
        throw new CliExit(2);
      }
      if (!["root", "trunk", "branch", "prune", "finish", "status", "explain"].includes(cmd)) {
        cliErr("用法：node cli/gate.mjs --run <交付名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名]");
        cliErr("full 流程：root → trunk（诊断）→ branch×N（诊断）→ prune → finish；core 流程：root → trunk（诊断）→ finish");
        cliErr("explain <命令> 打印该命令的检查契约；status 只读列出记录有效性（--render 渲染完成证明视图）");
        throw new CliExit(2);
      }
      if (cmd === "explain") {
        cmdExplain(second ?? argValue(argv, "--name"));
        return 0;
      }
      const ctx = CALL();
      ctx.runDir = resolveRunDir(argv, env, { create: cmd !== "status" });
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
    },
  );
}

const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

/** 内部错误格式化（F16）：未处理的非 GateFailure / CliExit 异常 = 门禁自身缺陷，不是任务仓问题。
 *  为什么不沿用退出码 1：重跑纪律以「退出码 1 = 读 run/<阶段>.problems.json 修任务仓」为前提，
 *  而内部错误没有 problems.json，按 1 走会进「没有清单就重跑」的违规循环；退出码 2 本已表示
 *  「不是任务仓的问题」。首行标「内部错误」供脚本与用法错误（首行「用法：」）区分。 */
export function internalErrorLines(e) {
  return [
    `✗ 内部错误（门禁自身缺陷，不是任务仓问题）：${e?.message ?? e}`,
    "  退出码 2；连同本行以下的堆栈、所执行的命令与交付目录路径报告门禁缺陷，不要按红项清单重跑",
    String(e?.stack ?? e),
  ];
}

if (isMain) {
  const writeInternalError = (e) => {
    for (const line of internalErrorLines(e)) process.stderr.write(`${line}\n`);
  };
  // 两个捕获点都要：runCliEntry 冒泡的异常走下面的 try/catch；没冒泡到 runCliEntry 的（浮动 promise
  // 拒绝、事件回调里的同步抛错）只包 runCliEntry 时会走 Node 默认行为（退出码 1 + 堆栈）——F16 的
  // 本意是「门禁自身缺陷都退 2」，不区分冒泡路径。处理器须在 await runCliEntry 之前挂上。
  process.on("unhandledRejection", (e) => { writeInternalError(e); process.exit(2); });
  process.on("uncaughtException", (e) => { writeInternalError(e); process.exit(2); });
  let code = 0;
  try {
    code = await runCliEntry({ realProcess: true });
  } catch (e) {
    writeInternalError(e);
    code = 2;
  }
  if (code !== 0) process.exitCode = code;
}
