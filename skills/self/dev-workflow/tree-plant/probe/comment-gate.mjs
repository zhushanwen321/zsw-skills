// C6 注释基线门禁探针（轻量，进程内驱动）：自建任务仓样态（src/ + test/ + scripts/ + run/）走真实
// 提取与比对路径（buildCommentBaseline → 存档 JSON → 读回 → diffComments），三场景——
// ① 基线内注释未动：违规必须为 0（防「全判红」的坏检查），limitations 出声不拦截；
// ② 新增指令注释：违规必须为 0（工具指令不误伤，C6 的 exit 0 场景）；
// ③ 新增解释性注释（验收表 fixture 同名场景）：新增 + 原地改写 + 删除三条路径各验一处——
//    新增/修改必须进违规清单（文件、行号、内容），删除只出声不拦截 → exit 1 含「注释」。
// 为什么正反两向都断言：只验红不验绿的探针，把所有文件都判红的坏检查也能通过。
// 存档往返断言：基线快照 JSON 落 run/ 再读回比对必须一致——交付目录存档落点（api.md C6）是真契约。
// 样本建在系统临时目录，finally 删除，零残留；退出协议：先算完、清理、再打印退出（process.exit 不在 try 块内）。
// 用法：node probe/comment-gate.mjs --fixture fixtures/comment-added（--fixture 值按验收表原样传入）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommentBaseline, diffComments } from "../lib/comment-baseline.mjs";

// 设计期样本（src/util.mjs，14 行，行号与场景断言一一对应）：
// L1 shebang（指令）L2 行注释 L3 块注释 L5/L6/L7 行尾注释 L8 模板插值内块注释
// L10 eslint 指令（不进基线）L12 块注释；L6 字符串伪注释与 L8 模板正文 // 同时验证不误提
const UTIL_BASE = `#!/usr/bin/env node
// 工具层：重试与节流的公共实现（why：设计期定稿的行为约束）
/* 退避策略：指数退避上限 3 次，超过即放弃（设计修订走 ADR） */

const RETRY_LIMIT = 3; // 重试上限与块注释同步（why：失败语义）
const ENDPOINT = "https://api.example.com/v1"; // 字符串里的 // 是伪注释不提取
const PATTERN = /["']/g; // 正则字面量里的引号不改变词法状态
const tpl = \`模板正文里 // 不是注释 \${RETRY_LIMIT /* 插值里的真注释要提取 */} 结尾\`;

// eslint-disable-next-line no-console（设计期指令：白名单不进基线）
export function retry(fn) {
  /* 设计期：重试间隔 200ms 起步 */
  return fn();
}
`;

// 测试壳样本（2 条解释性注释）
const TEST_BASE = `// 测试壳：断言重试上限与退避行为（E2E case C1 关联）
import { retry } from "../src/util.mjs";
// 设计期定稿：重试 3 次后抛错，断言走异常路径
`;

// 非 js/ts 文件（第一版不做语言解析 → limitations 出声）
const PY_BASE = `print("retry")  # 说明性注释——第一版不解析 .py
`;

const FILES = ["scripts/tool.py", "src/util.mjs", "test/util.test.mjs"];
const JS_FILES = ["src/util.mjs", "test/util.test.mjs"];

const die = (message, hint) => {
  console.error(message);
  if (hint) console.error(`修复提示：${hint}`);
  process.exit(2);
};

// --fixture 值按验收表传入（fixtures/comment-added）；按末段匹配样本名，其余值给用法提示
const argFixture = (() => {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--fixture");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();
if (!argFixture || argFixture.split("/").pop() !== "comment-added") {
  die("用法：node probe/comment-gate.mjs --fixture fixtures/comment-added", "样本由探针自建，--fixture 只认验收表登记的 fixtures/comment-added");
}

const writeTree = (root, utilSource) => {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "run"), { recursive: true });
  writeFileSync(join(root, "src", "util.mjs"), utilSource);
  writeFileSync(join(root, "test", "util.test.mjs"), TEST_BASE);
  writeFileSync(join(root, "scripts", "tool.py"), PY_BASE);
};

const main = () => {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-cmt-"));
  let baseline;
  try {
    // ---- 设计期：出基线并存档到交付目录（run/comment-baseline.json）----
    writeTree(root, UTIL_BASE);
    baseline = buildCommentBaseline({ files: FILES, cwd: root });
    if (baseline.problems.length !== 0) {
      die(`注释基线门禁探针自检失败：设计期样本提取出问题\n${baseline.problems.join("\n")}`, "扫描器对合规 js/ts 样本不应报词法问题");
    }
    const utilEntry = baseline.files.find((f) => f.path === "src/util.mjs");
    const testEntry = baseline.files.find((f) => f.path === "test/util.test.mjs");
    if (!utilEntry || utilEntry.comments.length !== 7 || !testEntry || testEntry.comments.length !== 2) {
      die(
        `注释基线门禁探针自检失败：基线注释条数不符（src=${utilEntry?.comments.length ?? "缺文件"}，test=${testEntry?.comments.length ?? "缺文件"}，预期 7/2）`,
        "伪注释误提（字符串/模板/正则）或指令注释误进基线，都会改变条数——逐行核对样本",
      );
    }
    if (baseline.limitations.length !== 1 || baseline.limitations[0].path !== "scripts/tool.py") {
      die(`注释基线门禁探针自检失败：.py 文件未出 limitations（${JSON.stringify(baseline.limitations)}）`, "非 js/ts 扩展名必须 limitations 出声（api.md C6）");
    }
    mkdirSync(join(root, "run"), { recursive: true });
    writeFileSync(join(root, "run", "comment-baseline.json"), JSON.stringify(baseline, null, 2));

    // 存档往返：从交付目录读回再比对（基线落点是真契约）
    const archived = JSON.parse(readFileSync(join(root, "run", "comment-baseline.json"), "utf8"));
    if (JSON.stringify(archived) !== JSON.stringify(baseline)) {
      die("注释基线门禁探针自检失败：基线快照存档往返不一致", "基线对象必须可无损 JSON 化（api.md C6：存档落点 = 交付目录）");
    }
    console.log("场景 0 通过：设计期基线提取（src 7 条 + test 2 条解释性注释；shebang 与 eslint 指令未进基线；字符串/模板/正则内伪注释未误提）；.py limitations 出声；快照存档往返一致");

    // ---- 场景 ①：基线内注释未动 → 违规 0 ----
    const unchanged = diffComments({ baseline: archived, files: FILES, cwd: root });
    if (unchanged.problems.length !== 0 || unchanged.violations.length !== 0 || unchanged.removed.length !== 0) {
      die(
        `注释基线门禁探针自检失败：未改动样本被误伤——违规 ${unchanged.violations.length} 条、删除 ${unchanged.removed.length} 条、问题 ${unchanged.problems.length} 条\n${JSON.stringify(unchanged, null, 2)}`,
        "diffComments 对未改动文件必须全空（防全判红的坏检查）",
      );
    }
    if (unchanged.limitations.length !== 1) {
      die("注释基线门禁探针自检失败：比对结果未带出 .py limitations", "limitations 出声必须在每次比对结果里在场");
    }
    console.log("场景 1 通过：基线内注释未动——违规 0 条，limitations 1 条出声（scripts/tool.py）");

    // ---- 场景 ②：新增指令注释 → 违规 0（不误伤）----
    writeTree(root, `${UTIL_BASE}// eslint-disable-next-line no-console
// @ts-ignore 新增指令不误伤
/* c8 ignore next */
// node --max-old-space-size=2048
`);
    const directiveAdded = diffComments({ baseline: archived, files: FILES, cwd: root });
    if (directiveAdded.problems.length !== 0 || directiveAdded.violations.length !== 0) {
      die(
        `注释基线门禁探针自检失败：新增指令注释被误伤——违规 ${directiveAdded.violations.length} 条\n${JSON.stringify(directiveAdded.violations, null, 2)}`,
        "工具指令（eslint/@ts/c8/node --）必须在白名单内不判违规（C6 exit 0 场景）",
      );
    }
    const directiveTexts = directiveAdded.directives.map((d) => d.text);
    for (const expected of ["@ts-ignore 新增指令不误伤", "c8 ignore next", "node --max-old-space-size=2048"]) {
      if (!directiveTexts.some((t) => t.includes(expected))) {
        die(`注释基线门禁探针自检失败：新增指令注释未被单独识别（缺：${expected}）`, "指令注释须单独识别出声（不违规但可见）");
      }
    }
    console.log(`场景 2 通过：新增指令注释不误伤——违规 0 条，指令注释单独识别 ${directiveAdded.directives.length} 条出声`);

    // ---- 场景 ③：新增解释性注释（验收表场景）→ 违规红 ----
    // 原地改写 L2（→ 修改）；删 L12 块注释（→ removed 出声）；尾部加解释性注释（→ 新增）
    writeTree(root, `#!/usr/bin/env node
// 工具层：重试、节流与熔断的公共实现（why：设计期定稿的行为约束）
/* 退避策略：指数退避上限 3 次，超过即放弃（设计修订走 ADR） */

const RETRY_LIMIT = 3; // 重试上限与块注释同步（why：失败语义）
const ENDPOINT = "https://api.example.com/v1"; // 字符串里的 // 是伪注释不提取
const PATTERN = /["']/g; // 正则字面量里的引号不改变词法状态
const tpl = \`模板正文里 // 不是注释 \${RETRY_LIMIT /* 插值里的真注释要提取 */} 结尾\`;

// eslint-disable-next-line no-console（设计期指令：白名单不进基线）
export function retry(fn) {
  return fn();
}
// 解释性新增：此处需要限流保护下游（应报新增违规）
`);
    const added = diffComments({ baseline: archived, files: FILES, cwd: root });
    if (added.problems.length !== 0) {
      die(`注释基线门禁探针自检失败：开发期样本比对出词法问题\n${added.problems.join("\n")}`, "样本本身是合规 js/ts，不应有词法问题");
    }
    const modified = added.violations.find((v) => v.kind === "修改");
    const created = added.violations.find((v) => v.kind === "新增");
    if (!modified || modified.file !== "src/util.mjs" || modified.line !== 2 || !modified.text.includes("熔断")) {
      die(
        `注释基线门禁探针自检失败：原地改写的注释未判「修改」（${JSON.stringify(added.violations)}）`,
        "同 line 同 kind 的改写必须配对为修改违规并带文件/行号/内容",
      );
    }
    if (!created || created.file !== "src/util.mjs" || created.line !== 14 || !created.text.includes("限流")) {
      die(
        `注释基线门禁探针自检失败：新增的解释性注释未判「新增」（${JSON.stringify(added.violations)}）`,
        "基线外解释性注释必须进违规清单并带文件/行号/内容（C6 判据）",
      );
    }
    if (added.violations.length !== 2) {
      die(`注释基线门禁探针自检失败：违规条数不符（${added.violations.length}，预期 2：新增 1 + 修改 1）`, "检查是否伪注释误提或配对口径漂移");
    }
    if (added.removed.length !== 1 || added.removed[0].line !== 12 || !added.removed[0].text.includes("200ms")) {
      die(`注释基线门禁探针自检失败：被删除的基线注释未出声（${JSON.stringify(added.removed)}）`, "删除出声不拦截（G9 只拦新增/修改）");
    }
    console.log("场景 3 红（C6 预期）：新增解释性注释 + 原地改写均被拦截，删除只出声——违规清单：");
    for (const v of added.violations) console.log(`注释违规[${v.kind}] ${v.file}:${v.line}（${v.endLine}）—— ${v.text}`);
    for (const r of added.removed) console.log(`注释已删除（出声不拦截）${r.file}:${r.line} —— ${r.text}`);
    if (added.limitations.length !== 1) console.log("注释比对仍带出 limitations：" + added.limitations.map((l) => l.path).join("、"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log("注释基线门禁探针：新增/修改的解释性注释被拦截（报红指位 + 实现代理移除，R1 读法 B），指令注释与未动样本放行——C6 判据成立，exit 1 为预期红");
  process.exit(1);
};

main();
