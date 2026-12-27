import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { GATE_WALL_BUDGET_MS } from "./constants.mjs";

/** @typedef {import('./types.d.ts').SkillConfig} SkillConfig */
/** @typedef {import('./types.d.ts').GateRecord} GateRecord */
/** @typedef {import('./types.d.ts').GateStage} GateStage */
/** @typedef {import('./types.d.ts').RedItem} RedItem */

const TYPECHECK_COMMANDS = Object.freeze(/** @type {Record<string, string>} */ ({
  mjs: "tsc -p tsconfig.json --noEmit",
  ts: "tsc -p tsconfig.json --noEmit",
}));

/**
 * 解析类型检查命令（I3.15；命令由 languageType 推导）。
 * @param {SkillConfig} config
 * @returns {Promise<{ command: string; source: string }>}
 */
export async function resolveTypecheckCommand(config) {
  for (const language of config.languageType) {
    const command = TYPECHECK_COMMANDS[language];
    if (command) return { command, source: "TYPECHECK_COMMANDS:" + language };
  }
  throw new Error("设施错误（退出码 2）：类型检查命令解析不出（I3.15）：languageType=" + JSON.stringify(config.languageType) + " 在 TYPECHECK_COMMANDS（" + Object.keys(TYPECHECK_COMMANDS).join(" / ") + "）无映射；恢复动作：核对 SkillConfig.languageType，或经 RunCliOptions.typecheckCommand 注入命令");
}

/**
 * @param {string} command
 * @returns {string[]}
 */
function tokenizeCommand(command) {
  /** @type {string[]} */
  const argv = [];
  let current = "";
  let hasToken = false;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote !== "") {
      if (c === quote) quote = "";
      else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      hasToken = true;
    } else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (hasToken) {
        argv.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += c;
      hasToken = true;
    }
  }
  if (hasToken || current !== "") argv.push(current);
  return argv;
}

/**
 * 跑类型检查并落门禁记录（提交点调度）。
 * @param {{ command: string; cwd: string; stage?: GateStage }} args
 * @returns {Promise<Omit<GateRecord, "gateId">>} 不含主键 gateId：它在调用方 appendRecord 写盘时才定（给值则采用，未给时自动编号）
 */
export async function runTypecheck(args) {
  const argv = tokenizeCommand(args.command);
  if (argv.length === 0) {
    throw new Error("设施错误（退出码 2）：类型检查命令为空（command=" + JSON.stringify(args.command) + "）；恢复动作：提供非空命令或经 RunCliOptions.typecheckCommand 注入");
  }
  const startedAt = Date.now();
  const run = spawnSync(argv[0], argv.slice(1), { cwd: args.cwd, encoding: "utf8" });
  if (run.error) {
    throw new Error("设施错误（退出码 2）：类型检查命令起不来（command=" + JSON.stringify(args.command) + "）：" + run.error.message + "；恢复动作：核对该命令在本机可用，或经 RunCliOptions.typecheckCommand 注入可用命令");
  }
  const exitCode = run.status ?? -1;
  const wallMs = Date.now() - startedAt;
  const passed = exitCode === 0;
  /** @type {RedItem[]} */
  const redItems = passed ? [] : [{
    redItemId: "typecheck-" + crypto.createHash("sha256").update(args.command + String(startedAt) + Math.random().toString(36)).digest("hex").slice(0, 12),
    category: "设计类",
    recoveryAction: "恢复动作 = 修复类型错误后重新 commit 候选并重跑该提交点门禁（I3.15 判红 = 设计类，同缺口 2 轮上限见 I7.12 typecheck）",
    ref: { kind: "候选", id: args.command },
  }];
  return {
    stage: args.stage ?? "开发",
    result: passed ? "通过" : "判红",
    duration: { wallMs, budgetMs: GATE_WALL_BUDGET_MS.default },
    redItems,
    inputFingerprint: { head: "", changedFiles: [] },
  };
}
