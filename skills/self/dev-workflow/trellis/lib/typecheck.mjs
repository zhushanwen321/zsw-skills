// typecheck 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";

/** @typedef {import('./types.d.ts').SkillConfig} SkillConfig */
/** @typedef {import('./types.d.ts').GateRecord} GateRecord */

/** @candidate trellis:A */
const TYPECHECK_COMMANDS_O_A = Object.freeze(/** @type {Record<string, string>} */ ({
  mjs: "tsc -p tsconfig.json --noEmit",
  ts: "tsc -p tsconfig.json --noEmit",
  vue: "vue-tsc --noEmit",
}));

/**
 * 解析类型检查命令（I3.15；命令由 languageType 推导）。
 * @param {SkillConfig} config
 * @returns {Promise<{ command: string; source: string }>}
 */
export async function resolveTypecheckCommand(config) {
  throw notImplemented("typecheck.resolveTypecheckCommand（阶段 2）：" + config.languageType);
}

/**
 * 跑类型检查并落门禁记录（提交点调度）。
 * @param {{ command: string; cwd: string }} args
 * @returns {Promise<GateRecord>}
 */
export async function runTypecheck(args) {
  throw notImplemented("typecheck.runTypecheck（阶段 2）：" + args.command + " @ " + args.cwd);
}
