// T2 full 主路径：root→trunk→branch→prune→finish；finish 自己重跑真机 trunk、全部 case、
// 测试、类型、范围、prune 与文档检查，不要求旧 trunk/branch pass 记录。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, checkNoMatch, makeFixture, rmFixture, runCli, runRecord, commitAll,
  probeMain, writePruneInputs, readText,
  runDirOf,
} from "./helpers.mjs";

probeMain("T2", async () => {
  const dir = makeFixture({
    // trunk case 用真机探针脚本并留下「已运行」标记；测试套件命令写「已运行」标记——finish 重跑与否可核；
    // 夹具无相关单测机制，relatedTestCommand 按 6.1.0 E 义务的豁免形态显式配 "none"
    config: { testCommand: "mkdir -p .run && node test/all.test.mjs && node -e \"require('node:fs').writeFileSync('.run/suite-ran','')\"", relatedTestCommand: "none" },
    acceptance: [
      "# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      "| T1 | 装载并保存 | node probe/trunk.e2e.mjs | exit:0;contains:trunk-ok | trunk |",
      "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save |",
      "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov |",
      "",
    ].join("\n"),
  });
  fs.writeFileSync(
    path.join(dir, "probe", "trunk.e2e.mjs"),
    'import fs from "node:fs";\n'
    + 'fs.mkdirSync(".run", { recursive: true });\n'
    + 'fs.writeFileSync(".run/trunk-case-ran", "");\n'
    + 'console.log("trunk-ok");\n',
  );
  commitAll(dir, "trunk probe");
  try {
    for (const args of [["root"], ["trunk"], ["branch", "--name", "save"], ["branch", "--name", "gov"]]) {
      const r = runCli(dir, args);
      checkEq(r.status, 0, `${args.join(" ")} 应通过：${r.stdout}${r.stderr}`);
    }
    writePruneInputs(dir);
    const prune = runCli(dir, ["prune"]);
    checkEq(prune.status, 0, `prune 应通过：${prune.stdout}${prune.stderr}`);

    // 清掉 trunk/branch 的旧 pass 记录与重跑标记：finish 不读旧记录，自己重算一切
    fs.rmSync(path.join(runDirOf(dir), "run", "trunk.json"), { force: true });
    fs.rmSync(path.join(runDirOf(dir), "run", "branch-save.json"), { force: true });
    fs.rmSync(path.join(runDirOf(dir), "run", "branch-gov.json"), { force: true });
    fs.rmSync(path.join(dir, ".run", "trunk-case-ran"), { force: true });
    fs.rmSync(path.join(dir, ".run", "suite-ran"), { force: true });
    // 旧记录换成一团坏 JSON（比删除更强：finish 对 trunk/branch 记录连宽容读都不需要）
    fs.writeFileSync(path.join(runDirOf(dir), "run", "trunk.json"), "{not json");
    fs.writeFileSync(path.join(runDirOf(dir), "run", "branch-save.json"), "{not json");

    const fin = runCli(dir, ["finish"]);
    checkEq(fin.status, 0, `finish 应通过：${fin.stdout}${fin.stderr}`);
    const out = fin.stdout + fin.stderr;
    checkMatch(out, /— 测试套件：mkdir -p \.run && node test\/all\.test\.mjs && node -e "require\('node:fs'\)\.writeFileSync\('\.run\/suite-ran',''\)"（exit 0）/, "finish 自己重跑测试套件");
    checkMatch(out, /— 执行 3 条实机 case…/, "finish 自己重跑全部 case");
    checkEq(fs.existsSync(path.join(dir, ".run", "trunk-case-ran")), true, "trunk case 由 finish 真机重跑（标记重建）");
    checkEq(fs.existsSync(path.join(dir, ".run", "suite-ran")), true, "测试套件由 finish 真机重跑（标记重建）");
    const record = runRecord(dir, "finish");
    checkEq(record.terminal, "delivered", "终态 delivered");
    checkEq(record.flow, "full", "full 流程判定");
    checkEq(record.types, null, "纯 JS 交付面类型检查按现行规则跳过");
    checkMatch(String(record.rootBaseCommit ?? ""), /^[0-9a-f]{40}$/, "full 记录带首次 root 的 baseCommit");
    checkMatch(String(record.pruneInputHash ?? ""), /^[0-9a-f]{64}$/, "full 记录带 prune 输入摘要");
    checkEq(record.results.length, 3, "全部 case 记录在 finish.json");
    const rendered = runCli(dir, ["status", "--render"]);
    checkEq(rendered.status, 0, `status --render 应成功：${rendered.stdout}${rendered.stderr}`);
    checkMatch(rendered.stdout, /- 终态：delivered/, "完成证明视图带终态（权威 = run/finish.json，不落盘 md）");
    checkMatch(rendered.stdout, /✓ T1（trunk）exit=0/, "视图列本次 case 重跑结果");
    checkMatch(rendered.stdout, /## 修剪发现摘要/, "full 视图带修剪发现摘要");
    checkEq(fs.existsSync(path.join(runDirOf(dir), "docs", "delivery.md")), false, "完成证明不落盘 md");
    // finish 的文档与范围检查在位：篡改 docs 哈希或越界文件都会红（另案覆盖），这里核记录字段
    checkEq(record.clean, true, "清洁度按任务根核对");
    checkNoMatch(out, /leaf|harvest/, "full 流程全程不再出现已删除命令");
  } finally {
    rmFixture(dir);
  }
});
