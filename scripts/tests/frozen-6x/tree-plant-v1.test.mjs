// tree-plant CLI 阶段命令的行为测试：端到端测试临时环境走完全部阶段 + 负向用例集。
// 覆盖 case 解析/执行/判据、三分类核验（空证据、行号亲核、case 覆盖、虚构作废、推断登记）、
// 改动范围核对（任务根/禁改路径）、阶段顺序、哈希防手改、四文档基线、终态裁决、
// 完成证明权威化（finish.json terminal 唯一判定位 + inputs[]；md 不落盘，人读视图 status --render）、
// 开关与状态转移表（七列：保护列取值 是/否、保护=是须引用 case）、
// 方案对比表保护范围来源必答列、修剪逐探针覆盖（探针全集固定）、机器变异复跑（取代自报 mutationEvidence）
// 与其两段式机制（基线预检按 caseConcurrency 并发、变异复跑全局串行、判定二值、
// 挂起/超软上限/预算到点记未验证不红不绿——未验证进完成证明单列节），
// registered 裁决请求三要素、交付文档编号对照、case 形态分层（真机/轻量）、全局运行目录路径模型
// （~/.tree-plant/<仓>/<分支>/<slug>-<日期>/、--run 必填、旧产物自动迁移、任务仓零污染）、
// 实机 case 并发执行（并发缺省固定 1、显式 auto 自适应、并发约束、调度循环、自适应控制器、
// 异步执行器含进程组终止、独占复验）、深评降级登记的结构校验、交付树自包含、格式演进处置二选一、
// 统一 finish（core/full 判定、重跑测试/类型/全部 case、baseCommit 不前移、pruneInputHash 新鲜度）、
// 旧命令（leaf/harvest）与旧配置键（chain/upstream/designApproved/docsDir）拒绝。
// 测试只驱动本技能：目录名单源在 scripts/tests/tree-plant-skill-dir.mjs（SKILL_DIR），
// CLI、cases 模块、模板读取、子进程 import 全部由它拼接；换目录时改这一个文件。
// 分层（tree-plant-fast.test.mjs 为快速单测组，目标 <4 秒）：本文件是集成组——进程内直调门禁入口
// （runCliEntry 按 { argv, cwd, env, gitRunner, stdout, stderr } 调用隔离，git 走原始 Git 替身，
// 单次导入不再逐调用重导模块）+ 少数必须真进程的调用保留 runCliReal（计数受控：root/prune/finish
// 端到端接线、入口失败代表、usage/旧命令、SIGTERM、进程组卫生、detached/非 git 拒绝）
// + 真实 git 的建仓与契约段（PATH shim 计数）+ 机器变异/并发/超时等真实进程时序；
// 进程内的纯函数与假执行器调度、无 git 的执行器冒烟在快速组。
// 组织形态：同能力的多条测试合并为共享仓逐轮（同一 fixture 多轮演进，逐轮只换配置或表，每轮断言保持原样）；
// fixture 形态不同的域在同一测试内分段建仓（core 与 full 各一段）。真执行器对真进程的动作（信号/宽限/管道/组残留）
// 与真变异复跑按原形态保留或小改，不整流程化。
// git 边界：门禁进程内的 gitRunner 一律注入替身（helpers/tree-plant-fake-git.mjs 维护仓库事实模型，
// 生成与真实 git 同形的原始输出；未知命令/参数立即抛错，不默认返干净）；替身不产出任何业务结论。
// 真实 git 只保留这几段：真仓模板建仓（一次，多 fixture 复用）、#1 的 fast-import 历史构造、
// #1 真实 CLI 门禁内部的 git、#18 的 acceptance case 自带 git（git diff --quiet）、#55 的真实 finish、
// 运行身份拒绝场景（detached HEAD / 非 git 仓）的真进程分支解析。
// 路径模型（6.0.0）：四文档、运行配置与全部运行产物都在全局运行目录
// <TP_HOME>/<仓库目录名>/<分支名>/<slug>-<日期>/（TP_HOME 指向本文件的临时目录，进程级隔离）；
// 测试临时环境的任务仓只含代码与 .gitignore（.run/ 仅供 case 命令当临时区，被 fixture 自己忽略）。
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeGit } from "../helpers/tree-plant-fake-git.mjs";
import { SKILL_DIR } from "../tree-plant-skill-dir.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKILL_ROOT = path.join(REPO, "skills/self/dev-workflow", SKILL_DIR);
const CLI = path.join(SKILL_ROOT, "tree-plant.mjs");
const CASES_FILE = path.join(SKILL_ROOT, "tree-plant-cases.mjs");

const { runCommand } = await import(pathToFileURL(CASES_FILE).href);
const { runCliEntry, runDirFor, slugifyRunName } = await import(pathToFileURL(CLI).href);

// ---------- 全局运行目录隔离：TP_HOME 指向本测试进程的临时目录（进程退出即清） ----------

const TP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-home-"));
process.env.TP_HOME = TP_HOME;
process.on("exit", () => fs.rmSync(TP_HOME, { recursive: true, force: true }));

/** 测试的缺省运行名：runCli / runCliReal 在 args 未带 --run 时自动注入（--run 必填是产品契约，
 *  测试侧只注入一次，显式测运行名场景的用例自带 --run） */
const RUN = "work";

// ---------- 真实 git 计数 shim：PATH 前插计数包装，记录（参数/退出码/输出）供替身契约差分 ----------

const GIT_SHIM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-gitshim-"));
const GIT_LOG = path.join(GIT_SHIM_DIR, "calls.log");
const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
fs.writeFileSync(
  path.join(GIT_SHIM_DIR, "git"),
  `#!/bin/sh
log="\${TREE_PLANT_GIT_LOG:-}"
if [ -z "\$log" ]; then exec "\${TREE_PLANT_GIT_REAL}" "\$@"; fi
if [ -z "\${TREE_PLANT_GIT_CAPTURE:-}" ]; then
  # 计数模式：流直通（不经临时文件，每次调用省 5 个进程）
  printf '===\\n' >\> "\$log"
  printf '%s\\n' "\$@" >\> "\$log"
  "\${TREE_PLANT_GIT_REAL}" "\$@"
  st=\$?
  printf 'exit %s\\n' "\$st" >\> "\$log"
  exit \$st
fi
out="\$(mktemp "\${TMPDIR:-/tmp}/gitshim.XXXXXX")"; err="\$out.err"
"\${TREE_PLANT_GIT_REAL}" "\$@" > "\$out" 2> "\$err"
st=\$?
{
  printf '===\\n'
  printf '%s\\n' "\$@"
  printf 'exit %s\\n' "\$st"
  printf -- '---out\\n'
  cat "\$out"
  printf -- '---err\\n'
  cat "\$err"
} >> "\$log"
cat "\$out"; cat "\$err" 1>&2
rm -f "\$out" "\$err"
exit \$st
`,
  { mode: 0o755 },
);
process.env.TREE_PLANT_GIT_REAL = REAL_GIT;
process.env.TREE_PLANT_GIT_LOG = GIT_LOG;
process.env.PATH = `${GIT_SHIM_DIR}:${process.env.PATH}`;
process.on("exit", () => {
  fs.rmSync(GIT_SHIM_DIR, { recursive: true, force: true });
});
const gitLogSize = () => (fs.existsSync(GIT_LOG) ? fs.statSync(GIT_LOG).size : 0);

/** 门禁子进程计数（目标 = 13）：runCliReal 与显式 spawn 的门禁 CLI 都经这里 */
let gateSubprocessCount = 0;

function sh(cmd, args, cwd, env) {
  // 已登记 fixture 的 git 调用走替身（与门禁进程内同一仓库事实模型）；未登记目录（真仓模板、
  // fast-import 构造）走真实 git（经 PATH shim 计数）。断言与测试体的 sh("git", …) 文本保持原样。
  if (cmd === "git" && FIXTURES.has(cwd)) return FIXTURES.get(cwd).facade.run(args);
  return spawnSync(cmd, args, { encoding: "utf8", cwd, timeout: 60_000, ...(env ? { env: { ...process.env, ...env } } : {}) });
}

/** 每次运行唯一的 sleep 标记时长：进程表核对只认自己的标记，两个会话同跑不会互认对方的进程 */
const markerMs = (base) => (base + Math.random()).toFixed(3);

/** 九份缺陷检查清单「## 探针形态」小节的探针全集，按当前清单的真实编号固定（合计 51 条；
 *  card-02 有子项 2a，card-05 有子项 4a 与 5a–5e，只有 card-07 的顶层编号从 0 起）。
 *  清单增删或改动探针编号时，「全集固定」测试转红——同步核对文档后改这张表。 */
const CARD_PROBES = {
  "card-01": ["1", "2", "3"],
  "card-02": ["1", "2", "2a", "3"],
  "card-03": ["1", "2", "3", "4"],
  "card-04": ["1", "2", "3", "4"],
  "card-05": ["1", "2", "3", "4", "4a", "5", "5a", "5b", "5c", "5d", "5e", "6"],
  "card-06": ["1", "2", "3", "4"],
  "card-07": ["0", "1", "2", "3", "4", "5", "6", "7", "8"],
  "card-08": ["1", "2", "3", "4", "5", "6"],
  "card-09": ["1", "2", "3", "4", "5"],
};
const PROBE_KEYS = Object.entries(CARD_PROBES).flatMap(([card, probes]) => probes.map((probe) => `${card}/${probe}`));

/** 开关与状态转移小节（七列表）：保护列取值 是/否；处置列写 acceptance case 编号或「登记」（仅保护=否可用）；不传 rows = 只有表头 */
function switchSection(...rows) {
  return ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}
const SWITCH_SECTION = switchSection(
  "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
  "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
  "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
);

/** 方案对比小节：保护范围来源是必答列（每个候选回答「来源取自哪里、实验命令能不能改写它」） */
const PLAN_SECTION = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |",
  "|---|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |",
].join("\n");

/** 编号对照小节：显式不做表里的 card-05/5c 记号给无背景读者解码（finish 编号对照检查） */
const ID_MAPPING_SECTION = [
  "### 编号对照", "",
  "| 编号 | 含义 |",
  "|---|---|",
  "| card-05 | 缺陷检查清单 5：特殊文件与环境形态（修剪阶段的对抗检查清单） |",
  "| card-05/5c | 缺陷检查清单 5 的检查项 5c：大小写不敏感卷 |",
].join("\n");

/** 功能与用例删减小节（八列表）：三行覆盖两张目标，F3 是删除行——与开关小节里「关态不做自动捕获」的登记取舍呼应 */
const F_TABLE_SECTION = [
  "### 功能与用例删减", "",
  "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 替代路径 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|---|",
  "| F1 | 显式保存命令 | 否 | G1 | 用户得手工复制粘贴记忆 | 无 | 保留 | 核心诉求本身，无别的功能承接 |",
  "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 保留 | 题目要求关闭彻底，无替代入口 |",
  "| F3 | 关闭态自动捕获 | 否 | G1 | 无影响 | F1 | 删除 | 关态不做自动捕获，取舍见开关与状态转移表 |",
].join("\n");

/** 实体删减小节（九列表）：E3 只被已删的 F3 需要，跟着删 */
const E_TABLE_SECTION = [
  "### 实体删减", "",
  "| 编号 | 实体 | 形态 | 来源 | 存在理由 | 删了会怎样 | 可合并到 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  "| E1 | 记忆条目 | 领域概念 | 新增 | G1,F1 | 无处存放记忆 | 无 | 保留 | 核心对象 |",
  "| E2 | enabled 配置键 | 实现载体 | 新增 | G2,F2 | 关闭开关没有落点 | 无 | 保留 | 关闭彻底的承载物 |",
  "| E3 | 捕获规则表 | 领域概念 | 新增 | F3 | 无影响 | 无 | 删除 | 只被已删的关态自动捕获需要 |",
].join("\n");

/** core 流程的「目标与边界」节：目标表 + 两张删减表（编号与 DESIGN 一致——同一份 D1 攻击记录样例对 full 与 core 两种测试临时环境都成立）。
 *  core 没有 design.md，trunk 首道门禁与 finish 从这里核删减表；自写 acceptance 表的 core 测试临时环境都要带上它 */
const SCOPE_SECTION = [
  "## 目标与边界（core 流程的范围清单）", "",
  "| 编号 | 目标 | 来源/验收 | 状态 |",
  "|---|---|---|---|",
  "| G1 | 显式保存 | 用户原话：显式保存 / T1、B1 覆盖 | 本次覆盖 |",
  "| G2 | 关闭彻底 | 用户原话：关闭彻底 / B2 覆盖 | 本次覆盖 |",
  "",
  F_TABLE_SECTION, "",
  E_TABLE_SECTION, "",
].join("\n");

/** D1 攻击记录第三节的「删减复核」子表：两张删减表的每个 F/E 编号各一行（门禁核子表在场与编号覆盖） */
const REDUCTION_REVIEW = [
  "### 删减复核", "",
  "| 编号 | 判定 | 理由 |",
  "|---|---|---|",
  "| F1 | 支持 | 与目标表 F1 对应行一致 |",
  "| F2 | 支持 | 与目标表 F2 对应行一致 |",
  "| F3 | 支持 | 与目标表 F3 对应行一致 |",
  "| E1 | 支持 | 与目标表 E1 对应行一致 |",
  "| E2 | 支持 | 与目标表 E2 对应行一致 |",
  "| E3 | 支持 | 与目标表 E3 对应行一致 |",
];

const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
  "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
  "|---|---|---|---|---|---|",
  "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
  "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
  "",
  // 位置同 templates/design.md：功能与用例删减在目标清单之后；实体删减在方案对比之后、开关小节之前
  F_TABLE_SECTION, "",
  "### 用户可见结果清单", "",
  "| 可见结果 | 形态 | 功能 | case/人工验收点 |",
  "|---|---|---|---|---|---|",
  "| 保存成功输出 | 命令输出 | F1 | T1 |",
  "| 关闭后零写入 | 文件系统状态 | F2 | B2 |",
  "",
  // 位置同 templates/design.md：目标清单之后、开关小节之前
  PLAN_SECTION, "",
  E_TABLE_SECTION, "",
  SWITCH_SECTION, "",
  "## 验收是什么", "本次重点：真实宿主装载与保存往返、关闭彻底性、不重复注入。",
  "验收判据 = acceptance.md 的实机 case 全绿。", "",
  "## 树形拆分", "",
  "任务根：", "- docs/", "- test/", "- package.json", "- src/", "",
  "禁改路径（技能运行环境，不得改动）：", "- .agents/", "",
  "| 枝名 | 目标 | 功能 | 依赖 | case |",
  "|---|---|---|---|---|---|",
  "| save | 保存增强 | F1 | - | B1 |",
  "| gov | 治理 | F2 | - | B2 |",
  "",
  "## 非功能设计", "崩溃窗口数据损坏（可靠性）：断电丢全量数据，天级出问题。", "",
  "| 项 | 类别 | 不做会怎样 | 预计多久出问题 |",
  "|---|---|---|---|",
  "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
  "",
  "### 显式不做", "",
  "| 项 | 理由 | 题目提及 | 重审触发 |",
  "|---|---|---|---|",
  "| 读缓存 | 规模未到 | 否 | 存储超 5MB |",
  // 「项」列带 card-05/5c 记号：修剪覆盖 outcome=registered 的登记落点
  "| 路径别名 card-05/5c（大小写不敏感卷） | 任务仓不在此类卷上运行 | 否 | 任务迁到大小写不敏感卷时 |",
  "",
  ID_MAPPING_SECTION,
].join("\n");

const FACT_CHECK = [
  "# 事实核查", "",
  "## 环境盘点", "",
  "| 项 | 内容 | 依据 |",
  "|---|---|---|",
  "| 测试入口 | npm test（package.json 的 scripts.test） | package.json:1 |",
  "| 类型检查入口 | 无——纯 JS 交付物，无 tsconfig | package.json:1 |",
  "| 真机验证入口 | node 探针脚本直跑交付物（探针随交付物入库） | design.md:2 |",
  "| 登记清单 | 无——任务仓没有新增文件登记约束 | design.md:1 |",
  "",
  "## 论据三分类表", "",
  "| 编号 | 论据 | 分类 | 证据 | 说明 |",
  "|---|---|---|---|---|",
  "| A1 | design.md 存在 | 事实 | design.md:1 | |",
  "| A2 | 环境可用 | 推断 | | 升级路径：实测后改事实 |",
  "",
  "## 外部接口核实表", "",
  "| 接口 | 形态 | 依据 | case |",
  "|---|---|---|---|",
  "| echo | 真进程 | design.md:2 | T1,B1 |",
  "",
  "## 未核实风险", "",
  "- A2：环境未实测",
  "",
].join("\n");

/** 运行目录：runName 缺省 = 测试缺省运行；branch 缺省 = main（所有 fixture 的当前分支）。
 *  自定义分支的用例传 branch（FakeGit 分支切换后由用例自己换算） */
function runDirOf(dir, runName = RUN, branch = "main") {
  return runDirFor({ repoDir: dir, branch, runName, home: TP_HOME });
}

/** 本地时区的当日日期段（与 CLI 的目录段口径一致，不依赖 UTC） */
const localStamp = () => {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
};

/** 运行目录下的产物路径（readRecord / writeRunFile / 完成证明 / 运行配置共用） */
const runRecPath = (dir, name) => path.join(runDirOf(dir), "run", name);
const docsOf = (dir, ...segs) => path.join(runDirOf(dir), "docs", ...segs);
const configPath = (dir) => path.join(runDirOf(dir), "tree-plant.json");

/** config：运行配置字段原样并入 <运行目录>/tree-plant.json（caseConcurrency、subagentRoles 等）
 *  mutationTargets：额外生成 N 个独立保护文件（src/guard-N.mjs）——变异复跑并行化测试用（探针由用例自写）
 *  coreOnly：core 流程测试临时环境——只写 acceptance.md，不写 design/api/fact-check（finish 按 core 判定的最小交付面）
 *  npmTest：测试入口走 package.json scripts.test（npm test，每次多付约 70ms npm 启动）；
 *  缺省直配 testCommand 直跑 node（断言「— 测试套件：npm test」字样的用例才传 true）；
 *  noTestEntry 两者都不配——trunk 的「找不到单测入口」用例依赖这一点
 *  任务仓零污染：四文档与运行配置都写全局运行目录，任务仓只写代码与 .gitignore（.run/ 是
 *  case 命令的临时区，被 fixture 自己忽略；6.0.0 起协议不再要求任务仓忽略运行产物） */
function writeFixtureFiles(dir, { design, factCheck, acceptance, noTestEntry = false, npmTest = false, tsFile = false, typecheckCmd = null, config = {}, mutationTargets = 0, coreOnly = false } = {}) {
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  // relatedTestCommand 显式 "none" = 登记豁免：本文件的枝门禁用例不测改动相关单测（6.1.0 起未配置即红，测试临时环境缺省会连带枝用例全红）
  const cfg = { subagentRoles: { deepReview: "review-tier" }, relatedTestCommand: "none", ...config };
  if (typecheckCmd) cfg.typecheckCommand = typecheckCmd;
  // npmTest: true 时不注入直跑 testCommand——门禁解析 package.json 的 scripts.test 走 npm test
  // 缺省直跑命令用 shell 内建 printf：套件执行与退出码判定是真实发生的（命令真的在跑），只省 node 启动
  if (!noTestEntry && !npmTest && cfg.testCommand === undefined) cfg.testCommand = "printf 'suite-ok\\n'";
  fs.mkdirSync(runDirOf(dir), { recursive: true });
  // 节点目标攻击记录（root/trunk 核 d1、full finish 另核 finish 节点）：正式记录由攻击者产出
  // （reference/goal-attack.md），这里写结构合法的最小记录；缺失/占位场景的用例自行删除或覆盖
  fs.mkdirSync(path.join(runDirOf(dir), "run"), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(dir), "run", "goal-attack-d1.md"), GOAL_ATTACK_SAMPLE);
  fs.writeFileSync(path.join(runDirOf(dir), "run", "goal-attack-finish.md"), GOAL_ATTACK_SAMPLE);
  fs.writeFileSync(configPath(dir), JSON.stringify(cfg, null, 2));
  fs.mkdirSync(docsOf(dir), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
  // prune 机器变异复跑的测试临时环境：保护代码文件 + 复现探针（探针断言保护标记在场；删除标记行 = 变异体被杀死）
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "probe"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "guard.mjs"), "// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_ON = true;\n");
  fs.writeFileSync(
    path.join(dir, "probe", "off-mid.mjs"),
    'import fs from "node:fs";\n'
    + 'const guard = fs.readFileSync("src/guard.mjs", "utf8");\n'
    + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); } else { console.error("guard missing: protection mutated away"); process.exit(1); }\n',
  );
  for (let i = 1; i <= mutationTargets; i++) {
    fs.writeFileSync(path.join(dir, "src", `guard-${i}.mjs`), `// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_${i} = true;\n`);
  }
  if (tsFile) {
    fs.mkdirSync(path.join(dir, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/core/x.ts"), "export const x: number = 1;\n");
  }
  if (!noTestEntry) {
    // 有测试入口的测试临时环境恒写 package.json（fact-check 环境盘点引用它、套件入口靠它兜底）；
    // 缺省配置另注入 testCommand（直跑 node，npmTest 才走 package.json 的 scripts.test）
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node test/all.test.mjs" } }, null, 2));
  }
  const DEFAULT_ACCEPTANCE = [
    "# 实机验收 case", "",
    // core 流程的目标与边界节（目标表 + 两张删减表）：trunk 首道门禁与 finish 从这里核；full 的测试临时环境带着它不影响 full 的核对
    SCOPE_SECTION, "",
    "| 编号 | 场景 | 命令 | 预期 | 关联 |",
    "|---|---|---|---|---|",
    "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
    "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
    "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
    "",
  ].join("\n");
  if (coreOnly) {
    fs.writeFileSync(docsOf(dir, "acceptance.md"), acceptance ?? DEFAULT_ACCEPTANCE);
  } else {
    fs.writeFileSync(docsOf(dir, "design.md"), design ?? DESIGN);
    fs.writeFileSync(docsOf(dir, "api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
    fs.writeFileSync(docsOf(dir, "acceptance.md"), acceptance ?? DEFAULT_ACCEPTANCE);
    fs.writeFileSync(docsOf(dir, "fact-check.md"), factCheck ?? FACT_CHECK);
  }
}

// 真仓模板：默认 fixture 文件全部提交（真实 git 只在建模板这一次花 init/add/commit 三个调用），
// realGit fixture 从它复制。替身 fixture 不建真仓：FakeGit 以「当前文件已全部提交」为事实模型起步。
let REAL_TEMPLATE = null;
function realTemplateDir() {
  if (!REAL_TEMPLATE) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-realtpl-"));
    // 模板带 npmTest：#1 的「npm test 断言」不需要未提交的配置变体（未提交的配置改动会被清洁度拦下）
    writeFixtureFiles(dir, { npmTest: true });
    sh("git", ["init", "-q", "-b", "main"], dir);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], dir);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture"], dir);
    REAL_TEMPLATE = dir;
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return REAL_TEMPLATE;
}

/** dir → { facade, real }：sh("git", …) 与 runCli 的 gitRunner 都从这里分派 */
const FIXTURES = new Map();

function makeFixture(opts = {}) {
  let dir;
  if (opts.realGit) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-real-"));
    fs.cpSync(realTemplateDir(), dir, { recursive: true });
    // 变体重写前清掉模板文件（core 变体不得留 full 文档，否则 isFullFlow 误判）；
    // 四文档与配置的改动被门禁豁免，无须提交；case 命令依赖已提交内容（git diff --quiet）时传 realCommit
    for (const e of fs.readdirSync(dir)) if (e !== ".git") fs.rmSync(path.join(dir, e), { recursive: true, force: true });
    writeFixtureFiles(dir, opts);
    // realCommit：把变体提交进真仓——清洁度按任务根与运行配置核，未提交的配置改动会拦终裁；
    // acceptance 表本身被豁免，但 case 命令依赖已提交内容（git diff --quiet）时同样需要提交
    if (opts.realCommit) {
      sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], dir);
      sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture variant"], dir);
    }
  } else {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-"));
    writeFixtureFiles(dir, opts);
  }
  // 替身模型在建仓（含真仓提交）之后取样：tracked = 当前全部文件，替身与真仓同事实起步
  FIXTURES.set(dir, { facade: new FakeGit(dir), real: Boolean(opts.realGit) });
  return dir;
}

/** --run 注入：6.0.0 起 --run 必填；args 未显式带 --run 且 env 未给 TP_RUN 时补测试缺省运行名 */
const withRun = (args, env) => {
  const hasRun = args.includes("--run") || (env && env.TP_RUN) || process.env.TP_RUN;
  return hasRun ? args : ["--run", RUN, ...args];
};

/** 真实 CLI 子进程入口（计数受控）：门禁内部 git 走真实 git（PATH shim 计数）。
 *  只保留必须真进程的调用：fail/usage 的即时退出语义、信号与进程组时序、端到端真实接线代表、
 *  运行身份拒绝场景（detached HEAD / 非 git 仓）的真进程分支解析。 */
function runCliReal(dir, args, env) {
  gateSubprocessCount += 1;
  return sh(process.execPath, [CLI, ...withRun(args, env)], dir, env);
}

/** 进程内入口：runCliEntry 按 { argv, cwd, env, gitRunner, stdout, stderr } 调用隔离——
 *  cwd/env/退出码/输出按调用隔离，不做 process.chdir、不改全局环境变量、不重导模块。
 *  gitRunner 注入该 fixture 的原始 Git 替身；退出码取返回值（门禁红 = 1，usage/缺 --run/旧命令 = 2）。 */
async function runCli(dir, args, env) {
  const out = { stdout: "", stderr: "" };
  const status = await runCliEntry({
    argv: withRun(args, env),
    cwd: dir,
    env: env ? { ...process.env, ...env } : process.env,
    gitRunner: (gitArgs) => FIXTURES.get(dir).facade.run(gitArgs),
    stdout: (...a) => { out.stdout += a.map(String).join(" ") + "\n"; },
    stderr: (...a) => { out.stderr += a.map(String).join(" ") + "\n"; },
  });
  return { status, ...out };
}

/** 提交工作区全部改动。6.0.0 起四文档与运行配置都在任务仓外，只有任务仓内真实代码改动需要提交；
 *  文档/配置类轮次不再产生任何仓库 diff（换表不提交即可重跑同一仓）。
 *  git 调用经 sh 分派到替身模型（真实仓 fixture 的替身模型同步推进，不花真 git 预算；
 *  「真仓必须真的有提交」的场景只在 makeFixture({ realCommit }) 建仓时发生一次） */
function commitAll(dir, msg) {
  sh("git", ["add", "-A"], dir);
  sh("git", ["commit", "-qm", msg], dir);
}

/** 写运行目录 run/ 下的文件（修剪输入、降级登记、手造记录等）；body 传字符串时原样落盘（构造非法 JSON 用） */
function writeRunFile(dir, name, body) {
  fs.mkdirSync(path.join(runDirOf(dir), "run"), { recursive: true });
  fs.writeFileSync(runRecPath(dir, name), typeof body === "string" ? body : JSON.stringify(body));
}

/** 节点目标攻击记录的结构合法样例（M2：五节关键词 + 「判定：」行 + d1 的「删减复核」子表——门禁读内容，不核非空） */
const GOAL_ATTACK_SAMPLE = [
  "# 节点目标攻击记录（测试临时环境样例）", "",
  "## 用户消息逐字引用", "（略）", "",
  "## 用户目标独立复述", "（略）", "",
  "## 交付物逐项覆盖判定", "（略）", "",
  ...REDUCTION_REVIEW, "",
  "## 你会提出的问题", "（略）", "",
  "## 局限申报", "（略）", "",
  "判定：符合", "",
].join("\n");

/** 预置节点目标攻击记录：迁移场景、自建运行目录等不走 writeFixtureFiles 的夹具在首跑前播种。
 *  run/ 段先建好（目录段带 run/ 就不会触发「目录已存在且没有记录」的换名拒绝）；正式记录由攻击者产出 */
function seedGoalAttackRecords(dir, runName = RUN) {
  fs.mkdirSync(path.join(runDirOf(dir, runName), "run"), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(dir, runName), "run", "goal-attack-d1.md"), GOAL_ATTACK_SAMPLE);
  fs.writeFileSync(path.join(runDirOf(dir, runName), "run", "goal-attack-finish.md"), GOAL_ATTACK_SAMPLE);
}

/** 写入与 findings 自洽的修剪输入（prune 不依赖旧阶段记录，root/trunk/branch 是基线或诊断，可按需省略）；缺省 LITE_FINDINGS
 *  （无 mutation：常规轮不跑机器变异段，要真实变异段的用例显式传 FINDINGS）；overrides 替换个别探针的覆盖记录 */
function writePruneInputs(dir, findings = LITE_FINDINGS, overrides = {}) {
  writeRunFile(dir, "prune-findings.json", findings);
  writeRunFile(dir, "prune-coverage.json", coverageFor(findings, overrides));
}

/** full finish 的最小前置：root → 写修剪输入 → prune（trunk/branch 是诊断，finish 前可省） */
async function runRootAndPrune(dir) {
  assert.equal((await runCli(dir, ["root"])).status, 0, "root");
  writePruneInputs(dir);
  const r = await runCli(dir, ["prune"]);
  assert.equal(r.status, 0, `prune 应通过：${r.stdout}${r.stderr}`);
}

/** 一条修剪覆盖记录（缺省 clean）；fields 覆盖缺省字段 */
function rec(key, fields) {
  const [card, probe] = key.split("/");
  return { card, probe, outcome: "clean", refs: [], note: "探针已执行，未发现缺陷", ...fields };
}

/** 全量合法覆盖：CARD_PROBES 每个探针一条（缺省全 clean）；overrides 按「清单编号/检查项编号」替换该条的字段 */
function fullCoverage(overrides = {}) {
  return PROBE_KEYS.map((key) => rec(key, overrides[key]));
}

/** 与一份发现文件自洽的全量覆盖（绿基线）：每条发现由它 category 那份清单的首个探针记录认领
 *  （outcome=finding，refs 写发现 id），其余探针 clean。prune 会做覆盖表与发现文件的对账 */
function coverageFor(findings, overrides = {}) {
  const claims = {};
  for (const f of findings) {
    const probe = CARD_PROBES[f.category]?.[0];
    if (!probe) continue;
    const key = `${f.category}/${probe}`;
    claims[key] = { outcome: "finding", refs: [...(claims[key]?.refs ?? []), f.id], note: "该探针报出了这条发现" };
  }
  return fullCoverage({ ...claims, ...overrides });
}

/** 读运行目录 run/ 下某阶段的 <阶段>.json */
function runRecord(dir, phase) {
  return JSON.parse(fs.readFileSync(runRecPath(dir, `${phase}.json`), "utf8"));
}

/** status --render：从 finish.json 渲染完成证明视图（人读通道，只读）。md 不再落盘（决策一），
 *  读完成证明内容的断言全部经这里取 stdout */
async function renderDelivery(dir) {
  const r = await runCli(dir, ["status", "--render"]);
  assert.equal(r.status, 0, `status --render 应成功：${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** 完成证明不落盘断言（视图不产文件）：md 不存在，人读视图只经 status --render 按需渲染——
 *  有人把落盘加回来时这里转红 */
function assertNoDeliveryDoc(dir, msg) {
  assert.equal(fs.existsSync(docsOf(dir, "delivery.md")), false, msg ?? "完成证明不落盘（决策一）：人读视图经 status --render 按需渲染");
}

/** 走到 prune 通过的全链前置：root → trunk → branch×2 → prune（leaf 已删除；枝记录留给 finish 展示） */
async function runFullChainToPrune(dir) {
  for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"]]) {
    assert.equal((await runCli(dir, args)).status, 0, args.join(" "));
  }
  writePruneInputs(dir);
  assert.equal((await runCli(dir, ["prune"])).status, 0);
}

const FINDINGS = [
  { id: "P1", category: "card-01", finding: "写循环中 off 后仍写", status: "fixed", reproCmd: "node probe/off-mid.mjs", evidence: "修复+回归", mutation: { file: "src/guard.mjs", pattern: "GUARD-CHECK" }, severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1, resourceKey: "fs" },
  { id: "P2", category: "card-03", finding: "并发竞态申报", status: "refuted", reproCmd: "node probe/race.mjs", evidence: "复现命令输出：未复现", severity: 3, reproCost: "并发 3 客户端约 2 分钟" },
  { id: "P3", category: "card-05", finding: "极端环境登记", status: "registered", reason: "触发条件极端且后果有界", reading: "宽读法：受保护对象按物理枚举", cost: "恢复多一次复制", counterexample: "实验命令自己删运行前文件时无法恢复", severity: 4, reproCost: "构造极端环境约 10 分钟" },
];

/** 用真实 git fast-import 构造提交图（1 次 git），read-tree 同步 index 与工作区（1 次 git）。
 *  三段：主线提交（from 建仓基线，任务根内中文路径）→ 上游分支提交（from 主线，任务根外文件）→
 *  main 上的真双父 merge（from 主线 mark、merge 上游 mark；冲突解决文件在 merge 提交里）。 */
function importHistoryWithRealGit(dir, baseCommit, { mainline, upstream, merge }) {
  const head = (mark, ref, subject, fromLine, files) => {
    let chunk = `commit ${ref}\nmark :${mark}\ncommitter t <t@t> 1700000000 +0000\ndata ${Buffer.byteLength(subject, "utf8")}\n${subject}\n${fromLine}`;
    for (const [p, content] of Object.entries(files)) {
      chunk += `M 100644 inline ${p}\ndata ${Buffer.byteLength(content, "utf8")}\n${content}\n`;
    }
    return chunk + "\n";
  };
  const stream = [
    head(1, "refs/heads/main", mainline.subject, `from ${baseCommit}\n`, mainline.files),
    head(2, "refs/heads/upstream-tmp", upstream.subject, "from :1\n", upstream.files),
    head(3, "refs/heads/main", merge.subject, "from :1\nmerge :2\n", merge.files),
    "done\n",
  ].join("");
  // 已登记 fixture 的 sh("git") 分派替身；历史构造是「真仓必须真的有提交」的场景，直接走真实 git
  // （spawnSync 经 PATH 解析到计数 shim，照常计数；流经 input 喂 stdin——node --test 的 stdin 是空的）
  const fi = spawnSync("git", ["fast-import", "--quiet"], { encoding: "utf8", cwd: dir, timeout: 60_000, input: stream });
  assert.equal(fi.status, 0, `fast-import 应成功：${fi.stderr}`);
  const rt = spawnSync("git", ["read-tree", "--reset", "-u", "HEAD"], { encoding: "utf8", cwd: dir, timeout: 60_000 });
  assert.equal(rt.status, 0, `read-tree 应成功：${rt.stderr}`);
}

/** 从 shim 日志读指定字节偏移之后的真实 git 调用（参数/退出码/stdout 行/stderr 行） */
function readGitLogCallsSince(offset) {
  const text = offset < fs.statSync(GIT_LOG).size ? fs.readFileSync(GIT_LOG, "utf8").slice(offset) : "";
  const calls = [];
  for (const chunk of text.split("===\n").slice(1)) {
    const lines = chunk.split("\n");
    const exitAt = lines.findIndex((l) => /^exit \d+$/.test(l));
    if (exitAt < 0) continue;
    const args = lines.slice(0, exitAt);
    const status = Number(/^exit (\d+)$/.exec(lines[exitAt])[1]);
    const outAt = lines.indexOf("---out", exitAt);
    const errAt = lines.indexOf("---err", outAt);
    calls.push({ args, status, outLines: lines.slice(outAt + 1, errAt), errLines: lines.slice(errAt + 1).filter((l, i, a) => !(i === a.length - 1 && l === "")) });
  }
  return calls;
}

const normalizeHash = (l) => l.replace(/\b[0-9a-f]{40}\b/g, "<commit>");

test("端到端 full：root→trunk→branch×2→prune→finish 全绿并写权威完成记录，重跑逐字节相同", async () => {
  const dir = makeFixture({ realGit: true, npmTest: true });
  try {
    // 门禁子进程代表：root（真实 CLI + 真实 git 接线）；trunk 与枝门禁进程内（替身 git）
    const rootReal = runCliReal(dir, ["root"]);
    assert.equal(rootReal.status, 0, `root 应通过：${rootReal.stdout}${rootReal.stderr}`);
    assert.match(rootReal.stdout, /✓ root 通过/, "root 通过的结论行");
    // 真实 root 记录里的提交哈希交给替身模型（混合形态：真实 CLI 的 baseCommit，进程内替身要解析得了）
    const facade = FIXTURES.get(dir).facade;
    facade.adoptHead(runRecord(dir, "root").commit);
    for (const args of [["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"]]) {
      const r = await runCli(dir, args);
      assert.equal(r.status, 0, `${args.join(" ")} 应通过：${r.stdout}${r.stderr}`);
    }
    // 真实提交图：主线非合并提交（任务根内中文路径）→ 上游分支（任务根外文件）→ 真双父 merge（冲突解决文件）；
    // 替身模型推进同一提交图（哈希先自造，finish 后从 shim 日志对齐真实哈希）
    const baseCommit = runRecord(dir, "root").commit;
    const mainline = { subject: "mainline commit", files: { "src/中文探针.mjs": "zh-cn probe\n" } };
    const upstream = { subject: "upstream commit", files: { "README.md": "# upstream\n" } };
    const merge = { subject: "merge upstream", files: { "README.md": "# upstream\n", "src/shared.txt": "resolved content\n" } };
    importHistoryWithRealGit(dir, baseCommit, { mainline, upstream, merge });
    // read-tree --reset 会把工作区打回 HEAD（未提交的变体文件被模板版覆盖）：重写本 fixture 的变体文件
    writeFixtureFiles(dir, { realGit: true, npmTest: true });
    // 混合形态 fixture：替身图推进只动指针不动工作区（真实工作区由 read-tree 物化，两边保持一致）
    facade.importCommits([{ subject: mainline.subject, files: mainline.files }]);
    facade.switchBranch("upstream-tmp");
    facade.importCommits([{ subject: upstream.subject, files: upstream.files }]);
    const upHash = facade.headHash();
    facade.switchBranch("main");
    facade.importCommits([{ subject: merge.subject, parents: [facade.headHash(), upHash], files: merge.files }]);
    // 修剪输入在历史构造之后写（pruneInputHash 覆盖任务根内文件：主线提交改变了交付面）
    writePruneInputs(dir, FINDINGS);
    assert.equal(runCliReal(dir, ["prune"]).status, 0);
    const logOffset = gitLogSize();
    process.env.TREE_PLANT_GIT_CAPTURE = "1"; // 契约差分段：记录真实 git 的输出供替身重放比对
    const fin = runCliReal(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    delete process.env.TREE_PLANT_GIT_CAPTURE;
    assert.match(fin.stdout, /— 测试套件：npm test（exit 0）/);
    assert.match(fin.stdout, /delivered/);
    const record = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8"));
    assert.equal(record.terminal, "delivered");
    assert.equal(record.flow, "full");
    assert.equal(record.suite.pass, true);
    assert.equal(record.types, null, "纯 JS 交付面无类型入口：types 跳过记 null");
    assert.ok(record.rootBaseCommit, "full 记录带首次 root 的 baseCommit");
    assert.ok(record.pruneInputHash, "full 记录带 prune 输入摘要");
    // 完成证明权威化：终态只落 run/finish.json（terminal 唯一判定位 + inputs[]），md 不落盘，
    // 人读视图经 status --render 从 finish.json 渲染——内容只由终态数据决定，重跑逐字节相同
    assertNoDeliveryDoc(dir);
    assert.ok(Array.isArray(record.inputs), "finish.json 带 inputs[]：视图消费的每份 run 记录逐文件 sha256");
    assert.ok(record.inputs.some((e) => e.file === "run/root.json"), "full 流程 inputs[] 含 root 基线记录");
    assert.ok(record.inputs.some((e) => e.file === "run/prune-findings.json") && record.inputs.some((e) => e.file === "run/prune.json"), "full 流程 inputs[] 含修剪输入与摘要记录");
    assert.ok(record.inputs.some((e) => e.file === "docs/design.md"), "design.md 在场则进 inputs[]");
    for (const e of record.inputs) {
      assert.equal(e.sha256, crypto.createHash("sha256").update(fs.readFileSync(path.join(runDirOf(dir), e.file))).digest("hex"), `inputs[] 的 ${e.file} 哈希与盘上文件一致`);
    }
    const delivery1 = await renderDelivery(dir);
    assert.match(delivery1, /终态：delivered/);
    assert.match(delivery1, /T1/);
    assert.doesNotMatch(delivery1, /生成时间/);
    // full 流程有修剪轮：完成证明带发现摘要（计数 + 不修清单）与编号对照，评分与验收读视图就能看到
    assert.match(delivery1, /## 修剪发现摘要/);
    assert.match(delivery1, /- fixed 1 \/ refuted 1 \/ registered 1/);
    assert.match(delivery1, /- 不修 P3：触发条件极端且后果有界/);
    assert.match(delivery1, /## 编号对照/);
    assert.match(delivery1, /- P3 = card-05 的修剪发现：极端环境登记/);
    assert.match(delivery1, /- save：✓ 改动在任务根内/, "枝记录是展示输入：无枝记录不参与终态，有枝记录列范围结论");
    // —— 真实 git 合并契约（一次 finish 证明四件事）——
    // 主线进 history（范围核对没有把主线改动漏成「越界」，也没把合并带入的上游文件计入范围）；
    // 上游文件（README.md，任务根之外）不进范围核对——它在 merge 提交的 diff 里，只进完成证明清单；
    // 中文路径无八进制转义（core.quotePath=false 的字面输出）；
    // 冲突解决文件（src/shared.txt，merge 提交相对第一父的改动）只进「只列不判」节
    const deliveryReal = await renderDelivery(dir);
    assert.match(deliveryReal, /- gov：✓ 改动在任务根内/, "枝记录的范围结论在证明里（主线中文路径提交在任务根内）");
    assert.match(deliveryReal, /## 合并提交文件清单（只列不判）/);
    assert.match(deliveryReal, /- [0-9a-f]{8} merge upstream/);
    assert.match(deliveryReal, /  - README\.md/, "上游带入的文件只出现在「只列不判」清单，不进范围核对（范围核对仍绿）");
    assert.match(deliveryReal, /  - src\/shared\.txt/, "冲突解决文件由 merge 提交列出，供人复核");
    assert.match(deliveryReal, /- 任务仓工作区清洁/, "主线中文路径提交后工作区干净（范围核对与清洁度都按 first-parent 链认得它）");
    // 中文路径无八进制转义：真实 git 在 core.quotePath=false 下输出字面 UTF-8
    const realLogChunk = fs.readFileSync(GIT_LOG, "utf8").slice(logOffset);
    assert.ok(realLogChunk.includes("src/中文探针.mjs"), "真实 git 输出含字面中文路径（src/中文探针.mjs）");
    assert.ok(!realLogChunk.includes("\\3"), "真实 git 输出无八进制转义字节（\\3xx 序列）");
    // 真实 gitRunner 与替身对同一提交图的输出差分：finish 期间真实 git 的每次门禁调用在替身上重放，
    // 退出码与输出（哈希归一后）逐字节一致——替身同形，不是「默认返绿」
    const realCalls = readGitLogCallsSince(logOffset).filter((c) => c.args[0] === "-c");
    assert.ok(realCalls.length >= 3, `真实 finish 的门禁 git 调用应有 status/合并历史/ls-files 三个：${realCalls.length}`);
    for (const call of realCalls) {
      const fake = FIXTURES.get(dir).facade.run(call.args);
      // md 不再落盘（决策一）：真实 finish 与替身重放看到的仓库事实完全一致，无需再排除落盘时间差
      assert.equal(fake.status, call.status, `替身退出码与真实 git 不同：${call.args.join(" ")}`);
      assert.deepEqual(
        fake.stdout.replace(/\b[0-9a-f]{40}\b/g, "<commit>").split("\n").filter((l) => l !== ""),
        call.outLines.map(normalizeHash).filter((l) => l !== ""),
        `替身 stdout 与真实 git 不同：${call.args.join(" ")}`,
      );
      assert.deepEqual(fake.stderr.replace(/\b[0-9a-f]{40}\b/g, "<commit>").split("\n").filter((l) => l !== ""), call.errLines.map(normalizeHash), `替身 stderr 与真实 git 不同：${call.args.join(" ")}`);
    }
    // 替身提交哈希对齐真实哈希（shim 日志的 COMMIT 行有主线与 merge 的真实哈希，上游哈希在 merge 的父列表里）：
    // 此后进程内重跑 finish 写出的记录与证明与真实 CLI 那一轮逐字节相同
    const mergeCall = realCalls.find((c) => c.args.some((a) => String(a).startsWith("COMMIT %H %P %s")) || c.args.some((a) => String(a).includes("--diff-merges")));
    const commitLines = mergeCall.outLines.filter((l) => l.startsWith("COMMIT "));
    const realHashes = commitLines.map((l) => l.split(" ")[1]);
    const realMergeHash = commitLines.find((l) => l.split(" ").filter((x) => /^[0-9a-f]{40}$/.test(x)).length > 2)?.split(" ")[1];
    const realUpHash = realMergeHash ? commitLines.find((l) => l.split(" ")[1] === realMergeHash).split(" ")[3] : null;
    const fakeMainHash = [...facade.commits.values()].find((c) => c.subject === "mainline commit").hash;
    const fakeUpHash = [...facade.commits.values()].find((c) => c.subject === "upstream commit").hash;
    const fakeMergeHash = [...facade.commits.values()].find((c) => c.subject === "merge upstream").hash;
    facade.adoptCommitHashes([[fakeMainHash, realHashes.find((h) => h !== realMergeHash)], ...(realUpHash ? [[fakeUpHash, realUpHash]] : []), [fakeMergeHash, realMergeHash]]);
    // 重跑逐字节相同：重复 finish 进程内（替身 git，哈希已对齐），不占门禁子进程——
    // 权威记录（generatedAt 归一后）只由终态数据决定；视图的合并清单节是渲染时从 git 现算的，
    // 比对基线取哈希对齐后的同态渲染（同一份仓库事实下重渲染逐字节相同）
    const finishRecordText1 = recordText(dir, "finish");
    const deliveryAtAligned = await renderDelivery(dir);
    assert.equal(await runCli(dir, ["finish"]).then((r) => r.status), 0, "重跑 finish 应仍通过");
    assert.equal(recordText(dir, "finish"), finishRecordText1, "重跑 finish 后 finish.json 应逐字节相同（generatedAt 归一）");
    assert.equal(await renderDelivery(dir), deliveryAtAligned, "重跑 finish 后完成证明视图应逐字节相同");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "完成证明不入任务仓：全程不弄脏工作区");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish core：无 full 文档时重跑测试、类型与全部 case，重跑逐字节相同且自身不计入清洁度", async () => {
  const dir = makeFixture({ coreOnly: true, npmTest: true, typecheckCmd: 'node -e "process.exit(0)"' });
  try {
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    assert.match(fin.stdout, /— 测试套件：npm test（exit 0）/);
    assert.match(fin.stdout, /— 类型检查：node -e "process\.exit\(0\)"（exit 0）/);
    assert.match(fin.stdout, /delivered/);
    const record = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8"));
    assert.equal(record.terminal, "delivered");
    assert.equal(record.flow, "core");
    assert.equal(record.suite.pass, true);
    assert.equal(record.types.pass, true);
    assert.deepEqual(record.inputs, [], "core 流程无外部消费记录：inputs 为空数组（finish.json 自身不列）");
    assertNoDeliveryDoc(dir);
    const delivery1 = await renderDelivery(dir);
    assert.match(delivery1, /终态：delivered/);
    assert.match(delivery1, /core 流程无枝记录；范围核对以任务根与 git 清洁快照替代/);
    assert.doesNotMatch(delivery1, /修剪发现摘要/, "core 流程无修剪轮，完成证明不含发现摘要");
    const finishRecordTextCore = recordText(dir, "finish");
    assert.equal((await runCli(dir, ["finish"])).status, 0, "完成证明在运行目录不入任务仓，重跑 finish 不受工作区状态牵连");
    assert.equal(recordText(dir, "finish"), finishRecordTextCore, "重跑 finish 后 finish.json 应逐字节相同（generatedAt 归一）");
    assert.equal(await renderDelivery(dir), delivery1, "重跑 finish 后完成证明视图应逐字节相同");
    // 核对只看任务仓真实 diff：任务根之内的未提交文件照常拦；未通过的终裁把权威记录改写为 blocked，
    // 视图忠实渲染新终态（短块），不保留旧 delivered 证明
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const fin2 = await runCli(dir, ["finish"]);
    assert.equal(fin2.status, 1);
    assertNoDeliveryDoc(dir, "未通过的终裁不产生完成证明文件");
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).terminal, "blocked-needs-user");
    const blockedView = await renderDelivery(dir);
    assert.match(blockedView, /- 终态：blocked-needs-user/);
    assert.doesNotMatch(blockedView, /## 实机 case 终态重跑/, "blocked 轮渲染短块：无完整完成证明视图");
    // 任务仓零污染：core 全链跑完，任务仓不出现 docs/ 或运行产物（.run/ 只被 fixture 的 .gitignore 声明为 case 临时区）
    fs.rmSync(path.join(dir, "test", "stray.txt"));
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "任务仓全程不产生 docs/");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "任务仓工作区保持干净");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 红：测试套件失败——case 全绿也拦下并点名测试套件（core 与 full 都拦）", async () => {
  // 套件重跑不分链（core/full 同一行代码）：core 与 full 各自断言，防 gateFinish 里加流程专属分支
  const core = makeFixture({ coreOnly: true, config: { testCommand: 'node -e "process.exit(3)"' } });
  try {
    const r = await runCli(core, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /— 测试套件：node -e "process\.exit\(3\)"（exit 3）/);
    // 6.3.0 Cheap-First：类型检查先于测试套件，测试套件红即 L3 短路——点名测试套件并声明未执行实机 case
    assert.match(out, /✗ 测试套件绿 — node -e "process\.exit\(3\)"（exit 3）/);
    assert.match(out, /L3-test-suite 层红，已短路：未执行实机 case/);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(core, "finish.json"), "utf8")).terminal, "blocked-needs-user");
    assertNoDeliveryDoc(core, "测试红不产生完成证明文件（人读视图只在通过时才渲染完整证明）");
  } finally {
    fs.rmSync(core, { recursive: true, force: true });
  }
  const full = makeFixture({ config: { testCommand: 'node -e "process.exit(1)"' } });
  try {
    await runRootAndPrune(full);
    const r = await runCli(full, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /✗ 测试套件绿 — node -e "process\.exit\(1\)"（exit 1）/);
    assert.match(r.stdout + r.stderr, /L3-test-suite 层红，已短路/);
  } finally {
    fs.rmSync(full, { recursive: true, force: true });
  }
});

test("finish 红：类型检查失败——测试与 case 全绿也拦下并点名类型检查；无类型交付面跳过（共享测试临时环境逐轮：撤掉 typecheckCommand 即切场景）", async () => {
  const dir = makeFixture({ coreOnly: true, typecheckCmd: 'node -e "process.exit(1)"' });
  try {
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /— 类型检查：node -e "process\.exit\(1\)"（exit 1）/);
    // 6.3.0 Cheap-First：类型检查是 L2，红即短路——测试套件与实机 case 均不执行
    assert.match(out, /✗ 类型检查绿 — node -e "process\.exit\(1\)"（exit 1）/);
    assert.match(out, /L2-typecheck 层红，已短路：未执行测试套件与实机 case/);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).terminal, "blocked-needs-user");
    assertNoDeliveryDoc(dir);
    // 换字段重跑：撤掉 typecheckCommand（无 .ts、未配 typecheckCommand = 无类型交付面），
    // core 流程跳过时记录写 types=null（full 流程同款由端到端 record.types 承担）；运行配置在任务仓外，换值不产生仓库 diff
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs" }, null, 2));
    const ok = await runCli(dir, ["finish"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).types, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 红：acceptance 表没有 trunk case（core 与 full 同拦）", async () => {
  // 「至少一条 trunk」的检查在 if (full) 之前（core/full 同一行代码）：core 与 full 各自断言
  const noTrunk = [
    "# 实机验收 case", "",
    "| 编号 | 场景 | 命令 | 预期 | 关联 |",
    "|---|---|---|---|---|",
    "| C1 | 非主干 | echo ok | exit:0 | leaf |",
    "",
  ].join("\n");
  const core = makeFixture({ coreOnly: true, acceptance: noTrunk });
  try {
    const r = await runCli(core, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /没有标记 trunk 的 case/);
    assert.match(r.stdout + r.stderr, /至少要一条 trunk case/);
  } finally {
    fs.rmSync(core, { recursive: true, force: true });
  }
  // full：同样的表（默认测试临时环境设计的 case 引用保留，全部行标 leaf）——root 只核可解析与 ≥1 case，不拦零 trunk
  const full = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 非主干一 | echo ok | exit:0 | leaf |",
      "| B1 | 非主干二 | echo ok | exit:0 | leaf |",
      "| B2 | 非主干三 | echo ok | exit:0 | leaf |",
      "",
    ].join("\n"),
  });
  try {
    assert.equal((await runCli(full, ["root"])).status, 0, "root 只核可解析与 ≥1 case，不拦零 trunk");
    const r = await runCli(full, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /没有标记 trunk 的 case/);
  } finally {
    fs.rmSync(full, { recursive: true, force: true });
  }
});

// 留守集成组：这条的文案产自 parseAcceptance 的 fail()（process.exit），进程内直调 rootStaticChecks 承接不了——
// root 文档矩阵的其余断言已迁 tree-plant-fast.test.mjs
test("root 红：验收 case 命令是单测 runner 形态被拒（pytest）", async () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 单测冒充验收 | pytest tests/ | exit:0 | trunk |",
      "",
    ].join("\n"),
  });
  try {
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /单测 runner 形态/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：无单测入口（TDD 测试绿为必须）", async () => {
  const dir = makeFixture({ noTestEntry: true });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r = await runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /找不到单测入口/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 类型检查（共享测试临时环境逐轮）：交付面含 TypeScript 且未配置 typecheckCommand——选中并执行默认类型命令，红绿与类型检查一致；显式配置的命令失败转红", async () => {
  const dir = makeFixture({ tsFile: true });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r = await runCli(dir, ["trunk"]);
    const out = r.stdout + r.stderr;
    // 钉住选中的是默认命令：npx --no-install tsc --noEmit 被执行并打印退出码（红灯来自类型检查本身，
    // 不来自环境——旧断言只 match「类型检查」，中性的执行行也满足，换 PATH 后假红/假绿都测不到）；
    // 退出码只断言红绿方向一致：类型检查红（非零退出）则门禁红、绿则绿——
    // 不与打印值画等号，不同机器的 tsc 退出码可能是 127（PATH 无 npx）、2（tsc 报错）等任意非零值
    const m = out.match(/— 类型检查：npx --no-install tsc --noEmit（exit (\d+)）/);
    assert.ok(m, `trunk 应选中并执行默认类型命令：${out}`);
    assert.equal(r.status, m[1] === "0" ? 0 : 1, "类型检查红则门禁红、绿则绿");
    const check = runRecord(dir, "trunk").checks.find((c) => c.name === "类型检查绿");
    assert.ok(check, "trunk 记录带「类型检查绿」检查项");
    assert.equal(check.pass, m[1] === "0");
    assert.ok(check.detail.startsWith("npx --no-install tsc --noEmit"), `记录 detail 以默认命令开头：${check.detail}`);
    // 换配置轮：typecheckCommand 显式配置但命令失败——同一门禁读显式命令转红
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", typecheckCommand: 'node -e "process.exit(1)"' }, null, 2));
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r2 = await runCli(dir, ["trunk"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /类型检查绿/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：改动越出主干文件清单", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    fs.writeFileSync(path.join(dir, "out-of-scope.txt"), "x");
    const r = await runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /out-of-scope\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch 红：改动越出任务根与触碰禁改路径（M3：枝共用 root 基线与任务根，禁改清单独立于任务根）", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["trunk"])).status, 0);
    // src/other 在任务根（src/）之内：不红——并行开发不再互锁
    fs.mkdirSync(path.join(dir, "src/other"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/other/x.ts"), "x");
    const inRoot = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(inRoot.status, 0, inRoot.stdout + inRoot.stderr);
    // 仓库根的越界文件：红
    fs.writeFileSync(path.join(dir, "out-of-root.txt"), "x");
    const r = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /out-of-root\.txt/);
    assert.match(r.stdout + r.stderr, /改动 ⊆ 任务根/);
    // 禁改路径独立于任务根（scopeProblems 同一次调用的另一半）：任务根内的改动绿了，触碰 .agents/ 照红
    fs.rmSync(path.join(dir, "out-of-root.txt"));
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents", "env.json"), "{}");
    const forb = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(forb.status, 1);
    assert.match(forb.stdout + forb.stderr, /\.agents\/env\.json/);
    assert.match(forb.stdout + forb.stderr, /未触碰禁改路径/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch 红：枝无关联 case", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["trunk"])).status, 0);
    assert.equal((await runCli(dir, ["branch", "--name", "save"])).status, 0);
    const r2 = await runCli(dir, ["branch", "--name", "nonexist"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /没有关联 case/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：无法解析的预期判据转红", async () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 非法判据 | echo ok | foo:bar | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"),
  });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r = await runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    // 红在 case 判据这一项（原因与判据明细在记录里，stdout 的失败项只列检查名）
    const out = r.stdout + r.stderr;
    assert.match(out, /✗ trunk case 全绿/);
    const t1 = runRecord(dir, "trunk").results.find((x) => x.id === "T1");
    assert.deepEqual(t1.verdicts, [{ check: "foo:bar", ok: false, note: "无法解析的预期判据（合法形态：exit:N / contains:S / not-contains:S）" }]);
    assert.equal(t1.exit, 0, "命令本身绿：红的是判据不可解析");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("阶段记录被手改后：终裁拒绝（哈希自洽），诊断命令降级并出声", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const file = runRecPath(dir, "root.json");
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.caseCount = 999;
    fs.writeFileSync(file, JSON.stringify(body));
    // 诊断命令 trunk：宽容读失效基线，改用当前 HEAD 并出声，不拒跑
    const trunk = await runCli(dir, ["trunk"]);
    assert.equal(trunk.status, 0, "trunk 是诊断命令，不因坏基线拒跑");
    assert.match(trunk.stdout + trunk.stderr, /root 记录缺失或已损坏/);
    assert.match(trunk.stdout + trunk.stderr, /重跑 tree-plant\.mjs root 恢复基线/);
    // 终裁 finish（full）：严格口径，拒绝并提示重跑 root
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0, "prune 不读 root 记录，不受坏基线影响");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /哈希不符/);
    assert.match(r.stdout + r.stderr, /重跑 tree-plant\.mjs root/);
    // 枝诊断依赖 trunk 记录：手改 trunk.json 后 branch 严格拒绝
    const trunkFile = runRecPath(dir, "trunk.json");
    const trunkBody = JSON.parse(fs.readFileSync(trunkFile, "utf8"));
    trunkBody.results = [];
    fs.writeFileSync(trunkFile, JSON.stringify(trunkBody));
    const b = await runCli(dir, ["branch", "--name", "save"]);
    assert.equal(b.status, 1);
    assert.match(b.stdout + b.stderr, /哈希不符/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("变异判据（共享测试临时环境逐轮）：门禁删命中行复跑转红（killed）且源文件逐字节还原（含 CRLF）、删行后仍绿即存活红、基线预检就不绿即红、基线预检并发与变异复跑全局串行形态", async () => {
  const dir = makeFixture();
  try {
    // —— fixed 带机器变异记录：门禁删命中行复跑，基线绿、变异红（判定二值：非零退出 = 杀死）——
    // CRLF 行尾的第二个变异目标（产品按换行切行、还原写回原文：CRLF 是被支持的形态，须证明行尾不丢）
    const crlfPath = path.join(dir, "src", "guard-crlf.mjs");
    fs.writeFileSync(crlfPath, "// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\r\nexport const GUARD_CRLF = true;\r\n");
    fs.writeFileSync(
      path.join(dir, "probe", "crlf.mjs"),
      'import fs from "node:fs";\n'
      + 'const guard = fs.readFileSync("src/guard-crlf.mjs", "utf8");\n'
      + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); } else { console.error("guard missing: protection mutated away"); process.exit(1); }\n',
    );
    const crlfFinding = { id: "P4", category: "card-01", finding: "CRLF 目标的保护", status: "fixed", reproCmd: "node probe/crlf.mjs", evidence: "修复+回归", mutation: { file: "src/guard-crlf.mjs", pattern: "GUARD-CHECK" }, severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1 };
    writeRunFile(dir, "prune-findings.json", [FINDINGS[0], crlfFinding]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([FINDINGS[0], crlfFinding]));
    const guardPath = path.join(dir, "src", "guard.mjs");
    const guardBefore = fs.readFileSync(guardPath);
    const crlfBefore = fs.readFileSync(crlfPath);
    const r = await runCli(dir, ["prune"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const record = JSON.parse(fs.readFileSync(runRecPath(dir, "prune.json"), "utf8"));
    // 记录形态按发现 id 对号（两次变异复跑全局串行但先后无契约）：每条都 killed、mutant 字段点名目标与命中数
    assert.deepEqual(
      ["P1", "P4"].map((id) => record.mutations.find((m) => m.id === id)),
      [
        { id: "P1", verdict: "killed", mutant: { file: "src/guard.mjs", pattern: "GUARD-CHECK", hits: 1 } },
        { id: "P4", verdict: "killed", mutant: { file: "src/guard-crlf.mjs", pattern: "GUARD-CHECK", hits: 1 } },
      ],
    );
    assert.deepEqual(record.mutationSummary, { killed: 2, survived: 0, unverified: { "baseline-timeout": 0, "soft-cap": 0, budget: 0 } });
    assert.match(r.stdout, /机器变异：杀死 2 \/ 存活 0 \/ 未验证 0/);
    // 逐字节还原：按 Buffer 比较（按解码后的字符串比，目标含非法 UTF-8 字节时文件被改写也相等）
    assert.equal(fs.readFileSync(guardPath).equals(guardBefore), true, "复跑后源文件逐字节还原");
    assert.equal(fs.readFileSync(crlfPath).equals(crlfBefore), true, "CRLF 行尾的目标同样逐字节还原（\\r 不丢）");

    // —— 变异体存活：删除命中行后 reproCmd 仍绿（判定二值：零退出 = 存活红）——
    {
      const finding = { ...FINDINGS[0], mutation: { file: "src/guard.mjs", pattern: "GUARD_ON" } };
      writeRunFile(dir, "prune-findings.json", [finding]);
      writeRunFile(dir, "prune-coverage.json", coverageFor([finding]));
      const rSurvived = await runCli(dir, ["prune"]);
      assert.equal(rSurvived.status, 1);
      assert.match(rSurvived.stdout + rSurvived.stderr, /变异体存活.*reproCmd 抓不到该修复的回归/);
      assert.deepEqual(runRecord(dir, "prune").mutations, [{ id: "P1", verdict: "survived", mutant: { file: "src/guard.mjs", pattern: "GUARD_ON", hits: 1 } }]);
    }

    // —— 基线预检就不绿（基线不绿 = 红，真实退出码契约）——
    // pattern 无命中的静态核对已并入「prune findings 校验表」；这里只留基线预检的真实进程段
    {
      const baseRed = { ...FINDINGS[0], reproCmd: "node probe/missing-probe.mjs" };
      writeRunFile(dir, "prune-findings.json", [baseRed]);
      writeRunFile(dir, "prune-coverage.json", coverageFor([baseRed]));
      const r2 = await runCli(dir, ["prune"]);
      assert.equal(r2.status, 1);
      assert.match(r2.stdout + r2.stderr, /未变异时 reproCmd 就不绿/);
      assert.deepEqual(runRecord(dir, "prune").mutations.map((m) => m.verdict), ["baseline-red"]);
    }

    // —— 基线预检按 caseConcurrency 并发、变异复跑全局串行：4 条独立目标守住两段各自的形态 ——
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(dir, "src", `guard-${i}.mjs`), `// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_${i} = true;\n`);
    }
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", caseConcurrency: 4 }, null, 2));
    // 基线预检用 ready barrier 证明并发：每条探针先绿（快速），到达后写自己的 .ready 标记并等齐 4 份才放行——
    // 4 条基线在同一个波里同时到达（barrier 齐释）就是「并发发生」的直接证据；若阶段一退化成串行，
    // 先到的探针等不到其余 3 份标记，会被基线上限判超时 → mutations 不再全是 killed → 本测试红
    const findings = mutationFindings(4, (i) => `node probe/k${i}.mjs && mkdir -p .run && touch .run/base-${i}.ready && until [ $(ls .run/base-*.ready 2>/dev/null | wc -l) -ge 4 ]; do sleep 0.01; done`);
    // 串行的行为证明（测试侧共享锁，产品不加字段）：变异复跑的探针在「保护标记缺失」分支先抢共享锁，
    // 抢到则持锁自旋 150ms 后删锁；锁已被占 = 另一条变异复跑同时进了这个分支 = 阶段二在并行，写下 mut-overlap。
    // 自旋窗口要盖住负载下同批进程的启动抖动（实测 12 个忙循环负载下最大 68ms）。
    // 探针进分支时写下到达标记：没进分支的探针（启动失败等）同样按退出码非零记成杀死，重叠断言要以 4 个都到达为前提
    // 抢锁用非递归 mkdirSync（原子获取）：existsSync 再 mkdir 两步之间，别的进程也可能看到「没锁」
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(dir, "probe", `k${i}.mjs`),
        'import fs from "node:fs";\n'
        + `const guard = fs.readFileSync("src/guard-${i}.mjs", "utf8");\n`
        + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); }\n'
        + 'else {\n'
        + `  fs.appendFileSync(".run/mut-arrived", "${i}\\n");\n`
        + '  try { fs.mkdirSync(".run/mutant-lock"); } catch (e) { if (e.code === "EEXIST") fs.writeFileSync(".run/mut-overlap", "overlapped"); else throw e; }\n'
        + '  const spin = Date.now();\n'
        + '  while (Date.now() - spin < 40) {}\n'
        + '  fs.rmdirSync(".run/mutant-lock");\n'
        + '  console.error("guard missing: protection mutated away");\n'
        + '  process.exit(1);\n'
        + '}\n');
    }
    writeRunFile(dir, "prune-findings.json", findings);
    writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
    const guardsBefore = readGuards(dir, 4);
    const startedAt = Date.now();
    const r3 = await runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.1" });
    const elapsed = Date.now() - startedAt;
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    const record3 = runRecord(dir, "prune");
    assert.equal(record3.mutations.length, 4);
    assert.ok(record3.mutations.every((m) => m.verdict === "killed"), "4 条变异全部杀死");
    assert.ok(elapsed < 1650, `总耗时 ${elapsed}ms——基线预检并发未生效（barrier 卡死转基线超时）就会超`);
    // 同步点断言：4 条基线全部到达过 barrier（齐释前标记已齐）——并发的直接证据，与墙钟互为印证
    const readyMarks = fs.readdirSync(path.join(dir, ".run")).filter((f) => /^base-\d+\.ready$/.test(f));
    assert.deepEqual(readyMarks.map((f) => f.replace(/[^\d]/g, "")).sort(), ["1", "2", "3", "4"], "4 条基线预检全部到达 ready barrier");
    assert.equal(fs.existsSync(path.join(dir, ".run", "mut-overlap")), false, "阶段二变异复跑全局串行：共享锁同一时刻只被一条变异复跑持有（并行会在第二条写下 mut-overlap）");
    assert.equal(fs.readFileSync(path.join(dir, ".run", "mut-arrived"), "utf8").trim().split("\n").sort().join(","), "1,2,3,4", "4 个探针都进了「保护标记缺失」分支——重叠断言以全部到达为前提");
    const timing = JSON.parse(fs.readFileSync(runRecPath(dir, "timing-prune.json"), "utf8"));
    const baselineLegs = timing.mutationRuns.filter((e) => e.leg === "baseline");
    const mutantLegs = timing.mutationRuns.filter((e) => e.leg === "mutant");
    assert.equal(baselineLegs.length, 4);
    assert.equal(mutantLegs.length, 4);
    assert.ok(mutantLegs.every((e) => e.alone), "阶段二每条都是单独运行（全局串行）");
    assert.ok(baselineLegs.every((e) => e.capMs === 6000), "基线预检上限 6 秒（60 秒 × TIME_SCALE 0.1）");
    assertGuardsRestored(dir, guardsBefore);
    assert.match(r3.stdout, /基线预检结束：4\/4 条可变异/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：变异目标不是 UTF-8 文本——拒绝摘行，文件字节不变", async () => {
  // 标准测试临时环境里 P1 这条 fixed 发现的变异目标是 src/guard.mjs：往注释里放一个无法解码的字节（0xE9 单独出现不是合法 UTF-8）。
  // 解码再写回会把换不回的字节落盘——门禁必须在摘行前拒绝，而不是靠还原自检（自检比的也是解码后的字符串）
  const dir = makeFixture();
  try {
    const guardPath = path.join(dir, "src", "guard.mjs");
    fs.writeFileSync(guardPath, Buffer.concat([
      Buffer.from("// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK ", "utf8"),
      Buffer.from([0xe9]),
      Buffer.from("\nexport const GUARD_ON = true;\n", "utf8"),
    ]));
    const before = fs.readFileSync(guardPath);
    writeRunFile(dir, "prune-findings.json", [FINDINGS[0]]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([FINDINGS[0]]));
    const r = await runCli(dir, ["prune"]);
    assert.notEqual(r.status, 0, "非 UTF-8 目标应拒绝机器变异");
    assert.match(r.stdout + r.stderr, /不是 UTF-8 文本，摘行后无法还原成原内容/);
    assert.match(r.stdout + r.stderr, /转成 UTF-8 后重跑 prune/);
    assert.equal(fs.readFileSync(guardPath).equals(before), true, "拒绝摘行：文件字节与跑前完全相同");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** N 条独立目标文件的 fixed 发现清单（基线预检并发测试用）；reproCmd(i) 定制每条的复现命令 */
function mutationFindings(n, reproCmd) {
  return Array.from({ length: n }, (_, i) => ({
    id: `P${i + 1}`, category: "card-01", finding: `保护 ${i + 1}`, status: "fixed",
    reproCmd: reproCmd(i + 1),
    mutation: { file: `src/guard-${i + 1}.mjs`, pattern: "GUARD-CHECK" },
    severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1, resourceKey: `guard-${i + 1}`,
  }));
}

/** 跑 prune 之前读出各 guard-N.mjs 的字节快照（assertGuardsRestored 用它做逐字节比对） */
function readGuards(dir, n) {
  return Array.from({ length: n }, (_, i) => fs.readFileSync(path.join(dir, "src", `guard-${i + 1}.mjs`)));
}

function assertGuardsRestored(dir, before) {
  before.forEach((buf, i) => {
    assert.equal(fs.readFileSync(path.join(dir, "src", `guard-${i + 1}.mjs`)).equals(buf), true, `guard-${i + 1} 复跑后逐字节还原`);
  });
}

test("变异未验证路径（共享测试临时环境逐轮）：基线预检挂起、变异复跑挂起超软上限、总预算到点各记未验证不红不绿；含未验证的 prune 记录进 finish 仍 delivered，完成证明带「机器变异未验证」节且重跑逐字节相同", async () => {
  const dir = makeFixture();
  try {
    // —— 基线预检挂起：记未验证（基线超上限），不红不绿不阻塞 ——
    {
      const hanging = { ...FINDINGS[0], reproCmd: "sleep 2" };
      writeRunFile(dir, "prune-findings.json", [hanging]);
      writeRunFile(dir, "prune-coverage.json", coverageFor([hanging]));
      const startedAt = Date.now();
      const r = await runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.001" });
      const elapsed = Date.now() - startedAt;
      assert.equal(r.status, 0, "未验证不阻塞 prune");
      const out = r.stdout + r.stderr;
      assert.match(out, /！ P1 未验证/);
      assert.match(out, /基线超上限/);
      assert.match(out, /单独跑这条 reproCmd 定性/);
      assert.match(r.stdout, /机器变异：杀死 0 \/ 存活 0 \/ 未验证 1——基线超上限 1、变异复跑超软上限 0、预算到点 0/);
      const record = runRecord(dir, "prune");
      assert.deepEqual(record.mutations, [{ id: "P1", verdict: "unverified", unverified: "baseline-timeout" }]);
      assert.equal(record.checks.length, 0, "未验证不是红项");
      assert.equal(record.mutationSummary.unverified["baseline-timeout"], 1);
      assert.ok(elapsed < 1000, `基线挂起 ${elapsed}ms 应在上限（60 毫秒）加收尾内结束`);
      assert.equal(fs.readFileSync(path.join(dir, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "目标文件没被动过");
    }

    // —— 变异复跑挂起：超软上限记未验证（不红），总耗时落在软上限附近而不是固定值 ——
    {
      // 变异复跑挂起的探针（落 src/core/——主干清单内，提交后不越界）：guard 在场正常退出，被删后自旋不退
      fs.mkdirSync(path.join(dir, "src", "core"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "core", "hang-probe.mjs"),
        'import fs from "node:fs";\n'
        + 'const guard = fs.readFileSync("src/guard.mjs", "utf8");\n'
        + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); }\n'
        + 'else { const spin = Date.now(); while (Date.now() - spin < 60000) {} }\n');
      commitAll(dir, "hang probe");
      const finding = { ...FINDINGS[0], reproCmd: "node src/core/hang-probe.mjs" };
      writeRunFile(dir, "prune-findings.json", [finding]);
      writeRunFile(dir, "prune-coverage.json", coverageFor([finding]));
      const startedAt = Date.now();
      const r = await runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.005" });
      const elapsed = Date.now() - startedAt;
      assert.equal(r.status, 0, "软上限记未验证，prune 不红");
      const out = r.stdout + r.stderr;
      assert.match(out, /！ P1 未验证：变异复跑/);
      assert.match(out, /变异复跑超软上限/);
      assert.match(out, /改探针的退出路径/);
      const record = runRecord(dir, "prune");
      assert.deepEqual(record.mutations, [{ id: "P1", verdict: "unverified", unverified: "soft-cap" }]);
      assert.equal(record.checks.length, 0);
      assert.ok(elapsed < 2000, `变异复跑 ${elapsed}ms——基线约 30 毫秒 + 软上限约 160 毫秒加收尾，不应到基线上限或总预算`);
      assert.equal(fs.readFileSync(path.join(dir, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "源文件还原");
    }

    // —— 总预算到点：未验完条目记未验证（预算到点），退出码 0，总耗时不超过预算加 10 秒 ——
    // —— finish full：prune 记录含未验证——终态仍 delivered（挪到预算轮之前，复用上一轮的 prune 记录），完成证明带「机器变异未验证」节，重跑逐字节相同 ——
    {
      // 本轮紧接「变异复跑挂起」轮：盘上的 prune 记录就是含未验证条目的那一条，不再重跑 root 与 prune 之外的任何步骤
      assert.equal((await runCli(dir, ["root"])).status, 0);
      assert.deepEqual(runRecord(dir, "prune").mutations, [{ id: "P1", verdict: "unverified", unverified: "soft-cap" }], "复用的 prune 记录就是上一轮含未验证条目的那一条");
      const fin = await runCli(dir, ["finish"]);
      assert.equal(fin.status, 0, fin.stderr);
      assert.match(fin.stdout, /delivered/);
      assertNoDeliveryDoc(dir);
      const delivery1 = await renderDelivery(dir);
      assert.match(delivery1, /## 机器变异未验证/);
      assert.match(delivery1, /- 变异复跑超软上限：P1/);
      // 读回核对：缺节或条目对不上按门禁自身缺陷处理——节在场且逐条对得上即过；
      // 视图的这一节只由编号与原因类别决定，重跑 finish 后记录（generatedAt 归一）与视图逐字节相同
      const finishRecordTextUV = recordText(dir, "finish");
      assert.equal((await runCli(dir, ["finish"])).status, 0, "重跑 finish 应仍通过");
      assert.equal(recordText(dir, "finish"), finishRecordTextUV, "重跑 finish 后 finish.json 应逐字节相同（generatedAt 归一）");
      assert.equal(await renderDelivery(dir), delivery1, "重跑 finish 后完成证明视图应逐字节相同");
    }
    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(path.join(dir, "src", `guard-${i}.mjs`), `// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_${i} = true;\n`);
    }
    {
      // 总预算 1 秒、每条基线复跑 sleep 2（上限被预算截短，到点即收）：6 条全部在预算内记未验证
      const findings = mutationFindings(6, () => "sleep 2");
      writeRunFile(dir, "prune-findings.json", findings);
      writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
      const guardsBefore = readGuards(dir, 6);
      const startedAt = Date.now();
      const r = await runCli(dir, ["prune"], { TP_MUTATION_TOTAL_TIMEOUT_MS: "100" });
      const elapsed = Date.now() - startedAt;
      assert.equal(r.status, 0, "预算到点不红");
      const out = r.stdout + r.stderr;
      assert.match(out, /预算到点/);
      assert.match(out, /未验证 6——基线超上限 0、变异复跑超软上限 0、预算到点 6/);
      const record = runRecord(dir, "prune");
      assert.equal(record.mutations.length, 6);
      assert.ok(record.mutations.every((m) => m.verdict === "unverified" && m.unverified === "budget"), "未验完条目全部记预算到点");
      assert.equal(record.checks.length, 0);
      assert.ok(elapsed < 1500, `prune 总耗时 ${elapsed}ms 应不超过预算 100 毫秒加余量`);
      assertGuardsRestored(dir, guardsBefore);
    }

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish full 红：root 后配置撤掉 deepReview——静态复检兜住四文档哈希之外的输入", async () => {
  const dir = makeFixture();
  try {
    await runRootAndPrune(dir);
    // 复检分支的可达场景：.tree-plant.json 与被引文件都不在四文档哈希里——撤掉 deepReview 配置后
    // 文档哈希不变，finish 越过哈希检查走到 rootStaticChecks 复检（四文档哈希分支由「证据新鲜度分工」守）
    fs.writeFileSync(configPath(dir), "{}\n");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.doesNotMatch(out, /四文档在 root 通过后被修改/, "走的不是文档哈希分支：配置不在 docsHash 里");
    assert.match(out, /✗ \[复检\] subagentRoles\.deepReview 已配置/);
    assert.match(out, /root 静态检查复检未通过/);
    assert.match(out, /按上方红项修复后重跑 root/);
    assertNoDeliveryDoc(dir, "复检未通过不产生完成证明文件");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 完成证明只在通过时落盘 ----------

test("finish full 未通过：不产生完成证明文件，终态只落权威记录，「交付物已全部提交」case 不被终裁自身翻红", async () => {
  const dir = makeFixture({
    realGit: true,
    realCommit: true, // case 里有一条 git diff --quiet：验收表自身没提交会让它红
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "| C1 | 交付物已全部提交 | git diff --quiet | exit:0 | trunk |",
      "",
    ].join("\n"),
  });
  try {
    await runRootAndPrune(dir);
    // 残留放在任务根之内（test/）：清洁度按任务根核，任务根内的在途文件照旧拦
    const stray = path.join(dir, "test", "stray.txt");

    // 首轮即未通过：不产生完成证明文件；收尾提示点明终态只落运行目录 finish.json（权威完成记录）
    fs.writeFileSync(stray, "x");
    const blocked1 = await runCli(dir, ["finish"]);
    assert.equal(blocked1.status, 1);
    assertNoDeliveryDoc(dir, "未通过不产生完成证明文件");
    assert.match(blocked1.stderr, /终态只落 .*finish\.json（权威完成记录，terminal=blocked-needs-user）/);
    assert.ok(blocked1.stderr.includes(runRecPath(dir, "finish.json")), blocked1.stderr);
    // 6.3.0 Cheap-First：任务根内残留在 L1 进场清洁度核对即拦，不先跑类型检查/测试套件/实机 case
    assert.match(blocked1.stderr, /✗ 工作区干净（进场） — test\/stray\.txt/);
    assert.match(blocked1.stderr, /L1-static 层红，已短路/);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).stoppedAtLayer, "L1-static");

    fs.rmSync(stray);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    const delivered = await renderDelivery(dir);
    assert.match(delivered, /终态：delivered/);

    // delivered 轮之后再遇未通过：权威记录如实改写为 blocked，视图忠实渲染新终态；
    // md 不落盘——没有「盘上旧证明」可陈旧，未提交清单里只剩真正的残留文件
    fs.writeFileSync(stray, "x");
    const blocked2 = await runCli(dir, ["finish"]);
    assert.equal(blocked2.status, 1);
    assert.match(blocked2.stderr, /终态只落 .*finish\.json（权威完成记录，terminal=blocked-needs-user）/, "full 流程同样点明终态只落权威记录");
    assertNoDeliveryDoc(dir, "未通过不产生完成证明文件（md 只经 status --render 渲染）");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "?? test/stray.txt\n");
    const run = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8"));
    assert.equal(run.terminal, "blocked-needs-user");
    const blockedView = await renderDelivery(dir);
    assert.match(blockedView, /- 终态：blocked-needs-user/);
    assert.notEqual(blockedView, delivered, "视图渲染的是新终态短块，不是已 delivered 的旧证明");
    // 6.3.0 Cheap-First：任务根内残留在 L1 进场清洁度即短路，case 不再被执行——不存在「被终裁自身翻红」，
    // 记录里标 notRun 而非 false/true 二值（旧序先跑 case 再报清洁度，是本版消除的时间浪费）
    assert.equal(run.results.find((r) => r.id === "C1").notRun, true, "L1 短路轮 case 标 notRun，不被终裁自身翻红");
    assert.equal(run.stoppedAtLayer, "L1-static");

    // 残留清掉后终裁恢复通过，不需要手工还原证明文件
    fs.rmSync(stray);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("完成证明落盘纪律（共享测试临时环境逐轮）：core 未通过不创建完成证明，收尾提示点明终态只落权威记录，清洁度按任务根（M4）；blocked 轮视图忠实渲染权威记录的新终态", async () => {
  // 任务根之内的未提交残留照旧拦
  const dir = makeFixture({ coreOnly: true });
  try {
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assertNoDeliveryDoc(dir, "未通过不得创建完成证明文件");
    assert.match(r.stderr, /终态只落 .*finish\.json（权威完成记录，terminal=blocked-needs-user）/);
    assert.ok(r.stderr.includes(runRecPath(dir, "finish.json")), r.stderr);
    assert.match(r.stderr, /L1-static 层红，已短路/);
    // 提示按本门禁实际有的产物写：finish 不产 report.md
    assert.doesNotMatch(r.stderr, /report\.md/);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).terminal, "blocked-needs-user");
    // —— 残留清掉后通过；再把一条 case 弄红（改动在任务仓外）：工作区是干净的，只有 case 本身红——
    // 视图忠实渲染权威记录：blocked 轮渲染短块，不保留旧 delivered 证明
    fs.rmSync(path.join(dir, "test", "stray.txt"));
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    const delivered = await renderDelivery(dir);
    const acceptancePath = docsOf(dir, "acceptance.md");
    fs.writeFileSync(acceptancePath, fs.readFileSync(acceptancePath, "utf8").replace("echo trunk-ok", "echo nope"));


    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /终态只落 .*finish\.json（权威完成记录，terminal=blocked-needs-user）/);
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "弄红 case 的改动在任务仓外，工作区干净");
    const blockedView = await renderDelivery(dir);
    assert.match(blockedView, /- 终态：blocked-needs-user/);
    assert.notEqual(blockedView, delivered, "视图渲染的是新终态短块，不是已 delivered 的旧证明");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 任务根之外的他人在途文件：full finish 的范围核对会点它（M3），豁免通道是
  // ignoreChangedPaths（多任务共享仓适配：显式登记非本任务在途文件后清洁度与范围核对都过滤）
  const tolerant = makeFixture({ config: { ignoreChangedPaths: ["stray.txt"] } });
  try {
    await runRootAndPrune(tolerant);
    fs.writeFileSync(path.join(tolerant, "stray.txt"), "x");
    const r = await runCli(tolerant, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal((await renderDelivery(tolerant)).includes("clean=true"), true);
  } finally {
    fs.rmSync(tolerant, { recursive: true, force: true });
  }
});

// ---------- 交付树自包含（完成证明发现摘要 + 文档引用路径入库） ----------

// fact-check 引用被忽略路径、acceptance 与 notes 引用未入库路径两段场景并入
// 「finish full 文档红项」与「finish 引用核对」两条共享仓逐轮测试。

// ---------- 修剪覆盖（逐探针回报） ----------

test("prune 覆盖校验表（共享测试临时环境逐轮）：记录级七分支、文件级三形态、发现文件有问题且覆盖文件缺失一次报出两类问题、缺失/多余/重复点名、registered 记号、宽容形态、五种 outcome 齐全", async () => {
  // findings 用 LITE_FINDINGS（无 mutation）：各轮不再顺带跑约 70ms 的杀死型变异段（变异段由真实冒烟守）
  const set = (dir, findings, coverage) => {
    writeRunFile(dir, "prune-findings.json", findings);
    writeRunFile(dir, "prune-coverage.json", coverage);
  };
  const outOf = (r) => r.stdout + r.stderr;

  // —— 记录级校验七个子分支（原独立用例「outcome 非法、note 为空、引用不存在、缺 card/probe」）——
  const dir = makeFixture();
  try {
    writeRunFile(dir, "prune-findings.json", LITE_FINDINGS);
    writeRunFile(dir, "prune-coverage.json", (() => {
      // 覆盖项避开基线的三条认领记录（card-01/1、card-03/1、card-05/1），问题数才只来自这里写错的六条
      const records = coverageFor(LITE_FINDINGS, {
        "card-02/1": { outcome: "pass", note: "跑过了" },
        "card-02/2": { note: "" },
        "card-02/3": { outcome: "case", refs: [], note: "声称有 case 覆盖" },
        "card-03/2": { outcome: "case", refs: ["T9"], note: "引用写错" },
        "card-03/3": { outcome: "finding", refs: ["P9"], note: "引用写错" },
        "card-03/4": { outcome: "finding", refs: "P1", note: "refs 写成字符串" },
      });
      records.push({ probe: "1", outcome: "clean", note: "漏写 card" });
      return records;
    })());
    const r = await runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = outOf(r);
    assert.match(out, /card-02\/1：outcome「pass」非法/);
    assert.match(out, /card-02\/2：note 为空/);
    assert.match(out, /card-02\/3：outcome=case 但 refs 为空或不是数组/);
    assert.match(out, /card-03\/2：引用了不存在的 case：T9/);
    assert.match(out, /card-03\/3：引用了 prune-findings\.json 里不存在的发现：P9/);
    assert.match(out, /card-03\/4：outcome=finding 但 refs 为空或不是数组/);
    assert.match(out, /缺 card\/probe/);
    assert.equal(runRecord(dir, "prune").checks.length, 7);

    // —— 缺失、多余、重复，逐类点名具体探针（原独立用例）——
    const records2 = coverageFor(LITE_FINDINGS).filter((r) => !["card-05/5c", "card-07/0"].includes(`${r.card}/${r.probe}`));
    records2.push(rec("card-99/1"), rec("card-05/9"), rec("card-01/1"));
    set(dir, LITE_FINDINGS, records2);
    const r2 = await runCli(dir, ["prune"]);
    assert.equal(r2.status, 1);
    const out2 = outOf(r2);
    assert.match(out2, /修剪覆盖缺失 2 条[^\n]*card-05\/5c、card-07\/0/);
    assert.match(out2, /修剪覆盖缺失 2 条[^\n]*没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean/);
    assert.match(out2, /修剪覆盖多余 2 条[^\n]*card-99\/1、card-05\/9/);
    assert.match(out2, /修剪覆盖重复 1 条[^\n]*card-01\/1×2/);
    assert.equal(runRecord(dir, "prune").checks.length, 3, "三类问题各并入一条 check");

    // —— 文件级三形态：不存在 / 解析失败 / 顶层不是数组，各报一条、不中断、照写 prune.json（原独立用例）——
    const skipped = "没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean";
    const fileCases = [
      { name: "不存在", red: /prune-coverage\.json 不存在——宿主汇总.*各清单攻击者/, hint: new RegExp(skipped) },
      { name: "解析失败", body: "[{", red: /prune-coverage\.json 解析失败（[^\n]*line 1 column \d+\)）——按该位置修正 JSON 语法后重跑 prune/ },
      { name: "顶层不是数组", body: {}, red: /prune-coverage\.json 顶层必须是数组——/ },
    ];
    writeRunFile(dir, "prune-findings.json", LITE_FINDINGS);
    fs.rmSync(runRecPath(dir, "prune-coverage.json"), { force: true });
    for (const c of fileCases) {
      if (c.body !== undefined) writeRunFile(dir, "prune-coverage.json", c.body);
      const r3 = await runCli(dir, ["prune"]);
      assert.equal(r3.status, 1, c.name);
      const out3 = outOf(r3);
      assert.match(out3, c.red, c.name);
      if (c.hint) assert.match(out3, c.hint, c.name);
      const run = runRecord(dir, "prune");
      assert.equal(run.pass, false, c.name);
      assert.equal(run.checks.length, 1, c.name);
      assert.match(run.checks[0].name, c.red, `${c.name}：文件级问题应进 checks`);
      assert.equal(run.checks[0].pass, false);
    }

    // —— 发现文件有问题且覆盖文件缺失，一次运行同时报出两类问题（原独立用例）——
    {
      const { mutation, ...noMutation } = FINDINGS[0];
      writeRunFile(dir, "prune-findings.json", [noMutation]);
      fs.rmSync(runRecPath(dir, "prune-coverage.json"), { force: true });
      const rBoth = await runCli(dir, ["prune"]);
      assert.equal(rBoth.status, 1);
      const outBoth = rBoth.stdout + rBoth.stderr;
      assert.match(outBoth, /P1: fixed 须附机器变异记录/);
      assert.match(outBoth, /prune-coverage\.json 不存在——宿主汇总.*各清单攻击者/);
      const run = runRecord(dir, "prune");
      assert.equal(run.pass, false);
      assert.deepEqual(run.checks.map((c) => c.pass), [false, false]);
      assert.match(run.checks[0].name, /机器变异记录/);
      assert.match(run.checks[1].name, /prune-coverage\.json 不存在/);
    }

    // —— 五种合法 outcome 齐全自洽（原独立用例「逐探针覆盖齐全」）——
    set(dir, LITE_FINDINGS, coverageFor(LITE_FINDINGS, {
      "card-06/1": { outcome: "case", refs: ["T1", "B1"], note: "由实机 case 覆盖" },
      "card-06/2": { outcome: "finding", refs: ["P1", "P2"], note: "两条发现都出自这个探针" },
      "card-05/5c": { outcome: "registered", note: "未测形态已登记取舍" },
      "card-09/1": { outcome: "not-applicable", note: "交付物不持久化用户内容" },
    }));
    const r4 = await runCli(dir, ["prune"]);
    assert.equal(r4.status, 0, outOf(r4));
    assert.deepEqual(runRecord(dir, "prune").checks, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // —— outcome=registered 须在「显式不做」表「项」列有自己的记号（原独立用例）——
  // 记号只在理由列不算；拿子项记号冒充（记号后紧跟字母）不算
  const marked = makeFixture({
    design: DESIGN.replace("| 读缓存 | 规模未到 | 否 | 存储超 5MB |", "| 读缓存 | 规模未到；card-05/5a | 否 | 存储超 5MB |"),
  });
  try {
    set(marked, LITE_FINDINGS, coverageFor(LITE_FINDINGS, {
      "card-05/5c": { outcome: "registered", note: "记号在项列" },
      "card-05/5a": { outcome: "registered", note: "记号只写在理由列" },
      "card-05/5": { outcome: "registered", note: "拿子项 5c 的记号冒充" },
    }));
    const r5 = await runCli(marked, ["prune"]);
    assert.equal(r5.status, 1);
    const out5 = outOf(r5);
    // 两个 registered 不是一个意思：提示里写明映射，免得宿主把 status=registered 的发现也记成 outcome=registered
    const hint = "或改 outcome；发现的 status=registered 时，它的探针 outcome 填 finding";
    assert.match(out5, new RegExp(`card-05\\/5a：outcome=registered，但 design\\.md「### 显式不做」表的「项」列没有记号「card-05\\/5a」——在该表补一行并在项列写上「card-05\\/5a」，${hint}`));
    assert.match(out5, /card-05\/5：outcome=registered，但 design\.md「### 显式不做」表的「项」列没有记号「card-05\/5」/);
    assert.doesNotMatch(out5, /card-05\/5c：/);
  } finally {
    fs.rmSync(marked, { recursive: true, force: true });
  }

  // —— 「显式不做」表的三种宽容形态照样认（原独立用例）：表在下级标题里、标题降到 4 级、记号斜杠两侧带空白 ——
  const tolerant = [
    { name: "表在下级标题下", design: DESIGN.replace("### 显式不做\n\n| 项 |", "### 显式不做\n\n#### 未过三个月判据的项\n\n| 项 |") },
    { name: "标题写成「#### 显式不做」", design: DESIGN.replace("### 显式不做", "#### 显式不做") },
    { name: "记号写成「card-05 / 5c」", design: DESIGN.replace("路径别名 card-05/5c（", "路径别名 card-05 / 5c（") },
  ];
  for (const c of tolerant) {
    const dirT = makeFixture({ design: c.design });
    try {
      set(dirT, LITE_FINDINGS, coverageFor(LITE_FINDINGS, { "card-05/5c": { outcome: "registered", note: "记号在显式不做表" } }));
      const r6 = await runCli(dirT, ["prune"]);
      assert.equal(r6.status, 0, `${c.name}：${outOf(r6)}`);
    } finally {
      fs.rmSync(dirT, { recursive: true, force: true });
    }
  }
});

test("prune 红：每条发现须由它 category 那份清单的探针记录认领（outcome=finding 或 case）", async () => {
  const dir = makeFixture();
  try {
    writeRunFile(dir, "prune-findings.json", LITE_FINDINGS);
    const unclaimed = (id, card) =>
      new RegExp(`发现 ${id}（category ${card}）没有被任何探针记录认领——在 ${card} 某条探针记录上填 outcome=finding（或 case）并把 refs 写上 ${id}；发现的 status=registered 时，它的探针 outcome 填 finding`);

    // 覆盖表全记 clean：三条发现都没人认领（status=registered 的 P3 也一样）
    writeRunFile(dir, "prune-coverage.json", fullCoverage());
    const all = await runCli(dir, ["prune"]);
    assert.equal(all.status, 1);
    for (const [id, card] of [["P1", "card-01"], ["P2", "card-03"], ["P3", "card-05"]]) {
      assert.match(all.stdout + all.stderr, unclaimed(id, card));
    }
    assert.equal(runRecord(dir, "prune").checks.length, 3);

    // 认领归错了清单：P1 属于 card-01，却只被 card-02 的记录引用
    writeRunFile(dir, "prune-coverage.json", coverageFor(LITE_FINDINGS, {
      "card-01/1": { outcome: "clean", note: "这条没报发现" },
      "card-02/1": { outcome: "finding", refs: ["P1"], note: "归错了清单" },
    }));
    const wrong = await runCli(dir, ["prune"]);
    assert.equal(wrong.status, 1);
    const out = wrong.stdout + wrong.stderr;
    assert.match(out, /发现 P1（category card-01）只被 card-02 的探针记录引用——认领记录的 card 须等于发现的 category，核对后改正其一/);
    assert.equal(runRecord(dir, "prune").checks.length, 1);

    // outcome=registered 的记录即使 refs 写了发现 id 也不算认领：status=registered 的发现，它的探针要填 finding
    writeRunFile(dir, "prune-coverage.json", coverageFor(LITE_FINDINGS, {
      "card-05/1": { outcome: "clean", refs: [], note: "这条没报发现" },
      "card-05/5c": { outcome: "registered", refs: ["P3"], note: "宿主顺手把 status=registered 的发现记成了 outcome=registered" },
    }));
    const viaRegistered = await runCli(dir, ["prune"]);
    assert.equal(viaRegistered.status, 1);
    assert.match(viaRegistered.stdout + viaRegistered.stderr, unclaimed("P3", "card-05"));
    assert.equal(runRecord(dir, "prune").checks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 由 outcome=case 的记录认领也算（发现编号同时是 acceptance 编号时才会出现这种写法）
  const finding = { id: "C7", category: "card-04", finding: "复现探针已升格为验收 case C7", status: "fixed", reproCmd: "node probe/off-mid.mjs", mutation: { file: "src/guard.mjs", pattern: "GUARD-CHECK" }, severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1 };
  const upgraded = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "| C7 | 升格后的回归 | echo c7-ok | exit:0 | trunk |",
      "",
    ].join("\n"),
  });
  try {
    writeRunFile(upgraded, "prune-findings.json", [finding]);
    writeRunFile(upgraded, "prune-coverage.json", coverageFor([finding], { "card-04/1": { outcome: "case", refs: ["C7"], note: "复现探针升格为 case C7" } }));
    const r = await runCli(upgraded, ["prune"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(upgraded, { recursive: true, force: true });
  }
});

test("prune 边界：gate 要求的探针全集固定为九份缺陷检查清单 51 条——清单增删探针时本条转红", async () => {
  assert.equal(PROBE_KEYS.length, 51, "全集数量");
  assert.equal(new Set(PROBE_KEYS).size, 51, "同一探针只应出现一次");
  // 经 CLI 取 gate 实际要求的集合：覆盖文件写空数组，prune 把全部缺失探针按清单顺序逐个点名
  const dir = makeFixture();
  try {
    writeRunFile(dir, "prune-findings.json", LITE_FINDINGS);
    writeRunFile(dir, "prune-coverage.json", []);
    const r = await runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    const listed = out.match(/修剪覆盖缺失 (\d+) 条（清单里的检查项没有回报记录）：([^—\n]+)——/);
    assert.ok(listed, out);
    const actual = listed[2].split("、");
    const extra = actual.filter((k) => !PROBE_KEYS.includes(k));
    const gone = PROBE_KEYS.filter((k) => !actual.includes(k));
    assert.deepEqual(actual, PROBE_KEYS,
      `gate 逐项要求的探针与 CARD_PROBES 不一致——gate 多要求：${extra.join("、") || "无"}；gate 不再要求：${gone.join("、") || "无"}。`
      + "核对 cards/ 各清单「## 探针形态」小节，同步清单内与 SKILL.md 里按探针编号写的交叉引用，再更新 CARD_PROBES");
    assert.equal(listed[1], "51", "gate 报的缺失条数");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 开关与状态转移表 ----------

// root 文档矩阵的红/绿断言已迁 tree-plant-fast.test.mjs（进程内直调导出的 rootStaticChecks，文案逐字同款）。
// 这里守接线：文档缺陷经真仓 + 真 CLI root 转红——退出码 1、失败行文案同款。
test("root 红接线抽样：文档缺陷经 CLI 转红并点名（矩阵断言已迁快速组）", async () => {
  // 变体：处置列引用不存在的 case 编号
  const dir = makeFixture({ design: DESIGN.replace(SWITCH_SECTION, switchSection("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 否 | T9 |")) });
  try {
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /开关与状态转移表行处置指向 case 或登记（第 1 行「enabled 开关」） — 处置列「T9」引用了不存在的 case：T9——/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("转义竖线（接线留守）：root/prune/finish 三份独立解析在真仓上按字面处理转义竖线（解析矩阵已迁快速组）", async () => {
  // 四类表各自被断言读到的方向：开关表与论据表的解析矩阵在快速组逐条守（进程内直调 rootStaticChecks），
  // 这里守真仓全链——root（parseAcceptance 核列数）、prune 覆盖对账、finish 引用核对三份独立解析。
  // finish 对 acceptance 的引用与编号核对不共用 parseMdTables：docWithoutCommandColumn 自带一份独立的转义处理，
  // 它坏了会让 finish 误报——本测试在带转义竖线的 acceptance 表上把 root、prune、finish 全跑一遍
  // 论据三分类表（论据列带转义竖线，分类/证据在其后）与显式不做表（理由列带转义竖线，重审触发在其后）
  // T1 的命令引用一个未入库路径：finish 的引用核对会把命令列遮掉再扫（echo 不碰盘，case 照跑）
  const dir = makeFixture({
    design: DESIGN
      .replace("| 读缓存 | 规模未到 |", "| 读缓存 | 规模未到 \\| 另有原因 |")
      // 「项」列带转义竖线、探针记号在它后面：prune 覆盖对账到「项」列找登记落点时，记号不能被切出这一列
      .replace("| 路径别名 card-05/5c（大小写不敏感卷） |", "| 路径别名 \\| 大小写不敏感卷 card-05/5c |"),
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 |", "| A1 | design.md \\| acceptance.md 存在 |"),
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载 \\| 保存 | echo docs/notes.md | exit:0 | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"),
  });
  try {
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 0, "场景列的转义竖线按字面处理，列数不错位：" + r.stdout + r.stderr);
    // finish 对 acceptance 的引用核对走另一份解析（docWithoutCommandColumn，自带转义处理）：
    // 它坏了会把场景列的 \| 切成真列、命令整体错出命令列——命令里的引用没被遮掉，误报「引用了未入库路径」
    // prune 覆盖对账读显式不做表「项」列找登记落点（outcome=registered 的记号）：自带一份解析，转义竖线按字面处理才找得到记号——
    // 解析坏了会把记号切出「项」列，误报「outcome=registered，但「项」列没有记号」
    writePruneInputs(dir, LITE_FINDINGS, { "card-05/5c": { outcome: "registered", note: "任务仓不在此类卷上运行，探针不执行" } });
    assert.equal((await runCli(dir, ["prune"])).status, 0, "prune 读显式不做表「项」列同样按字面处理转义竖线");
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, "finish 那份独立解析（docWithoutCommandColumn）同样按字面处理转义竖线：" + fin.stdout + fin.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 产物存放模型（6.0.0：全局运行目录 + 任务仓零污染） ----------

test("产物存放模型（同测试两仓逐轮）：四文档与完成证明落在运行目录 docs/、运行配置与记录落在运行目录，任务仓全程零污染；缺少四文档的红项点名运行目录路径；结束报告位置随文档写进运行目录", async () => {
  const dir = makeFixture({
    design: DESIGN,
    factCheck: FACT_CHECK,
  });
  try {
    // fixture 的文档与配置都已写进运行目录：任务仓里既没有 docs/ 也没有 .tree-plant.json / .run/
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "任务仓不建文档目录（零污染）");
    assert.equal(fs.existsSync(configPath(dir)), true, "运行配置在运行目录");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"]]) {
      assert.equal((await runCli(dir, args)).status, 0, args.join(" "));
    }
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0);
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    // 通过提示里的完成证明路径是运行目录的绝对路径（权威记录 finish.json；人读视图 status --render）
    assert.ok(fin.stdout.includes(`完成证明：${runRecPath(dir, "finish.json")}；人读视图 status --render`), `通过提示写运行目录路径：${fin.stdout}`);
    assert.match(await renderDelivery(dir), /终态：delivered/);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "全链跑完任务仓工作区干净（文档与产物不入仓）");
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "全程不产生任务仓 docs/");

    // acceptance.md 缺失时的报错点名运行目录路径
    fs.rmSync(docsOf(dir, "acceptance.md"));
    const noAcceptance = await runCli(dir, ["finish"]);
    assert.equal(noAcceptance.status, 1);
    assert.ok(noAcceptance.stderr.includes(`${docsOf(dir, "acceptance.md")} 不存在`), noAcceptance.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // —— core 仓轮：文档改写只触发「重跑 root」通道，范围与清洁度核对不牵连文档（文档在任务仓外）——
  const core = makeFixture({ coreOnly: true });
  try {
    const first = await runCli(core, ["finish"]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(first.stdout.includes(`完成证明：${runRecPath(core, "finish.json")}；人读视图 status --render`), `通过提示写运行目录路径：${first.stdout}`);
    const second = await runCli(core, ["finish"]);
    assert.equal(second.status, 0, `第二次 finish 应仍通过：${second.stdout}${second.stderr}`);
    assert.equal(sh("git", ["status", "--porcelain"], core).stdout, "");
    assert.equal(fs.existsSync(path.join(core, "docs")), false, "不产生任务仓 docs/");
  } finally {
    fs.rmSync(core, { recursive: true, force: true });
  }
});

// ---------- 实机 case 并发执行 ----------

/** 带「并发约束」列的 acceptance 表（core 的测试临时环境用：带「目标与边界」节，trunk 与 finish 核删减表）：rows 是 ccRow 拼出的 case 行 */
const CC_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 |", "|---|---|---|---|---|---|"];
/** 一行 case；cc 是「并发约束」单元格（空 = 与其他 case 同时运行） */
const ccRow = (id, cmd, expect = "exit:0", tag = "leaf", cc = "") => `| ${id} | 场景 | ${cmd} | ${expect} | ${tag} | ${cc} |`;
const ccTable = (...rows) => ["# 实机验收 case", "", SCOPE_SECTION, "", ...CC_HEADER, ...rows, ""].join("\n");
/** 读运行目录 run/ 下的 timing-<阶段>.json */
const timingOf = (dir, phase) => JSON.parse(fs.readFileSync(runRecPath(dir, `timing-${phase}.json`), "utf8"));
const readText = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
/** 归一：提交哈希换成占位符——测试临时环境每次新建，提交哈希每次都不同 */
const commits = (text) => text.replace(/\b[0-9a-f]{40}\b/g, "<commit>");
/** 记录去掉 generatedAt 与 hash 两行后的原文：键集合、键序、缩进都还在文本里 */
const recordText = (dir, phase) => commits(fs.readFileSync(runRecPath(dir, `${phase}.json`), "utf8").replace(/^ {2}"(?:generatedAt|hash)": "[^"]*",?\n/gm, ""));
/** 一条 case 往 .run/seq 追加「开始-编号」，sleep 之后追加「结束-编号」 */
const seqCmd = (id, sleep) => `mkdir -p .run && echo start-${id} >> .run/seq && sleep ${sleep} && echo end-${id} >> .run/seq`;
const seqLines = (dir) => fs.readFileSync(path.join(dir, ".run", "seq"), "utf8").trim().split("\n");
const at = (lines, mark) => {
  const i = lines.indexOf(mark);
  assert.ok(i >= 0, `序列里没有 ${mark}：${lines.join(" ")}`);
  return i;
};
/** 串行测试临时环境的 acceptance 表（core）：「目标与边界」节 + 主干 + 保存枝各一条（同步执行器路径的确定性锚） */
const SERIAL_ACCEPTANCE = [
  "# 实机验收 case", "",
  SCOPE_SECTION, "",
  "| 编号 | 场景 | 命令 | 预期 | 关联 |",
  "|---|---|---|---|---|",
  "| T1 | 装载并保存 | echo trunk-ok | exit:0 | trunk |",
  "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
  "",
].join("\n");

test("调度退化与恢复路径（共享测试临时环境逐轮）：串行 caseConcurrency 1 输出确定且重跑逐字节相同、固定 1 有约束的表按前置排序执行、前置未通过时后继记「未执行」、前置最终未通过后继与后继的后继都未执行且门禁不等待、独占复验不过判红只执行两次、缺省配置等价串行", async () => {
  const dir = makeFixture({ coreOnly: true, npmTest: true, config: { caseConcurrency: 1 }, acceptance: SERIAL_ACCEPTANCE });
  const swapConfig = (cfg) => {
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", ...cfg }, null, 2));
  };
  const swapTable = (table) => {
    fs.writeFileSync(docsOf(dir, "acceptance.md"), table);
  };
  try {
    // —— 串行执行（caseConcurrency 1）：输出确定，finish 记录与完成证明重跑逐字节相同 ——
    {
      const r1 = await runCli(dir, ["finish"]);
      assert.equal(r1.status, 0, r1.stdout + r1.stderr);
      assert.equal(r1.stdout, `— 测试套件：npm test（exit 0）\n— 执行 2 条实机 case…\n✓ finish 通过 — 终态 delivered（完成证明：${runRecPath(dir, "finish.json")}；人读视图 status --render）\n`);
      assert.equal(r1.stderr, "");
      const delivery1 = await renderDelivery(dir);
      const record1 = recordText(dir, "finish");
      // 重跑逐字节相同：内容只由终态数据决定（generatedAt 与 hash 归一后比对），视图按需渲染同样逐字节相同
      const r2 = await runCli(dir, ["finish"]);
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
      assert.equal(r2.stdout, r1.stdout);
      assert.equal(recordText(dir, "finish"), record1);
      assert.equal(await renderDelivery(dir), delivery1);
      // 固定 1 走同步执行器：记录不加 concurrency 键，证明不带并发度行，耗时文件照写（串行基线才量得出来）
      assert.equal(runRecord(dir, "finish").concurrency, undefined);
      assert.deepEqual([timingOf(dir, "finish").mode, timingOf(dir, "finish").cap, timingOf(dir, "finish").caseMs.length], ["fixed", 1, 2]);
      assert.doesNotMatch(delivery1, /case 并发度/);
    }
    // —— 固定 1（有约束的表）：按前置排序执行，前置排在其后继之前（core 仓没有任务根，换表后提交保持清洁）——
    swapConfig({ caseConcurrency: 1 });
    swapTable(ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C2", "echo two", "exit:0", "leaf", "C1"), ccRow("C1", "echo one")));
    {
      // 前置排在后继之后：执行顺序按前置先行（耗时文件可见），results 行序与两种模式统一为表行序
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(runRecord(dir, "finish").results.map((x) => x.id), ["T0", "C2", "C1"], "results 统一为表行序");
      assert.deepEqual(timingOf(dir, "finish").caseMs.map((c) => c.id), ["T0", "C1", "C2"], "执行顺序按前置先行");
      assert.equal(runRecord(dir, "finish").concurrency, undefined, "固定 1 不加 concurrency 键");
    }
    // —— 换表轮：前置未通过时后继记「未执行」——
    swapTable(ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", "exit 1"), ccRow("C2", "echo two", "exit:0", "leaf", "C1")));
    {
      const failing = await runCli(dir, ["finish"]);
      assert.equal(failing.status, 1);
      const [, c1, c2] = runRecord(dir, "finish").results;
      assert.equal(c1.pass, false);
      assert.equal(c2.pass, false);
      assert.equal(c1.exit, 1, "同步执行器把失败 case 的真实退出码写进 results");
      assert.equal(c2.exit, null, "退出码 null 与超时终止同形：原因必须跟着走");
      assert.deepEqual(c2.verdicts, [{ check: "未执行", ok: false, note: "前置 C1 未通过，本条未执行" }]);
      assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id.startsWith("C")).map((c) => c.id), ["C1"], "未执行的 case 没有耗时记录");
      // 没跑的 case 在控制台出声：没有约束的表走不到这一步（串行基线形态见上面「串行执行」的逐字节比对）
      assert.match(failing.stdout, /— 执行 3 条实机 case…\n  ✗ C2 未执行（前置 C1 未通过）\n✗ finish 未通过 — 终态 blocked-needs-user\n$/);
      // 未执行的原因写进失败项清单（notRunNote 恒为空的变异只有这里抓得到）
      const problems = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.problems.json"), "utf8")).problems;
      assert.match(problems.join("\n"), /case C2（leaf）终态重跑未通过——前置 C1 未通过，本条未执行/);
    }
    // —— 换表轮：三条链、后继排在它前置前面——执行顺序 T0、C1、C2、C3；results 按表行序，两条后继各点名自己的前置 ——
    swapTable(ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C3", "echo three", "exit:0", "leaf", "C2"), ccRow("C2", "echo two", "exit:0", "leaf", "C1"), ccRow("C1", "exit 1")));
    {
      assert.equal((await runCli(dir, ["finish"])).status, 1);
      const results = runRecord(dir, "finish").results;
      assert.deepEqual(results.map((x) => x.id), ["T0", "C3", "C2", "C1"], "results 统一为表行序");
      assert.deepEqual(results.slice(1).map((x) => x.verdicts[0].note), ["前置 C2 未通过，本条未执行", "前置 C1 未通过，本条未执行", ""]);
    }
    // —— 前置最终未通过：后继与后继的后继都记「未执行」，标记文件不存在，门禁不等待 ——
    // 两轮只换 C1 一行（独占 → 无约束）：表反序（后继排在它前置前面），跳过传播按编号判定、与表行顺序无关——
    // 正序表分不清「按前置传播」和「按行序传播」（前者坏了后者照样全跳），反序才能区分
    swapConfig({ caseConcurrency: 3 });
    swapTable(ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("C3", "mkdir -p .run && touch .run/c3-ran", "exit:0", "leaf", "C2"),
      ccRow("C2", "mkdir -p .run && touch .run/c2-ran", "exit:0", "leaf", "C1"),
      ccRow("C1", "exit 1", "exit:0", "leaf", "独占"),
    ));
    {
      const t0 = Date.now();
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 1);
      assert.ok(Date.now() - t0 < 1000, "前置最终未通过时不等待后继");
      const results = runRecord(dir, "finish").results;
      assert.deepEqual(results.map((x) => [x.id, x.pass]), [["T0", true], ["C3", false], ["C2", false], ["C1", false]], "results 统一为表行序");
      // 未执行的原因各自点名自己的前置（前置自己也是未执行）：C3 等的 C2、C2 等的 C1
      assert.deepEqual(results[1].verdicts, [{ check: "未执行", ok: false, note: "前置 C2 未通过，本条未执行" }]);
      assert.deepEqual(results[2].verdicts, [{ check: "未执行", ok: false, note: "前置 C1 未通过，本条未执行" }]);
      assert.match(r.stdout, /✗ C2 未执行（前置 C1 未通过）\n.*✗ C3 未执行（前置 C2 未通过）/);
      assert.equal(fs.existsSync(path.join(dir, ".run", "c2-ran")), false);
      assert.equal(fs.existsSync(path.join(dir, ".run", "c3-ran")), false);
      // C1 是单独执行的（标了独占）：单独执行还红与并发无关，不复验
      assert.deepEqual(runRecord(dir, "finish").concurrency.rechecks, []);
    }
    // —— 换字段轮：C1 没标独占——C1 与 T0 同跑转红，转入独占复验，复验不过后继才记未执行——
    // 复验轮里「后继排在前置前面」不被放行只有它守（上一轮的 C1 独占，走不到复验轮）
    swapTable(ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("C3", "mkdir -p .run && touch .run/c3-ran", "exit:0", "leaf", "C2"),
      ccRow("C2", "mkdir -p .run && touch .run/c2-ran", "exit:0", "leaf", "C1"),
      ccRow("C1", "exit 1"),
    ));
    {
      assert.equal((await runCli(dir, ["finish"])).status, 1);
      const [, c3, c2] = runRecord(dir, "finish").results;
      assert.deepEqual([c3.verdicts[0].note, c2.verdicts[0].note], ["前置 C2 未通过，本条未执行", "前置 C1 未通过，本条未执行"]);
      assert.equal(fs.existsSync(path.join(dir, ".run", "c2-ran")), false);
      assert.equal(fs.existsSync(path.join(dir, ".run", "c3-ran")), false);
    }
    // —— 独占复验不过：复验仍未通过则判红，该 case 只执行两次，后继记「未执行」——
    swapConfig({ caseConcurrency: 2 });
    swapTable(ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("F", "sleep 0.05; exit 1"),
      ccRow("G", "sleep 0.1; echo ok"),
      ccRow("D", "echo dep", "exit:0", "leaf", "F"),
    ));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 1);
      const record = runRecord(dir, "finish");
      assert.deepEqual(record.concurrency.rechecks, [{ id: "F", exclusive: false, mainExit: 1, mainFailed: ["exit:0"] }]);
      assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id === "F").map((c) => c.run), ["main", "recheck"]);
      assert.deepEqual(record.results.find((x) => x.id === "D").verdicts, [{ check: "未执行", ok: false, note: "前置 F 未通过，本条未执行" }]);
      assert.match(r.stdout, /✗ F \d+\.\ds（exit 1，待独占复验）\n.*\n— 并发轮结束：2 条已到终态，1 条转入独占复验…\n.*✗ F \d+\.\ds（独占复验未通过）\n.*✗ D 未执行（前置 F 未通过）\n/);
      assert.match(r.stdout, /✗ finish 未通过（1 条 case 独占复验未通过） — 终态 blocked-needs-user\n$/);
      assert.doesNotMatch(r.stderr, /单独运行通过/);
    }
    // —— 缺省（不配 caseConcurrency）解析后与显式 1 等价（取值表已证）：这里证明它真的走串行——
    // 两条序列 case 时间不重叠、无并发抬头、记录无 concurrency 键、证明无并发度行
    swapConfig({});
    fs.rmSync(path.join(dir, ".run", "seq"), { force: true });
    swapTable(ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", seqCmd("C1", 0.03)), ccRow("C2", seqCmd("C2", 0.03))));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /— 执行 3 条实机 case…/);
      assert.doesNotMatch(r.stdout, /并发度自适应|并发度固定/);
      const lines = seqLines(dir);
      assert.ok(at(lines, "end-C1") < at(lines, "start-C2"), `时间不重叠：${lines.join(" ")}`);
      assert.equal(runRecord(dir, "finish").concurrency, undefined, "缺省固定 1 不加 concurrency 键");
      assert.deepEqual([timingOf(dir, "finish").mode, timingOf(dir, "finish").cap], ["fixed", 1]);
      assert.doesNotMatch(await renderDelivery(dir), /case 并发度/, "并发度摘要只在并发度大于 1 时出现");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("真执行器调度契约（共享测试临时环境逐轮）：固定 3 路下并发确实发生且 results 保持表行序与字段、显式 auto 才自适应、独占窗口无重叠、前置排序后继可见、同名资源串行异名并行、独占复验通过点名提示", async () => {
  const dir = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 3 },
    acceptance: ccTable(ccRow("T0", "true", "exit:0", "trunk"), ...Array.from({ length: 6 }, (_, i) => ccRow(`C${i + 1}`, "sleep 0.04; echo ok"))),
  });
  const swapConfig = (caseConcurrency) => {
    const cfg = { subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs" };
    if (caseConcurrency !== undefined) cfg.caseConcurrency = caseConcurrency;
    fs.writeFileSync(configPath(dir), JSON.stringify(cfg, null, 2));
  };
  const swapTable = (table) => {
    fs.writeFileSync(docsOf(dir, "acceptance.md"), table);
  };
  try {
    // —— 并发确实发生：固定 3 路跑 6 条短 case，墙钟远低于串行；results 保持表行序、字段不变 ——
    {
      const t0 = Date.now();
      const r = await runCli(dir, ["finish"]);
      const wallMs = Date.now() - t0;
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /— 执行 7 条实机 case（并发度固定 3）…/);
      // 串行不少于 6 × 0.05 秒 ≈ 0.3 秒；阈值 300 给机器负载留了余量，且退化成串行时（≥0.3 秒）必然超
      assert.ok(wallMs < 300, `墙钟 ${wallMs} 毫秒`);
      const record = runRecord(dir, "finish");
      assert.deepEqual(record.concurrency, { mode: "fixed", cap: 3, peak: 3, downshifts: 0, fallback: null, timeouts: 0, rechecks: [] });
      assert.deepEqual(record.results.map((x) => x.id), ["T0", "C1", "C2", "C3", "C4", "C5", "C6"]);
      assert.deepEqual(Object.keys(record.results[0]), ["id", "cmd", "tag", "pass", "exit", "verdicts", "outputTail"]);
      assert.match(await renderDelivery(dir), /^- case 并发度：固定 3$/m);
      assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id !== "T0").map((c) => [c.run, c.alone]), Array.from({ length: 6 }, () => ["main", false]));
    }
    // —— 并发显式 auto：只有显式配置才走自适应——mode auto、cap 3、输出自适应抬头、证明带并发度摘要；跑完不留定时器 ——
    {
      swapConfig("auto");
      swapTable(ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", "echo ok"), ccRow("C2", "echo ok")));
      const t0 = Date.now();
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /— 执行 3 条实机 case（并发度自适应：上限 3，起步 1）…/);
      const record = runRecord(dir, "finish");
      assert.equal(record.concurrency.mode, "auto");
      assert.equal(record.concurrency.cap, 3);
      assert.match(await renderDelivery(dir), /^- case 并发度：自适应，上限 3$/m);
      // 采样定时器没清或输出流没销毁，门禁进程就退不出（原「门禁进程及时退出（门禁）」的上界断言）
      assert.ok(Date.now() - t0 < 5000, `自适应跑完 ${Date.now() - t0} 毫秒内应自行退出`);
    }
    swapConfig(3);
    // —— 独占：标了独占的 case 运行期间没有别的 case，也不挡它后面的普通 case；排在表头时别的 case 等它跑完 ——
    // 一张表同时放表头独占 X1 与中间独占 X2（调度规则由快速组的假执行器断言，这里守真实进程时序）
    fs.rmSync(path.join(dir, ".run", "seq"), { force: true });
    swapTable(ccTable(
      ccRow("X1", seqCmd("X1", 0.02), "exit:0", "leaf", "独占"),
      ccRow("C1", seqCmd("C1", 0.02)), ccRow("C2", seqCmd("C2", 0.02)),
      ccRow("X2", seqCmd("X2", 0.02), "exit:0", "leaf", "独占"),
      ccRow("C5", seqCmd("C5", 0.02)), ccRow("C6", seqCmd("C6", 0.02)),
      ccRow("T0", "true", "exit:0", "trunk"),
    ));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const lines = seqLines(dir);
      const alone = timingOf(dir, "finish").caseMs.filter((c) => c.alone && c.id !== "T0").map((c) => c.id);
      // 独占 case 在表头：在跑数为 0 时它先启动；只在启动那一刻要求在跑数为 0 的话，它会被紧跟着启动的 case 撞上
      assert.deepEqual(lines.slice(0, 2), ["start-X1", "end-X1"], "表头独占先独跑一轮");
      // 中间独占 X2：等待期间普通 case C5、C6 插空先跑（不挡后面的普通 case）；
      // 轮到它时开始与结束之间没有别的编号（运行期间没有别的 case）
      assert.ok(at(lines, "start-C5") < at(lines, "start-X2"), `普通 case 早于排在前面的独占启动：${lines.join(" ")}`);
      assert.ok(at(lines, "start-C6") < at(lines, "start-X2"));
      assert.equal(at(lines, "end-X2"), at(lines, "start-X2") + 1, "独占 case 的开始与结束之间没有别的编号");
      assert.deepEqual(alone, ["X1", "X2"], "耗时文件里只有独占 case 记 alone=true");
    }
    // —— 前置顺序：后继 case 等前置通过后才启动——固定 3 路下，前置 sleep 0.1 之后写的状态后继读得到 ——
    swapTable(ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("C1", "mkdir -p .run && sleep 0.02 && echo base >> .run/dep.txt"),
      ccRow("C2", `mkdir -p .run && echo more >> .run/dep.txt && test "$(cat .run/dep.txt)" = "$(printf 'base\\nmore')"`, "exit:0", "leaf", "C1"),
    ));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      // C2 与 C1 不重叠（前置通过后才启动）；T0 与 C1 同波启动（alone 断言只看 C2）
      assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id === "C2").map((c) => [c.id, c.alone]), [["C2", true]]);
      assert.deepEqual(timingOf(dir, "finish").caseMs.map((c) => c.id).filter((id) => id === "C2").length, 1);
      assert.equal(readText(dir, ".run/dep.txt"), "base\nmore\n", "前置写的状态后继读得到");
    }
    // —— 资源键排程（S5）：acceptance 的「资源」列被解析并交给调度器（串行/并行的不变量在快速组的假执行器上断言）——
    fs.rmSync(path.join(dir, ".run", "seq"), { force: true });
    swapTable([
      "# 实机验收 case", "",
      SCOPE_SECTION, "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 资源 |",
      "|---|---|---|---|---|---|",
      "| T0 | 主干 | true | exit:0 | trunk | |",
      "| C1 | 占数据库 | mkdir -p .run && echo start-C1 >> .run/seq && sleep 0.06 && echo end-C1 >> .run/seq | exit:0 | leaf | db |",
      "| C2 | 也占数据库 | mkdir -p .run && echo start-C2 >> .run/seq && sleep 0.06 && echo end-C2 >> .run/seq | exit:0 | leaf | db |",
      "| C3 | 占端口 | mkdir -p .run && echo start-C3 >> .run/seq && sleep 0.06 && echo end-C3 >> .run/seq | exit:0 | leaf | port |",
      "",
    ].join("\n"));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const lines = fs.readFileSync(path.join(dir, ".run", "seq"), "utf8").trim().split("\n");
      const atSeq = (mark) => lines.indexOf(mark);
      // C1 与 C2 共享 db：一个的结束早于另一个的开始
      assert.ok(atSeq("end-C1") < atSeq("start-C2") || atSeq("end-C2") < atSeq("start-C1"), `db 键串行：${lines.join(" ")}`);
      // C3 与它们不共享：与 C1 或 C2 至少一方重叠（并发 3，三者本可齐跑；C1/C2 串行时 C3 必与其中之一同跑）
      assert.ok(
        (atSeq("start-C3") > atSeq("start-C1") && atSeq("start-C3") < atSeq("end-C1")) || atSeq("start-C3") < atSeq("end-C2"),
        `不共享资源键的 case 应并行：${lines.join(" ")}`,
      );
    }
    // —— 独占复验通过：并发下红的 case 单独再跑通过即判通过，记录与耗时文件点名，提示写 独占 或补前置 ——
    swapTable(ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("L", "sleep 0.12; mkdir -p .run && touch .run/mark"),
      ccRow("S", "sleep 0.06; test -f .run/mark && echo mark-ok", "contains:mark-ok"),
    ));
    {
      const r = await runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const record = runRecord(dir, "finish");
      assert.equal(record.results.find((x) => x.id === "S").pass, true);
      assert.deepEqual(record.concurrency.rechecks, [{ id: "S", exclusive: true, mainExit: 1, mainFailed: ["contains:mark-ok"] }]);
      assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id === "S").map((c) => c.run), ["main", "recheck"]);
      assert.match(r.stdout, /✗ S \d+\.\ds（exit 1，待独占复验）\n.*\n— 并发轮结束：2 条已到终态，1 条转入独占复验…\n.*✓ S \d+\.\ds（独占复验）\n/);
      assert.match(r.stdout, /✓ finish 通过（1 条 case 经独占复验通过，待标独占） — 终态 delivered/);
      assert.match(r.stderr, /  ！case S 并发下未通过、单独运行通过：在 acceptance\.md 的「并发约束」列给它写 独占，或补前置\n$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 并发约束（约束校验与配置入口校验并入「入口校验」共享仓逐轮测试） ----------

test("模板与门禁一致（共享测试临时环境逐轮）：整份 acceptance 模板当文档能被 root 解析通过，改坏示例行的前置即被约束校验拦下（表头列断言已迁快速组）", async () => {
  const tpl = readText(SKILL_ROOT, "templates/acceptance.md");
  // 整份模板当 acceptance.md 跑 root：表头被命中，示例行里的前置与独占记号合法
  const dir = makeFixture({ acceptance: tpl });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0, "模板的 case 表应能被 gate 解析");
    // 那一列确实是 gate 读的约束列，不是被忽略的多余列：把示例行的前置改成不存在的编号，root 拒绝
    // （root 不核清洁度，换表不提交即可重跑同一仓）
    const broken = tpl.replace("| 枝名 | B1 | | | |", "| 枝名 | B99 | | | |");
    assert.notEqual(broken, tpl, "模板里应有「前置 B1」的示例行");
    fs.writeFileSync(docsOf(dir, "acceptance.md"), broken);
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /✗ case B2 的并发约束引用了不存在的编号：B99/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// （前置顺序、前置最终未通过、独占、独占复验通过、独占复验不过五条并入
//   「真执行器调度契约」与「调度退化与恢复路径」两条共享仓逐轮测试）

// ---------- 异步执行器 ----------

test("异步执行器：子进程正常退出而后代持有输出管道时按退出码结算（不算超时），后代到点被清", { timeout: 15_000 }, async () => {
  // 后代 0.5 秒自然结束：足够区分「等管道关闭按退出码结算」与「拖满宽限期」（宽限期后）；
  // spawnSync 参照已删（那是在量 Node 自身行为），两条短路径改用绝对下界断言。
  // 三条路径互不依赖，同场并发跑（各自的下界断言仍然成立；被测行为是单路执行器，三路并发不改变单路语义）
  const timed = (fn) => { const t0 = Date.now(); return fn().then((r) => ({ r, ms: Date.now() - t0 })); };
  const stuckMs = markerMs(43.9);
  const [early, late, killed] = await Promise.all([
    timed(() => runCommand("sleep 0.2 & echo done", { timeoutMs: 50, cwd: os.tmpdir() })),
    timed(() => runCommand("sleep 0.1 & echo done", { timeoutMs: 5000, cwd: os.tmpdir() })),
    timed(() => runCommand(`sleep ${stuckMs} & echo done`, { timeoutMs: 50, cwd: os.tmpdir(), graceMs: 50 })),
  ]);
  // 截止时刻直接子进程已退出、只剩后代握管道：截止 200ms 先到——结论按退出码算（不算超时），后代自然结束后返回
  assert.deepEqual([early.r.status, early.r.timedOut, early.r.stdout], [0, false, "done\n"]);
  assert.ok(early.ms >= 190 && early.ms < 1000, `后代 sleep 自然结束后返回：${early.ms} 毫秒`);
  // 截止 5 秒未到：等管道关闭（后代结束）才返回，而不是子进程 exit 就返回——exit 即返回会截断后代输出
  assert.deepEqual([late.r.status, late.r.stdout], [0, "done\n"]);
  assert.ok(late.ms >= 90 && late.ms < 1000, `截止未到：等后代结束才返回 ${late.ms} 毫秒`);
  // 后代不退：宽限期后升级 SIGKILL 清掉（标记时长每次运行唯一，进程表核对只认自己的进程）
  assert.deepEqual([killed.r.status, killed.r.timedOut, killed.r.stdout], [0, false, "done\n"]);
  assert.ok(killed.ms >= 95 && killed.ms < 1500, `后代不退，宽限期后升级 SIGKILL：${killed.ms} 毫秒返回`);
  const alive = spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === `sleep ${stuckMs}`);
  assert.equal(alive, false, "握管道的后代应被清掉");
});

test("异步执行器：直接子进程不理会 SIGTERM——截止后 5 秒内升级 SIGKILL 返回，子进程确实已被杀死", { timeout: 15_000 }, async () => {
  // 子进程命令行带每次运行唯一的标记：进程表核对只认自己的进程
  const marker = markerMs(43.9);
  // 升级 SIGKILL 缺失时 runCommand 照样在 3 秒多之后放弃返回，只看耗时抓不到——要核对子进程已死。
  // 这种回归下子进程永久残留并握着输出管道，测试进程跟着退不出：finally 按 PID 清掉，让它表现为断言失败而不是挂死
  const strays = () => spawnSync("ps", ["-axo", "pid,command"], { encoding: "utf8" }).stdout.split("\n")
    .map((l) => /^\s*(\d+)\s+(.*\S)\s*$/.exec(l))
    .filter((m) => m && m[2].includes("process.on('SIGTERM'") && m[2].endsWith(` ${marker}`))
    .map((m) => Number(m[1]));
  try {
    const t0 = Date.now();
    const res = await runCommand(`node -e "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)" ${marker}`, { timeoutMs: 150, cwd: os.tmpdir(), graceMs: 50 });
    const elapsed = Date.now() - t0;
    assert.deepEqual([res.status, res.timedOut], [null, true]);
    assert.ok(elapsed >= 195, `SIGTERM 后等 ${elapsed - 150} 毫秒才升级 SIGKILL（宽限期 50 毫秒）`);
    assert.ok(elapsed < 1500, `升级 SIGKILL 后 ${elapsed - 200} 毫秒返回`);
    assert.equal(strays().length, 0, "不理会 SIGTERM 的子进程应已被 SIGKILL 杀死，不在进程表");
  } finally {
    for (const pid of strays()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
    }
  }
});

test("中断信号：门禁进程收到 SIGTERM 时给在跑的直接子进程发同一个信号，自己按被信号终止退出，不写记录", { timeout: 15_000 }, async () => {
  // 每次运行唯一的标记时长：核对进程表只认自己的 sleep，两个会话同跑不会互认
  const marker = `sleep ${markerMs(47)}`;
  // 显式 auto：异步执行器在跑时收信号，信号处理器清进程组（串行同步执行器阻塞在 spawnSync，信号语义不适用）
  const dir = makeFixture({ realGit: true, coreOnly: true, config: { caseConcurrency: "auto" }, acceptance: ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", `mkdir -p .run && touch .run/started && exec ${marker}`)) });
  const child = spawn(process.execPath, [CLI, "--run", RUN, "finish"], { cwd: dir, env: { ...process.env, TP_GRACE_MS: "50" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  try {
    const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
    const started = path.join(dir, ".run", "started");
    for (const deadline = Date.now() + 10_000; !fs.existsSync(started);) {
      assert.ok(Date.now() < deadline, "case 没有启动");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.kill("SIGTERM");
    const { code, signal } = await exited;
    assert.deepEqual([code, signal], [null, "SIGTERM"], "退出方式与被信号终止相同");
    const alive = () => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === marker);
    for (const deadline = Date.now() + 3000; alive() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(alive(), false, "在跑的 case 子进程应随门禁进程一起结束");
    assert.equal(fs.existsSync(runRecPath(dir, "finish.json")), false);
    assert.equal(fs.existsSync(runRecPath(dir, "timing-finish.json")), false);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 深评降级登记 ----------

/** 配了深评映射的测试临时环境配置 */
const DEEP_REVIEW = { subagentRoles: { deepReview: "review-tier" } };
/** 一条结构齐全的降级登记；fields 覆盖个别字段 */
const degradedEntry = (fields) => ({ point: "D3 攻击（清单 1–3）", status: "试过失败，宿主自任", reason: "档位不存在", time: "2026-11-25T14:03:00+08:00", ...fields });
const FORMAT_HINT = '    修复：按新格式重写：{"dispatchPoints": [{"point": "派发点标识", "status": "这一点的派发结果", "reason": "降级的原因", "time": "登记时间"}]}——每个派发点一条，试过失败的与没试就由宿主自任的都要登记\n';

test("深评降级登记（共享测试临时环境逐轮）：deepReview 未配置 = 红（3.0.0 起深评强制派发）；配了映射时核对运行目录 run/deep-review-degraded.json 的结构；文件存在且结构齐全不核对", async () => {
  // 共享一个仓：红轮先行（收尾提示的逐字断言要求还没走过 finish），绿轮收尾
  const dir = makeFixture({ coreOnly: true, config: { subagentRoles: {} } });
  const degradedFile = runRecPath(dir, "deep-review-degraded.json");
  try {
    // 没配 deepReview：finish 直接红（「未配置 = 宿主自任」已废除），登记文件写成什么样都不改变结论
    writeRunFile(dir, "deep-review-degraded.json", "一段叙述");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /subagentRoles\.deepReview 未配置——深评环节（设计\/核实\/攻击\/复审）强制派子代理/);
    // 换字段重跑：补上 deepReview 映射（运行配置在任务仓外，清洁度不过问）
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: DEEP_REVIEW.subagentRoles, testCommand: "node test/all.test.mjs" }, null, 2));
    // 逐条核对，一轮报全：缺字段、字段类型不对、条目不是对象
    writeRunFile(dir, "deep-review-degraded.json", {
      dispatchPoints: [degradedEntry({}), { point: "D4", status: "试过失败" }, degradedEntry({ point: "D5", time: 1732500000000 }), "一段叙述"],
    });
    const bad = await runCli(dir, ["finish"]);
    assert.equal(bad.status, 1);
    const degradedHint = "每条登记写 point / status / reason / time 四个字段，都写成非空字符串";
    assert.equal(
      bad.stderr,
      `  ✗ ${degradedFile} 第 2 条登记（D4）缺字段：reason、time\n`
      + `    修复：${degradedHint}\n`
      + `  ✗ ${degradedFile} 第 3 条登记（D5）time 不是字符串\n`
      + `    修复：${degradedHint}\n`
      + `  ✗ ${degradedFile} 第 4 条登记不是对象\n`
      + FORMAT_HINT
      // 6.3.0 Cheap-First：登记结构核对属 L1 静态层，红即短路——类型检查/测试套件/实机 case 均不执行；
      // 收尾提示顺序与全量失败路径一致（先完整失败清单，再终态只落权威记录的收尾行）
      + `  （L1-static 层红，已短路：未执行类型检查、测试套件与实机 case）\n`
      // 2.12.0 门禁失败输出完整化：结论行之后全部失败项再完整打印一遍并落运行目录的 finish.problems.json
      // （第 4 条「登记不是对象」的修复提示是格式重写指引，与其余两条的通用提示不同）
      + `— finish 全部失败项（3 条，另存 ${runRecPath(dir, "finish.problems.json")}）：\n`
      // 6.3.0：失败清单条目统一走 check 行形态「名 — 详情」（与其余门禁的 problems 条目同形），不再用「——」拼接
      + `  ✗ ${degradedFile} 第 2 条登记（D4）缺字段：reason、time — ${degradedHint}\n`
      + `  ✗ ${degradedFile} 第 3 条登记（D5）time 不是字符串 — ${degradedHint}\n`
      + `  ✗ ${degradedFile} 第 4 条登记不是对象 — ${FORMAT_HINT.replace(/^ {4}修复：/, "").replace(/\n$/, "")}\n`
      + `  终态只落 ${runRecPath(dir, "finish.json")}（权威完成记录，terminal=blocked-needs-user）——逐项结果见该文件 checks；人读视图：tree-plant.mjs status --render\n`,
    );
    assert.equal(fs.existsSync(runRecPath(dir, "finish.problems.json")), true, "失败清单落盘");
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assertNoDeliveryDoc(dir);
    // 旧叙述式格式与解析失败：按新格式重写（每轮只换降级登记 JSON 的内容，红轮不产生完成证明）
    for (const [body, red] of [
      [{ affectedDispatchPoints: ["D1", "D2"], reason: "档位不存在" }, new RegExp(`  ✗ ${degradedFile.replace(/\//g, "\\/")} 结构不合：顶层须是对象，含 dispatchPoints 数组（收到对象，顶层键为 affectedDispatchPoints、reason）\\n`)],
      [{ attempts: [{ point: "D3", note: "额度不可用" }] }, /结构不合：顶层须是对象，含 dispatchPoints 数组（收到对象，顶层键为 attempts）\n/],
      [[{ point: "D3" }], /结构不合：顶层须是对象，含 dispatchPoints 数组（收到数组）\n/],
      ["[{", new RegExp(`  ✗ ${degradedFile.replace(/\//g, "\\/")} 解析失败（[^\\n]*）\\n    修复：按该位置修正 JSON 语法后重跑\\n`)],
    ]) {
      writeRunFile(dir, "deep-review-degraded.json", body);
      const rr = await runCli(dir, ["finish"]);
      assert.equal(rr.status, 1, JSON.stringify(body));
      assert.match(rr.stderr, red);
      if (body !== "[{") assert.ok(rr.stderr.includes(FORMAT_HINT), rr.stderr);
    }
    // 配了映射、文件不存在：全部派发成功的场没有降级可登记（绿轮收尾，此后 finish 通过）
    fs.rmSync(runRecPath(dir, "deep-review-degraded.json"));
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    // 结构齐全：每个派发点一条，四个字段都是非空字符串；计划外派发的额外字段不拦
    writeRunFile(dir, "deep-review-degraded.json", {
      dispatchPoints: [degradedEntry({}), degradedEntry({ point: "补核 xxx", status: "没试就自任", unplanned: true })],
    });
    const ok = await runCli(dir, ["finish"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("深评降级登记：full finish 同样核对，结构与 case 红项一起决定终态", async () => {
  const dir = makeFixture({ config: DEEP_REVIEW });
  try {
    await runRootAndPrune(dir);
    writeRunFile(dir, "deep-review-degraded.json", { dispatchPoints: [{ point: "D3 攻击", status: "试过失败", reason: "额度不可用" }] });
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 1);
    assert.match(fin.stderr, new RegExp(`  ✗ ${runRecPath(dir, "deep-review-degraded.json").replace(/\//g, "\\/")} 第 1 条登记（D3 攻击）缺字段：time\\n    修复：每条登记写 point \\/ status \\/ reason \\/ time 四个字段，都写成非空字符串\\n`));
    assert.doesNotMatch(fin.stderr, /终态 case 重跑存在红项|工作区不干净/, "登记结构不合不掩盖别的红项，也不虚报");
    const run = runRecord(dir, "finish");
    // 6.3.0：登记结构核对属 L1 静态层，红即短路——case 不执行、标 notRun，不虚报红也不虚报绿；
    // terminal 是唯一判定位（记录不再有 pass 字段）
    assert.deepEqual([run.terminal, run.results.length > 0 && run.results.every((x) => x.notRun)], ["blocked-needs-user", true]);
    assert.equal(run.stoppedAtLayer, "L1-static");
    assertNoDeliveryDoc(dir, "完成证明不落盘（人读视图只在通过时才渲染完整证明）");
    // 改成结构齐全的登记后终态恢复 delivered
    writeRunFile(dir, "deep-review-degraded.json", { dispatchPoints: [degradedEntry({ point: "D3 攻击" })] });
    const again = await runCli(dir, ["finish"]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 交付文档编号对照 ----------

test("finish full 文档红项（共享测试临时环境逐轮）：交付文档带流程内部编号且无对照表（design 缺「编号对照」小节、手写证明带编号两处都拦）、附小节即过、正文词不算编号、fact-check 引用被忽略路径拦下并按提示修复恢复绿", async () => {
  const dir = makeFixture({ design: DESIGN.replace(ID_MAPPING_SECTION, "") });
  try {
    await runRootAndPrune(dir);
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /design\.md 出现流程内部编号（card-05\/5c 等 1 处）且无对照表/);
    assert.match(r.stdout + r.stderr, /附「### 编号对照」小节.*或删除这些编号/);
    assert.equal(runRecord(dir, "finish").idProblems.length, 1);
    assertNoDeliveryDoc(dir);

    // —— 遗留 md 不再是核对对象（决策一：md 不落盘也不被读）：带流程内部编号的手写 delivery.md 不拦、
    // 不进 finish 记录——若有人恢复读 md，这里转红。补回对照小节并重跑 root 更新基线（纯文档变化不触发 prune）
    fs.writeFileSync(docsOf(dir, "design.md"), DESIGN);
    fs.writeFileSync(docsOf(dir, "delivery.md"), "# 交付完成证明\n\n- 参考 D4-08 的修复记录\n");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.equal(runRecord(dir, "finish").idProblems ?? undefined, undefined, "delivery.md 不参与编号对照核对（已退役）");

    // —— 编号对照正则边界：正文词（P2P、IPv4、SHA256、词中数字）不算流程内部编号（原独立用例；
    // 载体换 api.md——delivery.md 已退役不参与核对；编号对照检查只在 full 流程执行）——
    fs.writeFileSync(docsOf(dir, "api.md"), "# API\n\n协议兼容 P2P 与 IPv4；校验用 SHA256；型号 X-F12 不在词中命中\n");
    assert.equal((await runCli(dir, ["root"])).status, 0, "api.md 变化后重跑 root 更新基线");
    const r3 = await runCli(dir, ["finish"]);
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    // 手造的遗留 md 是本段的 fixture（模拟存量运行目录）：清掉，后续「不落盘」断言才能区分门禁产出与手造残留
    fs.rmSync(docsOf(dir, "delivery.md"), { force: true });

    // —— fact-check 引用 .run/ 等被忽略路径——中立副本无法核实；按提示修复后恢复绿（原独立用例）——
    fs.writeFileSync(docsOf(dir, "fact-check.md"), FACT_CHECK.replace(
      "| A1 | design.md 存在 | 事实 | design.md:1 | |",
      "| A1 | 探针输出 | 事实 | .run/probe-out.txt | |"
    ));
    // root 只核证据在盘上存在；引用是否入库归终裁核
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "probe-out.txt"), "probe evidence\n");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const r4 = await runCli(dir, ["finish"]);
    assert.equal(r4.status, 1);
    const out4 = r4.stdout + r4.stderr;
    assert.match(out4, /fact-check\.md 引用了未入库路径「\.run\/probe-out\.txt」/);
    assert.match(out4, /把该证据复制进任务仓已提交路径/);
    assertNoDeliveryDoc(dir, "未通过不得创建完成证明");
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assert.equal(runRecord(dir, "finish").docRefProblems.length, 1, "红项写进 finish 记录");
    // 修复提示可操作：证据复制进已提交路径并改引用（.json 在引用提取的白名单里）→
    // 重跑 root 更新基线（纯文档变化不触发 prune）→ finish 绿
    // 修复提示可操作的证据落点 = 任务仓内的已提交路径（6.0.0 起文档在运行目录，证据副本落任务仓；
    // src/ 在任务根内，证据放这里不产生越界）
    fs.mkdirSync(path.join(dir, "src", "evidence"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "evidence", "probe-out.json"), '{"ok": true}\n');
    const accFix = fs.readFileSync(docsOf(dir, "fact-check.md"), "utf8")
      .replace("| A1 | 探针输出 | 事实 | .run/probe-out.txt | |", "| A1 | 探针输出 | 事实 | src/evidence/probe-out.json | |");
    fs.writeFileSync(docsOf(dir, "fact-check.md"), accFix);
    commitAll(dir, "evidence into repo");
    assert.equal((await runCli(dir, ["root"])).status, 0, "文档改动后重跑 root 更新基线");
    // 证据落进了任务根内的交付面（src/）：交付内容在 prune 后变化，按恢复顺序先重跑 prune 再 finish
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0, "证据进入交付面后重跑 prune 更新摘要");
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    // 入库路径不误报，发现摘要随视图渲染
    assert.match(await renderDelivery(dir), /## 修剪发现摘要/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- case 形态分层 ----------

test("case 形态分层（共享测试临时环境逐轮）：轻量登记合法、trunk 轻量与非法「形态」取值被拒；core 有真机 trunk 行即过、trunk 全轻量仍红；full 任一 trunk 行轻量即红", async () => {
  const header = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 |", "|---|---|---|---|---|---|---|"];
  // —— core 仓逐轮：轻量登记合法 → core 有真机 trunk 行即过 → trunk 全轻量仍红（换表提交保持清洁）——
  const dir = makeFixture({
    coreOnly: true,
    acceptance: ["# 实机验收 case", "", SCOPE_SECTION, "", ...header,
      "| T1 | 装载并保存（真机） | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | 真机 |",
      "| B1 | 保存枝（轻量回归：静态扫描） | node -e \"process.exit(0)\" | exit:0 | save | | 轻量 |",
      "| B2 | 治理枝（形态缺省 = 真机） | echo gov-ok | exit:0 | gov | | |",
      ""].join("\n"),
  });
  try {
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    // 换表轮：core 有真机 trunk 行即过
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ["# 实机验收 case", "", SCOPE_SECTION, "", ...FORM_HEADER,
      "| T1 | 真机主干 | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | 真机 |",
      '| T2 | 轻量主干回归 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      ""].join("\n"));
    assert.equal((await runCli(dir, ["finish"])).status, 0, "core 有真机 trunk 行即过");
    // 换表轮：trunk 全轻量仍红
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ["# 实机验收 case", "", SCOPE_SECTION, "", ...FORM_HEADER,
      '| T1 | 轻量主干一 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      '| T2 | 轻量主干二 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      ""].join("\n"));
    const allLight = await runCli(dir, ["finish"]);
    assert.equal(allLight.status, 1);
    assert.match(allLight.stdout + allLight.stderr, /trunk case 全部登记为轻量[\s\S]*trunk 行是真机/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // —— full 仓逐轮：trunk 轻量被拒 → 「形态」列非法被拒 → full 任一 trunk 行轻量即红
  // （root 静态检查就按 strict 口径拦下，与 trunk gate 同一口径；root 不核清洁度，换表不提交即可重跑同一仓）——
  const full = makeFixture({
    acceptance: ["# 实机验收 case", "", ...header,
      "| T1 | 主干登记轻量 | node -e \"process.exit(0)\" | exit:0 | trunk | | 轻量 |",
      "| B1 | 保存枝 | echo save-ok | exit:0 | save | | |",
      ""].join("\n"),
  });
  try {
    const r = await runCli(full, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /trunk case T1 登记为轻量[\s\S]*真机不可退让/);
    // 换表轮：非法取值被拒
    fs.writeFileSync(docsOf(full, "acceptance.md"), ["# 实机验收 case", "", ...header,
      "| T1 | 形态值拼错 | echo trunk-ok | exit:0 | trunk | | 模拟 |",
      "| B1 | 保存枝 | echo save-ok | exit:0 | save | | |",
      ""].join("\n"));
    const badForm = await runCli(full, ["root"]);
    assert.equal(badForm.status, 1);
    assert.match(badForm.stdout + badForm.stderr, /的「形态」列非法[\s\S]*真机（直跑真实宿主）或 轻量/);
    // 换表轮：full 任一 trunk 行登记轻量即红
    fs.writeFileSync(docsOf(full, "acceptance.md"), ["# 实机验收 case", "", ...FORM_HEADER,
      "| T1 | 真机主干 | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | 真机 |",
      '| T2 | 轻量主干回归 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      "| B1 | 保存枝 | echo save-ok | exit:0 | save | | |",
      "| B2 | 治理枝 | echo gov-ok | exit:0 | gov | | |",
      ""].join("\n"));
    const fullLight = await runCli(full, ["root"]);
    assert.equal(fullLight.status, 1);
    assert.match(fullLight.stdout + fullLight.stderr, /trunk case T2 登记为轻量[\s\S]*full 的 finish 要求 trunk 行全部真机/);
  } finally {
    fs.rmSync(full, { recursive: true, force: true });
  }
});

// ---------- 2.12.0：门禁缺陷批修与变异去字面化 ----------

test("黑名单去子串：命令含 mock / fake-host 字样不再被拒，runner 名精确匹配仍拦（pytest 用例见上）", async () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      '| T1 | 探针输出含 mock 字样 | node -e "console.log(\'probe-mock output\')" | exit:0;contains:probe-mock | trunk |',
      "| T2 | 命令含 fake-host 字样 | echo fake-host-probe | exit:0;contains:fake-host-probe | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"),
  });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0, "子串字样不再触发黑名单");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const core = makeFixture({
    coreOnly: true,
    acceptance: [
      "# 实机验收 case", "",
      SCOPE_SECTION, "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      '| T1 | 探针输出含 mock 字样 | node -e "console.log(\'probe-mock output\')" | exit:0;contains:probe-mock | trunk |',
      "| T2 | 命令含 fake-host 字样 | echo fake-host-probe | exit:0;contains:fake-host-probe | trunk |",
      "",
    ].join("\n"),
  });
  try {
    const r = await runCli(core, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(core, { recursive: true, force: true });
  }
});

test("acceptance 列数校验：数据行列数与表头不一致即红并点名首个错位行", async () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 对齐行 | echo trunk-ok | exit:0 | trunk |",
      "| T2 | 独占被挤出的行 | echo ok | exit:0 | trunk | 独占 |",
      "",
    ].join("\n"),
  });
  try {
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /acceptance 表第 2 行「T2」列数（6）与表头（5）不一致/);
    assert.match(out, /单元格内容里的竖线写成/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FORM_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 |", "|---|---|---|---|---|---|---|"];

// （finish trunk 形态并入「case 形态分层」共享仓逐轮测试）

test("两级预算（共享测试临时环境逐轮）：testTimeoutMs 同时截断测试套件与类型检查、未配置回落 caseTimeoutMs、「超时」列按 case 覆盖配置值、caseTimeoutMs 非法值 root 记红且执行阶段拒跑", async () => {
  // —— full 仓：场景 A 显式 testTimeoutMs 同时约束测试套件与类型检查——两条命令都 sleep 1，各被截断一次并各自点名 ——
  const dir = makeFixture({
    config: {
      testCommand: "node test/all.test.mjs && sleep 0.25",
      typecheckCommand: "node -e \"process.exit(0)\" && sleep 0.25",
      caseTimeoutMs: 600000,
      testTimeoutMs: 100,
    },
  });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const startedAt = Date.now();
    const r = await runCli(dir, ["trunk"]);
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 1);
    assert.ok(elapsed < 800, `testTimeoutMs 100ms 应同时截断套件与类型检查（耗时 ${elapsed}ms）`);
    const checks = runRecord(dir, "trunk").checks;
    assert.equal(checks.find((c) => c.name === "TDD 测试套件绿").pass, false, "测试套件受 testTimeoutMs 约束");
    assert.equal(checks.find((c) => c.name === "类型检查绿").pass, false, "类型检查同受 testTimeoutMs 约束");
    const out = r.stdout + r.stderr;
    assert.match(out, /TDD 测试套件绿/);
    assert.match(out, /类型检查绿/);

    // —— 非法值两轮共享同一仓：root 不核清洁度、finish 在 case 执行处就被非法值拦下（都到不了清洁度检查），
    // 换配置值不提交即可重跑；root 记录红项文案由快速组逐字断言 ——
    for (const bad of ["300", 0]) {
      fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", caseTimeoutMs: bad }, null, 2));
      const root = await runCli(dir, ["root"]);
      assert.equal(root.status, 1, String(bad));
      const check = runRecord(dir, "root").checks.find((c) => c.name === "caseTimeoutMs 取值合法");
      assert.equal(check.pass, false);
      const received = JSON.stringify(bad);
      assert.match(check.detail, new RegExp(`tree-plant\\.json 的 caseTimeoutMs 非法（收到 ${received.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      const fin = await runCli(dir, ["finish"]);
      assert.equal(fin.status, 1, String(bad));
      // 6.3.0 Cheap-First：root 记录为未通过（含 caseTimeoutMs 非法项）时，finish 在 L1 静态层复核 root 记录即短路，
      // 不再走到 case 执行处才报非法值——错误文案由 root 记录 checks 承载，finish 点名复检红项与短路层
      // core 流程（无四文档）finish 读到未通过的 root 记录时由 loadRun 直接 fail-fast——比 full 的复检更早一步
      assert.match(fin.stderr, /root\.json 记录为未通过/);
      assert.match(fin.stderr, /查看该文件 checks 字段定位红项后重跑/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // —— core 仓：场景 B 未配置 testTimeoutMs——套件与类型检查的预算都回落 caseTimeoutMs：同一条命令被 400ms 截断判红
  // （core 测试临时环境不跑 root：core 流程没有这道门禁，trunk 是诊断命令直接跑）；
  // 随后换配置换表：「超时」列按 case 覆盖配置值（配置值超时生效由 C2 承担——空单元格用配置值、exit 为 null；
  // 套件「独立预算」的无区分力断言随第 1 套删除） ——
  const fallback = makeFixture({ coreOnly: true, config: { testCommand: "node test/all.test.mjs && sleep 0.25", typecheckCommand: 'node -e "process.exit(0)" && sleep 0.25', caseTimeoutMs: 150 } });
  try {
    const r = await runCli(fallback, ["trunk"]);
    assert.equal(r.status, 1, "回落 caseTimeoutMs 150ms：sleep 1 的套件被截断转红");
    const checks = runRecord(fallback, "trunk").checks;
    assert.equal(checks.find((c) => c.name === "TDD 测试套件绿").pass, false, "测试套件回落 caseTimeoutMs");
    assert.equal(checks.find((c) => c.name === "类型检查绿").pass, false, "类型检查未配置预算时同样回落 caseTimeoutMs");

    const TO_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 |", "|---|---|---|---|---|---|---|---|"];
    // 6.3.0 Cheap-First：finish 的 L2 类型检查 / L3 测试套件红即短路、case 不执行——本轮验的是「超时」列对 case 的覆盖，
    // 套件与类型检查须能过（上一轮验证它们回落 caseTimeoutMs 的配置已撤）；类型检查显式配成快速通过命令
    fs.writeFileSync(configPath(fallback), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", typecheckCommand: 'node -e "process.exit(0)"', caseTimeoutMs: 100 }, null, 2));
    // 6.3.0：core 流程 finish 在 L1 复核「目标与边界」节（Cheap-First），表重写须带上该节——旧序下该红项排在 case 之后，
    // case 照跑、断言碰巧成立；新序正确地先短路
    fs.writeFileSync(docsOf(fallback, "acceptance.md"), ["# 实机验收 case", "", SCOPE_SECTION, "", ...TO_HEADER,
      "| T0 | 主干 | true | exit:0 | trunk | | | |",
      "| C1 | 列内宽限 | sleep 0.15 | exit:0 | leaf | | | 1000 |",
      "| C2 | 用配置值 | sleep 0.15 | exit:0 | leaf | | | |",
      ""].join("\n"));
    commitAll(fallback, "timeout column table");
    const r2 = await runCli(fallback, ["finish"]);
    assert.equal(r2.status, 1);
    const results = runRecord(fallback, "finish").results;
    assert.equal(results.find((x) => x.id === "C1").pass, true, "「超时」列覆盖配置值");
    assert.equal(results.find((x) => x.id === "C2").exit, null, "空单元格用配置值");
  } finally {
    fs.rmSync(fallback, { recursive: true, force: true });
  }
});

test("门禁失败输出完整化（共享测试临时环境逐轮）：全部失败项落运行目录的 <门禁>.problems.json 并在结论行后完整打印；通过时不写", async () => {
  // 绿轮先行（「通过时不写」要求盘上还没有失败清单），红轮随后；两轮只换 acceptance 表
  const dir = makeFixture({ coreOnly: true });
  try {
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    assert.equal(fs.existsSync(runRecPath(dir, "finish.problems.json")), false, "通过时不写失败清单");
    // 换表轮：case 必红 + 残留在任务根之内（test/）——清洁度按任务根核，任务根内的在途文件照旧记进失败项
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ["# 实机验收 case", "", SCOPE_SECTION, "", "| 编号 | 场景 | 命令 | 预期 | 关联 |", "|---|---|---|---|---|", "| T1 | 必红 | exit 1 | exit:0 | trunk |", ""].join("\n"));
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    // 6.3.0 Cheap-First：任务根内残留属 L1 进场清洁度核对，先于类型检查/测试套件/case——case 不再被执行，
    // 失败清单只有清洁度一条（旧序先跑 case 再报清洁度，是本版要消除的时间浪费）
    assert.match(out, new RegExp(`— finish 全部失败项（1 条，另存 ${runRecPath(dir, "finish.problems.json").replace(/\//g, "\\/")}）：`));
    const problems = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.problems.json"), "utf8")).problems;
    assert.equal(problems.length, 1);
    assert.match(problems[0], /工作区干净（进场） — .*stray\.txt/);
    const rec = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8"));
    assert.equal(rec.stoppedAtLayer, "L1-static");
    assert.equal(rec.results.find((x) => x.id === "T1").notRun, true, "未执行的 case 在记录里标 notRun，不缺位");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 引用核对（共享测试临时环境逐轮）：行文里的 .js / bash.js 片段不算路径引用；在盘的未入库文件仍拦；acceptance 与 notes 引用未入库路径同样拦（命令列是运行时脚本，不核）", async () => {
  // 绿轮先行（红轮的 notes 引用会拦，绿轮必须先证明同类行文放行），红轮只换 notes.md 内容
  const dir = makeFixture({ coreOnly: true });
  try {
    fs.writeFileSync(docsOf(dir, "notes.md"), "# 笔记\n\n行文里的 .js 与 bash.js 片段不是路径引用，磁盘上也没有叫这些名字的文件。\n");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 换内容轮：notes 引用了在盘的未入库文件——stray.js 在 notes 提交之后落盘：保持未入库
    // （提交会被「未入库路径」检查放过）；src/missing/evidence.json 连文件都不在盘上
    fs.writeFileSync(docsOf(dir, "notes.md"), "# 笔记\n\n证据见 stray.js；另见 src/missing/evidence.json 的探针输出。\n");
    fs.writeFileSync(path.join(dir, "stray.js"), "x");
    const red = await runCli(dir, ["finish"]);
    assert.equal(red.status, 1);
    const out = red.stdout + red.stderr;
    assert.match(out, /notes\.md 引用了未入库路径「stray\.js」/);
    assert.match(out, /notes\.md 引用了未入库路径「src\/missing\/evidence\.json」/);
    assert.doesNotMatch(out, /「\.js」|「bash\.js」/);
    // —— 换内容轮：acceptance 与 notes 引用未入库路径同样拦（命令列是运行时脚本，不核；原独立用例）——
    // 先清掉上一轮的红源（绿轮没有留下任何盘上证明——md 不落盘，本轮断言「未通过不得创建完成证明」）
    fs.rmSync(path.join(dir, "stray.js"), { force: true });
    fs.writeFileSync(docsOf(dir, "notes.md"), "# 笔记\n\n证据见 .run/out.json\n");
    fs.writeFileSync(docsOf(dir, "acceptance.md"), [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 读探针输出，证据见 .run/out.json | cat .run/out.json | exit:0 | trunk |",
      "",
    ].join("\n"));
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "out.json"), "{}\n");
    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 1);
    const out2 = r2.stdout + r2.stderr;
    assert.match(out2, /acceptance\.md 引用了未入库路径「\.run\/out\.json」/);
    assert.match(out2, /notes\.md 引用了未入库路径「\.run\/out\.json」/);
    assert.equal(JSON.parse(fs.readFileSync(runRecPath(dir, "finish.json"), "utf8")).terminal, "blocked-needs-user");
    assertNoDeliveryDoc(dir, "未通过不得创建完成证明");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// ---------- 3.0.0：运行身份（M4）、abort 语义、范围核对（M3）、处置分级（M5）、验收锚（M6）、
// 资源键排程（S5）、副作用沿用（S6）、环境盘点（S4）、事实核对（S1）、status/explain、进程组卫生 ----------

test("abort 语义：运行目录 run/ABORTED 标记在场时全部 gate 拒跑并指向标记文件；status 只提示不拒；删除标记后恢复", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    fs.mkdirSync(path.join(runDirOf(dir), "run"), { recursive: true });
    fs.writeFileSync(runRecPath(dir, "ABORTED"), "评测中止：额度窗口耗尽\n");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["prune"], ["finish"]]) {
      const r = await runCli(dir, args);
      assert.equal(r.status, 1, `${args.join(" ")} 应拒跑`);
      assert.match(r.stdout + r.stderr, new RegExp(`运行「${RUN}」已中止：${runRecPath(dir, "ABORTED").replace(/\//g, "\\/")} 标记在场（标记内容：评测中止`),
        args.join(" "));
      assert.match(r.stdout + r.stderr, /门禁只读标记，不会自己删除/, args.join(" "));
    }
    // 运行目录按运行名隔离：本运行被中止，另一个运行名（自带运行配置）不受牵连
    fs.mkdirSync(path.join(runDirOf(dir, "other"), "docs"), { recursive: true });
    fs.writeFileSync(path.join(runDirOf(dir, "other"), "tree-plant.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
    seedGoalAttackRecords(dir, "other");
    fs.writeFileSync(path.join(runDirOf(dir, "other"), "docs", "acceptance.md"), [
      "# 实机验收 case", "",
      SCOPE_SECTION, "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存（other） | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "",
    ].join("\n"));
    const named = await runCli(dir, ["--run", "other", "trunk"]);
    assert.equal(named.status, 0, named.stdout + named.stderr);
    assert.equal(fs.existsSync(path.join(runDirOf(dir, "other"), "run", "trunk.json")), true);
    // status 只读：在场时提示、不拒跑
    const st = await runCli(dir, ["status"]);
    assert.equal(st.status, 0);
    assert.match(st.stdout, /ABORTED 标记在场/);
    // 删除标记后恢复（外部工具写入、人确认后删除——门禁自己不删）
    fs.rmSync(runRecPath(dir, "ABORTED"));
    assert.equal((await runCli(dir, ["trunk"])).status, 0, "标记删除后应恢复");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("运行身份（迁移场景⑦ 同日换名运行共存 + ⑧ 缺配置点名）：每个运行名一个运行目录（<slug>-<日期>），同日两个运行名互不覆盖；缺配置点名运行目录里的配置路径；运行名非法与 slug 化为空拒绝", async () => {
  const dir = makeFixture({ coreOnly: true });
  try {
    for (const run of ["alpha", "beta"]) {
      fs.mkdirSync(path.join(runDirOf(dir, run), "docs"), { recursive: true });
      fs.writeFileSync(path.join(runDirOf(dir, run), "tree-plant.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
      seedGoalAttackRecords(dir, run);
      fs.writeFileSync(path.join(runDirOf(dir, run), "docs", "acceptance.md"), [
        "# 实机验收 case", "",
        SCOPE_SECTION, "",
        "| 编号 | 场景 | 命令 | 预期 | 关联 |",
        "|---|---|---|---|---|",
        `| T1 | 装载并保存（${run}） | echo trunk-ok | exit:0;contains:trunk-ok | trunk |`,
        "",
      ].join("\n"));
    }
    // 同日两个运行名：目录段不同（alpha-<日期>/ 与 beta-<日期>/），产物互不覆盖，任务仓零写入
    for (const run of ["alpha", "beta"]) {
      const r = await runCli(dir, ["--run", run, "finish"]);
      assert.equal(r.status, 0, `${run} finish 应通过：${r.stdout}${r.stderr}`);
      assert.equal(fs.existsSync(path.join(runDirOf(dir, run), "run", "finish.json")), true, `${run} 记录落自己的运行目录`);
      assert.equal(fs.existsSync(path.join(runDirOf(dir, run), "run", "ABORTED")), false);
      assert.equal(path.basename(runDirOf(dir, run)), `${run}-${localStamp()}`, "目录段 = slug + 当日日期（本地时区）");
    }
    assert.equal(fs.existsSync(path.join(runDirOf(dir), "run", "finish.json")), false, "缺省运行目录不被其他运行写入");
    for (const run of ["alpha", "beta"]) {
      assert.equal(fs.existsSync(path.join(runDirOf(dir, run), "docs", "acceptance.md")), true, `${run} 的文档在自己的运行目录 docs/（按运行名隔离的是整个运行目录）`);
    }
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "任务仓不因运行产生 docs/（零污染）");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "运行全程不给任务仓留未跟踪文件");
    // 两份记录互不覆盖：各自 terminal delivered
    for (const run of ["alpha", "beta"]) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(runDirOf(dir, run), "run", "finish.json"), "utf8")).terminal, "delivered");
    }
    // 缺配置：点名运行目录里的配置路径并给修复提示
    const missing = await runCli(dir, ["--run", "gamma", "root"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, new RegExp(`运行配置不存在：${path.join(runDirOf(dir, "gamma"), "tree-plant.json").replace(/\//g, "\\/")}`));
    assert.match(missing.stderr, /自动迁移/);
    // 运行名非法：含路径分隔符 / 与空名（经 TP_RUN 注入空串）拒绝
    const bad = await runCli(dir, ["--run", "a/b", "root"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /运行名非法/);
    const empty = await runCli(dir, ["root"], { TP_RUN: "   " });
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /运行名非法/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("运行身份：缺 --run 拒绝启动退出 2 并带示例（迁移场景④）；slug 写法矩阵——大小写归一、空白与符号转 -、中文保留、连续 - 压缩、首尾 - 去除，同名跨日沿用最近的运行目录", async () => {
  const dir = makeFixture({ coreOnly: true });
  try {
    // 缺 --run：usage 错误退出 2，提示带示例（不解析配置、不碰 git）。
    // 直调 runCliEntry（绕过测试 helper 的 --run 注入——helper 之外的调用者也可能漏传）
    const missing = await runCliEntry({ argv: ["root"], cwd: dir, env: { ...process.env }, gitRunner: (a) => FIXTURES.get(dir).facade.run(a),
      stdout: () => {}, stderr: () => {} });
    assert.equal(missing, 2, "缺 --run 退出码 2");
    {
      const lines = [];
      await runCliEntry({ argv: ["root"], cwd: dir, env: { ...process.env }, gitRunner: (a) => FIXTURES.get(dir).facade.run(a),
        stdout: () => {}, stderr: (...a) => lines.push(a.map(String).join(" ")) });
      assert.match(lines.join("\n"), /缺少 --run 运行名（6\.0\.0 起必填）/);
      assert.match(lines.join("\n"), /--run fix-login finish/);
    }
    // slug 写法矩阵（快速组的 slugifyRunName 直调矩阵之外的接线证明）：运行名按规则 slug 化进目录段
    for (const [raw, slug] of [["Fix Login", "fix-login"], ["中文 运行", "中文-运行"]]) {
      fs.mkdirSync(path.join(runDirOf(dir, slug), "run"), { recursive: true });
      fs.writeFileSync(path.join(runDirOf(dir, slug), "tree-plant.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
      const r = await runCli(dir, ["--run", raw, "status"]);
      assert.equal(r.status, 0, `${raw} 应 slug 化为 ${slug}：${r.stderr}`);
      assert.equal(fs.existsSync(path.join(runDirOf(dir, slug), "run")), true, `${raw} 的运行目录 = ${slug}-<日期>`);
    }
    assert.equal(slugifyRunName("  A  B--c!  "), "a-b-c", "slug 规则接线抽查（矩阵在快速组）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 旧产物自动迁移（6.0.0 兼容：.tree-plant.json / .run/ / docs/ → 全局运行目录） ----------

/** 旧布局 fixture：任务仓里写旧路径三件套（.tree-plant.json / .run/root.json / docs/ 四文档），
 *  新运行目录保持空白（迁移真的有活干）。trackedDocs/trackedConfig=true 时先提交对应内容
 *  （旧仓库随历史交付入库的形态）。legacyDocsDir：旧配置的 docsDir 值（null = 不配置） */
function makeLegacyFixture({ trackedDocs = false, trackedConfig = false, legacyDocsDir = null, withRunRecords = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-legacy-"));
  // 先建基础仓（替身模型只认这两个文件为 tracked），再叠旧路径——旧产物默认未跟踪
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "legacy", scripts: { test: "node test/all.test.mjs" } }, null, 2));
  FIXTURES.set(dir, { facade: new FakeGit(dir), real: false });
  const docsRel = legacyDocsDir === null ? "docs" : String(legacyDocsDir).trim().split("/").filter((x) => x && x !== ".").join("/") || "docs";
  const docs = path.join(dir, docsRel);
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, "design.md"), DESIGN);
  fs.writeFileSync(path.join(docs, "api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
  fs.writeFileSync(path.join(docs, "acceptance.md"), [
    "# 实机验收 case", "",
    "| 编号 | 场景 | 命令 | 预期 | 关联 |",
    "|---|---|---|---|---|",
    "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
    "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
    "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(docs, "fact-check.md"), FACT_CHECK);
  const cfg = { subagentRoles: { deepReview: "review-tier" }, testCommand: "printf 'suite-ok\\n'" };
  if (legacyDocsDir !== null) cfg.docsDir = legacyDocsDir;
  fs.writeFileSync(path.join(dir, ".tree-plant.json"), JSON.stringify(cfg, null, 2));
  if (withRunRecords) {
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "root.json"), '{"old": "record"}\n');
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), "[]\n");
  }
  // 旧仓库形态：docs 与/或配置随历史交付入库——按参数选择性提交（替身模型；commitAll 会提交全部在途文件，
  // 这里要区分「只有配置入库」与「文档入库」两种历史）
  if (trackedConfig) {
    sh("git", ["add", ".tree-plant.json"], dir);
    sh("git", ["commit", "-qm", "legacy config tracked"], dir);
  }
  if (trackedDocs) {
    sh("git", ["add", "docs"], dir);
    sh("git", ["commit", "-qm", "legacy docs tracked"], dir);
  }
  return dir;
}

test("迁移场景①：旧路径三件套（.tree-plant.json / .run/ / 未跟踪 docs/）在 root 启动时全部搬到新运行目录，migrated.json 记录来源清单，root 在新家照常通过，任务仓 git 状态不被弄脏", async () => {
  const dir = makeLegacyFixture();
  try {
    const statusBefore = sh("git", ["status", "--porcelain"], dir).stdout;
    assert.match(statusBefore, /\?\? \.tree-plant\.json/, "旧布局前提：配置未跟踪");
    // 首跑只触发迁移；6.0.2 起缺节点攻击记录是独立红项——预建 run/ 会让旧 .run/ 迁移被跳过
    // （migrateSource 见目标已存在即跳过），所以迁移完成后补播种再重跑
    const r1 = await runCli(dir, ["root"]);
    assert.match(r1.stdout + r1.stderr, /节点目标攻击记录不在场/);
    seedGoalAttackRecords(dir);
    const r = await runCli(dir, ["root"]);
    assert.equal(r.status, 0, `迁移后 root 应通过：${r.stdout}${r.stderr}`);
    // 三件套全部到新家；任务仓里不再有旧路径
    assert.equal(fs.existsSync(configPath(dir)), true, "配置迁到运行目录");
    assert.equal(fs.existsSync(runRecPath(dir, "root.json")), true, "旧运行记录迁到运行目录 run/");
    assert.equal(fs.existsSync(runRecPath(dir, "prune-findings.json")), true);
    assert.equal(fs.existsSync(docsOf(dir, "acceptance.md")), true, "未跟踪的旧文档搬进运行目录 docs/");
    assert.equal(fs.existsSync(path.join(dir, ".tree-plant.json")), false);
    assert.equal(fs.existsSync(path.join(dir, ".run")), false);
    assert.equal(fs.existsSync(path.join(dir, "docs")), false);
    // migrated.json：来源路径清单与时间
    const mig = JSON.parse(fs.readFileSync(runRecPath(dir, "migrated.json"), "utf8"));
    assert.equal(mig.runName, RUN);
    assert.equal(mig.branch, "main");
    assert.equal(typeof mig.migratedAt, "string");
    const froms = mig.sources.map((e) => e.from).sort();
    assert.deepEqual(froms, [".run", ".tree-plant.json", "docs"]);
    assert.ok(mig.sources.every((e) => e.action === "move"), "未跟踪的三件套全部搬移");
    // 任务仓零弄脏：迁移把未跟踪的旧路径搬走（?? 条目消失），不产生任何修改/删除/暂存条目
    const statusAfter = sh("git", ["status", "--porcelain"], dir).stdout;
    assert.equal(statusAfter, "", `搬移后 git status 干净（搬移前：${JSON.stringify(statusBefore)}）`);
    // root 记录在新家，带运行目录与分支
    const record = runRecord(dir, "root");
    assert.equal(record.runDir, runDirOf(dir));
    assert.equal(record.branch, "main");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("迁移场景②：已被 git 跟踪的 docs/ 留档原位不搬（搬走会产生删除 diff）；已被跟踪的配置复制到新家、原文件留档——git 状态逐字节不变", async () => {
  const dir = makeLegacyFixture({ trackedDocs: true, trackedConfig: true });
  try {
    const statusBefore = sh("git", ["status", "--porcelain"], dir).stdout;
    assert.equal(statusBefore, "", "旧布局前提：docs 与配置都已提交，工作区干净");
    const r = await runCli(dir, ["root"]);
    // 旧文档留档原位、新家没有文档：root 红并点名新家的文档路径（新产物写新家是宿主动作）
    assert.equal(r.status, 1, "tracked docs 不搬 → 新家缺文档，root 红是预期");
    assert.ok(r.stdout + r.stderr, r.stdout + r.stderr);
    assert.equal(fs.existsSync(docsOf(dir, "acceptance.md")), false, "被跟踪的旧文档不搬");
    assert.equal(fs.existsSync(path.join(dir, "docs", "acceptance.md")), true, "旧文档留档原位");
    // 配置已被跟踪：复制到新家（迁移配置读取生效），原文件留档原位
    assert.equal(fs.existsSync(configPath(dir)), true, "被跟踪的配置复制到运行目录");
    assert.equal(fs.existsSync(path.join(dir, ".tree-plant.json")), true, "配置原文件留档原位");
    assert.equal(fs.existsSync(path.join(dir, ".run")), false, ".run/ 未被跟踪：照常搬移");
    assert.equal(fs.existsSync(runRecPath(dir, "root.json")), true);
    // git 状态逐字节不变（tracked 内容一个字节都没动）
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, statusBefore);
    const mig = JSON.parse(fs.readFileSync(runRecPath(dir, "migrated.json"), "utf8"));
    const byFrom = new Map(mig.sources.map((e) => [e.from, e]));
    assert.equal(byFrom.get("docs").action, "keep", "docs 记录为留档原位");
    assert.match(byFrom.get("docs").note, /留档原位/);
    assert.equal(byFrom.get(".tree-plant.json").action, "copy", "tracked 配置记录为复制");
    assert.equal(byFrom.get(".run").action, "move");
    // 新产物写新家：四文档补进新家（宿主从留档原位复制内容）后 root 通过（先补节点攻击记录）
    seedGoalAttackRecords(dir);
    fs.mkdirSync(docsOf(dir), { recursive: true });
    for (const name of ["design.md", "api.md", "acceptance.md", "fact-check.md"]) {
      fs.copyFileSync(path.join(dir, "docs", name), docsOf(dir, name));
    }
    assert.equal((await runCli(dir, ["root"])).status, 0, "新文档写进新家后 root 通过");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "新家产物不产生任务仓 diff");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("迁移场景③：迁移幂等——旧路径搬走后再次运行检测不到旧路径，不重复搬、不改写 migrated.json", async () => {
  const dir = makeLegacyFixture();
  try {
    // 首跑触发迁移（红在节点攻击记录上），补播种后重跑；随后二次运行证明迁移幂等
    const r1 = await runCli(dir, ["root"]);
    assert.match(r1.stdout + r1.stderr, /节点目标攻击记录不在场/);
    seedGoalAttackRecords(dir);
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const mig1 = fs.readFileSync(runRecPath(dir, "migrated.json"), "utf8");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal(fs.readFileSync(runRecPath(dir, "migrated.json"), "utf8"), mig1, "二次运行不重复迁移（migrated.json 逐字节不变）");
    assert.equal(fs.existsSync(path.join(dir, ".tree-plant.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "docs")), false);
    // 复制类来源（tracked 配置）的幂等：目标已存在时跳过，不覆盖、不重复记录
    const tracked = makeLegacyFixture({ trackedConfig: true });
    try {
      const rt1 = await runCli(tracked, ["root"]);
      assert.match(rt1.stdout + rt1.stderr, /节点目标攻击记录不在场/);
      seedGoalAttackRecords(tracked);
      assert.equal((await runCli(tracked, ["root"])).status, 0, "只有配置入库（docs 未跟踪照常搬移）→ root 通过");
      assert.equal(fs.existsSync(path.join(tracked, ".tree-plant.json")), true, "配置留档原位");
      const migT1 = fs.readFileSync(runRecPath(tracked, "migrated.json"), "utf8");
      assert.equal((await runCli(tracked, ["root"])).status, 0);
      assert.equal(fs.readFileSync(runRecPath(tracked, "migrated.json"), "utf8"), migT1, "复制类来源目标已存在时跳过：migrated.json 不变");
    } finally {
      fs.rmSync(tracked, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("迁移场景⑤⑥：detached HEAD 拒绝（提示先开分支）、非 git 仓拒绝（可操作错误），两者都不写任何记录", { timeout: 30_000 }, async () => {
  // detached HEAD：真仓 + 真进程（分支解析走真 git；替身没有 detached 状态）
  const detached = makeFixture({ realGit: true, coreOnly: true });
  try {
    // 真仓的 detached 切换必须走真 git（fixture 已登记替身，sh 会把 git 调用路由给替身模型）
    spawnSync("git", ["checkout", "--detach", "-q"], { encoding: "utf8", cwd: detached });
    const r = runCliReal(detached, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /detached HEAD/);
    assert.match(r.stdout + r.stderr, /先开分支/);
    assert.equal(fs.existsSync(path.join(runDirOf(detached), "run", "root.json")), false, "拒绝时不写记录（fixture 预建的运行目录段保持空白）");
  } finally {
    fs.rmSync(detached, { recursive: true, force: true });
  }
  // 非 git 仓：纯目录（无 .git）
  const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-nogit-"));
  try {
    const r = runCliReal(noGit, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /任务仓不是 git 仓库/);
    assert.match(r.stdout + r.stderr, /git init/);
    assert.equal(fs.existsSync(path.join(TP_HOME, path.basename(noGit))), false, "拒绝时不建仓库目录段");
  } finally {
    fs.rmSync(noGit, { recursive: true, force: true });
  }
});

test("入口校验（共享测试临时环境逐轮）：无法识别的配置键与已删除旧键（chain/upstream/designApproved/docsDir）拒绝、配置解析失败报可操作的错、caseConcurrency 非法 root 记红且 finish 入口拒跑、并发约束非法与重复编号 root 和 finish 都点名、testCommand 列出具体测试文件即拒而目录形态过", async () => {
  // realGit：入口失败代表走真实 CLI（runCliReal），运行身份解析要真 git 回答分支
  const dir = makeFixture({ realGit: true });
  try {
    // —— 无法识别的键报错并列出全部合法键；已删除的旧键（含 6.0.0 删除的 docsDir）按未知键拒绝（逐个换配置重跑同一仓）——
    for (const [name, cfg] of [["拼写错误", { docsDirr: "spec" }], ["旧键 chain", { chain: "x" }], ["旧键 upstream", { upstream: "y" }], ["旧键 designApproved", { designApproved: true }], ["旧键 docsDir", { docsDir: "spec" }]]) {
      fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs", caseTimeoutMs: 600000, ...cfg }, null, 2));
      const r = await runCli(dir, ["root"]);
      assert.equal(r.status, 1, name);
      const out = r.stdout + r.stderr;
      assert.match(out, new RegExp(`存在无法识别的配置键：${Object.keys(cfg)[0]}`), name);
      assert.match(out, /合法键：testCommand、typecheckCommand、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、evidenceRoots、caseRunner/, name);
    }
    // —— 运行配置解析失败：root 报可操作的错，不静默回落继续跑
    // （各 gate 同一模块加载入口，取 root 为代表；文案矩阵已迁快速组）——
    fs.writeFileSync(configPath(dir), '{"testCommand": "node');
    {
      const r = await runCli(dir, ["root"]);
      assert.equal(r.status, 1, "root");
      const out = r.stdout + r.stderr;
      assert.ok(out.includes("tree-plant.json 解析失败"), out);
      assert.match(out, /修复：.*按该位置修正 JSON 语法后重跑（支持字段：testCommand、typecheckCommand、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、evidenceRoots、caseRunner、session、relatedTestCommand）/, "root");
      assert.equal(fs.existsSync(runRecPath(dir, "finish.json")), false, "配置坏了不应带着缺省值继续跑（不写任何记录）");
    }
    // —— caseConcurrency 非法：root 记录红；finish（core 流程没有 root 拦这一道）在入口拦下：
    // 不跑单测套件，不执行 case，不写记录（prune 与 finish 走同一个入口校验 requireCaseConcurrency，取 finish 为代表；
    // 哪些取值非法、报错怎么回显由快速组取值表逐值断言，CLI 路径对取值没有分支）——
    {
      const bad = 2.5;
      fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: `node -e "require('node:fs').writeFileSync('suite-ran', '')"`, caseConcurrency: bad }, null, 2));
      const received = JSON.stringify(bad).replaceAll(".", "\\.");
      const root = await runCli(dir, ["root"]);
      assert.equal(root.status, 1, String(bad));
      const check = runRecord(dir, "root").checks.find((c) => c.name === "caseConcurrency 取值合法");
      assert.equal(check.pass, false);
      assert.match(check.detail, new RegExp(`^tree-plant\\.json 的 caseConcurrency 非法（收到 ${received}）——写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）$`));
      const phase = "finish";
      const r = phase === "root" ? runCliReal(dir, [phase]) : await runCli(dir, [phase]);
      assert.equal(r.status, 1, `${bad} ${phase}`);
      assert.match(r.stderr, new RegExp(`✗ tree-plant\\.json 的 caseConcurrency 非法（收到 ${received}）\\n  修复：写成 "auto" 或 ≥1 的整数（如 3）；不写该字段 = 固定 1（串行执行）\\n$`));
      assert.equal(fs.existsSync(path.join(dir, "suite-ran")), false, `${bad} ${phase}：不应跑单测套件`);
      assert.equal(fs.existsSync(runRecPath(dir, `${phase}.json`)), false, `${bad} ${phase}：不应写记录`);
    }
    // 恢复合法配置后进入 acceptance 表的约束校验轮（换表不提交即可重跑：root 不核清洁度；
    // 上一轮 root 写过带红项的记录，先清掉——本轮断言「拒绝时不写记录」，与原用例的全新仓等价）
    fs.rmSync(runRecPath(dir, "root.json"), { force: true });
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node test/all.test.mjs" }, null, 2));
    // —— 前置校验：约束非法时 root 与 finish 都点名报错并给修复提示
    // （六类错误矩阵在快速组逐字断言，这里守处理路径；代表值「引用不存在的编号」：
    // 校验对整张表做、先于阶段按关联列过滤——root 就拦下；finish 走同一个解析入口）——
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ccTable(ccRow("C1", "echo a", "exit:0", "leaf", "C9")));
    {
      for (const phase of ["root", "finish"]) {
        // 入口失败代表走真实 CLI：真实进程里 fail 是立即退出（不写记录），进程内的类型化失败语义由其余用例承担
        const r = runCliReal(dir, [phase]);
        assert.equal(r.status, 1, phase);
        assert.match(r.stderr, /✗ case C1 的并发约束引用了不存在的编号：C9\n  修复：改成 acceptance\.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占\n$/, phase);
        assert.equal(fs.existsSync(runRecPath(dir, `${phase}.json`)), false, `${phase}：拒绝时不写记录`);
      }
    }
    // 约束列只认「独占」这一个记号：笔误「独占运行」按引用不存在的编号报出来，不被解析入口悄悄当成独占标记
    // （当成独占会改变排程：这条 case 单独执行，未通过时不再复验）
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ccTable(ccRow("C1", "echo a", "exit:0", "leaf", "独占运行")));
    {
      for (const phase of ["root", "finish"]) {
        const r = runCliReal(dir, [phase]);
        assert.equal(r.status, 1, `${phase} 应拒绝约束列的笔误`);
        assert.match(r.stderr, /✗ case C1 的并发约束引用了不存在的编号：独占运行\n/, phase);
      }
    }
    // 编号唯一全表生效（5.0.0 起）：不写约束的重复编号同样拒绝——finish 的结果按编号回填，
    // 放行的话第二行 echo a 的通过会覆盖第一行 exit 1 的失败（结果按 id 覆盖）。拒绝发生在解析入口：
    // root 与 finish 都不写记录，case 一条都不执行
    fs.writeFileSync(docsOf(dir, "acceptance.md"), ["# c", "", "| 编号 | 场景 | 命令 | 预期 | 关联 |", "|---|---|---|---|---|", "| C1 | s | exit 1 | exit:0 | trunk |", "| C1 | s | echo a | exit:0 | trunk |", ""].join("\n"));
    {
      for (const phase of ["root", "finish"]) {
        const r = runCliReal(dir, [phase]);
        assert.equal(r.status, 1, `${phase} 应拒绝无约束的重复编号`);
        assert.match(r.stderr, /✗ acceptance 表存在重复编号：C1\n  修复：编号须唯一且全表生效/, phase);
        assert.equal(fs.existsSync(runRecPath(dir, `${phase}.json`)), false, `${phase}：拒绝时不写记录`);
      }
      assert.equal(fs.existsSync(runRecPath(dir, "timing-finish.json")), false, "拒绝发生在解析入口：case 一条都没执行，不存在按 id 覆盖的结果");
    }
    // —— 测试命令形态（M6）：列出两个具体测试文件即拒；目录与全量入口形态过（两轮只换 testCommand 一个字段；
    // 运行配置在自动任务根内，换值不提交即可重跑）——
    fs.writeFileSync(docsOf(dir, "acceptance.md"), [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"));
    fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node --test test/a.test.mjs test/b.test.mjs" }, null, 2));
    {
      assert.equal((await runCli(dir, ["root"])).status, 0, "root 不跑测试套件，不拦形态");
      const r = await runCli(dir, ["trunk"]);
      assert.equal(r.status, 1);
      assert.match(r.stdout + r.stderr, /列出 2 个具体测试文件/);
      assert.match(r.stdout + r.stderr, /手工清单不会自动纳入新测试文件/);
      // 换字段轮：目录形态过
      fs.writeFileSync(configPath(dir), JSON.stringify({ subagentRoles: { deepReview: "review-tier" }, testCommand: "node --test test/" }, null, 2));
      assert.equal((await runCli(dir, ["root"])).status, 0);
      const okRun = await runCli(dir, ["trunk"]);
      assert.equal(okRun.status, 0, `目录形态过：${okRun.stdout}${okRun.stderr}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status：记录相对 HEAD 与文档哈希的有效性判断正确（HEAD 前进、文档改写、未通过各报各的）", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const fresh = await runCli(dir, ["status"]);
    assert.match(fresh.stdout, /✓ root：仍有效（HEAD [0-9a-f]{8} 未变；四文档哈希未变）/);
    assert.equal(fresh.stdout.includes("trunk"), false, "还没有 trunk 记录时不显示");
    // 文档改写（任务仓外，HEAD 不动）：root 失效，下一步指向重跑 root
    fs.appendFileSync(docsOf(dir, "api.md"), "\n补充说明\n");
    const stale = await runCli(dir, ["status"]);
    assert.match(stale.stdout, /✗ root：已失效——四文档已修改（哈希与基线不符）。下一步：tree-plant\.mjs root/);
    assert.equal((await runCli(dir, ["root"])).status, 0, "重跑 root 更新基线");
    // HEAD 前进（任务仓内提交）：trunk 失效
    assert.equal((await runCli(dir, ["trunk"])).status, 0);
    fs.writeFileSync(path.join(dir, "test", "extra.txt"), "x");
    commitAll(dir, "advance head");
    const advanced = await runCli(dir, ["status"]);
    assert.match(advanced.stdout, /✗ trunk：已失效——HEAD 已前进（记录 [0-9a-f]{8}，当前 [0-9a-f]{8}）。下一步：tree-plant\.mjs trunk/);
    // root 同样按 HEAD 锚失效：HEAD 前进后所有带 commit 锚的记录都要重跑
    assert.match(advanced.stdout, /✗ root：已失效——HEAD 已前进/);
    // 记录为未通过：pass=false 是第三类失效原因（与 HEAD 前进、文档改写并列）
    assert.equal((await runCli(dir, ["trunk"])).status, 0, "重跑 trunk 恢复有效基线");
    const trunkFile = runRecPath(dir, "trunk.json");
    const failedRec = JSON.parse(fs.readFileSync(trunkFile, "utf8"));
    failedRec.pass = false;
    failedRec.checks = failedRec.checks.map((c) => ({ ...c, pass: false }));
    failedRec.hash = crypto.createHash("sha256").update(JSON.stringify({ ...failedRec, hash: undefined })).digest("hex");
    fs.writeFileSync(trunkFile, JSON.stringify(failedRec, null, 2));
    const failed = await runCli(dir, ["status"]);
    assert.match(failed.stdout, /✗ trunk：已失效——记录为未通过。下一步：tree-plant\.mjs trunk/);
    // 记录损坏：解析失败点名文件并给重跑命令，不崩、不连带别的记录
    fs.writeFileSync(trunkFile, "{ broken");
    const corrupt = await runCli(dir, ["status"]);
    assert.equal(corrupt.status, 0);
    assert.match(corrupt.stdout, new RegExp(`✗ trunk：记录损坏（.*run/trunk\\.json）——重跑 tree-plant\\.mjs trunk`));
    assert.match(corrupt.stdout, /✗ root：/, "其他记录照常核对");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explain：输出每道命令的检查项、输入、产物与常见失败；未知与已删除的命令拒绝", async () => {
  const dir = makeFixture();
  try {
    for (const gate of ["root", "trunk", "branch", "prune", "finish"]) {
      const r = await runCli(dir, ["explain", gate]);
      assert.equal(r.status, 0, gate);
      assert.match(r.stdout, new RegExp(`# ${gate} 门禁契约`));
      assert.match(r.stdout, /检查项：/);
      assert.match(r.stdout, /输入：/);
      assert.match(r.stdout, /产物：/);
      assert.match(r.stdout, /常见失败：/);
    }
    const bad = await runCli(dir, ["explain", "nope"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /explain 没有命令「nope」的契约/);
    for (const gone of ["leaf", "harvest"]) {
      const r = await runCli(dir, ["explain", gone]);
      assert.equal(r.status, 1, gone);
      assert.match(r.stderr, new RegExp(`explain 没有命令「${gone}」的契约`), gone);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("旧命令拒绝：leaf 与 harvest 返回非零并提示改用 finish；usage 只列五个阶段命令", async () => {
  const dir = makeFixture();
  try {
    for (const gone of ["leaf", "harvest"]) {
      const r = runCliReal(dir, [gone]);
      assert.equal(r.status, 2, `${gone} 应返回非零`);
      const out = r.stdout + r.stderr;
      assert.match(out, new RegExp(`子命令「${gone}」已删除`), gone);
      assert.match(out, /统一用 finish 终裁/, gone);
      assert.match(out, /tree-plant\.mjs --run <运行名> finish/, gone);
    }
    // usage 行（未知命令触发）只列保留的命令
    const usage = runCliReal(dir, ["no-such-command"]);
    assert.equal(usage.status, 2);
    const out = usage.stdout + usage.stderr;
    assert.match(out, /用法：tree-plant\.mjs --run <运行名> <root\|trunk\|branch\|prune\|finish\|status\|explain>/);
    assert.doesNotMatch(out, /leaf|harvest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// （资源键排程并入「真执行器调度契约」共享仓逐轮测试）

test("范围核对（共享测试临时环境逐轮，M3/S4）：合并上游提交后枝门禁不误红（first-parent 不含合并）、越界与禁改照红、任务根清单反引号包裹仍按字面匹配、登记清单文件自动计入任务根", async () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal((await runCli(dir, args)).status, 0, args.join(" "));
    const baseBranch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir).stdout.trim();
    // 上游分支：任务根之外的改动（README.md）
    sh("git", ["checkout", "-qb", "upstream-tmp"], dir);
    fs.writeFileSync(path.join(dir, "README.md"), "# upstream\n");
    sh("git", ["add", "-A"], dir);
    sh("git", ["commit", "-qm", "upstream commit"], dir);
    sh("git", ["checkout", "-q", baseBranch], dir);
    // 本枝自己的改动（任务根内）
    fs.writeFileSync(path.join(dir, "src", "branch-work.mjs"), "export const x = 1;\n");
    commitAll(dir, "branch work");
    assert.equal((await runCli(dir, ["branch", "--name", "gov"])).status, 0, "枝门禁先过");
    // 合并上游（--no-ff 产生真正的合并提交）：范围核对按 first-parent，合并带入的上游文件不计
    const merged = sh("git", ["merge", "--no-ff", "--no-edit", "-m", "merge upstream", "upstream-tmp"], dir);
    assert.equal(merged.status, 0, merged.stdout + merged.stderr);
    const r = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 0, `合并上游后枝门禁应仍绿：${r.stdout}${r.stderr}`);
    // 越界照红：任务根之外的文件
    fs.writeFileSync(path.join(dir, "root-level.txt"), "x");
    const out = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(out.status, 1);
    assert.match(out.stdout + out.stderr, /root-level\.txt/);
    fs.rmSync(path.join(dir, "root-level.txt"));
    // 禁改照红
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents", "tampered.json"), "{}");
    const forb = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(forb.status, 1);
    assert.match(forb.stdout + forb.stderr, /未触碰禁改路径/);

    // —— 清单剥包裹符号：任务根清单写成反引号包裹仍按字面匹配，后续改动不再整张失配（原独立用例）——
    // 带反引号的任务根条目：docs/、test/、package.json 与 src/（改动核对逐条剥符号）；禁改路径同样剥
    fs.rmSync(path.join(dir, ".agents"), { recursive: true, force: true });
    fs.writeFileSync(docsOf(dir, "design.md"), DESIGN
      .replace("- docs/", "- `docs/`")
      .replace("- test/", "- `test/`")
      .replace("- package.json", "- `package.json`")
      .replace("- src/", "- `src/`")
      .replace("- .agents/", "- `.agents/`"));
    assert.equal((await runCli(dir, ["root"])).status, 0);
    // root 之后任务根清单内的文件有改动：反引号留在清单项里时 `test/` 不匹配 test/all.test.mjs，会误红
    fs.appendFileSync(path.join(dir, "test", "all.test.mjs"), "console.log(\"more\");\n");
    commitAll(dir, "in-root change");
    assert.equal((await runCli(dir, ["trunk"])).status, 0, "反引号清单项剥掉后匹配：");
    // 带反引号的 src/ 条目之下的新文件：剥符号后按字面匹配，不算越界
    fs.mkdirSync(path.join(dir, "src", "save"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "save", "x.mjs"), "export const x = 1;\n");
    commitAll(dir, "src change");
    assert.equal((await runCli(dir, ["trunk"])).status, 0, "反引号 src/ 条目同理");
    // 禁改路径带反引号时触碰仍红：剥符号不放过禁改核对
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents", "tampered.json"), "{}");
    const forbBacktick = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(forbBacktick.status, 1);
    assert.match(forbBacktick.stdout + forbBacktick.stderr, /未触碰禁改路径/);
    assert.match(forbBacktick.stdout + forbBacktick.stderr, /\.agents\/tampered\.json/);

    // —— 环境盘点：登记清单文件自动计入任务根（S4）——缺章节/缺行的 root 红矩阵在快速组；
    // 这里守接线：改动登记清单文件不算越界（原独立用例）——
    fs.rmSync(path.join(dir, ".agents"), { recursive: true, force: true });
    fs.writeFileSync(docsOf(dir, "design.md"), DESIGN.replace("任务根：", "任务根：\n- 交付目录以外的显式改动须登记"));
    fs.writeFileSync(docsOf(dir, "fact-check.md"), FACT_CHECK.replace(
      "| 登记清单 | 无——任务仓没有新增文件登记约束 | design.md:1 |",
      "| 登记清单 | registry/e2e-map.json——新增探针先登记 | design.md:1 |",
    ));
    for (const args of [["root"], ["trunk"]]) assert.equal((await runCli(dir, args)).status, 0, args.join(" "));
    fs.mkdirSync(path.join(dir, "registry"), { recursive: true });
    fs.writeFileSync(path.join(dir, "registry", "e2e-map.json"), "{}\n");
    commitAll(dir, "registry entry");
    const rRegistry = await runCli(dir, ["trunk"]);
    assert.equal(rRegistry.status, 0, `登记清单文件的改动不算越界：${rRegistry.stdout}${rRegistry.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("旧副作用结果不放行：存量表带「副作用」列可解析，但 finish 全量重跑当前命令，改错命令后旧通过记录不救（F3）", async () => {
  const dir = makeFixture();
  try {
    // 先全链走绿一次：T1 的旧通过记录落进 .run（若沿用逻辑还在，它会救下一条红 case）
    await runRootAndPrune(dir);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    const delivered = await renderDelivery(dir);
    // 给 T1 标「副作用」列：旧表头扩列，B1/B2 补空单元格；改表走「重跑 root 更新基线」通道
    const accPath = docsOf(dir, "acceptance.md");
    fs.writeFileSync(accPath, [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 副作用 |",
      "|---|---|---|---|---|---|---|---|---|",
      "| T1 | 装载并保存（会触发真实调度） | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | | | 触发外部动作 |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save | | | | |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov | | | | |",
      "",
    ].join("\n"));
    assert.equal((await runCli(dir, ["root"])).status, 0, "改表后重跑 root 更新基线");
    // 弄红 T1 命令（真跑必红）：旧「副作用」标注不得带来免跑或假通过
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo trunk-ok", "echo must-not-run"));
    assert.equal((await runCli(dir, ["root"])).status, 0, "再改表也要重跑 root 更新基线");
    const again = await runCli(dir, ["finish"]);
    assert.equal(again.status, 1, `副作用 case 必须重跑当前命令：${again.stdout}${again.stderr}`);
    const out = again.stdout + again.stderr;
    assert.match(out, /case T1（trunk）终态重跑未通过/);
    const t1 = runRecord(dir, "finish").results.find((x) => x.id === "T1");
    assert.match(t1.outputTail, /must-not-run/, "跑的是当前命令（输出尾部有 must-not-run），不是旧命令");
    assert.doesNotMatch(out, /沿用/, "任何输出都不得再出现「沿用旧通过记录」的标注");
    const record = runRecord(dir, "finish");
    assert.equal(record.terminal, "blocked-needs-user");
    assert.equal("reusedSideEffects" in record, false, "记录不再有副作用沿用字段");
    assertNoDeliveryDoc(dir, "未通过的终裁不产生完成证明文件（终态只落权威记录）");
    // 修复命令后重跑 root：finish 恢复绿（全部 case 重跑）
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo must-not-run", "echo trunk-ok"));
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 首裁就红的副作用 case 真跑并拦下（副作用列是声明，不是免跑金牌）
  const forced = makeFixture({
    coreOnly: true,
    acceptance: [
      "# 实机验收 case", "",
      SCOPE_SECTION, "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 副作用 |",
      "|---|---|---|---|---|---|---|---|---|",
      "| T1 | 首裁就红的外部动作 case | exit 1 | exit:0 | trunk | | | | 触发外部动作 |",
      "",
    ].join("\n"),
  });
  try {
    const r = await runCli(forced, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /case T1（trunk）终态重跑未通过/);
  } finally {
    fs.rmSync(forced, { recursive: true, force: true });
  }
});

test("root baseCommit：首次记录后修订重跑不前移；full finish 的范围核对用 baseCommit（旧记录回退 commit）", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const first = runRecord(dir, "root");
    assert.equal(first.baseCommit, first.commit, "首次 root：baseCommit = 当时 HEAD");
    // 提交任务根内的改动并重跑 root：commit 前进、baseCommit 不动
    fs.appendFileSync(path.join(dir, "test", "all.test.mjs"), 'console.log("more");\n');
    commitAll(dir, "in-root change");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const second = runRecord(dir, "root");
    assert.equal(second.baseCommit, first.baseCommit, "修订重跑不前移 baseCommit");
    assert.notEqual(second.commit, first.commit, "commit 更新到当前 HEAD");
    // 越界改动入库后：即使重跑 root 也不能把基线挪过它——finish 范围核对红
    fs.writeFileSync(path.join(dir, "out-of-root.txt"), "x");
    commitAll(dir, "out-of-root change");
    assert.equal((await runCli(dir, ["root"])).status, 0, "root 是静态检查，不核范围");
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0);
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /改动 ⊆ 任务根/);
    assert.match(out, /out-of-root\.txt/, "早期越界改动不因基线前移被隐藏");
    // 回退路径：手造旧版 root 记录（无 baseCommit、重算记录哈希保持自洽）→ 范围核对回退用 commit——
    // 取修订重跑后、越界提交前的原文：它的 commit 早于越界提交，核对区间仍含 out-of-root.txt，照样红
    const rec = JSON.parse(JSON.stringify(second));
    delete rec.baseCommit;
    rec.hash = crypto.createHash("sha256").update(JSON.stringify({ ...rec, hash: undefined })).digest("hex");
    fs.writeFileSync(runRecPath(dir, "root.json"), JSON.stringify(rec, null, 2));
    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /out-of-root\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneInputHash 新鲜度（共享测试临时环境逐轮）：交付内容变化 → finish 红、重跑 prune 恢复；仅提交同内容不触发；缺字段红；只改某份清单判据文字、编号不变同样转红；status 同口径报失效", async () => {
  const cardsDir = path.join(SKILL_ROOT, "cards");
  const cardFile = fs.readdirSync(cardsDir).find((f) => /^card-01-.*\.md$/.test(f));
  const cardPath = path.join(cardsDir, cardFile);
  const originalCard = fs.readFileSync(cardPath, "utf8");
  assert.notEqual(originalCard.replace(/。/, "，判据文字微调。"), originalCard, "测试临时环境前提：清单文件里有可替换的句号");
  const dir = makeFixture();
  try {
    await runRootAndPrune(dir);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    // status 与 finish 同口径：记录新鲜时 prune 报仍有效
    assert.match((await runCli(dir, ["status"])).stdout, /✓ prune：仍有效（.*prune 输入摘要未变）/);
    const pruneBefore = fs.readFileSync(runRecPath(dir, "prune.json"), "utf8");
    // 修改交付文件内容并提交：pruneInputHash 变化 → finish 红，提示先重跑 prune；status 列失效并指向同一条命令
    fs.appendFileSync(path.join(dir, "src", "guard.mjs"), "// 新增防护逻辑\n");
    commitAll(dir, "deliverable change");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /prune 输入新鲜（pruneInputHash）/);
    assert.match(out, /摘要不一致/);
    assert.match(out, /先重跑 tree-plant\.mjs prune 再 finish/);
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user", "prune 过期不得改写完成证明");
    assert.match((await runCli(dir, ["status"])).stdout, /✗ prune：已失效——prune 输入已变化（交付文件、findings、coverage 或检查清单与记录摘要不一致）。下一步：tree-plant\.mjs prune/);
    // 重跑 prune 恢复新鲜 → finish 绿
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0);
    assert.equal((await runCli(dir, ["finish"])).status, 0, "重跑 prune 后 finish 恢复绿");
    // 仅提交同内容（内容与 prune 时一致）：摘要一致 → finish 绿且 prune 记录未被改写，status 仍报有效
    const pruneMid = fs.readFileSync(runRecPath(dir, "prune.json"), "utf8");
    sh("git", ["add", "-A"], dir);
    sh("git", ["commit", "-qm", "no-op commit"], dir);
    assert.equal((await runCli(dir, ["finish"])).status, 0, "同内容提交不触发 prune 重跑");
    assert.equal(fs.readFileSync(runRecPath(dir, "prune.json"), "utf8"), pruneMid);
    assert.match((await runCli(dir, ["status"])).stdout, /✓ prune：仍有效（.*prune 输入摘要未变）/);
    // 缺字段：手造无 pruneInputHash 的 prune 记录（重算记录哈希保持自洽）→ 红并提示旧记录不迁移；status 点名缺字段
    const rec = JSON.parse(pruneMid);
    delete rec.pruneInputHash;
    rec.hash = crypto.createHash("sha256").update(JSON.stringify({ ...rec, hash: undefined })).digest("hex");
    fs.writeFileSync(runRecPath(dir, "prune.json"), JSON.stringify(rec, null, 2));
    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /prune 记录缺 pruneInputHash/);
    assert.match(r2.stdout + r2.stderr, /旧版记录不迁移/);
    assert.match((await runCli(dir, ["status"])).stdout, /✗ prune：已失效——prune 记录缺 pruneInputHash（旧版记录不迁移）。下一步：tree-plant\.mjs prune/);
    // —— 只改某份清单判据文字、编号不变 → finish 红，重跑 prune 后绿（原独立用例）——
    // 先恢复新鲜基线（上一轮把 prune 记录改成了缺字段），再换清单内容
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    // 只改判据文字（探针编号与「探针形态」小节结构不动）：probes 列表不变，清单内容变化必须让摘要变
    fs.writeFileSync(cardPath, originalCard.replace(/。/, "，判据文字微调。"));
    const r3 = await runCli(dir, ["finish"]);
    assert.equal(r3.status, 1);
    const out3 = r3.stdout + r3.stderr;
    assert.match(out3, /prune 输入新鲜（pruneInputHash）/);
    assert.match(out3, /检查清单/);
    assert.match(out3, /先重跑 tree-plant\.mjs prune 再 finish/);
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0, "重跑 prune 生成含新清单内容摘要的记录");
    assert.equal((await runCli(dir, ["finish"])).status, 0, "重跑 prune 后恢复绿");
  } finally {
    fs.writeFileSync(cardPath, originalCard);
    if (fs.readFileSync(cardPath, "utf8") !== originalCard) throw new Error("card-01 清单未还原，请手工核对");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("证据新鲜度分工：纯文档变化只要求重跑 root，prune 记录仍新鲜（不重跑 prune 即可 finish 绿）", async () => {
  const dir = makeFixture();
  try {
    await runRootAndPrune(dir);
    assert.equal((await runCli(dir, ["finish"])).status, 0);
    const pruneBefore = fs.readFileSync(runRecPath(dir, "prune.json"), "utf8");
    // 文档改动：finish 红并指向重跑 root（不是 prune）
    fs.appendFileSync(docsOf(dir, "api.md"), "\n补充接口说明\n");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /四文档在 root 通过后被修改/);
    assert.match(out, /重跑 tree-plant\.mjs root/);
    assert.match(out, /交付内容未变时无需重跑 prune/);
    // 红项分支不得改写完成证明：拒绝发生在写记录之前——finish.json 仍是上一通过轮的 delivered
    //（终态数据只在写记录时落盘，无 md 可陈旧，权威记录即证明本体）
    assert.equal(runRecord(dir, "finish").terminal, "delivered", "四文档哈希失配的拒绝发生在写记录之前：权威记录保持上一通过轮");
    // 重跑 root（baseCommit 不前移）后 finish 绿，prune 记录原样（纯文档变化不触发 prune）
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["finish"])).status, 0, "文档变化只要求 root；prune 记录仍新鲜");
    assert.equal(fs.readFileSync(runRecPath(dir, "prune.json"), "utf8"), pruneBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneInputHash 不含文档（6.0.0 结构性排除）：纯文档变化只要求重跑 root，不触发 prune；交付文件变化必须触发 prune", async () => {
  // 6.0.0 起四文档与完成证明在任务仓外——pruneInputHash 只覆盖任务根内交付文件，文档不进摘要是存放位置的
  // 结构性结果（不再需要逐路径排除逻辑）；本测试守接线：文档变化走 root 通道、交付文件变化走 prune 通道
  const dir = makeFixture();
  try {
    await runRootAndPrune(dir);
    const first = await runCli(dir, ["finish"]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const pruneBefore = fs.readFileSync(runRecPath(dir, "prune.json"), "utf8");
    // 文档改动（任务仓外）：finish 红指向重跑 root（不是 prune）；root 更新基线后 finish 绿且 prune 记录原样
    fs.appendFileSync(docsOf(dir, "api.md"), "\n补充接口说明\n");
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /四文档在 root 通过后被修改/);
    assert.doesNotMatch(r.stdout + r.stderr, /prune 输入新鲜（pruneInputHash）.* — .*不一致/, "文档不得进入 prune 摘要");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["finish"])).status, 0, "纯文档变化不触发 prune：不重跑 prune 即可 finish 绿");
    assert.equal(fs.readFileSync(runRecPath(dir, "prune.json"), "utf8"), pruneBefore);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "文档在任务仓外：改动不留仓库 diff");
    // 对照组：任务根内的交付文件（package.json）变化必须触发 prune
    fs.appendFileSync(path.join(dir, "package.json"), "\n");
    commitAll(dir, "deliverable change in repo");
    const r2 = await runCli(dir, ["finish"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /prune 输入新鲜（pruneInputHash）/);
    assert.match(r2.stdout + r2.stderr, /摘要不一致/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("验收修订留痕（M6）：root 重跑带 --revision 记原因；不带记「未注明」；完成证明列修订次数与原因；人工验收点随视图渲染", async () => {
  // 与「人工验收点」共用一条链：测试临时环境的用户可见结果清单带人工验收点行，同一份证明同时断言两节
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 关闭后零写入 | 文件系统状态 | F2 | B2 |",
      "| 关闭后的界面提示文案 | 界面 | F2 | 人工验收点：对照需求原句第 3 段核对文案与位置 |",
    ),
  });
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    fs.appendFileSync(docsOf(dir, "api.md"), "\n补充接口说明\n");
    const rev = await runCli(dir, ["root", "--revision", "补验收锚出处"]);
    assert.equal(rev.status, 0, rev.stdout + rev.stderr);
    assert.match(rev.stdout + rev.stderr, /已记验收修订（第 1 次，原因：补验收锚出处）/);
    fs.appendFileSync(docsOf(dir, "api.md"), "\n再补一行\n");
    const rev2 = await runCli(dir, ["root"]);
    assert.equal(rev2.status, 0);
    assert.match(rev2.stdout + rev2.stderr, /第 2 次，原因：未注明/);
    const entries = JSON.parse(fs.readFileSync(runRecPath(dir, "acceptance-revisions.json"), "utf8"));
    assert.equal(entries.length, 2);
    assert.equal(entries[0].reason, "补验收锚出处");
    // 完成证明携带修订清单：走到 finish（修订节只在 full 流程证明里；prune 输入不含文档，无需重跑 prune）
    writePruneInputs(dir);
    assert.equal((await runCli(dir, ["prune"])).status, 0);
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    const delivery = await renderDelivery(dir);
    assert.match(delivery, /## 验收修订/);
    assert.match(delivery, /- 修订 2 次（每次因改验收表或设计文档重跑 root 时留痕）/);
    // 人工验收点行只落证据不停等：完成证明列人工验收点一节，门禁不拦不停
    assert.equal(delivery.includes(
      "## 人工验收点（未执行，交用户核对）\n\n- 关闭后的界面提示文案——人工验收点：对照需求原句第 3 段核对文案与位置",
    ), true, "完成证明列人工验收点");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 无 mutation 的合法 findings 集（refuted / registered 形态）：覆盖校验表用——
 *  每轮 prune 不再顺带跑一次约 70ms 的杀死型变异段（变异段本身由真实冒烟测试承担） */
const LITE_FINDINGS = [
  { id: "P1", category: "card-01", finding: "写循环中 off 后仍写（复现命令未复现）", status: "refuted", reproCmd: "node probe/off-mid.mjs", evidence: "复现命令输出：未复现", severity: 2, reproCost: "一条探针约 0.3 秒" },
  { ...FINDINGS[1] },
  { ...FINDINGS[2] },
];

test("prune findings 校验表（共享测试临时环境逐轮）：处置分级、fixed 缺变异记录、自报证据、registered 三要素、refuted 缺 reproCmd、category 非法、pattern 无命中", async () => {
  const dir = makeFixture();
  try {
    const set = (findings) => {
      writeRunFile(dir, "prune-findings.json", findings);
      writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
    };
    const outOf = (r) => r.stdout + r.stderr;
    const checksOf = () => JSON.parse(fs.readFileSync(runRecPath(dir, "prune.json"), "utf8")).checks;

    // 处置分级（M5）——全字段 fixed 过（这一轮带合法 mutation：全文件唯一一次顺带跑真实变异段）
    set([FINDINGS[0]]);
    assert.equal((await runCli(dir, ["prune"])).status, 0, "全字段的 fixed 应过");
    // 逐字段缺失：一轮报全
    const { severity, reproCost, wave, ...bare } = FINDINGS[0];
    set([bare]);
    const r1 = await runCli(dir, ["prune"]);
    assert.equal(r1.status, 1);
    const out1 = outOf(r1);
    assert.match(out1, /severity 须是 1–4 的整数/);
    assert.match(out1, /缺 reproCost/);
    assert.match(out1, /fixed 须附 wave/);
    // severity 一级必须修、二级默认修：都没有登记出口；三、四级可登记——severity 4 的 registered 补齐即过
    const sev1 = { ...FINDINGS[2], severity: 1 };
    set([sev1]);
    const r2 = await runCli(dir, ["prune"]);
    assert.equal(r2.status, 1);
    assert.match(outOf(r2), /严重度一级（数据破坏\/静默放行\/安全）必须修——没有登记出口/);
    const sev2 = { ...FINDINGS[2], severity: 2 };
    set([sev2]);
    const r2b = await runCli(dir, ["prune"]);
    assert.equal(r2b.status, 1);
    assert.match(outOf(r2b), /严重度二级（主路径功能错）默认修——没有登记出口/);
    set([FINDINGS[2]]);
    assert.equal((await runCli(dir, ["prune"])).status, 0);

    // fixed 缺机器变异记录：恰一条红项（coverage 正常，不与别的问题叠加）
    const { mutation, ...noMutation } = FINDINGS[0];
    set([noMutation]);
    const rNoMut = await runCli(dir, ["prune"]);
    assert.equal(rNoMut.status, 1);
    assert.match(outOf(rNoMut), /P1: fixed 须附机器变异记录/);
    assert.equal(checksOf().length, 1);

    // 自报 mutationEvidence 文本不再被接受（回归：sv15 伪造自报证据，79 条测试仍绿）
    const selfReported = { ...FINDINGS[0], mutationEvidence: "摘掉修复后该探针转红（自报）" };
    delete selfReported.mutation;
    set([selfReported]);
    const rSelf = await runCli(dir, ["prune"]);
    assert.equal(rSelf.status, 1);
    assert.match(outOf(rSelf), /自报变异证据不再被接受/);
    assert.equal(checksOf().length, 1);

    // registered 三要素缺一各报一条（补齐即过由上面的 severity 4 轮承担，同一事实只留一行）
    const { reading, cost, counterexample, ...bareReg } = FINDINGS[2];
    set([bareReg]);
    const rReg = await runCli(dir, ["prune"]);
    assert.equal(rReg.status, 1);
    const outReg = outOf(rReg);
    assert.match(outReg, /P3: registered 是裁决请求——缺「选定读法」（reading）/);
    assert.match(outReg, /P3: registered 是裁决请求——缺「代价」（cost）/);
    assert.match(outReg, /P3: registered 是裁决请求——缺「反例」（counterexample）/);
    assert.equal(checksOf().length, 3, "三要素各报一条，一轮改完");

    // refuted 缺 reproCmd：完整文案逐字断言（旧断言只 match /reproCmd/）
    const { reproCmd, ...noRepro } = FINDINGS[1];
    set([noRepro]);
    const rRef = await runCli(dir, ["prune"]);
    assert.equal(rRef.status, 1);
    assert.match(outOf(rRef), /P2: refuted 须附 reproCmd（复现命令）/);
    assert.equal(checksOf().length, 1);

    // category 不在清单编号集合：对账不再叠报「没人认领」（checks 恰一条；refuted 形态免跑变异段）
    const oddCat = { id: "P9", category: "card-99", finding: "认领对账无法归清单", status: "refuted", reproCmd: "node probe/anywhere.mjs", evidence: "任意", severity: 2, reproCost: "一步" };
    set([oddCat]);
    const rOdd = await runCli(dir, ["prune"]);
    assert.equal(rOdd.status, 1);
    assert.match(outOf(rOdd), /不在清单编号集合/);
    assert.equal(checksOf().length, 1);

    // mutation pattern 无命中行：静态核对转红（真实复跑段由「变异体存活」「基线预检就不绿」守）
    const noHit = { ...FINDINGS[0], mutation: { file: "src/guard.mjs", pattern: "不存在的字符串标记" } };
    set([noHit]);
    const rHit = await runCli(dir, ["prune"]);
    assert.equal(rHit.status, 1);
    assert.match(outOf(rHit), /pattern 没有命中行/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("节点目标攻击（6.0.3）：root 缺 d1 记录红、降级登记可替代、登记结构错红、占位记录红（M2 内容核对）；core 单刀——trunk 核 d1、finish 缺 finish 记录照过且状态进 finish.json；full finish 缺 finish 记录红、降级后过且完成证明带攻击状态行", async () => {
  const full = makeFixture();
  try {
    fs.rmSync(path.join(runDirOf(full), "run", "goal-attack-d1.md"));
    const r1 = await runCli(full, ["root"]);
    assert.equal(r1.status, 1);
    const out1 = r1.stdout + r1.stderr;
    assert.match(out1, /节点目标攻击记录不在场/);
    assert.match(out1, /goal-attack-degraded\.json/);
    // 降级登记替代记录 → root 过
    writeRunFile(full, "goal-attack-degraded.json", [{ node: "d1", reason: "环境无会话读取工具" }]);
    assert.equal((await runCli(full, ["root"])).status, 0, "降级登记 d1 后 root 应过");
    // 登记结构错（node 非法）→ 红
    writeRunFile(full, "goal-attack-degraded.json", [{ node: "trunk", reason: "x" }]);
    const r2 = await runCli(full, ["root"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /每条登记须/);
    // 占位/一行记录过不了 M2 内容核对（门禁读内容，不核非空）
    writeRunFile(full, "goal-attack-degraded.json", []);
    fs.writeFileSync(path.join(runDirOf(full), "run", "goal-attack-d1.md"), "x\n");
    const r2b = await runCli(full, ["root"]);
    assert.equal(r2b.status, 1);
    assert.match(r2b.stdout + r2b.stderr, /报告缺「用户消息」/);
    assert.match(r2b.stdout + r2b.stderr, /判定：符合 \| 部分覆盖 \| 不符合/);
  } finally {
    fs.rmSync(full, { recursive: true, force: true });
  }

  const core = makeFixture({ coreOnly: true });
  try {
    // core 单刀：trunk 是第一道门禁，核 d1 记录（S3）
    fs.rmSync(path.join(runDirOf(core), "run", "goal-attack-d1.md"));
    const t1 = await runCli(core, ["trunk"]);
    assert.equal(t1.status, 1);
    assert.match(t1.stdout + t1.stderr, /D1 节点攻击记录在场（core 首道门禁核对）/);
    // 降级登记 d1 + 缺 finish 记录：core finish 照过（finish 节点不要求），状态进 finish.json 与结论行
    writeRunFile(core, "goal-attack-degraded.json", [{ node: "d1", reason: "环境无会话读取工具" }]);
    fs.rmSync(path.join(runDirOf(core), "run", "goal-attack-finish.md"));
    const f1 = await runCli(core, ["finish"]);
    assert.equal(f1.status, 0, `core finish 单刀（缺 finish 记录）应过：${f1.stdout}${f1.stderr}`);
    const rec = JSON.parse(fs.readFileSync(runRecPath(core, "finish.json"), "utf8"));
    assert.equal(rec.goalAttackStatus.d1, "degraded");
    assert.equal(rec.goalAttackStatus.finish, "not-required(core)");
    assert.match(f1.stdout, /节点目标攻击降级：d1/);
  } finally {
    fs.rmSync(core, { recursive: true, force: true });
  }

  // full finish 缺 finish 记录 → 红；降级登记后过且完成证明带攻击状态行（降级 ≠ 已执行）
  const full2 = makeFixture();
  try {
    assert.equal((await runCli(full2, ["root"])).status, 0, "root");
    await runRootAndPrune(full2);
    fs.rmSync(path.join(runDirOf(full2), "run", "goal-attack-finish.md"));
    const f2 = await runCli(full2, ["finish"]);
    assert.equal(f2.status, 1);
    assert.match(f2.stdout + f2.stderr, /goal-attack-finish\.md/);
    writeRunFile(full2, "goal-attack-degraded.json", [{ node: "finish", reason: "环境无会话读取工具" }]);
    const f3 = await runCli(full2, ["finish"]);
    assert.equal(f3.status, 0, `full finish 降级登记 finish 节点后应过：${f3.stdout}${f3.stderr}`);
    const delivery = await renderDelivery(full2);
    assert.match(delivery, /节点目标攻击：d1=已执行；finish=降级未执行/);
  } finally {
    fs.rmSync(full2, { recursive: true, force: true });
  }
});

test("攻击者落盘对账（M4）：severity 汇总改写红、攻击者报出的发现从 findings 消失红、一致时通过", async () => {
  const dir = makeFixture();
  try {
    const attacks = [
      { id: "A1", category: "card-01", finding: "攻击者报的二级", status: "refuted", reproCmd: "node probe/off-mid.mjs", evidence: "复现不成立的证据", severity: 2, reproCost: "一步" },
      { id: "A2", category: "card-01", finding: "攻击者报的三级登记", status: "registered", reason: "登记理由", reading: "选定读法", cost: "代价", counterexample: "反例", severity: 3, reproCost: "一步" },
    ];
    fs.mkdirSync(path.join(runDirOf(dir), "run", "prune-attacks"), { recursive: true });
    fs.writeFileSync(path.join(runDirOf(dir), "run", "prune-attacks", "card-01.json"), JSON.stringify(attacks));
    // findings 与落盘一致 → prune 过
    writeRunFile(dir, "prune-findings.json", attacks);
    writeRunFile(dir, "prune-coverage.json", coverageFor(attacks));
    assert.equal((await runCli(dir, ["prune"])).status, 0, "与落盘一致应过");
    // 汇总改写 severity → 红
    const rewritten = attacks.map((a) => (a.id === "A1" ? { ...a, severity: 3 } : a));
    writeRunFile(dir, "prune-findings.json", rewritten);
    writeRunFile(dir, "prune-coverage.json", coverageFor(rewritten));
    const r1 = await runCli(dir, ["prune"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /severity 与攻击者落盘不一致/);
    // 删发现 → 红
    writeRunFile(dir, "prune-findings.json", [attacks[1]]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([attacks[1]]));
    const r2 = await runCli(dir, ["prune"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /没有进 prune-findings\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("会话消息覆盖对账（S1）：登记 session 后门禁运行 cmd 逐条核对报告引用（不挑漏）；不登记不对账", async () => {
  const uuid1 = "11111111-2222-3333-4444-555555555555";
  const uuid2 = "66666666-7777-8888-9999-aabbccddeeff";
  const items = [
    { turn: 1, text: `第一条 <!--taiji:msg:${uuid1}-->` },
    { turn: 2, text: `第二条 <!--taiji:msg:${uuid2}-->` },
  ];
  const cmd = `node -e 'const id="{id}"; console.log(JSON.stringify({details:{items:${JSON.stringify(items)},count:${items.length}}}))'`;
  const record = (uuids) => [
    "# D1 攻击记录", "",
    "## 用户消息逐字引用",
    ...uuids.map((u) => `- <!--taiji:msg:${u}-->`), "",
    "## 用户目标独立复述", "（略）", "",
    "## 交付物逐项覆盖判定", "（略）", "",
    ...REDUCTION_REVIEW, "",
    "## 你会提出的问题", "（略）", "",
    "## 局限申报", "（略）", "",
    "判定：符合", "",
  ].join("\n");
  const dir = makeFixture({ config: { session: { id: "sess-1", cmd } } });
  try {
    // 只引用第一条（挑漏）→ 覆盖不全红
    fs.writeFileSync(path.join(runDirOf(dir), "run", "goal-attack-d1.md"), record([uuid1]));
    const r1 = await runCli(dir, ["root"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /用户消息覆盖不全/);
    // 两条都引用 → 过
    fs.writeFileSync(path.join(runDirOf(dir), "run", "goal-attack-d1.md"), record([uuid1, uuid2]));
    assert.equal((await runCli(dir, ["root"])).status, 0, "全量引用后 root 应过");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const dir2 = makeFixture();
  try {
    // 不登记 session：不做覆盖对账（只写第一条也过）
    fs.writeFileSync(path.join(runDirOf(dir2), "run", "goal-attack-d1.md"), record([uuid1]));
    assert.equal((await runCli(dir2, ["root"])).status, 0, "未登记 session 不做覆盖对账");
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// ---------- 删减表核对的接线（行核对矩阵在快速组；这里核 trunk / finish 读哪份文档、检查项怎么落记录） ----------

test("core 删减表接线：trunk 首道门禁与 finish 都核 acceptance.md「目标与边界」节内的两张删减表——trunk 通过后删掉小节或把保留行改成删除，finish 复核转红并点名", async () => {
  const dir = makeFixture({ coreOnly: true });
  try {
    const trunk = await runCli(dir, ["trunk"]);
    assert.equal(trunk.status, 0, trunk.stdout + trunk.stderr);
    const checks = runRecord(dir, "trunk").checks;
    for (const name of ["验收文档「目标与边界」节目标表在场", "验收文档「目标与边界」节含「功能与用例删减」小节", "验收文档「目标与边界」节含「实体删减」小节"]) {
      const c = checks.find((x) => x.name === `${name}（core 首道门禁核对）`);
      assert.ok(c, `trunk 记录应含「${name}（core 首道门禁核对）」；实际：${checks.map((x) => x.name).join("、")}`);
      assert.equal(c.pass, true, c.detail);
    }
    // trunk 通过后删掉小节：finish 复核转红（防 trunk 后删表），不写完成证明
    const acc = fs.readFileSync(docsOf(dir, "acceptance.md"), "utf8");
    fs.writeFileSync(docsOf(dir, "acceptance.md"), acc.replace(`${F_TABLE_SECTION}\n\n`, ""));
    const fin = await runCli(dir, ["finish"]);
    assert.equal(fin.status, 1);
    assert.match(fin.stdout + fin.stderr, /验收文档「目标与边界」节含「功能与用例删减」小节 — 按 templates\/acceptance\.md 补「### 功能与用例删减」/);
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assertNoDeliveryDoc(dir);
    // 小节补回、决策在 trunk 后被改（保留行改删除，G2 不再被承接）：finish 同样拦下，提示带 core 专有的出口
    const f2 = "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 保留 | 题目要求关闭彻底，无替代入口 |";
    assert.ok(acc.includes(f2), "测试临时环境应有 F2 保留行");
    fs.writeFileSync(docsOf(dir, "acceptance.md"), acc.replace(f2, "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 删除 | 本次不做 |"));
    const fin2 = await runCli(dir, ["finish"]);
    assert.equal(fin2.status, 1);
    assert.match(fin2.stdout + fin2.stderr, /目标被保留功能承接（G2） — .*在目标表「状态」列写「不在本次：<去向>」/);
    // 恢复原表：finish 过
    fs.writeFileSync(docsOf(dir, "acceptance.md"), acc);
    const ok = await runCli(dir, ["finish"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("删减表接线：full 流程漏跑 root 时 trunk 按 design.md 核删减表（不按 acceptance 报假红）；编号对照不把删减表自己定义的 F/E 编号当流程内部编号", async () => {
  // full 流程没有 root 记录（漏跑或记录损坏）：trunk 的「core 首道门禁核对」按流程档位读 design.md
  const noRoot = makeFixture();
  try {
    const r = await runCli(noRoot, ["trunk"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const names = runRecord(noRoot, "trunk").checks.map((c) => c.name);
    assert.ok(names.includes("设计文档含「功能与用例删减」小节（core 首道门禁核对）"), `full 无 root 时按 design 核：${names.join("、")}`);
    assert.ok(!names.some((n) => n.startsWith("验收文档")), "不按 acceptance「目标与边界」节报假红");
  } finally {
    fs.rmSync(noRoot, { recursive: true, force: true });
  }
  // 编号对照（full finish）：design 带 F/E 编号、没有流程内部编号、也没附「编号对照」小节——照过
  const plain = makeFixture({
    design: DESIGN
      .replace(ID_MAPPING_SECTION, "")
      .replace("| 路径别名 card-05/5c（大小写不敏感卷） | 任务仓不在此类卷上运行 | 否 | 任务迁到大小写不敏感卷时 |\n", ""),
  });
  try {
    await runRootAndPrune(plain);
    const fin = await runCli(plain, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    assert.equal(runRecord(plain, "finish").idProblems ?? undefined, undefined, "F/E 编号不触发编号对照红项");
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("进程组卫生：finish 撞上挂起 case 超时后，spawnSync 组里的残留进程被清掉（SIGTERM → 退出兜底 SIGKILL）", { timeout: 30_000 }, async () => {
  // 案例命令起一个不理会 SIGTERM 的后台 node 进程（每次运行唯一的标记时长当标识）并立刻退出：同步执行器（固定 1）
  // 超时杀的是直接子进程 sh，后台 node 是组内残留——spawnSyncGroup 的清理要覆盖它。
  // 这里证明的是退出兜底：宽限升级定时器（GRACE_MS，本测试档 200 毫秒）是 unref() 的，finish 很快退出走不到它；
  // 残留若是收到 SIGTERM 就退的 sleep，升级与兜底两段代码都证明不到。
  // T0 是真机 trunk case（finish 至少要一条 trunk case）；caseTimeoutMs 400 只作用于 case，
  // 测试套件用独立预算 testTimeoutMs，避免 suite 因 node 启动慢于 400ms 而替 case 背锅
  const backMs = markerMs(43.9);
  const frontMs = markerMs(43.9);
  const dir = makeFixture({
    realGit: true,
    realCommit: true, // 真实 CLI 的 finish 核清洁度：超时预算等配置改动须入库
    coreOnly: true,
    config: { caseConcurrency: 1, caseTimeoutMs: 150, testTimeoutMs: 600000 },
    acceptance: ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("C1", `mkdir -p .run && { node -e "process.on('SIGTERM',()=>{});setTimeout(()=>{},20000)" ${backMs} & echo $! > .run/bg.pid; }; echo started; sleep ${frontMs}`),
    ),
  });
  // 清理兜底只杀本测试自己的进程：后台 node 把 PID 写进文件，按精确 PID 清，不用可能误杀其他会话的 pkill
  const exactKill = () => {
    const pidFile = path.join(dir, ".run", "bg.pid");
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
    }
  };
  try {
    const startedAt = Date.now();
    const r = runCliReal(dir, ["finish"], { TP_GRACE_MS: "1000" });
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 1, "case 超时转红");
    assert.ok(elapsed < 15_000, `finish 应快速结束（耗时 ${elapsed}ms）`);
    // C1 真正执行到超时：exit=null（超时终止），T0 先行通过；红项点名 C1
    const record = runRecord(dir, "finish");
    const c1 = record.results.find((x) => x.id === "C1");
    const t0 = record.results.find((x) => x.id === "T0");
    assert.equal(c1.exit, null, "C1 应真正执行并因超时终止（exit null）");
    assert.equal(c1.pass, false);
    assert.equal(t0.pass, true, "真机 trunk case 先行通过");
    const problems = JSON.parse(fs.readFileSync(runRecPath(dir, "finish.problems.json"), "utf8")).problems;
    assert.match(problems.join("\n"), /case C1（leaf）终态重跑未通过/);
    assert.equal(record.terminal, "blocked-needs-user");
    // 组内残留是不理会 SIGTERM 的 node：它消失只能靠升级 SIGKILL 或退出兜底——
    // 等清理窗口过后按 PID 与进程表核对（命令行以本轮唯一标记结尾的 node 不该还在）
    const bgPid = Number(fs.readFileSync(path.join(dir, ".run", "bg.pid"), "utf8").trim());
    const psLines = () => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n");
    const nodeLeft = () => {
      let probe = null;
      try { process.kill(bgPid, 0); } catch (e) { probe = e.code; }
      return probe !== "ESRCH" || psLines().some((l) => l.trim().endsWith(String(backMs)));
    };
    const alive = (marker) => psLines().some((l) => l.trim() === marker);
    for (const deadline = Date.now() + 8000; (nodeLeft() || alive(`sleep ${frontMs}`)) && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    let bgProbe = null;
    try { process.kill(bgPid, 0); } catch (e) { bgProbe = e.code; }
    assert.equal(bgProbe, "ESRCH", "超时 case 的后台残留（不理会 SIGTERM 的 node）应被清掉");
    assert.equal(psLines().some((l) => l.trim().endsWith(String(backMs))), false, "进程表里不该再有命令行带本轮标记的 node 残留");
    assert.equal(alive(`sleep ${frontMs}`), false, "超时 case 的前台命令应被清掉");
  } finally {
    exactKill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 防假绿/防漂移探针（5.0.4）：替身与快照实现走样时这些用例必须转红 ----------

/** git 计数 shim 日志里的门禁调用（-c 前缀形态）与全部调用计数 */
const gitLogCallCount = () => (fs.existsSync(GIT_LOG) ? fs.readFileSync(GIT_LOG, "utf8").split("===\n").length - 1 : 0);

test("防漂移：跨调用不得复用旧 HEAD——提交推进后再次 root 的记录写新 HEAD（调用内快照缓存只活一次调用）", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const first = runRecord(dir, "root").commit;
    // 推进 HEAD（测试体提交走替身模型）后再跑 root：记录的 commit 必须前进、baseCommit 不动。
    // 实现若把 HEAD/statusAll 缓存活到下一次调用，这里会写出旧 HEAD（或范围基线错乱）而转红
    fs.appendFileSync(path.join(dir, "test", "all.test.mjs"), 'console.log("more");\n');
    commitAll(dir, "advance head");
    assert.equal((await runCli(dir, ["root"])).status, 0);
    const second = runRecord(dir, "root");
    assert.notEqual(second.commit, first, "第二次 root 的 HEAD 应推进");
    assert.equal(second.baseCommit, first, "baseCommit 钉住首次 root 不前移");
    // 具名运行与缺省运行共享同一替身模型：跨运行也不得互相复用缓存。
    // 先推进 HEAD（任务仓内提交——6.0.0 起运行配置在任务仓外，不再充当推进 HEAD 的提交），
    // 具名 root 必须看到新 HEAD 而不是上一次调用的快照
    fs.appendFileSync(path.join(dir, "test", "all.test.mjs"), 'console.log("more");\n');
    commitAll(dir, "advance head again");
    fs.mkdirSync(path.join(runDirOf(dir, "alpha"), "docs"), { recursive: true });
    fs.writeFileSync(path.join(runDirOf(dir, "alpha"), "tree-plant.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
    fs.writeFileSync(path.join(runDirOf(dir, "alpha"), "docs", "acceptance.md"), [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存（alpha） | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(runDirOf(dir, "alpha"), "docs", "design.md"), DESIGN);
    fs.writeFileSync(path.join(runDirOf(dir, "alpha"), "docs", "api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
    fs.writeFileSync(path.join(runDirOf(dir, "alpha"), "docs", "fact-check.md"), FACT_CHECK);
    seedGoalAttackRecords(dir, "alpha");
    const named = await runCli(dir, ["--run", "alpha", "root"]);
    assert.equal(named.status, 0, named.stdout + named.stderr);
    const namedRecord = JSON.parse(fs.readFileSync(path.join(runDirOf(dir, "alpha"), "run", "root.json"), "utf8"));
    assert.notEqual(namedRecord.commit, second.commit, "具名运行的 HEAD 也随提交推进（不得复用上一次调用的快照）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("防漂移：base==HEAD 时不得跳过工作区 status——任务根外的未跟踪文件照常越界转红", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    assert.equal((await runCli(dir, ["trunk"])).status, 0);
    // 工作区只有一个未跟踪文件（无新提交：base == HEAD）：范围核对必须仍然跑工作区口径
    fs.writeFileSync(path.join(dir, "stray-out.txt"), "x");
    const t = await runCli(dir, ["trunk"]);
    assert.equal(t.status, 1, "base==HEAD 且工作区有越界未跟踪文件时 trunk 应红");
    assert.match(t.stdout + t.stderr, /stray-out\.txt/);
    assert.match(t.stdout + t.stderr, /改动 ⊆ 任务根/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("防漂移：merge 带入的上游文件不得进范围核对（进了就红）——上游提交在任务根外、合并后枝门禁仍绿", async () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal((await runCli(dir, args)).status, 0, args.join(" "));
    const base = runRecord(dir, "root").commit;
    // 上游分支在任务根外（README.md）提交并合并：范围核对按 first-parent 只认主线
    sh("git", ["checkout", "-qb", "upstream-drift"], dir);
    fs.writeFileSync(path.join(dir, "README.md"), "# upstream\n");
    commitAll(dir, "upstream commit");
    sh("git", ["checkout", "-q", "main"], dir);
    fs.writeFileSync(path.join(dir, "src", "drift.mjs"), "x\n");
    commitAll(dir, "branch work");
    assert.equal(sh("git", ["merge", "--no-ff", "--no-edit", "-m", "merge upstream", "upstream-drift"], dir).status, 0);
    const b = await runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(b.status, 0, `合并上游后枝门禁应绿（README 不进范围核对）：${b.stdout}${b.stderr}`);
    assert.equal(base.length, 40);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("防漂移：普通 status 与 untracked-all 两种口径不得互相合并替代——有工作区条目时两口径各取一次，干净时复用只取一次", async () => {
  const dirty = makeFixture({ coreOnly: true });
  const clean = makeFixture({ coreOnly: true });
  const statusCalls = (facade, since) => facade.calls.slice(since).filter((a) => a.some((x) => x === "status")).map((a) => a.filter((x) => x !== "-c" && x !== "core.quotePath=false"));
  try {
    const cleanFacade = FIXTURES.get(clean).facade;
    const cleanMark = cleanFacade.calls.length;
    assert.equal((await runCli(clean, ["finish"])).status, 0, "干净工作区的 core finish 应绿");
    // statusAll 无工作区条目 → 清洁度复用，不再取普通 status：整个 finish 只取 untracked-all 口径。
    // 6.3.0 起 finish 清洁度进场/收尾各检一次（case 跑完作废快照，收尾重新取以捕获运行期残留），
    // 所以全绿 core finish = 恰两次 untracked-all、零次普通 status（普通 status 只在有条目时才取）。
    const cleanStatus = statusCalls(cleanFacade, cleanMark);
    assert.deepEqual(cleanStatus, [["status", "--porcelain=v2", "--branch", "--untracked-files=all"], ["status", "--porcelain=v2", "--branch", "--untracked-files=all"]],
      `statusAll 无条目时应只取 untracked-all 口径（进场+收尾各一次）：${JSON.stringify(cleanStatus)}`);

    const dirtyFacade = FIXTURES.get(dirty).facade;
    const dirtyMark = dirtyFacade.calls.length;
    fs.writeFileSync(path.join(dirty, "test", "stray.txt"), "x");
    assert.equal((await runCli(dirty, ["finish"])).status, 1, "任务根内的未提交残留应拦下");
    // statusAll 有条目 → 清洁度单独取普通 status：两种口径各一次（合并成一种即为漂移）
    const dirtyStatus = statusCalls(dirtyFacade, dirtyMark);
    const allMode = dirtyStatus.filter((a) => a.includes("--untracked-files=all"));
    const plainMode = dirtyStatus.filter((a) => !a.includes("--untracked-files=all") && a.includes("--porcelain"));
    assert.equal(allMode.length >= 1, true, `范围核对取 untracked-all 口径：${JSON.stringify(dirtyStatus)}`);
    assert.equal(plainMode.length >= 1, true, `statusAll 有条目时清洁度单独取普通 status：${JSON.stringify(dirtyStatus)}`);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("防漂移：替身对未知 git 命令与未知参数立即抛错（禁默认返绿/返干净）", async () => {
  const dir = makeFixture();
  try {
    const facade = FIXTURES.get(dir).facade;
    assert.throws(() => facade.run(["show", "HEAD"]), /不支持的 git 子命令/, "未建模的子命令必须抛");
    assert.throws(() => facade.run(["status", "--porcelain", "--unknown-flag"]), /status 不支持的参数/, "status 的未知参数必须抛");
    assert.throws(() => facade.run(["log", "--format=%H", "HEAD"]), /log/, "log 形态不完整必须抛");
    assert.throws(() => facade.run(["diff", "--quiet"]), /diff --quiet 不建模/, "diff --quiet 不在替身建模内");
    assert.throws(() => facade.run(["rev-parse", "HEAD~3"]), /rev-parse 不支持的参数/, "rev-parse 只支持已建模形态");
    // 门禁在进程内调用替身：未知命令的抛错会让门禁调用本身失败（测试红），绝不会静默当成「干净仓」放行
    assert.equal((await runCli(dir, ["root"])).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("防漂移：类型化失败不得改变退出码契约——usage 与未知命令进程内同样退出码 2（不是 1）", async () => {
  const dir = makeFixture();
  try {
    const usage = await runCli(dir, ["no-such-command"]);
    assert.equal(usage.status, 2, "未知命令退出码 2（typed failure 不得折算成 1）");
    assert.match(usage.stderr, /用法：tree-plant\.mjs/);
    const explain = await runCli(dir, ["explain", "nope"]);
    assert.equal(explain.status, 1, "explain 未知契约退出码 1");
    // 真实 CLI 的 exit 2 契约由「旧命令拒绝」承担；这里钉进程内同款
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("防漂移：预算清点——真实 git ≤ 40 次门禁子进程恰 15 个（本文件全部测试跑完后结算）", () => {
  const gitCalls = gitLogCallCount();
  if (process.env.TREE_PLANT_COUNTS) console.error(`[counts] git=${gitCalls} gateSubprocess=${gateSubprocessCount}`);
  // 6.0.0 预算放宽的依据：每次真实 CLI 调用多一次 branch --show-current（运行身份解析）+ 迁移场景的
  // 分支解析（detached/非 git 拒绝各一次）；假 git fixture 的全部门禁 git 调用不进此预算
  assert.ok(gitCalls <= 40, `真实 git 调用数 ${gitCalls} 应 ≤ 40（含建仓/fast-import/真实门禁/acceptance case/运行身份解析）`);
  assert.equal(gateSubprocessCount, 15, `门禁子进程（runCliReal + 显式 spawn）应为 15：#1 root/prune/finish 3 + 入口失败代表 5 + usage/旧命令 3 + SIGTERM 1 + 进程组卫生 1 + detached/非 git 拒绝 2`);
});

// ---------- caseRunner 并发透传：对象形态 out.json 的 concurrency 进并发记录与 timing；冲突守卫 ----------
test("caseRunner 并发透传（共享测试临时环境逐轮）：运行器回报的 concurrency 进 timing 记录；caseRunner 配非 1 caseConcurrency 入口报错不静默降级", async () => {
  const dir = makeFixture({ config: { caseRunner: "node .run/runner-stub.mjs" } });
  try {
    // 桩运行器：读 --cases 案清单，全部判过并按并行运行器契约回报对象形态 out.json
    // （.run/ 在 .gitignore 内，桩不算任务根在途文件）
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "runner-stub.mjs"), [
      'import fs from "node:fs";',
      'const argv = process.argv;',
      'const inPath = argv[argv.indexOf("--cases") + 1];',
      'const outPath = argv[argv.indexOf("--out") + 1];',
      'const rows = JSON.parse(fs.readFileSync(inPath, "utf8"))',
      '  .map((r) => ({ id: r.id, exit: 0, ms: 1, stdout: (r.verdicts ?? [])',
      '    .filter((v) => v.startsWith("contains:")).map((v) => v.slice(9)).join(" ") }));',
      'fs.writeFileSync(outPath, JSON.stringify({',
      '  concurrency: { mode: "runner-parallel", cap: 2, lanes: { S: { cases: 1 }, P: { cases: 0 } } },',
      '  cases: rows,',
      '}));',
    ].join("\n"));
    assert.equal((await runCli(dir, ["root"])).status, 0, "root");
    const r = await runCli(dir, ["trunk"]);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 0, `trunk 应通过：${out}`);
    assert.match(out, /caseRunner：node \.run\/runner-stub\.mjs/);
    const timing = JSON.parse(fs.readFileSync(runRecPath(dir, "timing-trunk.json"), "utf8"));
    assert.equal(timing.mode, "runner-parallel");   // 并发记录透传，不再钉死 runner/cap:1
    assert.equal(timing.cap, 2);
    assert.equal(timing.caseMs.length, 1);          // 桩回报的逐案行被采信

    // 冲突守卫：caseRunner 只支持并发度固定 1，其余取值入口报错
    fs.writeFileSync(configPath(dir), JSON.stringify({
      subagentRoles: { deepReview: "review-tier" },
      caseRunner: "node .run/runner-stub.mjs",
      caseConcurrency: 2,
    }, null, 2));
    const conflict = await runCli(dir, ["trunk"]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stdout + conflict.stderr, /caseRunner 与 caseConcurrency 冲突/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6.3.0 Cheap-First：短路零执行、{changed} 空集短路、{baseCommit}、prune 阶段一资源键串行、timing-history ──

test("Cheap-First（6.3.0）：trunk / branch / prune / finish 的静态层红即短路——类型检查、测试套件、改动相关单测、实机 case、变异复跑零执行；记录标 stoppedAtLayer，未执行的层与 case 在记录里标「未执行」而非缺位", async () => {
  // trunk：范围越界（L1）→ 类型检查与测试套件用会写标记文件的命令，标记不存在 = 未执行
  const trunk = makeFixture();
  try {
    assert.equal((await runCli(trunk, ["root"])).status, 0);
    fs.writeFileSync(path.join(trunk, "outside-root.txt"), "x");
    fs.writeFileSync(configPath(trunk), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "none", testCommand: "touch .run/ran-suite", typecheckCommand: "touch .run/ran-typecheck" }, null, 2));
    const r = await runCli(trunk, ["trunk"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(trunk, ".run", "ran-suite")), false, "L1 短路：测试套件未执行");
    assert.equal(fs.existsSync(path.join(trunk, ".run", "ran-typecheck")), false, "L1 短路：类型检查未执行");
    const rec = runRecord(trunk, "trunk");
    assert.equal(rec.stoppedAtLayer, "L1-static");
    assert.equal(rec.checks.find((c) => c.name === "TDD 测试套件绿").detail, "未执行（已短路）");
    assert.equal(rec.checks.find((c) => c.name === "trunk case 全绿").detail, "未执行（已短路）");
    assert.match(r.stderr, /L1-static 层红，已短路：未执行 类型检查绿 \/ TDD 测试套件绿 \/ trunk case 全绿/);
  } finally {
    fs.rmSync(trunk, { recursive: true, force: true });
  }
  // trunk：类型检查红（L2）→ 测试套件与 case 不执行
  const trunk2 = makeFixture();
  try {
    assert.equal((await runCli(trunk2, ["root"])).status, 0);
    fs.writeFileSync(configPath(trunk2), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "none", testCommand: "touch .run/ran-suite", typecheckCommand: "node -e \"process.exit(1)\"" }, null, 2));
    const r = await runCli(trunk2, ["trunk"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(trunk2, ".run", "ran-suite")), false, "L2 短路：测试套件未执行");
    assert.equal(runRecord(trunk2, "trunk").stoppedAtLayer, "L2-typecheck");
    assert.match(r.stderr, /L2-typecheck 层红，已短路：未执行 TDD 测试套件绿 \/ trunk case 全绿/);
  } finally {
    fs.rmSync(trunk2, { recursive: true, force: true });
  }
  // branch：范围越界（L1）→ 关联单测与 case 不执行；关联单测红（L2）→ case 不执行
  const br = makeFixture();
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal((await runCli(br, args)).status, 0);
    fs.writeFileSync(path.join(br, "outside-root.txt"), "x");
    const rScope = await runCli(br, ["branch", "--name", "save"]);
    assert.equal(rScope.status, 1);
    assert.equal(runRecord(br, "branch-save").stoppedAtLayer, "L1-static");
    assert.equal(runRecord(br, "branch-save").checks.find((c) => c.name === "改动相关单测绿").detail, "未执行（已短路）");
    fs.rmSync(path.join(br, "outside-root.txt"));
    fs.writeFileSync(configPath(br), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "node -e \"process.exit(1)\"" }, null, 2));
    const rRel = await runCli(br, ["branch", "--name", "save"]);
    assert.equal(rRel.status, 1);
    assert.equal(runRecord(br, "branch-save").stoppedAtLayer, "L2-related-tests");
    assert.equal(runRecord(br, "branch-save").checks.find((c) => c.name === "枝 case 绿").detail, "未执行（已短路）");
    assert.match(rRel.stderr, /L2-related-tests 层红/);
  } finally {
    fs.rmSync(br, { recursive: true, force: true });
  }
  // prune：findings 静态错 → 变异复跑不执行（探针写标记证明未跑）
  const pr = makeFixture();
  try {
    fs.writeFileSync(path.join(pr, "probe", "marker.mjs"), 'import fs from "node:fs"; fs.mkdirSync(".run", { recursive: true }); fs.writeFileSync(".run/mutation-ran", "1"); console.log("guard-ok");\n');
    const bad = { ...FINDINGS[0], reproCmd: "node probe/marker.mjs", severity: 99 };
    writeRunFile(pr, "prune-findings.json", [bad]);
    writeRunFile(pr, "prune-coverage.json", coverageFor([bad]));
    const r = await runCli(pr, ["prune"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(pr, ".run", "mutation-ran")), false, "静态红：变异复跑（含基线预检）未执行");
    const rec = runRecord(pr, "prune");
    assert.equal(rec.stoppedAtLayer, "L1-static");
    assert.equal(rec.mutations, undefined, "未执行变异不写 mutations 字段");
    assert.match(r.stderr, /静态层红 \d+ 条，已短路：未执行变异复跑/);
  } finally {
    fs.rmSync(pr, { recursive: true, force: true });
  }
  // prune：探针覆盖不齐（原排在变异之后）现在先于变异短路
  const pr2 = makeFixture();
  try {
    fs.writeFileSync(path.join(pr2, "probe", "marker.mjs"), 'import fs from "node:fs"; fs.mkdirSync(".run", { recursive: true }); fs.writeFileSync(".run/mutation-ran", "1"); console.log("guard-ok");\n');
    const f = { ...FINDINGS[0], reproCmd: "node probe/marker.mjs" };
    writeRunFile(pr2, "prune-findings.json", [f]);
    writeRunFile(pr2, "prune-coverage.json", { probes: [] });
    const r = await runCli(pr2, ["prune"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(pr2, ".run", "mutation-ran")), false, "覆盖核对先于变异：覆盖红即不跑变异");
    assert.equal(runRecord(pr2, "prune").stoppedAtLayer, "L1-static");
  } finally {
    fs.rmSync(pr2, { recursive: true, force: true });
  }
});

test("Cheap-First（6.3.0）：finish 静态层红（文档哈希 / 范围 / 清洁度 / 节点攻击 / 文档引用）在类型检查、测试套件、实机 case 之前短路；记录保留全部层判定位与 goalAttack/docRef/id 问题清单", async () => {
  const dir = makeFixture();
  try {
    await runRootAndPrune(dir);
    for (const args of [["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"]]) assert.equal((await runCli(dir, args)).status, 0);
    // 范围越界：任务根外新增文件并提交
    fs.writeFileSync(path.join(dir, "outside-root.txt"), "x");
    commitAll(dir, "outside");
    fs.writeFileSync(configPath(dir), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "none", testCommand: "touch .run/ran-suite", typecheckCommand: "touch .run/ran-typecheck" }, null, 2));
    const r = await runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(dir, ".run", "ran-suite")), false, "L1 短路：测试套件未执行");
    assert.equal(fs.existsSync(path.join(dir, ".run", "ran-typecheck")), false, "L1 短路：类型检查未执行");
    const rec = runRecord(dir, "finish");
    assert.equal(rec.stoppedAtLayer, "L1-static");
    assert.equal(rec.checks.find((c) => c.name === "改动 ⊆ 任务根").pass, false);
    assert.equal(rec.checks.find((c) => c.name === "类型检查绿").detail, "未执行（已短路）");
    assert.equal(rec.checks.find((c) => c.name === "测试套件绿").detail, "未执行（已短路）");
    assert.equal(rec.results.length > 0 && rec.results.every((x) => x.notRun === true), true, "全部 case 标 notRun");
    assert.equal(rec.terminal, "blocked-needs-user");
    assert.match(r.stderr, /L1-static 层红，已短路：未执行类型检查、测试套件与实机 case/);
    assert.match(r.stderr, /终态只落 .*finish\.json（权威完成记录，terminal=blocked-needs-user）/);
    assertNoDeliveryDoc(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 类型检查红（L2）→ 测试套件与 case 不执行
  const d2 = makeFixture();
  try {
    await runRootAndPrune(d2);
    for (const args of [["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"]]) assert.equal((await runCli(d2, args)).status, 0);
    fs.writeFileSync(configPath(d2), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "none", testCommand: "touch .run/ran-suite", typecheckCommand: "node -e \"process.exit(1)\"" }, null, 2));
    const r = await runCli(d2, ["finish"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(d2, ".run", "ran-suite")), false, "L2 短路：测试套件未执行");
    assert.equal(runRecord(d2, "finish").stoppedAtLayer, "L2-typecheck");
    assert.match(r.stderr, /L2-typecheck 层红，已短路：未执行测试套件与实机 case/);
  } finally {
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test("改动相关单测（6.3.0）：{changed} 零改动时框架层短路不 spawn（命令与裸跑在 argv 上不可区分，子进程无法自判）；{baseCommit} 展开为枝基线 commit；非零改动时 {changed} 仍展开为文件清单", async () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal((await runCli(dir, args)).status, 0);
    // 零改动 + {changed}：短路，不执行命令（命令会写标记）
    fs.writeFileSync(configPath(dir), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "mkdir -p .run && touch .run/related-ran {changed}" }, null, 2));
    const zero = await runCli(dir, ["branch", "--name", "save"]);
    assert.equal(zero.status, 0, zero.stdout + zero.stderr);
    assert.equal(fs.existsSync(path.join(dir, ".run", "related-ran")), false, "零改动：框架短路，命令未执行");
    const rec = runRecord(dir, "branch-save");
    assert.equal(rec.related.cmd, "mkdir -p .run && touch .run/related-ran {changed}（0 changed files, skipped）");
    assert.equal(rec.checks.find((c) => c.name === "改动相关单测（零改动短路）").pass, true);
    // 有改动 + {changed}：展开为文件清单（任务根 src/ 下的改动）
    fs.writeFileSync(path.join(dir, "src", "guard.mjs"), "// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_ON = true; // touched\n");
    const changed = await runCli(dir, ["branch", "--name", "save"]);
    assert.equal(changed.status, 0, changed.stdout + changed.stderr);
    assert.equal(fs.existsSync(path.join(dir, ".run", "related-ran")), true, "有改动：命令执行");
    assert.match(runRecord(dir, "branch-save").related.cmd, /'src\/guard\.mjs'/);
    // {baseCommit}：展开为 trunk 记录的 commit
    const trunkCommit = runRecord(dir, "trunk").commit;
    fs.writeFileSync(configPath(dir), JSON.stringify({ ...DEEP_REVIEW, relatedTestCommand: "mkdir -p .run && echo base={baseCommit} > .run/base-commit.txt" }, null, 2));
    assert.equal((await runCli(dir, ["branch", "--name", "save"])).status, 0);
    assert.equal(fs.readFileSync(path.join(dir, ".run", "base-commit.txt"), "utf8").trim(), `base=${trunkCommit}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 阶段一基线预检（6.3.0）：同 resourceKey 的发现串行、不同 resourceKey 并行——资源键随发现透传到 runConcurrent", async () => {
  const dir = makeFixture();
  try {
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(dir, "src", `guard-${i}.mjs`), `// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_${i} = true;\n`);
    }
    fs.writeFileSync(configPath(dir), JSON.stringify({ ...DEEP_REVIEW, testCommand: "node test/all.test.mjs", caseConcurrency: 4 }, null, 2));
    // 两条共享端口键 port-a 的基线：同一时刻只允许一条在临界区（用非递归 mkdir 当锁，抢不到就写 overlap 标记）
    for (const i of [1, 2]) {
      fs.writeFileSync(path.join(dir, "probe", `k${i}.mjs`),
        'import fs from "node:fs";\n'
        + `const guard = fs.readFileSync("src/guard-${i}.mjs", "utf8");\n`
        + 'if (!guard.includes("GUARD-CHECK")) { console.error("mutated"); process.exit(1); }\n'
        + 'fs.mkdirSync(".run", { recursive: true });\n'
        + 'try { fs.mkdirSync(".run/port-a-lock"); } catch (e) { if (e.code === "EEXIST") { fs.writeFileSync(".run/port-a-overlap", "overlapped"); process.exit(0); } else throw e; }\n'
        + 'const spin = Date.now(); while (Date.now() - spin < 60) {}\n'
        + 'fs.rmdirSync(".run/port-a-lock"); console.log("guard-ok");\n');
    }
    const shared = [1, 2].map((i) => ({ ...FINDINGS[0], id: `P${i}`, reproCmd: `node probe/k${i}.mjs`, mutation: { file: `src/guard-${i}.mjs`, pattern: "GUARD-CHECK" }, resourceKey: "port-a" }));
    writeRunFile(dir, "prune-findings.json", shared);
    writeRunFile(dir, "prune-coverage.json", coverageFor(shared));
    const r = await runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.2" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(path.join(dir, ".run", "port-a-overlap")), false, "同 resourceKey 的基线预检串行：临界区无重叠");
    assert.equal(runRecord(dir, "prune").mutations.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("耗时账本（6.3.0）：每道门禁运行（含失败与短路轮）向运行目录 run/timing-history.jsonl 追加一行，stoppedAtLayer 与记录一致，breakdown 按层分解且未执行的层为 null；timing-<阶段>.json 兼容保留", async () => {
  const dir = makeFixture();
  try {
    assert.equal((await runCli(dir, ["root"])).status, 0);
    fs.writeFileSync(path.join(dir, "outside-root.txt"), "x");
    const r = await runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    const hist = fs.readFileSync(runRecPath(dir, "timing-history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(hist.map((h) => h.phase), ["root", "trunk"], "两次运行两行，顺序追加");
    assert.equal(hist[0].pass, true);
    assert.equal(hist[0].stoppedAtLayer, null);
    assert.equal(hist[1].pass, false);
    assert.equal(hist[1].stoppedAtLayer, "L1-static");
    assert.equal(typeof hist[1].breakdown.staticMs, "number");
    assert.equal(hist[1].breakdown.typecheckMs, null, "未执行的层为 null");
    assert.equal(hist[1].breakdown.casesMs, null);
    assert.equal(typeof hist[1].totalMs, "number");
    for (const key of ["staticMs", "typecheckMs", "testSuiteMs", "relatedMs", "casesMs", "mutationMs", "goalAttackMs"]) assert.ok(key in hist[1].breakdown, `breakdown 含 ${key}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 跑完的轮：casesMs / testSuiteMs 为数，timing-trunk.json 仍在
  const d2 = makeFixture();
  try {
    assert.equal((await runCli(d2, ["trunk"])).status, 0);
    const hist = fs.readFileSync(runRecPath(d2, "timing-history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const trunk = hist.find((h) => h.phase === "trunk");
    assert.equal(trunk.pass, true);
    assert.equal(trunk.stoppedAtLayer, null);
    assert.equal(typeof trunk.breakdown.casesMs, "number");
    assert.equal(typeof trunk.breakdown.testSuiteMs, "number");
    assert.equal(fs.existsSync(runRecPath(d2, "timing-trunk.json")), true, "timing-<阶段>.json 兼容保留");
  } finally {
    fs.rmSync(d2, { recursive: true, force: true });
  }
});
