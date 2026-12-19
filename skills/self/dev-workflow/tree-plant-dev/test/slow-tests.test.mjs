// 慢测试扫描与豁免指纹（lib/slow-tests.mjs）：阈值边界（等于不算、超一毫秒算）、unknown 与缺
// 预算的分支语义、实测行扫出、指纹稳定性与敏感性、豁免四态归类（未豁免/缺攻击记录/指纹不符/有效）、
// 登记格式与残留 notice。纯函数，无等待。

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SLOW_THRESHOLD_MS, fingerprintExemption, reviewExemptions, scanSlowTests } from "../lib/slow-tests.mjs";

const c = (id, extra = {}) => ({ id, 命令: `node ${id}.mjs`, ...extra });

test("缺省阈值 500（G6 建议阈值）", () => {
  assert.equal(DEFAULT_SLOW_THRESHOLD_MS, 500);
});

test("扫描：wall 或 cpu 任一超阈值即慢；等于阈值不算（超一毫秒才算）", () => {
  const cases = [
    c("A", { 预算wall: 501, 预算cpu: "unknown" }),
    c("B", { 预算wall: 500, 预算cpu: "unknown" }),
    c("C", { 预算wall: 100, 预算cpu: 501 }),
    c("D", { 预算wall: 100, 预算cpu: 500 }),
  ];
  const ids = scanSlowTests(cases).map((s) => s.id);
  assert.deepEqual(ids, ["A", "C"]);
  assert.equal(scanSlowTests(cases).find((s) => s.id === "A").byBudget, true);
});

test("扫描：cpu unknown 只走墙钟分支；两预算都缺不判慢（无登记依据，缺数由预算关红）", () => {
  assert.deepEqual(scanSlowTests([c("A", { 预算wall: 100, 预算cpu: "unknown" })]).map((s) => s.id), []);
  assert.deepEqual(scanSlowTests([c("A", { 命令: "x" })]).map((s) => s.id), []);
});

test("扫描：已豁免照计（豁免只是允许更高预算，慢的规模事实不变）", () => {
  const slow = scanSlowTests([c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })]);
  assert.equal(slow.length, 1);
  assert.equal(slow[0].exempted, true);
  assert.equal(slow[0].evidenceLink, "run/reviews/a.md");
});

test("扫描：自定义阈值生效；阈值非法抛错不静默", () => {
  assert.deepEqual(scanSlowTests([c("A", { 预算wall: 300 })], { slowTestThresholdMs: 200 }).map((s) => s.id), ["A"]);
  assert.throws(() => scanSlowTests([c("A", { 预算wall: 300 })], { slowTestThresholdMs: 0 }), /slowTestThresholdMs/);
  assert.throws(() => scanSlowTests([c("A")], { slowTestThresholdMs: "500" }), /slowTestThresholdMs/);
});

test("扫描：实测行超阈也入队（预算或实测任一超阈）——墙钟兼容 ms 字段", () => {
  const cases = [c("A", { 预算wall: 100, 预算cpu: "unknown" })];
  const slow = scanSlowTests(cases, { rows: [{ id: "A", ms: 800, cpuMs: "unknown" }] });
  assert.equal(slow.length, 1);
  assert.equal(slow[0].byMeasured, true);
  assert.equal(slow[0].measuredWallMs, 800);
  assert.match(slow[0].reasons[0], /实测墙钟 800ms/);
});

test("扫描：实测 cpu unknown 不判慢；实测 cpu 数字超阈判慢", () => {
  const cases = [c("A", { 预算wall: 100, 预算cpu: "unknown" })];
  assert.deepEqual(scanSlowTests(cases, { rows: [{ id: "A", ms: 100, cpuMs: "unknown" }] }).map((s) => s.id), []);
  const slow = scanSlowTests(cases, { rows: [{ id: "A", ms: 100, cpuMs: 900 }] });
  assert.equal(slow.length, 1);
  assert.match(slow[0].reasons[0], /实测 CPU 900ms/);
});

test("指纹：同登记稳定；id、命令、预算wall、预算cpu 任一变化指纹即变", () => {
  const base = c("A", { 预算wall: 600, 预算cpu: "unknown" });
  const fp = fingerprintExemption(base);
  assert.equal(fp, fingerprintExemption({ ...base }));
  assert.notEqual(fp, fingerprintExemption({ ...base, id: "B" }));
  assert.notEqual(fp, fingerprintExemption({ ...base, 命令: "node other.mjs" }));
  assert.notEqual(fp, fingerprintExemption({ ...base, 预算wall: 1500 }));
  assert.notEqual(fp, fingerprintExemption({ ...base, 预算cpu: 200 }));
  assert.notEqual(fp, fingerprintExemption({ ...base, 预算cpu: undefined }), "unknown 与未登记是不同口径");
  assert.equal(fp, fingerprintExemption({ ...base, 场景: "改措辞不影响攻击对象" }), "描述性字段不参与指纹");
});

test("豁免四态：无证据链接 = 未豁免入队", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown" })];
  const r = reviewExemptions(cases, []);
  assert.equal(r.queue.length, 1);
  assert.equal(r.queue[0].kind, "未豁免");
  assert.equal(r.invalidExemptions.length, 0);
});

test("豁免四态：证据链接空串 = 未豁免（模板「没有豁免留空字符串」口径）", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "" })];
  const r = reviewExemptions(cases, []);
  assert.equal(r.queue[0].kind, "未豁免");
});

test("豁免四态：有链接无攻击记录 = 缺攻击记录，列入须重新攻击清单并入队", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })];
  const r = reviewExemptions(cases, []);
  assert.equal(r.invalidExemptions[0].kind, "缺攻击记录");
  assert.equal(r.queue.length, 1);
});

test("豁免四态：攻击后预算或命令变更 = 指纹不符，明细含失效与重新攻击指引", () => {
  const cases = [c("A", { 预算wall: 1500, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })];
  const oldFp = fingerprintExemption({ ...cases[0], 预算wall: 600 });
  const r = reviewExemptions(cases, [{ id: "A", fingerprint: oldFp }]);
  assert.equal(r.invalidExemptions[0].kind, "指纹不符");
  assert.match(r.invalidExemptions[0].detail, /失效/);
  assert.match(r.invalidExemptions[0].detail, /重新攻击/);
  assert.equal(r.validExemptions.length, 0);
  assert.equal(r.queue.length, 1, "失效豁免同步入攻击队列");
});

test("豁免四态：指纹匹配 + 证据链接在场 = 有效豁免，不入队", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })];
  const r = reviewExemptions(cases, [{ id: "A", fingerprint: fingerprintExemption(cases[0]) }]);
  assert.equal(r.validExemptions.length, 1);
  assert.equal(r.queue.length, 0);
  assert.equal(r.invalidExemptions.length, 0);
  assert.equal(r.problems.length, 0);
});

test("豁免登记格式：非对象、缺 id、缺指纹各自红出声；缺指纹记录不参与核对", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })];
  const r = reviewExemptions(cases, [null, { fingerprint: "x" }, { id: "A" }]);
  assert.equal(r.problems.length, 3);
  assert.ok(r.problems.some((p) => p.includes("不是对象")));
  assert.ok(r.problems.some((p) => p.includes("缺 id")));
  assert.ok(r.problems.some((p) => p.includes("缺内容指纹")));
  assert.equal(r.invalidExemptions[0].kind, "缺攻击记录", "缺指纹的记录不能冒充有效豁免");
});

test("同 id 多条攻击记录取最后一条（后写覆盖 = 最近一轮）", () => {
  const cases = [c("A", { 预算wall: 1200, 预算cpu: "unknown", 豁免证据链接: "run/reviews/a.md" })];
  const fp = fingerprintExemption(cases[0]);
  const stale = reviewExemptions(cases, [{ id: "A", fingerprint: "old" }, { id: "A", fingerprint: fp }]);
  assert.equal(stale.validExemptions.length, 1);
  const regressed = reviewExemptions(cases, [{ id: "A", fingerprint: fp }, { id: "A", fingerprint: "old" }]);
  assert.equal(regressed.invalidExemptions.length, 1);
});

test("不拦截的口径行：残留记录与非慢 case 的多余豁免链接出 notice", () => {
  const cases = [
    c("A", { 预算wall: 100, 预算cpu: "unknown", 豁免证据链接: "run/reviews/gone.md" }),
    c("B", { 预算wall: 100, 预算cpu: "unknown" }),
  ];
  const r = reviewExemptions(cases, [{ id: "B", fingerprint: fingerprintExemption(cases[1]) }]);
  assert.equal(r.queue.length, 0);
  assert.equal(r.problems.length, 0);
  assert.ok(r.notices.some((n) => n.includes("A") && n.includes("豁免无必要")));
  assert.ok(r.notices.some((n) => n.includes("B") && n.includes("无对应慢测试")));
});

test("rows 用 wallMs 字段名同样识别（任务书口径）", () => {
  const slow = scanSlowTests([c("A", { 预算wall: 100 })], { rows: [{ id: "A", wallMs: 900, cpuMs: "unknown" }] });
  assert.equal(slow.length, 1);
});

// ---- 修剪修复回归（F8）----

test("F8：evidenceExists 接线时，链接指向不存在的文件 = 豁免不可采信（入攻击队列）", () => {
  const c = { id: "S1", 命令: "slow", 预算wall: 1500, 预算cpu: "unknown", 豁免证据链接: "run/reviews/不存在.md" };
  const rec = [{ id: "S1", fingerprint: fingerprintExemption(c) }];
  const r = reviewExemptions([c], rec, { rows: [], slowTestThresholdMs: 500, evidenceExists: () => false });
  assert.equal(r.validExemptions.length, 0, "指纹匹配但记录文件不在场，不得判有效豁免");
  assert.equal(r.invalidExemptions.filter((e) => e.kind === "证据链接无效").length, 1);
  assert.equal(r.queue.length, 1, "豁免不可采信须回攻击队列");
});

test("F8：evidenceExists 为真（记录在场且含 case id）+ 指纹匹配 = 有效豁免", () => {
  const c = { id: "S1", 命令: "slow", 预算wall: 1500, 预算cpu: "unknown", 豁免证据链接: "run/reviews/has.md" };
  const rec = [{ id: "S1", fingerprint: fingerprintExemption(c) }];
  const r = reviewExemptions([c], rec, { rows: [], slowTestThresholdMs: 500, evidenceExists: (link, id) => link.includes("has.md") && id === "S1" });
  assert.equal(r.validExemptions.length, 1);
  assert.equal(r.queue.length, 0);
});

test("F8：未接 evidenceExists（纯函数调用方）不核链接，行为不变", () => {
  const c = { id: "S1", 命令: "slow", 预算wall: 1500, 预算cpu: "unknown", 豁免证据链接: "run/reviews/x.md" };
  const rec = [{ id: "S1", fingerprint: fingerprintExemption(c) }];
  const r = reviewExemptions([c], rec, { rows: [], slowTestThresholdMs: 500 });
  assert.equal(r.validExemptions.length, 1, "无核验函数时保持旧口径（链接核验是门禁接线职责）");
});
