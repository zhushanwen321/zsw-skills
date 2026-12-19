// T1 core 主路径：finish 运行测试套件、类型检查和全部 case；全绿 delivered，
// 任一 case 改错则 blocked 且不写证明；零 trunk case 同样红。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, makeFixture, rmFixture, runCli, runRecord,
  probeMain, acceptanceTable,
  runDirOf,
} from "./helpers.mjs";

probeMain("T1", async () => {
  // —— 全绿：core finish 重跑测试套件、类型检查（配置了命令才跑）与全部 case，delivered 并写完成证明
  const green = makeFixture({
    coreOnly: true,
    typecheckCmd: 'node -e "process.exit(0)"',
  });
  try {
    const fin = runCli(green, ["finish"]);
    checkEq(fin.status, 0, `全绿 finish 应退出 0：${fin.stdout}${fin.stderr}`);
    checkMatch(fin.stdout, /— 测试套件：npm test（exit 0）/, "finish 重新执行测试套件");
    checkMatch(fin.stdout, /— 类型检查：node -e "process\.exit\(0\)"（exit 0）/, "finish 重新执行类型检查");
    checkMatch(fin.stdout, /— 执行 3 条实机 case…/, "finish 重跑全部 case");
    checkMatch(fin.stdout, /终态 delivered/, "全绿终态 delivered");
    const record = runRecord(green, "finish");
    checkEq(record.terminal, "delivered", "finish.json terminal delivered");
    checkEq(record.flow, "core", "core 流程判定");
    checkEq(record.suite.pass, true, "记录带本次测试套件结果");
    checkEq(record.types.pass, true, "记录带本次类型检查结果");
    checkEq(record.results.length, 3, "全部 case 都有本次重跑记录");
    checkEq(Array.isArray(record.inputs), true, "记录带完成证明输入联接摘要 inputs[]");
    // 完成证明不落盘 md（权威 = finish.json）：人读视图走 status --render，内容与旧 writeDeliveryDoc 同构
    checkEq(fs.existsSync(path.join(runDirOf(green), "docs", "delivery.md")), false, "门禁不落盘完成证明 md（finish.json 是唯一权威）");
    const rendered = runCli(green, ["status", "--render"]);
    checkEq(rendered.status, 0, `status --render 应成功：${rendered.stdout}${rendered.stderr}`);
    checkMatch(rendered.stdout, /^# 交付完成证明/, "--render 渲染完成证明视图");
    checkMatch(rendered.stdout, /- 终态：delivered/, "视图带 delivered 终态");
    checkMatch(rendered.stdout, /core 流程无枝记录/, "core 视图不带枝记录节");
  } finally {
    rmFixture(green);
  }

  // —— 任一 case 改错：即使其余全绿，finish blocked 且不产出 delivered 证明（无 md，权威记录 terminal 为准）
  const broken = makeFixture({ coreOnly: true, typecheckCmd: 'node -e "process.exit(0)"' });
  try {
    checkEq(runCli(broken, ["finish"]).status, 0, "改错前 finish 应先全绿");
    const accPath = path.join(runDirOf(broken), "docs", "acceptance.md");
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo save-ok", "echo broken-case"));
    const fin = runCli(broken, ["finish"]);
    checkEq(fin.status, 1, `case 改错后 finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /case B1（save）终态重跑未通过/, "点名改错的 case");
    const record = runRecord(broken, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user（权威记录不产 delivered 证明）");
    checkEq(fs.existsSync(path.join(runDirOf(broken), "docs", "delivery.md")), false, "blocked 不落盘完成证明 md");
  } finally {
    rmFixture(broken);
  }

  // —— 首轮就红同样不创建证明
  const firstRed = makeFixture({
    coreOnly: true,
    acceptance: acceptanceTable([
      "| T1 | 装载并保存 | echo trunk-ok | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | exit 1 | exit:0 | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
    ]),
  });
  try {
    const fin = runCli(firstRed, ["finish"]);
    checkEq(fin.status, 1, "case 红时 finish 应非零");
    checkEq(fs.existsSync(path.join(runDirOf(firstRed), "docs", "delivery.md")), false, "未通过不落盘完成证明 md");
    checkMatch(fin.stderr, /终态只落 .*finish\.json（权威完成记录/, "失败轮点名权威完成记录 run/finish.json");
  } finally {
    rmFixture(firstRed);
  }

  // —— 零 trunk case：finish 同样红（主干不可缺位）
  const noTrunk = makeFixture({
    coreOnly: true,
    acceptance: acceptanceTable([
      "| C1 | 非主干一 | echo ok | exit:0 | leaf |",
      "| C2 | 非主干二 | echo ok | exit:0 | leaf |",
    ]),
  });
  try {
    const fin = runCli(noTrunk, ["finish"]);
    checkEq(fin.status, 1, "零 trunk case 的 finish 应非零");
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /没有标记 trunk 的 case/, "点名缺 trunk case");
    checkMatch(out, /至少要一条 trunk case/, "给修复提示");
    checkEq(fs.existsSync(path.join(runDirOf(noTrunk), "run", "finish.json")), false, "拒绝时不写 finish 记录");
  } finally {
    rmFixture(noTrunk);
  }
});
