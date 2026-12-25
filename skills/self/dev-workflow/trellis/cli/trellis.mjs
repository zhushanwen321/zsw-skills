#!/usr/bin/env node
// trellis CLI（阶段 0 骨架）：命令解析、退出码契约与内部错误格式已定，各命令实现待后续阶段。
// 为什么只做接线不做判定：判定全在 lib/*（docs/3 §一「CLI 是唯一脚本，只做接线与落盘」）。
// 用法：node cli/trellis.mjs <命令> [...参数]；--help / -h 列命令。
// 退出码：0 通过；1 门禁红或表外转移；2 用法或设施错误（含「未实现」骨架阶段）。

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { notImplemented } from "../lib/not-implemented.mjs";

/**
 * 命令表：以 docs/3 §3.1 命令集为唯一源；stage = 落地它的实施阶段（docs/3 §七），
 * 骨架期 --help 据此告诉调用者这条命令什么时候可用。
 * @type {Array<{ name: string; usage: string; stage: number; purpose: string }>}
 */
export const COMMANDS = [
  { name: "init", usage: "init", stage: 2, purpose: "配置门禁：读技能配置与档位声明，落 config.json 与交付记录初态" },
  { name: "transition", usage: "transition <machine> <event> [--payload <json>]", stage: 1, purpose: "唯一转移入口：按转移表推进一台状态机" },
  { name: "gate", usage: "gate <stage>", stage: 2, purpose: "跑一道门禁并落门禁执行记录" },
  { name: "commit", usage: "commit <kind>", stage: 2, purpose: "唯一写 commit 的入口（候选 / 清理 / 集成 / 档案 / 用户保留 …）" },
  { name: "archive", usage: "archive <init|writeback>", stage: 2, purpose: "任务仓 .test/ 初始化与终态写回" },
  { name: "runCase", usage: "runCase <caseId>", stage: 2, purpose: "跑一个 case 并落一条 CaseAttempt" },
  { name: "snapshot", usage: "snapshot", stage: 3, purpose: "导出对话快照与重导出差分" },
  { name: "record", usage: "record <type> <json>", stage: 1, purpose: "登记一条追加式记录（schema 校验失败拒写）" },
  { name: "diagram", usage: "diagram <outline|design> <id>", stage: 3, purpose: "生成领域全景图 views/domain-panorama-<id>.html（只读视图）" },
  { name: "status", usage: "status [--render]", stage: 1, purpose: "七机当前态、下一步建议、一致性核对（只读）" },
  { name: "finish", usage: "finish", stage: 4, purpose: "生成完成证明并做已交付原子转移" },
  { name: "explain", usage: "explain <check>", stage: 1, purpose: "解释一条检查：输入 / 产物 / 常见失败 / 恢复动作（只读）" },
];

/** 用法文本（--help 与未知命令共用）。 @returns {string} */
export function usageText() {
  const lines = ["用法：node cli/trellis.mjs <命令> [...参数]", "", "命令（括号内为实现阶段）:"];
  for (const c of COMMANDS) lines.push("  " + c.usage.padEnd(44) + "（阶段 " + c.stage + "） " + c.purpose);
  lines.push("", "退出码：0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误");
  return lines.join("\n");
}

/**
 * 解析 argv（不含 node 与脚本路径）。
 * @param {string[]} argv
 * @returns {{ help: boolean; command: string | null; args: string[] }}
 */
export function parseArgv(argv) {
  const [first, ...rest] = argv;
  if (!first || first === "--help" || first === "-h") return { help: true, command: null, args: [] };
  return { help: false, command: first, args: rest };
}

/** @candidate trellis:A */
const LAYER_FILL_ORDER_O_A = Object.freeze({
  1: Object.freeze(["transition", "record", "status", "explain"]),
  2: Object.freeze(["init", "gate", "commit", "archive", "runCase"]),
  3: Object.freeze(["snapshot", "diagram"]),
  4: Object.freeze(["finish"]),
  5: Object.freeze([]),
});

/** @candidate trellis:B */
const KERNEL_FIRST_ORDER_O_B = Object.freeze({
  kernel: Object.freeze(["transition", "record", "status"]),
  dogfood: Object.freeze(["snapshot", "diagram", "commit", "gate", "explain"]),
  extend: Object.freeze(["init", "archive", "runCase"]),
  finish: Object.freeze(["finish"]),
});

/** @candidate trellis:A,B */
const COMMAND_DISPATCH_O_A = Object.freeze({
  defaultCandidateId: "A",
  A: LAYER_FILL_ORDER_O_A,
  B: KERNEL_FIRST_ORDER_O_B,
});

/**
 * 跑一条命令并返回退出码（测试直接调它，不 spawn）。
 * @param {string[]} argv
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
export async function runCli(argv, io) {
  const parsed = parseArgv(argv);
  if (parsed.help) {
    io.stdout(usageText());
    return 0;
  }
  const command = COMMANDS.find((c) => c.name === parsed.command);
  if (!command) {
    io.stderr("✗ 未知命令：" + String(parsed.command));
    io.stderr(usageText());
    return 2;
  }
  try {
    // 阶段 0 只做接线：真正的分发由后续阶段填（这里显式抛未实现，让调用方拿到阶段号）
    throw notImplemented("cli." + command.name + "（阶段 " + command.stage + "）");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith("notImplemented:")) {
      io.stderr("✗ 未实现：" + message.slice("notImplemented:".length).trim());
      io.stderr("  这条命令在 docs/3-实现设计 第七节「实施顺序」的对应阶段落地，当前是阶段 0 骨架。");
      return 2;
    }
    io.stderr("✗ 内部错误（CLI 自身缺陷，不是任务仓问题）：" + message);
    io.stderr(e instanceof Error && e.stack ? e.stack : message);
    return 2;
  }
}

const isMain = process.argv[1] && (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  process.on("unhandledRejection", (e) => {
    process.stderr.write("✗ 内部错误（CLI 自身缺陷，不是任务仓问题）：" + String(e instanceof Error ? e.message : e) + "\n");
    process.exit(2);
  });
  const code = await runCli(process.argv.slice(2), {
    stdout: (line) => process.stdout.write(line + "\n"),
    stderr: (line) => process.stderr.write(line + "\n"),
  });
  if (code !== 0) process.exitCode = code;
}
