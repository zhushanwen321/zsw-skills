// F1 最后改动后 testCommand 失败：即使全部 acceptance case 绿，core/full finish 都红并点名测试套件。
// 中间阶段（root/prune）不跑测试套件，红只能在 finish 被 finally 拦下——最终检查不可绕过。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, makeFixture, rmFixture, runCli, runRecord, runRootAndPrune, commitAll, probeMain,
  runDirOf,
} from "./helpers.mjs";

probeMain("F1", async () => {
  const suiteBody = (exitCode) => `process.exit(${exitCode});\n`;

  // —— core：先全绿，随后改坏测试套件并提交（最后改动），finish 红并点名测试套件
  const core = makeFixture({ coreOnly: true, config: { testCommand: "node test/suite.mjs" } });
  fs.writeFileSync(path.join(core, "test", "suite.mjs"), suiteBody(0));
  commitAll(core, "green suite");
  try {
    checkEq(runCli(core, ["finish"]).status, 0, "改坏前 core finish 应全绿");
    const deliveredProof = fs.readFileSync(path.join(runDirOf(core), "docs", "delivery.md"), "utf8");
    fs.writeFileSync(path.join(core, "test", "suite.mjs"), suiteBody(3));
    commitAll(core, "break test suite");
    const fin = runCli(core, ["finish"]);
    checkEq(fin.status, 1, `测试套件红时 core finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /— 测试套件：node test\/suite\.mjs（exit 3）/, "finish 重新执行的是当前测试命令");
    checkMatch(out, /测试套件未通过（exit 3）/, "结论点名测试套件");
    const record = runRecord(core, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user");
    checkEq(record.results.every((r) => r.pass), true, "全部 acceptance case 本次重跑为绿——拦截只来自测试套件");
    checkEq(fs.readFileSync(path.join(runDirOf(core), "docs", "delivery.md"), "utf8"), deliveredProof, "blocked 不得改写完成证明（盘上证明是此前通过时写入的）");
    checkMatch(out, /盘上的完成证明是此前通过时写入的，本次未改动/, "点明盘上证明的来历，本次终态以 finish.json 为准");
    checkMatch(JSON.stringify(runRecord(core, "finish").suite), /"pass":false/, "finish.json 记录测试套件本次失败");
  } finally {
    rmFixture(core);
  }

  // —— full：root/prune 先过（中间阶段不跑测试），最后改动弄红测试套件，finish 红并点名
  const full = makeFixture({ config: { testCommand: "node test/suite.mjs" } });
  fs.writeFileSync(path.join(full, "test", "suite.mjs"), suiteBody(0));
  commitAll(full, "green suite");
  try {
    runRootAndPrune(full);
    fs.writeFileSync(path.join(full, "test", "suite.mjs"), suiteBody(1));
    commitAll(full, "break test suite");
    const fin = runCli(full, ["finish"]);
    checkEq(fin.status, 1, `测试套件红时 full finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /测试套件未通过（exit 1）/, "full finish 点名测试套件");
    checkEq(runRecord(full, "finish").terminal, "blocked-needs-user", "full 终态 blocked-needs-user");
    checkEq(fs.existsSync(path.join(runDirOf(full), "docs", "delivery.md")), false, "full 测试红不得创建完成证明（本轮没有通过历史）");
  } finally {
    rmFixture(full);
  }
});
