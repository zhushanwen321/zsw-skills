// R2 交付文档与调用方（轻量静态核对）：双 README 描述同一五类命令和 core/full 规则；
// field-prompt-core 不再使用五维评分；测试与探针只有一个 SKILL_DIR 来源。
import fs from "node:fs";
import path from "node:path";
import { checkEq, checkMatch, checkNoMatch, REPO, SKILL_DIR, probeMain } from "./helpers.mjs";

const FIVE_CMDS = ["root", "trunk", "branch", "prune", "finish"];

/** 取 README 里本技能（SKILL_DIR）的表格行 */
function devRow(file) {
  const md = fs.readFileSync(path.join(REPO, file), "utf8");
  const line = md.split(/\r?\n/).find((l) => l.startsWith(`| ${SKILL_DIR} |`));
  if (!line) throw new Error(`${file} 找不到 ${SKILL_DIR} 行`);
  return line;
}

probeMain("R2", async () => {
  // —— 双 README 描述同一五类命令和 core/full 规则
  const zh = devRow("README.md");
  const en = devRow("README.en.md");
  for (const [file, row] of [["README.md", zh], ["README.en.md", en]]) {
    for (const cmd of FIVE_CMDS) {
      checkEq(row.includes(cmd), true, `${file} ${SKILL_DIR} 行描述五类命令中的 ${cmd}`);
    }
    checkEq(row.includes("root → trunk → branch×N → prune → finish"), true, `${file} 写明同一五类 gate 链`);
    checkMatch(row, /leaf[\s`]*\/[\s`]*harvest/, `${file} 写明 leaf/harvest 删除`);
    checkEq(/core.*full|full.*core/.test(row), true, `${file} 描述 core/full 两档`);
    checkEq(row.includes("status/explain"), true, `${file} 说明 status/explain 只读命令`);
    checkEq(row.includes("baseCommit"), true, `${file} 同写 baseCommit 规则`);
    checkEq(row.includes("caseConcurrency"), true, `${file} 同写并发配置规则`);
  }
  checkEq(zh.includes("baseCommit 不前移"), true, "中文 README 写 baseCommit 不前移");
  checkEq(en.includes("baseCommit never moves forward"), true, "英文 README 写 baseCommit never moves forward");
  checkEq(zh.includes("core 与 full 都止于同一个 `finish`") || /core.*full.*finish/.test(zh), true, "中文 README 写 core/full 同一 finish 终裁");
  checkEq(en.includes("core and full both end at the same `finish`") || /core and full both end.*finish/.test(en), true, "英文 README 写 core/full 同一 finish 终裁");
  checkEq(zh.includes("「保护」列") || zh.includes("保护=是"), true, "中文 README 写保护列规则");
  checkEq(en.includes('"protection" column'), true, "英文 README 写 protection 列规则");

  // —— field-prompt-core 不再使用五维评分：无五维自评语言，按 core/full 选择流程、以 finish 收束
  const promptPath = path.join(REPO, "skills/self/dev-workflow/skill-optimize-loop/templates/field-prompt-core.md");
  const prompt = fs.readFileSync(promptPath, "utf8");
  checkNoMatch(prompt, /五维|五个维度|评分维度|dimension/, "field-prompt-core 不再含五维评分语言");
  checkEq(prompt.includes("core 轻量流程起步"), true, "field-prompt-core 写明 core 轻量流程起步");
  checkEq(prompt.includes("改走 full 完整流程"), true, "field-prompt-core 写明升级 full 的条件通道");
  checkEq(prompt.includes("finish") && prompt.includes(".run/finish.json"), true, "field-prompt-core 以 finish 收束并点名结果文件");
  checkEq(prompt.includes("适用性表"), true, "field-prompt-core 的升级条件指向技能适用性表（三问），不是维度网格");

  // —— 测试与探针只有一个 SKILL_DIR 来源：tree-plant-skill-dir.mjs 是唯一定义点，
  //     tests 与 probes 的代码里不出现第二份目录名（注释引用不算）
  const singleSource = path.join(REPO, "scripts/tests/tree-plant-skill-dir.mjs");
  checkMatch(fs.readFileSync(singleSource, "utf8"), new RegExp(`export const SKILL_DIR = "${SKILL_DIR}"`), "单源模块定义 SKILL_DIR");
  const found = [];
  // 扫描范围 = tree-plant 自己的测试文件（tree-plant-*.mjs）与全部探针；其他模块引用登记路径不受管
  // （如 check-version-discipline 测试里的技能登记表）。只匹配 dev-workflow/ 路径形态——
  // 裸名字（".run" 下的运行名、frontmatter 断言里的 "tree-plant"）不是目录来源，不误伤。
  const scanFiles = [
    ...fs.readdirSync(path.join(REPO, "scripts/tests")).filter((f) => f.startsWith("tree-plant-") && f.endsWith(".mjs")).map((f) => path.join(REPO, "scripts/tests", f)),
    ...fs.readdirSync(path.join(REPO, "scripts/probes/tree-plant")).filter((f) => f.endsWith(".mjs")).map((f) => path.join(REPO, "scripts/probes/tree-plant", f)),
  ];
  for (const full of scanFiles) {
    if (full === singleSource) continue;
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const t = line.trim();
      const inComment = t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
      if (!inComment && new RegExp(`dev-workflow/${SKILL_DIR}`).test(line)) found.push(`${path.relative(REPO, full)}:${i + 1}`);
    });
  }
  checkEq(found.length, 0, `SKILL_DIR 只能有一个来源（scripts/tests/tree-plant-skill-dir.mjs）；代码位出现目录路径的位置：${found.join("；")}`);
});
