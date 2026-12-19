// tree-plant 验收探针共享件：真实临时 git 仓库夹具 + 真实 CLI 驱动 + 可定位断言。
// 技能目录名单一来源 = scripts/tests/tree-plant-skill-dir.mjs（SKILL_DIR），探针不写第二份目录名。
// 探针只新建/写入 scripts/probes/tree-plant/ 与系统临时目录，不触碰仓库稳定版与 .zcode/。
// 路径模型（6.0.0）：四文档、运行配置与全部运行产物在全局运行目录
// <TP_HOME>/<仓库目录名>/<分支名>/<slug>-<日期>/（TP_HOME 指向本探针进程的临时目录）；
// 任务仓零污染：夹具只写代码与 .gitignore（.run/ 是 case 命令的临时区）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SKILL_DIR } from "../../tests/tree-plant-skill-dir.mjs";

export { SKILL_DIR };

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const SKILL_ROOT = path.join(REPO, "skills/self/dev-workflow", SKILL_DIR);
export const CLI = path.join(SKILL_ROOT, "tree-plant.mjs");

// 全局运行目录隔离：TP_HOME 指向本探针进程的临时目录（进程退出即清），CLI 子进程经环境继承
export const TP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-probe-home-"));
process.env.TP_HOME = TP_HOME;
process.on("exit", () => fs.rmSync(TP_HOME, { recursive: true, force: true }));

/** 测试缺省运行名：runCli 在 args 未带 --run 时自动注入 */
const RUN = "probe";

const { runDirFor } = await import(pathToFileURL(CLI).href);

/** 运行目录：<TP_HOME>/<仓库目录名>/<分支>/<slug>-<日期>（与 CLI 的解析同一段代码） */
export function runDirOf(dir, runName = RUN, branch = null) {
  let b = branch;
  if (b === null) {
    const r = sh("git", ["branch", "--show-current"], dir);
    b = (r.stdout || "").trim() || "main";
  }
  return runDirFor({ repoDir: dir, branch: b, runName, home: TP_HOME });
}

// ---------- 探针断言：失败即抛出（可定位信息），脚本顶层 catch 后非零退出 ----------

export function check(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

export function checkEq(actual, expected, message) {
  const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (actual !== expected && !deepEqual(actual, expected)) {
    throw new Error(`断言失败：${message}——期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

export function checkMatch(text, re, message) {
  if (!re.test(text)) {
    throw new Error(`断言失败：${message}——输出不含 /${re.source}/；输出片段：${String(text).slice(0, 600)}`);
  }
}

export function checkNoMatch(text, re, message) {
  if (re.test(text)) {
    throw new Error(`断言失败：${message}——输出不应含 /${re.source}/；命中片段：${String(text).match(new RegExp(re.source))?.[0]}`);
  }
}

// ---------- 真实 CLI / git 驱动 ----------

export function sh(cmd, args, cwd, env) {
  return spawnSync(cmd, args, { encoding: "utf8", cwd, timeout: 120_000, ...(env ? { env: { ...process.env, ...env } } : {}) });
}

export function runCli(dir, args, env) {
  const hasRun = args.includes("--run") || (env && env.TP_RUN) || process.env.TP_RUN;
  return sh(process.execPath, [CLI, ...(hasRun ? args : ["--run", RUN, ...args])], dir, env);
}

/** 用另一份技能目录副本驱动 CLI（R1 晋升演练、F4 清单变化演练专用；副本来自 SKILL_DIR 解析的真实目录） */
export function runCliWith(cliPath, dir, args, env) {
  const hasRun = args.includes("--run") || (env && env.TP_RUN) || process.env.TP_RUN;
  return sh(process.execPath, [cliPath, ...(hasRun ? args : ["--run", RUN, ...args])], dir, env);
}

export function git(args, cwd) {
  return sh("git", args, cwd);
}

export function commitAll(dir, msg) {
  sh("git", ["add", "-A"], dir);
  const r = sh("git", ["commit", "-qm", msg], dir);
  // 6.0.0 起文档与运行产物在任务仓外，「仅提交同内容」场景（no-op commit）可能没有可提交内容：
  // nothing to commit 视为提交成功（工作区与 HEAD 一致正是该场景的前提）；中文 locale 的 git 输出
  // 是「无文件要提交」，英文形态匹配不到（实机实证：zh_CN git 下 no-op 探针腿全红），两种形态都认
  if (r.status !== 0 && !/nothing to commit|no changes added to commit|无文件要提交|无变更要提交/.test(r.stderr + r.stdout)) {
    throw new Error(`git commit 失败：${r.stderr}`);
  }
}

// ---------- 夹具文档（形态对照 skills/self/dev-workflow/<SKILL_DIR>/templates/） ----------

/** 方案对比小节：保护范围来源是必答列 */
export const PLAN_SECTION = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |",
  "|---|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |",
].join("\n");

/** 开关与状态转移小节（七列表）；rows 传单行字符串数组 */
export function switchSection(...rows) {
  return ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

export const SWITCH_SECTION = switchSection(
  "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
  "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
  "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
);

export const ID_MAPPING_SECTION = [
  "### 编号对照", "",
  "| 编号 | 含义 |",
  "|---|---|",
  "| card-05 | 缺陷检查清单 5：特殊文件与环境形态（修剪阶段的对抗检查清单） |",
  "| card-05/5c | 缺陷检查清单 5 的检查项 5c：大小写不敏感卷 |",
].join("\n");

/** 功能与用例删减小节（八列表）：三行覆盖两张目标，F3 是删除行——与开关小节里「关态不做自动捕获」的登记取舍呼应 */
export const F_TABLE_SECTION = [
  "### 功能与用例删减", "",
  "| 编号 | 功能或用例 | 题目提及 | 对应目标 | 删了会怎样 | 替代路径 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|",
  "| F1 | 显式保存命令 | 否 | G1 | 用户得手工复制粘贴记忆 | 无 | 保留 | 核心诉求本身，无别的功能承接 |",
  "| F2 | 关闭开关 | 否 | G2 | 关不掉，关闭后继续写入 | 无 | 保留 | 题目要求关闭彻底，无替代入口 |",
  "| F3 | 关闭态自动捕获 | 否 | G1 | 无影响 | F1 | 删除 | 关态不做自动捕获，取舍见开关与状态转移表 |",
].join("\n");

/** 实体删减小节（九列表）：E3 只被已删的 F3 需要，跟着删 */
export const E_TABLE_SECTION = [
  "### 实体删减", "",
  "| 编号 | 实体 | 形态 | 来源 | 存在理由 | 删了会怎样 | 可合并到 | 决策 | 理由 |",
  "|---|---|---|---|---|---|---|---|---|---|",
  "| E1 | 记忆条目 | 领域概念 | 新增 | G1,F1 | 无处存放记忆 | 无 | 保留 | 核心对象 |",
  "| E2 | enabled 配置键 | 实现载体 | 新增 | G2,F2 | 关闭开关没有落点 | 无 | 保留 | 关闭彻底的承载物 |",
  "| E3 | 捕获规则表 | 领域概念 | 新增 | F3 | 无影响 | 无 | 删除 | 只被已删的关态自动捕获需要 |",
].join("\n");

export const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
  "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
  "|---|---|---|---|---|---|---|",
  "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
  "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
  "",
  // 位置同 templates/design.md：目标清单之后、适用性表之前；实体删减在方案对比之后、开关小节之前
  F_TABLE_SECTION, "",
  "### 适用性表", "",
  "| 问 | 答 | 证据 |",
  "|---|---|---|",
  "| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 需求原句：晋升时删除稳定目录 |",
  "| ② 有没有并发或共享状态？ | 有 | 需求原句：多端同时保存 |",
  "| ③ 有没有不可信输入或外部进程输出？ | 有 | 需求原句：导入外部便签文件 |",
  "",
  "### 用户可见结果清单", "",
  "| 可见结果 | 形态 | 功能 | case/人工验收点 |",
  "|---|---|---|---|---|",
  "| 保存成功输出 | 命令输出 | F1 | T1 |",
  "| 关闭后零写入 | 文件系统状态 | F2 | B2 |",
  "",
  PLAN_SECTION, "",
  E_TABLE_SECTION, "",
  SWITCH_SECTION, "",
  "## 验收是什么", "本次重点：真实宿主装载与保存往返、关闭彻底性、不重复注入。",
  "验收判据 = acceptance.md 的实机 case 全绿。", "",
  "## 树形拆分", "",
  "任务根：", "- docs/", "- test/", "- package.json", "- src/", "",
  "禁改路径：", "- .agents/", "",
  "| 枝名 | 目标 | 功能 | 依赖 | case |",
  "|---|---|---|---|---|",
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
  "| 路径别名 card-05/5c（大小写不敏感卷） | 任务仓不在此类卷上运行 | 否 | 任务迁到大小写不敏感卷时 |",
  "",
  ID_MAPPING_SECTION,
].join("\n");

export const FACT_CHECK = [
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

export const API_DOC = "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n";

/** core 流程的「目标与边界」节：目标表 + 两张删减表（编号与 DESIGN 一致——同一份 D1 攻击记录样例对 full 与 core 两种测试临时环境都成立）。
 *  core 没有 design.md，trunk 与 finish 从这里核删减表 */
export const SCOPE_SECTION = [
  "## 目标与边界（core 流程的范围清单）", "",
  "| 编号 | 目标 | 来源/验收 | 状态 |",
  "|---|---|---|---|",
  "| G1 | 显式保存 | 用户原话：显式保存 / T1、B1 覆盖 | 本次覆盖 |",
  "| G2 | 关闭彻底 | 用户原话：关闭彻底 / B2 覆盖 | 本次覆盖 |",
  "",
  F_TABLE_SECTION, "",
  E_TABLE_SECTION, "",
].join("\n");

/** 验收表：标题 + 「目标与边界」节 + case 表（叶名按关联列随意，finish 不读枝表）。core 的测试临时环境只写 acceptance.md；
 *  full 的测试临时环境带着这一节不影响 full 的核对（full 的删减表核 design.md） */
export function acceptanceTable(rows, header) {
  return ["# 实机验收 case", "", SCOPE_SECTION, "", header ?? "| 编号 | 场景 | 命令 | 预期 | 关联 |", "|---|---|---|---|---|", ...rows, ""].join("\n");
}

/** core 流程缺省验收表：T1 主干 + B1/B2 枝 */

export const DEFAULT_ACCEPTANCE = acceptanceTable([
  "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
  "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
  "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
]);

/** 与一份发现文件自洽的全量覆盖（绿基线），探针全集按九份清单当前真实编号解析 */
export const CARD_PROBES = {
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

export function rec(key, fields) {
  const [card, probe] = key.split("/");
  return { card, probe, outcome: "clean", refs: [], note: "探针已执行，未发现缺陷", ...fields };
}

export function fullCoverage(overrides = {}) {
  return Object.entries(CARD_PROBES).flatMap(([card, probes]) => probes.map((probe) => rec(`${card}/${probe}`, overrides[`${card}/${probe}`])));
}

export function coverageFor(findings, overrides = {}) {
  const claims = {};
  for (const f of findings) {
    const probe = CARD_PROBES[f.category]?.[0];
    if (!probe) continue;
    const key = `${f.category}/${probe}`;
    claims[key] = { outcome: "finding", refs: [...(claims[key]?.refs ?? []), f.id], note: "该探针报出了这条发现" };
  }
  return fullCoverage({ ...claims, ...overrides });
}

export const FINDINGS = [
  { id: "P1", category: "card-01", finding: "写循环中 off 后仍写", status: "fixed", reproCmd: "node probe/off-mid.mjs", evidence: "修复+回归", mutation: { file: "src/guard.mjs", pattern: "GUARD-CHECK" }, severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1, resourceKey: "fs" },
  { id: "P2", category: "card-03", finding: "并发竞态申报", status: "refuted", reproCmd: "node probe/race.mjs", evidence: "复现命令输出：未复现", severity: 3, reproCost: "并发 3 客户端约 2 分钟" },
  { id: "P3", category: "card-05", finding: "极端环境登记", status: "registered", reason: "触发条件极端且后果有界", reading: "宽读法：受保护对象按物理枚举", cost: "恢复多一次复制", counterexample: "实验命令自己删运行前文件时无法恢复", severity: 4, reproCost: "构造极端环境约 10 分钟" },
];

// ---------- 夹具仓库 ----------

/** 真实临时 git 仓库。
 *  coreOnly: 只写 acceptance.md（core 流程最小交付面）；否则写四文档（full 流程）。
 *  config: 并入运行配置 tree-plant.json（subagentRoles.deepReview 必配）。
 *  6.0.0 路径模型：配置与四文档写全局运行目录（branch 取 git 当前分支），任务仓零污染 */
/** 节点目标攻击记录的测试夹具样例（形态同 scripts/tests/tree-plant-v1.test.mjs 的 GOAL_ATTACK_SAMPLE，
 *  覆盖本夹具两张删减表的全部 F/E 编号）：6.0.3 起 finish/root 强校验 d1 攻击记录在场，
 *  探针夹具不播种则所有 finish 路径探针在 L1 短路（存量断裂，与完成证明权威化无关）。 */
const GOAL_ATTACK_SAMPLE = [
  "# 节点目标攻击记录（测试临时环境样例）", "",
  "## 用户消息逐字引用", "（略）", "",
  "## 用户目标独立复述", "（略）", "",
  "## 交付物逐项覆盖判定", "（略）", "",
  "### 删减复核", "",
  "| 编号 | 判定 | 理由 |",
  "|---|---|---|",
  "| F1 | 支持 | 与目标表 F1 对应行一致 |",
  "| F2 | 支持 | 与目标表 F2 对应行一致 |",
  "| F3 | 支持 | 与目标表 F3 对应行一致 |",
  "| E1 | 支持 | 与目标表 E1 对应行一致 |",
  "| E2 | 支持 | 与目标表 E2 对应行一致 |",
  "| E3 | 支持 | 与目标表 E3 对应行一致 |", "",
  "## 你会提出的问题", "（略）", "",
  "## 局限申报", "（略）", "",
  "判定：符合", "",
].join("\n");

export function makeFixture({ design, factCheck, api, acceptance, noTestEntry = false, tsFile = false, typecheckCmd = null, config = {}, mutationTargets = 0, coreOnly = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-probe-"));
  sh("git", ["init", "-q"], dir);
  sh("git", ["config", "user.email", "probe@t"], dir);
  sh("git", ["config", "user.name", "probe"], dir);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  const cfg = { subagentRoles: { deepReview: "review-tier" }, ...config };
  if (typecheckCmd) cfg.typecheckCommand = typecheckCmd;
  const runDir = runDirOf(dir);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "tree-plant.json"), JSON.stringify(cfg, null, 2));
  fs.mkdirSync(path.join(runDir, "run"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "run", "goal-attack-d1.md"), GOAL_ATTACK_SAMPLE);
  fs.writeFileSync(path.join(runDir, "run", "goal-attack-finish.md"), GOAL_ATTACK_SAMPLE);
  const docs = path.join(runDir, "docs");
  fs.mkdirSync(docs, { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "probe"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "guard.mjs"), "// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_ON = true;\n");
  fs.writeFileSync(
    path.join(dir, "probe", "off-mid.mjs"),
    'import fs from "node:fs";\n'
    + 'const guard = fs.readFileSync("src/guard.mjs", "utf8");\n'
    + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); } else { console.error("guard missing: protection mutated away"); process.exit(1); }\n',
  );
  fs.writeFileSync(
    path.join(dir, "probe", "race.mjs"),
    'console.log("no race");\n',
  );
  for (let i = 1; i <= mutationTargets; i++) {
    fs.writeFileSync(path.join(dir, "src", `guard-${i}.mjs`), `// 修复后的保护检查：保存前核对开关状态 GUARD-CHECK\nexport const GUARD_${i} = true;\n`);
    fs.writeFileSync(
      path.join(dir, "probe", `k${i}.mjs`),
      'import fs from "node:fs";\n'
      + `const guard = fs.readFileSync("src/guard-${i}.mjs", "utf8");\n`
      + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); } else { console.error("guard missing: protection mutated away"); process.exit(1); }\n',
    );
  }
  if (tsFile) {
    fs.mkdirSync(path.join(dir, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/core/x.ts"), "export const x: number = 1;\n");
  }
  if (!noTestEntry) {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "probe-fixture", scripts: { test: "node test/all.test.mjs" } }, null, 2));
  }
  fs.writeFileSync(path.join(docs, "acceptance.md"), acceptance ?? DEFAULT_ACCEPTANCE);
  if (!coreOnly) {
    fs.writeFileSync(path.join(docs, "design.md"), design ?? DESIGN);
    fs.writeFileSync(path.join(docs, "api.md"), api ?? API_DOC);
    fs.writeFileSync(path.join(docs, "fact-check.md"), factCheck ?? FACT_CHECK);
  }
  sh("git", ["add", "-A"], dir);
  sh("git", ["commit", "-qm", "fixture"], dir);
  return dir;
}

export function rmFixture(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** 写运行目录 run/ 下的文件（修剪输入、降级登记等） */
export function writeRunFile(dir, name, body) {
  fs.mkdirSync(path.join(runDirOf(dir), "run"), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(dir), "run", name), typeof body === "string" ? body : JSON.stringify(body));
}

export function writePruneInputs(dir, findings = FINDINGS) {
  writeRunFile(dir, "prune-findings.json", findings);
  writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
}

export function runRecord(dir, phase) {
  return JSON.parse(fs.readFileSync(path.join(runDirOf(dir), "run", `${phase}.json`), "utf8"));
}

export function readText(dir, ...segs) {
  return fs.readFileSync(path.join(dir, ...segs), "utf8");
}

/** 读运行目录 docs/ 下的文档（6.0.0：四文档与完成证明存运行目录） */
export function readDoc(dir, name) {
  return fs.readFileSync(path.join(runDirOf(dir), "docs", name), "utf8");
}

/** 修剪输入摘要重算记录哈希（手造旧版记录用，与门禁 writeRun 同口径） */
export function rehashRecord(body) {
  const copy = JSON.parse(JSON.stringify(body));
  copy.hash = crypto.createHash("sha256").update(JSON.stringify({ ...copy, hash: undefined })).digest("hex");
  return copy;
}

/** full finish 最小前置：root → 写修剪输入 → prune */
export function runRootAndPrune(dir, env) {
  const r1 = runCli(dir, ["root"], env);
  if (r1.status !== 0) throw new Error(`root 应通过：${r1.stdout}${r1.stderr}`);
  writePruneInputs(dir);
  const r2 = runCli(dir, ["prune"], env);
  if (r2.status !== 0) throw new Error(`prune 应通过：${r2.stdout}${r2.stderr}`);
}

/** case 命令的先后标记：向 .run/seq 追加 start-<标记>/end-<标记>（时间重叠判定用） */
export function seqCmd(mark, body = "") {
  return `mkdir -p .run && echo start-${mark} >> .run/seq && ${body} && echo end-${mark} >> .run/seq`;
}

export function seqLines(dir) {
  return readText(dir, ".run", "seq").trim().split("\n");
}

/** 每个探针脚本的主流程包装：成功打印 PASS <编号> 退出 0；失败打印可定位信息非零退出 */
export function probeMain(caseId, fn) {
  (async () => {
    try {
      await fn();
      console.log(`PASS ${caseId}`);
      process.exit(0);
    } catch (e) {
      console.error(`FAIL ${caseId}: ${e?.stack ?? e}`);
      process.exit(1);
    }
  })();
}
