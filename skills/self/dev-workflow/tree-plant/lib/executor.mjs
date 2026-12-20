// 层序执行器骨架 + sh times CPU 采集（G4/G7；采集形态 = impl-decisions D3 定稿）。
// 为什么包一层 sh：times 是 POSIX 内建，只报「本 shell 等待过的后代」的用户+内核时间——把 case 命令
// 包进一层 sh，命令结束后由这层 sh 把 times 打到第 4 路 stdio（fd3），Node 不加进程、不加定时器、
// 不抽样地拿到单条 case 的 CPU；命令 stderr 分流到第 5 路（fd4），包装 shell 自身诊断留在 fd2，
// 两路都并入记录的 stderr，不丢信息。墙钟口径沿用「spawn 到 close」。
// 执行形态（G4 纯层序）：逐层执行——层内节点按并发度上限受控并发（缺省 3），声明同一资源键的节点层内
// 互斥（键被持有期间同键节点不启动，语义对齐原始技能 tree-plant-cases.mjs runConcurrent 的 activeResources
// 规则，只读参考不改它）；层内全部节点落地且层末集成核对通过才进下一层（F9），集成核对器参数化注入，
// 缺省核对器执行即失败（G2：「没做集成检查」必须以红暴露，不能静默放行）。节点业务逻辑由 executeNode
// 注入，缺省处理器执行即失败；带 status "notImplemented" 的节点不执行、被扫描器报出、不计通过（C3）——
// 扫描按全层级数组做（被拦截层里的标记也计入），分类上标记优先于「未执行」。节点有失败或标记的层不再
// 调集成核对（层没完成），下一层整体未执行；未执行的节点不计通过。每条实际执行过的节点记一行 caseMs
// （ms=墙钟、cpuMs=CPU 或 "unknown"，口径 = timing 记录）：JS 回调测不了 CPU，executeNode 可回传
// { cpuMs }（runWithTimes 的产出）记账，缺省或非法记 "unknown"——宁记没测到，不给偏小的数（D3）。

import { spawn } from "node:child_process";
import { flattenLayers } from "./spec-contract.mjs";

/** D3 定稿的包装形态。要点：命令串经 argv 传入（命令内看到的 $0、$#、$1 与裸 sh -c 一致）；
 *  子 shell 让命令里的 exit 只退出子 shell，times 仍会执行；2>&4 把命令 stderr 分流到 fd4，
 *  3>&- 4>&- 防止后台派生的进程握住这两路管道把 close 拖到超时。 */
export const CPU_WRAPPER = '( _tp="$1"; shift; eval "$_tp" ) 2>&4 3>&- 4>&-; st=$?; times 1>&3; exit $st';

/** 单路输出上限（字节）：与 6.x 执行器 spawnSyncGroup 的 64MB 同口径，避免同一 case 在两条路径被区别对待 */
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** exit 后流 EOF 宽限：正常收尾（剩余缓冲数据送达 + close）在此窗内到达；到点仍未 close =
 *  有逃逸后代握住输出管道，销毁流强制结算——exit + 本宽限才是返回上界（G2-01：close 不是上界） */
export const EOF_GRACE_MS = 500;

/** EOF 宽限的环境覆盖 TP_GRACE_MS（6.x 沿用项）：正整数毫秒；未设（或空）→ 缺省 500；非法 → 不静默回落
 *  （出声：宽限值错了会让「逃逸后代」的上界判定失真，调用方按红处理）。
 *  返回 { ok: true, ms } | { ok: false, problem }。 */
export function resolveEofGraceMs(env = process.env) {
  const raw = env?.TP_GRACE_MS;
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) return { ok: true, ms: EOF_GRACE_MS };
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n <= 0) {
    return { ok: false, problem: `TP_GRACE_MS 非法（收到 ${JSON.stringify(raw)}）——须为正整数毫秒（exit 后流 EOF 宽限，缺省 ${EOF_GRACE_MS}）；修正或删除该环境变量后重跑` };
  }
  return { ok: true, ms: n };
}

/** 解析 times 输出（两行四值：shell 自身与子进程各占一行，每行「用户态 内核态」）。
 *  输出位数随 shell 变（bash 3 位、dash 6 位、zsh 2 位小数），正则按可选小数处理；
 *  XmY.Ys 是「X 分 Y 秒」，分位要乘 60。值不足四个 = times 没输出完整（被杀、非 POSIX shell）→ unknown。 */
export function parseTimesCpuMs(text) {
  if (typeof text !== "string") return "unknown";
  const values = [];
  for (const m of text.matchAll(/(\d+)m(\d+(?:\.\d+)?)s/g)) {
    values.push(Number(m[1]) * 60 + Number(m[2]));
  }
  if (values.length < 4) return "unknown";
  return Math.round((values[2] + values[3]) * 1000);
}

/** 带五路 stdio 的异步执行器：返回 { status, stdout, stderr, cpuMs, cpuNote, timedOut, groupResidue }。
 *  cpuMs = number | "unknown"：孤儿残留、超时终止、times 缺失都记 unknown——宁记没测到，不给偏小的数。
 *  超时向整个进程组发信号（detached 组），SIGTERM 过 graceMs 还在就升级 SIGKILL，返回上限确定：
 *  上界 = timeoutMs + graceMs + EOF 宽限（G2-01）。
 *  采集边界（D3）：times 只含被 sh 等待过的后代；后台化未被等待的后代无论何时退出都不进 times，
 *  不可从 times 本身补测——close 时组仍有成员即记 unknown；先于 close 退出且不留组员的逃逸后代
 *  无法检测，该形态只能靠 case 命令纪律约束（不后台化短命任务），文档已登记。
 *  eofGraceMs 缺省读环境变量 TP_GRACE_MS（resolveEofGraceMs）；非法值不静默回落——不起进程直接返回
 *  status null + cpuNote 说明（调用方按失败处理）。 */
export function runWithTimes(cmd, { timeoutMs = 600000, cwd, graceMs = 2000, maxOutputBytes = MAX_OUTPUT_BYTES, eofGraceMs } = {}) {
  return new Promise((resolve) => {
    const eof = eofGraceMs !== undefined ? { ok: true, ms: eofGraceMs } : resolveEofGraceMs();
    if (!eof.ok) {
      resolve({ status: null, stdout: "", stderr: "", cpuMs: "unknown", cpuNote: eof.problem, timedOut: false, groupResidue: false, configProblem: eof.problem });
      return;
    }
    let child;
    try {
      child = spawn("sh", ["-c", CPU_WRAPPER, "sh", cmd], { cwd, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ status: null, stdout: "", stderr: "", cpuMs: "unknown", cpuNote: "spawn 失败", timedOut: false, groupResidue: false });
      return;
    }
    // streams 下标 0-3 对应 fd1(stdout) fd2(包装 shell 诊断) fd3(times) fd4(命令 stderr)
    const streams = [0, 1, 2, 3].map(() => ({ chunks: [], bytes: 0 }));
    let killReason = null;
    let killAt = 0;
    let escalated = false;
    let settled = false;
    let timer = null;
    let hardTimer = null;
    let eofTimer = null;

    const groupAlive = () => {
      try { process.kill(-child.pid, 0); return true; } catch { return false; }
    };
    const signalTree = (sig) => {
      if (!groupAlive()) return;
      try { process.kill(-child.pid, sig); } catch { /* 组已不在 */ }
    };
    const requestKill = (reason) => {
      if (killReason) return;
      killReason = reason;
      killAt = Date.now();
      signalTree("SIGTERM");
      hardTimer = setTimeout(() => {
        if (!escalated) { escalated = true; signalTree("SIGKILL"); }
      }, Math.max(0, graceMs - (Date.now() - killAt)));
    };
    streams.forEach((s, i) => {
      child.stdio[i + 1]?.on("data", (chunk) => {
        if (killReason) return;
        s.chunks.push(chunk);
        s.bytes += chunk.length;
        if (s.bytes > maxOutputBytes) requestKill("overflow");
      });
    });
    timer = setTimeout(() => requestKill("timeout"), timeoutMs);

    const settle = async (code, forced) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      clearTimeout(eofTimer);
      const text = (i) => Buffer.concat(streams[i].chunks).toString("utf8");
      let cpuMs = parseTimesCpuMs(text(2));
      let cpuNote = "";
      let groupResidue = false;
      if (killReason !== null) {
        groupResidue = groupAlive();
        cpuMs = "unknown";
        cpuNote = killReason === "timeout" ? "超时按进程组终止，times 未输出" : "输出超上限按进程组终止，times 未输出";
      } else if (forced) {
        // exit 已触发而 close 迟迟不来：有未被等待的后代握住输出管道——它的 CPU 不进 times，数字不可信
        groupResidue = groupAlive();
        cpuMs = "unknown";
        cpuNote = "进程退出后 close 未在 EOF 宽限内到达（逃逸后代握住输出管道），其 CPU 不进 times，记 unknown";
      } else if (typeof cpuMs === "number" && groupAlive()) {
        // sh 已退出而组仍有成员 = 存在未被等待的后代：无论它何时退出，其 CPU 都不进 times（D3 记 unknown）
        groupResidue = true;
        cpuMs = "unknown";
        cpuNote = "进程组残留成员（未被 sh 等待的后代），其 CPU 不进 times，数字可能偏小，记 unknown";
      } else if (typeof cpuMs !== "number") {
        cpuNote = "times 输出缺失或无法解析";
      }
      child.stdio.forEach((s) => s?.destroy());
      resolve({
        status: code,
        stdout: text(0),
        stderr: text(1) + text(3),
        cpuMs,
        cpuNote,
        timedOut: killReason === "timeout",
        groupResidue,
      });
    };

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      resolve({ status: null, stdout: "", stderr: "", cpuMs: "unknown", cpuNote: "spawn 失败", timedOut: false, groupResidue: false });
    });
    child.on("close", (code) => { void settle(code, false); });
    child.on("exit", (code) => {
      if (settled) return;
      // exit 先于 close = 有人握住 stdio 流不让 EOF（G2-01）；给正常收尾一个宽限窗，到点强制结算
      eofTimer = setTimeout(() => { void settle(code ?? null, true); }, eof.ms);
    });
    child.stdin.end();
  });
}

/** G2 的显式缺省：业务逻辑没填的节点执行即失败，错误指明两条出路 */
export class NodeNotImplementedError extends Error {
  constructor(id) {
    super(`节点 ${id} 业务逻辑未实现（执行器缺省处理器）——填实现，或确认设计未完成时标 status: "notImplemented"`);
  }
}

/** 层末集成核对器的显式缺省（G2）：没注入真实核对器时集成核对这一步执行即失败——
 *  mock 通过不等于真实时序通过（F9），没做集成检查必须以红暴露，不能静默放行去下一层。 */
export class LayerIntegrationNotImplementedError extends Error {
  constructor(layerNo) {
    super(`第 ${layerNo} 层层末集成核对未注入——缺省核对器执行即失败（G2）；注入 integrateLayer 做真实集成检查（F9）`);
  }
}

/** 同层并发度缺省：同层节点无依赖（依赖只能用层表达，G4），并发上限只防失控不表依赖 */
export const DEFAULT_CONCURRENCY = 3;

/** 节点 resources 读取：schema 校验器（validateLayersModule）是声明错误的正门；执行器预检一遍，
 *  把形态错误挡在任何节点执行之前，不静默当空数组（静默 = 资源互斥没生效还看起来绿）。 */
function nodeResources(node) {
  if (node.resources === undefined) return [];
  if (!Array.isArray(node.resources) || node.resources.some((r) => typeof r !== "string")) {
    throw new Error(`节点 ${node.id} 的 resources 须为字符串数组，收到 ${JSON.stringify(node.resources)}——先过 loadSpec / validateLayersModule`);
  }
  return node.resources;
}

/** executeNode 回传值的 cpuMs 记账：数字（≥0，含测得的 0）照记，字面 "unknown" 照记，
 *  其余（非法值、非对象回传、回传不带 cpuMs）一律 "unknown" 并注明原因——不给偏小的数（D3）。 */
function extractCpuMs(out) {
  if (out === null || typeof out !== "object") return { value: "unknown" };
  const v = out.cpuMs;
  if (v === "unknown") return { value: "unknown", note: typeof out.cpuNote === "string" && out.cpuNote ? out.cpuNote : undefined };
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return { value: Math.round(v) };
  return { value: "unknown", note: `executeNode 回传的 cpuMs 非法（${JSON.stringify(v)}），记 unknown` };
}

/** 同层调度：槽位数 = 并发度，一节点占一槽；声明资源键的节点启动前要求键与全部在跑节点无交集——
 *  共享同一键（数据库、端口、应用实例、外部账号）的节点层内串行，互扰从源头排除。
 *  启动按声明序首适扫描（被键挡住的节点等键释放后再启，不挡后面的异键节点）；同层无依赖，
 *  键必然随持有节点落地而释放，不存在调度停滞。nodeTimeoutMs = 可选单节点耗时上限：超时节点判 failed、
 *  层走既有「未完成」分支（G2-03：注入的 executeNode 不被取消，超时只切断调度等待，底层工作
 *  能否终止由注入方负责）。返回 { results, peak }：results 按传入序，
 *  每项 { ok, ms, cpuMs, cpuNote?, message? }（ms 从 executeNode 调用到落地的墙钟）。 */
async function runLayerNodes(nodes, { executeNode, concurrency, nodeTimeoutMs } = {}) {
  const dispatched = nodes.map(() => false);
  const resourcesOf = nodes.map((n) => n.resources ?? []);
  const results = new Array(nodes.length);
  const activeKeys = new Set();
  let running = 0;
  let peak = 0;
  let wake = null;

  const land = (i, out, err, startedAt) => {
    dispatched[i] = true;
    running -= 1;
    for (const r of resourcesOf[i]) activeKeys.delete(r);
    const ms = Date.now() - startedAt;
    if (err) {
      results[i] = { ok: false, ms, cpuMs: "unknown", message: String(err?.message ?? err) };
    } else {
      const cpu = extractCpuMs(out);
      results[i] = cpu.note ? { ok: true, ms, cpuMs: cpu.value, cpuNote: cpu.note } : { ok: true, ms, cpuMs: cpu.value };
    }
    const w = wake;
    wake = null;
    w?.();
  };
  const start = (i) => {
    dispatched[i] = true;
    for (const r of resourcesOf[i]) activeKeys.add(r);
    running += 1;
    peak = Math.max(peak, running);
    const startedAt = Date.now();
    // 先 resolve 再调：executeNode 的同步抛错也走 rejection，不中断调度循环；landed 挡住超时后的
    // 迟到落地重复记账（节点超时已判 failed，底层工作晚到的结果不再改判）
    let landed = false;
    let timer = null;
    const finish = (out, err) => {
      if (landed) return;
      landed = true;
      if (timer !== null) clearTimeout(timer);
      land(i, out, err, startedAt);
    };
    Promise.resolve().then(() => executeNode(nodes[i])).then(
      (out) => finish(out, null),
      (err) => finish(null, err),
    );
    if (nodeTimeoutMs !== undefined) {
      timer = setTimeout(
        () => finish(null, new Error(`节点执行超 nodeTimeoutMs 上限（${nodeTimeoutMs}ms）判失败——注入的 executeNode 不被取消，底层工作的终止由注入方负责`)),
        nodeTimeoutMs,
      );
    }
  };

  for (;;) {
    const next = dispatched.findIndex((done, i) => !done && running < concurrency && resourcesOf[i].every((r) => !activeKeys.has(r)));
    if (next >= 0) {
      start(next);
      continue;
    }
    if (running === 0) break;
    await new Promise((resolve) => { wake = resolve; });
  }
  return { results, peak };
}

/** 层序执行完整形态：逐层执行，层内受控并发 + 资源键互斥；层内全部节点落地且层末集成核对通过
 *  （integrateLayer(nodes, layerOutcome)，抛错即核对失败）才进下一层，否则后续层整体未执行。
 *  返回字段：order（全部节点层序）、executed（执行成功）、failed（[{id,message}]）、
 *  notImplemented（全层级数组扫描，C3）、unexecuted（被层序拦截未执行的节点，不计通过）、
 *  caseMs（timing 记录口径，每条执行过的节点一行 {id, ms, cpuMs, cpuNote?}）、
 *  layers（逐层结果 {index, ids, status: passed|failed|blocked, problem?, peak}）、
 *  passed（任一层非 passed、有未实现标记或有未执行节点即 false）、reasons（不通过的理由行）。
 *  executeNode 可回传 { cpuMs, cpuNote? } 记账 CPU（runWithTimes 产出），缺省记 unknown。 */
export async function runLayers(layers, { executeNode, concurrency = DEFAULT_CONCURRENCY, integrateLayer, nodeTimeoutMs } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`并发度须为 ≥1 的整数，收到 ${JSON.stringify(concurrency)}——传 concurrency 或省略用缺省 ${DEFAULT_CONCURRENCY}`);
  }
  if (nodeTimeoutMs !== undefined && (!Number.isInteger(nodeTimeoutMs) || nodeTimeoutMs < 1)) {
    throw new Error(`nodeTimeoutMs 须为 ≥1 的整数毫秒或省略（不设单节点上限），收到 ${JSON.stringify(nodeTimeoutMs)}`);
  }
  const flat = flattenLayers(layers);
  for (const node of flat) nodeResources(node);
  const dispatch = executeNode ?? ((node) => { throw new NodeNotImplementedError(node.id); });
  const integrate = integrateLayer ?? ((nodes, outcome) => { throw new LayerIntegrationNotImplementedError(outcome.index + 1); });
  // C3 扫描按全层级数组：被拦截层里的标记照样让验收不计通过；分类上标记优先于「未执行」
  const markers = flat.filter((n) => n.status === "notImplemented").map((n) => n.id);
  const executed = [];
  const failed = [];
  const unexecuted = [];
  const caseMs = [];
  const layerRecords = [];
  let blockedBy = null; // 前一层未过的原因；下一层据此整体未执行

  for (let li = 0; li < layers.length; li++) {
    const nodes = layers[li];
    const ids = nodes.map((n) => n.id);
    if (blockedBy !== null) {
      for (const n of nodes) if (n.status !== "notImplemented") unexecuted.push(n.id);
      layerRecords.push({ index: li, ids, status: "blocked", problem: blockedBy, peak: 0 });
      continue;
    }
    if (nodes.length === 0) {
      // 空层是声明错误（validateLayersModule 会拒）；这里防御执行器直接收到未校验数组的情况
      blockedBy = `第 ${li + 1} 层是空层`;
      layerRecords.push({ index: li, ids, status: "failed", problem: "空层（无节点）——层级数组不应有空层", peak: 0 });
      continue;
    }

    const layerMarkers = nodes.filter((n) => n.status === "notImplemented");
    const runnable = nodes.filter((n) => n.status !== "notImplemented");
    const { results, peak } = await runLayerNodes(runnable, { executeNode: dispatch, concurrency, nodeTimeoutMs });

    const layerExecuted = [];
    const layerFailed = [];
    const layerRows = [];
    runnable.forEach((node, i) => {
      const r = results[i];
      layerRows.push(r.cpuNote ? { id: node.id, ms: r.ms, cpuMs: r.cpuMs, cpuNote: r.cpuNote } : { id: node.id, ms: r.ms, cpuMs: r.cpuMs });
      if (r.ok) {
        executed.push(node.id);
        layerExecuted.push(node.id);
      } else {
        const entry = { id: node.id, message: r.message };
        failed.push(entry);
        layerFailed.push(entry);
      }
    });
    caseMs.push(...layerRows);

    let status;
    let problem = null;
    const problems = [];
    if (layerFailed.length > 0) problems.push(...layerFailed.map((f) => `节点 ${f.id} 失败：${f.message}`));
    if (layerMarkers.length > 0) problems.push(`含未实现节点：${layerMarkers.map((n) => n.id).join("、")}`);
    if (problems.length > 0) {
      // 层没完成：不再调集成核对（对残缺层做集成核对没有意义），下一层被拦截
      status = "failed";
      problem = problems.join("；");
    } else {
      try {
        await integrate(nodes, { index: li, executed: layerExecuted, failed: layerFailed, caseMs: layerRows, peak });
        status = "passed";
      } catch (err) {
        status = "failed";
        problem = `层末集成核对失败：${String(err?.message ?? err)}`;
      }
    }
    layerRecords.push({ index: li, ids, status, problem, peak });
    if (status !== "passed") blockedBy = `第 ${li + 1} 层未过（${problem}）`;
  }

  // 空层级数组跟随 trunk 骨架的空洞真值（空层声明的正门是 validateLayersModule，不是执行器）
  const passed = layerRecords.every((l) => l.status === "passed");
  const reasons = [];
  for (const l of layerRecords) if (l.status === "failed") reasons.push(`第 ${l.index + 1} 层未过：${l.problem}`);
  if (unexecuted.length > 0) reasons.push(`未执行 ${unexecuted.length} 个节点（${unexecuted.join("、")}）：上层未过被层序拦截，未执行不计通过`);
  if (markers.length > 0) reasons.push(`未实现 ${markers.length} 个节点（${markers.join("、")}）：notImplemented 标记不计通过（C3）`);
  return {
    order: flat.map((n) => n.id),
    executed,
    failed,
    notImplemented: markers,
    unexecuted,
    caseMs,
    layers: layerRecords,
    passed,
    reasons,
  };
}
