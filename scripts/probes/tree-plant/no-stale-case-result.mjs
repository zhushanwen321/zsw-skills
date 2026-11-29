// F3 删除旧结果沿用：full/core 的 case 曾通过后改命令、换提交或保留旧「副作用」列，
// finish 都执行当前命令并捕获失败，报告无沿用标注。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, checkNoMatch, makeFixture, rmFixture, runCli, runRecord, runRootAndPrune,
  commitAll, probeMain, acceptanceTable,
} from "./helpers.mjs";

const SIDE_EFFECT_TABLE = acceptanceTable([
  "| T1 | 装载并保存（会触发真实调度） | echo trunk-ok | exit:0;contains:trunk-ok | trunk | | | | 触发外部动作 |",
  "| B1 | 保存枝 | echo save-ok | exit:0;contains:save-ok | save | | | | |",
  "| B2 | 治理枝 | echo gov-ok | exit:0;contains:gov-ok | gov | | | | |",
], "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 副作用 |");

probeMain("F3", async () => {
  // —— full：case 曾通过（delivered 在盘）→ 带「副作用」列改表 + 弄红 T1 命令并各走一次提交，finish 执行当前命令并拦下
  const full = makeFixture();
  try {
    runRootAndPrune(full);
    checkEq(runCli(full, ["finish"]).status, 0, "首轮 finish 应全绿（旧通过记录落盘）");
    const delivered = fs.readFileSync(path.join(full, "docs", "delivery.md"), "utf8");
    const accPath = path.join(full, "docs", "acceptance.md");
    fs.writeFileSync(accPath, SIDE_EFFECT_TABLE);
    commitAll(full, "mark side effect column");
    checkEq(runCli(full, ["root"]).status, 0, "改表后重跑 root 更新基线");
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo trunk-ok", "echo must-not-run"));
    commitAll(full, "break T1 command");
    checkEq(runCli(full, ["root"]).status, 0, "再改表仍走 root 通道");
    const again = runCli(full, ["finish"]);
    checkEq(again.status, 1, `旧「副作用」标注不得免跑：${again.stdout}${again.stderr}`);
    const out = again.stdout + again.stderr;
    checkMatch(out, /case T1（trunk）终态重跑未通过/, "T1 按当前命令重跑后被拦");
    checkMatch(runRecord(full, "finish").results.find((r) => r.id === "T1").outputTail, /must-not-run/, "执行的是当前命令（输出尾部有 must-not-run），不是旧命令");
    checkNoMatch(out, /沿用/, "任何输出不得再出现「沿用旧通过记录」标注");
    const record = runRecord(full, "finish");
    checkEq(record.terminal, "blocked-needs-user", "终态 blocked-needs-user");
    checkEq("reusedSideEffects" in record, false, "记录不再有副作用沿用字段");
    checkEq(fs.readFileSync(path.join(full, "docs", "delivery.md"), "utf8"), delivered, "未通过的终裁不改写完成证明");
    // 换提交修好命令后：重跑 root、finish 恢复绿（全部 case 重跑）
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo must-not-run", "echo trunk-ok"));
    commitAll(full, "fix T1 command");
    checkEq(runCli(full, ["root"]).status, 0);
    checkEq(runCli(full, ["finish"]).status, 0, "修复命令并提交后 finish 恢复绿");
  } finally {
    rmFixture(full);
  }

  // —— core：带「副作用」列首裁绿，弄红命令并提交后 finish 真跑当前命令并拦下
  const core = makeFixture({ coreOnly: true, acceptance: SIDE_EFFECT_TABLE });
  try {
    checkEq(runCli(core, ["finish"]).status, 0, "core 首裁应绿（副作用列不豁免也不加分）");
    const accPath = path.join(core, "docs", "acceptance.md");
    fs.writeFileSync(accPath, fs.readFileSync(accPath, "utf8").replace("echo save-ok", "echo stale-b1; exit 7"));
    commitAll(core, "break B1 command");
    const fin = runCli(core, ["finish"]);
    checkEq(fin.status, 1, `core 改错命令后 finish 应非零：${fin.stdout}${fin.stderr}`);
    const record = runRecord(core, "finish");
    checkMatch(record.results.find((r) => r.id === "B1").outputTail, /stale-b1/, "core 同样执行当前命令（输出尾部有本次命令的标记）");
    checkNoMatch(fin.stdout + fin.stderr, /沿用/, "core 输出无沿用标注");
    checkEq(record.terminal, "blocked-needs-user", "core 终态 blocked-needs-user");
  } finally {
    rmFixture(core);
  }
});
