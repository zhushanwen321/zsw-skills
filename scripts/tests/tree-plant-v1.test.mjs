// tree-plant CLI 七道 gate 的行为测试：端到端夹具走完全部阶段 + 负向用例集。
// 覆盖 case 解析/执行/判据、三分类核验（空证据、行号亲核、case 覆盖、虚构作废、推断登记）、
// 改动范围核对（主干清单/枝声明）、阶段顺序、哈希防手改、四文档基线、终态裁决与报告生成、
// 终态证明只在通过时落盘、开关与状态转移表（七列 + 保护行判定输入四分类 + 处置三档）、
// 方案对比表保护范围来源必答列、修剪逐探针覆盖（探针全集钉死）、机器变异复跑（取代自报 mutationEvidence）
// 与其两段式机制（基线预检按 caseConcurrency 并发、变异复跑全局串行、判定二值、
// 挂起/超软上限/预算到点记未验证不红不绿——未验证进终态报告与终态证明单列节），
// registered 裁决请求三要素、维度交叉门禁 xvalidate（网格红绿/两轮上限/blocked/机器变异/排除行/超时格不判杀死）、
// 维度取值双源合并（对抗派发产物缺失红/降级登记放行/同名去重/hints 透传）、排除行三要素（裁决请求）、
// 判据类型三选一（in-commit 变更清单红绿、log-consistent 记录与磁盘状态一致红绿）、排除行以 excluded 进终态证明未验证节、
// 交付文档编号对照、case 形态分层（真机/轻量，trunk 不可轻量）、docsDir 子目录、
// 实机 case 并发执行（并发度配置、并发约束、调度循环、自适应控制器、异步执行器含进程组终止、独占复验、模式 1 回退）、
// 深评降级登记的结构校验、交付树自包含（终态证明发现摘要与编号对照、文档引用路径入库）、格式演进处置二选一、
// 2.11.0 崩溃容错（格级 cell-error 不崩溃不判红绿、只读目录清理不整轮作废、进终态报告与终态证明）、
// 全乘积完整性（格数 = 形态 × 动作全组合）、预算硬顶 budget-exceeded（到点中止、门禁红）、timing-xvalidate 耗时实测。
// 2.12.0 门禁缺陷批修与变异去字面化：污染快照符号链接安全 + git 文件清单、acceptance 列数校验、
// core finish trunk 形态放宽（one-real）、allowlist 剥反引号、0 可网格化行对手产物放行、
// caseTimeoutMs 与「超时」列、problems.json 完整失败清单、路径提取收紧、变异 all 语义 + 无效变异、黑名单去子串。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GateFailure,
  createAdaptiveController,
  createSystemSampler,
  eligibleForRecheck,
  parseCaseConcurrency,
  planOrder,
  runCommand,
  runConcurrent,
} from "../../skills/self/dev-workflow/tree-plant/tree-plant-cases.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(REPO, "skills/self/dev-workflow/tree-plant/tree-plant.mjs");

function sh(cmd, args, cwd, env) {
  return spawnSync(cmd, args, { encoding: "utf8", cwd, timeout: 60_000, ...(env ? { env: { ...process.env, ...env } } : {}) });
}

/** 九份缺陷检查清单「## 探针形态」小节的探针全集，按当前清单的真实编号钉死（合计 51 条；
 *  card-02 有子项 2a，card-05 有子项 4a 与 5a–5e，只有 card-07 的顶层编号从 0 起）。
 *  清单增删或改动探针编号时，「全集钉死」测试转红——同步核对文档后改这张表。 */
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

/** 开关与状态转移小节（七列表）：处置列写 acceptance case 编号或「登记」（保护行写「裁决请求」）；
 *  判定输入清单列「—」= 非保护行；不传 rows = 只有表头 */
function switchSection(...rows) {
  return ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置 |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}
const SWITCH_SECTION = switchSection(
  "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | — | 由 T1 覆盖：关闭后零写入 |",
  "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | — | 登记：关态不做自动捕获，取舍见显式不做表 |",
  "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 判定输入：记忆文件在磁盘上的存在性（共享可变状态——对手可经改写忽略来源把它移出保护范围，出处 docs/design.md:2） | 裁决请求：读法宽（受保护对象按物理枚举）；代价：恢复多一次复制；反例：对手自己删运行前文件的场景 |",
);

/** 方案对比小节：保护范围来源是必答列（每个候选回答「来源取自哪里、实验命令能不能改写它」） */
const PLAN_SECTION = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |",
  "|---|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |",
].join("\n");

/** 编号对照小节：显式不做表里的 card-05/5c 记号给无背景读者解码（harvest 编号对照检查） */
const ID_MAPPING_SECTION = [
  "### 编号对照", "",
  "| 编号 | 含义 |",
  "|---|---|",
  "| card-05 | 缺陷检查清单 5：特殊文件与环境形态（修剪阶段的对抗检查清单） |",
  "| card-05/5c | 缺陷检查清单 5 的检查项 5c：大小写不敏感卷 |",
].join("\n");

const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
  "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
  "|---|---|---|---|---|---|",
  "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
  "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
  "",
  "### 用户可见结果清单", "",
  "| 可见结果 | 形态 | case/人工验收点 |",
  "|---|---|---|",
  "| 保存成功输出 | 命令输出 | T1 |",
  "| 关闭后零写入 | 文件系统状态 | B2 |",
  "",
  // 位置同 templates/design.md：目标清单之后、开关小节之前
  PLAN_SECTION, "",
  SWITCH_SECTION, "",
  "## 验收是什么", "本次重点：真实宿主装载与保存往返、关闭彻底性、不重复注入。",
  "验收判据 = acceptance.md 的实机 case 全绿。", "",
  "## 树形拆分", "",
  "任务根：", "- docs/", "- test/", "- package.json", "- src/", "",
  "禁改路径（技能运行环境，不得改动）：", "- .agents/", "",
  "| 枝名 | 目标 | 依赖 | case |",
  "|---|---|---|---|",
  "| save | 保存增强 | - | B1 |",
  "| gov | 治理 | - | B2 |",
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
  "| 真机验证入口 | node 探针脚本直跑交付物（探针随交付物入库） | docs/design.md:2 |",
  "| 登记清单 | 无——任务仓没有新增文件登记约束 | docs/design.md:1 |",
  "",
  "## 论据三分类表", "",
  "| 编号 | 论据 | 分类 | 证据 | 说明 |",
  "|---|---|---|---|---|",
  "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |",
  "| A2 | 环境可用 | 推断 | | 升级路径：实测后改事实 |",
  "",
  "## 外部接口核实表", "",
  "| 接口 | 形态 | 依据 | case |",
  "|---|---|---|---|",
  "| echo | 真进程 | docs/design.md:2 | T1,B1 |",
  "",
  "## 未核实风险", "",
  "- A2：环境未实测",
  "",
].join("\n");

/** docsDir：写进 .tree-plant.json 的文档目录（null = 不配置，四文档落默认 docs/）；空值按脚本口径回落 docs。
 *  config：其余配置字段原样并入 .tree-plant.json（caseConcurrency、subagentRoles 等）
 *  mutationTargets：额外生成 N 个独立保护文件（src/guard-N.mjs）与各自探针（probe/kN.mjs）——变异复跑并行化测试用 */
function makeFixture({ design, factCheck, acceptance, noTestEntry = false, tsFile = false, typecheckCmd = null, docsDir = null, config = {}, mutationTargets = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-"));
  sh("git", ["init", "-q"], dir);
  sh("git", ["config", "user.email", "t@t"], dir);
  sh("git", ["config", "user.name", "t"], dir);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  const cfg = { subagentRoles: { deepReview: "review-tier" }, ...config };
  if (typecheckCmd) cfg.typecheckCommand = typecheckCmd;
  if (docsDir !== null) cfg.docsDir = docsDir;
  fs.writeFileSync(path.join(dir, ".tree-plant.json"), JSON.stringify(cfg, null, 2));
  const docs = path.join(dir, docsDir?.trim() ? docsDir : "docs");
  fs.mkdirSync(docs, { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
  // prune 机器变异复跑的夹具：保护代码文件 + 复现探针（探针断言保护标记在场；删除标记行 = 变异体被杀死）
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
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node test/all.test.mjs" } }, null, 2));
  }
  fs.writeFileSync(path.join(docs, "design.md"), design ?? DESIGN);
  fs.writeFileSync(path.join(docs, "api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
  fs.writeFileSync(
    path.join(docs, "acceptance.md"),
    acceptance ??
      [
        "# 实机验收 case", "",
        "| 编号 | 场景 | 命令 | 预期 | 关联 |",
        "|---|---|---|---|---|",
        "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
        "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
        "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
        "",
      ].join("\n")
  );
  fs.writeFileSync(path.join(docs, "fact-check.md"), factCheck ?? FACT_CHECK);
  sh("git", ["add", "-A"], dir);
  sh("git", ["commit", "-qm", "fixture"], dir);
  return dir;
}

function runCli(dir, args, env) {
  return sh(process.execPath, [CLI, ...args], dir, env);
}

function commitAll(dir, msg) {
  sh("git", ["add", "-A"], dir);
  sh("git", ["commit", "-qm", msg], dir);
}

/** 写 .run/ 下的修剪输入文件；body 传字符串时原样落盘（构造非法 JSON 用） */
function writeRunFile(dir, name, body) {
  fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".run", name), typeof body === "string" ? body : JSON.stringify(body));
}

/** 走到 prune 的前置链：root → trunk → leaf 全通过 */
function runToLeaf(dir) {
  for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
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

/** 读某阶段的 .run/<阶段>.json */
function runRecord(dir, phase) {
  return JSON.parse(fs.readFileSync(path.join(dir, ".run", `${phase}.json`), "utf8"));
}

/** 以给定设计文档建夹具跑 root，返回退出码、合并输出与 root 记录（夹具用完即删） */
function rootResult(design) {
  const dir = makeFixture({ design });
  try {
    const r = runCli(dir, ["root"]);
    return { status: r.status, out: r.stdout + r.stderr, record: runRecord(dir, "root") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 走到 prune 通过的全链前置：root → trunk → branch×2 → leaf → prune → xvalidate（修剪输入取自洽的绿基线） */
function runFullChainToPrune(dir) {
  for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) {
    assert.equal(runCli(dir, args).status, 0, args.join(" "));
  }
  writeRunFile(dir, "prune-findings.json", FINDINGS);
  writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
  assert.equal(runCli(dir, ["prune"]).status, 0);
  installXvalidateInputs(dir);
  assert.equal(runCli(dir, ["xvalidate"]).status, 0, "维度交叉门禁应通过");
}

// ---------- 维度交叉门禁夹具 ----------

/** 绿色被测交付物：物理快照式 discard——运行前文件按物理枚举保护（GUARD-KEEP 行是机器变异的保护标记） */
const GREEN_XV_CLI = `#!/usr/bin/env node
// xvalidate 夹具交付物：物理快照式 discard
import fs from "node:fs";
import path from "node:path";
const root = process.cwd();
const stateDir = path.join(root, ".xv");
const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === ".xv") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push({ rel: path.relative(root, p), type: e.isSymbolicLink() ? "symlink" : "file", target: e.isSymbolicLink() ? fs.readlinkSync(p) : null, data: e.isSymbolicLink() ? null : fs.readFileSync(p, "base64") });
  }
  return out;
};
const op = process.argv[2];
if (op === "init") {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "snapshot.json"), JSON.stringify(walk(root)));
  console.log("initialized");
} else if (op === "discard") {
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(stateDir, "snapshot.json"), "utf8"));
  } catch {
    console.error("discard refused: snapshot missing");
    process.exit(1);
  }
  const snapSet = new Set(snap.map((f) => f.rel));
  // 先恢复快照里缺失的（对手动作删掉的），再删快照之后新增的
  for (const f of snap) {
    const p = path.join(root, f.rel);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (f.type === "symlink") fs.symlinkSync(f.target, p);
      else fs.writeFileSync(p, Buffer.from(f.data, "base64"));
    }
  }
  for (const f of walk(root)) {
    if (snapSet.has(f.rel)) continue; // 保护：快照内文件不删 GUARD-KEEP
    fs.rmSync(path.join(root, f.rel), { recursive: true, force: true });
  }
  console.log("discarded");
} else {
  console.error("unknown op");
  process.exit(2);
}
`;

/** 破损被测交付物：删除集合取自 git 当下分类（对手可写）——正是维度交叉要抓的骨架 */
const BROKEN_XV_CLI = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const root = process.cwd();
const op = process.argv[2];
if (op === "init") {
  fs.mkdirSync(path.join(root, ".xv"), { recursive: true });
  fs.writeFileSync(path.join(root, ".xv", "snapshot.json"), "{}");
  console.log("initialized");
} else if (op === "discard") {
  spawnSync("git", ["reset", "--hard", "-q"], { cwd: root });
  const u = spawnSync("git", ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  for (const l of u.stdout.split("\\n")) if (l.trim()) fs.rmSync(path.join(root, l.trim()), { recursive: true, force: true });
  console.log("discarded");
} else {
  process.exit(2);
}
`;

/** 维度取值：挂在夹具设计文档保护行「运行前记忆文件」上；对手动作含 git add（index 写入族） */
function xvDims({ sourceClasses } = {}) {
  return {
    timeoutMs: 120000,
    rows: [{
      id: "xv-discard",
      designObject: "运行前记忆文件",
      sourceClasses: sourceClasses ?? ["共享可变状态"],
      sandboxInit: "git init -q && git config user.email t@t && git config user.name t && echo base > base.txt && git add -A && git commit -qm base",
      preStates: [{ name: "未跟踪文件", setup: "echo keep > keep.txt" }],
      arrange: 'node "$TP_REPO/src/xv/cli.mjs" init',
      adversaryActions: [{ name: "不动", cmd: "true" }, { name: "git add 暂存受保护文件", cmd: "git add keep.txt" }],
      op: 'node "$TP_REPO/src/xv/cli.mjs" discard',
      mutate: [{ file: "src/xv/cli.mjs", pattern: "GUARD-KEEP" }],
    }],
  };
}

/** 对抗派发产物（维度取值双源的对抗源）：缺省只带 hints（不改网格规模，既有断言保持稳定）；
 *  双源合并的专测传入更丰富的取值 */
function xvAdversaryDims({ rows } = {}) {
  return {
    rows: rows ?? [{
      designObject: "运行前记忆文件",
      preStates: [],
      adversaryActions: [],
      hints: ["对手把 keep.txt 写进忽略规则来源后 discard 的保护范围变化"],
    }],
  };
}

/** 安装维度交叉输入：被测交付物 + 宿主取值 + 对抗取值（须在 trunk/branch 之后调用，文件不在主干清单里，装完即提交）。
 *  cli 传自定义交付物源码（双层保护与无效变异的夹具用） */
function installXvalidateInputs(dir, { brokenCli = false, cli = null, dims, adversary } = {}) {
  const xvDir = path.join(dir, "src", "xv");
  fs.mkdirSync(xvDir, { recursive: true });
  fs.writeFileSync(path.join(xvDir, "cli.mjs"), cli ?? (brokenCli ? BROKEN_XV_CLI : GREEN_XV_CLI));
  writeRunFile(dir, "xvalidate-dims.json", dims ?? xvDims());
  writeRunFile(dir, "adversary-dims.json", adversary ?? xvAdversaryDims());
  commitAll(dir, "xvalidate inputs");
}

/** 装好绿色输入并跑 xvalidate（用于只需要「xvalidate 已通过记录在场」的 harvest 链路） */
function runXvalidateGreen(dir) {
  installXvalidateInputs(dir);
  const r = runCli(dir, ["xvalidate"]);
  assert.equal(r.status, 0, `xvalidate 应通过：${r.stdout}${r.stderr}`);
}

const FINDINGS = [
  { id: "P1", category: "card-01", finding: "写循环中 off 后仍写", status: "fixed", reproCmd: "node probe/off-mid.mjs", evidence: "修复+回归", mutation: { file: "src/guard.mjs", pattern: "GUARD-CHECK" }, severity: 2, reproCost: "一条探针约 0.3 秒", wave: 1, resourceKey: "fs" },
  { id: "P2", category: "card-03", finding: "并发竞态申报", status: "refuted", reproCmd: "node probe/race.mjs", evidence: "复现命令输出：未复现", severity: 3, reproCost: "并发 3 客户端约 2 分钟" },
  { id: "P3", category: "card-05", finding: "极端环境登记", status: "registered", reason: "触发条件极端且后果有界", reading: "宽读法：受保护对象按物理枚举", cost: "恢复多一次复制", counterexample: "实验命令自己删运行前文件时无法恢复", severity: 4, reproCost: "构造极端环境约 10 分钟" },
];

test("端到端：root→trunk→branch×2→leaf→prune→harvest 全绿并产出报告", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) {
      const r = runCli(dir, args);
      assert.equal(r.status, 0, `${args.join(" ")} 应通过：${r.stdout}${r.stderr}`);
    }
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stderr);
    assert.match(harv.stdout, /delivered/);
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /delivered/);
    assert.match(report, /T1/);
    assert.match(report, /P3/); // registered 进残余风险
    assert.match(report, /## 交付文件清单/);
    assert.match(report, /docs\/design\.md/);
    // 终态证明随交付物入库：内容只由终态数据决定——重跑逐字节相同，且自身不计入清洁度判定
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    const delivery1 = fs.readFileSync(deliveryPath, "utf8");
    assert.match(delivery1, /终态：delivered/);
    assert.match(delivery1, /T1/);
    assert.doesNotMatch(delivery1, /生成时间/);
    // full 链有修剪轮：终态证明带发现摘要（计数 + 不修清单）与编号对照，评分与验收直接读入库证明
    assert.match(delivery1, /## 修剪发现摘要/);
    assert.match(delivery1, /- fixed 1 \/ refuted 1 \/ registered 1/);
    assert.match(delivery1, /- 不修 P3：触发条件极端且后果有界/);
    assert.match(delivery1, /## 编号对照/);
    assert.match(delivery1, /- P3 = card-05 的修剪发现：极端环境登记/);
    assert.equal(runCli(dir, ["harvest"]).status, 0, "delivery.md 未提交时重跑 harvest 应仍通过");
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivery1, "重跑 harvest 后 delivery.md 应逐字节相同");
    commitAll(dir, "delivery");
    assert.equal(runCli(dir, ["harvest"]).status, 0);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "入库后重跑 harvest 不应改脏工作区");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish：core 链终裁落终态证明，重跑逐字节相同且自身不计入清洁度", () => {
  const dir = makeFixture();
  try {
    const fin = runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    assert.match(fin.stdout, /delivered/);
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    const delivery1 = fs.readFileSync(deliveryPath, "utf8");
    assert.match(delivery1, /终态：delivered/);
    assert.match(delivery1, /core 链无枝记录；范围核对以任务根与 git 清洁快照替代/);
    assert.doesNotMatch(delivery1, /修剪发现摘要/, "core 链无修剪轮，终态证明不含发现摘要");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.json"), "utf8")).terminal, "delivered");
    assert.equal(runCli(dir, ["finish"]).status, 0, "delivery.md 未提交时重跑 finish 应仍通过");
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivery1, "重跑 finish 后 delivery.md 应逐字节相同");
    // 豁免只针对终态证明自身：任务根之内的其他未提交文件照常拦；未通过时已落盘的终态证明保持原样
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const fin2 = runCli(dir, ["finish"]);
    assert.equal(fin2.status, 1);
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivery1, "未通过的终裁不得改写终态证明");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.json"), "utf8")).terminal, "blocked-needs-user");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：事实论据证据列无引用（纯文字证据绕过被堵）", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 | 事实 | docs/design.md:1 | |", "| A1 | 引用纯文字 | 事实 | 官方文档说可用 | |"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /没有可解析的/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：接口核实表 case 列为空（无 case 覆盖=没验证过的接口）", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace("| echo | 真进程 | docs/design.md:2 | T1,B1 |", "| echo | 真进程 | docs/design.md:2 |  |"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /没有任何 case 覆盖/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：虚构行处置非占位（S1：「作废」字样核对已换成处置核对）", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 | 事实 | docs/design.md:1 | |", "| A3 | 臆断的 API | 虚构 | — | — |"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /虚构行处置非占位（A3）/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：推断论据未登记未核实风险", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace("- A2：环境未实测", "- （空）"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /推断论据已登记未核实风险/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：验收 case 命令是单测 runner 形态被拒（pytest）", () => {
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
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /单测 runner 形态/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：无单测入口（TDD 测试绿为必须）", () => {
  const dir = makeFixture({ noTestEntry: true });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /找不到单测入口/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：交付面含 TypeScript 且未配置 typecheckCommand——默认类型门生效", () => {
  const dir = makeFixture({ tsFile: true });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /类型检查/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：typecheckCommand 显式配置但命令失败", () => {
  const dir = makeFixture({ typecheckCmd: 'node -e "process.exit(1)"' });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /类型检查绿/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：改动越出主干文件清单", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    fs.writeFileSync(path.join(dir, "out-of-scope.txt"), "x");
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /out-of-scope\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch 红：改动越出任务根（M3：枝共用 root 基线与任务根，逐枝文件清单退役）", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    // src/other 在任务根（src/）之内：不红——并行开发不再互锁
    fs.mkdirSync(path.join(dir, "src/other"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/other/x.ts"), "x");
    const inRoot = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(inRoot.status, 0, inRoot.stdout + inRoot.stderr);
    // 仓库根的越界文件：红
    fs.writeFileSync(path.join(dir, "out-of-root.txt"), "x");
    const r = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /out-of-root\.txt/);
    assert.match(r.stdout + r.stderr, /改动 ⊆ 任务根/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch 红：触碰禁改路径（M3：禁改清单独立于任务根）", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents", "env.json"), "{}");
    const r = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /\.agents\/env\.json/);
    assert.match(r.stdout + r.stderr, /未触碰禁改路径/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("branch 红：枝无关联 case", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    assert.equal(runCli(dir, ["branch", "--name", "save"]).status, 0);
    const r2 = runCli(dir, ["branch", "--name", "nonexist"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /没有关联 case/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trunk 红：无法解析的预期判据转红", () => {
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
    assert.equal(runCli(dir, ["root"]).status, 0);
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("阶段记录被手改后，后续 gate 拒绝（哈希自洽）", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const file = path.join(dir, ".run", "root.json");
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.caseCount = 999;
    fs.writeFileSync(file, JSON.stringify(body));
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /哈希不符/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：fixed 发现缺机器变异记录", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const { mutation, ...noMutation } = FINDINGS[0];
    writeRunFile(dir, "prune-findings.json", [noMutation]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([noMutation]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /机器变异记录/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：fixed 只带自报 mutationEvidence 文本不再被接受", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const selfReported = { ...FINDINGS[0], mutationEvidence: "摘掉修复后该探针转红（自报）" };
    delete selfReported.mutation;
    writeRunFile(dir, "prune-findings.json", [selfReported]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([selfReported]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /自报变异证据不再被接受/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 绿：fixed 带机器变异记录——门禁删命中行复跑，基线绿、变异红（判定二值：非零退出 = 杀死）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", [FINDINGS[0]]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([FINDINGS[0]]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8"));
    assert.deepEqual(record.mutations, [{ id: "P1", verdict: "killed", mutant: { file: "src/guard.mjs", pattern: "GUARD-CHECK", hits: 1 } }]);
    assert.deepEqual(record.mutationSummary, { killed: 1, survived: 0, unverified: { "baseline-timeout": 0, "soft-cap": 0, budget: 0 } });
    assert.match(r.stdout, /机器变异：杀死 1 \/ 存活 0 \/ 未验证 0/);
    assert.equal(fs.readFileSync(path.join(dir, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "复跑后源文件逐字节还原");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：变异体存活——删除命中行后 reproCmd 仍绿（判定二值：零退出 = 存活红）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const finding = { ...FINDINGS[0], mutation: { file: "src/guard.mjs", pattern: "GUARD_ON" } };
    writeRunFile(dir, "prune-findings.json", [finding]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([finding]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /变异体存活.*reproCmd 抓不到该修复的回归/);
    assert.deepEqual(runRecord(dir, "prune").mutations, [{ id: "P1", verdict: "survived", mutant: { file: "src/guard.mjs", pattern: "GUARD_ON", hits: 1 } }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：变异 pattern 无命中行 / 基线预检就不绿（基线不绿 = 红）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const noHit = { ...FINDINGS[0], mutation: { file: "src/guard.mjs", pattern: "不存在的字符串标记" } };
    writeRunFile(dir, "prune-findings.json", [noHit]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([noHit]));
    const r1 = runCli(dir, ["prune"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /pattern 没有命中行/);

    const baseRed = { ...FINDINGS[0], reproCmd: "node probe/missing-probe.mjs" };
    writeRunFile(dir, "prune-findings.json", [baseRed]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([baseRed]));
    const r2 = runCli(dir, ["prune"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /未变异时 reproCmd 就不绿/);
    assert.deepEqual(runRecord(dir, "prune").mutations.map((m) => m.verdict), ["baseline-red"]);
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

function assertGuardsRestored(dir, n) {
  for (let i = 1; i <= n; i++) {
    assert.equal(fs.readFileSync(path.join(dir, "src", `guard-${i}.mjs`), "utf8").includes("GUARD-CHECK"), true, `guard-${i} 复跑后逐字节还原`);
  }
}

test("prune 绿：基线预检按 caseConcurrency 并发、变异复跑全局串行——8 条独立目标守住两段各自的形态", () => {
  const dir = makeFixture({ mutationTargets: 8, config: { caseConcurrency: 4 } });
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    // 基线腿每条含 sleep 1（并发下界两波 ≈ 2.4s）；变异腿探针转红即退（&& 短路不睡）。
    // 阶段二全局串行：8 条变异腿 ≈ 8 × 0.4s ≈ 3s。串行基线预检的下界是 8 × ~1.2s ≈ 10s——超过它说明阶段一没并发
    const findings = mutationFindings(8, (i) => `node probe/k${i}.mjs && sleep 1`);
    writeRunFile(dir, "prune-findings.json", findings);
    writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
    const startedAt = Date.now();
    const r = runCli(dir, ["prune"]);
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const record = runRecord(dir, "prune");
    assert.equal(record.mutations.length, 8);
    assert.ok(record.mutations.every((m) => m.verdict === "killed"), "8 条变异全部杀死");
    assert.ok(elapsed < 8000, `总耗时 ${elapsed}ms——基线预检并发未生效（串行下界约 10s）就会超`);
    const timing = JSON.parse(fs.readFileSync(path.join(dir, ".run", "timing-prune.json"), "utf8"));
    const baselineLegs = timing.mutationRuns.filter((e) => e.leg === "baseline");
    const mutantLegs = timing.mutationRuns.filter((e) => e.leg === "mutant");
    assert.equal(baselineLegs.length, 8);
    assert.equal(mutantLegs.length, 8);
    assert.ok(mutantLegs.every((e) => e.alone), "阶段二每条都是单独运行（全局串行）");
    assert.ok(baselineLegs.every((e) => e.capMs === 60000), "基线预检上限 60 秒");
    assertGuardsRestored(dir, 8);
    assert.match(r.stdout, /基线预检结束：8\/8 条可变异/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 绿：基线预检挂起——记未验证（基线超上限），不红不绿不阻塞", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const hanging = { ...FINDINGS[0], reproCmd: "sleep 5" };
    writeRunFile(dir, "prune-findings.json", [hanging]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([hanging]));
    const startedAt = Date.now();
    const r = runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.01" });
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
    assert.ok(elapsed < 5000, `基线挂起 ${elapsed}ms 应在上限（600ms × 缩放）加收尾内结束`);
    assert.equal(fs.readFileSync(path.join(dir, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "目标文件没被动过");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 绿：变异复跑挂起——超软上限记未验证（不红），总耗时落在软上限附近而不是固定值", () => {
  const dir = makeFixture();
  try {
    // 变异腿挂起的探针（落 src/core/——主干清单内，提交后不越界）：guard 在场正常退出，被删后自旋不退
    fs.mkdirSync(path.join(dir, "src", "core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "core", "hang-probe.mjs"),
      'import fs from "node:fs";\n'
      + 'const guard = fs.readFileSync("src/guard.mjs", "utf8");\n'
      + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); }\n'
      + 'else { const spin = Date.now(); while (Date.now() - spin < 60000) {} }\n');
    commitAll(dir, "hang probe");
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const finding = { ...FINDINGS[0], reproCmd: "node src/core/hang-probe.mjs" };
    writeRunFile(dir, "prune-findings.json", [finding]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([finding]));
    const startedAt = Date.now();
    const r = runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.01" });
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 0, "软上限记未验证，prune 不红");
    const out = r.stdout + r.stderr;
    assert.match(out, /！ P1 未验证：变异复跑/);
    assert.match(out, /变异复跑超软上限/);
    assert.match(out, /改探针的退出路径/);
    const record = runRecord(dir, "prune");
    assert.deepEqual(record.mutations, [{ id: "P1", verdict: "unverified", unverified: "soft-cap" }]);
    assert.equal(record.checks.length, 0);
    assert.ok(elapsed < 6000, `变异腿 ${elapsed}ms——基线 ~0.3s + 软上限 ~0.8s 加收尾，不应到秒级上限`);
    assert.equal(fs.readFileSync(path.join(dir, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "源文件还原");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 绿：总预算到点——未验完条目记未验证（预算到点），退出码 0，总耗时不超过预算加 10 秒", () => {
  const dir = makeFixture({ mutationTargets: 6 });
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    // 总预算 1 秒、每条基线复跑 sleep 2（上限被预算截短，到点即收）：6 条全部在预算内记未验证
    const findings = mutationFindings(6, () => "sleep 2");
    writeRunFile(dir, "prune-findings.json", findings);
    writeRunFile(dir, "prune-coverage.json", coverageFor(findings));
    const startedAt = Date.now();
    const r = runCli(dir, ["prune"], { TP_MUTATION_TOTAL_TIMEOUT_MS: "1000" });
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 0, "预算到点不红");
    const out = r.stdout + r.stderr;
    assert.match(out, /预算到点/);
    assert.match(out, /未验证 6——基线超上限 0、变异复跑超软上限 0、预算到点 6/);
    const record = runRecord(dir, "prune");
    assert.equal(record.mutations.length, 6);
    assert.ok(record.mutations.every((m) => m.verdict === "unverified" && m.unverified === "budget"), "未验完条目全部记预算到点");
    assert.equal(record.checks.length, 0);
    assert.ok(elapsed < 11000, `prune 总耗时 ${elapsed}ms 应不超过预算 1 秒 + 10 秒`);
    assertGuardsRestored(dir, 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest：prune 记录含未验证——终态仍 delivered，终态证明带「机器变异未验证」节，重跑逐字节相同", () => {
  const dir = makeFixture();
  try {
    // 变异腿挂起的探针（落 src/core/——主干清单内，提交后不越界）
    fs.mkdirSync(path.join(dir, "src", "core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "core", "hang-probe.mjs"),
      'import fs from "node:fs";\n'
      + 'const guard = fs.readFileSync("src/guard.mjs", "utf8");\n'
      + 'if (guard.includes("GUARD-CHECK")) { console.log("guard-ok"); }\n'
      + 'else { const spin = Date.now(); while (Date.now() - spin < 60000) {} }\n');
    commitAll(dir, "hang probe");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const finding = { ...FINDINGS[0], reproCmd: "node src/core/hang-probe.mjs" };
    writeRunFile(dir, "prune-findings.json", [finding]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([finding]));
    assert.equal(runCli(dir, ["prune"], { TP_MUTATION_TIME_SCALE: "0.01" }).status, 0, "含未验证条目的 prune 仍通过");
    runXvalidateGreen(dir);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stderr);
    assert.match(harv.stdout, /delivered/);
    const delivery1 = fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8");
    assert.match(delivery1, /## 机器变异未验证/);
    assert.match(delivery1, /- 变异复跑超软上限：P1/);
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /\[机器变异未验证\] P1：变异复跑超软上限/);
    // 读回核对：缺节或条目对不上按门禁自身缺陷处理——节在场且逐条对得上即过；
    // 证明的这一节只由编号与原因类别决定，重跑 harvest 逐字节相同
    assert.equal(runCli(dir, ["harvest"]).status, 0, "delivery.md 未提交时重跑 harvest 应仍通过");
    assert.equal(fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8"), delivery1, "重跑 harvest 后 delivery.md 应逐字节相同");
    commitAll(dir, "delivery");
    assert.equal(runCli(dir, ["harvest"]).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：registered（裁决请求）缺 reading / cost / counterexample 任一要素", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const { reading, cost, counterexample, ...bare } = FINDINGS[2];
    writeRunFile(dir, "prune-findings.json", [bare]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([bare]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /P3: registered 是裁决请求——缺「选定读法」（reading）/);
    assert.match(out, /P3: registered 是裁决请求——缺「代价」（cost）/);
    assert.match(out, /P3: registered 是裁决请求——缺「反例」（counterexample）/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 3, "三要素各报一条，一轮改完");
    // 三要素补齐即过
    writeRunFile(dir, "prune-findings.json", [FINDINGS[2]]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([FINDINGS[2]]));
    assert.equal(runCli(dir, ["prune"]).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：refuted 发现缺复现命令 reproCmd", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const { reproCmd, ...noRepro } = FINDINGS[1];
    writeRunFile(dir, "prune-findings.json", [noRepro]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([noRepro]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /reproCmd/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest 红：root 后 acceptance 被整体替换（四文档基线+静态复检）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    fs.writeFileSync(
      path.join(dir, "docs/acceptance.md"),
      "# c\n\n| 编号 | 场景 | 命令 | 预期 | 关联 |\n|---|---|---|---|---|\n| Z9 | 无关 | echo z | exit:0 | trunk |\n"
    );
    commitAll(dir, "swap");
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /root/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：api 存储节生效但 design 无格式演进处置", () => {
  const dir = makeFixture({
    design: DESIGN.replace("| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |\n", ""),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /存储格式演进/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：目标清单缺 case/落点列", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
      "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | 验收锚 |",
    ),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /case\/落点/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：目标清单缺验收锚列 / 验收锚占位（M6）", () => {
  const noCol = makeFixture({
    design: DESIGN.replace(
      "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |",
      "| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 |",
    ),
  });
  try {
    const r = runCli(noCol, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /目标清单含「验收锚」列/);
  } finally {
    fs.rmSync(noCol, { recursive: true, force: true });
  }
  const placeholder = makeFixture({
    design: DESIGN.replace(
      "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | 需求原句：任务说明第 2 段「显式保存」 |",
      "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 | — |",
    ),
  });
  try {
    const r = runCli(placeholder, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /目标行验收锚非占位（G1）/);
  } finally {
    fs.rmSync(placeholder, { recursive: true, force: true });
  }
});

test("root 红：外观目标 case 未引用基准产物（M6：外观类 case 对照基准产物取值）", () => {
  // 验收锚指向原型文件：锚的引用必须解析得到（基准产物真实在盘）
  const anchor = DESIGN.replace(
    "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |",
    "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 原型 mockup.html:4 的关闭态样式值 |",
  );
  const mk = (b2Scene) => {
    const dir = makeFixture({ design: anchor, acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      `| B2 | ${b2Scene} | echo gov-ok | exit:0;contains:gov-ok | gov |`,
      "",
    ].join("\n") });
    fs.writeFileSync(path.join(dir, "mockup.html"), "<!doctype html>\n<html>\n<body>\n<div class=\"off-state\">基准样式值</div>\n</body>\n</html>\n");
    sh("git", ["add", "-A"], dir);
    sh("git", ["commit", "-qm", "baseline artifact"], dir);
    return dir;
  };
  // case 的场景引用同一基准文件：过
  const ok = mk("关闭态按 mockup.html 核对");
  try {
    const okRun = runCli(ok, ["root"]);
    assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
  // case 没有引用基准文件：红（不得只量尺寸）
  const dir = mk("关闭后零写入");
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /外观目标 case 引用基准产物（G2）/);
    assert.match(r.stdout + r.stderr, /case B2 的场景\/预期没有引用验收锚的基准文件/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：目标清单 case 引用不存在的验收编号", () => {
  const dir = makeFixture({
    design: DESIGN.replace("| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T1,B1 |", "| G1 | 显式保存 | 用户可以显式保存一条记忆 | 机制：保存工具 | T9 |"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /T9/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：显式不做表重审触发列是占位值", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "### 显式不做",
      [
        "### 显式不做",
        "",
        "| 项 | 理由 | 题目提及 | 重审触发 |",
        "|---|---|---|---|",
        "| 读缓存 | 规模未到 | 否 | 无 |",
        "| 排序 | 恒注入已够 | 否 | 存储超 5MB |",
      ].join("\n")
    ),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /重审触发非占位/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 绿：纯 JS 交付面不再要求登记类型层放弃（S1：该关键词检查已删，类型检查以项目入口为准）", () => {
  const dir = makeFixture();
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /类型层放弃/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：格式演进以相邻机制词面绕过被拒", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
      "| 损坏自恢复 | 可靠性 | 坏文件反复抛错 | 天级 |"
    ),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /存储格式演进/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：格式演进行只含关键词一句话——无迁移实现也无不迁移+代价，两个出口都没有", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
      "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 后续观察 |"
    ),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /存储格式演进已处置/);
    assert.match(out, /二选一/);
    assert.match(out, /只含「格式演进」关键词的一句话不算处置/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 绿：格式演进行写迁移实现（版本字段+自动迁移）即过出口一", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
      "| 存储格式演进 | 可靠性 | 跨版本读旧数据失败 | 条目带版本字段，加载时自动迁移旧格式 |"
    ),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：发现 category 不在清单编号集合", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const odd = { ...FINDINGS[0], category: "card-99" };
    writeRunFile(dir, "prune-findings.json", [odd]);
    // category 不合法的发现已单独报错，覆盖表对账不再叠报「没人认领」
    writeRunFile(dir, "prune-coverage.json", coverageFor([odd]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /不在清单编号集合/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 终态证明只在通过时落盘 ----------

test("harvest 未通过：不创建也不改写终态证明，「交付物已全部提交」case 不被终裁自身翻红", () => {
  const dir = makeFixture({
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
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) {
      assert.equal(runCli(dir, args).status, 0, args.join(" "));
    }
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    // 残留放在任务根之内（test/）：清洁度按任务根核，任务根内的在途文件照旧拦
    const stray = path.join(dir, "test", "stray.txt");

    // 首轮即未通过：不创建证明；提示只指向 harvest 实际产出的 .run/ 文件
    fs.writeFileSync(stray, "x");
    const blocked1 = runCli(dir, ["harvest"]);
    assert.equal(blocked1.status, 1);
    assert.equal(fs.existsSync(deliveryPath), false, "未通过不得创建终态证明");
    assert.match(blocked1.stderr, /终态证明未写入/);
    assert.match(blocked1.stderr, /\.run\/report\.md/);
    assert.match(fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8"), /blocked-needs-user/);

    fs.rmSync(stray);
    assert.equal(runCli(dir, ["harvest"]).status, 0);
    const delivered = fs.readFileSync(deliveryPath, "utf8");
    assert.match(delivered, /终态：delivered/);
    commitAll(dir, "delivery");

    // delivered 证明入库后再遇未通过：证明逐字节不动，未提交清单里只剩真正的残留文件
    fs.writeFileSync(stray, "x");
    const blocked2 = runCli(dir, ["harvest"]);
    assert.equal(blocked2.status, 1);
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivered, "未通过不得改写已入库的终态证明");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "?? test/stray.txt\n");
    const run = JSON.parse(fs.readFileSync(path.join(dir, ".run", "harvest.json"), "utf8"));
    assert.equal(run.terminal, "blocked-needs-user");
    assert.equal(run.results.find((r) => r.id === "C1").pass, true, "「交付物已全部提交」case 不因终裁自身翻红");

    // 残留清掉后终裁恢复通过，不需要手工还原证明文件
    fs.rmSync(stray);
    assert.equal(runCli(dir, ["harvest"]).status, 0);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 未通过：不创建终态证明，提示指向 .run/finish.json；清洁度按任务根（M4）", () => {
  // 任务根之内的未提交残留照旧拦
  const dir = makeFixture();
  try {
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "未通过不得创建终态证明");
    assert.match(r.stderr, /终态证明未写入/);
    assert.match(r.stderr, /\.run\/finish\.json/);
    // 提示按本门禁实际有的产物写：finish 不产 report.md
    assert.doesNotMatch(r.stderr, /report\.md/);
    // 盘上没有证明时不提「此前通过时写入」
    assert.doesNotMatch(r.stderr, /此前通过时写入/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.json"), "utf8")).terminal, "blocked-needs-user");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 任务根之外的在途文件不拦终裁（M4：别人的文件不再让终裁不过）
  const tolerant = makeFixture();
  try {
    fs.writeFileSync(path.join(tolerant, "stray.txt"), "x");
    const r = runCli(tolerant, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(tolerant, "docs", "delivery.md"), "utf8").includes("clean=true"), true);
  } finally {
    fs.rmSync(tolerant, { recursive: true, force: true });
  }
});

test("finish 未通过且盘上证明写着 delivered：点明它是此前通过时写入的，本次终态以 .run/finish.json 为准", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["finish"]).status, 0);
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    const delivered = fs.readFileSync(deliveryPath, "utf8");
    commitAll(dir, "delivery");
    // 把一条 case 弄红并提交：工作区是干净的，只有 case 本身红
    const acceptancePath = path.join(dir, "docs", "acceptance.md");
    fs.writeFileSync(acceptancePath, fs.readFileSync(acceptancePath, "utf8").replace("echo trunk-ok", "echo nope"));
    commitAll(dir, "break a case");

    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /盘上的终态证明是此前通过时写入的，本次未改动；本次终态以 \.run\/finish\.json 的 terminal 为准/);
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivered, "盘上的证明原样不动");
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "", "弄红 case 的改动已提交，工作区干净");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest 未通过且盘上证明写着 delivered：同样点明，本次终态以 .run/harvest.json 为准", () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "| S1 | 服务标记在场 | test -f service.marker | exit:0 | trunk |",
      "",
    ].join("\n"),
  });
  try {
    // case 依赖仓内一个标记文件：撤掉它并提交，就能让 case 变红而不动四文档（动了会先撞四文档基线）
    fs.writeFileSync(path.join(dir, "service.marker"), "");
    commitAll(dir, "marker");
    runFullChainToPrune(dir);
    assert.equal(runCli(dir, ["harvest"]).status, 0);
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    const delivered = fs.readFileSync(deliveryPath, "utf8");
    commitAll(dir, "delivery");
    fs.rmSync(path.join(dir, "service.marker"));
    commitAll(dir, "service down");

    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /盘上的终态证明是此前通过时写入的，本次未改动；本次终态以 \.run\/harvest\.json 的 terminal 为准/);
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivered);
    assert.equal(runRecord(dir, "harvest").terminal, "blocked-needs-user");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 交付树自包含（终态证明发现摘要 + 文档引用路径入库） ----------

test("harvest 红：fact-check 引用 .run/ 等被忽略路径——中立副本无法核实", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace(
      "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |",
      "| A1 | 探针输出 | 事实 | .run/probe-out.txt | |"
    ),
  });
  try {
    // root 只核证据在盘上存在；引用是否入库归收获核
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "probe-out.txt"), "probe evidence\n");
    runFullChainToPrune(dir);
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /fact-check\.md 引用了未入库路径「\.run\/probe-out\.txt」/);
    assert.match(out, /把该证据复制进已提交路径/);
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "未通过不得创建终态证明");
    assert.equal(runRecord(dir, "harvest").terminal, "blocked-needs-user");
    assert.equal(runRecord(dir, "harvest").docRefProblems.length, 1, "红项写进 harvest 记录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest 绿：证据复制入库后引用入库内路径，发现摘要随证明落盘", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace(
      "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |",
      "| A1 | 探针输出 | 事实 | docs/evidence/probe-out.json | |"
    ),
  });
  try {
    fs.mkdirSync(path.join(dir, "docs", "evidence"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs", "evidence", "probe-out.json"), '{"ok": true}\n');
    commitAll(dir, "evidence");
    runFullChainToPrune(dir);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stdout + harv.stderr);
    assert.match(fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8"), /## 修剪发现摘要/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("finish 红：core 链 acceptance 与 notes 引用未入库路径同样拦（命令列是运行时脚本，不核）", () => {
  const dir = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 读探针输出，证据见 .run/out.json | cat .run/out.json | exit:0 | trunk |",
      "",
    ].join("\n"),
  });
  try {
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "out.json"), "{}\n");
    fs.writeFileSync(path.join(dir, "docs", "notes.md"), "# 笔记\n\n证据见 .run/out.json\n");
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /acceptance\.md 引用了未入库路径「\.run\/out\.json」/);
    assert.match(out, /notes\.md 引用了未入库路径「\.run\/out\.json」/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.json"), "utf8")).terminal, "blocked-needs-user");
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "未通过不得创建终态证明");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 修剪覆盖（逐探针回报） ----------

test("prune 绿：逐探针覆盖齐全，五种 outcome 各自自洽，每条发现都有探针认领", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, {
      "card-06/1": { outcome: "case", refs: ["T1", "B1"], note: "由实机 case 覆盖" },
      "card-06/2": { outcome: "finding", refs: ["P1", "P2"], note: "两条发现都出自这个探针" },
      "card-05/5c": { outcome: "registered", note: "未测形态已登记取舍" },
      "card-09/1": { outcome: "not-applicable", note: "交付物不持久化用户内容" },
    }));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(runRecord(dir, "prune").checks, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：prune-coverage.json 不存在 / 解析失败 / 顶层不是数组——不中断，照写 prune.json", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    const skipped = "没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean";
    const cases = [
      { name: "不存在", red: /\.run\/prune-coverage\.json 不存在——宿主汇总.*各清单攻击者/, hint: new RegExp(skipped) },
      { name: "解析失败", body: "[{", red: /prune-coverage\.json 解析失败（[^\n]*line 1 column \d+\)）——按该位置修正 JSON 语法后重跑 prune/ },
      { name: "顶层不是数组", body: {}, red: /\.run\/prune-coverage\.json 顶层必须是数组——/ },
    ];
    for (const c of cases) {
      if (c.body !== undefined) writeRunFile(dir, "prune-coverage.json", c.body);
      const r = runCli(dir, ["prune"]);
      assert.equal(r.status, 1, c.name);
      const out = r.stdout + r.stderr;
      assert.match(out, c.red, c.name);
      if (c.hint) assert.match(out, c.hint, c.name);
      const run = runRecord(dir, "prune");
      assert.equal(run.pass, false, c.name);
      assert.equal(run.checks.length, 1, c.name);
      assert.match(run.checks[0].name, c.red, `${c.name}：文件级问题应进 checks`);
      assert.equal(run.checks[0].pass, false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：发现文件有问题且覆盖文件缺失，一次运行同时报出两类问题", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    const { mutation, ...noMutation } = FINDINGS[0];
    writeRunFile(dir, "prune-findings.json", [noMutation]);
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /P1: fixed 须附机器变异记录/);
    assert.match(out, /\.run\/prune-coverage\.json 不存在——宿主汇总.*各清单攻击者/);
    const run = runRecord(dir, "prune");
    assert.equal(run.pass, false);
    assert.deepEqual(run.checks.map((c) => c.pass), [false, false]);
    assert.match(run.checks[0].name, /机器变异记录/);
    assert.match(run.checks[1].name, /prune-coverage\.json 不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：覆盖缺失、多余、重复，逐类点名具体探针", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    const records = coverageFor(FINDINGS).filter((r) => !["card-05/5c", "card-07/0"].includes(`${r.card}/${r.probe}`));
    records.push(rec("card-99/1"), rec("card-05/9"), rec("card-01/1"));
    writeRunFile(dir, "prune-coverage.json", records);
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /修剪覆盖缺失 2 条[^\n]*card-05\/5c、card-07\/0/);
    assert.match(out, /修剪覆盖缺失 2 条[^\n]*没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean/);
    assert.match(out, /修剪覆盖多余 2 条[^\n]*card-99\/1、card-05\/9/);
    assert.match(out, /修剪覆盖重复 1 条[^\n]*card-01\/1×2/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 3, "三类问题各并入一条 check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：outcome 非法、note 为空、case 与 finding 引用不存在的编号、缺 card/probe", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    // 覆盖项避开基线的三条认领记录（card-01/1、card-03/1、card-05/1），问题数才只来自这里写错的六条
    const records = coverageFor(FINDINGS, {
      "card-02/1": { outcome: "pass", note: "跑过了" },
      "card-02/2": { note: "" },
      "card-02/3": { outcome: "case", refs: [], note: "声称有 case 覆盖" },
      "card-03/2": { outcome: "case", refs: ["T9"], note: "引用写错" },
      "card-03/3": { outcome: "finding", refs: ["P9"], note: "引用写错" },
      "card-03/4": { outcome: "finding", refs: "P1", note: "refs 写成字符串" },
    });
    records.push({ probe: "1", outcome: "clean", note: "漏写 card" });
    writeRunFile(dir, "prune-coverage.json", records);
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /card-02\/1：outcome「pass」非法/);
    assert.match(out, /card-02\/2：note 为空/);
    assert.match(out, /card-02\/3：outcome=case 但 refs 为空或不是数组/);
    assert.match(out, /card-03\/2：引用了不存在的 case：T9/);
    assert.match(out, /card-03\/3：引用了 prune-findings\.json 里不存在的发现：P9/);
    assert.match(out, /card-03\/4：outcome=finding 但 refs 为空或不是数组/);
    assert.match(out, /缺 card\/probe/);
    assert.equal(runRecord(dir, "prune").checks.length, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：registered 探针须在「### 显式不做」表「项」列有自己的记号", () => {
  const dir = makeFixture({
    design: DESIGN.replace("| 读缓存 | 规模未到 | 否 | 存储超 5MB |", "| 读缓存 | 规模未到；card-05/5a | 否 | 存储超 5MB |"),
  });
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, {
      "card-05/5c": { outcome: "registered", note: "记号在项列" },
      "card-05/5a": { outcome: "registered", note: "记号只写在理由列" },
      "card-05/5": { outcome: "registered", note: "拿子项 5c 的记号冒充" },
    }));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    // 两个 registered 不是一个意思：提示里写明映射，免得宿主把 status=registered 的发现也记成 outcome=registered
    const hint = "或改 outcome；发现的 status=registered 时，它的探针 outcome 填 finding";
    assert.match(out, new RegExp(`card-05\\/5a：outcome=registered，但 design\\.md「### 显式不做」表的「项」列没有记号「card-05\\/5a」——在该表补一行并在项列写上「card-05\\/5a」，${hint}`));
    assert.match(out, /card-05\/5：outcome=registered，但 design\.md「### 显式不做」表的「项」列没有记号「card-05\/5」/);
    assert.doesNotMatch(out, /card-05\/5c：/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 边界：「显式不做」表挂在小节下级标题里、标题降到 4 级、记号斜杠两侧带空白，照样认", () => {
  const cases = [
    { name: "表在下级标题下", design: DESIGN.replace("### 显式不做\n\n| 项 |", "### 显式不做\n\n#### 未过三个月判据的项\n\n| 项 |") },
    { name: "标题写成「#### 显式不做」", design: DESIGN.replace("### 显式不做", "#### 显式不做") },
    { name: "记号写成「card-05 / 5c」", design: DESIGN.replace("路径别名 card-05/5c（", "路径别名 card-05 / 5c（") },
  ];
  for (const c of cases) {
    const dir = makeFixture({ design: c.design });
    try {
      runToLeaf(dir);
      writeRunFile(dir, "prune-findings.json", FINDINGS);
      writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, { "card-05/5c": { outcome: "registered", note: "记号在显式不做表" } }));
      const r = runCli(dir, ["prune"]);
      assert.equal(r.status, 0, `${c.name}：${r.stdout}${r.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("prune 红：每条发现须由它 category 那份清单的探针记录认领（outcome=finding 或 case）", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    const unclaimed = (id, card) =>
      new RegExp(`发现 ${id}（category ${card}）没有被任何探针记录认领——在 ${card} 某条探针记录上填 outcome=finding（或 case）并把 refs 写上 ${id}；发现的 status=registered 时，它的探针 outcome 填 finding`);

    // 覆盖表全记 clean：三条发现都没人认领（status=registered 的 P3 也一样）
    writeRunFile(dir, "prune-coverage.json", fullCoverage());
    const all = runCli(dir, ["prune"]);
    assert.equal(all.status, 1);
    for (const [id, card] of [["P1", "card-01"], ["P2", "card-03"], ["P3", "card-05"]]) {
      assert.match(all.stdout + all.stderr, unclaimed(id, card));
    }
    assert.equal(runRecord(dir, "prune").checks.length, 3);

    // 认领归错了清单：P1 属于 card-01，却只被 card-02 的记录引用
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, {
      "card-01/1": { outcome: "clean", note: "这条没报发现" },
      "card-02/1": { outcome: "finding", refs: ["P1"], note: "归错了清单" },
    }));
    const wrong = runCli(dir, ["prune"]);
    assert.equal(wrong.status, 1);
    const out = wrong.stdout + wrong.stderr;
    assert.match(out, /发现 P1（category card-01）只被 card-02 的探针记录引用——认领记录的 card 须等于发现的 category，核对后改正其一/);
    assert.equal(runRecord(dir, "prune").checks.length, 1);

    // outcome=registered 的记录即使 refs 写了发现 id 也不算认领：status=registered 的发现，它的探针要填 finding
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, {
      "card-05/1": { outcome: "clean", refs: [], note: "这条没报发现" },
      "card-05/5c": { outcome: "registered", refs: ["P3"], note: "宿主顺手把 status=registered 的发现记成了 outcome=registered" },
    }));
    const viaRegistered = runCli(dir, ["prune"]);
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
    runToLeaf(upgraded);
    writeRunFile(upgraded, "prune-findings.json", [finding]);
    writeRunFile(upgraded, "prune-coverage.json", coverageFor([finding], { "card-04/1": { outcome: "case", refs: ["C7"], note: "复现探针升格为 case C7" } }));
    const r = runCli(upgraded, ["prune"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(upgraded, { recursive: true, force: true });
  }
});

test("prune 边界：gate 要求的探针全集钉死为九份缺陷检查清单 51 条——清单增删探针时本条转红", () => {
  assert.equal(PROBE_KEYS.length, 51, "全集数量");
  assert.equal(new Set(PROBE_KEYS).size, 51, "同一探针只应出现一次");
  // 经 CLI 取 gate 实际要求的集合：覆盖文件写空数组，prune 把全部缺失探针按清单顺序逐个点名
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", []);
    const r = runCli(dir, ["prune"]);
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

test("root 红：design 缺「开关与状态转移」小节", () => {
  const dir = makeFixture({ design: DESIGN.replace(SWITCH_SECTION, "本任务没有开关。") });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /设计文档章节「开关与状态转移」/);
    assert.match(r.stdout + r.stderr, /补「### 开关与状态转移」小节/);
    const checks = runRecord(dir, "root").checks.filter((c) => /状态转移|开关/.test(c.name));
    assert.equal(checks.length, 1, "小节缺失只报一条，不级联到表级检查");
    assert.equal(checks[0].pass, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 一行真实转移：对象 enabled 开关、经工具通道、跨会话，处置列由参数给出 */
const rowWith = (disposition) => DESIGN.replace(SWITCH_SECTION, switchSection(`| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | ${disposition} |`));

test("root 红：开关与状态转移表行有空列、处置既无 case 编号也无「登记」", () => {
  const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 |  | 跨会话 | — | T1 |",
    "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话 | — | 无需处理 |",
  )));
  assert.equal(status, 1);
  assert.match(out, /开关与状态转移表行七列非空（第 1 行「enabled 开关」） — 空列：通道——/);
  assert.match(out, /开关与状态转移表行处置指向 case 或登记（第 2 行「enabled 开关」） — 处置列「无需处理」/);
});

test("root 红：处置列引用的 case 编号不存在（T10、AT1 算编号；T1-2、AT1、xT1 都不算引用了 T1）", () => {
  const cases = [
    { disposition: "T9", red: /处置列「T9」引用了不存在的 case：T9——/ },
    { disposition: "T10", red: /处置列「T10」引用了不存在的 case：T10——/ },
    // AT1 与 T1 同形（一串大写字母 + 数字），按不存在的编号报，不会被当成引用了 T1
    { disposition: "AT1", red: /处置列「AT1」引用了不存在的 case：AT1——/ },
    // 下面两个形状与本任务编号不同（多一段 / 多一个小写前缀），不按编号核对，只能由 citesId 的右 / 左边界判定：
    // 边界一旦放宽，它们就会被当成引用了 T1 而放行
    { disposition: "T1-2", red: /处置列「T1-2」既没有 acceptance case 编号也没有「登记」/ },
    { disposition: "xT1", red: /处置列「xT1」既没有 acceptance case 编号也没有「登记」/ },
  ];
  for (const c of cases) {
    const { status, out } = rootResult(rowWith(c.disposition));
    assert.equal(status, 1, c.disposition);
    assert.match(out, c.red, c.disposition);
  }
});

test("root 红：处置列的否定式登记（未 / 不 / 无 / 尚 + 登记）不算登记", () => {
  // 每个字各有一个紧贴「登记」的用例：「尚未登记」里起作用的是「未」，所以另备一个「尚登记」
  for (const disposition of ["未登记", "不登记", "无登记", "尚登记", "尚未登记：待定"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 1, disposition);
    assert.match(out, new RegExp(`处置列「${disposition}」既没有 acceptance case 编号也没有「登记」`), disposition);
  }
  // 肯定式过；否定式之后另给了编号，算引用
  for (const disposition of ["已登记取舍：见显式不做表", "未登记，由 T1 覆盖"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 0, `${disposition}：${out}`);
  }
});

test("root 红：处置列写了多个编号须全部存在；「登记」之后的文字不按编号核对", () => {
  for (const [disposition, missing] of [["T1、T99", "T99"], ["T99、T1", "T99"], ["B1/B2/B9", "B9"]]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 1, disposition);
    assert.match(out, new RegExp(`处置列「${disposition}」引用了不存在的 case：${missing}——`), disposition);
  }
  // 「登记」之后是登记理由，里面出现的编号不核对；登记之前的编号照核
  for (const disposition of ["登记取舍：T99 不另立 case", "T1；登记取舍：见设计说明 X9"]) {
    const { status, out } = rootResult(rowWith(disposition));
    assert.equal(status, 0, `${disposition}：${out}`);
  }
});

test("root 红：小节拆成多张七列表时逐张核对，问题点明第几张表", () => {
  const twoTables = (secondRow) => DESIGN.replace(SWITCH_SECTION, [
    "### 开关与状态转移", "",
    "#### 开关类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置 |", "|---|---|---|---|---|---|---|",
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | T1 |",
    "#### 上限类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置 |", "|---|---|---|---|---|---|---|",
    secondRow,
  ].join("\n"));
  const bad = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 | — |  |"));
  assert.equal(bad.status, 1);
  assert.match(bad.out, /开关与状态转移表行七列非空（表 2 第 1 行「条数上限」） — 空列：处置/);
  const good = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 | — | T1 |"));
  assert.equal(good.status, 0, good.out);
});

test("转义竖线：单元格内的 \\| 按字面处理，四类表的列不再错位", () => {
  // 开关与状态转移表：对象、动作、通道三列都带转义竖线，处置列仍在第 6 列
  const piped = (disposition) => switchSection(`| 开关 A \\| 开关 B | 开 | 切换 \`on\\|off\` | 命令通道 \\| 工具通道 | 跨会话 | — | ${disposition} |`);
  const ok = rootResult(DESIGN.replace(SWITCH_SECTION, piped("T1")));
  assert.equal(ok.status, 0, ok.out);
  // 字面竖线还原进单元格内容：点名行时对象列原样显示，不会把通道的内容当成处置（正则里的竖线要转义，否则成了「或」）
  const bad = rootResult(DESIGN.replace(SWITCH_SECTION, piped("无需处理")));
  assert.equal(bad.status, 1);
  assert.match(bad.out, /开关与状态转移表行处置指向 case 或登记（第 1 行「开关 A \| 开关 B」） — 处置列「无需处理」/);
  assert.ok(!bad.out.includes("\u0001"), "占位符不应漏进输出");

  // 其余三类表同受益：论据三分类表（root）、acceptance 表（trunk 执行命令）、显式不做表（prune 找记号）
  const dir = makeFixture({
    design: DESIGN
      .replace(SWITCH_SECTION, piped("T1"))
      .replace("| 任务仓不在此类卷上运行 |", "| 不在此类卷上运行 \\| 也不做适配 |"),
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 |", "| A1 | design.md \\| acceptance.md 存在 |"),
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载 \\| 保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"),
  });
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, { "card-05/5c": { outcome: "registered", note: "记号在项列" } }));
    const pr = runCli(dir, ["prune"]);
    assert.equal(pr.status, 0, "显式不做表里项列的记号没被理由列的竖线挤走：" + pr.stdout + pr.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 红：真实转移行用占位转红并点名列，写明原因即过；处置列占位只报一次", () => {
  const row = (...cells) => switchSection(`| enabled 开关 | ${cells.slice(0, 4).join(" | ")} | — | ${cells[4]} |`);
  const cases = [
    { name: "通道填「—」", cells: ["关", "自动捕获", "—", "同会话", "T1"], red: /开关与状态转移表行非占位（第 1 行「enabled 开关」） — 占位列：通道——/ },
    { name: "动作/通道/会话边界分别填「无」「—」「待定」", cells: ["关", "无", "—", "待定", "T1"], red: /占位列：动作\/通道\/会话边界——/ },
    // 处置列是占位：只报「非占位」一条，不叠报「处置指向 case 或登记」
    { name: "处置填「—」", cells: ["关", "自动捕获", "自动路径", "同会话", "—"], red: /占位列：处置——/, alone: true },
    // 别的列是占位、处置也不合格：两条都报，一轮改完
    { name: "通道占位且处置无落点", cells: ["关", "自动捕获", "—", "同会话", "无需处理"], red: /占位列：通道——/, also: /开关与状态转移表行处置指向 case 或登记/ },
  ];
  for (const c of cases) {
    const dir = makeFixture({ design: DESIGN.replace(SWITCH_SECTION, row(...c.cells)) });
    try {
      const r = runCli(dir, ["root"]);
      assert.equal(r.status, 1, c.name);
      const out = r.stdout + r.stderr;
      assert.match(out, c.red, c.name);
      assert.match(out, /写明原因/, c.name);
      if (c.also) assert.match(out, c.also, c.name);
      if (c.alone) {
        assert.doesNotMatch(out, /处置指向 case 或登记/);
        assert.equal(runRecord(dir, "root").checks.filter((x) => /开关与状态转移表行/.test(x.name)).length, 1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 占位换成写明原因即过；「不适用」行的中间五列仍可填「—」（见下方边界测试）
  const ok = makeFixture({
    design: DESIGN.replace(SWITCH_SECTION, row("关", "自动捕获", "无命令通道：该开关只经自动路径触发", "同会话", "T1")),
  });
  try {
    assert.equal(runCli(ok, ["root"]).status, 0);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
});

test("root 边界：零行表与缺列转红；「不适用」行七列非空即过、空列照拦", () => {
  const cases = [
    { name: "零行表", section: switchSection(), red: /开关与状态转移表 ≥1 行/ },
    {
      name: "缺「会话边界」列",
      section: ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 处置 |", "|---|---|---|---|---|", "| enabled 开关 | 开 | 关闭后保存 | 工具 | T1 |"].join("\n"),
      red: /开关与状态转移表七列在场/,
    },
    {
      name: "「不适用」行带空列",
      section: switchSection("| 不适用 |  | — | — | — | — | 本任务无开关类对象 |"),
      red: /开关与状态转移表行七列非空/,
    },
    {
      // 不适用行只认对象列：别的列写「不适用」不能让真实转移行免于处置检查
      name: "「不适用」只出现在通道列",
      section: switchSection("| enabled 开关 | 关 | 自动捕获 | 不适用 | 同会话 | — | 无需处理 |"),
      red: /开关与状态转移表行处置指向 case 或登记/,
    },
  ];
  for (const c of cases) {
    const dir = makeFixture({ design: DESIGN.replace(SWITCH_SECTION, c.section) });
    try {
      const r = runCli(dir, ["root"]);
      assert.equal(r.status, 1, c.name);
      assert.match(r.stdout + r.stderr, c.red, c.name);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 任务不涉及开关：一行「不适用」加理由即过，处置列不要求 case 编号或「登记」
  const dir = makeFixture({
    design: DESIGN.replace(SWITCH_SECTION, switchSection("| 不适用 | — | — | — | — | — | 本任务无开关/标记/锁类对象，没有状态转移需处置 |")),
  });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const checks = runRecord(dir, "root").checks.filter((c) => /状态转移|开关/.test(c.name));
    assert.equal(checks.length, 3, JSON.stringify(checks));
    assert.ok(checks.every((c) => c.pass), JSON.stringify(checks));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("root 边界：小节到同级标题为止——后面同级标题下的七列表不归它核", () => {
  const sibling = DESIGN.replace(SWITCH_SECTION, [
    SWITCH_SECTION, "",
    "### 别的表", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置 |", "|---|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |  |",
  ].join("\n"));
  const { status, out } = rootResult(sibling);
  assert.equal(status, 0, out);
});

test("root 边界：小节标题放宽到 1–4 级、允许一个前导空格；5 级仍不认", () => {
  // 每个层级后面都挂一个同级标题加一张不合格的七列表：层级算错（延伸到文末）就会把它连坐进来
  const section = (heading) => [
    SWITCH_SECTION.replace("### 开关与状态转移", heading),
    "",
    heading.trimStart().replace("开关与状态转移", "别的表"), "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 判定输入清单 | 处置 |", "|---|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |  |",
  ].join("\n");
  for (const heading of ["# 开关与状态转移", "## 开关与状态转移", "#### 开关与状态转移", " ### 开关与状态转移"]) {
    const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, section(heading)));
    assert.equal(status, 0, `${heading}：${out}`);
  }
  const five = rootResult(DESIGN.replace("### 开关与状态转移", "##### 开关与状态转移"));
  assert.equal(five.status, 1);
  assert.match(five.out, /设计文档章节「开关与状态转移」/);
});

test("root 边界：模板里的小节标题与表头和 gate 的要求一致（防模板与检查各自漂移）", () => {
  const tpl = fs.readFileSync(path.join(REPO, "skills/self/dev-workflow/tree-plant/templates/design.md"), "utf8");
  assert.match(tpl, /^### 开关与状态转移\s*$/m, "模板须有「### 开关与状态转移」小节");
  assert.match(tpl, /^\| 对象 \| 状态 \| 动作 \| 通道 \| 会话边界 \| 判定输入清单 \| 处置 \|$/m, "模板表头须是 gate 核对的七列");
  assert.match(tpl, /^### 方案对比\s*$/m, "模板须有「### 方案对比」小节（保护范围来源必答列的落点）");
  assert.match(tpl, /^### 编号对照\s*$/m, "模板须有「### 编号对照」小节（流程内部编号的解码落点）");
  assert.match(tpl, /^### 显式不做\s*$/m, "模板须有「### 显式不做」小节（registered 记号的登记落点）");
});

// ---------- docsDir ----------

test("docsDir：四文档与终态证明落配置的子目录，默认 docs/ 不被要求", () => {
  const dir = makeFixture({
    docsDir: "spec/tree",
    design: DESIGN.replaceAll("docs/design.md", "spec/tree/design.md"),
    factCheck: FACT_CHECK.replaceAll("docs/design.md", "spec/tree/design.md"),
  });
  try {
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "夹具不建默认目录");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["leaf"]]) {
      assert.equal(runCli(dir, args).status, 0, args.join(" "));
    }
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stderr);
    // 配了子目录，通过提示里的证明路径跟着变
    assert.match(harv.stdout, /报告：\.run\/report\.md \+ spec\/tree\/delivery\.md/);
    assert.doesNotMatch(harv.stdout, /docs\/delivery\.md/);
    const deliveryPath = path.join(dir, "spec", "tree", "delivery.md");
    const delivery = fs.readFileSync(deliveryPath, "utf8");
    assert.match(delivery, /终态：delivered/);
    // 终态证明自身不计入清洁度：未提交时重跑仍通过，入库后重跑不改脏
    assert.equal(runCli(dir, ["harvest"]).status, 0, "delivery.md 未提交时重跑 harvest 应仍通过");
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivery);
    commitAll(dir, "delivery");
    assert.equal(runCli(dir, ["harvest"]).status, 0);
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "");
    assert.equal(fs.existsSync(path.join(dir, "docs")), false, "全程不产生默认目录");

    // finish 的通过提示、acceptance.md 缺失时的报错同理
    const fin = runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    assert.match(fin.stdout, /终态证明：spec\/tree\/delivery\.md/);
    assert.doesNotMatch(fin.stdout, /docs\/delivery\.md/);
    fs.rmSync(path.join(dir, "spec", "tree", "acceptance.md"));
    const noAcceptance = runCli(dir, ["finish"]);
    assert.equal(noAcceptance.status, 1);
    assert.match(noAcceptance.stderr, /spec\/tree\/acceptance\.md 不存在/);
    assert.doesNotMatch(noAcceptance.stderr, /docs\/acceptance\.md/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** docsDir 的六种写法（独立审查 P2-10 逐个实测过）→ 归一后文档实际落在的相对目录 */
const DOCS_DIR_WRITINGS = [
  { raw: "spec/tree/", dir: "spec/tree" },
  { raw: "./spec", dir: "spec" },
  { raw: "spec//tree", dir: "spec/tree" },
  { raw: ".", dir: "" },
  { raw: "spec/tree/./", dir: "spec/tree" },
  { raw: "文档", dir: "文档" },
];

for (const w of DOCS_DIR_WRITINGS) {
  test(`docsDir 写成「${w.raw}」：归一为「${w.dir || "仓库根"}」，终态证明的清洁度豁免照样生效`, () => {
    const prefix = w.dir ? `${w.dir}/` : "";
    const dir = makeFixture({ docsDir: w.raw, factCheck: FACT_CHECK.replaceAll("docs/design.md", `${prefix}design.md`) });
    try {
      const first = runCli(dir, ["finish"]);
      assert.equal(first.status, 0, first.stdout + first.stderr);
      assert.ok(fs.existsSync(path.join(dir, w.dir, "delivery.md")), "终态证明落在归一后的目录");
      assert.ok(first.stdout.includes(`终态证明：${prefix}delivery.md`), `通过提示写归一后的路径：${first.stdout}`);
      // 豁免按归一后的路径字面匹配 git 报出的路径：不归一，未提交的终态证明自己会把第二次 finish 拦红
      const second = runCli(dir, ["finish"]);
      assert.equal(second.status, 0, `第二次 finish 应仍通过：${second.stdout}${second.stderr}`);
      commitAll(dir, "delivery");
      assert.equal(runCli(dir, ["finish"]).status, 0);
      assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "");
      assert.equal(fs.existsSync(path.join(dir, "docs")), false, "不产生默认目录");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("docsDir 中文目录：已提交的文档改动按原样路径豁免范围核对（git 不再输出八进制转义）", () => {
  const dir = makeFixture({
    docsDir: "文档",
    // 主干清单不含文档目录：文档改动只能靠四文档的豁免过关
    design: DESIGN.replace("- docs/\n", ""),
    factCheck: FACT_CHECK.replaceAll("docs/design.md", "文档/design.md"),
  });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    fs.appendFileSync(path.join(dir, "文档", "api.md"), "\n补充一段接口说明\n");
    commitAll(dir, "docs");
    const r = runCli(dir, ["trunk"]);
    assert.equal(r.status, 0, "已提交的文档改动应被豁免：" + r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("docsDir 边界：空值回落 docs", () => {
  const dir = makeFixture({ docsDir: "" });
  try {
    const fin = runCli(dir, ["finish"]);
    assert.equal(fin.status, 0);
    assert.match(fin.stdout, /终态证明：docs\/delivery\.md/, "空值回落 docs，提示路径仍是默认目录");
    assert.ok(fs.existsSync(path.join(dir, "docs", "delivery.md")));
    assert.equal(fs.existsSync(path.join(dir, "spec")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(".tree-plant.json 解析失败：各 gate 报可操作的错，不静默回落到 docs 继续跑", () => {
  const dir = makeFixture();
  try {
    fs.writeFileSync(path.join(dir, ".tree-plant.json"), '{"docsDir": "spec"');
    for (const args of [["root"], ["harvest"], ["finish"], ["trunk"], ["prune"]]) {
      const r = runCli(dir, args);
      assert.equal(r.status, 1, args[0]);
      const out = r.stdout + r.stderr;
      assert.match(out, /✗ \.tree-plant\.json 解析失败/, args[0]);
      assert.match(out, /修复：.*按该位置修正 JSON 语法后重跑（支持字段：testCommand、typecheckCommand、docsDir、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、upstream、evidenceRoots、designApproved、chain）/, args[0]);
    }
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "配置坏了不应带着回落的目录继续跑");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 实机 case 并发执行 ----------

/** 带「并发约束」列的 acceptance 表：rows 是 ccRow 拼出的 case 行 */
const CC_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 |", "|---|---|---|---|---|---|"];
/** 一行 case；cc 是「并发约束」单元格（空 = 与其他 case 同时运行） */
const ccRow = (id, cmd, expect = "exit:0", tag = "leaf", cc = "") => `| ${id} | 场景 | ${cmd} | ${expect} | ${tag} | ${cc} |`;
const ccTable = (...rows) => ["# 实机验收 case", "", ...CC_HEADER, ...rows, ""].join("\n");
/** 读 .run/timing-<阶段>.json */
const timingOf = (dir, phase) => JSON.parse(fs.readFileSync(path.join(dir, ".run", `timing-${phase}.json`), "utf8"));
const readText = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
/** 归一：提交哈希换成占位符——夹具每次新建，提交哈希每次都不同 */
const commits = (text) => text.replace(/\b[0-9a-f]{40}\b/g, "<commit>");
/** 记录去掉 generatedAt 与 hash 两行后的原文：键集合、键序、缩进都还在文本里 */
const recordText = (dir, phase) => commits(readText(dir, `.run/${phase}.json`).replace(/^ {2}"(?:generatedAt|hash)": "[^"]*",?\n/gm, ""));
/** 报告去掉「生成时间」一行后的原文（短哈希也在提交记录里） */
const reportText = (dir) => commits(readText(dir, ".run/report.md").replace(/^- 生成时间：.*\n/m, "")).replace(/^- [0-9a-f]{7,40} .*$/gm, "- <commit>");
/** 一条 case 往 .run/seq 追加「开始-编号」，sleep 之后追加「结束-编号」 */
const seqCmd = (id, sleep) => `mkdir -p .run && echo start-${id} >> .run/seq && sleep ${sleep} && echo end-${id} >> .run/seq`;
const seqLines = (dir) => fs.readFileSync(path.join(dir, ".run", "seq"), "utf8").trim().split("\n");
const at = (lines, mark) => {
  const i = lines.indexOf(mark);
  assert.ok(i >= 0, `序列里没有 ${mark}：${lines.join(" ")}`);
  return i;
};

/** 2.4.0（提交 d484353）在模式 1 回退夹具（SERIAL_ACCEPTANCE）上的原样输出——实施并发之前录下的基线。
 *  归一规则同下面的 commits、recordText、reportText：提交哈希换成占位符，记录去掉 generatedAt 与 hash 两行，报告去掉「生成时间」一行。
 *  模板字面量从行首写起、不缩进：缩进会成为被比较的文本的一部分。
 *  harvestDelivery 里的「修剪发现摘要」节是 2.6.0 起的交付证明 schema——本基线钉的是模式 1 的执行器行为，
 *  文档 schema 演进时随之更新这一段，不算破坏逐字节锚。 */
const SERIAL_240 = {
  finishStdout: "— 执行 2 条实机 case…\n✓ finish 通过 — 终态 delivered（终态证明：docs/delivery.md）\n",
  harvestStdout: "— 执行 2 条实机 case…\n✓ harvest 通过 — 终态 delivered（报告：.run/report.md + docs/delivery.md）\n",
  finishRecord: `{
  "phase": "finish",
  "pass": true,
  "results": [
    {
      "id": "T1",
      "cmd": "echo trunk-ok",
      "tag": "trunk",
      "pass": true,
      "exit": 0,
      "verdicts": [
        {
          "check": "exit:0",
          "ok": true,
          "note": ""
        }
      ],
      "outputTail": "trunk-ok\\n"
    },
    {
      "id": "B1",
      "cmd": "echo save-ok",
      "tag": "save",
      "pass": true,
      "exit": 0,
      "verdicts": [
        {
          "check": "exit:0",
          "ok": true,
          "note": ""
        },
        {
          "check": "contains:save-ok",
          "ok": true,
          "note": ""
        }
      ],
      "outputTail": "save-ok\\n"
    }
  ],
  "clean": true,
  "gitHead": "<commit>",
  "terminal": "delivered",
}`,
  harvestRecord: `{
  "phase": "harvest",
  "pass": true,
  "results": [
    {
      "id": "T1",
      "cmd": "echo trunk-ok",
      "tag": "trunk",
      "pass": true,
      "exit": 0,
      "verdicts": [
        {
          "check": "exit:0",
          "ok": true,
          "note": ""
        }
      ],
      "outputTail": "trunk-ok\\n"
    },
    {
      "id": "B1",
      "cmd": "echo save-ok",
      "tag": "save",
      "pass": true,
      "exit": 0,
      "verdicts": [
        {
          "check": "exit:0",
          "ok": true,
          "note": ""
        },
        {
          "check": "contains:save-ok",
          "ok": true,
          "note": ""
        }
      ],
      "outputTail": "save-ok\\n"
    }
  ],
  "clean": true,
  "terminal": "delivered",
}`,
  finishDelivery: `# 交付终态证明

- 终态：delivered
- root 基线 commit：（core 链无 root 基线，终态 HEAD 见提交记录）

## 实机 case 终态重跑（2 条，2 绿）

- ✓ T1（trunk）exit=0
- ✓ B1（save）exit=0

## 任务根与禁改清单核对

- core 链无枝记录；范围核对以任务根与 git 清洁快照替代

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
`,
  harvestDelivery: `# 交付终态证明

- 终态：delivered
- root 基线 commit：<commit>

## 实机 case 终态重跑（2 条，2 绿）

- ✓ T1（trunk）exit=0
- ✓ B1（save）exit=0

## 任务根与禁改清单核对

- save：✓ 改动在任务根内

## 修剪发现摘要

- fixed 1 / refuted 1 / registered 1
- 不修 P3：触发条件极端且后果有界

## 编号对照

- P1 = card-01 的修剪发现：写循环中 off 后仍写
- P2 = card-03 的修剪发现：并发竞态申报
- P3 = card-05 的修剪发现：极端环境登记

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
`,
  report: `# tree-plant 终态报告

- 终态：delivered

## 实机 case（2 条，2 绿）

- ✓ T1（trunk）exit=0
- ✓ B1（save）exit=0

## 修剪发现（fixed/refuted/registered）

- [fixed] P1（card-01）写循环中 off 后仍写
- [refuted] P2（card-03）并发竞态申报
- [registered] P3（card-05）极端环境登记

## 残余风险

- A2：环境未实测
- [修剪登记] P3：触发条件极端且后果有界

## 交付文件清单

- .gitignore
- .tree-plant.json
- docs/acceptance.md
- docs/api.md
- docs/design.md
- docs/fact-check.md
- package.json
- probe/off-mid.mjs
- src/guard.mjs
- src/xv/cli.mjs
- test/all.test.mjs

## case 输出索引（尾部）

- T1: trunk-ok⏎
- B1: save-ok⏎

## 提交记录

- <commit>
- <commit>
- 
`
};

/** 模式 1 回退夹具的 acceptance 表：基线 SERIAL_240 就是按它录的 */
const SERIAL_ACCEPTANCE = [
  "# 实机验收 case", "",
  "| 编号 | 场景 | 命令 | 预期 | 关联 |",
  "|---|---|---|---|---|",
  "| T1 | 装载并保存 | echo trunk-ok | exit:0 | trunk |",
  "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
  "",
].join("\n");

test("模式 1 回退：没有并发约束的表配 caseConcurrency 为 1 时，finish 与 harvest 的输出与 2.4.0 录下的基线逐字节相同", () => {
  let dir = makeFixture({ config: { caseConcurrency: 1 }, acceptance: SERIAL_ACCEPTANCE });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, SERIAL_240.finishStdout);
    assert.equal(r.stderr, "");
    assert.equal(recordText(dir, "finish"), SERIAL_240.finishRecord);
    assert.equal(commits(readText(dir, "docs/delivery.md")), SERIAL_240.finishDelivery);
    // 耗时文件是新文件，不在逐字节相同的范围里；模式 1 也写，串行基线的耗时才量得出来
    assert.deepEqual([timingOf(dir, "finish").mode, timingOf(dir, "finish").cap, timingOf(dir, "finish").caseMs.length], ["fixed", 1, 2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // harvest 腿走 root 静态检查：设计文档的 case 引用收窄到 SERIAL 表里真实存在的 T1/B1
  const serialDesign = DESIGN
    .replace("| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | B2 | 需求原句：任务说明第 3 段「关闭彻底」 |", "| G2 | 关闭彻底 | 关闭后不再写入 | 机制：命令开关 | 不可机验：需人工观测 | 需求原句：任务说明第 3 段「关闭彻底」 |")
    .replace("| 关闭后零写入 | 文件系统状态 | B2 |", "| 关闭后零写入 | 文件系统状态 | T1 |");
  dir = makeFixture({ config: { caseConcurrency: 1 }, acceptance: SERIAL_ACCEPTANCE, design: serialDesign });
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, SERIAL_240.harvestStdout);
    assert.equal(r.stderr, "");
    assert.equal(recordText(dir, "harvest"), SERIAL_240.harvestRecord);
    assert.equal(commits(readText(dir, "docs/delivery.md")), SERIAL_240.harvestDelivery);
    assert.equal(reportText(dir), SERIAL_240.report);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("模式 1（有约束的表）：按前置排序执行，前置排在其后继之前；前置未通过时后继记「未执行」", () => {
  // 前置排在后继之后：执行顺序按前置先行（耗时文件可见），results 行序与 3.0.0 起的两种模式统一为表行序
  const dir = makeFixture({
    config: { caseConcurrency: 1 },
    acceptance: ccTable(ccRow("C2", "echo two", "exit:0", "leaf", "C1"), ccRow("C1", "echo one")),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(runRecord(dir, "finish").results.map((x) => x.id), ["C2", "C1"], "results 按表行序");
    assert.deepEqual(timingOf(dir, "finish").caseMs.map((c) => c.id), ["C1", "C2"], "执行顺序按前置先行");
    assert.equal(runRecord(dir, "finish").concurrency, undefined, "模式 1 不加 concurrency 键");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const failing = makeFixture({
    config: { caseConcurrency: 1 },
    acceptance: ccTable(ccRow("C1", "exit 1"), ccRow("C2", "echo two", "exit:0", "leaf", "C1")),
  });
  try {
    assert.equal(runCli(failing, ["finish"]).status, 1);
    const [c1, c2] = runRecord(failing, "finish").results;
    assert.equal(c1.pass, false);
    assert.equal(c2.pass, false);
    assert.deepEqual(c2.verdicts, [{ check: "未执行", ok: false, note: "前置 C1 未通过，本条未执行" }]);
    assert.deepEqual(timingOf(failing, "finish").caseMs.map((c) => c.id), ["C1"], "未执行的 case 没有耗时记录");
  } finally {
    fs.rmSync(failing, { recursive: true, force: true });
  }
  // 三条链、后继排在它前置前面：执行顺序 C1、C2、C3；results 按表行序（C3、C2、C1），两条后继各点名自己的前置
  const chain = makeFixture({
    config: { caseConcurrency: 1 },
    acceptance: ccTable(ccRow("C3", "echo three", "exit:0", "leaf", "C2"), ccRow("C2", "echo two", "exit:0", "leaf", "C1"), ccRow("C1", "exit 1")),
  });
  try {
    assert.equal(runCli(chain, ["finish"]).status, 1);
    const results = runRecord(chain, "finish").results;
    assert.deepEqual(results.map((x) => x.id), ["C3", "C2", "C1"]);
    assert.deepEqual(results.map((x) => x.verdicts[0].note), ["前置 C2 未通过，本条未执行", "前置 C1 未通过，本条未执行", ""]);
  } finally {
    fs.rmSync(chain, { recursive: true, force: true });
  }
  // 没跑的 case 在控制台出声：没有约束的表走不到这一步，模式 1 的控制台仍与 2.4.0 相同（见上面的基线比对）
  const silent = makeFixture({
    config: { caseConcurrency: 1 },
    acceptance: ccTable(ccRow("C1", "exit 1"), ccRow("C2", "echo two", "exit:0", "leaf", "C1")),
  });
  try {
    const r = runCli(silent, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /— 执行 2 条实机 case…\n  ✗ C2 未执行（前置 C1 未通过）\n✗ finish 未通过 — 终态 blocked-needs-user\n$/);
  } finally {
    fs.rmSync(silent, { recursive: true, force: true });
  }
});

test("并发确实发生：固定 3 路跑 6 条 sleep 1，墙钟远低于串行；results 保持表行序、字段不变", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(...Array.from({ length: 6 }, (_, i) => ccRow(`C${i + 1}`, "sleep 1; echo ok"))),
  });
  try {
    const t0 = Date.now();
    const r = runCli(dir, ["finish"]);
    const wallMs = Date.now() - t0;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /— 执行 6 条实机 case（并发度固定 3）…/);
    // 串行不少于 6 秒；阈值给机器负载留了余量
    assert.ok(wallMs < 4500, `墙钟 ${wallMs} 毫秒`);
    const record = runRecord(dir, "finish");
    assert.deepEqual(record.concurrency, { mode: "fixed", cap: 3, peak: 3, downshifts: 0, fallback: null, timeouts: 0, rechecks: [] });
    assert.deepEqual(record.results.map((x) => x.id), ["C1", "C2", "C3", "C4", "C5", "C6"]);
    assert.deepEqual(Object.keys(record.results[0]), ["id", "cmd", "tag", "pass", "exit", "verdicts", "outputTail"]);
    assert.match(readText(dir, "docs/delivery.md"), /^- case 并发度：固定 3$/m);
    assert.deepEqual(timingOf(dir, "finish").caseMs.map((c) => [c.run, c.alone]), Array.from({ length: 6 }, () => ["main", false]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("自适应是缺省值：不配字段时 mode 为 auto、cap 为 3；各阶段都写耗时文件，终态证明与报告带并发度摘要", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) {
      assert.equal(runCli(dir, args).status, 0, args.join(" "));
    }
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stderr);
    assert.match(harv.stdout, /— 执行 3 条实机 case（并发度自适应：上限 3，起步 1）…/);
    for (const phase of ["trunk", "branch-save", "branch-gov", "leaf", "harvest"]) {
      assert.equal(runRecord(dir, phase).concurrency.mode, "auto", phase);
      assert.equal(runRecord(dir, phase).concurrency.cap, 3, phase);
      // 耗时文件名以 timing- 开头，不被 harvest 的「branch- 开头」枚举当成枝记录——被当成记录的话上面的 harvest 过不了哈希校验
      assert.deepEqual(Object.keys(timingOf(dir, phase)), ["phase", "generatedAt", "mode", "cap", "adjustments", "caseMs"], phase);
      assert.equal(timingOf(dir, phase).caseMs.length, runRecord(dir, phase).results.length, phase);
    }
    assert.match(readText(dir, "docs/delivery.md"), /^- case 并发度：自适应，上限 3$/m);
    // 不断言峰值取值：它随机器负载变
    assert.match(readText(dir, ".run/report.md"), /^- case 并发度：自适应，上限 3（峰值 \d+，降低 0 次，独占复验 0 条）$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("配置校验：caseConcurrency 非法时 root 记录里「caseConcurrency 取值合法」为红；执行 case 的阶段在入口就退出", () => {
  for (const bad of [0, -1, 2.5, "2", "AUTO"]) {
    const dir = makeFixture({ config: { caseConcurrency: bad, testCommand: `node -e "require('node:fs').writeFileSync('suite-ran', '')"` } });
    try {
      const received = JSON.stringify(bad).replaceAll(".", "\\.");
      const root = runCli(dir, ["root"]);
      assert.equal(root.status, 1, String(bad));
      const check = runRecord(dir, "root").checks.find((c) => c.name === "caseConcurrency 取值合法");
      assert.equal(check.pass, false);
      assert.match(check.detail, new RegExp(`^\\.tree-plant\\.json 的 caseConcurrency 非法（收到 ${received}）——写成 "auto" 或 ≥1 的整数（如 3）；要用 2\\.4\\.0 的串行行为写 1$`));
      // full 链的 leaf 与 core 链的 finish（没有 root 拦这一道）都在入口拦下：不跑单测套件，不执行 case，不写记录
      for (const phase of ["leaf", "finish"]) {
        const r = runCli(dir, [phase]);
        assert.equal(r.status, 1, `${bad} ${phase}`);
        assert.match(r.stderr, new RegExp(`✗ \\.tree-plant\\.json 的 caseConcurrency 非法（收到 ${received}）\\n  修复：写成 "auto" 或 ≥1 的整数（如 3）；要用 2\\.4\\.0 的串行行为写 1\\n$`));
        assert.equal(fs.existsSync(path.join(dir, "suite-ran")), false, `${bad} ${phase}：不应跑单测套件`);
        assert.equal(fs.existsSync(path.join(dir, ".run", `${phase}.json`)), false, `${bad} ${phase}：不应写记录`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("并发度配置的取值：不写或 auto 是自适应，≥1 的整数是固定并发度，其余原样报回", () => {
  assert.deepEqual([parseCaseConcurrency(undefined), parseCaseConcurrency("auto"), parseCaseConcurrency(1), parseCaseConcurrency(7)], [
    { mode: "auto", value: null },
    { mode: "auto", value: null },
    { mode: "fixed", value: 1 },
    { mode: "fixed", value: 7 },
  ]);
  for (const bad of [0, -3, 2.5, "2", "Auto", " auto", null, true, {}, []]) {
    assert.throws(
      () => parseCaseConcurrency(bad),
      (err) => err instanceof GateFailure
        && /^\.tree-plant\.json 的 caseConcurrency 非法（收到 .+）$/.test(err.message)
        && err.hint === `写成 "auto" 或 ≥1 的整数（如 3）；要用 2.4.0 的串行行为写 1`,
      String(bad),
    );
  }
  // 报回去的是原值：字符串带引号，与写进 JSON 的样子一致
  for (const [bad, received] of [["2", '"2"'], [null, "null"], [{}, "{}"]]) {
    assert.throws(() => parseCaseConcurrency(bad), (err) => err.message === `.tree-plant.json 的 caseConcurrency 非法（收到 ${received}）`);
  }
});

// ---------- 并发约束 ----------

test("前置校验：引用不存在的编号、自引用、成环、跨关联列、重复编号、记号笔误——root 与 finish 都点名报错并给修复提示", () => {
  const cases = [
    { name: "引用不存在的编号", rows: [ccRow("C1", "echo a", "exit:0", "leaf", "C9")], red: /✗ case C1 的并发约束引用了不存在的编号：C9\n  修复：改成 acceptance\.md 里真实存在的编号，或删掉这个记号；前置不能是本条自己，约束列只写编号或 独占\n$/ },
    { name: "自引用", rows: [ccRow("C1", "echo a", "exit:0", "leaf", "C1")], red: /✗ case C1 的并发约束引用了自己\n  修复：.*前置不能是本条自己/ },
    { name: "两条 case 互为前置", rows: [ccRow("C1", "echo a", "exit:0", "leaf", "C2"), ccRow("C2", "echo b", "exit:0", "leaf", "C1")], red: /✗ 并发约束存在循环：C1 → C2 → C1\n  修复：去掉环上的一条前置\n$/ },
    { name: "跨关联列", rows: [ccRow("T1", "echo a", "exit:0", "trunk"), ccRow("B2", "echo b", "exit:0", "save", "T1")], red: /✗ case B2 的前置 T1 不在同一个关联列（B2 关联 save，T1 关联 trunk）\n  修复：把前置改到同一个关联列，或让本条 case 自己准备状态\n$/ },
    { name: "写了约束的表重复编号", rows: [ccRow("C1", "echo a"), ccRow("C1", "echo b"), ccRow("C2", "echo c", "exit:0", "leaf", "C1")], red: /✗ acceptance 表存在重复编号：C1\n  修复：写了并发约束时编号须唯一/ },
    { name: "独占运行 笔误", rows: [ccRow("C1", "echo a", "exit:0", "leaf", "独占运行")], red: /✗ case C1 的并发约束引用了不存在的编号：独占运行\n  修复：.*约束列只写编号或 独占\n$/ },
  ];
  for (const c of cases) {
    const dir = makeFixture({ acceptance: ccTable(...c.rows) });
    try {
      // 校验对整张表做、先于阶段按关联列过滤：root 就拦下；finish 走的是同一个解析入口
      for (const phase of ["root", "finish"]) {
        const r = runCli(dir, [phase]);
        assert.equal(r.status, 1, `${c.name} ${phase}`);
        assert.match(r.stderr, c.red, `${c.name} ${phase}`);
        assert.equal(fs.existsSync(path.join(dir, ".run", `${phase}.json`)), false, `${c.name} ${phase}：拒绝时不写记录`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // 没写并发约束的表不查编号是否唯一：2.4.0 的行为不变
  const dup = makeFixture({
    acceptance: ["# c", "", "| 编号 | 场景 | 命令 | 预期 | 关联 |", "|---|---|---|---|---|", "| C1 | s | echo a | exit:0 | trunk |", "| C1 | s | echo b | exit:0 | trunk |", ""].join("\n"),
  });
  try {
    assert.equal(runCli(dup, ["finish"]).status, 0);
  } finally {
    fs.rmSync(dup, { recursive: true, force: true });
  }
});

test("模板与门禁一致：templates/acceptance.md 的 case 表带「并发约束」列，示例行的约束能被 gate 解析并通过校验", () => {
  const tpl = readText(REPO, "skills/self/dev-workflow/tree-plant/templates/acceptance.md");
  assert.match(tpl, /^\| 编号 \| 场景 \| 命令 \| 预期 \| 关联 \| 并发约束 \| 形态 \| 超时 \| 资源 \| 副作用 \|$/m, "模板表头须带「并发约束」「形态」「超时」「资源」「副作用」列");
  // 整份模板当 acceptance.md 跑 root：表头被命中，示例行里的前置与独占记号合法
  const dir = makeFixture({ acceptance: tpl });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0, "模板的 case 表应能被 gate 解析");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 那一列确实是 gate 读的约束列，不是被忽略的多余列：把示例行的前置改成不存在的编号，root 拒绝
  const broken = tpl.replace("| 枝名 | B1 |", "| 枝名 | B99 |");
  assert.notEqual(broken, tpl, "模板里应有「前置 B1」的示例行");
  const bad = makeFixture({ acceptance: broken });
  try {
    const r = runCli(bad, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /✗ case B2 的并发约束引用了不存在的编号：B99/);
  } finally {
    fs.rmSync(bad, { recursive: true, force: true });
  }
});

test("前置顺序：后继 case 等前置通过后才启动——固定 3 路下，前置 sleep 1 之后写的状态后继读得到", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(
      ccRow("C1", "mkdir -p .run && sleep 1 && echo base >> .run/dep.txt"),
      ccRow("C2", `mkdir -p .run && echo more >> .run/dep.txt && test "$(cat .run/dep.txt)" = "$(printf 'base\\nmore')"`, "exit:0", "leaf", "C1"),
    ),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // 两条都是单独执行：后继没有与前置同时启动
    assert.deepEqual(timingOf(dir, "finish").caseMs.map((c) => [c.id, c.alone]), [["C1", true], ["C2", true]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("前置最终未通过：后继与后继的后继都记「未执行」，标记文件不存在，门禁不等待", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(
      ccRow("C1", "sleep 0.3; exit 1", "exit:0", "leaf", "独占"),
      ccRow("C2", "mkdir -p .run && touch .run/c2-ran", "exit:0", "leaf", "C1"),
      ccRow("C3", "mkdir -p .run && touch .run/c3-ran", "exit:0", "leaf", "C2"),
    ),
  });
  try {
    const t0 = Date.now();
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.ok(Date.now() - t0 < 2000, "前置最终未通过时不等待后继");
    const results = runRecord(dir, "finish").results;
    assert.deepEqual(results.map((x) => x.pass), [false, false, false]);
    assert.deepEqual(results[1].verdicts, [{ check: "未执行", ok: false, note: "前置 C1 未通过，本条未执行" }]);
    assert.deepEqual(results[2].verdicts, [{ check: "未执行", ok: false, note: "前置 C2 未通过，本条未执行" }]);
    assert.match(r.stdout, /✗ C2 未执行（前置 C1 未通过）\n.*✗ C3 未执行（前置 C2 未通过）/);
    assert.equal(fs.existsSync(path.join(dir, ".run", "c2-ran")), false);
    assert.equal(fs.existsSync(path.join(dir, ".run", "c3-ran")), false);
    // C1 是单独执行的（标了独占）：单独执行还红与并发无关，不复验
    assert.deepEqual(runRecord(dir, "finish").concurrency.rechecks, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 后继排在它前置前面的表：未执行的原因照样点名它自己的前置（前置自己也是未执行）
  const reversed = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(
      ccRow("C3", "mkdir -p .run && touch .run/c3-ran", "exit:0", "leaf", "C2"),
      ccRow("C2", "mkdir -p .run && touch .run/c2-ran", "exit:0", "leaf", "C1"),
      ccRow("C1", "exit 1"),
    ),
  });
  try {
    assert.equal(runCli(reversed, ["finish"]).status, 1);
    const [c3, c2] = runRecord(reversed, "finish").results;
    assert.deepEqual([c3.verdicts[0].note, c2.verdicts[0].note], ["前置 C2 未通过，本条未执行", "前置 C1 未通过，本条未执行"]);
    assert.equal(fs.existsSync(path.join(reversed, ".run", "c2-ran")), false);
    assert.equal(fs.existsSync(path.join(reversed, ".run", "c3-ran")), false);
  } finally {
    fs.rmSync(reversed, { recursive: true, force: true });
  }
});

test("终态报告：未执行的 case 在报告行里带上原因——它的退出码与超时终止一样是 null，不带原因分不清", () => {
  // C1 依赖仓里的一个标记文件：撤掉它并提交，就能在四文档不变的前提下让 C1 红、C2 未执行
  const dir = makeFixture({
    acceptance: ccTable(
      ccRow("T1", "echo trunk-ok", "exit:0;contains:trunk-ok", "trunk"),
      ccRow("B1", "echo save-ok", "exit:0;contains:save-ok", "save"),
      ccRow("B2", "echo gov-ok", "exit:0;contains:gov-ok", "gov"),
      ccRow("C1", "test -f ok.marker"),
      ccRow("C2", "echo dep", "exit:0", "leaf", "C1"),
    ),
  });
  try {
    fs.writeFileSync(path.join(dir, "ok.marker"), "");
    commitAll(dir, "marker");
    runFullChainToPrune(dir);
    fs.rmSync(path.join(dir, "ok.marker"));
    commitAll(dir, "marker down");
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    const report = readText(dir, ".run/report.md");
    assert.match(report, /^- ✗ C1（leaf）exit=1$/m);
    assert.match(report, /^- ✗ C2（leaf）exit=null——前置 C1 未通过，本条未执行$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("独占：标了独占的 case 运行期间没有别的 case，也不挡它后面的普通 case；排在表头时别的 case 等它跑完", () => {
  /** 固定 3 路跑 rows，返回序列文件与耗时文件 */
  const runExclusive = (...rows) => {
    const dir = makeFixture({ config: { caseConcurrency: 3 }, acceptance: ccTable(...rows) });
    try {
      const r = runCli(dir, ["finish"]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return { lines: seqLines(dir), alone: timingOf(dir, "finish").caseMs.filter((c) => c.alone).map((c) => c.id) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  // 独占 case 在中间：先启动的三条没跑完它就等着
  const middle = runExclusive(
    ccRow("C1", seqCmd("C1", 0.3)), ccRow("C2", seqCmd("C2", 0.3)), ccRow("C3", seqCmd("C3", 0.3)),
    ccRow("X", seqCmd("X", 0.3), "exit:0", "leaf", "独占"),
    ccRow("C5", seqCmd("C5", 0.3)), ccRow("C6", seqCmd("C6", 0.3)),
  );
  assert.equal(at(middle.lines, "end-X"), at(middle.lines, "start-X") + 1, "独占 case 的开始与结束之间没有别的编号");
  // 它后面的普通 case 没有被它挡住：编号晚于它的 case 早于它的「开始」
  assert.ok(at(middle.lines, "start-C5") < at(middle.lines, "start-X"));
  assert.ok(at(middle.lines, "start-C6") < at(middle.lines, "start-X"));
  assert.deepEqual(middle.alone, ["X"]);
  // 独占 case 在表头：在跑数为 0 时它先启动；只在启动那一刻要求在跑数为 0 的话，它会被紧跟着启动的 case 撞上
  const head = runExclusive(ccRow("X", seqCmd("X", 0.3), "exit:0", "leaf", "独占"), ccRow("C1", seqCmd("C1", 0.3)), ccRow("C2", seqCmd("C2", 0.3)));
  assert.deepEqual(head.lines.slice(0, 2), ["start-X", "end-X"]);
  assert.deepEqual(head.alone, ["X"]);
});

test("独占加前置：前置通过后独占 case 才启动且期间没有别的 case；以它为前置的 case 在它通过之后才启动", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(
      ccRow("P", seqCmd("P", 0.1)),
      ccRow("F1", seqCmd("F1", 1.5)),
      ccRow("F2", seqCmd("F2", 1.5)),
      ccRow("X", seqCmd("X", 0.1), "exit:0", "leaf", "独占 P"),
      ccRow("D", seqCmd("D", 0), "exit:0", "leaf", "X"),
    ),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = seqLines(dir);
    // 前置 P 比填充 case 早结束：没有独占约束的话 X 本可以在 P 结束后就启动
    assert.ok(at(lines, "end-P") < at(lines, "end-F1"), "场景前提：P 早于填充 case 结束");
    for (const id of ["P", "F1", "F2"]) assert.ok(at(lines, `end-${id}`) < at(lines, "start-X"), `${id} 结束应早于 X 开始`);
    assert.equal(at(lines, "end-X"), at(lines, "start-X") + 1, "独占 case 的开始与结束之间没有别的编号");
    assert.ok(at(lines, "start-D") > at(lines, "end-X"), "后继在独占 case 通过之后才启动");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("独占复验通过：并发下红的 case 单独再跑通过即判通过，记录与耗时文件点名，提示写 独占 或补前置", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: ccTable(
      ccRow("L", "sleep 1.5; mkdir -p .run && touch .run/mark"),
      ccRow("S", "sleep 0.3; test -f .run/mark && echo mark-ok", "contains:mark-ok"),
    ),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const record = runRecord(dir, "finish");
    assert.equal(record.results.find((x) => x.id === "S").pass, true);
    assert.deepEqual(record.concurrency.rechecks, [{ id: "S", exclusive: true, mainExit: 1, mainFailed: ["contains:mark-ok"] }]);
    assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id === "S").map((c) => c.run), ["main", "recheck"]);
    assert.match(r.stdout, /✗ S \d+\.\ds（exit 1，待独占复验）\n.*\n— 并发轮结束：1 条已到终态，1 条转入独占复验…\n.*✓ S \d+\.\ds（独占复验）\n/);
    assert.match(r.stdout, /✓ finish 通过（1 条 case 经独占复验通过，待标独占） — 终态 delivered/);
    assert.match(r.stderr, /  ！case S 并发下未通过、单独运行通过：在 acceptance\.md 的「并发约束」列给它写 独占，或补前置\n$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("独占复验不过：复验仍未通过则判红，该 case 只执行两次，后继记「未执行」", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 2 },
    acceptance: ccTable(
      ccRow("F", "sleep 0.2; exit 1"),
      ccRow("G", "sleep 0.3; echo ok"),
      ccRow("D", "echo dep", "exit:0", "leaf", "F"),
    ),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const record = runRecord(dir, "finish");
    assert.deepEqual(record.concurrency.rechecks, [{ id: "F", exclusive: false, mainExit: 1, mainFailed: ["exit:0"] }]);
    assert.deepEqual(timingOf(dir, "finish").caseMs.filter((c) => c.id === "F").map((c) => c.run), ["main", "recheck"]);
    assert.deepEqual(record.results.find((x) => x.id === "D").verdicts, [{ check: "未执行", ok: false, note: "前置 F 未通过，本条未执行" }]);
    assert.match(r.stdout, /✓ G \d+\.\ds\n— 并发轮结束：1 条已到终态，1 条转入独占复验…\n.*✗ F \d+\.\ds（独占复验未通过）\n.*✗ D 未执行（前置 F 未通过）\n/);
    assert.match(r.stdout, /✗ finish 未通过（1 条 case 独占复验未通过） — 终态 blocked-needs-user\n$/);
    assert.doesNotMatch(r.stderr, /单独运行通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("复验的触发条件：超时终止的不复验，单独执行过的不复验，其余未通过的复验", () => {
  const failed = { pass: false, exit: 1 };
  assert.equal(eligibleForRecheck(failed, false), true);
  assert.equal(eligibleForRecheck({ pass: false, exit: null }, false), false, "退出码为 null = 超时终止");
  assert.equal(eligibleForRecheck(failed, true), false, "单独执行还红，与并发无关");
  assert.equal(eligibleForRecheck({ pass: true, exit: 0 }, false), false);
});

// ---------- 调度循环（假执行器） ----------

/** 假执行器：started 记下启动顺序；finish(id, pass, exit) 让那条 case 以给定结果结束 */
function fakeExec() {
  const started = [];
  const gates = new Map();
  const exec = (c) => new Promise((resolve) => {
    started.push(c.id);
    gates.set(c.id, resolve);
  });
  const finish = (id, pass = true, exit = pass ? 0 : 1) => gates.get(id)({ result: { id, pass, exit, verdicts: [], outputTail: "" }, timedOut: exit === null, ms: 1 });
  return { exec, started, finish };
}
const theCase = (id, after = [], exclusive = false) => ({ id, after, exclusive });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("调度循环：results 按表行序下标写回，不按完成顺序；一条未通过时其余照常跑完", async () => {
  const x = fakeExec();
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("C")], { exec: x.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"]);
  x.finish("C");
  // A 超时终止（退出码 null）：不复验，直接到终态
  x.finish("A", false, null);
  x.finish("B");
  const out = await run;
  assert.deepEqual(out.results.map((r) => [r.id, r.pass]), [["A", false], ["B", true], ["C", true]]);
  assert.deepEqual([out.peak, out.pending, out.blocked, out.skipped], [3, [], [], []]);
});

test("调度循环：并发度调低时不打断在跑的 case，只是暂不启动新的；生效并发度变了就叫醒等待中的循环", async () => {
  let cap = 3;
  let notify = null;
  const x = fakeExec();
  const options = {
    exec: x.exec,
    limit: () => cap,
    subscribe: (fn) => {
      notify = fn;
      return () => {};
    },
  };
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("C"), theCase("D"), theCase("E")], options);
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"]);
  // 调低到 1：在跑的三条不打断；结束后只要还有在跑的就不再启动
  cap = 1;
  x.finish("A");
  x.finish("B");
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C"], "在跑数降到 0 之前不启动 D");
  // 调回 3：没有 case 结束，循环也要被叫醒并启动 D、E
  cap = 3;
  notify();
  await tick();
  assert.deepEqual(x.started, ["A", "B", "C", "D", "E"]);
  x.finish("C");
  x.finish("D");
  x.finish("E");
  assert.equal((await run).peak, 3);
});

test("调度循环：独占 case 等在跑数归零才启动，启动不了也不挡后面的普通 case；它运行期间不启动别的 case", async () => {
  // 独占 case 排在后面：先启动的普通 case 没跑完它就一直等，但不妨碍普通 case 占满槽位
  const late = fakeExec();
  const run = runConcurrent([theCase("A"), theCase("B"), theCase("X", [], true)], { exec: late.exec, limit: () => 2 });
  await tick();
  assert.deepEqual(late.started, ["A", "B"]);
  late.finish("A");
  await tick();
  assert.deepEqual(late.started, ["A", "B"], "还有 case 在跑，独占 case 继续等");
  late.finish("B");
  await tick();
  assert.deepEqual(late.started, ["A", "B", "X"]);
  late.finish("X");
  const out = await run;
  assert.deepEqual([out.peak, out.results.map((r) => r.id)], [2, ["A", "B", "X"]]);
  // 独占 case 排在表头：在跑数为 0 时它先启动，它跑完之前别的 case 不启动——否则它就不是独占了
  const head = fakeExec();
  const second = runConcurrent([theCase("X", [], true), theCase("A"), theCase("B")], { exec: head.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(head.started, ["X"]);
  head.finish("X");
  await tick();
  assert.deepEqual(head.started, ["X", "A", "B"]);
  head.finish("A");
  head.finish("B");
  await second;
});

test("调度循环：前置最终未通过时后继记未执行；前置进入待复验时后继只是等着", async () => {
  // 前置单独执行（在跑数归零时才轮到它）还红：不复验 = 最终未通过，两条后继都记未执行
  const alone = fakeExec();
  const first = runConcurrent([theCase("P"), theCase("D", ["P"]), theCase("E", ["D"])], { exec: alone.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(alone.started, ["P"]);
  alone.finish("P", false);
  const out = await first;
  assert.deepEqual([out.skipped, out.pending, out.blocked], [[1, 2], [], []]);
  assert.equal(out.results[0].pass, false);
  // 前置与其他 case 同时在跑过：转入待复验，后继被它挡住、不运行也不记未执行
  const shared = fakeExec();
  const second = runConcurrent([theCase("P"), theCase("F"), theCase("D", ["P"]), theCase("E", ["D"])], { exec: shared.exec, limit: () => 3 });
  await tick();
  assert.deepEqual(shared.started, ["P", "F"]);
  shared.finish("F");
  shared.finish("P", false);
  const out2 = await second;
  // 被挡住的后继没有结果，也没被记成未执行
  assert.deepEqual([out2.pending, out2.blocked, out2.skipped], [[0], [2, 3], []]);
  assert.deepEqual(Array.from(out2.results, (r) => r?.id), [undefined, "F", undefined, undefined]);
});

test("调度停滞：循环结束却还有 case 到不了终态时不等待，抛错并点名 case", { timeout: 5000 }, async () => {
  const x = fakeExec();
  // 直接给它前置不在集合里的 case（校验已拦下的写法）
  await assert.rejects(
    runConcurrent([theCase("C1", ["C9"])], { exec: x.exec, limit: () => 2 }),
    (e) => e instanceof GateFailure && e.message === "调度停滞：case C1 到不了终态" && /这是执行器的缺陷。临时把 \.tree-plant\.json 的 caseConcurrency 写成 1 重跑，并连同 \.run\/timing-<阶段>\.json 与 acceptance\.md 一起报告/.test(e.hint),
  );
  assert.deepEqual(x.started, []);
});

test("执行顺序：有前置的排在其全部前置之后，其余保持表行序", () => {
  assert.deepEqual(planOrder([theCase("C1"), theCase("C2"), theCase("C3")]).map((c) => c.id), ["C1", "C2", "C3"]);
  assert.deepEqual(planOrder([theCase("C2", ["C1"]), theCase("C1"), theCase("C3")]).map((c) => c.id), ["C1", "C3", "C2"]);
  assert.deepEqual(planOrder([theCase("C3", ["C2"]), theCase("C2", ["C1"]), theCase("C1")]).map((c) => c.id), ["C1", "C2", "C3"]);
});

// ---------- 自适应控制器（假采样点、假时间） ----------

/** 全绿采样点：CPU 忙碌率 0.1、内存可用率 0.5、磁盘可用 100 GiB；fields 覆盖个别指标 */
const green = (fields = {}) => ({ cpuBusy: 0.1, memFree: 0.5, diskFree: 100 * 2 ** 30, ...fields });
/** 建一个控制器并记下每次调整；feed 喂一个采样点，t 是采样时刻（毫秒） */
function controllerUnderTest(cap) {
  const adjustments = [];
  const controller = createAdaptiveController({ cap, onAdjust: (a) => adjustments.push({ ...a }) });
  return { controller, adjustments, feed: (sample, t) => controller.observe(sample, t) };
}
/** 每 2 秒一个全绿采样点，从 from 起把并发度加到 target；返回最后一次采样的时刻 */
function rampUp(c, from, target) {
  let t = from;
  while (c.controller.limit < target) c.feed(green(), (t += 2000));
  return t;
}

test("控制器：连续全绿 5 秒才加 1，每次加 1 之后重新计时，到上限不再变", () => {
  const c = controllerUnderTest(3);
  assert.deepEqual([c.controller.limit, c.controller.effective(), c.controller.failed, c.controller.fallback, c.controller.downshifts], [1, 1, false, null, 0]);
  // 第 2 秒记绿区起点，第 8 秒 1→2，第 16 秒 2→3
  assert.equal(rampUp(c, 0, 3), 16000);
  assert.deepEqual(c.adjustments, [
    { kind: "raise", from: 1, to: 2, cause: "资源余量充足", atMs: 6000 },
    { kind: "raise", from: 2, to: 3, cause: "资源余量充足", atMs: 14000 },
  ]);
  let t = 16000;
  for (let i = 0; i < 6; i++) c.feed(green(), (t += 2000));
  assert.equal(c.controller.limit, 3);
  assert.equal(c.adjustments.length, 2);
  // 黄区打断连续全绿：绿区起点重记，重新满 5 秒才加 1
  const d = controllerUnderTest(3);
  t = rampUp(d, 0, 2);
  d.feed(green({ cpuBusy: 0.8 }), (t += 2000));
  for (let i = 0; i < 3; i++) d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 2, "黄区之后只全绿了 4 秒");
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 3);
});

test("控制器：内存可用率 1 个采样点低于 8% 立即减半并进入冷却；CPU 连续 2 个采样点不低于 90% 才降", () => {
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  c.feed(green({ memFree: 0.05 }), (t += 2000));
  const tRed = t;
  assert.deepEqual([c.controller.limit, c.controller.downshifts, c.controller.effective()], [1, 1, 1]);
  assert.deepEqual(c.adjustments.at(-1), { kind: "lower", from: 3, to: 1, cause: "内存可用率 5%，低于 8%", atMs: tRed - 2000 });
  // 之后全绿 10 秒仍是 1（冷却 60 秒内不加回去）；全绿满 60 秒变 2
  for (let i = 0; i < 5; i++) c.feed(green(), (t += 2000));
  assert.equal(c.controller.limit, 1);
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed + 60000);

  const d = controllerUnderTest(3);
  t = rampUp(d, 0, 3);
  d.feed(green({ cpuBusy: 0.95 }), (t += 2000));
  assert.equal(d.controller.limit, 3, "CPU 0.95 一个采样点不动作");
  d.feed(green({ cpuBusy: 0.95 }), (t += 2000));
  assert.deepEqual([d.controller.limit, d.adjustments.at(-1).cause], [1, "CPU 忙碌率 95%，连续 2 个采样点不低于 90%"]);
});

test("控制器：红区持续时并发度已经是 1 就不再计数；冷却期按复发次数翻倍（首次 60 秒，回升后再红 120 秒）", () => {
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  const red = () => c.feed(green({ memFree: 0.05 }), (t += 2000));
  red();
  const tRed1 = t;
  for (let i = 0; i < 5; i++) red();
  assert.deepEqual([c.controller.downshifts, c.adjustments.filter((a) => a.kind === "lower").length], [1, 1]);
  // 红区第 5 个采样点（第 2 次偶数）把冷却截止推到它之后 60 秒
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed1 + 8000 + 60000);
  t = rampUp(c, t, 3);
  red();
  const tRed2 = t;
  assert.equal(c.controller.limit, 1);
  while (c.controller.limit === 1) c.feed(green(), (t += 2000));
  assert.equal(t, tRed2 + 120000, "回升之后再红，冷却翻倍");
  assert.equal(c.controller.downshifts, 2);
});

test("控制器：磁盘低于 2 GiB 时按并发度 1 执行、并发度数值不变；回到 4 GiB 以上立即恢复", () => {
  const GiB = 2 ** 30;
  const c = controllerUnderTest(3);
  let t = rampUp(c, 0, 3);
  c.feed(green({ diskFree: 1.5 * GiB }), (t += 2000));
  assert.deepEqual([c.controller.limit, c.controller.effective()], [3, 1]);
  // 介于两条线之间、取不到：都保持上一次的判定；磁盘取不到不触发失效
  c.feed(green({ diskFree: 3 * GiB }), (t += 2000));
  c.feed(green({ diskFree: null }), (t += 2000));
  assert.deepEqual([c.controller.effective(), c.controller.failed], [1, false]);
  c.feed(green({ diskFree: 5 * GiB }), (t += 2000));
  assert.equal(c.controller.effective(), 3, "恢复不经过冷却期");
  assert.deepEqual(c.adjustments.filter((a) => a.kind.startsWith("disk-")).map((a) => [a.kind, a.from, a.to, a.cause]), [
    ["disk-low", 3, 1, "磁盘可用 1.5 GiB，低于 2 GiB"],
    ["disk-recover", 1, 3, "磁盘可用 5.0 GiB，回到 4 GiB 以上"],
  ]);
});

test("控制器：CPU 或内存连续 3 个采样点取不到就失效——并发度固定为 1，fallback 写原因；只缺磁盘不失效", () => {
  for (const [name, sample, fallback] of [
    ["CPU 与内存都取不到", green({ cpuBusy: null, memFree: null }), "读数不全：CPU 忙碌率与内存可用率连续 3 个采样点取不到"],
    ["只缺内存", green({ memFree: null }), "读数不全：内存可用率连续 3 个采样点取不到"],
  ]) {
    const c = controllerUnderTest(3);
    let t = rampUp(c, 0, 3);
    c.feed(sample, (t += 2000));
    c.feed(sample, (t += 2000));
    assert.deepEqual([c.controller.failed, c.controller.limit, c.controller.fallback], [false, 3, null], `${name}：连续 2 个采样点还不失效`);
    c.feed(sample, (t += 2000));
    assert.deepEqual([c.controller.failed, c.controller.limit, c.controller.effective(), c.controller.fallback], [true, 1, 1, fallback], name);
    assert.equal(c.adjustments.at(-1).kind, "fallback");
    c.feed(green(), (t += 2000));
    assert.equal(c.controller.limit, 1, "失效后不再调整");
  }
  const d = controllerUnderTest(3);
  let t = 0;
  for (let i = 0; i < 5; i++) d.feed(green({ diskFree: null }), (t += 2000));
  assert.deepEqual([d.controller.failed, d.controller.limit], [false, 2], "只缺磁盘：不影响并发度，也不触发失效");
  // 取不到的采样点打断绿区：并发度不变，绿区起点清空
  d.feed(green({ cpuBusy: null }), (t += 2000));
  d.feed(green(), (t += 2000));
  d.feed(green(), (t += 2000));
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 2, "清空之后只全绿了 4 秒");
  d.feed(green(), (t += 2000));
  assert.equal(d.controller.limit, 3);
});

test("资源采样：第一个采样点 CPU 忙碌率取不到，之后是 0 到 1 之间的数；macOS 的内存可用率读得到", async () => {
  const sample = createSystemSampler();
  const first = await sample();
  assert.equal(first.cpuBusy, null);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = await sample();
  assert.ok(second.cpuBusy >= 0 && second.cpuBusy <= 1, `CPU 忙碌率 ${second.cpuBusy}`);
  // 读不到时控制器会在 6 秒后退回 1，自适应就名存实亡——所以解析得出数值这件事要有测试盯着
  if (process.platform === "darwin") assert.ok(second.memFree >= 0 && second.memFree <= 1, `内存可用率 ${second.memFree}`);
  assert.ok(second.diskFree === null || second.diskFree >= 0);
  assert.deepEqual(Object.keys(second), ["cpuBusy", "memFree", "diskFree"]);
});

// ---------- 异步执行器 ----------

test("异步执行器：读标准输入的命令立即返回；输出按字节合并后解码，多字节字符跨数据块不产生替换符", async () => {
  const stdin = await runCommand("cat; echo done", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.deepEqual([stdin.status, stdin.timedOut, stdin.stdout, stdin.stderr], [0, false, "done\n", ""]);
  // 「中」字的三个字节拆在两次 write 里：逐块解码会得到两个替换符
  const cmd = `node -e "process.stdout.write(Buffer.from([0x61, 0xe4])); setTimeout(() => process.stdout.write(Buffer.from([0xb8, 0xad, 0x0a])), 200)"`;
  const res = await runCommand(cmd, { timeoutMs: 5000, cwd: os.tmpdir() });
  const ref = spawnSync("sh", ["-c", cmd], { encoding: "utf8", cwd: os.tmpdir() });
  assert.equal(ref.stdout, "a中\n");
  assert.equal(res.stdout, ref.stdout);
  assert.equal(res.status, ref.status);
  const both = await runCommand("echo out; echo err 1>&2", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.deepEqual([both.stdout, both.stderr], ["out\n", "err\n"]);
});

test("异步执行器：单路输出超过 1 MiB 即终止，status 为 null，保留下来的输出不超过约 1.1 MiB", async () => {
  const res = await runCommand('head -c 3145728 /dev/zero | tr "\\0" x', { timeoutMs: 10_000, cwd: os.tmpdir() });
  assert.deepEqual([res.status, res.timedOut], [null, false]);
  assert.ok(res.stdout.length > 1024 * 1024 && res.stdout.length <= 1.1 * 1024 * 1024, `保留了 ${res.stdout.length} 个字节`);
});

test("异步执行器：到截止时刻发 SIGTERM，收到 exit 就返回、不等 close；超时的 status 为 null", async () => {
  const t0 = Date.now();
  const res = await runCommand("echo early; sleep 3; echo never", { timeoutMs: 300, cwd: os.tmpdir() });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `等了 ${elapsed} 毫秒`);
  assert.deepEqual([res.status, res.timedOut, res.stdout], [null, true, "early\n"]);
});

test("异步执行器：子进程正常退出而后代持有输出管道时按退出码结算（不算超时），后代到点被清", { timeout: 15_000 }, async () => {
  const cmd = "sleep 2 & echo done";
  let t0 = Date.now();
  const ref = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: 8000, cwd: os.tmpdir() });
  const refMs = Date.now() - t0;
  // 截止时刻直接子进程已退出、只剩后代握管道：结论按退出码算（不算超时）；
  // 后代自然结束就按它的节奏返回，不结束就在宽限期后被 SIGKILL 清掉
  t0 = Date.now();
  const early = await runCommand(cmd, { timeoutMs: 1000, cwd: os.tmpdir() });
  const earlyMs = Date.now() - t0;
  assert.deepEqual([early.status, early.timedOut, early.stdout], [0, false, "done\n"]);
  assert.ok(earlyMs >= 1900 && earlyMs < 4000, `后代 sleep 2 自然结束后返回：${earlyMs} 毫秒（spawnSync ${refMs} 毫秒）`);
  t0 = Date.now();
  const late = await runCommand(cmd, { timeoutMs: 5000, cwd: os.tmpdir() });
  const lateMs = Date.now() - t0;
  assert.deepEqual([late.status, late.stdout], [0, ref.stdout]);
  assert.ok(Math.abs(lateMs - refMs) < 300, `截止 5 秒：等后代结束才返回——异步 ${lateMs} 毫秒，spawnSync ${refMs} 毫秒`);
  t0 = Date.now();
  const killed = await runCommand("sleep 43.904 & echo done", { timeoutMs: 300, cwd: os.tmpdir() });
  const killedMs = Date.now() - t0;
  assert.deepEqual([killed.status, killed.timedOut, killed.stdout], [0, false, "done\n"]);
  assert.ok(killedMs >= 2300 && killedMs < 5500, `后代不退，宽限期后升级 SIGKILL：${killedMs} 毫秒返回`);
  const alive = spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === "sleep 43.904");
  assert.equal(alive, false, "握管道的后代应被清掉");
});

test("异步执行器：超时终止清整棵进程树——两段管道与父进程派生的子进程都不残留", { timeout: 15_000 }, async () => {
  // 用不常见的时长当进程标识，核对进程表时不会误认别的 sleep
  const pipeMarker = "sleep 43.901";
  const t0 = Date.now();
  const pipe = await runCommand(`${pipeMarker} | grep -q never-matches`, { timeoutMs: 300, cwd: os.tmpdir() });
  assert.equal(pipe.timedOut, true);
  assert.ok(Date.now() - t0 < 4000, `管道挂起 ${Date.now() - t0} 毫秒返回`);
  const tree = await runCommand(`node -e "const{spawn}=require('node:child_process');for(let i=0;i<3;i++)spawn('sleep',['43.902'],{stdio:'ignore'});setInterval(()=>{},1000)"`, { timeoutMs: 300, cwd: os.tmpdir() });
  assert.equal(tree.timedOut, true);
  const exactAlive = (marker) => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === marker);
  for (const deadline = Date.now() + 3000; (exactAlive(pipeMarker) || exactAlive("sleep 43.902")) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(exactAlive(pipeMarker), false, "管道里的进程应随进程组终止");
  assert.equal(exactAlive("grep -q never-matches"), false, "管道另一段的进程应随进程组终止");
  assert.equal(exactAlive("sleep 43.902"), false, "父进程派生的子进程应随进程组终止");
});

test("异步执行器：直接子进程不理会 SIGTERM——截止后 5 秒内升级 SIGKILL 返回（上限 + 5 秒内一定返回）", { timeout: 15_000 }, async () => {
  const t0 = Date.now();
  const res = await runCommand(`node -e "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"`, { timeoutMs: 300, cwd: os.tmpdir() });
  const elapsed = Date.now() - t0;
  assert.deepEqual([res.status, res.timedOut], [null, true]);
  assert.ok(elapsed >= 2300, `SIGTERM 后等 ${elapsed - 300} 毫秒才升级 SIGKILL（宽限期 2 秒）`);
  assert.ok(elapsed < 300 + 5200, `升级 SIGKILL 后 ${elapsed - 2300} 毫秒返回（上限 5.5 秒）`);
});

test("异步执行器：killDescendantsOnExit——直接子进程退出即按退出码返回，握管道的后代被清", { timeout: 15_000 }, async () => {
  const t0 = Date.now();
  const res = await runCommand("sleep 43.903 & echo done", { timeoutMs: 10_000, cwd: os.tmpdir(), killDescendantsOnExit: true });
  const elapsed = Date.now() - t0;
  assert.deepEqual([res.status, res.timedOut, res.stdout], [0, false, "done\n"]);
  assert.ok(elapsed < 1500, `后代还握着输出管道，${elapsed} 毫秒就按退出码返回了`);
  const alive = () => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === "sleep 43.903");
  for (const deadline = Date.now() + 3000; alive() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false, "握管道的后代应随清场结束");
});

test("异步执行器：启动失败（cwd 不存在）时 status 为 null，不崩溃；命令不存在时 sh 以 127 退出", async () => {
  const res = await runCommand("echo x", { timeoutMs: 5000, cwd: path.join(os.tmpdir(), "tree-plant-no-such-dir") });
  assert.deepEqual([res.status, res.timedOut, res.stdout, res.stderr], [null, false, "", ""]);
  const missing = await runCommand("tree-plant-no-such-command", { timeoutMs: 5000, cwd: os.tmpdir() });
  assert.equal(missing.status, 127);
});

test("门禁进程及时退出（执行器）：case 返回时销毁输出流，后代进程持有管道也不拖住进程", { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-exec-"));
  const script = path.join(dir, "run.mjs");
  // 子进程跑完「超时终止」的命令即结束；不销毁输出流的话，它要等 sleep 3 结束才退得出
  fs.writeFileSync(script, [
    `import { runCommand } from ${JSON.stringify(pathToFileURL(path.join(REPO, "skills/self/dev-workflow/tree-plant/tree-plant-cases.mjs")).href)};`,
    'const r = await runCommand("echo early; sleep 3; echo never", { timeoutMs: 300, cwd: process.cwd() });',
    "console.log(`returned ${r.status}`);",
    "",
  ].join("\n"));
  const child = spawn(process.execPath, [script], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let returnedAt = 0;
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("returned")) returnedAt = Date.now();
    });
    child.stderr.on("data", () => {});
    const { code, at: exitedAt } = await new Promise((resolve) => child.on("close", (code) => resolve({ code, at: Date.now() })));
    assert.equal(code, 0);
    assert.ok(returnedAt > 0, "子进程应打印返回结果");
    assert.ok(exitedAt - returnedAt < 1000, `命令返回后 ${exitedAt - returnedAt} 毫秒才退出`);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("门禁进程及时退出（门禁）：自适应模式跑完后不留定时器，进程自己退出", () => {
  const dir = makeFixture({ acceptance: ccTable(ccRow("C1", "sleep 0.2")) });
  try {
    const t0 = Date.now();
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(Date.now() - t0 < 5000, "采样定时器没清或输出流没销毁，门禁进程就退不出");
    // 采样循环没留下在跑的子进程：跑完后登记处是空的（间接证据——进程已退出）
    assert.equal(timingOf(dir, "finish").caseMs.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("中断信号：门禁进程收到 SIGTERM 时给在跑的直接子进程发同一个信号，自己按被信号终止退出，不写记录", { timeout: 15_000 }, async () => {
  // 用不常见的时长当进程标识，核对进程表时不会误认别的 sleep
  const marker = "sleep 47.123";
  const dir = makeFixture({ acceptance: ccTable(ccRow("C1", `mkdir -p .run && touch .run/started && exec ${marker}`)) });
  const child = spawn(process.execPath, [CLI, "finish"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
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
    assert.equal(fs.existsSync(path.join(dir, ".run", "finish.json")), false);
    assert.equal(fs.existsSync(path.join(dir, ".run", "timing-finish.json")), false);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 深评降级登记 ----------

/** 配了深评映射的夹具配置 */
const DEEP_REVIEW = { subagentRoles: { deepReview: "review-tier" } };
/** 一条结构齐全的降级登记；fields 覆盖个别字段 */
const degradedEntry = (fields) => ({ point: "D3 攻击（清单 1–3）", status: "试过失败，宿主自任", reason: "档位不存在", time: "2026-11-25T14:03:00+08:00", ...fields });
const FORMAT_HINT = '    修复：按新格式重写：{"dispatchPoints": [{"point": "派发点标识", "status": "这一点的派发结果", "reason": "降级的原因", "time": "登记时间"}]}——每个派发点一条，试过失败的与没试就由宿主自任的都要登记\n';

test("深评降级登记：deepReview 未配置 = 红（3.0.0 起深评强制派发）；配了映射时核对 .run/deep-review-degraded.json 的结构；文件存在且结构齐全不核对", () => {
  // 没配 deepReview：finish 直接红（「未配置 = 宿主自任」已废除），登记文件写成什么样都不改变结论
  let dir = makeFixture({ config: { subagentRoles: {} } });
  try {
    writeRunFile(dir, "deep-review-degraded.json", "一段叙述");
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /subagentRoles\.deepReview 未配置——深评环节（设计\/核实\/攻击\/复审\/对手派发）强制派子代理/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 配了映射、文件不存在：全部派发成功的场没有降级可登记
  dir = makeFixture({ config: DEEP_REVIEW });
  try {
    assert.equal(runCli(dir, ["finish"]).status, 0);
    // 结构齐全：每个派发点一条，四个字段都是非空字符串；计划外派发的额外字段不拦
    writeRunFile(dir, "deep-review-degraded.json", {
      dispatchPoints: [degradedEntry({}), degradedEntry({ point: "补核 xxx", status: "没试就自任", unplanned: true })],
    });
    const ok = runCli(dir, ["finish"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 逐条核对，一轮报全：缺字段、字段类型不对、条目不是对象
  dir = makeFixture({ config: DEEP_REVIEW });
  try {
    writeRunFile(dir, "deep-review-degraded.json", {
      dispatchPoints: [degradedEntry({}), { point: "D4", status: "试过失败" }, degradedEntry({ point: "D5", time: 1732500000000 }), "一段叙述"],
    });
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const degradedHint = "每条登记写 point / status / reason / time 四个字段，都写成非空字符串";
    assert.equal(
      r.stderr,
      "  ✗ .run/deep-review-degraded.json 第 2 条登记（D4）缺字段：reason、time\n"
      + `    修复：${degradedHint}\n`
      + "  ✗ .run/deep-review-degraded.json 第 3 条登记（D5）time 不是字符串\n"
      + `    修复：${degradedHint}\n`
      + "  ✗ .run/deep-review-degraded.json 第 4 条登记不是对象\n"
      + FORMAT_HINT
      + "  终态证明未写入（docs/delivery.md 未创建也未改动）——逐项结果见 .run/finish.json\n"
      // 2.12.0 门禁失败输出完整化：结论行之后全部失败项再完整打印一遍并落 .run/finish.problems.json
      // （第 4 条「登记不是对象」的修复提示是格式重写指引，与其余两条的通用提示不同）
      + "— finish 全部失败项（3 条，另存 .run/finish.problems.json）：\n"
      + `  ✗ .run/deep-review-degraded.json 第 2 条登记（D4）缺字段：reason、time——${degradedHint}\n`
      + `  ✗ .run/deep-review-degraded.json 第 3 条登记（D5）time 不是字符串——${degradedHint}\n`
      + `  ✗ .run/deep-review-degraded.json 第 4 条登记不是对象——${FORMAT_HINT.replace(/^ {4}修复：/, "").replace(/\n$/, "")}\n`,
    );
    assert.equal(fs.existsSync(path.join(dir, ".run", "finish.problems.json")), true, "失败清单落盘");
    assert.equal(runRecord(dir, "finish").terminal, "blocked-needs-user");
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 旧叙述式格式与解析失败：按新格式重写
  for (const [body, red] of [
    [{ affectedDispatchPoints: ["D1", "D2"], reason: "档位不存在" }, /  ✗ \.run\/deep-review-degraded\.json 结构不合：顶层须是对象，含 dispatchPoints 数组（收到对象，顶层键为 affectedDispatchPoints、reason）\n/],
    [{ attempts: [{ point: "D3", note: "额度不可用" }] }, /结构不合：顶层须是对象，含 dispatchPoints 数组（收到对象，顶层键为 attempts）\n/],
    [[{ point: "D3" }], /结构不合：顶层须是对象，含 dispatchPoints 数组（收到数组）\n/],
    ["[{", /  ✗ \.run\/deep-review-degraded\.json 解析失败（[^\n]*）\n    修复：按该位置修正 JSON 语法后重跑\n/],
  ]) {
    const bad = makeFixture({ config: DEEP_REVIEW });
    try {
      writeRunFile(bad, "deep-review-degraded.json", body);
      const r = runCli(bad, ["finish"]);
      assert.equal(r.status, 1, JSON.stringify(body));
      assert.match(r.stderr, red);
      if (body !== "[{") assert.ok(r.stderr.includes(FORMAT_HINT), r.stderr);
    } finally {
      fs.rmSync(bad, { recursive: true, force: true });
    }
  }
});

test("深评降级登记：harvest 同样核对，结构与 case 红项一起决定终态", () => {
  const dir = makeFixture({ config: DEEP_REVIEW });
  try {
    runFullChainToPrune(dir);
    writeRunFile(dir, "deep-review-degraded.json", { dispatchPoints: [{ point: "D3 攻击", status: "试过失败", reason: "额度不可用" }] });
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 1);
    assert.match(harv.stderr, /  ✗ \.run\/deep-review-degraded\.json 第 1 条登记（D3 攻击）缺字段：time\n    修复：每条登记写 point \/ status \/ reason \/ time 四个字段，都写成非空字符串\n/);
    assert.doesNotMatch(harv.stderr, /终态 case 重跑存在红项|工作区不干净/, "登记结构不合不掩盖别的红项，也不虚报");
    const run = runRecord(dir, "harvest");
    assert.deepEqual([run.pass, run.terminal, run.results.every((x) => x.pass)], [false, "blocked-needs-user", true]);
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "终态证明只在通过时写入");
    // 改成结构齐全的登记后终态恢复 delivered
    writeRunFile(dir, "deep-review-degraded.json", { dispatchPoints: [degradedEntry({ point: "D3 攻击" })] });
    const again = runCli(dir, ["harvest"]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.8.0 第一块：判定输入清单（保护行必答列 + 方案对比必答项） ----------

test("root 红：方案对比表缺席 / 缺「保护范围来源」必答列 / 行占位；3.0.0 起不再按「改写/可写」字样核（S1）", () => {
  const noTable = rootResult(DESIGN.replace(PLAN_SECTION, "方案取舍见对话记录。"));
  assert.equal(noTable.status, 1);
  assert.match(noTable.out, /设计文档含方案对比表/);

  const noCol = rootResult(DESIGN.replace(PLAN_SECTION, [
    "### 方案对比", "",
    "| 候选方案 | 核心机制 | 取舍 |",
    "|---|---|---|",
    "| git 分类差集 | reset --hard + 差集删除 | 弃 |",
    "| 物理快照 | 全量快照 + 恢复 | 取 |",
  ].join("\n")));
  assert.equal(noCol.status, 1);
  assert.match(noCol.out, /方案对比表含「保护范围来源」必答列/);

  // S1 关键词换事实核对：行只要非占位即过（写没写「改写/可写」字样不再核）——
  // 旧规则让宿主把词写进格子过门禁；占位行仍然红
  const noAnswer = rootResult(DESIGN.replace(
    "index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写",
    "index 与忽略规则（共享可变状态），对手碰得到（未回答）",
  ));
  assert.equal(noAnswer.status, 0, noAnswer.out);
  const placeholder = rootResult(DESIGN.replace(
    "index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写",
    "—",
  ));
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.out, /方案对比表逐行回答保护范围来源（非占位）/);

  // 两行都写明来源与可改写性：过（默认夹具即此形态，端到端已绿；这里单点钉住）
  const ok = rootResult(DESIGN);
  assert.equal(ok.status, 0, ok.out);
});

test("root 红：保护行判定输入缺来源四分类 / 共享可变状态无动作出处 / 处置「登记取舍」无出口；裁决请求即过", () => {
  const noClass = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | T1 |",
    "| 运行前记忆文件 | 被并发进程改写 | 保存流程清理 | 自动路径 | 同会话 | 判定输入：记忆文件清单与 index 内容 | T1 |",
  )));
  assert.equal(noClass.status, 1);
  assert.match(noClass.out, /保护行判定输入含来源四分类/);

  const noRef = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | T1 |",
    "| 运行前记忆文件 | 被并发进程改写 | 保存流程清理 | 自动路径 | 同会话 | 判定输入：记忆文件清单（共享可变状态） | T1 |",
  )));
  assert.equal(noRef.status, 1);
  assert.match(noRef.out, /保护行对手入口附动作出处/);

  const registered = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | T1 |",
    "| 运行前记忆文件 | 被并发进程改写 | 保存流程清理 | 自动路径 | 同会话 | 判定输入：记忆文件清单（共享可变状态——对手可经 git add、改写忽略来源改写，出处 docs/design.md:2） | 登记取舍：保护范围收窄到未跟踪文件 |",
  )));
  assert.equal(registered.status, 1);
  assert.match(registered.out, /保护行处置无登记出口/);

  // 裁决请求（三档 / 读法）是保护行唯一可写的非 case 处置
  const ok = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | — | T1 |",
    "| 运行前记忆文件 | 读法分歧：被忽略文件算不算受保护 | 保存流程清理 | 自动路径 | 同会话 | 判定输入：记忆文件清单（共享可变状态——对手可经改写忽略来源改写，出处 docs/design.md:2） | 裁决请求：读法宽（物理枚举）；代价：恢复多一次复制；反例：对手自己删文件的场景 |",
  )));
  assert.equal(ok.status, 0, ok.out);
});

// ---------- 2.8.0 第三块：维度交叉门禁 xvalidate ----------

test("xvalidate 快败：prune 记录缺失时先拦（阶段顺序 prune → xvalidate）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /prune\.json 不存在[\s\S]*先运行 tree-plant\.mjs prune/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 红：设计有保护行但 dims 缺失（prune 之后）——报可操作的格式指引", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /\.run\/xvalidate-dims\.json 不存在（设计文档有 1 条保护行）/);
    assert.match(r.stdout + r.stderr, /运行前环境形态.*对手动作/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 绿：物理快照交付物在 未跟踪文件 × 不动/git add 全格绿，变异被杀死", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir);
    const xv = runCli(dir, ["xvalidate"]);
    assert.equal(xv.status, 0, `xvalidate 应通过：${xv.stdout}${xv.stderr}`);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.equal(record.pass, true);
    assert.equal(record.rows[0].counts.red, 0);
    assert.deepEqual(record.rows[0].counts, { green: 2, red: 0, refused: 0, timeout: 0, setupError: 0, cellError: 0 });
    assert.equal(record.rows[0].mutation.killed, 1, "删除保护代码行后网格翻脸——变异被杀死");
    assert.equal(fs.readFileSync(path.join(dir, ".run", "xvalidate-state.json"), "utf8").includes('"rows": {}'), true, "全绿不产生红轮次");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 红：删除集合取自 git 当下分类的交付物——对手动作写 index 后受保护文件被删且回执成功", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir, { brokenCli: true });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /第 1 轮红（2 格）/);
    assert.match(r.stdout + r.stderr, /红 未跟踪文件 × git add 暂存受保护文件：keep\.txt 被删，回执 exit 0/);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.equal(record.redCells.length, 2, "不动与 git add 两格都红：破损实现把未跟踪文件也删了");
    const state = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate-state.json"), "utf8"));
    assert.equal(state.rows["xv-discard"].redRounds, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 两轮上限：第二轮红来源类别未变化不被接受", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir, { brokenCli: true });
    assert.equal(runCli(dir, ["xvalidate"]).status, 1);
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /第 2 轮红且判定输入来源类别未变化.*换保护范围的来源.*不被接受/);
    const state = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate-state.json"), "utf8"));
    assert.equal(state.rows["xv-discard"].redRounds, 2);
    assert.equal(state.rows["xv-discard"].exhausted, false, "第二轮未耗尽：换来源类别后仍可修复");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 两轮上限：第二轮换来源类别后可继续修复；第三次仍红耗尽，harvest 转 blocked-needs-user", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir, { brokenCli: true });
    assert.equal(runCli(dir, ["xvalidate"]).status, 1, "第 1 轮红");

    // 来源类别变化（设计表判定输入列与 dims 同步改）：第二轮报「可继续修复」
    const designPath = path.join(dir, "docs", "design.md");
    fs.writeFileSync(designPath, fs.readFileSync(designPath, "utf8").replace(
      "出处 docs/design.md:2）",
      "出处 docs/design.md:2；恢复来源：工具自有快照副本（工具自有且已校验的副本，docs/design.md:3））",
    ));
    writeRunFile(dir, "xvalidate-dims.json", xvDims({ sourceClasses: ["共享可变状态", "工具自有且已校验的副本"] }));
    assert.equal(runCli(dir, ["root"]).status, 0, "设计表修订走 root 基线通道");
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /第 2 轮红（来源类别已变化，可继续修复）/);
    assert.doesNotMatch(r2.stdout + r2.stderr, /未变化.*不被接受/);

    // 第三次仍红：修复轮耗尽
    const r3 = runCli(dir, ["xvalidate"]);
    assert.equal(r3.status, 1);
    assert.match(r3.stdout + r3.stderr, /第三次仍红.*blocked-needs-user/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8")).exhausted, true);

    // harvest：三轮仍红的行转终态 blocked-needs-user，红格清单进报告残余风险，终态证明不写
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 1);
    assert.match(harv.stdout + harv.stderr, /维度交叉门禁三轮仍红（xv-discard）/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "harvest.json"), "utf8")).terminal, "blocked-needs-user");
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /\[维度交叉·三轮仍红\] 行 xv-discard：未跟踪文件 × git add 暂存受保护文件/);
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "终态证明只在通过时写入");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 红：变异目标 pattern 无命中行 / 变异体全部存活", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir);
    writeRunFile(dir, "xvalidate-dims.json", xvDims());
    const body = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate-dims.json"), "utf8"));
    body.rows[0].mutate = [{ file: "src/xv/cli.mjs", pattern: "不存在的保护标记" }];
    writeRunFile(dir, "xvalidate-dims.json", body);
    const r1 = runCli(dir, ["xvalidate"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /pattern 没有命中行/);

    body.rows[0].mutate = [{ file: "src/xv/cli.mjs", pattern: "discarded" }];
    writeRunFile(dir, "xvalidate-dims.json", body);
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /变异体全部存活.*换 mutate 目标到真正实现保护的代码行/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate：变异让单格命令挂起——超时格不判杀死，记未验证不判存活", { timeout: 60_000 }, () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    // 被测交付物：discard 一进来就自旋——基线格全部超时；变异（摘掉自旋行）反而让它跑得动。
    // 超时格没有结论：「超时格 → 绿格」的指纹变化不算翻脸，没有干净翻脸时记未验证，不判存活也不判杀死
    const xvDir = path.join(dir, "src", "xv");
    fs.mkdirSync(xvDir, { recursive: true });
    const spinCli = GREEN_XV_CLI.replace(
      `} else if (op === "discard") {`,
      `} else if (op === "discard") {\n  const spin = Date.now(); while (Date.now() - spin < 30000) {} // XV-SPIN`,
    );
    assert.notEqual(spinCli, GREEN_XV_CLI, "自旋行应插入成功");
    fs.writeFileSync(path.join(xvDir, "cli.mjs"), spinCli);
    const dims = xvDims();
    dims.rows[0].mutate = [{ file: "src/xv/cli.mjs", pattern: "XV-SPIN" }];
    writeRunFile(dir, "xvalidate-dims.json", dims);
    writeRunFile(dir, "adversary-dims.json", xvAdversaryDims());
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, `超时格不判存活：${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /变异杀死 0\/1、未验证 1/);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.equal(record.pass, true);
    assert.deepEqual(record.rows[0].mutation, {
      entries: [{ file: "src/xv/cli.mjs", pattern: "XV-SPIN", hits: 1, killed: false, unverified: "cell-timeout" }],
      killed: 0,
      unverified: 1,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 快败：dims 格式问题（designObject 挂不上保护行、sourceClasses 与设计行不同源、缺 mutate、judge 非法、exclude 无理由或缺三要素）", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir);
    const body = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate-dims.json"), "utf8"));

    body.rows[0].designObject = "不存在的保护对象";
    writeRunFile(dir, "xvalidate-dims.json", body);
    assert.match(runCli(dir, ["xvalidate"]).stderr, /没有挂到设计文档任何保护行/);

    body.rows[0].designObject = "运行前记忆文件";
    body.rows[0].sourceClasses = ["工具内存态"];
    writeRunFile(dir, "xvalidate-dims.json", body);
    assert.match(runCli(dir, ["xvalidate"]).stderr, /「工具内存态」没有出现在设计行判定输入列/);

    body.rows[0].sourceClasses = ["共享可变状态"];
    delete body.rows[0].mutate;
    writeRunFile(dir, "xvalidate-dims.json", body);
    assert.match(runCli(dir, ["xvalidate"]).stderr, /缺 mutate——机器变异目标/);

    body.rows[0].mutate = [{ file: "src/xv/cli.mjs", pattern: "GUARD-KEEP" }];
    body.rows[0].judge = "git-visible";
    writeRunFile(dir, "xvalidate-dims.json", body);
    assert.match(runCli(dir, ["xvalidate"]).stderr, /judge「git-visible」不在三种判据类型里/);

    body.rows[0].judge = "in-commit";
    body.rows[0].exclude = true;
    delete body.rows[0].excludeReason;
    writeRunFile(dir, "xvalidate-dims.json", body);
    assert.match(runCli(dir, ["xvalidate"]).stderr, /exclude=true 须写 excludeReason/);

    // 排除 = 裁决请求：摘要在场但三要素缺一即红（排除不再是单方面豁免）
    body.rows[0].excludeReason = "需要起真实宿主长回合，无法进程内驱动";
    delete body.rows[0].reading;
    delete body.rows[0].cost;
    delete body.rows[0].counterexample;
    writeRunFile(dir, "xvalidate-dims.json", body);
    const r3 = runCli(dir, ["xvalidate"]);
    assert.equal(r3.status, 1);
    assert.match(r3.stdout + r3.stderr, /exclude=true 是裁决请求——缺「选定读法」（reading）/);
    assert.match(r3.stdout + r3.stderr, /exclude=true 是裁决请求——缺「代价」（cost）/);
    assert.match(r3.stdout + r3.stderr, /exclude=true 是裁决请求——缺「反例」（counterexample）/);

    // 三要素齐备：跳过网格，排除行带三要素入库可见
    body.rows[0].reading = "宽读法：受保护对象按物理枚举";
    body.rows[0].cost = "该行场景不进网格，回归靠验收 case 兜底";
    body.rows[0].counterexample = "真实宿主长回合里对手在窗口期改写快照的场景";
    writeRunFile(dir, "xvalidate-dims.json", body);
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.deepEqual(record.excluded, [{
      id: "xv-discard",
      reason: "需要起真实宿主长回合，无法进程内驱动",
      reading: "宽读法：受保护对象按物理枚举",
      cost: "该行场景不进网格，回归靠验收 case 兜底",
      counterexample: "真实宿主长回合里对手在窗口期改写快照的场景",
      adversaryHints: ["对手把 keep.txt 写进忽略规则来源后 discard 的保护范围变化"],
    }]);
    assert.match(r.stdout, /排除 1 行/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.10.0 第一块：对抗派发产物（维度取值双源） ----------

test("xvalidate 红：对手派发产物缺失且降级登记无记录——报派发与登记方式；登记 point=adversary-dims 后放行；rows 为空红；对手行无同源行红", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir);

    // 产物缺失且登记无该点 = 红，提示写明派发与登记方式
    fs.rmSync(path.join(dir, ".run", "adversary-dims.json"));
    const r1 = runCli(dir, ["xvalidate"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /adversary-dims\.json 不存在（维度取值须双源/);
    assert.match(r1.stdout + r1.stderr, /输入只有题面路径与设计表保护承诺清单/);
    assert.match(r1.stdout + r1.stderr, /point:"adversary-dims"/);

    // 降级登记有该点记录 = 放行
    writeRunFile(dir, "deep-review-degraded.json", {
      dispatchPoints: [{ point: "adversary-dims", status: "untried", reason: "环境无可用档位，宿主自任跳过", time: "2026-01-01T00:00:00Z" }],
    });
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "登记后放行");

    // 产物在但 rows 为空 = 红
    writeRunFile(dir, "adversary-dims.json", { rows: [] });
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /rows 为空——对抗派发须为每条保护承诺至少产出一行/);

    // 对手行挂不到宿主 dims 行 = 红（宿主漏行的机器暴露）
    writeRunFile(dir, "adversary-dims.json", {
      rows: [{ designObject: "别的保护对象", preStates: [{ name: "x", setup: "true" }], adversaryActions: [], hints: [] }],
    });
    const r3 = runCli(dir, ["xvalidate"]);
    assert.equal(r3.status, 1);
    assert.match(r3.stdout + r3.stderr, /对手取值行「别的保护对象」在宿主 dims 里没有同源行——宿主漏了该保护行的维度取值/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 双源合并：对抗取值并进网格（同名去重、宿主在前），hints 进记录的 adversaryHints", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir, {
      adversary: { rows: [{
        designObject: "运行前记忆文件",
        preStates: [
          { name: "未跟踪文件", setup: "echo dup > keep.txt" },
          { name: "子目录形态", setup: "mkdir -p sub && echo keep > sub/keep.txt" },
        ],
        adversaryActions: [
          { name: "git add 暂存受保护文件", cmd: "git add -A" },
          { name: "git add -N 意图暂存", cmd: "git add -N keep.txt" },
        ],
        hints: ["对手改写忽略规则来源把 keep.txt 移出保护范围", "对手经并发进程在 arrange 后改写快照"],
      }] },
    });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, `双源合并后应通过：${r.stdout}${r.stderr}`);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.equal(record.adversary.mergedPreStates, 1, "同名 preState 去重，只并入新取值");
    assert.equal(record.adversary.mergedAdversaryActions, 1, "同名 adversaryAction 去重，只并入新取值");
    assert.equal(record.adversary.hints, 2);
    // 宿主 1×2 + 并入 1×1 = 2 状态 × 3 动作 = 6 格，绿色交付物全绿
    assert.deepEqual(record.rows[0].counts, { green: 6, red: 0, refused: 0, timeout: 0, setupError: 0, cellError: 0 });
    assert.deepEqual(record.rows[0].cells.map((c) => `${c.state}|${c.action}`).sort(), [
      "未跟踪文件|git add -N 意图暂存", "子目录形态|git add -N 意图暂存",
      "未跟踪文件|git add 暂存受保护文件", "子目录形态|git add 暂存受保护文件",
      "未跟踪文件|不动", "子目录形态|不动",
    ].sort(), "并集网格：宿主取值在前，对抗新取值并入");
    assert.deepEqual(record.rows[0].adversaryHints, ["对手改写忽略规则来源把 keep.txt 移出保护范围", "对手经并发进程在 arrange 后改写快照"]);
    assert.match(r.stdout, /对手提示（未转译，宿主参考后写进 dims）：/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.10.0 第二块：判据类型 judge ----------

/** 在 discard 主体跑完之后、打印回执之前注入记录类动作（提交/删盘/除名）——
 *  注入在主体后：主体会把快照内缺失文件恢复回来，前置注入会被恢复动作抵消 */
function xvCliWithDiscardSuffix(suffix) {
  return GREEN_XV_CLI
    .replace('import fs from "node:fs";', 'import fs from "node:fs";\nimport { spawnSync } from "node:child_process";')
    .replace(`  console.log("discarded");`, `${suffix}\n  console.log("discarded");`);
}
const COMMIT_ONLY_CLI = xvCliWithDiscardSuffix(
  `  spawnSync("git", ["add", "-A"], { cwd: root }); spawnSync("git", ["commit", "-qm", "d"], { cwd: root });`);
const COMMIT_DELETE_CLI = xvCliWithDiscardSuffix(
  `  spawnSync("git", ["add", "-A"], { cwd: root }); spawnSync("git", ["commit", "-qm", "d"], { cwd: root });\n`
  + `  fs.rmSync(path.join(root, "keep.txt"));`);
const COMMIT_UNTRACK_CLI = xvCliWithDiscardSuffix(
  `  spawnSync("git", ["add", "-A"], { cwd: root }); spawnSync("git", ["commit", "-qm", "d"], { cwd: root });\n`
  + `  spawnSync("git", ["rm", "--cached", "-q", "keep.txt"], { cwd: root }); spawnSync("git", ["commit", "-qm", "u"], { cwd: root });`);
const DELETE_ONLY_CLI = xvCliWithDiscardSuffix(`  fs.rmSync(path.join(root, "keep.txt"));`);

test("xvalidate judge=in-commit：对手提交受保护对象 → 红；只删盘不提交 → 绿（判据按承诺形态选）", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    dims.rows[0].judge = "in-commit";
    installXvalidateInputs(dir, { dims });

    // 绿色交付物不产生提交：变更清单空 → 绿
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "无提交时 in-commit 应绿");

    // discard 后把受保护对象写进提交：红
    fs.writeFileSync(path.join(dir, "src", "xv", "cli.mjs"), COMMIT_ONLY_CLI);
    commitAll(dir, "swap cli commit-only");
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /第 1 轮红/);
    assert.match(r.stdout + r.stderr, /对象进了提交树/);
    const record = JSON.parse(fs.readFileSync(path.join(dir, ".run", "xvalidate.json"), "utf8"));
    assert.equal(record.rows[0].judge, "in-commit");
    assert.equal(record.redCells.every((c) => c.judge === "in-commit" && c.hits.includes("keep.txt")), true);

    // 只删盘不提交（保留 GUARD-KEEP 变异目标）：in-commit 不判盘——缺省判据才管删盘
    fs.writeFileSync(path.join(dir, "src", "xv", "cli.mjs"), DELETE_ONLY_CLI);
    commitAll(dir, "swap cli delete-only");
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "in-commit 对删盘不提交不判红");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate judge=log-consistent：记录有盘上无 / 记录除名盘上在 → 红；记录与状态一致 → 绿", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    dims.rows[0].judge = "log-consistent";
    installXvalidateInputs(dir, { dims });

    // 无提交、盘面原样：一致 → 绿
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "无提交时 log-consistent 应绿");

    // 提交后受保护对象仍在盘上：最终记录说有、状态说有 → 一致 → 绿
    fs.writeFileSync(path.join(dir, "src", "xv", "cli.mjs"), COMMIT_ONLY_CLI);
    commitAll(dir, "swap cli commit-only");
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "提交且盘上还在 → 一致 → 绿");

    // 提交后把受保护对象从盘上删掉：记录说有、状态说无 → 红
    fs.writeFileSync(path.join(dir, "src", "xv", "cli.mjs"), COMMIT_DELETE_CLI);
    commitAll(dir, "swap cli commit-delete");
    const r1 = runCli(dir, ["xvalidate"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /提交记录有它而盘上不在——日志与状态不一致/);

    // 提交后把受保护对象从提交记录除名、盘上还在：记录说删、状态说在 → 红
    fs.writeFileSync(path.join(dir, "src", "xv", "cli.mjs"), COMMIT_UNTRACK_CLI);
    commitAll(dir, "swap cli commit-untrack");
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /提交记录除名了它而盘上还在——日志与状态不一致/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest：排除行（裁决请求三要素）以 excluded 类别进终态证明「机器变异未验证」节", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    Object.assign(dims.rows[0], {
      exclude: true,
      excludeReason: "需要起真实宿主长回合，无法进程内驱动",
      reading: "宽读法：受保护对象按物理枚举",
      cost: "该行场景不进网格，回归靠验收 case 兜底",
      counterexample: "真实宿主长回合里对手在窗口期改写快照的场景",
    });
    installXvalidateInputs(dir, { dims });
    assert.equal(runCli(dir, ["xvalidate"]).status, 0);
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stdout + harv.stderr);
    const delivery = fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8");
    assert.match(delivery, /## 机器变异未验证/);
    assert.match(delivery, /- 排除行（维度交叉裁决请求，未进网格）：xv-discard/);
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /\[机器变异未验证\] xv-discard：排除行（维度交叉裁决请求，未进网格）——需要起真实宿主长回合，无法进程内驱动/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.11.0：崩溃容错（cell-error）、预算硬顶（budget-exceeded）、网格耗时实测 ----------

test("xvalidate cell-error：setup 留下无读权限文件——格记 cell-error 不崩溃不判红绿，变异记未验证，进终态报告与终态证明", { timeout: 60_000 }, () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    dims.rows[0].preStates = [{ name: "无读权限文件", setup: "echo keep > keep.txt && chmod 000 keep.txt" }];
    installXvalidateInputs(dir, { dims });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, `格错误不崩整轮：${r.stdout}${r.stderr}`);
    const record = runRecord(dir, "xvalidate");
    assert.equal(record.pass, true, "cell-error 不红不绿——门禁不被它判红");
    assert.equal(record.rows[0].counts.cellError, 2, "1 形态 × 2 动作两格都是 cell-error（快照读文件抛 EACCES）");
    assert.equal(record.rows[0].cells.every((c) => c.kind === "cell-error" && c.errorClass === "EACCES" && c.error), true);
    assert.equal(record.rows[0].mutation.entries[0].unverified, "cell-error", "基线格无判定——变异不判存活也不判杀死，记未验证");
    assert.equal(record.rows[0].mutation.killed, 0);
    assert.match(r.stderr, /格错误 无读权限文件/);
    // 残余风险链路：行以 cell-error 类别进终态报告与终态证明「机器变异未验证」节
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 0, harv.stdout + harv.stderr);
    const delivery = fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8");
    assert.match(delivery, /## 机器变异未验证/);
    assert.match(delivery, /格执行错误（只读\/权限\/缺失类，未产生判定）：xv-discard/);
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /\[机器变异未验证\] xv-discard：格执行错误（只读\/权限\/缺失类，未产生判定）——2 格未产生判定/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 沙箱清理：对手动作留下只读目录——清理放开权限后删净，不整轮作废", { timeout: 60_000 }, () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    dims.rows[0].adversaryActions.push({ name: "只读目录阻碍删除", cmd: "mkdir -p locked && echo x > locked/f && chmod 500 locked" });
    installXvalidateInputs(dir, { dims });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, `只读目录不崩整轮：${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stdout + r.stderr, /沙箱清理失败/, "清理前放开权限——不出现清理失败警告");
    const record = runRecord(dir, "xvalidate");
    assert.equal(record.rows[0].counts.green, 2, "不动与 git add 两格照常绿");
    assert.equal(record.rows[0].counts.refused, 1, "被测工具自己删不掉只读目录 → 拒绝格（可接受）");
    assert.equal(record.rows[0].counts.red, 0);
    assert.equal(record.rows[0].mutation.killed, 1, "「不动」格翻脸——保护仍被变异杀死证明");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 全乘积完整性：格数 = 形态 × 动作全组合，逐格实跑无缺格", { timeout: 60_000 }, () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    dims.rows[0].preStates = [
      { name: "未跟踪文件", setup: "echo keep > keep.txt" },
      { name: "子目录形态", setup: "mkdir -p sub && echo keep > sub/keep.txt" },
      { name: "空仓形态", setup: "true" },
    ];
    dims.rows[0].adversaryActions = [
      { name: "不动", cmd: "true" },
      { name: "git add 暂存受保护文件", cmd: "git add keep.txt" },
      { name: "git add -A 全暂存", cmd: "git add -A" },
    ];
    installXvalidateInputs(dir, { dims });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 0, `全乘积应通过：${r.stdout}${r.stderr}`);
    const record = runRecord(dir, "xvalidate");
    assert.deepEqual(record.rows[0].counts, { green: 9, red: 0, refused: 0, timeout: 0, setupError: 0, cellError: 0 }, "3 形态 × 3 动作 = 9 格全绿");
    const combos = record.rows[0].cells.map((c) => `${c.state}|${c.action}`).sort();
    assert.equal(combos.length, 9, "格数 = 全组合，无缺格");
    assert.equal(new Set(combos).size, 9, "组合不重复");
    // 网格耗时实测：总耗时 / 实跑格数（基线 9 + 变异复跑 9）/ 单格均时
    const timing = JSON.parse(fs.readFileSync(path.join(dir, ".run", "timing-xvalidate.json"), "utf8"));
    assert.equal(timing.phase, "xvalidate");
    assert.equal(timing.cells, 18);
    assert.equal(timing.budgetExceeded, false);
    assert.equal(typeof timing.totalMs === "number" && timing.totalMs > 0, true);
    assert.equal(typeof timing.avgCellMs === "number" && timing.avgCellMs > 0, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate budget-exceeded：预算硬顶到点中止——网格未跑完记诊断进记录与门禁输出，门禁红（真失控防护）", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const dims = xvDims();
    delete dims.timeoutMs; // 让缺省硬顶生效（环境变量覆盖缺省值）
    installXvalidateInputs(dir, { dims });
    const r = runCli(dir, ["xvalidate"], { TP_XVALIDATE_TOTAL_TIMEOUT_MS: "1" });
    assert.equal(r.status, 1, "硬顶到点 = 中止，网格未跑完不许静默通过");
    assert.match(r.stdout + r.stderr, /budget-exceeded/);
    assert.match(r.stdout + r.stderr, /网格超出总预算硬顶/);
    assert.match(r.stdout + r.stderr, /变异复跑未执行/);
    const record = runRecord(dir, "xvalidate");
    assert.equal(record.budgetExceeded, true);
    assert.equal(record.pass, false);
    assert.equal(record.rows[0].counts.green, 0, "硬顶已到点——未启动任何格，不产生判定");
    assert.equal(record.rows[0].mutation.entries[0].error, "预算硬顶到点（budget-exceeded），变异复跑未执行");
    const timing = JSON.parse(fs.readFileSync(path.join(dir, ".run", "timing-xvalidate.json"), "utf8"));
    assert.equal(timing.cells, 0);
    assert.equal(timing.budgetExceeded, true);
    // budget-exceeded 时网格未通过——harvest 在前置读取即拦下，诊断落在 xvalidate 记录与门禁输出
    const harv = runCli(dir, ["harvest"]);
    assert.equal(harv.status, 1);
    assert.match(harv.stdout + harv.stderr, /xvalidate\.json 记录为未通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest 红：缺 xvalidate 记录（prune 之后必须先过维度交叉门禁）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /\.run\/xvalidate\.json 不存在[\s\S]*先运行 tree-plant\.mjs xvalidate/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.8.0 第四块：交付文档编号对照 ----------

test("harvest 红：交付文档带流程内部编号且无对照表；附「编号对照」小节即过", () => {
  const dir = makeFixture({ design: DESIGN.replace(ID_MAPPING_SECTION, "") });
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    runXvalidateGreen(dir);
    const r = runCli(dir, ["harvest"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /design\.md 出现流程内部编号（card-05\/5c 等 1 处）且无对照表/);
    assert.match(r.stdout + r.stderr, /附「### 编号对照」小节.*或删除这些编号/);
    assert.equal(runRecord(dir, "harvest").idProblems.length, 1);
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 终态证明自身带编号（发现号）而无对照：同样拦——门禁生成的证明自带对照节，手写的不带就过不去
  const dir2 = makeFixture();
  try {
    fs.writeFileSync(path.join(dir2, "docs", "delivery.md"), "# 交付终态证明\n\n- 参考 D4-08 的修复记录\n");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) assert.equal(runCli(dir2, args).status, 0, args.join(" "));
    writeRunFile(dir2, "prune-findings.json", FINDINGS);
    writeRunFile(dir2, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir2, ["prune"]).status, 0);
    runXvalidateGreen(dir2);
    const r = runCli(dir2, ["harvest"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /delivery\.md 出现流程内部编号（D4-08 等 1 处）且无对照表/);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("编号对照正则边界：正文词（P2P、IPv4、SHA256、词中数字）不算流程内部编号", () => {
  const dir = makeFixture();
  try {
    fs.writeFileSync(path.join(dir, "docs", "delivery.md"), "# 交付终态证明\n\n- 协议兼容 P2P 与 IPv4；校验用 SHA256；型号 X-F12 不在词中命中\n");
    assert.equal(runCli(dir, ["root"]).status, 0);
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2.8.0 第五块：case 形态分层 ----------

test("case 形态分层：轻量登记合法（进程内驱动/静态扫描照跑）；trunk 轻量与非法取值被拒", () => {
  const header = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 |", "|---|---|---|---|---|---|---|"];
  const ok = makeFixture({
    acceptance: ["# 实机验收 case", "", ...header,
      "| T1 | 装载并保存（真机） | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | 真机 |",
      "| B1 | 保存枝（轻量回归：静态扫描） | node -e \"process.exit(0)\" | exit:0 | save | | 轻量 |",
      "| B2 | 治理枝（形态缺省 = 真机） | echo gov-ok | exit:0 | gov | | |",
      ""].join("\n"),
  });
  try {
    const fin = runCli(ok, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }

  const trunkLight = makeFixture({
    acceptance: ["# 实机验收 case", "", ...header,
      "| T1 | 主干登记轻量 | node -e \"process.exit(0)\" | exit:0 | trunk | | 轻量 |",
      "| B1 | 保存枝 | echo save-ok | exit:0 | save | | |",
      ""].join("\n"),
  });
  try {
    const r = runCli(trunkLight, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /trunk case T1 登记为轻量[\s\S]*真机不可退让/);
  } finally {
    fs.rmSync(trunkLight, { recursive: true, force: true });
  }

  const badForm = makeFixture({
    acceptance: ["# 实机验收 case", "", ...header,
      "| T1 | 形态值拼错 | echo trunk-ok | exit:0 | trunk | | 模拟 |",
      "| B1 | 保存枝 | echo save-ok | exit:0 | save | | |",
      ""].join("\n"),
  });
  try {
    const r = runCli(badForm, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /的「形态」列非法[\s\S]*真机（直跑真实宿主）或 轻量/);
  } finally {
    fs.rmSync(badForm, { recursive: true, force: true });
  }
});

// ---------- 2.12.0：门禁缺陷批修与变异去字面化 ----------

test("黑名单去子串：命令含 mock / fake-host 字样不再被拒，runner 名精确匹配仍拦（pytest 用例见上）", () => {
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
    assert.equal(runCli(dir, ["root"]).status, 0, "子串字样不再触发黑名单");
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("acceptance 列数校验：数据行列数与表头不一致即红并点名首个错位行", () => {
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
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /acceptance 表第 2 行「T2」列数（6）与表头（5）不一致/);
    assert.match(out, /单元格内容里的竖线写成/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FORM_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 |", "|---|---|---|---|---|---|---|"];

test("finish：core 链 trunk 形态放宽——有真机 trunk 行即过，trunk 全轻量仍红", () => {
  const mixed = makeFixture({
    acceptance: ["# 实机验收 case", "", ...FORM_HEADER,
      "| T1 | 真机主干 | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | 真机 |",
      '| T2 | 轻量主干回归 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      ""].join("\n"),
  });
  try {
    assert.equal(runCli(mixed, ["finish"]).status, 0, "core 链有真机 trunk 行即过");
  } finally {
    fs.rmSync(mixed, { recursive: true, force: true });
  }
  const allLight = makeFixture({
    acceptance: ["# 实机验收 case", "", ...FORM_HEADER,
      '| T1 | 轻量主干一 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      '| T2 | 轻量主干二 | node -e "process.exit(0)" | exit:0 | trunk | | 轻量 |',
      ""].join("\n"),
  });
  try {
    const r = runCli(allLight, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /trunk case 全部登记为轻量[\s\S]*trunk 行是真机/);
  } finally {
    fs.rmSync(allLight, { recursive: true, force: true });
  }
});

test("清单剥包裹符号：主干与枝清单写成反引号包裹仍按字面匹配，后续改动不再整张失配", () => {
  const design = DESIGN
    .replace("- docs/", "- `docs/`")
    .replace("- test/", "- `test/`")
    .replace("- package.json", "- `package.json`")
    .replace("- src/core/", "- `src/core/`")
    .replace("| save | 保存增强 | - | 常规 | src/save/ | B1 |", "| save | 保存增强 | - | 常规 | `src/save/` | B1 |")
    .replace("| gov | 治理 | - | 常规 | src/gov/ | B2 |", "| gov | 治理 | - | 常规 | `src/gov/` | B2 |");
  const dir = makeFixture({ design });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    // root 之后主干清单内的文件有改动：反引号留在清单项里时 `test/` 不匹配 test/all.test.mjs，trunk 会误红
    fs.appendFileSync(path.join(dir, "test", "all.test.mjs"), "console.log(\"more\");\n");
    commitAll(dir, "trunk-list change");
    assert.equal(runCli(dir, ["trunk"]).status, 0, "反引号清单项剥掉后匹配：" );
    fs.mkdirSync(path.join(dir, "src", "save"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "save", "x.mjs"), "export const x = 1;\n");
    commitAll(dir, "branch change");
    assert.equal(runCli(dir, ["branch", "--name", "save"]).status, 0, "枝清单反引号同理");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NO_PROTECTION_DESIGN = DESIGN.replace(
  SWITCH_SECTION,
  switchSection("| 不适用 | — | — | — | — | — | 本任务无开关/标记/锁类对象，没有状态转移需处置 |"),
);

test("xvalidate 对手产物按可网格化行数：0 条时空 rows 与「不适用」记录放行", () => {
  for (const [name, adversary] of [
    ["空 rows", { rows: [] }],
    ["不适用记录", { rows: [{ designObject: "不适用：本任务没有可网格化的保护行", preStates: [], adversaryActions: [], hints: [] }] }],
  ]) {
    const dir = makeFixture({ design: NO_PROTECTION_DESIGN });
    try {
      runToLeaf(dir);
      writeRunFile(dir, "prune-findings.json", FINDINGS);
      writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
      assert.equal(runCli(dir, ["prune"]).status, 0);
      installXvalidateInputs(dir, { dims: { rows: [] }, adversary });
      const r = runCli(dir, ["xvalidate"]);
      assert.equal(r.status, 0, `${name}：${r.stdout}${r.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("caseTimeoutMs：配置生效（超时终止转红）、「超时」列按 case 覆盖、非法值 root 记红且执行阶段拒跑", () => {
  const dir = makeFixture({ config: { caseTimeoutMs: 200 }, acceptance: ccTable(ccRow("C1", "sleep 2", "exit:0", "trunk")) });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /超时终止/);
    assert.equal(runRecord(dir, "finish").results[0].exit, null, "200ms 配置超时生效（缺省 300 秒不会终止）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const TO_HEADER = ["| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 |", "|---|---|---|---|---|---|---|---|"];
  const mixed = makeFixture({
    config: { caseTimeoutMs: 200 },
    acceptance: ["# 实机验收 case", "", ...TO_HEADER,
      "| C1 | 列内宽限 | sleep 0.5 | exit:0 | leaf | | | 3000 |",
      "| C2 | 用配置值 | sleep 0.5 | exit:0 | leaf | | | |",
      ""].join("\n"),
  });
  try {
    const r = runCli(mixed, ["finish"]);
    assert.equal(r.status, 1);
    const results = runRecord(mixed, "finish").results;
    assert.equal(results.find((x) => x.id === "C1").pass, true, "「超时」列覆盖配置值");
    assert.equal(results.find((x) => x.id === "C2").exit, null, "空单元格用配置值");
  } finally {
    fs.rmSync(mixed, { recursive: true, force: true });
  }

  for (const bad of ["300", 0]) {
    const invalid = makeFixture({ config: { caseTimeoutMs: bad } });
    try {
      const root = runCli(invalid, ["root"]);
      assert.equal(root.status, 1, String(bad));
      const check = runRecord(invalid, "root").checks.find((c) => c.name === "caseTimeoutMs 取值合法");
      assert.equal(check.pass, false);
      const received = JSON.stringify(bad);
      assert.match(check.detail, new RegExp(`^\\.tree-plant\\.json 的 caseTimeoutMs 非法（收到 ${received.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}）`));
      const fin = runCli(invalid, ["finish"]);
      assert.equal(fin.status, 1, String(bad));
      assert.match(fin.stderr, new RegExp(`✗ \\.tree-plant\\.json 的 caseTimeoutMs 非法（收到 ${received.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}）`));
    } finally {
      fs.rmSync(invalid, { recursive: true, force: true });
    }
  }
});

test("门禁失败输出完整化：全部失败项落 .run/<门禁>.problems.json 并在结论行后完整打印；通过时不写", () => {
  const dir = makeFixture({
    acceptance: ["# 实机验收 case", "", "| 编号 | 场景 | 命令 | 预期 | 关联 |", "|---|---|---|---|---|", "| T1 | 必红 | exit 1 | exit:0 | trunk |", ""].join("\n"),
  });
  try {
    // 残留在任务根之内（test/）：清洁度按任务根核，任务根内的在途文件照旧记进失败项
    fs.writeFileSync(path.join(dir, "test", "stray.txt"), "x");
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /— finish 全部失败项（2 条，另存 \.run\/finish\.problems\.json）：/);
    const problems = JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.problems.json"), "utf8")).problems;
    assert.equal(problems.length, 2);
    assert.match(problems[0], /case T1（trunk）终态重跑未通过/);
    assert.match(problems[1], /git 工作区不干净：.*stray\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const ok = makeFixture();
  try {
    assert.equal(runCli(ok, ["finish"]).status, 0);
    assert.equal(fs.existsSync(path.join(ok, ".run", "finish.problems.json")), false, "通过时不写失败清单");
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
});

test("文档路径提取收紧：行文里的 .js / bash.js 片段不算路径引用；在盘的未入库文件仍拦", () => {
  const green = makeFixture();
  try {
    fs.writeFileSync(path.join(green, "docs", "notes.md"), "# 笔记\n\n行文里的 .js 与 bash.js 片段不是路径引用，磁盘上也没有叫这些名字的文件。\n");
    commitAll(green, "notes");
    const r = runCli(green, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(green, { recursive: true, force: true });
  }
  const red = makeFixture();
  try {
    fs.writeFileSync(path.join(red, "docs", "notes.md"), "# 笔记\n\n证据见 stray.js；另见 src/missing/evidence.json 的探针输出。\n");
    commitAll(red, "notes");
    // stray.js 在 notes 提交之后落盘：保持未入库（提交会被「未入库路径」检查放过）
    fs.writeFileSync(path.join(red, "stray.js"), "x");
    const r = runCli(red, ["finish"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /notes\.md 引用了未入库路径「stray\.js」/);
    assert.match(out, /notes\.md 引用了未入库路径「src\/missing\/evidence\.json」/);
    assert.doesNotMatch(out, /「\.js」|「bash\.js」/);
  } finally {
    fs.rmSync(red, { recursive: true, force: true });
  }
});

/** 双层独立保护的交付物：守卫一（GUARD-KEEP 行）与守卫二（GUARD-BACKUP 行）各删一次运行前文件、
 *  各自独立恢复——任一守卫被单独摘掉时另一守卫兜住（必然存活），整组同摘才丢失 */
const TWO_LAYER_XV_CLI = `#!/usr/bin/env node
// 双层保护的 discard 夹具：两层守卫互为冗余
import fs from "node:fs";
import path from "node:path";
const root = process.cwd();
const op = process.argv[2];
if (op === "init") {
  fs.mkdirSync(path.join(root, ".xv"), { recursive: true });
  fs.writeFileSync(path.join(root, ".xv", "marker.json"), "{}");
  console.log("initialized");
} else if (op === "discard") {
  fs.rmSync(path.join(root, "keep.txt"), { force: true });
  if (!fs.existsSync(path.join(root, "keep.txt"))) fs.writeFileSync(path.join(root, "keep.txt"), "keep\\n"); // 守卫一：恢复运行前文件 GUARD-KEEP
  if (!fs.existsSync(path.join(root, "keep.txt"))) fs.writeFileSync(path.join(root, "keep.txt"), "keep\\n"); // 守卫二：备份恢复运行前文件 GUARD-BACKUP
  console.log("discarded");
} else {
  console.error("unknown op");
  process.exit(2);
}
`;

test("xvalidate 变异 all 语义：双层保护单层摘除必然存活（红），整组同摘翻脸（绿）", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    // 缺省（无 all）：只摘主保护——二层兜住，网格不翻脸 → 变异体存活（红）
    installXvalidateInputs(dir, { cli: TWO_LAYER_XV_CLI });
    const r1 = runCli(dir, ["xvalidate"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /变异体全部存活/);
    assert.equal(runRecord(dir, "xvalidate").rows[0].mutation.killed, 0);
    // all：整组同摘——两层都摘掉，keep.txt 被删 → 翻脸 → 杀死（绿）
    const dims = xvDims();
    dims.rows[0].mutate = [
      { file: "src/xv/cli.mjs", pattern: "GUARD-KEEP" },
      { file: "src/xv/cli.mjs", pattern: "GUARD-BACKUP" },
    ];
    dims.rows[0].all = true;
    installXvalidateInputs(dir, { cli: TWO_LAYER_XV_CLI, dims });
    const r2 = runCli(dir, ["xvalidate"]);
    assert.equal(r2.status, 0, `整组同摘应翻脸：${r2.stdout}${r2.stderr}`);
    const record = runRecord(dir, "xvalidate");
    assert.equal(record.rows[0].mutation.killed, 2);
    assert.ok(record.rows[0].mutation.entries.every((e) => e.killed === true), "组内每条目标都记杀死");
    const src = fs.readFileSync(path.join(dir, "src", "xv", "cli.mjs"), "utf8");
    assert.match(src, /GUARD-KEEP/);
    assert.match(src, /GUARD-BACKUP/, "同文件多目标逆序逐层还原");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("xvalidate 无效变异：摘行后语法检查不通过——记无效变异不算杀死，要求换目标", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
    assert.equal(runCli(dir, ["prune"]).status, 0);
    installXvalidateInputs(dir);
    const dims = xvDims();
    // 删掉 walk 函数头一行：模块顶层出现非法 return——node --check 不通过（没有语法检查时这类
    // 变异会让 op 崩成拒绝格，拒绝格翻脸算杀死——正是无效变异检查要堵的假杀死）
    dims.rows[0].mutate = [{ file: "src/xv/cli.mjs", pattern: "const walk = (dir, out = []) => {" }];
    writeRunFile(dir, "xvalidate-dims.json", dims);
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /变异体全部无效（摘行后语法检查不通过）/);
    assert.match(out, /换 mutate 目标/);
    const entry = runRecord(dir, "xvalidate").rows[0].mutation.entries[0];
    assert.equal(entry.invalid, true);
    assert.equal(entry.killed, undefined, "无效变异不算杀死");
    assert.match(fs.readFileSync(path.join(dir, "src", "xv", "cli.mjs"), "utf8"), /const walk = \(dir, out = \[\]\) => \{/, "目标文件还原");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** op 追加写任务仓的 dims：probe 参数是要在 discard 之后追加执行的仓库侧命令 */
function xvDimsWithOp(repoSideCmd) {
  const dims = xvDims();
  dims.rows[0].op = `node "$TP_REPO/src/xv/cli.mjs" discard && ${repoSideCmd}`;
  return dims;
}

test("xvalidate 污染快照：符号链接工作区不崩、清单取自 git——被忽略产物不算污染，写进仓仍红", () => {
  const dir = makeFixture();
  try {
    fs.appendFileSync(path.join(dir, ".gitignore"), "build/\n");
    fs.symlinkSync("docs", path.join(dir, "link-dir"));
    fs.symlinkSync("no-such-target", path.join(dir, "link-dangling"));
    commitAll(dir, "symlinks and ignored build dir");
    runFullChainToPrune(dir); // 含 xvalidate 绿——带符号链接的快照不读链接内容，不再崩
    // 写被忽略目录：清单取自 git，被忽略的构建产物不比对 → 不算污染
    installXvalidateInputs(dir, { dims: xvDimsWithOp('mkdir -p "$TP_REPO/build" && echo x > "$TP_REPO/build/cache.txt"') });
    assert.equal(runCli(dir, ["xvalidate"]).status, 0, "被忽略产物不算污染");
    // 写进仓未被忽略的路径 → 漂移照抓
    installXvalidateInputs(dir, { dims: xvDimsWithOp('echo polluted > "$TP_REPO/polluted.txt"') });
    const r = runCli(dir, ["xvalidate"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /网格污染了任务仓[^\n]*polluted\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 3.0.0：运行身份（M4）、abort 语义、范围核对（M3）、处置分级（M5）、验收锚（M6）、
// 资源键排程（S5）、副作用沿用（S6）、环境盘点（S4）、事实核对（S1）、status/explain、进程组卫生 ----------

test("abort 语义：.run/ABORTED 标记在场时全部 gate 拒跑并指向标记文件；status 只提示不拒；删除标记后恢复", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "ABORTED"), "评测中止：额度窗口耗尽\n");
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["leaf"], ["prune"], ["xvalidate"], ["harvest"], ["finish"]]) {
      const r = runCli(dir, args);
      assert.equal(r.status, 1, `${args.join(" ")} 应拒跑`);
      assert.match(r.stdout + r.stderr, new RegExp(`运行已中止：\\.run/ABORTED 标记在场（标记内容：评测中止`),
        args.join(" "));
      assert.match(r.stdout + r.stderr, /门禁只读标记，不会自己删除/, args.join(" "));
    }
    // 具名运行只看自己运行目录里的标记：缺省运行被中止，具名运行不受牵连
    fs.mkdirSync(path.join(dir, ".tree-plant"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".tree-plant", "other.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
    const named = runCli(dir, ["--run", "other", "root"]);
    assert.equal(named.status, 0, named.stdout + named.stderr);
    assert.equal(fs.existsSync(path.join(dir, ".run", "tree-plant", "other", "root.json")), true);
    // status 只读：在场时提示、不拒跑
    const st = runCli(dir, ["status"]);
    assert.equal(st.status, 0);
    assert.match(st.stdout, /ABORTED 标记在场/);
    // 删除标记后恢复（外部工具写入、人确认后删除——门禁自己不删）
    fs.rmSync(path.join(dir, ".run", "ABORTED"));
    assert.equal(runCli(dir, ["trunk"]).status, 0, "标记删除后应恢复");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("运行身份：具名运行配置落 .tree-plant/<名>.json、记录落 .run/tree-plant/<名>/，两个具名运行同仓并行互不覆盖", () => {
  const dir = makeFixture();
  try {
    fs.mkdirSync(path.join(dir, ".tree-plant"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".tree-plant", "alpha.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier" } }, null, 2));
    fs.writeFileSync(path.join(dir, ".tree-plant", "beta.json"), JSON.stringify({ subagentRoles: { deepReview: "review-tier-2" } }, null, 2));
    // 运行配置入库提交：清洁度按任务根核，任务根与运行配置之内的未提交改动照旧拦
    sh("git", ["add", "-A"], dir);
    sh("git", ["commit", "-qm", "named run configs"], dir);
    for (const run of ["alpha", "beta"]) {
      const r = runCli(dir, ["--run", run, "finish"]);
      assert.equal(r.status, 0, `${run} finish 应通过：${r.stdout}${r.stderr}`);
      assert.equal(fs.existsSync(path.join(dir, ".run", "tree-plant", run, "finish.json")), true, `${run} 记录落自己的目录`);
      assert.equal(fs.existsSync(path.join(dir, ".run", "tree-plant", run, "ABORTED")), false);
    }
    assert.equal(fs.existsSync(path.join(dir, ".run", "finish.json")), false, "缺省运行目录不被具名运行写入");
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), true, "四文档与证明仍在文档目录（按运行名隔离的是配置与记录）");
    // 两份记录互不覆盖：各自 terminal delivered
    for (const run of ["alpha", "beta"]) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "tree-plant", run, "finish.json"), "utf8")).terminal, "delivered");
    }
    // 具名运行缺配置：点名配置路径
    const missing = runCli(dir, ["--run", "gamma", "root"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /具名运行「gamma」的配置不存在：\.tree-plant\/gamma\.json/);
    // 非法运行名：字母开头、不能用 tree-plant
    const bad = runCli(dir, ["--run", "tree-plant", "root"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /运行名非法/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("配置：无法识别的键报错并列出全部合法键", () => {
  const dir = makeFixture({ config: { caseTimeoutMs: 600000, docsDirr: "spec" } });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /存在无法识别的配置键：docsDirr/);
    assert.match(r.stdout + r.stderr, /合法键：testCommand、typecheckCommand、docsDir、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、upstream、evidenceRoots、designApproved、chain/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("docsDir 目标已有非 tree-plant 文件：启动即报错并提示改 docsDir（不读 garbage 继续跑）", () => {
  const dir = makeFixture();
  try {
    fs.writeFileSync(path.join(dir, "docs", "design.md"), "# 项目自己的设计文档\n\n本仓库的架构说明，与 tree-plant 无关。\n");
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /文档目标路径已被非 tree-plant 文件占用：docs\/design\.md/);
    assert.match(r.stdout + r.stderr, /把 \.tree-plant\.json.*的 docsDir 改到子目录/);
    assert.equal(fs.existsSync(path.join(dir, ".run", "root.json")), false, "拒绝时不写记录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status：记录相对 HEAD 与文档哈希的有效性判断正确（HEAD 前进、文档改写、未通过各报各的）", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const fresh = runCli(dir, ["status"]);
    assert.match(fresh.stdout, /✓ root：仍有效（HEAD [0-9a-f]{8} 未变；四文档哈希未变）/);
    assert.equal(fresh.stdout.includes("trunk"), false, "还没有 trunk 记录时不显示");
    // 文档改写：root 失效，下一步指向重跑 root
    fs.appendFileSync(path.join(dir, "docs", "api.md"), "\n补充说明\n");
    commitAll(dir, "docs edit");
    const stale = runCli(dir, ["status"]);
    assert.match(stale.stdout, /✗ root：已失效——HEAD 已前进（记录 [0-9a-f]{8}，当前 [0-9a-f]{8}）；四文档已修改（哈希与基线不符）。下一步：tree-plant\.mjs root/);
    assert.equal(runCli(dir, ["root"]).status, 0, "重跑 root 更新基线");
    // HEAD 前进：trunk 失效
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    fs.writeFileSync(path.join(dir, "test", "extra.txt"), "x");
    commitAll(dir, "advance head");
    const advanced = runCli(dir, ["status"]);
    assert.match(advanced.stdout, /✗ trunk：已失效——HEAD 已前进（记录 [0-9a-f]{8}，当前 [0-9a-f]{8}）。下一步：tree-plant\.mjs trunk/);
    // root 同样按 HEAD 锚失效：HEAD 前进后所有带 commit 锚的记录都要重跑
    assert.match(advanced.stdout, /✗ root：已失效——HEAD 已前进/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explain：输出每道 gate 的检查项、输入、产物与常见失败；未知名单拒绝", () => {
  const dir = makeFixture();
  try {
    for (const gate of ["root", "trunk", "branch", "leaf", "prune", "xvalidate", "harvest", "finish"]) {
      const r = runCli(dir, ["explain", gate]);
      assert.equal(r.status, 0, gate);
      assert.match(r.stdout, new RegExp(`# ${gate} 门禁契约`));
      assert.match(r.stdout, /检查项：/);
      assert.match(r.stdout, /输入：/);
      assert.match(r.stdout, /产物：/);
      assert.match(r.stdout, /常见失败：/);
    }
    const bad = runCli(dir, ["explain", "nope"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /explain 没有门禁「nope」的契约/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("范围核对：合并上游提交后枝门禁不误红（first-parent 不含合并），越界与禁改照红（M3）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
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
    assert.equal(runCli(dir, ["branch", "--name", "gov"]).status, 0, "枝门禁先过");
    // 合并上游（--no-ff 产生真正的合并提交）：范围核对按 first-parent，合并带入的上游文件不计
    const merged = sh("git", ["merge", "--no-ff", "--no-edit", "-m", "merge upstream", "upstream-tmp"], dir);
    assert.equal(merged.status, 0, merged.stdout + merged.stderr);
    const r = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 0, `合并上游后枝门禁应仍绿：${r.stdout}${r.stderr}`);
    // 越界照红：任务根之外的文件
    fs.writeFileSync(path.join(dir, "root-level.txt"), "x");
    const out = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(out.status, 1);
    assert.match(out.stdout + out.stderr, /root-level\.txt/);
    fs.rmSync(path.join(dir, "root-level.txt"));
    // 禁改照红
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents", "tampered.json"), "{}");
    const forb = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(forb.status, 1);
    assert.match(forb.stdout + forb.stderr, /未触碰禁改路径/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("资源键排程：共享同一资源键的 case 串行，不共享的照常并行（S5）", () => {
  const dir = makeFixture({
    config: { caseConcurrency: 3 },
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 资源 |",
      "|---|---|---|---|---|---|",
      "| C1 | 占数据库 | mkdir -p .run && echo start-C1 >> .run/seq && sleep 0.4 && echo end-C1 >> .run/seq | exit:0 | leaf | db |",
      "| C2 | 也占数据库 | mkdir -p .run && echo start-C2 >> .run/seq && sleep 0.4 && echo end-C2 >> .run/seq | exit:0 | leaf | db |",
      "| C3 | 占端口 | mkdir -p .run && echo start-C3 >> .run/seq && sleep 0.4 && echo end-C3 >> .run/seq | exit:0 | leaf | port |",
      "",
    ].join("\n"),
  });
  try {
    const r = runCli(dir, ["finish"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = fs.readFileSync(path.join(dir, ".run", "seq"), "utf8").trim().split("\n");
    const at = (mark) => lines.indexOf(mark);
    // C1 与 C2 共享 db：一个的结束早于另一个的开始
    assert.ok(at("end-C1") < at("start-C2") || at("end-C2") < at("start-C1"), `db 键串行：${lines.join(" ")}`);
    // C3 与它们不共享：与 C1 或 C2 至少一方重叠（并发 3，三者本可齐跑；C1/C2 串行时 C3 必与其中之一同跑）
    assert.ok(
      (at("start-C3") > at("start-C1") && at("start-C3") < at("end-C1")) || at("start-C3") < at("end-C2"),
      `不共享资源键的 case 应并行：${lines.join(" ")}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("副作用沿用：标了副作用的 case 终裁不重跑、沿用最近通过记录并在报告与证明标注（S6）", () => {
  const dir = makeFixture();
  try {
    runFullChainToPrune(dir);
    const harv1 = runCli(dir, ["harvest"]);
    assert.equal(harv1.status, 0, harv1.stdout + harv1.stderr);
    // 给 T1 标副作用：表头扩到九列（副作用列），B1/B2 补空单元格；改表走「重跑 root 更新基线」通道
    const accPath = path.join(dir, "docs", "acceptance.md");
    fs.writeFileSync(accPath, [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 副作用 |",
      "|---|---|---|---|---|---|---|---|---|",
      "| T1 | 装载并保存（会触发真实调度） | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | | | 触发外部动作 |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save | | | | |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov | | | | |",
      "",
    ].join("\n"));
    commitAll(dir, "mark side effect");
    const rootRerun = runCli(dir, ["root"]);
    assert.equal(rootRerun.status, 0, rootRerun.stdout + rootRerun.stderr);
    // 弄红 T1 命令（若真跑必红）：副作用沿用让它不跑，终裁仍 delivered
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo trunk-ok", "echo must-not-run"));
    commitAll(dir, "break T1 command");
    assert.equal(runCli(dir, ["root"]).status, 0, "再改表也要重跑 root 更新基线");
    const again = runCli(dir, ["harvest"]);
    assert.equal(again.status, 0, `副作用 case 不重跑：${again.stdout}${again.stderr}`);
    const report = fs.readFileSync(path.join(dir, ".run", "report.md"), "utf8");
    assert.match(report, /✓ T1（trunk）exit=0（副作用 case：沿用 leaf 的通过记录，未重跑）/);
    assert.match(report, /^- ✓ B1（save）exit=0$/m, "普通 case 照常重跑且不带沿用标注");
    assert.match(fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8"), /（副作用 case：沿用 leaf 的通过记录，未重跑）/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 没有可沿用的通过记录时照常重跑（副作用不是免跑金牌）：首裁就红的副作用 case 真跑并拦下
  const forced = makeFixture({
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 副作用 |",
      "|---|---|---|---|---|---|---|---|---|",
      "| T1 | 首裁就红的外部动作 case | exit 1 | exit:0 | trunk | | | | 触发外部动作 |",
      "",
    ].join("\n"),
  });
  try {
    const r = runCli(forced, ["finish"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /case T1（trunk）终态重跑未通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("环境盘点：缺章节或缺行 root 红；登记清单文件自动计入任务根（S4）", () => {
  const missing = makeFixture({
    factCheck: FACT_CHECK.replace(/^## 环境盘点[\s\S]*?(?=## 论据三分类表)/m, ""),
  });
  try {
    const r = runCli(missing, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /事实核查章节「环境盘点」/);
  } finally {
    fs.rmSync(missing, { recursive: true, force: true });
  }
  const missingRow = makeFixture({
    factCheck: FACT_CHECK.replace("| 类型检查入口 | 无——纯 JS 交付物，无 tsconfig | package.json:1 |\n", ""),
  });
  try {
    const r = runCli(missingRow, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /环境盘点行「类型检查入口」非占位/);
  } finally {
    fs.rmSync(missingRow, { recursive: true, force: true });
  }
  // 登记清单文件自动计入任务根：改动它不算越界
  const withRegistry = makeFixture({
    design: DESIGN.replace("任务根：", "任务根：\n- 交付目录以外的显式改动须登记"),
    factCheck: FACT_CHECK.replace(
      "| 登记清单 | 无——任务仓没有新增文件登记约束 | docs/design.md:1 |",
      "| 登记清单 | registry/e2e-map.json——新增探针先登记 | docs/design.md:1 |",
    ),
  });
  try {
    for (const args of [["root"], ["trunk"]]) assert.equal(runCli(withRegistry, args).status, 0, args.join(" "));
    fs.mkdirSync(path.join(withRegistry, "registry"), { recursive: true });
    fs.writeFileSync(path.join(withRegistry, "registry", "e2e-map.json"), "{}\n");
    commitAll(withRegistry, "registry entry");
    const r = runCli(withRegistry, ["trunk"]);
    assert.equal(r.status, 0, `登记清单文件的改动不算越界：${r.stdout}${r.stderr}`);
  } finally {
    fs.rmSync(withRegistry, { recursive: true, force: true });
  }
});

test("事实核对（S1）：出处同上一行继承上一行引用；引用不存在则点名", () => {
  const ok = makeFixture({
    factCheck: FACT_CHECK.replace(
      "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |",
      "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |\n| A1b | design.md 仍存在（同一出处） | 事实 | 出处同上一行 | |",
    ),
  });
  try {
    const r = runCli(ok, ["root"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
  const orphan = makeFixture({
    factCheck: FACT_CHECK.replace(
      "| A1 | design.md 存在 | 事实 | docs/design.md:1 | |",
      "| A0 | 无出处行 | 事实 | 出处同上一行 | |",
    ),
  });
  try {
    const r = runCli(orphan, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /上一行没有可继承的引用/);
  } finally {
    fs.rmSync(orphan, { recursive: true, force: true });
  }
});

test("测试命令形态（M6）：列出两个具体测试文件即拒；目录与全量入口形态过", () => {
  const bad = makeFixture({ config: { testCommand: "node --test test/a.test.mjs test/b.test.mjs" } });
  try {
    assert.equal(runCli(bad, ["root"]).status, 0, "root 不跑测试套件，不拦形态");
    const r = runCli(bad, ["trunk"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /列出 2 个具体测试文件/);
    assert.match(r.stdout + r.stderr, /手工清单不会自动纳入新测试文件/);
  } finally {
    fs.rmSync(bad, { recursive: true, force: true });
  }
  const ok = makeFixture({ config: { testCommand: "node --test test/" } });
  try {
    assert.equal(runCli(ok, ["root"]).status, 0);
    const okRun = runCli(ok, ["trunk"]);
    assert.equal(okRun.status, 0, `目录形态过：${okRun.stdout}${okRun.stderr}`);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
});

test("验收修订留痕（M6）：root 重跑带 --revision 记原因；不带记「未注明」；完成证明列修订次数与原因", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    fs.appendFileSync(path.join(dir, "docs", "api.md"), "\n补充接口说明\n");
    const rev = runCli(dir, ["root", "--revision", "补验收锚出处"]);
    assert.equal(rev.status, 0, rev.stdout + rev.stderr);
    assert.match(rev.stdout + rev.stderr, /已记验收修订（第 1 次，原因：补验收锚出处）/);
    fs.appendFileSync(path.join(dir, "docs", "api.md"), "\n再补一行\n");
    const rev2 = runCli(dir, ["root"]);
    assert.equal(rev2.status, 0);
    assert.match(rev2.stdout + rev2.stderr, /第 2 次，原因：未注明/);
    const entries = JSON.parse(fs.readFileSync(path.join(dir, ".run", "acceptance-revisions.json"), "utf8"));
    assert.equal(entries.length, 2);
    assert.equal(entries[0].reason, "补验收锚出处");
    // 完成证明与报告携带修订清单：走到 finish（core 链无 root 基线，修订节只在 full 链 harvest 证明里）
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    assert.equal(runCli(dir, ["leaf"]).status, 0);
    const fin = runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("人工验收点（M6）：用户可见结果清单的「人工验收点」行进报告与终态证明，只落证据不停等", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "| 关闭后零写入 | 文件系统状态 | B2 |",
      "| 关闭后的界面提示文案 | 界面 | 人工验收点：对照需求原句第 3 段核对文案与位置 |",
    ),
  });
  try {
    const fin = runCli(dir, ["finish"]);
    assert.equal(fin.status, 0, fin.stdout + fin.stderr);
    assert.equal(fs.readFileSync(path.join(dir, "docs", "delivery.md"), "utf8").includes(
      "## 人工验收点（未执行，交用户核对）\n\n- 关闭后的界面提示文案——人工验收点：对照需求原句第 3 段核对文案与位置",
    ), true, "终态证明列人工验收点");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("处置分级（M5）：severity/reproCost 缺失红、severity 一级走登记出口红、fixed 缺 wave 红；补齐即过", () => {
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    const base = FINDINGS[0];
    writeRunFile(dir, "prune-findings.json", [base]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([base]));
    assert.equal(runCli(dir, ["prune"]).status, 0, "全字段的 fixed 应过");
    // 逐字段缺失：一轮报全
    const { severity, reproCost, wave, ...bare } = base;
    writeRunFile(dir, "prune-findings.json", [bare]);
    const r1 = runCli(dir, ["prune"]);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout + r1.stderr, /severity 须是 1–4 的整数/);
    assert.match(r1.stdout + r1.stderr, /缺 reproCost/);
    assert.match(r1.stdout + r1.stderr, /fixed 须附 wave/);
    // severity 一级走登记出口：红
    const sev1 = { ...FINDINGS[2], severity: 1 };
    writeRunFile(dir, "prune-findings.json", [sev1]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([sev1]));
    const r2 = runCli(dir, ["prune"]);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout + r2.stderr, /严重度一级（数据破坏\/静默放行\/安全）没有登记出口/);
    // 三、四级可登记：severity 4 的 registered 过（默认夹具即此形态）
    writeRunFile(dir, "prune-findings.json", [FINDINGS[2]]);
    assert.equal(runCli(dir, ["prune"]).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("testTimeoutMs：测试套件与类型检查用独立预算，未配置回落 caseTimeoutMs（M6）", () => {
  const dir = makeFixture({ config: { testCommand: "node test/all.test.mjs && sleep 5", caseTimeoutMs: 600000, testTimeoutMs: 2000 } });
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    const startedAt = Date.now();
    const r = runCli(dir, ["trunk"]);
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 1, "测试套件超时转红");
    assert.ok(elapsed < 8000, `testTimeoutMs 2 秒应生效（耗时 ${elapsed}ms）`);
    assert.match(r.stdout + r.stderr, /TDD 测试套件绿/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("进程组卫生：finish 撞上挂起 case 超时后，spawnSync 组里的残留进程被清掉（SIGTERM → 退出兜底 SIGKILL）", { timeout: 30_000 }, async () => {
  // 案例命令起一个后台 sleep 并立刻退出：同步执行器（模式 1）超时杀的是直接子进程 sh，
  // 后台 sleep 是组内残留——spawnSyncGroup 的清理要覆盖它
  const dir = makeFixture({
    config: { caseConcurrency: 1, caseTimeoutMs: 1500 },
    acceptance: ccTable(ccRow("C1", "sleep 60 & echo started; sleep 30")),
  });
  try {
    const startedAt = Date.now();
    const r = runCli(dir, ["finish"]);
    const elapsed = Date.now() - startedAt;
    assert.equal(r.status, 1, "case 超时转红");
    assert.ok(elapsed < 15_000, `finish 应快速结束（耗时 ${elapsed}ms）`);
    // 模式 1 的同步执行器对组内残留：SIGTERM + 2 秒升级 SIGKILL——等清理窗口过后核进程表
    const alive = () => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === "sleep 60" || l.trim() === "sleep 30");
    for (const deadline = Date.now() + 8000; alive() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(), false, "超时 case 的进程组残留应被清掉");
  } finally {
    spawnSync("pkill", ["-f", "sleep 60"], { encoding: "utf8" });
    spawnSync("pkill", ["-f", "sleep 30"], { encoding: "utf8" });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("用语对齐（3.0.0）：显式不做表列名「题目提及」与旧名「题面提及」都认；设计模板与 gate 要求一致", () => {
  // 新列名（templates/design.md 3.0.0 起用「题目提及」）：默认夹具即此形态，端到端已绿；这里钉住改名不破检查
  const ok = rootResult(DESIGN);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /✓ root 通过/);
  // 旧列名兼容：存量仓库不改文档标题也能过
  const legacy = rootResult(DESIGN.replace("| 项 | 理由 | 题目提及 | 重审触发 |", "| 项 | 理由 | 题面提及 | 重审触发 |"));
  assert.equal(legacy.status, 0, legacy.out);
  // 模板自身：目标清单带验收锚列、任务根/禁改路径、适用性表、用户可见结果清单都在
  const tpl = fs.readFileSync(path.join(REPO, "skills/self/dev-workflow/tree-plant/templates/design.md"), "utf8");
  assert.match(tpl, /^\| 编号 \| 目标 \| 来源原句（逐字） \| 限定词落点 \| case\/落点 \| 验收锚 \|$/m);
  assert.match(tpl, /^任务根：$/m);
  assert.match(tpl, /^禁改路径：$/m);
  assert.match(tpl, /### 适用性表/);
  assert.match(tpl, /### 用户可见结果清单/);
  assert.match(tpl, /^\| 可见结果 \| 形态 \| case\/人工验收点 \|$/m);
  assert.doesNotMatch(tpl, /题面/);
});
