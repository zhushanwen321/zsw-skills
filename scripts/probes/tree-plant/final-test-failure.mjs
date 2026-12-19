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
    fs.writeFileSync(path.join(core, "test", "suite.mjs"), suiteBody(3));
    commitAll(core, "break test suite");
    const fin = runCli(core, ["finish"]);
    checkEq(fin.status, 1, `测试套件红时 core finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /— 测试套件：node test\/suite\.mjs（exit 3）/, "finish 重新执行的是当前测试命令");
    checkMatch(out, /✗ 测试套件绿 — node test\/suite\.mjs（exit 3）/, "结论点名测试套件");
    checkMatch(out, /L3-test-suite 层红，已短路/, "套件红短路于 L3，不跑实机 case（Cheap-First）");
    const record = runRecord(core, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user（权威记录不产 delivered 证明）");
    checkEq(record.results.every((r) => r.notRun === true && r.pass === false), true, "case 全部标记未执行（L3 短路）——拦截只来自测试套件");
    checkEq(fs.existsSync(path.join(runDirOf(core), "docs", "delivery.md")), false, "blocked 不落盘完成证明 md（无旧证明可改写，权威记录 terminal 为准）");
    checkMatch(out, /finish\.json（权威完成记录/, "失败输出点名权威完成记录 run/finish.json");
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
    // test/ 在任务根内：改坏套件 = 交付内容变化，按证据新鲜度规则重跑 prune 后才进 finish（6.1.0 起 pruneInputHash 把这步变成硬前置）
    checkEq(runCli(full, ["prune"]).status, 0, "改坏套件后重跑 prune 刷新输入摘要");
    const fin = runCli(full, ["finish"]);
    checkEq(fin.status, 1, `测试套件红时 full finish 应非零：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /✗ 测试套件绿 — node test\/suite\.mjs（exit 1）/, "full finish 点名测试套件");
    checkEq(runRecord(full, "finish").terminal, "blocked-needs-user", "full 终态 blocked-needs-user");
    checkEq(fs.existsSync(path.join(runDirOf(full), "docs", "delivery.md")), false, "full 测试红不落盘完成证明 md（本轮没有通过历史，终态只在 finish.json）");
  } finally {
    rmFixture(full);
  }
});
