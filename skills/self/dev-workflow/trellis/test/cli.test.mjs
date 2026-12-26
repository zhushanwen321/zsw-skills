// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMANDS, parseArgv, runCli, usageText } from "../cli/trellis.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readJson, resolveRunDir } from "../lib/store.mjs";

/** trellis-case:e5157b96-1132-4c61-a52b-e8398d9d1e6e (caseId e5157b96-1132-4c61-a52b-e8398d9d1e6e) */
/** trellis-annotation: N4 接通 cli 分发，节点内 case e5157b96 去 skip 转绿（I8.7）；断言一行未改 */
test("CLI 接线：12 条命令分发与退出码契约（0 通过 / 1 门禁红或表外转移 / 2 用法或设施错误）", async () => {
  assert.equal(COMMANDS.length, 12);
  assert.deepEqual(parseArgv(["transition", "delivery", "需求已梳理"]), { help: false, command: "transition", args: ["delivery", "需求已梳理"] });
  const io = { stdout: () => {}, stderr: () => {} };
  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["不存在的命令"], io), 2);
  assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外转移退出 1 且不落盘（docs/3 §3.1）");
  /** trellis-annotation: G-L2-N4-02 负例（12a 实现检查第 1 轮）：payload.currentState 由 CLI 删除（当前态不得声明，R-1）——带 currentState 的表外事件仍退出 1 且不落盘 */
  assert.equal(await runCli(["transition", "delivery", "表外事件", "--payload", JSON.stringify({ currentState: "需求" })], io), 1);
  assert.ok(usageText().includes("diagram"));
});

const TODO = { skip: "待 DR-6 新份 N1 / N4 实现（requiresGateRecord / transitionPrecheck 路由）" };

/**
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-cli-home-"));
  process.env.TRELLIS_HOME = home;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-cli-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  spawnSync("git", ["-c", "user.email=trellis-cli@example.invalid", "-c", "user.name=trellis-cli", "commit", "-q", "--allow-empty", "-m", "trellis cli seed"], { cwd: repoDir });
  const previousCwd = process.cwd();
  process.chdir(repoDir);
  try {
    const { runDir } = await resolveRunDir({ repoDir, branch: "main", delivery: "d-cli" }, process.env, { create: true });
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: new Date().toISOString() });
    return await fn(runDir);
  } finally {
    process.chdir(previousCwd);
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/** trellis-case:9f70451a-1bf4-415a-80ec-47ae928f9b7a (caseId 9f70451a-1bf4-415a-80ec-47ae928f9b7a) */
test("CLI transition 前置核路由：门禁驱动事件缺 gateRecordId 退出 2 不落盘 / 用户原话驱动缺引用退出 2 不落盘 / 表外事件退出 1 不落盘 / 带在场且一致的 gateRecordId 退出 0 落盘（DR-6）", TODO, async () => {
  await withRunDir(async (runDir) => {
    await atomicWriteJson(join(runDir, "state", "delivery.json"), hashEnvelope({ machine: "delivery", state: "需求", updatedAt: new Date().toISOString() }));
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    const io = { stdout: (/** @type {string} */ line) => out.push(line), stderr: (/** @type {string} */ line) => err.push(line) };
    const logFile = join(runDir, "log", "transitions.jsonl");
    const logLines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "").split("\n").filter((line) => line.trim() !== "");
    const gatedEvent = "概要设计检查已通过（符合候选集非空）·待裁决需求已处置";
    assert.equal(await runCli(["transition", "delivery", gatedEvent], io), 2, "门禁驱动事件（表 requiresGateRecord = true）缺 gateRecordId = 退出 2，不落盘（docs/3 §3.2）");
    assert.match(err.join("\n"), /gateRecordId/, "退出 2 的报错指向缺的证据 gateRecordId");
    assert.equal(await runCli(["transition", "delivery", "用户已放弃"], io), 2, "用户原话驱动事件缺 userQuoteRefs / snapshotRef = 退出 2，不落盘（I1.2）");
    assert.equal(await runCli(["transition", "delivery", "表外事件"], io), 1, "表外事件 = 退出 1，不落盘（docs/3 §3.2）");
    assert.deepEqual(logLines(), [], "三次拒绝均不落盘：log/transitions.jsonl 无新增行");
    assert.equal(/** @type {{ state: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "需求", "三次拒绝后 state/<machine>.json 不变");
    const gateRecordId = "g-1-需求";
    await atomicWriteJson(join(runDir, "run", "gates", gateRecordId + ".json"), hashEnvelope({ gateId: gateRecordId, stage: "需求", result: "通过", duration: { wallMs: 1 }, inputFingerprint: { head: "0".repeat(40), changedFiles: [] } }));
    assert.equal(await runCli(["transition", "delivery", gatedEvent, "--payload", JSON.stringify({ gateRecordId })], io), 0, "带在场且结果一致的 gateRecordId = 退出 0");
    const lines = logLines();
    assert.equal(lines.length, 1, "log/transitions.jsonl 新增 1 行");
    assert.equal(/** @type {{ to: string, gateRecordId: string }} */ (JSON.parse(lines[0])).to, "对齐①", "日志行目标态 = 对齐①");
    assert.equal(/** @type {{ gateRecordId: string }} */ (JSON.parse(lines[0])).gateRecordId, gateRecordId, "日志行带证据键 gateRecordId（按 gateId 查到门禁记录）");
    assert.equal(/** @type {{ state: string }} */ (await readJson(join(runDir, "state", "delivery.json"))).state, "对齐①", "state/<machine>.json 重写为目标态");
    const receipt = /** @type {{ to: string, logSeq: number }} */ (JSON.parse(out[out.length - 1]));
    assert.equal(receipt.to, "对齐①", "stdout 回执 to = 目标态");
    assert.equal(receipt.logSeq, 1, "stdout 回执 logSeq = 日志行 seq");
  });
});
