// F2 最后改动后 typecheckCommand 失败：即使测试与 case 绿，core/full finish 都红并点名类型检查；
// 无类型交付面仍按现行规则跳过。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, checkNoMatch, makeFixture, rmFixture, runCli, runRecord, runRootAndPrune, commitAll, probeMain,
  runDirOf,
} from "./helpers.mjs";

probeMain("F2", async () => {
  const tcBody = (exitCode) => `process.exit(${exitCode});\n`;

  // —— core：先全绿（类型检查命令退出 0），随后改坏类型检查并提交，finish 红并点名类型检查
  const core = makeFixture({ coreOnly: true, config: { typecheckCommand: "node test/typecheck.mjs" } });
  fs.writeFileSync(path.join(core, "test", "typecheck.mjs"), tcBody(0));
  commitAll(core, "green typecheck");
  try {
    checkEq(runCli(core, ["finish"]).status, 0, "改坏前 core finish 应全绿");
    fs.writeFileSync(path.join(core, "test", "typecheck.mjs"), tcBody(1));
    commitAll(core, "break typecheck");
    const fin = runCli(core, ["finish"]);
    checkEq(fin.status, 1, `类型检查红时 core finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /— 类型检查：node test\/typecheck\.mjs（exit 1）/, "finish 重新执行的是当前类型检查命令");
    checkMatch(out, /✗ 类型检查绿 — node test\/typecheck\.mjs（exit 1）/, "结论点名类型检查");
    checkMatch(out, /L2-typecheck 层红，已短路/, "类型红短路于 L2，不跑测试套件与实机 case（Cheap-First）");
    const record = runRecord(core, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user（权威记录不产 delivered 证明）");
    checkEq(record.results.every((r) => r.notRun === true && r.pass === false), true, "case 全部标记未执行（L2 短路）——拦截只来自类型检查");
    checkEq(record.suite, null, "类型先于套件（L2 短路，套件未执行）");
    checkEq(fs.existsSync(path.join(runDirOf(core), "docs", "delivery.md")), false, "blocked 不落盘完成证明 md（无旧证明可改写，权威记录 terminal 为准）");
  } finally {
    rmFixture(core);
  }

  // —— full：root/prune 先过，最后改动弄红类型检查，finish 红并点名
  // 类型检查脚本放 test/（任务根内）：full 的范围核对与 pruneInputHash 都按任务根口径，根外脚本会先撞上范围红
  const full = makeFixture({ config: { typecheckCommand: "node test/typecheck.mjs" } });
  fs.writeFileSync(path.join(full, "test", "typecheck.mjs"), tcBody(0));
  commitAll(full, "green typecheck");
  try {
    runRootAndPrune(full);
    fs.writeFileSync(path.join(full, "test", "typecheck.mjs"), tcBody(2));
    commitAll(full, "break typecheck");
    // test/ 在任务根内：改坏类型脚本 = 交付内容变化，先重跑 prune 刷新输入摘要
    checkEq(runCli(full, ["prune"]).status, 0, "改坏类型脚本后重跑 prune 刷新输入摘要");
    const fin = runCli(full, ["finish"]);
    checkEq(fin.status, 1, `类型检查红时 full finish 应非零：${fin.stdout}${fin.stderr}`);
    checkMatch(fin.stdout + fin.stderr, /✗ 类型检查绿 — node test\/typecheck\.mjs（exit 2）/, "full finish 点名类型检查");
    checkEq(runRecord(full, "finish").terminal, "blocked-needs-user", "full 终态 blocked-needs-user");
    checkEq(fs.existsSync(path.join(runDirOf(full), "docs", "delivery.md")), false, "full 类型红不落盘完成证明 md");
  } finally {
    rmFixture(full);
  }

  // —— 无类型交付面（无 .ts、未配 typecheckCommand）：按现行规则跳过，不拦
  const noTs = makeFixture({ coreOnly: true });
  try {
    const fin = runCli(noTs, ["finish"]);
    checkEq(fin.status, 0, `无类型交付面 finish 应通过：${fin.stdout}${fin.stderr}`);
    checkEq(runRecord(noTs, "finish").types, null, "types 跳过记 null");
    checkNoMatch(fin.stdout + fin.stderr, /类型检查未通过/, "跳过不产生类型红项");
  } finally {
    rmFixture(noTs);
  }
});
