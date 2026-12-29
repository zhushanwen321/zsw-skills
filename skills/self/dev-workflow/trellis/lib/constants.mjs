// why(ADR-013): 门禁预算与收敛上限集中一处，散在各模块就查不到

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_VERSION = (() => {
  const skillMd = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "SKILL.md");
  const text = fs.readFileSync(skillMd, "utf8");
  const matched = text.match(/^version:\s*(\S+)\s*$/m);
  return matched ? matched[1] : "unknown";
})();

export const CONCURRENCY = 4;

export const HARD_BLOCK_MS = 500;

export const ATTACKER_GROUP_THRESHOLD = 3;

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

export const TIER_THRESHOLDS_DEFAULT = Object.freeze({
  nodeCount: 12,
  layerCount: 3,
  newModuleCount: 30,
  requiredTouchFileCount: 8,
  caseCount: 10,
  e2eCaseCount: 1,
});

// why(ADR-013): 门禁墙钟预算按步骤号集中登记，default 兜底
export const GATE_WALL_BUDGET_MS = Object.freeze({
  default: 10_000,
  "17": 60_000,
  "17b": 60_000,
});

export const DEFAULT_CASE_TIMEOUT_MS = 300_000;

// why(ADR-013): 空启动基线必须真实空跑：true 是内建不 fork，子进程 CPU 恒 0
export const RUNNER_BASELINE_COMMAND = 'node -e ""';

export const STORAGE_ROOT_DEFAULT = path.join(os.homedir(), ".trellis");

// why(ADR-013): 与 test/budget.json 同一组数，由测试核相等防漂移
export const TEST_BUDGET = Object.freeze({
  unitTestTotalMs: 10_000,
  maxConcurrency: 3,
});
