// 骨架（设计期，设计代理写）：跨节点接口（同层两节点共同实现）的跨节点骨架（I8.15）；断言为行为级，待实现后去掉 skip 立即生效。
// 文件级隔离助手（9a 第 2 轮修订，G-3L-r3-2）：68d869bc 在自己的执行目录里种场景再跑——存储根 = TRELLIS_HOME 指临时目录（docs/3 §4.1），
// resolveRunDir(create) + claimActiveDelivery 登记（repoDir = process.cwd() 所在真实仓库，git 指纹只读它；runDir = 临时目录），finally 还原；不读、不写真实执行目录。
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transition, legalEvents } from "../lib/state-machine.mjs";
import { appendRecord, readRecords } from "../lib/records.mjs";
import { atomicWriteJson, claimActiveDelivery, hashEnvelope, readJson, resolveRunDir } from "../lib/store.mjs";
import { runCli } from "../cli/trellis.mjs";
import { runCaseProcess } from "../lib/executor.mjs";
import { scanCandidateMarkers } from "../lib/markers.mjs";
import { resolveTypecheckCommand } from "../lib/typecheck.mjs";
import { writePanorama } from "../lib/diagram.mjs";
import { renderStatus } from "../lib/views.mjs";
import { buildProof } from "../lib/proof.mjs";
import { STAGE_CARD_FILES } from "../reference/index.mjs";
import { currentHead } from "../lib/git.mjs";

const TODO = { skip: "待阶段 1–5 实现（相关 lib 骨架当前 throw notImplemented）" };

const REPO_DIR = process.cwd();
const NOW = () => new Date().toISOString();

/**
 * 文件级隔离助手：TRELLIS_HOME 指临时目录 → resolveRunDir(create) → claimActiveDelivery → fn(runDir) → finally 还原。
 * @template T
 * @param {(runDir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRunDir(fn) {
  const previousHome = process.env.TRELLIS_HOME;
  process.env.TRELLIS_HOME = mkdtempSync(join(tmpdir(), "trellis-xnode-home-"));
  try {
    const { runDir } = await resolveRunDir({ repoDir: REPO_DIR, branch: "main", delivery: "d-xnode" }, process.env, { create: true });
    await claimActiveDelivery(REPO_DIR, { runDir, branch: "main", createdAt: NOW() });
    mkdirSync(join(runDir, "log"), { recursive: true });
    mkdirSync(join(runDir, "state"), { recursive: true });
    return await fn(runDir);
  } finally {
    if (previousHome === undefined) delete process.env.TRELLIS_HOME;
    else process.env.TRELLIS_HOME = previousHome;
  }
}

/** 4b 前置：交付在 需求（日志第 1 行 + state 视图）、需求聚合带 candidatesCommitHash（候选已 commit）且无未处置待裁决项；15b 前置不种
 * @param {string} runDir
 */
async function plantCandidateCommitted(runDir) {
  const head = /** @type {string} */ (await currentHead());
  /** trellis-annotation: RS-35 / DR-3 样本数据补哈希信封（G-9a-np-1），断言不变 */
  appendFileSync(join(runDir, "log", "transitions.jsonl"), JSON.stringify(hashEnvelope({ seq: 1, machine: "delivery", event: "配置已填写·对话快照已导出", from: "（初始）", to: "需求", at: NOW() })) + "\n");
  await atomicWriteJson(join(runDir, "state", "delivery.json"), hashEnvelope({ machine: "delivery", state: "需求", updatedAt: NOW() }));
  /** trellis-annotation: RS-35 种子数据补 schema 必填字段 currentModels（样本数据非断言），断言不变 */
  await appendRecord(runDir, "Requirement", { statedGoals: [{ requirementId: "R1", intentRef: "fixture:m-1", excerpt: "用技能自己开发自己", state: "已接住" }], useCases: [], pendingRulings: [], candidatesCommitHash: head, state: "概要检查中", currentModels: [{ context: "trellis 技能自开发", responsibility: "交付流程编排与门禁执行", entities: [{ name: "交付", coreFields: ["state"], associations: [] }], stateMachines: [], problems: [] }] });
}

/** trellis-case:5a3cceff-ad0d-4038-9eef-2610d8805c5b (caseId 5a3cceff-ad0d-4038-9eef-2610d8805c5b) */
test("跨节点接口 TransitionKernelApi（N1 状态机内核 + N2 记录层）：一次转移的落盘事务", {}, async () => {
  const runDir = mkdtempSync(join(tmpdir(), "trellis-kernel-"));
  const moved = await transition("delivery", "概要设计检查已通过（符合候选集非空）·待裁决需求已处置", { gateRecordId: "g-3a-1" });
  assert.equal(moved.to, "对齐①");
  /** trellis-annotation: RS-36 样本记录补齐 GateRecord 必填字段（duration / inputFingerprint），断言不变；冻结骨架原记录会被 N2 schema 拒写 */
  const id = await appendRecord(runDir, "GateRecord", { stage: "需求", result: "通过", duration: { wallMs: 0 }, inputFingerprint: { head: "0000000000000000000000000000000000000000", changedFiles: [] } });
  assert.ok(id, "门禁记录写盘并回执 id");
  await atomicWriteJson(runDir + "/state/delivery.json", { machine: "delivery", state: moved.to });
  const back = await readJson(runDir + "/state/delivery.json");
  assert.deepEqual(back, { machine: "delivery", state: "对齐①" });
  assert.ok((await readRecords(runDir, "GateRecord")).length >= 1);
  assert.ok((await legalEvents("delivery", moved.to)).length > 0);
});

/** trellis-case:68d869bc-ca98-41c8-8969-aeeac43e9772 (caseId 68d869bc-ca98-41c8-8969-aeeac43e9772) */
test("跨节点接口 CliValidationApi / RunCliOptions（N3 校验基建、N4 CLI 接线、N5 门禁执行）：gate 经注入位调度校验并落门禁记录", async () => {
  await withRunDir(async (runDir) => {
    const resolved = await resolveTypecheckCommand({ languageType: ["mjs", "ts"], tierThresholds: { nodeCount: 12, layerCount: 3, newModuleCount: 30, requiredTouchFileCount: 8, caseCount: 10, e2eCaseCount: 1 } });
    assert.match(resolved.command, /tsc/);
    const marks = await scanCandidateMarkers("/** @candidate trellis:A */\nexport const X = 1;", "a.mjs");
    assert.equal(marks.length, 1);
    // 隔离助手：种齐 4b 前置（候选已 commit），不种 15b 前置；三次 gate 各落一条门禁执行记录，只写临时执行目录
    await plantCandidateCommitted(runDir);
    assert.equal(await runCli(["gate", "4b"], { stdout: () => {}, stderr: () => {} }, { typecheckCommand: "true" }), 0, "校验齐备时 4b 门禁通过退出 0（类型检查走注入位 typecheckCommand 的轻量命令）");
    // 接缝证明：注入一条必失败的类型检查命令，门禁必须判红——证明 N4 的第三参数经 N5 runGate 透传到 N3 的校验，而不是落到缺省 tsc；
    // 两条注入命令用 shell 内建 true / false（退出码 0 / 1），不起 node 子进程：省的是本 case 的 CPU 预算，不是证明力
    const injected = await runCli(["gate", "4b"], { stdout: () => {}, stderr: () => {} }, { typecheckCommand: "false" });
    assert.equal(injected, 1, "注入的失败命令被透传 = 类型检查判红退出 1（I3.15）");
    assert.equal(await runCli(["gate", "15b"], { stdout: () => {}, stderr: () => {} }), 1, "前置记录缺失时门禁判红退出 1");
  });
});

/** trellis-case:02b42ab9-2b2b-445f-8e28-51e4643971e0 (caseId 02b42ab9-2b2b-445f-8e28-51e4643971e0) */
test("跨节点接口 GateViewApi（N5 门禁与执行 + N6 派生与视图）：门禁结果与执行尝试进 status / 全景图", async () => {
  const attempt = await runCaseProcess('node -e ""', { cwd: ".", timeoutMs: 5000 });
  assert.equal(typeof attempt.cpuMs, "number", "N5 侧：runCaseProcess 产出 CaseAttempt 的 cpuMs");
  assert.equal(typeof attempt.wallMs, "number", "N5 侧：CaseAttempt 带墙钟（只记录不参与判定）");
  const written = await writePanorama(mkdtempSync(join(tmpdir(), "trellis-gateview-")), "outline", "A");
  assert.equal(written.ok, true);
  const text = await renderStatus(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "开发" })));
  assert.match(text, /开发/);
});

/** trellis-case:92037ea7-1d19-4ff3-9b78-cae6736da8c8 (caseId 92037ea7-1d19-4ff3-9b78-cae6736da8c8) */
test("跨节点接口 ProofProtocolApi（N7 完成证明 + N8 协议文本）：证明九字段与阶段卡 19 对账", TODO, async () => {
  assert.ok("19" in STAGE_CARD_FILES, "阶段卡索引须含步骤 19（完成证明生成与已交付原子转移）");
  const proof = await buildProof(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "验收" })));
  assert.ok("acceptanceVerdict" in proof);
});
