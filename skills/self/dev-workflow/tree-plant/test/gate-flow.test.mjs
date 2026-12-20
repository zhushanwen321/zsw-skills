// 门禁流程级回归（修剪修复）：runCliEntry 进程内驱动真实临时仓（git fixture），逐条 must-fix 一条
// 防回归断言——F1/F2/F8/F10/F12/G2-05/G2-06/G2-08/G3-01/G3-02/G3-03/G3-04/G3-10。
// 临时目录纪律：全部 mkdtemp 经 mkTemp 注册，测试自身 finally 清理 + 文件级 after() 兜底清扫
// （断言崩溃也不泄漏）；fixture 仓从模板 cpSync 复用，只在内容有覆盖时补一次 commit（耗时纪律）。
// 等待参数取最小可行值：能证明目标行为的最小 sleep / 超时。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { renderDeliveryMarkdown, runCliEntry, scopeProblems, shellQuotePath } from "../cli/gate.mjs";

// ---------- 临时目录纪律（防泄漏） ----------

const TEMP = new Set();
const KEEP = new Set();
const mkTemp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  TEMP.add(d);
  return d;
};
const mkKeep = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  KEEP.add(d);
  return d;
};
const cleanup = (...dirs) => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
    TEMP.delete(d);
  }
};
after(() => {
  for (const d of [...TEMP]) {
    rmSync(d, { recursive: true, force: true });
    TEMP.delete(d);
  }
  // 缓存源（模板/变体）最后删：全部测试跑完前都要可 cpSync
  for (const d of [...KEEP]) {
    rmSync(d, { recursive: true, force: true });
    KEEP.delete(d);
  }
});

// ---------- fixture ----------

const LAYERS_CORE = ({ lockedGlobs = "[]" } = {}) => `export const layers = [
  [{ id: "n1", goal: "契约" }],
  [{ id: "n2", goal: "承接 n1" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = ${lockedGlobs};
export const sourceRefs = [];
`;

const LAYERS_FULL = `export const layers = [
  [{ id: "n1", goal: "契约" }],
  [{ id: "n2", goal: "承接 n1" }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = ["design/**"];
export const sourceRefs = [];
`;

const testsOf = (cases) => `export const testGlobs = ["test/**"];
export const cases = [
${cases}
];
`;

const TRIVIAL_CASE = (id, cmd, extra = "") =>
  `  { id: "${id}", 命令: ${JSON.stringify(cmd)}, 上限wall: 5000, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk"${extra} },`;

// 模板仓一次构建；同覆盖内容的 fixture 复用缓存（cpSync 复制，不再起 git 子进程轮）
let TEMPLATE = null;
const VARIANT_CACHE = new Map();
function ensureTemplate() {
  if (TEMPLATE !== null) return TEMPLATE;
  const t = mkKeep("tp-dev-flow-tpl-");
  execFileSync("git", ["init", "-q"], { cwd: t });
  mkdirSync(join(t, "spec"), { recursive: true });
  mkdirSync(join(t, "src"), { recursive: true });
  mkdirSync(join(t, "test"), { recursive: true });
  writeFileSync(join(t, "spec", "layers.mjs"), LAYERS_CORE());
  writeFileSync(join(t, "spec", "tests.mjs"), testsOf(TRIVIAL_CASE("C1", "true")));
  writeFileSync(join(t, "src", "lib.mjs"), "export const x = 1;\n");
  writeFileSync(join(t, "test", "a.test.mjs"), "import assert from 'node:assert/strict';\n");
  execFileSync("git", ["add", "-A"], { cwd: t });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: t, timeout: 20000 });
  TEMPLATE = t;
  return t;
}

function makeRepo({ layers, tests, ignored = [], committed = {} } = {}) {
  const key = JSON.stringify({ layers, tests, ignored, committed });
  const root = mkTemp("tp-dev-flow-");
  const cached = VARIANT_CACHE.get(key);
  if (cached !== undefined) {
    cpSync(cached, root, { recursive: true });
    return root;
  }
  cpSync(ensureTemplate(), root, { recursive: true });
  let dirty = false;
  if (layers !== undefined) { writeFileSync(join(root, "spec", "layers.mjs"), layers); dirty = true; }
  if (tests !== undefined) { writeFileSync(join(root, "spec", "tests.mjs"), tests); dirty = true; }
  for (const [rel, content] of Object.entries(committed)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
    dirty = true;
  }
  if (ignored.length > 0) { writeFileSync(join(root, ".gitignore"), `${ignored.join("\n")}\n`); dirty = true; }
  if (dirty) {
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fixture"], { cwd: root, timeout: 20000 });
  }
  // 干净变体入 KEEP 缓存（源在全部测试完成前保持可复制；测试自己拿到的 root 是独立副本，随便改）
  const keep = mkKeep("tp-dev-flow-keep-");
  cpSync(root, keep, { recursive: true });
  VARIANT_CACHE.set(key, keep);
  return root;
}

function makeRunDir({ config, goalAttack = "degraded" } = {}) {
  const runDir = mkTemp("tp-dev-flow-run-");
  writeFileSync(join(runDir, "tree-plant.json"), JSON.stringify({
    specVersion: 1,
    flowTier: "core",
    subagentRoles: { deepReview: "mid-glm" },
    testCommand: "true",
    ...(config ?? {}),
  }));
  mkdirSync(join(runDir, "run"), { recursive: true });
  writeFileSync(join(runDir, "run", "intent.json"), JSON.stringify({
    version: 1,
    session: { id: "s1" },
    messages: [{ id: "intent-01", turn: 1, text: "用户原话" }],
  }));
  // 节点目标攻击：fixture 默认以降级登记覆盖（fixture 未派攻击，检查接线由专项测试控制）
  if (goalAttack === "degraded") {
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([{ node: "d1", reason: "流程级 fixture 未派发攻击（登记覆盖检查接线）" }]));
  } else if (goalAttack === "badDegraded") {
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([{ node: "d1" }]));
  }
  return runDir;
}

async function gate(argv, { cwd, runDir, stdout = [], stderr = [], env } = {}) {
  const code = await runCliEntry({
    argv: ["--run-dir", runDir, "--cwd", cwd, ...argv],
    cwd,
    env: env ?? { ...process.env, TP_HOME: "", TP_RUN: "" },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr, text: stdout.join("\n") + stderr.join("\n") };
}

// ---------- F10：status 只读不创建目录 ----------

test("F10：status 契约只读——不存在的运行目录不被创建", async () => {
  const probe = mkTemp("tp-dev-flow-");
  const target = join(probe, "fresh-run");
  const { code } = await gate(["status"], { cwd: probe, runDir: target });
  assert.equal(code, 0);
  assert.equal(existsSync(join(target, "run")), false, "status 不得创建 run/ 目录");
});

// ---------- G3-10：运行名/枝名长度上界 ----------

test("G3-10：超长运行名给可操作红（不撞 ENAMETOOLONG 崩溃堆栈）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  const holder = mkTemp("tp-dev-flow-");
  try {
    const stderr = [];
    const code = await runCliEntry({
      argv: ["--run", "a".repeat(300), "--cwd", root, "root"],
      cwd: root,
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    });
    assert.equal(code, 1);
    const text = stderr.join("\n");
    assert.match(text, /过长/, `须点名长度：${text.slice(0, 200)}`);
    assert.ok(!text.includes("ENAMETOOLONG"), "不得以 ENAMETOOLONG 堆栈暴露");
    assert.ok(!/\n\s+at /.test(text), "不得有未处理异常堆栈");
  } finally {
    cleanup(root, runDir, holder);
  }
});

// ---------- F1：ABORTED 在途复查 ----------

test("F1：运行中写入 ABORTED → 在途命令不再写终态记录，红项与中止信息出声", async () => {
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "sleep 0.15")) });
  const runDir = makeRunDir();
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 0, `root 须绿：${r0.text.slice(0, 300)}`);
    const p = gate(["trunk"], { cwd: root, runDir });
    setTimeout(() => writeFileSync(join(runDir, "run", "ABORTED"), "宿主中止"), 50);
    const { code, stderr } = await p;
    assert.equal(code, 1);
    const text = stderr.join("\n");
    assert.match(text, /运行已中止/, `须出声中止：${text.slice(0, 300)}`);
    assert.equal(existsSync(join(runDir, "run", "trunk.json")), false, "中止后不得写终态记录");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- F2：finish 终态前复查 ----------

test("F2：case 在终态前留下未提交改动 → 终态前复查红，delivered 不落盘", async () => {
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "touch src/mid-finish.txt")) });
  const runDir = makeRunDir();
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 0, `root 须绿：${r0.text.slice(0, 400)}`);
    const r1 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r1.code, 1, `finish 须被终态前复查拦下：${r1.text.slice(0, 400)}`);
    assert.match(r1.text, /终态前复查/, "须点名终态前复查");
    const delivery = readFileSync(join(runDir, "run", "delivery.md"), "utf8");
    assert.match(delivery, /终态：blocked-needs-user/, "红 finish 的终态文件必须是 blocked-needs-user（F9）");
    assert.ok(!delivery.includes("finish 通过时写入"), "blocked 形态不冒充 delivered 完成证明");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G2-05：独占双向语义 ----------

test("G2-05：独占 case 运行期普通 case 不启动（并发 ≥2 时独占声明完整生效）", async () => {
  const root = makeRepo({
    tests: testsOf(
      `  { id: "E", 命令: "touch flagE; sleep 0.15; rm flagE", 前置: "独占", 上限wall: 5000, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n` +
      `  { id: "N", 命令: "n=0; while [ $n -lt 10 ]; do test -e flagE && exit 7; sleep 0.02; n=$((n+1)); done", 上限wall: 5000, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`,
    ),
  });
  const runDir = makeRunDir({ config: { caseConcurrency: 2 } });
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    const r = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r.code, 0, "trunk 诊断阶段照常完成");
    // 判别点 = N 的 verdict：变异删除对称检查时 N 与独占 E 重叠、在 flagE 存在窗内轮询必见 flagE（exit 7）
    assert.ok(r.text.includes("✓ trunk N"), `N 须以通过态落地（独占运行期不得启动）：${r.text.slice(0, 400)}`);
    assert.ok(!r.text.includes("✗ trunk N"), "N 不得出现失败 verdict");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G2-06：pruneInputHash 双侧排序统一 ----------

test("G2-06：full 流程大小写混排攻击记录名 → prune 后 finish 不误判证据过期", async () => {
  const root = makeRepo({
    layers: LAYERS_FULL,
    tests: testsOf(`  { id: "C1", 命令: "true", 上限wall: 100, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`),
    committed: { "design/locked.md": "# 设计锁定\n" },
  });
  const runDir = makeRunDir({ config: { flowTier: "full" } });
  try {
    writeFileSync(join(runDir, "run", "prune-findings.json"), "[]");
    mkdirSync(join(runDir, "run", "reviews"), { recursive: true });
    // 大写在前的小写文件名：码元序 B < a，ICU localeCompare 相反——修复前两侧各排各的必分裂
    writeFileSync(join(runDir, "run", "reviews", "B-attack.md"), "# 攻击记录 B\n判定：符合\n");
    writeFileSync(join(runDir, "run", "reviews", "a-record.md"), "# 攻击记录 a\n判定：符合\n");
    // full 两刀协议：d1 与 finish 节点攻击均以降级登记覆盖（本测试对象是排序分裂，非攻击记录）
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([
      { node: "d1", reason: "流程级 fixture 未派发攻击" },
      { node: "finish", reason: "流程级 fixture 未派发攻击" },
    ]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    const rp = await gate(["prune"], { cwd: root, runDir });
    assert.equal(rp.code, 0, `prune 须绿：${rp.text.slice(0, 400)}`);
    const rf = await gate(["finish"], { cwd: root, runDir });
    assert.equal(rf.code, 0, `finish 须绿（pruneInputHash 两侧同序）：${rf.text.slice(0, 400)}`);
    assert.ok(!rf.text.includes("证据已过期"), "不得误判 prune 证据过期");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G2-08：进程内交错驱动双 runCliEntry ----------

test("G2-08：进程内交错驱动两个 runCliEntry——cwd/记录/输出各归各，不串扰", async () => {
  const repoA = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "sleep 0.12")) });
  const repoB = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "sleep 0.12")) });
  const runA = makeRunDir();
  const runB = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: repoA, runDir: runA })).code, 0, "A root 须绿");
    assert.equal((await gate(["root"], { cwd: repoB, runDir: runB })).code, 0, "B root 须绿");
    const outA = [];
    const outB = [];
    const [ra, rb] = await Promise.all([
      runCliEntry({ argv: ["--run-dir", runA, "--cwd", repoA, "trunk"], cwd: repoA, stdout: (l) => outA.push(l), stderr: (l) => outA.push(l) }),
      runCliEntry({ argv: ["--run-dir", runB, "--cwd", repoB, "trunk"], cwd: repoB, stdout: (l) => outB.push(l), stderr: (l) => outB.push(l) }),
    ]);
    assert.equal(ra, 0, `A trunk 须绿：${outA.join("\n").slice(0, 300)}`);
    assert.equal(rb, 0, `B trunk 须绿：${outB.join("\n").slice(0, 300)}`);
    const trunkA = JSON.parse(readFileSync(join(runA, "run", "trunk.json"), "utf8"));
    const trunkB = JSON.parse(readFileSync(join(runB, "run", "trunk.json"), "utf8"));
    assert.equal(trunkA.runDir, runA, "A 的记录写进 A 的运行目录");
    assert.equal(trunkB.runDir, runB, "B 的记录写进 B 的运行目录");
    assert.ok(outA.join("\n").includes("trunk 通过"), "A 的输出通道收到 A 的结果");
    assert.ok(outB.join("\n").includes("trunk 通过"), "B 的输出通道收到 B 的结果");
  } finally {
    cleanup(repoA, repoB, runA, runB);
  }
});

// ---------- F8：豁免证据链接核验（门禁接线） ----------

test("F8：豁免链接证据核验接线——记录不在场/不含 case id 时 finish 红（证据链接无效），补记录后绿", async () => {
  const root = makeRepo({
    tests: testsOf(`  { id: "S1", 命令: "true", 上限wall: 1500, 上限cpu: "unknown", 超时: 30000, 豁免证据链接: "run/reviews/S1-attack.md", 关联层: "trunk" },\n`),
  });
  const runDir = makeRunDir();
  try {
    mkdirSync(join(runDir, "run", "reviews"), { recursive: true });
    // 指纹与登记一致、记录文件在场但不含 case id——锚点不成立（文案里不出现 S1）
    writeFileSync(join(runDir, "run", "reviews", "S1-attack.md"), "# 另一案件的攻击记录（与此案无关）\n");
    const { fingerprintExemption } = await import("../lib/slow-tests.mjs");
    const caseRow = { id: "S1", 命令: "true", 上限wall: 1500, 上限cpu: "unknown" };
    writeFileSync(join(runDir, "run", "exemptions.json"), JSON.stringify([{ id: "S1", fingerprint: fingerprintExemption(caseRow) }]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    const r1 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r1.code, 1, "链接文件不含 case id = 证据不可采信，finish 终裁红");
    const finishBody = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(finishBody.report.attack.queue[0]?.kind, "证据链接无效", `队列条目类目：${JSON.stringify(finishBody.report.attack.queue)}`);
    // 补上含 case id 的攻击记录 → 证据成立，队列清空
    writeFileSync(join(runDir, "run", "reviews", "S1-attack.md"), "# S1 慢测试攻击记录\n判定：符合\n");
    const r2 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r2.code, 0, `补齐含 case id 的记录后须绿：${r2.text.slice(0, 400)}`);
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G3-01：symlink→FIFO 红出声不挂死 ----------

test("G3-01：任务范围 symlink→FIFO → root 快速红出声（不挂死不无输出）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  let watchdog = null;
  try {
    execFileSync("mkfifo", [join(root, "fifo-p")], { timeout: 5000 });
    symlinkSync("../fifo-p", join(root, "src", "lib.js"));
    const t0 = Date.now();
    const { code, stderr } = await Promise.race([
      gate(["root"], { cwd: root, runDir }),
      new Promise((_, rej) => { watchdog = setTimeout(() => rej(new Error("G3-01 回归：root 挂死（FIFO 被打开）")), 15000); }),
    ]);
    assert.ok(Date.now() - t0 < 14000, "root 须快速返回");
    assert.equal(code, 1);
    assert.match(stderr.join("\n"), /读取失败|非常规文件/, `FIFO 读取须红出声：${stderr.join("\n").slice(0, 300)}`);
  } finally {
    if (watchdog !== null) clearTimeout(watchdog);
    cleanup(root, runDir);
  }
});

// ---------- G3-02：写降级（先汇报后写盘，无堆栈崩溃） ----------

test("G3-02：run 目录只读 + 阶段红 → 红项清单照常打印，记录写失败给可操作回执，无堆栈崩溃", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 0);
    chmodSync(join(runDir, "run"), 0o555);
    // 制造阶段红：root 后改动冻结的规格文件（骨架漂移红）
    writeFileSync(join(root, "spec", "layers.mjs"), readFileSync(join(root, "spec", "layers.mjs"), "utf8") + "\n// drift\n");
    const { code, stderr, text } = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(code, 1);
    assert.match(text, /trunk 不通过/, `红项清单须先行打印：${text.slice(0, 500)}`);
    assert.match(text, /骨架已变/, "红项内容须在场");
    assert.match(text, /落盘 失败/, "记录写失败须有回执");
    assert.ok(!/ReferenceError|TypeError/.test(text), "不得以未处理异常堆栈暴露");
    assert.ok(!/\n\s+at /.test(stderr.join("\n")), "无堆栈行");
  } finally {
    chmodSync(join(runDir, "run"), 0o755);
    cleanup(root, runDir);
  }
});

// ---------- G3-03 + F3：基线信封 + 红 root 不刷新基线 ----------

test("G3-03：篡改 run/comment-baseline.json 预埋指纹 → trunk 红出声（信封校验拒绝）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0);
    const blFile = join(runDir, "run", "comment-baseline.json");
    const bl = JSON.parse(readFileSync(blFile, "utf8"));
    const { fingerprintCommentText } = await import("../lib/comment-baseline.mjs");
    writeFileSync(join(root, "src", "lib.mjs"), "export const x = 1; // 偷加的注释\n");
    bl.files[0].comments.push({ line: 1, endLine: 1, kind: "line", text: "偷加的注释", fingerprint: fingerprintCommentText("偷加的注释") });
    writeFileSync(blFile, JSON.stringify(bl, null, 2));
    const { code, text } = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(code, 1, "篡改基线必须被拒");
    assert.match(text, /comment-baseline\.json 内容哈希不符/, text.slice(0, 300));
  } finally {
    cleanup(root, runDir);
  }
});

test("F3：root 判红时不刷新注释基线与视图（新注释不被红 root 吸收，core finish 无洗白链）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0);
    const blFile = join(runDir, "run", "comment-baseline.json");
    const before = readFileSync(blFile, "utf8");
    // 制造 root 红：范围外新增未跟踪文件
    writeFileSync(join(root, "stray.txt"), "stray");
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1, "越范围 root 须红");
    assert.match(r1.text, /改动越出任务根/);
    assert.equal(readFileSync(blFile, "utf8"), before, "红 root 不得刷新基线");
    // 清理后 root 恢复绿，基线才被重写
    rmSync(join(root, "stray.txt"), { force: true });
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0);
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G3-04：路径别名（5a 符号链接、5c 大小写） ----------

test("G3-04 5a：改动清单含符号链接 → root 红点名（链接可引写入到范围外）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  try {
    symlinkSync("/etc/hosts", join(root, "src", "link.txt"));
    const { code, text } = await gate(["root"], { cwd: root, runDir });
    assert.equal(code, 1);
    assert.match(text, /符号链接/, text.slice(0, 300));
  } finally {
    cleanup(root, runDir);
  }
});

test("G3-04 5c：禁改路径段级不区分大小写匹配（大小写不敏感卷上改写大小写也拦截）", () => {
  const problems = scopeProblems({
    changed: ["src/a.mjs", "Vendor/x"],
    taskRoots: ["src/"],
    forbiddenPaths: ["vendor/"],
    specDir: "spec",
  });
  assert.equal(problems.filter((p) => p.includes("禁改路径：Vendor/x")).length, 1, `大小写改写须命中禁改：${problems.join("；")}`);
  assert.equal(problems.filter((p) => p.includes("越出任务根：Vendor/x")).length, 1, "白名单仍严格匹配（越界照报）");
});

// ---------- F12：锁定 glob 的忽略漂移 ----------

test("F12：锁定 glob 命中被 .gitignore 排除的文件 → root 红点名（冻结不静默缺角）", async () => {
  const root = makeRepo({
    layers: LAYERS_CORE({ lockedGlobs: '["design/**"]' }),
    committed: { "design/locked.md": "# 锁定\n" },
    ignored: ["design/ignored.md"],
  });
  writeFileSync(join(root, "design", "ignored.md"), "被忽略的锁定文件\n");
  const runDir = makeRunDir();
  try {
    const { code, text } = await gate(["root"], { cwd: root, runDir });
    assert.equal(code, 1);
    assert.match(text, /被 \.gitignore 排除/, text.slice(0, 400));
    assert.match(text, /design\/ignored\.md/, "须点名被排除的文件");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- F6：单引号转义（函数级 + sh 实证） ----------

test("F6：shellQuotePath 对含单引号路径生成安全包裹，sh -c 不再逃逸（往返保真）", () => {
  const evil = "x'; touch /tmp/tp-dev-f6-escape; echo '";
  const quoted = shellQuotePath(evil);
  const roundtrip = execFileSync("sh", ["-c", `printf "%s" ${quoted}`], { encoding: "utf8", timeout: 5000 });
  assert.equal(roundtrip, evil, `转义包裹后经 sh 传输须保真，实测 ${JSON.stringify(roundtrip)}`);
  execFileSync("sh", ["-c", `rm -f /tmp/tp-dev-f6-escape; echo ${quoted}`], { timeout: 5000 });
  assert.equal(existsSync("/tmp/tp-dev-f6-escape"), false, "路径单引号不得再造成 shell 逃逸");
});

// ---------- F5 / F9：delivery.md 转义与两值终态 ----------

test("F5：case id 含竖线/换行不撑爆判定表列；reasons 压平", () => {
  const report = { cases: [{ id: "C1 | 通过 | 0 | 99999", ok: true, wallMs: 5, cpuMs: 1, 上限wall: 100, reasons: ["红理由一\n## 伪造标题"] }] };
  const md = renderDeliveryMarkdown(report);
  const row = md.split("\n").find((l) => l.startsWith("| C1"));
  const unescaped = (row.match(/(^|[^\\])\|/g) ?? []).length;
  assert.equal(unescaped, 6, `未转义竖线数须等于表列数 6，实际行：${row}`);
  assert.ok(!md.split("\n").some((l) => l.trim() === "## 伪造标题"), "reasons 换行压平");
});

test("F9：finish 未通过形态产出 blocked-needs-user 终态文件（红项清单内嵌，重跑刷新）", () => {
  const blocked = renderDeliveryMarkdown({ cases: [] }, { pass: false, problems: ["红项 A", "红项 B"] });
  assert.match(blocked, /终态：blocked-needs-user/);
  assert.match(blocked, /- 红项 A/);
  assert.match(blocked, /红项清单/);
  assert.ok(!blocked.includes("完成证明（程序生成——finish 通过时写入"), "blocked 形态不冒充完成证明");
  const ok = renderDeliveryMarkdown({ cases: [] }, { pass: true, problems: [] });
  assert.match(ok, /终态：delivered/);
});

// ---------- 登记契约（G3-04 五形态 / G3-05 / G3-11 / G3-12 / G3-14 / F11 / F9 文档防回退） ----------

test("登记契约：SKILL.md 路径别名矩阵、存储根重定向后果、零网络不声明、敏感内容不做、caseRunner 拒绝、终态两值", () => {
  const skill = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /路径别名与范围核对边界/, "G3-04 五形态登记在场");
  assert.match(skill, /symlink 指向范围外/, "G3-04 5a 登记");
  assert.match(skill, /大小写不敏感卷/, "G3-04 5c 登记");
  assert.match(skill, /git worktree 同库多开/, "G3-04 5d 登记");
  assert.match(skill, /TP_HOME.*基址/, "G3-05 重定向接口登记");
  assert.match(skill, /互不可见/, "G3-05 迁移后果登记");
  assert.match(skill, /不声明为门禁目标/, "G3-11 零网络取舍登记");
  assert.match(skill, /不做密钥拦截/, "G3-12 敏感内容显式不做登记");
  assert.match(skill, /0644/, "G3-14 权限位取舍登记");
  assert.match(skill, /caseRunner.*未接线/, "F11 caseRunner 拒绝声明");
  assert.match(skill, /blocked-needs-user/, "F9 终态两值声明");
});

// ---------- G3-07：不在场/不可读分口回执 ----------

test("G3-07：运行配置不在场报「不存在」、目录占位报「不可读」，现象段与恢复指引分口", async () => {
  const root = makeRepo();
  const runDir = mkTemp("tp-dev-flow-run-");
  try {
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /运行配置不存在/, `不在场文案：${r1.text.slice(0, 200)}`);
    // 目录占位（EISDIR）：文件明明在场，文案须改报不可读，指引不再指向「建立运行配置」
    rmSync(join(runDir, "tree-plant.json"), { force: true });
    mkdirSync(join(runDir, "tree-plant.json"));
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /运行配置不可读/, `不可读文案：${r2.text.slice(0, 200)}`);
    assert.ok(!r2.text.includes("运行配置不存在"), "不可读不得冒充不存在（G3-07 现象段失真回归）");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- 第四轮：规则 11 攻击记录接线 / writes 认领 / blocked 透传 ----------

const GA_FULL_REPORT = (ids) => `# D1 节点目标攻击

## 1. 用户消息逐字引用
${ids.map((i) => `- [${i}] 用户原话（逐字）`).join("\n")}

## 2. 用户目标独立复述
承接上节原话的独立复述。

## 3. 交付物逐项覆盖判定
覆盖判定：目标全部有落点。

### 删减复核
| 编号 | 判定 | 理由 |
| --- | --- | --- |
| F1 | 支持 | 用户原话依据：范围决定可追到原话 |

## 4. 你会提出的问题
一条能拦下的提问。

## 5. 局限申报
读过节点之后的会话内容已逐条写明。

判定：符合
`;

test("规则11接线：D1 记录缺失/不完整→红，完整报告→绿，degraded 登记→过，结构错→红", async () => {
  const root = makeRepo();
  const runDir = makeRunDir({ goalAttack: "none" });
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 1);
    assert.match(r0.text, /D1 节点攻击记录不在场/, r0.text.slice(0, 300));
    // 记录在场但缺判定行 → 红（五节齐全也不放行）
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT(["intent-01"]).replace(/^判定：符合$/m, "").trimEnd() + "\n");
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /机器可读判定行/, r1.text.slice(0, 300));
    // 完整报告（五节+判定行+删减复核子表+intent 消息覆盖）→ 绿
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT(["intent-01"]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "完整 D1 记录须放行");
    // 删减复核子表判定值域：非法判定 → 红
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT(["intent-01"]).replace("| 支持 |", "| 同意 |"));
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /支持 \/ 反对 \/ 待核实|三选一/, r2.text.slice(0, 300));
    // session 对账（#4 截断 fail-closed）：登记 session 后，truncated=true 的残缺清单必须红（顶层与 details 两形态）
    const uuidA = "a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const uuidB = "b2c3d4e5-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
    const sessionOut = (truncatedWhere, count, shown) => {
      const items = Array.from({ length: shown }, (_, i) => ({ turn: i + 1, text: `原话${i + 1} <!-- taiji:msg:${i === 0 ? uuidA : uuidB} -->` }));
      const details = { count, items };
      if (truncatedWhere === "details") details.truncated = true;
      const body = { details };
      if (truncatedWhere === "top") body.truncated = true;
      return body;
    };
    const sessionFile = join(runDir, "session-out.json");
    writeFileSync(sessionFile, JSON.stringify(sessionOut("none", 2, 2)));
    writeFileSync(join(runDir, "tree-plant.json"), JSON.stringify({
      specVersion: 1, flowTier: "core", subagentRoles: { deepReview: "mid-glm" }, testCommand: "true",
      session: { id: "s1", cmd: `cat ${sessionFile} # {id}` },
    }));
    // 报告未引用任何消息 id → 红
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), "# D1 节点目标攻击\n\n用户消息：略\n\n独立复述：略\n\n覆盖判定：略\n\n### 删减复核\n| 编号 | 判定 | 理由 |\n| --- | --- | --- |\n| F1 | 支持 | 用户原话依据 |\n\n提出的问题：略\n\n局限：略\n\n判定：符合\n");
    const rS0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(rS0.code, 1);
    assert.match(rS0.text, /未引用任何用户消息 id/, rS0.text.slice(0, 400));
    // 全覆盖 → 绿
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT([]) + `\n消息 id：${uuidA} ${uuidB}\n`);
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "session 对账全覆盖须放行");
    // 截断 fail-closed：顶层 truncated → 红
    writeFileSync(sessionFile, JSON.stringify(sessionOut("top", 17, 1)));
    const rS1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(rS1.code, 1);
    assert.match(rS1.text, /会话读取输出被截断/, rS1.text.slice(0, 400));
    assert.match(rS1.text, /count=17 而本清单仅 1 条/, "点名残缺幅度");
    assert.match(rS1.text, /--turns 分段|残缺清单出绿/, "指引分段或换读取形态");
    // details 内 truncated → 同样红
    writeFileSync(sessionFile, JSON.stringify(sessionOut("details", 17, 1)));
    const rS2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(rS2.code, 1);
    assert.match(rS2.text, /会话读取输出被截断/, rS2.text.slice(0, 400));
    // 覆盖缺漏（截断之外）：清单 2 条报告只引 1 条 → 红
    writeFileSync(sessionFile, JSON.stringify(sessionOut("none", 2, 2)));
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT([]) + `\n消息 id：${uuidA}\n`);
    const rS3 = await gate(["root"], { cwd: root, runDir });
    assert.equal(rS3.code, 1);
    assert.match(rS3.text, /用户消息覆盖不全/, rS3.text.slice(0, 400));
    // degraded 合法登记 → 过（已声明的未执行不红）
    rmSync(join(runDir, "run", "goal-attack-d1.md"), { force: true });
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([{ node: "d1", reason: "环境无会话读取工具" }]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "合法降级登记须放行");
    // 结构错 → 红
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([{ node: "d1" }]));
    const r4 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r4.code, 1);
    assert.match(r4.text, /每条登记须/, r4.text.slice(0, 300));
  } finally {
    cleanup(root, runDir);
  }
});

test("规则11接线：core 档位 trunk 兜底核 d1；full finish 缺 finish 节点记录→红、degraded 登记→绿", async () => {
  // core：无 degraded 无记录时 trunk 兜底红
  const rootA = makeRepo();
  const runA = makeRunDir({ goalAttack: "none" });
  try {
    // 先绕过 root 的攻击核对：root 记录由带 degraded 的双 run 生成后复制过来，让 trunk 面对无登记环境
    const runSeed = makeRunDir({ goalAttack: "degraded" });
    await gate(["root"], { cwd: rootA, runDir: runSeed });
    for (const f of ["root.json", "comment-baseline.json", "intent.json"]) {
      const src = join(runSeed, "run", f);
      if (existsSync(src)) writeFileSync(join(runA, "run", f), readFileSync(src, "utf8"));
      mkdirSync(dirname(join(runA, "run", f)), { recursive: true });
    }
    // runA 无 degraded：trunk 兜底核 d1 应红
    const r = await gate(["trunk"], { cwd: rootA, runDir: runA });
    assert.equal(r.code, 1);
    assert.match(r.text, /D1 节点攻击记录不在场/, r.text.slice(0, 300));
  } finally {
    cleanup(rootA, runA);
  }
  // full：finish 节点记录缺失 → finish 红；degraded 登记补上 → finish 绿
  const root = makeRepo({
    layers: LAYERS_FULL,
    tests: testsOf(`  { id: "C1", 命令: "true", 上限wall: 100, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`),
    committed: { "design/locked.md": "# 设计锁定\n" },
  });
  const runDir = makeRunDir({ config: { flowTier: "full" } });
  try {
    writeFileSync(join(runDir, "run", "prune-findings.json"), "[]");
    mkdirSync(join(runDir, "run", "reviews"), { recursive: true });
    writeFileSync(join(runDir, "run", "reviews", "B-attack.md"), "# 攻击记录 B\n判定：符合\n");
    writeFileSync(join(runDir, "run", "reviews", "a-record.md"), "# 攻击记录 a\n判定：符合\n");
    // 先只登记 d1（finish 节点无记录无登记）→ root/prune 绿 → finish 必红（full 两刀协议缺第二刀）
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([
      { node: "d1", reason: "流程级 fixture 未派发攻击" },
    ]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    assert.equal((await gate(["prune"], { cwd: root, runDir })).code, 0, "prune 须绿");
    const rf = await gate(["finish"], { cwd: root, runDir });
    assert.equal(rf.code, 1, `finish 节点缺失须红：${rf.text.slice(0, 400)}`);
    assert.match(rf.text, /finish 节点攻击记录不在场/, rf.text.slice(0, 400));
    // finish 节点 degraded 登记 → finish 绿（core 单刀 / full 两刀协议）
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([
      { node: "d1", reason: "流程级 fixture 未派发攻击" },
      { node: "finish", reason: "流程级 fixture 未派发攻击" },
    ]));
    assert.equal((await gate(["finish"], { cwd: root, runDir })).code, 0, "finish 节点降级登记后 finish 须绿");
    const body = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(body.goalAttack?.finish, "degraded", "降级状态须写进 finish 记录（不与已执行同形）");
  } finally {
    cleanup(root, runDir);
  }
});

test("writes 认领：节点声明 writes 后，无认领的任务根改动→红点名；命中认领集与 specDir→不红", async () => {
  const root = makeRepo({
    layers: `export const layers = [
  [{ id: "n1", goal: "契约", writes: ["src/contract/**"] }],
  [{ id: "n2", goal: "承接 n1", writes: ["src/impl/**"] }],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = [];
export const lockedGlobs = [];
export const sourceRefs = [];
`,
  });
  const runDir = makeRunDir();
  try {
    mkdirSync(join(root, "src", "other"), { recursive: true });
    writeFileSync(join(root, "src", "other", "rogue.js"), "越界改动\n");
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /改动无节点认领：src\/other\/rogue\.js/, r1.text.slice(0, 400));
    // 改到认领集内 → 不红
    rmSync(join(root, "src", "other", "rogue.js"));
    mkdirSync(join(root, "src", "contract"), { recursive: true });
    writeFileSync(join(root, "src", "contract", "api.ts"), "export {}\n");
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "认领集内改动须放行");
    rmSync(join(root, "src", "contract", "api.ts"));
    // specDir 改动不参与认领核对
    writeFileSync(join(root, "spec", "notes.tmp"), "x\n");
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.ok(!r2.text.includes("无节点认领"), "specDir 改动不走认领核对");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- 第六轮：伴生 JSON 对表主路径 / prune-attacks 对表 / terminal 权威与 inputs[] ----------

test("对账主路径：伴生 JSON 集合对表 + quote 逐字对照（正例绿、quote 不一致/缺引用/快照外/判定不一致红）", async () => {
  const root = makeRepo();
  const runDir = makeRunDir({ goalAttack: "none" });
  try {
    const goodJson = {
      node: "d1",
      verdict: "符合",
      messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }],
      reductionReview: [{ id: "F1", verdict: "支持", reason: "用户原话依据：范围决定可追到原话" }],
      readAfterNode: [],
    };
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), "# D1 节点目标攻击\n\n判定：符合\n");
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify(goodJson));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "json 主路径正例（对表 + quote 逐字一致）须放行");

    // quote 与原文不符（改一字）→ 红指认
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({ ...goodJson, messages: [{ id: "intent-01", turn: 1, quote: "用户原话（改一字）" }] }));
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /引用与原文不符：intent-01/, r1.text.slice(0, 400));

    // 缺消息引用 → 红点名
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({ ...goodJson, messages: [] }));
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /对账缺消息引用/, r2.text.slice(0, 400));

    // 引用快照外消息 → 红（快照冻结后新增须重新导出并重跑攻击）
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({ ...goodJson, messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }, { id: "intent-09", turn: 9, quote: "快照外" }] }));
    const r3 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r3.code, 1);
    assert.match(r3.text, /引用了快照外消息：intent-09/, r3.text.slice(0, 400));

    // md 判定行与 json verdict 不一致 → 红（json 权威）
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify(goodJson));
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), "# D1 节点目标攻击\n\n判定：不符合\n");
    const r4 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r4.code, 1);
    assert.match(r4.text, /判定不一致/, r4.text.slice(0, 400));
    // 叙述 md 缺失 → 红（叙述仍须写 md 供人读）
    rmSync(join(runDir, "run", "goal-attack-d1.md"), { force: true });
    const r5 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r5.code, 1);
    assert.match(r5.text, /叙述报告不在场/, r5.text.slice(0, 400));

    // json schema：verdict 非法 / d1 缺 reductionReview → 红
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({ ...goodJson, verdict: "没问题" }));
    const r6 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r6.code, 1);
    assert.match(r6.text, /verdict「"没问题"」非法/, r6.text.slice(0, 400));
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({ node: "d1", verdict: "符合", messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }] }));
    const r7 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r7.code, 1);
    assert.match(r7.text, /缺 reductionReview 数组/, r7.text.slice(0, 400));
  } finally {
    cleanup(root, runDir);
  }
});

test("对账主路径 finish 联动：goalAttack.coverage 进 finish.json；terminal 权威（pass 派生）与 inputs[]", async () => {
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "true", "").replace("上限wall: 5000", "上限wall: 100")) });
  const runDir = makeRunDir({ goalAttack: "none" });
  try {
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), "# D1 节点目标攻击\n\n判定：符合\n");
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify({
      node: "d1", verdict: "符合",
      messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }],
      reductionReview: [], readAfterNode: [],
    }));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0);
    const r = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r.code, 0, `finish 须绿：${r.text.slice(0, 400)}`);
    const body = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(body.terminal, "delivered");
    assert.equal(body.pass, true, "pass 由 terminal 派生（单一写点）");
    assert.equal(body.goalAttack.d1, "record");
    assert.deepEqual(body.goalAttack.d1Coverage, { expected: 1, covered: 1 }, "coverage 进 finish 记录");
    assert.ok(Array.isArray(body.inputs) && body.inputs.some((x) => x.file === "run/root.json" && /^[0-9a-f]{64}$/.test(x.sha256)), "inputs[] 逐文件 sha256");
    // 完成证明去落盘（决定一）：delivered 不落 md，人读视图 status --render 渲染 stdout
    assert.equal(existsSync(join(runDir, "run", "delivery.md")), false, "delivered 不得落盘 delivery.md（finish.json 唯一权威）");
    const rr = await gate(["status", "--render"], { cwd: root, runDir });
    assert.equal(rr.code, 0, `status --render 须绿：${rr.text.slice(0, 200)}`);
    assert.match(rr.text, /终态：delivered/, "渲染视图含终态行");
    assert.match(rr.text, /finish 判定：通过/, "渲染视图含判定摘要");
    assert.ok(!rr.text.includes("红项清单"), "delivered 渲染无红项清单");
    // status 不带 --render 不输出视图（保持列记录形态）
    const rs = await gate(["status"], { cwd: root, runDir });
    assert.ok(!rs.text.includes("终态：delivered"), "status 默认形态不渲染视图");
    // finish.json 缺失时 --render 红
    const emptyDir = makeRunDir({ goalAttack: "none" });
    try {
      const rm2 = await gate(["status", "--render"], { cwd: root, runDir: emptyDir });
      assert.equal(rm2.code, 1);
      assert.match(rm2.text, /finish\.json 不存在/, rm2.text.slice(0, 200));
    } finally {
      cleanup(emptyDir);
    }
    // blocked 侧：pass 派生为 false
    const badDir = makeRunDir({ goalAttack: "none" });
    try {
      const rb = await gate(["finish"], { cwd: root, runDir: badDir });
      const bb = JSON.parse(readFileSync(join(badDir, "run", "finish.json"), "utf8"));
      assert.equal(rb.code, 1);
      assert.equal(bb.terminal, "blocked-needs-user");
      assert.equal(bb.pass, false, "blocked 时 pass 派生为 false");
    } finally {
      cleanup(badDir);
    }
  } finally {
    cleanup(root, runDir);
  }
});

test("prune-attacks 对表：攻击者落盘 id 不在 findings→红；severity 不一致→红；一致→过", async () => {
  const root = makeRepo({
    layers: LAYERS_FULL,
    tests: testsOf(`  { id: "C1", 命令: "true", 上限wall: 100, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`),
    committed: { "design/locked.md": "# 设计锁定\n" },
  });
  const runDir = makeRunDir({ config: { flowTier: "full" } });
  try {
    writeFileSync(join(runDir, "run", "prune-findings.json"), JSON.stringify([
      { id: "X1", severity: 1, category: "card-01", finding: "样例发现" },
      { id: "X2", severity: 2, category: "card-02", finding: "样例发现二" },
    ]));
    mkdirSync(join(runDir, "run", "reviews"), { recursive: true });
    mkdirSync(join(runDir, "run", "prune-attacks"), { recursive: true });
    writeFileSync(join(runDir, "run", "reviews", "B-attack.md"), "# B\n判定：符合\n");
    writeFileSync(join(runDir, "run", "reviews", "a-record.md"), "# a\n判定：符合\n");
    writeFileSync(join(runDir, "run", "prune-attacks", "group1.json"), JSON.stringify([
      { id: "X1", severity: 1, category: "card-01", finding: "样例发现" },
      { id: "X9", severity: 3, category: "card-03", finding: "攻击者报了但宿主删了" },
    ]));
    writeFileSync(join(runDir, "run", "goal-attack-degraded.json"), JSON.stringify([
      { node: "d1", reason: "fixture" }, { node: "finish", reason: "fixture" },
    ]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    const rp = await gate(["prune"], { cwd: root, runDir });
    assert.equal(rp.code, 1);
    assert.match(rp.text, /发现 X9（run\/prune-attacks\/group1\.json\[1\]）没有进 prune-findings\.json/, rp.text.slice(0, 400));
    // severity 不一致 → 红
    writeFileSync(join(runDir, "run", "prune-attacks", "group1.json"), JSON.stringify([
      { id: "X1", severity: 3, category: "card-01", finding: "样例发现" },
    ]));
    const rp2 = await gate(["prune"], { cwd: root, runDir });
    assert.equal(rp2.code, 1);
    assert.match(rp2.text, /severity 与攻击者落盘不一致/, rp2.text.slice(0, 400));
    // 一致 → 过
    writeFileSync(join(runDir, "run", "prune-attacks", "group1.json"), JSON.stringify([
      { id: "X1", severity: 1, category: "card-01", finding: "样例发现" },
      { id: "X2", severity: 2, category: "card-02", finding: "样例发现二" },
    ]));
    assert.equal((await gate(["prune"], { cwd: root, runDir })).code, 0, "对表一致须放行");
  } finally {
    cleanup(root, runDir);
  }
});
