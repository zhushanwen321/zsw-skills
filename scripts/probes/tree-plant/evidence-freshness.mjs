// F4 证据新鲜度：文档变化只要求 root；交付文件/findings/coverage/清单变化要求 prune；
// 仅提交同内容不触发；首次 baseCommit 不被修订前移；删 root 不得降级 core。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkEq, checkMatch, makeFixture, rmFixture, runCli, runCliWith, runRecord, runRootAndPrune,
  commitAll, probeMain, writePruneInputs, writeRunFile, rec, coverageFor, FINDINGS, SKILL_ROOT, rehashRecord,
  runDirOf,
} from "./helpers.mjs";

probeMain("F4", async () => {
  // —— 文档变化只要求 root：finish 红并指向重跑 root（不是 prune）；重跑 root 即绿；prune 记录原样
  const docLeg = makeFixture();
  try {
    runRootAndPrune(docLeg);
    checkEq(runCli(docLeg, ["finish"]).status, 0, "基线 finish 应绿");
    const pruneBefore = fs.readFileSync(path.join(runDirOf(docLeg), "run", "prune.json"), "utf8");
    fs.appendFileSync(path.join(runDirOf(docLeg), "docs", "api.md"), "\n补充接口说明\n");
    const r = runCli(docLeg, ["finish"]);
    checkEq(r.status, 1, `文档变化后 finish 应红：${r.stdout}${r.stderr}`);
    const out = r.stdout + r.stderr;
    checkMatch(out, /四文档在 root 通过后被修改/, "点名文档基线失配");
    checkMatch(out, /重跑 tree-plant\.mjs root/, "恢复通道是重跑 root");
    checkMatch(out, /交付内容未变时无需重跑 prune/, "明说不必重跑 prune");
    checkEq(runCli(docLeg, ["root"]).status, 0, "重跑 root 应绿");
    checkEq(runCli(docLeg, ["finish"]).status, 0, "文档变化只要求 root，finish 恢复绿");
    checkEq(fs.readFileSync(path.join(runDirOf(docLeg), "run", "prune.json"), "utf8"), pruneBefore, "纯文档变化不触发 prune（记录逐字节未动）");
  } finally {
    rmFixture(docLeg);
  }

  // —— 交付文件变化要求 prune：pruneInputHash 不一致 → 红并提示先重跑 prune
  const fileLeg = makeFixture();
  try {
    runRootAndPrune(fileLeg);
    checkEq(runCli(fileLeg, ["finish"]).status, 0);
    fs.appendFileSync(path.join(fileLeg, "src", "guard.mjs"), "// 新增防护逻辑\n");
    commitAll(fileLeg, "deliverable change");
    const r = runCli(fileLeg, ["finish"]);
    checkEq(r.status, 1, `交付文件变化后 finish 应红：${r.stdout}${r.stderr}`);
    const out = r.stdout + r.stderr;
    checkMatch(out, /prune 输入新鲜（pruneInputHash）/, "点名 pruneInputHash 检查");
    checkMatch(out, /摘要不一致/, "摘要失配文案");
    checkMatch(out, /先重跑 tree-plant\.mjs prune 再 finish/, "恢复通道是重跑 prune");
    writePruneInputs(fileLeg);
    checkEq(runCli(fileLeg, ["prune"]).status, 0, "重跑 prune 应绿");
    checkEq(runCli(fileLeg, ["finish"]).status, 0, "重跑 prune 后 finish 恢复绿");
  } finally {
    rmFixture(fileLeg);
  }

  // —— findings/coverage 变化要求 prune：改 .run/prune-findings.json 内容即触发（运行输入也是 prune 输入）
  const findingsLeg = makeFixture();
  try {
    runRootAndPrune(findingsLeg);
    checkEq(runCli(findingsLeg, ["finish"]).status, 0);
    const findings = JSON.parse(fs.readFileSync(path.join(runDirOf(findingsLeg), "run", "prune-findings.json"), "utf8"));
    findings.find((f) => f.id === "P2").evidence = "复现命令输出：未复现（补充记录）";
    writeRunFile(findingsLeg, "prune-findings.json", findings);
    const r = runCli(findingsLeg, ["finish"]);
    checkEq(r.status, 1, `findings 变化后 finish 应红：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout + r.stderr, /prune 输入新鲜（pruneInputHash）/, "findings 变化经 pruneInputHash 拦下");
    writePruneInputs(findingsLeg, findings);
    checkEq(runCli(findingsLeg, ["prune"]).status, 0, "findings 改后重跑 prune 应绿");
    checkEq(runCli(findingsLeg, ["finish"]).status, 0, "重跑 prune 后 finish 恢复绿");
  } finally {
    rmFixture(findingsLeg);
  }

  // —— 清单（九份卡片）变化要求 prune：技能副本增一条探针，finish 用副本 CLI 判 pruneInputHash 失效；
  //    副本只落在系统临时目录，真实 dev 目录不改。
  const cardLeg = makeFixture();
  const tmpSkill = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-skill-copy-"));
  try {
    runRootAndPrune(cardLeg);
    checkEq(runCli(cardLeg, ["finish"]).status, 0, "清单未变时 finish 应绿");
    fs.cpSync(SKILL_ROOT, tmpSkill, { recursive: true });
    const copyCli = path.join(tmpSkill, "tree-plant.mjs");
    const cardPath = path.join(tmpSkill, "cards", "card-01-switch-inflight.md");
    const card = fs.readFileSync(cardPath, "utf8");
    fs.writeFileSync(cardPath, card.replace(
      /(^1\. .*$)/m,
      "$1\n   - 1a 清单变化演练子探针：核对写循环关闭后无迟到落盘（F4 探针注入）",
    ));
    checkEq(fs.readFileSync(cardPath, "utf8") !== card, true, "技能副本的清单应已增补子探针");
    const r = runCliWith(copyCli, cardLeg, ["finish"]);
    checkEq(r.status, 1, `清单变化后 finish 应红：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout + r.stderr, /prune 输入新鲜（pruneInputHash）/, "清单变化经 pruneInputHash 拦下");
    // 恢复：覆盖表补上新探针的回报，用副本 CLI 重跑 prune、finish
    writeRunFile(cardLeg, "prune-coverage.json", [...coverageFor(FINDINGS), rec("card-01/1a", { note: "清单变化演练：子探针已执行，未发现缺陷" })]);
    const p = runCliWith(copyCli, cardLeg, ["prune"]);
    checkEq(p.status, 0, `副本 CLI 重跑 prune 应绿：${p.stdout}${p.stderr}`);
    checkEq(runCliWith(copyCli, cardLeg, ["finish"]).status, 0, "清单变化走 prune 通道后 finish 恢复绿");
  } finally {
    rmFixture(cardLeg);
    fs.rmSync(tmpSkill, { recursive: true, force: true });
  }

  // —— 仅提交同内容不触发：git add -A + commit 后 finish 仍绿，prune 记录逐字节未动
  const noopLeg = makeFixture();
  try {
    runRootAndPrune(noopLeg);
    checkEq(runCli(noopLeg, ["finish"]).status, 0);
    const pruneMid = fs.readFileSync(path.join(runDirOf(noopLeg), "run", "prune.json"), "utf8");
    commitAll(noopLeg, "no-op commit");
    checkEq(runCli(noopLeg, ["finish"]).status, 0, "同内容提交不触发 prune 重跑");
    checkEq(fs.readFileSync(path.join(runDirOf(noopLeg), "run", "prune.json"), "utf8"), pruneMid, "prune 记录逐字节未动");
  } finally {
    rmFixture(noopLeg);
  }

  // —— 首次 baseCommit 不被修订前移：修订重跑 root 不动基线；早期越界改动不因基线前移被隐藏
  const baseLeg = makeFixture();
  try {
    checkEq(runCli(baseLeg, ["root"]).status, 0);
    const first = runRecord(baseLeg, "root");
    checkEq(first.baseCommit, first.commit, "首次 root：baseCommit = 当时 HEAD");
    fs.appendFileSync(path.join(baseLeg, "test", "all.test.mjs"), 'console.log("more");\n');
    commitAll(baseLeg, "in-root change");
    checkEq(runCli(baseLeg, ["root"]).status, 0);
    const second = runRecord(baseLeg, "root");
    checkEq(second.baseCommit, first.baseCommit, "修订重跑不前移 baseCommit");
    checkEq(second.commit !== first.commit, true, "commit 更新到当前 HEAD");
    fs.writeFileSync(path.join(baseLeg, "out-of-root.txt"), "x");
    commitAll(baseLeg, "out-of-root change");
    checkEq(runCli(baseLeg, ["root"]).status, 0, "root 是静态检查，不核范围");
    writePruneInputs(baseLeg);
    checkEq(runCli(baseLeg, ["prune"]).status, 0);
    const r = runCli(baseLeg, ["finish"]);
    checkEq(r.status, 1, `早期越界改动应被 baseCommit 拦下：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout + r.stderr, /改动 ⊆ 任务根/, "范围核对红项在场");
    checkMatch(r.stdout + r.stderr, /out-of-root\.txt/, "点名早期越界文件（基线未前移才看得到）");
  } finally {
    rmFixture(baseLeg);
  }

  // —— 删 root 不得降级 core：full 文档仍在时删 root 记录，finish 按 full 拒绝，不静默按 core 放行
  const noRootLeg = makeFixture();
  try {
    runRootAndPrune(noRootLeg);
    checkEq(runCli(noRootLeg, ["finish"]).status, 0, "删除前 finish 应绿");
    const finishBefore = fs.readFileSync(path.join(runDirOf(noRootLeg), "run", "finish.json"), "utf8");
    fs.rmSync(path.join(runDirOf(noRootLeg), "run", "root.json"));
    const r = runCli(noRootLeg, ["finish"]);
    checkEq(r.status, 1, `删 root 后 finish 应红：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout + r.stderr, /root\.json 不存在/, "按 full 处理并点名缺失记录（不是静默降级 core）");
    checkMatch(r.stdout + r.stderr, /先运行 tree-plant\.mjs root/, "恢复动作指向重跑 root");
    checkEq(fs.readFileSync(path.join(runDirOf(noRootLeg), "run", "finish.json"), "utf8"), finishBefore, "拒绝时不改写 finish 记录（没有按 core 写出新终态）");
    checkEq(runRecord(noRootLeg, "finish").terminal, "delivered", "拒绝发生在写记录之前：权威 finish.json 仍是上一通过轮的终态（记录新鲜度看 generatedAt，无 md 可陈旧）");
    checkEq(fs.existsSync(path.join(runDirOf(noRootLeg), "docs", "delivery.md")), false, "完成证明不落盘 md——无旧证明可陈旧，终态以权威记录为准");
    const rendered = runCli(noRootLeg, ["status", "--render"]);
    checkEq(rendered.status, 0, `status --render 应成功：${rendered.stdout}${rendered.stderr}`);
    checkMatch(rendered.stdout, /- 终态：delivered/, "视图忠实渲染权威记录（拒绝轮不产生新终态数据）");
  } finally {
    rmFixture(noRootLeg);
  }
});
