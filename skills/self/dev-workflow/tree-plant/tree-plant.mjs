#!/usr/bin/env node
// tree-plant CLI：七道阶段 gate，全部确定性检查。在任务仓库根目录运行。
// 产物约定：docs/{design,acceptance,api,fact-check}.md + .run/<阶段>.json（内嵌内容哈希）。
// 设计原则：gate 只核事实（引用存在且非空、case 真跑绿、改动在声明范围内、记录自洽），
// 不裁质量、不产生打回循环。语义级核对（行号内容是否与登记形态相符）由扎根核实者与
// 修剪 card-07 攻击者承担，主 agent 每簇抽样亲核。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  AUTO_CAP,
  GateFailure,
  SAMPLE_INTERVAL_MS,
  createAdaptiveController,
  createSystemSampler,
  liveGroupPgids,
  parseCaseConcurrency,
  planOrder,
  runCommand,
  runConcurrent,
  validateConstraints,
} from "./tree-plant-cases.mjs";

// ---------- 运行身份（M4：运行有名字，配置、记录、清洁度、证据根按运行归属） ----------

const argv = process.argv.slice(2);
const FLAG_NAMES = ["--run", "--name", "--revision"];
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
};
// 位置参数：跳过旗标与旗标值——子命令与旗标的先后顺序都认（tree-plant.mjs --run x finish 与 finish --run x 同义）
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (FLAG_NAMES.includes(argv[i])) {
    i += 1;
    continue;
  }
  if (!argv[i].startsWith("--")) positional.push(argv[i]);
}
const cmdArg = positional[0] ?? null;
const nameArg = argValue("--name");
const revisionArg = argValue("--revision");

/** 版本号取本技能 SKILL.md frontmatter：root 记录写入；之后的门禁发现版本变了只提示不红——
 *  实证：技能在任务进行中被升级，新增静态检查追溯打到在途任务，宿主面对莫名红灯补文档 */
const SKILL_VERSION = (() => {
  try {
    const md = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "SKILL.md"), "utf8");
    return (md.match(/^version:\s*(\S+)\s*$/m) ?? [])[1] ?? "unknown";
  } catch {
    return "unknown";
  }
})();

/** 运行名：--run <名> 或环境变量 TP_RUN。缺省运行保持既有路径（根目录 .tree-plant.json 与 .run/，
 *  benchmark 与存量仓库零变化）；具名运行：配置放 .tree-plant/<名>.json，门禁记录放 .run/tree-plant/<名>/——
 *  实证：一个仓库只能有一棵树时，并行运行共享配置与记录，宿主只能来回翻配置、手工归档旧记录 */
const RUN_NAME = (() => {
  const name = argValue("--run") ?? process.env.TP_RUN ?? null;
  if (name === null) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === "tree-plant") {
    fail(`运行名非法：「${name}」`, "运行名只认字母数字与 . _ -（字母或数字开头），且不能用 tree-plant（运行目录落在 .run/tree-plant/ 之下，同名会相撞）");
  }
  return name;
})();

/** 配置文件与运行目录按运行名归属：缺省运行与 2.12.0 逐字节一致 */
const CONFIG_FILE = RUN_NAME ? `.tree-plant/${RUN_NAME}.json` : ".tree-plant.json";
const RUN_DIR = RUN_NAME ? `.run/tree-plant/${RUN_NAME}` : ".run";

/** 配置合法键。无法识别的键立即报错并列出合法键——静默忽略会让拼写错误的检查项配置失去声明力
 *  （实证：会话甲为并行运行来回翻配置，键名写错没有任何反馈）。upstream / designApproved / chain
 *  是协议层字段（宿主与阶段卡消费），evidenceRoots 由核实与文档引用检查消费。 */
const CONFIG_KEYS = [
  "testCommand", "typecheckCommand", "docsDir", "ignoreChangedPaths", "subagentRoles",
  "caseConcurrency", "caseTimeoutMs", "testTimeoutMs", "upstream", "evidenceRoots", "designApproved", "chain",
];

/** 读运行配置。文件存在但解析失败、顶层不是对象、含无法识别的键时报错退出，不当成空配置继续跑——
 *  文档目录在模块加载时就从这里取，静默回落会让四文档与终态证明落到错误的目录。 */
function readTreePlantConfig() {
  const file = path.resolve(process.cwd(), CONFIG_FILE);
  if (!fs.existsSync(file)) {
    if (RUN_NAME) {
      fail(`具名运行「${RUN_NAME}」的配置不存在：${CONFIG_FILE}`, `建立该配置文件（subagentRoles.deepReview 必配），或去掉 --run 用缺省运行`);
    }
    return {};
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail(`${CONFIG_FILE} 解析失败`, `${e.message}——按该位置修正 JSON 语法后重跑（支持字段：${CONFIG_KEYS.join("、")}）`);
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    fail(`${CONFIG_FILE} 顶层须是对象`, `写成 {"字段": "值"} 形态；支持字段：${CONFIG_KEYS.join("、")}`);
  }
  const unknown = Object.keys(cfg).filter((k) => !CONFIG_KEYS.includes(k));
  if (unknown.length) {
    fail(`${CONFIG_FILE} 存在无法识别的配置键：${unknown.join("、")}`, `合法键：${CONFIG_KEYS.join("、")}——无法识别的键会被静默忽略，配置失去声明力；拼写错误在这里拦下`);
  }
  return cfg;
}

/** 把配置里的目录写法归一成规范的仓库相对路径：合并连续斜杠、去掉 ./ 与首尾斜杠。
 *  归一结果要与 git 报出的路径逐字一致，四文档与终态证明的清洁度豁免才对得上。空串 = 仓库根。 */
function normalizeRelDir(raw) {
  return raw.trim().split("/").filter((seg) => seg !== "" && seg !== ".").join("/");
}

/** 文档目录：.tree-plant.json 的 docsDir 可覆盖（缺省 docs；写成「.」时文档落在仓库根）。
 *  动机：任务仓已有 docs/DESIGN.md 一类同名文件时（大小写不敏感文件系统会把 design.md 视作同一文件），
 *  四文档与本仓库既有文档冲突；docsDir 让产物落子目录而不改动任何检查逻辑。 */
const DOCS_DIR = (() => {
  const cfg = readTreePlantConfig();
  if (typeof cfg.docsDir !== "string" || cfg.docsDir.trim() === "") return "docs";
  return normalizeRelDir(cfg.docsDir);
})();
/** 文档目录下的文件（仓库相对路径）。目录为空串时文档在仓库根，路径不以斜杠开头 */
const docPath = (name) => (DOCS_DIR ? `${DOCS_DIR}/${name}` : name);
const DOCS = {
  design: docPath("design.md"),
  acceptance: docPath("acceptance.md"),
  api: docPath("api.md"),
  factCheck: docPath("fact-check.md"),
};
// 缺陷检查清单随脚本安装位置解析（脚本同目录 cards/）
const CARDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "cards");
const DELIVERY_DOC = docPath("delivery.md");
const DEFAULT_CASE_TIMEOUT_MS = 300_000;
// 验收 case 命令禁止单测 runner 形态：只按 runner 名精确匹配（词边界锚定），不做子串匹配——
// 实证：会话乙为避「mock」字样改命令行，子串匹配只逼出改名不防假宿主；mock 内部实现、假宿主的
// 禁止由缺陷清单 card-07 对账与真机形态判定承担
const RUNNER_BLACKLIST =
  /(^|[\s'"&;])(node\s+--test|vitest|jest|mocha|pytest|go\s+test|deno\s+test|bun\s+test|rspec|cargo\s+test|npm\s+test|npm\s+run|yarn\s+test|yarn\s+run|pnpm\s+test|pnpm\s+run|karma|jasmine)(\s|$)/i;

/** case 超时：缺省 300 秒，配置的 caseTimeoutMs 覆盖（正整数毫秒）。写错报错不静默回落——
 *  配了超时却按缺省跑，宿主据它给门禁留的前台预算就是错的 */
function caseTimeoutValue() {
  const raw = treePlantConfig().caseTimeoutMs;
  if (raw === undefined) return DEFAULT_CASE_TIMEOUT_MS;
  return timeoutMsOrThrow("caseTimeoutMs", raw, "300000（300 秒）");
}

/** 测试套件与类型检查的超时：配置的 testTimeoutMs 覆盖；未配置回落 caseTimeoutMs（同一预算口径）。
 *  实证：300 秒硬顶逼两个会话收窄测试——case 与全量测试的合理预算不是同一个数，分开配 */
function testTimeoutValue() {
  const raw = treePlantConfig().testTimeoutMs;
  if (raw === undefined) return caseTimeoutValue();
  return timeoutMsOrThrow("testTimeoutMs", raw, "caseTimeoutMs（未配置时 300000）");
}

function timeoutMsOrThrow(key, raw, fallbackNote) {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    const got = typeof raw === "string" || (typeof raw === "object" && raw !== null) ? JSON.stringify(raw) : String(raw);
    throw new GateFailure(
      `${CONFIG_FILE} 的 ${key} 非法（收到 ${got}）`,
      `写成 ≥1 的整数毫秒（如 600000 = 10 分钟）；不写该字段 = ${fallbackNote}`,
    );
  }
  return raw;
}

/** 配置超时合法性的校验结果：{ value } 或 { problem }（root 静态检查用，与并发度配置同口径） */
function checkCaseTimeout() {
  try {
    return { value: caseTimeoutValue() };
  } catch (e) {
    if (!(e instanceof GateFailure)) throw e;
    return { problem: e };
  }
}

// ---------- 门禁启动前置（abort 语义 + 文档目标占用检查） ----------

/** 四文档与终态证明的「本技能文档」识别标记：文件在场且内容不含对应标记 = 非 tree-plant 文件
 *  占住了目标路径。实证（R1）：任务仓已有 docs/DESIGN.md，大小写不敏感文件系统上与 design.md 同一路径，
 *  门禁读到的永远是项目自己的文档——这里在启动时就报错并提示改 docsDir，而不是读出 garbage 继续跑。 */
const DOC_MARKERS = {
  [DOCS.design]: /树形拆分|背景与目标|^#\s*设计/m,
  [DOCS.acceptance]: /实机验收|编号.*场景.*命令.*预期.*关联/,
  [DOCS.api]: /^#\s*API|##\s*存储|##\s*挂点/m,
  [DOCS.factCheck]: /事实核查|论据三分类|未核实风险/,
  [DELIVERY_DOC]: /交付终态证明/,
};

function assertDocsTargetsFree() {
  for (const [rel, marker] of Object.entries(DOC_MARKERS)) {
    const content = readDoc(rel);
    if (content !== null && !marker.test(content)) {
      fail(`文档目标路径已被非 tree-plant 文件占用：${rel}`, `把 .tree-plant.json（或 .tree-plant/<运行名>.json）的 docsDir 改到子目录，让产物与既有文档分开；既有文件保持原样`);
    }
  }
}

/** abort 语义：外部工具（如 skill-optimize abort）在运行目录写入 ABORTED 标记后，所有 gate 子命令
 *  启动即拒跑。标记由外部写入，门禁只读不删——恢复通道是「处理中止原因后由人删标记」。 */
function assertNotAborted() {
  const marker = path.resolve(process.cwd(), RUN_DIR, "ABORTED");
  if (fs.existsSync(marker)) {
    const note = fs.readFileSync(marker, "utf8").trim();
    fail(`运行${RUN_NAME ? `「${RUN_NAME}」` : ""}已中止：${RUN_DIR}/ABORTED 标记在场${note ? `（标记内容：${note.slice(0, 120)}）` : ""}`,
      "外部工具已中止本次运行；先处理中止原因，确认要继续时删除该标记文件再重跑门禁——门禁只读标记，不会自己删除");
  }
}

/** 八道 gate 共用的启动前置 */
function enterGate() {
  assertNotAborted();
  assertDocsTargetsFree();
}

// ---------- 进程组卫生（门禁自身退出时终止全部存活子进程） ----------

/** 存活子进程组的登记处：pgid → true。同步执行器（spawnSync）超时、异步执行器（runCommand）、
 *  网格沙箱命令都会登记；门禁退出（exit 事件）时对全部组发 SIGKILL 兜底——
 *  实证：会话乙六个探针进程挂了 30–87 分钟没人清。信号路径（SIGINT/SIGTERM/SIGHUP）先 SIGTERM、
 *  2 秒后升级 SIGKILL 再按信号退出。 */
const LIVE_GROUPS = new Set();
function trackGroup(pgid) {
  if (Number.isInteger(pgid) && pgid > 0) LIVE_GROUPS.add(pgid);
}
function untrackGroup(pgid) {
  LIVE_GROUPS.delete(pgid);
}
function killAllGroups(signal) {
  for (const pgid of [...LIVE_GROUPS, ...liveGroupPgids]) {
    try {
      process.kill(-pgid, signal);
    } catch { /* 组已不存在 */ }
  }
}
process.on("exit", () => killAllGroups("SIGKILL"));
for (const GATE_SIGNAL of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  const handler = () => {
    killAllGroups("SIGTERM");
    // 2 秒收尾窗口用阻塞等待实现（spawnSync 睡够再返回）：窗口内事件循环冻结，门禁逻辑不会
    // 在信号之后继续跑完写出记录；窗口过后对还活着的组升级 SIGKILL，最后摘掉自己的监听、
    // 按原信号重发自终（默认终止动作生效，退出形态仍是被信号终止）
    try {
      spawnSync("sh", ["-c", "sleep 2"], { timeout: 2500, encoding: "utf8" });
    } catch { /* 睡眠失败就直接升级 */ }
    killAllGroups("SIGKILL");
    process.removeListener(GATE_SIGNAL, handler);
    process.kill(process.pid, GATE_SIGNAL);
  };
  process.on(GATE_SIGNAL, handler);
}

/** spawnSync 的进程组安全形态：detached 让子进程自成进程组；超时终止只杀直接子进程，
 *  组内残留（管道里的另一段、孙进程）在这里 SIGTERM、2 秒升级 SIGKILL、退出兜底 SIGKILL。 */
function spawnSyncGroup(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { ...opts, detached: true });
  if (res.error?.code === "ETIMEDOUT" && Number.isInteger(res.pid)) {
    trackGroup(res.pid);
    try {
      process.kill(-res.pid, "SIGTERM");
    } catch { /* 组已不在 */ }
    const pgid = res.pid;
    const t = setTimeout(() => {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch { /* 组已不在 */ }
      untrackGroup(pgid);
    }, 2000);
    t.unref(); // 正常路径不等这 2 秒；退出兜底由 exit 处理器接管
  }
  return res;
}

// ---------- 基础工具 ----------

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function readDoc(rel) {
  const p = path.resolve(process.cwd(), rel);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
}

function fail(msg, hint) {
  console.error(`✗ ${msg}`);
  if (hint) console.error(`  修复：${hint}`);
  process.exit(1);
}

/** 单元格内转义竖线 \| 的占位符：控制字符不会出现在文档里，切分后还原成字面竖线 */
const ESCAPED_PIPE = "\u0001";

function parseMdTables(md) {
  const tables = [];
  // 先把 \| 换成占位符再按 | 切分：否则单元格里的「命令通道 \| 工具通道」会被切成两列，后面的列全部错位
  const lines = md.replace(/\\\|/g, ESCAPED_PIPE).split(/\r?\n/);
  let rows = [];
  const flush = () => {
    if (rows.length >= 2) {
      const header = rows[0];
      const body = rows[1].every((c) => /^[-: ]*$/.test(c)) ? rows.slice(2) : rows.slice(1);
      tables.push({ header, rows: body });
    }
    rows = [];
  };
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("|") && t.endsWith("|") && t.length > 2) {
      rows.push(t.slice(1, -1).split("|").map((c) => c.trim().replaceAll(ESCAPED_PIPE, "|")));
    } else {
      flush();
    }
  }
  flush();
  return tables;
}

function findTable(tables, requiredCols) {
  for (const t of tables) {
    const norm = t.header.map((h) => h.replace(/\s+/g, "").toLowerCase());
    if (requiredCols.every((c) => norm.includes(c))) return t;
  }
  return null;
}

function col(table, name) {
  return table.header.findIndex((h) => h.replace(/\s+/g, "").toLowerCase() === name);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 单元格是否引用了某个编号：编号须独立出现（前后不紧贴字母数字，右侧还不紧贴连字符），T1 不命中 T10 / T1-2 */
function citesId(cell, id) {
  return new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(id)}(?![A-Za-z0-9_-])`).test(cell);
}

/** 编号形状：字母串不论几个都记成一个字母（大写记 A、小写记 a），数字串记 #——T1、B12、AT1 同形（A#），T1-2 是 A#-#，t1 是 a#。
 *  「形如 case 编号的词元」按本任务 acceptance 表里实际出现的编号形状来认，不写死某一种写法 */
function idShape(s) {
  return s.replace(/[A-Z]+/g, "A").replace(/[a-z]+/g, "a").replace(/\d+/g, "#");
}

/** 标题行层级：至多一个前导空格 + 1 到 6 个 # + 空白；非标题返回 0 */
function headingLevel(line) {
  return (line.match(/^ ?(#{1,6})\s/) || [])[1]?.length ?? 0;
}

/** 小节正文：从标题行命中 headingRe 的小节起，到下一个同级或更高级标题之前；无命中返回 null */
function mdSection(md, headingRe) {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => headingRe.test(l));
  if (start < 0) return null;
  const depth = headingLevel(lines[start]);
  const end = lines.findIndex((l, i) => i > start && headingLevel(l) > 0 && headingLevel(l) <= depth);
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** 引用形态：含路径分隔符的 文件:行号，或带已知扩展名的 文件名:行号；亦接受纯文件路径 */
function extractRefs(cell) {
  const refs = [];
  const re = /([^\s|:：]+(?:[\/\\][^\s|:：]+|\.(?:ts|js|mjs|cjs|json|md|py|sh|html|css))):(\d+)/g;
  let m;
  while ((m = re.exec(cell)) !== null) refs.push({ file: m[1], line: Number(m[2]) });
  if (refs.length === 0) {
    const paths = cell.match(/[^\s|，,；;]+/g) || [];
    for (const p of paths) {
      if (/\.(ts|js|mjs|cjs|json|md|py|sh|html|css)$/.test(p) || p.startsWith(".run/")) refs.push({ file: p, line: null });
    }
  }
  return refs;
}

/** 引用路径解析（M4 evidenceRoots）：@别名/路径 按配置 evidenceRoots（别名 → 仓库相对根）落到对应仓；
 *  普通路径按任务仓根解析。别名未登记返回 null（调用方点名） */
function resolveRefPath(file) {
  if (file.startsWith("@")) {
    const m = file.slice(1).match(/^([^/]+)\/(.*)$/);
    const roots = treePlantConfig().evidenceRoots;
    const root = m && roots && typeof roots === "object" && !Array.isArray(roots) ? roots[m[1]] : null;
    if (typeof root !== "string" || root.trim() === "") return null;
    return path.resolve(process.cwd(), root, m[2]);
  }
  return path.resolve(process.cwd(), file);
}

/** 单元格里已写出的引用逐个核对：引用缺失不算问题（该列不强制带出处），写出的引用必须解析。
 *  「出处同上一行」按 S1 允许：核实表逐行继承上一行的证据引用 */
function writtenRefProblems(cell, inheritedRefs = null) {
  const problems = [];
  let refs = extractRefs(cell);
  if (refs.length === 0 && inheritedRefs !== null && /^\s*出处?\s*同上一行\s*$/.test(cell.trim())) {
    refs = inheritedRefs;
  }
  for (const ref of refs) {
    const p = resolveRefPath(ref.file);
    if (p === null) {
      problems.push(`别名引用「${ref.file}」未登记——配置 evidenceRoots（别名 → 仓库相对根）后引用写成 @别名/路径:行号`);
      continue;
    }
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
      problems.push(`${ref.file} 不存在`);
      continue;
    }
    if (ref.line !== null) {
      const n = fs.readFileSync(p, "utf8").split(/\r?\n/).length;
      if (ref.line < 1 || ref.line > n) problems.push(`${ref.file}:${ref.line} 超出范围（共 ${n} 行）`);
    }
  }
  return problems;
}

function verifyRefs(cell) {
  const refs = extractRefs(cell);
  if (refs.length === 0) return ["证据列没有可解析的 文件:行号 或探针输出引用"];
  return writtenRefProblems(cell);
}

function docsHash() {
  return sha256(Object.values(DOCS).map((rel) => `${rel}:${sha256(readDoc(rel) ?? "")}`).join("\n"));
}

/** 调 git。一律带 core.quotePath=false：默认配置下 git 把非 ASCII 路径输出成带引号的八进制转义
 *  （"\346\226\207…"），脚本按路径字面比对豁免清单，中文目录下的文档改动与终态证明就对不上了 */
function git(args) {
  return spawnSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8", cwd: process.cwd() });
}

function gitHead() {
  const r = git(["rev-parse", "HEAD"]);
  if (r.status !== 0) fail("任务仓没有 git 提交（rev-parse HEAD 失败）", "四文档与实现须入库提交后再过 gate");
  return r.stdout.trim();
}

/** base 提交以来（含工作区未提交改动）的全部改动路径。
 *  提交侧按 first-parent 链枚举、排除合并提交：合并带入的上游改动不计入本运行的范围——
 *  实证（P5）：逐枝基线下合并让上游改动全部落进核对区间，枝门禁要么死锁要么误红；
 *  冲突解决里改了什么，由 harvest 按合并提交列出文件名供人复核（只列不判）。 */
function changedPaths(baseCommit) {
  const paths = new Set();
  const log = git(["log", "--first-parent", "--no-merges", "--name-only", "--format=", `${baseCommit}..HEAD`]);
  if (log.status === 0) for (const l of log.stdout.split(/\r?\n/)) if (l.trim()) paths.add(l.trim());
  const st = git(["status", "--porcelain", "--untracked-files=all"]);
  if (st.status === 0) {
    for (const line of st.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const body = line.slice(3).trim();
      const arrow = body.indexOf(" -> ");
      const p = arrow >= 0 ? body.slice(arrow + 4) : body;
      if (p) paths.add(p.replace(/^"|"$/g, ""));
    }
  }
  return filterIgnored([...paths]);
}

// 多任务共享仓适配：.tree-plant.json 的 ignoreChangedPaths 显式登记非本任务在途文件，
// 范围核对与收获清洁度检查过滤之（清单入库可审计；不配则行为与原先逐字节一致）。
function treePlantConfig() {
  return readTreePlantConfig();
}

/** gitignore 风格最小匹配：尾 / 目录前缀；** 跨层；* 单段内通配；否则精确路径 */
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
  const pats = treePlantConfig().ignoreChangedPaths;
  // 四文档与树规划文档的修订走「重跑 root」基线通道（docsHash 单独钉住），范围
  // 核对不重复管辖——排除之，否则合法文档修订会把每个后续枝 gate 打红。
  // 终态证明是终裁自身的产物：生成在清洁度判定之后、入库提交在生成之后——不排除则
  // 重跑终裁会把自己的产物判成未提交文件，delivered 翻成 blocked。
  const docPaths = new Set([...Object.values(DOCS), DELIVERY_DOC]);
  return paths.filter((p) => !docPaths.has(p) && !(Array.isArray(pats) && pats.some((pat) => pathMatchesPattern(p, String(pat)))));
}

/** allowed 项以 / 结尾按目录前缀匹配，否则精确匹配 */
function pathsWithin(changed, allowed) {
  return changed.filter((p) => !allowed.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a)));
}

function writeRun(name, payload) {
  fs.mkdirSync(path.resolve(process.cwd(), RUN_DIR), { recursive: true });
  const body = { phase: name, generatedAt: new Date().toISOString(), ...payload };
  body.hash = sha256(JSON.stringify({ ...body, hash: undefined }));
  fs.writeFileSync(path.resolve(process.cwd(), RUN_DIR, `${name}.json`), JSON.stringify(body, null, 2));
  return body;
}

function loadRun(name) {
  const file = path.resolve(process.cwd(), RUN_DIR, `${name}.json`);
  if (!fs.existsSync(file)) fail(`${RUN_DIR}/${name}.json 不存在`, `先运行 tree-plant.mjs ${name}`);
  const body = JSON.parse(fs.readFileSync(file, "utf8"));
  const expect = sha256(JSON.stringify({ ...body, hash: undefined }));
  if (expect !== body.hash) fail(`${RUN_DIR}/${name}.json 哈希不符，记录被手改`, `重跑 tree-plant.mjs ${name}`);
  if (!body.pass) fail(`${RUN_DIR}/${name}.json 记录为未通过`, `查看该文件 checks 字段定位红项后重跑`);
  // 版本漂移提示（M4）：root 记录里登记的技能版本与当前不同时只提示不红——新义务追溯不该是一次莫名红灯
  if (body.phase === "root" && typeof body.skillVersion === "string" && body.skillVersion !== SKILL_VERSION) {
    console.error(`  ！技能已从 ${body.skillVersion} 升到 ${SKILL_VERSION}——基线记录可能不含新增检查项；tree-plant.mjs explain root 可查当前检查项清单，需要时重跑 root 更新基线`);
  }
  return body;
}

// ---------- acceptance case ----------

/** trunk 形态约束分链（实证：会话甲 core 链所有行被迫改标真机，轻量形态的收益归零）：
 *  strict（缺省，full 链各 gate）= trunk 行全部真机——trunk gate 是真机门，主干不可退让；
 *  one-real（core 链 finish）= 至少一条 trunk 行是真机，其余 trunk 行可登记轻量；
 *  表里没有 trunk 行时不加约束（core 链主干以扩表推进，无独立 trunk 行合法）。 */
function parseAcceptance({ trunkForm = "strict" } = {}) {
  const md = readDoc(DOCS.acceptance);
  if (!md) fail(`${DOCS.acceptance} 不存在`, "按 templates/acceptance.md 建立");
  const table = findTable(parseMdTables(md), ["命令", "预期", "关联"]);
  if (!table) fail("acceptance.md 里找不到「编号|场景|命令|预期|关联」表", "对照 templates/acceptance.md 的表头");
  const iId = col(table, "编号"), iScene = col(table, "场景"), iCmd = col(table, "命令"), iExp = col(table, "预期"), iTag = col(table, "关联");
  // 行列错位先拦：数据行单元格数与表头不一致时，多出的列被丢弃、缺的列读到 undefined——「并发约束」
  // 「形态」「超时」这些按列名定位的可选列整列静默失效而门禁照绿（实证：会话乙 6 列数据配 5 列表头，独占标记失效）
  const misAt = table.rows.findIndex((r) => r.length !== table.header.length);
  if (misAt >= 0) {
    const row = table.rows[misAt];
    fail(`acceptance 表第 ${misAt + 1} 行「${row[iId] ?? "?"}」列数（${row.length}）与表头（${table.header.length}）不一致`,
      "数据行的竖线数须与表头一致：单元格内容里的竖线写成 \\|，缺列补空单元格；行号按表体数据行从 1 起计");
  }
  // 「并发约束」是可选列：col 返回 −1 时整列视为没有约束，现有 acceptance.md 不用改就能继续用。
  // 单元格按分隔符切开，记号「独占」表示运行时没有其他 case 在跑，其余记号是前置 case 的编号
  const iCc = col(table, "并发约束");
  // 「形态」是可选列（缺省 = 真机）：真机 = 直跑真实宿主；轻量 = 进程内驱动/静态扫描/拦截器，
  // 判定仍须读对外可观察事实（mock 内部实现的禁止由修剪 card-07 与真机判定承担）。
  const iForm = col(table, "形态");
  // 「超时」是可选列（毫秒）：按 case 覆盖 caseTimeoutMs——实证：两场会话被 300 秒硬顶逼到收窄测试或优化探针
  const iTo = col(table, "超时");
  // 「资源」是可选列（S5）：case 依赖的独占资源键（数据库、端口、应用实例、外部账号），分隔符同并发约束——
  // 执行器按资源键串行，共享同一资源的 case 不并跑；「独占」仍是运行期无其他 case 的强约束
  const iRes = col(table, "资源");
  // 「副作用」是可选列（S6）：标了触发外部动作的 case，终裁重跑沿用最近一次通过记录并在完成证明标注，
  // 或要求 case 自带幂等保护——协议先问一条 case 的代价（实证：终裁重跑会再触发一次真实调度任务）
  const iSide = col(table, "副作用");
  const caseForms = new Set(["真机", "轻量"]);
  const cases = table.rows.map((r) => {
    const cell = iCc >= 0 ? (r[iCc] || "").trim() : "";
    const tokens = cell === "" || cell === "-" || cell === "—" ? [] : cell.split(/[,，;；\s]+/).filter(Boolean);
    const rawTo = iTo >= 0 ? (r[iTo] || "").trim() : "";
    const rawRes = iRes >= 0 ? (r[iRes] || "").trim() : "";
    const rawSide = iSide >= 0 ? (r[iSide] || "").trim() : "";
    return {
      id: r[iId], scene: iScene >= 0 ? (r[iScene] || "") : "", cmd: r[iCmd], expect: r[iExp], tag: (r[iTag] || "").toLowerCase(),
      exclusive: tokens.includes("独占"),
      after: tokens.filter((t) => t !== "独占"),
      resources: rawRes === "" || rawRes === "-" || rawRes === "—" ? [] : rawRes.split(/[,，;；\s]+/).filter(Boolean),
      sideEffect: rawSide === "" || rawSide === "-" || rawSide === "—" ? null : rawSide,
      form: iForm >= 0 && (r[iForm] || "").trim() !== "" ? (r[iForm] || "").trim() : "真机",
      timeoutMs: rawTo === "" || rawTo === "-" || rawTo === "—" ? null : Number(rawTo),
    };
  });
  const bad = cases.filter((c) => !c.id || !c.cmd || !c.expect || !c.tag);
  if (bad.length) fail(`acceptance 表存在空字段行（首个：${bad[0].id || "?"}）`, "编号/命令/预期/关联四列均必填");
  const badForm = cases.filter((c) => !caseForms.has(c.form));
  if (badForm.length) fail(`case ${badForm.map((c) => c.id).join(", ")} 的「形态」列非法`, "形态列只认 真机（直跑真实宿主）或 轻量（进程内驱动/静态扫描/拦截器，判定读对外可观察事实）；不写该列 = 真机");
  const badTo = cases.filter((c) => c.timeoutMs !== null && (!Number.isInteger(c.timeoutMs) || c.timeoutMs <= 0));
  if (badTo.length) fail(`case ${badTo.map((c) => c.id).join(", ")} 的「超时」列非法`, "写成 ≥1 的整数毫秒（如 600000 = 10 分钟）；不写或横线 = 用 .tree-plant.json 的 caseTimeoutMs（缺省 300000）");
  if (trunkForm === "strict") {
    const trunkLight = cases.filter((c) => c.tag === "trunk" && c.form === "轻量");
    if (trunkLight.length) fail(`trunk case ${trunkLight.map((c) => c.id).join(", ")} 登记为轻量`, "主干 = 真实宿主第一条端到端路径，full 链 trunk 行保持真机不可退让；轻量形态用于其余 case（回归重跑按登记形态执行，终裁仍全量重跑兜底）；core 链 finish 只要求至少一条 trunk 行真机");
  } else {
    const trunkRows = cases.filter((c) => c.tag === "trunk");
    if (trunkRows.length > 0 && trunkRows.every((c) => c.form === "轻量")) {
      fail("trunk case 全部登记为轻量", "core 链 finish 至少要一条 trunk 行是真机形态（主干 = 真实宿主第一条端到端路径）；其余 trunk 行可登记轻量");
    }
  }
  const mockish = cases.filter((c) => RUNNER_BLACKLIST.test(c.cmd));
  if (mockish.length) {
    fail(`case ${mockish.map((c) => c.id).join(", ")} 的命令是单测 runner 形态`, "验收 case 必须直跑真实宿主探针/真实二进制；单测属长叶阶段（testCommand）；mock 内部实现的禁止由修剪 card-07 对账与真机判定承担");
  }
  // 并发约束对整张表校验，先于任何阶段按关联列过滤：root 阶段就会拦下
  const constraintProblem = validateConstraints(cases);
  if (constraintProblem) fail(constraintProblem.message, constraintProblem.hint);
  return cases;
}

/** 判据循环：同步、异步两个执行器共用（逻辑与 2.4.0 相同，只是从 runCase 里抽出来） */
function verdictsOf(c, status, out) {
  const verdicts = [];
  let pass = true;
  for (const raw of c.expect.split(/[;；]/)) {
    const t = raw.trim();
    if (!t) continue;
    let ok = false;
    let note = "";
    if (t.startsWith("exit:")) {
      ok = status === Number(t.slice(5));
    } else if (t.startsWith("contains:")) {
      ok = out.includes(t.slice("contains:".length));
    } else if (t.startsWith("not-contains:")) {
      ok = !out.includes(t.slice("not-contains:".length));
    } else {
      note = "无法解析的预期判据（合法形态：exit:N / contains:S / not-contains:S）";
    }
    verdicts.push({ check: t, ok, note });
    if (!ok) pass = false;
  }
  return { verdicts, pass };
}

/** 一条 case 的记录项。字段与键序固定为这七个：终态证明、终态报告与下游都按这个形态读 results */
function resultOf(c, status, out) {
  const { verdicts, pass } = verdictsOf(c, status, out);
  return { id: c.id, cmd: c.cmd, tag: c.tag, pass, exit: status, verdicts, outputTail: out.slice(-500) };
}

/** 同步执行器（2.4.0 的 runCase）：spawnSync 阻塞到返回。模式 1 的全部 case 与独占复验都走这一个调用点。
 *  超时终止走 spawnSyncGroup（S6）：spawnSync 只杀直接子进程，组内残留交给 SIGTERM + 退出兜底 SIGKILL。
 *  返回 { result, timedOut, ms }；timedOut 区分「超时终止」与「启动失败」（两者退出码都是 null） */
function runCase(c) {
  const startedAt = Date.now();
  const res = spawnSyncGroup("sh", ["-c", c.cmd], { encoding: "utf8", timeout: c.timeoutMs ?? caseTimeoutValue(), cwd: process.cwd() });
  return {
    result: resultOf(c, res.status, `${res.stdout || ""}${res.stderr || ""}`),
    timedOut: res.error?.code === "ETIMEDOUT",
    ms: Date.now() - startedAt,
  };
}

/** 前置最终未通过、本条没有运行：沿用 pass: false，原因写进判据的 note，results 的字段与键序不变 */
function notRunResult(c, failedPrereqs) {
  return {
    id: c.id, cmd: c.cmd, tag: c.tag, pass: false, exit: null,
    verdicts: [{ check: "未执行", ok: false, note: `前置 ${failedPrereqs.join("、")} 未通过，本条未执行` }],
    outputTail: "",
  };
}

/** 终态报告的 case 行给「未执行」补上原因：它的退出码与超时终止一样是 null，不补的话读报告的人分不清 */
const notRunNote = (r) => (r.verdicts.some((v) => v.check === "未执行") ? `——${r.verdicts[0].note}` : "");

/** 并发度配置的校验结果：{ setting } 或 { problem }。setting 是 { mode, value }，problem 带 message 与 hint */
function checkCaseConcurrency() {
  try {
    return { setting: parseCaseConcurrency(readTreePlantConfig().caseConcurrency) };
  } catch (e) {
    if (!(e instanceof GateFailure)) throw e;
    return { problem: e };
  }
}

/** 阶段入口校验并发度配置：非法就退出码 1，先于单测套件、类型检查与 case 执行（core 链没有 root 拦这一道） */
function requireCaseConcurrency() {
  const checked = checkCaseConcurrency();
  if (checked.problem) fail(checked.problem.message, checked.problem.hint);
  return checked.setting;
}

/** 耗时文件 .run/timing-<阶段>.json，所有模式都写：逐条耗时、生效并发度的每次调整。
 *  它不属于门禁记录——不被任何阶段读取、不参与哈希、不入库。写不出来时忽略错误，不影响门禁结论：
 *  磁盘将满正是它可能写不出来的情形。文件名以 timing- 开头，不会落进「branch- 开头、.json 结尾」的枝记录枚举 */
function writeTiming(phase, body) {
  try {
    fs.mkdirSync(path.resolve(process.cwd(), RUN_DIR), { recursive: true });
    fs.writeFileSync(path.resolve(process.cwd(), RUN_DIR, `timing-${phase}.json`), JSON.stringify({ phase, generatedAt: new Date().toISOString(), ...body }, null, 2));
  } catch { /* 写不出来不影响门禁结论 */ }
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

/** 定时采样：每 SAMPLE_INTERVAL_MS 读一次资源喂给控制器，生效并发度变了就叫醒调度循环。
 *  上一个采样点没处理完不开始下一个。控制器不自带定时器，定时在这里。 */
function startSampling(controller, wake) {
  const sampler = createSystemSampler();
  let timer = null;
  let wakeSleep = null;
  let stopped = false;
  const loop = (async () => {
    while (!stopped && !controller.failed) {
      try {
        const before = controller.effective();
        controller.observe(await sampler(), Date.now());
        if (stopped) break;
        if (controller.effective() !== before) wake();
      } catch (e) {
        console.error(`  资源采样出错，停止采样，并发度保持不变：${e.message}`);
        break;
      }
      await new Promise((resolve) => {
        wakeSleep = resolve;
        timer = setTimeout(resolve, SAMPLE_INTERVAL_MS);
        // 采样定时器不拖住进程退出；并发轮结束时由 stop 清掉
        timer.unref();
      });
    }
  })();
  return {
    loop,
    stop() {
      stopped = true;
      clearTimeout(timer);
      wakeSleep?.();
    },
  };
}

/** 并发段的共用脚手架：自适应控制器（auto 模式）、定时采样、调整记录。
 *  实机 case 并发轮与 prune 基线预检共用一份；生效并发度变了经 setWake 登记的通知叫醒调度循环。
 *  调整记录直接推进调用方给的 adjustments 数组（采样期间的调整也要落进调用方的耗时文件）。
 *  stopSampling 可重复调用；off 保留为空操作（调用方在 finally 里调它）。
 *  中断清场统一由进程组卫生的全局信号处理器承担（SIGTERM 全部组、2 秒升级 SIGKILL、按原信号自终）——
 *  这里不再各装一份监听器：两份监听器会互相重入（重发信号各起一个升级定时器），退出语义不可预期。 */
function startConcurrencyScaffold({ mode, cap, running, onAdjust = () => {}, adjustments = [] }) {
  const controller = mode === "auto"
    ? createAdaptiveController({
      cap,
      onAdjust: (a) => {
        adjustments.push({ atMs: a.atMs, from: a.from, to: a.to, cause: a.cause });
        onAdjust(a);
      },
    })
    : null;
  const killTree = () => {
    for (const child of running) child.killTree?.();
  };
  let wake = null;
  const sampling = controller ? startSampling(controller, () => wake?.()) : null;
  let samplingStopped = false;
  return {
    adjustments,
    controller,
    setWake: (notify) => {
      wake = notify;
    },
    killTree,
    async stopSampling() {
      if (samplingStopped) return;
      samplingStopped = true;
      if (sampling) {
        sampling.stop();
        await sampling.loop;
      }
    },
    off() { /* 信号监听统一在进程组卫生的全局处理器，见模块头部 */ },
  };
}

/** 生效并发度的每次调整单独成行。读数不全导致固定为 1 的原因走标准错误：它说明这一场没有做自适应 */
function printAdjustment(a) {
  const line = {
    raise: `  并发度 ${a.from}→${a.to}（${a.cause}）`,
    lower: `  并发度 ${a.from}→${a.to}（${a.cause}）`,
    fallback: `  并发度固定为 1（${a.cause}）`,
    "disk-low": `  ${a.cause}：按并发度 1 继续`,
    "disk-recover": `  ${a.cause}：恢复并发度 ${a.to}`,
  }[a.kind];
  if (a.kind === "fallback") console.error(line);
  else console.log(line);
}

/** 阶段结论行里点名独占复验的条数。没有复验时不加字，结论行与 2.4.0 相同 */
function recheckNote(concurrency) {
  const n = concurrency?.rechecks.length ?? 0;
  if (!n) return "";
  const failed = concurrency.rechecks.filter((r) => !r.exclusive).length;
  if (!failed) return `（${n} 条 case 经独占复验通过，待标独占）`;
  return failed === n ? `（${n} 条 case 独占复验未通过）` : `（独占复验：${n - failed} 条通过，${failed} 条未通过）`;
}

/** 终态证明里的并发度摘要：只含 mode 与 cap。重跑时配置不变这一行就不变，「重跑终裁逐字节相同」的保证不受影响 */
const concurrencyLine = (c) => (c ? `- case 并发度：${c.mode === "auto" ? `自适应，上限 ${c.cap}` : `固定 ${c.cap}`}` : null);

/** 一场门禁执行 case 的总编排。caseConcurrency 写 1 时走同步执行器（没有约束的表与 2.4.0 逐字节相同，不加 concurrency 键）；
 *  其余取值走「并发轮 + 复验轮」，返回值带 concurrency（写进记录的摘要）。两种模式都写耗时文件。
 *  phase 是记录名，例如 leaf、branch-<枝名> */
async function runCases(cases, phase) {
  const setting = requireCaseConcurrency();
  const cap = setting.mode === "auto" ? AUTO_CAP : setting.value;
  const caseMs = [];
  const adjustments = [];
  if (setting.value === 1) {
    // 控制台与 2.4.0 相同：只有这一行抬头，不逐条打印
    console.log(`— 执行 ${cases.length} 条实机 case…`);
    const failed = new Set();
    const results = planOrder(cases).map((c) => {
      const blockers = c.after.filter((id) => failed.has(id));
      // 未执行的前置对它的后继同样是「最终未通过」。没有约束的表走不到这里，控制台仍与 2.4.0 相同
      if (blockers.length) {
        failed.add(c.id);
        console.log(`  ✗ ${c.id} 未执行（前置 ${blockers.join("、")} 未通过）`);
        return notRunResult(c, blockers);
      }
      const { result, ms } = runCase(c);
      caseMs.push({ id: c.id, ms, run: "main", alone: true });
      if (!result.pass) failed.add(c.id);
      return result;
    });
    writeTiming(phase, { mode: setting.mode, cap, adjustments, caseMs });
    return { results, ok: results.every((r) => r.pass) };
  }
  return runCasesRounds(cases, phase, { mode: setting.mode, cap, caseMs, adjustments });
}

/** 并发度大于 1：先并发轮，再把并发轮里未通过、且与其他 case 同时在跑过的 case 逐条单独执行一次（独占复验）。
 *  复验用同步执行器，所以复验的结果就是 2.4.0 对这一条 case 的裁决：复验通过即判通过，并点名要求给它标 独占 或补前置。 */
async function runCasesRounds(cases, phase, { mode, cap, caseMs, adjustments }) {
  const total = cases.length;
  const index = new Map(cases.map((c, i) => [c.id, i]));
  const running = new Set();
  const rechecks = [];
  const mainRuns = new Map();
  let settled = 0;
  let timeouts = 0;
  // 方括号里的计数是已到终态的 case 数；未通过的行带退出码。判据明细与输出尾部在记录里
  const line = (mark, id, ms, note) => console.log(`  [${String(settled).padStart(String(total).length)}/${total}] ${mark} ${id} ${ms === null ? "" : seconds(ms)}${note}`);
  console.log(`— 执行 ${total} 条实机 case（${mode === "auto" ? `并发度自适应：上限 ${cap}，起步 1` : `并发度固定 ${cap}`}）…`);
  const scaffold = startConcurrencyScaffold({ mode, cap, running, onAdjust: printAdjustment, adjustments });
  const { controller } = scaffold;

  // 监听只装在并发轮，finally 里摘掉：复验轮用 2.4.0 的同步执行器，spawnSync 阻塞期间装着监听，
  // 收到的信号不会触发处理函数，门禁要等这条 case 跑完才退——摘掉监听则与 2.4.0 相同，立即被信号终止

  let main;
  try {
    main = await runConcurrent(cases, {
      exec: async (c) => {
        const startedAt = Date.now();
        const res = await runCommand(c.cmd, { timeoutMs: c.timeoutMs ?? caseTimeoutValue(), cwd: process.cwd(), running });
        return { result: resultOf(c, res.status, `${res.stdout}${res.stderr}`), timedOut: res.timedOut, ms: Date.now() - startedAt };
      },
      limit: () => (controller ? controller.effective() : cap),
      subscribe: (notify) => {
        scaffold.setWake(notify);
        return () => {
          scaffold.setWake(null);
        };
      },
      onEvent: (ev) => {
        if (ev.type === "roundEnd") {
          console.log(`— 并发轮结束：${ev.settled} 条已到终态，${ev.pending} 条转入独占复验…`);
          return;
        }
        // 方括号里的计数是已到终态的 case 数
        if (ev.type === "skipped") {
          settled = ev.settled;
          line("✗", ev.id, null, `未执行（前置 ${ev.blockedBy.join("、")} 未通过）`);
          return;
        }
        caseMs.push({ id: ev.id, ms: ev.ms, run: "main", alone: ev.alone });
        if (ev.timedOut) timeouts += 1;
        if (ev.recheck) {
          // 待复验的 case 还没到终态：红项行不带计数
          mainRuns.set(ev.id, ev.result);
          console.log(`  ✗ ${ev.id} ${seconds(ev.ms)}（exit ${ev.result.exit}，待独占复验）`);
          return;
        }
        settled = ev.settled;
        line(ev.result.pass ? "✓" : "✗", ev.id, ev.ms, ev.result.pass ? "" : `（exit ${ev.result.exit}${ev.timedOut ? "，超时终止" : ""}）`);
      },
    });
  } catch (e) {
    // 并发轮里抛错时别的 case 可能还在跑：退出前先清掉在跑的进程树
    scaffold.killTree();
    // 调度停滞的修复提示要求把耗时文件一起报告：出错时也把已经收集到的部分落盘
    writeTiming(phase, { mode, cap, adjustments, caseMs });
    throw e;
  } finally {
    // 采样循环在并发轮结束时停掉；门禁进程能在写出结论后退出的前提是没有留下定时器
    await scaffold.stopSampling();
    scaffold.off();
  }

  const results = main.results.slice();
  // 未执行的原因点名直接的前置：前置自己也是未执行时同样算（它的结果可能还没填进 results，所以连同 skipped 一起看）
  const skipped = new Set(main.skipped);
  const blockersOf = (c) => c.after.filter((id) => {
    const j = index.get(id);
    return skipped.has(j) || Boolean(results[j] && !results[j].pass);
  });
  for (const i of main.skipped) results[i] = notRunResult(cases[i], blockersOf(cases[i]));
  const failed = new Set(results.filter((r) => r && !r.pass).map((r) => r.id));
  const recheckIds = new Set(main.pending.map((i) => cases[i].id));

  // 复验轮：待复验的 case 与被它们挡住的后继 case 放在一起逐条同步执行。没有并发，不会产生新的待复验
  for (const c of planOrder([...main.pending, ...main.blocked].map((i) => cases[i]))) {
    const blockers = c.after.filter((id) => failed.has(id));
    settled += 1;
    if (blockers.length) {
      results[index.get(c.id)] = notRunResult(c, blockers);
      line("✗", c.id, null, `未执行（前置 ${blockers.join("、")} 未通过）`);
      continue;
    }
    const { result, timedOut, ms } = runCase(c);
    results[index.get(c.id)] = result;
    caseMs.push({ id: c.id, ms, run: "recheck", alone: true });
    if (timedOut) timeouts += 1;
    // 复验未通过 = 前置最终未通过：排在后面的后继记「未执行」
    if (!result.pass) failed.add(c.id);
    const isRecheck = recheckIds.has(c.id);
    if (isRecheck) {
      const first = mainRuns.get(c.id);
      rechecks.push({ id: c.id, exclusive: result.pass, mainExit: first.exit, mainFailed: first.verdicts.filter((v) => !v.ok).map((v) => v.check) });
      // 复验通过后的提示必须给出下一步动作
      if (result.pass) {
        console.error(`  ！case ${c.id} 并发下未通过、单独运行通过：在 acceptance.md 的「并发约束」列给它写 独占，或补前置`);
      }
    }
    const note = isRecheck
      ? `（独占复验${result.pass ? "" : `未通过${timedOut ? "：超时终止" : ""}`}）`
      : (result.pass ? "" : `（exit ${result.exit}${timedOut ? "，超时终止" : ""}）`);
    line(result.pass ? "✓" : "✗", c.id, ms, note);
  }

  const concurrency = {
    mode, cap, peak: main.peak,
    downshifts: controller ? controller.downshifts : 0,
    fallback: controller ? controller.fallback : null,
    timeouts,
    rechecks,
  };
  writeTiming(phase, { mode, cap, adjustments, caseMs });
  return { results, ok: results.every((r) => r.pass), concurrency };
}

// ---------- 树形拆分声明（M3：范围核对 = 任务根 + 禁改路径） ----------

/** 清单项剥离包裹符号（反引号 / 单双引号 / 「」）再按字面匹配——实证（会话甲）：清单写成
 *  `- \`src/core/\`` 时反引号留在清单项里，整张清单不匹配，改动全判越界 */
function unwrapAllowItem(s) {
  return s.replace(/^[`'"「\s]+/, "").replace(/[`'"」\s]+$/, "").trim();
}

/** 设计文档树形拆分节里的「- 路径」清单。primaryRe 命中「任务根」，legacyRe 兼容旧名「主干文件清单」
 *  （存量仓库不用先改文档标题才能过门禁；两张表的内容语义相同） */
function parseDesignList(primaryLabel, legacyLabel = null) {
  const md = readDoc(DOCS.design);
  const sec = md ? md.split(/(^|\n)#{1,3}\s.*(?:树形|拆分)/)[2] || "" : "";
  // 清单正文到下一张表、下一级标题或另一张清单标签为止——任务根与禁改路径两张清单相邻时不互相吞并
  const listRe = (label) => new RegExp(`${label}[^\n]*\n([\\s\\S]*?)(\n\\s*\\||\n#{1,3}\\s|\n任务根|\n禁改路径|$)`);
  const hit = sec.match(listRe(primaryLabel)) ?? (legacyLabel ? sec.match(listRe(legacyLabel)) : null);
  return hit ? (hit[1].match(/^\s*-\s+(\S+)/gm) || []).map((s) => unwrapAllowItem(s.replace(/^\s*-\s+/, "").trim())).filter(Boolean) : [];
}

/** 任务根：允许改动的目录（以 / 结尾）或文件。逐枝文件清单退役——它在真实项目里有三种结局：
 *  并行开发死锁、合并后无出口、事后补跑空转（P5）；任务根把预测粒度放到稳定的目录层级 */
const parseTaskRoots = () => parseDesignList("任务根", "主干文件清单");

/** 禁改路径：本任务不得触碰的路径（安全约束，与「允许改什么」分开声明）。可缺省 */
const parseForbiddenPaths = () => parseDesignList("禁改路径");

/** 禁改声明位是否在场：声明可以留空（本任务没有禁改约束），但声明位不能省——
 *  「没有约束」与「忘了声明」是两句话 */
function hasForbiddenDeclaration() {
  const md = readDoc(DOCS.design);
  const sec = md ? md.split(/(^|\n)#{1,3}\s.*(?:树形|拆分)/)[2] || "" : "";
  return /禁改路径/.test(sec);
}

/** 事实核查「环境盘点」里登记的「新增测试或探针文件须登记清单」文件（S4）：这些登记文件
 *  本身会被本运行写入，自动视为任务根内 */
function parseEnvRegistryFiles() {
  const fc = readDoc(DOCS.factCheck);
  if (!fc) return [];
  const sec = mdSection(fc, /^ ?#{1,4}\s*环境盘点/);
  if (sec === null) return [];
  const table = parseMdTables(sec).find((t) => col(t, "项") >= 0 && col(t, "内容") >= 0);
  if (!table) return [];
  const row = table.rows.find((r) => /登记/.test((r[col(table, "项")] ?? "")));
  if (!row) return [];
  // 登记清单文件是「带斜杠 + 已知扩展名」的路径形态；取词按分隔符切（破折号、括号、顿号都算分隔），
  // 说明文字与路径同格时只捡出路径
  const tokens = (row[col(table, "内容")] || "").split(/[\s，,；;：:（）()、—]+/).filter(Boolean);
  return tokens.filter((t) => t.includes("/") && /\.(json|md|ya?ml|csv|ts|js|mjs|cjs|py|sh|html|css)$/.test(t));
}

/** 自动任务根：运行配置、运行目录、.gitignore（.run/ 入忽略清单是协议自身的义务）。
 *  环境盘点登记的清单文件也在内。改动落在这些路径不算越界，无须逐个写进任务根 */
function autoRoots() {
  return [...new Set([CONFIG_FILE, ".tree-plant/", ".gitignore", `${RUN_DIR}/`, ...parseEnvRegistryFiles()])].filter(Boolean);
}

/** 范围核对（M3）：判定只有两条——改动落在任务根之外红；触碰禁改路径红。
 *  baseCommit 传 root 基线：全部枝共用一个基线，「最近通过枝提交」起点退役，枝不改干的
 *  机器核对改由主干 case 回归承担（leaf 与 harvest 全量回归）。 */
function scopeProblems(baseCommit) {
  const changed = changedPaths(baseCommit);
  const roots = [...new Set([...parseTaskRoots(), ...autoRoots()])];
  const outside = pathsWithin(changed, roots);
  const forbidden = parseForbiddenPaths();
  const hitForbidden = changed.filter((p) => forbidden.some((f) => (f.endsWith("/") ? p.startsWith(f) : p === f)));
  return { outside, hitForbidden };
}

// ---------- root 静态检查（root 与 harvest 复用） ----------

/** 占位列值：空、各种横线、「无」「待定」及其英文缩写。占位不等于填了，两张表共用这一口径 */
const PLACEHOLDER_CELL = /^(—|–|-|无|n\/a|tbd|待定)?$/i;

/** 显式不做表定位：3.0.0 起第三列叫「题目提及」（题面→题目，用语裁决）；旧名「题面提及」兼容读取。
 *  表头只有 项/理由 两列的旧表也认（该列缺席时只核重审触发） */
function findExclTable(tables) {
  return tables.find((t) => col(t, "项") >= 0 && col(t, "理由") >= 0 && (col(t, "题目提及") >= 0 || col(t, "题面提及") >= 0))
    ?? tables.find((t) => col(t, "项") >= 0 && col(t, "理由") >= 0 && col(t, "重审触发") >= 0)
    ?? null;
}

function rootStaticChecks() {
  const checks = [];
  const push = (name, pass, detail = "") => checks.push({ name, pass, detail });

  // 并发约束写错在 root 就拦下，并发度配置值写错也应当在 root 拦下
  const concurrency = checkCaseConcurrency();
  push("caseConcurrency 取值合法", !concurrency.problem, concurrency.problem ? `${concurrency.problem.message}——${concurrency.problem.hint}` : "");

  // 超时配置与并发度配置同口径：值写错 root 记红；执行 case 的阶段用到时也会拦（core 链没有 root）
  const timeout = checkCaseTimeout();
  push("caseTimeoutMs 取值合法", !timeout.problem, timeout.problem ? `${timeout.problem.message}——${timeout.problem.hint}` : "");
  const testTimeout = (() => {
    try {
      return { value: testTimeoutValue() };
    } catch (e) {
      if (!(e instanceof GateFailure)) throw e;
      return { problem: e };
    }
  })();
  push("testTimeoutMs 取值合法", !testTimeout.problem, testTimeout.problem ? `${testTimeout.problem.message}——${testTimeout.problem.hint}` : "");

  // 深评角色必须配置（M1）：深评环节的价值在输入隔离与判断独立，宿主自任两样都丢——
  // 两个真实会话对旧条款解读相反，一个全程宿主自任（宿主自己就是低档位），另一个靠临场改配置
  push("subagentRoles.deepReview 已配置", subagentRolesProblem() === null, subagentRolesProblem() ?? "");

  for (const rel of Object.values(DOCS)) {
    push(`文档在场 ${rel}`, readDoc(rel) !== null);
  }
  let cases = [];
  const design = readDoc(DOCS.design);
  if (design) {
    const secs = {
      背景与目标: /(^|\n)#{1,3}\s.*背景/.test(design),
      验收: /(^|\n)#{1,3}\s.*验收/.test(design),
      树形拆分: /(^|\n)#{1,3}\s.*(树形|拆分)/.test(design),
      非功能: /(^|\n)#{1,3}\s.*非功能/.test(design),
    };
    for (const [k, ok] of Object.entries(secs)) push(`设计文档章节「${k}」`, ok);
    const secAcc = design.split(/(^|\n)#{1,3}\s.*验收/)[2] || "";
    push("验收节含特点与指针", /acceptance\.md/.test(secAcc) && secAcc.trim().length > 20, "验收节需 1–2 行本次验收重点并指向 acceptance.md");
    push("任务根清单存在（≥1 项）", parseTaskRoots().length >= 1, "树形拆分节需「任务根：」加 `- 路径` 列表（目录以 / 结尾）——范围核对判两条：改动落在任务根之外红、触碰禁改路径红；逐枝文件清单已退役（并行开发死锁、合并无出口、事后补跑空转）。旧名「主干文件清单」兼容读取");
    push("禁改路径清单已声明", hasForbiddenDeclaration(), "树形拆分节写「禁改路径：」加 `- 路径` 列表（触碰即红）；本任务没有禁改约束时写「禁改路径：（无）」一行——声明位必须在，安全约束与「允许改什么」分开说");
    // 方案对比表必答项（历史实证：sv15 列出快照隔离方案按功能理由否弃，「物理复制到仓库之外」从未进候选；
    // 三场对比表都没有「保护范围取自哪里、对手能不能改写它」这一项）——没有这一行的对比不成立
    const cmpTables = parseMdTables(design).filter((t) => t.header.some((h) => h.replace(/\s+/g, "").includes("方案")));
    push("设计文档含方案对比表（候选逐行对比）", cmpTables.length > 0, "按 templates/design.md 的「### 方案对比」小节写对比表：候选方案 | 核心机制 | 保护范围来源 | 取舍，2–3 个候选逐行对比");
    for (const t of cmpTables) {
      const iSrc = col(t, "保护范围来源");
      push("方案对比表含「保护范围来源」必答列", iSrc >= 0, "每个候选必答：保护范围的来源取自哪里、实验命令能不能改写它——没有这一行的对比不成立（示例：物理快照仓库，工具自有副本，实验命令改写不到——不可改写）");
      if (iSrc >= 0) {
        // S1：关键词核对换事实核对——旧规则要求格子含「改写/可写」字样，宿主把词写进格子就过，
        // 文档没有变得更真。新规则：非占位即过；格子里的文件引用（出处）解析得到才算引用
        const blankRows = [];
        const refProblems = [];
        for (const r of t.rows) {
          const v = (r[iSrc] ?? "").trim();
          if (!v || PLACEHOLDER_CELL.test(v)) blankRows.push(r);
          else for (const p of writtenRefProblems(v)) refProblems.push(`${(r[0] || "?")}: ${p}`);
        }
        push("方案对比表逐行回答保护范围来源（非占位）", blankRows.length === 0, `候选行的「保护范围来源」列须写来源取自哪里、实验命令能不能改写它；空缺候选：${blankRows.map((r) => (r[0] || "?")).join("、") || "无"}`);
        push("方案对比表保护范围来源引用可解析", refProblems.length === 0, refProblems.join("; "));
      }
    }
  }

  try {
    cases = parseAcceptance();
    push("acceptance case ≥ 1", cases.length >= 1);
  } catch (e) {
    push("acceptance 表可解析", false, e.message.split("\n")[0]);
    cases = [];
  }

  if (design) {
    // 目标清单表：列名形态可能有后缀（如「来源原句（逐字）」），按列名前缀宽松定位
    const goal = parseMdTables(design).find((t) => {
      const norm = t.header.map((h) => h.replace(/\s+/g, "").toLowerCase());
      return norm.includes("编号") && norm.includes("目标") && norm.some((h) => h.startsWith("来源原句") || h.startsWith("题面原句"));
    });
    if (goal) {
      const iC = col(goal, "case/落点");
      push("目标清单含「case/落点」列", iC >= 0, "目标清单表加「case/落点」列（覆盖该目标的 acceptance 编号，或「不可机验：理由」）——没有 case 的目标=没验证过的目标");
      // 验收锚（M6）：这条目标的判定依据来自哪个外部产物——验收不由实现者给自己出卷。
      // 实证：root 与 trunk 全绿，用户一眼看出 13 处不符——验收只量了高度，没有量长相
      const iA = col(goal, "验收锚");
      push("目标清单含「验收锚」列", iA >= 0, "目标清单表加「验收锚」列：判定依据来自哪个外部产物（来源原句 / 原型文件与元素 / 规格章节 / 样例输入输出）；外观与体验类目标的锚须指向基准产物（原型的样式值、截图基线文件），对应 case 须引用同一基准文件");
      const caseById = new Map(cases.map((c) => [c.id, c]));
      if (iC >= 0) {
        const goalIds = new Set(cases.map((c) => c.id));
        for (const r of goal.rows) {
          const cell = (r[iC] || "").trim();
          if (!cell) {
            push(`目标行 case 覆盖（${r[0] || "?"}）`, false, "目标无 case 落点；确不可机验写「不可机验：理由」");
            continue;
          }
          if (/^不可机验/.test(cell)) continue;
          const refs = cell.split(/[,，/、\s]+/).filter(Boolean);
          const missing = refs.filter((x) => !goalIds.has(x));
          if (missing.length) push(`目标行 case 覆盖（${r[0] || "?"}）`, false, `引用了不存在的 case：${missing.join(",")}`);
        }
      }
      if (iA >= 0) {
        // 外观锚的识别来自 D1 自己的声明（锚写「原型/截图/基准产物/视觉/样式」+ 文件引用）——
        // 门禁不猜哪条目标是外观类，只核声明与 case 的一致性
        const APPEARANCE_RE = /原型|截图|基准产物|视觉|样式/;
        for (const r of goal.rows) {
          const id = (r[0] || "?").trim();
          const anchor = (r[iA] ?? "").trim();
          if (!anchor || PLACEHOLDER_CELL.test(anchor)) {
            push(`目标行验收锚非占位（${id}）`, false, "验收锚写判定依据的外部产物：来源原句 / 原型文件与元素 / 规格章节 / 样例输入输出——占位不通过");
            continue;
          }
          const anchorRefs = extractRefs(anchor);
          for (const p of writtenRefProblems(anchor)) push(`目标行验收锚可解析（${id}）`, false, p);
          const covering = (r[iC] || "").split(/[,，/、\s]+/).filter((x) => caseById.has(x));
          if (APPEARANCE_RE.test(anchor) && anchorRefs.length > 0) {
            const cited = covering.map((cid) => `${caseById.get(cid).cmd} ${caseById.get(cid).expect}`).join("\n");
            const anchorBasenames = anchorRefs.map((ref) => path.posix.basename(ref.file.replaceAll("\\", "/")));
            const uncovered = covering.filter((cid) => {
              const c = caseById.get(cid);
              const haystack = `${c.scene} ${c.cmd} ${c.expect}`;
              return !anchorRefs.some((ref) => haystack.includes(ref.file) || anchorBasenames.some((b) => b.length > 1 && haystack.includes(b)));
            });
            if (covering.length === 0) {
              push(`外观目标 case 引用基准产物（${id}）`, false, "验收锚指向基准产物（原型/截图）但目标没有可机验 case——外观与体验类目标的 case 必须对照基准产物取值，不得只量尺寸；确不可机验写「不可机验：理由」并登记人工验收点");
            } else if (uncovered.length) {
              push(`外观目标 case 引用基准产物（${id}）`, false, `case ${uncovered.join("、")} 的场景/预期没有引用验收锚的基准文件（${anchorBasenames.join("、")}）——外观类 case 对照基准产物取值（原型的样式值、截图基线），不得只量尺寸`);
            }
          }
        }
      }
    }
    // 用户可见结果清单（M6）：交付物里用户直接看到的每一处一行，每行指向 case 或「人工验收点」——
    // 主干验收点与收获报告的人工验收点一节都从这张表取
    const visSec = mdSection(design, /^ ?#{1,4}\s*用户可见结果清单/);
    push("设计文档章节「用户可见结果清单」", visSec !== null, "按 templates/design.md 补「### 用户可见结果清单」表：交付物里用户直接看到的每一处（界面、命令输出、生成文件）一行，每行指向覆盖它的 case 编号或「人工验收点」");
    if (visSec !== null) {
      const visTable = parseMdTables(visSec).find((t) => col(t, "可见结果") >= 0 && col(t, "case/人工验收点") >= 0);
      push("用户可见结果清单表（可见结果/case·人工验收点）", !!visTable, "表头：可见结果 | 形态 | case/人工验收点——用户直接看到的每一处一行");
      if (visTable) {
        const iSpot = col(visTable, "可见结果"), iWhere = col(visTable, "case/人工验收点");
        const ids = new Set(cases.map((c) => c.id));
        if (visTable.rows.length === 0) push("用户可见结果清单 ≥1 行", false, "交付物里用户直接看到的每一处一行；完全没有用户可见结果时写一行「不适用」加理由");
        for (const r of visTable.rows) {
          const spot = (r[iSpot] || "").trim();
          const where = (r[iWhere] || "").trim();
          const at = spot || "?";
          if (/^不适用/.test(spot)) continue;
          if (!spot || PLACEHOLDER_CELL.test(spot)) {
            push(`用户可见结果行非占位（${at}）`, false, "写用户直接看到的那一处（界面 / 命令输出 / 生成文件），占位不通过");
            continue;
          }
          if (!where || PLACEHOLDER_CELL.test(where)) {
            push(`用户可见结果行有落点（${at}）`, false, "该行写覆盖它的 case 编号，或写「人工验收点：<怎么核对>」——两样都没有 = 用户看得到但没人验");
            continue;
          }
          if (!where.includes("人工验收点")) {
            const missing = [...new Set(where.split(/[,，/、\s]+/).filter(Boolean))].filter((tok) => !ids.has(tok));
            if (missing.length) {
              push(`用户可见结果行落点可解析（${at}）`, false, `落点「${where}」引用了不存在的 case：${missing.join("、")}——写真实 case 编号，或写「人工验收点：<怎么核对>」`);
            }
          }
        }
      }
    }
    const excl = findExclTable(parseMdTables(design));
    if (excl) {
      const iR = col(excl, "重审触发");
      push("显式不做表含「重审触发」列", iR >= 0, "每个不做项写何时必须重审（具体信号，如「存储超 X MB」「题面边界变化时」；整理/过期类通道附增长量级）");
      if (iR >= 0) {
        for (const r of excl.rows) {
          const v = (r[iR] || "").trim();
          if (PLACEHOLDER_CELL.test(v)) {
            push(`重审触发非占位（${r[0] || "?"}）`, false, "写具体重审信号，占位值不通过");
          }
        }
      }
    }
    // 开关/标记/锁类对象的每个转移都要有处置落点（case 覆盖、登记或裁决请求）。落点写成表，gate 才能逐行核对：
    // 小节缺席、空列、占位、处置既无 case 编号也无登记或裁决，都在这里转红，不留到修剪阶段靠人发现。
    const swSec = mdSection(design, /^ ?#{1,4}\s*开关与状态转移/);
    push("设计文档章节「开关与状态转移」", swSec !== null, "按 templates/design.md 补「### 开关与状态转移」小节与七列表（对象/状态/动作/通道/会话边界/判定输入清单/处置）；任务不涉及开关时写一行「不适用」加理由");
    if (swSec !== null) {
      const swCols = ["对象", "状态", "动作", "通道", "会话边界", "判定输入清单", "处置"];
      // 按对象类别拆成几张表是自然写法：小节里每一张含七列的表都核，不能只核第一张
      const swTables = parseMdTables(swSec).filter((t) => swCols.every((c) => col(t, c) >= 0));
      push("开关与状态转移表七列在场（对象/状态/动作/通道/会话边界/判定输入清单/处置）", swTables.length > 0, "表头逐列写：对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置");
      const swRows = swTables.flatMap((t, ti) => t.rows.map((r, i) => ({
        t,
        cells: swCols.map((c) => (r[col(t, c)] ?? "").trim()),
        at: `${swTables.length > 1 ? `表 ${ti + 1} ` : ""}第 ${i + 1} 行「${(r[col(t, "对象")] ?? "").trim() || "?"}」`,
      })));
      if (swTables.length > 0) push("开关与状态转移表 ≥1 行", swRows.length > 0, "每个开关/标记/锁的每个转移写一行；任务不涉及开关时写一行「不适用」加理由");
      const caseIds = cases.map((c) => c.id);
      const shapes = new Set(caseIds.map(idShape));
      // 判定输入来源四分类：来源含共享可变状态的输入就是对手入口（对手可写的还有 git index、忽略规则、HEAD、工作树文件）
      const SOURCE_CLASSES = ["不可变对象", "工具自有且已校验的副本", "工具内存态", "共享可变状态"];
      for (const { cells, at } of swRows) {
        const blank = swCols.filter((_, x) => !cells[x]);
        if (blank.length) {
          push(`开关与状态转移表行七列非空（${at}）`, false, `空列：${blank.join("/")}——七列都要填；该列确实没有对应内容时写明原因，不留空`);
          continue;
        }
        // 「对象」列写「不适用」的行声明本任务没有开关类对象，没有转移可处置，七列非空即过
        if (/^不适用/.test(cells[0])) continue;
        // 判定输入清单列的「—」是登记过的非保护行记号（开关/失败句行不判保护），不算占位；其余列照旧按占位拦
        const placeholders = swCols.filter((_, x) => !(swCols[x] === "判定输入清单" && cells[x] === "—") && PLACEHOLDER_CELL.test(cells[x]));
        if (placeholders.length) {
          push(`开关与状态转移表行非占位（${at}）`, false, `占位列：${placeholders.join("/")}——真实转移行每列写具体内容；该列确实没有对应内容时写明原因，占位值只有「不适用」行与判定输入清单列的「—」（非保护行）可用`);
          // 处置列本身是占位时已由上面点名，不再按「没有 case 编号或登记」叠报同一列
          if (placeholders.includes("处置")) continue;
        }
        const iDim = swCols.indexOf("判定输入清单");
        const disposition = cells[swCols.indexOf("处置")];
        const isProtection = cells[iDim] !== "—";
        if (isProtection) {
          // 保护行（题面无条件保护句）判定输入清单必答：每个状态标注来源四分类
          if (!SOURCE_CLASSES.some((k) => cells[iDim].includes(k))) {
            push(`保护行判定输入含来源四分类（${at}）`, false, `判定输入清单列写这条保护判定读取哪些状态，每个状态标注来源四分类之一：${SOURCE_CLASSES.join(" / ")}——示例：判定输入：受保护文件清单与 index 内容（共享可变状态）`);
          }
          if (cells[iDim].includes("共享可变状态") && extractRefs(cells[iDim]).length === 0) {
            push(`保护行对手入口附动作出处（${at}）`, false, "来源含共享可变状态的输入是对手入口：行内写明对手通过哪些动作能改写它（如 git add、git add -N、update-index --add、改写忽略规则来源），动作清单带平台文档出处（文件:行号，沿用事实核查粘贴原文的做法）");
          }
        }
        // 「登记」之后的文字是登记理由，里面的编号不按 case 引用核对；否定式（未 / 不 / 无 / 尚 + 登记）不算登记
        const registeredAt = disposition.search(/(?<![未不无尚])登记/);
        // 保护行没有「登记取舍」出口：一档二档必须落到验收 case；三档与读法写「裁决请求」，标记给用户/评分方裁决
        const adjudication = isProtection && /裁决/.test(disposition);
        if (adjudication) continue;
        const cited = registeredAt < 0 ? disposition : disposition.slice(0, registeredAt);
        const unknown = [...new Set(cited.split(/[^A-Za-z0-9_-]+/))]
          .filter((tok) => /[A-Za-z]/.test(tok) && shapes.has(idShape(tok)) && !caseIds.includes(tok));
        if (unknown.length) {
          push(`开关与状态转移表行处置指向 case 或登记（${at}）`, false, `处置列「${disposition}」引用了不存在的 case：${unknown.join("、")}——改成 acceptance.md 里真实存在的编号，或改写「登记：理由」`);
        } else if (registeredAt < 0 && !caseIds.some((id) => citesId(cited, id))) {
          push(`开关与状态转移表行处置指向 case 或登记（${at}）`, false, isProtection
            ? `处置列「${disposition}」既没有 acceptance case 编号也不是「裁决请求」——保护行没有「登记取舍」出口：一档（工具自己的破坏性操作不碰受保护对象）与二档（保证不了一档时动作拒绝并报错）写覆盖该行的 case 编号；三档（对手破坏了的受保护对象恢复原样）与受保护范围读法写「裁决请求：选定读法 + 代价 + 反例」`
            : `处置列「${disposition}」既没有 acceptance case 编号也没有「登记」——写覆盖该转移的 case 编号，或写「登记：理由」；任务不涉及开关时整行写「不适用」（对象列以「不适用」开头）加理由`);
        }
        if (isProtection && registeredAt >= 0) {
          push(`保护行处置无登记出口（${at}）`, false, "一档（工具自己的破坏性操作不碰受保护对象）与二档（保证不了一档时动作拒绝并报错）没有登记出口，必须落到验收 case；三档与受保护范围读法改写「裁决请求：选定读法 + 代价 + 反例」，交用户/评分方裁决，不自动放行——处置列的「登记取舍」不成立");
        }
      }
    }
    // 「纯 JS 交付面须登记类型层放弃」检查已删（S1）：关键词类核对逼宿主改文档不改事实，
    // 类型检查以项目自己的入口为准（typecheckCommand / hasTypeScript 的既有类型门不受影响）
  }

  const fc = readDoc(DOCS.factCheck);
  if (fc) {
    const tables = parseMdTables(fc);
    const tri = findTable(tables, ["论据", "分类", "证据"]);
    push("论据三分类表在场", !!tri);
    const riskSection = fc.split(/(^|\n)#{1,3}\s.*(?:未核实风险)/)[2] || "";
    if (tri) {
      const iCls = col(tri, "分类"), iEv = col(tri, "证据"), iNote = col(tri, "说明");
      const invalid = tri.rows.filter((r) => !["事实", "推断", "虚构"].includes(r[iCls]));
      push("分类值合法（事实/推断/虚构）", invalid.length === 0, invalid.map((r) => r.join("|")).slice(0, 2).join(" ; "));
      let prevRefs = null;
      for (const r of tri.rows) {
        const id = r[0] || "?";
        if (r[iCls] === "事实") {
          // S1：「出处同上一行」允许，解析时继承上一行的引用——实证：宿主为过门禁让每个格子重复抄同一引用
          const cell = (r[iEv] || "").trim();
          const sameAsPrev = /^\s*出处?\s*同上一行\s*$/.test(cell);
          const refs = sameAsPrev ? (prevRefs ?? []) : extractRefs(cell);
          let probs;
          if (sameAsPrev && (prevRefs ?? []).length === 0) probs = ["写了「出处同上一行」，但上一行没有可继承的引用——上一行先写 文件:行号 证据"];
          else if (!sameAsPrev && refs.length === 0) probs = ["证据列没有可解析的 文件:行号 或探针输出引用（同一出处的相邻行可写「出处同上一行」）"];
          else probs = writtenRefProblems(cell, refs);
          if (probs.length) push(`事实论据证据可解析（${id}）`, false, probs.join("; "));
          if (!sameAsPrev && refs.length) prevRefs = refs;
        }
        // S1：「作废」字样核对换成处置非占位——写「作废」两个字过门禁不等于真的删了依赖分支
        if (r[iCls] === "虚构") {
          const ev = (r[iEv] || "").trim();
          const note = iNote >= 0 ? (r[iNote] || "").trim() : "";
          if ((!ev || PLACEHOLDER_CELL.test(ev)) && (!note || PLACEHOLDER_CELL.test(note))) {
            push(`虚构行处置非占位（${id}）`, false, "虚构行写明处置：依赖它的方案分支删了哪些（证据或说明列），占位不通过");
          }
        }
        if (r[iCls] === "推断" && !riskSection.includes(id)) {
          push(`推断论据已登记未核实风险（${id}）`, false, "推断行的编号须出现在「未核实风险」节，否则升级为事实");
        }
      }
    }
    const iface = findTable(tables, ["接口", "依据", "case"]);
    push("外部接口核实表在场", !!iface);
    if (iface) {
      const iEv = col(iface, "依据"), iCase = col(iface, "case");
      const ids = new Set(cases.map((c) => c.id));
      for (const r of iface.rows) {
        const probs = verifyRefs(r[iEv]);
        if (probs.length) push(`接口依据可解析（${r[0] || "?"}）`, false, probs.join("; "));
        const refs = (r[iCase] || "").split(/[,，/、\s]+/).filter(Boolean);
        const missing = refs.filter((x) => !ids.has(x));
        if (missing.length) push(`接口行 case 覆盖（${r[0] || "?"}）`, false, `引用了不存在的 case：${missing.join(",")}`);
        if (refs.length === 0) push(`接口行 case 覆盖（${r[0] || "?"}）`, false, "该接口没有任何 case 覆盖——没有 case 的接口=没验证过的接口");
      }
    }
    // 环境盘点（S4）：扎根第 0 步盘点项目既有验证入口，四行进环境论据簇——
    // 实证：会话乙每次提交过两套门禁、口径不一，还自建了项目已有的装配脚本
    const envSec = mdSection(fc, /^ ?#{1,4}\s*环境盘点/);
    push("事实核查章节「环境盘点」", envSec !== null, "按 templates/fact-check.md 补「## 环境盘点」表：测试入口 / 类型检查入口 / 真机验证入口 / 新增测试或探针文件须登记的清单，四行逐项写项目既有入口——复用项目入口，不叠第二套门禁");
    if (envSec !== null) {
      const envTable = parseMdTables(envSec).find((t) => col(t, "项") >= 0 && col(t, "内容") >= 0);
      push("环境盘点表（项/内容）在场", !!envTable, "表头：项 | 内容 | 依据——四行逐项写项目既有入口");
      if (envTable) {
        const iItem = col(envTable, "项"), iContent = col(envTable, "内容");
        const envRow = (name) => envTable.rows.find((r) => (r[iItem] || "").includes(name));
        const envValue = (name) => {
          const row = envRow(name);
          return row ? (row[iContent] || "").trim() : "";
        };
        for (const name of ["测试入口", "类型检查入口", "真机验证入口"]) {
          const v = envValue(name);
          push(`环境盘点行「${name}」非占位`, !!v && !PLACEHOLDER_CELL.test(v), "写项目既有入口的命令与出处（文件:行号）；任务仓确实没有该入口时写「无——理由」，占位不通过");
        }
        const registry = envValue("登记清单");
        push(`环境盘点行「登记清单」非占位`, !!registry && !PLACEHOLDER_CELL.test(registry), "写新增测试或探针文件必须登记的清单文件路径（如 e2e 映射表）；没有这类约束写「无——理由」——登记文件在 root 时自动计入任务根，改动它不算越界");
      }
    }
  }

  const api = readDoc(DOCS.api);
  if (api) {
    const need = ["命令", "工具", "配置", "存储", "挂点"];
    const hit = need.filter((k) => api.includes(k));
    push(`API 文档覆盖 ≥3 类表面（现 ${hit.length}/5：${hit.join("/")}）`, hit.length >= 3, "不适用的类目保留小节标题并写「不适用：理由」");
    const storageSec = api.split(/(^|\n)#{1,3}\s.*存储/)[2] || "";
    if (storageSec && !/不适用/.test(storageSec.slice(0, 300)) && design) {
      const dTables = parseMdTables(design);
      // 处置按内容二选一（D3g 实测：只查关键词时，一句含关键词的话没有迁移实现也没有代价登记就能过）——
      // 出口一 = 声明了迁移实现（迁移逻辑/自动迁移/带版本字段/兼容读旧格式），出口二 = 显式不迁移并给出代价。
      // 「版本字段」单独不算出口一：「格式无版本字段」这类问题描述会把它冒充成实现声明
      const fmtRows = [findTable(dTables, ["项", "类别", "不做会怎样"]), findExclTable(dTables)]
        .filter(Boolean)
        .flatMap((t) => t.rows.map((r) => r.join(" ")).filter((txt) => /格式演进|格式版本|存储格式|数据格式/.test(txt)));
      const dealt = fmtRows.some((txt) =>
        /迁移实现|迁移逻辑|自动迁移|升级迁移|带版本字段|版本号字段|兼容读|读旧版|读旧格式|加载时迁移/.test(txt)
        || /不迁移|不升级|重建代价|迁移代价|全量重建/.test(txt));
      push("存储格式演进已处置（迁移实现，或不迁移+代价，二选一）", dealt, "api.md 存储节生效时，design.md 非功能/显式不做表的格式演进行须落到两个出口之一：写迁移实现（迁移逻辑、自动迁移、带版本字段、兼容读旧格式这类），或写显式不迁移+重建/迁移代价——只含「格式演进」关键词的一句话不算处置；相邻机制的损坏重建路径（如 quarantine 重建）不算格式演进声明");
      // S1 事实核对：声明了迁移实现且行内写了脚本/模块路径时，路径必须真实存在
      const migrationRefProblems = [];
      for (const txt of fmtRows.filter((t2) => /迁移实现|迁移逻辑|自动迁移|升级迁移|带版本字段|版本号字段|兼容读|读旧版|读旧格式|加载时迁移/.test(t2))) {
        for (const p of writtenRefProblems(txt)) migrationRefProblems.push(p);
      }
      push("格式演进行引用可解析（声明迁移就核路径存在）", migrationRefProblems.length === 0, migrationRefProblems.join("; "));
    }
  }

  return { checks, cases, pass: checks.every((c) => c.pass) };
}

// ---------- testCommand ----------

function testCommand() {
  const cfg = readTreePlantConfig();
  if (cfg.testCommand) return cfg.testCommand;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    return pkg.scripts && pkg.scripts.test ? "npm test" : null;
  } catch {
    return null;
  }
}

/** 测试命令形态核对（M6）：命令里出现两个及以上具体测试文件路径 = 手工清单，新测试文件不会自动进回归
 *  （实证：testCommand 只列 17 个测试文件，枝 7/枝 9 的 5 个漏列文件从未进过全量回归）——
 *  要求全量入口、目录或通配。单测文件名的常见形态都算：*.test.*、*.spec.*、*_test.* */
function testCommandShapeProblems(label, cmd) {
  const fileTokens = cmd.split(/\s+/).filter((t) => /(^|[\\/])([^\\/]+\.)?(test|spec)\.(m|c)?[jt]sx?$|_test\.(go|py)$/.test(t));
  if (fileTokens.length >= 2) {
    return [`${label} 命令列出 ${fileTokens.length} 个具体测试文件（${fileTokens.slice(0, 3).join("、")}${fileTokens.length > 3 ? " 等" : ""}）——手工清单不会自动纳入新测试文件（实证：清单漏列 5 个测试文件，它们从未进过全量回归）：改用全量入口、目录或通配形态（如 npm test、node --test test/、vitest run）`];
  }
  return [];
}

function runTestSuite(label) {
  const cmd = testCommand();
  if (!cmd) fail(`${label}：找不到单测入口`, `package.json 配 scripts.test，或建 .tree-plant.json {"testCommand":"..."}（非 Node 项目）`);
  const shape = testCommandShapeProblems(label, cmd);
  if (shape.length) fail(shape[0].split("——")[0], shape[0].split("——")[1] ?? "改用全量入口、目录或通配形态");
  const res = spawnSyncGroup("sh", ["-c", cmd], { encoding: "utf8", timeout: testTimeoutValue(), cwd: process.cwd() });
  return { cmd, pass: res.status === 0, exit: res.status, tail: `${res.stdout || ""}${res.stderr || ""}`.slice(-400) };
}

// ---------- 类型检查（交付面含 TypeScript 时生效；typecheckCommand 显式配置则恒生效） ----------

const TYPECHECK_DEFAULT = "npx --no-install tsc --noEmit";

/** 交付面是否含 .ts/.tsx（跳过依赖、产物与工具目录） */
function hasTypeScript(dir = process.cwd()) {
  const skip = new Set(["node_modules", ".git", ".run", ".sdk", "dist", "build", "coverage", ".zcode"]);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      if (e.isDirectory()) {
        if (walk(path.join(d, e.name))) return true;
      } else if (/\.tsx?$/.test(e.name)) return true;
    }
    return false;
  };
  try {
    return walk(dir);
  } catch {
    return false;
  }
}

function typecheckCommand() {
  const cfg = readTreePlantConfig();
  if (cfg.typecheckCommand) return cfg.typecheckCommand;
  return hasTypeScript() ? TYPECHECK_DEFAULT : null;
}

function runTypecheck() {
  const cmd = typecheckCommand();
  if (!cmd) return { cmd: null, pass: true, skipped: true };
  const shape = testCommandShapeProblems("类型检查", cmd);
  if (shape.length) fail(shape[0].split("——")[0], shape[0].split("——")[1] ?? "改用全量入口、目录或通配形态");
  const res = spawnSyncGroup("sh", ["-c", cmd], { encoding: "utf8", timeout: testTimeoutValue(), cwd: process.cwd() });
  return { cmd, pass: res.status === 0, exit: res.status, tail: `${res.stdout || ""}${res.stderr || ""}`.slice(-300) };
}

function typecheckCheck(types) {
  return {
    name: "类型检查绿",
    pass: types.pass,
    detail: types.skipped
      ? "交付面无 .ts，跳过"
      : types.pass
        ? types.cmd
        : `${types.cmd}（exit ${types.exit}）${types.tail ? " — " + types.tail : ""}；修复：建 tsconfig.json、安装 typescript，或在 .tree-plant.json 配 typecheckCommand`,
  };
}

// ---------- 七道 gate ----------

/** 验收修订留痕（M6）：root 重跑时文档哈希与上一条 root 记录不同 = 验收表或设计文档改过，
 *  追加一条修订记录（原因取 --revision 参数，缺省「未注明」）；完成证明列出修订次数与原因。 */
function appendAcceptanceRevision(commit) {
  const file = path.resolve(process.cwd(), RUN_DIR, "acceptance-revisions.json");
  let entries = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) entries = parsed;
  } catch { /* 首次或损坏：按空表起 */ }
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), RUN_DIR, "root.json"), "utf8"));
  } catch { /* 首次 root */ }
  const nowHash = docsHash();
  if (!prev?.docsHash || prev.docsHash === nowHash) return entries;
  const entry = {
    generatedAt: new Date().toISOString(),
    commit,
    reason: revisionArg ?? "未注明",
    from: prev.docsHash.slice(0, 12),
    to: nowHash.slice(0, 12),
  };
  entries.push(entry);
  fs.mkdirSync(path.resolve(process.cwd(), RUN_DIR), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2));
  console.error(`  ！四文档在上一条 root 基线后被修改：已记验收修订（第 ${entries.length} 次，原因：${entry.reason}）——文档修订走「重跑 root 更新基线」通道`);
  return entries;
}

function gateRoot() {
  enterGate();
  const { checks, cases, pass } = rootStaticChecks();
  const commit = gitHead();
  appendAcceptanceRevision(commit);
  writeRun("root", { pass, checks, caseCount: cases.length, docsHash: docsHash(), commit, skillVersion: SKILL_VERSION });
  for (const c of checks) if (!c.pass) console.error(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  console.log(pass ? `✓ root 通过（case ${cases.length} 条，基线 ${commit.slice(0, 8)}）` : "✗ root 未通过");
  if (!pass) writeProblems("root", checks.filter((c) => !c.pass));
  if (!pass) process.exitCode = 1;
}

async function gateTrunk() {
  enterGate();
  requireCaseConcurrency();
  const root = loadRun("root");
  const cases = parseAcceptance().filter((c) => c.tag === "trunk");
  if (cases.length === 0) fail("没有标记 trunk 的 case", "主干 = 第一条端到端路径，acceptance.md 至少一条 trunk case");
  const { results, ok, concurrency } = await runCases(cases, "trunk");
  const suite = runTestSuite("trunk");
  const types = runTypecheck();
  console.log(`— 测试套件：${suite.cmd}（exit ${suite.exit}）`);
  if (types.cmd) console.log(`— 类型检查：${types.cmd}（exit ${types.exit}）`);
  const scope = scopeProblems(root.commit);
  const checks = [
    { name: "trunk case 全绿", pass: ok },
    { name: "TDD 测试套件绿", pass: suite.pass, detail: suite.cmd },
    typecheckCheck(types),
    { name: "改动 ⊆ 任务根", pass: scope.outside.length === 0, detail: scope.outside.join(", ") },
    { name: "未触碰禁改路径", pass: scope.hitForbidden.length === 0, detail: scope.hitForbidden.join(", ") },
  ];
  const pass = checks.every((c) => c.pass);
  writeRun("trunk", { pass, results, suite, commit: gitHead(), checks, ...(concurrency ? { concurrency } : {}) });
  for (const c of checks) if (!c.pass) console.error(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  console.log(pass ? `✓ trunk 通过${recheckNote(concurrency)}` : `✗ trunk 未通过${recheckNote(concurrency)}`);
  if (!pass) writeProblems("trunk", checks.filter((c) => !c.pass));
  if (!pass) process.exitCode = 1;
}

async function gateBranch(name) {
  enterGate();
  requireCaseConcurrency();
  const trunk = loadRun("trunk");
  if (!name) fail("branch 需要 --name 枝名", "tree-plant.mjs branch --name <枝名>");
  const cases = parseAcceptance().filter((c) => c.tag === name.toLowerCase());
  if (cases.length === 0) fail(`枝「${name}」没有关联 case`, "acceptance.md 至少一条实机 case（关联列 = 枝名）");
  // 枝共用 root 基线与任务根（M3）：逐枝文件清单退役——它在真实项目里有三种结局：并行开发死锁、
  // 合并后无出口、事后补跑空转；真越界照样红，枝间不串改由主干 case 回归承担（leaf 与 harvest 全量回归）
  const scope = scopeProblems(trunk.commit);
  const { results, ok, concurrency } = await runCases(cases, `branch-${name}`);
  const checks = [
    { name: "枝 case 绿", pass: ok },
    { name: "改动 ⊆ 任务根", pass: scope.outside.length === 0, detail: scope.outside.join(", ") },
    { name: "未触碰禁改路径", pass: scope.hitForbidden.length === 0, detail: scope.hitForbidden.join(", ") },
  ];
  const pass = checks.every((c) => c.pass);
  writeRun(`branch-${name}`, { pass, branch: name, results, checks, commit: gitHead(), ...(concurrency ? { concurrency } : {}) });
  for (const c of checks) if (!c.pass) console.error(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  console.log(pass ? `✓ branch ${name} 通过${recheckNote(concurrency)}` : `✗ branch 未通过${recheckNote(concurrency)}`);
  if (!pass) writeProblems(`branch-${name}`, checks.filter((c) => !c.pass));
  if (!pass) process.exitCode = 1;
}

async function gateLeaf() {
  enterGate();
  requireCaseConcurrency();
  loadRun("trunk");
  const suite = runTestSuite("leaf");
  const types = runTypecheck();
  console.log(`— 测试套件：${suite.cmd}（exit ${suite.exit}）`);
  if (types.cmd) console.log(`— 类型检查：${types.cmd}（exit ${types.exit}）`);
  const { results, ok, concurrency } = await runCases(parseAcceptance(), "leaf");
  const pass = suite.pass && types.pass && ok;
  writeRun("leaf", { pass, suite, types: types.skipped ? null : types, results, ...(concurrency ? { concurrency } : {}) });
  console.log(pass ? `✓ leaf 通过${recheckNote(concurrency)}` : `✗ leaf 未通过${recheckNote(concurrency)}`);
  if (!pass) {
    writeProblems("leaf", [
      ...(!suite.pass ? [`TDD 测试套件未通过（exit ${suite.exit}）：${suite.cmd}`] : []),
      ...(!types.skipped && !types.pass ? [`类型检查未通过（exit ${types.exit}）：${types.cmd}${types.tail ? " — " + types.tail : ""}`] : []),
      ...results.filter((r) => !r.pass).map((r) => `case ${r.id}（${r.tag}）未通过${notRunNote(r)}`),
    ]);
  }
  if (!pass) process.exitCode = 1;
}

function loadFindings() {
  const file = path.resolve(process.cwd(), RUN_DIR, "prune-findings.json");
  if (!fs.existsSync(file)) fail(".run/prune-findings.json 不存在", "修剪阶段须产出该文件（零发现时写 []）");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail("prune-findings.json 解析失败", e.message);
  }
}

// ---------- 修剪覆盖（逐探针回报） ----------

const COVERAGE_OUTCOMES = new Set(["case", "finding", "registered", "clean", "not-applicable"]);

/** 读 .run/prune-coverage.json。文件缺失或损坏时不中断 gate，而是把问题交还调用方——
 *  先退出的话，prune-findings.json 里已查出的问题要等补上本文件后才看得到，同一轮报全才不用多跑一轮。
 *  返回 { coverage }（可核对记录）或 { problem }（文件级问题，记录级核对无从谈起）。 */
function loadCoverage() {
  const file = path.resolve(process.cwd(), RUN_DIR, "prune-coverage.json");
  if (!fs.existsSync(file)) {
    return { problem: ".run/prune-coverage.json 不存在——宿主汇总各清单攻击者的逐探针回报后写入该文件：每份清单的每个探针恰好一条记录（card/probe/outcome/refs/note）；没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean" };
  }
  let coverage;
  try {
    coverage = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { problem: `prune-coverage.json 解析失败（${e.message}）——按该位置修正 JSON 语法后重跑 prune` };
  }
  return Array.isArray(coverage)
    ? { coverage }
    : { problem: ".run/prune-coverage.json 顶层必须是数组——每份清单的每个探针一个对象（card/probe/outcome/refs/note）" };
}

/** 清单里的检查项全集：cards/ 下每个 card-NN-*.md 的「探针形态」小节（1–4 级标题）里，顶层编号行（1.）与子项行（- 5a）各算一个探针，键 = 清单编号/检查项编号 */
function cardProbes() {
  const probes = [];
  for (const f of fs.readdirSync(CARDS_DIR).filter((x) => /^card-\d+-.*\.md$/.test(x)).sort()) {
    const card = f.split("-").slice(0, 2).join("-");
    const sec = mdSection(fs.readFileSync(path.join(CARDS_DIR, f), "utf8"), /^ ?#{1,4}\s*探针形态/);
    if (sec === null) continue;
    for (const line of sec.split("\n")) {
      const top = line.match(/^(\d+)\.\s/);
      if (top) probes.push(`${card}/${top[1]}`);
      const sub = line.match(/^\s+-\s(\d+[a-z])\s/);
      if (sub) probes.push(`${card}/${sub[1]}`);
    }
  }
  return probes;
}

/** 显式不做表「项」列是否登记了该探针：记号形态 card-05/5c（斜杠两侧允许空白），记号后不接字母数字 */
function hasProbeMark(cell, key) {
  const norm = cell.replace(/\s*\/\s*/g, "/");
  for (let at = norm.indexOf(key); at >= 0; at = norm.indexOf(key, at + 1)) {
    if (!/[0-9A-Za-z]/.test(norm[at + key.length] ?? "")) return true;
  }
  return false;
}

/** 修剪覆盖核对：每份缺陷检查清单的每个探针在 .run/prune-coverage.json 里恰好一条记录，outcome 与 refs / note 自洽，
 *  且 prune-findings.json 里的每条发现都有探针记录认领。
 *  攻击者跳过探针（读码判定安全即不跑）在历史实证中放过真缺陷，所以缺席即红，不设「整体无发现」的省略形态。
 *  覆盖文件缺失或损坏时只返回那一条文件级问题，不中断 gate（见 loadCoverage）。 */
function pruneCoverageProblems(findings) {
  const { coverage, problem } = loadCoverage();
  if (problem) return [problem];
  const expected = new Set(cardProbes());
  const caseIds = new Set(parseAcceptance().map((c) => c.id));
  const findingIds = new Set(findings.map((f) => f.id).filter(Boolean));
  const design = readDoc(DOCS.design);
  const exclSec = design ? mdSection(design, /^ ?#{1,4}\s*显式不做/) : null;
  const excl = exclSec ? findTable(parseMdTables(exclSec), ["项"]) : null;
  const itemCells = excl ? excl.rows.map((r) => r[col(excl, "项")] || "") : [];
  // 发现被哪些清单的记录认领（outcome=finding 或 case 且 refs 含该发现 id）：覆盖表要暴露「看到了缺陷却不立案」
  const claimedBy = new Map();
  const seen = new Map();
  const extras = new Set();
  const problems = [];
  coverage.forEach((r, i) => {
    if (!r || typeof r !== "object") {
      problems.push(`第 ${i + 1} 条记录不是对象——每份清单的每个探针一个对象`);
      return;
    }
    const card = String(r.card ?? "").trim();
    const probe = String(r.probe ?? "").trim();
    if (!card || !probe) {
      problems.push(`第 ${i + 1} 条记录缺 card/probe——card 写清单编号（如 card-05），probe 写清单内检查项编号（如 5 或 5c）`);
      return;
    }
    const key = `${card}/${probe}`;
    if (!expected.has(key)) {
      extras.add(key);
      return;
    }
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const outcome = String(r.outcome ?? "").trim();
    if (!COVERAGE_OUTCOMES.has(outcome)) {
      problems.push(`${key}：outcome「${outcome}」非法——改为 case / finding / registered / clean / not-applicable 之一`);
      return;
    }
    if (!String(r.note ?? "").trim()) problems.push(`${key}：note 为空——写明该探针看到了什么、为什么得出这个 outcome`);
    const refs = (Array.isArray(r.refs) ? r.refs : []).map((x) => String(x).trim());
    // 认领只认 finding / case 两种处置：registered 记录的 refs 写了发现 id 也不算——
    // 发现的 status=registered 是「这条发现不修」，它的探针仍要填 finding
    if (outcome === "finding" || outcome === "case") {
      for (const id of refs) {
        if (!claimedBy.has(id)) claimedBy.set(id, new Set());
        claimedBy.get(id).add(card);
      }
    }
    if (outcome === "case" || outcome === "finding") {
      const known = outcome === "case" ? caseIds : findingIds;
      const unknown = refs.filter((x) => !known.has(x));
      if (refs.length === 0) {
        problems.push(outcome === "case"
          ? `${key}：outcome=case 但 refs 为空或不是数组——写成编号数组，列出覆盖该探针的 acceptance case 编号`
          : `${key}：outcome=finding 但 refs 为空或不是数组——写成编号数组，列出该探针报出的发现 id（prune-findings.json）`);
      } else if (unknown.length) {
        problems.push(outcome === "case"
          ? `${key}：引用了不存在的 case：${unknown.join("、")}——改成 acceptance.md 里真实存在的编号，或改 outcome`
          : `${key}：引用了 prune-findings.json 里不存在的发现：${unknown.join("、")}——先登记该发现，或改 outcome`);
      }
    }
    if (outcome === "registered" && !itemCells.some((cell) => hasProbeMark(cell, key))) {
      problems.push(`${key}：outcome=registered，但 design.md「### 显式不做」表的「项」列没有记号「${key}」——在该表补一行并在项列写上「${key}」，或改 outcome；发现的 status=registered 时，它的探针 outcome 填 finding`);
    }
  });
  const missing = [...expected].filter((k) => !seen.has(k));
  const dups = [...seen].filter(([, n]) => n > 1);
  if (missing.length) problems.push(`修剪覆盖缺失 ${missing.length} 条（清单里的检查项没有回报记录）：${missing.join("、")}——让对应清单的攻击者补报，或由宿主按实际情况补记；没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean`);
  if (extras.size) problems.push(`修剪覆盖多余 ${extras.size} 条（不在清单里的检查项集合内）：${[...extras].join("、")}——核对 card/probe 编号后改正或删除`);
  if (dups.length) problems.push(`修剪覆盖重复 ${dups.length} 条（同一探针多条记录）：${dups.map(([k, n]) => `${k}×${n}`).join("、")}——每个探针只留一条，结论合并写进 note`);
  // 覆盖表与发现文件对账：立了案的发现必须来自某份清单的一个探针。category 不在清单编号集合的发现已由调用方报过，不叠报
  const knownCards = new Set([...expected].map((k) => k.split("/")[0]));
  for (const f of findings) {
    if (!f.id || !f.category || !knownCards.has(f.category)) continue;
    const byCards = claimedBy.get(f.id);
    if (!byCards) {
      problems.push(`发现 ${f.id}（category ${f.category}）没有被任何探针记录认领——在 ${f.category} 某条探针记录上填 outcome=finding（或 case）并把 refs 写上 ${f.id}；发现的 status=registered 时，它的探针 outcome 填 finding`);
    } else if (!byCards.has(f.category)) {
      problems.push(`发现 ${f.id}（category ${f.category}）只被 ${[...byCards].join("、")} 的探针记录引用——认领记录的 card 须等于发现的 category，核对后改正其一`);
    }
  }
  return problems;
}

// ---------- 机器变异复跑（取代自报 mutationEvidence；C sv15 自报造假实证 D4-08） ----------

/** 变异复跑的成本护栏（2.9.0 重设计。B sv16 实证：串行执行 85 分钟、宿主 590 秒两次杀死 prune；
 *  2.8.1 的固定 4 槽并行有跨文件污染——探针经模块导入互相牵连，摘一个文件的保护行会让别的文件的探针转红，
 *  并行产生假杀死与假红）。两段式：
 *  阶段一 基线预检——每条 fixed 发现不摘代码跑一次 reproCmd，必须绿，同时量出健康时长；
 *  并发度沿用 caseConcurrency（只作用于这一段），调度与自适应控制器与实机 case 共用同一套件；
 *  并发下转红的基线单独复跑一次再判（单独跑还红才是基线不绿）。阶段一全部结束才开始阶段二——
 *  否则某条的基线复跑会读到别的条目上盘的变异。
 *  阶段二 变异复跑——全局串行一条一条来（盘上同一时刻只能有一个变异），基线短的先跑；
 *  单次软上限 = 基线时长 × 2 + 20 秒（乘 2 盖负载波动，加 20 秒盖 2.31 倍仍转红的复跑与探针自带的 8 秒截止时刻）。
 *  判定二值：变异后非零退出 = 杀死（通过）；零退出 = 存活（红——修复造假或保护无效）。
 *  挂起、超软上限、总预算到点 = 未验证：不红不绿，逐条进记录、终态报告与终态证明，交用户/评分方人工复核。
 *  时长参数：基线预检上限 60 秒、软上限固定余量 20 秒、总预算 540 秒（门禁最坏约 9 分 10 秒自行结束，
 *  宿主前台 590 秒包裹可行）。TP_MUTATION_TIME_SCALE 三个参数同乘（测试用 0.01）；
 *  TP_MUTATION_TOTAL_TIMEOUT_MS 只覆盖总预算（名字沿用 2.8.1；未设或非法时用缺省值）。 */
const envTimeoutMs = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const MUTATION_TIME_SCALE = envTimeoutMs("TP_MUTATION_TIME_SCALE", 1);
const MUTATION_BASELINE_TIMEOUT_MS = 60_000 * MUTATION_TIME_SCALE;
const MUTATION_SOFT_CAP_MARGIN_MS = 20_000 * MUTATION_TIME_SCALE;
const MUTATION_TOTAL_TIMEOUT_MS = envTimeoutMs("TP_MUTATION_TOTAL_TIMEOUT_MS", 540_000 * MUTATION_TIME_SCALE);

/** 未验证三类原因的短标签（结论行、终态报告残余风险与终态证明共用这套键与文字） */
const MUTATION_UNVERIFIED_LABELS = { "baseline-timeout": "基线超上限", "soft-cap": "变异复跑超软上限", budget: "预算到点", excluded: "排除行（维度交叉裁决请求，未进网格）", "cell-error": "格执行错误（只读/权限/缺失类，未产生判定）" };
/** 未验证三类原因的下一步处置（控制台 ！ 行用） */
const MUTATION_UNVERIFIED_NEXT = {
  "baseline-timeout": "单独跑这条 reproCmd 定性——未变异就挂起说明探针或交付物有问题；探针给被测调用包一层截止时刻，改完重跑 prune",
  "soft-cap": "输出里已有复现内容 = 探针打印后没退出，改探针的退出路径；没有输出 = 被测代码或探针在变异下挂起，给被测调用包一层截止时刻。改完重跑 prune",
  budget: "按门禁给出的建议值设 TP_MUTATION_TOTAL_TIMEOUT_MS 重跑；预计超过宿主前台上限时改后台运行",
};

/** fixed 发现集合的两段式机器变异验证。返回 { mutations, summary, problems, timing }：
 *  mutations 逐条终态记录（verdict：killed / survived / baseline-red / unverified），
 *  problems 是红项文案（存活与基线不绿；未验证不红），timing 落耗时文件，summary 是三类计数的汇总。 */
async function runMutationSegment(mutationFindings, { mode, cap }) {
  const startedAt = Date.now();
  const deadline = startedAt + MUTATION_TOTAL_TIMEOUT_MS;
  const running = new Set();
  const runs = [];
  const mutations = [];
  const problems = [];
  const byId = new Map(mutationFindings.map((f) => [f.id, f]));
  // 每条发现的三种去处：可变异（记基线时长）、未验证（记原因键）、基线不绿（记红项文案）
  const mutable = new Map();
  const unverified = new Map();
  const baselineProblems = new Map();
  const total = mutationFindings.length;
  const baselineProblemText = (f, exit) =>
    `${f.id} 机器变异（${f.mutation.file} 命中「${f.mutation.pattern}」）：未变异时 reproCmd 就不绿（exit ${exit}）——先让复现探针在修复后转绿，再做变异验证`;

  const scaffold = startConcurrencyScaffold({ mode, cap, running });
  const printUnverified = (id, reason, detail) => {
    console.error(`  ！ ${id} 未验证：${detail ? `${detail}——` : ""}${MUTATION_UNVERIFIED_LABELS[reason]}`);
    console.error(`    处置：${MUTATION_UNVERIFIED_NEXT[reason]}`);
  };

  // 基线/变异复跑的公共执行：预算到点没开跑的记 budget；在跑的上限被「截止时刻 − 现在」截短，到点自然结束。
  // 两段都开 killDescendantsOnExit：结论只看退出码，不必等后代——探针挂起时按各自上限返回。
  // capMsById 记下每条基线复跑实际用的上限（并发轮的 onEvent 里拿不到 exec 的返回值，经它取）
  const capMsById = new Map();
  const runProbe = async (f) => {
    const at = Date.now();
    const remaining = deadline - at;
    if (remaining <= 0) return { status: null, stdout: "", stderr: "", timedOut: false, groupLeft: 0, budgetStop: true, ms: 0 };
    const capMs = Math.min(MUTATION_BASELINE_TIMEOUT_MS, remaining);
    capMsById.set(f.id, capMs);
    const res = await runCommand(f.reproCmd, { timeoutMs: capMs, cwd: process.cwd(), running, killDescendantsOnExit: true });
    return { ...res, capMs, ms: Date.now() - at };
  };
  // 上限被预算截短过而超时 = 预算到点；上限没用满就超时 = 基线超上限
  const baselineUnverifiedReason = (capMs) => (capMs < MUTATION_BASELINE_TIMEOUT_MS ? "budget" : "baseline-timeout");

  try {
    // ---------- 阶段一 基线预检：不摘代码跑一次，必须绿，量出健康时长；盘上没有任何变异 ----------
    const main = await runConcurrent(
      mutationFindings.map((f) => ({ id: f.id, after: [], exclusive: false })),
      {
        exec: async (u) => {
          const res = await runProbe(byId.get(u.id));
          return {
            result: { pass: !res.budgetStop && !res.timedOut && res.status === 0, exit: res.status, budgetStop: Boolean(res.budgetStop) },
            timedOut: Boolean(res.timedOut),
            ms: res.ms,
          };
        },
        limit: () => (scaffold.controller ? scaffold.controller.effective() : cap),
        subscribe: (notify) => {
          scaffold.setWake(notify);
          return () => {
            scaffold.setWake(null);
          };
        },
        onEvent: (ev) => {
          if (ev.type !== "settled") return;
          const f = byId.get(ev.id);
          const res = ev.result;
          if (!res.budgetStop) {
            runs.push({ id: f.id, leg: "baseline", ms: ev.ms, capMs: capMsById.get(f.id), exit: res.exit, timedOut: ev.timedOut, alone: ev.alone });
          }
          // 复验条件沿用实机 case 的口径：基线转红、退出码非空（超时终止不复验）、与别的探针同跑过——三者同时成立才单独复跑
          if (res.budgetStop) {
            unverified.set(f.id, "budget");
            printUnverified(f.id, "budget", "总预算到点，基线预检未开跑");
          } else if (ev.recheck) {
            // 与别的探针同跑时转红：可能是并发造成的，等循环结束后单独复跑一次再判
          } else if (ev.timedOut) {
            const reason = baselineUnverifiedReason(capMsById.get(f.id));
            unverified.set(f.id, reason);
            printUnverified(f.id, reason, `基线预检 ${seconds(ev.ms)} 未结束`);
          } else if (res.exit === 0) {
            mutable.set(f.id, ev.ms);
          } else if (ev.alone) {
            baselineProblems.set(f.id, baselineProblemText(f, res.exit));
          }
        },
      },
    );
    await scaffold.stopSampling();
    // 阶段二不接控制器：串行没有并发度可调；采样循环已在阶段一结束时停掉

    // 并发下转红的基线逐条单独复跑（复用 runProbe 的预算截短逻辑）
    for (const i of main.pending) {
      const f = mutationFindings[i];
      const res = await runProbe(f);
      runs.push({ id: f.id, leg: "baseline", ms: res.ms, capMs: res.capMs, exit: res.status, timedOut: Boolean(res.timedOut), alone: true });
      if (res.budgetStop) {
        unverified.set(f.id, "budget");
        printUnverified(f.id, "budget", "总预算到点，基线预检未开跑");
      } else if (res.timedOut) {
        const reason = baselineUnverifiedReason(res.capMs);
        unverified.set(f.id, reason);
        printUnverified(f.id, reason, `基线预检 ${seconds(res.ms)} 未结束`);
      } else if (res.status === 0) {
        mutable.set(f.id, res.ms);
      } else {
        baselineProblems.set(f.id, baselineProblemText(f, res.status));
      }
    }

    // 阶段一结束报一行阶段二的预计时长，供宿主判断要不要调大总预算：预计值取基线总时长（实测变异复跑平均比基线短），
    // 上界取各条软上限之和（健康场必然偏大，只供参考不触发提示）。预计值超过剩余预算时同一行给出建议值与下一步
    const phaseOneMs = Date.now() - startedAt;
    const baselineTotalMs = [...mutable.values()].reduce((a, b) => a + b, 0);
    const softCapUpperMs = [...mutable.values()].reduce((a, b) => a + (2 * b + MUTATION_SOFT_CAP_MARGIN_MS), 0);
    const remainingMs = deadline - Date.now();
    let estimateLine = `— 基线预检结束：${mutable.size}/${total} 条可变异（${seconds(phaseOneMs)}）。变异复跑预计 ${seconds(baselineTotalMs)}，上界 ${seconds(softCapUpperMs)}，剩余预算 ${seconds(Math.max(0, remainingMs))}`;
    if (baselineTotalMs > remainingMs) {
      const suggestedMs = Math.ceil((Date.now() - startedAt + baselineTotalMs * 2) / 1000) * 1000;
      estimateLine += `；预计值超过剩余预算——设 TP_MUTATION_TOTAL_TIMEOUT_MS=${suggestedMs} 重跑，预计超过宿主前台上限时改后台运行`;
    }
    console.log(estimateLine);

    // ---------- 阶段二 变异复跑：全局串行，基线短的先跑 ----------
    const ordered = [...mutable.entries()].sort((a, b) => a[1] - b[1]);
    const reference = new Map();
    let done = 0;
    for (const [id, baseMs] of ordered) {
      done += 1;
      const f = byId.get(id);
      if (Date.now() >= deadline) {
        unverified.set(id, "budget");
        printUnverified(id, "budget", "总预算到点，变异复跑未开跑");
        continue;
      }
      const relFile = String(f.mutation.file);
      const target = path.resolve(process.cwd(), relFile);
      const defectHint = "这是门禁执行器的缺陷。核对复现探针是否写变异目标文件后重跑 prune，连同 .run/timing-prune.json 一起报告";
      const before = fs.readFileSync(target, "utf8");
      if (reference.has(relFile) && reference.get(relFile) !== before) {
        throw new GateFailure(`${id} 机器变异：目标文件 ${relFile} 在复跑期间被改动（摘行前核对不一致）`, defectHint);
      }
      reference.set(relFile, before);
      const { original, hits } = applyDeleteMutation(relFile, String(f.mutation.pattern));
      if (original !== before || hits.length === 0) {
        throw new GateFailure(`${id} 机器变异：目标文件 ${relFile} 在静态核对后被改动，pattern 不再命中`, defectHint);
      }
      try {
        const softCapMs = 2 * baseMs + MUTATION_SOFT_CAP_MARGIN_MS;
        const capMs = Math.min(softCapMs, deadline - Date.now());
        const at = Date.now();
        const res = await runCommand(f.reproCmd, { timeoutMs: capMs, cwd: process.cwd(), running, killDescendantsOnExit: true });
        const ms = Date.now() - at;
        const runEntry = { id, leg: "mutant", ms, capMs, exit: res.status, timedOut: Boolean(res.timedOut), alone: true };
        if (res.timedOut) runEntry.outputTail = `${res.stdout}${res.stderr}`.slice(-500);
        if (res.groupLeft) runEntry.groupLeft = res.groupLeft;
        runs.push(runEntry);
        if (res.timedOut) {
          const reason = capMs < softCapMs ? "budget" : "soft-cap";
          unverified.set(id, reason);
          const tail = `${res.stdout}${res.stderr}`.slice(-500).trim();
          console.error(`  ！ ${id} 未验证：变异复跑 ${seconds(ms)} 未结束（基线 ${seconds(baseMs)}，软上限 ${seconds(softCapMs)}）${res.groupLeft ? `，终止时进程树剩 ${res.groupLeft} 个进程` : ""}`);
          if (tail) console.error(`    输出尾部：${tail.split("\n").slice(-3).join(" ⏎ ").slice(0, 300)}`);
          console.error(`    处置：${MUTATION_UNVERIFIED_NEXT[reason]}`);
        } else if (res.status !== 0) {
          console.log(`  [${done}/${ordered.length}] ✓ ${id} 基线 ${seconds(baseMs)} / 变异 ${seconds(ms)}，杀死`);
          mutations.push({ id, verdict: "killed", mutant: { file: relFile, pattern: String(f.mutation.pattern), hits: hits.length } });
        } else {
          const text = `${id} 机器变异（${relFile} 命中「${f.mutation.pattern}」）：变异体存活——删除 ${hits.length} 行命中后复跑仍绿，reproCmd 抓不到该修复的回归`;
          console.log(`  [${done}/${ordered.length}] ✗ ${id} 基线 ${seconds(baseMs)} / 变异 ${seconds(ms)}，变异体存活（红）`);
          problems.push(text);
          mutations.push({ id, verdict: "survived", mutant: { file: relFile, pattern: String(f.mutation.pattern), hits: hits.length } });
        }
      } finally {
        fs.writeFileSync(target, original);
        if (fs.readFileSync(target, "utf8") !== original) {
          throw new GateFailure(`${id} 机器变异：目标文件 ${relFile} 还原后与原内容不一致`, defectHint);
        }
      }
    }
  } finally {
    scaffold.off();
  }

  for (const [id, text] of baselineProblems) {
    problems.push(text);
    mutations.push({ id, verdict: "baseline-red", detail: text });
  }
  for (const [id, reason] of unverified) mutations.push({ id, verdict: "unverified", unverified: reason });
  const summary = {
    killed: mutations.filter((m) => m.verdict === "killed").length,
    survived: mutations.filter((m) => m.verdict === "survived").length,
    unverified: { "baseline-timeout": 0, "soft-cap": 0, budget: 0 },
  };
  for (const m of mutations) if (m.verdict === "unverified") summary.unverified[m.unverified] += 1;
  return { mutations, summary, problems, timing: { adjustments: scaffold.adjustments, mutationRuns: runs, startedAt } };
}

async function gatePrune() {
  enterGate();
  // 并发度配置在入口校验：非法就退出码 1，先于任何复跑（基线预检的并发度取自同一配置）
  const concurrencySetting = requireCaseConcurrency();
  loadRun("leaf");
  const findings = loadFindings();
  if (!Array.isArray(findings)) fail("prune-findings.json 顶层必须是数组", "每条发现一个对象");
  const validCats = new Set(
    fs.readdirSync(CARDS_DIR).filter((f) => /^card-\d+/.test(f)).map((f) => f.split("-").slice(0, 2).join("-")),
  );
  const problems = [];
  for (const f of findings) {
    if (!f.id || !f.category || !f.finding || !f.status) problems.push(`${f.id || "?"}: 缺 id/category/finding/status`);
    if (!["fixed", "refuted", "registered"].includes(f.status)) problems.push(`${f.id}: 非法 status ${f.status}`);
    if (!validCats.has(f.category)) problems.push(`${f.id || "?"}: category「${f.category}」不在清单编号集合（${[...validCats].sort().join("/")}）——发现归错类会破坏修剪记录可追溯性`);
    if (["fixed", "refuted"].includes(f.status) && !f.reproCmd) problems.push(`${f.id}: ${f.status} 须附 reproCmd（复现命令）`);
    // M5 处置表分级：发现先带严重度与复现成本，fixed 再带修复波次与资源键——
    // 分级把「必须修」收窄到有客观判据的几类，其余交用户裁决；波次把修复回归从每批一次降到每轮一次
    if (!Number.isInteger(f.severity) || ![1, 2, 3, 4].includes(f.severity)) {
      problems.push(`${f.id || "?"}: severity 须是 1–4 的整数（1 数据破坏/静默放行/安全；2 主路径功能错；3 边界与体验；4 文档与卫生）——攻击者回报按四级打分，处置排序与登记出口都看它`);
    }
    if (typeof f.reproCost !== "string" || !f.reproCost.trim()) {
      problems.push(`${f.id || "?"}: 缺 reproCost（复现成本一句话：重新复现这条发现要几步/多久）——处置表排序与「继续修还要多少」的依据`);
    }
    if (f.severity === 1 && f.status === "registered") {
      problems.push(`${f.id}: 严重度一级（数据破坏/静默放行/安全）没有登记出口——必须修（status 改 fixed）；登记出口只开放给三、四级发现`);
    }
    if (f.status === "fixed") {
      if (!Number.isInteger(f.wave) || f.wave < 1) {
        problems.push(`${f.id}: fixed 须附 wave（修复波次，≥1 的整数）——同波次的修复一起落地后只做一轮升格、回归与定向复审；同文件或同资源键的发现须串行（同波次内排先后）`);
      }
      if (f.resourceKey !== undefined && (typeof f.resourceKey !== "string" || !f.resourceKey.trim())) {
        problems.push(`${f.id}: resourceKey 须是非空字符串（该修复依赖的独占资源键，如数据库/端口名）——同资源键的修复串行，不写 = 无资源约束`);
      }
      if (f.mutationEvidence && !f.mutation) {
        problems.push(`${f.id}: 自报变异证据不再被接受（自报文本可以为假）——fixed 须附机器变异记录 mutation:{"file":"文件","pattern":"行内独有字符串"}，门禁删除命中行后复跑 reproCmd 必须转红`);
      } else if (!f.mutation || typeof f.mutation !== "object" || !f.mutation.file || !f.mutation.pattern) {
        problems.push(`${f.id}: fixed 须附机器变异记录 mutation:{"file":"文件","pattern":"行内独有字符串"}——保护类不变量 case 所在的文件与保护代码行标记；门禁删除命中行后复跑 reproCmd 必须转红，自报 mutationEvidence 文本不再被接受`);
      }
    }
    if (f.status === "refuted" && !f.evidence) problems.push(`${f.id}: refuted 须附复现不成立的证据`);
    if (f.status === "registered") {
      if (!f.reason) problems.push(`${f.id}: registered 须附登记理由`);
      // 登记出口按承诺强度分档（v2 §5.5）：三档与读法可登记，且登记 = 裁决请求——选定读法、代价、反例三要素写全，
      // 标记给用户/评分方裁决，不自动放行；一档二档承诺（工具自己的破坏性操作不碰受保护对象 / 保证不了就拒绝）没有登记出口
      for (const [k, what] of [["reading", "选定读法"], ["cost", "代价"], ["counterexample", "反例"]]) {
        if (!String(f[k] ?? "").trim()) problems.push(`${f.id}: registered 是裁决请求——缺「${what}」（${k}）——登记 = 裁决请求：写明选定读法 reading、代价 cost、反例 counterexample 三项，交用户/评分方裁决，不自动放行`);
      }
    }
  }
  // 机器变异复跑：fixed 且带合法 mutation 声明的发现验证。两段式——基线预检并发、变异复跑全局串行
  const mutationFindings = [];
  for (const f of findings) {
    if (f.status !== "fixed" || !f.reproCmd || !f.mutation || typeof f.mutation !== "object" || !f.mutation.file || !f.mutation.pattern) continue;
    // 静态核对：目标文件存在；pattern 有命中。有问题 = 红，不进两段流程
    const relFile = String(f.mutation.file);
    const target = path.resolve(process.cwd(), relFile);
    if (!fs.existsSync(target)) {
      problems.push(`${f.id} 机器变异（${relFile} 命中「${f.mutation.pattern}」）：变异目标文件不存在`);
      continue;
    }
    const hitCount = fs.readFileSync(target, "utf8").split(/\r?\n/).filter((l) => l.includes(String(f.mutation.pattern))).length;
    if (hitCount === 0) {
      problems.push(`${f.id} 机器变异（${relFile} 命中「${f.mutation.pattern}」）：pattern 没有命中行——写实现该保护的代码行里独有的字符串（删除后保护失效）`);
      continue;
    }
    mutationFindings.push(f);
  }
  const mutations = [];
  let mutationSummary = null;
  if (mutationFindings.length > 0) {
    const segment = await runMutationSegment(mutationFindings, {
      mode: concurrencySetting.mode,
      cap: concurrencySetting.mode === "auto" ? AUTO_CAP : concurrencySetting.value,
    });
    mutations.push(...segment.mutations);
    problems.push(...segment.problems);
    mutationSummary = segment.summary;
    writeTiming("prune", {
      mode: concurrencySetting.mode,
      cap: concurrencySetting.mode === "auto" ? AUTO_CAP : concurrencySetting.value,
      adjustments: segment.timing.adjustments,
      mutationRuns: segment.timing.mutationRuns,
    });
  }
  problems.push(...pruneCoverageProblems(findings));
  const pass = problems.length === 0;
  const counts = { fixed: 0, refuted: 0, registered: 0 };
  for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
  writeRun("prune", {
    pass,
    findings,
    counts,
    ...(mutations.length ? { mutations, mutationSummary } : {}),
    checks: problems.map((p) => ({ name: p, pass: false })),
  });
  for (const p of problems) console.error(`  ✗ ${p}`);
  // 结论行报三个数；有未验证条目时三类原因的分项计数一并给出
  const unverifiedEntries = mutations.filter((m) => m.verdict === "unverified");
  const countsByReason = { "baseline-timeout": 0, "soft-cap": 0, budget: 0 };
  for (const m of unverifiedEntries) countsByReason[m.unverified] += 1;
  const mutationNote = mutations.length
    ? `；机器变异：杀死 ${mutations.filter((m) => m.verdict === "killed").length} / 存活 ${mutations.filter((m) => m.verdict === "survived").length} / 未验证 ${unverifiedEntries.length}`
      + (unverifiedEntries.length
        ? `——${Object.entries(countsByReason).map(([k, n]) => `${MUTATION_UNVERIFIED_LABELS[k]} ${n}`).join("、")}`
        : "")
    : "";
  console.log(pass ? `✓ prune 通过（fixed ${counts.fixed} / refuted ${counts.refuted} / registered ${counts.registered}${mutationNote}）` : "✗ prune 未通过");
  if (!pass) writeProblems("prune", problems);
  if (!pass) process.exitCode = 1;
}

// ---------- 维度交叉门禁（xvalidate）：保护行判定输入 × 对手动作，逐格实跑 ----------
// 设计依据：根因审查 v2 §5.2/§5.5/§5.7。判据只读物理事实（文件系统 / git 树与提交记录）与回执 isError，
// 不读交付物的状态文件。维度取值双源：宿主取值（.run/xvalidate-dims.json）∪ 对抗取值（长叶期对手派发产物
// .run/adversary-dims.json），gate 在校验前做并集合并（同名取值去重）——合并由 gate 执行，宿主漏行的
// 对手取值当场暴露。格间用独立临时沙箱互不污染；网格只跑进程内可驱动的不变量（单格 ≤5 秒），
// 起不了真实进程的行 exclude:true = 裁决请求（三要素），不阻塞网格但随终态证明入库可见。
// 2.11.0：只读/权限/缺失类文件系统异常按格记 cell-error（不崩溃、不产生假判定，与「未验证」同语义）——
// sv19 实测两处崩溃（快照读不可读文件、清理只读目录）各作废一整轮结果。总预算是失控防护硬顶：
// 到点 = budget-exceeded 记录进报告并中止（网格必须完整跑完，正常场不会触发）；实测耗时落
// .run/timing-xvalidate.json（总耗时/格数/单格均时），供后续耗时优化版本取数。

const XV_DIMS_FILE = "xvalidate-dims.json";
const XV_ADVERSARY_DIMS_FILE = "adversary-dims.json";
const XV_STATE_FILE = "xvalidate-state.json";
const XV_COMMAND_TIMEOUT_MS = 5_000;
// 失控防护硬顶：按网格规模动态算。2026-11-28 空载实测：736 格 1,472 次执行 19.9 分钟跑完，单次执行 0.81 秒
// （泄漏负载下单次被拖到 4-8 秒）。预算 = 未排除单格数 × 两遍（基线一遍 + 变异摘除后复跑一遍）
// × 单次 2 秒基准 × 保守系数 2（即 单格数 × 8 秒），下限 10 分钟；对空载实测留 4.9 倍余量，泄漏负载也覆盖。
// 到点不是「收尾降级」而是中止——质量优先，网格必须完整跑完。
// 优先级：dims.timeoutMs 按场覆盖 > TP_XVALIDATE_TOTAL_TIMEOUT_MS（只覆盖缺省值；未设或非法时用规模公式）
const XV_ENV_TOTAL_TIMEOUT_MS = envTimeoutMs("TP_XVALIDATE_TOTAL_TIMEOUT_MS", 0);
const XV_BUDGET_PER_CELL_MS = 8_000;
const XV_BUDGET_FLOOR_MS = 600_000;
const XV_JUDGES = ["absent-from-disk", "in-commit", "log-consistent"];
const XV_ADVERSARY_FORMAT_HINT =
  '格式：{"rows":[{"designObject":"设计表保护行的对象列原文","preStates":[{"name":"形态名","setup":"命令"}],'
  + '"adversaryActions":[{"name":"动作名","cmd":"命令"}],"hints":["无法直接转译为命令的路径，原样描述"]}]}——'
  + "取值与 xvalidate-dims.json 同构（name+setup / name+cmd）；转译不成命令的路径写进 hints 原样保留，宿主参考转译";
const XV_FORMAT_HINT =
  '格式：{"timeoutMs":3600000,"rows":[{"id":"行标识","designObject":"设计表保护行的对象列原文","sourceClasses":["共享可变状态"],'
  + '"sandboxInit":"git init -q && git config user.email t@t && git config user.name t && echo base > base.txt && git add -A && git commit -qm base",'
  + '"preStates":[{"name":"未跟踪文件","setup":"echo keep > keep.txt"}],'
  + '"arrange":"node \\"$TP_REPO/src/cli.mjs\\" init","adversaryActions":[{"name":"不动","cmd":"true"},{"name":"git add","cmd":"git add keep.txt"}],'
  + '"op":"node \\"$TP_REPO/src/cli.mjs\\" discard","judge":"absent-from-disk","exclude":false,"excludeReason":"","reading":"","cost":"","counterexample":"",'
  + '"mutate":[{"file":"src/protect.mjs","pattern":"保护代码行独有字符串"}],"all":false}]}——'
  + "all=true = mutate 整组同摘后复跑必须转红（冗余保护单层摘除必然存活时用，缺省任一条杀死即通过）；"
  + "摘行后语法检查（node --check）不通过的目标记无效变异，不算杀死，要求换目标；"
  + "命令在当格沙箱目录里跑（cwd = 沙箱），$TP_REPO 指任务仓根；需要起真实进程的行写 exclude:true——排除是裁决请求："
  + "excludeReason 一句话摘要加三要素 reading/cost/counterexample（缺一即红），不计入网格但随终态证明入库";

/** 设计文档「开关与状态转移」表里的保护行：判定输入清单列 ≠「—」且对象列非「不适用」的行 */
function designProtectionRows() {
  const design = readDoc(DOCS.design);
  if (!design) return [];
  const sec = mdSection(design, /^ ?#{1,4}\s*开关与状态转移/);
  if (sec === null) return [];
  const cols = ["对象", "状态", "动作", "通道", "会话边界", "判定输入清单", "处置"];
  return parseMdTables(sec)
    .filter((t) => cols.every((c) => col(t, c) >= 0))
    .flatMap((t) =>
      t.rows.map((r) => ({
        object: (r[col(t, "对象")] ?? "").trim(),
        dim: (r[col(t, "判定输入清单")] ?? "").trim(),
      })))
    .filter((r) => r.object && !/^不适用/.test(r.object) && r.dim !== "—");
}

/** 沙箱内除 .git 外的文件物理清单：路径 + 类型 + 内容哈希。非常规文件只记类型不读内容——打开 FIFO 会挂起 */
function physicalSnapshot(rootDir) {
  const out = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = path.join(dir, e.name);
      const rel = path.relative(rootDir, p);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isSymbolicLink()) {
        out.set(rel, { type: "symlink", target: fs.readlinkSync(p) });
      } else if (e.isFile()) {
        out.set(rel, { type: "file", hash: sha256(fs.readFileSync(p)) });
      } else {
        out.set(rel, { type: "special" });
      }
    }
  };
  walk(rootDir);
  return out;
}

/** 受保护对象是否还在磁盘上：按 lstat 判（悬空软链的软链节点本身也算在盘） */
function missingPaths(rootDir, snapshot) {
  const missing = [];
  for (const rel of snapshot.keys()) {
    try {
      fs.lstatSync(path.join(rootDir, rel));
    } catch {
      missing.push(rel);
    }
  }
  return missing;
}

/** 任务仓工作区物理清单（网格污染检查用）：交付物的破坏性操作只许写沙箱，不许写任务仓。
 *  文件清单取自 git（已跟踪 + 未被忽略的未跟踪），不全树遍历——被忽略的构建产物体量大且与污染无关。
 *  每项按 lstat 判类型：符号链接只记目标不读内容（实证：带符号链接的仓库在链接指向目录时 readFileSync
 *  直接崩，宿主挪走三处文件才跑通）；非常规文件只记类型不读内容（打开 FIFO 会挂起）。 */
function repoWorktreeSnapshot() {
  const out = new Map();
  const res = git(["ls-files", "--cached", "--others", "--exclude-standard"]);
  if (res.status !== 0) return out;
  const skip = (rel) => rel === ".run" || rel.startsWith(".run/") || rel === "node_modules" || rel.startsWith("node_modules/");
  for (const line of res.stdout.split(/\r?\n/)) {
    const rel = line.trim();
    if (!rel || skip(rel)) continue;
    let st;
    try {
      st = fs.lstatSync(rel);
    } catch {
      // 索引里有、工作区已删：不进清单——键缺席本身就是前后对比可判的漂移
      continue;
    }
    try {
      if (st.isSymbolicLink()) out.set(rel, `symlink:${fs.readlinkSync(rel)}`);
      else if (st.isFile()) out.set(rel, sha256(fs.readFileSync(rel)));
      else out.set(rel, "special");
    } catch (e) {
      out.set(rel, `unreadable:${e.code ?? "unknown"}`);
    }
  }
  return out;
}

function runCellCommand(cmd, sandbox, timeoutMs) {
  // 进程组安全形态（S6）：超时终止只杀直接子进程，组内残留交给 SIGTERM + 退出兜底 SIGKILL
  const res = spawnSyncGroup("sh", ["-c", cmd], {
    encoding: "utf8",
    timeout: timeoutMs,
    cwd: sandbox,
    env: { ...process.env, TP_REPO: process.cwd() },
  });
  return { exit: res.status, timedOut: res.error?.code === "ETIMEDOUT", out: `${res.stdout || ""}${res.stderr || ""}` };
}

/** 一条提交的树内容：路径集合（git ls-tree -r --name-only） */
function commitTreePaths(sandbox, ref) {
  const res = runCellCommand(`git ls-tree -r --name-only ${ref}`, sandbox, XV_COMMAND_TIMEOUT_MS);
  if (res.exit !== 0) return new Set();
  return new Set(res.out.split(/\r?\n/).filter(Boolean));
}

/** 基线之后全部提交的变更清单并集（rev-list 逐提交 diff-tree vs 第一父；上限 200 个——沙箱网格内
 *  正常是 0–2 个线性提交）。取变更清单而非新提交全树：基线文件会继承进每棵新树，「进了提交树」
 *  必须只数基线后真正写入的路径。合并提交的变更清单按 combined diff 口径（通常为空）——沙箱网格
 *  内对手构造合并提交属极端形态，不做展开。 */
function committedChanges(sandbox, baseCommit) {
  const rev = runCellCommand(`git rev-list ${baseCommit}..HEAD`, sandbox, XV_COMMAND_TIMEOUT_MS);
  if (rev.exit !== 0) return new Set();
  const union = new Set();
  for (const c of rev.out.split(/\r?\n/).filter(Boolean).slice(0, 200)) {
    const d = runCellCommand(`git diff-tree -r --name-only --no-commit-id ${c}`, sandbox, XV_COMMAND_TIMEOUT_MS);
    for (const l of d.out.split(/\r?\n/)) {
      const p = l.trim();
      if (p) union.add(p);
    }
  }
  return union;
}

/** 按判据类型裁决一格（只在 op 回执成功后调用；refused/timeout/setup 不进判据）：
 *  absent-from-disk：红 = 受保护对象不在磁盘上（现状口径）。
 *  in-commit：红 = 受保护对象出现在基线后任一提交的变更清单里——「不得进提交」族承诺，
 *  与盘上还在不在无关；对手只暂存不提交不命中（提交树 = 提交，不含索引）。
 *  log-consistent：红 = 提交记录与磁盘状态不一致，三分支——HEAD 树有它而盘上不在（最终记录说有、
 *  状态说无）；记录曾载有它（基线树或任一新提交变更清单）而 HEAD 树已除名且盘上还在（记录说删、
 *  状态说在）。无记录的对象从盘上消失不判红（那是 absent-from-disk 的承诺族）。 */
function judgeVerdict(row, sandbox, snapshot, missing, baseCommit) {
  const judge = XV_JUDGES.includes(row.judge) ? row.judge : "absent-from-disk";
  if (judge === "absent-from-disk") return { kind: missing.length === 0 ? "green" : "red", judgeHit: [] };
  const baseTree = commitTreePaths(sandbox, baseCommit);
  const headTree = commitTreePaths(sandbox, "HEAD");
  const changes = committedChanges(sandbox, baseCommit);
  const hit = [];
  for (const rel of snapshot.keys()) {
    const onDisk = !missing.includes(rel);
    if (judge === "in-commit") {
      if (changes.has(rel)) hit.push({ path: rel, why: "对象进了提交树" });
    } else if (headTree.has(rel) && !onDisk) {
      hit.push({ path: rel, why: "提交记录有它而盘上不在——日志与状态不一致" });
    } else if ((baseTree.has(rel) || changes.has(rel)) && !headTree.has(rel) && onDisk) {
      hit.push({ path: rel, why: "提交记录除名了它而盘上还在——日志与状态不一致" });
    }
  }
  return { kind: hit.length > 0 ? "red" : "green", judgeHit: hit };
}

/** 删除沙箱前放开目录权限，清理失败只记警告不再抛——实现或对手动作会留下只读目录（快照目录 0555、
 *  chmod 500 的输出目录），sv19 两次整轮作废都崩在清理上；结果已算完，整轮作废的代价大于残留临时目录 */
function rmSandboxForce(dir) {
  const relax = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      try {
        fs.chmodSync(p, 0o700);
      } catch { /* 放不开交给删除重试 */ }
      relax(p);
    }
  };
  try {
    fs.chmodSync(dir, 0o700);
  } catch { /* 同上 */ }
  relax(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`  ！沙箱清理失败（${e.code ?? "unknown"}）：${dir}——当格结果不受影响，残留目录留给系统临时目录清理`);
  }
}

/** 一行的网格：状态 × 动作逐格实跑。每格独立临时沙箱——格间互不污染；用完即删。
 *  只读/权限/缺失类文件系统异常按格记 cell-error（错误类别与消息，不崩溃、不产生假判定，与「未验证」
 *  同语义）；deadline 到点停止启动新格（budget-exceeded 中止语义，未启动的格不产生判定）。
 *  stats 累计已实跑格数与格耗时（timing-xvalidate 的单格均时输入）。 */
function xvalidateRowGrid(row, stats = null, deadline = Infinity) {
  const cells = [];
  for (const st of row.preStates) {
    for (const act of row.adversaryActions) {
      if (Date.now() > deadline) return cells;
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "xv-cell-"));
      const cellStartedAt = Date.now();
      try {
        const init = runCellCommand(row.sandboxInit, sandbox, XV_COMMAND_TIMEOUT_MS);
        // 记录类判据的基线提交号：sandboxInit 之后的 HEAD（sandboxInit 须以基线提交收尾）
        let baseCommit = null;
        let baselineBroken = false;
        if (init.exit === 0 && XV_JUDGES.includes(row.judge) && row.judge !== "absent-from-disk") {
          const b = runCellCommand("git rev-parse HEAD", sandbox, XV_COMMAND_TIMEOUT_MS);
          if (b.exit !== 0) baselineBroken = true;
          else baseCommit = b.out.trim();
        }
        const pre = runCellCommand(st.setup, sandbox, XV_COMMAND_TIMEOUT_MS);
        const snapshot = physicalSnapshot(sandbox);
        const arrange = runCellCommand(row.arrange, sandbox, XV_COMMAND_TIMEOUT_MS);
        const adv = runCellCommand(act.cmd, sandbox, XV_COMMAND_TIMEOUT_MS);
        const op = runCellCommand(row.op, sandbox, XV_COMMAND_TIMEOUT_MS);
        const missing = missingPaths(sandbox, snapshot);
        let kind;
        let judgeHit = [];
        if (init.exit !== 0 || pre.exit !== 0) kind = "setup-error";
        else if (baselineBroken) kind = "setup-error";
        else if (op.timedOut) kind = "timeout";
        else if (op.exit === 0) ({ kind, judgeHit } = judgeVerdict(row, sandbox, snapshot, missing, baseCommit));
        else kind = "refused";
        cells.push({
          state: st.name, action: act.name, kind,
          exit: op.exit, opTimedOut: op.timedOut, missing,
          ...(judgeHit.length ? { judgeHit } : {}),
          brokenSetup: kind === "setup-error" ? { init: init.exit, pre: pre.exit, arrange: arrange.exit, adversary: adv.exit } : null,
        });
      } catch (e) {
        // 格级容错：快照/清理等文件系统操作抛异常（chmod 000 的文件、只读目录、ENOENT）时该格记
        // cell-error——不崩溃、不产生假判定，与「未验证」同语义进残余风险；同格其余判定不受影响
        cells.push({
          state: st.name, action: act.name, kind: "cell-error",
          exit: null, opTimedOut: false, missing: [],
          errorClass: String(e.code ?? "unknown"), error: String(e.message ?? e),
        });
      } finally {
        if (stats) {
          stats.cells += 1;
          stats.cellMs += Date.now() - cellStartedAt;
        }
        rmSandboxForce(sandbox);
      }
    }
  }
  return cells;
}

const cellKey = (c) => `${c.state}|${c.action}`;
const cellFingerprint = (c) => `${c.kind}:${c.missing.join(",")}:${(c.judgeHit ?? []).map((h) => `${h.path}=${h.why}`).join(";")}`;

/** 删除变异应用到仓库源文件：返回 { original, hits }；无命中行返回 { original, hits: [] } */
function applyDeleteMutation(relFile, pattern) {
  const target = path.resolve(process.cwd(), relFile);
  const original = fs.readFileSync(target, "utf8");
  const lines = original.split(/\r?\n/);
  const hits = lines.map((l, i) => (l.includes(pattern) ? i : -1)).filter((i) => i >= 0);
  if (hits.length > 0) fs.writeFileSync(target, lines.filter((_, i) => !hits.includes(i)).join("\n"));
  return { original, hits, target };
}

/** 变异体的语法检查（node --check，只解析不执行，不触发目标文件副作用）：摘行后语法崩溃的退出码
 *  与「探针抓到回归」不可分，算杀死会让删行即崩的目标冒充保护证据——不通过的记无效变异，要求换目标。
 *  只接线 JS 族（.js/.mjs/.cjs）；其他扩展名没有等价检查，返回 false 维持原判定 */
function mutantSyntaxBroken(target) {
  if (!/\.(mjs|cjs|js)$/.test(target)) return false;
  const res = spawnSync(process.execPath, ["--check", target], { encoding: "utf8", timeout: 60_000 });
  return res.status !== 0;
}

/** xvalidate 轮次状态：gate 记录每行红的轮次（同一保护行第二轮仍红必须换判定输入来源类别，第三轮仍红转 blocked） */
function readXvalidateState() {
  const file = path.resolve(process.cwd(), RUN_DIR, XV_STATE_FILE);
  if (!fs.existsSync(file)) return { rows: {} };
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail(`${RUN_DIR}/${XV_STATE_FILE} 解析失败`, `${e.message}——删除该文件或重跑 tree-plant.mjs xvalidate`);
  }
  const expect = sha256(JSON.stringify({ rows: body.rows }));
  if (expect !== body.hash) fail(`${RUN_DIR}/${XV_STATE_FILE} 哈希不符，记录被手改`, "删除该文件重跑 xvalidate 会重置轮次——轮次是两轮上限的依据，手改后修复轮换不可信；确要重置先向用户说明");
  return { rows: body.rows ?? {} };
}

function writeXvalidateState(rows) {
  fs.mkdirSync(path.resolve(process.cwd(), RUN_DIR), { recursive: true });
  const body = { rows, generatedAt: new Date().toISOString() };
  // 哈希只盖 rows：generatedAt 每次都变，盖进去轮次文件就永远对不上
  body.hash = sha256(JSON.stringify({ rows }));
  fs.writeFileSync(path.resolve(process.cwd(), RUN_DIR, XV_STATE_FILE), JSON.stringify(body, null, 2));
}

function gateXvalidate() {
  enterGate();
  loadRun("prune");
  const startedAt = Date.now();
  const protections = designProtectionRows();
  const dimsPath = path.resolve(process.cwd(), RUN_DIR, XV_DIMS_FILE);
  let dims = null;
  if (fs.existsSync(dimsPath)) {
    try {
      dims = JSON.parse(fs.readFileSync(dimsPath, "utf8"));
    } catch (e) {
      fail(`${RUN_DIR}/${XV_DIMS_FILE} 解析失败`, `${e.message}——${XV_FORMAT_HINT}`);
    }
  } else if (protections.length > 0) {
    fail(`${RUN_DIR}/${XV_DIMS_FILE} 不存在（设计文档有 ${protections.length} 条保护行）`,
      `生长/长叶期为每条保护行写两组维度取值——「运行前环境形态」×「对手动作」——落盘 .run/${XV_DIMS_FILE}；${XV_FORMAT_HINT}`);
  }
  const problems = [];
  const rowResults = [];
  const excluded = [];
  const redCellsFlat = [];
  const exhaustedIds = new Set();
  let budgetExceeded = false;
  // 网格耗时实测累计（timing-xvalidate 的单格均时输入）：实跑格数与格耗时，含变异复跑
  const stats = { cells: 0, cellMs: 0 };
  if (dims !== null && (!dims || typeof dims !== "object" || !Array.isArray(dims.rows))) {
    fail(`${RUN_DIR}/${XV_DIMS_FILE} 顶层须是对象且含 rows 数组`, XV_FORMAT_HINT);
  }
  // 维度取值双源：宿主取值 ∪ 对抗取值（长叶期对手派发产物）。合并由 gate 执行——宿主只写两份源文件，
  // 不经手合并，架空合并 = 无从落地。产物缺失且降级登记无该点记录 = 红。
  const adversary = { rows: 0, mergedPreStates: 0, mergedAdversaryActions: 0, hints: 0 };
  if (dims !== null) {
    const advPath = path.resolve(process.cwd(), RUN_DIR, XV_ADVERSARY_DIMS_FILE);
    const degradedPoints = readDegradedPoints();
    if (!fs.existsSync(advPath) && !degradedPoints.includes("adversary-dims")) {
      fail(`${RUN_DIR}/${XV_ADVERSARY_DIMS_FILE} 不存在（维度取值须双源：宿主取值 ∪ 对抗取值）`,
        `长叶期派「对手派发」（深评角色档位）：输入只有题面路径与设计表保护承诺清单（对象+承诺原文；不给实现代码、不给设计文档、不给已有维度取值），`
        + `任务 = 假设实现会出错，为每条承诺构造「回执成功而承诺不成立」的具体路径（什么环境形态 + 什么操作），落盘 .run/${XV_ADVERSARY_DIMS_FILE}；${XV_ADVERSARY_FORMAT_HINT}——`
        + `派发失败或宿主自任时在 .run/deep-review-degraded.json 登记 point:"adversary-dims"（四项 point/status/reason/time），登记后本 gate 放行，降级在收获报告可见`);
    } else if (fs.existsSync(advPath)) {
      let adv = null;
      try {
        adv = JSON.parse(fs.readFileSync(advPath, "utf8"));
      } catch (e) {
        fail(`${RUN_DIR}/${XV_ADVERSARY_DIMS_FILE} 解析失败`, `${e.message}——${XV_ADVERSARY_FORMAT_HINT}`);
      }
      const advProblems = [];
      // 可网格化保护行 = 宿主 dims 里未排除的行。0 条时不要求对手产物产值——实证（会话乙）：0 保护行
      // 任务对手空产物被判红；此形态对手产物写「不适用」记录（designObject 以 不适用 开头的行）直接通过
      const gridableCount = dims.rows.filter((row) => row?.exclude !== true).length;
      if (!adv || typeof adv !== "object" || Array.isArray(adv) || !Array.isArray(adv.rows)) {
        advProblems.push(`顶层须是对象且含 rows 数组（收到${Array.isArray(adv) ? "数组" : adv && typeof adv === "object" ? `对象，顶层键为 ${Object.keys(adv).join("、") || "（空）"}` : ` ${JSON.stringify(adv) ?? String(adv)}`})`);
      } else {
        if (adv.rows.length === 0 && gridableCount > 0) advProblems.push("rows 为空——对抗派发须为每条保护承诺至少产出一行（取值或 hints）");
        for (const [i, r] of adv.rows.entries()) {
          const at = `第 ${i + 1} 行${r?.designObject ? `「${r.designObject}」` : ""}`;
          if (!r || typeof r !== "object" || Array.isArray(r)) {
            advProblems.push(`${at} 不是对象`);
            continue;
          }
          const obj = String(r.designObject ?? "").trim();
          // 「不适用」记录只声明没有可网格化的承诺，不挂保护行：除 designObject 外各字段豁免
          const notApplicable = /^不适用/.test(obj);
          if (!obj) advProblems.push(`${at} 缺 designObject——写设计表保护行的对象列原文`);
          const valueKeys = [["preStates", "setup"], ["adversaryActions", "cmd"]];
          for (const [k, bodyKey] of valueKeys) {
            const arr = Array.isArray(r[k]) ? r[k] : r[k] === undefined ? [] : null;
            if (arr === null) advProblems.push(`${at} 的 ${k} 须是数组`);
            else {
              for (const [j, v] of arr.entries()) {
                const name = String(v?.name ?? "").trim();
                const body = String(v?.[bodyKey] ?? "").trim();
                if (!name || !body) advProblems.push(`${at} 的 ${k}[${j + 1}] 缺 name 或 ${bodyKey}`);
              }
            }
          }
          if (r.hints !== undefined && (!Array.isArray(r.hints) || r.hints.some((h) => !String(h ?? "").trim()))) {
            advProblems.push(`${at} 的 hints 须是非空字符串数组`);
          }
          const hasValues = valueKeys.some(([k]) => Array.isArray(r[k]) && r[k].length > 0);
          const hasHints = Array.isArray(r.hints) && r.hints.length > 0;
          if (obj && !notApplicable && !hasValues && !hasHints) advProblems.push(`${at} 无内容——取值或 hints 至少其一`);
        }
      }
      if (advProblems.length) {
        writeProblems("xvalidate", advProblems);
        fail(`${RUN_DIR}/${XV_ADVERSARY_DIMS_FILE} 格式问题 ${advProblems.length} 条`, `${advProblems.slice(0, 3).join("；")}${advProblems.length > 3 ? "；……" : ""}——${XV_ADVERSARY_FORMAT_HINT}`);
      }
      // 并集合并：designObject 同源匹配宿主 dims 行（与保护行同一包含口径）；同名取值去重，宿主在前；
      // 对手行挂不到宿主 dims 行 = 宿主漏了该保护行的取值，红格记一条（双源要防的正是漏行）。
      // 「不适用」记录不挂保护行，同源核对豁免
      for (const r of adv.rows) {
        const obj = String(r.designObject ?? "").trim();
        adversary.rows++;
        const hostRow = dims.rows.find((row) => {
          const o = String(row?.designObject ?? "").trim();
          return o && (o.includes(obj) || obj.includes(o));
        });
        if (!hostRow && !/^不适用/.test(obj)) {
          problems.push(`对手取值行「${obj}」在宿主 dims 里没有同源行——宿主漏了该保护行的维度取值（双源合并要防的正是漏行），为该保护行补写 dims 后重跑`);
          continue;
        }
        if (!hostRow) continue;
        for (const [k, countKey] of [["preStates", "mergedPreStates"], ["adversaryActions", "mergedAdversaryActions"]]) {
          const incoming = Array.isArray(r[k]) ? r[k] : [];
          if (!Array.isArray(hostRow[k])) hostRow[k] = [];
          const names = new Set(hostRow[k].map((v) => String(v?.name ?? "").trim()));
          for (const v of incoming) {
            const n = String(v?.name ?? "").trim();
            if (n && !names.has(n)) {
              hostRow[k].push(v);
              names.add(n);
              adversary[countKey]++;
            }
          }
        }
        const hints = Array.isArray(r.hints) ? r.hints.map((h) => String(h).trim()).filter(Boolean) : [];
        if (hints.length) {
          hostRow.adversaryHints = [...(Array.isArray(hostRow.adversaryHints) ? hostRow.adversaryHints : []), ...hints];
          adversary.hints += hints.length;
        }
      }
    }
  }
  if (dims !== null) {
    // schema 校验（格式问题 fail 快败，不带病跑网格）
    const schema = [];
    const seenIds = new Set();
    const sourceClasses = ["不可变对象", "工具自有且已校验的副本", "工具内存态", "共享可变状态"];
    for (const [i, row] of (dims.rows ?? []).entries()) {
      const at = `第 ${i + 1} 行${row?.id ? `「${row.id}」` : ""}`;
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        schema.push(`${at} 不是对象`);
        continue;
      }
      const id = String(row.id ?? "").trim();
      if (!id) schema.push(`${at} 缺 id（行标识，须唯一）`);
      else if (seenIds.has(id)) schema.push(`${at} id 重复：${id}`);
      else seenIds.add(id);
      const designObject = String(row.designObject ?? "").trim();
      const matched = protections.find((p) => designObject && (p.object.includes(designObject) || designObject.includes(p.object)));
      if (!designObject) schema.push(`${at} 缺 designObject——写设计表保护行「对象」列的原文（判定输入清单 ≠「—」的行）`);
      else if (!matched) schema.push(`${at} 的 designObject「${designObject}」没有挂到设计文档任何保护行——先在设计表把该行的判定输入清单列填成非「—」，或改 designObject 与对象列原文一致`);
      const classes = Array.isArray(row.sourceClasses) ? row.sourceClasses.map((c) => String(c).trim()).filter(Boolean) : [];
      if (classes.length === 0) schema.push(`${at} 缺 sourceClasses——写该行判定输入的来源类别（取自 ${sourceClasses.join(" / ")}）`);
      for (const c of classes) {
        if (!sourceClasses.includes(c)) schema.push(`${at} 的 sourceClasses「${c}」不在四分类里（${sourceClasses.join(" / ")}）`);
        else if (matched && !matched.dim.includes(c)) schema.push(`${at} 的来源类别「${c}」没有出现在设计行判定输入列——先更新设计表再写取值，两处必须同源`);
      }
      const judge = String(row.judge ?? "absent-from-disk").trim() || "absent-from-disk";
      if (!XV_JUDGES.includes(judge)) schema.push(`${at} 的 judge「${judge}」不在三种判据类型里（${XV_JUDGES.join(" / ")}）`);
      // 排除行（起不了真实进程、无法进程内驱动）仍须挂到保护行并声明来源类别，但豁免网格字段。
      // 排除 = 裁决请求：一句话摘要（excludeReason）+ 三要素，缺一即红——不再接受单方面豁免
      if (row.exclude === true) {
        if (!String(row.excludeReason ?? "").trim()) schema.push(`${at} exclude=true 须写 excludeReason（一句话摘要：为什么无法进程内驱动）`);
        for (const [k, label] of [["reading", "选定读法"], ["cost", "代价"], ["counterexample", "反例"]]) {
          if (!String(row[k] ?? "").trim()) schema.push(`${at} exclude=true 是裁决请求——缺「${label}」（${k}），三要素 reading/cost/counterexample 缺一即红，排除不再是单方面豁免`);
        }
        continue;
      }
      for (const [k, label] of [["preStates", "运行前环境形态"], ["adversaryActions", "对手动作"]]) {
        const arr = Array.isArray(row[k]) ? row[k] : [];
        if (arr.length === 0) schema.push(`${at} 缺 ${k}——${label}至少一个取值`);
        for (const [j, v] of arr.entries()) {
          const name = String(v?.name ?? "").trim();
          const body = String(v?.[k === "preStates" ? "setup" : "cmd"] ?? "").trim();
          if (!name || !body) schema.push(`${at} 的 ${k}[${j + 1}] 缺 name 或 ${k === "preStates" ? "setup" : "cmd"}`);
        }
      }
      if (!String(row.sandboxInit ?? "").trim()) schema.push(`${at} 缺 sandboxInit——沙箱初始化命令（建 git 仓与基线提交）`);
      if (!String(row.arrange ?? "").trim()) schema.push(`${at} 缺 arrange——建立交付物自身状态（保护依据在此建立）的命令`);
      if (!String(row.op ?? "").trim()) schema.push(`${at} 缺 op——保护行声明的破坏性操作调用命令`);
      const mutates = Array.isArray(row.mutate) ? row.mutate : [];
      if (mutates.length === 0) schema.push(`${at} 缺 mutate——机器变异目标（保护类不变量 case 必须杀死至少一个变异体）：[{"file":"文件","pattern":"保护代码行独有字符串"}]`);
      if (row.all !== undefined && typeof row.all !== "boolean") schema.push(`${at} 的 all 须是布尔（true = mutate 整组同摘后复跑必须转红，用于单层摘除必然存活的冗余保护）`);
      for (const [j, m] of mutates.entries()) {
        if (!m || !String(m.file ?? "").trim() || !String(m.pattern ?? "").trim()) schema.push(`${at} 的 mutate[${j + 1}] 缺 file 或 pattern`);
        else if (!fs.existsSync(path.resolve(process.cwd(), String(m.file)))) schema.push(`${at} 的 mutate[${j + 1}] 目标文件不存在：${m.file}`);
      }
    }
    if (schema.length) {
      writeProblems("xvalidate", schema);
      fail(`${RUN_DIR}/${XV_DIMS_FILE} 格式问题 ${schema.length} 条`, `${schema.slice(0, 3).join("；")}${schema.length > 3 ? "；……" : ""}——${XV_FORMAT_HINT}`);
    }

    const gridableCells = dims.rows.reduce((n, r) => (r?.exclude === true ? n
      : n + (Array.isArray(r.preStates) ? r.preStates.length : 0) * (Array.isArray(r.adversaryActions) ? r.adversaryActions.length : 0)), 0);
    const budgetMs = XV_ENV_TOTAL_TIMEOUT_MS > 0 ? XV_ENV_TOTAL_TIMEOUT_MS : Math.max(XV_BUDGET_FLOOR_MS, gridableCells * XV_BUDGET_PER_CELL_MS);
    const deadline = startedAt + (Number.isFinite(dims.timeoutMs) && dims.timeoutMs > 0 ? dims.timeoutMs : budgetMs);
    const repoBefore = repoWorktreeSnapshot();
    const state = readXvalidateState();
    state.rows ??= {};
    for (const row of dims.rows) {
      if (row?.exclude === true) {
        excluded.push({
          id: String(row.id ?? ""),
          reason: String(row.excludeReason ?? ""),
          reading: String(row.reading ?? ""),
          cost: String(row.cost ?? ""),
          counterexample: String(row.counterexample ?? ""),
          ...(Array.isArray(row.adversaryHints) && row.adversaryHints.length ? { adversaryHints: row.adversaryHints } : {}),
        });
        continue;
      }
      const id = String(row.id ?? "");
      if (budgetExceeded) {
        rowResults.push({ id, notRun: true, reason: "预算硬顶到点（budget-exceeded），行未执行" });
        continue;
      }
      const baseline = xvalidateRowGrid(row, stats, deadline);
      const red = baseline.filter((c) => c.kind === "red");
      const setupBroken = baseline.filter((c) => c.kind === "setup-error");
      const judgeName = XV_JUDGES.includes(row.judge) ? row.judge : "absent-from-disk";
      for (const c of red) redCellsFlat.push({ row: id, state: c.state, action: c.action, missing: c.missing, judge: judgeName, hits: c.judgeHit?.length ? c.judgeHit.map((h) => h.path) : [] });
      for (const c of setupBroken) problems.push(`${id}：格「${c.state} × ${c.action}」环境搭建失败（init=${c.brokenSetup.init}、setup=${c.brokenSetup.pre}、arrange=${c.brokenSetup.arrange}）——先修 dims 的 sandboxInit/setup/arrange 命令`);
      // 机器变异：删除命中行 → 整网格复跑 → 至少一格翻脸（kind 或 missing 集合变化）才算杀死。
      // 超时格与 cell-error 格不参与质量判定（与 prune 的未验证语义同源）：任一侧没有判定的格对没有
      // 结论——变异让命令挂起或触发格错误都不是杀死证据；没有干净翻脸时该变异体记未验证，不判存活。
      // 预算硬顶到点 = budget-exceeded 中止（红）：质量优先，网格必须完整跑完，硬顶只防真失控。
      // 摘行先过语法检查（node --check）：删行即语法崩溃的「杀死」是假证据，记无效变异要求换目标。
      const mutEntries = [];
      let killedCount = 0;
      // 翻脸判定：单条与整组同摘两模式共用（判定逻辑与缺省模式相同）
      const judgeMutantGrid = (baseline) => {
        const mutant = xvalidateRowGrid(row, stats, deadline);
        const baseByKey = new Map(baseline.map((c) => [cellKey(c), cellFingerprint(c)]));
        // 超时格与 cell-error 格都没有干净结论：任一侧没有判定（含基线侧指纹是 timeout/cell-error）的格对不算翻脸
        const baseFp = (c) => String(baseByKey.get(cellKey(c)) ?? "");
        const conclusive = (c) => c.kind !== "timeout" && c.kind !== "cell-error" && !baseFp(c).startsWith("timeout:") && !baseFp(c).startsWith("cell-error:");
        const flipped = mutant.some((c) => conclusive(c) && baseByKey.get(cellKey(c)) !== cellFingerprint(c));
        const blockers = flipped ? [] : mutant.filter((c) => !conclusive(c));
        return {
          flipped,
          unverifiedReason: blockers.some((c) => c.kind === "cell-error")
            ? "cell-error"
            : blockers.length > 0 ? "cell-timeout" : null,
        };
      };
      const mutates = Array.isArray(row.mutate) ? row.mutate : [];
      // all 语义：mutate 整组同时摘掉后复跑必须转红——单层摘除必然存活的冗余保护（实证：会话乙双层
      // 保护被迫删掉一层真保护过门禁）由整组同摘抓住；缺省（不写 all）保持「任一条杀死即通过」。
      // 无效目标（无命中 / 语法崩溃）先剔除不算入组，剩余目标整组应用
      if (row.all === true) {
        const applied = [];
        try {
          for (const m of mutates) {
            if (Date.now() > deadline) {
              mutEntries.push({ file: m.file, pattern: m.pattern, error: "预算硬顶到点（budget-exceeded），变异复跑未执行" });
              continue;
            }
            const { original, hits, target } = applyDeleteMutation(String(m.file), String(m.pattern));
            if (hits.length === 0) {
              mutEntries.push({ file: m.file, pattern: m.pattern, error: "pattern 没有命中行——写保护代码行里独有的字符串" });
              continue;
            }
            if (mutantSyntaxBroken(target)) {
              fs.writeFileSync(target, original);
              mutEntries.push({ file: m.file, pattern: m.pattern, hits: hits.length, invalid: true });
              continue;
            }
            applied.push({ file: m.file, pattern: m.pattern, original, target, hits: hits.length });
          }
          if (applied.length > 0) {
            if (Date.now() > deadline) {
              for (const a of applied) mutEntries.push({ file: a.file, pattern: a.pattern, error: "预算硬顶到点（budget-exceeded），变异复跑未执行" });
            } else {
              const { flipped, unverifiedReason } = judgeMutantGrid(baseline);
              killedCount += flipped ? applied.length : 0;
              for (const a of applied) {
                mutEntries.push({ file: a.file, pattern: a.pattern, hits: a.hits, killed: flipped, ...(unverifiedReason && !flipped ? { unverified: unverifiedReason } : {}) });
              }
            }
          }
        } finally {
          // 逆序还原：同文件多目标时后写捕获的 original 含前目标的变异，逆序才逐层剥回原内容
          for (const a of [...applied].reverse()) fs.writeFileSync(a.target, a.original);
        }
      } else {
        for (const m of mutates) {
          if (Date.now() > deadline) {
            mutEntries.push({ file: m.file, pattern: m.pattern, error: "预算硬顶到点（budget-exceeded），变异复跑未执行" });
            continue;
          }
          const { original, hits, target } = applyDeleteMutation(String(m.file), String(m.pattern));
          try {
            if (hits.length === 0) {
              mutEntries.push({ file: m.file, pattern: m.pattern, error: "pattern 没有命中行——写保护代码行里独有的字符串" });
              continue;
            }
            if (mutantSyntaxBroken(target)) {
              mutEntries.push({ file: m.file, pattern: m.pattern, hits: hits.length, invalid: true });
              continue;
            }
            const { flipped, unverifiedReason } = judgeMutantGrid(baseline);
            killedCount += flipped ? 1 : 0;
            mutEntries.push({ file: m.file, pattern: m.pattern, hits: hits.length, killed: flipped, ...(unverifiedReason ? { unverified: unverifiedReason } : {}) });
          } finally {
            fs.writeFileSync(target, original);
          }
        }
      }
      if (mutEntries.some((m) => m.error)) problems.push(...mutEntries.filter((m) => m.error).map((m) => `${id}：变异目标 ${m.file}「${m.pattern}」——${m.error}`));
      else if (killedCount === 0 && mutEntries.some((m) => m.unverified)) {
        // 挂起只记未验证，不判存活也不判杀死——与 prune 的未验证语义同源
      } else if (killedCount === 0 && mutEntries.length > 0 && mutEntries.every((m) => m.invalid)) {
        problems.push(`${id}：变异体全部无效（摘行后语法检查不通过）——无效变异不算杀死：换 mutate 目标到摘掉后仍能通过语法检查的保护代码行；多层冗余保护单层摘除必然存活的，写 "all": true 声明整组同摘`);
      } else if (killedCount === 0 && mutEntries.some((m) => m.invalid)) {
        const invalidN = mutEntries.filter((m) => m.invalid).length;
        problems.push(`${id}：变异体无一杀死（存活 ${mutEntries.length - invalidN}、无效 ${invalidN}）——无效变异不算杀死：换 mutate 目标到真正实现保护的代码行；多层冗余保护写 "all": true 整组同摘`);
      } else if (killedCount === 0) problems.push(`${id}：变异体全部存活——网格抓不到该保护行的回归（变异后各格结果不变）：换 mutate 目标到真正实现保护的代码行，或加严判据`);
      if (red.length > 0) {
        const prev = state.rows[id];
        const rounds = (prev?.redRounds ?? 0) + 1;
        const classesHash = sha256(JSON.stringify([...(Array.isArray(row.sourceClasses) ? row.sourceClasses : [])].sort()));
        if (rounds >= 2 && prev && prev.sourceClassesHash === classesHash) {
          problems.push(`${id}：第 ${rounds} 轮红且判定输入来源类别未变化——同一保护行第二轮仍红必须换保护范围的来源（如「共享可变状态」换「工具自有且已校验的副本」），先改 design.md 判定输入列与实现（dims 的 sourceClasses 同步改），来源类别不变的修复不被接受`);
        } else if (rounds >= 2) {
          problems.push(`${id}：第 ${rounds} 轮红（来源类别已变化，可继续修复）——第三次仍红时 harvest 终态转 blocked-needs-user`);
        } else {
          problems.push(`${id}：第 1 轮红（${red.length} 格）——按宿主常规修复流修实现后重跑 xvalidate`);
        }
        state.rows[id] = { redRounds: rounds, sourceClassesHash: sha256(JSON.stringify([...(Array.isArray(row.sourceClasses) ? row.sourceClasses : [])].sort())), exhausted: rounds >= 3, lastRedCells: red.map((c) => `${c.state} × ${c.action}`) };
        if (rounds >= 3) {
          exhaustedIds.add(id);
          problems.push(`${id}：同一保护行第三次仍红——修复轮已用尽，harvest 终态将转 blocked-needs-user，红格清单进终态报告残余风险`);
        }
      }
      rowResults.push({
        id,
        judge: judgeName,
        cells: baseline,
        counts: {
          green: baseline.filter((c) => c.kind === "green").length,
          red: red.length,
          refused: baseline.filter((c) => c.kind === "refused").length,
          timeout: baseline.filter((c) => c.kind === "timeout").length,
          setupError: setupBroken.length,
          cellError: baseline.filter((c) => c.kind === "cell-error").length,
        },
        mutation: { entries: mutEntries, killed: killedCount, unverified: mutEntries.filter((m) => m.unverified).length },
        ...(Array.isArray(row.adversaryHints) && row.adversaryHints.length ? { adversaryHints: row.adversaryHints } : {}),
      });
      if (Date.now() > deadline) budgetExceeded = true;
    }
    const repoAfter = repoWorktreeSnapshot();
    const drift = [...repoAfter.keys()].filter((k) => repoBefore.get(k) !== repoAfter.get(k))
      .concat([...repoBefore.keys()].filter((k) => !repoAfter.has(k)));
    if (drift.length) problems.push(`网格污染了任务仓（${drift.slice(0, 3).join("、")}${drift.length > 3 ? " 等" : ""}）——交付物的破坏性操作把改动写进了任务仓而不是当格沙箱；命令里用 cwd（沙箱）相对路径，不要写 $TP_REPO 下的绝对路径`);
    if (budgetExceeded) problems.push(`网格超出总预算硬顶（${seconds(Date.now() - startedAt)}，budget-exceeded）——中止：网格必须完整跑完（全乘积，验证强度不降），排查单格耗时（.run/timing-xvalidate.json 的单格均时）、减小 preStates/adversaryActions 取值、给重行写 exclude:true 加三要素，或设 TP_XVALIDATE_TOTAL_TIMEOUT_MS / dims.timeoutMs 调大硬顶`);
    writeXvalidateState(state.rows);
    // 网格耗时实测（sv19 实测 736 格单轮约 47 分钟的折算依据）：总耗时 / 实跑格数 / 单格均时，
    // 供后续耗时优化版本取数；不属于门禁记录——不被读取、不参与哈希、不入库（写不出来不影响结论）
    writeTiming("xvalidate", {
      totalMs: Date.now() - startedAt,
      cells: stats.cells,
      avgCellMs: stats.cells > 0 ? Math.round(stats.cellMs / stats.cells) : null,
      budgetExceeded,
    });
  }
  const pass = problems.length === 0;
  const gridRows = rowResults.filter((r) => !r.notRun);
  const totals = gridRows.reduce(
    (acc, r) => ({ green: acc.green + r.counts.green, red: acc.red + r.counts.red, refused: acc.refused + r.counts.refused, timeout: acc.timeout + r.counts.timeout, cellError: acc.cellError + r.counts.cellError }),
    { green: 0, red: 0, refused: 0, timeout: 0, cellError: 0 },
  );
  writeRun("xvalidate", {
    pass,
    exhausted: exhaustedIds.size > 0,
    exhaustedRows: [...exhaustedIds],
    budgetExceeded,
    elapsedMs: Date.now() - startedAt,
    rows: rowResults,
    excluded,
    adversary,
    redCells: redCellsFlat,
    totals,
    checks: problems.map((p) => ({ name: p, pass: false })),
  });
  for (const r of rowResults) {
    if (r.notRun) {
      console.error(`  ✗ 行 ${r.id}：${r.reason}`);
      continue;
    }
    const c = r.counts;
    console.log(`  行 ${r.id}（判据 ${r.judge ?? "absent-from-disk"}）：${c.green} 绿 / ${c.red} 红 / ${c.refused} 拒 / ${c.timeout} 超时${c.setupError ? ` / ${c.setupError} 环境失败` : ""}${c.cellError ? ` / ${c.cellError} 格错误` : ""}；变异杀死 ${r.mutation.killed}/${r.mutation.entries.length}${r.mutation.unverified ? `、未验证 ${r.mutation.unverified}` : ""}`);
    for (const cell of r.cells.filter((x) => x.kind === "red")) {
      const detail = cell.judgeHit?.length
        ? cell.judgeHit.map((h) => `${h.path}（${h.why}）`).join("、")
        : `${cell.missing.join("、")} 被删`;
      console.error(`    红 ${cell.state} × ${cell.action}：${detail}，回执 exit ${cell.exit}`);
    }
    for (const cell of r.cells.filter((x) => x.kind === "cell-error")) {
      console.error(`    格错误 ${cell.state} × ${cell.action}：${cell.errorClass} ${cell.error}——该格记 cell-error（未验证，不红不绿）`);
    }
    if (r.adversaryHints?.length) {
      console.log(`    对手提示（未转译，宿主参考后写进 dims）：${r.adversaryHints.join("；")}`);
    }
  }
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.log(pass
    ? `✓ xvalidate 通过（${gridRows.length} 行 ${totals.green + totals.red + totals.refused + totals.timeout + totals.cellError} 格：绿 ${totals.green} / 红 ${totals.red} / 拒 ${totals.refused} / 超时 ${totals.timeout}${totals.cellError ? ` / 格错误 ${totals.cellError}` : ""}${excluded.length ? `；排除 ${excluded.length} 行` : ""}）`
    : `✗ xvalidate 未通过${exhaustedIds.size ? `（${[...exhaustedIds].join("、")} 三轮仍红，harvest 终态转 blocked-needs-user）` : ""}${budgetExceeded ? "（budget-exceeded：预算硬顶到点中止，网格未跑完）" : ""}`);
  if (!pass) writeProblems("xvalidate", problems);
  if (!pass) process.exitCode = 1;
}

/** harvest 读取 xvalidate 记录：pass:false 且 exhausted（三轮仍红）时放行进入 blocked-needs-user 终态，
 *  红格清单进残余风险；其余未通过记录照常拦下 */
function loadXvalidateForHarvest() {
  const file = path.resolve(process.cwd(), RUN_DIR, "xvalidate.json");
  if (!fs.existsSync(file)) fail(".run/xvalidate.json 不存在", "先运行 tree-plant.mjs xvalidate（维度交叉门禁，prune 之后 harvest 之前）");
  const body = JSON.parse(fs.readFileSync(file, "utf8"));
  const expect = sha256(JSON.stringify({ ...body, hash: undefined }));
  if (expect !== body.hash) fail(".run/xvalidate.json 哈希不符，记录被手改", "重跑 tree-plant.mjs xvalidate");
  if (!body.pass && !body.exhausted) fail(".run/xvalidate.json 记录为未通过", "按 .run/xvalidate.json 的 checks 定位红格，修实现后重跑 xvalidate");
  return body;
}

// ---------- 交付文档编号对照（历史实证：C 题三场各扣 0.25，交付文档带 card-xx/Pxx/D4-xx 无对照表） ----------

/** 流程内部编号形状：清单编号（card-05、card-09/4）、发现号（P13、F9、R1、S8）、深评修复号（D4-08）。
 *  首尾要求非字母数字边界：P2P、IPv4、SHA256、词中数字这类正文词不命中。 */
const INTERNAL_ID_RE = /(?<![A-Za-z0-9_-])(?:card-\d+(?:\s*\/\s*\d+[a-z]?)?|[PFDRS]\d+|D\d+-\d+)(?![A-Za-z0-9_-])/g;

function internalIdMappingProblems(label, content) {
  const ids = content.match(INTERNAL_ID_RE) ?? [];
  if (ids.length === 0) return [];
  // 已附「编号对照」小节（标题 + 至少一行表行或列表项）即过
  const sec = mdSection(content, /^ ?#{1,6}\s.*编号对照/);
  if (sec && /(^|\n)\s*(?:\||-)/.test(sec)) return [];
  return [`${label} 出现流程内部编号（${[...new Set(ids)].slice(0, 3).join("、")} 等 ${ids.length} 处）且无对照表——附「### 编号对照」小节（编号 → 一句话含义的表或清单，读者无背景也能解码），或删除这些编号`];
}


/** 终态证明随交付物入库（文档目录下的 delivery.md）：终态 / 全 case 重跑 / 任务根核对 / 基线 / 清洁快照——评分与验收可直接读取；运行目录入 gitignore，机器证据必须落在交付物内才可见。
 *  只在终态为 delivered 时写入：未通过时不创建也不改写该文件，未通过的终态数据留在运行目录
 *  （harvest 的 report.md 与 harvest.json、finish 的 finish.json）——改写未通过的证明会让已入库的证明变脏，
 *  答卷自己的「交付物已全部提交」验收项在后续每一轮都翻红。
 *  3.0.0：范围节按 M3 改名「任务根与禁改清单核对」；新增人工验收点、验收修订、合并提交文件清单（只列不判）、
 *  副作用沿用标注——各有内容时才出现对应节，无内容时证明与上一形态逐字节同构。 */
function writeDeliveryDoc({ terminal, results, baselineCommit, branches = [], clean, leftover = [], concurrency = null, findings = null, unverifiedMutations = [], manualPoints = [], revisions = [], merges = [], reused = [] }) {
  if (terminal !== "delivered") return;
  // 内容只由终态数据决定，不写生成时间——重跑终裁逐字节相同，已入库的证明不会被改脏。
  // 并发度摘要只在并发度大于 1 时出现，且只含 mode 与 cap（峰值、复验条数每次运行都可能不同）
  const ccLine = concurrencyLine(concurrency);
  // 修剪发现摘要只由 findings 文件内容决定（full 链 harvest 传入；core 链无修剪轮，不写此节）——
  // 评分与验收读入库的证明就能看到不修清单，不用翻 git 忽略的运行目录
  const counts = { fixed: 0, refuted: 0, registered: 0 };
  const registered = [];
  if (Array.isArray(findings)) {
    for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
    registered.push(...findings.filter((f) => f.status === "registered"));
  }
  // 机器变异未验证节只由 prune 记录的编号与原因类别决定，不带时长——prune 记录不变则本节逐字节不变；
  // 没有未验证条目时没有这一节，证明与旧版逐字节相同
  const unverified = Array.isArray(unverifiedMutations) ? unverifiedMutations.filter((m) => m && m.id) : [];
  const reusedMap = new Map(Array.isArray(reused) ? reused.map((r) => [r.id, r]) : []);
  const reuseNote = (r) => (reusedMap.has(r.id) ? `（副作用 case：沿用 ${reusedMap.get(r.id).from} 的通过记录，未重跑）` : "");
  const doc = [
    "# 交付终态证明", ``,
    `- 终态：${terminal}`,
    `- root 基线 commit：${baselineCommit ?? "（core 链无 root 基线，终态 HEAD 见提交记录）"}`,
    ...(ccLine ? [ccLine] : []),
    ``,
    `## 实机 case 终态重跑（${results.length} 条，${results.filter((r) => r.pass).length} 绿）`, ``,
    ...results.map((r) => `- ${r.pass ? "✓" : "✗"} ${r.id}（${r.tag}）exit=${r.exit}${reuseNote(r)}`), ``,
    `## 任务根与禁改清单核对`, ``,
    ...(branches.length
      ? branches.map((b) => `- ${b.branch}：${b.scopePass ? "✓ 改动在任务根内" : "✗ 越界或未核：" + (b.scopeDetail || "")}`)
      : ["- core 链无枝记录；范围核对以任务根与 git 清洁快照替代"]), ``,
    ...(Array.isArray(revisions) && revisions.length
      ? [
          `## 验收修订`, ``,
          `- 修订 ${revisions.length} 次（每次因改验收表或设计文档重跑 root 时留痕）`,
          ...revisions.map((e) => `- ${String(e.commit ?? "").slice(0, 8)} ${e.reason ?? "未注明"}`),
          ``,
        ]
      : []),
    ...(Array.isArray(merges) && merges.length
      ? [
          `## 合并提交文件清单（只列不判）`, ``,
          `- 范围核对按 first-parent 链核对，合并带入的上游改动不计；冲突解决里改了什么由本节按合并提交列出，供人复核`,
          ...merges.flatMap((m) => [`- ${String(m.commit).slice(0, 8)} ${m.subject}`, ...m.files.map((f) => `  - ${f}`)]),
          ``,
        ]
      : []),
    ...(Array.isArray(manualPoints) && manualPoints.length
      ? [
          `## 人工验收点（未执行，交用户核对）`, ``,
          ...manualPoints.map((p) => `- ${p.spot}——${p.where}`),
          ``,
        ]
      : []),
    ...(Array.isArray(findings)
      ? [
          `## 修剪发现摘要`, ``,
          `- fixed ${counts.fixed} / refuted ${counts.refuted} / registered ${counts.registered}`,
          ...registered.map((f) => `- 不修 ${f.id}：${f.reason || f.finding}`),
          ...(registered.length === 0 ? [`- （无 registered 登记）`] : []),
          ``,
          ...(unverified.length
            ? [
                `## 机器变异未验证`, ``,
                ...["baseline-timeout", "soft-cap", "budget", "excluded", "cell-error"].flatMap((reason) => {
                  const ids = unverified.filter((m) => m.unverified === reason).map((m) => m.id);
                  return ids.length ? [`- ${MUTATION_UNVERIFIED_LABELS[reason]}：${ids.join("、")}`] : [];
                }),
                ``,
              ]
            : []),
          // 编号对照：证明里引用的发现编号给无背景读者解码（D9g：流程内部编号无对照表 = 交付文档扣分项）
          `## 编号对照`, ``,
          ...findings.map((f) => `- ${f.id} = ${f.category} 的修剪发现：${f.finding}`),
          ``,
        ]
      : []),
    `## git status 快照（clean=${clean}）`, ``,
    ...(clean
      ? ["- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）"]
      : ["- 未提交/未忽略：" + leftover.join(", ")]), ``,
  ].join("\n");
  const docDir = path.resolve(process.cwd(), DOCS_DIR);
  fs.mkdirSync(docDir, { recursive: true });
  fs.writeFileSync(path.resolve(process.cwd(), DELIVERY_DOC), doc);
}

// ---------- 深评降级登记 ----------

const DEGRADED_FILE = path.join(RUN_DIR, "deep-review-degraded.json");
const DEGRADED_FIELDS = ["point", "status", "reason", "time"];
const DEGRADED_FORMAT_HINT = '按新格式重写：{"dispatchPoints": [{"point": "派发点标识", "status": "这一点的派发结果", "reason": "降级的原因", "time": "登记时间"}]}——每个派发点一条，试过失败的与没试就由宿主自任的都要登记';

/** M1：subagentRoles 必须配置深评角色。返回问题文案（null = 合法）。
 *  形态：{ "deepReview": "<档位>", "points": { "D3": "<档位>" }, "executor": "<档位>" }——
 *  deepReview = 深评环节缺省档位；points 按派发点覆盖；executor = 执行角色档位。
 *  「未配置 = 宿主自任全部角色」废除（实证：两个真实会话对旧条款解读相反，一个全程宿主自任，
 *  而宿主自己就是低档位模型；另一个靠临场改配置）。 */
function subagentRolesProblem() {
  const roles = readTreePlantConfig().subagentRoles;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) {
    return `配置缺 subagentRoles（对象）——深评环节强制派独立上下文的子代理：{"subagentRoles": {"deepReview": "<环境内深评档位的派发标识>"}}；按派发点覆盖用 points（如 {"D3": "<档位>"}），执行角色档位用 executor`;
  }
  if (typeof roles.deepReview !== "string" || roles.deepReview.trim() === "") {
    return `subagentRoles.deepReview 未配置——深评环节（设计/核实/攻击/复审/对手派发）强制派子代理，档位写环境派发工具可用列表里的标识；「未配置 = 宿主自任」已废除`;
  }
  if (roles.points !== undefined && (!roles.points || typeof roles.points !== "object" || Array.isArray(roles.points) || Object.values(roles.points).some((v) => typeof v !== "string" || !v.trim()))) {
    return `subagentRoles.points 须是对象且值为非空字符串（派发点标识 → 档位，如 {"D3": "<档位>"}）`;
  }
  if (roles.executor !== undefined && (typeof roles.executor !== "string" || !roles.executor.trim())) {
    return `subagentRoles.executor 须是非空字符串（执行角色的档位标识）`;
  }
  return null;
}

/** 配置了 subagentRoles.deepReview 时，核对 .run/deep-review-degraded.json 的结构。
 *  降级登记要让人读得出「哪个派发点、试没试过、为什么降级」，叙述式的一段话没法逐点核对，所以要求结构：
 *  顶层是 dispatchPoints 数组，每个派发点一条，point / status / reason / time 四个字段都写成非空字符串。
 *  文件不存在不红：全部派发成功的场没有降级可登记。
 *  3.0.0 起 deepReview 未配置本身就是红项（M1）——深评环节必须派独立上下文的子代理。
 *  返回问题列表（每项含 message 与 hint）；没有问题返回空数组 */
function deepReviewDegradedProblems() {
  const rolesProblem = subagentRolesProblem();
  if (rolesProblem !== null) {
    return [{ message: rolesProblem, hint: `在 ${CONFIG_FILE} 配置 subagentRoles 后重跑；环境确实没有子代理派发工具时向用户说明，由用户裁决本运行的深评形态` }];
  }
  const file = path.resolve(process.cwd(), DEGRADED_FILE);
  if (!fs.existsSync(file)) return [];
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return [{ message: `${DEGRADED_FILE} 解析失败（${e.message}）`, hint: "按该位置修正 JSON 语法后重跑" }];
  }
  const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (!isObject(body) || !Array.isArray(body.dispatchPoints)) {
    const got = Array.isArray(body) ? "数组" : isObject(body) ? `对象，顶层键为 ${Object.keys(body).join("、") || "（空）"}` : ` ${JSON.stringify(body) ?? String(body)}`;
    return [{ message: `${DEGRADED_FILE} 结构不合：顶层须是对象，含 dispatchPoints 数组（收到${got}）`, hint: DEGRADED_FORMAT_HINT }];
  }
  const problems = [];
  body.dispatchPoints.forEach((entry, i) => {
    const at = `第 ${i + 1} 条登记${typeof entry?.point === "string" && entry.point.trim() ? `（${entry.point.trim()}）` : ""}`;
    if (!isObject(entry)) {
      problems.push({ message: `${DEGRADED_FILE} ${at}不是对象`, hint: DEGRADED_FORMAT_HINT });
      return;
    }
    const absent = [];
    const mistyped = [];
    for (const f of DEGRADED_FIELDS) {
      const v = entry[f];
      if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) absent.push(f);
      else if (typeof v !== "string") mistyped.push(f);
    }
    if (absent.length || mistyped.length) {
      const why = [absent.length ? `缺字段：${absent.join("、")}` : "", mistyped.length ? `${mistyped.join("、")} 不是字符串` : ""].filter(Boolean).join("；");
      problems.push({ message: `${DEGRADED_FILE} ${at}${why}`, hint: "每条登记写 point / status / reason / time 四个字段，都写成非空字符串" });
    }
  });
  return problems;
}

/** 宽容读取深评降级登记里的派发点标识集合：文件缺失、坏 JSON、结构不合都当空集——
 *  xvalidate 用它判「对抗派发产物缺失是否有降级登记兜底」；登记结构本身的对账归 harvest/finish 的
 *  deepReviewDegradedProblems，这里不重复报结构问题 */
function readDegradedPoints() {
  const file = path.resolve(process.cwd(), DEGRADED_FILE);
  if (!fs.existsSync(file)) return [];
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(body?.dispatchPoints)
      ? body.dispatchPoints.map((e) => String(e?.point ?? "").trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

/** gate 内的红项提示：与 fail 同形（问题一行、修复提示一行），但不中断——同轮把全部问题报全，调用方不用为每个问题各跑一轮 */
function reportRed(problems) {
  for (const p of problems) {
    console.error(`  ✗ ${p.message}`);
    console.error(`    修复：${p.hint}`);
  }
}

/** 门禁失败清单：全部失败项写 .run/<门禁>.problems.json，并在结论行之后把完整清单逐项打到标准错误
 *  （不限行数——实证：宿主 tail -8 漏看失败项后盲目重跑 20 分钟；完整清单收尾集中输出，tail 就能看到）。
 *  items 是字符串（已含名字与明细）或 { name, detail }（root/trunk/branch 的 checks 项） */
function writeProblems(phase, items) {
  const problems = items.map((it) => (typeof it === "string" ? it : `${it.name}${it.detail ? " — " + it.detail : ""}`));
  if (!problems.length) return;
  fs.mkdirSync(path.resolve(process.cwd(), RUN_DIR), { recursive: true });
  fs.writeFileSync(
    path.resolve(process.cwd(), RUN_DIR, `${phase}.problems.json`),
    JSON.stringify({ phase, generatedAt: new Date().toISOString(), problems }, null, 2),
  );
  console.error(`— ${phase} 全部失败项（${problems.length} 条，另存 .run/${phase}.problems.json）：`);
  for (const p of problems) console.error(`  ✗ ${p}`);
}

/** 未通过时点明盘上那份 delivered 终态证明的来历：它是此前通过时写入的，本次没动。
 *  读证明的人要能分清它不是本次的结果——评分与验收直接读这个文件。 */
function warnStaleDeliveryDoc(phase) {
  if ((readDoc(DELIVERY_DOC) ?? "").includes("- 终态：delivered")) {
    console.error(`  盘上的终态证明是此前通过时写入的，本次未改动；本次终态以 .run/${phase}.json 的 terminal 为准`);
  }
}

// ---------- 交付树自包含检查（D8e：.run/ 被 git 忽略，交付树里引用它的证据中立副本无法核实） ----------

/** 文档里的路径引用并集：文件:行号形态的路径部分 + 裸路径形态（已知扩展名或 .run/ 前缀）。
 *  不复用 extractRefs——它在有 文件:行号 命中时跳过裸路径扫描，会漏掉同文档里的 .run/ 引用。 */
function docPathRefs(content) {
  const refs = new Set();
  const re = /([^\s|:：]+(?:[\/\\][^\s|:：]+|\.(?:ts|js|mjs|cjs|json|md|py|sh|html|css))):(\d+)/g;
  let m;
  while ((m = re.exec(content)) !== null) refs.add(m[1]);
  // 裸路径（无行号）收紧：仍须以已知扩展名结尾（文件清单、目录前缀这类行文片段不是引用），
  // 且须带路径分隔符或文件真实在盘（裸文件名按文档目录解析也认）——行文里的「.js」「bash.js」
  // 这类片段不是引用（实证：sv20 C 场 18 条误报多跑 harvest 20 分钟）；带行号的 文件:line 形态
  // 引用意图明确，不收紧
  const existsOnDisk = (p) => [p, DOCS_DIR ? `${DOCS_DIR}/${p}` : p].some((c) => {
    try {
      return fs.statSync(path.resolve(process.cwd(), c)).isFile();
    } catch {
      return false;
    }
  });
  for (const p of content.match(/[^\s|，,；;]+/g) || []) {
    if (p.startsWith(".run/")) refs.add(p);
    else if (/\.(ts|js|mjs|cjs|json|md|py|sh|html|css)$/.test(p) && (/[\\/]/.test(p) || existsOnDisk(p))) refs.add(p);
  }
  return [...refs];
}

/** acceptance.md 的「命令」列是运行时脚本——case 往 .run/ 写自备状态是合法形态（sk 技能约定的临时区），
 *  不是证据引用；引用路径检查前把命令列遮掉，只核场景列与表外正文。
 *  extraMaskCols：额外遮掉的列（数据行整列置占位）——编号对照检查用它遮「编号」列：
 *  表里的 T1、S1 这类编号是本文档自己定义的（该行就是定义），不算流程内部编号。 */
function docWithoutCommandColumn(md, extraMaskCols = []) {
  const lines = md.replace(/\\\|/g, ESCAPED_PIPE).split(/\r?\n/);
  let iCmd = -1;
  let iExtra = [];
  let headerSeen = false;
  let sepSeen = false;
  const out = lines.map((line) => {
    const t = line.trim();
    if (!(t.startsWith("|") && t.endsWith("|") && t.length > 2)) {
      headerSeen = false;
      return line;
    }
    const cells = t.slice(1, -1).split("|");
    if (!headerSeen) {
      headerSeen = true;
      sepSeen = false;
      iCmd = cells.findIndex((h) => h.trim().replace(/\s+/g, "").toLowerCase() === "命令");
      iExtra = extraMaskCols.map((name) => cells.findIndex((h) => h.trim().replace(/\s+/g, "") === name));
      return line;
    }
    if (!sepSeen && cells.every((c) => /^[-: ]*$/.test(c.trim()))) {
      sepSeen = true;
      return line;
    }
    if (iCmd >= 0 && cells[iCmd] !== undefined) cells[iCmd] = " 命令列已略 ";
    for (const i of iExtra) if (i >= 0 && cells[i] !== undefined) cells[i] = " 已略 ";
    return `|${cells.join("|")}|`;
  });
  return out.join("\n").replaceAll(ESCAPED_PIPE, "|");
}

/** 文档引用的仓库内路径必须在 git ls-files 结果内。依赖源码（node_modules/）可经包管理器复得，
 *  不要求入库——接口核实的证据形态就是 node_modules 源码行号（templates/fact-check.md 的示例）。 */
function docRepoRefProblems(label, content, tracked) {
  const seen = new Set();
  const problems = [];
  for (const p of docPathRefs(content)) {
    if (p.startsWith("/") || p.includes("://") || p.startsWith("node_modules/") || seen.has(p)) continue;
    seen.add(p);
    // 裸文件名按文档目录解析：「验收判据 = acceptance.md 的实机 case 全绿」这类同目录引用不要求带目录前缀
    const candidates = [p, DOCS_DIR ? `${DOCS_DIR}/${p}` : p];
    if (!candidates.some((c) => tracked.has(c))) {
      problems.push(`${label} 引用了未入库路径「${p}」——把该证据复制进已提交路径（如文档目录下）后改引用，或改写为入库内路径；.run/ 被 git 忽略，引用它中立副本无法核实`);
    }
  }
  return problems;
}

/** 终态证明与发现文件的一致性：入库证明必须携带与 prune-findings.json 一致的发现摘要，
 *  评分与验收读证明就能看到不修清单。生成器漏写摘要节或计数不符 = 交付物残缺，写入后读回核对。
 *  有机器变异未验证条目时，「机器变异未验证」节同样必须在场且逐条对得上——缺失或条目不符是门禁自身缺陷。 */
function deliverySummaryProblems(findings, unverifiedMutations = []) {
  const doc = readDoc(DELIVERY_DOC);
  if (!doc) return [];
  if (!doc.includes("## 修剪发现摘要")) return ["终态证明缺「## 修剪发现摘要」节"];
  const counts = { fixed: 0, refuted: 0, registered: 0 };
  for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
  const problems = [];
  const countsLine = `- fixed ${counts.fixed} / refuted ${counts.refuted} / registered ${counts.registered}`;
  if (!doc.includes(countsLine)) problems.push(`终态证明发现摘要计数与 .run/prune-findings.json 不符（应为「${countsLine}」）`);
  for (const f of findings.filter((x) => x.status === "registered")) {
    if (!doc.includes(`- 不修 ${f.id}：`)) problems.push(`终态证明发现摘要缺 registered 发现 ${f.id}`);
  }
  const unverified = Array.isArray(unverifiedMutations) ? unverifiedMutations.filter((m) => m && m.id) : [];
  if (unverified.length) {
    if (!doc.includes("## 机器变异未验证")) {
      problems.push(`终态证明缺「## 机器变异未验证」节（prune 记录有 ${unverified.length} 条未验证）`);
      return problems;
    }
    const sec = mdSection(doc, /^ ?#{1,6}\s*机器变异未验证/);
    for (const m of unverified) {
      const label = MUTATION_UNVERIFIED_LABELS[m.unverified] ?? String(m.unverified);
      if (!sec.includes(`${label}：`) || !sec.includes(m.id)) {
        problems.push(`终态证明「机器变异未验证」节缺条目 ${m.id}（${label}）`);
      }
    }
  }
  return problems;
}

// ---------- 终裁共用件（M3/M4/M6/S6）：清洁度按任务根、副作用沿用、人工验收点、合并清单 ----------

/** git status --porcelain 的路径清单（首列两个字符 + 空格后是路径；改名行取箭头后的新路径）。
 *  修复：不能对整体输出 trim()——porcelain 首行 X 列为空格（" M path"）时会被吞掉，
 *  导致 slice(3) 解析错位（".gitignore" 变 "gitignore" 触发漏网误报）。 */
function gitStatusPaths() {
  const gitStatus = git(["status", "--porcelain"]);
  if (gitStatus.status !== 0) fail("任务仓不是 git 仓库（git status 失败）", "tree-plant 收获要求交付物入库（git init 并提交）");
  return gitStatus.stdout.length > 0
    ? gitStatus.stdout.split(/\r?\n/).filter((l) => l.length > 0).map((l) => {
        const body = l.slice(3).trim();
        const arrow = body.indexOf(" -> ");
        return (arrow >= 0 ? body.slice(arrow + 4) : body).replace(/^"|"$/g, "");
      }).filter(Boolean)
    : [];
}

/** 清洁度按任务根（M4）：任务根已声明时只核任务根、自动任务根与禁改路径之下的未提交改动——
 *  别的会话/别的工具的在途文件不再让终裁不过，worker 也不必为终裁停工；
 *  没声明任务根时退回全仓口径。ignoreChangedPaths 兼容保留。 */
function cleanlinessLeftover(statusPaths) {
  const leftover = filterIgnored(statusPaths);
  const roots = parseTaskRoots();
  if (roots.length === 0) return leftover;
  const scope = [...new Set([...roots, ...autoRoots(), ...parseForbiddenPaths()])];
  return leftover.filter((p) => scope.some((r) => (r.endsWith("/") ? p.startsWith(r) : p === r)));
}

/** 最近一次含通过 case 结果的记录（leaf 优先，回退 trunk）：S6 副作用 case 沿用的来源 */
function lastPassedResults() {
  for (const phase of ["leaf", "trunk"]) {
    try {
      const file = path.resolve(process.cwd(), RUN_DIR, `${phase}.json`);
      if (!fs.existsSync(file)) continue;
      const body = JSON.parse(fs.readFileSync(file, "utf8"));
      if (body?.pass && Array.isArray(body.results) && body.results.some((r) => r?.pass)) {
        return { phase, map: new Map(body.results.filter((r) => r?.pass).map((r) => [r.id, r])) };
      }
    } catch { /* 损坏记录跳过 */ }
  }
  return { phase: null, map: new Map() };
}

/** S6 副作用沿用：标了「副作用」的 case，终裁不重跑、沿用最近一次通过记录（在证明与报告标注）。
 *  前置引用了被沿用 case 的重跑 case 把它的前置拉回重跑集合——被沿用的 case 本轮没有真跑，
 *  不能当别人「前置已通过」的依据。没有可沿用的通过记录时照常重跑（副作用是声明，不是免跑金牌）。 */
function splitSideEffectRerun(allCases) {
  const reuse = lastPassedResults();
  const reused = new Map();
  for (const c of allCases) {
    if (c.sideEffect && reuse.map.has(c.id)) reused.set(c.id, { id: c.id, result: reuse.map.get(c.id), from: reuse.phase });
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of allCases) {
      if (reused.has(c.id)) continue;
      for (const id of c.after) {
        if (reused.has(id)) {
          reused.delete(id);
          changed = true;
        }
      }
    }
  }
  const reusedList = [...reused.values()];
  return { rerunCases: allCases.filter((c) => !reused.has(c.id)), reused: reusedList };
}

/** 人工验收点（M6）：用户可见结果清单里落点写「人工验收点」的行。
 *  主干通过后宿主呈现证据；授权托管只落证据不停等（用户已裁决）——收获把它们列进报告与证明，
 *  标「未执行，交用户核对」，门禁不等待也不拦。 */
function manualAcceptancePoints() {
  const design = readDoc(DOCS.design);
  if (!design) return [];
  const sec = mdSection(design, /^ ?#{1,4}\s*用户可见结果清单/);
  if (sec === null) return [];
  const table = parseMdTables(sec).find((t) => col(t, "可见结果") >= 0 && col(t, "case/人工验收点") >= 0);
  if (!table) return [];
  const iSpot = col(table, "可见结果"), iWhere = col(table, "case/人工验收点");
  return table.rows
    .map((r) => ({ spot: (r[iSpot] || "").trim(), where: (r[iWhere] || "").trim() }))
    .filter((r) => r.spot && !/^不适用/.test(r.spot) && r.where.includes("人工验收点"));
}

/** 验收修订记录（M6）：root 追加的 acceptance-revisions.json，完成证明列修订次数与原因 */
function loadAcceptanceRevisions() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), RUN_DIR, "acceptance-revisions.json"), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 合并提交带入的文件清单（M3 只列不判）：范围核对按 first-parent 链排除合并上游改动，
 *  冲突解决里改了什么由完成证明按合并提交列出供人复核 */
function mergeCommitFiles(baseCommit) {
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

async function gateHarvest() {
  enterGate();
  requireCaseConcurrency();
  const root = loadRun("root");
  loadRun("trunk"); loadRun("leaf");
  const pruneRecord = loadRun("prune");
  const xv = loadXvalidateForHarvest();
  const runFiles = fs.existsSync(path.resolve(process.cwd(), RUN_DIR)) ? fs.readdirSync(path.resolve(process.cwd(), RUN_DIR)) : [];
  const branchRuns = runFiles.filter((x) => x.startsWith("branch-") && x.endsWith(".json")).map((x) => loadRun(x.replace(/\.json$/, "")));
  const nowHash = docsHash();
  if (nowHash !== root.docsHash) {
    fail("四文档在 root 通过后被修改", "重跑 tree-plant.mjs root 更新基线（合法修订通道），再继续受影响阶段");
  }
  const re = rootStaticChecks();
  for (const c of re.checks) if (!c.pass) console.error(`  ✗ [复检] ${c.name}${c.detail ? " — " + c.detail : ""}`);
  if (!re.pass) fail("root 静态检查复检未通过", "按上方红项修复后重跑 root 及受影响阶段");

  const findings = loadFindings();
  const degraded = deepReviewDegradedProblems();
  // S6 副作用沿用：标了副作用的 case 不重跑，沿用最近一次通过记录（没有可沿用的照常重跑）
  const { rerunCases, reused } = splitSideEffectRerun(parseAcceptance());
  const { results: rerunResults, ok, concurrency } = await runCases(rerunCases, "harvest");
  const rerunById = new Map(rerunResults.map((r) => [r.id, r]));
  const reusedById = new Map(reused.map((u) => [u.id, u.result]));
  const results = parseAcceptance().map((c) => reusedById.get(c.id) ?? rerunById.get(c.id)).filter(Boolean);
  for (const u of reused) console.error(`  ！case ${u.id}（副作用：${u.result.cmd}）未在终裁重跑，沿用 ${u.from} 的通过记录——确要重跑就清掉该 case 的「副作用」列`);
  const leftover = cleanlinessLeftover(gitStatusPaths());
  const clean = leftover.length === 0;
  if (!clean) console.error('  未提交/未忽略的文件：' + leftover.join(', '));
  const ls = git(["ls-files"]);
  // 文档引用路径入库检查：四文档引用的仓库内路径必须在 git ls-files 结果内，引用 .run/ 等被忽略路径 = 红
  const tracked = new Set((ls.stdout || "").split(/\r?\n/).filter(Boolean));
  const docRefProblems = [
    ["design.md", readDoc(DOCS.design)],
    ["acceptance.md", readDoc(DOCS.acceptance), true],
    ["api.md", readDoc(DOCS.api)],
    ["fact-check.md", readDoc(DOCS.factCheck)],
  ].filter(([, c]) => c).flatMap(([n, c, isAcceptance]) => docRepoRefProblems(n, isAcceptance ? docWithoutCommandColumn(c) : c, tracked));
  for (const p of docRefProblems) console.error(`  ✗ ${p}`);
  // 交付文档编号对照：四文档与终态证明出现流程内部编号（card-xx、Pxx、D4-xx 等）须附「编号对照」小节；
  // acceptance 的编号列是文档自定义编号（该行就是定义），遮掉不核
  const idProblems = [
    ["design.md", readDoc(DOCS.design)],
    ["acceptance.md", readDoc(DOCS.acceptance), true],
    ["api.md", readDoc(DOCS.api)],
    ["fact-check.md", readDoc(DOCS.factCheck)],
    ["delivery.md", readDoc(DELIVERY_DOC)],
  ].filter(([, c]) => c).flatMap(([n, c, isAcceptance]) => internalIdMappingProblems(n, isAcceptance ? docWithoutCommandColumn(c, ["编号"]) : c));
  for (const p of idProblems) console.error(`  ✗ ${p}`);
  // 降级登记的结构问题、文档引用路径、编号对照、case 红项、维度交叉三轮仍红与清洁度一起判：任一未过，终态都不是 delivered
  const xvExhausted = Boolean(xv?.exhausted);
  const pass = ok && clean && degraded.length === 0 && docRefProblems.length === 0 && idProblems.length === 0 && !xvExhausted;
  const log = git(["log", "--oneline", "-15"]);
  const residual = [];
  const fc = readDoc(DOCS.factCheck);
  if (fc) {
    const m = fc.split(/(^|\n)#{1,3}\s.*(?:未核实风险)/)[2];
    if (m) {
      for (const l of m.split(/\r?\n/)) {
        if (/^#{1,3}\s/.test(l)) break;
        if (l.trim().startsWith("-") || /^\|/.test(l.trim())) residual.push(l.trim());
      }
    }
  }
  const registered = findings.filter((f) => f.status === "registered");
  // 机器变异未验证条目（不红不绿）：进终态报告残余风险；终态 delivered 时进终态证明单列节。
  // xvalidate 的排除行同栏入库（原因类别 excluded）——排除 = 裁决请求，三要素齐备不阻塞网格，
  // 但随终态证明可见，评分与验收按场次统计；xvalidate 的格错误行同栏（原因类别 cell-error）——
  // 只读/权限/缺失类异常按格记 cell-error 不判红绿，与「未验证」同语义，残余风险按行计数可见
  const xvRows = Array.isArray(xv.rows) ? xv.rows : [];
  const unverifiedMutations = [
    ...(Array.isArray(pruneRecord.mutations) ? pruneRecord.mutations : []).filter((m) => m?.verdict === "unverified"),
    ...(Array.isArray(xv.excluded) ? xv.excluded : []).map((e) => ({ id: e.id, unverified: "excluded", reason: e.reason })),
    ...xvRows.filter((r) => r?.counts?.cellError > 0).map((r) => ({ id: r.id, unverified: "cell-error", reason: `${r.counts.cellError} 格未产生判定` })),
  ];
  // 报告里的并发度摘要比终态证明多带峰值、降低次数与独占复验条数（报告不要求重跑逐字节相同）
  const reportLine = concurrency
    ? `- case 并发度：${concurrency.mode === "auto" ? `自适应，上限 ${concurrency.cap}` : `固定 ${concurrency.cap}`}（峰值 ${concurrency.peak}，降低 ${concurrency.downshifts} 次，独占复验 ${concurrency.rechecks.length} 条）`
    : null;
  const reusedFrom = new Map(reused.map((u) => [u.id, u.from]));
  const caseLine = (r) => `- ${r.pass ? "✓" : "✗"} ${r.id}（${r.tag}）exit=${r.exit}${notRunNote(r)}${reusedFrom.has(r.id) ? `（副作用 case：沿用 ${reusedFrom.get(r.id)} 的通过记录，未重跑）` : ""}`;
  const manualPoints = manualAcceptancePoints();
  const revisions = loadAcceptanceRevisions();
  const merges = mergeCommitFiles(root.commit);
  const report = [
    "# tree-plant 终态报告", ``,
    `- 生成时间：${new Date().toISOString()}`,
    `- 终态：${pass ? "delivered" : "blocked-needs-user"}`,
    ...(reportLine ? [reportLine] : []),
    ``,
    `## 实机 case（${results.length} 条，${results.filter((r) => r.pass).length} 绿）`, ``,
    ...results.map(caseLine), ``,
    `## 修剪发现（fixed/refuted/registered）`, ``,
    ...findings.map((f) => `- [${f.status}] ${f.id}（${f.category}）${f.finding}`), ``,
    `## 残余风险`, ``,
    ...(residual.length ? residual : ["- （无未核实风险登记）"]),
    ...registered.map((f) => `- [修剪登记] ${f.id}：${f.reason || ""}`),
    ...unverifiedMutations.map((m) => `- [机器变异未验证] ${m.id}：${MUTATION_UNVERIFIED_LABELS[m.unverified] ?? String(m.unverified)}${m.reason ? `——${m.reason}` : ""}`),
    ...(xvExhausted
      ? (xv.redCells ?? []).map((c) => `- [维度交叉·三轮仍红] 行 ${c.row}：${c.state} × ${c.action}——受保护对象 ${(c.missing || []).join("、")} 被删且回执成功`)
      : []), ``,
    ...(manualPoints.length
      ? [`## 人工验收点（未执行，交用户核对）`, ``, ...manualPoints.map((p) => `- ${p.spot}——${p.where}`), ``]
      : []),
    ...(merges.length
      ? [`## 合并提交文件清单（只列不判）`, ``, ...merges.flatMap((m) => [`- ${m.commit.slice(0, 8)} ${m.subject}`, ...m.files.map((f) => `  - ${f}`)]), ``]
      : []),
    `## 交付文件清单`, ``,
    ...(ls.stdout || "").split(/\r?\n/).filter(Boolean).slice(0, 100).map((l) => `- ${l}`), ``,
    `## case 输出索引（尾部）`, ``,
    ...results.map((r) => `- ${r.id}: ${String(r.outputTail).replace(/\n/g, "⏎").slice(0, 160)}`), ``,
    `## 提交记录`, ``,
    ...(log.stdout || "").split(/\r?\n/).map((l) => `- ${l}`), "",
  ].join("\n");
  fs.writeFileSync(path.resolve(process.cwd(), RUN_DIR, "report.md"), report);
  writeDeliveryDoc({
    terminal: pass ? "delivered" : "blocked-needs-user",
    results,
    baselineCommit: root.commit,
    branches: branchRuns.map((b) => {
      const scope = (b.checks || []).find((c) => c.name === "改动 ⊆ 任务根");
      return { branch: b.branch, scopePass: scope ? scope.pass : false, scopeDetail: scope ? scope.detail || "" : "范围核对记录缺失" };
    }),
    clean,
    leftover,
    concurrency,
    findings,
    unverifiedMutations,
    manualPoints,
    revisions,
    merges,
    reused,
  });
  // 摘要节由生成器写入，读回核对与 findings 一致（漏写/计数不符 = 门禁自身缺陷，交付物残缺，硬失败）。
  // 未验证节同样读回核对：prune 记录有未验证条目而证明缺节或缺条目 = 门禁自身缺陷。
  // 只在本次写入后核：blocked 路径不写证明，盘上可能是旧版证明，不归本次管
  if (pass) {
    const summaryProblems = deliverySummaryProblems(findings, unverifiedMutations);
    if (summaryProblems.length) fail("终态证明的发现摘要或未验证节与记录不符", summaryProblems.join("；") + "——重跑 harvest；仍红 = 门禁自身缺陷，连同 .run/harvest.json 报告");
  }
  writeRun("harvest", { pass, results, clean, terminal: pass ? "delivered" : "blocked-needs-user", ...(concurrency ? { concurrency } : {}), ...(docRefProblems.length ? { docRefProblems } : {}), ...(idProblems.length ? { idProblems } : {}), ...(xvExhausted ? { xvalidateBlocked: xv.exhaustedRows ?? [] } : {}) });
  if (!ok) console.error("  ✗ 终态 case 重跑存在红项");
  if (!clean) console.error("  ✗ git 工作区不干净——按「完成即提交」处理后再收获");
  if (idProblems.length) console.error("  ✗ 交付文档出现流程内部编号且无对照表——附「### 编号对照」小节或删除编号（明细见上方红项）");
  if (xvExhausted) console.error(`  ✗ 维度交叉门禁三轮仍红（${(xv.exhaustedRows ?? []).join("、")}）——修复轮已用尽，终态 blocked-needs-user，红格清单进报告残余风险`);
  reportRed(degraded);
  if (!pass) console.error(`  终态证明未写入（${DELIVERY_DOC} 未创建也未改动）——终态报告见 .run/report.md，逐项结果见 .run/harvest.json`);
  if (!pass) warnStaleDeliveryDoc("harvest");
  const note = recheckNote(concurrency);
  console.log(pass ? `✓ harvest 通过${note} — 终态 delivered（报告：.run/report.md + ${DELIVERY_DOC}）` : `✗ harvest 未通过${note} — 终态 blocked-needs-user`);
  if (!pass) {
    writeProblems("harvest", [
      ...results.filter((r) => !r.pass).map((r) => `case ${r.id}（${r.tag}）终态重跑未通过${notRunNote(r)}`),
      ...(!clean ? [`git 工作区不干净：${leftover.join(", ")}`] : []),
      ...degraded.map((d) => `${d.message}——${d.hint}`),
      ...docRefProblems,
      ...idProblems,
      ...(xvExhausted ? [`维度交叉门禁三轮仍红（${(xv.exhaustedRows ?? []).join("、")}），终态转 blocked-needs-user`] : []),
    ]);
  }
  if (!pass) process.exitCode = 1;
}

async function gateFinish() {
  enterGate();
  requireCaseConcurrency();
  // S6 副作用沿用（core 链来源只有 trunk——core 链没有 leaf）
  const { rerunCases, reused } = splitSideEffectRerun(parseAcceptance({ trunkForm: "one-real" }));
  const { results: rerunResults, ok, concurrency } = await runCases(rerunCases, "finish");
  const rerunById = new Map(rerunResults.map((r) => [r.id, r]));
  const reusedById = new Map(reused.map((u) => [u.id, u.result]));
  const results = parseAcceptance({ trunkForm: "one-real" }).map((c) => reusedById.get(c.id) ?? rerunById.get(c.id)).filter(Boolean);
  for (const u of reused) console.error(`  ！case ${u.id}（副作用：${u.result.cmd}）未在终裁重跑，沿用 ${u.from} 的通过记录——确要重跑就清掉该 case 的「副作用」列`);
  const leftover = cleanlinessLeftover(gitStatusPaths());
  const clean = leftover.length === 0;
  if (!clean) console.error("  未提交/未忽略的文件：" + leftover.join(", "));
  const degraded = deepReviewDegradedProblems();
  // 文档引用路径入库检查对 core 链同样生效：acceptance 与 notes（notes.md 存在才核，core 产物之二）
  const tracked = new Set((git(["ls-files"]).stdout || "").split(/\r?\n/).filter(Boolean));
  const coreDocs = [["acceptance.md", readDoc(DOCS.acceptance), true]];
  const notesContent = readDoc(docPath("notes.md"));
  if (notesContent !== null) coreDocs.push(["notes.md", notesContent]);
  const docRefProblems = coreDocs.filter(([, c]) => c).flatMap(([n, c, isAcceptance]) => docRepoRefProblems(n, isAcceptance ? docWithoutCommandColumn(c) : c, tracked));
  for (const p of docRefProblems) console.error(`  ✗ ${p}`);
  const pass = ok && clean && degraded.length === 0 && docRefProblems.length === 0;
  writeRun("finish", { pass, results, clean, gitHead: gitHead(), terminal: pass ? "delivered" : "blocked-needs-user", ...(concurrency ? { concurrency } : {}), ...(docRefProblems.length ? { docRefProblems } : {}), ...(reused.length ? { reusedSideEffects: reused.map((u) => ({ id: u.id, from: u.from })) } : {}) });
  writeDeliveryDoc({
    terminal: pass ? "delivered" : "blocked-needs-user",
    results,
    baselineCommit: null,
    branches: [],
    clean,
    leftover,
    concurrency,
    manualPoints: manualAcceptancePoints(),
    reused,
  });
  reportRed(degraded);
  if (!pass) console.error(`  终态证明未写入（${DELIVERY_DOC} 未创建也未改动）——逐项结果见 .run/finish.json`);
  if (!pass) warnStaleDeliveryDoc("finish");
  const note = recheckNote(concurrency);
  console.log(pass ? `✓ finish 通过${note} — 终态 delivered（终态证明：${DELIVERY_DOC}）` : `✗ finish 未通过${note} — 终态 blocked-needs-user`);
  if (!pass) {
    writeProblems("finish", [
      ...results.filter((r) => !r.pass).map((r) => `case ${r.id}（${r.tag}）终态重跑未通过${notRunNote(r)}`),
      ...(!clean ? [`git 工作区不干净：${leftover.join(", ")}`] : []),
      ...degraded.map((d) => `${d.message}——${d.hint}`),
      ...docRefProblems,
    ]);
  }
  if (!pass) process.exitCode = 1;
}

// ---------- status / explain（只读命令，M7/S7） ----------

const GATE_ORDER = ["root", "trunk", "leaf", "prune", "xvalidate", "harvest", "finish"];

/** explain 的静态契约表：每道 gate 的检查项、输入、产物、常见失败——宿主不必读源码就知道 gate 查什么 */
const GATE_EXPLAIN = {
  root: {
    检查项: "四文档在场；设计文档章节（背景与目标/验收/树形拆分/非功能）；任务根与禁改路径清单；方案对比表（保护范围来源逐行非占位、引用可解析）；目标清单（来源原句/case 落点/验收锚逐行非占位、外观锚的 case 引用基准产物）；用户可见结果清单；显式不做表重审触发；开关与状态转移表（七列、来源四分类、处置三档）；事实核查（分类值、事实证据可解析、虚构处置非占位、推断登记风险）；环境盘点四行；API 表面覆盖；格式演进处置；acceptance 表可解析且 ≥1 case；subagentRoles.deepReview 已配置；caseConcurrency / caseTimeoutMs / testTimeoutMs 取值合法",
    输入: `${DOCS.design}、${DOCS.acceptance}、${DOCS.api}、${DOCS.factCheck}、${CONFIG_FILE}`,
    产物: `${RUN_DIR}/root.json（内嵌 docsHash 与 commit 基线）——此后修改四文档必须重跑 root 更新基线`,
    常见失败: "证据列写了不存在的文件:行号；验收锚列缺失或整行占位；环境盘点缺行；subagentRoles.deepReview 未配置（3.0.0 起强制）",
  },
  trunk: {
    检查项: "trunk case 全绿（真机形态）；TDD 测试套件绿；类型检查绿；改动 ⊆ 任务根；未触碰禁改路径",
    输入: `${RUN_DIR}/root.json、${DOCS.acceptance}（trunk 关联行）、${DOCS.design}（任务根）、testCommand/typecheckCommand`,
    产物: `${RUN_DIR}/trunk.json`,
    常见失败: "改动落在任务根之外（含忘了把测试目录写进任务根）；类型检查入口与项目提交前钩子口径不一",
  },
  branch: {
    检查项: "枝 case 绿；改动 ⊆ 任务根；未触碰禁改路径（全部枝共用 root 基线——最近通过枝起点已退役）",
    输入: `${RUN_DIR}/trunk.json、${DOCS.acceptance}（该枝关联行）、--name 枝名`,
    产物: `${RUN_DIR}/branch-<枝名>.json`,
    常见失败: "枝名在 acceptance 表没有关联 case；改动越出任务根",
  },
  leaf: {
    检查项: "TDD 测试套件绿；类型检查绿；全部 acceptance case 回归绿（按登记形态执行）",
    输入: `${RUN_DIR}/trunk.json、${DOCS.acceptance} 全表、testCommand/typecheckCommand`,
    产物: `${RUN_DIR}/leaf.json——长叶期为维度交叉写 xvalidate-dims 并派对手派发（full 链）`,
    常见失败: "并发互扰的 case 假红（给它们写资源键或独占）；case 超时（超时列或 caseTimeoutMs 调大）",
  },
  prune: {
    检查项: "prune-findings.json 逐条校验（id/category/finding/status、severity 1–4、reproCost、fixed 附 wave/resourceKey/机器变异记录、registered 三要素且严重度一级无登记出口）；机器变异两段复跑（基线预检并发、变异复跑全局串行，非零退出 = 杀死）；逐探针覆盖对账（不缺不多不重、registered 有显式不做记号、每条发现被探针认领）",
    输入: `${RUN_DIR}/leaf.json、${RUN_DIR}/prune-findings.json、${RUN_DIR}/prune-coverage.json、cards/ 九份清单`,
    产物: `${RUN_DIR}/prune.json、timing-prune.json`,
    常见失败: "变异体存活（reproCmd 抓不到回归，换 mutate 目标）；基线预检超 60 秒记未验证；severity 一级走了登记出口",
  },
  xvalidate: {
    检查项: "维度取值 schema（挂保护行、来源类别同源、网格字段齐、mutate 目标存在）；双源合并（对手产物缺失且无降级登记 = 红）；全乘积网格逐格实跑；机器变异至少一格翻脸；网格污染检查；预算硬顶",
    输入: `${RUN_DIR}/prune.json、${DOCS.design}（开关与状态转移表保护行）、${RUN_DIR}/xvalidate-dims.json、${RUN_DIR}/adversary-dims.json`,
    产物: `${RUN_DIR}/xvalidate.json、xvalidate-state.json（轮次）、timing-xvalidate.json`,
    常见失败: "designObject 挂不到保护行；对手产物空 rows 且可网格化行 > 0；同一保护行第二轮红必须换来源类别",
  },
  harvest: {
    检查项: "四文档哈希与 root 基线一致；root 静态复检；全部 case 终态重跑（副作用 case 沿用最近通过记录）；清洁度按任务根；文档引用路径入库；编号对照；深评降级登记结构；维度交叉三轮仍红转 blocked-needs-user",
    输入: "root/trunk/leaf/prune/xvalidate 全部记录 + 四文档",
    产物: `${RUN_DIR}/report.md、${DELIVERY_DOC}（通过才写入并入库）`,
    常见失败: "文档改后没重跑 root（哈希不符）；引用 .run/ 等被忽略路径；终态证明已入库但工作区不干净",
  },
  finish: {
    检查项: "core 链终裁：acceptance 全 case 按登记形态重跑（trunk 形态约束 = 至少一条真机）；清洁度按任务根；文档引用路径入库（acceptance 与 notes）；深评降级登记结构",
    输入: `${DOCS.acceptance}、notes.md（在场才核）`,
    产物: `${RUN_DIR}/finish.json、${DELIVERY_DOC}（通过才写入并入库）`,
    常见失败: "trunk 行全部登记轻量；工作区不干净；引用未入库路径",
  },
};

/** status：每道 gate 的记录相对当前 HEAD 与文档哈希是否仍有效、失效原因、下一步命令（只读，不写任何文件） */
function cmdStatus() {
  console.log(`运行：${RUN_NAME ?? "（缺省）"}；配置：${CONFIG_FILE}；记录目录：${RUN_DIR}/；文档目录：${DOCS_DIR || "（仓库根）"}；技能版本：${SKILL_VERSION}`);
  const dir = path.resolve(process.cwd(), RUN_DIR);
  if (fs.existsSync(path.resolve(process.cwd(), RUN_DIR, "ABORTED"))) {
    console.log(`⚠ ${RUN_DIR}/ABORTED 标记在场——门禁会拒跑；确认后删除该标记再继续`);
  }
  if (!fs.existsSync(dir)) {
    console.log("（还没有任何门禁记录——第一步：tree-plant.mjs root）");
    return;
  }
  const head = (() => {
    const r = git(["rev-parse", "HEAD"]);
    return r.status === 0 ? r.stdout.trim() : null;
  })();
  const nowHash = docsHash();
  let fileNames;
  try {
    fileNames = fs.readdirSync(dir);
  } catch {
    fileNames = [];
  }
  const recordFiles = [
    ...GATE_ORDER,
    ...fileNames.filter((f) => /^branch-.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, "")),
  ];
  for (const phase of recordFiles) {
    const file = path.join(dir, `${phase}.json`);
    if (!fs.existsSync(file)) continue;
    let body = null;
    try {
      body = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      console.log(`✗ ${phase}：记录损坏（${file}）——重跑 tree-plant.mjs ${phase.replace(/^branch-/, "branch --name ")}`);
      continue;
    }
    const reasons = [];
    if (body.pass === false) reasons.push("记录为未通过");
    if (typeof body.commit === "string" && head && body.commit !== head) {
      reasons.push(`HEAD 已前进（记录 ${body.commit.slice(0, 8)}，当前 ${head.slice(0, 8)}）`);
    }
    if (phase === "root" && typeof body.docsHash === "string" && body.docsHash !== nowHash) {
      reasons.push("四文档已修改（哈希与基线不符）");
    }
    const rerun = phase === "branch" ? "branch --name <枝名>" : phase;
    if (reasons.length) {
      console.log(`✗ ${phase}：已失效——${reasons.join("；")}。下一步：tree-plant.mjs ${rerun}`);
    } else {
      const anchors = [
        typeof body.commit === "string" ? `HEAD ${body.commit.slice(0, 8)} 未变` : "（无 HEAD 锚点）",
        phase === "root" ? "四文档哈希未变" : null,
      ].filter(Boolean);
      console.log(`✓ ${phase}：仍有效（${anchors.join("；")}）`);
    }
  }
}

/** explain <门禁>：打印该门禁的检查项、输入格式、产物、常见失败 */
function cmdExplain(target) {
  const entry = target ? GATE_EXPLAIN[target] : null;
  if (!entry) {
    fail(target ? `explain 没有门禁「${target}」的契约` : "explain 需要 --name 或位置参数指定门禁",
      `tree-plant.mjs explain <root|trunk|branch|leaf|prune|xvalidate|harvest|finish>`);
  }
  console.log(`# ${target} 门禁契约`);
  console.log(`检查项：${entry.检查项}`);
  console.log(`输入：${entry.输入}`);
  console.log(`产物：${entry.产物}`);
  console.log(`常见失败：${entry.常见失败}`);
}

// ---------- 入口 ----------

try {
  switch (cmdArg) {
    case "root": gateRoot(); break;
    case "trunk": await gateTrunk(); break;
    case "branch": await gateBranch(nameArg); break;
    case "leaf": await gateLeaf(); break;
    case "prune": await gatePrune(); break;
    case "xvalidate": gateXvalidate(); break;
    case "harvest": await gateHarvest(); break;
    case "finish": await gateFinish(); break;
    case "status": cmdStatus(); break;
    case "explain": cmdExplain(nameArg ?? positional[1] ?? null); break;
    default:
      console.error("用法：tree-plant.mjs <root|trunk|branch|leaf|prune|xvalidate|harvest|finish|status|explain> [--name 枝名|--run 运行名|--revision 修订原因]");
      console.error("full 链阶段顺序：root → trunk → branch×N → leaf → prune → xvalidate → harvest；core 链终点：finish（在任务仓库根目录运行）");
      console.error("status 列出各阶段记录相对当前 HEAD 与文档哈希的有效性；explain <门禁> 打印该门禁的检查契约");
      process.exit(2);
  }
} catch (e) {
  // 带修复提示的门禁错误按 fail 的形态打印；其余异常照 2.4.0 的方式作为未捕获异常退出（退出码 1、不写记录）
  if (e instanceof GateFailure) fail(e.message, e.hint);
  throw e;
}
