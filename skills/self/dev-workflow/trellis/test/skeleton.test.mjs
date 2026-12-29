// 阶段 0 骨架自检：命令表齐备、退出码契约成立、每个 lib 模块的导出函数仍是未实现、常量落盘。
// 为什么测这些：骨架期的判据就是「签名与接线在，判定还没写」——防止某个函数被悄悄写半截却没有测试。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as constants from "../lib/constants.mjs";
import { COMMANDS, parseArgv, runCli, usageText } from "../cli/trellis.mjs";
import * as queries from "../lib/queries.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string[]} argv */
async function run(argv) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(argv, { stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("命令表：14 条命令（0.16 含 sync-cases / cleanup-candidates）", () => {
  assert.equal(COMMANDS.length, 14);
  assert.deepEqual(COMMANDS.map((c) => c.name), [
    "init", "transition", "gate", "commit", "archive", "runCase",
    "sync-cases", "cleanup-candidates",
    "snapshot", "record", "diagram", "status", "finish", "explain",
  ]);
  for (const c of COMMANDS) {
    assert.ok(c.stage >= 1 && c.stage <= 5, c.name + " 的阶段号应在 1..5 内");
    assert.ok(c.purpose.length > 0, c.name + " 应有一句用途");
  }
  assert.ok(usageText().includes("diagram"));
});

test("CLI 接线与退出码：--help 退出 0、未知命令退出 2、未实现命令退出 2", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.ok(help.out.includes("transition"));
  assert.ok(help.out.includes("退出码"));

  const unknown = await run(["nope"]);
  assert.equal(unknown.code, 2);
  assert.ok(unknown.err.includes("未知命令"));

  /** trellis-annotation: N7 已接线 finish 命令（DR-9），未实现命令探针换成仍为骨架的 explain（阶段 1；PG-38 本版不认领），断言语义不变：仍是「未实现命令退出 2」 */
  const pending = await run(["explain"]);
  assert.equal(pending.code, 2);
  /** trellis-annotation: N7 接线 finish 后原 finish 探针必红，探针目标换 explain（PG-38 本版不认领），断言语义不变 */
  assert.ok(pending.err.includes("未实现：cli.explain（阶段 1）"));
  assert.deepEqual(parseArgv([]), { help: true, command: null, args: [] });
  assert.deepEqual(parseArgv(["gate", "5"]), { help: false, command: "gate", args: ["5"] });
});

test("0.16 已实现 lib 模块：导出非空且函数体不再全是 notImplemented（骨架期判据已随实现落地而更新）", async () => {
  const libDir = path.join(ROOT, "lib");
  const files = fs.readdirSync(libDir).filter((f) => f.endsWith(".mjs") && f !== "not-implemented.mjs");
  // lib 模块全集断言：新增模块必须同步登记（0.16 落地后全集 30 个，不含 not-implemented.mjs）
  assert.equal(files.length, 30, "lib 模块数：" + files.sort().join(", "));
  // 0.16 已实现模块：函数体为真实实现（不再全为 notImplemented），且至少导出一个函数 / 常量
  const implemented = [
    "candidate-cleaner.mjs", "case-sync.mjs", "comment-policy.mjs", "design-baseline.mjs",
    "diagram-html.mjs", "domain-extract.mjs", "language-adapter.mjs", "markers-scanner.mjs",
    "skeleton-fields.mjs", "structure-rep.mjs", "test-verdict.mjs", "transition-tables.mjs",
  ];
  for (const file of implemented) {
    const source = fs.readFileSync(path.join(libDir, file), "utf8");
    // 剥注释后计数：JSDoc 里的 "throw notImplemented(...)" 是判据描述文本，不是实现
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(/export (?:async )?function |export const |export interface /.test(source), file + " 应有导出");
    const stubs = code.match(/throw notImplemented\(/g) ?? [];
    const fnExports = (code.match(/^export (?:async )?function /gm) ?? []).length;
    assert.ok(fnExports > 0, file + " 应至少导出一个函数（0.16 已实现）");
    assert.ok(stubs.length < fnExports, file + " 不应仍是全量骨架（exported=" + fnExports + " stubs=" + stubs.length + "）");
  }
});

/** trellis-annotation: N7 已落实现 proof.mjs（buildProof / finishDelivery），原「抽两处验真」两处 proof.* 探针必红——验真形改为断言 lib/not-implemented.mjs 助手本体，断言语义不变：notImplemented 消息前缀仍是 runCli catch 识别映射退出 2 的契约面 */
test("骨架报错出口：not-implemented.mjs 助手消息格式统一", async () => {
  const { notImplemented } = await import("../lib/not-implemented.mjs");
  assert.throws(() => notImplemented("x.y（阶段 9）"), /notImplemented: x\.y/);
});

test("派生 query 导出 36 个（0.16 含 frozenSkeletonHash / skeletonInvalidatedCandidates）", () => {
  const names = Object.keys(queries).filter((k) => k !== "default").sort();
  assert.equal(names.length, 36, "导出名：" + names.join(","));
  for (const required of ["coreFieldFlagsOf", "outlineRelationsOf", "effectiveAttackCards", "scaleVerdict", "deliveryDiffCommit", "frozenSkeletonHash", "skeletonInvalidatedCandidates"]) {
    assert.ok(names.includes(required), "缺 " + required);
  }
});

test("常量与 test/budget.json 一致且不超项目预算", () => {
  const budget = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "budget.json"), "utf8"));
  assert.equal(constants.TEST_BUDGET.unitTestTotalMs, budget.unitTestTotalMs);
  assert.equal(constants.TEST_BUDGET.maxConcurrency, budget.maxConcurrency);
  assert.ok(budget.unitTestTotalMs <= 10_000, "单测总耗时预算 ≤ 10s");
  assert.ok(budget.maxConcurrency <= 3, "单测并发 ≤ 3");
  assert.equal(constants.CONCURRENCY, 4);
  assert.equal(constants.HARD_BLOCK_MS, 500);
  assert.equal(constants.ATTACKER_GROUP_THRESHOLD, 3);
  assert.equal(constants.GATE_WALL_BUDGET_MS.default, 10_000);
  assert.equal(constants.CONVERGENCE_LIMITS.implCheck, 3);
  assert.match(constants.SKILL_VERSION, /^\d+\.\d+\.\d+$/);
});

test("types.d.ts 动词：无 any、无本机绝对路径、类型面已写满", () => {
  const types = fs.readFileSync(path.join(ROOT, "lib", "types.d.ts"), "utf8");
  assert.ok(!/\bany\b/.test(types), "types.d.ts 不应出现 any");
  assert.ok(!types.includes("/Us" + "ers/"), "types.d.ts 不应含本机绝对路径");
  assert.ok(/\.d\.ts$|export interface Delivery/.test(types));
  const interfaces = types.match(/^export interface /gm) ?? [];
  assert.ok(interfaces.length >= 80, "记录与值对象接口数不足：" + interfaces.length);
});
