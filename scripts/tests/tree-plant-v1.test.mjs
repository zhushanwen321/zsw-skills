// tree-plant CLI 六道 gate 的行为测试：端到端夹具走完全部阶段 + 负向用例集。
// 覆盖 case 解析/执行/判据、三分类核验（空证据、行号亲核、case 覆盖、虚构作废、推断登记）、
// 改动范围核对（主干清单/枝声明）、阶段顺序、哈希防手改、四文档基线、终态裁决与报告生成。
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

const DESIGN = [
  "# 设计", "",
  "## 背景与目标", "为宿主做显式记忆便签，服务单项目用户。", "",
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
  "",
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

function makeFixture({ design, factCheck, acceptance, noTestEntry = false, tsFile = false, typecheckCmd = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-"));
  sh("git", ["init", "-q"], dir);
  sh("git", ["config", "user.email", "t@t"], dir);
  sh("git", ["config", "user.name", "t"], dir);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".run/\n");
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test/all.test.mjs"), 'console.log("suite-ok");\n');
  if (tsFile) {
    fs.mkdirSync(path.join(dir, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/core/x.ts"), "export const x: number = 1;\n");
  }
  if (typecheckCmd) {
    fs.writeFileSync(path.join(dir, ".tree-plant.json"), JSON.stringify({ typecheckCommand: typecheckCmd }, null, 2));
  }
  if (!noTestEntry) {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node test/all.test.mjs" } }, null, 2));
  }
  fs.writeFileSync(path.join(dir, "docs/design.md"), design ?? DESIGN);
  fs.writeFileSync(path.join(dir, "docs/api.md"), "# API\n\n## 命令\n/memory list\n\n## 工具\nmemory_save\n\n## 配置\nenabled\n\n## 存储\nJSONL 追加\n\n## 挂点\ncontext\n");
  fs.writeFileSync(
    path.join(dir, "docs/acceptance.md"),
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
  fs.writeFileSync(path.join(dir, "docs/fact-check.md"), factCheck ?? FACT_CHECK);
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
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), JSON.stringify(FINDINGS));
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
    // 豁免只针对终态证明自身：其他未提交文件照常拦
    fs.writeFileSync(path.join(dir, "stray.txt"), "x");
    const fin2 = runCli(dir, ["finish"]);
    assert.equal(fin2.status, 1);
    assert.match(fs.readFileSync(deliveryPath, "utf8"), /终态：blocked-needs-user/);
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
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    const { mutationEvidence, ...noMutation } = FINDINGS[0];
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), JSON.stringify([noMutation]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /变异验证/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune 红：refuted 发现缺复现命令 reproCmd", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    const { reproCmd, ...noRepro } = FINDINGS[1];
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), JSON.stringify([noRepro]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /reproCmd/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest 红：root 后 acceptance 被整体替换（四文档基线+静态复检）", () => {
  const dir = makeFixture();
  try {
    for (const args of [["root"], ["trunk"], ["leaf"]]) assert.equal(runCli(dir, args).status, 0, args.join(" "));
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), JSON.stringify(FINDINGS));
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
    fs.mkdirSync(path.join(dir, ".run"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".run", "prune-findings.json"), JSON.stringify([
      { ...FINDINGS[0], category: "card-99" },
    ]));
    const r = runCli(dir, ["prune"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /不在判据卡集合/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
