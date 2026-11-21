#!/usr/bin/env node
// tree-plant-core 终态裁决：重跑 acceptance 全部实机 case + git 清洁度检查 + 终态落盘。
// 产物约定：docs/acceptance.md（目标清单 + case 表）+ .run/finish.json（内嵌 git commit 与逐 case 结果）。
// 设计原则：只核事实（case 真跑绿、工作区干净），不裁质量；失败给出可操作修复提示。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const ACCEPTANCE = "docs/acceptance.md";
const RUN_DIR = ".run";
const CASE_TIMEOUT_MS = 300_000;
// 验收 case 命令禁止单测 runner / mock 形态（宁可误拦让人改直跑探针，不可漏拦让假宿主冒充实机）
const RUNNER_BLACKLIST =
  /(^|[\s'"&;])(node\s+--test|vitest|jest|mocha|pytest|go\s+test|deno\s+test|bun\s+test|rspec|cargo\s+test|npm\s+test|npm\s+run|yarn\s+test|yarn\s+run|pnpm\s+test|pnpm\s+run|karma|jasmine)(\s|$)|\bmock|fake-host/i;

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function fail(msg, hint) {
  console.error(`✗ ${msg}`);
  if (hint) console.error(`  修复：${hint}`);
  process.exit(1);
}

function parseMdTables(md) {
  const tables = [];
  let rows = [];
  const flush = () => {
    if (rows.length >= 2) {
      const header = rows[0];
      const body = rows[1].every((c) => /^[-: ]*$/.test(c)) ? rows.slice(2) : rows.slice(1);
      tables.push({ header, rows: body });
    }
    rows = [];
  };
  for (const line of md.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("|") && t.endsWith("|") && t.length > 2) {
      rows.push(t.slice(1, -1).split("|").map((c) => c.trim()));
    } else {
      flush();
    }
  }
  flush();
  return tables;
}

function parseAcceptance() {
  const p = path.resolve(process.cwd(), ACCEPTANCE);
  if (!fs.existsSync(p)) fail("docs/acceptance.md 不存在", "先按 SKILL.md 第 1 步建立目标清单与 case 表");
  const md = fs.readFileSync(p, "utf8");
  const tables = parseMdTables(md);
  const table = tables.find((t) => {
    const norm = t.header.map((h) => h.replace(/\s+/g, "").toLowerCase());
    return ["命令", "预期", "关联"].every((c) => norm.includes(c));
  });
  if (!table) fail("acceptance.md 里找不到「编号|场景|命令|预期|关联」表", "按 SKILL.md 第 1 步的表头格式补齐");
  const iId = table.header.findIndex((h) => h.replace(/\s+/g, "").toLowerCase() === "编号");
  const iCmd = table.header.findIndex((h) => h.replace(/\s+/g, "").toLowerCase() === "命令");
  const iExp = table.header.findIndex((h) => h.replace(/\s+/g, "").toLowerCase() === "预期");
  const iTag = table.header.findIndex((h) => h.replace(/\s+/g, "").toLowerCase() === "关联");
  const cases = table.rows.map((r) => ({
    id: r[iId], cmd: r[iCmd], expect: r[iExp], tag: (r[iTag] || "").toLowerCase(),
  }));
  const bad = cases.filter((c) => !c.id || !c.cmd || !c.expect || !c.tag);
  if (bad.length) fail(`acceptance 表存在空字段行（首个：${bad[0].id || "?"}）`, "编号/命令/预期/关联四列均必填");
  const mockish = cases.filter((c) => RUNNER_BLACKLIST.test(c.cmd));
  if (mockish.length) {
    fail(`case ${mockish.map((c) => c.id).join(", ")} 的命令是单测 runner/mock 形态`, "验收 case 必须直跑真实宿主探针/真实二进制；单测不进 acceptance 表");
  }
  return cases;
}

function runCase(c) {
  const res = spawnSync("sh", ["-c", c.cmd], { encoding: "utf8", timeout: CASE_TIMEOUT_MS, cwd: process.cwd() });
  const out = `${res.stdout || ""}${res.stderr || ""}`;
  const verdicts = [];
  let pass = true;
  for (const raw of c.expect.split(/[;；]/)) {
    const t = raw.trim();
    if (!t) continue;
    let ok = false;
    let note = "";
    if (t.startsWith("exit:")) {
      ok = res.status === Number(t.slice(5));
    } else if (t.startsWith("contains:")) {
      ok = out.includes(t.slice("contains:".length));
    } else if (t.startsWith("not-contains:")) {
      ok = !out.includes(t.slice("not-contains:".length));
    } else {
      note = "无法解析的预期判据（合法形态：exit:N / contains:S / not-contains:S）";
    }
    verdicts.push({ check: t, ok, note });
    if (!ok) pass = false;
  }
  return { id: c.id, cmd: c.cmd, tag: c.tag, pass, exit: res.status, verdicts, outputTail: out.slice(-500) };
}

// ---------- 终裁 ----------

if (!fs.existsSync(".git")) fail("当前目录不是 git 仓库", "在任务仓库根目录执行 finish.mjs");
let gitHead = null;
try {
  gitHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch { /* detached/空仓时保持 null */ }

const cases = parseAcceptance();
console.log(`— 终态重跑 ${cases.length} 条实机 case…`);
const results = cases.map(runCase);
for (const r of results) {
  console.log(`${r.pass ? "✓" : "✗"} ${r.id} ${r.pass ? "" : `(exit=${r.exit} ${r.verdicts.filter((v) => !v.ok).map((v) => v.check).join("; ")})`}`);
}
const allPass = results.every((r) => r.pass);

const porcelain = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
const cleanGit = porcelain === "";
if (!cleanGit) console.error(`✗ 工作区不干净（${porcelain.split("\n").length} 项未提交）`, "按「完成即提交」处理干净后重跑");

const verdict = allPass && cleanGit ? "delivered" : "blocked-needs-user";
fs.mkdirSync(RUN_DIR, { recursive: true });
const record = {
  verdict,
  gitHead,
  acceptanceHash: sha256(fs.readFileSync(path.resolve(process.cwd(), ACCEPTANCE), "utf8")),
  ranAt: new Date().toISOString(),
  cases: results,
  cleanGit,
  uncommitted: cleanGit ? [] : porcelain.split("\n"),
  notes: [],
};
fs.writeFileSync(path.join(RUN_DIR, "finish.json"), JSON.stringify(record, null, 2));

console.log(`\n终态：${verdict}（case ${results.filter((r) => r.pass).length}/${results.length}，工作区${cleanGit ? "干净" : "未提交"}）`);
console.log(`报告：${RUN_DIR}/finish.json`);
process.exit(verdict === "delivered" ? 0 : 1);
