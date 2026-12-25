// 骨架（设计期，设计代理写）：断言为行为级，待实现落地后去掉 skip 立即生效（I8.7）。
import test from "node:test";
import assert from "node:assert/strict";
import { exportSnapshot, diffSnapshots } from "../lib/snapshot.mjs";
import { renderStatus, writeView } from "../lib/views.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TODO = { skip: "待阶段 3 实现（lib/snapshot.mjs、lib/views.mjs 骨架当前 throw notImplemented）" };

/** @candidate trellis:A */
/** trellis-case:fdfc5afd-c3fa-4f1d-ada3-b0dc4214396d (caseId fdfc5afd-c3fa-4f1d-ada3-b0dc4214396d) */
test("视图：对话快照导出与重导出差分、status 渲染与只读视图落盘", TODO, async () => {
  const snap = await exportSnapshot([{ sessionId: "s-1", platform: "pi", relationNote: "本次需求来源" }]);
  assert.equal(typeof snap.snapshotVersion, "number");
  assert.ok(Array.isArray(snap.userMessages));
  const diff = await diffSnapshots(snap, snap);
  assert.deepEqual(diff, { added: 0, removed: 0, changed: 0 });
  const text = await renderStatus(/** @type {import("../lib/types.d.ts").Delivery} */ (/** @type {unknown} */ ({ state: "需求" })));
  assert.match(text, /需求/);
  const out = await writeView(mkdtempSync(join(tmpdir(), "trellis-view-")), "status.md", text);
  assert.match(out, /status\.md$/);
});
