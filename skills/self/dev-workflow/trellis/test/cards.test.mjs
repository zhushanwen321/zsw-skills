// 阶段 5 交付物：缺陷清单库 cards/ 9 份，每份有清单标识与必查项（L102、I9.4）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** trellis-case:53a1bdec-c2db-4309-a21d-53604df6e85a (caseId 53a1bdec-c2db-4309-a21d-53604df6e85a) */
test("cards 九份缺陷清单库：每份清单标识唯一、必查项 ≥1、不带候选标记", () => {
  const dir = path.join(ROOT, "cards");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 9, "L102 九份清单");
  const ids = new Set();
  for (const f of files) {
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    assert.ok(typeof c["清单标识"] === "string" && c["清单标识"].length > 0, f + " 缺 清单标识");
    assert.ok(!ids.has(c["清单标识"]), "清单标识重复：" + c["清单标识"]);
    ids.add(c["清单标识"]);
    assert.ok(Array.isArray(c["必查项"]) && c["必查项"].length >= 1, f + " 必查项为空");
    assert.equal(c.candidateMarker, undefined, f + " 候选标记已随 8b 清理删除，不得残留（I3.10 / I3.14）");
  }
});
