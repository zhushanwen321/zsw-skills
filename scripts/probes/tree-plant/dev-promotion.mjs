// R1 临时副本晋升：开发期稳定目录不变，测试只驱动 dev；晋升后稳定 name=tree-plant、version=5.0.0，
// dev 不被强制删除，软链与版本纪律可核。晋升只在系统临时目录的副本上演练，真实稳定目录不动。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  checkEq, REPO, SKILL_DIR, SKILL_ROOT, runCli, runCliWith, runRecord, probeMain,
  writePruneInputs, makeFixture,
} from "./helpers.mjs";

const STABLE_DIR = path.join(REPO, "skills/self/dev-workflow", "tree-plant");

/** 读技能 frontmatter 的 name / version */
function frontmatter(skillRoot) {
  const md = fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
  return {
    name: (md.match(/^name:\s*(\S+)\s*$/m) ?? [])[1] ?? null,
    version: (md.match(/^version:\s*(\S+)\s*$/m) ?? [])[1] ?? null,
  };
}

/** 目录快照：相对路径 → 内容，用于断言真实稳定目录晋升演练前后逐字节未动 */
function snapshot(dir) {
  const out = {};
  const visit = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(child);
      else out[child] = fs.readFileSync(path.join(dir, child), "utf8");
    }
  };
  visit("");
  return out;
}

probeMain("R1", async () => {
  // —— 开发期稳定目录不变：真实稳定目录仍是 4.0.0 稳定版，dev 是 5.0.0 开发版
  const stableBefore = snapshot(STABLE_DIR);
  checkEq(frontmatter(STABLE_DIR).name, "tree-plant", "真实稳定目录 name=tree-plant");
  checkEq(frontmatter(STABLE_DIR).version, "4.0.0", "开发期真实稳定目录版本不动（4.0.0）");
  checkEq(frontmatter(SKILL_ROOT).name, SKILL_DIR, `开发版 name=${SKILL_DIR}`);
  checkEq(frontmatter(SKILL_ROOT).version, "5.0.0", "开发版 version=5.0.0");

  // —— 测试只驱动 dev：目录名单源模块导出 tree-plant-dev，行为测试与探针都由它拼接
  const { SKILL_DIR: exported } = await import(path.join(REPO, "scripts/tests/tree-plant-skill-dir.mjs"));
  checkEq(exported, SKILL_DIR, `SKILL_DIR 单源导出 = ${SKILL_DIR}`);
  const testSource = fs.readFileSync(path.join(REPO, "scripts/tests/tree-plant-v1.test.mjs"), "utf8");
  checkEq(testSource.includes('from "./tree-plant-skill-dir.mjs"'), true, "行为测试从单源模块取目录名");
  const probeFiles = fs.readdirSync(path.join(REPO, "scripts/probes/tree-plant")).filter((f) => f.endsWith(".mjs"));
  checkEq(probeFiles.length >= 13, true, `探针文件在场（实际 ${probeFiles.length} 个 .mjs）`);

  // —— dev 先按开发版验收：finish 在临时夹具跑绿
  const devFixture = makeFixture({});
  try {
    checkEq(runCli(devFixture, ["root"]).status, 0, "dev root 应绿");
    writePruneInputs(devFixture);
    checkEq(runCli(devFixture, ["prune"]).status, 0, "dev prune 应绿");
    const fin = runCli(devFixture, ["finish"]);
    checkEq(fin.status, 0, `dev 晋升前 finish 应绿：${fin.stdout}${fin.stderr}`);
    checkEq(runRecord(devFixture, "finish").terminal, "delivered", "dev 终态 delivered");
  } finally {
    fs.rmSync(devFixture, { recursive: true, force: true });
  }

  // —— 临时副本晋升演练：复制 dev → tree-plant，改 name/version，晋升版独立跑绿
  const promoted = fs.mkdtempSync(path.join(os.tmpdir(), "tree-plant-promotion-"));
  try {
    const promotedRoot = path.join(promoted, "skills/self/dev-workflow/tree-plant");
    fs.mkdirSync(path.dirname(promotedRoot), { recursive: true });
    fs.cpSync(SKILL_ROOT, promotedRoot, { recursive: true });
    const promotedMdPath = path.join(promotedRoot, "SKILL.md");
    const promotedMd = fs.readFileSync(promotedMdPath, "utf8").replace(new RegExp(`^name: ${SKILL_DIR}$`, "m"), "name: tree-plant");
    fs.writeFileSync(promotedMdPath, promotedMd);
    checkEq(frontmatter(promotedRoot).name, "tree-plant", "晋升副本 name=tree-plant");
    checkEq(frontmatter(promotedRoot).version, "5.0.0", "晋升副本 version=5.0.0");
    const promotedCli = path.join(promotedRoot, "tree-plant.mjs");
    // 晋升版在全新夹具上完整走一遍（root→prune→finish）
    const promotedFixture = makeFixture({});
    try {
      checkEq(runCliWith(promotedCli, promotedFixture, ["root"]).status, 0, "晋升副本 root 应绿");
      writePruneInputs(promotedFixture);
      checkEq(runCliWith(promotedCli, promotedFixture, ["prune"]).status, 0, "晋升副本 prune 应绿");
      const fin = runCliWith(promotedCli, promotedFixture, ["finish"]);
      checkEq(fin.status, 0, `晋升副本 finish 应绿：${fin.stdout}${fin.stderr}`);
      checkEq(runRecord(promotedFixture, "finish").terminal, "delivered", "晋升副本终态 delivered");
      // 版本纪律可核：root 记录登记的技能版本 = 晋升后 frontmatter 版本
      checkEq(runRecord(promotedFixture, "root").skillVersion, "5.0.0", "晋升副本 root 记录登记 version 5.0.0");
      checkEq(runRecord(promotedFixture, "finish").flow, "full", "晋升副本完整协议可用");
    } finally {
      fs.rmSync(promotedFixture, { recursive: true, force: true });
    }

    // —— dev 不被强制删除：晋升演练后，dev 原目录仍在且未被改名
    checkEq(fs.existsSync(path.join(SKILL_ROOT, "tree-plant.mjs")), true, "真实 dev 目录仍在（晋升不强制删 dev）");
    checkEq(frontmatter(SKILL_ROOT).name, SKILL_DIR, "真实 dev 目录未被改名");

    // —— 真实稳定目录晋升演练前后逐字节未动
    const stableAfter = snapshot(STABLE_DIR);
    checkEq(JSON.stringify(stableAfter), JSON.stringify(stableBefore), "真实稳定目录未被晋升演练改动");
  } finally {
    fs.rmSync(promoted, { recursive: true, force: true });
  }

  // —— 软链可核：安装软链 ~/.agents/skills/tree-plant 指向本仓稳定目录
  const link = path.join(os.homedir(), ".agents/skills/tree-plant");
  checkEq(fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink(), true, "安装软链 ~/.agents/skills/tree-plant 在场");
  const target = fs.realpathSync(link);
  checkEq(target, fs.realpathSync(STABLE_DIR), `软链指向稳定目录（实际 ${target}）`);

  // —— 版本纪律可核：版本纪律检查器在本仓当前状态通过（dev 不登记，稳定版无违规）
  const vd = spawnSync(process.execPath, [path.join(REPO, "scripts/check-version-discipline.mjs")], { encoding: "utf8", cwd: REPO, timeout: 60_000 });
  checkEq(vd.status, 0, `版本纪律检查应通过（exit ${vd.status}）：${vd.stdout}${vd.stderr}`);
});
