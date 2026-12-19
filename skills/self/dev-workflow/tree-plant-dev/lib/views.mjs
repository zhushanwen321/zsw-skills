// 生成视图（F14/C9）：从加载后的规格（loadSpec 返回值）生成三个只读 markdown 视图——
// 范围确认（任务根/禁改路径/显式不做/目标清单摘要）、验收表（cases 全字段表格）、流程图（层级数组
// → mermaid flowchart）。为什么是生成而不是手写：G8 禁文档的承接面——说明性内容由唯一权威源
// （<specDir>/ 两文件）派生，人读视图是只读产物；手工编辑被下次生成覆盖（C9），没有哈希绑定、
// 没有编辑通道——改事实回到规格入口改，视图跟着重生成。
// 本模块是纯文本生成 + 覆盖写：不读规格文件、不做校验（那是 spec-contract 的职责），写入路径由
// 调用方传。goals / exclusions 是 layers.mjs 的可选导出（声明时视图照登，未声明时按未声明渲染并
// 给出登记提示——视图不出声 = 读者分不清「没有」和「没写」）。

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { regularFileCheck } from "./fs-guard.mjs";

const CELL_EMPTY = "";

/** markdown 表格单元格转义：竖线会切断表格列，换行会切断表格行 */
const cell = (v) => {
  if (v === undefined || v === null) return CELL_EMPTY;
  if (typeof v === "number") return String(v);
  return String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
};

/** 自由文本行压平（F4 同构收口）：换行会伪造 markdown 节标题与列表行——条目内容压成单行，
 *  反引号会切断代码段一并替换；同一压平口径覆盖 scope 视图与 delivery（视图忠实于规格，
 *  但结构不能被内容改写——内容本身逐字保留，只换行与控制记号被替换） */
const lineText = (v) => {
  if (v === undefined || v === null) return CELL_EMPTY;
  if (typeof v === "number") return String(v);
  return String(v).replace(/\r?\n/g, " ").replace(/`/g, "'").trim();
};

/** 代码段包裹（F4）：反引号包裹的路径条目——条目内的反引号与换行都会切断代码段 */
const codeSpan = (v) => `\`${lineText(v)}\``;

const isFilled = (v) => typeof v === "string" && v.trim() !== "";

/** 层级数组的节点展开（带层号），供流程图与派生摘要用；输入须已过 loadSpec 结构校验 */
function nodesByLayer(layers) {
  return (Array.isArray(layers) ? layers : []).map((layer, li) => ({
    index: li,
    nodes: (Array.isArray(layer) ? layer : []).filter((n) => n !== null && typeof n === "object"),
  }));
}

// ---------- 范围确认视图 ----------

/** 范围确认视图：任务根 / 禁改路径 / 显式不做 / 目标清单摘要 + 设计锁定文件与来源引用。
 *  goals / exclusions 未声明时按「未声明」渲染并附登记提示——托管前置的范围清单从本视图取，
 *  「排除了什么」必须可见，不能静默留白。 */
export function renderScopeView({ specDir = "spec", taskRoots = [], forbiddenPaths = [], lockedGlobs = [], sourceRefs = [], layers, goals, exclusions } = {}) {
  const lines = [];
  lines.push("# 范围确认视图（程序生成，只读）");
  lines.push("");
  lines.push(`唯一修改入口：${codeSpan(`${lineText(specDir)}/layers.mjs`)}——手工编辑本视图会被下次生成覆盖（C9），改范围回到规格入口改。`);
  lines.push("");
  lines.push("## 任务根（允许改动）");
  lines.push("");
  for (const r of taskRoots) lines.push(`- ${codeSpan(r)}`);
  if (taskRoots.length === 0) lines.push("（未登记——taskRoots 必填非空，先补规格）");
  lines.push(`- ${codeSpan(`${specDir}/`)}（规格目录自动计入，不必在 taskRoots 重复声明）`);
  lines.push("");
  lines.push("## 禁改路径（不得触碰）");
  lines.push("");
  if (forbiddenPaths.length > 0) for (const p of forbiddenPaths) lines.push(`- ${codeSpan(p)}`);
  else lines.push("（无登记——需要禁改保护时在 layers.mjs 的 forbiddenPaths 登记）");
  lines.push("");
  lines.push("## 显式不做");
  lines.push("");
  if (Array.isArray(exclusions) && exclusions.length > 0) {
    for (const e of exclusions) lines.push(`- ${lineText(typeof e === "string" ? e : JSON.stringify(e))}`);
  } else {
    lines.push("（layers.mjs 未声明 exclusions——有显式不做项时增加导出 `const exclusions = [...]`，范围确认必须可见「排除了什么」）");
  }
  lines.push("");
  lines.push("## 目标清单摘要");
  lines.push("");
  if (Array.isArray(goals) && goals.length > 0) {
    for (const g of goals) lines.push(`- ${lineText(typeof g === "string" ? g : JSON.stringify(g))}`);
  } else {
    const first = nodesByLayer(layers)[0];
    if (first && first.nodes.length > 0) {
      lines.push("由首层节点 goal 派生（正式目标清单可在 layers.mjs 增加导出 `const goals = [...]`）：");
      lines.push("");
      for (const n of first.nodes) lines.push(`- ${lineText(n.id)}：${lineText(typeof n.goal === "string" ? n.goal : "")}`);
    } else {
      lines.push("（无首层节点可派生——先补 layers.mjs）");
    }
  }
  lines.push("");
  lines.push("## 设计锁定文件（受哈希保护）");
  lines.push("");
  if (lockedGlobs.length > 0) for (const g of lockedGlobs) lines.push(`- ${codeSpan(g)}`);
  else lines.push("（空——core 允许空；full 档位锁定清单不得为空）");
  lines.push("");
  lines.push("## 来源引用（run/intent.json 消息标识）");
  lines.push("");
  if (sourceRefs.length > 0) for (const s of sourceRefs) lines.push(`- ${codeSpan(s)}`);
  else lines.push("（未登记——sourceRefs 指向意图快照消息标识，供目标攻击回对原话）");
  lines.push("");
  return lines.join("\n");
}

// ---------- 验收表视图 ----------

/** 验收表视图：cases 全字段表格（api.md E2 schema 的全集列）+ testGlobs。列集固定为全字段——
 *  未登记的字段留空格并配脚注说明缺省语义；缺省语义藏在脚注而不是渲染成假值。 */
export function renderCasesView({ specDir = "spec", testGlobs = [], cases = [] } = {}) {
  const lines = [];
  lines.push("# 验收表视图（程序生成，只读）");
  lines.push("");
  lines.push(`cases 的唯一修改入口：${codeSpan(`${lineText(specDir)}/tests.mjs`)}——手工编辑本视图会被下次生成覆盖（C9），登记顺序 = 数组顺序（G12）。`);
  lines.push("");
  lines.push("## 测试代码文件（testGlobs）");
  lines.push("");
  for (const g of testGlobs) lines.push(`- ${codeSpan(g)}`);
  if (testGlobs.length === 0) lines.push("（未登记——testGlobs 必填非空，先补规格）");
  lines.push("");
  lines.push("## case 全字段表");
  lines.push("");
  const header = ["id", "场景", "命令", "预期", "前置", "资源", "形态", "预算wall(ms)", "预算cpu(ms)", "超时(ms)", "豁免证据链接", "验收锚", "关联层"];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);
  const caseRows = Array.isArray(cases) ? cases : [];
  for (const c of caseRows) {
    if (c === null || typeof c !== "object") continue;
    const res = c["资源"];
    const resText = Array.isArray(res) ? res.join("、") : res;
    lines.push(
      `| ${[
        cell(c.id),
        cell(c["场景"]),
        cell(c["命令"]),
        cell(c["预期"]),
        cell(c["前置"]),
        cell(resText),
        cell(c["形态"]),
        cell(c["预算wall"]),
        cell(c["预算cpu"]),
        cell(c["超时"]),
        cell(c["豁免证据链接"]),
        cell(c["验收锚"]),
        cell(c["关联层"]),
      ].join(" | ")} |`,
    );
  }
  if (caseRows.length === 0) lines.push("（cases 为空——必填非空，先补规格）");
  lines.push("");
  lines.push("注：形态空 = 真机（缺省）；超时空 = 沿用运行配置 caseTimeoutMs；预算wall 与 预算cpu 都空 = 无放行依据（root/finish 红出声）；预算cpu `unknown` = 显式登记缺测口径，不是漏填。");
  lines.push("");
  return lines.join("\n");
}

// ---------- 流程图视图 ----------

/** goal 是否按词边界引用节点 id——与 spec-contract.mjs coverageProblems 的判定同一语义
 *  （承接写法「承接 <上层id>…」）；流程图的连线与层覆盖核对必须同源，否则图和门禁会各说各话。 */
function goalReferencesId(goal, id) {
  if (typeof goal !== "string") return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(goal);
}

/** mermaid 节点标签清洗：双引号、换行与 `]` 会破坏 ["..."] 标签（] 提前结束标签），替换为安全
 *  字符；不截断——视图忠实于规格 */
const mermaidLabel = (n) => {
  const mark = n.status === "notImplemented" ? "（未实现）" : "";
  const goal = typeof n.goal === "string" ? n.goal : "";
  return `${n.id}：${goal}${mark}`.replace(/"/g, "'").replace(/\r?\n/g, " ").replace(/\]/g, "）").trim();
};

/** 流程图视图：层级数组 → mermaid flowchart 文本。每层一个 subgraph（层内并发，G4），
 *  连线 = 下层节点 goal 按词边界引用的上层 id（与层覆盖核对同源）；末层无下层的连线自然为空。 */
export function renderFlowView({ layers = [], specDir = "spec" } = {}) {
  const lines = [];
  lines.push("# 流程图视图（程序生成，只读）");
  lines.push("");
  lines.push(`由 ${codeSpan(`${lineText(specDir)}/layers.mjs`)} 的层级数组生成——手工编辑会被下次生成覆盖（C9）；连线判据与层覆盖核对同源（goal 按词边界引用上层 id）。`);
  lines.push("");
  lines.push("```mermaid");
  lines.push("flowchart TD");
  const layerInfos = nodesByLayer(layers);
  const idToRef = new Map();
  for (const { index, nodes } of layerInfos) {
    if (nodes.length === 0) continue;
    lines.push(`  subgraph L${index}["第 ${index + 1} 层"]`);
    for (const [ni, n] of nodes.entries()) {
      if (typeof n.id !== "string" || n.id === "") continue;
      const ref = `n${index}_${ni}`;
      idToRef.set(n.id, ref);
      lines.push(`    ${ref}["${mermaidLabel(n)}"]`);
    }
    lines.push("  end");
  }
  layerInfos.forEach(({ nodes }, li) => {
    const prev = li > 0 ? layerInfos[li - 1] : null;
    for (const n of nodes) {
      if (typeof n.id !== "string") continue;
      const ref = idToRef.get(n.id);
      if (!ref || !prev) continue;
      for (const up of prev.nodes) {
        if (typeof up.id === "string" && goalReferencesId(n.goal, up.id)) {
          const upRef = idToRef.get(up.id);
          if (upRef) lines.push(`  ${upRef} --> ${ref}`);
        }
      }
    }
  });
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

// ---------- 覆盖写 ----------

/** 单个视图落盘（C9 重新生成 = 覆盖写）：目录不存在则建；文件已存在且内容不同 = 本次生成把它
 *  覆盖（replaced=true 供调用方出声「手工编辑已丢弃」）。返回 { path, bytes, replaced, changed }。 */
export function writeView(filePath, text) {
  // 写前检查（G3-01）：路径被 FIFO/目录占用时 writeFileSync 打开 FIFO 会永久阻塞——先拒绝并指名
  const chk = regularFileCheck(filePath);
  if (!chk.ok && chk.code !== "ENOENT") {
    throw new Error(`视图路径被非常规文件占用，拒绝写入：${filePath}（${chk.message}）——移除占用后重跑 root`);
  }
  let replaced = false;
  let changed = true;
  try {
    const old = readFileSync(filePath, "utf8");
    replaced = true;
    changed = old !== text;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (changed) {
    mkdirSync(dirname(filePath), { recursive: true });
    // 原子写（G3-06）：临时文件 + 改名——写入中途被杀不留半截视图给读者
    const tmp = `${filePath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, filePath);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* tmp 未落盘 */ }
      throw err;
    }
  }
  return { path: filePath, bytes: Buffer.byteLength(text), replaced, changed };
}

/** 三个视图一次生成落盘：dir 下固定文件名 scope.md / cases.md / flow.md。
 *  spec = loadSpec 返回值（+ 可选 goals/exclusions 透传）。返回逐文件结果数组。 */
export function writeViews({ dir, spec, goals, exclusions }) {
  const s = spec ?? {};
  const files = [
    { name: "scope.md", text: renderScopeView({ specDir: s.specDir, taskRoots: s.taskRoots, forbiddenPaths: s.forbiddenPaths, lockedGlobs: s.lockedGlobs, sourceRefs: s.sourceRefs, layers: s.layers, goals, exclusions }) },
    { name: "cases.md", text: renderCasesView({ specDir: s.specDir, testGlobs: s.testGlobs, cases: s.cases }) },
    { name: "flow.md", text: renderFlowView({ layers: s.layers, specDir: s.specDir }) },
  ];
  const out = [];
  for (const f of files) out.push(writeView(`${dir}/${f.name}`, f.text));
  return out;
}
