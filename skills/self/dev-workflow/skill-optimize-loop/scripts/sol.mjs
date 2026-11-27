#!/usr/bin/env node
// 旧入口，已废弃。不转发、不执行任何命令，只告诉调用方新入口，并要求重新阅读技能。
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const skillDir = dirname(dirname(fileURLToPath(import.meta.url)));
console.log([
  "这个入口已经废弃，不再执行任何命令。",
  `新入口：${join(skillDir, "scripts", "skill-optimize.mjs")}（命令名 skill-optimize）。`,
  "环境变量改名为 EVAL_WORKSPACE（评测工作区根目录）和 EVAL_DB（会话数据库路径）。",
  "参数名也有变化，旧的参数不能用。",
  `先重新阅读技能，再按新的说明调用：${join(skillDir, "SKILL.md")}`,
].join("\n"));
process.exit(2);
