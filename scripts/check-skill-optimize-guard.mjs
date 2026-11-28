#!/usr/bin/env node
// Git 提交前检查：skill-optimize-loop 的权威核对（hook 只是提前提醒；最终交付物和这里的 diff 检查是权威）。
// 在 git pre-commit 钩子里以仓库根为 cwd 运行：node scripts/check-skill-optimize-guard.mjs
// 启用条件（四项全部满足才检查，否则直接通过、不阻塞无关提交）：
//   1. 能读到 EVAL_WORKSPACE；2. 评测记录是 v4；3. 已设置优化目标（goal）；4. staged 文件
//   命中某个回合的 scope，或命中 skill-optimize-loop 自身文件。
// 检查项：staged 改动能对应 approved/implementing 回合的 scope；该回合的 workerSessionId 已登记；
// delivery（worker 交付物）非空。缺任何一项退出 1，逐项输出缺项和恢复动作。
// 退出码：0 通过（含「不启用」的情形）；1 检查未过。
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(HERE, "..", "skills", "self", "dev-workflow", "skill-optimize-loop");

const pass = (note) => {
  if (note) console.log(`[skill-optimize-guard] ${note}`);
  process.exit(0);
};
const reject = (missing, recover) => {
  console.error("[skill-optimize-guard] 提交前检查没有通过：");
  for (const m of missing) console.error(`  - ${m}`);
  for (const r of recover) console.error(`  恢复动作：${r}`);
  process.exit(1);
};

const wsEnv = process.env.EVAL_WORKSPACE;
if (!wsEnv) pass("没有设置 EVAL_WORKSPACE：跳过评测回合检查");
const ws = resolve(wsEnv);
let reg = null;
try { reg = JSON.parse(readFileSync(join(ws, "scripts", "field-registry.json"), "utf8")); } catch { pass("评测记录读不了：跳过评测回合检查"); }
if (reg?.schemaVersion !== 4) pass(`评测记录不是 v4（schemaVersion=${reg?.schemaVersion ?? "未知"}）：跳过评测回合检查`);
if (!reg.goal || typeof reg.goal !== "object") pass("还没有优化目标（goal）：跳过评测回合检查");

const staged = spawnSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], { encoding: "utf8", cwd: process.cwd(), timeout: 15_000 });
if (staged.status !== 0) pass("读不到 staged 文件：跳过评测回合检查");
const files = staged.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
if (files.length === 0) pass("没有 staged 改动：跳过评测回合检查");
// macOS 等系统上 /var 是 /private/var 的符号链接：cwd 和 scope 里的绝对路径可能写法不同，
// 统一用真实路径（realpath）比对；目标不存在的按原值算
const realOf = (p) => { try { return realpathSync(p); } catch { return p; } };
const repo = realOf(process.cwd());
const selfPrefix = (() => {
  const rel = relative(repo, realOf(SKILL_DIR));
  return !rel.startsWith("..") ? rel.replace(/\/+$/, "") : null;
})();
// staged 路径里有本技能目录段，也算本技能自身文件（从别的 checkout 运行时 relative 算不出来）
const hitsSelf = (p) => (selfPrefix ? p === selfPrefix || p.startsWith(`${selfPrefix}/`) : false)
  || p.split("/").includes("skill-optimize-loop");

const iterations = Array.isArray(reg.iterations) ? reg.iterations : [];
/** 回合 scope 解析成 staged 路径可比的前缀：JSON 数组或换行分隔；相对路径按仓库根和本技能目录两处解释。 */
function scopePrefixesOf(it) {
  const raw = it?.scope;
  let items = null;
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === "string" && raw.trim()) {
    const text = raw.trim();
    if (text.startsWith("[")) {
      try { const parsed = JSON.parse(text); if (Array.isArray(parsed)) items = parsed; } catch { items = null; }
    }
    if (items === null) items = text.split(/\r?\n/);
  }
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) continue;
    const s = item.trim().replace(/\/+$/, "");
    if (!s) continue;
    out.push(s);
    if (selfPrefix) out.push(`${selfPrefix}/${s}`);
    if (isAbsolute(s)) {
      const rel = relative(repo, realOf(resolve(s)));
      if (rel && !rel.startsWith("..")) out.push(rel);
    }
  }
  return out;
}
const pathHits = (p, prefixes) => prefixes.some((s) => p === s || p.startsWith(`${s}/`));

const enabled = files.filter((p) => hitsSelf(p) || iterations.some((it) => pathHits(p, scopePrefixesOf(it))));
if (enabled.length === 0) pass("staged 改动与优化回合和本技能无关：跳过评测回合检查");

const active = iterations.filter((it) => it?.state === "approved" || it?.state === "implementing");
const missing = [];
const recover = [];
if (active.length === 0) {
  missing.push("没有处于 approved/implementing 的优化回合，而 staged 改动命中了回合 scope 或本技能自身文件");
  recover.push("先建回合再实施：skill-optimize iteration create --record <记录> → iteration approve → iteration implementation-start --worker-type <真实子代理类型>，实施派 worker（Agent 任务书首行带 skill-optimize-guard 标记）");
  reject(missing, recover);
}
const covering = active.filter((it) => enabled.some((p) => pathHits(p, scopePrefixesOf(it))));
const uncovered = enabled.filter((p) => !covering.some((it) => pathHits(p, scopePrefixesOf(it))));
if (uncovered.length > 0) {
  missing.push(`以下 staged 文件不能对应任何 approved/implementing 回合的 scope：${uncovered.join("、")}`);
  recover.push("把文件路径加进回合 scope（iteration create 重写 draft 记录后重新 approve），或把无关文件移出本次提交");
}
for (const it of covering) {
  if (!it.workerSessionId) {
    missing.push(`回合 ${it.id} 没有登记实际 worker 会话（workerSessionId）`);
    recover.push(`Agent 派出后登记：skill-optimize iteration register-worker ${it.id} --worker-session <会话id>`);
  }
  const delivery = it.delivery;
  const deliveryEmpty = !delivery || typeof delivery !== "object" || Array.isArray(delivery) || Object.keys(delivery).length === 0;
  if (deliveryEmpty) {
    missing.push(`回合 ${it.id} 没有登记 worker 交付物（delivery）：补丁或文件清单、内容校验码、测试证据`);
    recover.push(`worker 交付验收通过后登记：skill-optimize iteration register-delivery ${it.id} --delivery <交付物json文件>`);
  }
}
if (missing.length > 0) reject(missing, recover);
pass(`staged 改动对应回合 ${covering.map((it) => it.id).join("、")}：worker 会话与交付物已登记`);
