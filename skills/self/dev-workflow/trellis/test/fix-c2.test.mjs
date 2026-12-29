
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { initTestArchive, probeArchiveInit, readTestArchive, writebackTestArchive } from "../lib/archive.mjs";
import { runTypecheck, runTypecheckProcess } from "../lib/typecheck.mjs";
import { claimActiveDelivery } from "../lib/store.mjs";

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const NOW = () => new Date().toISOString();
const selfPid = /** @type {{ pid: number }} */ (/** @type {unknown} */ (process)).pid;

/**
 * @param {Record<string, unknown>[]} samples
 * @param {Record<string, string>} [startBlobHashes]
 * @returns {import("../lib/types.d.ts").StagedSamples}
 */
function stagedOf(samples, startBlobHashes) {
  return /** @type {import("../lib/types.d.ts").StagedSamples} */ (/** @type {unknown} */ ({ startBlobHashes: startBlobHashes ?? {}, samples }));
}

/**
 * @param {string} sampleId
 * @param {string} [caseId]
 * @returns {Record<string, unknown>}
 */
function sampleOf(sampleId, caseId) {
  return caseId === undefined
    ? { sampleId, command: "c", codeHash: "h", result: "通过", cpuMs: 1, wallMs: 1, measuredAt: NOW(), sourceRunId: "r" }
    : { sampleId, caseId, command: "c", codeHash: "h", result: "通过", cpuMs: 1, wallMs: 1, measuredAt: NOW(), sourceRunId: "r" };
}

/**
 * @param {(ctx: { repoDir: string; runDir: string }) => Promise<void>} fn
 * @returns {Promise<void>}
 */
async function withRepoAndRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-fixc2-repo-"));
  const runDir = mkdtempSync(join(tmpdir(), "trellis-fixc2-run-"));
  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# fix-c2\n");
  spawnSync("git", ["add", "README.md"], { cwd: repoDir });
  spawnSync("git", ["-c", "user.email=fix-c2@example.invalid", "-c", "user.name=fix-c2", "commit", "-q", "-m", "seed"], { cwd: repoDir });
  delete process.env.TRELLIS_HOME;
  try {
    await fn({ repoDir, runDir });
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** @param {string} runDir @returns {string} */
const initRecordFile = (runDir) => join(runDir, "run", "archive-init.json");

test("fix-c2 A：initTestArchive 登记 pid/startedAt，probeArchiveInit 对已退出 pid 标 已结束（结果未知）", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    const started = await initTestArchive({ repoDir, command: 'node -e ""', runDir });
    assert.equal(started.started, true, "档案不存在 + TRELLIS_HOME 已清 = 后台初始化启动");
    const record = JSON.parse(readFileSync(initRecordFile(runDir), "utf8"));
    assert.ok(typeof record.pid === "number" && record.pid > 0, "pid 已登记");
    assert.equal(record.pgid, record.pid, "detached:true 时 pgid = child.pid");
    assert.equal(record.status, "后台执行中");
    assert.equal(record.command, 'node -e ""');
    assert.ok(Number.isFinite(Date.parse(record.startedAt)), "startedAt 是可解析时刻");
    let probeStatus = "";
    for (let i = 0; i < 100; i++) {
      const probe = await probeArchiveInit(runDir);
      probeStatus = probe.status;
      if (probeStatus === "已结束（结果未知）") break;
      await sleep(20);
    }
    assert.equal(probeStatus, "已结束（结果未知）", "detached + stdio ignore 拿不到退出码 → 结果未知");
    assert.equal(JSON.parse(readFileSync(initRecordFile(runDir), "utf8")).status, "已结束（结果未知）", "探活结论原子写回");
  });
});

test("fix-c2 A：writeback 入口探活——在途拒写、终态放行、无登记不误伤", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    assert.equal((await probeArchiveInit(runDir)).status, "无登记");
    const result = await writebackTestArchive({ repoDir, staged: { startBlobHashes: {}, samples: [] }, runDir });
    assert.match(result.commitHash, /^[0-9a-f]+$/, "无登记时写回正常（UC2 的 无需初始化 分支不受影响）");
    mkdirSync(join(runDir, "run"), { recursive: true });
    writeFileSync(initRecordFile(runDir), JSON.stringify({ pid: selfPid, pgid: selfPid, startedAt: NOW(), command: "x", status: "后台执行中" }));
    await assert.rejects(
      () => writebackTestArchive({ repoDir, staged: { startBlobHashes: {}, samples: [] }, runDir }),
      /后台初始化未结束/,
      "自身 pid 必然存活：在途初始化未收口前 writeback 必须拒写（防并发覆写 .test/）",
    );
    writeFileSync(initRecordFile(runDir), JSON.stringify({ pid: selfPid, startedAt: NOW(), status: "失败（超时终止）" }));
    const afterTimeout = await writebackTestArchive({ repoDir, staged: { startBlobHashes: {}, samples: [] }, runDir });
    assert.match(afterTimeout.commitHash, /^[0-9a-f]+$/, "超时终止后放行写回");
  });
});

test("fix-c2 A：writeback 经单活跃交付登记派生 runDir 并探活", {}, async () => {
  const previousHome = process.env.TRELLIS_HOME;
  const home = mkdtempSync(join(tmpdir(), "trellis-fixc2-home-"));
  const repoDir = mkdtempSync(join(tmpdir(), "trellis-fixc2-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# fix-c2\n");
  spawnSync("git", ["add", "README.md"], { cwd: repoDir });
  spawnSync("git", ["-c", "user.email=fix-c2@example.invalid", "-c", "user.name=fix-c2", "commit", "-q", "-m", "seed"], { cwd: repoDir });
  process.env.TRELLIS_HOME = home;
  const runDir = join(home, "fixc2-repo", "main", "d-c2");
  mkdirSync(runDir, { recursive: true });
  try {
    await claimActiveDelivery(repoDir, { runDir, branch: "main", createdAt: NOW() });
    mkdirSync(join(runDir, "run"), { recursive: true });
    writeFileSync(initRecordFile(runDir), JSON.stringify({ pid: selfPid, pgid: selfPid, startedAt: NOW(), command: "x", status: "后台执行中" }));
    await assert.rejects(
      () => writebackTestArchive({ repoDir, staged: stagedOf([]) }),
      /后台初始化未结束/,
      "不传 runDir 也能经 active 登记派生并探活拒写",
    );
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("fix-c2 A：probeArchiveInit 对不存在 pid / 残缺登记标 已结束（结果未知）", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    void repoDir;
    mkdirSync(join(runDir, "run"), { recursive: true });
    writeFileSync(initRecordFile(runDir), JSON.stringify({ pid: 2147483000, pgid: 2147483000, startedAt: NOW(), command: "x", status: "后台执行中" }));
    const probe = await probeArchiveInit(runDir);
    assert.equal(probe.status, "已结束（结果未知）");
    writeFileSync(initRecordFile(runDir), JSON.stringify({ status: "后台执行中", command: "x" }));
    assert.equal((await probeArchiveInit(runDir)).status, "已结束（结果未知）", "pid / startedAt 缺失的残缺登记按不可观测收口，不卡死在 后台执行中");
  });
});

test("fix-c2 B：非法 caseId 样本被跳过并计入 skipped，路径不逃出 profiles", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    const samples = [
      sampleOf("s-ok", "case-ok"),
      sampleOf("s-slash", "../escape"),
      sampleOf("s-dotdot", "a/../../b"),
      sampleOf("s-space", "has space"),
    ];
    const result = await writebackTestArchive({ repoDir, staged: stagedOf(samples), runDir });
    assert.deepEqual(result.skipped.map((s) => s.caseId).sort(), ["../escape", "a/../../b", "has space"].sort(), "非法 caseId 逐条上报");
    assert.ok(result.skipped.every((s) => s.reason.length > 10), "每条带非空原因（不静默）");
    const profilesDir = join(repoDir, ".test", "profiles");
    assert.deepEqual(existsSync(join(profilesDir, "case-ok.json")), true, "合法样本正常写入");
    assert.equal(existsSync(join(repoDir, ".test", "escape.json")), false, "../escape 旧实现会写到 profiles 外");
    assert.equal(existsSync(join(repoDir, ".test", "b.json")), false, "a/../../b 旧实现会写到 profiles 外");
    assert.equal(existsSync(join(profilesDir, "has space.json")), false, "空白形态不放行");
    const caseIds = JSON.parse(readFileSync(join(repoDir, ".test", "case-ids.json"), "utf8"));
    assert.deepEqual(caseIds.caseIds, ["case-ok"], "caseId 登记表只收合法形态");
  });
});

test("fix-c2 C：0 字节 / 半截 manifest 不再误报档案已存在", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    void runDir;
    mkdirSync(join(repoDir, ".test"), { recursive: true });
    writeFileSync(join(repoDir, ".test", "manifest.json"), "");
    assert.equal(await readTestArchive(repoDir), null, "0 字节 manifest = 档案不存在");
    writeFileSync(join(repoDir, ".test", "manifest.json"), '{"suites": [');
    assert.equal(await readTestArchive(repoDir), null, "半截 manifest = 档案不存在");
    process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-fixc2-guard-"));
    const init = await initTestArchive({ repoDir, command: 'node -e ""' });
    assert.equal(init.started, false);
    assert.match(init.reason, /不能排除测试/, "0 字节 manifest 不再命中 档案已存在 短路");
    writeFileSync(join(repoDir, ".test", "manifest.json"), JSON.stringify({ suites: [{ suiteId: "su", command: "c", startBlobHash: "h" }] }));
    const initUsable = await initTestArchive({ repoDir, command: 'node -e ""' });
    assert.match(initUsable.reason, /档案已存在/, "对照组：合法 manifest 仍报 档案已存在");
  });
});

test("fix-c2 C：writeback 合并保留历史（profiles 按 sampleId、manifest 按 suiteId）", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    mkdirSync(join(repoDir, ".test", "profiles"), { recursive: true });
    writeFileSync(join(repoDir, ".test", "manifest.json"), JSON.stringify({
      suites: [{ suiteId: "su1", command: "node --test old", timeoutMs: 42000, startBlobHash: "oldhash", runner: "node" }],
      note: "keep-me",
    }));
    writeFileSync(join(repoDir, ".test", "profiles", "case-a.json"), JSON.stringify({ group: "case-a", entries: [{ sampleId: "s1", caseId: "case-a", result: "通过", cpuMs: 11 }] }));
    const result = await writebackTestArchive({
      repoDir,
      staged: stagedOf([sampleOf("s1", "case-a"), sampleOf("s2", "case-a")], { su1: "newhash" }),
      runDir,
    });
    assert.match(result.commitHash, /^[0-9a-f]+$/);
    const profile = JSON.parse(readFileSync(join(repoDir, ".test", "profiles", "case-a.json"), "utf8"));
    assert.equal(profile.entries.length, 2, "旧 s1 保留 + 新 s2 追加，不整文件覆盖");
    assert.equal(profile.entries[0].cpuMs, 11, "同 sampleId 保留旧值");
    assert.equal(profile.entries[1].sampleId, "s2", "新样本追加");
    const manifest = JSON.parse(readFileSync(join(repoDir, ".test", "manifest.json"), "utf8"));
    assert.equal(manifest.suites.length, 1, "suite 按 suiteId 去重");
    assert.equal(manifest.suites[0].startBlobHash, "newhash", "本次测量胜出");
    assert.equal(manifest.suites[0].command, "node --test old", "旧 suite command 不被置空");
    assert.equal(manifest.suites[0].timeoutMs, 42000, "旧 suite timeoutMs 保留");
    assert.equal(manifest.suites[0].runner, "node", "I8.11 扩展字段原样保留");
    assert.equal(manifest.note, "keep-me", "manifest 非 suites 字段原样保留");
    assert.equal(manifest.suites[0].suiteId, "su1", "字段名与现实现一致（I8.11）");
  });
});

test("fix-c2 D：runTypecheckProcess 设施错误结构化（127 / 超时），绿路径 ok:true", {}, async () => {
  const missing = await runTypecheckProcess({ command: 'sh -c "trellis-fixc2-no-such-cmd"', cwd: "." });
  assert.equal(missing.ok, false);
  assert.equal(missing.facilityError, true, "127 = 设施错误，不再归责设计类");
  assert.equal(missing.exitCode, 127);
  assert.ok(missing.stderr !== "", "stderr 落进结构化结果（ATB-3 不再丢弃输出）");
  assert.match(missing.message, /核对|注入/, "恢复动作指向命令核对 / 注入位");
  const slow = await runTypecheckProcess({ command: 'node -e "setInterval(() => {}, 1000)"', cwd: ".", timeoutMs: 250 });
  assert.equal(slow.facilityError, true, "超时被杀 = 设施错误");
  assert.equal(slow.timedOut, true, "timedOut 标记在场");
  assert.ok(slow.message !== "", "超时恢复动作：查看输出 / 加大预算");
  const green = await runTypecheckProcess({ command: 'node -e ""', cwd: "." });
  assert.equal(green.ok, true);
  assert.equal(green.facilityError, false);
  assert.equal(typeof green.stdout, "string", "绿路径 stdout/stderr 字段也在（形状稳定）");
  const red = await runTypecheck({ command: 'node -e "process.exit(1)"', cwd: "." });
  assert.equal(red.result, "判红", "设计类非零退出仍判红");
  assert.equal(red.redItems?.[0]?.category, "设计类", "正常退出非零 = 设计类（facilityError:false 口径）");
  assert.equal(typeof red.stdout, "string", "判红记录带 stdout（恢复动作有输出可看）");
  assert.equal(typeof red.stderr, "string", "判红记录带 stderr");
  await assert.rejects(
    () => runTypecheck({ command: 'sh -c "trellis-fixc2-no-such-cmd"', cwd: "." }),
    /设施错误（退出码 2）/,
    "设施错误在 runTypecheck 仍以抛错收口（不落设计类红项）",
  );
});
