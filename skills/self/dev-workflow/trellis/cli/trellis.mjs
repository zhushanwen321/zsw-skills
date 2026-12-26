#!/usr/bin/env node
// trellis CLI（阶段 0 骨架）：命令解析、退出码契约与内部错误格式已定，各命令实现待后续阶段。
// 为什么只做接线不做判定：判定全在 lib/*（docs/3 §一「CLI 是唯一脚本，只做接线与落盘」）。
// 用法：node cli/trellis.mjs <命令> [...参数]；--help / -h 列命令。
// 退出码：0 通过；1 门禁红或表外转移；2 用法或设施错误（含「未实现」骨架阶段）。

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { notImplemented } from "../lib/not-implemented.mjs";
import { activeDeliveryPath, readJson } from "../lib/store.mjs";
import { applyTransition, transition } from "../lib/state-machine.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { currentHead } from "../lib/git.mjs";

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

const LAYER_FILL_ORDER = Object.freeze({
  1: Object.freeze(["transition", "record", "status", "explain"]),
  2: Object.freeze(["init", "gate", "commit", "archive", "runCase"]),
  3: Object.freeze(["snapshot", "diagram"]),
  4: Object.freeze(["finish"]),
  5: Object.freeze(["templates", "cards", "fixtures", "reference"]),
});

const COMMAND_DISPATCH = Object.freeze({
  defaultCandidateId: "A",
  A: LAYER_FILL_ORDER,
});

/**
 * @param {string[]} args
 * @param {number} index
 * @param {string} usage
 * @returns {string}
 */
function positional(args, index, usage) {
  const value = args[index];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("用法错误（退出码 2）：用法 node cli/trellis.mjs " + usage);
  }
  return value;
}

/**
 * @param {string[]} args
 * @param {string} flag
 * @returns {string | undefined}
 */
function flagValue(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("用法错误（退出码 2）：" + flag + " 需要一个值");
  }
  return value;
}

/**
 * @param {string[]} args
 * @returns {Record<string, unknown>}
 */
function payloadOf(args) {
  const raw = flagValue(args, "--payload");
  if (raw === undefined) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("用法错误（退出码 2）：--payload 不是合法 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("用法错误（退出码 2）：--payload 应为 JSON 对象");
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * 单活跃交付登记 → 执行目录（docs/3 §4.1）。
 * @returns {Promise<{ runDir: string } | null>}
 */
async function resolveRunContext() {
  const registered = await readJson(activeDeliveryPath(process.cwd()));
  if (registered === null || typeof registered !== "object" || Array.isArray(registered)) return null;
  const runDir = /** @type {{ runDir?: unknown }} */ (registered).runDir;
  return typeof runDir === "string" && runDir.length > 0 ? { runDir } : null;
}

/**
 * @param {string} usage
 * @returns {Promise<{ runDir: string }>}
 */
async function requireRunContext(usage) {
  const context = await resolveRunContext();
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）" + (usage ? "：" + usage : ""));
  }
  return context;
}

/**
 * transition 命令：唯一转移入口（docs/3 §3.2），落盘事务 = applyTransition（先日志后视图）；表外转移退出 1 且不落盘。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdTransition(command, args, io) {
  const machine = /** @type {import('../lib/types.d.ts').MachineName} */ (positional(args, 0, command.usage));
  const event = positional(args, 1, command.usage);
  const payload = payloadOf(args);
  const context = await resolveRunContext();
  if (context === null && typeof payload.gateRecordId !== "string") {
    await transition(machine, event, payload);
  }
  if (context === null) {
    throw new Error("用法错误（退出码 2）：无法定位执行目录（当前仓无单活跃交付登记，先 init；docs/3 §4.1）：" + command.usage);
  }
  const moved = await applyTransition(context.runDir, machine, event, { ...payload, runDir: context.runDir });
  io.stdout(JSON.stringify({ machine, from: moved.from, to: moved.to, logSeq: moved.logSeq }));
  return 0;
}

/**
 * record 命令：登记一条追加式记录（schema 校验失败拒写，退出 2）。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdRecord(command, args, io) {
  const kind = /** @type {import('../lib/types.d.ts').RecordKind} */ (positional(args, 0, command.usage));
  const json = positional(args, 1, command.usage);
  const { runDir } = await requireRunContext(command.usage);
  let body;
  try {
    body = JSON.parse(json);
  } catch {
    throw new Error("用法错误（退出码 2）：record 载荷不是合法 JSON：" + command.usage);
  }
  const id = await appendRecord(runDir, kind, body);
  io.stdout(String(id));
  return 0;
}

const COMMIT_KINDS = Object.freeze(["candidate", "cleanup", "annotate-cleanup", "integration", "archive", "restore", "user-keep"]);

/**
 * commit 命令：宿主结构化 commit 登记（HostCommitRecord，docs/3 §3.1 七种）——唯一写 Delivery.commits 的入口（I1.20），经 records.appendRecord 的 Delivery 整文件追加语义落盘。
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @returns {Promise<number>}
 */
async function cmdCommit(command, args, io) {
  const kind = positional(args, 0, command.usage);
  if (!COMMIT_KINDS.includes(kind)) {
    throw new Error("用法错误（退出码 2）：commit 种类须为 " + COMMIT_KINDS.join(" / ") + " 之一，实际：" + kind);
  }
  const step = flagValue(args, "--step");
  if (step === undefined) {
    throw new Error("用法错误（退出码 2）：commit 登记必带 --step（docs/4 §9.1 步骤号，如 4b / 13 / 18 / 停等）：" + command.usage);
  }
  const { runDir } = await requireRunContext(command.usage);
  const flaggedHash = flagValue(args, "--hash");
  const hash = flaggedHash !== undefined ? flaggedHash : await currentHead();
  if (typeof hash !== "string" || hash.length === 0) {
    throw new Error("设施错误（退出码 2）：commit 登记取不到 commit hash（--hash 未给且当前 HEAD 为空）");
  }
  const deliveries = await readRecords(runDir, "Delivery");
  const delivery = deliveries[0];
  if (delivery === null || delivery === undefined || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new Error("设施错误（退出码 2）：commit 登记需要交付记录在场（先 init 配置交付）");
  }
  const body = /** @type {Record<string, unknown>} */ (delivery);
  const commits = Array.isArray(body.commits) ? /** @type {unknown[]} */ (body.commits) : [];
  commits.push({ commitKind: kind, hash, step, at: new Date().toISOString() });
  await appendRecord(runDir, "Delivery", { ...body, commits });
  io.stdout(hash);
  return 0;
}

/**
 * @param {{ name: string; usage: string; stage: number; purpose: string }} command
 * @param {string[]} args
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options] 注入位：typecheckCommand 覆盖 gate 阶段类型检查命令（缺省 = languageType 映射，I3.15）；gate 接线（阶段 2）后经 validate 消费
 * @returns {Promise<number>}
 */
async function dispatchCommand(command, args, io, options) {
  if (command.name === "transition") return cmdTransition(command, args, io);
  if (command.name === "record") return cmdRecord(command, args, io);
  if (command.name === "commit") return cmdCommit(command, args, io);
  throw notImplemented("cli." + command.name + "（阶段 " + command.stage + "）");
}

/**
 * 跑一条命令并返回退出码（测试直接调它，不 spawn）。
 * @param {string[]} argv
 * @param {{ stdout: (line: string) => void; stderr: (line: string) => void }} io
 * @param {{ typecheckCommand?: string }} [options] 注入位：typecheckCommand 覆盖 gate 阶段类型检查命令（缺省 = languageType 映射，I3.15）；轻量路径供单测用，真实 tsc 只在 UC2 端到端跑一次（I8.8）
 * @returns {Promise<number>}
 */
export async function runCli(argv, io, options) {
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
    return await dispatchCommand(command, parsed.args, io, options);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith("notImplemented:")) {
      io.stderr("✗ 未实现：" + message.slice("notImplemented:".length).trim());
      io.stderr("  这条命令在 docs/3-实现设计 第七节「实施顺序」的对应阶段落地，当前是阶段 0 骨架。");
      return 2;
    }
    if (message.startsWith("表外转移")) {
      io.stderr("✗ " + message);
      return 1;
    }
    io.stderr("✗ " + message);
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
