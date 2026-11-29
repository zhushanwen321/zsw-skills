// R1 晋升后常态核对：稳定目录即 5.0.2（name=tree-plant），开发目录已删，软链与版本纪律可核。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  checkEq, REPO, SKILL_DIR, SKILL_ROOT, runCli, runRecord, probeMain,
  writePruneInputs, makeFixture,
} from "./helpers.mjs";

// 开发目录名由稳定名派生（<稳定名>-dev），不写第二份目录路径字面量
const DEV_DIR = path.join(REPO, "skills/self/dev-workflow", `${SKILL_DIR}-dev`);

/** 读技能 frontmatter 的 name / version */
function frontmatter(skillRoot) {
  const md = fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
  return {
    name: (md.match(/^name:\s*(\S+)\s*$/m) ?? [])[1] ?? null,
    version: (md.match(/^version:\s*(\S+)\s*$/m) ?? [])[1] ?? null,
  };
}

probeMain("R1", async () => {
  // —— 稳定目录即晋升版：目录单源 = tree-plant，frontmatter 与版本纪律登记一致
  checkEq(SKILL_DIR, "tree-plant", "目录单源 = tree-plant");
  checkEq(frontmatter(SKILL_ROOT).name, "tree-plant", "稳定目录 name=tree-plant");
  // 版本数值由提交时版本纪律守（技能文件改动必须 bump + 产物戳一致），探针只核形态，不重复登记数字
  checkEq(/^\d+\.\d+\.\d+$/.test(frontmatter(SKILL_ROOT).version ?? ""), true, "稳定目录 version 为 semver（数值由版本纪律守）");
  checkEq(fs.existsSync(DEV_DIR), false, "开发目录已删除，晋升不留双份");

  // —— 测试只驱动本技能：目录名单源模块导出 tree-plant，行为测试与探针都由它拼接
  const { SKILL_DIR: exported } = await import(path.join(REPO, "scripts/tests/tree-plant-skill-dir.mjs"));
  checkEq(exported, "tree-plant", `SKILL_DIR 单源导出 = tree-plant`);
  const testSource = fs.readFileSync(path.join(REPO, "scripts/tests/tree-plant-v1.test.mjs"), "utf8");
  checkEq(testSource.includes('from "./tree-plant-skill-dir.mjs"'), true, "行为测试从单源模块取目录名");
  const probeFiles = fs.readdirSync(path.join(REPO, "scripts/probes/tree-plant")).filter((f) => f.endsWith(".mjs"));
  checkEq(probeFiles.length >= 13, true, `探针文件在场（实际 ${probeFiles.length} 个 .mjs）`);

  // —— 稳定版在全新测试临时环境上完整走一遍（root → prune → finish）
  const fixture = makeFixture({});
  try {
    checkEq(runCli(fixture, ["root"]).status, 0, "稳定版 root 应绿");
    writePruneInputs(fixture);
    checkEq(runCli(fixture, ["prune"]).status, 0, "稳定版 prune 应绿");
    const fin = runCli(fixture, ["finish"]);
    checkEq(fin.status, 0, `稳定版 finish 应绿：${fin.stdout}${fin.stderr}`);
    checkEq(runRecord(fixture, "finish").terminal, "delivered", "稳定版终态 delivered");
    checkEq(runRecord(fixture, "root").skillVersion, frontmatter(SKILL_ROOT).version, "root 记录登记的 version 与 SKILL.md 一致");
    checkEq(runRecord(fixture, "finish").flow, "full", "完整协议可用");
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }

  // —— 软链可核：安装软链 ~/.agents/skills/tree-plant 指向本仓稳定目录
  const link = path.join(os.homedir(), ".agents/skills/tree-plant");
  checkEq(fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink(), true, "安装软链 ~/.agents/skills/tree-plant 在场");
  const target = fs.realpathSync(link);
  checkEq(target, fs.realpathSync(SKILL_ROOT), `软链指向稳定目录（实际 ${target}）`);

  // —— 版本纪律可核：版本纪律检查器在本仓当前状态通过
  const vd = spawnSync(process.execPath, [path.join(REPO, "scripts/check-version-discipline.mjs")], { encoding: "utf8", cwd: REPO, timeout: 60_000 });
  checkEq(vd.status, 0, `版本纪律检查应通过（exit ${vd.status}）：${vd.stdout}${vd.stderr}`);
});
