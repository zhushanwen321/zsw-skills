// P2 并发契约：缺省固定 1 且时间不重叠；固定 2 可重叠；显式 auto 保留调整记录与降档；
// 前置、独占、同名资源和超时不复验按现行规则。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, makeFixture, rmFixture, runCli, runRecord, probeMain, seqCmd, seqLines,
  acceptanceTable,
  runDirOf,
} from "./helpers.mjs";

const ccTable = (...rows) => acceptanceTable(rows, "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 |");
const ccRow = (id, cmd, expect = "exit:0", tag = "leaf", cc = "") =>
  `| ${id} | ${id} 场景 | ${cmd} | ${expect} | ${tag} | ${cc} |`;
const timingOf = (dir) => JSON.parse(fs.readFileSync(path.join(runDirOf(dir), "run", "timing-finish.json"), "utf8"));
const at = (lines, mark) => lines.indexOf(mark);

probeMain("P2", async () => {
  // —— 缺省（不配 caseConcurrency）= 固定 1 串行：时间不重叠，记录无 concurrency 键
  const serial = makeFixture({
    coreOnly: true,
    acceptance: ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", seqCmd("C1", "sleep 0.4")), ccRow("C2", seqCmd("C2", "sleep 0.4"))),
  });
  try {
    const r = runCli(serial, ["finish"]);
    checkEq(r.status, 0, `缺省串行 finish 应绿：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout, /— 执行 3 条实机 case…/, "串行抬头无并发标注");
    checkEq(/并发度自适应|并发度固定/.test(r.stdout), false, "缺省不宣传并发模式");
    const lines = seqLines(serial);
    checkEq(at(lines, "end-C1") < at(lines, "start-C2"), true, `时间不重叠（end-C1 早于 start-C2）：${lines.join(" ")}`);
    checkEq(runRecord(serial, "finish").concurrency, undefined, "缺省固定 1 不加 concurrency 键");
    const timing = timingOf(serial);
    checkEq([timing.mode, timing.cap], ["fixed", 1], "耗时文件记固定 1");
    checkEq(Array.isArray(timing.caseMs) && timing.caseMs.length === 3, true, `逐条耗时在案（含主干共 3 条）：${JSON.stringify(timing.caseMs)}`);
  } finally {
    rmFixture(serial);
  }

  // —— 固定 2 可重叠：两条 sleep 0.4 的 case 并行跑
  const fixed2 = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 2 },
    acceptance: ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", seqCmd("C1", "sleep 0.4")), ccRow("C2", seqCmd("C2", "sleep 0.4"))),
  });
  try {
    const r = runCli(fixed2, ["finish"]);
    checkEq(r.status, 0, `固定 2 finish 应绿：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout, /— 执行 3 条实机 case（并发度固定 2）…/, "并发抬头报固定 2");
    const lines = seqLines(fixed2);
    checkEq(at(lines, "start-C2") < at(lines, "end-C1"), true, `C2 在 C1 结束前启动（可重叠）：${lines.join(" ")}`);
    const record = runRecord(fixed2, "finish");
    checkEq([record.concurrency.mode, record.concurrency.cap], ["fixed", 2], "记录并发度固定 2");
    const rendered = runCli(fixed2, ["status", "--render"]);
    checkEq(rendered.status, 0, `status --render 应成功：${rendered.stdout}${rendered.stderr}`);
    checkEq(rendered.stdout.includes("- case 并发度：固定 2"), true, "视图带并发度摘要（权威 = finish.json 的 concurrency）");
  } finally {
    rmFixture(fixed2);
  }

  // —— 显式 auto：自适应抬头、记录与证明带 mode/cap/降档字段，耗时文件保留调整记录
  const auto = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: "auto" },
    acceptance: ccTable(ccRow("T0", "true", "exit:0", "trunk"), ccRow("C1", seqCmd("C1", "sleep 0.2")), ccRow("C2", seqCmd("C2", "sleep 0.2"))),
  });
  try {
    const r = runCli(auto, ["finish"]);
    checkEq(r.status, 0, `显式 auto finish 应绿：${r.stdout}${r.stderr}`);
    checkMatch(r.stdout, /— 执行 3 条实机 case（并发度自适应：上限 3，起步 1）…/, "自适应抬头带上限与起步");
    const record = runRecord(auto, "finish");
    checkEq(record.concurrency.mode, "auto", "记录 mode auto");
    checkEq(record.concurrency.cap, 3, "记录上限 3");
    checkEq("downshifts" in record.concurrency, true, "记录保留降档计数字段");
    checkEq("fallback" in record.concurrency, true, "记录保留采样失效降档字段");
    const timing = timingOf(auto);
    checkEq(Array.isArray(timing.adjustments), true, "耗时文件保留逐次调整记录（adjustments 数组）");
    const renderedAuto = runCli(auto, ["status", "--render"]);
    checkEq(renderedAuto.status, 0, `status --render 应成功：${renderedAuto.stdout}${renderedAuto.stderr}`);
    checkEq(renderedAuto.stdout.includes("- case 并发度：自适应，上限 3"), true, "视图带自适应并发度摘要");
  } finally {
    rmFixture(auto);
  }

  // —— 前置：后继等前置通过后才启动（固定 2 下若无视前置会读到空状态）；前置失败后继记「未执行」
  const prereq = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 2 },
    acceptance: ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("P1", "sleep 0.5 && mkdir -p .run && echo ready > .run/state"),
      ccRow("S1", "cat .run/state", "contains:ready", "leaf", "P1"),
    ),
  });
  try {
    const r = runCli(prereq, ["finish"]);
    checkEq(r.status, 0, `前置链 finish 应绿：${r.stdout}${r.stderr}`);
    checkEq(runRecord(prereq, "finish").results.find((x) => x.id === "S1").pass, true, "后继在前置通过后才启动，读到状态");
  } finally {
    rmFixture(prereq);
  }
  const prereqFail = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 2 },
    acceptance: ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("F1", "exit 1"),
      ccRow("S1", "echo dep", "exit:0", "leaf", "F1"),
    ),
  });
  try {
    const r = runCli(prereqFail, ["finish"]);
    checkEq(r.status, 1, "前置失败 finish 应红");
    const s1 = runRecord(prereqFail, "finish").results.find((x) => x.id === "S1");
    checkEq(s1.pass, false, "后继未通过");
    checkEq(s1.exit, null, "后继未执行（退出码 null）");
    checkMatch(s1.verdicts[0].note, /前置 F1 未通过，本条未执行/, "后继点名前置");
  } finally {
    rmFixture(prereqFail);
  }

  // —— 独占：独占 case 运行期间没有其他 case（固定 2 下验证区间不交叠）
  const exclusive = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 2 },
    acceptance: ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("C1", seqCmd("C1", "sleep 0.4")),
      ccRow("C2", seqCmd("C2", "sleep 0.4")),
      ccRow("X1", seqCmd("X1", "sleep 0.4"), "exit:0", "leaf", "独占"),
    ),
  });
  try {
    const r = runCli(exclusive, ["finish"]);
    checkEq(r.status, 0, `独占链 finish 应绿：${r.stdout}${r.stderr}`);
    const lines = seqLines(exclusive);
    const inside = lines.slice(at(lines, "start-X1") + 1, at(lines, "end-X1")).filter((l) => l.startsWith("start-"));
    checkEq(inside.length, 0, `独占区间内没有其他 case 启动：${lines.join(" ")}`);
  } finally {
    rmFixture(exclusive);
  }

  // —— 同名资源：共享 db 键的两条串行，不同键的照常并行
  const resource = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 3 },
    acceptance: acceptanceTable([
      "| T0 | 主干 | true | exit:0 | trunk | | |",
      "| D1 | 占数据库 | " + seqCmd("D1", "sleep 0.4") + " | exit:0 | leaf | | db |",
      "| D2 | 也占数据库 | " + seqCmd("D2", "sleep 0.4") + " | exit:0 | leaf | | db |",
      "| P3 | 占端口 | " + seqCmd("P3", "sleep 0.4") + " | exit:0 | leaf | | port |",
    ], "| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 资源 |"),
  });
  try {
    const r = runCli(resource, ["finish"]);
    checkEq(r.status, 0, `资源键 finish 应绿：${r.stdout}${r.stderr}`);
    const lines = seqLines(resource);
    const serialized = at(lines, "end-D1") < at(lines, "start-D2") || at(lines, "end-D2") < at(lines, "start-D1");
    checkEq(serialized, true, `同名资源串行（D1/D2 区间不交叠）：${lines.join(" ")}`);
    const parallel = (at(lines, "start-P3") > at(lines, "start-D1") && at(lines, "start-P3") < at(lines, "end-D1")) || at(lines, "start-P3") < at(lines, "end-D2");
    checkEq(parallel, true, `不同资源键并行（P3 与 D1/D2 至少一方重叠）：${lines.join(" ")}`);
  } finally {
    rmFixture(resource);
  }

  // —— 超时不复验：超时终止（exit null）的 case 不进独占复验，只跑一次
  const timeout = makeFixture({
    coreOnly: true,
    config: { caseConcurrency: 2, caseTimeoutMs: 300 },
    acceptance: ccTable(
      ccRow("T0", "true", "exit:0", "trunk"),
      ccRow("S1", "sleep 2"),
      ccRow("S2", "echo ok"),
    ),
  });
  try {
    const r = runCli(timeout, ["finish"]);
    checkEq(r.status, 1, "超时 case 应红");
    const record = runRecord(timeout, "finish");
    const s1 = record.results.find((x) => x.id === "S1");
    checkEq(s1.exit, null, "超时终止退出码 null");
    checkEq(s1.pass, false, "超时 case 判红");
    const runs = timingOf(timeout).caseMs.filter((c) => c.id === "S1").map((c) => c.run);
    checkEq(runs, ["main"], "超时 case 只跑一次（不进独占复验轮）");
    checkEq(record.concurrency.rechecks, [], "复验清单为空——超时终止不复验");
  } finally {
    rmFixture(timeout);
  }
});
