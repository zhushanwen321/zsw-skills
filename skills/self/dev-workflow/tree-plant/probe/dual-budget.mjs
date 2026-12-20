// C5 双口径上限探针（轻量，真实子进程取数）：睡眠类长等待 CPU 极低的 case 靠 G7 的 OR 规则
// 永远过上限关（CPU 分支常绿），只有两道绝对上限拦得住——
// ① 样本 A：sleep 的墙钟超单条硬超时 → 硬超时关红（上限关因 OR 规则放行，故意两分支都配宽，
//   证明只靠上限关拦不住这类 case）；
// ② 样本 B：三条 sleep 单条全绿，但墙钟合计超 suiteWallLimitMs → 整套墙钟关红（第二道绝对上限）；
// ③ 样本 C：CPU 密集命令，墙钟超上限wall 但 CPU 合格且墙钟在硬超时内 → OR 规则放行（上限关经
//   CPU 分支绿），且整套关未配置时报告注明不启用。
// 真实取数：runWithTimes 造真子进程，墙钟按「spawn 到 close」现场计量后拼成 timing 行——判定的
// 输入与执行器 caseMs 同构。退出协议：先算完、再打印退出（process.exit 不在 try 块内）；无临时文件落盘。
// 用法：node probe/dual-budget.mjs --fixture fixtures/sleep-case（--fixture 值按验收表原样传入）

import { judgeSingle, judgeSuite } from "../lib/time-limit.mjs";
import { runWithTimes } from "../lib/executor.mjs";

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "sleep-case") {
  die("用法：node probe/dual-budget.mjs --fixture fixtures/sleep-case", "样本由探针自建，--fixture 只认验收表登记的 fixtures/sleep-case");
}

// 计一条真实执行的墙钟并拼成 caseMs 形态的 timing 行（ms=墙钟、cpuMs 透传 runWithTimes 产出）
const timedRun = async (cmd) => {
  const startedAt = Date.now();
  const r = await runWithTimes(cmd, { timeoutMs: 30000 });
  return { cmd, ms: Date.now() - startedAt, cpuMs: r.cpuMs, cpuNote: r.cpuNote, status: r.status };
};

const main = async () => {
  // 样本 A：sleep 90ms（最小可行值——超时只须 50ms 就能稳定低于睡眠时长）
  const rowA = await timedRun("sleep 0.09");
  const verdictA = judgeSingle({ id: "A", 上限wall: 60000, 上限cpu: 5000, 超时: 50 }, rowA, true);
  // 样本 B：3 × sleep 60ms，合计约 200ms > 整套上限 150ms
  const rowsB = [];
  for (let i = 0; i < 3; i++) rowsB.push(await timedRun("sleep 0.06"));
  const rowsBtagged = rowsB.map((r, i) => ({ ...r, id: `B${i + 1}` }));
  const verdictsB = rowsBtagged.map((row, i) => judgeSingle({ id: `B${i + 1}`, 上限wall: 60000, 上限cpu: 5000, 超时: 60000 }, row, true));
  const suiteB = judgeSuite(rowsBtagged, 150);
  // 样本 C：纯 shell 算术循环 = CPU 密集、几乎无等待；墙钟必超 上限wall=1，CPU 远低于 上限cpu=2000
  const rowC = await timedRun("i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done");
  const verdictC = judgeSingle({ id: "C", 上限wall: 1, 上限cpu: 2000, 超时: 5000 }, rowC, true);
  const suiteC = judgeSuite([rowC], undefined);

  // ① 样本 A：上限关必须绿（OR 放行——正是这类 case 漏过的口子），硬超时关必须红
  const gateA = Object.fromEntries(verdictA.gates.map((g) => [g.gate, g]));
  if (!gateA["上限关"].ok) {
    die(`双口径上限探针自检失败：样本 A（sleep，CPU 极低）上限关未放行——OR 规则的墙钟分支（墙钟 ${rowA.ms}ms ≤ 上限wall 60000ms）应放行\n${verdictA.reasons.join("\n")}`, "上限关 OR 语义实现有缺口");
  }
  if (gateA["硬超时关"].ok) {
    die(`双口径上限探针自检失败：样本 A 墙钟 ${rowA.ms}ms 未被硬超时 50ms 拦下——绝对上限失效`, "硬超时关实现有缺口");
  }
  console.log(`样本 A（sleep ${rowA.ms}ms，cpuMs=${rowA.cpuMs}）：上限关绿（OR 规则放行：${gateA["上限关"].detail}）——单靠上限关拦不住睡眠类 case`);
  console.log(`样本 A 被单条硬超时关拦下：${gateA["硬超时关"].detail}`);

  // ② 样本 B：三条单关全绿，整套墙钟关必须红
  if (!verdictsB.every((v) => v.ok)) {
    die(`双口径上限探针自检失败：样本 B 三条 sleep 单条三关未全绿（单条判定先于整套关成立才构成第四关的独立证据）\n${verdictsB.flatMap((v) => v.reasons).join("\n")}`, "单条三关判定实现有缺口");
  }
  if (!suiteB.enabled || suiteB.ok || !(suiteB.overByMs > 0)) {
    die(`双口径上限探针自检失败：样本 B 合计 ${suiteB.totalWallMs}ms 未被整套上限 150ms 拦下\n${JSON.stringify(suiteB)}`, "整套墙钟关实现有缺口");
  }
  console.log(`样本 B：三条 sleep 单条全绿，墙钟合计 ${suiteB.totalWallMs}ms 超整套上限 ${suiteB.limitMs}ms——${suiteB.problems[0]}`);

  // ③ 样本 C：OR 放行必须走 CPU 分支（墙钟分支红），三关全绿；整套关未配置必须注明
  const gateC = Object.fromEntries(verdictC.gates.map((g) => [g.gate, g]));
  if (gateC["上限关"].ok) {
    if (!gateC["上限关"].detail.includes("CPU")) {
      die(`双口径上限探针自检失败：样本 C 上限关放行但明细未指明 CPU 分支（墙钟 ${rowC.ms}ms 应超 上限wall 1ms）\n${gateC["上限关"].detail}`, "OR 放行分支的归因实现有缺口");
    }
  } else {
    die(`双口径上限探针自检失败：样本 C 未放行——CPU ${JSON.stringify(rowC.cpuMs)}ms 应 ≤ 上限cpu 2000ms 且墙钟在硬超时内\n${verdictC.reasons.join("\n")}`, "上限关 CPU 分支实现有缺口");
  }
  if (!verdictC.ok) {
    die(`双口径上限探针自检失败：样本 C 三关未全绿\n${verdictC.reasons.join("\n")}`, "CPU 合格且墙钟在硬超时内的样本应放行");
  }
  if (suiteC.enabled || !suiteC.note || !suiteC.note.includes("未配置")) {
    die(`双口径上限探针自检失败：未配置 suiteWallLimitMs 时整套关未按「不启用 + 注明」处理\n${JSON.stringify(suiteC)}`, "整套关未配置口径实现有缺口");
  }
  console.log(`样本 C（cpuMs=${rowC.cpuMs}ms）三关全绿：${gateC["上限关"].detail}——OR 规则放行（CPU 合格且墙钟在硬超时内）`);
  console.log(`样本 C 整套关口径：${suiteC.note}`);

  console.log("双口径上限探针：睡眠类长等待被两道绝对上限（单条硬超时 + 整套墙钟上限）拦下，OR 规则放行样本合规通过——C5 判据成立，exit 1 为预期红");
  process.exit(1);
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
