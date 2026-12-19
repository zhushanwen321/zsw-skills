// C8 意图快照导出探针（轻量，进程内驱动）：上游 JSON 由本地 fixture 提供（模块不调外部 CLI），走真实
// 归一化与落盘路径（importIntentExport → reexportIntentSnapshot），三段——
// ① 首次导出：intent.json 落盘、指纹在场；
// ② 手工编辑快照（改一条原文、删一条、多加一条，保持合法 JSON）→ 用同一份上游 JSON 重新导出：
//    覆盖写入恢复 + 差异登记含 变更/新增/多余 三类（C8 判据：exit 0 含「差异」）——手工编辑不是
//    合法修改通道，重新导出即恢复上游真相，差异清单是审计痕迹；
// ③ 同指纹重导出：无操作、无差异（防「每次都当覆盖写」的坏实现——同指纹必须 noop）。
// 为什么正反两向都断言：只验覆盖不验 noop 的探针，把每次都重写盘的坏实现也能放过去。
// 样本建在系统临时目录，先算完、清理、再打印退出，零残留。
// 用法：node probe/intent-export.mjs --fixture fixtures/intent-edited（--fixture 值按验收表原样传入）

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  importIntentExport,
  reexportIntentSnapshot,
  fingerprintIntent,
  intentSummaryLine,
} from "../lib/intent.mjs";

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/intent-edited）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "intent-edited") {
  die("用法：node probe/intent-export.mjs --fixture fixtures/intent-edited", "上游 JSON 由探针自建（本地 fixture 形态），--fixture 只认验收表登记的 fixtures/intent-edited");
}

/** 上游 JSON fixture：形态参照运行配置 session.cmd 产出（agent-session-reader extract --what
 *  user-messages --json 的 details.items），turn + 逐字原文；宿主真实流程用会话读取工具产出同形态。 */
const UPSTREAM = {
  details: {
    items: [
      { turn: 1, text: "T001: 重构目标是代码即文档、测试优先级高于代码" },
      { turn: 2, text: "T002: 测试空壳写完就要登记预期耗时，超 500ms 设计期被攻击" },
    ],
  },
};

const main = () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-intent-"));
  const snapshotPath = join(root, "run", "intent.json");
  let step1Fingerprint;
  let reexport;
  let noop;
  let restoredText;
  try {
    // ① 首次导出
    const imported = importIntentExport(UPSTREAM, { sessionId: "probe-session" });
    if (imported.problems.length > 0) die(`探针自检失败：上游 fixture 被归一化拒收——\n- ${imported.problems.join("\n- ")}`, "fixture 与 session.cmd 产出形态不符");
    const first = reexportIntentSnapshot({ snapshot: imported.snapshot, snapshotPath });
    if (first.action !== "written" || first.fingerprint === null) die(`探针自检失败：首次导出未落盘（action=${first.action}）`, "reexportIntentSnapshot 对缺失快照应走覆盖写分支");
    const onDisk = JSON.parse(readFileSync(snapshotPath, "utf8"));
    step1Fingerprint = fingerprintIntent(onDisk);
    if (step1Fingerprint !== first.fingerprint) die("探针自检失败：盘上快照指纹与导出返回值不一致", "落盘形态与指纹口径不一致");
    if (onDisk.messages[0].id !== "intent-01" || onDisk.messages[0].text !== UPSTREAM.details.items[0].text) {
      die("探针自检失败：消息标识或逐字原文未按约定落盘", "消息标识 = intent-<两位 turn>，原文逐字保留");
    }

    // ② 手工编辑快照（改 + 删 + 加，保持合法 JSON）→ 重新导出
    const handEdited = JSON.parse(readFileSync(snapshotPath, "utf8"));
    handEdited.messages[1].text = "被手工改掉的原文";
    handEdited.messages.splice(0, 1); // 手工删除一条（delete 会留 null 洞，用 splice 保持合法 JSON）
    handEdited.messages.push({ id: "intent-09", turn: 9, text: "手工多加的条目" });
    writeFileSync(snapshotPath, JSON.stringify(handEdited, null, 2));
    reexport = reexportIntentSnapshot({ snapshot: imported.snapshot, snapshotPath });

    // ③ 同指纹重导出
    noop = reexportIntentSnapshot({ snapshot: imported.snapshot, snapshotPath });
    restoredText = readFileSync(snapshotPath, "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // ---- 断言（全部算完后统一裁决，退出码按 C8 判据） ----
  const fails = [];
  if (reexport.action !== "written") fails.push(`重新导出未覆盖写入（action=${reexport.action}）`);
  const kinds = new Set((reexport.differences ?? []).map((d) => d.kind));
  if (!kinds.has("变更")) fails.push("差异清单缺「变更」类（手工改动的原文未被登记）");
  if (!kinds.has("新增")) fails.push("差异清单缺「新增」类（手工删除的条目未被恢复登记）");
  if (!kinds.has("多余")) fails.push("差异清单缺「多余」类（手工多加的条目未被登记）");
  const restored = JSON.parse(restoredText);
  if (restored.messages.length !== 2 || restored.messages.some((m) => m.text.includes("手工") || m.text.includes("改掉"))) {
    fails.push("覆盖写后快照未恢复为上游原文");
  }
  if (fingerprintIntent(restored) !== step1Fingerprint) fails.push("恢复后的指纹与首次导出不一致");
  if (noop.action !== "noop" || (noop.differences ?? []).length !== 0) {
    fails.push(`同指纹重导出应为无操作无差异（action=${noop.action}，差异 ${noop.differences?.length ?? "?"} 条）`);
  }
  if (fails.length > 0) {
    die(`意图快照导出探针自检失败：\n- ${fails.join("\n- ")}`, "核对 lib/intent.mjs 的归一化/指纹/差异/覆盖写实现");
  }
  console.log(`首次导出：落盘 + 指纹 ${step1Fingerprint.slice(0, 12)}…（消息标识 intent-01、intent-02）`);
  console.log(`手工编辑后重导出：${intentSummaryLine(reexport)}`);
  for (const d of reexport.differences) console.log(`  差异：${d.kind} ${d.id}——${d.detail}`);
  console.log(`同指纹重导出：${intentSummaryLine(noop)}`);
  console.log("意图快照导出探针：手工编辑被重导出覆盖恢复并登记差异清单，同指纹无操作——C8 判据成立，exit 0");
};

main();
