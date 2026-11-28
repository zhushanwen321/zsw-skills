#!/usr/bin/env node
// skill-optimize 是 skill-optimize-loop 技能自带的命令行程序，做三件事：
// 1. 把每次评测的进度记进评测记录文件（<评测工作区>/scripts/field-registry.json）；
// 2. 改记录之前先做检查，检查不过就不改（技能文档把这类检查叫门禁）；
// 3. 统计每次评测的耗时和 token，和同一等级的基准比。
// 贯穿全程序的几条规则：
// - 检查和改记录是同一条命令：dispatch / close / score-ready 先检查，检查不过记录不变。
// - 技能类型（bare / core / full，记录里的键名是 variant）在 add 时定下，之后不改。评测实际走完了
//   哪套流程，以盘上的结束检查结果文件为准：.run/finish.json 和 .run/harvest.json 有一个写着
//   通过就算跑完。按 core 记录、却交出 full 结果文件的评测属于「中途转 full」，记录里的类型不变
//   （v4 里记成 actualPath = upgraded）。同一条评测的实际流程用 actualPath 记：core / upgraded / full。
// - 同一批的评测可以同时跑；上一批全部评完，才放行下一批。
// - 判断一条评测的现状，看会话和它派出的全部子会话、无活动时段、结束检查结果文件的内容。
// - 写评测记录文件：读取—检查—修改—写入在同一个锁内完成（锁目录用独占创建，60 秒内的活跃锁不删），
//   再把旧文件备份成 .bak，写临时文件后改名。并发写不会互相覆盖，写坏了能从备份恢复。
//   文件里带校验码 contentHash（覆盖包括 revision 在内的全部内容），手改过内容再读取时会被拒绝。
// - 每次成功写入 revision 加一；goal / iteration / takeover 写命令可以带 --expected-revision，
//   和记录里的 revision 对不上就拒绝。v4 记录只有一个协调写者（coordinator：会话 id + 写者编号 epoch），
//   写目标、回合之前必须核对；移交协调权只能用 takeover，并记下用户裁决原文。
// - 评测记录的 schemaVersion 现在是 4。v3 及更早的记录只能当历史数据读（status / show 照常工作，
//   不写回、不自动迁移）；任何写命令遇到旧记录都拒绝，先跑 skill-optimize migrate-v4；
//   读到比 4 更高的版本直接拒绝。migrate-v4 先备份成 <记录>.v3.bak 再迁移，旧记录缺的新事实
//   一律写 unknown（实际流程、封顶集合、基准来源）或标 historical（不能当目标和基准证据），不默认有效。
// - stdout 只输出一个能整体 JSON.parse 的对象（prompt 例外，输出纯文本）。
//   退出码：0 成功（重复执行、没有改动也算成功），1 检查不过，2 用法错误。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(HERE, "..");
const REGISTRY_REL = join("scripts", "field-registry.json");
const SCHEMA_VERSION = 4;
const PARALLEL_CAP = 3;
const QUIET_MS_DEFAULT = 180_000;
const STALE_RUNNING_MS_DEFAULT = 24 * 3600_000;
// 两次请求之间的空等超过 5 分钟（比如等额度恢复），这段时间不计入耗时
const GAP_MS = 5 * 60_000;
// 宣布结束 10 分钟之后会话才有新请求，才算「又被叫醒」；10 分钟以内的算收尾余波
const REACTIVATE_GRACE_MS = 10 * 60_000;
const WATCH_INTERVAL_MIN_DEFAULT = 5;
const WATCH_MAX_HOURS_DEFAULT = 8;
const FIELD_NAME_RE = /^eval-[a-z0-9][a-z0-9._-]*$/;
const SESSION_ID_RE = /^sess_[A-Za-z0-9._-]+$/;
const IT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REVISION_RE = /^\d+$/;
const TERMINAL_FILES = { core: "finish.json", full: "harvest.json" };
const LEVELS = ["a", "b", "c"];
const TYPES = ["bare", "core", "full"];
const PATHS = ["core", "upgraded", "full"];
const ITERATION_KINDS = ["deterministic", "behavior"];
// v4 里 round 实际走的流程：actualPath 只能是这三种之一；迁移来的旧记录填 "unknown"
const UNKNOWN = "unknown";
const COST_KEYS = ["netHours", "outputTokens", "inputTokens"];
// 状态到了 terminal 及之后，就算评测已结束
const FINISHED_STATUSES = new Set(["terminal", "scored", "archived", "superseded"]);
// 还没评完的评测：结果还要拿去用，超线、被叫醒都要处理。已评分、已停用、被排除的评测只展示数据，不进要处理的清单
const OPEN_STATUSES = new Set(["created", "dispatched", "running", "terminal"]);
// watch 遇到这几种程序判断的结果就退出
const WATCH_EXIT_VERDICTS = new Set(["finished", "finished-bare", "blocked", "interrupted", "closed", "aborted-needs-analysis", "session-not-found", "db-missing"]);

/** 版本号只写在 ../SKILL.md 的 frontmatter 里（version: 这一行），这里读取；没有写就当 0.0.0。 */
function readVersion() {
  let src;
  try { src = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"); } catch { return "0.0.0"; }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(src);
  const m = frontmatter && /^version:[ \t]*(.+)$/m.exec(frontmatter[1]);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : "0.0.0";
}

const VERSION = readVersion();

const USAGE = `skill-optimize ${VERSION} — 记录每次评测的进度；改记录之前先做检查，检查不过就不改

用法: skill-optimize <命令> [参数]
环境变量: EVAL_WORKSPACE（评测工作区根目录）、EVAL_DB（会话数据库路径，不设就是 ~/.zcode/cli/db/db.sqlite）、
  EVAL_SESSION（当前主会话 id；写目标、回合时用它核对协调写者，--coordinator-session 可以临时覆盖）
退出码: 0 成功（重复执行、没有改动也算成功）；1 检查不过；2 用法错误
输出: stdout 只输出一个能整体 JSON.parse 的对象；prompt 例外，输出纯文本
版本: 评测记录的 schemaVersion 是 ${SCHEMA_VERSION}。v3 及更早的记录只能读（status / show 不写回、不自动迁移）；
  任何写命令遇到旧记录都拒绝，先跑 migrate-v4。读到比 ${SCHEMA_VERSION} 更高的版本直接拒绝。
  写命令都可以带 --expected-revision <n>：记录里的 revision 对不上就拒绝（revision 每次成功写入加一）。

v4 迁移与协调写者:
  skill-optimize migrate-v4                      把旧版评测记录迁到 v4：先把原文件原样备份成 <记录>.v3.bak，再写入；
                                                  旧记录缺的新事实写 unknown（实际流程、封顶集合、基准来源）或标
                                                  historical（不能当目标和基准证据），不默认有效。迁移前停掉其他写命令
  skill-optimize takeover --session <会话id> --user-ruling "<用户裁决原文>"
                                                  登记（或移交）协调写者：写者编号（epoch）加一。之后只有这个会话能写
                                                  目标和回合；旧会话的写命令被拒绝。其他主会话只读

目标（写之前必须已有协调写者）:
  skill-optimize goal show                       完整目标，以及每个必须达标组合的当前进度
  skill-optimize goal set <字段> <值> --user-ruling "<用户裁决原文>"
                                                  改一个目标字段。字段：targetScore / levelOrder / requiredCombinations /
                                                  qualityFirst / benchmarkModel / benchmarkSubagent / scoringModel /
                                                  analysisSubagent / implementationSubagent / costPolicy。
                                                  requiredCombinations 是 JSON 数组，元素含 level、path(core|upgraded|full)、
                                                  minValidRuns，可含 countsTowardFinal

优化回合（写之前必须已有协调写者）:
  skill-optimize iteration create --record <回合记录 json 文件>    新建回合（状态 draft）；同 id 的 draft 可以整份替换
  skill-optimize iteration approve <回合>                          draft → approved：证据、范围、验证计划、成本预估齐全
  skill-optimize iteration implementation-start <回合> --worker-type <真实子代理类型>
                                                                   approved → implementing
  skill-optimize iteration register-worker <回合> --worker-session <会话id>
                                                                   登记实际 worker 会话，状态不变（implementing）
  skill-optimize iteration evaluation-start <回合> --candidate-commit <提交号>
                                                                   implementing → evaluating：worker 已登记，交付物对应
                                                                   这个提交号
  skill-optimize iteration revise <回合>                           implementing → draft：worker 已停止，交付物保留
  skill-optimize iteration accept <回合>                           evaluating → closed(accepted)：相关评测都已结束；
                                                                   接受后把工作区和本回合的 stableCommit 推进到候选提交
  skill-optimize iteration reject <回合> --reason "<原因>"          evaluating → closed(rejected)：stableCommit 不变
  skill-optimize iteration cancel <回合> --reason "<原因>"          任意非终态 → closed(cancelled)：worker 和相关评测已停止
  skill-optimize iteration status [回合]                           列出全部回合；给回合 id 输出一份完整记录（只读）

环境与配置:
  skill-optimize init [--repair] [--resign]      建评测记录文件（<评测工作区>/scripts/field-registry.json）
                                                  文件损坏：--repair 从上一版备份（.bak）恢复
                                                  手改过文件：--resign 在确认内容无误后重新计算校验码
                                                  已有的旧版记录不在这里迁移：用 migrate-v4
  skill-optimize config [--scorer-model <模型>] [--last-seen-scoring-commit <sha>] [--parallel-cap <n>]
         [--baseline <级别>=<净耗时小时>,<输出token>,<输入token>] ...      不带参数是读配置；带参数是改配置
                                                  --baseline 可以写多次；级别只能是 a、b、c；三个数都必须大于 0
  skill-optimize doctor [--session <会话id>]      环境自检：评测记录文件能否读取、会话数据库能否查询

评测记录:
  skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --host-model <模型>
         --brief "<评测说明>" [--session <会话id>] [--skill-path <路径>]
                                                  记录一次新评测。技能类型不是 bare 时必须带 --brief。
                                                  技能的版本号、最近一次改动技能目录的提交、技能目录有没有未提交的
                                                  改动，都在这时读取并记下；有未提交改动会被拦下
  skill-optimize set <评测名> [--status <状态>] [--note <说明>] [--needs-user <说明|空串清除>]
         [--session <新会话id>] [--brief <新评测说明>] [--score <分数>] [--analysis <分析文档路径>]
         [--batch <评分清单名>] [--settled "<说明>"]
                                                  改一条评测的状态或属性。--session 把新会话 id 加进 sessionIds；
                                                  --analysis 只对被 abort 终止的评测有效，路径按评测工作区根目录解析；
                                                  --settled 记下「宣布结束之后又被叫醒」已经处理，之后只看这个时间之后的活动
  skill-optimize show <评测名>                    一条评测的完整记录（JSON）
  skill-optimize exclude <评测名> --note <原因>    标记排除：不计入证据，不能评分
  skill-optimize abort <评测名> --note <原因>      超时终止：标记排除，并等一份分析文档

检查并写入（检查不过则记录不变，退出 1）:
  skill-optimize dispatch <评测名>                启动前检查：批次规则、并行上限、评测说明、会话存在、该等级已配基准；
                                                  通过则把状态改成 dispatched
  skill-optimize close <评测名> [--quiet-sec <秒>] [--accept-skill-change "<理由>"]
                                                  结束检查：会话已无活动、没有在途的工具调用和排队消息、工作目录没有
                                                  未提交改动、结束检查结果文件是通过、技能内容没变过；
                                                  通过则把状态改成 terminal，把耗时和 token 记进记录，并按结束检查
                                                  结果文件记下实际流程（actualPath：core 记录交出 full 结果文件 = upgraded）
                                                  技能内容确实变过、并且确认不影响这次的结果时，用 --accept-skill-change 放行，
                                                  理由记进评测记录
  skill-optimize score-ready <评测名...> [--allow-parallel <理由>] [--force] [--batch <评分清单名>]
                                                  评分前检查，通过后打印四步评分命令。多个评测必须同批次、同等级、
                                                  同技能类型；不给 --batch 时清单名是 <批次号>-<等级>

只读查询与等待:
  skill-optimize status [--json]                  每条评测的程序判断结果（verdict）、耗时、token、和基准的对比，
                                                  以及需要处理的清单汇总
  skill-optimize verify-delivery <评测名|会话id>    发给会话的消息是否都已送达（只认已接收且还在排队里的消息）
  skill-optimize prompt <评测名>                  生成本次评测的提示词（stdout 是纯文本，不是 JSON）
  skill-optimize verify-dispatch --batch <批次号> [--level a|b|c] [--type bare|core|full]
                                                  只读预检：这个批次再启动一次评测能否通过检查。
                                                  给了 --level 才检查这个等级的基准（不给 --type 时按 core 算）
  skill-optimize watch <评测名> [--interval-min <分钟>] [--max-hours <小时>]
                                                  后台等待一条评测：每隔一段时间重新判断一次；评测结束、被排除、超出基准、
                                                  或等满 max-hours 时退出 0，并向 stdout 写一行 JSON`;

const fail = (msg, code = 1, help = null) => {
  const out = { error: msg };
  if (help) out.help = Array.isArray(help) ? help : [help];
  console.log(JSON.stringify(out, null, 2));
  process.exit(code);
};
const okOut = (obj) => { console.log(JSON.stringify(obj, null, 2)); };

// ---------- 参数解析（每个命令只接受列出的参数；不认识的退出 2） ----------

// flag：不带值；value：后面跟一个值；multi：可以写多次，每次后面跟一个值。
// goal / iteration 带子命令，登记键是「命令 子命令」两个词。
// 所有写命令都接受 --expected-revision（写事务里和记录的 revision 核对）；
// goal / iteration / takeover 还接受 --coordinator-session（临时覆盖 EVAL_SESSION，测试用）。
const WRITE_FLAGS = { "--expected-revision": "value" };
const COORDINATOR_FLAGS = { ...WRITE_FLAGS, "--coordinator-session": "value" };
const COMMAND_FLAGS = {
  init: { "--repair": "flag", "--resign": "flag" },
  "migrate-v4": {},
  takeover: { ...COORDINATOR_FLAGS, "--session": "value", "--user-ruling": "value" },
  "goal show": {},
  "goal set": { ...COORDINATOR_FLAGS, "--user-ruling": "value" },
  "iteration create": { ...COORDINATOR_FLAGS, "--record": "value" },
  "iteration approve": { ...COORDINATOR_FLAGS },
  "iteration implementation-start": { ...COORDINATOR_FLAGS, "--worker-type": "value" },
  "iteration register-worker": { ...COORDINATOR_FLAGS, "--worker-session": "value" },
  "iteration evaluation-start": { ...COORDINATOR_FLAGS, "--candidate-commit": "value" },
  "iteration revise": { ...COORDINATOR_FLAGS },
  "iteration accept": { ...COORDINATOR_FLAGS },
  "iteration reject": { ...COORDINATOR_FLAGS, "--reason": "value" },
  "iteration cancel": { ...COORDINATOR_FLAGS, "--reason": "value" },
  "iteration status": {},
  config: { "--scorer-model": "value", "--last-seen-scoring-commit": "value", "--parallel-cap": "value", "--baseline": "multi", ...WRITE_FLAGS },
  doctor: { "--session": "value" },
  add: { "--level": "value", "--type": "value", "--batch": "value", "--host-model": "value", "--brief": "value", "--session": "value", "--skill-path": "value", ...WRITE_FLAGS },
  set: { "--status": "value", "--note": "value", "--needs-user": "value", "--session": "value", "--brief": "value", "--score": "value", "--analysis": "value", "--batch": "value", "--settled": "value", ...WRITE_FLAGS },
  show: {},
  exclude: { "--note": "value", ...WRITE_FLAGS },
  abort: { "--note": "value", ...WRITE_FLAGS },
  status: { "--json": "flag" },
  dispatch: { ...WRITE_FLAGS },
  close: { "--quiet-sec": "value", "--accept-skill-change": "value", ...WRITE_FLAGS },
  "score-ready": { "--allow-parallel": "value", "--force": "flag", "--batch": "value" },
  "verify-delivery": {},
  prompt: {},
  "verify-dispatch": { "--batch": "value", "--level": "value", "--type": "value" },
  watch: { "--interval-min": "value", "--max-hours": "value" },
};
// 带子命令的命令：入口按「命令 子命令」拆开解析
const SUBCOMMAND_ROOTS = new Set(["goal", "iteration"]);

function parseArgs(cmd, argv) {
  const spec = COMMAND_FLAGS[cmd];
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const base = eq === -1 ? a : a.slice(0, eq);
    if (!Object.hasOwn(spec, base)) {
      fail(`不认识的参数：${base}（命令 ${cmd}）`, 2, [`这个命令可用的参数：${Object.keys(spec).join(" ")}`, `skill-optimize ${cmd} --help 查看用法`]);
    }
    if (spec[base] === "flag") {
      if (eq !== -1) fail(`参数 ${base} 不带值`, 2, [`直接写 ${base}`]);
      flags[base] = true;
      continue;
    }
    const value = eq === -1 ? argv[i + 1] : a.slice(eq + 1);
    if (eq === -1 && (value === undefined || value.startsWith("--"))) {
      fail(`参数 ${base} 后面要跟一个值`, 2, [`写法：${base} <值>，或者 ${base}=<值>`]);
    }
    if (eq === -1) i++;
    if (spec[base] === "multi") (flags[base] ??= []).push(value);
    else flags[base] = value;
  }
  return { flags, positional };
}

const sessEsc = (id) => String(id).replace(/'/g, "''");

// ---------- 评测记录文件：读取、加锁、备份、临时文件改名、校验码 ----------

const registryPath = (ws) => join(ws, REGISTRY_REL);
const emptyBaselines = () => ({ a: null, b: null, c: null });

/** 把一条评测记录补齐缺省值（只在内存里补，不写回文件）。记录里已经有、这里没列到的键原样保留（别的脚本可能在读）。
 *  v4 新增的键缺省时填 unknown / 空，不默认有效：actualPath 未知、capSet 未知、historical 默认不是历史数据。 */
function migrateField(f) {
  const out = {
    name: f.name, batch: f.batch ?? "", level: f.level, variant: f.variant,
    cell: f.cell ?? `${f.level}:${f.variant}`,
    sessionId: f.sessionId ?? null, sessionIds: f.sessionIds ?? (f.sessionId ? [f.sessionId] : []),
    skillPath: f.skillPath ?? null, skillRef: f.skillRef ?? null,
    skillVersion: f.skillVersion ?? null, skillCommit: f.skillCommit ?? null,
    // 旧版程序不检查未提交的改动，旧记录里没有 skillDirty。按「记下时技能目录是干净的」补上：
    // 补成「不清楚」的话，升级前记录、还在跑的评测就永远过不了结束检查里的「技能内容没变过」。
    // bare 评测没有技能目录，这一项不适用。
    skillDirty: f.skillDirty ?? (f.variant === "bare" ? null : false),
    hostModel: f.hostModel ?? null, definitionCard: f.definitionCard ?? null,
    status: f.status ?? "created", needsUser: f.needsUser ?? null,
    excluded: f.excluded ?? false, excludedAt: f.excludedAt ?? null, aborted: f.aborted ?? null,
    cost: f.cost ?? null, score: f.score ?? null, settledAt: f.settledAt ?? null,
    notes: f.notes ?? [],
    dispatchedAt: f.dispatchedAt ?? null, terminalAt: f.terminalAt ?? null, scoredBatch: f.scoredBatch ?? null,
    actualPath: f.actualPath ?? UNKNOWN, capSet: f.capSet ?? UNKNOWN,
    historical: f.historical ?? false, iterationId: f.iterationId ?? null,
  };
  for (const [key, value] of Object.entries(f)) if (!(key in out)) out[key] = value;
  return out;
}

/** 校验码：去掉 contentHash 和 updatedAt 两个键，剩下的整个对象（包括 revision）做 JSON.stringify，再算 sha256。 */
function contentHashOf(reg) {
  const { contentHash, updatedAt, ...rest } = reg;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

/**
 * 读评测记录文件并检查。不做任何迁移、不写回：schemaVersion 小于 4 的记录原样返回（historical=true），
 * 大于 4 的直接拒绝。skipHashCheck 用于 init --resign：跳过校验码比对，但要确认结构合法。
 */
function readRegistryFile(ws, { skipHashCheck = false } = {}) {
  const p = registryPath(ws);
  if (!existsSync(p)) fail(`评测记录文件不存在：${p}`, 1, ["先执行 skill-optimize init"]);
  const bak = `${p}.bak`;
  let reg;
  try {
    reg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail(`评测记录文件损坏，不是合法的 JSON：${p}（${e.message}）`, 1, existsSync(bak)
      ? [`从上一版恢复：skill-optimize init --repair（备份文件是 ${bak}）`]
      : ["没有备份可恢复：git 里能找回来就回滚；否则手工修正 JSON，再执行 skill-optimize init --resign"]);
  }
  if (!reg || !Array.isArray(reg.fields)) fail("评测记录文件结构不对（缺 fields 数组）", 1, ["从上一版恢复：skill-optimize init --repair；没有备份时手工修正"]);
  if (typeof reg.schemaVersion !== "number") fail("评测记录文件结构不对（schemaVersion 不是数字）", 1, ["评测记录文件只能通过 skill-optimize 的命令修改；从上一版恢复：skill-optimize init --repair"]);
  if (reg.schemaVersion > SCHEMA_VERSION) {
    fail(`评测记录的 schemaVersion（${reg.schemaVersion}）比本程序认识的（${SCHEMA_VERSION}）新`, 1, [
      "先升级 skill-optimize（更新 skill-optimize-loop 技能），不要手工改评测记录文件",
    ]);
  }
  const historical = reg.schemaVersion < SCHEMA_VERSION;
  const hashOk = typeof reg.contentHash === "string" && reg.contentHash === contentHashOf(reg);
  if (!hashOk && !skipHashCheck && !(historical && typeof reg.contentHash !== "string")) {
    // 旧版（v2 及更早）的记录没有校验码，读取不受阻；带校验码的（v3、v4）对不上就是被手改过
    fail("评测记录文件和校验码对不上：文件内容被手工改过，或者校验码被删了", 1, historical
      ? [`这是 v${reg.schemaVersion} 历史记录：先核对内容（对照 ${bak}），确认无误后再执行 skill-optimize migrate-v4`]
      : [
        "从上一版恢复：skill-optimize init --repair",
        "确认当前内容无误后重新计算校验码：skill-optimize init --resign",
      ]);
  }
  // 键缺省值只在内存里补齐，供展示和判断用；文件内容保持原样
  reg = { ...reg, fields: reg.fields.map(migrateField) };
  return { reg, historical };
}

/** 只读加载（status / show / prompt / watch 等只读命令用）。旧版记录不迁移、不写回。 */
function loadRegistry(ws) {
  const { reg } = readRegistryFile(ws);
  for (const f of reg.fields) {
    if (!FIELD_NAME_RE.test(f.name ?? "")) fail(`评测记录里有不合法的评测名：${f.name}`, 1, ["评测记录文件只能通过 skill-optimize 的命令修改；从上一版恢复：skill-optimize init --repair"]);
    if (f.sessionId && !SESSION_ID_RE.test(f.sessionId)) fail(`评测记录里的会话 id 不合法（评测 ${f.name}）`, 1, ["评测记录文件被手工改过：从上一版恢复用 skill-optimize init --repair；修正内容后用 skill-optimize init --resign"]);
  }
  return reg;
}

/** 写命令遇到旧版记录时的统一提示。 */
function failIfHistorical(historical) {
  if (historical) {
    fail("评测记录还是旧版（v3 及更早），只能当历史数据读", 1, [
      "写操作先迁移：skill-optimize migrate-v4（会先把原文件备份成 <记录>.v3.bak）",
    ]);
  }
}

/**
 * 独占锁：mkdir 同名目录，存在即失败。60 秒内的活跃锁不删，直接报忙；
 * 超过 60 秒的锁视为残留，清掉后重试一次。
 * fail() 会直接退出进程、不走 finally，所以锁的清理挂在 exit 事件上。
 */
function acquireRegistryLock(p) {
  const lock = `${p}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      process.once("exit", () => { try { rmSync(lock, { recursive: true, force: true }); } catch { /* 退出时清理失败就留给 60 秒规则 */ } });
      return lock;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const age = Date.now() - statSync(lock).mtimeMs;
      if (age < 60_000 || attempt >= 1) {
        fail(`评测记录文件正被另一个 skill-optimize 进程写入（锁已经存在 ${Math.round(age / 1000)} 秒）`, 1, ["稍等再试；超过 60 秒没更新的锁会在下次写入时自动清理"]);
      }
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

/** 把改动过的记录写进文件。调用方必须已持有锁。revision 默认加一（migrate-v4 和 init 自己定初始值）。 */
function persistRegistry(ws, reg, { backup = true, bumpRevision = true } = {}) {
  const p = registryPath(ws);
  mkdirSync(dirname(p), { recursive: true });
  if (bumpRevision) reg.revision = (Number(reg.revision) || 0) + 1;
  // init --resign 时不备份：当前文件是手改过的内容，拿它当「上一版」，之后 init --repair 恢复出来的就是一份对不上校验码的文件
  if (backup && existsSync(p)) copyFileSync(p, `${p}.bak`);
  reg.updatedAt = new Date().toISOString();
  reg.contentHash = contentHashOf(reg);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
  renameSync(tmp, p);
}

/**
 * 写事务：读取—检查—修改—写入都在同一个锁内完成。
 * fn 在锁内拿到读好的记录并原地修改，返回要输出的对象；返回 { __noop: 输出 } 表示没有改动，不写文件。
 * opts.expectedRevision：和记录里的 revision 对不上就拒绝。
 * opts.coordinatorRequired：核对当前会话是不是协调写者（goal / iteration / takeover 用）。
 * opts.allowHistorical：允许在旧版记录上执行（只有 migrate-v4 用）。
 */
function withWriteTransaction(ws, opts, fn) {
  const p = registryPath(ws);
  if (!existsSync(p)) fail(`评测记录文件不存在：${p}`, 1, ["先执行 skill-optimize init"]);
  acquireRegistryLock(p);
  try {
    const { reg, historical } = readRegistryFile(ws);
    failIfHistorical(!opts.allowHistorical && historical);
    if (opts.expectedRevision !== undefined) {
      if (!REVISION_RE.test(String(opts.expectedRevision))) fail(`--expected-revision 必须是非负整数：${opts.expectedRevision}`, 2);
      if (Number(opts.expectedRevision) !== (Number(reg.revision) || 0)) {
        fail(`revision 已经过期：记录里是 ${Number(reg.revision) || 0}，命令声明的是 ${opts.expectedRevision}`, 1, [
          "重新读取（status / show / goal show / iteration status）拿到最新 revision，再带着新值执行",
        ]);
      }
    }
    if (opts.coordinatorRequired) requireCoordinator(reg, opts.flags ?? {});
    const result = fn(reg);
    if (result && result.__noop !== undefined) return result.__noop;
    persistRegistry(ws, reg);
    return result;
  } finally {
    rmSync(`${p}.lock`, { recursive: true, force: true });
  }
}

const findField = (reg, name) => reg.fields.find((f) => f.name === name) ?? null;
const fieldMissing = (name) => [`skill-optimize status 查看已记录的评测`];

// ---------- 基准、耗时与 token ----------

/** 该等级的基准；没配，或者三项里有缺的，返回 null。 */
function baselineOf(reg, level) {
  const b = reg.baselines?.[level];
  if (!b || typeof b !== "object") return null;
  return COST_KEYS.every((k) => typeof b[k] === "number" && b[k] > 0) ? b : null;
}

function budgetOf(reg, field, cost) {
  const base = field.variant === "bare" ? null : baselineOf(reg, field.level);
  if (!cost || !base) return null;
  const item = (key) => ({ value: cost[key], baseline: base[key], pct: Math.round((cost[key] / base[key]) * 100) });
  const budget = { netHours: item("netHours"), outputTokens: item("outputTokens"), inputTokens: item("inputTokens"), level: "ok" };
  const pcts = COST_KEYS.map((k) => budget[k].pct);
  budget.level = pcts.some((pct) => pct > 120) ? "over-120" : pcts.some((pct) => pct > 100) ? "over-baseline" : "ok";
  return budget;
}

/** 没结束的评测现算耗时。已经结束（状态是 terminal 及之后，或被排除）的评测用记录里存的 cost；
 *  升级前记录的评测没有存过 cost，这时现算补上，免得它们一直显示不出来。 */
function costOfField(field, db) {
  if ((field.excluded || FINISHED_STATUSES.has(field.status)) && field.cost) return field.cost;
  return costOf(db, field.sessionId ?? "");
}

// ---------- 会话数据库 ----------

const dbExists = (dbPath) => existsSync(dbPath);

// 评测会话和它派出的全部子会话
const sessionTreeCte = (sessionId) => `with recursive tree(id) as (
  select id from session where id = '${sessEsc(sessionId)}'
  union all
  select s.id from session s join tree t on s.parent_id = t.id
)`;

function treeSignals(dbPath, sessionId) {
  const now = Date.now();
  const id = sessEsc(sessionId);
  const staleCutoff = now - STALE_RUNNING_MS_DEFAULT;
  const r = spawnSync("sqlite3", ["-readonly", dbPath, `
${sessionTreeCte(sessionId)}
select json_object(
  'found', (select count(*) from session where id = '${id}'),
  'title', (select title from session where id = '${id}'),
  'lastOutcome', (select last_outcome from session where id = '${id}'),
  'subtreeSize', (select count(*) from tree),
  'childCount', (select count(*) from session where id in (select id from tree) and parent_id is not null),
  'lastActivityMs', (select coalesce(max(time_updated), 0) from session where id in (select id from tree)),
  'runningTools', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at >= ${staleCutoff}),
  'runningToolsStale', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at < ${staleCutoff}),
  'pendingInputs', (select count(*) from session_input where session_id in (select id from tree) and status = 'admitted' and delivery = 'queue'),
  'activeRuns', (select count(*) from dwf_run where parent_session_id in (select id from tree) and status in ('pending','running'))
);`], { encoding: "utf8", timeout: 15_000 });
  if (r.error) fail("无法查询会话数据库（sqlite3 不可用）", 1, ["核对 sqlite3 在 PATH 中、EVAL_DB 路径正确"]);
  if (r.status !== 0) fail("会话数据库查询失败（数据库结构或路径有问题）", 1, ["核对 EVAL_DB 指向 zcode 的会话数据库；用 skill-optimize doctor 检查"]);
  if (!r.stdout.trim()) return { found: false };
  return JSON.parse(r.stdout);
}

/** 跑一条只读查询。数据库文件不存在、sqlite3 不可用、查询出错（例如表不存在）都返回 ok=false，不退出。 */
function queryDb(db, sql) {
  if (!dbExists(db)) return { ok: false, out: "" };
  const r = spawnSync("sqlite3", ["-readonly", db, sql], { encoding: "utf8", timeout: 15_000 });
  if (r.error || r.status !== 0) return { ok: false, out: "" };
  return { ok: true, out: r.stdout.trim() };
}

/**
 * 一次评测的耗时和 token：评测会话和它派出的全部子会话，在 model_usage 表里的全部请求。
 * 每条请求看成一段时间 [started_at, completed_at]（没写 completed_at 的只算开始那一刻）；
 * 重叠的合并，相邻两段之间超过 5 分钟的空等扣掉，剩下的总时长换算成小时。
 * 数据库不存在、表不存在、一条请求都没有时返回 null，不报错。
 */
function costOf(db, sessionId) {
  const q = queryDb(db, `${sessionTreeCte(sessionId)}
select json_group_array(json_array(started_at, max(coalesce(completed_at, started_at), started_at), coalesce(input_tokens, 0), coalesce(output_tokens, 0), coalesce(reasoning_tokens, 0)))
from model_usage where session_id in (select id from tree);`);
  if (!q.ok) return null;
  let rows;
  try { rows = JSON.parse(q.out); } catch { return null; }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const spans = rows.map(([start, end]) => [start, end]).sort((a, b) => a[0] - b[0]);
  let netMs = 0;
  let segStart = null;
  let segEnd = null;
  for (const [start, end] of spans) {
    if (segStart === null) { segStart = start; segEnd = end; continue; }
    if (start - segEnd <= GAP_MS) segEnd = Math.max(segEnd, end);
    else { netMs += segEnd - segStart; segStart = start; segEnd = end; }
  }
  netMs += segEnd - segStart;
  return {
    requests: rows.length,
    outputTokens: rows.reduce((sum, r) => sum + r[3] + r[4], 0),
    inputTokens: rows.reduce((sum, r) => sum + r[2], 0),
    netHours: netMs / 3.6e6,
  };
}

/**
 * 宣布结束之后，会话又一次有请求的时刻。
 * 标记时间取被 abort、被排除、状态改成 terminal、记下「被叫醒已处理」（settledAt）四个时间里最晚的一个；
 * 会话和它派出的全部子会话里，最晚一次请求的开始时间晚于「标记时间 + 10 分钟」才算。
 * 没有标记时间或查不到数据时返回 null。
 */
function wokenAfterMark(field, dbPath) {
  const marks = [field.aborted?.at, field.excludedAt, field.terminalAt, field.settledAt]
    .filter((x) => typeof x === "string")
    .map((x) => Date.parse(x))
    .filter((t) => Number.isFinite(t));
  if (marks.length === 0 || !field.sessionId) return null;
  const q = queryDb(dbPath, `${sessionTreeCte(field.sessionId)}
select max(started_at) from model_usage where session_id in (select id from tree);`);
  if (!q.ok) return null;
  const lastStart = Number(q.out);
  if (q.out === "" || !Number.isFinite(lastStart) || lastStart <= 0) return null;
  return lastStart > Math.max(...marks) + REACTIVATE_GRACE_MS ? lastStart : null;
}

// ---------- 程序判断的结果（verdict）：记录里的状态 + 会话信号 + 结束检查结果文件 ----------

function verdictOf(field, dbPath, ws, quietMs = QUIET_MS_DEFAULT) {
  const v = { field: field.name, batch: field.batch ?? "", registry: field.status, excluded: field.excluded, needsUser: field.needsUser ?? null };
  // 已停用、已被新的评测替代、被排除的评测不再往下查，只看宣布结束之后有没有又被叫醒
  if (field.status === "archived" || field.status === "superseded" || field.excluded) {
    const wokenAt = wokenAfterMark(field, dbPath);
    if (wokenAt !== null) { v.verdict = "reactivated"; v.reactivatedAt = new Date(wokenAt).toISOString(); }
    else if (field.aborted && !field.aborted.analysis) v.verdict = "aborted-needs-analysis";
    else v.verdict = "closed";
    return v;
  }
  const dir = join(ws, field.name);
  // 结束检查结果文件按实际产物判断：按 core 记录的评测可能中途转 full，所以两种流程的结果文件都探测，
  // 有一个写着通过就算命中（两个都存在时，先看记录类型对应的那一个）。
  let terminalHit = null;
  let terminalState = null;
  if (field.variant !== "bare") {
    const probes = (field.variant === "full" ? ["full", "core"] : ["core", "full"]).map((k) => {
      const file = TERMINAL_FILES[k];
      const path = join(dir, ".run", file);
      if (!existsSync(path)) return null;
      let state;
      try { state = JSON.parse(readFileSync(path, "utf8")).terminal ?? "unknown"; }
      catch { state = "unreadable"; }
      return { variant: k, file, state };
    }).filter(Boolean);
    terminalHit = probes.find((p) => p.state === "delivered") ?? probes[0] ?? null;
    terminalState = terminalHit ? terminalHit.state : null;
  }
  v.terminalFile = terminalHit ? terminalHit.file : (field.variant !== "bare" ? "missing" : "n/a-bare");
  v.terminalState = terminalState;
  // 实际流程：按 core 记录、交出 full 结果文件 = 中途转 full（upgraded）；其余按命中的结果文件记
  if (terminalHit) v.terminalVariant = terminalHit.variant === "full" && field.variant === "core" ? "upgraded" : terminalHit.variant;
  if (terminalHit && terminalHit.variant !== field.variant) {
    v.chainUpgrade = true;
    v.chainNote = terminalHit.variant === "full"
      ? `这次评测按 core 记录，交出的却是 full 流程的结束检查结果文件（${terminalHit.file}）：属于中途转 full。用 skill-optimize set <评测名> --note "中途转 full" 写进记录；分析时单独列出，不和从头到尾走 core 流程的评测放在一起比`
      : `这次评测按 full 记录，交出的却是 core 流程的结束检查结果文件（${terminalHit.file}）：记录的技能类型和实际走的流程不一致（少见）。用 skill-optimize set <评测名> --note 把实际情况写进记录，分析时单独列出`;
  }
  v.worktreeExists = existsSync(dir);
  if (!dbExists(dbPath)) { v.verdict = "db-missing"; return v; }
  const sig = treeSignals(dbPath, field.sessionId ?? "");
  if (!sig.found) { v.verdict = "session-not-found"; return v; }
  v.sessionTitle = sig.title; v.lastOutcome = sig.lastOutcome;
  v.childCount = sig.childCount; v.runningToolsStale = sig.runningToolsStale;
  const idle = sig.lastActivityMs > 0 ? Date.now() - sig.lastActivityMs : Number.POSITIVE_INFINITY;
  v.quiet = idle >= quietMs;
  // 已经确认结束的评测（terminal、scored）：宣布结束之后会话又有请求，就是被叫醒了，答卷可能已经变了
  if (field.status === "terminal" || field.status === "scored") {
    const wokenAt = wokenAfterMark(field, dbPath);
    if (wokenAt !== null) { v.verdict = "reactivated"; v.reactivatedAt = new Date(wokenAt).toISOString(); return v; }
  }
  if (field.status === "scored") {
    v.verdict = (sig.runningTools > 0 || sig.activeRuns > 0 || sig.pendingInputs > 0 || !v.quiet) ? "scored-active" : "closed";
    return v;
  }
  if (sig.runningTools > 0 || sig.activeRuns > 0) v.verdict = "running";
  else if (sig.pendingInputs > 0) v.verdict = "queued-input";
  else if (!v.quiet) v.verdict = field.status === "created" ? "preparing" : "active-recent";
  else if (terminalState === "delivered") v.verdict = v.lastOutcome === "completed" ? "finished" : `finished-outcome-${v.lastOutcome ?? "unknown"}`;
  else if (terminalState === "blocked-needs-user") { v.verdict = "blocked"; v.needsUser = v.needsUser ?? `结束检查结果文件 ${terminalHit.file} 里写着 blocked-needs-user`; }
  else if (field.variant === "bare") v.verdict = v.lastOutcome === "completed" ? "finished-bare" : v.lastOutcome === "interrupted" ? "interrupted" : "idle";
  else if (v.lastOutcome === "interrupted") v.verdict = "interrupted";
  else v.verdict = "idle";
  return v;
}

// 需要人处理的程序判断结果
const ACTIONABLE = new Set(["queued-input", "blocked", "interrupted", "idle", "session-not-found", "scored-active", "db-missing", "aborted-needs-analysis", "reactivated"]);

// ---------- 技能身份：版本号、最近一次改动技能目录的提交、有没有未提交的改动 ----------

/** git -C <技能目录> log -1 --format=%H -- .：最近一次改动技能目录的提交，不是整个仓库的最新提交
 *  （别的技能一提交，仓库最新提交就变了，技能内容却没变）。git 不可用时 commit、dirty 都是 null。 */
function skillIdentity(skillPath) {
  const log = spawnSync("git", ["-C", skillPath, "log", "-1", "--format=%H", "--", "."], { encoding: "utf8", timeout: 15_000 });
  const commit = log.status === 0 && log.stdout.trim() ? log.stdout.trim() : null;
  if (!commit) return { commit: null, dirty: null };
  const st = spawnSync("git", ["-C", skillPath, "status", "--porcelain", "--", "."], { encoding: "utf8", timeout: 15_000 });
  return { commit, dirty: st.status === 0 ? st.stdout.trim().length > 0 : null };
}

function resolveSkillVersion(skillPath, variant) {
  if (variant === "bare") return { version: "none", commit: null, dirty: null };
  if (!skillPath || !existsSync(skillPath)) fail(`技能目录不存在：${skillPath}`, 2, ["用 --skill-path 指向要测的技能目录"]);
  let skm;
  try { skm = readFileSync(join(skillPath, "SKILL.md"), "utf8"); }
  catch { fail(`技能目录里读不到 SKILL.md：${skillPath}`, 2, ["用 --skill-path 指向要测的技能目录（里面有 SKILL.md 的那一个）"]); }
  const m = /^version:\s*(.+)$/m.exec(skm);
  if (!m) fail(`技能的 SKILL.md 里没有写 version：${skillPath}`, 2, ["在 SKILL.md 的 frontmatter 里加一行 version: <版本号>"]);
  const { commit, dirty } = skillIdentity(skillPath);
  return { version: m[1].trim(), commit, dirty };
}

/** 技能目录的身份写成给人看的一句话（记录里的值，或者现在的值）。 */
const describeSkill = ({ commit, dirty }) => `提交号 ${commit ? commit.slice(0, 7) : "没有记下"}，${dirty === true ? "有未提交的改动" : dirty === false ? "没有未提交的改动" : "不清楚有没有未提交的改动"}`;

// ---------- 命令实现 ----------

function workspaceOf() {
  const ws = process.env.EVAL_WORKSPACE;
  if (!ws) fail("缺少评测工作区：请设置环境变量 EVAL_WORKSPACE", 2, ["例：export EVAL_WORKSPACE=<评测工作区根目录>"]);
  return resolve(ws);
}
const dbOf = () => process.env.EVAL_DB ?? join(homedir(), ".zcode", "cli", "db", "db.sqlite");

function cmdInit({ flags }) {
  const ws = workspaceOf();
  const p = registryPath(ws);
  if (flags["--repair"] && flags["--resign"]) fail("--repair 和 --resign 不能同时用：先决定是恢复上一版（--repair），还是保留当前内容（--resign）", 2);
  if (flags["--resign"]) {
    const { reg, historical } = readRegistryFile(ws, { skipHashCheck: true });
    failIfHistorical(historical);
    acquireRegistryLock(p);
    try { persistRegistry(ws, reg, { backup: false }); } finally { rmSync(`${p}.lock`, { recursive: true, force: true }); }
    okOut({ registry: p, resigned: true, contentHash: reg.contentHash, note: "校验码已按当前内容重新计算" });
    return;
  }
  if (existsSync(p)) {
    if (flags["--repair"]) {
      const bak = `${p}.bak`;
      if (!existsSync(bak)) fail("没有可用的备份文件（.bak）", 1, ["没有备份时只能手工修正 JSON，再执行 skill-optimize init --resign"]);
      // 备份是旧版记录时不自动恢复成旧版：恢复动作本身是一次写入，先把备份迁到 v4（或手工恢复后跑 migrate-v4）
      let bakReg;
      try { bakReg = JSON.parse(readFileSync(bak, "utf8")); }
      catch { fail(`备份文件损坏，不是合法的 JSON：${bak}`, 1, ["换用更早的备份，或手工修正后再执行"]); }
      if (typeof bakReg?.schemaVersion === "number" && bakReg.schemaVersion < SCHEMA_VERSION) {
        fail(`备份文件（${bak}）是旧版记录（v${bakReg.schemaVersion}）`, 1, [
          `手工把备份复制回 ${p}，再执行 skill-optimize migrate-v4 完成迁移`,
        ]);
      }
      copyFileSync(bak, p);
      loadRegistry(ws);
      okOut({ repaired: p, from: bak });
      return;
    }
    const { reg, historical } = readRegistryFile(ws);
    okOut({
      registry: p, schemaVersion: reg.schemaVersion, historical,
      note: historical
        ? `已存在，未改动。这是旧版记录（v${reg.schemaVersion}），只能读；写操作先跑 skill-optimize migrate-v4`
        : "已存在，未改动（文件损坏用 skill-optimize init --repair；手改过内容用 skill-optimize init --resign）",
    });
    return;
  }
  acquireRegistryLock(p);
  try {
    persistRegistry(ws, {
      schemaVersion: SCHEMA_VERSION, revision: 0, coordinator: null, stableCommit: UNKNOWN,
      goal: null, iterations: [], workspace: ws, scorerModel: null, lastSeenRubricCommit: null,
      parallelCap: PARALLEL_CAP, baselines: emptyBaselines(), fields: [],
    }, { bumpRevision: false });
  } finally { rmSync(`${p}.lock`, { recursive: true, force: true }); }
  okOut({ registry: p, created: true, schemaVersion: SCHEMA_VERSION });
}

/** 解析 --baseline 的值：<级别>=<净耗时小时>,<输出token>,<输入token>。写法不对退出 2。 */
function parseBaseline(spec) {
  const help = ["写法：<级别>=<净耗时小时>,<输出token>,<输入token>；级别只能是 a、b、c；三个数都必须大于 0", "例：skill-optimize config --baseline a=3.42,1086961,219000000"];
  const eq = spec.indexOf("=");
  const level = eq === -1 ? "" : spec.slice(0, eq);
  const parts = eq === -1 ? [] : spec.slice(eq + 1).split(",").map((s) => s.trim());
  if (!LEVELS.includes(level) || parts.length !== 3) fail(`--baseline 的写法不对：${spec}`, 2, help);
  const nums = parts.map((s) => (/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s) && Number(s) > 0 ? Number(s) : null));
  if (nums.some((n) => n === null)) fail(`--baseline 的三个数都必须是大于 0 的数：${spec}`, 2, help);
  return [level, { netHours: nums[0], outputTokens: nums[1], inputTokens: nums[2] }];
}

function cmdConfig({ flags }) {
  const ws = workspaceOf();
  const hasChanges = flags["--scorer-model"] !== undefined || flags["--last-seen-scoring-commit"] !== undefined
    || flags["--parallel-cap"] !== undefined || (flags["--baseline"] ?? []).length > 0;
  if (!hasChanges) {
    const reg = loadRegistry(ws);
    okOut({ scorerModel: reg.scorerModel, lastSeenRubricCommit: reg.lastSeenRubricCommit, parallelCap: reg.parallelCap ?? PARALLEL_CAP, baselines: reg.baselines });
    return;
  }
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const applied = {};
    for (const [flag, key] of [["--scorer-model", "scorerModel"], ["--last-seen-scoring-commit", "lastSeenRubricCommit"], ["--parallel-cap", "parallelCap"]]) {
      if (flags[flag] !== undefined) { reg[key] = flags[flag]; applied[key] = flags[flag]; }
    }
    reg.baselines = { ...emptyBaselines(), ...(reg.baselines ?? {}) };
    for (const spec of flags["--baseline"] ?? []) {
      const [level, baseline] = parseBaseline(spec);
      // 基准来源标记：config 写入的记 "config"；迁移来的旧基准是 "unknown"（不知道出处，不能当合格来源）
      reg.baselines[level] = { ...baseline, source: "config" };
      (applied.baselines ??= {})[level] = reg.baselines[level];
    }
    return { scorerModel: reg.scorerModel, lastSeenRubricCommit: reg.lastSeenRubricCommit, parallelCap: reg.parallelCap ?? PARALLEL_CAP, baselines: reg.baselines, applied };
  });
  okOut(out);
}

function cmdAdd({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  // 技能类型是实验设计时定下的变量：记录之后不改；中途转 full 的事实用 --note 记下
  const level = flags["--level"];
  const type = flags["--type"];
  const batch = flags["--batch"];
  const session = flags["--session"];
  const brief = flags["--brief"];
  if (!name) fail("缺少评测名", 2, ["skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --host-model <模型> [--brief <评测说明>]"]);
  if (!FIELD_NAME_RE.test(name)) fail(`评测名不合法：${name}`, 2, ["模板 eval-<级别>-<模型短名>-<技能标识>-<yyyymmdd>-r<N>（和 start-eval.sh 用同一条规则）"]);
  if (!level || !LEVELS.includes(level)) fail("--level 必须是 a|b|c", 2);
  if (level !== name.match(/^eval-([abc])-/)?.[1]) fail(`--level ${level} 和评测名里的级别字母不一致`, 2);
  if (!type || !TYPES.includes(type)) fail("--type 必须是 bare|core|full", 2);
  if (!batch) fail("缺少 --batch <批次号>（同一批的评测用同一个批次号）", 2);
  if (session !== undefined && !SESSION_ID_RE.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2);
  if (type !== "bare" && (!brief || !brief.trim() || brief.trim().length < 4)) fail("技能类型不是 bare 的评测必须带 --brief <评测说明>（写明这次测什么、技能是哪个版本、预期看到什么结果）", 2);
  const identity = join(ws, name, "eval-session.json");
  if (!existsSync(join(ws, name)) || !existsSync(identity)) fail(`评测的工作目录或身份文件不存在：${identity}`, 1, [`先用 <评测工作区>/scripts/start-eval.sh ${name} 新建评测（唯一入口）`]);
  let ident;
  try { ident = JSON.parse(readFileSync(identity, "utf8")); }
  catch { fail(`身份文件不是合法的 JSON：${identity}`, 1, ["检查 eval-session.json 的内容"]); }
  if (ident.level !== level || (type === "bare") !== (ident.skill === "bare")) {
    fail(`身份文件和参数对不上（eval-session.json 里写的是 level=${ident.level}, skill=${ident.skill}）`, 1, ["核对 --level、--type 和新建评测时用的参数一致"]);
  }
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    if (findField(reg, name)) fail(`这个评测已经记录过：${name}`, 1, ["改属性用 skill-optimize set"]);
    const skillPath = type === "bare" ? null : (flags["--skill-path"] ?? join(homedir(), ".agents", "skills", "tree-plant"));
    const { version, commit, dirty } = resolveSkillVersion(skillPath, type);
    // 评测会话读的是工作区里的技能文件：有未提交的改动，记下的提交号就对不上它实际读到的内容
    if (dirty === true) fail(`技能目录有未提交的改动：${skillPath}`, 1, ["先把技能目录的改动提交或还原，再重新执行 skill-optimize add"]);
    const hostModel = flags["--host-model"];
    if (!hostModel) fail("缺少 --host-model <模型>", 2, ["新建评测会话时用的模型"]);
    const field = migrateField({
      name, batch, level, variant: type, sessionId: session ?? null,
      skillPath, skillRef: type === "bare" ? "bare" : `v${version} (${(commit ?? UNKNOWN).slice(0, 7)})`,
      skillVersion: version, skillCommit: commit, skillDirty: dirty, hostModel,
      definitionCard: type === "bare" ? "裸跑对照：不用技能" : brief.trim(),
      status: "created",
    });
    reg.fields.push(field);
    return {
      added: name, batch, status: field.status, skillVersion: version, skillCommit: commit, skillDirty: dirty,
      note: commit ? null : "技能目录不在 git 仓库里（或者还没有提交过），提交号没能记下；确认评测结束时就没法核对技能内容有没有变过",
    };
  });
  okOut(out);
}

const TRANSITIONS = {
  created: ["dispatched", "archived", "superseded"],
  dispatched: ["running", "archived", "superseded"],
  running: ["terminal", "archived", "superseded"],
  terminal: ["scored", "archived", "superseded"],
  scored: ["archived", "superseded"],
  archived: [],
  superseded: [],
};

/** 评分清单的名字：给了 --batch 就用它；没给就是 <批次号>-<等级>。 */
const manifestNameOf = (field, override) => override ?? `${field.batch}-${field.level}`;

function cmdSet({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  // 本命令不提供改技能类型的参数：类型在新建评测时定下，之后不改。
  if (!name) fail("缺少评测名", 2, ["skill-optimize set <评测名> [--status <状态>] [--note <说明>] [--needs-user <说明>] [--session <新会话id>] [--brief <新评测说明>] [--score <分数>] [--analysis <分析文档路径>] [--batch <评分清单名>] [--settled <说明>]"]);
  const status = flags["--status"];
  const note = flags["--note"];
  const needsUser = flags["--needs-user"];
  const session = flags["--session"];
  const brief = flags["--brief"];
  const score = flags["--score"];
  const analysis = flags["--analysis"];
  const batch = flags["--batch"];
  const settled = flags["--settled"];
  const changes = { status, note, needsUser, session, brief, score, analysis, batch, settled };
  if (Object.values(changes).every((x) => x === undefined)) fail("没有给任何要改的内容（--status/--note/--needs-user/--session/--brief/--score/--analysis/--batch/--settled 至少给一个）", 2);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    let newStatus = null;
    if (status !== undefined) {
      if (typeof status !== "string" || !Object.hasOwn(TRANSITIONS, status)) fail(`不认识的状态：${status}`, 2, [`可以写：${Object.keys(TRANSITIONS).join(" / ")}`]);
      if (status !== field.status && !TRANSITIONS[field.status].includes(status)) {
        fail(`状态不能从 ${field.status} 直接改成 ${status}`, 1, [`从 ${field.status} 可以改成：${TRANSITIONS[field.status].join(" / ") || "没有（这是最后的状态）"}`]);
      }
      if ((status === "archived" || status === "superseded") && !note) fail(`${status} 必须带 --note <原因>`);
      newStatus = status;
    }
    if (brief !== undefined && (!brief || !brief.trim())) fail("--brief 不能是空的", 2);
    if (session !== undefined && !SESSION_ID_RE.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2);
    if (score !== undefined && !/^-?\d+(\.\d+)?$/.test(score.trim())) fail("--score 必须是数字，例如 9.5", 2);
    let analysisFile = null;
    if (analysis !== undefined) {
      if (!field.aborted) fail(`这条评测不是被 abort 终止的，用不着分析文档：${name}`, 1, ["--analysis 只用于被 skill-optimize abort 终止的评测"]);
      analysisFile = resolve(ws, analysis);
      let isFile = false;
      try { isFile = statSync(analysisFile).isFile(); } catch { isFile = false; }
      if (!isFile) fail(`分析文档不存在：${analysisFile}`, 1, ["路径按评测工作区根目录解析；确认文档已经写好后再执行"]);
    }
    if (settled !== undefined && !settled.trim()) fail("--settled 后面要写说明", 2, ['例：--settled "已中断，是它之前启动的后台命令把它叫醒的"']);
    const onlyStatus = [note, needsUser, session, brief, score, analysis, batch, settled].every((x) => x === undefined);
    if (newStatus !== null && newStatus === field.status && onlyStatus) {
      return { __noop: { field: name, status: field.status, idempotent: true, note: "状态已经是这样，也没有别的要改" } };
    }
    const wasScored = field.status === "scored";
    const now = new Date().toISOString();
    if (newStatus === "dispatched") field.dispatchedAt = now;
    if (newStatus === "terminal") field.terminalAt = now;
    // 已经是 scored 的评测，只有明确给了 --batch 才改清单名，免得把手工起的名字冲掉
    if (newStatus === "scored" && (batch !== undefined || !wasScored)) field.scoredBatch = manifestNameOf(field, batch);
    if (newStatus !== null) field.status = newStatus;
    if (brief !== undefined) field.definitionCard = brief.trim();
    if (needsUser !== undefined) field.needsUser = needsUser === "" ? null : needsUser;
    if (session !== undefined) {
      field.sessionIds = [...new Set([...(field.sessionIds ?? []), session])];
      field.sessionId = session;
    }
    if (score !== undefined) field.score = Number(score);
    if (analysisFile !== null) field.aborted.analysis = analysisFile;
    // 记下「宣布结束之后又被叫醒」已经处理：之后只看这个时间之后的活动
    if (settled !== undefined) {
      field.settledAt = now;
      field.notes.push({ at: now, note: `宣布结束之后又被叫醒，已处理：${settled.trim()}` });
    }
    if (note !== undefined) field.notes.push({ at: now, note });
    let scored = null;
    if (newStatus === "scored") {
      // 评分时重新算一次耗时并存进记录
      field.cost = costOf(db, field.sessionId ?? "");
      const budget = budgetOf(reg, field, field.cost);
      const base = field.variant === "bare" ? null : baselineOf(reg, field.level);
      const below = field.excluded || field.aborted || !field.cost || !base ? [] : COST_KEYS.filter((k) => field.cost[k] < base[k]);
      scored = { cost: field.cost, budget, ...(below.length > 0 ? { belowBaseline: below } : {}) };
    }
    return {
      field: name, status: field.status, needsUser: field.needsUser, sessionIds: field.sessionIds, scoredBatch: field.scoredBatch,
      ...(scored ?? {}),
      ...(score !== undefined ? { score: field.score } : {}),
      ...(analysisFile !== null ? { analysis: field.aborted.analysis } : {}),
      ...(settled !== undefined ? { settledAt: field.settledAt } : {}),
    };
  });
  okOut(out);
}

function cmdShow({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  if (!name) fail("缺少评测名", 2);
  const field = findField(loadRegistry(ws), name);
  if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
  okOut(field);
}

function cmdExclude({ flags, positional }) {
  const [name] = positional;
  const note = flags["--note"];
  const ws = workspaceOf();
  if (!name || !note) fail("用法: skill-optimize exclude <评测名> --note <原因>", 2);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    const now = new Date().toISOString();
    field.excluded = true;
    field.excludedAt = now;
    field.notes.push({ at: now, note: `排除：${note}` });
    return { field: name, excluded: true, excludedAt: now, note: "这个评测不计入证据，也不能评分；评分目录里要不要写明这次排除，由负责修改评分标准的子代理处理" };
  });
  okOut(out);
}

function cmdAbort({ flags, positional }) {
  const [name] = positional;
  const note = flags["--note"];
  const ws = workspaceOf();
  if (!name || !note) fail("用法: skill-optimize abort <评测名> --note <原因>", 2);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    // 重复 abort 不改动：免得把已经填好的分析文档路径清掉
    if (field.aborted) return { __noop: { field: name, aborted: true, already: true, note: "这条评测之前已经 abort 过，记录未改动" } };
    const now = new Date().toISOString();
    field.aborted = { at: now, reason: "timeout", analysis: null };
    field.excluded = true;
    field.excludedAt = now;
    field.notes.push({ at: now, note: `超时终止：${note}` });
    return { field: name, aborted: true, excluded: true, abortedAt: now, next: "写好分析文档后，用 skill-optimize set <评测名> --analysis <文档路径> 记下它的路径" };
  });
  okOut(out);
}

/** dispatch 检查里只读不改的部分。verify-dispatch 也用它。 */
function dispatchGate(reg, field, db, cap) {
  const blockers = [];
  if (!field.definitionCard || !field.definitionCard.trim()) blockers.push("缺评测说明——用 skill-optimize set <评测名> --brief <一句话说明> 补上（写明这次测什么、技能是哪个版本、预期看到什么结果）");
  if (!field.sessionId) blockers.push("缺会话 id——建好评测会话后，用 skill-optimize set <评测名> --session <会话id> 补上");
  if (field.variant !== "bare" && !baselineOf(reg, field.level)) {
    blockers.push(`等级 ${field.level} 还没有配置耗时和 token 基准——先配置该等级基准（skill-optimize config --baseline ${field.level}=<净耗时小时>,<输出token>,<输入token>）`);
  }
  const previousBatches = {};
  for (const f of reg.fields) {
    if (f.name === field.name || !f.batch || f.batch === field.batch) continue;
    (previousBatches[f.batch] ??= []).push(f);
  }
  for (const [b, fs] of Object.entries(previousBatches)) {
    const open = fs.filter((f) => !["scored", "archived", "superseded"].includes(f.status) && !f.excluded);
    if (open.length > 0) blockers.push(`上一批次 ${b} 未评完（${open.map((f) => `${f.name}:${f.status}`).join("、")}）——上一批全部 scored / archived（或者已排除）才放行新批次`);
  }
  const sameBatchOpen = reg.fields.filter((f) => f.batch === field.batch && f.name !== field.name && !["scored", "archived", "superseded"].includes(f.status) && !f.excluded).length;
  if (sameBatchOpen + 1 > cap) blockers.push(`批次 ${field.batch} 同时在跑的评测将达到 ${sameBatchOpen + 1} 个，超过并行上限 ${cap}（调整用 skill-optimize config --parallel-cap <n>）`);
  if (field.sessionId && dbExists(db)) {
    const sig = treeSignals(db, field.sessionId);
    if (!sig.found) blockers.push("会话在会话数据库里不存在——核对 skill-optimize set --session 是不是写错了");
  }
  return blockers;
}

function cmdDispatch({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    if (field.status !== "created") fail(`状态是 ${field.status}，只有 created 的评测可以启动`, 1);
    const cap = Number(reg.parallelCap) || PARALLEL_CAP;
    const blockers = dispatchGate(reg, field, db, cap);
    if (blockers.length > 0) fail("启动前检查没有通过（评测记录未改动）", 1, blockers);
    field.status = "dispatched";
    field.dispatchedAt = new Date().toISOString();
    return { field: name, status: "dispatched", next: ["评测会话的第一轮回复写进会话数据库之后，跑 experiment-preflight --session；随后起一个 zsession-wait 后台等待任务"] };
  });
  okOut(out);
}

function cmdVerifyDispatch({ flags }) {
  const ws = workspaceOf();
  const db = dbOf();
  const batch = flags["--batch"];
  if (!batch) fail("缺少 --batch <批次号>", 2);
  const level = flags["--level"];
  const type = flags["--type"] ?? (level === undefined ? "bare" : "core");
  if (level !== undefined && !LEVELS.includes(level)) fail(`--level 只能是 ${LEVELS.join("、")}`, 2);
  if (!TYPES.includes(type)) fail(`--type 只能是 ${TYPES.join("、")}`, 2);
  const reg = loadRegistry(ws);
  const cap = Number(reg.parallelCap) || PARALLEL_CAP;
  // 预检用一个虚构的评测代入检查。会话还没建，所以「缺会话 id」「会话不存在」这两项和本命令无关，跳过
  const probe = migrateField({ name: `eval-${level ?? "a"}-probe-${batch}`, batch, level: level ?? "a", variant: type, definitionCard: "probe", sessionId: null });
  const notAboutBatch = (b) => b.startsWith("缺会话 id") || b.includes("会话在会话数据库里不存在");
  const blockers = dispatchGate(reg, probe, db, cap).filter((b) => !notAboutBatch(b));
  okOut({
    batch, level: level ?? null, type, canDispatch: blockers.length === 0, blockers,
    note: level === undefined
      ? "没有给 --level，所以没有检查任何等级的基准；要检查某个等级的基准，加 --level a|b|c"
      : "本命令只读，不改评测记录；真正启动用 skill-optimize dispatch <评测名>",
  });
  if (blockers.length > 0) process.exitCode = 1;
}

/** close 检查里只读不改的部分。 */
function closeGate(field, dbPath, ws, quietMs) {
  const v = verdictOf(field, dbPath, ws, quietMs);
  const checks = [];
  checks.push({ check: "会话存在，并且已经一段时间没有活动", ok: !["session-not-found", "db-missing"].includes(v.verdict) && v.quiet === true, detail: { verdict: v.verdict, quiet: v.quiet } });
  checks.push({ check: "会话和它派出的全部子会话都没有在途的工具调用、评分流程和排队消息", ok: !["running", "queued-input"].includes(v.verdict), detail: { runningToolsStale: v.runningToolsStale } });
  const terminalOk = field.variant === "bare" ? v.verdict === "finished-bare" : v.terminalState === "delivered";
  checks.push({
    check: field.variant === "bare" ? "bare 评测：会话的结果是 completed" : "结束检查结果文件是通过（评测工作目录里 .run/finish.json 或 .run/harvest.json 任一）",
    ok: terminalOk,
    detail: { terminalFile: v.terminalFile, terminalState: v.terminalState, ...(v.chainUpgrade ? { chainUpgrade: true, chainNote: v.chainNote } : {}), outcome: v.lastOutcome },
  });
  checks.push({ check: "会话的结果是 completed（interrupted / error 的评测不能评分）", ok: v.lastOutcome === "completed", detail: { outcome: v.lastOutcome } });
  const git = spawnSync("git", ["-C", join(ws, field.name), "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  const dirty = git.status === 0 ? git.stdout.split("\n").filter((l) => l.length > 0).length : null;
  checks.push({ check: "评测的工作目录没有未提交的改动（dirty=0）", ok: dirty === 0, detail: { dirty } });
  // 评测跑到一半技能内容变了，这次的结果和别的评测就不是同一版技能，不能放在一起比
  const skillNow = field.variant === "bare" ? null : (field.skillPath ? skillIdentity(field.skillPath) : { commit: null, dirty: null });
  if (skillNow) {
    const same = skillNow.commit === field.skillCommit && skillNow.dirty === field.skillDirty;
    checks.push({
      check: "技能内容没变过（技能目录最近一次改动的提交、有没有未提交的改动，都和记录里的一致）",
      ok: same,
      ...(same ? { detail: { skillCommit: field.skillCommit, skillDirty: field.skillDirty } } : {}),
      ...(!same ? { message: `记录里是${describeSkill({ commit: field.skillCommit, dirty: field.skillDirty })}，现在是${describeSkill(skillNow)}。这次评测跑到一半技能内容变了。确认这次变化不影响结果（例如只改了文档里的用词），用 skill-optimize close <评测名> --accept-skill-change "<理由>" 放行，理由会记进评测记录；否则用 skill-optimize exclude <评测名> --note "<原因>" 排除` } : {}),
    });
  }
  return { checks, v, skillNow, allOk: checks.every((c) => c.ok) };
}

function cmdClose({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    if (!["dispatched", "running"].includes(field.status)) fail(`状态是 ${field.status}，只有 dispatched / running 的评测可以确认结束`, 1, ["评分用 skill-optimize score-ready；停用用 skill-optimize set --status archived --note <原因>"]);
    const quietMs = Number(flags["--quiet-sec"] ?? QUIET_MS_DEFAULT / 1000) * 1000;
    const { checks, v, skillNow, allOk } = closeGate(field, db, ws, quietMs);
    const isSkillCheck = (c) => c.check.startsWith("技能内容没变过");
    const failed = checks.filter((c) => !c.ok);
    const skillChanged = failed.some(isSkillCheck);
    const accept = flags["--accept-skill-change"];
    if (accept !== undefined && !accept.trim()) fail("--accept-skill-change 后面要写理由", 2, ['例：--accept-skill-change "只改了文档里的用词"']);
    // 只有「技能内容没变过」这一项没过、并且写明了放行理由，才放行。别的检查没过，一律不放行。
    if (failed.some((c) => !isSkillCheck(c)) || (skillChanged && accept === undefined)) {
      fail("结束检查没有通过（评测记录未改动）", 1, failed.map((c) => `${c.check} —— ${c.message ?? JSON.stringify(c.detail)}`).concat(["不确定评测是否真的停下时，先用 zsession-wait 确认，再重试"]));
    }
    const cost = costOf(db, field.sessionId ?? "");
    const now = new Date().toISOString();
    if (skillChanged) {
      field.skillChangeAccepted = { at: now, reason: accept.trim(), registeredCommit: field.skillCommit, currentCommit: skillNow?.commit ?? null };
      field.notes.push({ at: now, note: `技能内容在评测期间变过，确认不影响结果后放行：${accept.trim()}` });
    }
    field.status = "terminal";
    field.terminalAt = now;
    field.cost = cost;
    // 实际流程在确认结束时按结果文件记下（v4）：core 记录交出 full 结果文件记成 upgraded
    if (v.terminalVariant) field.actualPath = v.terminalVariant;
    if (v.needsUser && !field.needsUser) field.needsUser = v.needsUser;
    return {
      field: name, status: "terminal", needsUser: field.needsUser, childCount: v.childCount,
      terminalFile: v.terminalFile, actualPath: field.actualPath, cost, budget: budgetOf(reg, field, cost),
      ...(skillChanged ? { skillChangeAccepted: field.skillChangeAccepted } : {}),
      ...(v.chainUpgrade ? { chainUpgrade: true, chainNote: v.chainNote } : {}),
    };
  });
  okOut(out);
}

function cmdScoreReady({ flags, positional }) {
  const names = positional;
  const ws = workspaceOf();
  const db = dbOf();
  const rubric = join(ws, "rubric");
  if (names.length === 0) fail("缺少评测名（可以写多个；同批次、同等级、同技能类型的评测合成一份评分清单）", 2);
  const reg = loadRegistry(ws);
  const fields = names.map((n) => {
    const f = findField(reg, n);
    if (!f) fail(`评测没有记录：${n}`, 1, fieldMissing(n));
    return f;
  });
  const blockers = [];
  for (const f of fields) {
    if (f.excluded) blockers.push(`${f.name} 已被排除（skill-optimize exclude 或 abort），不计入证据`);
    if (f.status !== "terminal") blockers.push(`${f.name} 的状态是 ${f.status}（评分要求 terminal——先执行 skill-optimize close）`);
    const v = verdictOf(f, db, ws);
    if (!["finished", "finished-bare"].includes(v.verdict)) blockers.push(`${f.name} 的程序判断结果是 ${v.verdict}（评分要求 finished / finished-bare）`);
  }
  if (new Set(fields.map((f) => f.batch)).size > 1 || new Set(fields.map((f) => f.level)).size > 1 || new Set(fields.map((f) => f.variant)).size > 1) {
    blockers.push("一份评分清单只能放同批次、同等级、同技能类型的评测");
  }
  if (!fields[0].batch && flags["--batch"] === undefined) fail("这条评测没有批次号，清单名没法自动生成：请加 --batch <评分清单名>", 2);
  const batch = manifestNameOf(fields[0], flags["--batch"]);
  const runs = spawnSync("sqlite3", ["-readonly", db,
    `select count(*) from dwf_run where cwd = '${sessEsc(rubric)}' and status in ('pending','running');`], { encoding: "utf8", timeout: 15_000 });
  const activeRuns = Number((runs.stdout || "0").trim());
  if (activeRuns > 0 && !flags["--allow-parallel"]) {
    blockers.push(`评分目录里有 ${activeRuns} 个正在跑的评分流程——确认要同时评两批时，加 --allow-parallel <理由>`);
  }
  const manifestPath = join(rubric, "scores", "experiments", `${batch}.json`);
  if (existsSync(manifestPath) && !flags["--force"]) {
    blockers.push(`清单已经存在：${manifestPath}——确实是要重跑（上一次失败、没有评分记录）时加 --force`);
  }
  if (!reg.scorerModel) blockers.push("没有配置评分用的模型——skill-optimize config --scorer-model <模型>");
  const warnings = [];
  const dirty = spawnSync("git", ["-C", rubric, "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  if (dirty.status !== 0) warnings.push("评分目录不是 git 仓库，或者读不了——之后没法在里面提交评分记录");
  else {
    const n = dirty.stdout.split("\n").filter((l) => l.length > 0).length;
    if (n > 0) warnings.push(`评分目录里有 ${n} 个未提交的改动（可能是别人留下的，或者往期留下的）——提交评分记录时只暂存这一批的文件，不要整个目录一起暂存`);
  }
  if (blockers.length > 0) fail("评分前检查没有通过", 1, blockers);
  const bare = fields[0].variant === "bare";
  const skillVersionSpec = bare ? "none" : `tree-plant ${fields[0].skillVersion}${fields[0].skillCommit ? ` (${fields[0].skillCommit.slice(0, 7)})` : ""}`;
  const specs = fields.map((f) => `${f.name}=${f.sessionId}:${f.level}:${f.variant}:${skillVersionSpec}`);
  okOut({
    batch, ok: true, manifest: manifestPath, warnings,
    steps: [
      `cd ${rubric} && node experiment-manifest-from-sessions.mjs ${batch} ${db} ${specs.map((s) => `"${s}"`).join(" ")}${flags["--force"] ? " --force" : ""}`,
      `cd ${rubric} && node experiment-analysis.mjs validate scores/experiments/${batch}.json`,
      `cd ${rubric} && node experiment-preflight.mjs scores/experiments/${batch}.json`,
      `CreateWorkflow: path=<rubric>/.zcode/workflows/skill-optimization-round.dwf.ts, args={manifest:"${manifestPath}", finalize:true, analyze:true}, subagent_model:"${reg.scorerModel}"`,
    ],
    note: "评分清单生成之后到评分流程结束之前，不往评分目录提交任何改动（清单里记着生成时的提交号，评分程序启动时会核对）",
  });
}

function cmdStatus({ flags }) {
  const ws = workspaceOf();
  const db = dbOf();
  const reg = loadRegistry(ws);
  const rows = reg.fields.map((f) => {
    const v = verdictOf(f, db, ws);
    const cost = costOfField(f, db);
    return { ...v, cost, budget: budgetOf(reg, f, cost) };
  });
  // 结束检查通过了、但会话结果不是 completed 的评测（finished-outcome-…）不能评分，也要人处理
  const needsAction = (r) => ACTIONABLE.has(r.verdict) || r.verdict.startsWith("finished-outcome-");
  // 超线只对还没评完的评测报。已评分、已停用、被排除的评测，超线的数据只展示，不再要求处理。
  const stillOpen = (r) => !r.excluded && OPEN_STATUSES.has(r.registry);
  const actionable = rows.filter(needsAction);
  const overBaseline = rows.filter((r) => stillOpen(r) && r.budget?.level === "over-baseline").map((r) => `${r.field}(${r.budget.level})`);
  const over120 = rows.filter((r) => stillOpen(r) && r.budget?.level === "over-120").map((r) => `${r.field}(${r.budget.level})`);
  const abortedNeedAnalysis = rows.filter((r) => r.verdict === "aborted-needs-analysis").map((r) => `${r.field}(${r.verdict})`);
  const reactivated = rows.filter((r) => r.verdict === "reactivated").map((r) => `${r.field}(${r.verdict})`);
  const finishedAwaitingClose = rows.filter((r) => ["dispatched", "running"].includes(r.registry) && ["finished", "finished-bare"].includes(r.verdict)).length;
  const summary = {
    total: rows.length,
    inFlight: rows.filter((r) => ["running", "queued-input", "preparing", "active-recent"].includes(r.verdict)).length,
    finishedAwaitingClose,
    blocked: rows.filter((r) => r.verdict === "blocked").length,
    actionableCount: actionable.length,
    actionable: actionable.map((r) => `${r.field}(${r.verdict})`),
    overBaseline,
    over120,
    abortedNeedAnalysis,
    reactivated,
    closed: rows.filter((r) => r.verdict === "closed").length,
    normal: actionable.length === 0 && finishedAwaitingClose === 0 && overBaseline.length === 0 && over120.length === 0 && abortedNeedAnalysis.length === 0 && reactivated.length === 0,
  };
  okOut({ summary, fields: rows, note: "汇报现状只引用本命令此刻的输出；running / active-recent 的评测是否真的停下，用 zsession-wait 再确认" });
}

function cmdVerifyDelivery({ flags, positional }) {
  const [target] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!target) fail("用法: skill-optimize verify-delivery <评测名|会话id>", 2);
  let sessionId = target;
  if (!target.startsWith("sess_")) {
    const field = findField(loadRegistry(ws), target);
    if (!field) fail(`既不是已记录的评测名，也不是会话 id：${target}`, 2);
    if (!field.sessionId) fail(`评测 ${target} 还没有会话 id`, 1);
    sessionId = field.sessionId;
  } else if (!SESSION_ID_RE.test(target)) fail(`会话 id 不合法：${target}`, 2);
  const sig = treeSignals(db, sessionId);
  if (!sig.found) fail(`会话不存在：${sessionId}`, 1, ["核对会话 id；换了会话的话，先用 skill-optimize set --session 更新评测记录"]);
  const r = spawnSync("sqlite3", ["-readonly", db,
    `select json_object('pending', count(*)) from session_input where session_id='${sessEsc(sessionId)}' and status='admitted' and delivery='queue';`],
    { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) fail("会话数据库查询失败", 1, ["用 skill-optimize doctor 检查会话数据库"]);
  const pending = JSON.parse(r.stdout || "{}").pending ?? 0;
  okOut({
    sessionId, queuePending: pending, delivered: pending === 0,
    note: pending === 0
      ? "队列已空，说明消息已经送达；「评测会话已经照着做了」还要读它之后的回复来核对"
      : "还有排着队没送达的消息——排进队列不等于送达；要立刻生效，先打断评测会话当前这一轮再发",
  });
  if (pending !== 0) process.exitCode = 1;
}

function cmdPrompt({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  if (!name) fail("缺少评测名", 2);
  const field = findField(loadRegistry(ws), name);
  if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
  if (!field.definitionCard && field.variant !== "bare") fail(`这条评测还没有评测说明：${name}`, 1, ["用 skill-optimize set <评测名> --brief <一句话说明> 补上"]);
  const tplFile = field.variant === "bare" ? "field-prompt-bare.md" : field.variant === "core" ? "field-prompt-core.md" : "field-prompt-full.md";
  const tpl = readFileSync(join(SKILL_DIR, "templates", tplFile), "utf8");
  // 替换值一律用函数返回：评测说明里可能有 $& 这类特殊写法，不能被当成替换模式
  const rep = (s) => s
    .replaceAll("{{评测名}}", () => field.name)
    .replaceAll("{{级别}}", () => field.level.toUpperCase())
    .replaceAll("{{工作区}}", () => ws)
    .replaceAll("{{题目}}", () => ({ a: "assignments/subagent-workflow/assignment.md", b: "assignments/autoresearch/assignment.md", c: "assignments/memory-system.md" }[field.level]))
    .replaceAll("{{宿主模型}}", () => field.hostModel ?? "")
    .replaceAll("{{评测说明}}", () => field.definitionCard ?? "裸跑对照：不用技能")
    .replaceAll("{{技能引用}}", () => field.skillRef ?? "bare")
    .replaceAll("{{技能版本}}", () => field.skillVersion ?? "unknown")
    .replaceAll("{{技能提交}}", () => field.skillCommit ? field.skillCommit.slice(0, 7) : "unknown");
  const out = rep(tpl);
  const leftover = out.match(/{{[^}]*}}/);
  if (leftover) fail(`模板里有程序不认识的占位符：${leftover[0]}`, 1, ["模板和程序对不上——检查模板文件，或者程序的替换清单"]);
  process.stdout.write(out);
}

function cmdDoctor({ flags }) {
  const ws = workspaceOf();
  const db = dbOf();
  const session = flags["--session"];
  const checks = [];
  const p = registryPath(ws);
  if (!existsSync(p)) checks.push({ check: "评测记录文件", ok: false, detail: `${p} 不存在（先执行 skill-optimize init）` });
  else {
    try { loadRegistry(ws); checks.push({ check: "评测记录文件", ok: true, detail: p }); }
    catch (e) { checks.push({ check: "评测记录文件", ok: false, detail: e.message }); }
  }
  if (!dbExists(db)) checks.push({ check: "会话数据库", ok: false, detail: `${db} 不存在` });
  else {
    const r = spawnSync("sqlite3", ["-readonly", db, "select count(*) from session limit 1;"], { encoding: "utf8", timeout: 15_000 });
    checks.push({ check: "会话数据库查询", ok: r.status === 0, detail: r.status === 0 ? db : (r.stderr || "查询失败") });
  }
  const tpMjs = join(homedir(), ".agents", "skills", "tree-plant", "tree-plant.mjs");
  if (existsSync(tpMjs)) {
    const src = readFileSync(tpMjs, "utf8");
    const conventionOk = Object.values(TERMINAL_FILES).every((f) => src.includes(f.replace(".json", "")));
    checks.push({ check: "结束检查结果文件的文件名和 tree-plant 程序里写的一致", ok: conventionOk, detail: Object.values(TERMINAL_FILES).join(" / ") });
  }
  if (session) {
    const ps = spawnSync("ps", ["aux"], { encoding: "utf8", timeout: 15_000 });
    const mine = ps.status === 0
      ? ps.stdout.split("\n").filter((l) => l.includes("zqw-watch") && l.includes(session) && !l.includes(" grep "))
      : [];
    checks.push({ check: "额度后台等待任务（本会话）", ok: mine.length > 0, detail: mine.length > 0 ? `${mine.length} 个本会话的额度后台等待进程` : "本会话没有额度后台等待任务——有在途评测或者额度紧张时，按 quota-wait 技能挂一个", advisory: true });
  }
  const hardFail = checks.filter((c) => c.ok === false && !c.advisory);
  okOut({ ok: hardFail.length === 0, checks, note: "额度后台等待任务这一项只是提示；没有在途评测时不需要挂" });
  if (hardFail.length > 0) process.exitCode = 1;
}

function positiveNumber(raw, flagName, example) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) fail(`${flagName} 必须是大于 0 的数字`, 2, [`例：${flagName} ${example}`]);
  return n;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** 后台等待一条评测：每隔一段时间重新判断一次，满足退出条件就写一行 JSON 并退出 0。 */
async function cmdWatch({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2, ["skill-optimize watch <评测名> [--interval-min <分钟>] [--max-hours <小时>]"]);
  const intervalMs = (flags["--interval-min"] === undefined ? WATCH_INTERVAL_MIN_DEFAULT : positiveNumber(flags["--interval-min"], "--interval-min", "0.5")) * 60_000;
  const maxMs = (flags["--max-hours"] === undefined ? WATCH_MAX_HOURS_DEFAULT : positiveNumber(flags["--max-hours"], "--max-hours", "8")) * 3_600_000;
  // 收到停止信号直接退出：不输出任何内容，让调用方分得出「等到了」和「被打断」
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(130));
  const startedAt = Date.now();
  for (;;) {
    const reg = loadRegistry(ws);
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    const v = verdictOf(field, db, ws);
    const cost = costOfField(field, db);
    const budget = budgetOf(reg, field, cost);
    const reason = WATCH_EXIT_VERDICTS.has(v.verdict) || v.verdict.startsWith("finished-outcome-") ? v.verdict
      : budget?.level === "over-120" ? "over-120"
      : budget?.level === "over-baseline" ? "over-baseline"
      : Date.now() - startedAt >= maxMs ? "watch-timeout"
      : null;
    if (reason !== null) {
      const out = { run: name, reason, at: new Date().toISOString(), verdict: v.verdict, cost, budget };
      if (field.variant !== "bare" && !baselineOf(reg, field.level)) out.baselineMissing = true;
      writeSync(1, `${JSON.stringify(out)}\n`);
      process.exit(0);
    }
    await sleep(Math.min(intervalMs, Math.max(0, maxMs - (Date.now() - startedAt))));
  }
}

// ---------- v4：迁移、协调写者、目标、回合 ----------

/** 当前会话 id：--coordinator-session 覆盖环境变量 EVAL_SESSION；都没有就是身份不明。 */
const sessionOf = (flags) => flags["--coordinator-session"] ?? process.env.EVAL_SESSION ?? null;

/** 把一条用户裁决原文记进记录（rulings 数组），谁在什么时间凭哪句话改了目标或协调权，可追溯。 */
function recordRuling(reg, { kind, session, text }) {
  (reg.rulings ??= []).push({ at: new Date().toISOString(), kind, session, text });
}

/** goal / iteration / takeover 的写命令都要先过这一关：登记过协调写者，且就是当前会话。 */
function requireCoordinator(reg, flags) {
  const session = sessionOf(flags);
  if (!reg.coordinator || typeof reg.coordinator !== "object" || !reg.coordinator.sessionId) {
    fail("还没有登记协调写者", 1, [
      '先执行：skill-optimize takeover --session <会话id> --user-ruling "<用户裁决原文>"',
      "其他主会话只读（status / show / goal show / iteration status）",
    ]);
  }
  if (!session) {
    fail("当前会话身份不明：写命令要和协调写者核对", 2, [
      "设置环境变量 EVAL_SESSION 为当前主会话 id，或用 --coordinator-session <会话id> 临时声明",
    ]);
  }
  if (reg.coordinator.sessionId !== session) {
    fail(`当前会话不是协调写者：协调写者是 ${reg.coordinator.sessionId}（写者编号 ${reg.coordinator.epoch}），本命令来自 ${session}`, 1, [
      "其他主会话只能读（status / show / goal show / iteration status）",
      '协调权移交：skill-optimize takeover --session <会话id> --user-ruling "<用户裁决原文>"',
    ]);
  }
}

/** migrate-v4：唯一能把旧版记录迁到 v4 的入口。持锁、先备份、再改写。 */
function cmdMigrateV4({ flags }) {
  const ws = workspaceOf();
  const p = registryPath(ws);
  if (!existsSync(p)) fail(`评测记录文件不存在：${p}`, 1, ["旧工作区没有评测记录时，直接 skill-optimize init 建一份 v4 的"]);
  acquireRegistryLock(p);
  try {
    let raw;
    try { raw = JSON.parse(readFileSync(p, "utf8")); }
    catch (e) { fail(`评测记录文件损坏，不是合法的 JSON：${p}（${e.message}）`, 1, [`先核对 ${p}.bak，手工恢复后再执行 migrate-v4`]); }
    if (!raw || !Array.isArray(raw.fields)) fail("评测记录文件结构不对（缺 fields 数组）", 1, ["先恢复成结构完整的记录，再执行 migrate-v4"]);
    if (typeof raw.schemaVersion !== "number") fail("评测记录文件结构不对（schemaVersion 不是数字）", 1);
    if (raw.schemaVersion > SCHEMA_VERSION) {
      fail(`评测记录的 schemaVersion（${raw.schemaVersion}）比本程序认识的（${SCHEMA_VERSION}）新`, 1, ["先升级 skill-optimize（更新 skill-optimize-loop 技能），不要手工改评测记录文件"]);
    }
    if (raw.schemaVersion === SCHEMA_VERSION) {
      okOut({ migrated: false, schemaVersion: SCHEMA_VERSION, revision: Number(raw.revision) || 0, note: "已经是 v4，不用迁移" });
      return;
    }
    if (typeof raw.contentHash === "string" && raw.contentHash !== contentHashOf(raw)) {
      fail("评测记录和校验码对不上：内容被手工改过", 1, [`先核对内容（对照 ${p}.bak），恢复成未改动的记录后再执行 migrate-v4`]);
    }
    // 第一步：原样备份。之后所有保存都不会碰这个文件（save 只写 .bak）
    const bak = `${p}.v3.bak`;
    copyFileSync(p, bak);
    // 第二步：迁移。缺失的新事实一律 unknown / historical，不默认有效
    const reg = { ...raw };
    reg.schemaVersion = SCHEMA_VERSION;
    reg.revision = 0;
    reg.coordinator = null;
    reg.stableCommit = UNKNOWN;
    reg.goal = null;
    reg.iterations = [];
    reg.baselines = { ...emptyBaselines(), ...(raw.baselines ?? {}) };
    for (const level of LEVELS) {
      const b = reg.baselines[level];
      if (b && typeof b === "object" && b.source === undefined) reg.baselines[level] = { ...b, source: UNKNOWN };
    }
    reg.fields = raw.fields.map((f) => ({
      ...migrateField(f),
      actualPath: UNKNOWN,
      capSet: UNKNOWN,
      historical: true,
    }));
    persistRegistry(ws, reg, { bumpRevision: false });
    okOut({
      migrated: true, from: raw.schemaVersion, schemaVersion: SCHEMA_VERSION, revision: 0,
      backup: bak, fields: reg.fields.length, iterations: 0, goal: null, stableCommit: UNKNOWN, coordinator: null,
      next: [
        "v4 记录还没有协调写者：skill-optimize takeover --session <会话id> --user-ruling \"<用户裁决原文>\"",
        "旧评测是历史材料（historical），逐项核实之前不算目标或基准证据",
      ],
    });
  } finally {
    rmSync(`${p}.lock`, { recursive: true, force: true });
  }
}

function cmdTakeover({ flags }) {
  const ws = workspaceOf();
  const session = flags["--session"];
  const ruling = flags["--user-ruling"];
  if (session === undefined || !SESSION_ID_RE.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2, ['skill-optimize takeover --session <会话id> --user-ruling "<用户裁决原文>"']);
  if (ruling === undefined || !ruling.trim()) fail("缺少 --user-ruling：协调权移交必须记下用户裁决原文", 2, ['例：--user-ruling "原会话已丢失，改由本会话继续协调"']);
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const previous = reg.coordinator ?? null;
    const epoch = (Number(previous?.epoch) || 0) + 1;
    reg.coordinator = { sessionId: session, epoch };
    recordRuling(reg, { kind: "takeover", session, text: ruling.trim() });
    return {
      takeover: true, coordinator: reg.coordinator, previous,
      note: "从现在起只有这个会话能写目标和回合；旧会话的写命令会被拒绝",
    };
  });
  okOut(out);
}

// ---------- goal：目标字段与进度 ----------

const GOAL_SET_USAGE = [
  "用法: skill-optimize goal set <字段> <值> --user-ruling \"<用户裁决原文>\"",
  `字段：${["targetScore", "levelOrder", "requiredCombinations", "qualityFirst", "benchmarkModel", "benchmarkSubagent", "scoringModel", "analysisSubagent", "implementationSubagent", "costPolicy"].join(" / ")}`,
  '例：goal set targetScore 9.5 --user-ruling "目标分数 9.5，B、C 优先"',
  '例：goal set requiredCombinations \'[{"level":"b","path":"core","minValidRuns":1,"countsTowardFinal":true}]\' --user-ruling "<原文>"',
];

const parseJsonArg = (value, what, example) => {
  let parsed;
  try { parsed = JSON.parse(value); }
  catch (e) { fail(`${what} 要是合法的 JSON：${e.message}`, 2, [`例：${example}`]); }
  return parsed;
};

const nonEmptyString = (value, field) => {
  if (typeof value !== "string" || !value.trim()) fail(`目标字段 ${field} 要是非空字符串`, 2, GOAL_SET_USAGE);
  return value.trim();
};

/** 目标字段的解析和校验。程序不猜内容：写什么就是什么，只挡写法错误。 */
const GOAL_FIELD_SPECS = {
  targetScore: { kind: "number", parse: (v) => {
    if (!/^\d+(\.\d+)?$/.test(String(v).trim()) || !(Number(v) > 0)) fail("targetScore 要是大于 0 的数字，例如 9.5", 2, GOAL_SET_USAGE);
    return Number(v);
  } },
  levelOrder: { kind: "json", parse: (v) => {
    const arr = parseJsonArg(v, "levelOrder", 'goal set levelOrder \'["b","c","a"]\' --user-ruling "<原文>"');
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every((x) => LEVELS.includes(x))) {
      fail("levelOrder 要是非空的 JSON 数组，元素是调优顺序里的等级（a、b、c）", 2, GOAL_SET_USAGE);
    }
    return arr;
  } },
  requiredCombinations: { kind: "json", parse: (v) => {
    const arr = parseJsonArg(v, "requiredCombinations", 'goal set requiredCombinations \'[{"level":"b","path":"core","minValidRuns":1}]\' --user-ruling "<原文>"');
    if (!Array.isArray(arr) || arr.length === 0) fail("requiredCombinations 要是非空的 JSON 数组", 2, GOAL_SET_USAGE);
    for (const [i, c] of arr.entries()) {
      const where = `requiredCombinations[${i}]`;
      if (!c || typeof c !== "object" || Array.isArray(c)) fail(`${where} 要是对象`, 2, GOAL_SET_USAGE);
      if (!LEVELS.includes(c.level)) fail(`${where}.level 只能是 ${LEVELS.join("、")}`, 2, GOAL_SET_USAGE);
      if (!PATHS.includes(c.path)) fail(`${where}.path 只能是 ${PATHS.join("、")}（upgraded = 按 core 启动中途转 full）`, 2, GOAL_SET_USAGE);
      if (!Number.isInteger(c.minValidRuns) || c.minValidRuns < 1) fail(`${where}.minValidRuns 要是大于等于 1 的整数`, 2, GOAL_SET_USAGE);
      if (c.countsTowardFinal !== undefined && typeof c.countsTowardFinal !== "boolean") {
        fail(`${where}.countsTowardFinal 要是 true 或 false（最终验证是否计入次数）`, 2, GOAL_SET_USAGE);
      }
    }
    return arr;
  } },
  qualityFirst: { kind: "flag", parse: (v) => {
    const s = String(v).trim();
    if (s !== "true" && s !== "false") fail("qualityFirst 要写 true 或 false（达标前是否禁止主动降低验证强度）", 2, GOAL_SET_USAGE);
    return s === "true";
  } },
  benchmarkModel: { kind: "string", parse: (v) => nonEmptyString(v, "benchmarkModel") },
  benchmarkSubagent: { kind: "string", parse: (v) => nonEmptyString(v, "benchmarkSubagent") },
  scoringModel: { kind: "string", parse: (v) => nonEmptyString(v, "scoringModel") },
  analysisSubagent: { kind: "string", parse: (v) => nonEmptyString(v, "analysisSubagent") },
  implementationSubagent: { kind: "string", parse: (v) => nonEmptyString(v, "implementationSubagent") },
  costPolicy: { kind: "json", parse: (v) => {
    const obj = parseJsonArg(v, "costPolicy", 'goal set costPolicy \'{"netHours":{"purpose":"analysis","limitPct":120}}\' --user-ruling "<原文>"');
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || Object.keys(obj).length === 0) {
      fail("costPolicy 要是非空的 JSON 对象（哪些成本指标用于分析、哪些用于终止，以及各自阈值）", 2, GOAL_SET_USAGE);
    }
    return obj;
  } },
};

function cmdGoalSet({ flags, field, value }) {
  const ws = workspaceOf();
  if (!field) fail("缺少目标字段名", 2, GOAL_SET_USAGE);
  if (value === undefined) fail(`缺少字段 ${field} 的值`, 2, GOAL_SET_USAGE);
  if (!Object.hasOwn(GOAL_FIELD_SPECS, field)) fail(`不认识的目标字段：${field}`, 2, GOAL_SET_USAGE);
  const ruling = flags["--user-ruling"];
  if (ruling === undefined || !ruling.trim()) fail("缺少 --user-ruling：改目标是用户裁决，必须记下原文或记录位置", 2, GOAL_SET_USAGE);
  const parsed = GOAL_FIELD_SPECS[field].parse(value, field);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    reg.goal = { ...(reg.goal ?? {}), [field]: parsed };
    recordRuling(reg, { kind: `goal-set:${field}`, session: sessionOf(flags), text: ruling.trim() });
    return { goalSet: field, value: parsed, goal: reg.goal, revision: reg.revision };
  });
  okOut(out);
}

/** 一个必须达标组合的当前进度：按已记录的实际流程、已结束、未排除、分数达标的评测现算。 */
function comboProgress(reg, combo, targetScore) {
  const scoredOk = (f) => typeof f.score === "number" && f.score >= targetScore;
  const matches = reg.fields.filter((f) => f.level === combo.level
    && f.actualPath === combo.path && !f.excluded && f.historical !== true && FINISHED_STATUSES.has(f.status));
  const valid = matches.filter(scoredOk);
  const pending = matches.filter((f) => !scoredOk(f));
  return {
    level: combo.level, path: combo.path, minValidRuns: combo.minValidRuns,
    countsTowardFinal: combo.countsTowardFinal ?? null,
    validRuns: valid.length, met: valid.length >= combo.minValidRuns,
    runs: valid.map((f) => f.name),
    pending: pending.map((f) => `${f.name}(分数${typeof f.score === "number" ? f.score : "未记录"})`),
  };
}

function cmdGoalShow() {
  const ws = workspaceOf();
  const { reg, historical } = readRegistryFile(ws);
  const goal = reg.goal ?? null;
  const combinations = goal && Array.isArray(goal.requiredCombinations) && typeof goal.targetScore === "number"
    ? goal.requiredCombinations.map((c) => comboProgress(reg, c, goal.targetScore))
    : [];
  okOut({
    schemaVersion: reg.schemaVersion,
    goal,
    stableCommit: reg.stableCommit ?? null,
    coordinator: reg.coordinator ?? null,
    iterations: (reg.iterations ?? []).length,
    combinations,
    ...(historical ? { note: `这是 v${reg.schemaVersion} 历史记录，没有 v4 的目标和回合；写操作先跑 skill-optimize migrate-v4` } : {}),
    ...(!historical && !goal ? { note: "还没有目标：用 skill-optimize goal set <字段> <值> --user-ruling \"<原文>\" 逐项设置" } : {}),
    ...(!historical && goal ? { progressNote: "validRuns 按「实际流程已登记 + 已结束 + 未排除 + 分数达标」现算；快照一致、模型隔离等完整有效性检查由后续阶段接入" } : {}),
  });
}

/** parseArgs 按位置参数返回 [字段, 值]，接成 cmdGoalSet 的参数。 */
const goalSetFromArgs = ({ flags, positional }) => cmdGoalSet({ flags, field: positional[0], value: positional[1] });

// ---------- iteration：优化回合与状态机 ----------

const ITERATION_CREATE_USAGE = [
  "用法: skill-optimize iteration create --record <回合记录 json 文件>",
  '记录文件必填：id（回合编号）、kind（deterministic|behavior）、hypothesis（主要假设）、impact（影响的目标组合）',
  "选填：evidence（证据）、scope（允许修改的范围）、verificationPlan（验证计划）、costEstimate（成本预估）",
];

const findIteration = (reg, id) => (reg.iterations ?? []).find((it) => it.id === id) ?? null;

function requireIteration(reg, id) {
  if (!id) fail("缺少回合 id", 2, ["skill-optimize iteration status 查看已有回合"]);
  const it = findIteration(reg, id);
  if (!it) fail(`回合不存在：${id}`, 1, ["skill-optimize iteration status 查看已有回合；新建用 iteration create --record <json文件>"]);
  return it;
}

const emptyValue = (v) => v === null || v === undefined
  || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0);

/** 校验 create 的记录文件。缺必填项退出 2（写法错误）；选填项留给 approve 检查。 */
function validateIterationRecord(rec) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) fail("回合记录要是一个 JSON 对象", 2, ITERATION_CREATE_USAGE);
  if (typeof rec.id !== "string" || !IT_ID_RE.test(rec.id)) {
    fail("回合记录缺 id，或 id 不合法（字母数字开头，可含 . _ -，最长 64 字符）", 2, ITERATION_CREATE_USAGE);
  }
  if (!ITERATION_KINDS.includes(rec.kind)) {
    fail(`回合记录的 kind 只能是 ${ITERATION_KINDS.join("、")}（deterministic = 确定性修复；behavior = 行为或架构变化）`, 2, ITERATION_CREATE_USAGE);
  }
  if (typeof rec.hypothesis !== "string" || !rec.hypothesis.trim()) fail("回合记录缺 hypothesis（主要假设）", 2, ITERATION_CREATE_USAGE);
  if (emptyValue(rec.impact)) fail("回合记录缺 impact（影响的目标组合）", 2, ITERATION_CREATE_USAGE);
}

/** iteration create：新建 draft。同 id 且还是 draft 的旧回合整份替换（id 占用后无法补记录，draft 阶段允许重写）。 */
function cmdIterationCreate({ flags }) {
  const ws = workspaceOf();
  const recordPath = flags["--record"];
  if (!recordPath) fail("缺少 --record <回合记录 json 文件>", 2, ITERATION_CREATE_USAGE.join("；"));
  const abs = resolve(ws, recordPath);
  let rec;
  try { rec = JSON.parse(readFileSync(abs, "utf8")); }
  catch (e) { fail(`回合记录文件不是合法的 JSON：${abs}（${e.message}）`, 2, ITERATION_CREATE_USAGE); }
  validateIterationRecord(rec);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    reg.iterations ??= [];
    const existing = findIteration(reg, rec.id);
    if (existing && existing.state !== "draft") {
      fail(`回合 id 已被占用：${rec.id}（状态 ${existing.state}）`, 1, ["closed 不重开；换一个 id 新建回合"]);
    }
    const now = new Date().toISOString();
    const it = {
      id: rec.id,
      baseStableCommit: reg.stableCommit ?? UNKNOWN,
      kind: rec.kind,
      hypothesis: rec.hypothesis,
      impact: rec.impact,
      evidence: rec.evidence ?? null,
      scope: rec.scope ?? null,
      verificationPlan: rec.verificationPlan ?? null,
      costEstimate: rec.costEstimate ?? null,
      state: "draft",
      workerType: null,
      workerSessionId: null,
      delivery: null,
      candidateCommit: null,
      result: null,
      decision: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    // 记录文件里的其他键原样保留（比如别人写进去的备注），但程序认的键以上面为准
    for (const [key, val] of Object.entries(rec)) if (!(key in it)) it[key] = val;
    if (existing) reg.iterations[reg.iterations.indexOf(existing)] = it;
    else reg.iterations.push(it);
    return {
      created: it.id, state: it.state, baseStableCommit: it.baseStableCommit, iteration: it,
      ...(existing ? { replacedDraft: true } : {}),
      ...(it.baseStableCommit === UNKNOWN ? { note: "工作区还没有 stableCommit（第一回合的起点没登记过）：accept 时会把它推进到候选提交" } : {}),
    };
  });
  okOut(out);
}

/** 回合相关的评测里，还没结束（也未排除）的名单。取消 / 拒绝 / 接受前都查这一项。 */
function linkedEvalBlockers(reg, iterationId) {
  return reg.fields
    .filter((f) => f.iterationId === iterationId && !f.excluded && OPEN_STATUSES.has(f.status))
    .map((f) => `${f.name}(${f.status})`);
}

/** worker 会话是否还在跑（在途工具、评分流程）。会话不存在或查不了数据库时不算在跑。 */
function workerStopBlocker(it, db) {
  if (!it.workerSessionId || !dbExists(db)) return null;
  const sig = treeSignals(db, it.workerSessionId);
  if (!sig.found) return null;
  if (sig.runningTools > 0 || sig.activeRuns > 0) {
    return `worker 会话还在跑（在途工具 ${sig.runningTools}、评分流程 ${sig.activeRuns}）：等它停止后再执行`;
  }
  return null;
}

/** 逐项转移检查共用：拿到回合、核对状态，不符就拒绝。 */
function requireState(it, id, from, what) {
  if (it.state !== from) {
    fail(`回合 ${id} 的状态是 ${it.state}，${what}要求 ${from}`, 1, [
      `状态只按这条路走：draft → approved → implementing → evaluating → closed`,
      "skill-optimize iteration status <回合id> 查看现状",
    ]);
  }
}

function closeIteration(reg, it, result, reason, extra = {}) {
  const now = new Date().toISOString();
  it.state = "closed";
  it.result = result;
  it.decision = { at: now, result, reason: reason ?? null, ...extra };
  it.closedAt = now;
  it.updatedAt = now;
  return now;
}

function cmdIterationApprove({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "draft", "approve");
    const missing = ["evidence", "scope", "verificationPlan", "costEstimate"].filter((k) => emptyValue(it[k]));
    if (missing.length > 0) {
      fail(`批准条件没有满足：回合 ${id} 缺 ${missing.join("、")}`, 1, [
        "这四项在 create 的记录文件里给；draft 还能整份替换：再跑一次 iteration create --record <补全后的记录文件>",
      ]);
    }
    it.state = "approved";
    it.approvedAt = new Date().toISOString();
    it.updatedAt = it.approvedAt;
    return { iteration: id, state: "approved", next: "iteration implementation-start <回合> --worker-type <真实子代理类型>" };
  });
  okOut(out);
}

function cmdIterationImplementationStart({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const workerType = flags["--worker-type"];
  if (workerType === undefined || !workerType.trim()) fail("缺少 --worker-type <真实子代理类型>（宿主里的真实类型名，例如 worker）", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "approved", "implementation-start");
    it.workerType = workerType.trim();
    it.state = "implementing";
    it.implementationStartedAt = new Date().toISOString();
    it.updatedAt = it.implementationStartedAt;
    return { iteration: id, state: "implementing", workerType: it.workerType, next: "先 implementation-start 拿到回合绑定，再派 worker；Agent 返回后 iteration register-worker --worker-session <会话id>" };
  });
  okOut(out);
}

function cmdIterationRegisterWorker({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const workerSession = flags["--worker-session"];
  if (workerSession === undefined || !SESSION_ID_RE.test(workerSession)) fail("--worker-session 必须是 sess_ 开头的会话 id", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "implementing", "register-worker");
    it.workerSessionId = workerSession;
    it.workerRegisteredAt = new Date().toISOString();
    it.updatedAt = it.workerRegisteredAt;
    return { iteration: id, state: it.state, workerSessionId: it.workerSessionId, note: "状态不变（implementing）" };
  });
  okOut(out);
}

function cmdIterationEvaluationStart({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const candidate = flags["--candidate-commit"];
  if (candidate === undefined) fail("缺少 --candidate-commit <提交号>", 2, ["worker 交付物对应的完整提交号（40 位）"]);
  if (!COMMIT_RE.test(candidate)) fail("--candidate-commit 要是 40 位的完整提交号", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "implementing", "evaluation-start");
    if (!it.workerSessionId) fail(`回合 ${id} 还没有登记实际 worker 会话，不能进入评测`, 1, ["先执行：iteration register-worker <回合> --worker-session <会话id>"]);
    it.candidateCommit = candidate;
    it.state = "evaluating";
    it.evaluationStartedAt = new Date().toISOString();
    it.updatedAt = it.evaluationStartedAt;
    return { iteration: id, state: "evaluating", candidateCommit: it.candidateCommit, note: "评测关联（add --iteration、快照核对）由下一阶段接入；当前先登记候选提交" };
  });
  okOut(out);
}

function cmdIterationRevise({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "implementing", "revise");
    const busy = workerStopBlocker(it, db);
    if (busy) fail(`回合 ${id} 不能回到 draft：${busy}`, 1);
    it.state = "draft";
    it.revisedAt = new Date().toISOString();
    it.updatedAt = it.revisedAt;
    return { iteration: id, state: "draft", note: "已有交付物（workerType、workerSessionId、delivery、candidateCommit）保留供审查；重新批准后再实施" };
  });
  okOut(out);
}

function cmdIterationAccept({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "evaluating", "accept");
    if (!it.candidateCommit) fail(`回合 ${id} 没有候选提交（candidateCommit），不能接受`, 1);
    const busy = linkedEvalBlockers(reg, id);
    if (busy.length > 0) {
      fail(`回合 ${id} 还有没结束的相关评测：${busy.join("、")}`, 1, ["相关评测全部结束（或真实停止）后才能接受"]);
    }
    const previousStableCommit = reg.stableCommit ?? null;
    closeIteration(reg, it, "accepted", null);
    // 只有 accept 推进稳定提交：工作区和本回合都推进到候选提交
    it.stableCommit = it.candidateCommit;
    reg.stableCommit = it.candidateCommit;
    return { iteration: id, result: "accepted", stableCommit: reg.stableCommit, previousStableCommit, note: "被拒回合的下一个工作副本从 stableCommit 重新物化，不在失败副本上叠加（工作副本物化由下一阶段接入）" };
  });
  okOut(out);
}

function requireReason(flags, what) {
  const reason = flags["--reason"];
  if (reason === undefined || !reason.trim()) fail(`${what} 必须带 --reason "<原因>"`, 2);
  return reason.trim();
}

function cmdIterationReject({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const reason = requireReason(flags, "reject");
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "evaluating", "reject");
    const busy = linkedEvalBlockers(reg, id);
    if (busy.length > 0) {
      fail(`回合 ${id} 还有没结束的相关评测：${busy.join("、")}`, 1, ["相关评测全部结束（或真实停止）后才能拒绝"]);
    }
    closeIteration(reg, it, "rejected", reason);
    return { iteration: id, result: "rejected", reason, stableCommit: reg.stableCommit ?? null, note: "stableCommit 不变；本回合的工作副本保留供核查" };
  });
  okOut(out);
}

function cmdIterationCancel({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  const reason = requireReason(flags, "cancel");
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    if (it.state === "closed") fail(`回合 ${id} 已经结束（result=${it.result}），closed 不重开`, 1);
    const busy = linkedEvalBlockers(reg, id);
    if (busy.length > 0) {
      fail(`回合 ${id} 还有正在运行的相关评测：${busy.join("、")}`, 1, ["先让相关评测结束或真实停止，再取消回合"]);
    }
    const workerBusy = workerStopBlocker(it, db);
    if (workerBusy) fail(`回合 ${id} 不能取消：${workerBusy}`, 1);
    closeIteration(reg, it, "cancelled", reason);
    return {
      iteration: id, result: "cancelled", reason, state: "closed",
      stableCommit: reg.stableCommit ?? null,
      note: "stableCommit 不变；迟到报告只能作为证据追加（评测关联由下一阶段接入）",
    };
  });
  okOut(out);
}

function cmdIterationStatus({ positional }) {
  const ws = workspaceOf();
  const [id] = positional;
  const { reg, historical } = readRegistryFile(ws);
  if (id) {
    const it = requireIteration(reg, id);
    okOut(it);
    return;
  }
  okOut({
    iterations: (reg.iterations ?? []).map((it) => ({
      id: it.id, kind: it.kind, state: it.state, result: it.result ?? null,
      baseStableCommit: it.baseStableCommit ?? null, candidateCommit: it.candidateCommit ?? null,
      workerType: it.workerType ?? null, workerSessionId: it.workerSessionId ?? null,
    })),
    stableCommit: reg.stableCommit ?? null,
    count: (reg.iterations ?? []).length,
    ...(historical ? { note: `这是 v${reg.schemaVersion} 历史记录，没有回合数据；写操作先跑 skill-optimize migrate-v4` } : {}),
  });
}

function cmdIteration({ flags, positional }) {
  const [sub, id] = positional;
  const rest = { flags, positional: positional.slice(1) };
  switch (sub) {
    case "create": return cmdIterationCreate(rest);
    case "approve": return cmdIterationApprove(rest);
    case "implementation-start": return cmdIterationImplementationStart(rest);
    case "register-worker": return cmdIterationRegisterWorker(rest);
    case "evaluation-start": return cmdIterationEvaluationStart(rest);
    case "revise": return cmdIterationRevise(rest);
    case "accept": return cmdIterationAccept(rest);
    case "reject": return cmdIterationReject(rest);
    case "cancel": return cmdIterationCancel(rest);
    case "status": return cmdIterationStatus(rest);
    default: fail("iteration 的子命令：create / approve / implementation-start / register-worker / evaluation-start / revise / accept / reject / cancel / status", 2, ["skill-optimize iteration status 先看现状"]);
  }
}

// ---------- 入口 ----------

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--version" || cmd === "-v" || cmd === "-V") { console.log(VERSION); process.exit(0); }
if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(USAGE);
  process.exit(cmd ? 0 : 2);
}
if (rest.includes("--help")) { console.log(USAGE); process.exit(0); }
const dispatchTable = {
  init: cmdInit, "migrate-v4": cmdMigrateV4, takeover: cmdTakeover,
  "goal show": cmdGoalShow, "goal set": goalSetFromArgs,
  "iteration create": cmdIterationCreate, "iteration approve": cmdIterationApprove,
  "iteration implementation-start": cmdIterationImplementationStart, "iteration register-worker": cmdIterationRegisterWorker,
  "iteration evaluation-start": cmdIterationEvaluationStart, "iteration revise": cmdIterationRevise,
  "iteration accept": cmdIterationAccept, "iteration reject": cmdIterationReject,
  "iteration cancel": cmdIterationCancel, "iteration status": cmdIterationStatus,
  config: cmdConfig, doctor: cmdDoctor, add: cmdAdd, set: cmdSet, show: cmdShow, exclude: cmdExclude, abort: cmdAbort,
  status: cmdStatus, dispatch: cmdDispatch, close: cmdClose, "score-ready": cmdScoreReady,
  "verify-delivery": cmdVerifyDelivery, prompt: cmdPrompt, "verify-dispatch": cmdVerifyDispatch, watch: cmdWatch,
};
const reportError = (error) => fail(`执行失败：${error.message}`, 1, ["评测记录文件的问题先试 skill-optimize init --repair；会话数据库的问题先跑 skill-optimize doctor"]);
try {
  let result;
  if (SUBCOMMAND_ROOTS.has(cmd)) {
    // goal / iteration：第一个词是子命令，按「命令 子命令」查参数表
    const sub = rest[0];
    const full = sub === undefined ? cmd : `${cmd} ${sub}`;
    if (!Object.hasOwn(dispatchTable, full)) {
      const subs = Object.keys(COMMAND_FLAGS).filter((k) => k.startsWith(`${cmd} `)).map((k) => k.split(" ")[1]);
      fail(sub === undefined || sub.startsWith("--") ? `用法: skill-optimize ${cmd} <子命令> ...` : `不认识的子命令：${sub}`, 2, [`可以写：${subs.join(" / ")}`]);
    }
    result = dispatchTable[full](parseArgs(full, rest.slice(1)));
  } else {
    if (!Object.hasOwn(dispatchTable, cmd)) fail(`不认识的命令：${cmd}`, 2, ["skill-optimize --help 查看命令清单"]);
    result = dispatchTable[cmd](parseArgs(cmd, rest));
  }
  if (result && typeof result.catch === "function") result.catch(reportError);
} catch (error) {
  reportError(error);
}
