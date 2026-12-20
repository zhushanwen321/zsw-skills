// 门禁流程级回归（修剪修复）：runCliEntry 进程内驱动真实临时仓（git fixture），逐条 must-fix 一条
// 防回归断言——F1/F2/F8/F10/F15/F12/G2-05/G2-06/G2-08/G3-01/G3-02/G3-03/G3-04/G3-10。
// 临时目录纪律：全部 mkdtemp 经 mkTemp 注册，测试自身 finally 清理 + 文件级 after() 兜底清扫
// （断言崩溃也不泄漏）；fixture 仓从模板 cpSync 复用，只在内容有覆盖时补一次 commit（耗时纪律）。
// 等待参数取最小可行值：能证明目标行为的最小 sleep / 超时。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

// 上限wall 400 < 慢测试审查阈值 500：fixture 的意图是「一条平凡通过的 case」，登记上限超阈值会在 root 被
// 设计期慢测试攻击核对（G6）打红——要测慢测试的用例自己登记超阈值上限与豁免
const TRIVIAL_CASE = (id, cmd, extra = "") =>
  `  { id: "${id}", 命令: ${JSON.stringify(cmd)}, 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk"${extra} },`;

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
  // 覆盖内容与模板逐字节相同时无可提交改动——空提交会被 git 拒绝，不是 fixture 错误
  if (dirty && execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim() !== "") {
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

// 活跃交付登记（同一 worktree 单活跃交付）落在 <TP_HOME>/active/：测试全部把 TP_HOME 指到临时目录，绝不写真实 ~/.tree-plant
const TP_HOME_DIR = mkTemp("tp-dev-flow-home-");

async function gate(argv, { cwd, runDir, stdout = [], stderr = [], env } = {}) {
  const code = await runCliEntry({
    argv: ["--run-dir", runDir, "--cwd", cwd, ...argv],
    cwd,
    env: env ?? { ...process.env, TP_HOME: TP_HOME_DIR, TP_RUN: "" },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout, stderr, text: stdout.join("\n") + stderr.join("\n") };
}

// ---------- F10：status 只读不创建目录 ----------

test("F10：status 契约只读——不存在的交付目录不被创建", async () => {
  const probe = mkTemp("tp-dev-flow-");
  const target = join(probe, "fresh-run");
  const { code, stdout } = await gate(["status"], { cwd: probe, runDir: target });
  assert.equal(code, 0);
  assert.equal(existsSync(join(target, "run")), false, "status 不得创建 run/ 目录");
  assert.match(stdout.join("\n"), /活跃交付登记：无（本 worktree 无活跃交付）/, "status 打印登记行（只读）");
  assert.ok(!stdout.join("\n").includes("四文档形态已退役"), "末行只述现状，不写版本沿革");
});

// ---------- F15：status 记录枚举 ----------

test("F15：status 不把 <阶段>.problems.json 列成记录；prune 记录位按 root 记录的 flow 决定（core 不列、full 列、无 root 保持列出）", async () => {
  const root = makeRepo();
  // 无 root 记录：档位未知，prune 行保持列出；.problems.json 不进记录清单
  const bare = makeRunDir();
  try {
    writeFileSync(join(bare, "run", "branch-n1.problems.json"), JSON.stringify(["红项"]));
    const r0 = await gate(["status"], { cwd: root, runDir: bare });
    assert.equal(r0.code, 0, r0.text);
    assert.match(r0.text, /^prune：未运行$/m, "无 root 记录时保持列出 prune 行");
    assert.ok(!/^branch-n1\.problems：/m.test(r0.text), ".problems.json 不得被列成记录（原误标「记录损坏或被手改」）");
  } finally { cleanup(bare); }
  // core：root 记录 flow=core，status 不列 prune 行
  const core = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir: core })).code, 0);
    writeFileSync(join(core, "run", "branch-n1.problems.json"), JSON.stringify(["红项"]));
    const r1 = await gate(["status"], { cwd: root, runDir: core });
    assert.equal(r1.code, 0, r1.text);
    assert.match(r1.text, /^root：通过/m);
    assert.ok(!/^prune：/m.test(r1.text), "core 档位不列 prune 记录位");
    assert.ok(!r1.text.includes("branch-n1.problems"), ".problems.json 不列");
    assert.match(r1.text, /下一步：按 SKILL\.md 变更恢复顺序核对/, "无待办时末行只述现状（不写版本沿革）");
  } finally { cleanup(core); }
  // full：prune 行列出
  const fullRoot = makeRepo({
    layers: LAYERS_FULL,
    tests: testsOf(`  { id: "C1", 命令: "true", 上限wall: 100, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`),
    committed: { "design/locked.md": "# 设计锁定\n" },
  });
  const full = makeRunDir({ config: { flowTier: "full" } });
  try {
    assert.equal((await gate(["root"], { cwd: fullRoot, runDir: full })).code, 0);
    const r2 = await gate(["status"], { cwd: fullRoot, runDir: full });
    assert.equal(r2.code, 0, r2.text);
    assert.match(r2.text, /^prune：未运行$/m, "full 档位列出 prune 记录位");
  } finally { cleanup(fullRoot, full); }
});

// ---------- G3-10：交付名/枝名长度上界 ----------

test("G3-10：超长交付名给可操作红（不撞 ENAMETOOLONG 崩溃堆栈）", async () => {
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
    assert.match(text, /交付已中止/, `须出声中止：${text.slice(0, 300)}`);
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
    assert.ok(!delivery.includes("完成证明视图"), "blocked 形态不冒充 delivered 完成证明");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- G2-05：独占双向语义 ----------

test("G2-05：独占 case 运行期普通 case 不启动（并发 ≥2 时独占声明完整生效）", async () => {
  const root = makeRepo({
    tests: testsOf(
      `  { id: "E", 命令: "touch flagE; sleep 0.15; rm flagE", 前置: "独占", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n` +
      `  { id: "N", 命令: "n=0; while [ $n -lt 10 ]; do test -e flagE && exit 7; sleep 0.02; n=$((n+1)); done", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`,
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
      runCliEntry({ argv: ["--run-dir", runA, "--cwd", repoA, "trunk"], cwd: repoA, env: { ...process.env, TP_HOME: TP_HOME_DIR, TP_RUN: "" }, stdout: (l) => outA.push(l), stderr: (l) => outA.push(l) }),
      runCliEntry({ argv: ["--run-dir", runB, "--cwd", repoB, "trunk"], cwd: repoB, env: { ...process.env, TP_HOME: TP_HOME_DIR, TP_RUN: "" }, stdout: (l) => outB.push(l), stderr: (l) => outB.push(l) }),
    ]);
    assert.equal(ra, 0, `A trunk 须绿：${outA.join("\n").slice(0, 300)}`);
    assert.equal(rb, 0, `B trunk 须绿：${outB.join("\n").slice(0, 300)}`);
    const trunkA = JSON.parse(readFileSync(join(runA, "run", "trunk.json"), "utf8"));
    const trunkB = JSON.parse(readFileSync(join(runB, "run", "trunk.json"), "utf8"));
    assert.equal(trunkA.runDir, runA, "A 的记录写进 A 的交付目录");
    assert.equal(trunkB.runDir, runB, "B 的记录写进 B 的交付目录");
    assert.ok(outA.join("\n").includes("trunk 通过"), "A 的输出通道收到 A 的结果");
    assert.ok(outB.join("\n").includes("trunk 通过"), "B 的输出通道收到 B 的结果");
  } finally {
    cleanup(repoA, repoB, runA, runB);
  }
});

// ---------- F8：豁免证据链接核验（门禁接线） ----------

test("F8/G6：慢测试豁免——伴生清单与判定行：①md 在场清单不在场→②清单支持但 md 无判定行→③补判定行绿并回写 exemptions.json→④清单改反对→⑤条目指纹改旧→⑥还原绿；手改 exemptions.json 指纹→finish 红（快照被改）", async () => {
  const root = makeRepo({
    tests: testsOf(`  { id: "S1", 命令: "true", 上限wall: 1500, 上限cpu: "unknown", 超时: 30000, 豁免证据链接: "run/reviews/slow-attack.md", 关联层: "trunk" },\n`),
  });
  const runDir = makeRunDir();
  const reviews = join(runDir, "run", "reviews");
  const mdFile = join(reviews, "slow-attack.md");
  const manifestFile = join(reviews, "slow-attack.json");
  const exemptionsFile = join(runDir, "run", "exemptions.json");
  const { fingerprintExemption } = await import("../lib/slow-tests.mjs");
  const fp = fingerprintExemption({ id: "S1", 命令: "true", 上限wall: 1500, 上限cpu: "unknown" });
  const manifest = (verdict, fingerprint, reason = "真实外部集成，慢且可接受") => [{ caseId: "S1", verdict, fingerprint, reason }];
  try {
    mkdirSync(reviews, { recursive: true });
    // ① md 在场（含判定行）、伴生清单不在场 → root 红：文件级一条 + 每慢 case 一条指向它，恢复动作只出现一次
    writeFileSync(mdFile, "# 慢测试攻击\n\nS1 判定：支持\n");
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1, "清单不在场 root 须红");
    const p1 = JSON.parse(readFileSync(join(runDir, "run", "root.problems.json"), "utf8"));
    const fileLevel = p1.filter((p) => p.startsWith("伴生清单 run/reviews/slow-attack.json "));
    assert.equal(fileLevel.length, 1, `文件级红行恰一条：${JSON.stringify(p1)}`);
    assert.match(fileLevel[0], /不在场——攻击者须随叙述 md 产出结构化清单/);
    const caseLines = p1.filter((p) => p.includes("设计期攻击未做/豁免失效：case S1（缺攻击记录；上限wall 1500ms > 阈值 500ms）"));
    assert.equal(caseLines.length, 1, `每慢 case 一条（root 侧判定对象是清单：无合格条目 = 缺攻击记录，1.9）：${JSON.stringify(p1)}`);
    assert.equal(r1.text.split("攻击者须随叙述 md 产出结构化清单").length - 1, 1, "恢复动作全文只出现一次");
    // ② 补清单（支持 + 指纹一致）但 md 无判定行 → root 红（缺判定行）
    writeFileSync(manifestFile, JSON.stringify(manifest("支持", fp)));
    writeFileSync(mdFile, "# 慢测试攻击\n\n实测墙钟 1500ms，原因：真实外部集成。\n");
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1, "md 缺判定行 root 须红");
    assert.match(r2.text, /叙述 md 缺 case S1 判定行：每 case 一行「S1 判定：支持 \| 反对 \| 待核实」，与清单同值/, r2.text.slice(0, 500));
    // ③ md 补判定行 → root 绿，run/exemptions.json 已从清单回写（指纹 = 清单条目）
    writeFileSync(mdFile, "# 慢测试攻击\n\nS1 判定：支持\n");
    const r3 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r3.code, 0, `补判定行后 root 须绿：${r3.text.slice(0, 400)}`);
    assert.deepEqual(JSON.parse(readFileSync(exemptionsFile, "utf8")), [{ id: "S1", fingerprint: fp }], "root 通过时从清单回写 exemptions.json（只收支持条目）");
    assert.match(r3.text, /慢测试设计期攻击：有效豁免 1 条（S1=/, "root 绿 notes 含有效豁免行");
    assert.match(r3.text, /已回写 run\/exemptions\.json（1 条）/);
    // ④ 清单条目改「反对」、md 判定行仍「支持」→ finish 红（证据链接无效，detail 含攻击者理由）
    writeFileSync(manifestFile, JSON.stringify(manifest("反对", fp, "应改用固定夹具，不跑外部集成")));
    const r4 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r4.code, 1, "清单改反对 finish 须红");
    const f4 = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(f4.report.attack.queue[0]?.kind, "证据链接无效");
    assert.match(f4.report.attack.queue[0]?.detail ?? "", /攻击者判定「反对」：应改用固定夹具，不跑外部集成：不构成豁免/);
    // ⑤ 条目指纹改旧（格式合法的 64 位十六进制）、md 不动 → finish 红（指纹不符）
    writeFileSync(manifestFile, JSON.stringify(manifest("支持", "a".repeat(64))));
    const r5 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r5.code, 1, "条目指纹改旧 finish 须红");
    const f5 = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(f5.report.attack.queue[0]?.kind, "指纹不符");
    assert.match(f5.report.attack.queue[0]?.detail ?? "", /攻击记录指纹与当前登记不符/);
    // ⑥ 还原清单条目 → finish 绿
    writeFileSync(manifestFile, JSON.stringify(manifest("支持", fp)));
    const r6 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r6.code, 0, `还原后 finish 须绿：${r6.text.slice(0, 400)}`);
    // ⑦ 清单不在场（快照仍在）→ finish 红：case 级第 4 步（证据链接无效，detail 只写「伴生清单文件级问题，见同列红项」）
    rmSync(manifestFile, { force: true });
    const r7 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r7.code, 1, "清单不在场 finish 须红");
    const f7 = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(f7.report.attack.queue[0]?.kind, "证据链接无效");
    assert.equal(f7.report.attack.queue[0]?.detail, "伴生清单文件级问题，见同列红项", "detail 不重复恢复动作，只指向同列红项");
    assert.match(r7.text, /伴生清单 run\/reviews\/slow-attack\.json 不在场/, "文件级红行在场");
    // 手改 run/exemptions.json 指纹（快照被改）→ finish 红（与 root 冻结的豁免快照不符）
    writeFileSync(manifestFile, JSON.stringify(manifest("支持", fp)));
    writeFileSync(exemptionsFile, JSON.stringify([{ id: "S1", fingerprint: "b".repeat(64) }]));
    const r8 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r8.code, 1, "快照被改 finish 须红");
    const f8 = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.equal(f8.report.attack.queue[0]?.kind, "指纹不符");
    assert.match(f8.report.attack.queue[0]?.detail ?? "", /豁免已失效：登记内容（命令\/上限值）与 root 冻结的豁免快照不符/,
      "快照子情形与攻击记录子情形文案分口（终裁明细在 finish.json，终端只出汇总红行）");
  } finally {
    cleanup(root, runDir);
  }
});

test("F8/G6：伴生清单非法 JSON + 两个慢 case → root 文件级红行恰一条（恢复动作只出现一次），每慢 case 一条指向它", async () => {
  const root = makeRepo({
    tests: testsOf(
      `  { id: "S1", 命令: "true", 上限wall: 1500, 上限cpu: "unknown", 超时: 30000, 豁免证据链接: "run/reviews/slow-attack.md", 关联层: "trunk" },\n` +
      `  { id: "S2", 命令: "true", 上限wall: 1600, 上限cpu: "unknown", 超时: 30000, 豁免证据链接: "run/reviews/slow-attack.md", 关联层: "trunk" },\n`,
    ),
  });
  const runDir = makeRunDir();
  try {
    mkdirSync(join(runDir, "run", "reviews"), { recursive: true });
    writeFileSync(join(runDir, "run", "reviews", "slow-attack.md"), "# 慢测试攻击\n\nS1 判定：支持\nS2 判定：支持\n");
    writeFileSync(join(runDir, "run", "reviews", "slow-attack.json"), "{ 不是 json");
    const r = await gate(["root"], { cwd: root, runDir });
    assert.equal(r.code, 1);
    const problems = JSON.parse(readFileSync(join(runDir, "run", "root.problems.json"), "utf8"));
    const fileLevel = problems.filter((p) => p.startsWith("伴生清单 run/reviews/slow-attack.json 不是合法 JSON"));
    assert.equal(fileLevel.length, 1, `文件级红行恰一条：${JSON.stringify(problems)}`);
    const pointer = problems.filter((p) => p.includes("设计期攻击未做/豁免失效：case "));
    assert.deepEqual(pointer.map((p) => (/case (S\d)/.exec(p) ?? [])[1]).sort(), ["S1", "S2"], "每个慢 case 一条（文件级不在场不入 case 级 detail，不逐 case 重复恢复动作）");
    assert.equal(r.text.split("不是合法 JSON").length - 1, 1, "恢复动作全文只出现一次（不逐 case 重复）");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- E9：事实核查记录（env-inventory / assumptions） ----------

test("E9：env-inventory.json 与 assumptions.json 缺失 → root 绿并出声（可选登记不拦）；缺行 / 占位内容 / 分类非二值 / 虚构无处置 → 红点名", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  const evDir = join(runDir, "run", "evidence");
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 0, `两登记缺失 root 须绿：${r0.text.slice(0, 400)}`);
    assert.match(r0.text, /环境盘点不在场（run\/evidence\/env-inventory\.json）——扎根第 1 步盘两行：真机验证入口、登记清单；case 命令优先调用项目既有入口/);
    assert.match(r0.text, /论据分类清单不在场（run\/evidence\/assumptions\.json）——设计期的推断与已查虚构按 推断 \/ 虚构 登记；card-07 探针 0 核对虚构处置/);
    mkdirSync(evDir, { recursive: true });
    // env-inventory 缺行（只写一行）→ 红点名缺哪行
    writeFileSync(join(evDir, "env-inventory.json"), JSON.stringify([
      { 项: "真机验证入口", 内容: "node probe/e2e/a.mjs", 依据: "docs/verification.md:1" },
    ]));
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /run\/evidence\/env-inventory\.json 缺「登记清单」行：两行须齐（确实没有写「无——理由」）/);
    // 内容占位（「无——」后为空）、占位词「无」、依据为空 → 逐条红
    writeFileSync(join(evDir, "env-inventory.json"), JSON.stringify([
      { 项: "真机验证入口", 内容: "无——", 依据: "docs/verification.md:1" },
      { 项: "登记清单", 内容: "无", 依据: "" },
    ]));
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /行「真机验证入口」的内容写「无——」后缺理由/);
    assert.match(r2.text, /行「登记清单」的内容「无」是占位词/);
    assert.match(r2.text, /行「登记清单」的 依据 缺/);
    // 两行齐且合法 → 不红
    writeFileSync(join(evDir, "env-inventory.json"), JSON.stringify([
      { 项: "真机验证入口", 内容: "node probe/e2e/a.mjs", 依据: "docs/verification.md:1" },
      { 项: "登记清单", 内容: "无——本项目新增探针脚本不要求登记映射表", 依据: "AGENTS.md 无相关约定（已读全篇）" },
    ]));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "环境盘点两行合法须放行");
    // assumptions：分类「事实」非法（事实的唯一表达是骨架 why 注释）
    writeFileSync(join(evDir, "assumptions.json"), JSON.stringify([
      { id: "A1", 论据: "某接口接受 X 参数", 分类: "事实", 说明: "骨架 why 注释已写" },
    ]));
    const r3 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r3.code, 1);
    assert.match(r3.text, /run\/evidence\/assumptions\.json 条目 A1 分类「事实」非法（二选一 推断 \/ 虚构）——事实写进骨架 why 注释（接口形态 \+ 文件:行号），不在这里登记/);
    // 虚构行无处置 → 红
    writeFileSync(join(evDir, "assumptions.json"), JSON.stringify([
      { id: "A2", 论据: "宿主提供 X 事件（后查无此事件）", 分类: "虚构", 说明: "来源：早期口述" },
    ]));
    const r4 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r4.code, 1);
    assert.match(r4.text, /run\/evidence\/assumptions\.json 条目 A2 分类「虚构」但缺处置：写明删除了哪条依赖它的方案分支（节点 \/ case \/ 接口调用点）/);
    // 合法两分类 → root 绿，note 列 id（推断列 id、虚构列 id 与处置）
    writeFileSync(join(evDir, "assumptions.json"), JSON.stringify([
      { id: "A1", 论据: "某第三方库在 Node 24 下可用", 分类: "推断", 说明: "Node 24 实机跑通后：事实写进骨架 why 注释，删本行" },
      { id: "A2", 论据: "宿主提供 X 事件（后查无此事件）", 分类: "虚构", 说明: "来源：早期口述", 处置: "删除依赖它的节点 B2 与 case C5，改用 Y 事件" },
    ]));
    const r5 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r5.code, 0, `合法论据登记须放行：${r5.text.slice(0, 400)}`);
    assert.match(r5.text, /推断 1 条（A1）——核实后事实写进骨架 why 注释并删行；仍是风险的登记进 unverified-risks\.json/);
    assert.match(r5.text, /虚构 1 条：A2（处置：删除依赖它的节点 B2 与 case C5，改用 Y 事件）/);
  } finally {
    cleanup(root, runDir);
  }
});

test("E9：finish——assumptions.json 损坏红；登记在场 → finish.json report.evidence 带出、摘要行「论据 推断 N / 虚构 N」、status --render 渲染事实核查记录节（只读 report.evidence）", async () => {
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "true")) });
  const runDir = makeRunDir();
  const evDir = join(runDir, "run", "evidence");
  const ENV_ROWS = [
    { 项: "真机验证入口", 内容: "node probe/e2e/a.mjs", 依据: "docs/verification.md:1" },
    { 项: "登记清单", 内容: "无——本项目新增探针脚本不要求登记映射表", 依据: "AGENTS.md 无相关约定（已读全篇）" },
  ];
  const ASM_ROWS = [
    { id: "A1", 论据: "推断一", 分类: "推断" },
    { id: "A2", 论据: "虚构一", 分类: "虚构", 处置: "删除了节点 B2" },
  ];
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "env-inventory.json"), JSON.stringify(ENV_ROWS));
    // 损坏：assumptions.json 非法 JSON → finish 红（E9 登记不能因读故障被静默清零）
    writeFileSync(join(evDir, "assumptions.json"), "{ bad json");
    const r1 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /run\/evidence\/assumptions\.json 不可读或损坏（不是合法 JSON：.*）——修复后重跑本命令（E9 登记不能因读故障被静默清零，G3-07）/, r1.text.slice(0, 500));
    // 修复后 finish 绿：report.evidence 带出、inputs 含两文件、摘要行多一段
    writeFileSync(join(evDir, "assumptions.json"), JSON.stringify(ASM_ROWS));
    const r2 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r2.code, 0, `修复后 finish 须绿：${r2.text.slice(0, 400)}`);
    const body = JSON.parse(readFileSync(join(runDir, "run", "finish.json"), "utf8"));
    assert.deepEqual(body.report.evidence.envInventory.map((r) => r["项"]), ["真机验证入口", "登记清单"]);
    assert.equal(body.report.evidence.assumptions["推断"], 1);
    assert.equal(body.report.evidence.assumptions["虚构"], 1);
    assert.equal(body.report.evidence.assumptions.rows.length, 2);
    assert.ok(body.inputs.some((x) => x.file === "run/evidence/env-inventory.json"), "inputs[] 含 env-inventory.json");
    assert.ok(body.inputs.some((x) => x.file === "run/evidence/assumptions.json"), "inputs[] 含 assumptions.json");
    assert.match(r2.text, /论据 推断 1 \/ 虚构 1/, "摘要行追加论据段");
    // status --render 从 finish.json 重渲染：事实核查记录节带出（改磁盘登记不影响渲染——只读 report.evidence）
    writeFileSync(join(evDir, "assumptions.json"), "[]");
    const rr = await gate(["status", "--render"], { cwd: root, runDir });
    assert.equal(rr.code, 0);
    assert.match(rr.text, /## 事实核查记录（E9）/);
    assert.match(rr.text, /- 真机验证入口：node probe\/e2e\/a\.mjs（依据：docs\/verification\.md:1）/);
    assert.match(rr.text, /- 论据：推断 1 条（A1） \/ 虚构 1 条/);
    assert.match(rr.text, /  - A2 虚构：虚构一（处置：删除了节点 B2）/);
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
  assert.ok(!blocked.includes("完成证明视图"), "blocked 形态不冒充完成证明");
  assert.match(blocked, /^# 交付终态（由 run\/finish\.json 渲染/, "blocked 标题只述现状（由 finish.json 渲染）");
  const ok = renderDeliveryMarkdown({ cases: [] }, { pass: true, problems: [] });
  assert.match(ok, /终态：delivered/);
  assert.match(ok, /^# 完成证明视图（由 run\/finish\.json 渲染；同一记录渲染结果确定，finish 重跑会刷新实测数字）$/m, "pass 标题只述现状：delivered 不落盘、重跑刷新实测数字");
});

// ---------- 登记契约（G3-04 五形态 / G3-05 / G3-11 / G3-12 / G3-14 / F11 / F9 文档防回退） ----------

test("登记契约：SKILL.md 路径别名矩阵、存储根重定向后果、零网络不声明、敏感内容不做、终态两值", () => {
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
  assert.match(skill, /blocked-needs-user/, "F9 终态两值声明");
});

// ---------- G3-07：不在场/不可读分口回执 ----------

test("G3-07：交付配置不在场报「不存在」、目录占位报「不可读」，现象段与恢复指引分口", async () => {
  const root = makeRepo();
  const runDir = mkTemp("tp-dev-flow-run-");
  try {
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /交付配置不存在/, `不在场文案：${r1.text.slice(0, 200)}`);
    // 目录占位（EISDIR）：文件明明在场，文案须改报不可读，指引不再指向「建立交付配置」
    rmSync(join(runDir, "tree-plant.json"), { force: true });
    mkdirSync(join(runDir, "tree-plant.json"));
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /交付配置不可读/, `不可读文案：${r2.text.slice(0, 200)}`);
    assert.ok(!r2.text.includes("交付配置不存在"), "不可读不得冒充不存在（G3-07 现象段失真回归）");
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

test("规则11接线：md-only → 红（md 不是对账依据，提示产伴生清单）；伴生 JSON → 绿；叙述 md 缺判定行 → 红；降级登记→过；结构错→红", async () => {
  const root = makeRepo();
  const runDir = makeRunDir({ goalAttack: "none" });
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 1);
    assert.match(r0.text, /D1 节点攻击记录不在场/, r0.text.slice(0, 300));
    assert.match(r0.text, /产出伴生清单 run\/goal-attack-d1\.json/, "提示须指向伴生清单");
    assert.match(r0.text, /goal-attack-degraded\.json 登记/, "提示须给出无会话读取工具时的降级出路");
    // 只写叙述 md（五节 + 判定行 + 删减复核子表齐全）→ 仍红：决定二规则 5 门禁不读会话、不按报告文本反推，md 不是对账依据
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT(["intent-01"]));
    const r1 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /只写了叙述 md、未产出伴生清单/, r1.text.slice(0, 300));
    // 伴生清单到位 → 绿（集合对表 + quote 逐字对照由「对账主路径」用例逐项覆盖）
    const goodJson = {
      node: "d1", verdict: "符合",
      messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }],
      reductionReview: [{ id: "F1", verdict: "支持", reason: "用户原话依据：范围决定可追到原话" }],
      readAfterNode: [],
    };
    writeFileSync(join(runDir, "run", "goal-attack-d1.json"), JSON.stringify(goodJson));
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "伴生清单 + 叙述 md 须放行");
    // 叙述 md 缺判定行 → 红（判定行与 json verdict 同值是唯一的 md 核对项）
    writeFileSync(join(runDir, "run", "goal-attack-d1.md"), GA_FULL_REPORT(["intent-01"]).replace(/^判定：符合$/m, "").trimEnd() + "\n");
    const r2 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /缺机器可读判定行/, r2.text.slice(0, 300));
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
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "true")) });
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
    // blocked 侧：pass 派生为 false（root 后丢失 d1 伴生清单 → finish 兑底重核红）
    const badDir = makeRunDir({ goalAttack: "none" });
    try {
      writeFileSync(join(badDir, "run", "goal-attack-d1.json"), JSON.stringify({
        node: "d1", verdict: "符合",
        messages: [{ id: "intent-01", turn: 1, quote: "用户原话" }],
        reductionReview: [], readAfterNode: [],
      }));
      writeFileSync(join(badDir, "run", "goal-attack-d1.md"), "# D1 节点目标攻击\n\n判定：符合\n");
      assert.equal((await gate(["root"], { cwd: root, runDir: badDir })).code, 0, "root 须绿");
      rmSync(join(badDir, "run", "goal-attack-d1.json"));
      const rb = await gate(["finish"], { cwd: root, runDir: badDir });
      assert.match(rb.text, /D1 节点攻击记录不在场/, "finish 兑底重核 d1：记录丢失须红");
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
    // prune-attacks 进 pruneInputHash：prune 后改写攻击者清单（内容语义不变、字节变）→ finish 发现证据过期
    const rf0 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(rf0.code, 0, `清单未变时 finish 须绿：${rf0.text.slice(0, 400)}`);
    const pruneBody = JSON.parse(readFileSync(join(runDir, "run", "prune.json"), "utf8"));
    assert.deepEqual(pruneBody.attackFiles.map((a) => a.path), ["run/prune-attacks/group1.json"], "prune 记录登记进指纹的攻击者清单");
    writeFileSync(join(runDir, "run", "prune-attacks", "group1.json"), JSON.stringify([
      { id: "X1", severity: 1, category: "card-01", finding: "样例发现" },
      { id: "X2", severity: 2, category: "card-02", finding: "样例发现二" },
    ], null, 4));
    const rf1 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(rf1.code, 1);
    assert.match(rf1.text, /prune 证据已过期/, "攻击者清单被改写须让 finish 发现");
  } finally {
    cleanup(root, runDir);
  }
});

// ---------- 第七轮：设计对齐（finish 前置 / flowTier 比对 / 升级评估行） ----------

const writeConfig = (runDir, cfg) => writeFileSync(join(runDir, "tree-plant.json"), JSON.stringify({
  specVersion: 1, flowTier: "core", subagentRoles: { deepReview: "mid-glm" }, testCommand: "true", ...cfg,
}));

test("finish 前置：core 无 root 记录 → 红指向 root；flowTier 在 root 后被改（升/降两向）→ 红要求重跑 root", async () => {
  const root = makeRepo();
  const runDir = makeRunDir();
  try {
    const r0 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r0.code, 1);
    assert.match(r0.text, /run\/root\.json 不存在/, r0.text.slice(0, 300));
    assert.match(r0.text, /先运行 cli\/gate\.mjs root/, "缺失 root 的恢复动作指向 root");
    assert.equal(existsSync(join(runDir, "run", "finish.json")), false, "前置缺失不写终态记录");
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    // 升向：配置改 full、root 记录仍 core → 红（升级没生效就终裁会与基线错档）
    writeConfig(runDir, { flowTier: "full" });
    const r1 = await gate(["finish"], { cwd: root, runDir });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /flowTier 在 root 后被修改（root 记录 core、配置 full）：重跑 root/, r1.text.slice(0, 300));
    writeConfig(runDir, {});
    assert.equal((await gate(["finish"], { cwd: root, runDir })).code, 0, "改回与 root 记录一致的档位后 finish 须绿");
  } finally {
    cleanup(root, runDir);
  }
  // 降向：full 交付批次把配置改回 core（跳过 prune）→ 红
  const fullRepo = makeRepo({ layers: LAYERS_FULL, tests: testsOf(TRIVIAL_CASE("C1", "true")), committed: { "design/locked.md": "# 设计锁定\n" } });
  const fullRun = makeRunDir({ config: { flowTier: "full" } });
  try {
    assert.equal((await gate(["root"], { cwd: fullRepo, runDir: fullRun })).code, 0, "full root 须绿");
    writeConfig(fullRun, { flowTier: "core" });
    const r2 = await gate(["finish"], { cwd: fullRepo, runDir: fullRun });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /flowTier 在 root 后被修改（root 记录 full、配置 core）：重跑 root/, r2.text.slice(0, 300));
  } finally {
    cleanup(fullRepo, fullRun);
  }
});

test("D1 §1.5：core 档位 trunk 红 → 结论后固定打印升级评估行；full 档位不打印", async () => {
  const root = makeRepo({ tests: testsOf(TRIVIAL_CASE("C1", "exit 3")) });
  const runDir = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    const r = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r.code, 1);
    assert.match(r.text, /trunk 不通过/);
    assert.match(r.text, /升级评估：根因是实现困难 → tree-plant\.json 的 flowTier 改成 "full" 并重跑 root（只升不降）；根因是核错契约 → 补核后重跑 trunk（维持 core）/, "升级评估行须在场");
    assert.ok(r.text.indexOf("升级评估") > r.text.indexOf("trunk 不通过"), "升级评估行打在结论之后");
  } finally {
    cleanup(root, runDir);
  }
  // full：已是最高档，无升级可评
  const fullRepo = makeRepo({ layers: LAYERS_FULL, tests: testsOf(TRIVIAL_CASE("C1", "exit 3")), committed: { "design/locked.md": "# 设计锁定\n" } });
  const fullRun = makeRunDir({ config: { flowTier: "full" } });
  try {
    assert.equal((await gate(["root"], { cwd: fullRepo, runDir: fullRun })).code, 0, "full root 须绿");
    const r = await gate(["trunk"], { cwd: fullRepo, runDir: fullRun });
    assert.equal(r.code, 1);
    assert.ok(!r.text.includes("升级评估"), "full 档位不打印升级评估行");
  } finally {
    cleanup(fullRepo, fullRun);
  }
});

test("root 记录补 skillVersion 与 limitations[]；技能版本漂移 / 基线注释被删 / 指令注释 → 诊断阶段只出声；goals/exclusions 未声明 → root 出声", async () => {
  const root = makeRepo({ committed: { "src/lib.mjs": "export const x = 1; // 既有解释\n", "src/tool.py": "x = 1\n" } });
  const runDir = makeRunDir();
  try {
    const r0 = await gate(["root"], { cwd: root, runDir });
    assert.equal(r0.code, 0, `root 须绿：${r0.text.slice(0, 300)}`);
    const body = JSON.parse(readFileSync(join(runDir, "run", "root.json"), "utf8"));
    const skillVersion = (/^version:\s*(\S+)\s*$/m.exec(readFileSync(new URL("../SKILL.md", import.meta.url), "utf8")) ?? [])[1];
    assert.equal(body.skillVersion, skillVersion, "root 记录写 SKILL.md frontmatter 的 version");
    assert.deepEqual(body.limitations.map((l) => l.path), ["src/tool.py"], "非 js/ts 扩展名登记进 root 记录 limitations[]");
    assert.match(r0.text, /goals\/exclusions 未声明——范围确认视图按未声明渲染；范围呈报须能回答「排除了什么」/, "G3：两类事实无机器入口时至少出声");
    // 技能版本漂移：root 记录版本与当前不同 → 诊断阶段出声不红（新增检查追溯打到在途交付，该看到的是重跑 root）
    const { createHash } = await import("node:crypto");
    body.skillVersion = "0.0.0";
    body.hash = createHash("sha256").update(JSON.stringify({ ...body, hash: undefined })).digest("hex");
    writeFileSync(join(runDir, "run", "root.json"), JSON.stringify(body, null, 2));
    // 基线注释被删 + 新增指令注释：只出声不拦截
    writeFileSync(join(root, "src", "lib.mjs"), "export const x = 1; // prettier-ignore\n");
    const r1 = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r1.code, 0, `版本漂移与注释删除/指令注释只出声不红：${r1.text.slice(0, 400)}`);
    assert.ok(r1.text.includes(`技能版本已变（root 时 0.0.0、当前 ${skillVersion}）——新增检查会追溯打到本交付批次，重跑 root 刷新基线`), `技能版本漂移出声：${r1.text.slice(0, 400)}`);
    assert.match(r1.text, /基线注释被删：src\/lib\.mjs:1「既有解释」/, "基线注释被删出声");
    assert.match(r1.text, /指令注释：src\/lib\.mjs:1「prettier-ignore」/, "指令注释出声");
    assert.match(r1.text, /注释基线限制 1 项（非 js\/ts 扩展名不解析）：src\/tool\.py/, "限制文案与实际明细对齐");
  } finally {
    cleanup(root, runDir);
  }
});

test("同一 worktree 单活跃交付：root A → root B 红且提示含「活跃交付」→ finish A（两种终态都收尾）→ root B 通过；登记落在 <TP_HOME>/active/，status 打印登记行", async () => {
  const root = makeRepo();
  const runA = makeRunDir();
  const runB = makeRunDir();
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir: runA })).code, 0, "root A 须绿");
    const { createHash } = await import("node:crypto");
    // 登记文件按任务仓根 realpath 的 sha256 前 16 位命名（测试文件内各仓共用一个 TP_HOME，按本仓的哈希定位）
    const regFile = join(TP_HOME_DIR, "active", `${createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 16)}.json`);
    assert.match(basename(regFile), /^[0-9a-f]{16}\.json$/);
    assert.ok(existsSync(regFile), `root 通过后登记须在场：${regFile}`);
    const reg = JSON.parse(readFileSync(regFile, "utf8"));
    assert.equal(reg.runDir, runA, "登记指向刚 root 的交付目录");
    assert.equal(reg.repoDir, realpathSync(root), "登记记任务仓根 realpath");
    assert.equal(typeof reg.branch, "string");
    assert.ok(reg.rootedAt);
    // 同一仓第二个交付目录 root → 拒（提示含活跃交付与登记文件路径）
    const r1 = await gate(["root"], { cwd: root, runDir: runB });
    assert.equal(r1.code, 1);
    assert.match(r1.text, /本 worktree 已有活跃交付：.*（已 root、未 finish）——同一 worktree 同时只允许一个活跃交付，并行任务走不同 worktree/, r1.text.slice(0, 400));
    assert.ok(r1.text.includes(regFile), "提示给出登记文件路径（废弃时的删除动作）");
    assert.equal(existsSync(join(runB, "run", "root.json")), false, "被拒的 root 不写记录");
    // status 打印登记行（本交付批次 / 别的交付批次）
    const sA = await gate(["status"], { cwd: root, runDir: runA });
    assert.match(sA.text, /活跃交付登记：本交付批次（分支 /);
    const sB = await gate(["status"], { cwd: root, runDir: runB });
    assert.match(sB.text, /活跃交付登记：别的交付批次 /);
    // blocked 终态同样收尾：A 的 d1 降级登记被删 → finish 红 → 登记仍被清理
    rmSync(join(runA, "run", "goal-attack-degraded.json"));
    const rf = await gate(["finish"], { cwd: root, runDir: runA });
    assert.equal(rf.code, 1, "finish 须红");
    assert.equal(existsSync(regFile), false, "blocked 终态也算收尾，登记删除");
    // 登记 gone（A 已 finish）→ root B 通过并接管登记
    assert.equal((await gate(["root"], { cwd: root, runDir: runB })).code, 0, "A 收尾后 root B 须通过");
    assert.equal(JSON.parse(readFileSync(regFile, "utf8")).runDir, runB, "登记改指 B");
  } finally {
    cleanup(root, runA, runB);
  }
});

// ---------- caseRunner 整站委托 / TP_GRACE_MS 环境覆盖 ----------

// 假运行器：读 --cases <in.json>，按 mode 文件决定行为后写 --out <out.json>（不真跑 case，回报结果）
const FAKE_RUNNER = `import { readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const cases = JSON.parse(readFileSync(argv[argv.indexOf("--cases") + 1], "utf8"));
const out = argv[argv.indexOf("--out") + 1];
let mode = "ok";
try { mode = readFileSync(new URL("./mode.txt", import.meta.url), "utf8").trim(); } catch {}
if (mode === "env-fail") { console.error("runner: dependency missing (fake)"); process.exit(2); }
if (mode === "budget") { console.error("GATE-BUDGET-EXCEEDED 12.5"); process.exit(4); }
const report = { concurrency: { mode: "pool", cap: 4, peak: 2 }, cases: [] };
for (const c of cases) {
  if (c.id === "C2") continue; // 未回报案
  report.cases.push({ id: c.id, exit: c.id === "C3" ? 1 : 0, ms: 7, cpuMs: 3, stdout: c.id === "C3" ? "boom" : "ok" });
}
writeFileSync(out, JSON.stringify(report));
process.exit(1);
`;

test("caseRunner 整站委托：in/out 契约、判据与未执行记账、concurrency 透传、timing extra、退出码 2/4 红；TP_GRACE_MS 非法红、合法透传", async () => {
  const root = makeRepo({
    tests: testsOf(
      `  { id: "C1", 命令: "true", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n` +
      `  { id: "C2", 命令: "true", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n` +
      `  { id: "C3", 命令: "true", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n` +
      `  { id: "C4", 命令: "true", 前置: "C3", 上限wall: 400, 上限cpu: "unknown", 超时: 30000, 关联层: "trunk" },\n`,
    ),
  });
  const runDir = makeRunDir();
  writeFileSync(join(runDir, "fake-runner.mjs"), FAKE_RUNNER);
  // 运行器以 cwd = 任务仓根被调用，命令须在该 cwd 下可解析：用绝对路径
  writeConfig(runDir, { caseRunner: `node ${shellQuotePath(join(runDir, "fake-runner.mjs"))}` });
  const setMode = (m) => writeFileSync(join(runDir, "mode.txt"), m);
  try {
    assert.equal((await gate(["root"], { cwd: root, runDir })).code, 0, "root 须绿");
    // C1 通过（运行器回报）；C2 运行器未回报 → 未执行；C3 exit 1 判据红；C4 前置 C3 未过 → 不采信回报记未执行
    setMode("ok");
    const r1 = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r1.code, 1, "有案失败 → trunk 红");
    assert.match(r1.text, /✓ trunk C1（墙钟 7ms \/ CPU 3ms）/, "通过案按运行器回报记行");
    assert.match(r1.text, /✗ trunk C2：未执行（运行器未回报本条，按未执行记失败）/, "未回报案按未执行");
    assert.match(r1.text, /✗ trunk C3：exit:0（缺省）（exit 1 ≠ 0）/, "判据判定留在门禁侧（对 exit/stdout）");
    assert.match(r1.text, /✗ trunk C4：未执行（未执行：前置 C3 未通过，不采信运行器回报）/, "前置未过不采信回报");
    const trunk = JSON.parse(readFileSync(join(runDir, "run", "trunk.json"), "utf8"));
    assert.deepEqual(trunk.concurrency, { trunk: { mode: "pool", cap: 4, peak: 2 } }, "concurrency 透传运行器回报（缺省键被覆盖）");
    const timing = JSON.parse(readFileSync(join(runDir, "run", "timing-trunk.json"), "utf8"));
    assert.equal(timing.runner?.length, 1);
    assert.equal(timing.runner[0].label, "trunk");
    assert.equal(timing.runner[0].exit, 1);
    assert.equal(typeof timing.runner[0].ms, "number", "运行器自身墙钟记进 timing extra");
    assert.deepEqual(timing.caseMs.map((r) => [r.id, r.run, r.alone]), [["C1", "main", true], ["C2", "main", true], ["C3", "main", true], ["C4", "main", true]], "timing 行与其他路径同形");
    assert.equal(timing.caseMs[1].cpuMs, "unknown");
    assert.ok(!existsSync(join(runDir, "run", "case-runner-trunk-in.json")) && !existsSync(join(runDir, "run", "case-runner-trunk-out.json")), "跑完删 in/out 临时文件");
    // 退出码 2：运行器环境故障 → 站级红（带 stderr 尾部）
    setMode("env-fail");
    const r2 = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r2.code, 1);
    assert.match(r2.text, /caseRunner 运行器环境故障（exit 2）：.*dependency missing/, "退出码 2 带 stderr 尾部");
    // 退出码 4：GATE-BUDGET-EXCEEDED → 站级红
    setMode("budget");
    const r3 = await gate(["trunk"], { cwd: root, runDir });
    assert.equal(r3.code, 1);
    assert.match(r3.text, /运行器报 GATE-BUDGET-EXCEEDED（12\.5）/);
    // TP_GRACE_MS：非法值 → 首条命令前红出声；合法值透传（退出码透传证明命令真跑了）
    writeConfig(runDir, {});
    rmSync(join(runDir, "run", "mode.txt"), { force: true });
    const r4 = await gate(["trunk"], { cwd: root, runDir, env: { ...process.env, TP_HOME: TP_HOME_DIR, TP_RUN: "", TP_GRACE_MS: "abc" } });
    assert.equal(r4.code, 1);
    assert.match(r4.text, /TP_GRACE_MS 非法（收到 "abc"）——须为正整数毫秒/, "非法值不静默回落");
    const r5 = await gate(["trunk"], { cwd: root, runDir, env: { ...process.env, TP_HOME: TP_HOME_DIR, TP_RUN: "", TP_GRACE_MS: "1000" } });
    assert.equal(r5.code, 0, `合法值透传：${r5.text.slice(0, 300)}`);
  } finally {
    cleanup(root, runDir);
  }
});
