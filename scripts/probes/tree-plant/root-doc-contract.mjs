// P4 文档与程序一致：三问只选流程；API 五词数量不再决定 root，缺 api.md 仍红，
// 存储格式演进检查仍独立红；保护范围来源检查保留。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, checkNoMatch, REPO, SKILL_DIR, makeFixture, rmFixture, runCli, runRecord,
  runRootAndPrune, probeMain, DESIGN, switchSection,
  runDirOf,
} from "./helpers.mjs";

/** 三问答案换掉默认夹具的适用性表 */
function designWithAnswers(a1, a2, a3) {
  return DESIGN
    .replace("| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 |", `| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | ${a1} |`)
    .replace("| ② 有没有并发或共享状态？ | 有 |", `| ② 有没有并发或共享状态？ | ${a2} |`)
    .replace("| ③ 有没有不可信输入或外部进程输出？ | 有 |", `| ③ 有没有不可信输入或外部进程输出？ | ${a3} |`);
}

/** 缺「保护范围来源」列的方案对比表（替换目标 = helpers.PLAN_SECTION 同一原文） */
const PLAN_NO_SOURCE_COLUMN_SOURCE = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |",
  "|---|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |",
].join("\n");

const PLAN_NO_SOURCE_COLUMN = [
  "### 方案对比", "",
  "| 候选方案 | 核心机制 | 取舍 |",
  "|---|---|---|",
  "| git 分类差集 | reset --hard + 未跟踪差集删除 | 弃：保护范围取自对手可写的分类 |",
  "| 物理快照 | 运行前全量物理快照 + 恢复 | 取：范围来源不受对手控制 |",
].join("\n");

probeMain("P4", async () => {
  // —— 三问只选流程（从源码看）：CLI 与 cases 模块源码都不解析适用性表
  const skillDir = path.join(REPO, "skills/self/dev-workflow", SKILL_DIR);
  checkEq(/适用性/.test(fs.readFileSync(path.join(skillDir, "tree-plant.mjs"), "utf8")), false, "CLI 源码不解析适用性表（三问只选流程，不装配检查）");
  checkEq(/适用性/.test(fs.readFileSync(path.join(skillDir, "tree-plant-cases.mjs"), "utf8")), false, "cases 模块不解析适用性表");

  // —— 三问只选流程（从实际运行看）：三问全答「无」不禁用任何检查——保护行违规照红
  const allNo = makeFixture({
    design: designWithAnswers("无", "无", "无").replace(
      switchSection(
        "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
        "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
        "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
      ),
      switchSection("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 是 | 登记：关闭窗口极短，登记取舍 |"),
    ),
  });
  try {
    const r = runCli(allNo, ["root"]);
    checkEq(r.status, 1, "三问答「无」不禁用检查：保护行违规仍红");
    checkMatch(r.stdout + r.stderr, /保护行须引用 case/, "红项是保护行检查本身");
  } finally {
    rmFixture(allNo);
  }

  // —— 三问只选流程（从实际运行看）：流程档位由四文档与运行记录判定，与三问答案无关（答「无」仍走 full）
  const flowProbe = makeFixture({ design: designWithAnswers("无", "无", "无") });
  try {
    checkEq(runCli(flowProbe, ["root"]).status, 0, `三问答「无」的完整夹具 root 应绿：默认保护行合法`);
    runRootAndPrune(flowProbe);
    const fin = runCli(flowProbe, ["finish"]);
    checkEq(fin.status, 0, `finish 应绿：${fin.stdout}${fin.stderr}`);
    checkEq(runRecord(flowProbe, "finish").flow, "full", "答「无」也按 full 判定（档位只看文档与记录在场）");
  } finally {
    rmFixture(flowProbe);
  }

  // —— API 五词数量不再决定 root：api.md 不含五类表面关键词也绿
  const thinApi = makeFixture({ api: "# API\n\n不适用：本交付物无对外接口，五类表面均无内容。\n" });
  try {
    const r = runCli(thinApi, ["root"]);
    checkEq(r.status, 0, `API 关键词数量不再决定 root：${r.stdout}${r.stderr}`);
    checkNoMatch(r.stdout + r.stderr, /API 文档覆盖|类表面/, "无「API 覆盖 ≥3 类表面」类红项");
  } finally {
    rmFixture(thinApi);
  }

  // —— 缺 api.md 仍红
  const noApi = makeFixture();
  fs.rmSync(path.join(runDirOf(noApi), "docs", "api.md"));
  try {
    const r = runCli(noApi, ["root"]);
    checkEq(r.status, 1, "缺 api.md 应红");
    checkMatch(r.stdout + r.stderr, /文档在场 .*docs\/api\.md/, "红项点名 api.md");
  } finally {
    rmFixture(noApi);
  }

  // —— 存储格式演进检查独立保留：api 存储节生效而设计无处置 → 红
  const noDispose = makeFixture({
    design: DESIGN.replace("| 存储格式演进 | 可靠性 | 格式无版本字段，跨版本不可迁移 | 数据量小可全量重建（不迁移代价已声明） |\n", ""),
  });
  try {
    const r = runCli(noDispose, ["root"]);
    checkEq(r.status, 1, "存储格式演进无处置应红");
    checkMatch(r.stdout + r.stderr, /存储格式演进已处置/, "红项点名格式演进处置");
  } finally {
    rmFixture(noDispose);
  }

  // —— 保护范围来源检查保留：缺必答列红
  const noCol = makeFixture({ design: DESIGN.replace(PLAN_NO_SOURCE_COLUMN_SOURCE, PLAN_NO_SOURCE_COLUMN) });
  try {
    const r = runCli(noCol, ["root"]);
    checkEq(r.status, 1, "方案对比表缺「保护范围来源」列应红");
    checkMatch(r.stdout + r.stderr, /方案对比表含「保护范围来源」必答列/, "红项点名必答列");
  } finally {
    rmFixture(noCol);
  }

  // —— 保护范围来源检查保留：整列占位红并点名候选
  const blank = makeFixture({
    design: DESIGN
      .replace("| git 分类差集 | reset --hard + 未跟踪差集删除 | index 与忽略规则（共享可变状态），实验命令 git add、改写忽略来源即可改写——可改写 | 弃：保护范围取自对手可写的分类 |", "| git 分类差集 | reset --hard + 未跟踪差集删除 | — | 弃：保护范围取自对手可写的分类 |")
      .replace("| 物理快照 | 运行前全量物理快照 + 恢复 | 工具自有快照副本，实验命令改写不到——不可改写 | 取：范围来源不受对手控制 |", "| 物理快照 | 运行前全量物理快照 + 恢复 | — | 取：范围来源不受对手控制 |"),
  });
  try {
    const r = runCli(blank, ["root"]);
    checkEq(r.status, 1, "保护范围来源占位应红");
    checkMatch(r.stdout + r.stderr, /方案对比表逐行回答保护范围来源（非占位）/, "红项点名占位行");
    checkMatch(r.stdout + r.stderr, /git 分类差集/, "点名空缺候选");
  } finally {
    rmFixture(blank);
  }

  // —— 保护范围来源检查保留：默认夹具（必答列齐全非占位）root 绿
  const good = makeFixture();
  try {
    checkEq(runCli(good, ["root"]).status, 0, "默认夹具（保护范围来源齐全）root 应绿");
  } finally {
    rmFixture(good);
  }
});
