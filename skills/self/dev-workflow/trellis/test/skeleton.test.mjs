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

test("命令表与 docs/3 §3.1 一致：12 条命令", () => {
  assert.deepEqual(COMMANDS.map((c) => c.name), [
    "init", "transition", "gate", "commit", "archive", "runCase",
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

  const pending = await run(["status"]);
  assert.equal(pending.code, 2);
  assert.ok(pending.err.includes("未实现：cli.status（阶段 1）"));
  assert.deepEqual(parseArgv([]), { help: true, command: null, args: [] });
  assert.deepEqual(parseArgv(["gate", "5"]), { help: false, command: "gate", args: ["5"] });
});

test("每个 lib 模块的导出函数仍是骨架：函数体含 notImplemented", () => {
  const libDir = path.join(ROOT, "lib");
  const files = fs.readdirSync(libDir).filter((f) => f.endsWith(".mjs") && f !== "not-implemented.mjs");
  // lib 模块清单与 docs/3 §二 包结构一致（17 个 + constants）
  assert.deepEqual(files.sort(), [
    "archive.mjs", "constants.mjs", "diagram.mjs", "estimate.mjs", "executor.mjs", "fs-guard.mjs",
    "git.mjs", "markers.mjs", "proof.mjs", "queries.mjs", "records.mjs", "slow-tests.mjs",
    "snapshot.mjs", "state-machine.mjs", "store.mjs", "timing.mjs", "typecheck.mjs", "views.mjs",
  ].sort());
  for (const file of files) {
    /** trellis-annotation: state-machine.mjs 已落实现（N1），阶段 0「每个导出函数仍是骨架」自检对它不再适用 */
    if (file === "state-machine.mjs") continue;
    if (file === "constants.mjs") continue;
    /** trellis-annotation: store.mjs / records.mjs / queries.mjs 已落实现（N2），阶段 0「每个导出函数仍是骨架」自检对它们不再适用 */
    if (["store.mjs", "records.mjs", "queries.mjs"].includes(file)) continue;
    /** trellis-annotation: git.mjs / markers.mjs / typecheck.mjs / fs-guard.mjs 已落实现（N3），阶段 0「每个导出函数仍是骨架」自检对它们不再适用 */
    if (["git.mjs", "markers.mjs", "typecheck.mjs", "fs-guard.mjs"].includes(file)) continue;
    const source = fs.readFileSync(path.join(libDir, file), "utf8");
    const exported = source.match(/^export (?:async )?function /gm) ?? [];
    assert.ok(exported.length > 0, file + " 应至少导出一个函数");
    const stubs = source.match(/throw notImplemented\(/g) ?? [];
    assert.equal(stubs.length, exported.length, file + " 的每个导出函数都应是未实现骨架（exported=" + exported.length + " stubs=" + stubs.length + "）");
  }
});

test("骨架函数运行时抛 notImplemented（抽三处验真）", async () => {
  /** trellis-annotation: N3 已落实现 markers.scanCandidateMarkers，抽验对象换成仍为骨架的 estimate.estimateSuite，断言语义不变 */
  const { estimateSuite } = await import("../lib/estimate.mjs");
  await assert.rejects(() => estimateSuite(null, "node --test test/fixtures.test.mjs"), /notImplemented: estimate\.estimateSuite/);
  /** trellis-annotation: N2 已落实现 queries.nodeLayer，抽验对象换成仍为骨架的 archive.readTestArchive，断言语义不变 */
  const { readTestArchive } = await import("../lib/archive.mjs");
  await assert.rejects(() => readTestArchive("/tmp/x"), /notImplemented: archive\.readTestArchive/);
  const { buildPanoramaModel } = await import("../lib/diagram.mjs");
  await assert.rejects(() => buildPanoramaModel({}, "outline"), /notImplemented: diagram\.buildPanoramaModel/);
});

test("派生 query 导出 34 个（docs/3 §3.3 清单）", () => {
  const names = Object.keys(queries).filter((k) => k !== "default").sort();
  assert.equal(names.length, 34, "导出名：" + names.join(","));
  for (const required of ["coreFieldFlagsOf", "outlineRelationsOf", "effectiveAttackCards", "scaleVerdict", "deliveryDiffCommit"]) {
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
