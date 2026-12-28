// 修复轮 B3 回归测试：查询 / 视图 / 全景图 / 快照 / git / 证明模块缺陷（CD-9/CD-11、OOB-5/8/10、INJ-5/6、SFE-4、ATB-6、SMW-4/6、15b slow-tests 契约、CD-10 支撑）。
// 参照 test/fix-b2.test.mjs 风格：直调 lib 导出函数、临时目录、无外部依赖（git 仓用临时目录现建）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRoundVerdict, frozenFingerprint, deliveryDiffCommit } from "../lib/queries.mjs";
import { renderPanoramaHtml } from "../lib/diagram.mjs";
import { exportSnapshot } from "../lib/snapshot.mjs";
import { renderStatus } from "../lib/views.mjs";
import { commitPaths, contentHash, diffNameStatus, isAncestor } from "../lib/git.mjs";
import { finishDelivery } from "../lib/proof.mjs";
import * as slowTests from "../lib/slow-tests.mjs";
import { atomicWriteJson, hashEnvelope, readJson } from "../lib/store.mjs";

const NOW = "2026-12-28T00:00:00.000Z";
const BASIS = { nodeCount: 1, layerCount: 1, newModuleCount: 1, requiredTouchFileCount: 1, caseCount: 1, e2eCaseCount: 1 };
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

/** @param {string} dir @param {string[]} args @returns {string} */
function git(dir, args) {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
  if (result.status !== 0) throw new Error("测试自备 git " + args.join(" ") + " 失败：" + result.stderr);
  return result.stdout.trim();
}

/** @returns {string} 临时 git 仓（main 分支，测试自管身份） */
function tmpRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b3-repo-"));
  git(dir, ["init", "-b", "main"]);
  return dir;
}

/** @param {string} dir @param {string} file @param {string} message @returns {string} 写文件并 commit，返回新 HEAD */
function commitFile(dir, file, message) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), message + "\n", "utf8");
  git(dir, ["add", "--", file]);
  git(dir, ["commit", "-m", message, "--", file]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** @param {string} result @param {string} [gapId] */
const criterion = (result, gapId) => (gapId === undefined ? { criterion: "c", result, reason: "r" } : { criterion: "c", result, reason: "r", gapId });

/** @param {string} checkKind @param {number} roundNo @param {Record<string, unknown>} extra @returns {import("../lib/types.d.ts").CheckRound} */
const round = (checkKind, roundNo, extra) => /** @type {import("../lib/types.d.ts").CheckRound} */ ({ checkKind, roundNo, reason: "r", criteria: [], designFingerprint: "fp", ...extra });

/** @param {unknown[]} [commits] @returns {Record<string, unknown>} 过 Delivery schema 的最小聚合（runDir 由调用方回填） */
function validDelivery(commits) {
  return {
    deliveryId: "d-b3", name: "d-b3", taskRepo: "", runDir: "", skillVersion: "0.0.0", state: "验收",
    config: { languageType: ["mjs"], tierThresholds: BASIS, testCommand: "node --test test/*.test.mjs", testExcludeArgs: "" },
    tierChanges: [{ changeId: "t-1", previousTier: "core", nextTier: "core", trigger: "配置", basisValues: BASIS, occurredAt: NOW }],
    conversation: { snapshotVersion: 1, exportedAt: NOW, sources: [{ sessionId: "s-1", platform: "pi", relationNote: "主会话" }], userMessages: [{ messageId: "m-1", text: "用技能自己开发自己", sessionId: "s-1", timestamp: NOW }] },
    delegationTransitions: [], designRevisions: [], confirmations: [], commits: commits ?? [],
    testArchiveCommitHash: "b".repeat(40), plans: [{ planId: "p-1", generatedAt: NOW }],
  };
}

/** @param {unknown[]} entries @returns {import("../lib/types.d.ts").SessionManifestEntry[]} 非法条目（OOB-8 探针）不经类型闸，被测对象是 lib 侧校验 */
const sourcesOf = (entries) => /** @type {import("../lib/types.d.ts").SessionManifestEntry[]} */ (/** @type {unknown} */ (entries));

/** @param {string} repo @param {string} archive @param {string} base @returns {import("../lib/types.d.ts").Delivery} */
const deliveryOf = (repo, archive, base) => /** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ taskRepo: repo, testArchiveCommitHash: archive, baselineCommit: { hash: base } }));

test("A1（CD-9 / I7.8）：候选经重检时按层合并——重检层取重检轮，其余层取常规种类最新轮，缺重检层 = 不符合", () => {
  const fullRecheck = [
    round("模型层检查", 1, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("重检", 1, { candidateId: "c1", layer: "模型", criteria: [criterion("符合")] }),
    round("重检", 2, { candidateId: "c1", layer: "用例", criteria: [criterion("符合")] }),
    round("重检", 3, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 4, { candidateId: "c1", layer: "流程", criteria: [criterion("符合")] }),
  ];
  assert.equal(checkRoundVerdict(fullRecheck, { checkKind: "详细设计检查", candidateId: "c1", recheckFromLayer: "模型" }), "符合", "四层重检轮全符合 = 符合");
  assert.equal(checkRoundVerdict(fullRecheck, { checkKind: "详细设计检查", candidateId: "c1", recheckFromLayer: "模型" }, ["g-x"]), "符合", "合并路径同样做 residual 排除后判定");

  const partialRecheck = [
    round("模型层检查", 1, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("三层检查", 2, { candidateId: "c1", criteria: [criterion("符合")] }),
    round("重检", 1, { candidateId: "c1", layer: "接口", criteria: [criterion("符合")] }),
    round("重检", 2, { candidateId: "c1", layer: "流程", criteria: [criterion("符合")] }),
  ];
  assert.equal(checkRoundVerdict(partialRecheck, { checkKind: "详细设计检查", candidateId: "c1", recheckFromLayer: "接口" }), "符合", "recheckFromLayer=接口：模型层取模型层检查轮、用例取三层检查轮、接口/流程取重检轮");
  const failedRecheck = partialRecheck.map((r) => (r.checkKind === "重检" && r.layer === "接口" ? round("重检", 1, { candidateId: "c1", layer: "接口", criteria: [criterion("不符合", "g-i")] }) : r));
  assert.equal(checkRoundVerdict(failedRecheck, { checkKind: "详细设计检查", candidateId: "c1", recheckFromLayer: "接口" }), "不符合", "重检层不符合 = 不符合（保持已淘汰，I7.8）");
  assert.equal(checkRoundVerdict([fullRecheck[1]], { checkKind: "重检", candidateId: "c1", recheckFromLayer: "模型" }), "不符合", "重检只覆盖模型层、其余重检层无记录 = 未判视同不符合");
  assert.equal(checkRoundVerdict([], { checkKind: "重检", candidateId: "cX", recheckFromLayer: "模型" }), null, "全无记录 = 未判 null");
  assert.equal(frozenFingerprint([
    round("详细设计检查", 1, { candidateId: "c1", designFingerprint: "fp-old", criteria: [criterion("符合")] }),
    round("重检", 1, { candidateId: "c1", layer: "模型", designFingerprint: "fp-new", criteria: [criterion("符合")] }),
  ], "c1"), "fp-new", "存在重检记录：指纹以最新重检轮为准（重检轮携带修订后新指纹）");
  assert.equal(frozenFingerprint([round("详细设计检查", 1, { candidateId: "c1", designFingerprint: "fp-old", criteria: [criterion("符合")] })], "c1"), "fp-old", "无重检记录走常规路径（默认行为不变）");
  assert.equal(frozenFingerprint([
    round("详细设计检查", 1, { candidateId: "c1", designFingerprint: "fp-old", criteria: [criterion("符合")] }),
    round("重检", 1, { candidateId: "c1", layer: "模型", designFingerprint: "fp-new", criteria: [criterion("不符合", "g-1")] }),
  ], "c1"), null, "重检轮含不符合 = 不冻结");
});

test("A2（CD-9 ②）：key 未指定 candidateId 时同 roundNo 多记录合并全部判据，判定不随数组顺序翻转，roundNo 取最大", () => {
  const r1 = round("详细设计检查", 1, { candidateId: "C", criteria: [criterion("不符合")] });
  const r2a = round("详细设计检查", 2, { candidateId: "A", criteria: [criterion("符合")] });
  const r2b = round("详细设计检查", 2, { candidateId: "B", criteria: [criterion("不符合", "g-1")] });
  const key = { checkKind: "详细设计检查" };
  assert.equal(checkRoundVerdict([r2a, r2b, r1], key), "不符合", "round2 合并判据含不符合 = 不符合");
  assert.equal(checkRoundVerdict([r1, r2b, r2a], key), "不符合", "反序传入同判（消除 reduce 只取末条的顺序敏感）");
  assert.equal(checkRoundVerdict([r2b, r1, r2a], key), "不符合", "乱序传入同判");
  assert.equal(checkRoundVerdict([r1, r2a, round("详细设计检查", 2, { candidateId: "B", criteria: [criterion("符合")] })], key), "符合", "round2 全符合 = 符合；round1 旧判据不并入（roundNo 取最大）");
});

test("B（OOB-10）：.test-only 提交跳过、非 .test 提交与含代码改动的 merge commit 命中、基线边界回退、链断裂抛设施错误", async () => {
  const repo = tmpRepo();
  const base = commitFile(repo, "task.txt", "base");
  const codeCommit = commitFile(repo, "src/app.mjs", "code change");
  const archive1 = commitFile(repo, ".test/manifest.json", "archive");
  assert.equal(await deliveryDiffCommit(deliveryOf(repo, archive1, base)), codeCommit, "跳过纯 .test 提交后命中非 .test 提交");

  git(repo, ["checkout", "-b", "dev"]);
  commitFile(repo, "src/dev.mjs", "dev change");
  git(repo, ["checkout", "main"]);
  git(repo, ["merge", "--no-ff", "-m", "merge dev", "dev"]);
  const mergeCommit = git(repo, ["rev-parse", "HEAD"]);
  const archive2 = commitFile(repo, ".test/more.json", "archive2");
  assert.equal(await deliveryDiffCommit(deliveryOf(repo, archive2, base)), mergeCommit, "含代码改动的 merge commit 不再被 git show 空 diff 误判成纯 .test 提交跳过");

  const onlyTest = commitFile(repo, ".test/late.json", "only-test");
  assert.equal(await deliveryDiffCommit(deliveryOf(repo, onlyTest, onlyTest)), onlyTest, "到达 baselineHash 仍无非 .test 提交 = I1.12 合法回退 testArchiveCommitHash");

  const missing = "f".repeat(40);
  await assert.rejects(async () => deliveryDiffCommit(deliveryOf(repo, missing, base)), /设施错误/, "指向不存在提交 = 历史读取失败抛设施错误，不再静默回退");
  await assert.rejects(async () => deliveryDiffCommit(deliveryOf(repo, "--output=/tmp/evil", base)), /参数错误/, "非 hash 形态登记在 spawn 前拒绝（防选项注入）");
});

test("C（INJ-6）：全景图抽屉脚本的状态 / 事件 / 所属实体含 HTML 标记时被转义，内联上下文做 < 防护", async () => {
  const xss = "<script>alert(1)</script>";
  const model = {
    kind: "outline",
    candidateId: "cand-x",
    contexts: [],
    entities: [{ name: "X" + xss, coreFields: ["s: a|b"], fields: [{ name: "s", type: "string" }] }],
    stateMachines: [{ ownerEntity: "X" + xss, states: ["a" + xss, "b"], initialState: "a" + xss, transitions: [{ from: "a" + xss, to: "b", event: xss }] }],
    relations: [],
  };
  const html = await renderPanoramaHtml(model);
  assert.ok(!html.includes("<script>alert"), "记录字符串拼进 innerHTML 前已转义，不存在可执行标记");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "抽屉数据以实体形态内联（state / event / ownerEntity 全部覆盖）");
  const machinesLine = html.split("\n").find((line) => line.includes("const MACHINES"));
  assert.ok(machinesLine !== undefined && !machinesLine.includes("<"), "内联 MACHINES 行无裸 <（escapeHtml 后 replaceAll 兜底不再有可替换目标）");
});

test("D+E（OOB-8 / CD-11）：platform 严格校验逐条报错、不静默归一；版本号 = 目录最大序号 + 1", async () => {
  await assert.rejects(async () => exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "claude" }])), /platform 非法/, "枚举外平台 = 用法错误");
  await assert.rejects(async () => exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "pi" }, { sessionId: "s2", platform: "Claude" }])), /第 2 条/, "非法条目报第几条");
  await assert.rejects(async () => exportSnapshot(sourcesOf([{ sessionId: "", platform: "pi" }])), /sessionId/, "空 sessionId = 用法错误");
  await assert.rejects(async () => exportSnapshot(sourcesOf([{}])), /sessionId/, "缺 sessionId = 用法错误");
  const zcode = await exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "zcode" }]));
  assert.equal(zcode.sources[0].platform, "zcode", "zcode 保真，不再把非 zcode 归一成 pi");
  const dir = mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b3-snap-"));
  const first = await exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "pi" }]), { snapshotDir: dir });
  assert.equal(first.version, 1);
  assert.equal(first.snapshotVersion, 1, "版本号写进快照体");
  assert.equal(first.path, path.join(dir, "1.json"));
  writeFileSync(path.join(dir, "1.json"), "{}", "utf8");
  writeFileSync(path.join(dir, "3.json"), "{}", "utf8");
  const next = await exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "pi" }]), { snapshotDir: dir });
  assert.equal(next.version, 4, "版本号 = latestExistingSequence + 1（不假设序号连续无洞）");
  assert.equal(next.path, path.join(dir, "4.json"));
  const legacy = await exportSnapshot(sourcesOf([{ sessionId: "s1", platform: "pi" }]));
  assert.equal(legacy.version, 1, "不传 snapshotDir 时保持既有缺省行为");
});

test("F+I（INJ-5 / ATB-6 / SFE-4）：git 入口在 spawn 前拒绝选项注入形态；无 diff 提交返回 HEAD 而非设施错误", async () => {
  const dir = os.tmpdir();
  await assert.rejects(async () => diffNameStatus("--output=/tmp/x", "a".repeat(40), dir), /参数错误/, "diffNameStatus 拒 '-output' 形态引用");
  await assert.rejects(async () => isAncestor("--independent", "a".repeat(40), dir), /参数错误/, "isAncestor 拒 merge-base 选项误用");
  await assert.rejects(async () => commitPaths(["--output=x"], "msg", dir), /参数错误/, "commitPaths 拒路径形态注入");
  await assert.rejects(async () => contentHash("--output=x", dir), /参数错误/, "contentHash 拒选项形态 rev");
  await assert.rejects(async () => diffNameStatus("HEAD", "a".repeat(40), dir), /非 commit hash 形态/, "语义为 hash 的参数拒字面 ref");

  const repo = tmpRepo();
  const base = commitFile(repo, ".test/manifest.json", "base");
  writeFileSync(path.join(repo, ".test", "more.json"), "x\n", "utf8");
  const second = await commitPaths([".test"], "trellis: archive writeback（步骤 18 终态写回）", repo);
  assert.ok(second !== base, "有 diff 时正常建 commit");
  const again = await commitPaths([".test"], "trellis: archive writeback（步骤 18 终态写回）", repo);
  assert.equal(again, second, "nothing to commit = 无 diff 不建空 commit，返回当前 HEAD（I1.12，重试幂等）");
});

test("J（SMW-6）：finishDelivery 以磁盘重读为基，不回滚并发登记；并发推进后不写已交付", async () => {
  const runDir = mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b3-finish-"));
  mkdirSync(path.join(runDir, "records"), { recursive: true });
  const diskBody = validDelivery([{ commitKind: "user-keep", hash: "a".repeat(40), step: "停等保留", at: NOW }]);
  diskBody.runDir = runDir;
  await atomicWriteJson(path.join(runDir, "records", "delivery.json"), hashEnvelope(diskBody));
  const stale = validDelivery([]);
  stale.runDir = runDir;
  const res = await finishDelivery(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ (stale)));
  assert.match(res.proofPath, /proof\.json$/);
  const written = /** @type {Record<string, unknown>} */ (await readJson(path.join(runDir, "records", "delivery.json")));
  assert.equal(written.state, "已交付");
  assert.equal(/** @type {unknown[]} */ (written.commits).length, 1, "以磁盘重读为基：并发登记的 commits 不被传入陈旧 body 覆盖");

  // 负例：基读（文件不存在 → 同步判定 null → 基 = 传入 body）之后，并发方把 state 推进；末尾校验读必见推进态
  const raceDir = mkdtempSync(path.join(os.tmpdir(), "trellis-fix-b3-finish-race-"));
  mkdirSync(path.join(raceDir, "records"), { recursive: true });
  const body2 = validDelivery([]);
  body2.runDir = raceDir;
  const pending = finishDelivery(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ (body2)));
  writeFileSync(path.join(raceDir, "records", "delivery.json"), JSON.stringify(hashEnvelope({ ...body2, state: "阻塞待用户" })), "utf8");
  await assert.rejects(() => pending, /并发推进/, "proof 组装后 state 被并发推进 = 设施错误，不写已交付");
  const after = /** @type {Record<string, unknown>} */ (await readJson(path.join(raceDir, "records", "delivery.json")));
  assert.equal(after.state, "阻塞待用户", "磁盘并发值保留，未被旧快照整体回滚");
});

test("L+M（15b slow-tests 契约 / CD-10 支撑）：契约 api 与模块导出一致；renderStatus 两态重放核对声明", async () => {
  const exportedNames = Object.keys(slowTests).filter((key) => key !== "default").sort();
  assert.deepEqual(exportedNames, ["DEFAULT_SLOW_THRESHOLD_MS", "reviewExemptions"], "模块导出清单");
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "slow-tests.mjs"), "utf8");
  const matched = source.match(/SLOW_TESTS_CONTRACT = Object\.freeze\(\{[^}]*api: \[([^\]]*)\]/);
  assert.ok(matched !== null, "契约常量在场");
  const apiNames = (matched !== null ? matched[1] : "").split(",").map((entry) => entry.trim().replaceAll("\"", "")).filter((entry) => entry.length > 0).sort();
  assert.deepEqual(apiNames, exportedNames, "契约 api 列全模块导出（15b B2 偏离修复）");

  const draft = await renderStatus(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "开发" })));
  assert.match(draft, /开发/, "主体输出不变（UC2 命中不受影响）");
  assert.match(draft, /未经重放核对（诊断草稿）/, "缺省 = 诊断草稿声明");
  const checked = await renderStatus(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "开发" })), { replayChecked: true });
  assert.match(checked, /经重放核对后渲染/, "replayChecked=true = 已核对声明");
  assert.ok(!checked.includes("未经重放核对"), "已核对声明不保留未核对措辞");
});
