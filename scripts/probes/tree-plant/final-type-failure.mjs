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
  const core = makeFixture({ coreOnly: true, config: { typecheckCommand: "node typecheck.mjs" } });
  fs.writeFileSync(path.join(core, "typecheck.mjs"), tcBody(0));
  commitAll(core, "green typecheck");
  try {
    checkEq(runCli(core, ["finish"]).status, 0, "改坏前 core finish 应全绿");
    const deliveredProof = fs.readFileSync(path.join(runDirOf(core), "docs", "delivery.md"), "utf8");
    fs.writeFileSync(path.join(core, "typecheck.mjs"), tcBody(1));
    commitAll(core, "break typecheck");
    const fin = runCli(core, ["finish"]);
    checkEq(fin.status, 1, `类型检查红时 core finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /— 类型检查：node typecheck\.mjs（exit 1）/, "finish 重新执行的是当前类型检查命令");
    checkMatch(out, /类型检查未通过（exit 1）/, "结论点名类型检查");
    const record = runRecord(core, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user");
    checkEq(record.results.every((r) => r.pass), true, "全部 case 本次重跑为绿");
    checkEq(record.suite.pass, true, "测试套件本次为绿——拦截只来自类型检查");
    checkEq(fs.readFileSync(path.join(runDirOf(core), "docs", "delivery.md"), "utf8"), deliveredProof, "blocked 不得改写完成证明（盘上证明是此前通过时写入的）");
  } finally {
    rmFixture(core);
  }

  // —— full：root/prune 先过，最后改动弄红类型检查，finish 红并点名
  const full = makeFixture({ config: { typecheckCommand: "node typecheck.mjs" } });
  fs.writeFileSync(path.join(full, "typecheck.mjs"), tcBody(0));
  commitAll(full, "green typecheck");
  try {
    runRootAndPrune(full);
    fs.writeFileSync(path.join(full, "typecheck.mjs"), tcBody(2));
    commitAll(full, "break typecheck");
    const fin = runCli(full, ["finish"]);
    checkEq(fin.status, 1, `类型检查红时 full finish 应非零：${fin.stdout}${fin.stderr}`);
    checkMatch(fin.stdout + fin.stderr, /类型检查未通过（exit 2）/, "full finish 点名类型检查");
    checkEq(runRecord(full, "finish").terminal, "blocked-needs-user", "full 终态 blocked-needs-user");
    checkEq(fs.existsSync(path.join(runDirOf(full), "docs", "delivery.md")), false, "full 类型红不得写完成证明");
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
