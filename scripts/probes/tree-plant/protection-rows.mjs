// P1 保护列：缺列或非法值红；保护=是写登记红、引用真实 case 绿；保护=否可登记；
// 不适用行豁免；拆分多张表仍逐行检查。
import {
  checkEq, checkMatch, makeFixture, rmFixture, runCli, probeMain,
  DESIGN, switchSection,
} from "./helpers.mjs";

/** 换掉默认夹具的开关小节后跑 root，返回 { status, out } */
function rootWithSwitch(...rows) {
  const design = DESIGN.replace(
    switchSection(
      "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
      "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
      "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
    ),
    switchSection(...rows),
  );
  const dir = makeFixture({ design });
  try {
    const r = runCli(dir, ["root"]);
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmFixture(dir);
  }
}

probeMain("P1", async () => {
  // —— 缺列：保护列空单元格按「七列非空」红并点名保护列
  const blank = rootWithSwitch("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 |  | T1 |");
  checkEq(blank.status, 1, "保护列空（缺列）应红");
  checkMatch(blank.out, /开关与状态转移表行七列非空（第 1 行「enabled 开关」）/, "缺列红项点名行");
  checkMatch(blank.out, /空列：保护/, "点名缺的是保护列");

  // —— 非法值：占位与其他词都按「保护列取值合法」红
  for (const [name, protection] of [["占位", "—"], ["其他词", "maybe"], ["疑似值", "TRUE"]]) {
    const bad = rootWithSwitch(`| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | ${protection} | T1 |`);
    checkEq(bad.status, 1, `保护列非法值（${name} ${protection}）应红`);
    checkMatch(bad.out, /开关与状态转移表行保护列取值合法（第 1 行「enabled 开关」）/, `非法值红项（${name}）`);
    checkMatch(bad.out, /只认 是 或 否/, `非法值提示（${name}）`);
  }

  // —— 保护=是写登记：立即红（保护规则与程序行为不一致的口子关死）
  const registered = rootWithSwitch("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 是 | 登记：关闭窗口极短，登记取舍 |");
  checkEq(registered.status, 1, "保护=是写登记应红");
  checkMatch(registered.out, /开关与状态转移表行保护行须引用 case（第 1 行「enabled 开关」）/, "保护行登记红项点名行");
  checkMatch(registered.out, /登记出口只开放给保护=否的行/, "提示登记出口的边界");

  // —— 保护=是引用真实 case：绿（整份 root 通过）
  const cited = rootWithSwitch("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 是 | T1 |");
  checkEq(cited.status, 0, `保护=是引用真实 case 应绿：${cited.out}`);

  // —— 保护=否可登记：绿
  const regNo = rootWithSwitch("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |");
  checkEq(regNo.status, 0, `保护=否登记应绿：${regNo.out}`);

  // —— 不适用行豁免：对象列「不适用」+ 保护 否 + 处置登记理由，中间四列占位（仅此行可用）
  const na = rootWithSwitch("| 不适用（本任务没有开关类对象） | — | — | — | — | 否 | 登记：任务不涉及开关，理由见显式不做表 |");
  checkEq(na.status, 0, `不适用行应豁免（保护列仍须填 否）：${na.out}`);

  // —— 拆分多张表仍逐行检查：同一小节下两张七列表，违规行在第 2 张表，红项点名「表 2」
  const bareTable = (row) => ["| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |", "|---|---|---|---|---|---|---|", row].join("\n");
  const design = DESIGN.replace(
    switchSection(
      "| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话（配置落盘） | 是 | 由 T1 覆盖：关闭后零写入 |",
      "| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话（内存） | 否 | 登记：关态不做自动捕获，取舍见显式不做表 |",
      "| 运行前记忆文件 | 被并发进程或人工操作改写 | 保存流程清理 | 自动路径 | 同会话 | 是 | 由 B1 覆盖：改写后保护仍成立 |",
    ),
    [
      "### 开关与状态转移", "",
      "按对象通道拆表，逐表核对：", "",
      bareTable("| enabled 开关 | 开 | 关闭后保存 | 工具 | 跨会话 | 是 | T1 |"),
      "",
      bareTable("| enabled 开关 | 关 | 自动捕获 | 自动路径 | 同会话 | 是 | 登记：自动路径登记取舍 |"),
    ].join("\n"),
  );
  const dir = makeFixture({ design });
  try {
    const r = runCli(dir, ["root"]);
    checkEq(r.status, 1, "第 2 张表的违规行应红");
    checkMatch(r.stdout + r.stderr, /开关与状态转移表行保护行须引用 case（表 2 第 1 行「enabled 开关」）/, "拆表时红项点名表号与行号");
  } finally {
    rmFixture(dir);
  }
});
