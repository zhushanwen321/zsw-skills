// tree-plant CLI 六道 gate 的行为测试：端到端夹具走完全部阶段 + 负向用例集。
// 覆盖 case 解析/执行/判据、三分类核验（空证据、行号亲核、case 覆盖、虚构作废、推断登记）、
// 改动范围核对（主干清单/枝声明）、阶段顺序、哈希防手改、四文档基线、终态裁决与报告生成、
// 终态证明只在通过时落盘、开关与状态转移表、修剪逐探针覆盖（探针全集钉死）、docsDir 子目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(REPO, "skills/self/dev-workflow/tree-plant/tree-plant.mjs");

function sh(cmd, args, cwd) {
  return spawnSync(cmd, args, { encoding: "utf8", cwd, timeout: 60_000 });
}

/** 九张判据卡「## 探针形态」小节的探针全集，按当前卡片的真实编号钉死（合计 47 条；
 *  只有 card-05 有子项 5a–5e，只有 card-07 的顶层编号从 0 起）。
 *  卡片增删或改动探针编号时，「全集钉死」测试转红——同步核对文档后改这张表。 */
const CARD_PROBES = {
  "card-01": ["1", "2", "3"],
  "card-02": ["1", "2", "3"],
  "card-03": ["1", "2", "3", "4"],
  "card-04": ["1", "2", "3", "4"],
  "card-05": ["1", "2", "3", "4", "5", "5a", "5b", "5c", "5d", "5e", "6"],
  "card-06": ["1", "2", "3", "4"],
  "card-07": ["0", "1", "2", "3", "4", "5", "6", "7"],
  "card-08": ["1", "2", "3", "4", "5"],
  "card-09": ["1", "2", "3", "4", "5"],
};
const PROBE_KEYS = Object.entries(CARD_PROBES).flatMap(([card, probes]) => probes.map((probe) => `${card}/${probe}`));

/** 开关与状态转移小节（六列表）：处置列写 acceptance case 编号或「登记」；不传 rows = 只有表头 */
function switchSection(...rows) {
  return ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|", ...rows].join("\n");
}
const SWITCH_SECTION = switchSection(
  "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 由 T1 覆盖：关闭后零写入 |",
  "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 登记：关态不做自动捕获，取舍见显式不做表 |",
);

const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
  // 位置同 templates/design.md：目标清单之后、「## 验收是什么」之前
  SWITCH_SECTION, "",
  "## 验收是什么", "本次重点：真实宿主装载与保存往返、关闭彻底性、不重复注入。",
  "验收判据 = acceptance.md 的实机 case 全绿。", "",
  "## 树形拆分", "",
  "主干文件清单：", "- docs/", "- test/", "- package.json", "- src/core/", "",
  "| 枝名 | 目标 | 依赖 | 风险级 | 文件 | case |",
  "|---|---|---|---|---|---|",
  "| save | 保存增强 | - | 常规 | src/save/ | B1 |",
  "| gov | 治理 | - | 常规 | src/gov/ | B2 |",
  "",
  "## 非功能设计", "崩溃窗口数据损坏（可靠性）：断电丢全量数据，天级出问题。", "",
  "| 项 | 类别 | 不做会怎样 | 预计多久出问题 |",
  "|---|---|---|---|",
  "| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |",
  "",
  "### 显式不做", "",
  "| 项 | 理由 | 题面提及 | 重审触发 |",
  "|---|---|---|---|",
  "| 类型层放弃 | 脚本规模小，类型收益低于维护成本 | 否 | 交付物进多人协作或超 500 行时 |",
  "| 读缓存 | 规模未到 | 否 | 存储超 5MB |",
  // 「项」列带 card-05/5c 记号：修剪覆盖 outcome=registered 的登记落点
  "| 路径别名 card-05/5c（大小写不敏感卷） | 任务仓不在此类卷上运行 | 否 | 任务迁到大小写不敏感卷时 |",
].join("\n");

const FACT_CHECK = [
  "# 事实核查", "",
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

/** docsDir：写进 .tree-plant.json 的文档目录（null = 不配置，四文档落默认 docs/）；空值按脚本口径回落 docs */
function makeFixture({ design, factCheck, acceptance, noTestEntry = false, tsFile = false, typecheckCmd = null, docsDir = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-"));
  sh("git", ["init", "-q"], dir);
  sh("git", ["config", "user.email", "t@t"], dir);
  sh("git", ["config", "user.name", "t"], dir);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  const cfg = {};
  if (typecheckCmd) cfg.typecheckCommand = typecheckCmd;
  if (docsDir !== null) cfg.docsDir = docsDir;
  if (Object.keys(cfg).length) fs.writeFileSync(path.join(dir, ".tree-plant.json"), JSON.stringify(cfg, null, 2));
  const docs = path.join(dir, docsDir?.trim() ? docsDir : "docs");
  fs.mkdirSync(docs, { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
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

function runCli(dir, args) {
  return sh(process.execPath, [CLI, ...args], dir);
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

/** 全量合法覆盖：CARD_PROBES 每个探针一条（缺省全 clean）；overrides 按「卡号/探针号」替换该条的字段 */
function fullCoverage(overrides = {}) {
  return PROBE_KEYS.map((key) => rec(key, overrides[key]));
}

/** 与一份发现文件自洽的全量覆盖（绿基线）：每条发现由它 category 那张卡的首个探针记录认领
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

/** 走到 prune 通过的全链前置：root → trunk → branch×2 → leaf → prune（修剪输入取自洽的绿基线） */
function runFullChainToPrune(dir) {
  for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"], ["leaf"]]) {
    assert.equal(runCli(dir, args).status, 0, args.join(" "));
  }
  writeRunFile(dir, "prune-findings.json", FINDINGS);
  writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS));
  assert.equal(runCli(dir, ["prune"]).status, 0);
}

const FINDINGS = [
  { id: "P1", category: "card-01", finding: "写循环中 off 后仍写", status: "fixed", reproCmd: "node probe/off-mid.mjs", evidence: "修复+回归", mutationEvidence: "摘掉复查门禁，用例转红" },
  { id: "P2", category: "card-03", finding: "并发竞态申报", status: "refuted", reproCmd: "node probe/race.mjs", evidence: "复现命令输出：未复现" },
  { id: "P3", category: "card-05", finding: "极端环境登记", status: "registered", reason: "触发条件极端且后果有界" },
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
    assert.match(delivery1, /core 链无枝表/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "finish.json"), "utf8")).terminal, "delivered");
    assert.equal(runCli(dir, ["finish"]).status, 0, "delivery.md 未提交时重跑 finish 应仍通过");
    assert.equal(fs.readFileSync(deliveryPath, "utf8"), delivery1, "重跑 finish 后 delivery.md 应逐字节相同");
    // 豁免只针对终态证明自身：其他未提交文件照常拦；未通过时已落盘的终态证明保持原样
    fs.writeFileSync(path.join(dir, "stray.txt"), "x");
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

test("root 红：虚构论据未标作废", () => {
  const dir = makeFixture({
    factCheck: FACT_CHECK.replace("| A1 | design.md 存在 | 事实 | docs/design.md:1 | |", "| A3 | 臆断的 API | 虚构 | 想象出来的 | |"),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /虚构论据已标作废/);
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
    assert.match(r.stdout + r.stderr, /单测 runner\/mock 形态/);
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

test("branch 红：改动越出枝声明文件", () => {
  const dir = makeFixture();
  try {
    assert.equal(runCli(dir, ["root"]).status, 0);
    assert.equal(runCli(dir, ["trunk"]).status, 0);
    fs.mkdirSync(path.join(dir, "src/other"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/other/x.ts"), "x");
    const r = runCli(dir, ["branch", "--name", "gov"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /src\/other\/x\.ts/);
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
      "",
    ].join("\n"),
    factCheck: FACT_CHECK.replace("| echo | 真进程 | docs/design.md:2 | T1,B1 |", "| echo | 真进程 | docs/design.md:2 | T1 |"),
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

test("prune 红：fixed 发现缺变异验证记录", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const { mutationEvidence, ...noMutation } = FINDINGS[0];
    writeRunFile(dir, "prune-findings.json", [noMutation]);
    writeRunFile(dir, "prune-coverage.json", coverageFor([noMutation]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /变异验证/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".run", "prune.json"), "utf8")).checks.length, 1);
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
      "## 验收是什么",
      [
        "| 编号 | 目标 | 题面原句（逐字） |",
        "|---|---|---|",
        "| G1 | 显式保存 | 用户可以显式保存记忆 |",
        "",
        "## 验收是什么",
      ].join("\n")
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

test("root 红：目标清单 case 引用不存在的验收编号", () => {
  const dir = makeFixture({
    design: DESIGN.replace(
      "## 验收是什么",
      [
        "| 编号 | 目标 | 题面原句（逐字） | 限定词落点 | case/落点 |",
        "|---|---|---|---|---|",
        "| G1 | 显式保存 | 用户可以显式保存记忆 | 机制：保存工具 | T9 |",
        "| G2 | 关闭 | 可一键关闭 | 机制：命令开关 | 不可机验：需人工 |",
        "",
        "## 验收是什么",
      ].join("\n")
    ),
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
        "| 项 | 理由 | 题面提及 | 重审触发 |",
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

test("root 红：纯 JS 交付面未登记类型层放弃", () => {
  const dir = makeFixture({
    design: DESIGN.replace("| 类型层放弃 | 脚本规模小，类型收益低于维护成本 | 否 | 交付物进多人协作或超 500 行时 |\n", ""),
  });
  try {
    const r = runCli(dir, ["root"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /类型层放弃/);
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

test("prune 红：发现 category 不在判据卡集合", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    const odd = { ...FINDINGS[0], category: "card-99" };
    writeRunFile(dir, "prune-findings.json", [odd]);
    // category 不合法的发现已单独报错，覆盖表对账不再叠报「没人认领」
    writeRunFile(dir, "prune-coverage.json", coverageFor([odd]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /不在判据卡集合/);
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
    const deliveryPath = path.join(dir, "docs", "delivery.md");
    const stray = path.join(dir, "stray.txt");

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
    assert.equal(sh("git", ["status", "--porcelain"], dir).stdout, "?? stray.txt\n");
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

test("finish 未通过：不创建终态证明，提示指向 .run/finish.json", () => {
  const dir = makeFixture();
  try {
    fs.writeFileSync(path.join(dir, "stray.txt"), "x");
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
      { name: "不存在", red: /\.run\/prune-coverage\.json 不存在——宿主汇总.*攻击者/, hint: new RegExp(skipped) },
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
    const { mutationEvidence, ...noMutation } = FINDINGS[0];
    writeRunFile(dir, "prune-findings.json", [noMutation]);
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    assert.match(out, /P1: fixed 须附变异验证记录/);
    assert.match(out, /\.run\/prune-coverage\.json 不存在——宿主汇总.*攻击者/);
    const run = runRecord(dir, "prune");
    assert.equal(run.pass, false);
    assert.deepEqual(run.checks.map((c) => c.pass), [false, false]);
    assert.match(run.checks[0].name, /变异验证/);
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

test("prune 红：每条发现须由它 category 那张卡的探针记录认领（outcome=finding 或 case）", () => {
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

    // 认领归错了卡：P1 属于 card-01，却只被 card-02 的记录引用
    writeRunFile(dir, "prune-coverage.json", coverageFor(FINDINGS, {
      "card-01/1": { outcome: "clean", note: "这条没报发现" },
      "card-02/1": { outcome: "finding", refs: ["P1"], note: "归错了卡" },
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
  const finding = { id: "C7", category: "card-04", finding: "复现探针已升格为验收 case C7", status: "fixed", reproCmd: "node probe/c7.mjs", mutationEvidence: "摘掉修复必红" };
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

test("prune 边界：gate 要求的探针全集钉死为九张卡 47 条——卡片增删探针时本条转红", () => {
  assert.equal(PROBE_KEYS.length, 47, "全集数量");
  assert.equal(new Set(PROBE_KEYS).size, 47, "同一探针只应出现一次");
  // 经 CLI 取 gate 实际要求的集合：覆盖文件写空数组，prune 把全部缺失探针按卡序逐个点名
  const dir = makeFixture();
  try {
    runToLeaf(dir);
    writeRunFile(dir, "prune-findings.json", FINDINGS);
    writeRunFile(dir, "prune-coverage.json", []);
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    const out = r.stdout + r.stderr;
    const listed = out.match(/修剪覆盖缺失 (\d+) 条（判据卡探针没有回报记录）：([^—\n]+)——/);
    assert.ok(listed, out);
    const actual = listed[2].split("、");
    const extra = actual.filter((k) => !PROBE_KEYS.includes(k));
    const gone = PROBE_KEYS.filter((k) => !actual.includes(k));
    assert.deepEqual(actual, PROBE_KEYS,
      `gate 逐项要求的探针与 CARD_PROBES 不一致——gate 多要求：${extra.join("、") || "无"}；gate 不再要求：${gone.join("、") || "无"}。`
      + "核对 cards/ 各卡「## 探针形态」小节，同步卡内与 SKILL.md 里按探针编号写的交叉引用，再更新 CARD_PROBES");
    assert.equal(listed[1], "47", "gate 报的缺失条数");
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
const rowWith = (disposition) => DESIGN.replace(SWITCH_SECTION, switchSection(`| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | ${disposition} |`));

test("root 红：开关与状态转移表行有空列、处置既无 case 编号也无「登记」", () => {
  const { status, out } = rootResult(DESIGN.replace(SWITCH_SECTION, switchSection(
    "| enabled 开关 | 开 | 关闭后保存 |  | 跨会话 | T1 |",
    "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话 | 无需处理 |",
  )));
  assert.equal(status, 1);
  assert.match(out, /开关与状态转移表行六列非空（第 1 行「enabled 开关」） — 空列：通道——/);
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

test("root 红：小节拆成多张六列表时逐张核对，问题点明第几张表", () => {
  const twoTables = (secondRow) => DESIGN.replace(SWITCH_SECTION, [
    "### 开关与状态转移", "",
    "#### 开关类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|",
    "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | T1 |",
    "#### 上限类", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|",
    secondRow,
  ].join("\n"));
  const bad = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 |  |"));
  assert.equal(bad.status, 1);
  assert.match(bad.out, /开关与状态转移表行六列非空（表 2 第 1 行「条数上限」） — 空列：处置/);
  const good = rootResult(twoTables("| 条数上限 | 已满 | 再存一条 | 工具 | 同会话 | T1 |"));
  assert.equal(good.status, 0, good.out);
});

test("转义竖线：单元格内的 \\| 按字面处理，四类表的列不再错位", () => {
  // 开关与状态转移表：对象、动作、通道三列都带转义竖线，处置列仍在第 6 列
  const piped = (disposition) => switchSection(`| 开关 A \\| 开关 B | 开 | 切换 \`on\\|off\` | 命令通道 \\| 工具通道 | 跨会话 | ${disposition} |`);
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
  const row = (...cells) => switchSection(`| enabled 开关 | ${cells.join(" | ")} |`);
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

  // 占位换成写明原因即过；「不适用」行的中间四列仍可填「—」（见下方边界测试）
  const ok = makeFixture({
    design: DESIGN.replace(SWITCH_SECTION, row("关", "自动捕获", "无命令通道：该开关只经自动路径触发", "同会话", "T1")),
  });
  try {
    assert.equal(runCli(ok, ["root"]).status, 0);
  } finally {
    fs.rmSync(ok, { recursive: true, force: true });
  }
});

test("root 边界：零行表与缺列转红；「不适用」行六列非空即过、空列照拦", () => {
  const cases = [
    { name: "零行表", section: switchSection(), red: /开关与状态转移表 ≥1 行/ },
    {
      name: "缺「会话边界」列",
      section: ["### 开关与状态转移", "", "| 对象 | 状态 | 动作 | 通道 | 处置 |", "|---|---|---|---|---|", "| enabled 开关 | 开 | 关闭后保存 | 工具 | T1 |"].join("\n"),
      red: /开关与状态转移表六列在场/,
    },
    {
      name: "「不适用」行带空列",
      section: switchSection("| 不适用 |  | — | — | — | 本任务无开关类对象 |"),
      red: /开关与状态转移表行六列非空/,
    },
    {
      // 不适用行只认对象列：别的列写「不适用」不能让真实转移行免于处置检查
      name: "「不适用」只出现在通道列",
      section: switchSection("| enabled 开关 | 关 | 自动捕获 | 不适用 | 同会话 | 无需处理 |"),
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
    design: DESIGN.replace(SWITCH_SECTION, switchSection("| 不适用 | — | — | — | — | 本任务无开关/标记/锁类对象，没有状态转移需处置 |")),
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

test("root 边界：小节到同级标题为止——后面同级标题下的六列表不归它核", () => {
  const sibling = DESIGN.replace(SWITCH_SECTION, [
    SWITCH_SECTION, "",
    "### 别的表", "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |",
  ].join("\n"));
  const { status, out } = rootResult(sibling);
  assert.equal(status, 0, out);
});

test("root 边界：小节标题放宽到 1–4 级、允许一个前导空格；5 级仍不认", () => {
  // 每个层级后面都挂一个同级标题加一张不合格的六列表：层级算错（延伸到文末）就会把它连坐进来
  const section = (heading) => [
    SWITCH_SECTION.replace("### 开关与状态转移", heading),
    "",
    heading.trimStart().replace("开关与状态转移", "别的表"), "",
    "| 对象 | 状态 | 动作 | 通道 | 会话边界 | 处置 |", "|---|---|---|---|---|---|",
    "| 别的对象 |  |  |  |  |  |",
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
  assert.match(tpl, /^\| 对象 \| 状态 \| 动作 \| 通道 \| 会话边界 \| 处置 \|$/m, "模板表头须是 gate 核对的六列");
  assert.match(tpl, /^### 显式不做\s*$/m, "模板须有「### 显式不做」小节（registered 记号的登记落点）");
});

// ---------- docsDir ----------

test("docsDir：四文档与终态证明落配置的子目录，默认 docs/ 不被要求", () => {
  const dir = makeFixture({
    docsDir: "spec/tree",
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
      assert.match(out, /修复：.*按该位置修正 JSON 语法后重跑（支持字段：testCommand、typecheckCommand、docsDir、ignoreChangedPaths、subagentRoles）/, args[0]);
    }
    assert.equal(fs.existsSync(path.join(dir, "docs", "delivery.md")), false, "配置坏了不应带着回落的目录继续跑");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
