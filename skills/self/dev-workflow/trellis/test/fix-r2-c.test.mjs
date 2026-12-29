/** 15a 缺陷修复轮 2 批次 3/3（git / archive / executor / typecheck / queries / proof 与转移表生成面）回归测试。
 * 覆盖：SFE-1/2/3/6/7（git locale 注入 / 快路径同源 / porcelain 幂等 / spawn error 监听 / 对象在场核）、
 * ATB-2/3/4/5（init 防重 / 启动指纹防误杀 / 资源键冲突链合并 / typecheck sh -c + 进程组终止）、
 * MPI-2（forced settle 进程组终止）、MPI-4（I7.8 自动接线 + proof 证据轮）、INJ-3（proof 严格信封读）、
 * CD-5 / SMW-1（转移表 15a 行极性与托管开关行）。
 * 全部用临时目录 fixture；不碰真实执行目录 ~/.trellis/。 */

import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { commitPaths, currentHead, gitText } from "../lib/git.mjs";
import { initTestArchive, probeArchiveInit } from "../lib/archive.mjs";
import { runCaseProcess, resourceConflictChains } from "../lib/executor.mjs";
import { runTypecheckProcess } from "../lib/typecheck.mjs";
import { checkRoundVerdict } from "../lib/queries.mjs";
import { buildProof } from "../lib/proof.mjs";
import { hashEnvelope } from "../lib/store.mjs";

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** @param {string} cwd @param {string[]} args @returns {string} stdout（失败抛错） */
function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  if (result.status !== 0) throw new Error("git " + args.join(" ") + " 失败：" + (result.stderr ?? ""));
  return (result.stdout ?? "").trim();
}

/** 临时 git 仓（带 seed commit），返回 repoDir。 */
function initRepo() {
  const repo = mkdtempSync(join(tmpdir(), "trellis-r2c-repo-"));
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "seed.txt"]);
  git(repo, ["-c", "user.email=r2c@example.invalid", "-c", "user.name=r2c", "commit", "-q", "-m", "seed"]);
  return repo;
}

/** @template T @param {string} dir @param {() => Promise<T>} fn @returns {Promise<T>} chdir 进临时仓做断言，finally 还原（配对动作） */
async function withCwd(dir, fn) {
  const previousCwd = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(previousCwd);
  }
}

/** @template T @param {Record<string, string | undefined>} patch @param {() => Promise<T>} fn @returns {Promise<T>} 环境变量补丁（undefined = 删除），finally 还原 */
async function withEnv(patch, fn) {
  const saved = /** @type {Record<string, string | undefined>} */ ({});
  for (const key of Object.keys(patch)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** @param {string} repoDir @returns {string} 当前分支名 */
function branchOf(repoDir) {
  return git(repoDir, ["branch", "--show-current"]);
}

// ---------------- SFE-1：git 子进程 locale 固定 + 空仓 null 语义 ----------------

test("fix-r2-c SFE-1：宿主 locale 指中文时 git 失败文案仍为英文（LC_ALL=C 注入），分类恢复动作不失效；空仓 currentHead = null", async () => {
  const notARepo = mkdtempSync(join(tmpdir(), "trellis-r2c-norepo-"));
  const emptyRepo = mkdtempSync(join(tmpdir(), "trellis-r2c-empty-"));
  git(emptyRepo, ["init", "-q"]);
  try {
    await withEnv({ LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" }, async () => {
      try {
        await gitText(["rev-parse", "--verify", "HEAD"], { cwd: notARepo });
        throw new Error("非仓 gitText 未抛错（预期设施错误）");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        assert.match(message, /not a git repository/, "非仓文案必须为英文（locale 固定，分类正则的前提）：" + message);
        assert.match(message, /在含 \.git 的任务仓根目录执行/, "恢复动作分类到「非 git 仓」而非兜底「按 stderr 修复」");
      }
      await withCwd(emptyRepo, async () => {
        assert.equal(await currentHead(), null, "空仓 rev-parse 失败按「引用不存在」归 null，不抛设施错误");
      });
    });
  } finally {
    rmSync(notARepo, { recursive: true, force: true });
    rmSync(emptyRepo, { recursive: true, force: true });
  }
});

// ---------------- SFE-2：GIT_DIR 在场时禁快路径，currentHead 与 git 子进程同源 ----------------

test("fix-r2-c SFE-2：GIT_DIR 指向 B 仓时 cwd 在 A 仓，currentHead = B 仓 HEAD（与 rev-parse 同源，不再快路径直读 cwd/.git）", async () => {
  const repoA = initRepo();
  const repoB = initRepo();
  try {
    const headB = git(repoB, ["rev-parse", "HEAD"]);
    await withCwd(repoA, async () => {
      const head = await withEnv({ GIT_DIR: join(repoB, ".git"), GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined }, async () => {
        // 对照：无 GIT_DIR 时快路径返回 A 仓 HEAD
        const headA = await currentHead();
        assert.equal(headA, git(repoA, ["rev-parse", "HEAD"]), "无 GIT_DIR 时快路径正常（健康仓对照）");
        return await currentHead();
      });
      assert.equal(head, headB, "GIT_DIR 在场 = 走 spawn 口径，HEAD 与同 env 的 git 子进程同源");
    });
  } finally {
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});

// ---------------- SFE-3：commitPaths 幂等判定按 porcelain，不依赖失败文案 ----------------

test("fix-r2-c SFE-3：writeback 重试幂等——未跟踪文件 / 其它路径已暂存 / 干净仓三种形态都返回 HEAD 不抛设施错误；真失败仍是设施错误", async () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo, ".test"), { recursive: true });
    writeFileSync(join(repo, ".test", "a.json"), "{}\n");
    const first = await commitPaths([".test"], "trellis: archive writeback", repo);
    // 形态 1：仓干净（重试第一型）
    assert.equal(await commitPaths([".test"], "trellis: archive writeback 重试", repo), first, "干净仓重试 = 幂等返回 HEAD");
    // 形态 2：未跟踪文件在场（SFE-3 原病例：文案是 nothing added to commit but untracked…）
    writeFileSync(join(repo, "untracked.txt"), "x\n");
    assert.equal(await commitPaths([".test"], "trellis: 重试（有未跟踪文件）", repo), first, ".test 路径 porcelain 空 = 幂等返回 HEAD，未跟踪文件不干扰");
    // 形态 3：其它路径已暂存
    writeFileSync(join(repo, "staged.txt"), "y\n");
    git(repo, ["add", "staged.txt"]);
    assert.equal(await commitPaths([".test"], "trellis: 重试（其它路径已暂存）", repo), first, "porcelain 只核本 commit 路径范围，其它路径已暂存不干扰");
    // 真失败：.git/index.lock 在场 → add 阶段即设施错误（分类带 index.lock 恢复动作）
    writeFileSync(join(repo, ".git", "index.lock"), "lock");
    try {
      writeFileSync(join(repo, ".test", "a.json"), "{}\nchanged\n");
      await commitPaths([".test"], "trellis: 真失败形态", repo);
      throw new Error("index.lock 在场时 commitPaths 未抛错（预期设施错误）");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, /设施错误（退出码 2）/);
      assert.match(message, /index\.lock/, "真失败仍抛设施错误且恢复动作可操作");
    } finally {
      rmSync(join(repo, ".git", "index.lock"), { force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------- SFE-7：快路径对象在场核——缺失回退 spawn 口径，两口径永同源 ----------------

test("fix-r2-c SFE-7：loose ref 指 packed 对象 → 快路径对象核落空回退 rev-parse 仍取真 hash；坏 ref（对象缺失）→ 与 rev-parse 同源不单独背书", async () => {
  const repo = initRepo();
  try {
    await withCwd(repo, async () => {
      const head = await currentHead();
      assert.equal(head, git(repo, ["rev-parse", "HEAD"]), "健康仓对照：快路径与 rev-parse 同值");
      // 形态 A：loose 对象改打包（repack 删 loose 对象文件、保留 loose ref）→ 快路径对象核落空 → 回退 spawn 取真值
      git(repo, ["repack", "-a", "-d"]);
      assert.equal(await currentHead(), head, "packed 对象场景：快路径 stat 落空回退 rev-parse，不误判 null");
      // 形态 B：坏 ref（ref 内容 40-hex 但对象不存在）→ 快路径不再直返假 hash 背书，回退 spawn 口径同源
      const branch = branchOf(repo);
      const fake = "0123456789abcdef0123456789abcdef01234567";
      writeFileSync(join(repo, ".git", "refs", "heads", branch), fake + "\n");
      const bad = await currentHead();
      const revParse = git(repo, ["rev-parse", "--verify", "HEAD"]);
      assert.equal(bad, revParse, "坏 ref 下 currentHead 与 rev-parse --verify HEAD 输出同源（快路径不单独背书）");
      // 残余口径注明：对象级核（rev-parse --verify <hash>^{object}）对不存在对象失败；裸 --verify 对 40-hex 只核形态（git 2.52 实测）
      const objectVerify = spawnSync("git", ["rev-parse", "--verify", fake + "^{object}"], { cwd: repo, encoding: "utf8" });
      assert.ok(objectVerify.status !== 0, "对照：对象级 rev-parse --verify <hash>^{object} 对不存在对象失败（P3 残余边界）");
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------- SFE-6 + ATB-2：archive init spawn error 监听 / 防重 / 登记失败回收 ----------------

/** @param {string} runDir @returns {string} */
const initRecordFile = (runDir) => join(runDir, "run", "archive-init.json");

/** @param {number} pid @returns {boolean} */
function pidGone(pid) {
  try { process.kill(pid, 0); return false; } catch (cause) { return (/** @type {{code?: string}} */ (/** @type {unknown} */ (cause))).code === "ESRCH"; }
}

/** @param {number} pid @param {number} timeoutMs @returns {Promise<boolean>} 轮询 pid 消失（最小时序等待，不 sleep 死等） */
async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pidGone(pid)) return true;
    await sleep(20);
  }
  return pidGone(pid);
}

test("fix-r2-c SFE-6：spawn 失败（repoDir 不存在）不崩进程——error 监听吞事件，返回 started=false 带可操作 reason；无登记不留孤儿", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-r2c-run-"));
  const missingRepo = join(runDir, "no-such-repo");
  try {
    const result = await withEnv({ TRELLIS_HOME: undefined }, async () =>
      initTestArchive({ repoDir: missingRepo, command: "sleep 30", runDir }));
    assert.equal(result.started, false, "spawn 未返回 pid = 未启动");
    assert.match(result.reason, /恢复动作/, "reason 带可操作恢复动作（不再被静默丢弃后以未捕获异常退 1）");
    // spawn 的 error 事件异步到达（nextTick 量级）：无监听时进程在此处早已崩（Unhandled 'error' event），
    // 能继续执行到断言 = 监听在位；reached 标记落到下一轮微任务后再核一次，覆盖事件到达窗口
    let reachedAfterErrorWindow = false;
    await sleep(60).then(() => { reachedAfterErrorWindow = true; });
    assert.equal(reachedAfterErrorWindow, true, "进程存活（未被 error 事件击穿）");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("fix-r2-c ATB-2：重复 init 不起第二个进程（登记在途且 pid 存活 = 拒绝）；登记写盘失败终止已 spawn 进程组并抛设施错误", async () => {
  const repo = initRepo();
  const runDir = mkdtempSync(join(tmpdir(), "trellis-r2c-run-"));
  let inFlightPid = -1;
  try {
    await withEnv({ TRELLIS_HOME: undefined }, async () => {
      const first = await initTestArchive({ repoDir: repo, command: "sleep 30", runDir });
      assert.equal(first.started, true);
      const record = JSON.parse(readFileSync(initRecordFile(runDir), "utf8"));
      inFlightPid = Number(record.pid);
      assert.ok(inFlightPid > 0);
      assert.equal(typeof record.startLstart === "string", true, "登记带启动时刻指纹（ATB-3）");
      const second = await initTestArchive({ repoDir: repo, command: "sleep 30", runDir });
      assert.equal(second.started, false, "重复调用不再起第二个全量测试进程");
      assert.match(second.reason, /已在执行|防重/, "reason 说明在途登记与恢复动作");
      assert.equal(JSON.parse(readFileSync(initRecordFile(runDir), "utf8")).pid, inFlightPid, "登记不被后者覆盖");
    });
  } finally {
    if (inFlightPid > 0) { try { process.kill(-inFlightPid, "SIGKILL"); } catch { /* 已退 */ } }
    rmSync(repo, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }

  // 登记写盘失败：archive-init.json 造为目录 → rename 失败 → 先杀组再抛设施错误
  const repo2 = initRepo();
  const runDir2 = mkdtempSync(join(tmpdir(), "trellis-r2c-run2-"));
  let orphanPid = -1;
  mkdirSync(join(runDir2, "run"), { recursive: true });
  mkdirSync(initRecordFile(runDir2), { recursive: true });
  try {
    await withEnv({ TRELLIS_HOME: undefined }, async () => {
      try {
        await initTestArchive({ repoDir: repo2, command: "sleep 30", runDir: runDir2 });
        throw new Error("登记写盘失败时 initTestArchive 未抛错（预期设施错误）");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        assert.match(message, /设施错误（退出码 2）/);
        assert.match(message, /登记写盘失败/, "如实报登记失败（不假装启动成功）");
        const pidMatch = /pid=(\d+)/.exec(message);
        orphanPid = pidMatch === null ? -1 : Number(pidMatch[1]);
      }
    });
    // 已 spawn 的进程被回收（ATB-2 核心断言）：不留无登记永生进程
    assert.ok(orphanPid > 0 ? await waitPidGone(orphanPid, 2000) : false, "登记失败时刚 spawn 的进程组已被 SIGKILL 回收");
  } finally {
    if (orphanPid > 0) { try { process.kill(-orphanPid, "SIGKILL"); } catch { /* 已退 */ } }
    rmSync(repo2, { recursive: true, force: true });
    rmSync(runDir2, { recursive: true, force: true });
  }
});

// ---------------- ATB-3：启动指纹防 pid 复用误杀 ----------------

/** @param {number} pid @returns {string | null} ps -o lstart= 取进程启动时刻（与 archive.mjs 同口径） */
function lstartOf(pid) {
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const text = (result.stdout ?? "").trim();
  return result.status === 0 && text !== "" ? text : null;
}

/** detached 起一个组长进程（作为受害 / 在途样本），返回 pid（= pgid）。 */
function spawnVictim() {
  const child = spawn("sleep", ["30"], { detached: true, stdio: /** @type {Array<"pipe" | "ignore">} */ (["ignore"]) });
  child.unref();
  if (typeof child.pid !== "number") throw new Error("受害进程 spawn 失败");
  return child.pid;
}

test("fix-r2-c ATB-3：登记指纹与存活 pid 不符（pid 复用形态）→ probe 按已结束收尾不杀；指纹相符且超时 → 照常按进程组终止", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-r2c-run3-"));
  mkdirSync(join(runDir, "run"), { recursive: true });
  const victim = spawnVictim();
  try {
    // 形态 A：指纹不符（伪造登记拿一个无关存活 pid + 11 分钟前 startedAt，触发超时分支）——修复前这里会误杀受害进程组
    writeFileSync(initRecordFile(runDir), JSON.stringify({
      pid: victim,
      pgid: victim,
      startedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
      startLstart: "Mon Jan  1 00:00:00 2024（伪造，必不等于受害进程真实启动时刻）",
      command: "sleep 30",
      status: "后台执行中",
    }));
    const probe = await probeArchiveInit(runDir);
    assert.equal(probe.status, "已结束（结果未知）", "pid 存活但启动指纹不符 = 原 pid 已退出被复用，按已结束收尾");
    assert.ok(!pidGone(victim), "受害进程未被误杀（指纹不符不发任何组信号）");
    assert.match(String(probe.note ?? ""), /指纹/, "收尾结论带指纹原因留痕");

    // 形态 B：指纹相符 + 超时 → 照常按进程组终止（终止能力不被指纹核误伤）
    const realLstart = lstartOf(victim);
    assert.ok(realLstart !== null, "ps lstart 可取（macOS/Linux 通用）");
    writeFileSync(initRecordFile(runDir), JSON.stringify({
      pid: victim,
      pgid: victim,
      startedAt: new Date(Date.now() - 601_000).toISOString(),
      startLstart: realLstart,
      command: "sleep 30",
      status: "后台执行中",
    }));
    const probeKill = await probeArchiveInit(runDir);
    assert.equal(probeKill.status, "失败（超时终止）", "指纹相符 + 超预算 = 按进程组 SIGTERM→SIGKILL 终止");
    assert.ok(await waitPidGone(victim, 4000), "受害进程组已被终止");
  } finally {
    try { process.kill(-victim, "SIGKILL"); } catch { /* 已终止 */ }
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ---------------- ATB-4：资源键冲突链合并（星形 / 分叉形态不再漏并） ----------------

/** @param {Array<string[]>} keysList @returns {string[][]} 链成员标识矩阵 */
function chainsOf(keysList) {
  return resourceConflictChains(keysList.map((keys, index) => ({ entry: "case-" + index, keys })));
}

test("fix-r2-c ATB-4：桥接成员与两条链都冲突 → 合并成统一链（I5.6 互斥不再对星形形态失效）；无冲突的链保持独立；空键不并链", () => {
  // 星形探针同构：a→[k1]、c→[k2]、b→[k1,k2]（贪心 find 旧实现把 b 并入第一条后 [a,b] 与 [c] 并发）
  const merged = chainsOf([["k1"], ["k2"], ["k1", "k2"]]);
  assert.equal(merged.length, 1, "三条共享键的 case 必须落进同一条串行链");
  assert.deepEqual(merged[0].sort(), ["case-0", "case-1", "case-2"].sort());
  // 无冲突成员保持独立链（并发度不被过度压缩）
  const independent = chainsOf([["k1"], ["k2"], ["k3"]]);
  assert.equal(independent.length, 3, "互不冲突的 case 各自成链");
  // 纯链式冲突（两两相交、无分叉）合并为一条
  assert.equal(chainsOf([["k1"], ["k1", "k2"], ["k2", "k3"]]).length, 1, "链式相交 = 一个连通分量");
  // 空键 case 不与任何链冲突
  const withEmpty = chainsOf([[], ["k1"], []]);
  assert.equal(withEmpty.length, 3, "空资源键不构成冲突");
});

// ---------------- ATB-5：typecheck 回 sh -c + 进程组终止 ----------------

test("fix-r2-c ATB-5：复合命令经 shell 执行——cd && 失败命令判红不假绿；环境前缀语义保持；127 设施错误；超时按进程组终止（含忽略 SIGTERM 的后代）", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "trellis-r2c-tc-"));
  try {
    // 原病例：tokenize 直跑把 && 当参数，/usr/bin/cd 返回 0 → 假绿；sh -c 后尾部非零 = 设计类非零退出
    const compound = await runTypecheckProcess({ command: "cd " + JSON.stringify(tmpDir) + " && node -e 'process.exit(2)'", cwd: "." });
    assert.equal(compound.facilityError, false, "复合命令正常跑完（不再误判起不来）");
    assert.equal(compound.ok, false);
    assert.equal(compound.exitCode, 2, "&& 链尾部命令的退出码透出（不再假绿）");
    // 环境前缀 + $VAR 经 shell 展开
    const envPrefix = await runTypecheckProcess({ command: "R2C_PROBE=1 node -e 'process.stdout.write(process.env.R2C_PROBE ?? \"missing\")'", cwd: "." });
    assert.equal(envPrefix.ok, true, "环境前缀命令不再 ENOENT 设施错误");
    assert.equal(envPrefix.stdout, "1", "$VAR 引用经 shell 语义展开");
    // 127：链内命令不存在仍设施错误
    const missing = await runTypecheckProcess({ command: "cd " + JSON.stringify(tmpDir) + " && trellis-r2c-no-such-cmd", cwd: "." });
    assert.equal(missing.facilityError, true);
    assert.equal(missing.exitCode, 127);
    assert.ok(/核对|注入/.test(missing.message), "恢复动作指向命令核对 / 注入位");
    // 非法预算入口：参数错误不进 setTimeout（OOB-3 同口径）
    await assert.rejects(() => runTypecheckProcess({ command: "node -e ''", cwd: ".", timeoutMs: -1 }), /参数错误.*timeoutMs/);
    await assert.rejects(() => runTypecheckProcess({ command: "node -e ''", cwd: ".", killGraceMs: 0 }), /参数错误.*killGraceMs/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fix-r2-c ATB-5：超时杀进程组——后台后代（trap 忽略 SIGTERM）在宽限到点被 SIGKILL 收尾", async () => {
  const run = await runTypecheckProcess({
    command: '( trap "" TERM; sleep 30 ) & echo R2C_PID:$!; sleep 30',
    cwd: ".",
    timeoutMs: 250,
    killGraceMs: 150,
  });
  assert.equal(run.facilityError, true, "超时 = 设施错误");
  assert.equal(run.timedOut, true, "timedOut 标记在场");
  const matched = /R2C_PID:(\d+)/.exec(run.stdout);
  if (matched === null) throw new Error("后代 pid 未回显：" + JSON.stringify(run.stdout));
  const pid = Number(matched[1]);
  assert.ok(await waitPidGone(pid, 3000), "忽略 SIGTERM 的后代在宽限到点被 SIGKILL 终止");
});

// ---------------- MPI-2：forced settle（正常退出 + 逃逸后代）也终止进程组 ----------------

test("fix-r2-c MPI-2：命令正常退出但逃逸后代握输出管道 → EOF 宽限后组被 SIGTERM/SIGKILL 收尾，不再永生", async () => {
  const run = await runCaseProcess('( trap "" TERM; sleep 30 ) & echo R2C_PID:$!; echo hi; exit 0', { cwd: ".", timeoutMs: 10_000, graceMs: 300 });
  assert.equal(run.exitCode, 0, "命令本体正常退出");
  assert.match(run.stdout, /hi/, "输出正常回收");
  assert.ok(run.cpuNote.includes("逃逸后代"), "forced settle 语义保留（计量缺失透出）");
  const matched = /R2C_PID:(\d+)/.exec(run.stdout);
  if (matched === null) throw new Error("逃逸后代 pid 未回显：" + JSON.stringify(run.stdout));
  const pid = Number(matched[1]);
  // 旧实现：无人发信号，sleep 30 永生到自然退出；修复：EOF 宽限后 SIGTERM → graceMs(300ms) 后 SIGKILL
  assert.ok(await waitPidGone(pid, 3000), "逃逸后代在 grace 到点被 SIGKILL 收尾");
});

// ---------------- MPI-4：checkRoundVerdict 自动接 I7.8（finish ① / 门禁派生同形态，key 不带 recheckFromLayer） ----------------

/** @param {string} result @param {string} [gapId] @returns {Record<string, unknown>} */
const criterion = (result, gapId) => (gapId === undefined ? { criterion: "c", result, reason: "r" } : { criterion: "c", result, reason: "r", gapId });

/** @param {string} checkKind @param {number} roundNo @param {Record<string, unknown>} extra @returns {import("../lib/types.d.ts").CheckRound} */
const round = (checkKind, roundNo, extra) => /** @type {import("../lib/types.d.ts").CheckRound} */ (/** @type {unknown} */ ({ checkKind, roundNo, reason: "r", criteria: [], designFingerprint: "fp", ...extra }));

test("fix-r2-c MPI-4：详细设计检查 + candidateId 且候选有重检轮 → 自动按最小重检层走 I7.8 层级合并（重检回在选的候选不再永远红）", () => {
  const fullRecheck = [
    round("详细设计检查", 1, { candidateId: "c1", criteria: [criterion("不符合")] }),
    round("重检", 2, { candidateId: "c1", layer: "模型", criteria: [criterion("符合")] }),
    round("重检", 3, { candidateId: "c1", layer: "用例", criteria: [criterion("符合")] }),
    round("重检", 4, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 5, { candidateId: "c1", layer: "流程", criteria: [criterion("符合")] }),
  ];
  const key = { checkKind: "详细设计检查", candidateId: "c1" };
  assert.equal(checkRoundVerdict(fullRecheck, key), "符合", "finish ① 调用形态（无 recheckFromLayer）：重检全符合 = 符合（旧实现取淘汰旧轮 = 不符合）");
  // 局部重检：recheckFromLayer = 最小重检层（接口）——模型取 模型层检查、用例取 三层检查、接口/流程取重检
  const partial = [
    round("详细设计检查", 1, { candidateId: "c1", criteria: [criterion("不符合")] }),
    round("模型层检查", 2, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("三层检查", 2, { candidateId: "c1", criteria: [criterion("不符合")] }),
    round("三层检查", 3, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("重检", 4, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 5, { candidateId: "c1", layer: "流程", criteria: [criterion("符合")] }),
  ];
  assert.equal(checkRoundVerdict(partial, key), "符合", "接口起重检通过，模型层 / 用例层取各自常规种类最新轮（三层检查 r3 胜 r2）");
  // 重检层不符 = 不符合（保持已淘汰，I7.8）
  const failedRecheck = [
    round("详细设计检查", 1, { candidateId: "c1", criteria: [criterion("不符合")] }),
    round("重检", 2, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 3, { candidateId: "c1", layer: "流程", criteria: [criterion("不符合")] }),
  ];
  assert.equal(checkRoundVerdict(failedRecheck, key), "不符合");
  // 自动路径同样排除已接受为残余的缺口（I1.26）：四层重检齐全 + 缺口在重检层判据上
  const withGap = [
    round("重检", 2, { candidateId: "c1", layer: "模型", criteria: [criterion("不符合", "g-1")] }),
    round("重检", 3, { candidateId: "c1", layer: "用例", criteria: [criterion("符合")] }),
    round("重检", 4, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 5, { candidateId: "c1", layer: "流程", criteria: [criterion("符合")] }),
  ];
  assert.equal(checkRoundVerdict(withGap, key), "不符合", "缺口未处置 = 不符合");
  assert.equal(checkRoundVerdict(withGap, key, ["g-1"]), "符合", "缺口已接受为残余 = 排除后判定");
  // 无重检轮 → 常规路径不变（详细设计检查最新轮）；其它检查种类 + 逐层调用不被劫持
  const routine = [
    round("详细设计检查", 1, { candidateId: "c1", criteria: [criterion("不符合")] }),
    round("详细设计检查", 2, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("详细设计检查", 3, { candidateId: "c2", criteria: [criterion("不符合")] }),
  ];
  assert.equal(checkRoundVerdict(routine, key), "符合", "无重检轮 = 最新常规轮判定（含 candidateId 过滤，c2 轮不并入）");
  assert.equal(checkRoundVerdict(fullRecheck, { checkKind: "三层检查", candidateId: "c1" }), null, "三层检查调用不触发合并（重检是详细设计检查候选级语义）");
  assert.equal(checkRoundVerdict([], key), null, "全无记录 = 未判 null");
});

// ---------------- INJ-3 + MPI-4 配合：proof 严格信封读 + 重检候选证据取最新重检轮 ----------------

/** @param {string} runDir @param {Record<string, unknown> | string} design @returns {Promise<void>} 写 records/design.json（对象 = 自动带信封；string = 原样写坏文件） */
async function writeDesign(runDir, design) {
  mkdirSync(join(runDir, "records"), { recursive: true });
  const payload = typeof design === "string" ? design : JSON.stringify(hashEnvelope(design), null, 1);
  writeFileSync(join(runDir, "records", "design.json"), payload, "utf8");
}

/** @param {string} candidateId @returns {Record<string, unknown>} 最小可算 proof 的 design 聚合 */
function designOf(candidateId) {
  return {
    selectedVariant: { candidateId },
    candidates: [],
    rounds: [
      round("详细设计检查", 1, { candidateId, criteria: [criterion("不符合")] }),
      round("重检", 2, { candidateId, layer: "流程", criteria: [criterion("符合")] }),
    ],
    adrs: [],
  };
}

/** @param {string} runDir @returns {import("../lib/types.d.ts").Delivery} 最小 Delivery（只带 runDir；字段清单只满足 lib 读所需，不经 schema 校验） */
const deliveryWithRunDir = (runDir) => /** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "验收", runDir }));

test("fix-r2-c INJ-3：proof 读聚合走严格信封读——缺 hash / 半截拒读抛设施错误；合法信封正常消费", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-r2c-proof-"));
  /** @param {string} label @param {RegExp} pattern @returns {Promise<void>} 断言 buildProof 以指定消息拒读 */
  const expectReject = async (label, pattern) => {
    try {
      await buildProof(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ (deliveryWithRunDir(runDir))));
      throw new Error(label + "：buildProof 未拒读（预期设施错误）");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, pattern, label + " 拒读消息不符：" + message);
    }
  };
  try {
    await writeDesign(runDir, JSON.stringify({ selectedVariant: { candidateId: "c1" }, rounds: [] }));
    await expectReject("缺 hash 信封", /拒读/);
    await writeDesign(runDir, '{"selectedVariant": {"candidateId": "c1"}, "rounds": [');
    await expectReject("半截 JSON", /拒读|不是合法 JSON/);
    await writeDesign(runDir, designOf("c1"));
    const proof = await buildProof(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ (deliveryWithRunDir(runDir))));
    assert.equal(proof.acceptanceVerdict.conjunctEvidenceRefs[0], "records/design.json#rounds[1]", "重检回在选的选定候选：证据以最新重检轮为准（淘汰旧轮 r0 不再被引用）");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("fix-r2-c INJ-3 配合：无重检记录的选定候选证据仍以最新常规详细设计检查轮为准（默认路径行为不变）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-r2c-proof2-"));
  try {
    const plain = designOf("c1");
    plain.rounds = [round("详细设计检查", 1, { candidateId: "c1", criteria: [criterion("符合")] }), round("详细设计检查", 2, { candidateId: "c1", criteria: [criterion("符合")] })];
    await writeDesign(runDir, plain);
    const proof = await buildProof(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ (deliveryWithRunDir(runDir))));
    assert.equal(proof.acceptanceVerdict.conjunctEvidenceRefs[0], "records/design.json#rounds[1]", "无重检 = 以最新常规详细设计检查轮为准");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ---------------- CD-5 / SMW-1：转移表生成产物行集 ----------------

// 0.16：transitions/ JSON 产物已删除（单源 = lib/transition-tables.mjs 表常量），测试直接读表常量
import { TRANSITION_TABLES } from "../lib/transition-tables.mjs";

const deliveryTable = /** @type {{ rules: ReadonlyArray<Record<string, unknown>> }} */ (/** @type {unknown} */ ({ rules: TRANSITION_TABLES.delivery.transitions }));

/** @param {string} machine @returns {ReadonlyArray<Record<string, unknown>>} */
function rulesOf(machine) {
  return /** @type {ReadonlyArray<Record<string, unknown>>} */ (/** @type {unknown} */ (TRANSITION_TABLES[/** @type {keyof typeof TRANSITION_TABLES} */ (machine)].transitions));
}

test("fix-r2-c CD-5：15a 门禁发现红项自环行 = 判红 + requiredRedCategory=模型一致性（转移可达，极性与类别一致）", () => {
  const rows = deliveryTable.rules.filter((rule) => rule.event === "15a 门禁发现红项·类别 = 模型一致性");
  assert.equal(rows.length, 1, "15a 自环行在表（缺陷攻击 self）");
  assert.equal(rows[0].to, "self");
  assert.equal(rows[0].evidenceResult, "判红", "发现红项语义 = 判红（旧产物是 通过，与 requiredRedCategory 互斥不可达）");
  assert.equal(rows[0].requiredRedCategory, "模型一致性");
  // 对照：同表既有判红·模型一致性五行极性一致
  const siblings = deliveryTable.rules.filter((rule) => rule.event === "判红·红项类别 = 模型一致性");
  assert.ok(siblings.length >= 5);
  assert.ok(siblings.every((rule) => rule.evidenceResult === "判红" && rule.requiredRedCategory === "模型一致性"));
});

test("fix-r2-c SMW-1：托管切换·开 行 requiresDelegatedAuthority = false（开关行本身不要求已授权，sanctioned 路径可开）", () => {
  const rows = deliveryTable.rules.filter((rule) => rule.event === "托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决");
  assert.equal(rows.length, 2, "handoffExit + blockedFrom 两个目标行");
  for (const row of rows) {
    assert.equal(row.requiresDelegatedAuthority, false, "切换动作前提恰是当前为假；要求为真 = sanctioned 路径自锁");
    assert.equal(row.family, "delegated");
    assert.equal(row.requiresGateRecord, false);
  }
});

test("fix-r2-c CD-5 不变量：全部转移表中凡 requiredRedCategory 非空的 gated 行 evidenceResult 必为 判红（生成期 fail-fast 的落盘结果断言）", () => {
  const machines = ["delivery", "requirement", "design", "requirement-item", "impl-record", "case", "assertion-change"];
  let checked = 0;
  for (const machine of machines) {
    for (const rule of rulesOf(machine)) {
      if (rule.requiredRedCategory === undefined) continue;
      checked += 1;
      assert.equal(rule.evidenceResult, "判红", machine + " 事件 " + JSON.stringify(rule.event) + " 带类别却非判红极性");
      assert.equal(rule.requiresGateRecord, true, "requiredRedCategory 行必为 gated");
    }
  }
  assert.ok(checked >= 20, "带类别行基数（防扫描空转）：" + String(checked));
  // 对照：正向行极性未被波及
  const green = deliveryTable.rules.find((rule) => rule.event === "概要设计检查已通过（符合候选集非空）·待裁决需求已处置");
  if (green === undefined) throw new Error("对照行缺失：概要设计检查已通过行不在 delivery 表");
  assert.equal(green.evidenceResult, "通过");
  assert.equal(green.requiredRedCategory, undefined);
});

