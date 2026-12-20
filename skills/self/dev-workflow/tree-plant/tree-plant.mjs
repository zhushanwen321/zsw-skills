#!/usr/bin/env node
// tree-plant CLI：root/trunk/branch/prune/finish 五道阶段命令（leaf/harvest 已删除，finish 是唯一终裁），全部确定性检查。在任务仓库根目录运行。
// 产物约定（6.0.0）：全部产物存全局运行目录 ~/.tree-plant/<仓库目录名>/<分支名>/<slug>-<YYYYMMDD>/——
// 运行配置 tree-plant.json、四文档与完成证明 docs/、各阶段记录与机器证据 run/。任务仓零污染：
// 不写 docs/、不需要 .gitignore 条目、不留运行目录，git 只看到代码改动。
// 设计原则：gate 只核事实（引用存在且非空、case 真跑绿、改动在声明范围内、记录自洽），
// 不裁质量、不产生打回循环。语义级核对（行号内容是否与登记形态相符）由扎根核实者与
// 修剪 card-07 攻击者承担，主 agent 每簇抽样亲核。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// ---------- 调用隔离（每次 runCliEntry 一份上下文；测试进程内直调不再依赖 chdir 与模块重导入） ----------

// 命令行参数与由它派生的全部模块级值不再是 import 期常量：runCliEntry({ argv, cwd, env, gitRunner,
// stdout, stderr }) 每次调用重算一份（applyCliContext），退出码、输出、git 接线按调用隔离。
// 直调导出函数（测试进程内直调 rootStaticChecks 等）沿用模块加载时的缺省视角（真实进程的 argv 与 cwd）。
let CLI_ARGV = [];
let cmdArg = null;
let nameArg = null;
let revisionArg = null;
const FLAG_NAMES = ["--run", "--name", "--revision"];
const argValue = (flag) => {
  const i = CLI_ARGV.indexOf(flag);
  return i >= 0 ? CLI_ARGV[i + 1] : null;
};
// 位置参数：跳过旗标与旗标值——子命令与旗标的先后顺序都认（tree-plant.mjs --run x finish 与 finish --run x 同义）
const positional = [];
for (let i = 0; i < CLI_ARGV.length; i++) {
  if (FLAG_NAMES.includes(CLI_ARGV[i])) {
    i += 1;
    continue;
  }
  if (!CLI_ARGV[i].startsWith("--")) positional.push(CLI_ARGV[i]);
}
cmdArg = positional[0] ?? null;
nameArg = argValue("--name");
revisionArg = argValue("--revision");

/** 本次调用的隔离范围：cwd/env/gitRunner/输出/退出码。null = 模块加载的缺省视角（直调导出函数） */
let CALL = null;
const cliCwd = () => (CALL && CALL.dir !== null && CALL.dir !== undefined ? CALL.dir : process.cwd());
const cliOut = (...a) => CALL.out(...a);
const cliErr = (...a) => CALL.err(...a);

/** 版本号取本技能 SKILL.md frontmatter：root 记录写入；之后的门禁发现版本变了只提示不红——
 *  实证：技能在任务进行中被升级，新增静态检查追溯打到在途任务，宿主只能对着莫名其妙的红灯补文档 */
const SKILL_VERSION = (() => {
  try {
    const md = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "SKILL.md"), "utf8");
    return (md.match(/^version:\s*(\S+)\s*$/m) ?? [])[1] ?? "unknown";
  } catch {
    return "unknown";
  }
})();

/** 运行名：--run <名> 或环境变量 TP_RUN，必填（6.0.0 起缺省运行拒绝启动）。
 *  全部产物存全局运行目录 <home>/<仓库目录名>/<分支名>/<slug>-<YYYYMMDD>/（home 缺省 ~/.tree-plant，
 *  环境变量 TP_HOME 可覆盖——测试隔离用）；一个仓库可以并行多棵树，同名同日才是同一棵。 */
let RUN_NAME = null;
/** 运行名的 slug（目录段）：slugifyRunName 的产物；运行名非法在 applyCliContext 报错 */
let RUN_SLUG = null;

/** 运行身份的三条绝对路径与分支名：由 resolveRunIdentity 在入口解析（依赖 git），applyRunContext 落位。
 *  直调导出函数（测试进程内直调 rootStaticChecks 等）经 applyRunContext 显式设置。 */
let CONFIG_FILE = null; // <运行目录>/tree-plant.json
let RUN_DIR = null; // <运行目录>/run
let DOCS_DIR = null; // <运行目录>/docs
let RUN_BRANCH = null; // 解析出的分支名（git branch --show-current），写进记录

/** 配置合法键。无法识别的键立即报错并列出合法键——静默忽略会让拼写错误的检查项配置失去声明力
 *  （实证：会话甲为并行运行来回翻配置，键名写错没有任何反馈）。evidenceRoots 由核实与文档引用检查消费。
 *  5.0.0 删除 chain / upstream / designApproved；6.0.0 删除 docsDir——四文档固定落 <运行目录>/docs/，
 *  不再写入任务仓（文档与既有文档相撞的问题随存放位置一起消失）。旧键按无法识别的键报错，不静默忽略。 */
const CONFIG_KEYS = [
  "testCommand", "typecheckCommand", "ignoreChangedPaths", "subagentRoles",
  "caseConcurrency", "caseTimeoutMs", "testTimeoutMs", "evidenceRoots", "caseRunner", "session",
  "relatedTestCommand",
];

/** 配置文本的解析与合法键校验（纯函数，导出给测试进程内直调）：语法错、顶层非对象、
 *  无法识别的键抛 GateFailure，message 与 hint 和 CLI 打印的逐字同款。
 *  读文件与「打印 + 退出码 1」的副作用留在 readTreePlantConfig——CLI 行为逐字节不变。 */
export function parseTreePlantConfig(text, configFile) {
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new GateFailure(`${configFile} 解析失败`, `${e.message}——按该位置修正 JSON 语法后重跑（支持字段：${CONFIG_KEYS.join("、")}）`);
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new GateFailure(`${configFile} 顶层须是对象`, `写成 {"字段": "值"} 形态；支持字段：${CONFIG_KEYS.join("、")}`);
  }
  const unknown = Object.keys(cfg).filter((k) => !CONFIG_KEYS.includes(k));
  if (unknown.length) {
    throw new GateFailure(`${configFile} 存在无法识别的配置键：${unknown.join("、")}`, `合法键：${CONFIG_KEYS.join("、")}——无法识别的键会被静默忽略，配置失去声明力；拼写错误在这里拦下`);
  }
  return cfg;
}

/** 读运行配置（<运行目录>/tree-plant.json）。文件存在但解析失败、顶层不是对象、含无法识别的键时
 *  报错退出，不当成空配置继续跑——静默回落会让检查在错误的配置上放行。
 *  进程内入口按调用缓存（同一次门禁调用里配置不会被改写；直调形态——CALL.dir 为空——每次重读，
 *  因为直调方可能在同一进程里连续换不同的目录）。 */
function readTreePlantConfig() {
  if (CALL && CALL.dir !== null && CALL.dir !== undefined && CALL.configCache !== undefined) return CALL.configCache;
  const file = path.resolve(cliCwd(), CONFIG_FILE);
  if (!fs.existsSync(file)) {
    fail(`运行配置不存在：${file}`, `在该路径建立运行配置（subagentRoles.deepReview 必配），如 {"subagentRoles": {"deepReview": "<环境派发档位>"}, "testCommand": "..."}；任务仓里的旧 .tree-plant.json / .run/ / docs/ 会在启动时自动迁移到运行目录（仅未跟踪的内容搬移，已入库的留档原位）`);
  }
  try {
    const cfg = parseTreePlantConfig(fs.readFileSync(file, "utf8"), CONFIG_FILE);
    if (CALL && CALL.dir !== null && CALL.dir !== undefined) CALL.configCache = cfg;
    return cfg;
  } catch (e) {
    if (e instanceof GateFailure) fail(e.message, e.hint);
    throw e;
  }
}

/** 把目录写法归一成规范相对路径：合并连续斜杠、去掉 ./ 与首尾斜杠。迁移旧配置时解析
 *  旧 docsDir 用（6.0.0 起 docsDir 键已删，四文档固定落 <运行目录>/docs/）。 */
function normalizeRelDir(raw) {
  return raw.trim().split("/").filter((seg) => seg !== "" && seg !== ".").join("/");
}

/** 文档目录：<运行目录>/docs（绝对路径）。四文档与完成证明不再写入任务仓（裁决：任务仓零污染），
 *  文档目标路径占用检查随之删除——运行目录由本工具管理，不存在被仓库既有文件占用的目标路径。 */
const docPath = (name) => `${DOCS_DIR}/${name}`;
let DOCS = {
  design: docPath("design.md"),
  acceptance: docPath("acceptance.md"),
  api: docPath("api.md"),
  factCheck: docPath("fact-check.md"),
};
// 缺陷检查清单随脚本安装位置解析（脚本同目录 cards/）
const CARDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "cards");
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

/** caseRunner：整站 case 委托外部单进程运行器的可选配置（字符串，shell 形态）。不写 = 逐案 spawnSync（现行为，
 *  缺键任务仓逐字节不变）。写了但不是非空字符串：报错不静默回落——运行器形态与逐案形态的执行与记录语义
 *  不同（concurrency.mode = runner），静默回落会让宿主以为运行器在跑而实际在逐案起进程 */
function caseRunnerCommand() {
  const raw = treePlantConfig().caseRunner;
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !raw.trim()) {
    const got = typeof raw === "string" || (typeof raw === "object" && raw !== null) ? JSON.stringify(raw) : String(raw);
    throw new GateFailure(
      `${CONFIG_FILE} 的 caseRunner 非法（收到 ${got}）`,
      `写成一条 shell 命令（如 "python3 -m tests.poolb_support.gate_runner --acceptance"）；不写该字段 = 逐案起进程（现行为）`,
    );
  }
  return raw.trim();
}

/** caseRunner 的入口校验：非法即退出码 1（与 requireCaseConcurrency 同口径）。返回命令字符串或 null（未配置） */
function requireCaseRunner() {
  try {
    return caseRunnerCommand();
  } catch (e) {
    if (!(e instanceof GateFailure)) throw e;
    fail(e.message, e.hint);
  }
}

// ---------- 运行身份（6.0.0：全局运行目录 + slug + 旧产物自动迁移） ----------

/** 运行目录基址：环境变量 TP_HOME 为非空字符串时用它（测试隔离用），否则 ~/.tree-plant */
function treePlantHome(env) {
  const v = (env ?? process.env).TP_HOME;
  return typeof v === "string" && v.trim() !== "" ? v : path.join(os.homedir(), ".tree-plant");
}

/** 运行名的 slug（导出给测试做写法矩阵）：ASCII 字母转小写；空白与不安全字符（非 Unicode 字母、
 *  数字、_ 与 -）逐个转 -；连续 - 压缩；去首尾 -。中文保留。结果为空串 = 运行名不可用。 */
export function slugifyRunName(raw) {
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** 运行目录名段的当日日期（本地时区）：一次运行内的各 gate 命令沿用同一个运行目录（解析一次，
 *  写进记录），不逐命令按当日重算——日期段只在目录首次创建时取当天 */
function todayStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
}

/** 运行目录的完整路径（导出给测试推导产物位置）：<home>/<仓库目录名>/<分支名>/<slug>-<日期段>。
 *  同名仓（不同路径的仓 basename 相同）共用目录段——取舍：目录名取 basename，全局唯一性靠
 *  分支与运行名区分；两个同名仓的记录会落进同一目录段，产物按分支与运行名继续隔离。 */
export function runDirFor({ repoDir, branch, runName, home, now }) {
  const slug = slugifyRunName(runName);
  return path.join(home, path.basename(repoDir), branch, `${slug}-${todayStamp(now)}`);
}

/** 把运行身份的三条绝对路径落进模块级状态（导出给测试进程内直调：rootStaticChecks 只读四文档
 *  与配置，不碰 git，测试用它把文档与配置指到临时目录）。 */
export function applyRunContext({ runDir }) {
  CONFIG_FILE = path.join(runDir, "tree-plant.json");
  RUN_DIR = path.join(runDir, "run");
  DOCS_DIR = path.join(runDir, "docs");
  DOCS = {
    design: docPath("design.md"),
    acceptance: docPath("acceptance.md"),
    api: docPath("api.md"),
    factCheck: docPath("fact-check.md"),
  };
  // DELIVERY_DOC 已随完成证明去落盘（决策一）退役：人读视图由 status --render 从 finish.json 渲染。
  DEGRADED_FILE = path.join(RUN_DIR, "deep-review-degraded.json");
  GOAL_ATTACK_D1 = path.join(RUN_DIR, "goal-attack-d1.md");
  GOAL_ATTACK_FINISH = path.join(RUN_DIR, "goal-attack-finish.md");
  GOAL_ATTACK_DEGRADED = path.join(RUN_DIR, "goal-attack-degraded.json");
}

/** git ls-files -- <仓库相对路径>：该路径下被 git 跟踪的文件清单（迁移判断搬移还是留档用） */
function gitTrackedPaths(rel) {
  const r = git(["ls-files", "--", rel]);
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

/** 把一个旧产物源迁到新家。tracked（git 跟踪）→ 复制留档原位（搬移会产生删除 diff 弄脏工作区）；
 *  未跟踪 → 搬移（cp + rm，跨设备安全）。目标已存在 = 已迁移过，跳过（幂等）。 */
function migrateSource(rel, dstAbs, entries, moved) {
  const srcAbs = path.resolve(cliCwd(), rel);
  if (!fs.existsSync(srcAbs)) return;
  const action = gitTrackedPaths(rel).length > 0 ? "copy" : "move";
  if (fs.existsSync(dstAbs)) {
    entries.push({ from: rel, to: dstAbs, action: "skip", note: "目标已存在（此前已迁移）" });
    return;
  }
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  if (action === "copy") {
    fs.cpSync(srcAbs, dstAbs, { recursive: true });
    entries.push({ from: rel, to: dstAbs, action, note: "已被 git 跟踪，复制到新家、留档原位（搬移会产生删除 diff）" });
  } else {
    fs.cpSync(srcAbs, dstAbs, { recursive: true });
    fs.rmSync(srcAbs, { recursive: true, force: true });
    entries.push({ from: rel, to: dstAbs, action, note: "" });
  }
  moved.push(rel);
}

/** 旧产物自动迁移（6.0.0 兼容）：检测任务仓内旧路径，搬到新运行目录。
 *  - 运行配置：.tree-plant/<名>.json（具名）或 .tree-plant.json（缺省）→ <运行目录>/tree-plant.json；
 *    6.0.0 删除的 docsDir 键在迁移时剥掉（记录进 migrated.json）。
 *  - 运行记录：.run/tree-plant/<名>/（具名）或整个 .run/（缺省）→ <运行目录>/run/。
 *  - 旧文档目录：仅当未被 git 跟踪时搬（搬走会产生删除 diff）；被跟踪的留在原地，
 *    迁移记录写明「旧文档留档原位，新产物写新家」。
 *  幂等：搬移后旧路径不复存在；复制类来源（被跟踪的）目标已在时跳过，不重复做。 */
function migrateLegacyInto(runDir, branch) {
  const namedCfgRel = `.tree-plant/${RUN_NAME}.json`;
  const defaultCfgRel = ".tree-plant.json";
  const namedCfg = fs.existsSync(path.resolve(cliCwd(), namedCfgRel));
  const defaultCfg = fs.existsSync(path.resolve(cliCwd(), defaultCfgRel));
  const namedRunRel = `.run/tree-plant/${RUN_NAME}`;
  const defaultRunRel = ".run";
  const namedRun = fs.existsSync(path.resolve(cliCwd(), namedRunRel));
  const defaultRun = fs.existsSync(path.resolve(cliCwd(), defaultRunRel));
  const entries = [];
  const moved = [];
  // 配置与运行记录按本次运行名继承：具名配置在场 = 本运行继承具名旧运行；否则继承缺省旧运行。
  // 没有任何旧配置时不动 .run/——它可能只是项目自己的临时目录（gitignore 的 case 临时区），
  // 只有确认本仓跑过 5.x（旧配置在场）才整体搬移
  const cfgRel = namedCfg ? namedCfgRel : (defaultCfg ? defaultCfgRel : null);
  const runRel = cfgRel === null ? null : (namedCfg ? (namedRun ? namedRunRel : null) : (defaultRun ? defaultRunRel : (namedRun ? namedRunRel : null)));
  const legacyDocsDir = (() => {
    if (!cfgRel) return null;
    try {
      const cfg = JSON.parse(fs.readFileSync(path.resolve(cliCwd(), cfgRel), "utf8"));
      return typeof cfg.docsDir === "string" && cfg.docsDir.trim() !== "" ? (normalizeRelDir(cfg.docsDir) || "docs") : "docs";
    } catch {
      return "docs";
    }
  })();
  if (cfgRel) {
    // 旧配置迁移前剥掉 6.0.0 已删除的 docsDir 键（四文档固定落 <运行目录>/docs/，该键不再生效）
    const cfgAbs = path.resolve(cliCwd(), cfgRel);
    const dst = path.join(runDir, "tree-plant.json");
    const raw = (() => {
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgAbs, "utf8"));
        if (cfg && typeof cfg === "object" && !Array.isArray(cfg) && "docsDir" in cfg) {
          delete cfg.docsDir;
          entries.push({ from: cfgRel, to: dst, action: "edit", note: "剥掉已删除的 docsDir 键（6.0.0 起四文档固定落运行目录 docs/）" });
          return `${JSON.stringify(cfg, null, 2)}\n`;
        }
      } catch { /* 原样搬运，让配置解析按既有文案报错 */ }
      return null;
    })();
    migrateSource(cfgRel, dst, entries, moved);
    if (raw !== null && fs.existsSync(dst) && moved.includes(cfgRel)) fs.writeFileSync(dst, raw);
  }
  if (runRel) migrateSource(runRel, path.join(runDir, "run"), entries, moved);
  if ((cfgRel || runRel) && legacyDocsDir) {
    const docsRel = legacyDocsDir;
    const dst = path.join(runDir, "docs");
    if (fs.existsSync(path.resolve(cliCwd(), docsRel))) {
      if (gitTrackedPaths(docsRel).length > 0) {
        entries.push({ from: docsRel, to: dst, action: "keep", note: "旧文档已被 git 跟踪（随历史交付入库），留档原位、新产物写新家" });
      } else {
        migrateSource(docsRel, dst, entries, moved);
      }
    }
  }
  // 幂等：全部来源都因「目标已存在」跳过时（复制类来源的重复检测）不重复写迁移记录
  if (entries.length === 0 || entries.every((e) => e.action === "skip")) return;
  fs.mkdirSync(path.join(runDir, "run"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "run", "migrated.json"), JSON.stringify({
    migratedAt: new Date().toISOString(),
    runName: RUN_NAME,
    branch,
    repoBasename: path.basename(cliCwd()),
    sources: entries,
  }, null, 2));
  for (const e of entries) {
    if (e.action === "move") cliOut(`— 迁移旧产物：${e.from} → 运行目录`);
    else if (e.action === "keep") cliErr(`  ！旧文档目录 ${e.from} 已被 git 跟踪，留档原位——新文档写进运行目录 docs/（见 run/migrated.json）`);
    else if (e.action === "copy") cliErr(`  ！${e.from} 已被 git 跟踪，复制到运行目录并留档原位（见 run/migrated.json）`);
  }
}

/** 解析运行身份：--run 必填（缺失 = usage 错误退出 2，在 runCliEntry 里先行拦截）；任务仓必须是
 *  git 仓库且不在 detached HEAD 上（目录段要用分支名）。一次 CLI 调用解析一次，写进记录。 */
function resolveRunIdentity() {
  const branchR = git(["branch", "--show-current"]);
  if (branchR.status !== 0) {
    fail("任务仓不是 git 仓库（git branch 失败）", "tree-plant 的运行目录按 <仓库目录名>/<分支名> 归档，任务仓必须是 git 仓库（git init 并完成首次提交后重跑）");
  }
  const branch = branchR.stdout.trim();
  if (!branch) {
    fail("当前处于 detached HEAD（没有当前分支）", "运行目录按分支名归档：先开分支（如 git switch -c <分支名>）再跑 tree-plant");
  }
  RUN_BRANCH = branch;
  const home = treePlantHome(CALL.env);
  const base = path.join(home, path.basename(cliCwd()), branch);
  // 沿用最近一次的运行目录：跨日继续同一次运行（记录与配置都在原目录），不逐命令按当日重算
  let dir = path.join(base, `${RUN_SLUG}-${todayStamp()}`);
  try {
    const existing = fs.readdirSync(base)
      .filter((n) => n.startsWith(`${RUN_SLUG}-`) && /^\d{8}$/.test(n.slice(RUN_SLUG.length + 1)))
      .sort();
    if (existing.length > 0) dir = path.join(base, existing[existing.length - 1]);
  } catch { /* base 不存在：用今天的日期段 */ }
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, "tree-plant.json")) && !fs.existsSync(path.join(dir, "run")) && !fs.existsSync(path.join(dir, "docs"))) {
    fail(`目录已存在且没有本运行的记录：${dir}`,
      `同名同日的目录被别的内容占用了——换一个运行名（--run <新名>）重跑，或清掉该目录`);
  }
  migrateLegacyInto(dir, branch);
  applyRunContext({ runDir: dir });
  CALL.runDir = dir;
  CALL.branch = branch;
}

// ---------- 门禁启动前置（abort 语义） ----------

/** abort 语义：外部工具（如 skill-optimize abort）在运行目录写入 ABORTED 标记后，所有 gate 子命令
 *  启动即拒跑。标记由外部写入，门禁只读不删——恢复通道是「处理中止原因后由人删标记」。 */
function assertNotAborted() {
  const marker = path.join(RUN_DIR, "ABORTED");
  if (fs.existsSync(marker)) {
    const note = fs.readFileSync(marker, "utf8").trim();
    fail(`运行「${RUN_NAME}」已中止：${marker} 标记在场${note ? `（标记内容：${note.slice(0, 120)}）` : ""}`,
      "外部工具已中止本次运行；先处理中止原因，确认要继续时删除该标记文件再重跑门禁——门禁只读标记，不会自己删除");
  }
}

/** 各 gate 共用的启动前置 */
function enterGate() {
  assertNotAborted();
}

// ---------- 进程组卫生（门禁自身退出时终止全部存活子进程） ----------

/** 存活子进程组的登记处：pgid → true。同步执行器（spawnSync）超时、异步执行器（runCommand）
 *  都会登记；门禁退出（exit 事件）时对全部组发 SIGKILL 兜底——
 *  实证：会话乙六个探针进程挂了 30–87 分钟没人清。信号路径（SIGINT/SIGTERM/SIGHUP）先 SIGTERM、
 *  宽限期 GRACE_MS 后升级 SIGKILL 再按信号退出。 */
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
// main 判定：本文件作为主模块被运行才安装退出钩子与信号处理器、才进 CLI 分派；进程内 import
// （测试进程内直调入口）不再安装钩子——重复导入会在每个信号上累计处理器触发 MaxListeners 警告。
// argv[1] 先做真实路径归一：macOS 的 /var 是 /private/var 的符号链接，ESM 入口的 import.meta.url
// 已是真实路径，不归一会让经软链路径启动的实例（如临时目录里的技能副本）被误判为「被 import」。
const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch { return false; }
})();
if (isMain) process.on("exit", () => killAllGroups("SIGKILL"));
/** 进程组宽限期（毫秒）：环境变量 TP_GRACE_MS 为正整数才生效，否则回退 2000——测试档把进程组宽限调到最小可行值（缺省 2000 毫秒）。
 *  信号处理器只装在真实进程（isMain），用 import 期的进程环境；spawnSyncGroup 按本次调用的环境取值 */
const GRACE_MS = (() => {
  const v = Number(process.env.TP_GRACE_MS);
  return Number.isInteger(v) && v > 0 ? v : 2000;
})();
const graceMsOf = (env) => {
  const v = Number((env ?? process.env).TP_GRACE_MS);
  return Number.isInteger(v) && v > 0 ? v : 2000;
};
if (isMain) for (const GATE_SIGNAL of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  const handler = () => {
    killAllGroups("SIGTERM");
    // 宽限窗口 GRACE_MS（缺省 2000 毫秒，环境变量 TP_GRACE_MS 可覆盖）用阻塞等待实现（spawnSync 睡够再返回）：
    // 窗口内事件循环冻结，门禁逻辑不会在信号之后继续跑完写出记录；窗口过后对还活着的组升级 SIGKILL，
    // 最后摘掉自己的监听、按原信号重发自终（默认终止动作生效，退出形态仍是被信号终止）
    try {
      spawnSync("sh", ["-c", `sleep ${GRACE_MS / 1000}`], { timeout: GRACE_MS + 500, encoding: "utf8" });
    } catch { /* 睡眠失败就直接升级 */ }
    killAllGroups("SIGKILL");
    process.removeListener(GATE_SIGNAL, handler);
    process.kill(process.pid, GATE_SIGNAL);
  };
  process.on(GATE_SIGNAL, handler);
}

/** spawnSync 的进程组安全形态：detached 让子进程自成进程组；超时终止只杀直接子进程，
 *  组内残留（管道里的另一段、孙进程）在这里 SIGTERM、宽限期 GRACE_MS 后升级 SIGKILL、退出兜底 SIGKILL。 */
function spawnSyncGroup(cmd, args, opts = {}) {
  // maxBuffer 缺省给足 64MB：spawnSync 默认 1MB，测试类命令（vitest related 等）输出远超 1MB，
  // 超限时 spawnSync 对子进程发 SIGTERM（退出码 143），门禁把「输出过大」误判成「被超时杀」
  const res = spawnSync(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts, detached: true });
  if (res.error?.code === "ETIMEDOUT" && Number.isInteger(res.pid)) {
    const grace = graceMsOf(CALL?.env);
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
    }, grace);
    t.unref(); // 正常路径不等宽限期；退出兜底由 exit 处理器接管
  }
  return res;
}

// ---------- 基础工具 ----------

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function readDoc(rel) {
  const p = path.resolve(cliCwd(), rel);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
}

/** fail 的类型化形态：先按旧形态打印（错误文本、退出码与旧 process.exit(1) 行为逐字节一致），
 *  再抛类型化失败——只由最外层入口（runCliEntry）落退出码，不再重复打印。
 *  真实进程入口与测试进程内入口共用这一份渲染；失败发生在写记录之前，「不写记录」行为不变。 */
class FailRequested extends GateFailure {}
function fail(msg, hint) {
  cliErr(`✗ ${msg}`);
  if (hint) cliErr(`  修复：${hint}`);
  throw new FailRequested(msg, hint);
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
 *  普通路径按任务仓根解析。别名未登记返回 null（调用方点名）。
 *  6.0.0：任务仓根解析不到时回落运行目录的 docs/——四文档互相引用（fact-check 引 design.md:1）
 *  的证据在文档目录里，不因搬出任务仓而失效。 */
function resolveRefPath(file) {
  if (file.startsWith("@")) {
    const m = file.slice(1).match(/^([^/]+)\/(.*)$/);
    const roots = treePlantConfig().evidenceRoots;
    const root = m && roots && typeof roots === "object" && !Array.isArray(roots) ? roots[m[1]] : null;
    if (typeof root !== "string" || root.trim() === "") return null;
    return path.resolve(cliCwd(), root, m[2]);
  }
  const repoAbs = path.resolve(cliCwd(), file);
  if (fs.existsSync(repoAbs)) return repoAbs;
  const docsAbs = path.resolve(cliCwd(), `${DOCS_DIR}/${file}`);
  return fs.existsSync(docsAbs) ? docsAbs : repoAbs;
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
 *  （"\346\226\207…"），脚本按路径字面比对豁免清单，中文目录下的文档改动与完成证明就对不上了。
 *  接线由本次调用的 gitRunner 决定：缺省真实 git（spawnSync，cwd 取本次调用目录），测试注入替身。 */
function git(args) {
  return CALL.gitRunner(["-c", "core.quotePath=false", ...args]);
}

// ---------- 单次调用内的仓库快照（缓存在 CALL.snap，只在这一次门禁调用内复用，跨调用不缓存） ----------

function repoSnapshot() {
  if (!CALL.snap) CALL.snap = { statusAll: null, statusNormal: null, historyByBase: new Map() };
  return CALL.snap;
}

/** case 执行阶段会改工作区（写标记文件、case 自己提交）：case 跑完后作废快照，
 *  写记录前的 gitHead 重新取 HEAD（「写记录前必须刷新 HEAD」） */
function invalidateRepoSnapshot() {
  CALL.snap = null;
}

/** status --porcelain=v2 --branch --untracked-files=all：一次取得 HEAD（# branch.oid，省 rev-parse）
 *  与全部工作区条目。失败按调用方的旧口径报错（gitHead 与 gitStatusPaths 各有各的失败文案） */
function readStatusAllSnapshot() {
  const snap = repoSnapshot();
  if (snap.statusAll === null) {
    const r = git(["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);
    snap.statusAll = r.status !== 0
      ? { failed: true, headOid: null, entries: [] }
      : parseStatusV2(r.stdout);
  }
  return snap.statusAll;
}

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
      // 路径含空格：按字段数取行尾。1/2 行的字段是 1 XY sub mH mI mW hH hI path（路径在第 9 个），
      // u 行是 u XY sub m1 m2 m3 mW h1 h2 h3 path（路径在第 11 个）；rename 行（2）的新路径在制表符前
      const tabbed = line.startsWith("2 ") ? line.split("\t")[0] : line;
      const fields = tabbed.split(" ");
      entries.push({ path: fields.slice(line.startsWith("u ") ? 10 : 8).join(" "), untracked: false });
    }
  }
  return { failed: false, headOid, entries };
}

function statusAllPaths() {
  return readStatusAllSnapshot().entries.map((e) => e.path);
}

function gitHead() {
  const snap = readStatusAllSnapshot();
  if (snap.failed || !snap.headOid || snap.headOid === "(initial)") {
    fail("任务仓没有 git 提交（rev-parse HEAD 失败）", "实现改动须入库提交后再过 gate（四文档与运行产物存全局运行目录，不入任务仓）");
  }
  return snap.headOid;
}

/** base 提交以来（含工作区未提交改动）的全部改动路径。
 *  提交侧按 first-parent 链枚举、排除合并提交：合并带入的上游改动不计入本运行的范围——
 *  实证（P5）：逐枝基线下合并让上游改动全部落进核对区间，枝门禁要么死锁要么误红；
 *  冲突解决里改了什么，由 finish 按合并提交列出文件名供人复核（只列不判）。
 *  base 就是当前 HEAD 时不跑空范围的 log（提交侧必为空）；工作区侧用 untracked-all 口径，
 *  与完成证明清洁度的普通 status 口径分开（见 gitStatusPaths）。 */
function changedPaths(baseCommit) {
  const paths = new Set();
  const snap = readStatusAllSnapshot();
  const atHead = !snap.failed && snap.headOid && snap.headOid === baseCommit;
  const hist = atHead ? { normalFiles: [], merges: [] } : historySnapshot(baseCommit);
  for (const p of hist.normalFiles) paths.add(p);
  if (!snap.failed) for (const p of statusAllPaths()) paths.add(p);
  return filterIgnored([...paths]);
}

/** 合并历史的单次取得：`log --first-parent --name-only --diff-merges=first-parent` 一次拿到
 *  普通提交（单父）的文件与 merge 提交（多父）的文件——普通提交的文件进范围核对，
 *  merge 的文件只进完成证明的「只列不判」清单。解析按父提交数区分。旧 git 不支持该旗标时回退
 *  现有 log --no-merges + log --merges + 逐 merge diff 的三段路径。按 base 缓存在本次调用内。 */
function historySnapshot(baseCommit) {
  const snap = repoSnapshot();
  if (snap.historyByBase.has(baseCommit)) return snap.historyByBase.get(baseCommit);
  let hist;
  const combined = git(["log", "--first-parent", "--name-only", "--diff-merges=first-parent", "--format=COMMIT %H %P %s", `${baseCommit}..HEAD`]);
  if (combined.status === 0) {
    hist = parseCommitHistory(combined.stdout);
  } else {
    const log = git(["log", "--first-parent", "--no-merges", "--name-only", "--format=", `${baseCommit}..HEAD`]);
    const normalFiles = log.status === 0
      ? log.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
    const merges = legacyMergeCommitFiles(baseCommit);
    hist = { normalFiles, merges };
  }
  snap.historyByBase.set(baseCommit, hist);
  return hist;
}

function parseCommitHistory(out) {
  const normalFiles = [];
  const merges = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("COMMIT ")) {
      // %P 是空格分隔的父提交列表（merge 有两个以上）、%s 是自由文本：父提交按 40 位十六进制形态贪心识别，
      // 不能用解构取「第二个字段」——单父提交的第二父会落进 subject 导致 merge 被当普通提交
      const parts = line.slice("COMMIT ".length).split(" ");
      const hash = parts[0];
      const parentList = parts.slice(1).filter((x) => /^[0-9a-f]{40}$/.test(x));
      const subject = parts.slice(1 + parentList.length).join(" ");
      current = parentList.length > 1
        ? { commit: hash, subject, files: [] }
        : null;
      if (current) merges.push(current);
      continue;
    }
    if (!line.trim() || current === undefined) continue;
    if (current) current.files.push(line.trim());
    else if (line.trim()) normalFiles.push(line.trim());
  }
  return { normalFiles, merges };
}

/** 旧 git 回退路径：log --merges + 逐 merge diff --name-only（3.0.0 起的既有实现） */
function legacyMergeCommitFiles(baseCommit) {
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

// 多任务共享仓适配：.tree-plant.json 的 ignoreChangedPaths 显式登记非本任务在途文件，
// 范围核对与收获清洁度检查过滤之（运行配置存运行目录、随运行归档；不配则行为与原先逐字节一致）。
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
  // 6.0.0 起四文档与完成证明存全局运行目录、不在任务仓，任务仓的核对只看真实 diff——
  // 不再需要任何文档豁免；范围核对与清洁度共用这一份过滤
  return paths.filter((p) => !(Array.isArray(pats) && pats.some((pat) => pathMatchesPattern(p, String(pat)))));
}

/** allowed 项以 / 结尾按目录前缀匹配，否则精确匹配 */
function pathsWithin(changed, allowed) {
  return changed.filter((p) => !allowed.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a)));
}

function writeRun(name, payload) {
  fs.mkdirSync(path.resolve(cliCwd(), RUN_DIR), { recursive: true });
  // runDir 记录本次调用的运行目录解析结果（启动时解析一次）：同一次运行的各 gate 沿用同一目录
  const body = { phase: name, generatedAt: new Date().toISOString(), runDir: path.dirname(RUN_DIR), branch: RUN_BRANCH, ...payload };
  body.hash = sha256(JSON.stringify({ ...body, hash: undefined }));
  fs.writeFileSync(path.resolve(cliCwd(), RUN_DIR, `${name}.json`), JSON.stringify(body, null, 2));
  return body;
}

function loadRun(name) {
  const file = path.resolve(cliCwd(), RUN_DIR, `${name}.json`);
  if (!fs.existsSync(file)) fail(`${RUN_DIR}/${name}.json 不存在`, `先运行 tree-plant.mjs ${name}`);
  const body = JSON.parse(fs.readFileSync(file, "utf8"));
  const expect = sha256(JSON.stringify({ ...body, hash: undefined }));
  if (expect !== body.hash) fail(`${RUN_DIR}/${name}.json 哈希不符，记录被手改`, `重跑 tree-plant.mjs ${name}`);
  if (!body.pass) fail(`${RUN_DIR}/${name}.json 记录为未通过`, `查看该文件 checks 字段定位红项后重跑`);
  // 版本漂移提示（M4）：root 记录里登记的技能版本与当前不同时只提示不红——新义务追溯不该是一次莫名红灯
  if (body.phase === "root" && typeof body.skillVersion === "string" && body.skillVersion !== SKILL_VERSION) {
    cliErr(`  ！技能已从 ${body.skillVersion} 升到 ${SKILL_VERSION}——基线记录可能不含新增检查项；tree-plant.mjs explain root 可查当前检查项清单，需要时重跑 root 更新基线`);
  }
  return body;
}

/** 宽容读一条运行记录：缺失、损坏或哈希不符返回 null，不退出。给 trunk 这类诊断命令当范围基线用——
 *  诊断阶段不因基线坏掉拒跑，但要出声；终裁（finish）对证据用 loadRun 的严格口径。 */
function readRunTolerant(name) {
  const file = path.resolve(cliCwd(), RUN_DIR, `${name}.json`);
  if (!fs.existsSync(file)) return null;
  let body;
  try {
    body = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  try {
    if (sha256(JSON.stringify({ ...body, hash: undefined })) !== body.hash) return null;
  } catch {
    return null;
  }
  return body;
}

// ---------- acceptance case ----------

/** trunk 形态约束分链（实证：会话甲 core 流程所有行被迫改标真机，轻量形态的收益归零）：
 *  strict（缺省；full 的 finish 与 trunk gate）= trunk 行全部真机——主干不可退让；
 *  one-real（core 的 finish）= 至少一条 trunk 行是真机，其余 trunk 行可登记轻量；
 *  「至少一条 trunk case」由 finish 自己校验（core/full 都要求），本函数只管形态约束。 */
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
  // 「副作用」是可选列，5.0.0 起只解析不赋行为：finish 全量重跑当前命令，旧通过记录不再免跑；
  // 保留解析是为了存量表多出这一列时不错位；外部动作 case 的幂等保护由 case 自己承担
  const iSide = col(table, "副作用");
  const caseForms = new Set(["真机", "轻量"]);
  const cases = table.rows.map((r) => {
    const cell = iCc >= 0 ? (r[iCc] || "").trim() : "";
    const tokens = cell === "" || cell === "-" || cell === "—" ? [] : cell.split(/[,，;；\s]+/).filter(Boolean);
    const rawTo = iTo >= 0 ? (r[iTo] || "").trim() : "";
    const rawRes = iRes >= 0 ? (r[iRes] || "").trim() : "";
    const rawSide = iSide >= 0 ? (r[iSide] || "").trim() : "";
    return {
      // 命令格的包裹反引号是 markdown 书写形态不是命令一部分：剥掉再进 shell（实证：反引号留在命令里被 sh
      // 当命令替换执行——内层命令跑完后 stdout 被当下一亲命令执行 → exit 127 掩盖真实 verdict）
      id: r[iId], scene: iScene >= 0 ? (r[iScene] || "") : "", cmd: (r[iCmd] || "").replace(/^\s*`+/, "").replace(/`+\s*$/, "").trim(), expect: r[iExp], tag: (r[iTag] || "").toLowerCase(),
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
    if (trunkLight.length) fail(`trunk case ${trunkLight.map((c) => c.id).join(", ")} 登记为轻量`, "主干 = 真实宿主第一条端到端路径，full 的 finish 要求 trunk 行全部真机不可退让；轻量形态用于其余 case（终裁全量重跑兜底）；core 的 finish 只要求至少一条 trunk 行真机");
  } else {
    const trunkRows = cases.filter((c) => c.tag === "trunk");
    if (trunkRows.length > 0 && trunkRows.every((c) => c.form === "轻量")) {
      fail("trunk case 全部登记为轻量", "core 的 finish 至少要一条 trunk 行是真机形态（主干 = 真实宿主第一条端到端路径）；其余 trunk 行可登记轻量");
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

/** 一条 case 的记录项。字段与键序固定为这七个：完成证明、结束报告与下游都按这个形态读 results */
function resultOf(c, status, out) {
  const { verdicts, pass } = verdictsOf(c, status, out);
  return { id: c.id, cmd: c.cmd, tag: c.tag, pass, exit: status, verdicts, outputTail: out.slice(-500) };
}

/** 同步执行器（2.4.0 的 runCase）：spawnSync 阻塞到返回。模式 1 的全部 case 与独占复验都走这一个调用点。
 *  超时终止走 spawnSyncGroup（S6）：spawnSync 只杀直接子进程，组内残留交给 SIGTERM + 退出兜底 SIGKILL。
 *  返回 { result, timedOut, ms }；timedOut 区分「超时终止」与「启动失败」（两者退出码都是 null） */
function runCase(c) {
  const startedAt = Date.now();
  const res = spawnSyncGroup("sh", ["-c", c.cmd], { encoding: "utf8", timeout: c.timeoutMs ?? caseTimeoutValue(), cwd: cliCwd() });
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

/** 结束报告的 case 行给「未执行」补上原因：它的退出码与超时终止一样是 null，不补的话读报告的人分不清 */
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

/** 阶段入口校验并发度配置：非法就退出码 1，先于单测套件、类型检查与 case 执行（core 流程没有 root 拦这一道） */
function requireCaseConcurrency() {
  const checked = checkCaseConcurrency();
  if (checked.problem) fail(checked.problem.message, checked.problem.hint);
  return checked.setting;
}

/** 耗时文件 <运行目录>/run/timing-<阶段>.json，所有模式都写：逐条耗时、生效并发度的每次调整。
 *  它不属于门禁记录——不被任何阶段读取、不参与哈希。写不出来时忽略错误，不影响门禁结论：
 *  磁盘将满正是它可能写不出来的情形。文件名以 timing- 开头，不会落进「branch- 开头、.json 结尾」的枝记录枚举 */
function writeTiming(phase, body) {
  try {
    fs.mkdirSync(path.resolve(cliCwd(), RUN_DIR), { recursive: true });
    fs.writeFileSync(path.resolve(cliCwd(), RUN_DIR, `timing-${phase}.json`), JSON.stringify({ phase, generatedAt: new Date().toISOString(), ...body }, null, 2));
  } catch { /* 写不出来不影响门禁结论 */ }
}

/** 门禁入口时刻（各 gate 在 enterGate 后立刻记录，供 timing-history 分解总墙钟） */
const GATE_STARTED_AT = new Map();
function gateStarted(phase) { GATE_STARTED_AT.set(phase, Date.now()); }

/** 追加式耗时账本 <运行目录>/run/timing-history.jsonl：每次门禁运行（含失败与短路轮）追加一行。
 *  timing-<阶段>.json 是覆盖写且只记 case 耗时，测试套件/类型检查/关联单测/静态核对的耗时与
 *  重跑次数全部丢失——复盘「时间花在哪一层」时没有数据。本账本与它并存（兼容），记录：
 *  stoppedAtLayer = 短路在哪一层（null = 跑完），breakdown 按层分解（未执行的层为 null）。 */
function appendTimingHistory(phase, { pass, stoppedAtLayer = null, breakdown = {}, extra = {} }) {
  try {
    const startedAt = GATE_STARTED_AT.get(phase) ?? Date.now();
    const rec = {
      ts: new Date().toISOString(),
      phase,
      pass,
      stoppedAtLayer,
      totalMs: Date.now() - startedAt,
      breakdown: { staticMs: null, typecheckMs: null, testSuiteMs: null, relatedMs: null, casesMs: null, mutationMs: null, goalAttackMs: null, ...breakdown },
      ...extra,
    };
    fs.mkdirSync(path.resolve(cliCwd(), RUN_DIR), { recursive: true });
    fs.appendFileSync(path.resolve(cliCwd(), RUN_DIR, "timing-history.jsonl"), JSON.stringify(rec) + "\n");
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
        cliErr(`  资源采样出错，停止采样，并发度保持不变：${e.message}`);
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
 *  中断清场统一由进程组卫生的全局信号处理器承担（SIGTERM 全部组、宽限期 GRACE_MS 后升级 SIGKILL、按原信号自终）——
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
  if (a.kind === "fallback") cliErr(line);
  else cliOut(line);
}

/** 阶段结论行里点名独占复验的条数。没有复验时不加字，结论行与 2.4.0 相同 */
function recheckNote(concurrency) {
  const n = concurrency?.rechecks.length ?? 0;
  if (!n) return "";
  const failed = concurrency.rechecks.filter((r) => !r.exclusive).length;
  if (!failed) return `（${n} 条 case 经独占复验通过，待标独占）`;
  return failed === n ? `（${n} 条 case 独占复验未通过）` : `（独占复验：${n - failed} 条通过，${failed} 条未通过）`;
}

/** 完成证明里的并发度摘要：只含 mode 与 cap。重跑时配置不变这一行就不变，「重跑终裁逐字节相同」的保证不受影响 */
const concurrencyLine = (c) => (c ? `- case 并发度：${c.mode === "auto" ? `自适应，上限 ${c.cap}` : `固定 ${c.cap}`}` : null);

/** caseRunner 的 out.json 解析：数组形态 = 旧运行器的逐案行（无并发记录）；
 *  对象形态 {concurrency, cases} = 并行运行器的并发记录 + 逐案行。逐案行每项
 *  {id, exit, ms, stdout}。解析不出（缺文件 / 坏 JSON / 两者皆非）= null。 */
export function parseRunnerOut(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const entriesOf = (rows) => new Map(
    rows.filter((e) => e && typeof e.id === "string").map((e) => [e.id, e]));
  if (Array.isArray(parsed)) return { entries: entriesOf(parsed), concurrency: null };
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.cases)) {
    return {
      entries: entriesOf(parsed.cases),
      concurrency: parsed.concurrency && typeof parsed.concurrency === "object"
        ? parsed.concurrency
        : null,
    };
  }
  return null;
}

/** 并发记录：优先透传运行器回报（out.json 的 concurrency 字段），叠加记录
 *  必需键的骨架（recheckNote 读 rechecks、完成证明读 mode/cap）——运行器
 *  少报的键按缺省值补齐，不因透传引入新形态。旧运行器（数组形态，无并发
 *  记录）整条回落 cap:1。 */
export function runnerConcurrencyRecord(runnerOut) {
  return {
    mode: "runner", cap: 1, peak: 1, downshifts: 0, timeouts: 0, rechecks: [],
    ...(runnerOut?.concurrency ?? null),
  };
}

/** caseRunner 形态的一站执行：整站 case 一次委托外部单进程运行器（.tree-plant.json 的 caseRunner，shell 形态）。
 *  案清单写成运行目录 run/ 内临时 JSON（数组，每项 {id, cmd, tag, exclusive, verdicts}，verdicts = 预期判据拆分的字符串数组），
 *  sh -c "<caseRunner> --cases <in.json> --out <out.json>"（cwd = 任务仓根），单次调用总超时沿用 case 超时口径。
 *  运行器回报 out.json：数组（逐案行）或 {concurrency, cases}（并行运行器，见 parseRunnerOut）；每项
 *  {id, exit, ms, stdout}（stdout 全文）；判据判定留在本侧（verdictsOf 与逐案形态同一份逻辑），记录结构、
 *  判据语义、outputTail 都不变；timing caseMs 用运行器的 ms。
 *  退出码契约：0 全部通过；1 有案失败（out.json 仍写出，逐案按判据判）；4 全部通过但墙钟超预算（stderr 含
 *  GATE-BUDGET-EXCEEDED <秒数>，本站红，问题清单加一条）；2 运行器环境故障（无 out.json，本站红，问题写
 *  运行器 stderr）。运行器没回报的案按「未执行」记失败，不按通过；前置未通过的案不采信运行器回报，记「未执行」。
 *  返回 { results, ok, concurrency, runnerProblems }：concurrency = runnerConcurrencyRecord（优先透传运行器
 *  回报，缺省回落 {mode:"runner", cap:1, …}）；runnerProblems = 退出码 4/2 产生的站级失败项（调用方并进站
 *  checks，随 writeProblems 落问题清单）。 */
function runCasesWithRunner(cases, phase, runnerCmd) {
  const inPath = path.resolve(cliCwd(), RUN_DIR, `case-runner-${phase}-in.json`);
  const outPath = path.resolve(cliCwd(), RUN_DIR, `case-runner-${phase}-out.json`);
  try {
    fs.mkdirSync(path.dirname(inPath), { recursive: true });
    // 上一次运行残留的 out.json 必须先删：运行器这次没写出新文件时不得误读旧结果判绿
    fs.rmSync(outPath, { force: true });
    fs.writeFileSync(inPath, JSON.stringify(cases.map((c) => ({
      id: c.id, cmd: c.cmd, tag: c.tag, exclusive: c.exclusive,
      verdicts: c.expect.split(/[;；]/).map((t) => t.trim()).filter(Boolean),
    })), null, 2));
  } catch (e) {
    fail(`caseRunner 案清单写不进 ${RUN_DIR}（${e.message}）`, "核对磁盘与权限后重跑");
  }
  cliOut(`— 执行 ${cases.length} 条实机 case（caseRunner：${runnerCmd}）…`);
  const res = spawnSyncGroup("sh", ["-c", `${runnerCmd} --cases "${inPath}" --out "${outPath}"`], { encoding: "utf8", timeout: caseTimeoutValue(), cwd: cliCwd() });
  const runnerExit = res.status;
  const stderrText = (res.stderr || "").trim();
  let runnerOut = null;
  try {
    runnerOut = parseRunnerOut(fs.readFileSync(outPath, "utf8"));
  } catch { /* 无 out.json：退出码 2 与调用失败形态，逐案按未执行记失败 */ }
  const entries = runnerOut === null ? null : runnerOut.entries;
  const caseMs = [];
  const failed = new Set();
  const results = planOrder(cases).map((c) => {
    const blockers = c.after.filter((id) => failed.has(id));
    if (blockers.length) {
      failed.add(c.id);
      cliOut(`  ✗ ${c.id} 未执行（前置 ${blockers.join("、")} 未通过）`);
      return notRunResult(c, blockers);
    }
    const e = entries === null ? undefined : entries.get(c.id);
    if (!e) {
      failed.add(c.id);
      const note = entries === null
        ? `运行器未产出结果文件（exit ${runnerExit ?? "null"}），本条按未执行记失败`
        : "运行器未回报本条，按未执行记失败";
      cliOut(`  ✗ ${c.id} 未执行（${note}）`);
      return { id: c.id, cmd: c.cmd, tag: c.tag, pass: false, exit: null, verdicts: [{ check: "未执行", ok: false, note }], outputTail: "" };
    }
    const ms = Number.isFinite(e.ms) ? e.ms : 0;
    const result = resultOf(c, Number.isInteger(e.exit) ? e.exit : null, typeof e.stdout === "string" ? e.stdout : "");
    caseMs.push({ id: c.id, ms, run: "main", alone: true });
    if (!result.pass) {
      failed.add(c.id);
      cliOut(`  ✗ ${c.id} ${seconds(ms)}（exit ${result.exit ?? "null"}）`);
    }
    return result;
  });
  const runnerProblems = [];
  if (runnerExit === 4) {
    const secs = (stderrText.match(/GATE-BUDGET-EXCEEDED\s+(\S+)/) ?? [])[1] ?? "未知";
    runnerProblems.push({ name: `门禁预算超限（GATE-BUDGET-EXCEEDED ${secs}，预算 10 秒，判据负载 ≤4）`, pass: false });
    cliErr(`  ！ ${runnerProblems[0].name}`);
  } else if (runnerExit === 2) {
    runnerProblems.push({ name: `caseRunner 运行器环境故障（exit 2）${stderrText ? "：" + stderrText.slice(-500) : ""}`, pass: false });
    cliErr(`  ！ ${runnerProblems[0].name}`);
  } else if (entries === null && runnerExit !== 0 && runnerExit !== 1) {
    cliErr(`  ！ caseRunner 调用失败（exit ${runnerExit ?? "null"}${stderrText ? "：" + stderrText.slice(-300) : ""}）——整站 ${results.length} 条按未执行记失败`);
  }
  invalidateRepoSnapshot();
  const concurrency = runnerConcurrencyRecord(runnerOut);
  writeTiming(phase, { mode: concurrency.mode, cap: concurrency.cap, adjustments: [], caseMs });
  for (const p of [inPath, outPath]) {
    try { fs.rmSync(p, { force: true }); } catch { /* 临时文件删不掉不影响门禁结论 */ }
  }
  return {
    results,
    ok: results.every((r) => r.pass) && runnerExit !== 2 && runnerExit !== 4,
    concurrency,
    runnerProblems,
  };
}

/** 一场门禁执行 case 的总编排。caseRunner 配置在场时整站委托外部单进程运行器（只支持并发度固定 1，
 *  配了其他 caseConcurrency 取值直接报错不静默降级）；caseConcurrency 写 1 时走同步执行器（没有约束的表
 *  与 2.4.0 逐字节相同，不加 concurrency 键）；其余取值走「并发轮 + 复验轮」，返回值带 concurrency
 *  （写进记录的摘要）。三种模式都写耗时文件。phase 是记录名，例如 trunk、branch-<枝名>、finish */
async function runCases(cases, phase) {
  const setting = requireCaseConcurrency();
  const cap = setting.mode === "auto" ? AUTO_CAP : setting.value;
  const caseMs = [];
  const adjustments = [];
  const runner = requireCaseRunner();
  if (runner !== null) {
    if (setting.mode !== "fixed" || setting.value !== 1) {
      fail(
        `${CONFIG_FILE} 的 caseRunner 与 caseConcurrency 冲突（${setting.mode === "auto" ? "auto" : `固定 ${setting.value}`}）`,
        "caseRunner 把整站 case 委托给单进程运行器，只支持并发度固定 1：删掉 caseConcurrency 或写成 1 后重跑",
      );
    }
    return runCasesWithRunner(cases, phase, runner);
  }
  if (setting.value === 1) {
    // 控制台与 2.4.0 相同：只有这一行抬头，不逐条打印
    cliOut(`— 执行 ${cases.length} 条实机 case…`);
    const failed = new Set();
    const results = planOrder(cases).map((c) => {
      const blockers = c.after.filter((id) => failed.has(id));
      // 未执行的前置对它的后继同样是「最终未通过」。没有约束的表走不到这里，控制台仍与 2.4.0 相同
      if (blockers.length) {
        failed.add(c.id);
        cliOut(`  ✗ ${c.id} 未执行（前置 ${blockers.join("、")} 未通过）`);
        return notRunResult(c, blockers);
      }
      const { result, ms } = runCase(c);
      caseMs.push({ id: c.id, ms, run: "main", alone: true });
      if (!result.pass) failed.add(c.id);
      return result;
    });
    invalidateRepoSnapshot();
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
  const line = (mark, id, ms, note) => cliOut(`  [${String(settled).padStart(String(total).length)}/${total}] ${mark} ${id} ${ms === null ? "" : seconds(ms)}${note}`);
  cliOut(`— 执行 ${total} 条实机 case（${mode === "auto" ? `并发度自适应：上限 ${cap}，起步 1` : `并发度固定 ${cap}`}）…`);
  const scaffold = startConcurrencyScaffold({ mode, cap, running, onAdjust: printAdjustment, adjustments });
  const { controller } = scaffold;

  // 监听只装在并发轮，finally 里摘掉：复验轮用 2.4.0 的同步执行器，spawnSync 阻塞期间装着监听，
  // 收到的信号不会触发处理函数，门禁要等这条 case 跑完才退——摘掉监听则与 2.4.0 相同，立即被信号终止

  let main;
  try {
    main = await runConcurrent(cases, {
      exec: async (c) => {
        const startedAt = Date.now();
        const res = await runCommand(c.cmd, { timeoutMs: c.timeoutMs ?? caseTimeoutValue(), cwd: cliCwd(), running });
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
          cliOut(`— 并发轮结束：${ev.settled} 条已到终态，${ev.pending} 条转入独占复验…`);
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
          cliOut(`  ✗ ${ev.id} ${seconds(ev.ms)}（exit ${ev.result.exit}，待独占复验）`);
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
      // 「最终未通过」在复验轮同样向后传播：本条未执行也是最终未通过，它的后继不得绕过它开跑
      failed.add(c.id);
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
        cliErr(`  ！case ${c.id} 并发下未通过、单独运行通过：在 acceptance.md 的「并发约束」列给它写 独占，或补前置`);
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
  invalidateRepoSnapshot();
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
  const listRe = (label) => new RegExp(`${label}[^\n]*\n([\\s\\S]*?)(\n\\s*\\||\n#{1,3}\\s|\n任务根|\n禁改路径|\n禁改豁免|$)`);
  const hit = sec.match(listRe(primaryLabel)) ?? (legacyLabel ? sec.match(listRe(legacyLabel)) : null);
  // 清单项路径段在首个空白或括号前截断：`- path（说明文字）` 的全角括号说明直接粘在路径后
  // （实证：\S+ 把「（K1…」连同路径吞成同一 token，字面比对永不相等 → 改动全判越界）；
  // 括号后是人读注记非清单路径。反引号/「」包裹形态仍由 unwrapAllowItem 剥（不在截断集内，行为不变）
  return hit ? (hit[1].match(/^\s*-\s+([^\s（(]+)/gm) || []).map((s) => unwrapAllowItem(s.replace(/^\s*-\s+/, "").trim())).filter(Boolean) : [];
}

/** 任务根：允许改动的目录（以 / 结尾）或文件。逐枝文件清单退役——它在真实项目里有三种结局：
 *  并行开发死锁、合并后无出口、事后补跑空转（P5）；任务根把预测粒度放到稳定的目录层级 */
const parseTaskRoots = () => parseDesignList("任务根", "主干文件清单");

/** 禁改路径：本任务不得触碰的路径（安全约束，与「允许改什么」分开声明）。可缺省 */
const parseForbiddenPaths = () => parseDesignList("禁改路径");

/** 禁改豁免：禁改前缀内个别文件的宿主裁决放行——运行中途经用户指令插入的非本运行工作（有 commit hash 归属）
 *  触碰了禁改锚点时，在 design 的「禁改豁免：」清单里逐文件登记后机器放行。豁免不改清单本体，
 *  对后续枝工作的约束不变；缺省无此清单时行为与旧版逐字节一致 */
const parseForbiddenExemptions = () => parseDesignList("禁改豁免");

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

/** 自动任务根：环境盘点登记的清单文件（S4）。6.0.0 起运行配置与运行产物存全局运行目录、
 *  不在任务仓内，不再是任务根成员；.gitignore 也不再被协议改写。改动落在登记清单路径不算越界 */
function autoRoots() {
  return [...new Set(parseEnvRegistryFiles())];
}

/** 范围核对（M3）：判定只有两条——改动落在任务根之外红；触碰禁改路径红。
 *  baseCommit 传 root 的 baseCommit：全部枝与 full finish 共用一个基线，「最近通过枝提交」起点退役，
 *  枝不改干的机器核对改由 finish 的全量 case 重跑承担。 */
function scopeProblems(baseCommit) {
  const changed = changedPaths(baseCommit);
  const roots = [...new Set([...parseTaskRoots(), ...autoRoots()])];
  const outside = pathsWithin(changed, roots);
  const forbidden = parseForbiddenPaths();
  const exemptions = parseForbiddenExemptions();
  const hitForbidden = changed
    .filter((p) => forbidden.some((f) => (f.endsWith("/") ? p.startsWith(f) : p === f)))
    .filter((p) => !exemptions.some((e) => (e.endsWith("/") ? p.startsWith(e) : p === e)));
  return { outside, hitForbidden };
}

// ---------- root 静态检查（root 与 full finish 复用） ----------

/** 占位列值：空、各种横线、「无」「待定」及其英文缩写。占位不等于填了，两张表共用这一口径 */
const PLACEHOLDER_CELL = /^(—|–|-|无|n\/a|tbd|待定)?$/i;

/** 显式不做表定位：3.0.0 起第三列叫「题目提及」（题面→题目，用语裁决）；旧名「题面提及」兼容读取。
 *  表头只有 项/理由 两列的旧表也认（该列缺席时只核重审触发） */
function findExclTable(tables) {
  return tables.find((t) => col(t, "项") >= 0 && col(t, "理由") >= 0 && (col(t, "题目提及") >= 0 || col(t, "题面提及") >= 0))
    ?? tables.find((t) => col(t, "项") >= 0 && col(t, "理由") >= 0 && col(t, "重审触发") >= 0)
    ?? null;
}

/** 目标清单表：列名形态可能有后缀（如「来源原句（逐字）」），按列名前缀宽松定位。删减表核对按同一定位取 G 编号集合 */
function findGoalTable(design) {
  return parseMdTables(design).find((t) => {
    const norm = t.header.map((h) => h.replace(/\s+/g, "").toLowerCase());
    return norm.includes("编号") && norm.includes("目标") && norm.some((h) => h.startsWith("来源原句") || h.startsWith("题面原句"));
  }) ?? null;
}

// ---------- 删减表核对（功能与用例删减 + 实体删减）：root 与 full finish 复检；core 由 trunk 首道门禁与 finish 核 ----------

/** 两张删减表的定位与列（templates/design.md 与 templates/acceptance.md 同款；core 没有设计文档，两张表写在
 *  acceptance.md「目标与边界」节内）。key = 编号前缀；refCol = 写 G/F/E 编号的列；mergeCol = 承接方编号列（没有承接方写「无」，只核非空） */
const REDUCTION_TABLES = [
  {
    key: "F", title: "功能与用例删减", heading: /^ ?#{1,4}\s*功能与用例删减/, name: "功能或用例", thing: "功能或用例",
    cols: ["编号", "功能或用例", "题目提及", "对应目标", "删了会怎样", "替代路径", "决策", "理由"],
    refCol: "对应目标", mergeCol: "替代路径", mergeKind: "F 或 E",
    enums: { 题目提及: ["是", "否"] },
  },
  {
    key: "E", title: "实体删减", heading: /^ ?#{1,4}\s*实体删减/, name: "实体", thing: "实体",
    cols: ["编号", "实体", "形态", "来源", "存在理由", "删了会怎样", "可合并到", "决策", "理由"],
    refCol: "存在理由", mergeCol: "可合并到", mergeKind: "E",
    enums: { 形态: ["领域概念", "实现载体"], 来源: ["新增", "既有改动", "既有复用", "拟删除"] },
  },
];

/** 决策四值：保留 / 删除 / 合并到 <编号> / 简化为 <最小形态一句>；其余返回 null。合并目标跨表（F 表写 E#）
 *  形状合法但语义非法，由调用方点名——这里只认形状，不替调用方写错误文案 */
function parseDecision(cell) {
  const v = cell.trim();
  if (v === "保留") return { kind: "keep", raw: v };
  if (v === "删除") return { kind: "delete", raw: v };
  const merge = /^合并到\s*([FE]\d+)$/.exec(v);
  if (merge) return { kind: "merge", target: merge[1], raw: v };
  if (/^简化为\s*\S.+/.test(v)) return { kind: "simplify", raw: v };
  return null;
}
const isKept = (d) => d !== null && (d.kind === "keep" || d.kind === "simplify");

/** 单元格里引用的 G/F/E 编号，边界口径同 citesId（编号独立出现，F1 不命中 F10 或 F1-2） */
function citedIds(cell) {
  const ids = [];
  const re = /(^|[^A-Za-z0-9_])([EFG]\d+)(?![A-Za-z0-9_-])/g;
  let m;
  while ((m = re.exec(cell)) !== null) ids.push(m[2]);
  return ids;
}

/** 删减表定位（只读取不判红）：full 读 design.md 两张小节与目标清单表；core 读 acceptance.md「目标与边界」节内的两张小节与目标表。
 *  goals = 目标表全部编号；deferred = core 目标表「状态」列以「不在本次」开头的目标（不计入需承接）。
 *  小节里第一张带「编号」「决策」列的表就是它：缺列的表也先认下来，缺的列由核对点名 */
function reductionTables({ core }) {
  const md = readDoc(core ? DOCS.acceptance : DOCS.design);
  const out = { md, scope: md, goalTable: null, goals: [], deferred: new Set(), sections: {} };
  if (md === null) return out;
  if (core) {
    out.scope = mdSection(md, /^ ?#{1,4}\s*目标与边界/);
    if (out.scope === null) return out;
    out.goalTable = parseMdTables(out.scope).find((t) => ["编号", "目标", "来源/验收", "状态"].every((c) => col(t, c) >= 0)) ?? null;
  } else {
    out.goalTable = findGoalTable(md);
  }
  if (out.goalTable) {
    const iId = col(out.goalTable, "编号");
    const iState = core ? col(out.goalTable, "状态") : -1;
    for (const r of out.goalTable.rows) {
      const id = (r[iId] ?? "").trim();
      if (!id) continue;
      out.goals.push(id);
      if (iState >= 0 && /^不在本次/.test((r[iState] ?? "").trim())) out.deferred.add(id);
    }
  }
  for (const spec of REDUCTION_TABLES) {
    const sec = mdSection(out.scope, spec.heading);
    const table = sec === null ? null : (parseMdTables(sec).find((t) => col(t, "编号") >= 0 && col(t, "决策") >= 0) ?? null);
    out.sections[spec.key] = { sec, table };
  }
  return out;
}

/** 两张删减表里形状合法的编号（「不适用」行不算）——删减复核的编号覆盖与编号对照的摘除都按它 */
function reductionIds(located) {
  const ids = new Set();
  for (const spec of REDUCTION_TABLES) {
    const table = located.sections[spec.key]?.table;
    if (!table) continue;
    const iId = col(table, "编号");
    const iName = col(table, spec.name);
    for (const r of table.rows) {
      const id = (r[iId] ?? "").trim();
      if (new RegExp(`^${spec.key}\\d+$`).test(id) && !/^不适用/.test((r[iName] ?? "").trim())) ids.add(id);
    }
  }
  return ids;
}

/** 一张删减表的逐行核对。返回 ids（形状合法且不重复的编号）、rows（编号 → { decision, refs, source }，供交叉核对）、
 *  usable（表可核：小节、表、列齐全且有数据行）、naOnly（整表只有「不适用」行）。每行各列的核对互相独立，
 *  一列红不遮其他列；编号形状错的行无法进交叉核对，点名后跳过 */
function checkReductionTable(spec, located, ctx) {
  const { push } = ctx;
  const label = `${spec.title}表`;
  const { sec, table } = located.sections[spec.key];
  const out = { ids: new Set(), rows: new Map(), usable: false, naOnly: false };
  // 结构四层逐层核（小节 → 表 → 全部列 → 数据行）：上一层缺席时下一层没有可核的对象，只点上一层的红项
  const present = sec !== null;
  push(`${ctx.where}含「${spec.title}」小节`, present, present ? "" : `按 ${ctx.template} 补「### ${spec.title}」小节与表（表头：${spec.cols.join(" | ")}）——小节省略是红项；没有可审的${spec.thing}时小节照写，表内写一行「不适用」加理由`);
  if (!present) return out;
  push(`${label}在场`, table !== null, table ? "" : `「${spec.title}」小节内写表，表头：${spec.cols.join(" | ")}——每行一个${spec.thing}`);
  if (!table) return out;
  const missing = spec.cols.filter((c) => col(table, c) < 0);
  push(`${label}${spec.cols.length === 8 ? "八" : "九"}列在场（${spec.cols.join("/")}）`, missing.length === 0, missing.length ? `表头缺列：${missing.join("、")}——按 ${ctx.template} 逐列写：${spec.cols.join(" | ")}` : "");
  if (missing.length) return out;
  push(`${label} ≥1 行`, table.rows.length > 0, table.rows.length ? "" : `每行一个${spec.thing}；没有可审的${spec.thing}时写一行「不适用」加理由`);
  if (table.rows.length === 0) return out;
  out.usable = true;
  const cell = (r, c) => (r[col(table, c)] ?? "").trim();
  const naRows = table.rows.filter((r) => /^不适用/.test(cell(r, spec.name)));
  out.naOnly = naRows.length === table.rows.length;
  if (naRows.length > 0 && !out.naOnly) {
    push(`${label}「不适用」行须是唯一行`, false, `「不适用」行与真实行并存（「不适用」${naRows.length} 行）——有可审的${spec.thing}时逐行写全，删掉「不适用」行`);
  }
  const legal = `保留 / 删除 / 合并到 ${spec.key}# / 简化为 <最小形态一句>`;
  table.rows.forEach((r, i) => {
    const name = cell(r, spec.name);
    if (/^不适用/.test(name)) {
      if (PLACEHOLDER_CELL.test(cell(r, "理由"))) push(`${label}「不适用」行写理由`, false, `没有可审的${spec.thing}时，「不适用」行的「理由」列写明原因`);
      return;
    }
    const raw = cell(r, "编号");
    if (!new RegExp(`^${spec.key}\\d+$`).test(raw)) {
      push(`${label}行编号形状（第 ${i + 1} 行「${raw || "?"}」）`, false, `编号写 ${spec.key} 加数字（${spec.key}1、${spec.key}2），全文档唯一——行号按表体数据行从 1 起计`);
      return;
    }
    if (out.ids.has(raw)) {
      push(`${label}行编号重复（${raw}）`, false, `编号 ${raw} 出现多次——每行一个编号，全文档唯一`);
      return;
    }
    out.ids.add(raw);
    const rec = { id: raw, decision: null, refs: [], rawRef: "", source: "" };
    out.rows.set(raw, rec);
    if (!name || PLACEHOLDER_CELL.test(name)) push(`${label}行名称非占位（${raw}）`, false, `「${spec.name}」列写这一行${spec.thing}的名字，占位不通过`);
    for (const [c, values] of Object.entries(spec.enums)) {
      const v = cell(r, c);
      if (c === "来源") rec.source = v;
      if (!values.includes(v)) push(`${label}行「${c}」取值（${raw}）`, false, `「${c}」列「${v || "空"}」非法——只认 ${values.join(" / ")}`);
    }
    const ref = cell(r, spec.refCol);
    rec.rawRef = ref;
    if (!ref) push(`${label}行「${spec.refCol}」非空（${raw}）`, false, spec.key === "F" ? "功能必须追到一条用户目标：「对应目标」写目标表的 G 编号（可多个，逗号分隔）" : "「存在理由」写它为哪个 G 或 F 而存在（编号可多个，逗号分隔）");
    else rec.refs = citedIds(ref);
    if (PLACEHOLDER_CELL.test(cell(r, "删了会怎样"))) push(`${label}行「删了会怎样」非占位（${raw}）`, false, "一句话写对用户核心诉求的影响——写不出影响 = 可删候选，把决策改成删除");
    if (!cell(r, spec.mergeCol)) push(`${label}行「${spec.mergeCol}」已填（${raw}）`, false, `写承接它的 ${spec.mergeKind} 编号；没有承接方写「无」，不留空`);
    const decision = cell(r, "决策");
    const d = parseDecision(decision);
    if (!d) push(`${label}行决策取值（${raw}）`, false, `「决策」列「${decision || "空"}」非法——四值：${legal}`);
    else if (d.kind === "merge" && !d.target.startsWith(spec.key)) push(`${label}行合并目标（${raw}）`, false, `「${spec.title}」表的合并目标须是 ${spec.key} 编号（合并到 ${spec.key}#），不跨表合并`);
    else rec.decision = d;
    if (spec.key === "F" && cell(r, "题目提及") === "是" && d?.kind === "delete") {
      push(`题目提及的功能不得删除（${raw}）`, false, "题目提及的能力可以保留 / 合并到 F# / 简化为最小形态；确要本次放弃，走显式不做表或目标表「不在本次」行，不列 F 行");
    }
    if (PLACEHOLDER_CELL.test(cell(r, "理由"))) push(`${label}行理由非占位（${raw}）`, false, "保留写不可替代理由；删除 / 合并 / 简化写取舍依据；占位不通过");
  });
  return out;
}

/** full 专有：保留与简化行的 F 必须落在至少一枝（否则没有实施落点），删除行的 F 不得出现在枝表与用户可见结果清单的「功能」列 */
function checkReductionLanding(design, f, push) {
  const kept = [...f.rows.values()].filter((r) => isKept(r.decision)).map((r) => r.id);
  const deleted = [...f.rows.values()].filter((r) => r.decision?.kind === "delete").map((r) => r.id);
  const citedF = (cellValue) => [...new Set(citedIds(cellValue))].filter((x) => x.startsWith("F"));
  const treeSec = design.split(/(^|\n)#{1,3}\s.*(?:树形|拆分)/)[2] || "";
  const branchTables = parseMdTables(treeSec).filter((t) => col(t, "枝名") >= 0);
  push("树形拆分枝表在场", branchTables.length > 0, "树形拆分节写枝表：枝名 | 目标 | 功能 | 依赖 | case——功能 = 该枝落地的 F 编号（可多个）");
  const inBranch = new Map();
  for (const t of branchTables) {
    const iF = col(t, "功能");
    push("枝表含「功能」列", iF >= 0, "枝表加「功能」列（该枝落地的 F 编号，可多个，逗号分隔）——保留与简化行的 F 必须出现在至少一枝，删除行的 F 不得出现");
    if (iF < 0) continue;
    const iN = col(t, "枝名");
    for (const r of t.rows) {
      const branch = (r[iN] ?? "").trim() || "?";
      const ids = citedF((r[iF] ?? "").trim());
      const unknown = ids.filter((x) => !f.ids.has(x));
      if (ids.length === 0 || unknown.length) push(`枝表行引用功能（${branch}）`, false, `「功能」列写该枝落地的 F 编号（可多个）${unknown.length ? `；引用了不存在的功能编号：${unknown.join("、")}` : ""}`);
      for (const x of ids) if (f.ids.has(x)) inBranch.set(x, [...(inBranch.get(x) ?? []), branch]);
    }
  }
  for (const id of kept) {
    if (!inBranch.has(id)) push(`保留功能落在至少一枝（${id}）`, false, "保留与简化行的 F 必须出现在至少一枝的「功能」列——补进落地它的枝，或把决策改成合并到 F# / 删除");
  }
  for (const id of deleted) {
    if (inBranch.has(id)) push(`删除功能不出现在枝表（${id}）`, false, `枝 ${inBranch.get(id).join("、")} 的「功能」列引用了删除行 ${id}——删除的功能不进枝表，从这些枝的「功能」列去掉`);
  }
  const visSec = mdSection(design, /^ ?#{1,4}\s*用户可见结果清单/);
  const visTable = visSec === null ? null : parseMdTables(visSec).find((t) => col(t, "可见结果") >= 0 && col(t, "case/人工验收点") >= 0);
  if (!visTable) return;
  const iF = col(visTable, "功能");
  push("用户可见结果清单含「功能」列", iF >= 0, "表头：可见结果 | 形态 | 功能 | case/人工验收点——功能列写产生它的 F 编号（可多个）；决策为删除的 F 不得出现在这里");
  if (iF < 0) return;
  const iSpot = col(visTable, "可见结果");
  const inVis = new Map();
  for (const r of visTable.rows) {
    const spot = (r[iSpot] ?? "").trim();
    if (/^不适用/.test(spot)) continue;
    const at = spot || "?";
    const ids = citedF((r[iF] ?? "").trim());
    const unknown = ids.filter((x) => !f.ids.has(x));
    if (ids.length === 0 || unknown.length) push(`用户可见结果行引用功能（${at}）`, false, `「功能」列写产生它的 F 编号（可多个）${unknown.length ? `；引用了不存在的功能编号：${unknown.join("、")}` : ""}`);
    for (const x of ids) if (f.ids.has(x)) inVis.set(x, [...(inVis.get(x) ?? []), at]);
  }
  for (const id of deleted) {
    if (inVis.has(id)) push(`删除功能不出现在用户可见结果清单（${id}）`, false, `「${inVis.get(id).join("」「")}」行的「功能」列引用了删除行 ${id}——删除的功能不再产生用户可见结果，去掉该行或把决策改成保留 / 合并到 F# / 简化为`);
  }
}

/** 删减表核对（导出给测试进程内直调；返回 { checks }，每条 { name, pass, detail }，与 rootStaticChecks 同形）。
 *  full（core=false）读 design.md；core 读 acceptance.md「目标与边界」节。逐行核编号形状与重复、取值域、占位与决策四值；
 *  交叉核合并目标可承接、每个目标被保留或简化行承接（F 表）、保留实体追得到目标或保留功能（E 表）、
 *  full 的枝表与用户可见结果清单「功能」列只引用保留行。整表只有一行「不适用」时跳过交叉核对（同用户可见结果清单的既有写法）。 */
export function reductionChecks({ core = false } = {}) {
  const checks = [];
  const push = (name, pass, detail = "") => checks.push({ name, pass, detail });
  const where = core ? "验收文档「目标与边界」节" : "设计文档";
  const template = core ? "templates/acceptance.md" : "templates/design.md";
  const located = reductionTables({ core });
  if (located.scope === null) {
    push("验收文档含「目标与边界」节", false, "按 templates/acceptance.md 补「## 目标与边界」节：目标表（编号 | 目标 | 来源/验收 | 状态）与功能与用例删减、实体删减两张表都写在节内；「状态」列写「不在本次：<去向>」的目标不计入需承接");
    return { checks };
  }
  const goalDetail = core
    ? "「目标与边界」节内写目标表，表头：编号 | 目标 | 来源/验收 | 状态——删减表的「对应目标」引用这里的 G 编号"
    : "「背景与目标」节内写目标清单表（编号 | 目标 | 来源原句 | 限定词落点 | case/落点 | 验收锚）——删减表的「对应目标」引用这里的 G 编号";
  push(`${where}目标表在场`, located.goalTable !== null, located.goalTable ? "" : goalDetail);
  const ctx = { where, template, push };
  const parsed = {};
  for (const spec of REDUCTION_TABLES) parsed[spec.key] = checkReductionTable(spec, located, ctx);
  // 引用核对等两张表的编号收齐再做：一行可以引用另一张表的编号。编号按原始表里的形状认，不要求那张表列齐——
  // 缺列的表自己已经红了，另一张表引用它的编号不该跟着报「不存在」
  const known = new Set([...located.goals, ...reductionIds(located)]);
  for (const spec of REDUCTION_TABLES) {
    for (const rec of parsed[spec.key].rows.values()) {
      const unknown = [...new Set(rec.refs)].filter((x) => !known.has(x));
      if (unknown.length) push(`${spec.title}表行「${spec.refCol}」引用可解析（${rec.id}）`, false, `「${spec.refCol}」列「${rec.rawRef}」引用了不存在的编号：${unknown.join("、")}——写目标表里真实存在的 G 编号，或删减表里真实存在的 F/E 编号`);
    }
  }
  reductionCrossChecks(parsed, located, { core, goalIds: new Set(located.goals), push });
  return { checks };
}

/** 交叉核对：合并目标存在且可承接；F 表每个需承接的 G 被保留或简化行承接、合并行的 G 随合并转移；
 *  E 表保留行追得到 G 或保留的 F、拟删除行只删或合并；full 另核枝表与用户可见结果清单的「功能」列 */
function reductionCrossChecks(parsed, located, { core, goalIds, push }) {
  for (const spec of REDUCTION_TABLES) {
    const label = `${spec.title}表`;
    const { rows } = parsed[spec.key];
    for (const rec of rows.values()) {
      if (rec.decision?.kind !== "merge") continue;
      const target = rows.get(rec.decision.target);
      if (!target) {
        push(`${label}合并目标存在（${rec.id} → ${rec.decision.target}）`, false, `合并目标须是本表保留或简化行的编号——${rec.decision.target} 不在「${spec.title}」表里`);
      } else if (!isKept(target.decision)) {
        push(`${label}合并目标可承接（${rec.id} → ${target.id}）`, false, `合并目标 ${target.id} 的决策是「${target.decision?.raw ?? "非法"}」——合并目标须是保留或简化行，不能是删除行或另一条合并行`);
      } else if (spec.key === "F") {
        const lost = [...new Set(rec.refs)].filter((x) => x.startsWith("G") && goalIds.has(x) && !target.refs.includes(x));
        if (lost.length) push(`${label}合并行的目标随合并转移（${rec.id} → ${target.id}）`, false, `${rec.id} 的「对应目标」里的 ${lost.join("、")} 不在 ${target.id} 的「对应目标」列——把这些 G 编号写进 ${target.id} 行，或该功能不合并`);
      }
    }
  }
  // 目标承接与枝表、可见结果清单的落点都以 F 表可核为前提：表本身缺席、缺列或整表「不适用」时只点表的红项，
  // 不逐个目标跟着报（「不适用」= 没有可审的功能，同用户可见结果清单的既有写法）
  const fUsable = parsed.F.usable && !parsed.F.naOnly;
  const keptF = fUsable ? [...parsed.F.rows.values()].filter((r) => isKept(r.decision)).map((r) => r.id) : [];
  if (fUsable) {
    const covered = new Set([...parsed.F.rows.values()].filter((r) => isKept(r.decision)).flatMap((r) => r.refs));
    for (const g of located.goals) {
      if (located.deferred.has(g) || covered.has(g)) continue;
      push(`目标被保留功能承接（${g}）`, false, `目标表的每个 G 至少出现在一条决策为保留或简化为的 F 行「对应目标」列——${g} 没有保留行承接；补一条保留行，或给对应 F 行改决策为保留 / 简化为${core ? "；确本次不做时在目标表「状态」列写「不在本次：<去向>」" : ""}`);
    }
  }
  for (const rec of parsed.E.rows.values()) {
    // F 表核不了时，引用了 F 的行没法判它引用的是不是保留行，不报；只报既无 G 又无 F 的
    const anchored = rec.refs.some((x) => goalIds.has(x) || (fUsable ? keptF.includes(x) : x.startsWith("F")));
    if (isKept(rec.decision) && !anchored) {
      push(`保留实体追得到目标或保留功能（${rec.id}）`, false, "保留与简化行的「存在理由」至少引用一个 G，或一条决策为保留 / 简化为的 F——只被已删功能需要的实体跟着删（决策改删除或合并到 E#）");
    }
    if (rec.source === "拟删除" && rec.decision && !["delete", "merge"].includes(rec.decision.kind)) {
      push(`拟删除实体的决策（${rec.id}）`, false, "来源 = 拟删除的行，决策只能是删除或合并到 E#——确要保留就把来源改成既有复用 / 既有改动");
    }
  }
  if (!core && fUsable) checkReductionLanding(located.md, parsed.F, push);
}

/** d1 报告的「删减复核」子表：两张删减表的每个 F/E 编号各一行（判定 支持 / 反对 / 待核实 + 理由）。
 *  门禁核子表在场与编号覆盖，不核判定对错（reference/goal-attack.md）；表外候选行（编号写「表外：<名称>」）允许存在。
 *  两张删减表自身缺席时只核子表在场——表的缺项由删减表核对点名，这里不重复。返回问题文案数组 */
function goalAttackReductionProblems(text) {
  const sec = mdSection(text, /^ ?#{1,6}\s*.*删减复核/);
  if (sec === null) return ["报告缺「删减复核」小节——按 reference/goal-attack.md 固定任务书第 3 节附子表：标题含「删减复核」，表头 编号 | 判定 | 理由，两张删减表的每个 F/E 编号各一行"];
  const table = parseMdTables(sec).find((t) => col(t, "编号") >= 0 && col(t, "判定") >= 0 && col(t, "理由") >= 0);
  if (!table) return ["「删减复核」小节缺表——表头写 编号 | 判定 | 理由，两张删减表的每个 F/E 编号各一行"];
  const problems = [];
  const iId = col(table, "编号");
  const iVerdict = col(table, "判定");
  const iReason = col(table, "理由");
  for (const r of table.rows) {
    const id = (r[iId] ?? "").trim() || "?";
    const verdict = (r[iVerdict] ?? "").trim();
    if (!["支持", "反对", "待核实"].includes(verdict)) problems.push(`删减复核行「${id}」的判定「${verdict || "空"}」非法——三选一：支持 / 反对 / 待核实`);
    if (PLACEHOLDER_CELL.test((r[iReason] ?? "").trim())) problems.push(`删减复核行「${id}」的理由缺——写用户原话依据或事实依据`);
  }
  const missing = [...reductionIds(reductionTables({ core: !isFullFlow() }))].filter((id) => !table.rows.some((r) => citesId((r[iId] ?? "").trim(), id)));
  if (missing.length) problems.push(`删减复核未覆盖编号：${missing.join("、")}——两张删减表的每个 F/E 编号各一行（全部保留的表同样逐编号复核）`);
  return problems;
}

/** 文档自己定义的 F/E 编号不算流程内部编号（删减表的「编号」列就是定义）：按 INTERNAL_ID_RE 同样的边界从正文摘掉后
 *  再核编号对照。不摘会把每张带删减表的文档报成「出现流程内部编号且无对照表」——F 前缀与发现号（F9）同形 */
function internalIdProblemsSansReductionIds(label, content) {
  let out = content;
  for (const id of reductionIds(reductionTables({ core: !isFullFlow() }))) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`, "g"), "已定义编号");
  }
  return internalIdMappingProblems(label, out);
}

/** root 的文档检查矩阵（root 与 full finish 复用；导出给测试进程内直调——
 *  只读当前工作目录下的四文档与 .tree-plant.json，不碰 git 与运行记录，基线/记录的写盘都在 gateRoot）。
 *  返回 { checks, cases, pass }：checks 每条 { name, pass, detail }，CLI 的失败行 = 「✗ name — detail」 */
export function rootStaticChecks() {
  const checks = [];
  const push = (name, pass, detail = "") => checks.push({ name, pass, detail });

  // 并发约束写错在 root 就拦下，并发度配置值写错也应当在 root 拦下
  const concurrency = checkCaseConcurrency();
  push("caseConcurrency 取值合法", !concurrency.problem, concurrency.problem ? `${concurrency.problem.message}——${concurrency.problem.hint}` : "");

  // 超时配置与并发度配置同口径：值写错 root 记红；执行 case 的阶段用到时也会拦（core 流程没有 root）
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

  // 节点目标攻击（D1 后）：范围决定必须追得到用户的一句话——门禁的全部输入由宿主写，
  // 独立攻击者经会话读取工具读用户原话、先独立复述用户目标再对照目标清单（reference/goal-attack.md）
  const d1AttackProblem = goalAttackNodeProblem("d1");
  push("D1 节点攻击记录在场", d1AttackProblem === null, d1AttackProblem ?? "");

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
    // fail（整 CLI 中止形态：单测 runner 形态、列数错位、约束非法、strict 形态违规）照旧整体中止——
    // 不吞成「acceptance 表可解析」红项继续跑（旧实现真实进程 process.exit 直接退出，行为同中止）
    if (e instanceof FailRequested) throw e;
    push("acceptance 表可解析", false, e.message.split("\n")[0]);
    cases = [];
  }

  if (design) {
    // 目标清单表：列名形态可能有后缀（如「来源原句（逐字）」），按列名前缀宽松定位（删减表核对按同一定位取 G 编号）
    const goal = findGoalTable(design);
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
      // 来源原句列非占位：攻击审查实证该列的值此前从未被读取（explain 自述查它而代码不查，
      // 宿主信了自述）——占位的来源 = 目标没有溯源，比缺列更隐蔽
      const iS = goal.header.findIndex((h) => {
        const n = h.replace(/\s+/g, "").toLowerCase();
        return n.startsWith("来源原句") || n.startsWith("题面原句");
      });
      if (iS >= 0) {
        for (const r of goal.rows) {
          const id = (r[0] || "?").trim();
          const quote = (r[iS] ?? "").trim();
          if (!quote || PLACEHOLDER_CELL.test(quote)) {
            push(`目标行来源原句非占位（${id}）`, false, "来源原句逐字引用题目原文（用户原话或已批准来源），占位不通过——范围决定能否追到用户的一句话由节点目标攻击核对（reference/goal-attack.md）");
          }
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
    // 两张删减表（功能与用例删减 / 实体删减）：行核对与编号对账、枝表与用户可见结果清单的「功能」列引用。
    // full finish 复检走同一函数；core 流程（没有设计文档）由 trunk 首道门禁与 finish 读 acceptance.md「目标与边界」节
    for (const c of reductionChecks({ core: false }).checks) push(c.name, c.pass, c.detail);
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
      push("显式不做表含「重审触发」列", iR >= 0, "每个不做项写何时必须重审（具体信号，如「存储超 X MB」「任务说明边界变化时」；整理/过期类通道附增长量级）");
      if (iR >= 0) {
        for (const r of excl.rows) {
          const v = (r[iR] || "").trim();
          if (PLACEHOLDER_CELL.test(v)) {
            push(`重审触发非占位（${r[0] || "?"}）`, false, "写具体重审信号，占位值不通过");
          }
        }
      }
    }
    // 开关/标记/锁类对象的每个转移都要有处置落点与保护标记。落点写成表，gate 才能逐行核对：
    // 小节缺席、空列、占位、保护列非法值、处置既无 case 编号也无登记，都在这里转红，不留到修剪阶段靠人发现。
    const swSec = mdSection(design, /^ ?#{1,4}\s*开关与状态转移/);
    push("设计文档章节「开关与状态转移」", swSec !== null, "按 templates/design.md 补「### 开关与状态转移」小节与七列表（对象/状态/动作/通道/会话边界/保护/处置）；任务不涉及开关时写一行「不适用」加理由");
    if (swSec !== null) {
      const swCols = ["对象", "状态", "动作", "通道", "会话边界", "保护", "处置"];
      // 按对象类别拆成几张表是自然写法：小节里每一张含七列的表都核，不能只核第一张
      const swTables = parseMdTables(swSec).filter((t) => swCols.every((c) => col(t, c) >= 0));
      push("开关与状态转移表七列在场（对象/状态/动作/通道/会话边界/保护/处置）", swTables.length > 0, "表头逐列写：对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置——保护列取值 是/否");
      const swRows = swTables.flatMap((t, ti) => t.rows.map((r, i) => ({
        t,
        cells: swCols.map((c) => (r[col(t, c)] ?? "").trim()),
        at: `${swTables.length > 1 ? `表 ${ti + 1} ` : ""}第 ${i + 1} 行「${(r[col(t, "对象")] ?? "").trim() || "?"}」`,
      })));
      if (swTables.length > 0) push("开关与状态转移表 ≥1 行", swRows.length > 0, "每个开关/标记/锁的每个转移写一行；任务不涉及开关时写一行「不适用」加理由");
      const caseIds = cases.map((c) => c.id);
      const shapes = new Set(caseIds.map(idShape));
      const iProt = swCols.indexOf("保护");
      for (const { cells, at } of swRows) {
        const blank = swCols.filter((_, x) => !cells[x]);
        if (blank.length) {
          push(`开关与状态转移表行七列非空（${at}）`, false, `空列：${blank.join("/")}——七列都要填；该列确实没有对应内容时写明原因，不留空`);
          continue;
        }
        // 保护列先核：取值只有 是/否，所有行（含「不适用」行）都必须填——豁免只属于其他列
        const protection = cells[iProt];
        if (protection !== "是" && protection !== "否") {
          push(`开关与状态转移表行保护列取值合法（${at}）`, false, `保护列「${protection}」非法——只认 是 或 否：保护=是的转移必须引用真实 acceptance case，保护=否才可用登记出口`);
          continue;
        }
        // 「对象」列写「不适用」的行声明本任务没有开关类对象，没有转移可处置：保护列填 否 之外，其余列豁免
        if (/^不适用/.test(cells[0])) continue;
        const placeholders = swCols.filter((_, x) => PLACEHOLDER_CELL.test(cells[x]));
        if (placeholders.length) {
          push(`开关与状态转移表行非占位（${at}）`, false, `占位列：${placeholders.join("/")}——真实转移行每列写具体内容；该列确实没有对应内容时写明原因，占位值只有「不适用」行可用`);
          // 处置列本身是占位时已由上面点名，不再按「没有 case 编号或登记」叠报同一列
          if (placeholders.includes("处置")) continue;
        }
        const disposition = cells[swCols.indexOf("处置")];
        // 「登记」之后的文字是登记理由，里面的编号不按 case 引用核对；否定式（未 / 不 / 无 / 尚 + 登记）不算登记
        const registeredAt = disposition.search(/(?<![未不无尚])登记/);
        const cited = registeredAt < 0 ? disposition : disposition.slice(0, registeredAt);
        const unknown = [...new Set(cited.split(/[^A-Za-z0-9_-]+/))]
          .filter((tok) => /[A-Za-z]/.test(tok) && shapes.has(idShape(tok)) && !caseIds.includes(tok));
        if (unknown.length) {
          push(`开关与状态转移表行处置指向 case 或登记（${at}）`, false, `处置列「${disposition}」引用了不存在的 case：${unknown.join("、")}——改成 acceptance.md 里真实存在的编号，或改写「登记：理由」`);
        } else if (protection === "是" && registeredAt >= 0) {
          // 保护=是的行不得只登记：受保护对象的转移必须由真实机验 case 覆盖（写登记 = 保护规则与程序行为不一致）
          push(`开关与状态转移表行保护行须引用 case（${at}）`, false, `处置列「${disposition}」用了登记出口，但保护=是——受保护转移必须引用 acceptance.md 里真实存在的 case 编号；登记出口只开放给保护=否的行`);
        } else if (registeredAt < 0 && !caseIds.some((id) => citesId(cited, id))) {
          push(`开关与状态转移表行处置指向 case 或登记（${at}）`, false, `处置列「${disposition}」既没有 acceptance case 编号也没有「登记」——写覆盖该转移的 case 编号，或写「登记：理由」（仅限保护=否的行）；任务不涉及开关时整行写「不适用」（对象列以「不适用」开头）加理由`);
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
    // 5.0.0 删除「API 文档覆盖 ≥3 类表面」检查：五个词的命中数只量关键词，量不到接口文档的真实义务，
    // 宿主把词写进标题就能过；接口的覆盖义务由目标清单与外部接口核实表的 case 落点承担。
    // 存储格式演进检查独立保留（缺 api.md 仍由「文档在场」红项拦下）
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
    const pkg = JSON.parse(fs.readFileSync(path.resolve(cliCwd(), "package.json"), "utf8"));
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
  const res = spawnSyncGroup("sh", ["-c", cmd], { encoding: "utf8", timeout: testTimeoutValue(), cwd: cliCwd() });
  return { cmd, pass: res.status === 0, exit: res.status, tail: `${res.stdout || ""}${res.stderr || ""}`.slice(-400) };
}

// ---------- 改动相关单测（2026-12-04 用户裁决 E：枝完工必须跑「本次改动触及源文件的
// 关联测试」，vitest related 机器判定，控制范围不做包级全量） ----------

/** relatedTestCommand 配置读取。未配置 = E 义务未履行（branch gate 红并给恢复指引）；
 *  显式配 "none" = 唯一豁免出口（任务仓确无关联单测机制时登记声明，静默跳过不存在）。 */
function relatedTestCommandCfg() {
  const raw = readTreePlantConfig().relatedTestCommand;
  if (raw === undefined) return { configured: false, exempt: false, cmd: "" };
  if (typeof raw !== "string" || raw.trim() === "")
    fail(`${CONFIG_FILE} 的 relatedTestCommand 非法（收到 ${JSON.stringify(raw)}）`,
      `写成 shell 命令字符串（cwd = 任务仓根；{changed} 占位符展开为本枝改动文件清单，空格分隔单引号包裹，零改动时框架短路不执行；{baseCommit} 展开为枝基线 commit）；确无关联单测机制时显式配 "none" 登记豁免`);
  return { configured: true, exempt: raw.trim() === "none", cmd: raw.trim() };
}

function shQuoteOne(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** 跑改动相关单测。baseCommit = 枝范围基线（trunk 记录的 commit，与 scopeProblems 同源）；
 *  {changed} 占位符展开为 changedPaths(baseCommit)（含未提交改动——枝完工判定对象是工作树），
 *  {baseCommit} 展开为基线 commit 本身（交给 vitest --changed / jest --changedSince 类工具自算 diff）。
 *  {changed} 与 {baseCommit} 语义不同不可互换：前者含未跟踪文件、去 merge 带入、滤 ignoreChangedPaths；
 *  后者由外部工具按 git diff 自算，不含未跟踪文件。 */
function runRelatedTests(baseCommit) {
  const cfg = relatedTestCommandCfg();
  if (!cfg.configured) {
    return { pass: false, cmd: "", exit: null, tail: "", unconfigured: true };
  }
  if (cfg.exempt) return { pass: true, cmd: "none（登记豁免）", exit: 0, tail: "", exempt: true };
  let cmd = cfg.cmd;
  let files = null;
  if (cmd.includes("{changed}")) {
    files = changedPaths(baseCommit);
    // 空集框架层短路：零改动时占位符展开为空串，命令与「未传参裸跑」在 argv 上完全相同——
    // 子进程信息论上无法区分，vitest related / jest related 这类工具会把空参数当全量跑。
    // 枝门禁的本意是「本枝改动的关联单测」，零改动即零义务，短路不 spawn。
    if (files.length === 0) {
      return { pass: true, cmd: `${cmd}（0 changed files, skipped）`, exit: 0, tail: "", skippedEmpty: true };
    }
    cmd = cmd.split("{changed}").join(files.map(shQuoteOne).join(" "));
  }
  if (cmd.includes("{baseCommit}")) cmd = cmd.split("{baseCommit}").join(shQuoteOne(baseCommit));
  const res = spawnSyncGroup("sh", ["-c", cmd], { encoding: "utf8", timeout: testTimeoutValue(), cwd: cliCwd() });
  return { pass: res.status === 0, cmd, exit: res.status, tail: `${res.stdout || ""}${res.stderr || ""}`.slice(-400) };
}

function relatedTestCheck(related) {
  if (related.unconfigured) {
    return {
      name: "改动相关单测绿",
      pass: false,
      detail: "未配置 relatedTestCommand——改动相关单测义务（E）未履行；修复：运行配置加 \"relatedTestCommand\"（\`vitest related --run {changed}\` 机器判定形态；{changed} 展开为本枝改动文件清单，零改动时框架短路；确无机制时显式配 \"none\" 登记豁免）",
    };
  }
  if (related.exempt) return { name: "改动相关单测（登记豁免 none）", pass: true, detail: related.cmd };
  if (related.skippedEmpty) return { name: "改动相关单测（零改动短路）", pass: true, detail: related.cmd };
  return {
    name: "改动相关单测绿",
    pass: related.pass,
    detail: related.pass
      ? related.cmd
      : `${related.cmd}（exit ${related.exit}）${related.tail ? " — " + related.tail : ""}；修复：修红（集成红与单测红同责，禁 skip/改门控消音）或修正相关测试判定口径`,
  };
}

// ---------- 类型检查（交付面含 TypeScript 时生效；typecheckCommand 显式配置则恒生效） ----------

const TYPECHECK_DEFAULT = "npx --no-install tsc --noEmit";

/** 交付面是否含 .ts/.tsx（跳过依赖、产物与工具目录） */
function hasTypeScript(dir = cliCwd()) {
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
  const res = spawnSyncGroup("sh", ["-c", cmd], { encoding: "utf8", timeout: testTimeoutValue(), cwd: cliCwd() });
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
  const file = path.resolve(cliCwd(), RUN_DIR, "acceptance-revisions.json");
  let entries = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) entries = parsed;
  } catch { /* 首次或损坏：按空表起 */ }
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(path.resolve(cliCwd(), RUN_DIR, "root.json"), "utf8"));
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
  fs.mkdirSync(path.resolve(cliCwd(), RUN_DIR), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2));
  cliErr(`  ！四文档在上一条 root 基线后被修改：已记验收修订（第 ${entries.length} 次，原因：${entry.reason}）——文档修订走「重跑 root 更新基线」通道`);
  return entries;
}

function gateRoot() {
  enterGate();
  gateStarted("root");
  const staticAt = Date.now();
  const { checks, cases, pass } = rootStaticChecks();
  const staticMs = Date.now() - staticAt;
  const commit = gitHead();
  appendAcceptanceRevision(commit);
  // baseCommit 钉住首次 root 的 HEAD，后续修订重跑 root 只更新 commit 与 docsHash——
  // 基线若跟着修订前移，早期越界改动会被移出核对区间（范围核对与 full finish 都用 baseCommit）
  const prev = readRunTolerant("root");
  const baseCommit = typeof prev?.baseCommit === "string" && prev.baseCommit ? prev.baseCommit : commit;
  writeRun("root", { pass, checks, caseCount: cases.length, docsHash: docsHash(), commit, baseCommit, skillVersion: SKILL_VERSION });
  for (const c of checks) if (!c.pass) cliErr(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  cliOut(pass ? `✓ root 通过（case ${cases.length} 条，基线 ${commit.slice(0, 8)}）` : "✗ root 未通过");
  if (!pass) writeProblems("root", checks.filter((c) => !c.pass));
  appendTimingHistory("root", { pass, stoppedAtLayer: pass ? null : "L1-static", breakdown: { staticMs }, extra: { caseCount: cases.length } });
  if (!pass) CALL.exitCode = 1;
}

async function gateTrunk() {
  enterGate();
  requireCaseConcurrency();
  // trunk 是诊断命令（core 流程没有 root，full 流程排在 root 之后）：root 记录有效时用它的 baseCommit
  // 当范围基线；缺失或损坏时回退当前 HEAD（只核工作区改动）并出声——终裁对坏基线是红灯，诊断只降级
  const root = readRunTolerant("root");
  if (root === null && fs.existsSync(path.resolve(cliCwd(), RUN_DIR, "root.json"))) {
    cliErr("  ！root 记录缺失或已损坏——本次范围基线改用当前 HEAD（只核工作区改动）；重跑 tree-plant.mjs root 恢复基线");
  }
  gateStarted("trunk");
  const cases = parseAcceptance().filter((c) => c.tag === "trunk");
  if (cases.length === 0) fail("没有标记 trunk 的 case", "主干 = 第一条端到端路径，acceptance.md 至少一条 trunk case");
  // Cheap-First（层间短路）：静态与范围核对（L1）先于类型检查（L2）、测试套件（L3）、实机 case（L4）。
  // 任一层红即写 problems 退出，不跑后面的重命令——静态错先跑十几分钟 case 再报是最大的时间浪费源。
  const scopeBase = root ? (typeof root.baseCommit === "string" && root.baseCommit ? root.baseCommit : root.commit) : gitHead();
  const scope = scopeProblems(scopeBase);
  // core 流程没有 root：trunk 是第一道门禁，D1 节点攻击记录与两张删减表在这里核（full 由 root 核过，不重复）。
  // 删减表读哪份文档按流程定（full 读 design.md、core 读 acceptance.md「目标与边界」节），不按 root 记录在不在定——
  // full 流程漏跑 root 时记录也缺失，这时按 acceptance 核会报一串「缺目标与边界节」的假红
  const coreD1Attack = root ? null : goalAttackNodeProblem("d1");
  const staticChecks = [
    ...(coreD1Attack ? [{ name: "D1 节点攻击记录在场（core 首道门禁核对）", pass: false, detail: coreD1Attack }] : []),
    ...(root ? [] : reductionChecks({ core: !isFullFlow() }).checks.map((c) => ({ ...c, name: `${c.name}（core 首道门禁核对）` }))),
    { name: "改动 ⊆ 任务根", pass: scope.outside.length === 0, detail: scope.outside.join(", ") },
    { name: "未触碰禁改路径", pass: scope.hitForbidden.length === 0, detail: scope.hitForbidden.join(", ") },
  ];
  const staticMs = Date.now() - GATE_STARTED_AT.get("trunk");
  const notRun = (name) => ({ name, pass: false, detail: "未执行（已短路）" });
  const staticRed = staticChecks.filter((c) => !c.pass);
  if (staticRed.length) {
    writeRun("trunk", { pass: false, results: [], suite: null, commit: gitHead(), checks: [...staticChecks, notRun("类型检查绿"), notRun("TDD 测试套件绿"), notRun("trunk case 全绿")], stoppedAtLayer: "L1-static" });
    for (const c of staticRed) cliErr(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
    cliErr("  （L1-static 层红，已短路：未执行 类型检查绿 / TDD 测试套件绿 / trunk case 全绿）");
    writeProblems("trunk", staticRed);
    appendTimingHistory("trunk", { pass: false, stoppedAtLayer: "L1-static", breakdown: { staticMs } });
    CALL.exitCode = 1;
    return;
  }
  const typesAt = Date.now();
  const types = runTypecheck();
  const typecheckMs = Date.now() - typesAt;
  if (types.cmd) cliOut(`— 类型检查：${types.cmd}（exit ${types.exit}）`);
  if (!types.pass) {
    writeRun("trunk", { pass: false, results: [], suite: null, types: types.skipped ? null : types, commit: gitHead(), checks: [...staticChecks, typecheckCheck(types), notRun("TDD 测试套件绿"), notRun("trunk case 全绿")], stoppedAtLayer: "L2-typecheck" });
    writeProblems("trunk", [typecheckCheck(types)]);
    cliErr("  （L2-typecheck 层红，已短路：未执行 TDD 测试套件绿 / trunk case 全绿）");
    appendTimingHistory("trunk", { pass: false, stoppedAtLayer: "L2-typecheck", breakdown: { staticMs, typecheckMs } });
    CALL.exitCode = 1;
    return;
  }
  const suiteAt = Date.now();
  const suite = runTestSuite("trunk");
  const testSuiteMs = Date.now() - suiteAt;
  cliOut(`— 测试套件：${suite.cmd}（exit ${suite.exit}）`);
  if (!suite.pass) {
    writeRun("trunk", { pass: false, results: [], suite, types: types.skipped ? null : types, commit: gitHead(), checks: [...staticChecks, typecheckCheck(types), { name: "TDD 测试套件绿", pass: false, detail: `${suite.cmd}（exit ${suite.exit}）` }, notRun("trunk case 全绿")], stoppedAtLayer: "L3-test-suite" });
    writeProblems("trunk", [{ name: "TDD 测试套件绿", pass: false, detail: `${suite.cmd}（exit ${suite.exit}）${suite.tail ? " — " + suite.tail : ""}` }]);
    cliErr("  （L3-test-suite 层红，已短路：未执行 trunk case 全绿）");
    appendTimingHistory("trunk", { pass: false, stoppedAtLayer: "L3-test-suite", breakdown: { staticMs, typecheckMs, testSuiteMs } });
    CALL.exitCode = 1;
    return;
  }
  const casesAt = Date.now();
  const { results, ok, concurrency, runnerProblems } = await runCases(cases, "trunk");
  const casesMs = Date.now() - casesAt;
  const checks = [
    ...staticChecks,
    typecheckCheck(types),
    { name: "TDD 测试套件绿", pass: suite.pass, detail: suite.cmd },
    { name: "trunk case 全绿", pass: ok },
    ...(runnerProblems ?? []),
  ];
  const pass = checks.every((c) => c.pass);
  writeRun("trunk", { pass, results, suite, commit: gitHead(), checks, ...(concurrency ? { concurrency } : {}) });
  for (const c of checks) if (!c.pass) cliErr(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  cliOut(pass ? `✓ trunk 通过${recheckNote(concurrency)}` : `✗ trunk 未通过${recheckNote(concurrency)}`);
  if (!pass) writeProblems("trunk", checks.filter((c) => !c.pass));
  appendTimingHistory("trunk", { pass, stoppedAtLayer: pass ? null : "L4-cases", breakdown: { staticMs, typecheckMs, testSuiteMs, casesMs }, extra: { caseCount: cases.length } });
  if (!pass) CALL.exitCode = 1;
}

async function gateBranch(name) {
  enterGate();
  gateStarted(`branch-${name}`);
  requireCaseConcurrency();
  const trunk = loadRun("trunk");
  if (!name) fail("branch 需要 --name 枝名", "tree-plant.mjs branch --name <枝名>");
  const cases = parseAcceptance().filter((c) => c.tag === name.toLowerCase());
  if (cases.length === 0) fail(`枝「${name}」没有关联 case`, "acceptance.md 至少一条实机 case（关联列 = 枝名）");
  // 枝共用 root 基线与任务根（M3）：逐枝文件清单退役——它在真实项目里有三种结局：并行开发死锁、
  // 合并后无出口、事后补跑空转；真越界照样红，枝间不串改由 finish 的全量 case 重跑承担
  const scope = scopeProblems(trunk.commit);
  // Cheap-First（层间短路）：范围核对（L1，纯 git 查询）先于改动相关单测（L2）与实机 case（L4）。
  // 范围早已算出却排在十几分钟 case 之后才报，是纯静态浪费的典型形态。
  const scopeChecks = [
    { name: "改动 ⊆ 任务根", pass: scope.outside.length === 0, detail: scope.outside.join(", ") },
    { name: "未触碰禁改路径", pass: scope.hitForbidden.length === 0, detail: scope.hitForbidden.join(", ") },
  ];
  const scopeRed = scopeChecks.filter((c) => !c.pass);
  if (scopeRed.length) {
    writeRun(`branch-${name}`, { pass: false, branch: name, results: [], checks: [...scopeChecks, { name: "改动相关单测绿", pass: false, detail: "未执行（已短路）" }, { name: "枝 case 绿", pass: false, detail: "未执行（已短路）" }], commit: gitHead(), stoppedAtLayer: "L1-static" });
    for (const c of scopeRed) cliErr(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
    cliErr("  （L1-static 层红，已短路：未执行 改动相关单测绿 / 枝 case 绿）");
    writeProblems(`branch-${name}`, scopeRed);
    appendTimingHistory(`branch-${name}`, { pass: false, stoppedAtLayer: "L1-static" });
    CALL.exitCode = 1;
    return;
  }
  // 改动相关单测（2026-12-04 用户裁决 E）：范围 = 本枝改动（相对 trunk 基 commit，
  // 与范围核对同源 changedPaths）按 import 关系反查的关联测试；基线取 trunk 记录 commit
  const relatedAt = Date.now();
  const related = runRelatedTests(trunk.commit);
  const relatedMs = Date.now() - relatedAt;
  const relatedCheck = relatedTestCheck(related);
  if (!related.pass) {
    writeRun(`branch-${name}`, { pass: false, branch: name, results: [], checks: [...scopeChecks, relatedCheck, { name: "枝 case 绿", pass: false, detail: "未执行（已短路）" }], related: { cmd: related.cmd, exit: related.exit }, commit: gitHead(), stoppedAtLayer: "L2-related-tests" });
    writeProblems(`branch-${name}`, [relatedCheck]);
    cliErr("  （L2-related-tests 层红，已短路：未执行 枝 case 绿）");
    appendTimingHistory(`branch-${name}`, { pass: false, stoppedAtLayer: "L2-related-tests", breakdown: { relatedMs } });
    CALL.exitCode = 1;
    return;
  }
  const casesAt = Date.now();
  const { results, ok, concurrency, runnerProblems } = await runCases(cases, `branch-${name}`);
  const casesMs = Date.now() - casesAt;
  const checks = [
    ...scopeChecks,
    relatedCheck,
    { name: "枝 case 绿", pass: ok },
    ...(runnerProblems ?? []),
  ];
  const pass = checks.every((c) => c.pass);
  writeRun(`branch-${name}`, { pass, branch: name, results, checks, related: { cmd: related.cmd, exit: related.exit }, commit: gitHead(), ...(concurrency ? { concurrency } : {}) });
  for (const c of checks) if (!c.pass) cliErr(`  ✗ ${c.name}${c.detail ? " — " + c.detail : ""}`);
  cliOut(pass ? `✓ branch ${name} 通过${recheckNote(concurrency)}` : `✗ branch 未通过${recheckNote(concurrency)}`);
  if (!pass) writeProblems(`branch-${name}`, checks.filter((c) => !c.pass));
  appendTimingHistory(`branch-${name}`, { pass, stoppedAtLayer: pass ? null : "L4-cases", breakdown: { relatedMs, casesMs }, extra: { branch: name, caseCount: cases.length } });
  if (!pass) CALL.exitCode = 1;
}

function loadFindings() {
  const file = path.resolve(cliCwd(), RUN_DIR, "prune-findings.json");
  if (!fs.existsSync(file)) fail(`${RUN_DIR}/prune-findings.json 不存在`, "修剪阶段须在运行目录的 run/ 下产出该文件（零发现时写 []）");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail("prune-findings.json 解析失败", e.message);
  }
}

// ---------- 修剪覆盖（逐探针回报） ----------

const COVERAGE_OUTCOMES = new Set(["case", "finding", "registered", "clean", "not-applicable"]);

/** 读运行目录的 prune-coverage.json。文件缺失或损坏时不中断 gate，而是把问题交还调用方——
 *  先退出的话，prune-findings.json 里已查出的问题要等补上本文件后才看得到，同一轮报全才不用多跑一轮。
 *  返回 { coverage }（可核对记录）或 { problem }（文件级问题，记录级核对无从谈起）。 */
function loadCoverage() {
  const file = path.resolve(cliCwd(), RUN_DIR, "prune-coverage.json");
  if (!fs.existsSync(file)) {
    return { problem: `${RUN_DIR}/prune-coverage.json 不存在——宿主汇总各清单攻击者的逐探针回报后写入该文件（运行目录 run/ 下）：每份清单的每个探针恰好一条记录（card/probe/outcome/refs/note）；没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean` };
  }
  let coverage;
  try {
    coverage = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { problem: `prune-coverage.json 解析失败（${e.message}）——按该位置修正 JSON 语法后重跑 prune` };
  }
  return Array.isArray(coverage)
    ? { coverage }
    : { problem: "prune-coverage.json 顶层必须是数组——每份清单的每个探针一个对象（card/probe/outcome/refs/note）" };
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

/** 修剪覆盖核对：每份缺陷检查清单的每个探针在运行目录的 prune-coverage.json 里恰好一条记录，outcome 与 refs / note 自洽，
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
 *  挂起、超软上限、总预算到点 = 未验证：不红不绿，逐条进记录、结束报告与完成证明，交用户/评分方人工复核。
 *  时长参数：基线预检上限 60 秒、软上限固定余量 20 秒、总预算 540 秒（门禁最坏约 9 分 10 秒自行结束，
 *  宿主前台 590 秒包裹可行）。TP_MUTATION_TIME_SCALE 三个参数同乘（测试用 0.01）；
 *  TP_MUTATION_TOTAL_TIMEOUT_MS 只覆盖总预算（名字沿用 2.8.1；未设或非法时用缺省值）。 */
const envTimeoutMs = (name, fallback, env = process.env) => {
  const v = Number((env ?? process.env)[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
let MUTATION_TIME_SCALE = 1;
let MUTATION_BASELINE_TIMEOUT_MS = 60_000;
let MUTATION_SOFT_CAP_MARGIN_MS = 20_000;
let MUTATION_TOTAL_TIMEOUT_MS = 540_000;

/** 未验证三类原因的短标签（结论行、结束报告残余风险与完成证明共用这套键与文字） */
const MUTATION_UNVERIFIED_LABELS = { "baseline-timeout": "基线超上限", "soft-cap": "变异复跑超软上限", budget: "预算到点" };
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
    cliErr(`  ！ ${id} 未验证：${detail ? `${detail}——` : ""}${MUTATION_UNVERIFIED_LABELS[reason]}`);
    cliErr(`    处置：${MUTATION_UNVERIFIED_NEXT[reason]}`);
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
    const res = await runCommand(f.reproCmd, { timeoutMs: capMs, cwd: cliCwd(), running, killDescendantsOnExit: true });
    return { ...res, capMs, ms: Date.now() - at };
  };
  // 上限被预算截短过而超时 = 预算到点；上限没用满就超时 = 基线超上限
  const baselineUnverifiedReason = (capMs) => (capMs < MUTATION_BASELINE_TIMEOUT_MS ? "budget" : "baseline-timeout");

  try {
    // ---------- 阶段一 基线预检：不摘代码跑一次，必须绿，量出健康时长；盘上没有任何变异 ----------
    // 资源键随发现透传：同 resourceKey（同数据库/端口）的基线预检也必须串行，与阶段二一致——
    // 漏传时两条共享端口的探针并发互踩，基线假红后整条发现被误判。
    const main = await runConcurrent(
      mutationFindings.map((f) => ({ id: f.id, after: [], exclusive: false, resources: f.resourceKey ? [f.resourceKey] : [] })),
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
    cliOut(estimateLine);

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
      const target = path.resolve(cliCwd(), relFile);
      const defectHint = `这是门禁执行器的缺陷。核对复现探针是否写变异目标文件后重跑 prune，连同 ${RUN_DIR}/timing-prune.json 一起报告`;
      const before = fs.readFileSync(target, "utf8");
      // 不是合法 UTF-8 的文件读成字符串时，无法解码的字节被换成 U+FFFD，写回后原字节回不来——
      // 摘行再还原会改写文件内容，而还原自检比的也是解码后的字符串，发现不了。所以不做机器变异，直接拒绝
      if (!fs.readFileSync(target).equals(Buffer.from(before, "utf8"))) {
        throw new GateFailure(
          `${id} 机器变异：目标文件 ${relFile} 不是 UTF-8 文本，摘行后无法还原成原内容`,
          "把该文件转成 UTF-8 后重跑 prune；转不了就把这条发现改成 registered，补齐 reading / cost / counterexample",
        );
      }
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
        const res = await runCommand(f.reproCmd, { timeoutMs: capMs, cwd: cliCwd(), running, killDescendantsOnExit: true });
        const ms = Date.now() - at;
        const runEntry = { id, leg: "mutant", ms, capMs, exit: res.status, timedOut: Boolean(res.timedOut), alone: true };
        if (res.timedOut) runEntry.outputTail = `${res.stdout}${res.stderr}`.slice(-500);
        if (res.groupLeft) runEntry.groupLeft = res.groupLeft;
        runs.push(runEntry);
        if (res.timedOut) {
          const reason = capMs < softCapMs ? "budget" : "soft-cap";
          unverified.set(id, reason);
          const tail = `${res.stdout}${res.stderr}`.slice(-500).trim();
          cliErr(`  ！ ${id} 未验证：变异复跑 ${seconds(ms)} 未结束（基线 ${seconds(baseMs)}，软上限 ${seconds(softCapMs)}）${res.groupLeft ? `，终止时进程树剩 ${res.groupLeft} 个进程` : ""}`);
          if (tail) cliErr(`    输出尾部：${tail.split("\n").slice(-3).join(" ⏎ ").slice(0, 300)}`);
          cliErr(`    处置：${MUTATION_UNVERIFIED_NEXT[reason]}`);
        } else if (res.status !== 0) {
          cliOut(`  [${done}/${ordered.length}] ✓ ${id} 基线 ${seconds(baseMs)} / 变异 ${seconds(ms)}，杀死`);
          mutations.push({ id, verdict: "killed", mutant: { file: relFile, pattern: String(f.mutation.pattern), hits: hits.length } });
        } else {
          const text = `${id} 机器变异（${relFile} 命中「${f.mutation.pattern}」）：变异体存活——删除 ${hits.length} 行命中后复跑仍绿，reproCmd 抓不到该修复的回归`;
          cliOut(`  [${done}/${ordered.length}] ✗ ${id} 基线 ${seconds(baseMs)} / 变异 ${seconds(ms)}，变异体存活（红）`);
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

/** prune 输入新鲜度摘要（pruneInputHash）。覆盖：任务根内交付文件（存在则递归读内容）、
 *  prune-findings.json、prune-coverage.json、cards 九份清单的文件内容（probes 只钉探针编号，
 *  判据文字变化不换号——内容级摘要落实「检查清单内容变化也重跑 prune」）与技能版本；
 *  6.0.0 起四文档、完成证明与运行目录都在任务仓外，任务仓内没有可排除的文档路径。
 *  不采用「只看变异目标文件」的窄口径：prune 之后新增或修改的交付代码同样绕不过对抗检查——
 *  finish 与 status 用同一口径重算，摘要不同即失效，提示先重跑 prune；仅提交同内容不触发。 */
function pruneInputHash() {
  const files = {};
  const skipPrefixes = [".git/"];
  // 只摘要 git 跟踪的文件：gitignored 产物（各包 test-results/ 下的 junit 耗时报告等）天生
  // 不是交付内容，却随每次测试运行重写（内含逐用例耗时与时间戳，内容必变）——纳入摘要会让
  // 「prune 后跑一次套件再 finish」永远判失效。白名单以 .gitignore 为准（单数据源），不另设
  // 手工清单；git 不可用时回退全量口径（fail-open，与旧版一致）。
  let tracked = null;
  try {
    tracked = new Set((git(["ls-files"]).stdout || "").split(/\r?\n/).filter(Boolean));
  } catch {
    tracked = null;
  }
  const visit = (rel) => {
    const abs = path.resolve(cliCwd(), rel);
    let stats;
    try {
      stats = fs.statSync(abs);
    } catch {
      return;
    }
    if (stats.isDirectory()) {
      if (rel === ".git") return;
      for (const e of fs.readdirSync(abs, { withFileTypes: true })) visit(`${rel}/${e.name}`);
      return;
    }
    if (skipPrefixes.some((p) => rel.startsWith(p))) return;
    if (tracked && !tracked.has(rel)) return;
    try {
      files[rel] = sha256(fs.readFileSync(abs));
    } catch { /* 读不到的文件不进摘要 */ }
  };
  for (const root of parseTaskRoots()) visit(root.endsWith("/") ? root.replace(/\/+$/, "") : root);
  const sorted = Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]]));
  const runFile = (name) => {
    try {
      return fs.readFileSync(path.resolve(cliCwd(), RUN_DIR, name), "utf8");
    } catch {
      return "";
    }
  };
  // 九份清单按文件纳入（相对 CARDS_DIR 的文件名 → 内容摘要）：probes 只钉探针编号，
  // 清单判据/攻击目标文字变化不会动编号——内容级摘要才落实「检查清单内容变化也重跑 prune」
  const cards = {};
  for (const f of fs.readdirSync(CARDS_DIR).filter((x) => /^card-\d+-.*\.md$/.test(x)).sort()) {
    try {
      cards[f] = sha256(fs.readFileSync(path.join(CARDS_DIR, f)));
    } catch { /* 读不到的清单不进摘要 */ }
  }
  return sha256(JSON.stringify({
    files: sorted,
    findings: runFile("prune-findings.json"),
    coverage: runFile("prune-coverage.json"),
    // 攻击者落盘发现是对账基准（M4）：内容在 prune 后被改写会让对账失真——纳入摘要使其失效重跑
    attacks: (() => {
      const dir = path.join(RUN_DIR, "prune-attacks");
      const out = {};
      try {
        for (const f of fs.readdirSync(path.resolve(cliCwd(), dir)).filter((x) => x.endsWith(".json")).sort()) {
          try { out[f] = sha256(fs.readFileSync(path.resolve(cliCwd(), dir, f))); } catch { /* 读不到不进摘要 */ }
        }
      } catch { /* 目录不存在 */ }
      return out;
    })(),
    probes: cardProbes(),
    cards,
    skillVersion: SKILL_VERSION,
  }));
}

/** 攻击者落盘发现对账（M4 前置，规则收严的配套）：run/prune-attacks/*.json 里带 id 的条目是攻击者
 *  原始回报——findings 的同 id 条目 severity 必须一致（宿主汇总不得改写分级），攻击者报出的发现不得
 *  从 findings 里消失（删发现 = 绕过处置出口）。findings 里多出的条目（定向复审/升格来源）不拦 */
function pruneAttackEntryProblems(findings) {
  const dir = path.resolve(cliCwd(), path.join(RUN_DIR, "prune-attacks"));
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return []; // 攻击者落盘目录不存在：无对账基准（历史运行），不追溯
  }
  const byId = new Map(findings.map((f) => [f.id, f]));
  const problems = [];
  for (const f of files) {
    let arr;
    try {
      arr = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch (e) {
      problems.push(`prune-attacks/${f} 解析失败（${e.message}）——攻击者落盘文件是发现对账基准，修正 JSON 后重跑`);
      continue;
    }
    if (!Array.isArray(arr)) continue;
    for (const e of arr) {
      if (!e || typeof e.id !== "string" || !e.id.trim()) continue;
      const f2 = byId.get(e.id);
      if (!f2) {
        problems.push(`发现 ${e.id}（prune-attacks/${f}）没有进 prune-findings.json——攻击者报出的发现不得删除（删发现 = 绕过处置出口）；补进 findings 并给 fixed/refuted/registered 处置`);
        continue;
      }
      if (Number.isInteger(e.severity) && f2.severity !== e.severity) {
        problems.push(`发现 ${e.id} 的 severity 与攻击者落盘不一致（prune-attacks/${f} 记 ${e.severity}，findings 记 ${f2.severity}）——severity 是攻击者判读，宿主汇总不得改写；有异议改 refuted 附证据或登记裁决说明`);
      }
    }
  }
  return problems;
}

async function gatePrune() {
  enterGate();
  gateStarted("prune");
  // 并发度配置在入口校验：非法就退出码 1，先于任何复跑（基线预检的并发度取自同一配置）
  const concurrencySetting = requireCaseConcurrency();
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
      problems.push(`${f.id}: 严重度一级（数据破坏/静默放行/安全）必须修——没有登记出口（status 改 fixed，或改 refuted 附证据）；登记出口只开放给三、四级发现`);
    }
    if (f.severity === 2 && f.status === "registered") {
      problems.push(`${f.id}: 严重度二级（主路径功能错）默认修——没有登记出口（status 改 fixed，或改 refuted 附证据）；登记出口只开放给三、四级发现`);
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
      // 登记出口只给可裁决项：登记 = 裁决请求——选定读法、代价、反例三要素写全，
      // 标记给用户/评分方裁决，不自动放行；保护承诺（工具自己的破坏性操作不碰受保护对象 / 保证不了就拒绝）没有登记出口，必须落到验收 case
      for (const [k, what] of [["reading", "选定读法"], ["cost", "代价"], ["counterexample", "反例"]]) {
        if (!String(f[k] ?? "").trim()) problems.push(`${f.id}: registered 是裁决请求——缺「${what}」（${k}）——登记 = 裁决请求：写明选定读法 reading、代价 cost、反例 counterexample 三项，交用户/评分方裁决，不自动放行`);
      }
    }
  }
  // 攻击者落盘对账（M4）：二级登记拦截收严后，改标/删发现的出口由这一步堵上
  problems.push(...pruneAttackEntryProblems(findings));
  // 机器变异复跑：fixed 且带合法 mutation 声明的发现验证。两段式——基线预检并发、变异复跑全局串行
  const mutationFindings = [];
  for (const f of findings) {
    if (f.status !== "fixed" || !f.reproCmd || !f.mutation || typeof f.mutation !== "object" || !f.mutation.file || !f.mutation.pattern) continue;
    // 静态核对：目标文件存在；pattern 有命中。有问题 = 红，不进两段流程
    const relFile = String(f.mutation.file);
    const target = path.resolve(cliCwd(), relFile);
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
  // 探针覆盖核对先于变异：它是纯清单比对（零进程），排在本阶段唯一的重命令（变异复跑）之前——
  // 曾在 98 次变异复跑之后才报 JSON 错，整个变异阶段白跑。
  problems.push(...pruneCoverageProblems(findings));
  const mutations = [];
  let mutationSummary = null;
  // Cheap-First：findings 字段校验、攻击者对账、变异目标静态核对、探针覆盖任一红，即止步不跑变异。
  // 变异是 L4（实机删行复跑），静态红时跑它没有信息增量——修完静态错重跑 prune 才是正解。
  if (problems.length > 0) {
    const counts = { fixed: 0, refuted: 0, registered: 0 };
    for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
    writeRun("prune", {
      pass: false,
      findings,
      counts,
      pruneInputHash: pruneInputHash(),
      checks: problems.map((p) => ({ name: p, pass: false })),
      stoppedAtLayer: "L1-static",
    });
    for (const p of problems) cliErr(`  ✗ ${p}`);
    cliErr(`  （静态层红 ${problems.length} 条，已短路：未执行变异复跑）`);
    writeProblems("prune", problems);
    appendTimingHistory("prune", { pass: false, stoppedAtLayer: "L1-static" });
    CALL.exitCode = 1;
    return;
  }
  const mutationAt = Date.now();
  let mutationMs = null;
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
    mutationMs = Date.now() - mutationAt;
  }
  const pass = problems.length === 0;
  const counts = { fixed: 0, refuted: 0, registered: 0 };
  for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
  writeRun("prune", {
    pass,
    findings,
    counts,
    pruneInputHash: pruneInputHash(),
    ...(mutations.length ? { mutations, mutationSummary } : {}),
    checks: problems.map((p) => ({ name: p, pass: false })),
  });
  for (const p of problems) cliErr(`  ✗ ${p}`);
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
  cliOut(pass ? `✓ prune 通过（fixed ${counts.fixed} / refuted ${counts.refuted} / registered ${counts.registered}${mutationNote}）` : "✗ prune 未通过");
  if (!pass) writeProblems("prune", problems);
  appendTimingHistory("prune", { pass, stoppedAtLayer: pass ? null : "L4-mutation", breakdown: { mutationMs }, extra: { mutationCount: mutationFindings.length } });
  if (!pass) CALL.exitCode = 1;
}

// ---------- 删除变异（prune 机器变异复跑的摘行实现） ----------

/** 删除变异应用到仓库源文件：返回 { original, hits }；无命中行返回 { original, hits: [] } */
function applyDeleteMutation(relFile, pattern) {
  const target = path.resolve(cliCwd(), relFile);
  const original = fs.readFileSync(target, "utf8");
  const lines = original.split(/\r?\n/);
  const hits = lines.map((l, i) => (l.includes(pattern) ? i : -1)).filter((i) => i >= 0);
  if (hits.length > 0) fs.writeFileSync(target, lines.filter((_, i) => !hits.includes(i)).join("\n"));
  return { original, hits, target };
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


/** 完成证明视图（纯函数，只渲染不落盘）：终态 / 全 case 重跑 / 任务根核对 / 基线 / 清洁快照——
 *  终态数据只落 run/finish.json（唯一权威完成记录，terminal 是唯一判定位）；md 不再落盘，
 *  人读视图按需渲染（status --render 输出到标准输出，status 只读语义不写任何文件）。
 *  视图消费的每份 run 记录以逐文件 sha256 登记在 finish.json 的 inputs[]（deliveryInputs），
 *  读者据此核对「视图里的发现摘要、修订次数」没有脱离记录（联接完整性）。
 *  内容只由终态数据决定，不写生成时间——同一份 finish.json 重渲染逐字节相同。
 *  3.0.0：范围节按 M3 改名「任务根与禁改清单核对」；人工验收点、验收修订、合并提交文件清单（只列不判）
 *  ——各有内容时才出现对应节。 */
function renderDeliveryMarkdown({ terminal, results, baselineCommit, branches = [], clean, leftover = [], concurrency = null, findings = null, unverifiedMutations = [], manualPoints = [], revisions = [], merges = [], goalAttackStatus = null }) {
  if (terminal !== "delivered") {
    return [
      "# 交付完成证明", ``,
      `- 终态：${terminal ?? "未知"}`, ``,
      `finish 未通过，无完整完成证明视图——逐项结果与 checks 见 run/finish.json（权威完成记录）。`, ``,
    ].join("\n");
  }
  // 内容只由终态数据决定，不写生成时间——同一份 finish.json 重渲染逐字节相同。
  // 并发度摘要只在并发度大于 1 时出现，且只含 mode 与 cap（峰值、复验条数每次运行都可能不同）
  const ccLine = concurrencyLine(concurrency);
  // 修剪发现摘要只由 findings 文件内容决定（full 流程 finish 传入；core 流程无修剪轮，不写此节）——
  // 评分与验收读运行目录里的证明就能看到不修清单
  const counts = { fixed: 0, refuted: 0, registered: 0 };
  const registered = [];
  if (Array.isArray(findings)) {
    for (const f of findings) if (counts[f.status] !== undefined) counts[f.status]++;
    registered.push(...findings.filter((f) => f.status === "registered"));
  }
  // 机器变异未验证节只由 prune 记录的编号与原因类别决定，不带时长——prune 记录不变则本节逐字节不变；
  // 没有未验证条目时没有这一节，证明与旧版逐字节相同
  const unverified = Array.isArray(unverifiedMutations) ? unverifiedMutations.filter((m) => m && m.id) : [];
  const attackLine = goalAttackStatus
    ? `- 节点目标攻击：d1=${goalAttackStatus.d1 === "record" ? "已执行" : goalAttackStatus.d1 === "degraded" ? "降级未执行（宿主完成汇报须写明）" : goalAttackStatus.d1}` +
      `；finish=${goalAttackStatus.finish === "record" ? "已执行" : goalAttackStatus.finish === "degraded" ? "降级未执行（宿主完成汇报须写明）" : goalAttackStatus.finish === "not-required(core)" ? "不要求（core 单刀）" : goalAttackStatus.finish}`
    : null;
  const doc = [
    "# 交付完成证明", ``,
    `- 终态：${terminal}`,
    ...(attackLine ? [attackLine] : []),
    `- root 基线 commit：${baselineCommit ?? "（core 流程无 root 基线，终态 HEAD 见提交记录）"}`,
    ...(ccLine ? [ccLine] : []),
    ``,
    `## 实机 case 终态重跑（${results.length} 条，${results.filter((r) => r.pass).length} 绿）`, ``,
    ...results.map((r) => `- ${r.pass ? "✓" : "✗"} ${r.id}（${r.tag}）exit=${r.exit}`), ``,
    `## 任务根与禁改清单核对`, ``,
    ...(branches.length
      ? branches.map((b) => `- ${b.branch}：${b.scopePass ? "✓ 改动在任务根内" : "✗ 越界或未核：" + (b.scopeDetail || "")}`)
      : [baselineCommit ? "- full 流程无枝记录（branch 是诊断命令，可跳过）；范围核对以首次 root 基线与 git 清洁快照替代" : "- core 流程无枝记录；范围核对以任务根与 git 清洁快照替代"]), ``,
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
                ...["baseline-timeout", "soft-cap", "budget"].flatMap((reason) => {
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
      ? ["- 任务仓工作区清洁，无未提交文件（四文档与运行产物存放在运行目录，不入任务仓；本文件由终裁生成）"]
      : ["- 未提交：" + leftover.join(", ")]), ``,
  ].join("\n");
  return doc;
}

/** finish.json 的 inputs[]：完成证明视图消费的每份 run 记录逐文件 sha256——与视图实参同源逐个列出：
 *  root 基线记录、枝记录、修剪发现、机器变异源记录（prune.json）、验收修订（full），设计文档的人工验收点
 *  （full/core，design.md 在场才列）。finish.json 自身不列：自引用哈希不可满足，读者以记录顶层 hash
 *  核其完整性。读取失败不静默——出声提示并跳过该条（finish 已通过后再炸 = 门禁自身缺陷信号，交宿主核对）。 */
function deliveryInputs(full, baselineCommit) {
  const dir = path.resolve(cliCwd(), RUN_DIR);
  const list = [];
  if (full && baselineCommit) list.push(path.join(dir, "root.json"));
  if (full && fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!/^branch-.*\.json$/.test(f)) continue;
      try {
        JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        list.push(path.join(dir, f));
      } catch { /* 枝记录损坏不在视图消费内（readBranchRecordsTolerant 同口径跳过），不列 */ }
    }
    list.push(path.join(dir, "prune-findings.json"), path.join(dir, "prune.json"));
    if (fs.existsSync(path.join(dir, "acceptance-revisions.json"))) list.push(path.join(dir, "acceptance-revisions.json"));
  }
  if (readDoc(DOCS.design) !== null) list.push(docPath("design.md"));
  const entries = [];
  const runRoot = path.dirname(dir);
  for (const abs of list) {
    try {
      entries.push({ file: path.relative(runRoot, abs), sha256: sha256(fs.readFileSync(abs)) });
    } catch (e) {
      cliErr(`  ！完成证明输入记录读取失败，未列入 finish.json inputs[]：${abs}（${e.code ?? e.message}）`);
    }
  }
  return entries;
}

// ---------- 深评降级登记 ----------

/** 降级登记文件：<运行目录>/run/deep-review-degraded.json（applyRunContext 落位） */
let DEGRADED_FILE = null;
const DEGRADED_FIELDS = ["point", "status", "reason", "time"];
const DEGRADED_FORMAT_HINT = '按新格式重写：{"dispatchPoints": [{"point": "派发点标识", "status": "这一点的派发结果", "reason": "降级的原因", "time": "登记时间"}]}——每个派发点一条，试过失败的与没试就由宿主自任的都要登记';

/** 节点目标攻击产物（applyRunContext 落位）：D1 后（core/full）与 finish 前（仅 full，core 单刀）各一次
 *  独立目标攻击，报告落 run/goal-attack-<node>.md；环境没有会话读取工具或派发重派仍失败时按
 *  run/goal-attack-degraded.json 登记（协议 reference/goal-attack.md）。降级 = 已声明的未执行：
 *  状态进 finish.json 与完成证明，不与「已执行」同形 */
let GOAL_ATTACK_D1 = null;
let GOAL_ATTACK_FINISH = null;
let GOAL_ATTACK_DEGRADED = null;

/** 解析 goal-attack-degraded.json：合法 = { nodes:Set }；文件缺失 = 空 Set；结构错 = { problem } */
function goalAttackDegradedNodes() {
  const abs = path.resolve(cliCwd(), GOAL_ATTACK_DEGRADED);
  let body;
  try {
    body = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return { nodes: new Set() };
    return { problem: `${GOAL_ATTACK_DEGRADED} 解析失败（${e.message}）——修正 JSON 语法后重跑` };
  }
  if (!Array.isArray(body)) return { problem: `${GOAL_ATTACK_DEGRADED} 顶层必须是数组（每条 {"node":"d1"|"finish","reason":"…"}）` };
  const nodes = new Set();
  for (const e of body) {
    if (!e || typeof e !== "object" || !["d1", "finish"].includes(e.node) || typeof e.reason !== "string" || !e.reason.trim()) {
      return { problem: `${GOAL_ATTACK_DEGRADED} 每条登记须 {"node":"d1"|"finish","reason":非空字符串}` };
    }
    nodes.add(e.node);
  }
  return { nodes };
}

/** 节点攻击执行状态（M1）：degraded（登记未执行）/ record（报告在场）/ missing（两者皆无）。
 *  finish 写进 finish.json（权威完成记录）——降级与通过不再同形 */
function goalAttackNodeState(node) {
  const deg = goalAttackDegradedNodes();
  if (!deg.problem && deg.nodes.has(node)) return "degraded";
  const record = node === "d1" ? GOAL_ATTACK_D1 : GOAL_ATTACK_FINISH;
  try {
    const st = fs.statSync(path.resolve(cliCwd(), record));
    if (st.isFile() && st.size > 0) return "record";
  } catch { /* 不在场 */ }
  return "missing";
}

/** 报告结构核对（M2）：五节关键词 + 一行机器可读判定。占位文件、只写一句「全部覆盖」的报告都过不了 */
function goalAttackRecordContentProblems(text) {
  const problems = [];
  for (const kw of ["用户消息", "独立复述", "覆盖判定", "提出的问题", "局限"]) {
    if (!text.includes(kw)) problems.push(`报告缺「${kw}」小节——按固定任务书的五节输出结构写全`);
  }
  if (!/^\s*(?:[-*]\s*)?(?:\*\*)?判定(?:\*\*)?[:：][^\n]*(符合|部分覆盖|不符合)/m.test(text)) {
    problems.push('报告缺机器可读判定行——单独一行写「判定：符合 | 部分覆盖 | 不符合」（可带说明，如「判定：不符合——U1 未覆盖」）');
  }
  return problems;
}

/** 会话消息覆盖对账（S1）：运行配置登记 session（{"id","cmd"}，cmd 含 {id} 占位）后启用——
 *  运行 cmd 取用户消息清单（agent-session-reader extract --what user-messages --json 的 details.items），
 *  要求报告引用到每条消息的 taiji 消息 id（消息尾部注释里的 uuid）。
 *  读取完整性 fail-closed（对账最低修法）：单次读取取到的条数 ≠ details.count（超预算截断的形态）即红，
 *  不再对残缺清单判绿；cmd 另含 {turns} 占位（如 --turns {turns}）时门禁按单 turn 分段自动跑多次合并
 *  items（agent-session-reader 的 --turns 形态 T001-T001；越界报错是扫描到会话末尾的正常终止信号），
 *  不写占位时维持单次跑 + 截断红。抽不到任何消息 id 也不再按「非 taiji 会话」静默放行而是红——
 *  历史已实证该放行会让残缺对账判绿；确认无法对账时走降级登记。
 *  d1 记录要求全量覆盖（root 紧邻攻击时点；攻击后才到达的新用户消息应触发重跑攻击）；
 *  finish 记录跨数小时，容忍运行中新增的消息（被引用的最靠后一条之前的消息须全部覆盖）。 */
function goalAttackSessionProblems(recordLabel, text, requireAll) {
  const session = treePlantConfig().session;
  if (!session) return [];
  if (typeof session !== "object" || Array.isArray(session) || typeof session.id !== "string" || !session.id.trim()
    || typeof session.cmd !== "string" || !session.cmd.includes("{id}")) {
    return [`运行配置 session 须是 {"id":"<会话标识>","cmd":"<含 {id} 占位的读取命令>"}（如 agent-session-reader extract {id} --what user-messages --json --pi=<数据目录>；可另含 {turns} 占位供门禁分段读取，如 --turns {turns}）——当前值不合法，会话消息覆盖对账无法执行`];
  }
  const runOnce = (turnRange) => {
    const cmd = session.cmd.replace("{id}", session.id).replace("{turns}", turnRange ?? "");
    const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) {
      const stderr = String(r.stderr ?? "");
      const stdoutText = String(r.stdout ?? "");
      // agent-session-reader 的越界错误打在 stdout JSON（code: TURN_OUT_OF_RANGE + 「越界」文案），stderr 只有 parse warning——两通道都认
      const outOfBounds = stderr.includes("越界") || stdoutText.includes("TURN_OUT_OF_RANGE") || stdoutText.includes("越界");
      if (outOfBounds) return { problem: `${recordLabel} turn 越界（扫描终止信号）`, outOfBounds: true };
      const head = stderr.trim().split("\n")[0] ?? "";
      return { problem: `${recordLabel} 会话读取失败（exit ${r.status}${head ? "：" + head.slice(0, 160) : ""}）——先用会话读取工具的 find 定位会话标识，或修正运行配置 session.cmd；确认无法读取时该节点走 ${GOAL_ATTACK_DEGRADED} 降级登记`, outOfBounds: false };
    }
    let body;
    try {
      body = JSON.parse(r.stdout ?? "");
    } catch (e) {
      return { problem: `${recordLabel} 会话读取输出不是 JSON（${e.message.slice(0, 80)}）——session.cmd 的输出须为 --json 形态` };
    }
    const items = body?.details?.items;
    if (!Array.isArray(items)) return { problem: `${recordLabel} 会话读取输出缺 details.items——session.cmd 须用 extract --what user-messages --json 形态` };
    return { items, count: body.details.count };
  };
  const segmentIncomplete = (label, got) => `${recordLabel} 会话读取不完整（${label ? `turn ${label} ` : ""}取到 ${got.items.length} 条 / 共 ${got.count} 条）——读取超预算截断，据残缺清单对账会判假绿（历史实证 1/17 仍判覆盖通过）：${session.cmd.includes("{turns}") ? "检查 session.cmd 的 {turns} 占位形态（单段不止一条消息且超预算时改更小的段）" : "把 cmd 改成含 {turns} 占位的形态（如 … --turns {turns}）让门禁自动分段，或换能覆盖全部消息的读取形态"}；确认无法完整读取时该节点走 ${GOAL_ATTACK_DEGRADED} 降级登记`;
  let collected = [];
  if (!session.cmd.includes("{turns}")) {
    const got = runOnce(null);
    if (got.problem) return [got.problem];
    if (got.count !== got.items.length) return [segmentIncomplete(null, got)];
    collected = got.items;
  } else {
    // 分段读取：按单 turn 逐段取（T000 起），每段 items 与 count 对账；到会话末尾该工具以「越界」报错——
    // 这是扫描的正常终止信号，不是读取失败。扫描上限只防占位语义不符时死循环（上限内未自然终止 = 红出声）
    const SEGMENT_TURN_LIMIT = 5000;
    let sawEnd = false;
    const pad = (n) => String(n).padStart(3, "0");
    for (let turn = 0; turn <= SEGMENT_TURN_LIMIT; turn++) {
      const label = `T${pad(turn)}-T${pad(turn)}`;
      const got = runOnce(label);
      if (got.problem) {
        if (got.outOfBounds) { sawEnd = true; break; }
        return [got.problem];
      }
      if (got.count !== got.items.length) return [segmentIncomplete(label, got)];
      collected.push(...got.items);
    }
    if (!sawEnd) {
      return [`${recordLabel} 会话分段扫描未自然终止（超过 ${SEGMENT_TURN_LIMIT} 段仍未到会话末尾）——session.cmd 的 {turns} 占位形态可能不是 agent-session-reader 的 --turns（T001-T001）语义，门禁无法判定何时取全；修正占位形态或换读取形态`];
    }
  }
  const uuids = collected.map((it) => {
    const m = /taiji:msg:([0-9a-fA-F][0-9a-fA-F-]{9,})/.exec(String(it?.text ?? ""));
    return m ? m[1].replace(/-+$/, "") : null; // 注释结尾 --> 的尾随 -- 被字符类贪婪吞入，剥掉（uuid 本身不以 - 结尾）
  }).filter(Boolean);
  if (uuids.length === 0) {
    return [`${recordLabel} 会话用户消息（${collected.length} 条）里抽不到任何 taiji:msg 消息 id——不再按「非 taiji 会话」静默放行（历史已实证该放行会让残缺对账判绿）：确认会话确实无法提供消息 id 时该节点走 ${GOAL_ATTACK_DEGRADED} 降级登记，或修正 session.cmd 为能取到带消息 id 清单的读取形态后重攻`];
  }
  const referenced = uuids.map((u) => text.includes(u));
  const furthest = referenced.lastIndexOf(true);
  if (furthest < 0) {
    return [`${recordLabel} 未引用任何用户消息 id——第 1 节须逐字引用节点前的每条用户消息并附消息 id（消息尾部注释里的 taiji:msg 全值）`];
  }
  const required = requireAll ? uuids : uuids.slice(0, furthest + 1);
  const missing = required.filter((u) => !text.includes(u));
  if (missing.length) {
    const tail = requireAll ? "（含攻击派发后新到达的消息——有新消息应重跑 D1 攻击）" : "（被引用的最靠后消息之前不得挑漏）";
    return [`${recordLabel} 用户消息覆盖不全：缺 ${missing.length} 条（如 …${missing.slice(0, 2).map((u) => u.slice(0, 8)).join("、")}…）${tail}——第 1 节须逐条引用`];
  }
  return [];
}

/** 节点目标攻击记录核对：降级登记 = 已声明的未执行（状态照实进 finish.json/完成证明，不红）；
 *  报告在场 = 核结构（M2）与会话覆盖（S1）；两者皆无 = 红 */
function goalAttackNodeProblem(node) {
  const deg = goalAttackDegradedNodes();
  if (deg.problem) return deg.problem;
  if (deg.nodes.has(node)) return null;
  const record = node === "d1" ? GOAL_ATTACK_D1 : GOAL_ATTACK_FINISH;
  const abs = path.resolve(cliCwd(), record);
  let text = null;
  try {
    const st = fs.statSync(abs);
    if (st.isFile() && st.size > 0) text = fs.readFileSync(abs, "utf8");
  } catch { /* 不在场 */ }
  if (text === null) {
    return `节点目标攻击记录不在场：${abs}——D1 后（core/full）与 finish 前（full）各派一次独立目标攻击（深评角色，协议见技能 reference/goal-attack.md）；环境没有会话读取工具或派发重派仍失败时在 ${GOAL_ATTACK_DEGRADED} 登记 {"node":"${node}","reason":"<原因>"}（降级状态会写进 finish.json，不与「已执行」同形）`;
  }
  const problems = [...goalAttackRecordContentProblems(text).map((p) => `${record} ${p}`)];
  const label = node === "d1" ? "D1 节点攻击记录" : "finish 节点攻击记录";
  // d1 报告第三节另核「删减复核」子表（逐 F/E 编号一行）；finish 节点的攻击对象是完成证明与交付文档，不核子表
  if (node === "d1") problems.push(...goalAttackReductionProblems(text).map((p) => `${record} ${p}`));
  problems.push(...goalAttackSessionProblems(label, text, node === "d1").map((p) => `${record} ${p}`));
  return problems.length ? problems.join("；") : null;
}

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
    return `subagentRoles.deepReview 未配置——深评环节（设计/核实/攻击/复审）强制派子代理，档位写环境派发工具可用列表里的标识；「未配置 = 宿主自任」已废除`;
  }
  if (roles.points !== undefined && (!roles.points || typeof roles.points !== "object" || Array.isArray(roles.points) || Object.values(roles.points).some((v) => typeof v !== "string" || !v.trim()))) {
    return `subagentRoles.points 须是对象且值为非空字符串（派发点标识 → 档位，如 {"D3": "<档位>"}）`;
  }
  if (roles.executor !== undefined && (typeof roles.executor !== "string" || !roles.executor.trim())) {
    return `subagentRoles.executor 须是非空字符串（执行角色的档位标识）`;
  }
  return null;
}

/** 配置了 subagentRoles.deepReview 时，核对运行目录 run/deep-review-degraded.json 的结构。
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
  const file = path.resolve(cliCwd(), DEGRADED_FILE);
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

/** gate 内的红项提示：与 fail 同形（问题一行、修复提示一行），但不中断——同轮把全部问题报全，调用方不用为每个问题各跑一轮 */
function reportRed(problems) {
  for (const p of problems) {
    cliErr(`  ✗ ${p.message}`);
    cliErr(`    修复：${p.hint}`);
  }
}

/** 门禁失败清单：全部失败项写运行目录的 <门禁>.problems.json，并在结论行之后把完整清单逐项打到标准错误
 *  （不限行数——实证：宿主 tail -8 漏看失败项后盲目重跑 20 分钟；完整清单收尾集中输出，tail 就能看到）。
 *  items 是字符串（已含名字与明细）或 { name, detail }（root/trunk/branch 的 checks 项） */
function writeProblems(phase, items) {
  const problems = items.map((it) => (typeof it === "string" ? it : `${it.name}${it.detail ? " — " + it.detail : ""}`));
  if (!problems.length) return;
  fs.mkdirSync(path.resolve(cliCwd(), RUN_DIR), { recursive: true });
  fs.writeFileSync(
    path.resolve(cliCwd(), RUN_DIR, `${phase}.problems.json`),
    JSON.stringify({ phase, generatedAt: new Date().toISOString(), problems }, null, 2),
  );
  cliErr(`— ${phase} 全部失败项（${problems.length} 条，另存 ${path.join(RUN_DIR, `${phase}.problems.json`)}）：`);
  for (const p of problems) cliErr(`  ✗ ${p}`);
}

// ---------- 交付树自包含检查（D8e 语义延续：文档引用的路径必须在任务仓 HEAD 已提交） ----------

/** 文档里的路径引用并集：文件:行号形态的路径部分 + 裸路径形态（已知扩展名或 .run/ 前缀）。
 *  不复用 extractRefs——它在有 文件:行号 命中时跳过裸路径扫描，会漏掉同文档里的 .run/ 引用。 */
function docPathRefs(content) {
  const refs = new Set();
  const re = /([^\s|:：]+(?:[\/\\][^\s|:：]+|\.(?:ts|js|mjs|cjs|json|md|py|sh|html|css))):(\d+)/g;
  let m;
  while ((m = re.exec(content)) !== null) refs.add(m[1]);
  // 裸路径（无行号）收紧：仍须以已知扩展名结尾（文件清单、目录前缀这类行文片段不是引用），
  // 且须带路径分隔符或文件真实在盘（裸文件名按文档目录解析也认）——行文里的「.js」「bash.js」
  // 这类片段不是引用（实证：sv20 C 场 18 条误报让终裁多跑 20 分钟）；带行号的 文件:line 形态
  // 引用意图明确，不收紧
  const existsOnDisk = (p) => [p, `${DOCS_DIR}/${p}`].some((c) => {
    try {
      return fs.statSync(path.resolve(cliCwd(), c)).isFile();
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

/** 文档引用的路径必须在任务仓 HEAD 已提交（git ls-files）。6.0.0 起四文档自身不入库，
 *  检查对象是文档引用的任务仓文件——保持防「文档描述的实现在 HEAD 不存在」的原始意图。
 *  依赖源码（node_modules/）可经包管理器复得，不要求入库——接口核实的证据形态就是
 *  node_modules 源码行号（templates/fact-check.md 的示例）。协议自身的文档名（四文档、
 *  notes 与完成证明）解析到运行目录 docs/，不算任务仓引用。 */
const PROTOCOL_DOC_NAMES = new Set(["design.md", "acceptance.md", "api.md", "fact-check.md", "delivery.md", "notes.md"]);
function docRepoRefProblems(label, content, tracked) {
  const seen = new Set();
  const problems = [];
  for (const p of docPathRefs(content)) {
    if (p.startsWith("/") || p.includes("://") || p.startsWith("node_modules/") || seen.has(p)) continue;
    seen.add(p);
    // 协议文档名按运行目录的 docs/ 解析：四文档互相引用（如「验收判据 = acceptance.md 的实机 case 全绿」）
    // 不是对任务仓库内文件的引用，不要求入库
    if (PROTOCOL_DOC_NAMES.has(p) && fs.existsSync(path.join(DOCS_DIR, p))) continue;
    if (!tracked.has(p)) {
      problems.push(`${label} 引用了未入库路径「${p}」——把该证据复制进任务仓已提交路径后改引用，或改写为任务仓内路径；运行目录的产物不入任务仓，引用它们无法从任务仓核实`);
    }
  }
  return problems;
}

// ---------- 终裁共用件（M3/M4/M6/S6）：清洁度按任务根、副作用沿用、人工验收点、合并清单 ----------

/** git status --porcelain 的路径清单（首列两个字符 + 空格后是路径；改名行取箭头后的新路径）。
 *  修复：不能对整体输出 trim()——porcelain 首行 X 列为空格（" M path"）时会被吞掉，
 *  导致 slice(3) 解析错位（".gitignore" 变 "gitignore" 触发漏网误报）。
 *  清洁度用普通 status 口径（未跟踪目录折叠成 dir/），与范围核对的 untracked-all 口径不合并；
 *  statusAll 无工作区条目时两种口径都为空，直接复用（省一次 git 调用）。 */
function gitStatusPaths() {
  const snapAll = readStatusAllSnapshot();
  if (snapAll.failed) fail("任务仓不是 git 仓库（git status 失败）", "tree-plant 的范围与清洁度核对基于 git（git init 并提交后重跑）");
  if (snapAll.entries.length === 0) return [];
  const snap = repoSnapshot();
  if (snap.statusNormal === null) {
    const gitStatus = git(["status", "--porcelain"]);
    if (gitStatus.status !== 0) fail("任务仓不是 git 仓库（git status 失败）", "tree-plant 的范围与清洁度核对基于 git（git init 并提交后重跑）");
    snap.statusNormal = gitStatus.stdout.length > 0
      ? gitStatus.stdout.split(/\r?\n/).filter((l) => l.length > 0).map((l) => {
          const body = l.slice(3).trim();
          const arrow = body.indexOf(" -> ");
          return (arrow >= 0 ? body.slice(arrow + 4) : body).replace(/^"|"$/g, "");
        }).filter(Boolean)
      : [];
  }
  return snap.statusNormal;
}

/** 清洁度按任务根（M4）：任务根已声明时只核任务根、自动任务根与禁改路径之下的未提交改动——
 *  别的会话/别的工具的在途文件不再让终裁不过，执行角色也不必为终裁停工；
 *  没声明任务根时退回全仓口径。ignoreChangedPaths 兼容保留。 */
function cleanlinessLeftover(statusPaths) {
  const leftover = filterIgnored(statusPaths);
  const roots = parseTaskRoots();
  if (roots.length === 0) return leftover;
  const scope = [...new Set([...roots, ...autoRoots(), ...parseForbiddenPaths()])];
  return leftover.filter((p) => scope.some((r) => (r.endsWith("/") ? p.startsWith(r) : p === r)));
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
    const parsed = JSON.parse(fs.readFileSync(path.resolve(cliCwd(), RUN_DIR, "acceptance-revisions.json"), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 合并提交带入的文件清单（M3 只列不判）：范围核对按 first-parent 链排除合并上游改动，
 *  冲突解决里改了什么由完成证明按合并提交列出供人复核。
 *  与 changedPaths 共用同一次合并历史调用（historySnapshot 按 base 缓存） */
function mergeCommitFiles(baseCommit) {
  return historySnapshot(baseCommit).merges;
}

/** full / core 判定：不依赖已删除的 chain 配置。四份 full 文档中除 acceptance 外的任一在场
 *  （acceptance 两链共用，不作判据），或 root / prune 运行记录与修剪输入文件在场，即按 full 处理；
 *  否则 core。full 的记录缺失或失效由 finish 红灯拒绝，不静默降级 core（删 root 不得降级 core）。 */
function isFullFlow() {
  if ([DOCS.design, DOCS.api, DOCS.factCheck].some((rel) => readDoc(rel) !== null)) return true;
  for (const f of ["root.json", "prune.json", "prune-findings.json", "prune-coverage.json"]) {
    if (fs.existsSync(path.resolve(cliCwd(), RUN_DIR, f))) return true;
  }
  return false;
}

/** 宽容枚举枝诊断记录：只作 finish 报告的展示输入，不要求 pass、不参与终态判定。 */
function readBranchRecordsTolerant() {
  const dir = path.resolve(cliCwd(), RUN_DIR);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return files
    .filter((x) => /^branch-.*\.json$/.test(x))
    .flatMap((x) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir, x), "utf8"))];
      } catch {
        return [];
      }
    });
}

/** core/full 共用终裁：唯一最终命令。finish 自己重新执行 testCommand、typecheckCommand 与全部
 *  acceptance case——旧 trunk/branch/leaf 记录、「副作用」标注都不带来免跑或假通过。
 *  full 另核：root 文档哈希与静态复检、pruneInputHash 新鲜度、prune 覆盖对账、按 baseCommit 的范围核对。 */
async function gateFinish() {
  enterGate();
  gateStarted("finish");
  requireCaseConcurrency();
  const full = isFullFlow();
  // 主干可行性先于一切：finish 是唯一最终命令，主干不可缺位（full 全部 trunk 行真机 / core 至少一条
  // trunk 行真机由 parseAcceptance 的 strict / one-real 分链拦下）
  const cases = parseAcceptance({ trunkForm: full ? "strict" : "one-real" });
  if (!cases.some((c) => c.tag === "trunk")) {
    fail("acceptance 表没有标记 trunk 的 case", "finish 至少要一条 trunk case（主干 = 第一条端到端路径）；补表后重跑 root（full）再 finish");
  }
  // ── Cheap-First（层间短路）：全部零进程的静态/新鲜度/范围核对（L1）先于类型检查（L2）、
  // 测试套件（L3）、全量实机 case（L4）。finish 是实机成本最高的门（单任务 30 次累计 3h+），
  // 其中过半失败是纯静态项（文档哈希、范围、清洁度、节点攻击记录、文档引用）——先跑十几分钟
  // case 再报这些错是最大的时间浪费源。任一层红即写 problems 退出，不跑后面的重命令。──
  let root = null;
  let pruneRecord = null;
  let findings = null;
  const staticChecks = [];
  if (full) {
    root = loadRun("root");
    // 文档新鲜度：四文档在 root 后被改 → 重跑 root（合法修订通道）；纯文档变化不触发 prune 重跑
    const nowHash = docsHash();
    if (nowHash !== root.docsHash) {
      fail("四文档在 root 通过后被修改", "重跑 tree-plant.mjs root 更新基线（合法修订通道）后重跑 finish；交付内容未变时无需重跑 prune");
    }
    const re = rootStaticChecks();
    for (const c of re.checks) if (!c.pass) cliErr(`  ✗ [复检] ${c.name}${c.detail ? " — " + c.detail : ""}`);
    staticChecks.push(...re.checks.map((c) => (c.pass ? c : { ...c, detail: `${c.detail ? c.detail + "；" : ""}root 静态检查复检未通过——按上方红项修复后重跑 root，再重跑 finish` })));
    pruneRecord = loadRun("prune");
    // prune 输入新鲜度：缺字段（旧版记录不迁移）或与当前口径不一致 → 红，先重跑 prune；仅提交同内容不触发
    const pruneFresh = typeof pruneRecord.pruneInputHash === "string" && pruneRecord.pruneInputHash !== ""
      && pruneRecord.pruneInputHash === pruneInputHash();
    staticChecks.push({
      name: "prune 输入新鲜（pruneInputHash）",
      pass: pruneFresh,
      detail: pruneFresh ? "" : (typeof pruneRecord.pruneInputHash !== "string" || pruneRecord.pruneInputHash === ""
        ? "prune 记录缺 pruneInputHash——旧版记录不迁移，重跑 tree-plant.mjs prune 生成新记录后再 finish"
        : "交付文件、findings、coverage 或检查清单在 prune 后有变化（摘要不一致）——先重跑 tree-plant.mjs prune 再 finish；仅提交同内容不触发"),
    });
    findings = loadFindings();
    for (const p of pruneCoverageProblems(findings)) staticChecks.push({ name: p, pass: false });
    // 范围核对用首次 root 的 baseCommit：修订重跑 root 不前移基线（旧记录无 baseCommit 时回退 commit）
    const scopeBase = typeof root.baseCommit === "string" && root.baseCommit ? root.baseCommit : root.commit;
    const scope = scopeProblems(scopeBase);
    staticChecks.push({ name: "改动 ⊆ 任务根", pass: scope.outside.length === 0, detail: scope.outside.join(", ") });
    staticChecks.push({ name: "未触碰禁改路径", pass: scope.hitForbidden.length === 0, detail: scope.hitForbidden.join(", ") });
  } else {
    // core 没有设计与 root：两张删减表写在 acceptance.md「目标与边界」节，终裁复核一遍——防 trunk 通过后删表或改决策
    staticChecks.push(...reductionChecks({ core: true }).checks);
  }
  // 清洁度前置：拦脏树进场（收尾再检一次捕获本次运行期间 case/测试留下的残留，语义不变）
  const leftoverBefore = cleanlinessLeftover(gitStatusPaths());
  staticChecks.push({ name: "工作区干净（进场）", pass: leftoverBefore.length === 0, detail: leftoverBefore.join(", ") });
  // 节点目标攻击：d1 两流程都核；finish 节点仅 full（core 单刀——攻击成本与任务规模相称，6.0.3 用户裁决）。
  // finish 是唯一最终命令，宿主完成汇报的第一段要照搬攻击者复述的用户目标与覆盖结论（reference/goal-attack.md）
  const goalAttackNodes = full ? ["d1", "finish"] : ["d1"];
  const goalAttack = goalAttackNodes.map((n) => goalAttackNodeProblem(n)).filter(Boolean);
  for (const p of goalAttack) cliErr(`  ✗ ${p}`);
  for (const p of goalAttack) staticChecks.push({ name: "节点目标攻击记录", pass: false, detail: p });
  const goalAttackStatus = {
    d1: goalAttackNodeState("d1"),
    ...(full ? { finish: goalAttackNodeState("finish") } : { finish: "not-required(core)" }),
  };
  // 文档引用路径入库检查（引用对象 = 任务仓文件）：full 核四文档与完成证明；core 核 acceptance 与 notes（notes.md 存在才核）
  const tracked = new Set((git(["ls-files"]).stdout || "").split(/\r?\n/).filter(Boolean));
  const refDocs = full
    ? [
        ["design.md", readDoc(DOCS.design)],
        ["acceptance.md", readDoc(DOCS.acceptance), true],
        ["api.md", readDoc(DOCS.api)],
        ["fact-check.md", readDoc(DOCS.factCheck)],
      ]
    : [["acceptance.md", readDoc(DOCS.acceptance), true]];
  const notesContent = readDoc(docPath("notes.md"));
  if (!full && notesContent !== null) refDocs.push(["notes.md", notesContent]);
  const docRefProblems = refDocs.filter(([, c]) => c).flatMap(([n, c, isAcceptance]) => docRepoRefProblems(n, isAcceptance ? docWithoutCommandColumn(c) : c, tracked));
  for (const p of docRefProblems) cliErr(`  ✗ ${p}`);
  for (const p of docRefProblems) staticChecks.push({ name: "文档引用路径入库", pass: false, detail: p });
  // 编号对照（full）：四文档出现流程内部编号须附「编号对照」小节；
  // acceptance 的编号列是文档自定义编号（该行就是定义），遮掉不核；删减表自己定义的 F/E 编号同理不算流程内部编号
  const idProblems = full
    ? [
        ["design.md", readDoc(DOCS.design)],
        ["acceptance.md", readDoc(DOCS.acceptance), true],
        ["api.md", readDoc(DOCS.api)],
        ["fact-check.md", readDoc(DOCS.factCheck)],
      ].filter(([, c]) => c).flatMap(([n, c, isAcceptance]) => internalIdProblemsSansReductionIds(n, isAcceptance ? docWithoutCommandColumn(c, ["编号"]) : c))
    : [];
  for (const p of idProblems) cliErr(`  ✗ ${p}`);
  for (const p of idProblems) staticChecks.push({ name: "编号对照", pass: false, detail: p });
  // 深评降级登记结构核对：静态层（零进程），红项带「修复：」提示先行打印
  const degraded = deepReviewDegradedProblems();
  reportRed(degraded);
  for (const d of degraded) staticChecks.push({ name: d.message, pass: false, detail: d.hint });

  const staticRed = staticChecks.filter((c) => !c.pass);
  let typecheckMs = null;
  let testSuiteMs = null;
  const notRun = (name) => ({ name, pass: false, detail: "未执行（已短路）" });
  const stopAt = (layer, extra) => {
    const red = [...staticRed, ...extra.filter((c) => !c.pass)];
    // 记录保留全部层的判定位：未执行的层标「未执行（已短路）」而非缺位——下游（status / 宿主汇报 /
    // 完成证明读回）按固定键读记录，短路轮缺键会让它们拿到 undefined 当成通过
    const pending = layer === "L1-static"
      ? [notRun("类型检查绿"), notRun("测试套件绿"), ...cases.map((c) => ({ id: c.id, tag: c.tag, pass: false, notRun: true, detail: "未执行（已短路）" }))]
      : layer === "L2-typecheck"
        ? [notRun("测试套件绿"), ...cases.map((c) => ({ id: c.id, tag: c.tag, pass: false, notRun: true, detail: "未执行（已短路）" }))]
        : cases.map((c) => ({ id: c.id, tag: c.tag, pass: false, notRun: true, detail: "未执行（已短路）" }));
    const caseRows = pending.filter((c) => c.id !== undefined);
    const checkRows = pending.filter((c) => c.id === undefined);
    writeRun("finish", {
      flow: full ? "full" : "core",
      results: caseRows,
      suite: extra.find((c) => c.name === "测试套件绿" && c.detail && c.detail.startsWith("node ")) ?? null,
      clean: leftoverBefore.length === 0,
      ...(leftoverBefore.length ? { leftover: leftoverBefore } : {}),
      gitHead: gitHead(),
      terminal: "blocked-needs-user",
      goalAttackStatus,
      checks: [...staticChecks, ...extra, ...checkRows],
      stoppedAtLayer: layer,
      ...(goalAttack.length ? { goalAttackProblems: goalAttack } : {}),
      ...(docRefProblems.length ? { docRefProblems } : {}),
      ...(idProblems.length ? { idProblems } : {}),
      ...(full ? { rootCommit: root.commit, rootBaseCommit: typeof root.baseCommit === "string" && root.baseCommit ? root.baseCommit : root.commit } : {}),
    });
    // 静态层红项已在各自核对处带「修复：」提示打印过（reportRed / cliErr），这里不再重复逐行打印，
    // 完整清单由随后的 writeProblems 统一输出
    const skipped = layer === "L1-static" ? "类型检查、测试套件与实机 case" : layer === "L2-typecheck" ? "测试套件与实机 case" : "实机 case";
    cliErr(`  （${layer} 层红，已短路：未执行${skipped}）`);
    writeProblems("finish", red);
    appendTimingHistory("finish", { pass: false, stoppedAtLayer: layer, breakdown: { staticMs, typecheckMs, testSuiteMs } });
    // 与全量跑完的失败路径同一套收尾提示：终态只落权威记录，md 不再落盘、无「盘上旧证明」可陈旧
    cliErr(`  终态只落 ${RUN_DIR}/finish.json（权威完成记录，terminal=blocked-needs-user）——逐项结果见该文件 checks；人读视图：tree-plant.mjs status --render`);
    CALL.exitCode = 1;
  };
  const staticMs = Date.now() - GATE_STARTED_AT.get("finish");
  if (staticRed.length) return stopAt("L1-static", []);

  // 重新执行类型检查与测试套件：不沿用任何旧结果（旧 leaf/harvest 记录已随命令删除）。
  // 类型检查先于测试套件：tsc 失败时 vitest 多半也失败，且 tsc 更快给出定位。
  const typesAt = Date.now();
  const types = runTypecheck();
  typecheckMs = Date.now() - typesAt;
  if (types.cmd) cliOut(`— 类型检查：${types.cmd}（exit ${types.exit}）`);
  if (!types.pass) return stopAt("L2-typecheck", [typecheckCheck(types)]);
  const suiteAt = Date.now();
  const suite = runTestSuite("finish");
  testSuiteMs = Date.now() - suiteAt;
  cliOut(`— 测试套件：${suite.cmd}（exit ${suite.exit}）`);
  if (!suite.pass) return stopAt("L3-test-suite", [typecheckCheck(types), { name: "测试套件绿", pass: false, detail: `${suite.cmd}（exit ${suite.exit}）${suite.tail ? " — " + suite.tail : ""}` }]);
  // 全部 acceptance case 重跑：旧通过记录、旧「副作用」标注都不免跑。
  // results 统一为表行序（并发路径本就按下标写回；串行路径按 planOrder 执行，这里重排回表行序）
  const casesAt = Date.now();
  const { results: runResults, ok, concurrency, runnerProblems } = await runCases(cases, "finish");
  const casesMs = Date.now() - casesAt;
  const runById = new Map(runResults.map((r) => [r.id, r]));
  const results = cases.map((c) => runById.get(c.id)).filter(Boolean);

  const extraChecks = [...staticChecks, typecheckCheck(types), { name: "测试套件绿", pass: suite.pass, detail: suite.cmd }];
  extraChecks.push(...(runnerProblems ?? []));
  // 清洁度后置：捕获本次运行期间 case/测试留下的残留（进场已检一次，这里语义不变）
  const leftover = cleanlinessLeftover(gitStatusPaths());
  const clean = leftover.length === 0;
  if (!clean) cliErr("  未提交/未忽略的文件：" + leftover.join(", "));
  extraChecks.push({ name: "工作区干净（收尾）", pass: clean, detail: leftover.join(", ") });
  const pass = ok && extraChecks.every((c) => c.pass);
  const baselineCommit = root ? (typeof root.baseCommit === "string" && root.baseCommit ? root.baseCommit : root.commit) : null;
  // 完成证明输入联接摘要：视图消费的每份 run 记录逐文件 sha256（finish.json 自身由顶层 hash 保证完整性）
  const inputs = deliveryInputs(full, baselineCommit);
  writeRun("finish", {
    flow: full ? "full" : "core",
    results,
    suite,
    types: types.skipped ? null : types,
    clean,
    ...(clean ? {} : { leftover }),
    gitHead: gitHead(),
    terminal: pass ? "delivered" : "blocked-needs-user",
    goalAttackStatus,
    checks: extraChecks,
    stoppedAtLayer: null,
    inputs,
    ...(goalAttack.length ? { goalAttackProblems: goalAttack } : {}),
    ...(concurrency ? { concurrency } : {}),
    ...(docRefProblems.length ? { docRefProblems } : {}),
    ...(idProblems.length ? { idProblems } : {}),
    ...(full ? { rootCommit: root.commit, rootBaseCommit: baselineCommit, pruneInputHash: pruneRecord.pruneInputHash } : {}),
  });
  // 完成证明 md 不再落盘（决策一）：终态数据已全部在上一条 finish.json 里，人读视图按需 status --render。
  // 原 delivery 摘要读回检查随生成器一起退场：视图在渲染时从记录现算，不存在「生成器漏写」这一缺陷类
  if (!ok) cliErr("  ✗ 终态 case 重跑存在红项");
  if (!suite.pass) cliErr(`  ✗ 测试套件未通过（exit ${suite.exit}）：${suite.cmd}`);
  if (!types.skipped && !types.pass) cliErr(`  ✗ 类型检查未通过（exit ${types.exit}）：${types.cmd}`);
  if (!clean) cliErr("  ✗ git 工作区不干净——按「完成即提交」处理后再终裁：只提交本任务改动；他人在途文件不属本任务，登记进运行配置 ignoreChangedPaths 后重跑");
  if (idProblems.length) cliErr("  ✗ 交付文档出现流程内部编号且无对照表——附「### 编号对照」小节或删除编号（明细见上方红项）");
  if (!pass) cliErr(`  终态只落 ${RUN_DIR}/finish.json（权威完成记录，terminal=blocked-needs-user）——逐项结果见该文件 checks；人读视图：tree-plant.mjs status --render`);
  const note = recheckNote(concurrency);
  const degradedAttackNodes = Object.entries(goalAttackStatus).filter(([, v]) => v === "degraded").map(([k]) => k);
  const attackNote = degradedAttackNodes.length ? `（节点目标攻击降级：${degradedAttackNodes.join("、")} 未执行——见完成证明与宿主完成汇报）` : "";
  cliOut(pass ? `✓ finish 通过${note} — 终态 delivered${attackNote}（完成证明：${RUN_DIR}/finish.json；人读视图 status --render）` : `✗ finish 未通过${note} — 终态 blocked-needs-user`);
  if (!pass) {
    writeProblems("finish", [
      ...results.filter((r) => !r.pass).map((r) => `case ${r.id}（${r.tag}）终态重跑未通过${notRunNote(r)}`),
      ...extraChecks.filter((c) => !c.pass).map((c) => `${c.name}${c.detail ? " — " + c.detail : ""}`),
    ]);
  }
  appendTimingHistory("finish", { pass, stoppedAtLayer: pass ? null : "L4-cases", breakdown: { staticMs, typecheckMs, testSuiteMs, casesMs }, extra: { flow: full ? "full" : "core", caseCount: cases.length } });
  if (!pass) CALL.exitCode = 1;
}

// ---------- status / explain（只读命令，M7/S7） ----------

const GATE_ORDER = ["root", "trunk", "prune", "finish"];

/** explain 的静态契约表：每道命令的检查项、输入、产物、常见失败——宿主不必读源码就知道命令查什么 */
/** explain 的静态契约表按本次调用的运行身份重算（DOCS/RUN_DIR/CONFIG_FILE 是调用级值） */
function buildGateExplain() {
  return {
  root: {
    检查项: "四文档在场；设计文档章节（背景与目标/验收/树形拆分/非功能）；任务根与禁改路径清单；方案对比表（保护范围来源逐行非占位、引用可解析）；目标清单（来源原句/case 落点/验收锚逐行非占位、外观锚的 case 引用基准产物）；功能与用例删减表与实体删减表（小节与全部列在场、逐行编号与取值合法、决策四值、合并目标存在且可承接、每个目标被保留或简化行承接、保留实体追得到目标或保留功能；枝表与用户可见结果清单的「功能」列只引用保留行）；用户可见结果清单；显式不做表重审触发；开关与状态转移表（七列，保护列取值 是/否，保护=是须引用 case）；事实核查（分类值、事实证据可解析、虚构处置非占位、推断登记风险）；环境盘点四行；存储格式演进处置；acceptance 表可解析且 ≥1 case；subagentRoles.deepReview 已配置；D1 节点攻击记录在场（run/goal-attack-d1.md，或 goal-attack-degraded.json 登记该节点；报告须含「删减复核」子表并覆盖全部 F/E 编号）；caseConcurrency / caseTimeoutMs / testTimeoutMs 取值合法",
    输入: `${DOCS.design}、${DOCS.acceptance}、${DOCS.api}、${DOCS.factCheck}、${CONFIG_FILE}`,
    产物: `${RUN_DIR}/root.json（内嵌 docsHash、commit 与 baseCommit——baseCommit 钉住首次 root 的 HEAD，修订重跑不前移）——此后修改四文档必须重跑 root 更新基线`,
    常见失败: "证据列写了不存在的文件:行号；验收锚列缺失或整行占位；环境盘点缺行；subagentRoles.deepReview 未配置（3.0.0 起强制）",
  },
  trunk: {
    检查项: "trunk case 全绿（真机形态）；TDD 测试套件绿；类型检查绿；改动 ⊆ 任务根；未触碰禁改路径；core 流程（无 root 基线时）另核 D1 节点攻击记录（含「删减复核」子表）与 acceptance.md「目标与边界」节内的功能与用例删减表、实体删减表（同一套删减表核对）——诊断命令，其旧 pass 记录不参与 finish 终态",
    输入: `${DOCS.acceptance}（trunk 关联行）、${DOCS.design}（任务根，root 记录在场时用其 baseCommit 当范围基线）、testCommand/typecheckCommand`,
    产物: `${RUN_DIR}/trunk.json`,
    常见失败: "改动落在任务根之外（含忘了把测试目录写进任务根）；类型检查入口与项目提交前钩子口径不一",
  },
  branch: {
    检查项: "枝 case 绿；改动相关单测绿（relatedTestCommand，vitest related 机器判定——范围 = 本枝改动相对 trunk 基 commit 的关联测试；显式 \"none\" 登记豁免，未配置即红）；改动 ⊆ 任务根；未触碰禁改路径（全部枝共用 root 基线——最近通过枝起点已退役）",
    输入: `${RUN_DIR}/trunk.json、${DOCS.acceptance}（该枝关联行）、${CONFIG_FILE}（relatedTestCommand）、--name 枝名`,
    产物: `${RUN_DIR}/branch-<枝名>.json（含 related 执行记录）`,
    常见失败: "枝名在 acceptance 表没有关联 case；改动越出任务根；relatedTestCommand 未配置（E 义务）；相关测试红（与单测同责修红，禁 skip）",
  },
  prune: {
    检查项: "prune-findings.json 逐条校验（id/category/finding/status、severity 1–4、reproCost、fixed 附 wave/resourceKey/机器变异记录、registered 三要素且严重度一、二级无登记出口）；攻击者落盘对账（prune-attacks/*.json 带 id 条目：severity 不得被汇总改写、报出的发现不得从 findings 消失）；机器变异两段复跑（基线预检并发、变异复跑全局串行，非零退出 = 杀死）；逐探针覆盖对账（不缺不多不重、registered 有显式不做记号、每条发现被探针认领）；记录 pruneInputHash（任务根内交付文件、findings、coverage、攻击者落盘、清单探针与技能版本的摘要）",
    输入: `${RUN_DIR}/prune-findings.json、${RUN_DIR}/prune-coverage.json、cards/ 九份清单`,
    产物: `${RUN_DIR}/prune.json（含 pruneInputHash）、timing-prune.json`,
    常见失败: "变异体存活（reproCmd 抓不到回归，换 mutate 目标）；基线预检超 60 秒记未验证；severity 一、二级走了登记出口",
  },
  finish: {
    检查项: "core/full 共用终裁：重新执行 testCommand 与 typecheckCommand；全部 acceptance case 重跑（旧记录与「副作用」标注不带来免跑或假通过）；trunk 可行性（至少一条 trunk case；full 全部 trunk 行真机、core 至少一条真机）；清洁度按任务根；文档引用路径入库；深评降级登记结构；节点攻击记录（d1 两流程都核，finish 节点仅 full——记录须含五节结构与「判定：」行，d1 记录另核「删减复核」子表的编号覆盖，登记 session 时另核会话消息覆盖：读取截断或抽不到消息 id 即红，cmd 可含 {turns} 占位分段取全）；core 另核 acceptance.md「目标与边界」节内的两张删减表（防 trunk 后删表或改决策）；full 另核四文档哈希与 root 静态复检、pruneInputHash 新鲜度、prune 覆盖对账、按首次 root baseCommit 的范围核对、编号对照",
    输入: `${DOCS.acceptance}、notes.md（core 在场才核）；full：${RUN_DIR}/root.json、${RUN_DIR}/prune.json、${RUN_DIR}/prune-findings.json、${RUN_DIR}/prune-coverage.json、goal-attack-d1.md、goal-attack-finish.md`,
    产物: `${RUN_DIR}/finish.json（唯一权威完成记录：terminal 唯一判定位，inputs[] 登记视图消费的每份 run 记录逐文件 sha256；人读视图 tree-plant.mjs status --render，不落盘 md）`,
    常见失败: "没有 trunk case 或 trunk 行全部登记轻量；测试/类型失败；四文档改后没重跑 root；交付内容在 prune 后变化（pruneInputHash 不一致）；引用了任务仓未提交的路径；工作区不干净",
  },
  };
}
/** status：每道 gate 的记录相对当前 HEAD 与文档哈希是否仍有效、失效原因、下一步命令（只读，不写任何文件）。
 *  --render：从 run/finish.json 渲染完成证明视图到标准输出（md 不再落盘后的人读通道，同样只读）。 */
function cmdStatus() {
  if (CLI_ARGV.includes("--render")) return cmdStatusRender();
  cliOut(`运行：${RUN_NAME}；分支：${RUN_BRANCH}；配置：${CONFIG_FILE}；记录目录：${RUN_DIR}/；文档目录：${DOCS_DIR}/；技能版本：${SKILL_VERSION}`);
  const dir = path.resolve(cliCwd(), RUN_DIR);
  if (fs.existsSync(path.resolve(cliCwd(), RUN_DIR, "ABORTED"))) {
    cliOut(`⚠ ${RUN_DIR}/ABORTED 标记在场——门禁会拒跑；确认后删除该标记再继续`);
  }
  if (!fs.existsSync(dir)) {
    cliOut("（还没有任何门禁记录——第一步：tree-plant.mjs root）");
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
      cliOut(`✗ ${phase}：记录损坏（${file}）——重跑 tree-plant.mjs ${phase.replace(/^branch-/, "branch --name ")}`);
      continue;
    }
    const reasons = [];
    if (body.pass === false || body.terminal === "blocked-needs-user") reasons.push("记录为未通过");
    if (typeof body.commit === "string" && head && body.commit !== head) {
      reasons.push(`HEAD 已前进（记录 ${body.commit.slice(0, 8)}，当前 ${head.slice(0, 8)}）`);
    }
    if (phase === "root" && typeof body.docsHash === "string" && body.docsHash !== nowHash) {
      reasons.push("四文档已修改（哈希与基线不符）");
    }
    // prune 的新鲜度与 finish 同口径：重算 pruneInputHash，缺字段或与当前口径不一致即失效——
    // prune.json 没有 commit 锚，只核 pass 会把输入已漂移的记录错报成「仍有效」；
    // 仅提交同内容时摘要不变，仍有效
    if (phase === "prune") {
      if (typeof body.pruneInputHash !== "string" || body.pruneInputHash === "") {
        reasons.push("prune 记录缺 pruneInputHash（旧版记录不迁移）");
      } else if (body.pruneInputHash !== pruneInputHash()) {
        reasons.push("prune 输入已变化（交付文件、findings、coverage 或检查清单与记录摘要不一致）");
      }
    }
    const rerun = phase === "branch" ? "branch --name <枝名>" : phase;
    if (reasons.length) {
      cliOut(`✗ ${phase}：已失效——${reasons.join("；")}。下一步：tree-plant.mjs ${rerun}`);
    } else {
      const anchors = [
        typeof body.commit === "string" ? `HEAD ${body.commit.slice(0, 8)} 未变` : "（无 HEAD 锚点）",
        phase === "prune" && typeof body.pruneInputHash === "string" && body.pruneInputHash === pruneInputHash() ? "prune 输入摘要未变" : null,
        phase === "root" ? "四文档哈希未变" : null,
      ].filter(Boolean);
      cliOut(`✓ ${phase}：仍有效（${anchors.join("；")}）`);
    }
  }
}

/** 宽容读一个 JSON 文件（渲染视图专用）：缺失、损坏返回 null，不退出——status 是只读汇报命令。 */
function tolerantJsonRead(abs) {
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch {
    return null;
  }
}

/** status --render：从 run/finish.json 渲染完成证明视图到标准输出，不写任何文件（status 只读语义）。
 *  联接输入与旧 writeDeliveryDoc 实参同源：finish.json 供终态与 case 结果，root/枝/修剪/修订/设计文档
 *  记录按 finish 时的口径重读（宽容读，缺了少一节不炸）；full 的基线优先用记录里的 rootBaseCommit
 *  （finish 时点冻结），记录无该字段（旧版）才回读 root.json。 */
function cmdStatusRender() {
  const file = path.resolve(cliCwd(), RUN_DIR, "finish.json");
  if (!fs.existsSync(file)) {
    cliErr(`✗ ${RUN_DIR}/finish.json 不存在——还没有终态记录（finish 是唯一最终命令）；--render 只渲染已落盘的终态数据`);
    CALL.exitCode = 1;
    return;
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    cliErr(`✗ ${RUN_DIR}/finish.json 解析失败（${String(e.message).slice(0, 80)}）——终态记录损坏，重跑 finish 生成新记录`);
    CALL.exitCode = 1;
    return;
  }
  const full = record.flow === "full";
  const root = full ? tolerantJsonRead(path.resolve(cliCwd(), RUN_DIR, "root.json")) : null;
  const fromRoot = (key) => (root && typeof root[key] === "string" && root[key] ? root[key] : null);
  const baselineCommit = full
    ? ((typeof record.rootBaseCommit === "string" && record.rootBaseCommit ? record.rootBaseCommit : null) ?? fromRoot("baseCommit") ?? fromRoot("commit"))
    : null;
  const findings = full ? tolerantJsonRead(path.resolve(cliCwd(), RUN_DIR, "prune-findings.json")) : null;
  const pruneRecord = full ? tolerantJsonRead(path.resolve(cliCwd(), RUN_DIR, "prune.json")) : null;
  const unverifiedMutations = full && Array.isArray(pruneRecord?.mutations)
    ? pruneRecord.mutations.filter((m) => m?.verdict === "unverified")
    : [];
  cliOut(renderDeliveryMarkdown({
    terminal: record.terminal,
    results: Array.isArray(record.results) ? record.results : [],
    baselineCommit,
    branches: full
      ? readBranchRecordsTolerant().map((b) => {
          const scope = (b.checks || []).find((c) => c.name === "改动 ⊆ 任务根");
          return { branch: b.branch, scopePass: scope ? scope.pass : false, scopeDetail: scope ? scope.detail || "" : "范围核对记录缺失" };
        })
      : [],
    clean: record.clean === true,
    leftover: Array.isArray(record.leftover) ? record.leftover : [],
    concurrency: record.concurrency ?? null,
    findings: Array.isArray(findings) ? findings : null,
    unverifiedMutations,
    manualPoints: manualAcceptancePoints(),
    revisions: full ? loadAcceptanceRevisions() : [],
    merges: full && root ? mergeCommitFiles(baselineCommit) : [],
    goalAttackStatus: record.goalAttackStatus ?? null,
  }));
}

/** explain <命令>：打印该命令的检查项、输入格式、产物、常见失败 */
function cmdExplain(target) {
  const entry = target ? buildGateExplain()[target] : null;
  if (!entry) {
    fail(target ? `explain 没有命令「${target}」的契约` : "explain 需要 --name 或位置参数指定命令",
      `tree-plant.mjs explain <root|trunk|branch|prune|finish>`);
  }
  cliOut(`# ${target} 门禁契约`);
  cliOut(`检查项：${entry.检查项}`);
  cliOut(`输入：${entry.输入}`);
  cliOut(`产物：${entry.产物}`);
  cliOut(`常见失败：${entry.常见失败}`);
}

// ---------- 入口（调用隔离的激活与退出） ----------

/** 退出 2 的类型化信号：usage / 已删除命令在打印自己的文案后抛出，只由 runCliEntry 落退出码。
 *  退出码契约不变（未知命令与旧命令 = 2，门禁失败 = 1）。 */
class CliExit extends Error {
  constructor(code) { super(`exit ${code}`); this.code = code; }
}

/** 按本次调用的 argv 与环境重算模块级派生值（与模块加载期同一段代码，真实入口与进程内入口共用）。
 *  返回激活前的快照供 restoreCli 还原。运行名非法在这里抛 GateFailure，由 runCliEntry 渲染——
 *  「启动即报错、不写记录」的时机与旧实现一致。运行目录的解析（依赖 git 与迁移）在 resolveRunIdentity，
 *  由 runCliEntry 在 CALL 建立之后调用；直调导出函数经 applyRunContext 显式设置运行目录。 */
function applyCliContext(argv, env) {
  const prev = { CALL, cmdArg, nameArg, revisionArg, RUN_NAME, RUN_SLUG, RUN_BRANCH, CONFIG_FILE, RUN_DIR, DOCS_DIR, DOCS, DEGRADED_FILE, MUTATION_TIME_SCALE, MUTATION_BASELINE_TIMEOUT_MS, MUTATION_SOFT_CAP_MARGIN_MS, MUTATION_TOTAL_TIMEOUT_MS };
  CLI_ARGV = argv;
  {
    positional.length = 0;
    for (let i = 0; i < CLI_ARGV.length; i++) {
      if (FLAG_NAMES.includes(CLI_ARGV[i])) {
        i += 1;
        continue;
      }
      if (!CLI_ARGV[i].startsWith("--")) positional.push(CLI_ARGV[i]);
    }
    cmdArg = positional[0] ?? null;
    nameArg = argValue("--name");
    revisionArg = argValue("--revision");
  }
  RUN_NAME = argValue("--run") ?? (env?.TP_RUN ?? null);
  RUN_SLUG = null;
  if (RUN_NAME !== null) {
    if (typeof RUN_NAME !== "string" || RUN_NAME.trim() === "" || /[/\\\0]/.test(RUN_NAME)) {
      fail(`运行名非法：「${RUN_NAME}」`, "运行名不能为空，也不能含路径分隔符 / 或 \\（它是全局运行目录的路径段）");
    }
    RUN_SLUG = slugifyRunName(RUN_NAME);
    if (RUN_SLUG === "") {
      fail(`运行名「${RUN_NAME}」 slug 化后为空`, "运行名至少要含一个字母、数字、中文、_ 或 -（空格与符号会被转成 - 并去掉首尾）");
    }
  }
  MUTATION_TIME_SCALE = envTimeoutMs("TP_MUTATION_TIME_SCALE", 1, env);
  MUTATION_BASELINE_TIMEOUT_MS = 60_000 * MUTATION_TIME_SCALE;
  MUTATION_SOFT_CAP_MARGIN_MS = 20_000 * MUTATION_TIME_SCALE;
  MUTATION_TOTAL_TIMEOUT_MS = envTimeoutMs("TP_MUTATION_TOTAL_TIMEOUT_MS", 540_000 * MUTATION_TIME_SCALE, env);
  return prev;
}

function restoreCli(prev) {
  CALL = prev.CALL;
  cmdArg = prev.cmdArg; nameArg = prev.nameArg; revisionArg = prev.revisionArg;
  RUN_NAME = prev.RUN_NAME; RUN_SLUG = prev.RUN_SLUG; RUN_BRANCH = prev.RUN_BRANCH;
  CONFIG_FILE = prev.CONFIG_FILE; RUN_DIR = prev.RUN_DIR;
  DOCS_DIR = prev.DOCS_DIR; DOCS = prev.DOCS; DEGRADED_FILE = prev.DEGRADED_FILE;
  GOAL_ATTACK_D1 = prev.GOAL_ATTACK_D1; GOAL_ATTACK_FINISH = prev.GOAL_ATTACK_FINISH; GOAL_ATTACK_DEGRADED = prev.GOAL_ATTACK_DEGRADED;
  MUTATION_TIME_SCALE = prev.MUTATION_TIME_SCALE;
  MUTATION_BASELINE_TIMEOUT_MS = prev.MUTATION_BASELINE_TIMEOUT_MS;
  MUTATION_SOFT_CAP_MARGIN_MS = prev.MUTATION_SOFT_CAP_MARGIN_MS;
  MUTATION_TOTAL_TIMEOUT_MS = prev.MUTATION_TOTAL_TIMEOUT_MS;
}

/** CLI 分派：按命令进入各阶段门禁。进程内入口（测试直调）传 { argv, cwd, env, gitRunner, stdout, stderr }——
 *  cwd/env/退出码/输出/git 接线按调用隔离，不做 process.chdir、不动全局环境变量；
 *  真实入口用缺省视角（真实 argv/cwd/env、真实 git、console 输出），行为与 2.12.0 逐字节一致。
 *  返回本次调用的退出码；realProcess 时同时落到 process.exitCode（门禁红 = 1、usage/旧命令 = 2）。 */
export async function runCliEntry(opts = {}) {
  const prevArgs = CALL;
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv.slice(2);
  const sink = opts.stdout ?? console.log;
  const errSink = opts.stderr ?? console.error;
  let status = 0;
  CALL = {
    env,
    dir: opts.cwd ?? null,
    out: (...a) => sink(a.map(String).join(" ")),
    err: (...a) => errSink(a.map(String).join(" ")),
    gitRunner: opts.gitRunner ?? ((gitArgs) => spawnSync("git", gitArgs, { encoding: "utf8", cwd: cliCwd() })),
    realProcess: Boolean(opts.realProcess),
    exitCode: 0,
    configCache: undefined,
    snap: null,
  };
  try {
    try {
      applyCliContext(argv, env);
      // 已删除命令与未知命令的用法诊断在运行身份解析之前：usage 报错不要求先具备 git 仓与 --run
      if (cmdArg === "leaf" || cmdArg === "harvest") {
        cliErr(`✗ 子命令「${cmdArg}」已删除：core/full 统一用 finish 终裁（finish 重新执行测试、类型检查与全部 case，旧记录不沿用）`);
        cliErr("  修复：tree-plant.mjs --run <运行名> finish（full 流程先备齐 root 与 prune 记录）");
        throw new CliExit(2);
      }
      if (!["root", "trunk", "branch", "prune", "finish", "status", "explain"].includes(cmdArg)) {
        cliErr("用法：tree-plant.mjs --run <运行名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名|--revision 修订原因]");
        cliErr("full 流程：root → trunk（诊断）→ branch×N（诊断）→ prune → finish；core 流程：trunk（诊断）→ finish（在任务仓库根目录运行）");
        cliErr("status 列出各阶段记录相对当前 HEAD 与文档哈希的有效性（--render 从 run/finish.json 渲染完成证明视图，只读）；explain <命令> 打印该命令的检查契约");
        throw new CliExit(2);
      }
      // --run 必填（6.0.0 起缺省运行拒绝启动）：全部命令一致，缺失 = usage 错误退出 2
      if (RUN_NAME === null) {
        cliErr("用法：tree-plant.mjs --run <运行名> <root|trunk|branch|prune|finish|status|explain> [--name 枝名|--revision 修订原因]");
        cliErr("✗ 缺少 --run 运行名（6.0.0 起必填）——全部产物存全局运行目录 <home>/<仓库目录名>/<分支名>/<运行名 slug>-<日期>/，运行名声明这是哪一次运行");
        cliErr('  示例：node tree-plant.mjs --run fix-login finish；或环境变量 TP_RUN=fix-login node tree-plant.mjs finish');
        throw new CliExit(2);
      }
      resolveRunIdentity();
      switch (cmdArg) {
        case "root": gateRoot(); break;
        case "trunk": await gateTrunk(); break;
        case "branch": await gateBranch(nameArg); break;
        case "prune": await gatePrune(); break;
        case "finish": await gateFinish(); break;
        case "status": cmdStatus(); break;
        case "explain": cmdExplain(nameArg ?? positional[1] ?? null); break;
      }
    } catch (e) {
      if (e instanceof CliExit) status = e.code;
      else if (e instanceof FailRequested) status = 1; // fail 已在抛出点按旧形态打印
      else if (e instanceof GateFailure) {
        // 直接抛出的 GateFailure（激活期的运行名/配置解析、门禁内的解析器校验）：按 fail 同款形态渲染后落退出码，
        // 不经 fail() 再抛一次（那会让类型化失败逃出本层）
        cliErr(`✗ ${e.message}`);
        if (e.hint) cliErr(`  修复：${e.hint}`);
        status = 1;
      } else throw e;
    }
    status = status !== 0 ? status : CALL.exitCode;
    if (CALL.realProcess && status !== 0) process.exitCode = status;
    return status;
  } finally {
    CALL = prevArgs;
  }
}

// 模块加载的缺省视角：直调导出函数（如测试进程内直调 rootStaticChecks）沿用真实进程的 argv/cwd/env。
// 派生失败（如 cwd 下的配置坏了）不在加载期炸出——真实入口在 runCliEntry 里重新派生并按门禁口径报错。
try {
  applyCliContext(process.argv.slice(2), process.env);
} catch { /* 加载期派生失败留给入口处理 */ }

if (isMain) await runCliEntry({ realProcess: true });
