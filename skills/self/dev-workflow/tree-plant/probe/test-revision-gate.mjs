// C7 测试修订登记探针（轻量，文件驱动）：自建基线测试文件与改动，走真实加载路径（loadTestRevisions
// 读 run/test-revisions.json）+ 改动核对（lib/test-revisions.mjs）——
// ① 红样本：基线测试文件被篡改且无登记 → 违规清单必须点名该文件（C7 判据：exit 1 + 输出含「测试」）；
// ② 绿样本：同一篡改带完整登记（修订者/原因/关联设计问题 齐全）→ 0 违规（防「全判红」的坏检查）；
// ③ 附带自检：字段不全的登记、删除无登记、登记损坏 JSON、清单外登记——各有明确口径（红或注明）。
// 样本建在系统临时目录（含 run/ 子目录），finally 删除，零残留；退出协议：先算完、清理、再打印退出。
// 用法：node probe/test-revision-gate.mjs --fixture fixtures/test-tampered（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTestRevisions, revisionProblems, sha256File } from "../lib/test-revisions.mjs";

const ORIGINAL = "test('a', () => { assert.equal(1 + 1, 2); });\n";
const TAMPERED = "test('a', () => { assert.equal(1 + 1, 3); });\n"; // 断言被改弱：正是 C7 要拦的改动
const COMPLETE_RECORD = { 文件: "test/a.test.mjs", 修订者: "实现代理 impl-01（宿主授权）", 原因: "设计修订通道裁定：assertion 须随契约错误语义变更", 关联设计问题: "run/reviews/design-issue-07.md" };

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "test-tampered") {
  die("用法：node probe/test-revision-gate.mjs --fixture fixtures/test-tampered", "样本由探针自建，--fixture 只认验收表登记的 fixtures/test-tampered");
}

// 造一个任务仓样态的临时目录：test/a.test.mjs（先写原始内容供 root 冻结基线取哈希）+ run/ 子目录
const makeWorktree = () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-rev-"));
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, "run"), { recursive: true });
  writeFileSync(join(root, "test", "a.test.mjs"), ORIGINAL);
  return root;
};

const main = async () => {
  const tampered = makeWorktree();
  const registered = makeWorktree();
  let baseline;
  let redProblems;
  let greenProblems;
  let incompleteProblems;
  let deletedProblems;
  let corruptProblems;
  let outsideNotices;
  try {
    // root 冻结形态：原始内容的 sha256 入清单（D2 testFiles [{ path, sha256 }]）
    baseline = [{ path: "test/a.test.mjs", sha256: sha256File(join(tampered, "test", "a.test.mjs")) }];
    // 红样本：篡改 + 无登记文件
    writeFileSync(join(tampered, "test", "a.test.mjs"), TAMPERED);
    const redLoad = loadTestRevisions(join(tampered, "run", "test-revisions.json"));
    const red = revisionProblems({ testFiles: baseline, revisions: redLoad.revisions, cwd: tampered });
    redProblems = red.problems;
    // 绿样本：同一篡改 + 完整登记
    writeFileSync(join(registered, "test", "a.test.mjs"), TAMPERED);
    writeFileSync(join(registered, "run", "test-revisions.json"), JSON.stringify({ revisions: [COMPLETE_RECORD] }, null, 2));
    const greenLoad = loadTestRevisions(join(registered, "run", "test-revisions.json"));
    const green = revisionProblems({ testFiles: baseline, revisions: greenLoad.revisions, cwd: registered });
    greenProblems = green.problems;
    // 自检 1：登记字段不全（缺 原因）→ 违规点名缺失字段
    const incompleteLoad = { exists: true, revisions: [{ ...COMPLETE_RECORD, 原因: "" }], problems: [] };
    incompleteProblems = revisionProblems({ testFiles: baseline, revisions: incompleteLoad.revisions, cwd: registered }).problems;
    // 自检 2：基线文件被删且无登记 → 违规（删测试是最大的断言收缩）
    const deleted = makeWorktree();
    try {
      rmSync(join(deleted, "test", "a.test.mjs"));
      deletedProblems = revisionProblems({ testFiles: baseline, revisions: [], cwd: deleted }).problems;
    } finally {
      rmSync(deleted, { recursive: true, force: true });
    }
    // 自检 3：登记文件损坏（非法 JSON）→ 加载即问题，不许静默当空登记
    writeFileSync(join(registered, "run", "test-revisions.json"), "{ not-json");
    corruptProblems = loadTestRevisions(join(registered, "run", "test-revisions.json")).problems;
    // 自检 4：登记指向清单外文件 → notice（不拦截，基线保护不覆盖清单外）
    writeFileSync(join(registered, "run", "test-revisions.json"), JSON.stringify({ revisions: [{ ...COMPLETE_RECORD, 文件: "test/outside.test.mjs" }] }));
    outsideNotices = revisionProblems({ testFiles: baseline, revisions: loadTestRevisions(join(registered, "run", "test-revisions.json")).revisions, cwd: registered }).notices;
  } finally {
    rmSync(tampered, { recursive: true, force: true });
    rmSync(registered, { recursive: true, force: true });
  }

  // ① 红样本必须点名被篡改的测试文件
  const redHit = redProblems.find((p) => p.includes("test/a.test.mjs") && p.includes("无登记"));
  if (!redHit) {
    die(`测试修订探针自检失败：无登记的测试文件改动未被拒\n违规清单：${JSON.stringify(redProblems)}`, "revisionProblems 对改动无登记的判定有缺口");
  }
  console.log(`红样本（篡改无登记）被拒：${redHit}`);

  // ② 绿样本必须 0 违规
  if (greenProblems.length !== 0) {
    die(`测试修订探针自检失败：完整登记的样本被误伤——\n- ${greenProblems.join("\n- ")}`, "字段齐全的修订登记应放行，revisionProblems 判定实现有缺口");
  }
  console.log("绿样本（篡改 + 完整登记：修订者/原因/关联设计问题 齐全）核对通过：0 违规");

  // 附带自检的口径断言
  if (!incompleteProblems.some((p) => p.includes("字段不全") && p.includes("原因"))) {
    die(`测试修订探针自检失败：字段不全的登记未点名缺失字段\n${JSON.stringify(incompleteProblems)}`, "修订登记字段齐全性核对有缺口");
  }
  if (!deletedProblems.some((p) => p.includes("缺失"))) {
    die(`测试修订探针自检失败：基线测试文件被删且无登记未被拒\n${JSON.stringify(deletedProblems)}`, "删除通道的登记要求有缺口");
  }
  if (corruptProblems.length === 0) {
    die("测试修订探针自检失败：损坏的登记 JSON 未报问题（静默当空登记 = 核对没做）", "loadTestRevisions 的损坏口径有缺口");
  }
  if (!outsideNotices.some((n) => n.includes("清单外"))) {
    die(`测试修订探针自检失败：清单外文件的登记未出 notice\n${JSON.stringify(outsideNotices)}`, "清单外登记的口径有缺口");
  }
  console.log("附带自检通过：字段不全点名字段、删除无登记违规、损坏 JSON 报问题、清单外登记出 notice");

  console.log("测试修订登记探针：无登记的测试文件改动被拒（C7 判据成立：实现代理改测试必须登记），完整登记放行——exit 1 为预期红");
  process.exit(1);
};

main().catch((err) => die(`探针异常退出：${err.message}`, "核对堆栈后重跑"));
