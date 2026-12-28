/** 15a 缺陷修复批次 C2 回归测试：archive 后台初始化可观测可终止（ATB-2 / SMW-9）、caseId 写路径安全（INJ-4）、manifest 真核与读—合并—写（SFE-2）、typecheck 子进程超时与设施错误结构化（ATB-3） */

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
// types/node-shim.d.ts 未声明 process.pid：测试需要一个必然存活的 pid（自身进程），经局部断言补读
const selfPid = /** @type {{ pid: number }} */ (/** @type {unknown} */ (process)).pid;

/**
 * 组装最小 StagedSamples（samples 为简写样本，writeback 只读 caseId / sampleId 后原样写盘）。
 * @param {Record<string, unknown>[]} samples
 * @param {Record<string, string>} [startBlobHashes]
 * @returns {import("../lib/types.d.ts").StagedSamples}
 */
function stagedOf(samples, startBlobHashes) {
  return /** @type {import("../lib/types.d.ts").StagedSamples} */ (/** @type {unknown} */ ({ startBlobHashes: startBlobHashes ?? {}, samples }));
}

/**
 * 组装最小 TestSample 形状（writeback 只读 caseId / sampleId 后原样写盘）。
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
 * 临时 git 仓（writeback 走 commitPaths）+ 独立 runDir；期间清掉 TRELLIS_HOME 让 init 守卫放行，收尾还原。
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

/** A（ATB-2）：启动即登记 {pid, pgid, startedAt, command, status}；瞬时退出的子命令被探活标 已结束（结果未知）并原子写回 */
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
    // 子命令瞬时退出；轮询至多 ~2s 等它退出（避免和进程回收竞争），探活后结论须写回登记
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

/** A（SW-09）：无登记 = 无登记不误伤；登记在途且 pid 存活（自身 pid）→ writeback 拒写报设施错误；登记已终态 → 放行写回 */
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

/** A（SW-09）：cli 不传 runDir 的真实路径——writeback 从单活跃交付登记派生 runDir 并探活（本批次不改 cli 即生效） */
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

/** A（ATB-2 只读探活路径）：必然不存在的 pid（pid_t 上界附近，macOS/Linux 都不可能分配）→ 标 已结束（结果未知）；登记残缺同口径收口 */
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

/** B（INJ-4）：含 / 与 .. 与空白的 caseId 直接拼 profiles 文件名——这些样本被跳过并计入 skipped，不写档案不静默 */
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

/** C（SFE-2）：0 字节 / 半截 manifest = 视为不存在——readTestArchive 返回 null；init 越过「档案已存在」短路与 D126 守卫（挡住 spawn，不真起进程） */
test("fix-c2 C：0 字节 / 半截 manifest 不再误报档案已存在", {}, async () => {
  await withRepoAndRunDir(async ({ repoDir, runDir }) => {
    void runDir;
    mkdirSync(join(repoDir, ".test"), { recursive: true });
    writeFileSync(join(repoDir, ".test", "manifest.json"), "");
    assert.equal(await readTestArchive(repoDir), null, "0 字节 manifest = 档案不存在");
    writeFileSync(join(repoDir, ".test", "manifest.json"), '{"suites": [');
    assert.equal(await readTestArchive(repoDir), null, "半截 manifest = 档案不存在");
    // TRELLIS_HOME 在场挡 spawn（D126）：reason 从 档案已存在 变为 不能排除测试环境 = manifest 真核已过、到达守卫
    process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-fixc2-guard-"));
    const init = await initTestArchive({ repoDir, command: 'node -e ""' });
    assert.equal(init.started, false);
    assert.match(init.reason, /不能排除测试/, "0 字节 manifest 不再命中 档案已存在 短路");
    writeFileSync(join(repoDir, ".test", "manifest.json"), JSON.stringify({ suites: [{ suiteId: "su", command: "c", startBlobHash: "h" }] }));
    const initUsable = await initTestArchive({ repoDir, command: 'node -e ""' });
    assert.match(initUsable.reason, /档案已存在/, "对照组：合法 manifest 仍报 档案已存在");
  });
});

/** C（SFE-2）：writeback 读—合并—写——旧 sampleId 保留旧值、新样本追加；manifest 旧 suite 的 command / 扩展字段不被覆盖丢历史 */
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

/** D（ATB-3）：命令不存在（127，stderr 有值）与超时被杀 → facilityError:true；绿路径与设计类非零 → facilityError:false */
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
