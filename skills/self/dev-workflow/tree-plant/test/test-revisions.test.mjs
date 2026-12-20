// 测试修订登记（lib/test-revisions.mjs）：改动/删除/回退三态核对、登记字段齐全性、登记文件加载
//（缺失/损坏/形态错/条目缺文件）、清单外登记 notice。临时文件建在系统临时目录，用完删除零残留；
// 等待参数无（纯文件读写）。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { loadTestRevisions, revisionProblems, sha256File, sha256FileStatus } from "../lib/test-revisions.mjs";

const ORIGINAL = "test('a', () => { assert.equal(1 + 1, 2); });\n";
const TAMPERED = "test('a', () => { assert.equal(1 + 1, 3); });\n";
const RECORD = { 文件: "test/a.test.mjs", 修订者: "实现代理 impl-01", 原因: "设计修订裁定", 关联设计问题: "run/reviews/issue-1.md" };

/** 每个用例自建任务仓样态临时目录（test/ 与 run/），返回操作句柄；用例结束即删 */
function makeRepo(initialContent) {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-revt-"));
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, "run"), { recursive: true });
  writeFileSync(join(root, "test", "a.test.mjs"), initialContent);
  const writeRevision = (records) =>
    writeFileSync(join(root, "run", "test-revisions.json"), JSON.stringify({ revisions: records }, null, 2));
  return {
    root,
    writeRevision,
    writeTest: (content) => writeFileSync(join(root, "test", "a.test.mjs"), content),
    deleteTest: () => rmSync(join(root, "test", "a.test.mjs")),
    baseline: () => [{ path: "test/a.test.mjs", sha256: sha256File(join(root, "test", "a.test.mjs")) }],
    check: (testFiles, revisions) => revisionProblems({ testFiles, revisions, cwd: root }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("sha256File：在场返回十六进制摘要，缺失返回 null 不抛异常", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const h = sha256File(join(repo.root, "test", "a.test.mjs"));
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(sha256File(join(repo.root, "test", "nope.test.mjs")), null);
  } finally {
    repo.cleanup();
  }
});

test("未改动文件：0 违规（防全判红的坏检查）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const r = repo.check(repo.baseline(), []);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.notices, []);
  } finally {
    repo.cleanup();
  }
});

test("改动无登记：违规点名文件与登记去向（C7 判据）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.writeTest(TAMPERED);
    const r = repo.check(baseline, []);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /测试文件已改动无登记/);
    assert.match(r.problems[0], /test\/a\.test\.mjs/);
    assert.match(r.problems[0], /test-revisions\.json/);
  } finally {
    repo.cleanup();
  }
});

test("改动 + 完整登记：0 违规", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.writeTest(TAMPERED);
    const r = repo.check(baseline, [RECORD]);
    assert.deepEqual(r.problems, []);
  } finally {
    repo.cleanup();
  }
});

test("改动 + 字段不全登记：违规点名缺失字段（三字段逐一核对）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.writeTest(TAMPERED);
    const cases = [
      [{ ...RECORD, 原因: "" }, /缺 原因/],
      [{ ...RECORD, 修订者: "  " }, /缺 修订者/],
      [{ 文件: "test/a.test.mjs", 修订者: "x", 原因: "y" }, /缺 关联设计问题/],
    ];
    for (const [record, pattern] of cases) {
      const r = repo.check(baseline, [record]);
      assert.equal(r.problems.length, 1, JSON.stringify(record));
      assert.match(r.problems[0], pattern);
      assert.match(r.problems[0], /字段不全/);
    }
  } finally {
    repo.cleanup();
  }
});

test("基线文件删除：无登记违规；带完整登记放行（删测试同走修订通道）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.deleteTest();
    const noRecord = repo.check(baseline, []);
    assert.match(noRecord.problems[0], /基线测试文件缺失/);
    const registered = repo.check(baseline, [RECORD]);
    assert.deepEqual(registered.problems, []);
  } finally {
    repo.cleanup();
  }
});

test("改动后回退与基线一致：不拦截，登记出 notice（改动痕迹已消失）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.writeTest(TAMPERED);
    repo.writeTest(ORIGINAL);
    const r = repo.check(baseline, [RECORD]);
    assert.deepEqual(r.problems, []);
    assert.match(r.notices[0], /与基线一致/);
  } finally {
    repo.cleanup();
  }
});

test("登记指向 testFiles 清单外文件：notice（基线保护不覆盖清单外）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const r = repo.check(repo.baseline(), [{ ...RECORD, 文件: "test/new.test.mjs" }]);
    assert.deepEqual(r.problems, []);
    assert.match(r.notices[0], /清单外/);
  } finally {
    repo.cleanup();
  }
});

test("loadTestRevisions：文件缺失 = 空登记非问题；存在标记可辨", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const missing = loadTestRevisions(join(repo.root, "run", "test-revisions.json"));
    assert.equal(missing.exists, false);
    assert.deepEqual(missing.revisions, []);
    assert.deepEqual(missing.problems, []);
    repo.writeRevision([RECORD]);
    const loaded = loadTestRevisions(join(repo.root, "run", "test-revisions.json"));
    assert.equal(loaded.exists, true);
    assert.equal(loaded.revisions.length, 1);
  } finally {
    repo.cleanup();
  }
});

test("loadTestRevisions：损坏 JSON、形态不符、条目缺文件各自报问题", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const revPath = join(repo.root, "run", "test-revisions.json");
    writeFileSync(revPath, "{ not-json");
    assert.match(loadTestRevisions(revPath).problems[0], /不是合法 JSON/);
    writeFileSync(revPath, JSON.stringify({ other: [] }));
    assert.match(loadTestRevisions(revPath).problems[0], /形态不符/);
    writeFileSync(revPath, JSON.stringify({ revisions: [{ 修订者: "x" }] }));
    assert.match(loadTestRevisions(revPath).problems[0], /缺非空字符串 文件/);
    writeFileSync(revPath, JSON.stringify([RECORD]));
    const bareArray = loadTestRevisions(revPath);
    assert.deepEqual(bareArray.problems, [], "顶层数组形态同收");
    assert.equal(bareArray.revisions.length, 1);
  } finally {
    repo.cleanup();
  }
});

test("testFiles 条目形态错：红出声（基线形态错误不能静默当核对通过）", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const r = repo.check([{ path: "test/a.test.mjs" }], []);
    assert.match(r.problems[0], /形态不符/);
    const r2 = repo.check("not-array", []);
    assert.match(r2.problems[0], /testFiles/);
  } finally {
    repo.cleanup();
  }
});

test("同一文件多条登记：全部齐全才放行，任一不全即违规", () => {
  const repo = makeRepo(ORIGINAL);
  try {
    const baseline = repo.baseline();
    repo.writeTest(TAMPERED);
    const allComplete = repo.check(baseline, [RECORD, { ...RECORD, 原因: "第二次修订" }]);
    assert.deepEqual(allComplete.problems, []);
    const oneIncomplete = repo.check(baseline, [RECORD, { ...RECORD, 关联设计问题: "" }]);
    assert.equal(oneIncomplete.problems.length, 1);
    assert.match(oneIncomplete.problems[0], /revisions\[1\]/);
  } finally {
    repo.cleanup();
  }
});

// ---- 修剪修复回归（G3-08 / G3-01）----

test("G3-08：sha256FileStatus 区分缺失（ENOENT）与不可读（EACCES），不可读不冒充缺失", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-rev-"));
  try {
    const file = join(root, "a.test.mjs");
    writeFileSync(file, "x");
    assert.equal(sha256FileStatus(join(root, "gone.mjs")).code, "ENOENT");
    execFileSync("chmod", ["000", file], { timeout: 5000 });
    const unreadable = sha256FileStatus(file);
    assert.equal(unreadable.sha256, null);
    assert.notEqual(unreadable.code, "ENOENT", `EACCES 不得折叠成 ENOENT，实测 code=${unreadable.code}`);
    execFileSync("chmod", ["644", file], { timeout: 5000 });
    assert.match(sha256FileStatus(file).sha256, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("G3-08：revisionProblems 对不可读文件与已删文件给出不同恢复动作", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-rev-"));
  try {
    const file = join(root, "a.test.mjs");
    writeFileSync(file, "x");
    execFileSync("chmod", ["000", file], { timeout: 5000 });
    const r = revisionProblems({ testFiles: [{ path: "a.test.mjs", sha256: "0".repeat(64) }], revisions: [], cwd: root });
    execFileSync("chmod", ["644", file], { timeout: 5000 });
    assert.ok(r.problems.some((p) => p.includes("不可读") && p.includes("恢复可读")), `不可读须按不可读出声：${r.problems.join("；")}`);
    assert.ok(!r.problems.some((p) => p.includes("基线测试文件缺失")), "不可读不得按缺失出声");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("G3-01：修订核对清单含 FIFO → 不可读红出声，不挂死", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-rev-"));
  try {
    execFileSync("mkfifo", [join(root, "fifo.test.mjs")], { timeout: 5000 });
    const r = revisionProblems({ testFiles: [{ path: "fifo.test.mjs", sha256: "0".repeat(64) }], revisions: [], cwd: root });
    assert.ok(r.problems.some((p) => p.includes("不可读")), `FIFO 须按不可读出声：${r.problems.join("；")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
