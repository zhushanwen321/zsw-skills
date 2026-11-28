#!/usr/bin/env node
// PreToolUse guard：skill-optimize-loop 的常见路径拦截。
// 输入：stdin 一行 ZCode hook JSON（{session_id, hook_event_name, tool_name, tool_input, ...}）。
// 输出：拦截时向 stdout 写一行 {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
//       "permissionDecisionReason":"..."}}（退出 0）；放行时不输出、退出 0。
// 任何一步读不到前提（stdin 不是合法 JSON、没有 EVAL_WORKSPACE、评测记录读不了、不是 v4、没有 goal、
// 当前工具调用者不是协调写者）都放行：hook 是提前提醒和常见路径拦截，不是安全边界；
// 最终交付物与提交前的 diff 检查（scripts/check-skill-optimize-guard.mjs）才是权威。
// 三类检查（只对协调写者生效；worker 会话、评测会话、普通开发会话一律放行）：
// - Agent：任务书首行必须带机器可读标记 skill-optimize-guard: {"iteration":"<id>","role":"analysis|counter|implementation|cost"}；
//   回合要处于 approved/implementing（role=cost 可以是 evaluating）；子代理类型必须等于 goal.analysisSubagent
//   （analysis/counter/cost）或 goal.implementationSubagent（implementation）。
// - Write/Edit：协调者对受保护路径的直接写被拦。受保护路径 = 活跃回合（approved/implementing）的 scope；
//   scope 是 JSON 数组或换行分隔的路径（相对评测工作区或相对本技能目录，绝对路径原样用）。
//   没有活跃回合时，本技能自身文件也不许直接改。
// - CreateSession：只检查带 skill-optimize-eval=true 标记（input 字段或 project/description 文本）的调用：
//   要求对应评测已经 add 预登记，根模型等于 goal.benchmarkModel。不带标记的普通会话不受影响。
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(HERE, "..");

const deny = (reason) => {
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  })}\n`);
  process.exit(0);
};
const allow = () => process.exit(0);

let hook = null;
try {
  const raw = readFileSync(0, "utf8");
  hook = JSON.parse(raw.split("\n").find((line) => line.trim()) ?? "");
} catch { allow(); }
if (!hook || typeof hook !== "object" || Array.isArray(hook)) allow();

const wsEnv = process.env.EVAL_WORKSPACE;
if (!wsEnv) allow();
const ws = resolve(wsEnv);
let reg = null;
try { reg = JSON.parse(readFileSync(join(ws, "scripts", "field-registry.json"), "utf8")); } catch { allow(); }
if (reg?.schemaVersion !== 4 || !reg.goal || typeof reg.goal !== "object") allow();
const coordinator = typeof reg.coordinator?.sessionId === "string" ? reg.coordinator.sessionId : null;
const input = (hook.tool_input && typeof hook.tool_input === "object") ? hook.tool_input
  : (hook.toolInput && typeof hook.toolInput === "object") ? hook.toolInput : {};
const caller = hook.session_id ?? hook.sessionId ?? null;
if (!coordinator || !caller || caller !== coordinator) allow();

const toolName = String(hook.tool_name ?? hook.toolName ?? "");
const iterations = Array.isArray(reg.iterations) ? reg.iterations : [];
const active = iterations.filter((it) => it?.state === "approved" || it?.state === "implementing");
const goal = reg.goal;

/** 回合 scope 解析成绝对路径清单：JSON 数组或换行分隔；相对路径按评测工作区和本技能目录两处解析。 */
function scopeRootsOf(it) {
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
    if (isAbsolute(s)) out.push(realOf(resolve(s)));
    else { out.push(resolve(ws, s)); out.push(resolve(SKILL_DIR, s)); }
  }
  return out;
}
// macOS 等系统上 /var 是 /private/var 的符号链接：写入路径和 scope 里的绝对路径写法可能不同，
// 两边各取真实路径后再比，任一形式命中即算命中
const realOf = (p) => { try { return realpathSync(p); } catch { return p; } };
const pathHits = (abs, roots) => {
  const realAbs = realOf(abs);
  return roots.some((root) => {
    const realRoot = realOf(root);
    return abs === root || abs.startsWith(`${root}/`) || abs === realRoot || abs.startsWith(`${realRoot}/`)
      || realAbs === root || realAbs.startsWith(`${root}/`) || realAbs === realRoot || realAbs.startsWith(`${realRoot}/`);
  });
};
const allScopeRoots = () => iterations.flatMap((it) => scopeRootsOf(it).map((root) => ({ root, id: it.id })));

// ---------- Agent：任务书首行标记 + 回合状态 + 子代理类型 ----------
if (toolName === "Agent" || toolName === "Task") {
  const prompt = String(input.prompt ?? input.task ?? input.instructions ?? "");
  const firstLine = (prompt.split(/\r?\n/)[0] ?? "").trim();
  const mark = /^skill-optimize-guard:\s*(\{.*\})\s*$/.exec(firstLine);
  if (!mark) {
    deny("协调者派出的子代理任务书首行必须带机器可读标记："
      + 'skill-optimize-guard: {"iteration":"<回合id>","role":"analysis|counter|implementation|cost"}。'
      + "恢复动作：在任务书首行加上标记再派；role=analysis/counter/cost 用 goal.analysisSubagent 的类型，"
      + "role=implementation 用 goal.implementationSubagent 的类型（rounds 见 skill-optimize iteration status）");
  }
  let markObj = null;
  try { markObj = JSON.parse(mark[1]); } catch { markObj = null; }
  const iterationId = typeof markObj?.iteration === "string" ? markObj.iteration : "";
  const role = markObj?.role;
  if (!iterationId || !["analysis", "counter", "implementation", "cost"].includes(role)) {
    deny(`首行标记的 iteration/role 不合法（role 只能是 analysis、counter、implementation、cost）：${mark[1]}。`
      + "恢复动作：修正标记后重新派发");
  }
  const it = iterations.find((x) => x?.id === iterationId);
  if (!it) {
    deny(`标记里的回合不存在：${iterationId}。恢复动作：skill-optimize iteration status 查看已有回合，标记写已有回合的 id`);
  }
  const okStates = role === "cost" ? ["approved", "implementing", "evaluating"] : ["approved", "implementing"];
  if (!okStates.includes(it.state)) {
    deny(`回合 ${iterationId} 的状态是 ${it.state}，role=${role} 只能在 ${okStates.join("/")} 状态派发。`
      + "恢复动作：先走回合流程（iteration approve → implementation-start），或等回合进入对应状态");
  }
  const subagentType = String(input.subagent_type ?? input.subagentType ?? input.agent_type ?? input.type ?? input.name ?? "").trim();
  if (role === "implementation") {
    const want = typeof goal.implementationSubagent === "string" ? goal.implementationSubagent.trim() : "";
    if (!want || subagentType !== want) {
      deny(`实施子代理的类型必须是 goal.implementationSubagent（${want || "未设置"}），这次是「${subagentType || "未带类型"}」。`
        + `恢复动作：goal set implementationSubagent <真实子代理类型> 登记，或用「${want}」派发；mid 类子代理不能当实施 worker`);
    }
  } else {
    const want = typeof goal.analysisSubagent === "string" ? goal.analysisSubagent.trim() : "";
    if (!want || subagentType !== want) {
      deny(`role=${role} 的子代理类型必须是 goal.analysisSubagent（${want || "未设置"}），这次是「${subagentType || "未带类型"}」。`
        + `恢复动作：goal set analysisSubagent <真实子代理类型> 登记，或用「${want}」派发；worker 类子代理不做分析/反证/成本角色`);
    }
  }
  allow();
}

// ---------- Write / Edit：协调者不直接实施 ----------
if (toolName === "Write" || toolName === "Edit" || toolName === "NotebookEdit") {
  const pathStr = String(input.file_path ?? input.path ?? input.filePath ?? input.notebook_path ?? "").trim();
  if (!pathStr) allow();
  const abs = resolve(pathStr);
  const hitActive = active.find((it) => pathHits(abs, scopeRootsOf(it)));
  if (hitActive) {
    deny(`路径在优化回合 ${hitActive.id} 的实施范围（scope）内：主会话不直接实施改动。`
      + `恢复动作：派 ${goal.implementationSubagent || "goal.implementationSubagent 登记的子代理类型"} 实施，`
      + `任务书首行带 skill-optimize-guard: {"iteration":"${hitActive.id}","role":"implementation"} 标记；`
      + "交付后 iteration register-delivery 登记，再 evaluation-start 进评测");
  }
  const hitAny = allScopeRoots().some((x) => pathHits(abs, [x.root]));
  const hitSelf = pathHits(abs, [SKILL_DIR]);
  if (hitAny || hitSelf) {
    if (active.length === 0) {
      deny("这条路径属于本技能/优化回合的保护范围，但当前没有处于 approved/implementing 的回合：主会话不能直接改。"
        + "恢复动作：先建回合（iteration create --record <记录> → iteration approve → iteration implementation-start），实施派 worker");
    }
    deny(`路径不在当前活跃回合（${active.map((it) => it.id).join("、")}）的 scope 内：主会话不能直接写。`
      + "恢复动作：把该路径加进回合 scope（iteration create 重写 draft 记录后重新 approve），实施派 worker");
  }
  allow();
}

// ---------- CreateSession：只查带 skill-optimize-eval 标记的评测会话创建 ----------
if (toolName === "CreateSession") {
  const flagged = input["skill-optimize-eval"] === true || String(input["skill-optimize-eval"] ?? "") === "true";
  const text = [input.project, input.description, input.name].filter((x) => typeof x === "string").join(" ");
  if (!flagged && !text.includes("skill-optimize-eval")) allow();
  const projectStr = String(input.project ?? input.cwd ?? input.workdir ?? input.workDir ?? "");
  let evalName = null;
  if (projectStr.trim()) {
    const rel = relative(ws, resolve(projectStr));
    const top = rel.split("/")[0];
    if (rel && !rel.startsWith("..") && top) evalName = top;
  }
  const field = evalName ? (reg.fields ?? []).find((f) => f?.name === evalName) : null;
  if (!field) {
    deny("带 skill-optimize-eval 标记的 CreateSession 没有对应的评测预登记"
      + (evalName ? `（${evalName} 不在评测记录里）` : "（project 不在评测工作区下，认不出评测名）")
      + "。恢复动作：先用 skill-optimize add <评测名> --iteration <回合> --level --type --batch --host-model --brief "
      + "登记评测并物化技能快照，再创建会话；普通会话不要带 skill-optimize-eval 标记");
  }
  const rootModel = String(input.model ?? input.rootModel ?? "").trim();
  const want = typeof goal.benchmarkModel === "string" ? goal.benchmarkModel.trim() : "";
  if (!want || rootModel !== want) {
    deny(`评测会话的根模型必须是 goal.benchmarkModel（${want || "未设置"}），这次是「${rootModel || "未带模型"}」。`
      + "恢复动作：goal set benchmarkModel <模型> 登记基准模型，或用该模型创建评测根会话");
  }
  allow();
}

allow();
