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
// - 非 bare 评测必须绑定一个处于 evaluating 的回合（add --iteration），并从回合的候选提交物化独立技能
//   快照（git archive 解包到 <评测工作区>/snapshots/<评测名>/，逐文件 sha256 清单再整体 sha256）。
//   提示词只引用快照，不引用会变的安装目录；dispatch 和 close 都重算快照校验码，对不上就拦截——
//   close 遇到快照变化直接判定该评测无效并阻止评分，没有人工放行入口。
// - 成本记录同时有墙钟耗时 wallHours（首请求起点到最后请求终点的墙钟）和模型活动耗时 netHours
//   （请求区间合并、扣长空隙），再加 backgroundWaitHours（后台等待，当前没有稳定数据源，先置 null）。
// - 持续监控（watch）：一个评测最多一个监控任务（登记在评测记录里；同会话可重挂，别的会话登记超过
//   24 小时视为残留可接管）。超基准（>100%）不退出，只记幂等事件（事件类型、阈值成立时间、首次观测
//   时间、handled=false）；设置了 SKILL_OPTIMIZE_EVENT_COMMAND 时通过它发送事件，没设置就只落记录、
//   由 status 查询。任一终止指标达到基准快照的 120%（原始值 >=，不四舍五入）时，监控直接启动终止
//   流程并退出（reason=terminate-requested）。数据库轮询只能保证首次观测后的动作，不能保证跨越阈值的瞬间止损。
//   超基准事件由协调者用 event handle 处置（handled=true，记 handledAt/handledBy/note），处置后不再进 status 的待办清单。
// - 真实终止（terminate 是唯一入口，旧 abort 已停用）：先把评测置为 stopping（field.stop），生成结构化
//   stopPlan。当前宿主能力下，外部 CLI 不能枚举/停止其他会话的后台任务和进程组，也没有终止标记存储和
//   迟到通知抑制，所以每个 stopPlan 项都标 cli-unavailable 或 host-action-required：没有逐项的宿主确认
//   证据（terminate --evidence，每项含 confirmed/method/at/actorSession），评测一直保持 stopping，不算
//   已停止。stopPlan 全部确认且含迟到通知抑制已生效，才进入 aborted。reconcile 从会话数据库只读核对
//   终止标记之后的新活动：有就回到 stopping、追加停止异常并递增 stopAttempt；静默不作为停止证据。
// - 写权限：goal / iteration / baseline / config / add / set / exclude / dispatch / close 只认协调写者
//   （EVAL_SESSION 或 --coordinator-session）；监控和终止服务（watch / terminate / reconcile）用
//   EVAL_SESSION 或 --actor-session 标明身份，只改目标评测的事件、停止状态和停止证据，走同一个写事务
//   和 revision，不改目标/回合/基准。
// - 基准分两类：旧版按等级一份（baselines，兼容展示）；新版按 <等级>:<core|upgraded|full> 分类
//   （categorizedBaselines），带版本号。非 bare 评测 dispatch 时把当时的分类基准存成自己的快照，
//   全局基准之后怎么改都不影响它。基准下调只能来自 baseline set 的合格来源评测；
//   baseline init 和临时基准（provisional）不得触发下调。
// - 评测记录的 schemaVersion 现在是 4。v3 及更早的记录只能当历史数据读（status / show 照常工作，
//   不写回、不自动迁移）；任何写命令遇到旧记录都拒绝，先跑 skill-optimize migrate-v4；
//   读到比 4 更高的版本直接拒绝。migrate-v4 先备份成 <记录>.v3.bak 再迁移，旧记录缺的新事实
//   一律写 unknown（实际流程、封顶集合、基准来源）或标 historical（不能当目标和基准证据），不默认有效。
// - stdout 只输出一个能整体 JSON.parse 的对象（prompt 和 batch 例外，输出多行纯文本）。
//   退出码：0 成功（重复执行、没有改动也算成功），1 检查不过（batch 里任一条失败也是 1），2 用法错误。
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
// 监控任务的登记超过这么久没动，视为残留，其他会话可以接管（一个评测最多一个监控任务）
const MONITOR_STALE_MS = STALE_RUNNING_MS_DEFAULT;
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
// 预算比较用的三项指标（墙钟、输出 token、输入 token）；terminate 缺省就是这三项
const BUDGET_KEYS = ["wallHours", "outputTokens", "inputTokens"];
const TERMINATE_METRICS_DEFAULT = ["wallHours", "outputTokens", "inputTokens"];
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
  EVAL_SESSION（当前主会话 id；写命令用它核对协调写者，--coordinator-session 可以临时覆盖；监控和终止
  服务也用它标明身份，--actor-session 可以临时覆盖）、SKILL_OPTIMIZE_EVENT_COMMAND（可选：监控发现超基准
  事件时用它发送事件；不设就只落记录，由 status 查询）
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
  skill-optimize iteration register-delivery <回合> --delivery <交付物json文件>
                                                                   登记 worker 交付物（JSON：补丁或文件清单、内容校验码、
                                                                   测试证据），状态不变（implementing）。提交前检查要求
                                                                   活跃回合的 workerSessionId 和 delivery 都已登记
  skill-optimize iteration status [回合]                           列出全部回合；给回合 id 输出一份完整记录（只读）

事件处置（写之前必须已有协调写者；监控记下的超基准事件由协调者处理后消除）:
  skill-optimize event handle <评测名> <事件id> --note "<处理结果>"
                                                  把一条事件标成已处理（handled=true，记录 handledAt/handledBy/note）。
                                                  事件不存在或已经处理过时拒绝。status 汇总的 unhandledEvents
                                                  随之消失

环境与配置:
  skill-optimize init [--repair] [--resign]      建评测记录文件（<评测工作区>/scripts/field-registry.json）
                                                  文件损坏：--repair 从上一版备份（.bak）恢复
                                                  手改过文件：--resign 在确认内容无误后重新计算校验码
                                                  已有的旧版记录不在这里迁移：用 migrate-v4
  skill-optimize config [--scorer-model <模型>] [--last-seen-scoring-commit <sha>] [--parallel-cap <n>]
         [--baseline <级别>=<净耗时小时>,<输出token>,<输入token>] ...      不带参数是读配置（含分类基准的展示）；带参数是改配置
                                                  --baseline 可以写多次；级别只能是 a、b、c；三个数都必须大于 0。
                                                  这是旧版按等级一份的基准，只作兼容展示：dispatch 和预算比较用的是
                                                  分类基准（baseline init / baseline set 建立的 <等级>:<流程> 键）
  skill-optimize doctor [--session <会话id>]      环境自检：评测记录文件能否读取、会话数据库能否查询

评测记录:
  skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --host-model <模型>
         --brief "<评测说明>" --iteration <回合> [--session <会话id>] [--skill-path <路径>]
                                                  记录一次新评测。非 bare 评测必须绑定一个处于 evaluating 的回合
                                                  （--iteration），并从该回合的候选提交（candidateCommit）物化独立的
                                                  技能快照到 <评测工作区>/snapshots/<评测名>/：技能路径不是 git 仓库、
                                                  找不到候选提交、候选提交里没有 SKILL.md 都会被拦下。
                                                  bare 评测不用绑定回合，也不物化快照
  skill-optimize set <评测名> [--status <状态>] [--note <说明>] [--needs-user <说明|空串清除>]
         [--session <新会话id>] [--brief <新评测说明>] [--score <分数>] [--analysis <分析文档路径>]
         [--batch <评分清单名>] [--settled "<说明>"] [--caps <json数组>] [--score-manifest <路径>]
         [--score-commit <提交>] [--score-hash <校验码>]
                                                  改一条评测的状态或属性。--session 把新会话 id 加进 sessionIds；
                                                  --analysis 只对终止完成（aborted）的评测有效，路径按评测工作区
                                                  根目录解析；--settled 记下「宣布结束之后又被叫醒」已经处理，之后
                                                  只看这个时间之后的活动；--caps 登记结构化的规则封顶集合（空数组 []
                                                  表示没有封顶；没登记或非空都不能当基准下调来源）；--score-manifest /
                                                  --score-commit / --score-hash 登记评分证据（评分清单、评分程序提交、
                                                  结果校验码）
  skill-optimize show <评测名>                    一条评测的完整记录（JSON）
  skill-optimize exclude <评测名> --note <原因>    标记排除：不计入证据，不能评分

持续监控与真实终止（watch / terminate / reconcile 是监控和终止服务的入口：用 EVAL_SESSION 或 --actor-session
标明身份；只改目标评测的事件、停止状态和停止证据，不改目标/回合/基准）:
  skill-optimize watch <评测名> [--interval-min <分钟>] [--max-hours <小时>]
                                                  持续监控一条评测：每隔一段时间重新判断一次。超基准（>100%）不退出，
                                                  只记幂等事件（同一事件只记一次）；任一终止指标达到基准快照的 120%
                                                  （原始值 >=，不四舍五入）时直接启动终止流程，进入 stopping 后退出
                                                  （reason=terminate-requested）；评测进入 stopping 或真实终态、或等满
                                                  max-hours 时退出 0，向 stdout 写一行 JSON。一个评测同时只有一个
                                                  监控任务：同会话可重挂；别的会话的登记超过 24 小时视为残留可接管
  skill-optimize terminate <评测名> --reason "<原因>" [--evidence <json文件>]
                                                  唯一终止入口：先把评测置为 stopping，生成结构化 stopPlan（当前宿主
                                                  能力下每项都标 cli-unavailable 或 host-action-required：CLI 不能
                                                  替宿主停止会话/后台任务/进程组，也没有迟到通知抑制）。没有宿主逐项
                                                  确认的停止证据就一直保持 stopping，不算已停止。--evidence 登记停止
                                                  证据（JSON：键是 stopPlan 项的 key，每项含 confirmed、method、at、
                                                  actorSession；可重复给）；stopPlan 全部确认且含迟到通知抑制已生效，
                                                  才进入 aborted。重复执行：无新活动且无未完成动作时只返回现状；
                                                  有新活动或未完成动作时重新执行并递增 stopAttempt，保留同一
                                                  terminationId，不清空已有证据和分析文档
  skill-optimize reconcile <评测名>                从会话数据库只读核对终止标记之后根会话和全部子会话有没有新请求、
                                                  新在途工具或新排队输入：有就回到 stopping、追加停止异常并递增
                                                  stopAttempt；没有新活动时静默不作为停止证据，不自动进入 aborted

分类基准（写之前必须已有协调写者；键是 <等级>:<core|upgraded|full>，每次调整版本号加一）:
  skill-optimize baseline init <等级> --path <core|upgraded|full> --values <墙钟小时>,<输出token>,<输入token>
         --user-ruling "<用户裁决原文>"
                                                  建立初始基准（用户开局给出的保护性上限）。该键已有正式基准时拒绝覆盖；
                                                  任何一项数值低于现状时拒绝（下调只能走 baseline set）
  skill-optimize baseline set <等级> --path <core|upgraded|full> --source-run <评测名> --reason "<理由>"
                                                  用一条合格来源评测的成本建立新版本基准。来源必须满足：同等级同实际流程、
                                                  非 historical、未排除未终止、有效结束并评分、分数达到 goal.targetScore、
                                                  封顶集合为空且已结构化登记、评分证据（清单/提交/校验码）齐全、快照校验一致。
                                                  来源评分证据不足就拒绝；临时基准（provisional）不能作为下调起点

检查并写入（检查不过则记录不变，退出 1）:
  skill-optimize dispatch <评测名>                启动前检查：批次规则、并行上限、评测说明、会话存在、技能快照校验一致、
                                                  该等级该流程已建分类基准；通过则把状态改成 dispatched，并把当时的
                                                  分类基准存成这条评测自己的基准快照（full 存 full；core 存 core 和
                                                  upgraded 两套——升级前按 core 比，确认升级后全场累计按 upgraded 比）
  skill-optimize close <评测名> [--quiet-sec <秒>]
                                                  结束检查：会话已无活动、没有在途的工具调用和排队消息、工作目录没有
                                                  未提交改动、结束检查结果文件是通过、技能快照校验码和 add 时一致、
                                                  根会话实际模型和登记的宿主模型一致（配置了 goal.benchmarkSubagent 时，
                                                  子会话出现的模型集合还要能覆盖这些目标模型；查不到模型数据按未核实拦下）；
                                                  通过则把状态改成 terminal，把耗时和 token 记进记录，并按结束检查
                                                  结果文件记下实际流程（actualPath：core 记录交出 full 结果文件 = upgraded）
                                                  快照在评测期间变过：close 直接判定这次评测无效（标记排除、阻止评分），
                                                  没有人工放行入口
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

批量执行:
  skill-optimize batch --input '<JSON 数组>'      一个进程里按顺序执行多条子命令，每项是一条完整的 argv（如
                                                  ["set","<评测名>","--status","dispatched"]）。单条失败不中断批次，
                                                  继续执行其余条目；全部执行完后在末尾汇总全部失败（每条一行：
                                                  序号 + 命令 + 错误提示）。任一条失败退出 1，全部成功退出 0。
                                                  输入本身有错（缺 --input、非法 JSON、空数组、不认识的命令名、
                                                  批里再嵌 batch 或放 watch、带帮助/版本参数）按用法错误退出 2。
                                                  输出是多行纯文本，不是单个 JSON 对象`;

// batch 执行单条子命令时置为 true：fail 把「打印 + 退出」换成「抛出由 batch 循环记录」，okOut 暂停输出
// （batch 的 stdout 是自己的多行汇总，不能被子命令的 JSON 打断）。单条失败不中断批次靠这个开关实现。
// captureOuts 非空（runCaptured 进程内直调）时 okOut 改为把输出对象收进数组，不打印。
class CommandFailed extends Error {
  constructor(out, code) { super(out.error); this.out = out; this.code = code; }
}
let batchCapturing = false;
let captureOuts = null;

const fail = (msg, code = 1, help = null) => {
  const out = { error: msg };
  if (help) out.help = Array.isArray(help) ? help : [help];
  if (batchCapturing) throw new CommandFailed(out, code);
  console.log(JSON.stringify(out, null, 2));
  process.exit(code);
};
const okOut = (obj) => {
  if (captureOuts !== null) { captureOuts.push(obj); return; }
  if (!batchCapturing) console.log(JSON.stringify(obj, null, 2));
};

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
  "iteration register-delivery": { ...COORDINATOR_FLAGS, "--delivery": "value" },
  "iteration evaluation-start": { ...COORDINATOR_FLAGS, "--candidate-commit": "value" },
  "iteration revise": { ...COORDINATOR_FLAGS },
  "iteration accept": { ...COORDINATOR_FLAGS },
  "iteration reject": { ...COORDINATOR_FLAGS, "--reason": "value" },
  "iteration cancel": { ...COORDINATOR_FLAGS, "--reason": "value" },
  "iteration status": {},
  config: { "--scorer-model": "value", "--last-seen-scoring-commit": "value", "--parallel-cap": "value", "--baseline": "multi", ...COORDINATOR_FLAGS },
  doctor: { "--session": "value" },
  "baseline init": { ...COORDINATOR_FLAGS, "--path": "value", "--values": "value", "--user-ruling": "value" },
  "baseline set": { ...COORDINATOR_FLAGS, "--path": "value", "--source-run": "value", "--reason": "value" },
  add: { "--level": "value", "--type": "value", "--batch": "value", "--host-model": "value", "--brief": "value", "--iteration": "value", "--session": "value", "--skill-path": "value", ...COORDINATOR_FLAGS },
  set: { "--status": "value", "--note": "value", "--needs-user": "value", "--session": "value", "--brief": "value", "--score": "value", "--analysis": "value", "--batch": "value", "--settled": "value", "--caps": "value", "--score-manifest": "value", "--score-commit": "value", "--score-hash": "value", ...COORDINATOR_FLAGS },
  show: {},
  exclude: { "--note": "value", ...COORDINATOR_FLAGS },
  abort: { "--note": "value", ...WRITE_FLAGS },
  status: { "--json": "flag" },
  dispatch: { ...COORDINATOR_FLAGS },
  close: { "--quiet-sec": "value", ...COORDINATOR_FLAGS },
  "score-ready": { "--allow-parallel": "value", "--force": "flag", "--batch": "value" },
  "verify-delivery": {},
  prompt: {},
  "verify-dispatch": { "--batch": "value", "--level": "value", "--type": "value" },
  batch: { "--input": "value" },
  watch: { "--interval-min": "value", "--max-hours": "value", "--actor-session": "value", ...WRITE_FLAGS },
  terminate: { "--reason": "value", "--evidence": "multi", "--actor-session": "value", ...WRITE_FLAGS },
  reconcile: { "--actor-session": "value", ...WRITE_FLAGS },
  "event handle": { ...COORDINATOR_FLAGS, "--note": "value" },
};
// 带子命令的命令：入口按「命令 子命令」拆开解析
const SUBCOMMAND_ROOTS = new Set(["goal", "iteration", "baseline", "event"]);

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
    // v4 记录用快照固定技能内容，skillDirty 没有意义，add 时显式写 null——不能用 ?? 补，会把 null 改成 false
    skillDirty: f.skillDirty !== undefined ? f.skillDirty : (f.variant === "bare" ? null : false),
    hostModel: f.hostModel ?? null, definitionCard: f.definitionCard ?? null,
    status: f.status ?? "created", needsUser: f.needsUser ?? null,
    excluded: f.excluded ?? false, excludedAt: f.excludedAt ?? null, aborted: f.aborted ?? null,
    cost: f.cost ?? null, score: f.score ?? null, settledAt: f.settledAt ?? null,
    notes: f.notes ?? [],
    dispatchedAt: f.dispatchedAt ?? null, terminalAt: f.terminalAt ?? null, scoredBatch: f.scoredBatch ?? null,
    actualPath: f.actualPath ?? UNKNOWN, capSet: f.capSet ?? UNKNOWN,
    historical: f.historical ?? false, iterationId: f.iterationId ?? null,
    // 第二阶段新增：技能快照（非 bare 评测必有）、dispatch 时保存的基准快照、结构化评分证据。
    // 旧记录没有这些键，填 null / unknown，不默认有效
    snapshot: f.snapshot ?? null, baselineSnapshot: f.baselineSnapshot ?? null,
    scoreManifest: f.scoreManifest ?? null, scoreCommit: f.scoreCommit ?? null, scoreHash: f.scoreHash ?? null,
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
      // 锁可能恰在 EEXIST 与 stat 之间被对方的退出清理删掉：这不算冲突，立刻重试 mkdir
      let age;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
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

const CATEGORIZED_KEY_RE = /^(a|b|c):(core|upgraded|full)$/;

/** 旧版按等级一份的基准（v3 兼容展示用）；没配，或者三项里有缺的，返回 null。 */
function baselineOf(reg, level) {
  const b = reg.baselines?.[level];
  if (!b || typeof b !== "object") return null;
  return COST_KEYS.every((k) => typeof b[k] === "number" && b[k] > 0) ? b : null;
}

/** 分类基准：键是 <等级>:<core|upgraded|full>，带版本号。 */
const categorizedKey = (level, path) => `${level}:${path}`;

function categorizedBaselineOf(reg, level, path) {
  const map = reg.categorizedBaselines;
  if (!map || typeof map !== "object") return null;
  const b = map[categorizedKey(level, path)];
  if (!b || typeof b !== "object") return null;
  if (typeof b.version !== "number") return null;
  return BUDGET_KEYS.every((k) => typeof b.values?.[k] === "number" && b.values[k] > 0) ? b : null;
}

/**
 * 这条评测自己的基准快照（dispatch 时保存）：full 用 full；core 升级前用 core，
 * close 按结果文件确认 upgraded 后全场累计改用 upgraded，不重置计数。
 */
function baselineSnapshotFor(field) {
  const snaps = field.baselineSnapshot;
  if (!snaps || typeof snaps !== "object") return null;
  const candidates = field.actualPath === "upgraded" ? ["upgraded", "core"]
    : field.variant === "full" ? ["full"] : ["core"];
  for (const path of candidates) {
    const s = snaps[path];
    if (s && typeof s === "object" && typeof s.version === "number"
      && BUDGET_KEYS.every((k) => typeof s.values?.[k] === "number" && s.values[k] > 0)) {
      return { path, ...s };
    }
  }
  return null;
}

/** 终止指标：goal.costPolicy 里 purpose 是 terminate 的指标；没配 costPolicy 时是缺省三项。 */
function terminateMetricsOf(reg) {
  const cp = reg.goal?.costPolicy;
  if (!cp || typeof cp !== "object" || Array.isArray(cp)) return [...TERMINATE_METRICS_DEFAULT];
  const listed = Object.entries(cp)
    .filter(([, v]) => v && typeof v === "object" && v.purpose === "terminate")
    .map(([k]) => k)
    .filter((k) => BUDGET_KEYS.includes(k));
  return listed;
}

/**
 * 预算：和这条评测自己的基准快照比，不跟全局基准。超线判定用原始数值：
 * value >= baseline × 1.2 就算触线（不先四舍五入）；超过 120% 只对 costPolicy 里
 * purpose 为 terminate 的指标（缺省 wallHours / outputTokens / inputTokens）成立。
 * 输出标明比较用的是哪套基准快照（baselinePath + baselineVersion）。
 */
function budgetOf(reg, field, cost) {
  if (!cost || field.variant === "bare") return null;
  const snap = baselineSnapshotFor(field);
  if (!snap) return null;
  const item = (key) => ({
    value: cost[key], baseline: snap.values[key],
    pct: snap.values[key] > 0 ? Math.round((cost[key] / snap.values[key]) * 100) : null,
  });
  const budget = { baselinePath: snap.path, baselineVersion: snap.version, limitMetrics: terminateMetricsOf(reg) };
  for (const key of BUDGET_KEYS) budget[key] = item(key);
  const over120 = BUDGET_KEYS.filter((k) => budget.limitMetrics.includes(k) && cost[k] >= snap.values[k] * 1.2);
  const overBase = BUDGET_KEYS.filter((k) => cost[k] > snap.values[k]);
  budget.level = over120.length > 0 ? "over-120" : overBase.length > 0 ? "over-baseline" : "ok";
  if (over120.length > 0) budget.over120 = over120;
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

// 测试注入口：替换 runSql 的默认实现（sqlite3 CLI）。程序自身不调用它，生产路径永远走默认实现。
let sqlRunnerForTests = null;
/** 测试注入 sqlite 执行器：签名 (db, sql) → { status, stdout, stderr, error }，与 spawnSync 返回形态一致。 */
export function setSqlRunnerForTests(fn) { sqlRunnerForTests = fn; }

/** 跑一条只读查询：默认经 sqlite3 CLI（-readonly，15 秒超时），返回 spawnSync 形态的结果。 */
function runSql(db, sql) {
  if (sqlRunnerForTests) return sqlRunnerForTests(db, sql);
  return spawnSync("sqlite3", ["-readonly", db, sql], { encoding: "utf8", timeout: 15_000 });
}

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
  const r = runSql(dbPath, `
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
);`);
  if (r.error) fail("无法查询会话数据库（sqlite3 不可用）", 1, ["核对 sqlite3 在 PATH 中、EVAL_DB 路径正确"]);
  if (r.status !== 0) fail("会话数据库查询失败（数据库结构或路径有问题）", 1, ["核对 EVAL_DB 指向 zcode 的会话数据库；用 skill-optimize doctor 检查"]);
  if (!r.stdout.trim()) return { found: false };
  return JSON.parse(r.stdout);
}

/** 跑一条只读查询。数据库文件不存在、sqlite3 不可用、查询出错（例如表不存在）都返回 ok=false，不退出。 */
function queryDb(db, sql) {
  if (!dbExists(db)) return { ok: false, out: "" };
  const r = runSql(db, sql);
  if (r.error || r.status !== 0) return { ok: false, out: "" };
  return { ok: true, out: r.stdout.trim() };
}

/**
 * 一次评测的耗时和 token：评测会话和它派出的全部子会话，在 model_usage 表里的全部请求。
 * 每条请求看成一段时间 [started_at, completed_at]（没写 completed_at 的只算开始那一刻）；
 * 重叠的合并，相邻两段之间超过 5 分钟的空等扣掉，剩下的总时长换算成小时（netHours，模型活动耗时）。
 * 墙钟耗时 wallHours 是首请求起点到最后请求终点的墙钟（根 + 全部子会话合在一起看）：
 * 阻塞等后台任务时模型活动耗时几乎不涨，墙钟照样在走，终止指标必须看它。
 * backgroundWaitHours（工具与后台等待耗时）当前没有稳定的宿主数据源，先固定输出 null 占住口径。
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
  const wallStart = spans[0][0];
  const wallEnd = spans.reduce((max, [, end]) => Math.max(max, end), spans[0][1]);
  return {
    requests: rows.length,
    outputTokens: rows.reduce((sum, r) => sum + r[3] + r[4], 0),
    inputTokens: rows.reduce((sum, r) => sum + r[2], 0),
    netHours: netMs / 3.6e6,
    wallHours: (wallEnd - wallStart) / 3.6e6,
    backgroundWaitHours: null,
  };
}

/**
 * 评测会话和它派出的全部子代理里实际出现过的模型：每个会话去重后的 model_id 列表，[[会话id, 模型], ...]。
 * 数据来自 EVAL_DB 的只读查询；数据库、表或行查不到时返回 null（判定「未核实」，close 要拦）。
 */
function sessionTreeModels(dbPath, sessionId) {
  const q = queryDb(dbPath, `${sessionTreeCte(sessionId)}
select json_group_array(json_array(t.session_id, t.model)) from (
  select distinct mu.session_id as session_id, mu.model_id as model from model_usage mu
  where mu.session_id in (select id from tree) and mu.model_id is not null and mu.model_id != ''
) t;`);
  if (!q.ok) return null;
  try {
    const rows = JSON.parse(q.out);
    return Array.isArray(rows) && rows.length > 0 ? rows : null;
  } catch { return null; }
}

/** goal.benchmarkSubagent 统一成模型数组：旧值是单个字符串，新值也可以写 JSON 数组。 */
function subagentModelTargets(value) {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) return value.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
  return [];
}

/**
 * 宣布结束之后，会话又一次有请求的时刻。
 * 标记时间取终止完成（aborted）、被排除、状态改成 terminal、记下「被叫醒已处理」（settledAt）四个时间里最晚的一个；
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
  // 终止流程进行中：stopping 是明确的状态，直接呈现（终止没有走完之前不算已排除的「旧事」）
  if (field.stop?.state === "stopping") {
    const stop = field.stop;
    return {
      ...v, verdict: "stopping",
      terminationId: stop.terminationId, stopAttempt: stop.stopAttempt,
      stoppingAt: stop.startedAt, pendingStopItems: unconfirmedKeys(stop),
      stopExceptions: (stop.exceptions ?? []).length,
    };
  }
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
const ACTIONABLE = new Set(["queued-input", "blocked", "interrupted", "idle", "session-not-found", "scored-active", "db-missing", "aborted-needs-analysis", "reactivated", "stopping"]);

// ---------- 技能身份 ----------
// 技能内容的身份由独立快照承担（snapshot.commit + snapshot.hash）：add 时从回合候选提交物化，
// install 目录之后怎么变都不影响在跑评测。安装目录只用来定位 git 仓库和技能子目录（gitRepoOf）。

// ---------- 独立技能快照：从候选提交物化，之后的评测只认快照，不认会变的安装目录 ----------

/** 目录下全部文件的相对路径（排序），空目录返回空数组。 */
function filesUnder(dir, rel = "") {
  const out = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

/**
 * 快照校验码：把目录里每个文件的 sha256 按「相对路径:文件校验码」排成清单（路径排序），
 * 再对整份清单算一个 sha256。任何文件内容或路径变了，整体校验码就变。
 * 空目录返回 null（物化失败）。
 */
function snapshotHashOf(dir) {
  const files = filesUnder(dir);
  if (files.length === 0) return null;
  const manifest = files
    .map((rel) => `${rel}:${createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex")}`)
    .join("\n");
  return createHash("sha256").update(manifest).digest("hex");
}

/** 现在的快照校验码；目录没了或读不了返回 null（和记录里的对不上）。 */
const snapshotHashOrNull = (field) => {
  try { return snapshotHashOf(field.snapshot.path); } catch { return null; }
};

/**
 * 归档里文件内容的字节合计：按 tar 头逐项读出每个普通文件的大小（八进制，124 偏移起）累加，
 * 目录和 pax 扩展头只占位不计数。tar 有帧开销（每文件 512 头 + 512 对齐 + 结尾块），
 * 归档总长不等于内容合计，所以不能拿归档字节长度直接比。
 */
function tarContentBytes(buf) {
  let total = 0;
  for (let off = 0; off + 512 <= buf.length; ) {
    const header = buf.subarray(off, off + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0| /g, ""), 8) || 0;
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === "0" || type === "\0") total += size;
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return total;
}

/** 技能路径所在的 git 仓库和技能子目录前缀（仓库根相对路径，形如 "skill/"；技能路径就是仓库根时是空串）。 */
function gitRepoOf(skillPath) {
  // 一次调用同时拿仓库根和子目录前缀：两行输出（先 toplevel 后 prefix），非仓库目录同样退出 128
  const r = spawnSync("git", ["-C", skillPath, "rev-parse", "--show-toplevel", "--show-prefix"], { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) fail(`技能路径不是 git 仓库（或 git 读不了）：${skillPath}`, 1, [
    "快照从 git 提交物化：--skill-path 要指向 git 仓库里的技能子目录",
  ]);
  const [top = "", prefix = ""] = r.stdout.split("\n");
  return { repo: top.trim(), prefix: prefix.trim() };
}

/**
 * 从候选提交物化快照：git archive 解包到临时目录（strip 掉仓库前缀），先核对完整性——
 * 解包出的文件字节合计和归档里按 tar 头累加的内容字节合计一致（防归档截断、防解包丢文件），
 * 然后对临时目录算一次校验码，改名到 <评测工作区>/snapshots/<评测名>/ 生效，不再对最终目录复算
 * （改名是原子操作，内容不会变）。
 */
function materializeSnapshot(ws, name, repo, prefix, commit) {
  const snapsRoot = join(ws, "snapshots");
  mkdirSync(snapsRoot, { recursive: true });
  const tmp = join(snapsRoot, `.tmp-${name}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const archive = spawnSync("git", ["-C", repo, "archive", "--format=tar", commit, "--", prefix],
    { encoding: "buffer", timeout: 30_000, maxBuffer: 256 * 1024 * 1024 });
  if (archive.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    fail(`候选提交里归档不出技能内容：${commit.slice(0, 7)} -- ${prefix || "<仓库根>"}`, 1, [
      `核对候选提交是否存在于 ${repo}、里面是否有技能子目录：git -C ${repo} show --stat ${commit.slice(0, 7)}`,
    ]);
  }
  const tarPath = `${tmp}.tar`;
  writeFileSync(tarPath, archive.stdout);
  const depth = prefix.split("/").filter(Boolean).length;
  const untar = spawnSync("tar", ["-xf", tarPath, "-C", tmp, "--strip-components", String(depth)], { encoding: "utf8", timeout: 30_000 });
  rmSync(tarPath, { force: true });
  if (untar.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    fail("快照解包失败（tar 不可用或归档损坏）", 1, [untar.stderr || "核对 tar 在 PATH 中"]);
  }
  const archivedBytes = tarContentBytes(archive.stdout);
  const extractedBytes = filesUnder(tmp).reduce((sum, rel) => sum + statSync(join(tmp, rel)).size, 0);
  if (extractedBytes !== archivedBytes) {
    rmSync(tmp, { recursive: true, force: true });
    fail("快照完整性核对失败（解包出的内容和归档对不上）", 1, ["删除 <评测工作区>/snapshots/ 下的这份快照后重新执行 add"]);
  }
  const hash = snapshotHashOf(tmp);
  if (!hash) {
    rmSync(tmp, { recursive: true, force: true });
    fail(`候选提交 ${commit.slice(0, 7)} 的技能子目录（${prefix || "<仓库根>"}）是空的`, 1, ["核对 --skill-path 指向技能子目录、候选提交里确实有它"]);
  }
  const dest = join(snapsRoot, name);
  rmSync(dest, { recursive: true, force: true });
  renameSync(tmp, dest);
  return { path: dest, commit, hash, createdAt: new Date().toISOString() };
}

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
      parallelCap: PARALLEL_CAP, baselines: emptyBaselines(), categorizedBaselines: {}, fields: [],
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
    okOut({
      scorerModel: reg.scorerModel, lastSeenRubricCommit: reg.lastSeenRubricCommit,
      parallelCap: reg.parallelCap ?? PARALLEL_CAP, baselines: reg.baselines,
      categorizedBaselines: reg.categorizedBaselines ?? {},
      note: "baselines 是旧版按等级一份的基准（兼容展示，provisional 的来自 v3 迁移）；dispatch 和预算比较用 categorizedBaselines（键 <等级>:<流程>）",
    });
    return;
  }
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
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
  const iterationId = flags["--iteration"];
  if (!name) fail("缺少评测名", 2, ["skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --host-model <模型> --brief <评测说明> --iteration <回合>"]);
  if (!FIELD_NAME_RE.test(name)) fail(`评测名不合法：${name}`, 2, ["模板 eval-<级别>-<模型短名>-<技能标识>-<yyyymmdd>-r<N>（和 start-eval.sh 用同一条规则）"]);
  if (!level || !LEVELS.includes(level)) fail("--level 必须是 a|b|c", 2);
  if (level !== name.match(/^eval-([abc])-/)?.[1]) fail(`--level ${level} 和评测名里的级别字母不一致`, 2);
  if (!type || !TYPES.includes(type)) fail("--type 必须是 bare|core|full", 2);
  if (!batch) fail("缺少 --batch <批次号>（同一批的评测用同一个批次号）", 2);
  if (session !== undefined && !SESSION_ID_RE.test(session)) fail("--session 必须是 sess_ 开头的会话 id", 2);
  if (type !== "bare" && (!brief || !brief.trim() || brief.trim().length < 4)) fail("技能类型不是 bare 的评测必须带 --brief <评测说明>（写明这次测什么、技能是哪个版本、预期看到什么结果）", 2);
  if (type === "bare" && iterationId !== undefined) fail("bare 评测不绑定回合、不物化技能快照：去掉 --iteration", 2);
  const identity = join(ws, name, "eval-session.json");
  if (!existsSync(join(ws, name)) || !existsSync(identity)) fail(`评测的工作目录或身份文件不存在：${identity}`, 1, [`先用 <评测工作区>/scripts/start-eval.sh ${name} 新建评测（唯一入口）`]);
  let ident;
  try { ident = JSON.parse(readFileSync(identity, "utf8")); }
  catch { fail(`身份文件不是合法的 JSON：${identity}`, 1, ["检查 eval-session.json 的内容"]); }
  if (ident.level !== level || (type === "bare") !== (ident.skill === "bare")) {
    fail(`身份文件和参数对不上（eval-session.json 里写的是 level=${ident.level}, skill=${ident.skill}）`, 1, ["核对 --level、--type 和新建评测时用的参数一致"]);
  }
  const hostModel = flags["--host-model"];
  if (!hostModel) fail("缺少 --host-model <模型>", 2, ["新建评测会话时用的模型"]);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    if (findField(reg, name)) fail(`这个评测已经记录过：${name}`, 1, ["改属性用 skill-optimize set"]);
    let snapshot = null;
    let version = "none";
    let skillPath = null;
    if (type !== "bare") {
      // 非 bare 必须绑定处于 evaluating 的回合，快照从回合的候选提交物化
      if (iterationId === undefined) fail("非 bare 评测必须绑定评测回合：加 --iteration <回合id>（回合要处于 evaluating）", 2, [
        "先走回合流程：iteration create → approve → implementation-start → register-worker → evaluation-start --candidate-commit <提交号>",
      ]);
      const it = requireIteration(reg, iterationId);
      if (it.state !== "evaluating") {
        fail(`回合 ${iterationId} 的状态是 ${it.state}，add --iteration 只接受 evaluating 的回合`, 1, [
          "状态只按这条路走：draft → approved → implementing → evaluating → closed",
          "skill-optimize iteration status <回合id> 查看现状",
        ]);
      }
      if (!it.candidateCommit) fail(`回合 ${iterationId} 没有候选提交（candidateCommit），不能物化技能快照`, 1, [
        "evaluation-start 时必须带 --candidate-commit <完整提交号>",
      ]);
      if (!COMMIT_RE.test(it.candidateCommit)) fail(`回合 ${iterationId} 的候选提交号不合法：${it.candidateCommit}`, 1);
      skillPath = flags["--skill-path"] ?? join(homedir(), ".agents", "skills", "tree-plant");
      if (!existsSync(skillPath)) fail(`技能目录不存在：${skillPath}`, 2, ["用 --skill-path 指向要测的技能目录"]);
      const { repo, prefix } = gitRepoOf(skillPath);
      const blob = spawnSync("git", ["-C", repo, "cat-file", "-e", `${it.candidateCommit}:${prefix}SKILL.md`], { encoding: "utf8", timeout: 15_000 });
      if (blob.status !== 0) fail(`候选提交 ${it.candidateCommit.slice(0, 7)} 的技能子目录里没有 SKILL.md：${prefix || "<仓库根>"}`, 1, [
        "快照的技能版本从快照内容里读：核对候选提交确实包含被测技能",
      ]);
      snapshot = materializeSnapshot(ws, name, repo, prefix, it.candidateCommit);
      let skm;
      try { skm = readFileSync(join(snapshot.path, "SKILL.md"), "utf8"); }
      catch { fail(`物化出的快照里读不到 SKILL.md：${snapshot.path}`, 1); }
      const m = /^version:\s*(.+)$/m.exec(skm);
      if (!m) fail(`快照的 SKILL.md 里没有写 version：${snapshot.path}`, 1, ["在技能的 SKILL.md frontmatter 里加一行 version: <版本号>，重新出候选提交"]);
      version = m[1].trim();
    }
    const field = migrateField({
      name, batch, level, variant: type, sessionId: session ?? null,
      skillPath, skillRef: type === "bare" ? "bare" : `v${version} (${shortCommit(snapshot?.commit)})`,
      skillVersion: version, skillCommit: snapshot?.commit ?? null,
      // 内容身份由快照承担（snapshot.hash）：安装目录有没有未提交改动不再影响评测
      skillDirty: null, hostModel,
      definitionCard: type === "bare" ? "裸跑对照：不用技能" : brief.trim(),
      status: "created",
      snapshot, iterationId: iterationId ?? null,
    });
    reg.fields.push(field);
    return {
      added: name, batch, status: field.status, skillVersion: version,
      skillCommit: field.skillCommit, iterationId: field.iterationId,
      snapshot: field.snapshot ? { path: field.snapshot.path, commit: field.snapshot.commit, hash: field.snapshot.hash } : null,
      note: field.snapshot ? null : "bare 评测：不物化技能快照",
    };
  });
  okOut(out);
}

/** 提交短号（提示词里的技能引用用）。 */
const shortCommit = (commit) => (commit ?? UNKNOWN).slice(0, 7);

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
  const caps = flags["--caps"];
  const scoreManifest = flags["--score-manifest"];
  const scoreCommit = flags["--score-commit"];
  const scoreHash = flags["--score-hash"];
  const changes = { status, note, needsUser, session, brief, score, analysis, batch, settled, caps, scoreManifest, scoreCommit, scoreHash };
  if (Object.values(changes).every((x) => x === undefined)) fail("没有给任何要改的内容（--status/--note/--needs-user/--session/--brief/--score/--analysis/--batch/--settled/--caps/--score-manifest/--score-commit/--score-hash 至少给一个）", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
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
      if (!field.aborted) fail(`这条评测不在终止完成状态（aborted），用不着分析文档：${name}`, 1, ["--analysis 只用于终止完成（aborted）的评测；终止流程从 skill-optimize terminate 开始"]);
      analysisFile = resolve(ws, analysis);
      let isFile = false;
      try { isFile = statSync(analysisFile).isFile(); } catch { isFile = false; }
      if (!isFile) fail(`分析文档不存在：${analysisFile}`, 1, ["路径按评测工作区根目录解析；确认文档已经写好后再执行"]);
    }
    if (settled !== undefined && !settled.trim()) fail("--settled 后面要写说明", 2, ['例：--settled "已中断，是它之前启动的后台命令把它叫醒的"']);
    // 结构化评分证据：封顶集合（空数组 = 没有封顶）、评分清单、评分程序提交、结果校验码。
    // capSet 一直是 unknown（没登记过）或非空数组的评测，不能当基准下调来源
    let capsValue = null;
    if (caps !== undefined) {
      const parsed = parseJsonArg(caps, "--caps", 'set <评测名> --caps "[]"');
      if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string" && x.trim())) {
        fail("--caps 要是字符串的 JSON 数组（规则封顶的集合；没有封顶写 []）", 2, ['例：--caps "[]"', '例：--caps "[\\"超时未确认\\"]"']);
      }
      capsValue = parsed.map((x) => x.trim());
    }
    if (scoreCommit !== undefined && !COMMIT_RE.test(scoreCommit.trim())) fail("--score-commit 要是 40 位的完整提交号", 2);
    if (scoreHash !== undefined && !/^[0-9a-f]{64}$/.test(scoreHash.trim())) fail("--score-hash 要是 64 位的内容校验码（sha256）", 2);
    let manifestFile = null;
    if (scoreManifest !== undefined) {
      manifestFile = resolve(ws, scoreManifest);
      let isFile = false;
      try { isFile = statSync(manifestFile).isFile(); } catch { isFile = false; }
      if (!isFile) fail(`评分清单文件不存在：${manifestFile}`, 1, ["路径按评测工作区根目录解析；评分清单生成后再登记"]);
    }
    const onlyStatus = [note, needsUser, session, brief, score, analysis, batch, settled, caps, scoreManifest, scoreCommit, scoreHash].every((x) => x === undefined);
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
    if (capsValue !== null) field.capSet = capsValue;
    if (manifestFile !== null) field.scoreManifest = manifestFile;
    if (scoreCommit !== undefined) field.scoreCommit = scoreCommit.trim();
    if (scoreHash !== undefined) field.scoreHash = scoreHash.trim();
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
      // 低于基准只对预算的三项指标算，和这条评测自己的基准快照比（bare、没快照的没有比较对象）
      const snap = field.excluded || field.aborted ? null : baselineSnapshotFor(field);
      const below = !field.cost || !snap ? [] : BUDGET_KEYS.filter((k) => field.cost[k] < snap.values[k]);
      scored = { cost: field.cost, budget, ...(below.length > 0 ? { belowBaseline: below } : {}) };
    }
    return {
      field: name, status: field.status, needsUser: field.needsUser, sessionIds: field.sessionIds, scoredBatch: field.scoredBatch,
      ...(scored ?? {}),
      ...(score !== undefined ? { score: field.score } : {}),
      ...(analysisFile !== null ? { analysis: field.aborted.analysis } : {}),
      ...(settled !== undefined ? { settledAt: field.settledAt } : {}),
      ...(capsValue !== null ? { capSet: field.capSet } : {}),
      ...(manifestFile !== null ? { scoreManifest: field.scoreManifest } : {}),
      ...(scoreCommit !== undefined ? { scoreCommit: field.scoreCommit } : {}),
      ...(scoreHash !== undefined ? { scoreHash: field.scoreHash } : {}),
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
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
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

function cmdAbort() {
  fail("abort 已停用：终止评测改用 skill-optimize terminate <评测名> --reason \"<原因>\"", 2, [
    "terminate 是唯一终止入口：先把评测置为 stopping，再凭宿主逐项停止证据进入 aborted",
    "超线（基准 120%）时监控任务会自己调用终止逻辑，不用手动 abort",
  ]);
}

/**
 * dispatch 检查里只读不改的部分。verify-dispatch 也用它（probe=true 时跳过「这条评测自己的」检查：
 * 会话和快照都还没有，只查批次、并行上限和分类基准这类全局条件）。
 */
function dispatchGate(reg, field, db, cap, { probe = false } = {}) {
  const blockers = [];
  if (!field.definitionCard || !field.definitionCard.trim()) blockers.push("缺评测说明——用 skill-optimize set <评测名> --brief <一句话说明> 补上（写明这次测什么、技能是哪个版本、预期看到什么结果）");
  // verify-dispatch 用虚构评测做预检，会话还没建，「缺会话 id」和它无关，跳过
  if (!field.sessionId && !probe) blockers.push("缺会话 id——建好评测会话后，用 skill-optimize set <评测名> --session <会话id> 补上");
  // 分类基准：full 用 full；core 启动的评测要 core 和 upgraded 两套（升级后按 upgraded 继续比）
  if (field.variant !== "bare") {
    const need = field.variant === "full" ? ["full"] : ["core", "upgraded"];
    const missing = need.filter((path) => !categorizedBaselineOf(reg, field.level, path));
    if (missing.length > 0) {
      blockers.push(`等级 ${field.level} 的 ${missing.join("、")} 基准还没有建立——先建分类基准（skill-optimize baseline init ${field.level} --path <core|upgraded|full> --values <墙钟小时>,<输出token>,<输入token> --user-ruling "<原文>"）`);
    }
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
  if (probe) return blockers;
  if (field.sessionId && dbExists(db)) {
    const sig = treeSignals(db, field.sessionId);
    if (!sig.found) blockers.push("会话在会话数据库里不存在——核对 skill-optimize set --session 是不是写错了");
  }
  // 技能快照：重算内容校验码，和 add 时记下的对不上就拦（没有人工放行入口）
  if (field.variant !== "bare") {
    if (!field.snapshot) blockers.push("缺技能快照（v4 早期记录）：重新用 add --iteration 记录评测，从候选提交物化快照");
    else {
      const now = snapshotHashOrNull(field);
      if (now !== field.snapshot.hash) {
        blockers.push("技能快照校验不一致：快照目录和 add 时记下的校验码对不上（被改过或被删了）。没有放行入口——重建评测或换名字重新 add");
      }
    }
  }
  return blockers;
}

/** dispatch 要保存的基准快照：full 存 full；core 存 core 和 upgraded 两套。缺基准在 dispatchGate 已拦。 */
function baselineSnapshotAtDispatch(reg, field) {
  const paths = field.variant === "full" ? ["full"] : field.variant === "core" ? ["core", "upgraded"] : [];
  const snap = {};
  for (const path of paths) {
    const base = categorizedBaselineOf(reg, field.level, path);
    snap[path] = { version: base.version, values: { ...base.values } };
  }
  return Object.keys(snap).length > 0 ? snap : null;
}

function cmdDispatch({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    if (field.status !== "created") fail(`状态是 ${field.status}，只有 created 的评测可以启动`, 1);
    const cap = Number(reg.parallelCap) || PARALLEL_CAP;
    const blockers = dispatchGate(reg, field, db, cap);
    if (blockers.length > 0) fail("启动前检查没有通过（评测记录未改动）", 1, blockers);
    field.status = "dispatched";
    field.dispatchedAt = new Date().toISOString();
    // 把当时的分类基准存成这条评测自己的快照：之后全局基准怎么调，这条评测仍和旧快照对账
    field.baselineSnapshot = baselineSnapshotAtDispatch(reg, field);
    return {
      field: name, status: "dispatched", baselineSnapshot: field.baselineSnapshot,
      snapshotVerified: field.variant === "bare" ? null : true,
      next: ["评测会话的第一轮回复写进会话数据库之后，跑 experiment-preflight --session；随后起一个 zsession-wait 后台等待任务"],
    };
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
  // 预检用一个虚构的评测代入检查。会话和快照还没建，这两项和本命令无关，跳过
  const probe = migrateField({ name: `eval-${level ?? "a"}-probe-${batch}`, batch, level: level ?? "a", variant: type, definitionCard: "probe", sessionId: null });
  const blockers = dispatchGate(reg, probe, db, cap, { probe: true });
  okOut({
    batch, level: level ?? null, type, canDispatch: blockers.length === 0, blockers,
    note: level === undefined
      ? "没有给 --level，所以没有检查任何等级的基准；要检查某个等级的基准，加 --level a|b|c"
      : "本命令只读，不改评测记录；真正启动用 skill-optimize dispatch <评测名>",
  });
  if (blockers.length > 0) process.exitCode = 1;
}

// 测试注入口：替换 porcelainOf 的默认实现（git status --porcelain）。程序自身不调用它，生产路径永远走默认实现。
let porcelainRunnerForTests = null;
/** 测试注入 porcelain 执行器：签名 (dir) → { status, stdout, stderr, error }，与 spawnSync 返回形态一致。 */
export function setPorcelainRunnerForTests(fn) { porcelainRunnerForTests = fn; }

/** 目录的未提交改动清单（git status --porcelain，每行一条），返回 spawnSync 形态的结果。 */
function porcelainOf(dir) {
  if (porcelainRunnerForTests) return porcelainRunnerForTests(dir);
  return spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
}

/** close 检查里只读不改的部分。 */
function closeGate(reg, field, dbPath, ws, quietMs) {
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
  const git = porcelainOf(join(ws, field.name));
  const dirty = git.status === 0 ? git.stdout.split("\n").filter((l) => l.length > 0).length : null;
  checks.push({ check: "评测的工作目录没有未提交的改动（dirty=0）", ok: dirty === 0, detail: { dirty } });
  // 技能快照：重算内容校验码，和 add 时记下的对不上，这次评测的结果就不是这一版技能的
  let snapshotNow = null;
  if (field.variant !== "bare" && field.snapshot) {
    snapshotNow = snapshotHashOrNull(field);
    const same = snapshotNow !== null && snapshotNow === field.snapshot.hash;
    checks.push({
      check: "技能快照内容和 add 时一致（重算校验码一致）",
      ok: same,
      ...(same ? { detail: { snapshot: field.snapshot.path, hash: field.snapshot.hash } } : {}),
      ...(!same ? { snapshotInvalid: true, message: `快照 ${field.snapshot.path} 在评测期间变过（记下的是 ${field.snapshot.hash.slice(0, 12)}…，现在是 ${snapshotNow === null ? "快照目录没了" : `${snapshotNow.slice(0, 12)}…`}）。这次评测无效：close 会把它标记为排除、阻止评分，没有人工放行入口` } : {}),
    });
  }
  // 实际模型：根会话必须和登记的宿主模型一致；配置了 benchmarkSubagent 时，
  // 子会话出现过的模型集合必须覆盖目标模型。数据来自 EVAL_DB 只读查询，查不到按未核实拦下
  const pairs = field.sessionId ? sessionTreeModels(dbPath, field.sessionId) : null;
  const rootModels = pairs ? [...new Set(pairs.filter(([id]) => id === field.sessionId).map(([, m]) => m))] : null;
  checks.push({
    check: "根会话的实际模型和登记的宿主模型一致",
    ok: rootModels !== null && rootModels.length === 1 && rootModels[0] === field.hostModel,
    detail: { hostModel: field.hostModel, rootModels: rootModels ?? "未核实（模型数据查不到）" },
  });
  const subTargets = subagentModelTargets(reg.goal?.benchmarkSubagent);
  if (subTargets.length > 0) {
    const childModels = pairs ? [...new Set(pairs.filter(([id]) => id !== field.sessionId).map(([, m]) => m))] : null;
    const missing = childModels === null ? subTargets : subTargets.filter((m) => !childModels.includes(m));
    checks.push({
      check: "子会话出现过的模型集合覆盖 goal.benchmarkSubagent 的目标模型",
      ok: childModels !== null && missing.length === 0,
      detail: { targets: subTargets, childModels: childModels ?? "未核实（模型数据查不到）", ...(missing.length > 0 ? { missing } : {}) },
    });
  }
  return { checks, v, snapshotNow, allOk: checks.every((c) => c.ok) };
}

function cmdClose({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    if (!["dispatched", "running"].includes(field.status)) fail(`状态是 ${field.status}，只有 dispatched / running 的评测可以确认结束`, 1, ["评分用 skill-optimize score-ready；停用用 skill-optimize set --status archived --note <原因>"]);
    // 终止流程进行中的评测不能确认「正常结束」：先走完终止（全部停止证据确认进入 aborted）
    if (field.stop?.state === "stopping") {
      fail(`评测 ${name} 在终止流程里（stopping，${field.stop.terminationId}）：不能确认正常结束`, 1, [
        "先走完终止流程（terminate --evidence 全部确认进入 aborted），或用 skill-optimize reconcile 核对停止现状",
      ]);
    }
    const quietMs = Number(flags["--quiet-sec"] ?? QUIET_MS_DEFAULT / 1000) * 1000;
    const { checks, v, snapshotNow } = closeGate(reg, field, db, ws, quietMs);
    const failed = checks.filter((c) => !c.ok);
    const snapshotInvalid = failed.some((c) => c.snapshotInvalid === true);
    // 快照变过是唯一的「close 自己判无效」的情形：标记排除、阻止评分，然后以退出 1 报告。
    // 别的检查没过一律原样拦下，记录不动。
    if (snapshotInvalid) {
      const now = new Date().toISOString();
      field.excluded = true;
      field.excludedAt = now;
      field.notes.push({ at: now, note: `技能快照在评测期间变过（重算校验码 ${snapshotNow === null ? "快照目录没了" : snapshotNow.slice(0, 12)}，记下的是 ${field.snapshot.hash.slice(0, 12)}）：close 判定这次评测无效，已阻止评分` });
      return { field: name, invalid: true, reason: "技能快照校验不一致", excluded: true, excludedAt: now, status: field.status, checks: failed };
    }
    if (failed.length > 0) {
      fail("结束检查没有通过（评测记录未改动）", 1, failed.map((c) => `${c.check} —— ${c.message ?? JSON.stringify(c.detail)}`).concat(["不确定评测是否真的停下时，先用 zsession-wait 确认，再重试"]));
    }
    const cost = costOf(db, field.sessionId ?? "");
    const now = new Date().toISOString();
    field.status = "terminal";
    field.terminalAt = now;
    field.cost = cost;
    // 实际流程在确认结束时按结果文件记下（v4）：core 记录交出 full 结果文件记成 upgraded
    if (v.terminalVariant) field.actualPath = v.terminalVariant;
    if (v.needsUser && !field.needsUser) field.needsUser = v.needsUser;
    const budget = budgetOf(reg, field, cost);
    // 升级前已成立的超线事实保留：core 启动、确认 upgraded 的评测，把升级前按 core 基准的判断记进 notes
    let preUpgrade = null;
    if (field.actualPath === "upgraded" && field.baselineSnapshot?.core && cost) {
      const coreBudget = budgetOf(reg, { ...field, actualPath: "core" }, cost);
      if (coreBudget && coreBudget.level !== "ok") {
        preUpgrade = { baselinePath: coreBudget.baselinePath, level: coreBudget.level, over120: coreBudget.over120 ?? [] };
        field.notes.push({ at: now, note: `升级前按 core 基准已${coreBudget.level === "over-120" ? "触发 120% 终止线" : "超基准"}（${(coreBudget.over120 ?? []).join("、")}）；确认 upgraded 后全场累计成本改按 upgraded 基准继续比较，这条事实保留` });
      }
    }
    return {
      field: name, status: "terminal", needsUser: field.needsUser, childCount: v.childCount,
      terminalFile: v.terminalFile, actualPath: field.actualPath, cost, budget,
      ...(preUpgrade ? { preUpgrade } : {}),
      ...(v.chainUpgrade ? { chainUpgrade: true, chainNote: v.chainNote } : {}),
    };
  });
  if (out?.invalid === true) process.exitCode = 1;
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
    if (f.excluded) blockers.push(`${f.name} 已被排除（skill-optimize exclude 或终止流程），不计入证据`);
    if (f.status !== "terminal") blockers.push(`${f.name} 的状态是 ${f.status}（评分要求 terminal——先执行 skill-optimize close）`);
    const v = verdictOf(f, db, ws);
    if (!["finished", "finished-bare"].includes(v.verdict)) blockers.push(`${f.name} 的程序判断结果是 ${v.verdict}（评分要求 finished / finished-bare）`);
  }
  if (new Set(fields.map((f) => f.batch)).size > 1 || new Set(fields.map((f) => f.level)).size > 1 || new Set(fields.map((f) => f.variant)).size > 1) {
    blockers.push("一份评分清单只能放同批次、同等级、同技能类型的评测");
  }
  if (!fields[0].batch && flags["--batch"] === undefined) fail("这条评测没有批次号，清单名没法自动生成：请加 --batch <评分清单名>", 2);
  const batch = manifestNameOf(fields[0], flags["--batch"]);
  const runs = runSql(db,
    `select count(*) from dwf_run where cwd = '${sessEsc(rubric)}' and status in ('pending','running');`);
  const activeRuns = Number((runs.stdout || "0").trim());
  if (activeRuns > 0 && !flags["--allow-parallel"]) {
    blockers.push(`评分目录里有 ${activeRuns} 个正在跑的评分流程——确认要同时评两批时，加 --allow-parallel <理由>`);
  }
  const manifestPath = join(rubric, "scores", "experiments", `${batch}.json`);
  if (existsSync(manifestPath) && !flags["--force"]) {
    blockers.push(`清单已经存在：${manifestPath}——确实是要重跑（上一次失败、没有评分记录）时加 --force`);
  }
  if (!reg.scorerModel) blockers.push("没有配置评分用的模型——skill-optimize config --scorer-model <模型>");
  if (blockers.length > 0) fail("评分前检查没有通过", 1, blockers);
  // 评分目录状态只产生警告、不拦评分：放在阻断项之后检查，带阻断项的提前退出不再读 git
  const warnings = [];
  const dirty = porcelainOf(rubric);
  if (dirty.status !== 0) warnings.push("评分目录不是 git 仓库，或者读不了——之后没法在里面提交评分记录");
  else {
    const n = dirty.stdout.split("\n").filter((l) => l.length > 0).length;
    if (n > 0) warnings.push(`评分目录里有 ${n} 个未提交的改动（可能是别人留下的，或者往期留下的）——提交评分记录时只暂存这一批的文件，不要整个目录一起暂存`);
  }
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
    return {
      ...v, cost, budget: budgetOf(reg, f, cost),
      stop: f.stop ? {
        terminationId: f.stop.terminationId, state: f.stop.state, stopAttempt: f.stop.stopAttempt,
        reason: f.stop.reason ?? null, startedAt: f.stop.startedAt ?? null,
        pendingStopItems: unconfirmedKeys(f.stop), exceptions: (f.stop.exceptions ?? []).length,
      } : null,
      events: f.events ?? [],
      monitor: f.monitor ?? null,
    };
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
  // 终止流程进行中的评测：terminationId、第几次停止尝试、stopPlan 还没确认的项
  const stopping = rows.filter((r) => r.stop?.state === "stopping").map((r) => ({
    field: r.field, terminationId: r.stop.terminationId, stopAttempt: r.stop.stopAttempt, pendingStopItems: r.stop.pendingStopItems,
  }));
  // 还没处理（handled=false）的超基准事件：主会话恢复后先核对这里
  const unhandledEvents = rows.flatMap((r) => (r.events ?? []).filter((e) => e.handled === false)
    .map((e) => ({ field: r.field, id: e.id, type: e.type, metric: e.metric, firstObservedAt: e.firstObservedAt })));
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
    stopping,
    unhandledEvents,
    closed: rows.filter((r) => r.verdict === "closed").length,
    normal: actionable.length === 0 && finishedAwaitingClose === 0 && overBaseline.length === 0 && over120.length === 0
      && abortedNeedAnalysis.length === 0 && reactivated.length === 0 && stopping.length === 0 && unhandledEvents.length === 0,
  };
  okOut({ summary, fields: rows, note: "汇报现状只引用本命令此刻的输出；running / active-recent 的评测是否真的停下，用 zsession-wait 再确认；stopping 的评测没有宿主逐项停止证据不算已停止" });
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
  const r = runSql(db,
    `select json_object('pending', count(*)) from session_input where session_id='${sessEsc(sessionId)}' and status='admitted' and delivery='queue';`);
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
  // 非 bare 的提示词只引用固定快照，不引用会持续变化的安装目录；
  // 没有快照的旧记录没有可引用的内容来源，拒绝生成
  if (field.variant !== "bare" && !field.snapshot) {
    fail(`这条评测没有技能快照：${name}`, 1, ["v4 早期记录的评测没有快照；重新用 add --iteration 记录评测，从回合候选提交物化快照"]);
  }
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
    .replaceAll("{{技能提交}}", () => field.skillCommit ? field.skillCommit.slice(0, 7) : "unknown")
    .replaceAll("{{技能快照}}", () => field.snapshot?.path ?? "bare");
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
    const r = runSql(db, "select count(*) from session limit 1;");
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

// ---------- 监控与终止服务（watch / terminate / reconcile） ----------
// 宿主能力边界（已核实）：外部 CLI 可以读会话库判断评测会话和它派出的全部子代理、以及在途轮，但不能枚举/停止其他会话的后台任务
// 和进程组；没有终止标记存储和迟到通知抑制；InterruptSession 由宿主主会话调用；默认没有持续事件通道
// （可选 SKILL_OPTIMIZE_EVENT_COMMAND）。所以：监控超基准不退出、只记幂等事件；120% 时启动终止流程；
// 没有宿主逐项停止证据就一直保持 stopping，不伪造自动停止。

/** 服务身份：--actor-session 覆盖环境变量 EVAL_SESSION；缺失或格式不对退出 2。 */
function requireActor(flags, what) {
  const actor = flags["--actor-session"] ?? process.env.EVAL_SESSION ?? null;
  if (!actor) fail(`当前会话身份不明：${what} 是监控/终止服务的写入口，要标明是谁在执行`, 2, [
    "设置环境变量 EVAL_SESSION 为当前会话 id，或用 --actor-session <会话id>",
  ]);
  if (!SESSION_ID_RE.test(actor)) fail(`会话 id 不合法：${actor}`, 2);
  return actor;
}

const genTerminationId = () => `term-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

/** stopPlan 里还没拿到宿主确认证据的项（evidence 缺失或 confirmed 不是 true 都算没确认）。 */
const unconfirmedKeys = (stop) => (stop.stopPlan ?? []).filter((x) => x.evidence?.confirmed !== true).map((x) => x.key);
const planConfirmed = (stop) => unconfirmedKeys(stop).length === 0;

/** 评测会话和它派出的全部子会话的只读信号；数据库不存在、查不了时返回 null（stopPlan 里如实标「未核实」，不编数据）。 */
function stopSignalsOf(dbPath, sessionId) {
  if (!sessionId || !dbExists(dbPath)) return null;
  const staleCutoff = Date.now() - STALE_RUNNING_MS_DEFAULT;
  const q = queryDb(dbPath, `${sessionTreeCte(sessionId)}
select json_object(
  'found', (select count(*) from session where id = '${sessEsc(sessionId)}'),
  'subtreeSize', (select count(*) from tree),
  'childCount', (select count(*) from session where id in (select id from tree) and parent_id is not null),
  'lastActivityMs', (select coalesce(max(time_updated), 0) from session where id in (select id from tree)),
  'runningTools', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at >= ${staleCutoff}),
  'runningToolsStale', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at < ${staleCutoff}),
  'pendingInputs', (select count(*) from session_input where session_id in (select id from tree) and status = 'admitted' and delivery = 'queue'),
  'activeRuns', (select count(*) from dwf_run where parent_session_id in (select id from tree) and status in ('pending','running'))
);`);
  if (!q.ok) return null;
  try { return JSON.parse(q.out); } catch { return null; }
}

/** 评测会话派出的全部子会话的 id；查不了返回 null。 */
function childSessionIdsOf(dbPath, sessionId) {
  const q = queryDb(dbPath, `${sessionTreeCte(sessionId)}
select coalesce(json_group_array(id), json_array()) from session where id in (select id from tree) and parent_id is not null;`);
  if (!q.ok) return null;
  try { const v = JSON.parse(q.out); return Array.isArray(v) ? v : null; } catch { return null; }
}

/**
 * 结构化 stopPlan：六项停止动作。capability 两档——cli-unavailable（本程序做不了，也没有数据），
 * host-action-required（本程序能从会话数据库核实事实、列清单，执行必须由宿主做）。
 * 能从 EVAL_DB 只读核实的事实（最近活动、全部子会话清单、可见在途工具、排队输入）写进各项的 dbFacts 作辅助证据。
 */
function buildStopPlan(field, dbPath) {
  const sig = stopSignalsOf(dbPath, field.sessionId ?? "");
  const found = (sig?.found ?? 0) > 0;
  const children = found ? childSessionIdsOf(dbPath, field.sessionId) : null;
  const observed = {
    at: new Date().toISOString(),
    sessionId: field.sessionId ?? null,
    sessionFound: found,
    subtreeSize: sig?.subtreeSize ?? null,
    childSessions: children,
    lastActivityAt: sig && sig.lastActivityMs > 0 ? new Date(sig.lastActivityMs).toISOString() : null,
    runningTools: sig?.runningTools ?? null,
    runningToolsStale: sig?.runningToolsStale ?? null,
    activeRuns: sig?.activeRuns ?? null,
    pendingInputs: sig?.pendingInputs ?? null,
  };
  const items = [
    {
      key: "interrupt-current-round",
      title: "打断评测会话当前执行轮（如有在途轮）",
      capability: "host-action-required",
      detail: "本程序不能打断会话。由宿主主会话执行：先用 WaitSessions 查询目标根会话，拿到当前执行轮的 executionId，再用 InterruptSession 按 executionId 打断当前轮；没有在途轮时在证据里写明已核实为空。",
      dbFacts: { runningTools: observed.runningTools, runningToolsStale: observed.runningToolsStale, activeRuns: observed.activeRuns, lastActivityAt: observed.lastActivityAt },
      evidence: null,
    },
    {
      key: "background-tasks",
      title: "停止评测会话和它派出的全部子会话的后台任务",
      capability: "cli-unavailable",
      detail: "外部 CLI 不能枚举或停止其他会话的后台任务。由宿主枚举评测根会话及全部子会话的后台任务并逐个停止，确认没有残留后在证据里写明停止方式。",
      dbFacts: null,
      evidence: null,
    },
    {
      key: "child-sessions",
      title: "停止全部子会话",
      capability: "host-action-required",
      detail: "全部子会话的清单能从会话数据库只读读出（见 dbFacts.childSessions），停止动作要由宿主逐个执行。",
      dbFacts: { childSessions: children, subtreeSize: observed.subtreeSize },
      evidence: null,
    },
    {
      key: "queued-inputs",
      title: "清空排队输入",
      capability: "host-action-required",
      detail: "排队中的输入能从会话数据库看到（dbFacts.pendingInputs），取消要由宿主执行。",
      dbFacts: { pendingInputs: observed.pendingInputs },
      evidence: null,
    },
    {
      key: "timers-late-notifications",
      title: "取消定时唤醒并抑制迟到通知",
      capability: "cli-unavailable",
      detail: "当前宿主没有终止标记存储和迟到通知抑制能力：停止之后到达的完成通知和定时任务只能由 reconcile 记录异常。宿主具备该能力后，在证据里写明抑制已生效；这一项不确认，评测不能进入 aborted。",
      dbFacts: null,
      evidence: null,
    },
    {
      key: "process-groups",
      title: "清理评测派生的进程组",
      capability: "cli-unavailable",
      detail: "进程归属不能靠工作目录字符串或临时进程搜索猜测。由宿主按真实任务登记清理评测派生的进程组，确认没有残留后在证据里写明。",
      dbFacts: null,
      evidence: null,
    },
  ];
  return { items, observed };
}

/** 用最新的会话库事实刷新 stopPlan 各项的 dbFacts 和 observed 快照；已登记的证据保留。 */
function refreshStopPlan(field, dbPath) {
  const { items, observed } = buildStopPlan(field, dbPath);
  const stop = field.stop;
  for (const item of stop.stopPlan) {
    const fresh = items.find((x) => x.key === item.key);
    if (fresh) item.dbFacts = fresh.dbFacts;
  }
  stop.observed = observed;
  stop.planRefreshedAt = observed.at;
}

/**
 * 终止标记之后的会话活动（只读会话库）：新请求、新在途工具、排队输入、在跑的评分流程。
 * 请求按开始时间晚于终止标记算（开始于标记之前的请求是停止时已经在途的，由 interrupt 项负责）；
 * 排队输入和评分流程没有时间戳可比，按存在算。数据库查不了时 observable=false，不当成活动。
 */
function activityOf(dbPath, field, sinceIso) {
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs) || !field.sessionId || !dbExists(dbPath)) return { observable: false };
  const q = queryDb(dbPath, `${sessionTreeCte(field.sessionId)}
select json_object(
  'newRequests', (select count(*) from model_usage where session_id in (select id from tree) and started_at > ${sinceMs}),
  'lastRequestAt', (select coalesce(max(started_at), 0) from model_usage where session_id in (select id from tree) and started_at > ${sinceMs}),
  'newRunningTools', (select count(*) from tool_usage where session_id in (select id from tree) and status = 'running' and started_at > ${sinceMs}),
  'pendingInputs', (select count(*) from session_input where session_id in (select id from tree) and status = 'admitted' and delivery = 'queue'),
  'activeRuns', (select count(*) from dwf_run where parent_session_id in (select id from tree) and status in ('pending','running'))
);`);
  if (!q.ok) return { observable: false };
  try { return { observable: true, ...JSON.parse(q.out) }; } catch { return { observable: false }; }
}

const activityFlagOf = (a) => a?.observable === true
  && (a.newRequests > 0 || a.newRunningTools > 0 || a.pendingInputs > 0 || a.activeRuns > 0);

const EVIDENCE_EXAMPLE = '停止证据文件例：{"queued-inputs":{"confirmed":true,"method":"宿主清空了排队输入","at":"2026-01-01T00:00:00Z","actorSession":"sess_main"}}（也可以是数组，元素带 key 字段）';

/** 读取并校验一份停止证据文件：每项要有 key、confirmed（布尔）、method、at（ISO 时间）、actorSession。 */
function loadEvidenceFile(p) {
  const abs = resolve(p);
  let raw;
  try { raw = readFileSync(abs, "utf8"); }
  catch { fail(`停止证据文件不存在：${abs}`, 1); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { fail(`停止证据文件不是合法的 JSON：${abs}（${e.message}）`, 2, [EVIDENCE_EXAMPLE]); }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" ? Object.entries(parsed).map(([key, rest]) => ({ key, ...rest })) : null;
  if (!Array.isArray(items) || items.length === 0) fail("停止证据要是非空对象（键是 stopPlan 项的 key）或非空数组（元素带 key）", 2, [EVIDENCE_EXAMPLE]);
  return items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail("停止证据的每一项都要是对象", 2, [EVIDENCE_EXAMPLE]);
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) fail("停止证据项缺 key（stopPlan 项的 key）", 2, ["stopPlan 的项：interrupt-current-round、background-tasks、child-sessions、queued-inputs、timers-late-notifications、process-groups"]);
    if (typeof item.confirmed !== "boolean") fail(`停止证据 ${key}.confirmed 要是 true 或 false`, 2);
    if (typeof item.method !== "string" || !item.method.trim()) fail(`停止证据 ${key}.method 要是非空字符串（写明怎么确认的）`, 2);
    if (typeof item.at !== "string" || !Number.isFinite(Date.parse(item.at))) fail(`停止证据 ${key}.at 要是 ISO 时间`, 2);
    if (typeof item.actorSession !== "string" || !item.actorSession.trim()) fail(`停止证据 ${key}.actorSession 要是非空字符串（谁确认的）`, 2);
    return { key, confirmed: item.confirmed, method: item.method.trim(), at: item.at, actorSession: item.actorSession.trim() };
  });
}

/** 把证据登记进 stopPlan（键对不上当前 stopPlan 就拒绝；confirmed=false 也登记，只是不算确认）。 */
function applyEvidence(stop, items) {
  for (const item of items) {
    const target = stop.stopPlan.find((x) => x.key === item.key);
    if (!target) fail(`停止证据的 key 不在这条评测的 stopPlan 里：${item.key}`, 1, [`stopPlan 的项：${stop.stopPlan.map((x) => x.key).join("、")}`]);
    target.evidence = { confirmed: item.confirmed, method: item.method, at: item.at, actorSession: item.actorSession };
  }
}

/** 全部 stopPlan 项确认后进入 aborted：这是「真实停止」的唯一达成方式，不用静默或归档代替。 */
function completeStop(field, now) {
  const stop = field.stop;
  stop.state = "aborted";
  stop.abortedAt = now;
  stop.history.push({ at: now, action: "stop-confirmed", pendingStopItems: [] });
  field.aborted = { at: now, reason: stop.reason, analysis: field.aborted?.analysis ?? null };
  field.notes.push({ at: now, note: `停止证据齐全（${stop.terminationId}）：进入 aborted。停止之后的完成通知、定时任务只能由 reconcile 记录异常，不能再次启动工作` });
}

/** terminate / reconcile 的统一输出。 */
function terminateOutput(field, extra = {}) {
  const stop = field.stop;
  const out = {
    field: field.name,
    terminationId: stop.terminationId,
    state: stop.state,
    stopAttempt: stop.stopAttempt,
    stoppingAt: stop.startedAt,
    reason: stop.reason,
    actorSession: stop.actorSession,
    stopPlan: stop.stopPlan,
    pendingStopItems: unconfirmedKeys(stop),
    stopExceptions: stop.exceptions ?? [],
  };
  if (stop.state === "stopping" && extra.note === undefined) {
    out.note = "保持 stopping：没有宿主逐项确认的停止证据不算已停止；补证据用 terminate <评测名> --evidence <json文件>，核对新活动用 reconcile <评测名>";
  }
  return { ...out, ...extra };
}

/**
 * 终止流程（watch 和 terminate 命令共用）。服务身份只改这一条评测的停止状态和证据，走同一个写事务和 revision。
 * 首次执行：建 terminationId、置 stopping、生成 stopPlan，可同时登记证据。重复执行：
 * 无新活动且无未完成动作时只返回现状；有新活动或未完成动作时重新执行并递增 stopAttempt，
 * 保留同一 terminationId，不清空已有证据和分析文档。
 */
function executeTerminate(ws, name, { reason, actor, evidenceItems = [], via = "cli", expectedRevision } = {}) {
  return withWriteTransaction(ws, { expectedRevision }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    const now = new Date().toISOString();
    const db = dbOf();
    if (!field.stop) {
      if (reason === undefined || !String(reason).trim()) fail("首次终止必须带 --reason \"<原因>\"", 2, ["skill-optimize terminate <评测名> --reason \"<原因>\""]);
      const { items, observed } = buildStopPlan(field, db);
      field.stop = {
        terminationId: genTerminationId(),
        reason: reason.trim(), startedAt: now, stopAttempt: 1,
        actorSession: actor, state: "stopping",
        stopPlan: items, observed, exceptions: [], history: [{ at: now, action: "terminate-start", actor, via }],
      };
      // 被终止的评测不计入证据、不能评分（有效评测不允许有终止）
      if (!field.excluded) { field.excluded = true; field.excludedAt = now; }
      if (field.monitor?.sessionId === actor) field.monitor = null;
      field.notes.push({ at: now, note: `终止流程启动（${field.stop.terminationId}，原因：${reason.trim()}）：置为 stopping，等宿主逐项确认停止证据，不算已停止` });
      applyEvidence(field.stop, evidenceItems);
      if (planConfirmed(field.stop)) completeStop(field, now);
      return terminateOutput(field, { reExecuted: false, newActivity: null });
    }
    const stop = field.stop;
    const act = activityOf(db, field, stop.startedAt);
    const active = activityFlagOf(act);
    if (stop.state === "aborted") {
      if (!active) return { __noop: terminateOutput(field, { reExecuted: false, newActivity: false, alreadyAborted: true }) };
      // 已宣布停止又出现新活动：回 stopping 重新执行，已有证据和分析文档保留
      stop.state = "stopping";
      stop.exceptions.push({ at: now, kind: "new-activity", detail: act });
      stop.stopAttempt += 1;
      refreshStopPlan(field, db);
      stop.history.push({ at: now, action: "terminate-restart", actor, via, newActivity: true });
      field.notes.push({ at: now, note: `停止后又发现新活动（${stop.terminationId}）：回到 stopping，第 ${stop.stopAttempt} 次停止尝试；已有证据保留` });
      return terminateOutput(field, { reExecuted: true, newActivity: true });
    }
    const pendingBefore = unconfirmedKeys(stop);
    applyEvidence(stop, evidenceItems);
    const pendingAfter = unconfirmedKeys(stop);
    if (!active && pendingBefore.length === 0 && pendingAfter.length === pendingBefore.length) {
      return { __noop: terminateOutput(field, { reExecuted: false, newActivity: false }) };
    }
    stop.stopAttempt += 1;
    if (active) stop.exceptions.push({ at: now, kind: "new-activity", detail: act });
    refreshStopPlan(field, db);
    stop.history.push({ at: now, action: "terminate-retry", actor, via, newActivity: active, pendingBefore: pendingBefore.length, pendingAfter: pendingAfter.length });
    if (active) field.notes.push({ at: now, note: `stopping 期间发现新活动（${stop.terminationId}）：追加停止异常，第 ${stop.stopAttempt} 次停止尝试` });
    if (planConfirmed(stop)) completeStop(field, now);
    return terminateOutput(field, { reExecuted: true, newActivity: active });
  });
}

function cmdTerminate({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  if (!name) fail("缺少评测名", 2, ["skill-optimize terminate <评测名> --reason \"<原因>\" [--evidence <json文件>]"]);
  const actor = requireActor(flags, "terminate");
  const evidenceItems = (flags["--evidence"] ?? []).flatMap((p) => loadEvidenceFile(p));
  const out = executeTerminate(ws, name, { reason: flags["--reason"], actor, evidenceItems, via: "cli", expectedRevision: flags["--expected-revision"] });
  okOut(out);
}

/**
 * reconcile：从会话数据库只读核对终止标记之后有没有新活动。有就回到 stopping、追加停止异常、
 * 递增 stopAttempt 并刷新 stopPlan；没有新活动时静默不作为停止证据，不自动把 stopping 改成 aborted。
 */
function cmdReconcile({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2, ["skill-optimize reconcile <评测名>"]);
  const actor = requireActor(flags, "reconcile");
  const out = withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    const stop = field.stop;
    if (!stop) fail(`这条评测没有终止流程记录：${name}`, 1, ["先用 skill-optimize terminate <评测名> --reason \"<原因>\" 启动终止流程"]);
    const now = new Date().toISOString();
    const act = activityOf(db, field, stop.startedAt);
    if (activityFlagOf(act)) {
      stop.state = "stopping";
      stop.exceptions.push({ at: now, kind: "new-activity", detail: act, by: actor });
      stop.stopAttempt += 1;
      refreshStopPlan(field, db);
      stop.history.push({ at: now, action: "reconcile-reactivate", actor, newActivity: true });
      field.notes.push({ at: now, note: `reconcile 发现新活动（${stop.terminationId}）：回到 stopping，第 ${stop.stopAttempt} 次停止尝试` });
      return terminateOutput(field, { reconciled: true, newActivity: true, by: actor });
    }
    stop.lastReconcileAt = now;
    stop.lastReconcile = { at: now, quiet: true, by: actor };
    return terminateOutput(field, {
      reconciled: true, newActivity: false, by: actor,
      note: stop.state === "stopping"
        ? "没有新活动；静默不作为停止证据：保持 stopping，进入 aborted 只认 terminate --evidence 的逐项确认"
        : "没有新活动：维持 aborted",
    });
  });
  okOut(out);
}

// ---------- 持续监控（watch） ----------

/** 可选事件通道：设置了 SKILL_OPTIMIZE_EVENT_COMMAND 就用它发送事件 JSON（事件作为第一个参数）；失败不影响监控。 */
function notifyEvent(event) {
  const cmd = process.env.SKILL_OPTIMIZE_EVENT_COMMAND;
  if (!cmd || !cmd.trim()) return { attempted: false };
  const r = spawnSync(cmd, [JSON.stringify(event)], { encoding: "utf8", timeout: 15_000 });
  if (r.error) return { attempted: true, error: `事件通道执行失败：${r.error.message}` };
  if (r.status !== 0) return { attempted: true, error: `事件通道退出码 ${r.status}${r.stderr ? `：${String(r.stderr).trim().slice(0, 200)}` : ""}` };
  return { attempted: true };
}

/** 一次评测（评测会话和它派出的全部子代理）的全部模型请求行（[开始, 结束, 输入, 输出, 推理]）；查不了返回 null。 */
function requestRowsOf(db, sessionId) {
  if (!sessionId || !dbExists(db)) return null;
  const q = queryDb(db, `${sessionTreeCte(sessionId)}
select json_group_array(json_array(started_at, coalesce(completed_at, started_at), coalesce(input_tokens, 0), coalesce(output_tokens, 0), coalesce(reasoning_tokens, 0)))
from model_usage where session_id in (select id from tree);`);
  if (!q.ok) return null;
  try { const rows = JSON.parse(q.out); return Array.isArray(rows) ? rows : null; } catch { return null; }
}

/**
 * 阈值成立时间的推算：从请求区间重放累计值，找到第一次跨过阈值的时刻。
 * token 指标取跨过那条请求的完成时间；墙钟取首请求起点加阈值时长（墙钟走到那刻就算成立）；
 * 模型活动耗时按合并区间重放，取该段结束时间为上限。推算不出返回 null（如实空缺）。
 */
function thresholdMetAtOf(rows, metric, thresholdValue) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => a[0] - b[0]);
  if (metric === "outputTokens" || metric === "inputTokens") {
    let sum = 0;
    for (const [, end, input, output, reasoning] of sorted) {
      sum += metric === "outputTokens" ? output + reasoning : input;
      if (sum > thresholdValue) return new Date(end).toISOString();
    }
    return null;
  }
  if (metric === "wallHours") {
    const wallEnd = sorted.reduce((m, r) => Math.max(m, r[1]), 0);
    const metAtMs = sorted[0][0] + thresholdValue * 3.6e6;
    return wallEnd > metAtMs ? new Date(metAtMs).toISOString() : null;
  }
  if (metric === "netHours") {
    let closed = 0;
    let openStart = null;
    let openEnd = null;
    for (const [start, end] of sorted) {
      if (openStart === null) { openStart = start; openEnd = end; }
      else if (start - openEnd <= GAP_MS) openEnd = Math.max(openEnd, end);
      else { closed += openEnd - openStart; openStart = start; openEnd = end; }
      if (closed + (openEnd - openStart) > thresholdValue * 3.6e6) return new Date(openEnd).toISOString();
    }
    return null;
  }
  return null;
}

/**
 * 超基准事件：幂等落记录（同一事件只写一次：id 是 over-baseline:<指标>），可选走事件通道。
 * 超基准不退出监控；事件由主会话用 status 查询、派 worker 分析。
 */
function recordOverBaselineEvents(ws, name, db, budget) {
  return withWriteTransaction(ws, {}, (reg) => {
    const field = findField(reg, name);
    if (!field) return { __noop: { recorded: [] } };
    const crossed = BUDGET_KEYS.filter((k) => budget[k] && budget[k].value > budget[k].baseline);
    field.events ??= [];
    const added = crossed
      .filter((metric) => !field.events.some((e) => e.id === `over-baseline:${metric}`))
      .map((metric) => ({
        id: `over-baseline:${metric}`,
        type: "over-baseline",
        metric,
        value: budget[metric].value,
        baseline: budget[metric].baseline,
        pct: budget[metric].pct,
        thresholdMetAt: thresholdMetAtOf(requestRowsOf(db, field.sessionId ?? ""), metric, budget[metric].baseline),
        firstObservedAt: new Date().toISOString(),
        handled: false,
        notified: false,
        notifyAt: null,
        notifyError: null,
      }));
    if (added.length === 0) return { __noop: { recorded: [] } };
    for (const event of added) {
      const delivered = notifyEvent(event);
      if (delivered.attempted) {
        event.notified = true;
        event.notifyAt = new Date().toISOString();
        if (delivered.error) event.notifyError = delivered.error;
      }
    }
    field.events.push(...added);
    return { recorded: added.map((e) => e.id) };
  });
}

/** 监控退出时摘掉自己的登记；失败就留给 24 小时接管规则。 */
function clearMonitor(ws, name, actor) {
  try {
    withWriteTransaction(ws, {}, (reg) => {
      const field = findField(reg, name);
      if (!field || field.monitor?.sessionId !== actor) return { __noop: true };
      field.monitor = null;
      return { monitorCleared: true };
    });
  } catch { /* 退出路径的清理失败不影响退出；残留登记 24 小时后可被其他会话接管 */ }
}

const writeWatchLine = (out) => writeSync(1, `${JSON.stringify(out)}\n`);

/**
 * watch 前段：参数校验 + 监控登记（一个评测最多一个监控任务，同会话可重挂；别人的活跃登记拒绝，
 * 超过 24 小时的登记视为残留可接管）。返回单轮检查需要的上下文；不做轮询检查、不注册信号、不退出进程。
 */
function watchSetup({ flags, positional }) {
  const [name] = positional;
  const ws = workspaceOf();
  const db = dbOf();
  if (!name) fail("缺少评测名", 2, ["skill-optimize watch <评测名> [--interval-min <分钟>] [--max-hours <小时>]；身份用 EVAL_SESSION 或 --actor-session"]);
  const actor = requireActor(flags, "watch");
  const intervalMs = (flags["--interval-min"] === undefined ? WATCH_INTERVAL_MIN_DEFAULT : positiveNumber(flags["--interval-min"], "--interval-min", "0.5")) * 60_000;
  const maxMs = (flags["--max-hours"] === undefined ? WATCH_MAX_HOURS_DEFAULT : positiveNumber(flags["--max-hours"], "--max-hours", "8")) * 3_600_000;
  const startedAt = Date.now();
  withWriteTransaction(ws, { expectedRevision: flags["--expected-revision"] }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    const held = field.monitor ?? null;
    const heldAge = held && typeof held.startedAt === "string" ? Date.now() - Date.parse(held.startedAt) : Number.NaN;
    if (held && held.sessionId !== actor && Number.isFinite(heldAge) && heldAge >= 0 && heldAge < MONITOR_STALE_MS) {
      fail(`评测 ${name} 已有监控任务（${held.sessionId} 于 ${held.startedAt} 登记）：一个评测同时只有一个监控任务`, 1, [
        `确认旧任务已停止后，用登记它的同一个会话 id（${held.sessionId}）重挂`,
        "登记超过 24 小时没有更新的会被当作残留，其他会话可以直接接管",
      ]);
    }
    field.monitor = { sessionId: actor, startedAt: new Date().toISOString() };
    return { watching: name, monitor: field.monitor };
  });
  return { name, ws, db, actor, intervalMs, maxMs, startedAt };
}

/**
 * watch 单轮检查：读记录、算程序判断结果和退出决定。只做计算和登记（超基准事件、终止流程、监控摘除），
 * 不写 stdout、不退出进程。返回 { exit: true, line }（要交出的那一行 JSON）或 { exit: false }（继续轮询）。
 */
function watchOnce(ctx) {
  const { name, ws, db, actor, maxMs, startedAt } = ctx;
  const reg = loadRegistry(ws);
  const field = findField(reg, name);
  if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
  const v = verdictOf(field, db, ws);
  const cost = costOfField(field, db);
  const budget = budgetOf(reg, field, cost);
  const base = { run: name, at: new Date().toISOString(), verdict: v.verdict, cost, budget };
  // 已进入 stopping（自己或其他会话启动的终止流程）：交出终止现状后退出
  if (field.stop?.state === "stopping") {
    clearMonitor(ws, name, actor);
    return { exit: true, line: {
      ...base, reason: "stopping",
      terminationId: field.stop.terminationId, stopAttempt: field.stop.stopAttempt,
      stoppingAt: field.stop.startedAt, pendingStopItems: unconfirmedKeys(field.stop),
    } };
  }
  const reason = WATCH_EXIT_VERDICTS.has(v.verdict) || v.verdict.startsWith("finished-outcome-") ? v.verdict
    : Date.now() - startedAt >= maxMs ? "watch-timeout"
    : null;
  if (reason !== null) {
    clearMonitor(ws, name, actor);
    const line = { ...base, reason };
    if (field.variant !== "bare" && !budget) line.baselineMissing = true;
    return { exit: true, line };
  }
  // 超基准不退出：记幂等事件（可选事件通道）后继续监控；终止指标达到 120% 时直接启动终止流程
  if (budget && budget.level !== "ok") {
    const recorded = recordOverBaselineEvents(ws, name, db, budget);
    if ((budget.over120 ?? []).length > 0) {
      const t = executeTerminate(ws, name, {
        reason: `终止指标超 120%（${budget.over120.join("、")}，基准快照 ${budget.baselinePath} v${budget.baselineVersion}）：监控任务自动启动终止流程`,
        actor, via: "watch",
      });
      clearMonitor(ws, name, actor);
      return { exit: true, line: {
        ...base, reason: "terminate-requested",
        terminationId: t.terminationId, stopAttempt: t.stopAttempt,
        stoppingAt: t.stoppingAt, pendingStopItems: t.pendingStopItems,
        ...(recorded.recorded?.length > 0 ? { recordedEvents: recorded.recorded } : {}),
      } };
    }
  }
  return { exit: false };
}

/**
 * 持续监控一条评测：超基准（>100%）不退出，只记幂等事件（可选事件通道），继续监控；
 * 任一终止指标达到基准快照的 120%（原始值 >=，不四舍五入）时直接启动终止流程，进入 stopping 后退出；
 * 评测进入 stopping 或真实终态、或等满 max-hours 时退出。数据库轮询只能保证首次观测后的动作，
 * 不能保证跨越阈值的瞬间止损。前段（watchSetup）与单轮检查（watchOnce）已拆出，这里只留信号注册和轮询循环。
 */
async function cmdWatch(argv) {
  const ctx = watchSetup(argv);
  // 收到停止信号直接退出：不输出任何内容，让调用方分得出「等到了」和「被打断」
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(130));
  for (;;) {
    const step = watchOnce(ctx);
    if (step.exit) { writeWatchLine(step.line); process.exit(0); }
    await sleep(Math.min(ctx.intervalMs, Math.max(0, ctx.maxMs - (Date.now() - ctx.startedAt))));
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
      // 迁移来的旧基准：出处不明，标来源 unknown + 临时（provisional），只能兼容展示——
      // dispatch 和预算比较用的是分类基准，旧基准不能当合格来源，也不能触发下调
      if (b && typeof b === "object") reg.baselines[level] = { source: UNKNOWN, provisional: true, ...b };
    }
    reg.categorizedBaselines = {};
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
  benchmarkSubagent: { kind: "json", parse: (v) => {
    // 评测内子代理实际使用的模型：单个写字符串，多个写 JSON 数组。close 拿它和子会话里
    // 实际出现的模型集合核对（子会话模型必须覆盖这些目标模型）。统一存成数组
    let arr;
    try { arr = JSON.parse(v); } catch { arr = null; }
    if (Array.isArray(arr)) {
      if (arr.length === 0 || !arr.every((x) => typeof x === "string" && x.trim())) {
        fail("benchmarkSubagent 数组的元素要是非空字符串（子代理实际用的模型）", 2, GOAL_SET_USAGE);
      }
      return arr.map((x) => x.trim());
    }
    return [nonEmptyString(v, "benchmarkSubagent")];
  } },
  scoringModel: { kind: "string", parse: (v) => nonEmptyString(v, "scoringModel") },
  analysisSubagent: { kind: "string", parse: (v) => nonEmptyString(v, "analysisSubagent") },
  implementationSubagent: { kind: "string", parse: (v) => nonEmptyString(v, "implementationSubagent") },
  costPolicy: { kind: "json", parse: (v) => {
    const obj = parseJsonArg(v, "costPolicy", 'goal set costPolicy \'{"wallHours":{"purpose":"terminate","limitPct":120},"netHours":{"purpose":"analysis"}}\' --user-ruling "<原文>"');
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || Object.keys(obj).length === 0) {
      fail("costPolicy 要是非空的 JSON 对象（每个成本指标用于分析 analysis 还是终止 terminate，以及各自阈值）", 2, GOAL_SET_USAGE);
    }
    for (const [key, spec] of Object.entries(obj)) {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) fail(`costPolicy.${key} 要是对象`, 2, GOAL_SET_USAGE);
      if (spec.purpose !== "analysis" && spec.purpose !== "terminate") {
        fail(`costPolicy.${key}.purpose 只能是 analysis（用于分析）或 terminate（用于终止）`, 2, GOAL_SET_USAGE);
      }
      if (spec.limitPct !== undefined && (!Number.isFinite(spec.limitPct) || spec.limitPct <= 0)) {
        fail(`costPolicy.${key}.limitPct 要是大于 0 的数字（例如 120）`, 2, GOAL_SET_USAGE);
      }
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
    ...(!historical && goal ? { progressNote: "validRuns 按「实际流程已登记 + 已结束 + 未排除 + 分数达标」现算；快照一致和模型隔离在 close 时核对，评分证据（封顶集合、评分清单）用 set --caps / --score-manifest 登记" } : {}),
  });
}

/** parseArgs 按位置参数返回 [字段, 值]，接成 cmdGoalSet 的参数。 */
const goalSetFromArgs = ({ flags, positional }) => cmdGoalSet({ flags, field: positional[0], value: positional[1] });

// ---------- baseline：分类基准（<等级>:<core|upgraded|full>，带版本号） ----------

const BASELINE_USAGE = [
  "用法: skill-optimize baseline init <等级> --path <core|upgraded|full> --values <墙钟小时>,<输出token>,<输入token> --user-ruling \"<用户裁决原文>\"",
  "用法: skill-optimize baseline set <等级> --path <core|upgraded|full> --source-run <评测名> --reason \"<理由>\"",
  "键是 <等级>:<流程>；upgraded = 按 core 启动、中途转 full 的评测",
];

/** 解析 --values：<墙钟小时>,<输出token>,<输入token>，三个都必须大于 0。写法不对退出 2。 */
function parseBaselineValues(spec) {
  const help = ["写法：<墙钟小时>,<输出token>,<输入token>；三个数都必须大于 0", '例：--values "1.5,1086961,218692226"'];
  const parts = String(spec).split(",").map((s) => s.trim());
  const nums = parts.map((s) => (/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s) && Number(s) > 0 ? Number(s) : null));
  if (parts.length !== 3 || nums.some((n) => n === null)) fail(`--values 的写法不对：${spec}`, 2, help);
  return { wallHours: nums[0], outputTokens: nums[1], inputTokens: nums[2] };
}

/** 基准调整要求 --path 指向已有分类的三类之一；init 是用户开局的保护性上限。 */
function requireBaselineTarget(level, flags) {
  const path = flags["--path"];
  if (!level || !LEVELS.includes(level)) fail("等级只能是 a、b、c", 2, BASELINE_USAGE);
  if (!path || !PATHS.includes(path)) fail("--path 只能是 core、upgraded、full（upgraded = 按 core 启动中途转 full）", 2, BASELINE_USAGE);
  return path;
}

/**
 * baseline init：建立初始基准。只允许两种情形——该键还没有基准，或只有临时基准（provisional）。
 * 已有正式基准时拒绝覆盖；任何一项数值低于现状时拒绝（init 和临时基准都不得触发下调，
 * 下调只能走 baseline set 的合格来源评测）。裁决原文记进 rulings。
 */
function cmdBaselineInit({ flags, positional }) {
  const [level] = positional;
  const ws = workspaceOf();
  const path = requireBaselineTarget(level, flags);
  if (flags["--values"] === undefined) fail("缺少 --values <墙钟小时>,<输出token>,<输入token>", 2, BASELINE_USAGE);
  const values = parseBaselineValues(flags["--values"]);
  const ruling = flags["--user-ruling"];
  if (ruling === undefined || !ruling.trim()) fail("缺少 --user-ruling：建立基准是用户裁决，必须记下原文或记录位置", 2, BASELINE_USAGE);
  const key = categorizedKey(level, path);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    reg.categorizedBaselines ??= {};
    const existing = reg.categorizedBaselines[key] ?? null;
    if (existing) {
      const lowered = BUDGET_KEYS.filter((k) => values[k] < existing.values[k]);
      if (existing.provisional !== true && lowered.length > 0) {
        fail(`baseline init 不能下调：${lowered.join("、")} 低于现状（版本 ${existing.version}）。下调只能来自合格来源评测`, 1, [
          "批间调整用：baseline set <等级> --path <core|upgraded|full> --source-run <合格来源评测> --reason \"<理由>\"",
        ]);
      }
      if (existing.provisional !== true) {
        fail(`${key} 已有正式基准（版本 ${existing.version}）：baseline init 不能覆盖正式基准`, 1, [
          "批间调整用：baseline set <等级> --path <core|upgraded|full> --source-run <合格来源评测> --reason \"<理由>\"",
        ]);
      }
      if (lowered.length > 0) {
        fail(`baseline init 不能下调：${lowered.join("、")} 低于现状（临时基准也不能作为下调起点）`, 1, [
          "下调只能走：baseline set <等级> --path <core|upgraded|full> --source-run <合格来源评测> --reason \"<理由>\"",
        ]);
      }
    }
    const entry = {
      version: (existing?.version ?? 0) + 1,
      values, source: "init", provisional: false,
      ruling: ruling.trim(), updatedAt: new Date().toISOString(),
    };
    reg.categorizedBaselines[key] = entry;
    recordRuling(reg, { kind: `baseline-init:${key}`, session: sessionOf(flags), text: ruling.trim() });
    return { baselineInit: key, version: entry.version, values, note: "只影响之后 dispatch 的评测：已有评测继续用自己的基准快照" };
  });
  okOut(out);
}

/**
 * baseline set：用一条合格来源评测的成本建立新版本基准。来源必须满足 baselineEligible：
 * 同等级同实际流程、非 historical、未排除未终止、有效结束并评分、分数达到 goal.targetScore、
 * 封顶集合为空且结构化登记、评分证据（清单/提交/校验码）齐全、快照校验一致。
 * 任何一项不满足就拒绝。临时基准（provisional）不能作为下调起点。
 */
function cmdBaselineSet({ flags, positional }) {
  const [level] = positional;
  const ws = workspaceOf();
  const path = requireBaselineTarget(level, flags);
  const sourceRun = flags["--source-run"];
  if (!sourceRun) fail("缺少 --source-run <评测名>", 2, BASELINE_USAGE);
  const reason = flags["--reason"];
  if (reason === undefined || !reason.trim()) fail("缺少 --reason \"<理由>\"：基准调整必须记录依据", 2, BASELINE_USAGE);
  const key = categorizedKey(level, path);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const field = findField(reg, sourceRun);
    if (!field) fail(`来源评测没有记录：${sourceRun}`, 1, fieldMissing(sourceRun));
    const problems = [];
    if (field.level !== level) problems.push(`来源评测的等级是 ${field.level}，和目标等级 ${level} 不同`);
    if (field.actualPath !== path) problems.push(`来源评测的实际流程是 ${field.actualPath}，和目标流程 ${path} 不同（actualPath 由 close 按结束检查结果文件登记）`);
    if (field.historical === true) problems.push("来源评测是历史数据（historical），逐项核实之前不能当基准证据");
    if (field.excluded) problems.push("来源评测已被排除，不计入证据");
    if (field.aborted) problems.push("来源评测被终止（abort）过，不是有效结束");
    if (field.status !== "scored") problems.push(`来源评测的状态是 ${field.status}，要求 scored（有效结束并评分）`);
    const targetScore = reg.goal?.targetScore;
    if (typeof targetScore !== "number") problems.push("还没有目标分数（goal.targetScore）：没有合格线就谈不上「分数达标」——先 goal set targetScore");
    else if (!(typeof field.score === "number" && field.score >= targetScore)) {
      problems.push(`来源评测的分数（${typeof field.score === "number" ? field.score : "未记录"}）没有达到 goal.targetScore（${targetScore}）`);
    }
    if (!Array.isArray(field.capSet)) {
      problems.push("来源评测的封顶集合没有结构化登记（capSet 还是 unknown）——set <评测名> --caps \"<json数组>\"（没有封顶写 []）");
    } else if (field.capSet.length > 0) {
      problems.push(`来源评测有规则封顶（capSet：${field.capSet.join("、")}），不能当基准来源`);
    }
    if (!field.scoreManifest || !field.scoreCommit || !field.scoreHash) {
      problems.push("来源评测的评分证据不全（评分清单 / 评分程序提交 / 结果校验码至少缺一）——set --score-manifest / --score-commit / --score-hash 登记");
    }
    if (problems.length > 0) fail(`来源评测 ${sourceRun} 不是合格的基准来源（记录未改动）`, 1, problems);
    if (field.variant !== "bare" && field.snapshot) {
      const now = snapshotHashOrNull(field);
      if (now !== field.snapshot.hash) {
        fail("来源评测的技能快照校验不一致：这份评测的结果对不上它声称的技能版本，不能当基准来源", 1);
      }
    }
    if (!field.cost || BUDGET_KEYS.some((k) => typeof field.cost[k] !== "number" || !(field.cost[k] > 0))) {
      fail("来源评测没有可用的成本记录（墙钟 / token 三项必须都有且大于 0）", 1);
    }
    reg.categorizedBaselines ??= {};
    const existing = reg.categorizedBaselines[key] ?? null;
    if (!existing) fail(`${key} 还没有基准：先用 baseline init 建立初始基准（baseline set 只做调整）`, 1);
    const values = { wallHours: field.cost.wallHours, outputTokens: field.cost.outputTokens, inputTokens: field.cost.inputTokens };
    const lowered = BUDGET_KEYS.filter((k) => values[k] < existing.values[k]);
    if (lowered.length > 0 && existing.provisional === true) {
      fail(`${key} 现在是临时基准（provisional）：临时基准不能作为下调起点`, 1, [
        "先用 baseline init 换成数值相当或更高的正式基准，之后才能凭合格来源下调",
      ]);
    }
    const entry = {
      version: existing.version + 1,
      values, source: "set", provisional: false, sourceRun, reason: reason.trim(),
      lowered, updatedAt: new Date().toISOString(),
    };
    reg.categorizedBaselines[key] = entry;
    return {
      baselineSet: key, version: entry.version, previousVersion: existing.version, values, lowered,
      note: "只影响之后 dispatch 的评测：已有评测继续用自己的基准快照",
    };
  });
  okOut(out);
}

function cmdBaseline({ flags, positional }) {
  const [sub] = positional;
  const rest = { flags, positional: positional.slice(1) };
  switch (sub) {
    case "init": return cmdBaselineInit(rest);
    case "set": return cmdBaselineSet(rest);
    default: fail("baseline 的子命令：init / set", 2, BASELINE_USAGE);
  }
}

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

/** 回合相关的评测里，还没结束（也未排除、未真实停止）的名单。取消 / 拒绝 / 接受前都查这一项。 */
function linkedEvalBlockers(reg, iterationId) {
  return reg.fields
    .filter((f) => f.iterationId === iterationId
      && (f.stop?.state === "stopping" || (!f.excluded && OPEN_STATUSES.has(f.status))))
    .map((f) => `${f.name}(${f.stop?.state === "stopping" ? "stopping" : f.status})`);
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
    return { iteration: id, state: "evaluating", candidateCommit: it.candidateCommit, note: "下一步用 add <评测名> --iteration " + id + " 绑定评测：快照从候选提交物化到 <评测工作区>/snapshots/<评测名>/" };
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

const DELIVERY_USAGE = [
  "用法: skill-optimize iteration register-delivery <回合> --delivery <交付物json文件>",
  "交付物 JSON 是 worker 交付的原样登记：补丁或文件清单、内容整体校验码、测试证据。程序不解析内容，只存档；",
  "Git 提交前检查（scripts/check-skill-optimize-guard.mjs）要求活跃回合的 workerSessionId 和 delivery 都已登记",
];

/** iteration register-delivery：implementing 状态下登记 worker 交付物（状态不变）。 */
function cmdIterationRegisterDelivery({ flags, positional }) {
  const [id] = positional;
  const ws = workspaceOf();
  const deliveryPath = flags["--delivery"];
  if (!id) fail("缺少回合 id", 2, DELIVERY_USAGE);
  if (deliveryPath === undefined) fail("缺少 --delivery <交付物json文件>", 2, DELIVERY_USAGE);
  const abs = resolve(ws, deliveryPath);
  let delivery;
  try { delivery = JSON.parse(readFileSync(abs, "utf8")); }
  catch (e) { fail(`交付物文件不是合法的 JSON：${abs}（${e.message}）`, 2, DELIVERY_USAGE); }
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery) || Object.keys(delivery).length === 0) {
    fail("交付物要是非空的 JSON 对象（补丁或文件清单、内容校验码、测试证据至少各一项）", 2, DELIVERY_USAGE);
  }
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const it = requireIteration(reg, id);
    requireState(it, id, "implementing", "register-delivery");
    const now = new Date().toISOString();
    it.delivery = { ...delivery, manifest: abs, registeredAt: now };
    it.deliveryRegisteredAt = now;
    it.updatedAt = now;
    return { iteration: id, state: it.state, delivery: it.delivery, note: "状态不变（implementing）；worker 交付验收通过后进入评测用 iteration evaluation-start" };
  });
  okOut(out);
}

/** event handle：协调者处置监控记下的超基准事件（handled=true + handledAt/handledBy/note）。 */
function cmdEventHandle({ flags, positional }) {
  const [name, eventId] = positional;
  const ws = workspaceOf();
  if (!name || !eventId) fail('用法: skill-optimize event handle <评测名> <事件id> --note "<处理结果>"', 2, [
    "status --json 的 summary.unhandledEvents 列出未处理事件",
  ]);
  const note = flags["--note"];
  if (note === undefined || !note.trim()) fail('缺少 --note "<处理结果>"：写明做了什么分析、结论是什么（例如派了谁分析、要不要终止）', 2);
  const out = withWriteTransaction(ws, { coordinatorRequired: true, expectedRevision: flags["--expected-revision"], flags }, (reg) => {
    const field = findField(reg, name);
    if (!field) fail(`评测没有记录：${name}`, 1, fieldMissing(name));
    field.events ??= [];
    const event = field.events.find((e) => e.id === eventId);
    if (!event) fail(`事件不存在：${eventId}（评测 ${name}）`, 1, [
      "skill-optimize show <评测名> 的 events 列出全部事件；status --json 的 summary.unhandledEvents 只列未处理的",
    ]);
    if (event.handled) fail(`事件已经处理过：${eventId}（${event.handledAt} 由 ${event.handledBy} 处置）`, 1, [
      "处置经过看 skill-optimize show <评测名> 的 events",
    ]);
    event.handled = true;
    event.handledAt = new Date().toISOString();
    event.handledBy = sessionOf(flags);
    event.note = note.trim();
    return {
      field: name, event: eventId, handled: true, handledAt: event.handledAt, handledBy: event.handledBy, note: event.note,
      noteText: "status 汇总的 unhandledEvents 不再包含这条事件；事件记录本身保留",
    };
  });
  okOut(out);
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

// ---------- batch：一个进程顺序执行多条子命令 ----------
// 用途：连续改多条记录、批量登记这类多命令场景，不用为每条命令各起一个进程。语义（用户裁决）：
// 逐条顺序执行；某条失败不中断批次；全部执行完后把所有失败汇总一起输出；任一失败退出 1。

const BATCH_USAGE = [
  "用法: skill-optimize batch --input '<JSON 数组>'",
  '数组每项是一条完整的子命令 argv，如 ["set","<评测名>","--status","dispatched"]',
];

/** batch 条目的入口校验：写法错误和不认识的命令名在执行任何条目之前拦下（退出 2）。 */
function validateBatchItem(item, index) {
  const where = `batch 第 ${index + 1} 条`;
  if (!Array.isArray(item) || item.length === 0) {
    fail(`${where}要是非空的字符串数组（一条完整的子命令，如 ["set","<评测名>","--status","dispatched"]）`, 2, BATCH_USAGE);
  }
  if (!item.every((x) => typeof x === "string")) fail(`${where}的每个元素都要是字符串：${JSON.stringify(item)}`, 2, BATCH_USAGE);
  const [name, ...rest] = item;
  if (name === "batch") fail(`${where}不能是 batch：批里不再嵌套 batch`, 2, BATCH_USAGE);
  if (name === "watch") fail(`${where}不能是 watch：监控任务自己控制退出，只能单独跑`, 2, BATCH_USAGE);
  if (["help", "--help", "-h", "--version", "-v", "-V"].includes(name) || rest.includes("--help")) {
    fail(`${where}不能带帮助/版本参数：${item.join(" ")}`, 2, ["用法在 batch 外面看：skill-optimize --help"]);
  }
  if (SUBCOMMAND_ROOTS.has(name)) {
    const sub = rest[0];
    const full = sub === undefined ? name : `${name} ${sub}`;
    if (!Object.hasOwn(dispatchTable, full)) {
      fail(sub === undefined || sub.startsWith("--") ? `${where}缺子命令：${item.join(" ")}` : `${where}的子命令不认识：${item.join(" ")}`, 2, ["skill-optimize --help 查看命令清单"]);
    }
    return;
  }
  if (!Object.hasOwn(dispatchTable, name)) fail(`${where}的命令不认识：${name}`, 2, ["skill-optimize --help 查看命令清单"]);
}

/** batch 入参解析与入口校验：--input 缺失、非法 JSON、非数组、空数组、条目不合法都按用法错误退出 2。 */
function parseBatchItems(flags) {
  const raw = flags["--input"];
  if (raw === undefined) fail("缺少 --input '<JSON 数组>'", 2, BATCH_USAGE);
  let items;
  try { items = JSON.parse(raw); }
  catch (e) { fail(`--input 不是合法的 JSON：${e.message}`, 2, BATCH_USAGE); }
  if (!Array.isArray(items)) fail("--input 要是 JSON 数组，每个元素是一条完整的子命令 argv", 2, BATCH_USAGE);
  if (items.length === 0) fail("--input 是空数组：没有要执行的命令", 2, BATCH_USAGE);
  items.forEach(validateBatchItem);
  return items;
}

/**
 * batch 主体：顺序执行全部条目，返回要写到 stdout 的行和退出码（1 = 有失败）。单条失败不中断批次。
 * 行内容与逐条即时写出完全一致（同样的顺序和文本），只是先缓冲、由调用方统一写出——
 * 进程内直调（runCaptured）拦不到 writeSync 直写 fd 的输出，所以写文件和退出只由 cmdBatch 做。
 * 条目必须全是同步命令：watch 被 validateBatchItem 拒绝，其余命令都是同步实现。
 */
function runBatchItems(items) {
  const total = items.length;
  const lines = [];
  const failures = [];
  for (const [index, item] of items.entries()) {
    const cmdText = item.join(" ");
    process.exitCode = 0;
    batchCapturing = true;
    try {
      const result = runCommand(item);
      if (result && typeof result.catch === "function") {
        throw new Error(`batch 条目必须是同步命令：${cmdText}`);
      }
      const code = process.exitCode;
      if (code !== 0 && code !== undefined && code !== null) {
        // 不走 fail 的命令（verify-dispatch / close 判无效这类用退出码报告的）也按失败计入
        failures.push({ no: index + 1, cmd: cmdText, error: `命令执行完把退出码置为 ${code}（详情单独执行这条命令查看）`, help: [] });
      } else {
        lines.push(`[${index + 1}/${total}] 完成: ${cmdText}`);
      }
    } catch (error) {
      const failed = error instanceof CommandFailed;
      failures.push({
        no: index + 1, cmd: cmdText,
        error: failed ? error.out.error : `执行失败：${error.message}`,
        help: failed ? (error.out.help ?? []) : [],
      });
    } finally {
      batchCapturing = false;
      process.exitCode = 0;
    }
  }
  lines.push(`batch 结束：共 ${total} 条，成功 ${total - failures.length} 条，失败 ${failures.length} 条`);
  let code = 0;
  if (failures.length > 0) {
    lines.push("失败汇总:");
    for (const f of failures) {
      lines.push(`  [${f.no}] ${f.cmd} —— ${f.error}`);
      for (const h of f.help) lines.push(`      ${h}`);
    }
    code = 1;
  }
  return { lines, code };
}

function cmdBatch({ flags }) {
  const items = parseBatchItems(flags);
  const { lines, code } = runBatchItems(items);
  // 用 writeSync 直写 stdout：末尾 process.exit 不等异步缓冲，同步写才不会丢行
  for (const s of lines) writeSync(1, `${s}\n`);
  process.exit(code);
}

// ---------- 入口 ----------

// main 判定（与 tree-plant 同款形态）：直接执行本文件（node skill-optimize.mjs <命令>）才进入口；
// 被 import（测试进程内直调 runCaptured）时不执行任何命令。argv[1] 先 realpath 归一再比对：
// macOS 上 /var、/tmp 是软链（/var → /private/var），argv[1] 可能带着软链路径进来，不归一就和
// import.meta.url（真实路径）对不上，入口会整个不执行。
const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch { return false; }
})();

const dispatchTable = {
  init: cmdInit, "migrate-v4": cmdMigrateV4, takeover: cmdTakeover,
  "goal show": cmdGoalShow, "goal set": goalSetFromArgs,
  "iteration create": cmdIterationCreate, "iteration approve": cmdIterationApprove,
  "iteration implementation-start": cmdIterationImplementationStart, "iteration register-worker": cmdIterationRegisterWorker,
  "iteration evaluation-start": cmdIterationEvaluationStart, "iteration revise": cmdIterationRevise,
  "iteration accept": cmdIterationAccept, "iteration reject": cmdIterationReject,
  "iteration cancel": cmdIterationCancel, "iteration status": cmdIterationStatus,
  "iteration register-delivery": cmdIterationRegisterDelivery, "event handle": cmdEventHandle,
  "baseline init": cmdBaselineInit, "baseline set": cmdBaselineSet,
  config: cmdConfig, doctor: cmdDoctor, add: cmdAdd, set: cmdSet, show: cmdShow, exclude: cmdExclude, abort: cmdAbort,
  status: cmdStatus, dispatch: cmdDispatch, close: cmdClose, "score-ready": cmdScoreReady,
  "verify-delivery": cmdVerifyDelivery, prompt: cmdPrompt, "verify-dispatch": cmdVerifyDispatch,
  watch: cmdWatch, terminate: cmdTerminate, reconcile: cmdReconcile, batch: cmdBatch,
};
const reportError = (error) => fail(`执行失败：${error.message}`, 1, ["评测记录文件的问题先试 skill-optimize init --repair；会话数据库的问题先跑 skill-optimize doctor"]);
// 入口和 batch 共用同一套分发：输出与退出语义和单独执行完全一致（batch 靠 batchCapturing 捕获失败）
const runCommand = (argv) => {
  const [name, ...args] = argv;
  if (SUBCOMMAND_ROOTS.has(name)) {
    // goal / iteration / baseline / event：第一个词是子命令，按「命令 子命令」查参数表
    const sub = args[0];
    const full = sub === undefined ? name : `${name} ${sub}`;
    if (!Object.hasOwn(dispatchTable, full)) {
      const subs = Object.keys(COMMAND_FLAGS).filter((k) => k.startsWith(`${name} `)).map((k) => k.split(" ")[1]);
      fail(sub === undefined || sub.startsWith("--") ? `用法: skill-optimize ${name} <子命令> ...` : `不认识的子命令：${sub}`, 2, [`可以写：${subs.join(" / ")}`]);
    }
    return dispatchTable[full](parseArgs(full, args.slice(1)));
  }
  if (!Object.hasOwn(dispatchTable, name)) fail(`不认识的命令：${name}`, 2, ["skill-optimize --help 查看命令清单"]);
  return dispatchTable[name](parseArgs(name, args));
};

/**
 * 进程内捕获式运行一条子命令（测试直调用，不起子进程）。fail 走 batch 同款机制抛 CommandFailed
 * （不打印、不退出进程），okOut 改为把输出对象收进返回的 outs 数组，prompt 的纯文本 stdout 收进 text。
 * 返回 { code, outs, error, text }：
 * - code = 捕获的退出码：CommandFailed 的 code，或命令自置的 process.exitCode（verify-dispatch /
 *   close 判无效 / doctor / verify-delivery 这类用退出码报告的命令），捕获后复位 process.exitCode = 0；
 * - error = 失败时 fail 生成的输出对象（含 error 与 help 字段），成功时是 null；
 * - outs = okOut 输出对象的数组（单个 JSON 输出的命令取 outs[0]）。
 * watch 跑「前段 + 单轮检查」（watchSetup + watchOnce）：登记监控、算一轮退出决定，不进轮询循环、
 * 不注册信号、不退出进程；要退出的一轮把那一行 JSON 作为 outs[0] 交回，继续轮的一轮 outs 为空。
 * batch 走完整入口校验和条目循环（parseBatchItems + runBatchItems），stdout 的行收进 text，
 * 退出码收进 code；写文件与退出只由真进程的 cmdBatch 做。生命周期语义（轮询、信号、process.exit）
 * 属于真进程，不在这里复现。
 * 意外异常与 CLI 的 reportError 同语义：包装成退出 1 的失败输出。EVAL_* 环境变量由调用方设置
 * （命令是运行时读 env），用完自行恢复。
 */
export function runCaptured(argv) {
  const outs = [];
  const chunks = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; };
  batchCapturing = true;
  captureOuts = outs;
  let code = 0;
  let failure = null;
  try {
    if (argv[0] === "watch") {
      const ctx = watchSetup(parseArgs("watch", argv.slice(1)));
      const step = watchOnce(ctx);
      if (step.exit) outs.push(step.line);
    } else if (argv[0] === "batch") {
      const { lines, code: batchCode } = runBatchItems(parseBatchItems(parseArgs("batch", argv.slice(1)).flags));
      code = batchCode;
      chunks.push(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    } else {
      const result = runCommand(argv);
      if (result && typeof result.catch === "function") {
        throw new Error(`runCaptured 只支持同步命令：${argv[0]} 是异步命令，用真进程跑`);
      }
      code = process.exitCode ?? 0;
    }
  } catch (error) {
    if (error instanceof CommandFailed) failure = error;
    else failure = new CommandFailed({ error: `执行失败：${error.message}`, help: ["评测记录文件的问题先试 skill-optimize init --repair；会话数据库的问题先跑 skill-optimize doctor"] }, 1);
  } finally {
    batchCapturing = false;
    captureOuts = null;
    process.stdout.write = realWrite;
    process.exitCode = 0;
  }
  return { code: failure ? failure.code : code, outs, error: failure ? failure.out : null, text: chunks.join("") };
}

if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--version" || cmd === "-v" || cmd === "-V") { console.log(VERSION); process.exit(0); }
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    process.exit(cmd ? 0 : 2);
  }
  if (rest.includes("--help")) { console.log(USAGE); process.exit(0); }
  try {
    const result = runCommand([cmd, ...rest]);
    if (result && typeof result.catch === "function") result.catch(reportError);
  } catch (error) {
    reportError(error);
  }
}
