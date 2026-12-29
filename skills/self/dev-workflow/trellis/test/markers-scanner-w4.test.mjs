// W4 工作包测试：七种函数形态识别、候选后缀归属、首条非标记不识别、标记助手排除、
// blobHash 与 git 同式、节点归属三类红绿、preNodes 预声明、删除节点标记重写、四类标题前缀、快照规范化。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  TEST_TITLE_PREFIXES,
  classifyTestTitle,
  checkNodeOwnership,
  declarePreNodes,
  rewriteDeletedNodeMarkers,
  scanMarkers,
  snapshotMarkerInventory,
} from "../lib/markers-scanner.mjs";

/**
 * 造隔离临时任务仓（每测试独立目录，互不污染）。
 * @returns {string}
 */
function makeTmpRepo() {
  return mkdtempSync(join(tmpdir(), "w4-markers-"));
}

/**
 * assert.throws 携带错误验证函数（shim 的 throws 未收验证函数重载，node:assert 实际支持；
 * 验证函数原样传入，断言强度不变）。
 * @param {() => unknown} fn
 * @param {(error: any) => boolean} validate
 * @param {string} [message]
 * @returns {void}
 */
function assertThrowsLike(fn, validate, message) {
  assert.throws(fn, /** @type {any} */ (validate), message);
}

/**
 * @param {string} repoDir
 * @param {string} relativePath
 * @param {string} content
 */
function writeRepoFile(repoDir, relativePath, content) {
  const full = join(repoDir, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** 七种函数形态 + 候选后缀样本（骨架标记文件） */
const SEVEN_FORMS_SOURCE = `import { notImplemented } from "../runtime/js-ts.mjs";

// 普通函数
export function plainFn() {
  throw notImplemented("N-fn");
}

// 异步函数
export async function loadData() {
  throw notImplemented("N-async");
}

// 顶层常量箭头函数（箭头函数属性形态）
export const pipeline = () => {
  throw notImplemented("N-arrow-const");
};

// 类：构造器、方法、异步方法、getter/setter、箭头函数属性
export class OrderService {
  constructor() {
    throw notImplemented("N-ctor");
  }
  create() {
    throw notImplemented("N-method");
  }
  async save() {
    throw notImplemented("N-async-method");
  }
  get total() {
    throw notImplemented("N-getter");
  }
  set total(value) {
    throw notImplemented("N-setter");
  }
  run = () => {
    throw notImplemented("N-arrow-prop");
  };
}

// 对象方法（方法速记与函数表达式属性）与对象属性箭头
export const handlers = {
  dispatch() {
    throw notImplemented("N-obj-method");
  },
  step: () => {
    throw notImplemented("N-obj-arrow");
  },
  legacy: function () {
    throw notImplemented("N-obj-fnexpr");
  },
};

// 候选后缀符号（a 在登记集）；calc__zz 的 zz 不在登记集，不算候选归属
export function fetch__a() {
  throw notImplemented("N-candidate");
}

export function calc__zz() {
  throw notImplemented("N-unregistered");
}
`;

/** 首条非标记负例样本：注释 / 字符串里的同形文本、条件 throw、第二条 throw、业务 throw、参数非字面量 */
const NEGATIVE_SOURCE = `import { notImplemented } from "../runtime/js-ts.mjs";

export function mislead() {
  // throw notImplemented("N-in-comment");
  const label = 'throw notImplemented("N-in-string")';
  if (label.length > 0) throw notImplemented("N-conditional");
  return label;
}

export function lateThrow() {
  const size = 42;
  throw notImplemented("N-late");
}

export function businessThrow() {
  throw new Error("boom");
}

export function dynamicArg(nodeId) {
  throw notImplemented(nodeId);
}

export function normalImpl(value) {
  return value + 1;
}
`;

/** 标记助手样本：文件头带排除标记，体内含真实标记形态，应整体跳过 */
const RUNTIME_HELPER_SOURCE = `// trellis:runtime
export function notImplemented(nodeId) {
  return { code: "TRELLIS_NOT_IMPLEMENTED", nodeId };
}

export function helperFn() {
  throw notImplemented("N-inside-helper");
}
`;

/** 节点归属样本：类型 / schema / 表声明 + 标记节点 + 幽灵节点标记 */
const OWNERSHIP_SOURCE = `import { notImplemented } from "../runtime/js-ts.mjs";

export interface OrderSpec {
  id: string;
  total: number;
}

export const ORDER_SCHEMA = {
  required: ["id"],
};

export const TRANSITIONS = [["draft", "placed"]];

export const placeOrder = () => {
  throw notImplemented("N-fn");
};

export const ghostCarrier = () => {
  throw notImplemented("N-ghost");
};
`;

test("扫描：七种函数形态全部识别且符号路径与 kind 正确", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "src/skeleton.mjs", SEVEN_FORMS_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["src/skeleton.mjs"] });
  assert.equal(result.excludedFiles.length, 0);
  const expected = [
    ["plainFn", "function", "N-fn"],
    ["loadData", "async-function", "N-async"],
    ["pipeline", "arrow-property", "N-arrow-const"],
    ["OrderService.constructor", "constructor", "N-ctor"],
    ["OrderService.create", "method", "N-method"],
    ["OrderService.save", "async-function", "N-async-method"],
    ["OrderService.total", "getter", "N-getter"],
    ["OrderService.total", "setter", "N-setter"],
    ["OrderService.run", "arrow-property", "N-arrow-prop"],
    ["handlers.dispatch", "object-method", "N-obj-method"],
    ["handlers.step", "arrow-property", "N-obj-arrow"],
    ["handlers.legacy", "object-method", "N-obj-fnexpr"],
    ["fetch__a", "function", "N-candidate"],
    ["calc__zz", "function", "N-unregistered"],
  ];
  assert.equal(result.markers.length, expected.length, "七形态 14 个标记全部识别");
  for (const [symbol, kind, nodeId] of expected) {
    const matches = result.markers.filter((entry) => entry.symbol === symbol && entry.kind === kind);
    assert.equal(matches.length, 1, "缺或多标记符号：" + symbol + "（kind " + kind + "）");
    const marker = matches[0];
    assert.equal(marker.nodeId, nodeId, symbol + " 的 nodeId");
    assert.equal(marker.file, "src/skeleton.mjs");
    assert.equal(typeof marker.line, "number");
    assert.ok(marker.line > 0);
    assert.match(marker.blobHash, /^[0-9a-f]{40}$/);
  }
  assert.ok(result.diagnostics.length === 0, "七形态样本无诊断：" + JSON.stringify(result.diagnostics));
});

test("扫描：候选后缀符号标候选归属，未登记后缀不算", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "sample.mjs", SEVEN_FORMS_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["sample.mjs"], candidateIds: ["a"] });
  const bySymbol = new Map(result.markers.map((marker) => [marker.symbol, marker]));
  assert.equal(bySymbol.get("fetch__a")?.candidateId, "a", "登记集内后缀 a 标候选归属");
  assert.equal(bySymbol.get("calc__zz")?.candidateId, null, "zz 不在登记集 C，不算候选");
  assert.equal(bySymbol.get("plainFn")?.candidateId, null, "无后缀符号无候选归属");
});

test("扫描：首条非标记不识别（注释 / 字符串 / 条件 throw / 晚 throw / 业务 throw），动态参数进诊断", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "sample.mjs", NEGATIVE_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["sample.mjs"] });
  assert.deepEqual(result.markers.map((marker) => marker.symbol), [], "负例文件零标记");
  assert.equal(result.diagnostics.length, 1, "只有 dynamicArg 的参数非字面量进诊断");
  assert.equal(result.diagnostics[0].file, "sample.mjs");
  assert.match(result.diagnostics[0].message, /字符串字面量/);
});

test("扫描：标记助手文件按排除标记整体跳过", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "runtime/js-ts.mjs", RUNTIME_HELPER_SOURCE);
  writeRepoFile(repo, "src/app.mjs", SEVEN_FORMS_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["runtime/js-ts.mjs", "src/app.mjs"] });
  assert.deepEqual(result.excludedFiles, ["runtime/js-ts.mjs"], "带 trellis:runtime 头的文件整体跳过");
  assert.ok(result.markers.every((marker) => marker.file !== "runtime/js-ts.mjs"), "助手里 N-inside-helper 不进清单");
  assert.ok(result.markers.some((marker) => marker.file === "src/app.mjs"), "普通文件照常扫");
});

test("扫描：blobHash 与 git hash-object 同式", async () => {
  const repo = makeTmpRepo();
  const full = writeRepoFile(repo, "sample.mjs", SEVEN_FORMS_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["sample.mjs"] });
  const hashed = spawnSync("git", ["hash-object", full], { encoding: "utf8" });
  assert.equal(hashed.status, 0, "git 可用");
  assert.equal(result.markers[0].blobHash, hashed.stdout.trim(), "清单 blobHash 等于 git blob 标准哈希");
});

test("节点归属：未知节点与空节点判红，标记与声明贡献判绿", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "sample.mjs", OWNERSHIP_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["sample.mjs"] });
  const preNodes = declarePreNodes([
    { id: "N-fn", title: "下单" },
    { id: "N-type-node", declares: { types: ["OrderSpec"], schemas: ["ORDER_SCHEMA"], tables: ["TRANSITIONS"] } },
    { id: "N-empty", title: "空节点" },
  ]);
  const ownership = checkNodeOwnership(result, preNodes);
  assert.equal(ownership.ok, false);
  const statusById = new Map(ownership.nodeStatuses.map((entry) => [entry.id, entry]));
  assert.equal(statusById.get("N-fn")?.status, "ok", "有标记指向 → 绿");
  assert.equal(statusById.get("N-fn")?.markerCount, 1);
  assert.equal(statusById.get("N-type-node")?.status, "ok", "声明贡献命中 → 绿");
  assert.deepEqual(statusById.get("N-type-node")?.declaredHits, ["OrderSpec", "ORDER_SCHEMA", "TRANSITIONS"]);
  assert.equal(statusById.get("N-empty")?.status, "empty", "无标记无声明 → 空节点红");
  assert.equal(ownership.errors.filter((error) => error.code === "empty-node").length, 1);
  assert.equal(ownership.unknownMarkers.length, 1, "N-ghost 不在预声明集 → 未知节点红");
  assert.equal(ownership.unknownMarkers[0].nodeId, "N-ghost");
  assert.equal(ownership.errors.filter((error) => error.code === "unknown-node").length, 1);

  const greenSet = declarePreNodes(["N-fn", { id: "N-type-node", declares: { types: ["OrderSpec"], schemas: ["ORDER_SCHEMA"], tables: ["TRANSITIONS"] } }, "N-ghost"]);
  const green = checkNodeOwnership(result, greenSet);
  assert.equal(green.ok, true, "全节点有骨架贡献 → 全绿");
  assert.equal(green.unknownMarkers.length, 0);
});

test("节点预声明：id 原样保留（UUID 不改值），重复 id 拒绝", () => {
  const preNodes = declarePreNodes(["N-one", { id: "N-two", title: "二号", declares: { types: ["T"] } }]);
  assert.deepEqual(preNodes.map((node) => node.id), ["N-one", "N-two"]);
  assert.equal(preNodes[1].title, "二号");
  assert.deepEqual(preNodes[1].declares, { types: ["T"] });
  assertThrowsLike(() => declarePreNodes(["N-dup", "N-dup"]), (error) => error.message.includes("重复节点 id"));
  assertThrowsLike(() => declarePreNodes([""]), (error) => error.message.includes("非空字符串"));
  assertThrowsLike(() => declarePreNodes([]), (error) => error.message.includes("非空节点数组"));
});

test("删除节点：rewriteDeletedNodeMarkers 重写指定节点标记且保留引号，无命中返回原文", async () => {
  const source = `const a = () => {
  throw notImplemented("N-old");
};
const b = () => {
  throw notImplemented('N-old');
};
const c = () => {
  throw notImplemented("N-keep");
};
`;
  const rewritten = rewriteDeletedNodeMarkers(source, "N-old", "N-new");
  assert.match(rewritten, /notImplemented\("N-new"\)/, "双引号标记重写");
  assert.match(rewritten, /notImplemented\('N-new'\)/, "单引号形态保留原引号");
  assert.match(rewritten, /notImplemented\("N-keep"\)/, "其他节点标记不动");
  assert.ok(!rewritten.includes("N-old"), "旧节点 id 无残留");
  const repo = makeTmpRepo();
  writeRepoFile(repo, "rewritten.mjs", rewritten);
  const result = await scanMarkers(repo, { filePaths: ["rewritten.mjs"] });
  assert.deepEqual(result.markers.map((marker) => marker.nodeId).sort(), ["N-keep", "N-new", "N-new"], "重写后清单指向承接节点");
  assert.equal(rewriteDeletedNodeMarkers(source, "N-absent", "N-new"), source, "无命中返回原文（纯函数）");
  assertThrowsLike(() => rewriteDeletedNodeMarkers(source, "N-same", "N-same"), (error) => error.message.includes("相同"));
});

test("测试标题：四类固定机器前缀分类", () => {
  assert.deepEqual(classifyTestTitle("[行为规格] 下单返回订单"), { category: "behavior", prefix: "[行为规格]" });
  assert.deepEqual(classifyTestTitle("[结构规格] 导出 OrderService 类"), { category: "structure", prefix: "[结构规格]" });
  assert.deepEqual(classifyTestTitle("[预期异常] 库存不足抛业务错误"), { category: "expected-failure", prefix: "[预期异常]" });
  assert.deepEqual(classifyTestTitle("[未圈入回归] 既有回归保持绿"), { category: "unwrapped-regression", prefix: "[未圈入回归]" });
  assert.deepEqual(classifyTestTitle("无前缀的既有测试"), { category: null, prefix: null }, "无机器前缀 → 缺省既有回归类");
  assert.equal(classifyTestTitle("中间 [行为规格] 不算").category, null, "前缀必须在标题开头");
  assert.deepEqual([...Object.keys(TEST_TITLE_PREFIXES)].sort(), ["behavior", "expected-failure", "structure", "unwrapped-regression"], "四类前缀定数");
});

test("快照：sorted 规范化，同输入同快照", async () => {
  const repo = makeTmpRepo();
  writeRepoFile(repo, "src/skeleton.mjs", SEVEN_FORMS_SOURCE);
  writeRepoFile(repo, "src/own.mjs", OWNERSHIP_SOURCE);
  const result = await scanMarkers(repo, { filePaths: ["src/skeleton.mjs", "src/own.mjs"] });
  const snapshot = snapshotMarkerInventory(result);
  const again = snapshotMarkerInventory(result);
  assert.deepEqual(snapshot, again, "同一 scanResult 两次快照全等");
  assert.equal(snapshot.algorithmVersion, 1);
  assert.equal(snapshot.blobHashAlgorithm, "git-blob-sha1");
  const lines = snapshot.markers.map((marker) => marker.file + ":" + String(marker.line).padStart(5, "0"));
  const sortedCopy = [...lines].sort();
  assert.deepEqual(lines, sortedCopy, "markers 按文件与行序规范化");
  for (const declaration of snapshot.declarations) {
    const names = declaration.names;
    assert.deepEqual(names, [...names].sort(), "声明名排序");
  }
  assert.ok(snapshot.declarations.some((entry) => entry.names.includes("OrderSpec")), "非函数声明集含类型名");
  assert.ok(snapshot.declarations.some((entry) => entry.names.includes("TRANSITIONS")), "非函数声明集含表常量名");
});
