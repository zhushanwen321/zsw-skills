// C12 真机探针（直接执行，非测试 runner）：验证 D3 CPU 采集包装的三类行为——
// ① 直接子进程烧 CPU 计入；② 孙进程（子进程再起子进程）逐层累加计入；③ 后台孤儿残留记 unknown 且退出码透传。
// 为什么是这三类：上限判定的 CPU 分支只有在它们同时成立时才可信（impl-decisions §3.2/§3.3）。
// 全过 exit 0；任一失败打印期望与实测差异 exit 1。只用管道不落盘，无临时文件。

import { runWithTimes } from "../lib/executor.mjs";

const burnJs = (ms) => `const t=Date.now();while(Date.now()-t<${ms});`;

const checks = [];
const check = (label, ok, want, got) => checks.push({ label, ok, want, got });

// ① 直接子进程：包装 shell 的子 shell 被 exec 成 node，烧 150ms 墙钟（忙等 ≈ 同量 CPU）。
// 下限取 100：150ms 目标减去时钟节拍取整与调度抖动，仍留足判别力。
const r1 = await runWithTimes(`node -e '${burnJs(150)}'`, { timeoutMs: 10000 });
check("① cpuMs 计入直接子进程", typeof r1.cpuMs === "number" && r1.cpuMs >= 100, "number 且 ≥100", `cpuMs=${r1.cpuMs}`);
check("① 退出码透传", r1.status === 0, "0", String(r1.status));

// ② 孙进程：子 node 用 spawnSync 起孙 node 并等待——内核逐层汇总（wait 的 cutime/cstime 链），
// 孙进程的 150ms 必须出现在最外层 times 的第二行。
const r2 = await runWithTimes(
  `node -e 'require("node:child_process").spawnSync(process.execPath,["-e","${burnJs(150)}"]);'`,
  { timeoutMs: 10000 },
);
check("② 孙进程 CPU 累加计入", typeof r2.cpuMs === "number" && r2.cpuMs >= 150, "number 且 ≥150", `cpuMs=${r2.cpuMs}`);
check("② 退出码透传", r2.status === 0, "0", String(r2.status));

// ③ 后台孤儿：命令把烧 400ms 的 node 丢后台（输出全部改向）后立刻 exit 7——
// 包装 shell 等不到它，times 不含它；close 时进程组仍有活成员 → 复核后记 unknown；退出码 7 原样透传。
// 烧 400ms 是为了在 close + 100ms 复核窗口内孤儿必然还活着，消除竞态。
const r3 = await runWithTimes(`node -e '${burnJs(400)}' >/dev/null 2>&1 & exit 7`, { timeoutMs: 10000 });
check("③ 孤儿残留记 unknown", r3.cpuMs === "unknown", '"unknown"', `cpuMs=${r3.cpuMs}${r3.cpuNote ? `（${r3.cpuNote}）` : ""}`);
check("③ 退出码透传", r3.status === 7, "7", String(r3.status));
check("③ 未误判超时", r3.timedOut === false, "false", String(r3.timedOut));

for (const { label, ok, want, got } of checks) {
  console.log(`${ok ? "过" : "败"}  ${label}：期望 ${want}；实测 ${got}`);
  if (!ok) console.log(`    差异：${label} 不满足——期望 ${want}，实测 ${got}`);
}
const bad = checks.filter((c) => !c.ok);
if (bad.length > 0) {
  console.log(`times 探针：${bad.length}/${checks.length} 项断言失败`);
  process.exit(1);
}
console.log(
  `times 探针：3 场景 ${checks.length} 项断言全部通过（① cpuMs=${r1.cpuMs} ② cpuMs=${r2.cpuMs} ③ cpuMs=${r3.cpuMs} 退出码=${r3.status}）`,
);
