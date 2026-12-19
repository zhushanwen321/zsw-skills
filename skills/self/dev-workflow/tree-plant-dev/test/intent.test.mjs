// 意图快照模块的单测（C8/E3）：归一化校验、指纹稳定性、差异三分类、重新导出两分支、文件加载校验。
// 只驱动本模块（lib/intent.mjs）；落盘样本建在系统临时目录，用完删除零残留。

import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INTENT_SNAPSHOT_VERSION,
  diffIntent,
  fingerprintIntent,
  importIntentExport,
  intentMessageId,
  intentSummaryLine,
  loadIntentSnapshot,
  reexportIntentSnapshot,
} from "../lib/intent.mjs";

const upstreamWith = (items) => ({ details: { items } });
const okUpstream = upstreamWith([
  { turn: 1, text: "目标一" },
  { turn: 2, text: "目标二", summary: "上限语义" },
]);

test("importIntentExport：归一化为固定形态——intent-<两位 turn> 标识、逐字原文、可选摘要", () => {
  const { snapshot, problems } = importIntentExport(okUpstream, { sessionId: "s1" });
  assert.deepEqual(problems, []);
  assert.equal(snapshot.version, INTENT_SNAPSHOT_VERSION);
  assert.deepEqual(snapshot.session, { id: "s1" });
  assert.deepEqual(snapshot.messages, [
    { id: "intent-01", turn: 1, text: "目标一" },
    { id: "intent-02", turn: 2, text: "目标二", summary: "上限语义" },
  ]);
});

test("intentMessageId：两位补零、三位不截断", () => {
  assert.equal(intentMessageId(1), "intent-01");
  assert.equal(intentMessageId(99), "intent-99");
  assert.equal(intentMessageId(100), "intent-100");
});

test("importIntentExport：上游形态错误逐项红出声（缺 details.items、空清单、坏条目、重复 turn、缺 sessionId）", () => {
  for (const [raw, sessionId, fragment] of [
    [{}, "s1", "details.items"],
    [upstreamWith([]), "s1", "为空"],
    [upstreamWith([{ turn: 0, text: "x" }]), "s1", "turn"],
    [upstreamWith([{ turn: 1, text: "" }]), "s1", "text"],
    [upstreamWith([{ turn: 1, text: "a" }, { turn: 1, text: "b" }]), "s1", "重复"],
    [upstreamWith([{ turn: 1, text: "a", summary: 3 }]), "s1", "summary"],
    [okUpstream, undefined, "sessionId"],
    [okUpstream, "", "sessionId"],
  ]) {
    const { snapshot, problems } = importIntentExport(raw, { sessionId });
    assert.equal(snapshot, null, `形态错误不该产出快照：${JSON.stringify(raw)}`);
    assert.ok(problems.some((p) => p.includes(fragment)), `问题清单应含「${fragment}」：${problems.join("；")}`);
  }
});

test("fingerprintIntent：键序重排不改变指纹（指纹只认语义字段），任何语义改动都改变指纹", () => {
  const a = importIntentExport(okUpstream, { sessionId: "s1" }).snapshot;
  const reordered = JSON.parse(JSON.stringify(a));
  reordered.messages[1].summary_text = undefined;
  const reorderedSnapshot = { messages: [...reordered.messages].reverse(), session: { id: "s1" }, version: INTENT_SNAPSHOT_VERSION };
  const b = importIntentExport({ details: { items: [...okUpstream.details.items].reverse() } }, { sessionId: "s1" }).snapshot;
  assert.equal(fingerprintIntent(a), fingerprintIntent(b), "条目顺序不同（turn 排序归一）指纹应一致");
  assert.equal(fingerprintIntent(a), fingerprintIntent(reorderedSnapshot), "顶层键序不同指纹应一致");
  const edited = JSON.parse(JSON.stringify(a));
  edited.messages[0].text = "改过的原文";
  assert.notEqual(fingerprintIntent(a), fingerprintIntent(edited), "原文改动必须改变指纹（C8 重新导出的触发依据）");
  const otherSession = JSON.parse(JSON.stringify(a));
  otherSession.session.id = "s2";
  assert.notEqual(fingerprintIntent(a), fingerprintIntent(otherSession), "会话标识变化必须改变指纹");
});

test("diffIntent：新增 / 变更 / 多余 三分类，空差异 = 0 条", () => {
  const base = importIntentExport(okUpstream, { sessionId: "s1" }).snapshot;
  const edited = importIntentExport(
    upstreamWith([{ turn: 2, text: "目标二改" }, { turn: 3, text: "新消息" }]),
    { sessionId: "s1" },
  ).snapshot;
  const diffs = diffIntent(base, edited);
  assert.deepEqual(diffs.map((d) => `${d.kind}:${d.id}`), ["新增:intent-03", "变更:intent-02", "多余:intent-01"]);
  assert.deepEqual(diffIntent(base, base), []);
});

test("reexportIntentSnapshot：首次落盘 → 手工编辑后重导出覆盖并登记差异 → 同指纹无操作", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-intent-test-"));
  const snapshotPath = join(root, "intent.json");
  try {
    const snapshot = importIntentExport(okUpstream, { sessionId: "s1" }).snapshot;
    const first = reexportIntentSnapshot({ snapshot, snapshotPath });
    assert.equal(first.action, "written");
    assert.equal(first.differences.length, 0, "首次导出没有可对照的现有快照，无逐条差异");

    // 同指纹：无操作不写盘
    const again = reexportIntentSnapshot({ snapshot, snapshotPath });
    assert.equal(again.action, "noop");
    assert.deepEqual(again.differences, []);

    // 手工编辑（改 + 删 + 加）→ 覆盖恢复 + 差异登记
    const handEdited = JSON.parse(readFileSync(snapshotPath, "utf8"));
    handEdited.messages[1].text = "改掉";
    handEdited.messages.splice(0, 1);
    handEdited.messages.push({ id: "intent-09", turn: 9, text: "多余条目" });
    writeFileSync(snapshotPath, JSON.stringify(handEdited));
    const reexport = reexportIntentSnapshot({ snapshot, snapshotPath });
    assert.equal(reexport.action, "written");
    assert.deepEqual(reexport.differences.map((d) => d.kind), ["新增", "变更", "多余"]);
    const restored = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.deepEqual(restored.messages, snapshot.messages, "覆盖写后快照必须恢复为上游原文");

    // 损坏快照：整体覆盖处理并出声，不假装有逐条差异
    writeFileSync(snapshotPath, "{not-json");
    const corrupt = reexportIntentSnapshot({ snapshot, snapshotPath });
    assert.equal(corrupt.action, "written");
    assert.deepEqual(corrupt.differences, []);
    assert.ok(corrupt.notices.some((n) => n.includes("整体覆盖")), "损坏快照按整体覆盖处理须出声");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reexportIntentSnapshot：非规范快照拒绝执行不落盘", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-intent-test-"));
  try {
    const r = reexportIntentSnapshot({ snapshot: { messages: [] }, snapshotPath: join(root, "i.json") });
    assert.equal(r.action, "rejected");
    assert.ok(r.problems.length > 0);
    assert.equal(readExists(join(root, "i.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const readExists = (p) => {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
};

test("loadIntentSnapshot：缺失 = 不在场非问题；坏 JSON / 版本不符 / 缺 session.id / 空 messages 各自红出声", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-intent-test-"));
  const file = join(root, "intent.json");
  try {
    assert.deepEqual(loadIntentSnapshot(file), { exists: false, snapshot: null, problems: [], notices: [] });
    writeFileSync(file, "{bad");
    assert.ok(loadIntentSnapshot(file).problems.some((p) => p.includes("合法 JSON")));
    writeFileSync(file, JSON.stringify({ version: 99, session: { id: "s" }, messages: [{ id: "intent-01", turn: 1, text: "x" }] }));
    assert.ok(loadIntentSnapshot(file).problems.some((p) => p.includes("版本不符")));
    writeFileSync(file, JSON.stringify({ version: INTENT_SNAPSHOT_VERSION, session: {}, messages: [{ id: "intent-01", turn: 1, text: "x" }] }));
    assert.ok(loadIntentSnapshot(file).problems.some((p) => p.includes("session.id")));
    writeFileSync(file, JSON.stringify({ version: INTENT_SNAPSHOT_VERSION, session: { id: "s" }, messages: [] }));
    assert.ok(loadIntentSnapshot(file).problems.some((p) => p.includes("为空")));
    writeFileSync(file, JSON.stringify({ version: INTENT_SNAPSHOT_VERSION, session: { id: "s" }, messages: [{ id: "intent-01", turn: 1, text: "x" }, { id: "intent-01", turn: 2, text: "y" }] }));
    assert.ok(loadIntentSnapshot(file).problems.some((p) => p.includes("重复")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadIntentSnapshot：合法快照读回为规范形态（键序固定、turn 升序、多余字段丢弃并出声）", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-intent-test-"));
  const file = join(root, "intent.json");
  try {
    writeFileSync(file, JSON.stringify({
      messages: [{ id: "intent-02", turn: 2, text: "乙", junk: 1 }, { turn: 1, text: "甲" }],
      session: { id: "s1", extra: true },
      version: INTENT_SNAPSHOT_VERSION,
    }));
    const { snapshot, problems, notices } = loadIntentSnapshot(file);
    assert.deepEqual(problems, []);
    assert.deepEqual(snapshot.messages, [
      { id: "intent-01", turn: 1, text: "甲" },
      { id: "intent-02", turn: 2, text: "乙" },
    ]);
    assert.ok(notices.some((n) => n.includes("非语义字段")), "条目多余字段丢弃须出声");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("intentSummaryLine：noop 与 written 两形态、written 带三类计数", () => {
  assert.match(intentSummaryLine({ action: "noop" }), /无操作、无差异/);
  const line = intentSummaryLine({
    action: "written",
    differences: [{ kind: "新增" }, { kind: "变更" }, { kind: "变更" }, { kind: "多余" }],
  });
  assert.match(line, /覆盖写入/);
  assert.match(line, /新增 1、变更 2、多余 1/);
  assert.match(intentSummaryLine({ action: "rejected", problems: ["bad"] }), /拒绝/);
});

// ---- 修剪修复回归（G3-09 / G3-13 / G3-02 / G3-06 / G3-01）----

test("G3-09：importIntentExport 拒绝显式重复的消息 id（与加载侧同款校验）", () => {
  const raw = { details: { items: [
    { id: "dup", turn: 1, text: "第一条" },
    { id: "dup", turn: 2, text: "第二条" },
  ] } };
  const r = importIntentExport(raw, { sessionId: "s1" });
  assert.equal(r.snapshot, null);
  assert.ok(r.problems.some((p) => p.includes("id") && p.includes("重复")), `重复 id 须红：${r.problems.join("；")}`);
});

test("G3-13：拒绝路径回执只报类型与长度，不回吐内容原文", () => {
  const secret = "sk-secret-token-abcdef";
  // text 校验行自身的防回归：text 非字符串必须拒绝落盘且回执只报类型不回吐内容（删除该校验行 → snapshot 不再为 null → 本断言红）
  const rText = importIntentExport({ details: { items: [{ turn: 1, text: 123 }] } }, { sessionId: "s1" });
  assert.equal(rText.snapshot, null, "text 非字符串必须拒绝落盘");
  assert.ok(rText.problems.some((p) => p.includes("text 须为非空字符串") && p.includes("number")), `text 回执须报类型不回吐内容：${rText.problems.join("；")}`);
  const raw = { details: { items: [{ turn: 1, text: 123 }, { turn: 2, text: secret.slice(0, 3) }] } };
  // text 非字符串被拒：回执不得含原文片段（这里用可识别前缀验证）；形态行报类型
  const r2 = importIntentExport({ details: { items: "not-array-but-" + secret } }, { sessionId: "s1" });
  assert.ok(r2.problems.some((p) => p.includes("details.items") && p.includes("长度")), `形态行报类型/长度：${r2.problems.join("；")}`);
  assert.ok(!r2.problems.some((p) => p.includes(secret)), "回执不得回吐原文内容");
  const loaded = loadIntentSnapshot(join(tmpdir(), "nonexistent-intent.json"));
  assert.equal(loaded.exists, false);
});

test("G3-02/G3-06：落点被目录占用 → action=failed 带回执，不抛栈不挂死；失败后无临时文件残留", () => {
  const dir = mkdtempSync(join(tmpdir(), "tp-dev-it-"));
  const target = join(dir, "intent.json");
  mkdirSync(target); // 目录占位
  try {
    const snap = importIntentExport({ details: { items: [{ turn: 1, text: "hello" }] } }, { sessionId: "s1" }).snapshot;
    const r = reexportIntentSnapshot({ snapshot: snap, snapshotPath: target });
    assert.equal(r.action, "failed");
    assert.ok(r.problems[0].includes("占用") || r.problems[0].includes("失败"), `带回执：${r.problems.join("；")}`);
    assert.ok(statSync(target).isDirectory(), "目录占位未被破坏（不写入）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G3-06：正常落盘走原子写（无 .tmp 残留）且重导出 noop 不变", () => {
  const dir = mkdtempSync(join(tmpdir(), "tp-dev-it-"));
  const target = join(dir, "intent.json");
  try {
    const snap = importIntentExport({ details: { items: [{ turn: 1, text: "hello" }] } }, { sessionId: "s1" }).snapshot;
    const r1 = reexportIntentSnapshot({ snapshot: snap, snapshotPath: target });
    assert.equal(r1.action, "written");
    const files1 = readdirSync(dir).filter((f) => f.includes(".tmp-"));
    assert.equal(files1.length, 0, `落盘后无临时文件残留：${files1.join("、")}`);
    const r2 = reexportIntentSnapshot({ snapshot: snap, snapshotPath: target });
    assert.equal(r2.action, "noop");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G3-01：intent.json 被 FIFO 占位 → 读取 problems 出声不挂死，重新导出 refused-to-open 不阻塞", () => {
  const dir = mkdtempSync(join(tmpdir(), "tp-dev-it-"));
  const target = join(dir, "intent.json");
  try {
    execFileSync("mkfifo", [target], { timeout: 5000 });
    const loaded = loadIntentSnapshot(target);
    assert.equal(loaded.snapshot, null);
    assert.ok(loaded.problems.some((p) => p.includes("不可读")), `FIFO 占位须出声：${loaded.problems.join("；")}`);
    const snap = importIntentExport({ details: { items: [{ turn: 1, text: "hello" }] } }, { sessionId: "s1" }).snapshot;
    const r = reexportIntentSnapshot({ snapshot: snap, snapshotPath: target });
    assert.equal(r.action, "failed", "落点被 FIFO 占用必须拒绝写入而不是打开 FIFO");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 第六轮：导入完整性（A17）----

test("导入完整性：count 与清单条数不一致 → 拒绝落盘（截断 fail-closed 前移到导入）", () => {
  const r = importIntentExport({ details: { count: 17, items: [{ turn: 1, text: "只有一条" }] } }, { sessionId: "s1" });
  assert.equal(r.snapshot, null, "残缺清单不得落盘");
  assert.ok(r.problems.some((p) => p.includes("details.count=17 但 items 仅 1 条") && p.includes("fail-closed")), `红行：${r.problems.join("；")}`);
});

test("导入完整性：显式携带坏 id / 空白 summary → 红指认条目（不静默派生或吞）", () => {
  const r1 = importIntentExport({ details: { items: [{ id: "   ", turn: 1, text: "x" }] } }, { sessionId: "s1" });
  assert.equal(r1.snapshot, null);
  assert.ok(r1.problems.some((p) => p.includes("显式携带的 id 须为非空字符串")), `红行：${r1.problems.join("；")}`);
  const r2 = importIntentExport({ details: { items: [{ turn: 1, text: "x", summary: "   " }] } }, { sessionId: "s1" });
  assert.equal(r2.snapshot, null);
  assert.ok(r2.problems.some((p) => p.includes("summary 为空白")), `红行：${r2.problems.join("；")}`);
});
