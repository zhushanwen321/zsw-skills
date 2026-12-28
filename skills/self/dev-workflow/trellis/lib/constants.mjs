// 技能常量（docs/3 第八节「需要实现期定的参数」，取值登记见 D125）。
// 为什么都在这里：I1.24 要求门禁预算可查、I7.12 要求收敛上限是常量，散在各模块就查不到。
// 配置（SkillConfig）不放这些：耗时与上限是技能自身属性，不由任务声明。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 技能版本：取 SKILL.md frontmatter，唯一权威源不复制 */
export const SKILL_VERSION = (() => {
  const skillMd = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md");
  const text = fs.readFileSync(skillMd, "utf8");
  const matched = text.match(/^version:\s*(\S+)\s*$/m);
  return matched ? matched[1] : "unknown";
})();

/** I5.6 层内并发上限（按本机核数定一次；10 核机器取 4） */
export const CONCURRENCY = 4;

/** D49 断言硬拦截阈值（毫秒）：单条断言 CPU 超过它 = 拦截，不可配置 */
export const HARD_BLOCK_MS = 500;

/** 15a 缺陷攻击的攻击者分组阈值（清单数大于它才分组派发，docs/4 步骤表常量 3） */
export const ATTACKER_GROUP_THRESHOLD = 3;

/** I7.12 各类收敛上限（键 = 收敛点，值 = 允许的轮次上限） */
export const CONVERGENCE_LIMITS = Object.freeze({
  designCheck: 2,
  planCheck: 2,
  typecheck: 2,
  implCheck: 3,
  designConformance: 2,
  negotiation: 3,
  sameAssertion: 3,
  sameChangeId: 2,
});

/** I1.18 规模判定的六阈值内置默认值（tierThresholds；用户可覆盖，配置阶段锁定） */
export const TIER_THRESHOLDS_DEFAULT = Object.freeze({
  nodeCount: 12,
  layerCount: 3,
  newModuleCount: 30,
  requiredTouchFileCount: 8,
  caseCount: 10,
  e2eCaseCount: 1,
});

/** I1.24 每道门禁的墙钟预算（毫秒）；键 = 步骤号，default 兜底；17 / 17b 独立预算 */
export const GATE_WALL_BUDGET_MS = Object.freeze({
  default: 10_000,
  "17": 60_000,
  "17b": 60_000,
});

/** case 实测默认超时（毫秒，复用 tree-plant 既有取值） */
export const DEFAULT_CASE_TIMEOUT_MS = 300_000;

/** runner 空启动基线命令（I8.11 runner-baseline 伪 suite；executor 首测一次，其后全部 cpuMs 扣它）。
 * 为什么不是 true：true 是 shell 内建不 fork，times 的子进程 CPU 恒 0，扣基线口径
 * （cpuMs = 实测 − 空启动基线，docs/1 §K5 I8.11）永远扣不到东西，node 启动成本全被算进 case 的
 * cpuMs（ATB-4）；node -e "" 真实 fork 出进程，空启动成本可计量、可扣除。 */
export const RUNNER_BASELINE_COMMAND = 'node -e ""';

/** 执行目录存储根缺省值（L3） */
export const STORAGE_ROOT_DEFAULT = path.join(os.homedir(), ".trellis");

/** 单测与门禁自检预算（与 test/budget.json 同一组数，防止两边漂移；测试核二者相等） */
export const TEST_BUDGET = Object.freeze({
  unitTestTotalMs: 10_000,
  maxConcurrency: 3,
});
