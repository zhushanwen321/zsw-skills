// P5 保留有效质量机制：九份清单解析仍为 51 个检查项；共同格式单源；缺覆盖记录红；
// 存活变异红；超时子孙进程清理；mock 来源委托有实际检查项。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  checkEq, checkMatch, SKILL_ROOT, makeFixture, rmFixture, runCli, runRecord, probeMain,
  writeRunFile, coverageFor, fullCoverage, rec, FINDINGS,
  runDirOf,
} from "./helpers.mjs";

/** 独立解析九份清单「探针形态」小节的探针全集（与门禁 cardProbes 同口径、独立实现） */
function parseCardProbes() {
  const cardsDir = path.join(SKILL_ROOT, "cards");
  const probes = [];
  for (const f of fs.readdirSync(cardsDir).filter((x) => /^card-\d+-.*\.md$/.test(x)).sort()) {
    const card = f.split("-").slice(0, 2).join("-");
    const md = fs.readFileSync(path.join(cardsDir, f), "utf8");
    const lines = md.split(/\r?\n/);
    const start = lines.findIndex((l) => /^ ?#{1,4}\s*探针形态/.test(l));
    if (start < 0) continue;
    const depth = (lines[start].match(/^ ?(#{1,4})\s/))[1].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      const m = lines[i].match(/^ ?(#{1,6})\s/);
      if (m && m[1].length <= depth) { end = i; break; }
    }
    for (const line of lines.slice(start + 1, end)) {
      const top = line.match(/^(\d+)\.\s/);
      if (top) probes.push(`${card}/${top[1]}`);
      const sub = line.match(/^\s+-\s(\d+[a-z])\s/);
      if (sub) probes.push(`${card}/${sub[1]}`);
    }
  }
  return probes;
}

probeMain("P5", async () => {
  // —— 九份清单解析仍为 51 个检查项：独立解析 = 51；门禁缺覆盖时报的清单与之逐项一致
  const parsed = parseCardProbes();
  checkEq(parsed.length, 51, `九份清单独立解析应为 51 个检查项（实际 ${parsed.length}：${parsed.join("、")}）`);
  checkEq(new Set(parsed).size, 51, "同一探针只应出现一次");
  const dir = makeFixture();
  try {
    writeRunFile(dir, "prune-findings.json", [FINDINGS[2]]);
    writeRunFile(dir, "prune-coverage.json", []);
    const r = runCli(dir, ["prune"]);
    checkEq(r.status, 1, "覆盖文件为空时 prune 应红");
    const listed = (r.stdout + r.stderr).match(/修剪覆盖缺失 (\d+) 条（清单里的检查项没有回报记录）：([^—\n]+)——/);
    checkEq(listed !== null, true, "prune 报出缺失探针清单");
    checkEq(listed[1], "51", "门禁要求的探针条数 = 51");
    const gateSet = listed[2].trim().split("、");
    checkEq([...gateSet].sort().join(","), [...parsed].sort().join(","), "门禁要求的探针集合与独立解析一致");
  } finally {
    rmFixture(dir);
  }

  // —— 共同格式单源：九份卡片共用同一小节骨架；发现回报格式只在 reference/prune.md 单源定义
  const cardsDir = path.join(SKILL_ROOT, "cards");
  const cards = fs.readdirSync(cardsDir).filter((f) => /^card-\d+-.*\.md$/.test(f)).sort();
  checkEq(cards.length, 9, "九份缺陷清单在场");
  for (const f of cards) {
    const md = fs.readFileSync(path.join(cardsDir, f), "utf8");
    for (const sec of ["## 攻击目标", "## 历史实证", "## 探针形态", "## 判别判据", "## 修复模式与回归"]) {
      checkEq(md.includes(sec), true, `${f} 共用小节骨架缺「${sec}」`);
    }
    // 发现格式字段（severity/reproCost）不再逐份卡片重复定义——单源在 reference/prune.md
    checkEq(/severity|reproCost/.test(md), false, `${f} 不重复定义回报格式（单源在 reference/prune.md）`);
  }
  const pruneRef = fs.readFileSync(path.join(SKILL_ROOT, "reference", "prune.md"), "utf8");
  checkEq(pruneRef.includes("## 回报格式（九份清单共用，单源）"), true, "回报格式单源小节在 reference/prune.md");

  // —— 缺覆盖记录红：全集抽掉一条，prune 点名缺失
  const gap = makeFixture();
  try {
    writeRunFile(gap, "prune-findings.json", []);
    const coverage = fullCoverage().filter((r2) => !(r2.card === "card-03" && r2.probe === "1"));
    writeRunFile(gap, "prune-coverage.json", coverage);
    const r = runCli(gap, ["prune"]);
    checkEq(r.status, 1, "缺覆盖记录应红");
    const out = r.stdout + r.stderr;
    checkMatch(out, /修剪覆盖缺失 1 条/, "点名缺失条数");
    checkMatch(out, /card-03\/1/, "点名缺失的探针");
  } finally {
    rmFixture(gap);
  }

  // —— 存活变异红：删命中行后 repro 仍绿 = 修复造假/保护无效，prune 判红
  const survive = makeFixture();
  try {
    // 变异目标改为非本质行：删掉 GUARD_ON 行不影响探针断言（探针只认 GUARD-CHECK 注释标记）→ 存活
    const finding = { ...FINDINGS[0], mutation: { file: "src/guard.mjs", pattern: "GUARD_ON" } };
    writeRunFile(survive, "prune-findings.json", [finding]);
    writeRunFile(survive, "prune-coverage.json", coverageFor([finding]));
    const r = runCli(survive, ["prune"]);
    checkEq(r.status, 1, `变异体存活应红：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout + r.stderr, /变异体存活/, "红项点名存活");
    checkMatch(r.stdout + r.stderr, /reproCmd 抓不到该修复的回归/, "说明存活含义");
    checkEq(runRecord(survive, "prune").mutations[0].verdict, "survived", "记录 verdict survived");
    checkEq(fs.readFileSync(path.join(survive, "src", "guard.mjs"), "utf8").includes("GUARD-CHECK"), true, "复跑后源文件逐字节还原");
  } finally {
    rmFixture(survive);
  }

  // —— 超时子孙进程清理：超时 case 的后台残留被进程组清掉（探针只按自记 PID 兜底）
  const hang = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 1, caseTimeoutMs: 1500 },
    acceptance: ["# 实机验收 case", "",
      "| 编号 | 场景 | 命令 | 预期 | 关联 |",
      "|---|---|---|---|---|",
      '| C1 | 挂起 case | mkdir -p .run && { sleep 43.931 & echo $! > .run/bg.pid; }; echo started; sleep 43.932 | exit:0 | trunk |',
      ""].join("\n"),
  });
  try {
    const startedAt = Date.now();
    const r = runCli(hang, ["finish"]);
    const elapsed = Date.now() - startedAt;
    checkEq(r.status, 1, "挂起 case 超时后 finish 应红");
    checkEq(elapsed < 20_000, true, `finish 应快速结束（耗时 ${elapsed}ms，不能等满 case 命令时长）`);
    const alive = (marker) => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === marker);
    for (const deadline = Date.now() + 8000; (alive("sleep 43.931") || alive("sleep 43.932")) && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    checkEq(alive("sleep 43.931"), false, "超时 case 的后台残留（孙进程）应被清掉");
    checkEq(alive("sleep 43.932"), false, "超时 case 的前台命令应被清掉");
  } finally {
    // 兜底只杀本探针自己记录的精确 PID
    try {
      const pidFile = path.join(runDirOf(hang), "run", "bg.pid");
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
        }
      }
    } catch { /* 目录已清理 */ }
    rmFixture(hang);
  }

  // —— mock 来源委托有实际检查项：card-07 九个探针在场、被门禁要求，探针 0 即 mock 来源核对
  checkEq(parseCardProbes().filter((k) => k.startsWith("card-07/")).length, 9, "card-07 有 9 个实际检查项");
  const card07 = fs.readFileSync(path.join(cardsDir, "card-07-contract-drift.md"), "utf8");
  const probe0 = card07.split("## 探针形态")[1].split("## 判别判据")[0];
  checkEq(/同一方向核对 mock \/ 测试夹具 \/ 录制样本的来源/.test(probe0), true, "探针 0 委托 mock 来源核对（逐个核对生成来源，手写顶替真实源 = 发现）");
  checkEq(/手写顶替真实源、或从 mock 再生成 mock = 发现/.test(probe0), true, "探针 0 写明判负形态");
  // 门禁要求的 51 项含 card-07 全部 9 项（与上面空覆盖运行同一口径）
  const dir2 = makeFixture();
  try {
    writeRunFile(dir2, "prune-findings.json", []);
    writeRunFile(dir2, "prune-coverage.json", []);
    const r = runCli(dir2, ["prune"]);
    const listed2 = (r.stdout + r.stderr).match(/修剪覆盖缺失 (\d+) 条（清单里的检查项没有回报记录）：([^—\n]+)——/);
    checkEq(listed2 !== null, true, "空覆盖运行应报缺失清单");
    const gateSet = listed2[2].trim().split("、");
    for (const p of ["0", "1", "2", "3", "4", "5", "6", "7", "8"]) {
      checkEq(gateSet.includes(`card-07/${p}`), true, `门禁要求 card-07/${p}（mock 对账检查项不可删）`);
    }
  } finally {
    rmFixture(dir2);
  }
});
