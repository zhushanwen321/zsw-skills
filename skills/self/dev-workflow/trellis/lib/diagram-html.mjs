// W10 工作包（0.16 代码即设计）：八面板领域图 HTML 渲染（规格 code-as-design-integration §3.3.3 / §3.3.4）。
// 职责：①renderDiagramHtml 把 DomainModelIR（面板①领域本体）与骨架 / 记录侧输入（面板②–⑧）
// 渲染成自包含单文件 HTML：CSS 内联、数据内联、无外部脚本与字体、无外链；交互用内联 JS
//（全部展开 / 收起按钮）。②writeDiagramHtml 落盘并返回绝对路径。
// 确定性：渲染是输入的纯函数——不用时钟、不用随机数，时间戳只取入参 generatedAt；
// 相同输入两次渲染字节级相同。面板内容全部由数据渲染，图内不手写文字；
// 上下文分类来自源码 CONTEXTS 常量（core / supporting / generic 配色）。
// 无状态机 / 无 CONTEXTS 的既有模块照样出图：面板①显示「源码未声明」提示，不判红、不编造。

import { basename, isAbsolute, join, resolve } from "node:path";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
/** @typedef {import("./domain-extract.mjs").DomainModelIR} DomainModelIR */
/** @typedef {import("./domain-extract.mjs").BoundedContext} BoundedContext */
/** @typedef {import("./domain-extract.mjs").DomainModel} DomainModel */
/** @typedef {import("./domain-extract.mjs").DomainStateMachine} DomainStateMachine */

/** 八面板除领域本体外的输入数据（全部可选；缺省面板显示「未提供数据」占位）。
 * @typedef {object} PanelsInput
 * @property {Array<{ path: string, exports?: string[], nodes?: string[] }>} [modules] 面板②：文件 → 导出签名 / 归属节点
 * @property {{ files?: number, exports?: number, types?: number, enums?: number, tables?: number, schemas?: number, markersByNode?: Array<{ nodeId: string, count: number }> }} [skeletonStats] 面板③：骨架统计与未实现标记按节点分布
 * @property {Array<{ candidateId: string, models?: string[], stateMachines?: string[], signatures?: string[], rejectionReason?: string | null, score?: string | number | null, selected?: boolean }>} [candidates] 面板④：候选对比（选中候选高亮）
 * @property {Array<{ title: string, category?: string, verdict?: string }>} [specTests] 面板⑤：规格测试清单（标题含类别前缀、分类、设计期判定）
 * @property {Array<{ symbol: string, nodeId: string, file?: string }>} [symbolMap] 面板⑥：节点 ↔ 符号映射
 * @property {Array<{ kind: string, text: string }>} [risks] 面板⑦：风险与待裁决
 * @property {{ commits?: Array<{ label: string, hash: string }>, diffCommand?: string, gateRecordIds?: string[], adrPaths?: string[] }} [evidence] 面板⑧：证据入口
 */

/** 渲染入参。
 * @typedef {object} DiagramRenderInput
 * @property {DomainModelIR} [modelIr] 面板①数据（静态提取产物；缺省时面板①显示占位）
 * @property {PanelsInput} [panels] 面板②–⑧数据
 * @property {string} [title] 图标题（缺省「领域设计全景图」）
 * @property {string} [generatedAt] 生成时间（只取入参，渲染器不读时钟）
 */

const PANEL_IDS = Object.freeze(["panel-domain", "panel-modules", "panel-skeleton", "panel-candidates", "panel-tests", "panel-symbols", "panel-risks", "panel-evidence"]);
const PANEL_TITLES = Object.freeze([
  "① 领域本体",
  "② 模块与职责",
  "③ 骨架统计",
  "④ 候选对比",
  "⑤ 规格测试清单",
  "⑥ 节点 ↔ 符号映射",
  "⑦ 风险与待裁决",
  "⑧ 证据入口",
]);
const KIND_LABELS = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ core: "核心域", supporting: "支撑域", generic: "通用域" }));
const KIND_COLORS = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ core: "#7c2d12", supporting: "#1e3a8a", generic: "#3f3f46" }));

/**
 * 渲染八面板领域图 HTML（确定性纯函数）。
 * @param {DiagramRenderInput} input
 * @returns {string} 自包含单文件 HTML
 */
export function renderDiagramHtml(input) {
  const source = input !== null && typeof input === "object" ? input : /** @type {DiagramRenderInput} */ ({});
  const title = typeof source.title === "string" && source.title.length > 0 ? source.title : "领域设计全景图";
  const generatedAt = typeof source.generatedAt === "string" && source.generatedAt.length > 0 ? source.generatedAt : null;
  const panels = source.panels ?? {};
  const navHtml = PANEL_TITLES.map((panelTitle, index) => '<a href="#' + PANEL_IDS[index] + '">' + esc(panelTitle) + "</a>").join("");
  const metaHtml = generatedAt === null
    ? '<p class="meta">生成时间：未提供（时间戳只取入参 generatedAt）</p>'
    : '<p class="meta">生成时间（入参）：' + esc(generatedAt) + "</p>";
  const bodyHtml = PANEL_TITLES.map((panelTitle, index) => {
    const open = index === 0 ? " open" : "";
    const content = panelContent(index, source.modelIr, panels);
    return '<details class="panel"' + open + ' id="' + PANEL_IDS[index] + '"><summary>' + esc(panelTitle) + "</summary>" + content + "</details>";
  }).join("\n");
  return [
    "<!doctype html>",
    '<html lang="zh">',
    "<head>",
    '<meta charset="utf-8">',
    "<title>" + esc(title) + "</title>",
    "<style>" + cssText() + "</style>",
    "</head>",
    "<body>",
    "<header><h1>" + esc(title) + "</h1>" + metaHtml + "<nav>" + navHtml + '</nav><button id="toggle-all" data-mode="expand">全部收起</button><p class="meta">单文件自包含：无外部脚本、无网络引用；本图为只读视图，不写任何记录。</p></header>',
    "<main>",
    bodyHtml,
    "</main>",
    '<p class="meta">面板内容全部由数据渲染：领域本体来自静态提取 DomainModelIR，其余面板来自骨架与执行记录输入。</p>',
    toggleScript(),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * 交互脚本（纯内联，无外部 src）：面板全部展开 / 收起。
 * @returns {string}
 */
function toggleScript() {
  return [
    "<script>",
    '(function () {',
    '  var button = document.getElementById("toggle-all");',
    "  if (!button) return;",
    '  button.addEventListener("click", function () {',
    '    var expand = button.getAttribute("data-mode") !== "collapse";',
    '    var panels = document.querySelectorAll("main details");',
    "    for (var i = 0; i < panels.length; i++) panels[i].open = expand;",
    '    button.setAttribute("data-mode", expand ? "collapse" : "expand");',
    '    button.textContent = expand ? "全部收起" : "全部展开";',
    "  });",
    "})();",
    "</script>",
  ].join("\n");
}

/**
 * 落盘八面板领域图（原子写：临时文件 + 重命名），返回绝对路径。
 * 相同入参两次调用写入的字节内容相同（渲染确定性）。
 * @param {string} outDir 输出目录（不存在则递归创建；相对路径按 cwd 解析为绝对路径返回）
 * @param {string} filename 文件名（不含路径分隔符）
 * @param {DiagramRenderInput} args 渲染入参（与 renderDiagramHtml 相同）
 * @returns {Promise<string>} 写入文件的绝对路径
 */
export async function writeDiagramHtml(outDir, filename, args) {
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("参数错误：writeDiagramHtml 的 outDir 须为非空目录路径；恢复动作：传输出目录（如任务仓 views/ 目录）");
  }
  if (typeof filename !== "string" || filename.length === 0 || filename.includes("/") || filename.includes("\\") || filename !== basename(filename)) {
    throw new Error("参数错误：writeDiagramHtml 的 filename 须为不含路径分隔符的文件名，收到：" + JSON.stringify(filename) + "；恢复动作：传文件名（如 domain-panorama-<candidateId>.html），目录放 outDir");
  }
  const dir = isAbsolute(outDir) ? outDir : resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, filename);
  const html = renderDiagramHtml(args);
  const tmp = join(dir, "." + filename + ".tmp");
  writeFileSync(tmp, html, "utf8");
  renameSync(tmp, target);
  return target;
}

/**
 * 面板内容分发（index 对应 PANEL_TITLES 序号）。
 * @param {number} index
 * @param {DomainModelIR | undefined} modelIr
 * @param {PanelsInput} panels
 * @returns {string}
 */
function panelContent(index, modelIr, panels) {
  const ir = modelIr !== null && typeof modelIr === "object" ? modelIr : null;
  if (index === 0) return domainPanelHtml(ir);
  if (index === 1) return modulesPanelHtml(panels.modules);
  if (index === 2) return skeletonPanelHtml(panels.skeletonStats);
  if (index === 3) return candidatesPanelHtml(panels.candidates);
  if (index === 4) return specTestsPanelHtml(panels.specTests);
  if (index === 5) return symbolMapPanelHtml(panels.symbolMap);
  if (index === 6) return risksPanelHtml(panels.risks);
  return evidencePanelHtml(panels.evidence);
}

/**
 * HTML 转义（属性与文本共用；动态字符串一律过本函数）。
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

/**
 * 表格渲染（表头 + 行；空数据显示占位）。
 * @param {string[]} headers
 * @param {string[][]} rows 行单元格内容已是 HTML（调用侧先 esc）
 * @param {string} emptyText
 * @returns {string}
 */
function table(headers, rows, emptyText) {
  if (rows.length === 0) return '<p class="empty">' + esc(emptyText) + "</p>";
  return [
    "<table>",
    "<thead><tr>" + headers.map((header) => "<th>" + esc(header) + "</th>").join("") + "</tr></thead>",
    "<tbody>" + rows.map((row) => "<tr>" + row.map((cell) => "<td>" + cell + "</td>").join("") + "</tr>").join("") + "</tbody>",
    "</table>",
  ].join("");
}

/**
 * 面板①：领域本体——限界上下文（按 kind 配色）、模型卡片（字段 / 方法）、关联、状态机（SVG + 转移表）。
 * @param {DomainModelIR | null} ir
 * @returns {string}
 */
function domainPanelHtml(ir) {
  if (ir === null) return '<p class="empty">未提供 DomainModelIR（先跑静态领域提取）</p>';
  const sections = [];
  sections.push("<h3>限界上下文（分类来自源码 CONTEXTS 常量）</h3>");
  sections.push(ir.boundedContexts.length === 0
    ? '<p class="empty">源码未声明 CONTEXTS 常量（既有纯 JS 模块不判红，模型卡片与关联照常出）</p>'
    : ir.boundedContexts.map(contextCard).join(""));
  sections.push("<h3>模型卡片</h3>");
  sections.push(ir.models.length === 0
    ? '<p class="empty">源码未提取到模型（实体声明缺名字或未被 ownerEntity / CONTEXTS 引用）</p>'
    : ir.models.map(modelCard).join(""));
  sections.push("<h3>关联</h3>");
  sections.push(table(
    ["从", "到", "类型", "标签（经由字段）"],
    ir.relations.map((relation) => [esc(relation.from), esc(relation.to), esc(relation.kind), esc(relation.label)]),
    "无关联（实体字段没有互相引用类型）",
  ));
  sections.push("<h3>状态机</h3>");
  sections.push(ir.stateMachines.length === 0
    ? '<p class="empty">源码未声明状态机表（defineStateMachine）——不判红、不编造</p>'
    : ir.stateMachines.map((machine, index) => machineSection(machine, index)).join(""));
  return sections.join("\n");
}

/**
 * 上下文卡片（kind 配色：核心域 / 支撑域 / 通用域；未知 kind 灰色并原样显示）。
 * @param {BoundedContext} context
 * @returns {string}
 */
function contextCard(context) {
  const kind = typeof context.kind === "string" ? context.kind : "";
  const color = KIND_COLORS[kind] ?? "#3f3f46";
  const kindLabel = KIND_LABELS[kind] ?? (kind.length > 0 ? kind : "未分类");
  const chips = (/** @type {string[]} */ names) => names.map((name) => '<span class="chip">' + esc(name) + "</span>").join("");
  return [
    '<div class="context" data-kind="' + esc(kind) + '">',
    '<h4><span class="kind" title="' + esc(kind) + '">' + esc(kindLabel) + "</span> " + esc(context.name) + "</h4>",
    "<p><b>聚合根：</b>" + chips(context.aggregateRoots.length > 0 ? context.aggregateRoots : ["（未声明）"]) + "</p>",
    "<p><b>实体：</b>" + chips(context.entities.length > 0 ? context.entities : ["（未声明）"]) + "</p>",
    "<p><b>值对象：</b>" + chips(context.valueObjects.length > 0 ? context.valueObjects : ["（未声明）"]) + "</p>",
    "</div>",
  ].join("");
}

/**
 * 模型卡片（kind 徽章 entity / valueObject、声明形态、字段表、方法与未实现标记的节点归属）。
 * @param {DomainModel} model
 * @returns {string}
 */
function modelCard(model) {
  const badge = model.kind === "valueObject" ? "值对象" : "实体";
  const candidate = model.candidateId === null ? "" : ' <span class="chip">候选 @c:' + esc(model.candidateId) + "</span>";
  const fields = table(
    ["字段", "类型", "可选"],
    model.fields.map((field) => [esc(field.name), "<code>" + esc(field.type) + "</code>", field.optional ? "是" : "否"]),
    "无字段",
  );
  const methods = table(
    ["方法", "未实现标记", "节点 id"],
    model.methods.map((method) => [
      esc(method.name),
      method.hasMarker ? "有" : "—",
      method.hasMarker ? (method.nodeId === null ? '<span class="bad">未挂节点 id（门禁 m9 红）</span>' : "<code>" + esc(method.nodeId) + "</code>") : "—",
    ]),
    "无方法",
  );
  return [
    '<div class="model">',
    "<h4>" + esc(model.name) + ' <span class="badge">' + esc(badge) + '</span> <span class="decl">' + esc(model.declKind) + "</span>" + candidate + "</h4>",
    '<p class="meta">' + esc(model.file) + "</p>",
    fields,
    methods,
    "</div>",
  ].join("");
}

/**
 * 单台状态机区块：头部（所属实体 / 状态字段 / 初始状态 / 事件）+ SVG 图形示意 + 转移表。
 * @param {DomainStateMachine} machine
 * @param {number} index 同页第几台（SVG 内 defs id 去重用）
 * @returns {string}
 */
function machineSection(machine, index) {
  const meta = [
    "所属实体：" + esc(machine.ownerEntity ?? "（未声明）"),
    "状态字段：" + esc(machine.stateField ?? "（未声明）"),
    "初始状态：" + esc(machine.initialState),
    "离集：" + esc(machine.exitSet ?? "（未声明）"),
    "事件：" + esc(machine.events.join("、")),
  ].map((line) => '<span class="pill">' + line + "</span>").join(" ");
  const candidate = machine.candidateId === null ? "" : ' <span class="chip">候选 @c:' + esc(machine.candidateId) + "</span>";
  const rows = machine.transitions.map((row) => [
    esc(row.from),
    esc(row.to),
    esc(row.event),
    typeof row.condition === "string" && row.condition.length > 0 ? "<code>" + esc(row.condition) + "</code>" : "—",
  ]);
  return [
    '<div class="machine">',
    "<h4>" + esc(machine.id) + candidate + "</h4>",
    '<p class="pills">' + meta + "</p>",
    machineSvg(machine, index),
    '<p class="meta">图形示意：圆内为状态，虚线外圈 = 初始状态，箭头标事件；布局为等分环形，仅示意不做自动布局。</p>',
    table(["从", "到", "事件", "条件"], rows, "无转移行"),
    "</div>",
  ].join("\n");
}

/**
 * 状态机 SVG 图形示意（确定性：等分环形布点、坐标固定舍入到 0.1；不引外部渲染库）。
 * 端点越界的转移行由门禁 m4 报告，图内跳过该边（不编造坐标）。
 * @param {DomainStateMachine} machine
 * @param {number} index
 * @returns {string}
 */
function machineSvg(machine, index) {
  const width = 640;
  const height = 340;
  const centerX = width / 2;
  const centerY = height / 2;
  const radiusX = 230;
  const radiusY = 110;
  const states = machine.states;
  const positions = states.map((state, position) => {
    if (states.length === 1) return { state, x: centerX, y: centerY };
    const angle = -Math.PI / 2 + (2 * Math.PI * position) / states.length;
    return { state, x: round1(centerX + radiusX * Math.cos(angle)), y: round1(centerY + radiusY * Math.sin(angle)) };
  });
  const byName = new Map(positions.map((position) => [position.state, position]));
  const nodeRadius = 30;
  /** @type {string[]} */
  const shapes = [];
  machine.transitions.forEach((row) => {
    const from = byName.get(row.from);
    const to = byName.get(row.to);
    if (from === undefined || to === undefined) return;
    const label = typeof row.condition === "string" && row.condition.length > 0 ? row.event + " [" + row.condition + "]" : row.event;
    if (from.state === to.state) {
      shapes.push('<path d="M ' + (from.x - 16) + " " + (from.y - nodeRadius + 2) + " Q " + from.x + " " + (from.y - nodeRadius - 44) + " " + (from.x + 16) + " " + (from.y - nodeRadius + 2) + '" fill="none" stroke="#334155" stroke-width="1.5" marker-end="url(#arrow-' + index + ')"/>');
      shapes.push(svgText(from.x, from.y - nodeRadius - 32, label));
      return;
    }
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.sqrt(dx * dx + dy * dy) || 1;
    const ux = dx / length;
    const uy = dy / length;
    const x1 = round1(from.x + ux * nodeRadius);
    const y1 = round1(from.y + uy * nodeRadius);
    const x2 = round1(to.x - ux * (nodeRadius + 8));
    const y2 = round1(to.y - uy * (nodeRadius + 8));
    shapes.push('<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="#334155" stroke-width="1.5" marker-end="url(#arrow-' + index + ')"/>');
    shapes.push(svgText(round1((x1 + x2) / 2), round1((y1 + y2) / 2) - 6, label));
  });
  for (const position of positions) {
    if (position.state === machine.initialState) {
      shapes.push('<circle cx="' + position.x + '" cy="' + position.y + '" r="' + (nodeRadius + 8) + '" fill="none" stroke="#7c2d12" stroke-width="1.5" stroke-dasharray="4 3"/>');
    }
    shapes.push('<circle cx="' + position.x + '" cy="' + position.y + '" r="' + nodeRadius + '" fill="#f8fafc" stroke="' + (position.state === machine.initialState ? "#7c2d12" : "#1e3a8a") + '" stroke-width="1.5"/>');
    shapes.push(svgText(position.x, position.y + 4, position.state, true));
  }
  return [
    '<svg viewBox="0 0 ' + width + " " + height + '" width="' + width + '" height="' + height + '" role="img" aria-label="状态机 ' + esc(machine.id) + ' 示意图">',
    '<defs><marker id="arrow-' + index + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#334155"/></marker></defs>',
    '<rect x="0" y="0" width="' + width + '" height="' + height + '" fill="#ffffff"/>',
    ...shapes,
    "</svg>",
  ].join("");
}

/**
 * SVG 文本（白描边晕圈保证压线可读；bold 用于节点名）。
 * @param {number} x
 * @param {number} y
 * @param {string} text
 * @param {boolean} [bold]
 * @returns {string}
 */
function svgText(x, y, text, bold = false) {
  return '<text x="' + x + '" y="' + y + '" text-anchor="middle" font-size="12" fill="#0f172a" stroke="#ffffff" stroke-width="3" paint-order="stroke"' + (bold ? ' font-weight="bold"' : "") + ">" + esc(text) + "</text>";
}

/**
 * @param {number} value
 * @returns {number}
 */
function round1(value) {
  return Math.round(value * 10) / 10;
}

/**
 * 面板②：模块与职责（目录树 → 文件行 + 导出签名 + 归属节点）。
 * @param {PanelsInput["modules"]} modules
 * @returns {string}
 */
function modulesPanelHtml(modules) {
  if (!Array.isArray(modules)) return emptyPanel("未提供 modules 数据（骨架文件集与节点声明）");
  const sorted = [...modules].sort((first, second) => String(first.path).localeCompare(String(second.path)));
  const rows = sorted.map((entry) => [
    "<code>" + esc(entry.path) + "</code>",
    (entry.exports ?? []).map((name) => "<code>" + esc(name) + "</code>").join("、") || "—",
    (entry.nodes ?? []).map((name) => '<span class="chip">' + esc(name) + "</span>").join(" ") || "—",
  ]);
  return table(["文件（目录树叶子）", "导出签名", "归属节点"], rows, "骨架文件集为空");
}

/**
 * 面板③：骨架统计（文件 / 导出 / 类型 / 枚举 / 表 / schema 数 + 未实现标记按节点分布）。
 * @param {PanelsInput["skeletonStats"]} stats
 * @returns {string}
 */
function skeletonPanelHtml(stats) {
  if (stats === undefined || stats === null || typeof stats !== "object") return emptyPanel("未提供 skeletonStats 数据（扫描结果与语法树）");
  const numbers = [
    ["文件数", stats.files],
    ["导出签名数", stats.exports],
    ["类型数", stats.types],
    ["枚举数", stats.enums],
    ["表数", stats.tables],
    ["schema 数", stats.schemas],
  ];
  const overview = numbers.map((entry) => '<span class="pill">' + esc(entry[0]) + "：" + (typeof entry[1] === "number" ? String(entry[1]) : "—") + "</span>").join(" ");
  const markers = table(
    ["节点 id", "未实现标记数"],
    (stats.markersByNode ?? []).map((entry) => ['<code>' + esc(entry.nodeId) + "</code>", String(entry.count)]),
    "无按节点分布数据（或骨架期尚无未实现标记）",
  );
  return '<p class="pills">' + overview + "</p><h4>未实现标记按节点分布</h4>" + markers;
}

/**
 * 面板④：候选对比（多候选并排卡片、选中候选高亮、不选理由与评分）。
 * @param {PanelsInput["candidates"]} candidates
 * @returns {string}
 */
function candidatesPanelHtml(candidates) {
  if (!Array.isArray(candidates)) return emptyPanel("未提供 candidates 数据（候选簿记）");
  if (candidates.length === 0) return emptyPanel("当前批次无候选登记");
  const cards = [...candidates].map((candidate) => {
    const selected = candidate.selected === true;
    const list = (/** @type {string[] | undefined} */ names) => (names ?? []).map((name) => '<span class="chip">' + esc(name) + "</span>").join(" ") || "—";
    return [
      '<div class="candidate' + (selected ? " selected" : "") + '">',
      "<h4>" + esc(candidate.candidateId) + (selected ? ' <span class="badge">已选中</span>' : "") + "</h4>",
      "<p><b>模型与状态机：</b>" + list(candidate.models) + " / " + list(candidate.stateMachines) + "</p>",
      "<p><b>签名清单：</b>" + list(candidate.signatures) + "</p>",
      "<p><b>评分：</b>" + (candidate.score === undefined || candidate.score === null ? "—" : esc(String(candidate.score))) + "</p>",
      "<p><b>不选理由：</b>" + (candidate.rejectionReason ? esc(candidate.rejectionReason) : (selected ? "—（选中候选无此栏）" : "—（未填写）")) + "</p>",
      "</div>",
    ].join("");
  }).join("\n");
  return '<div class="candidates">' + cards + "</div>";
}

/**
 * 面板⑤：规格测试清单（标题含类别前缀、分类、设计期判定结果）。
 * @param {PanelsInput["specTests"]} specTests
 * @returns {string}
 */
function specTestsPanelHtml(specTests) {
  if (!Array.isArray(specTests)) return emptyPanel("未提供 specTests 数据（测试 AST 与设计期测试执行记录）");
  const rows = [...specTests].map((entry) => [
    esc(entry.title),
    esc(entry.category ?? "—"),
    verdictBadge(entry.verdict),
  ]);
  return table(["测试标题", "分类", "设计期判定"], rows, "规格测试清单为空");
}

/**
 * 判定徽章（绿 / 红 / 未知；值域不设限，原样渲染并配色）。
 * @param {string | undefined} verdict
 * @returns {string}
 */
function verdictBadge(verdict) {
  if (typeof verdict !== "string" || verdict.length === 0) return "—";
  const pass = verdict === "pass" || verdict === "通过" || verdict === "绿";
  return pass ? '<span class="ok">' + esc(verdict) + "</span>" : '<span class="bad">' + esc(verdict) + "</span>";
}

/**
 * 面板⑥：节点 ↔ 符号映射（标记扫描按节点分组 + 非函数骨架贡献）。
 * @param {PanelsInput["symbolMap"]} symbolMap
 * @returns {string}
 */
function symbolMapPanelHtml(symbolMap) {
  if (!Array.isArray(symbolMap)) return emptyPanel("未提供 symbolMap 数据（标记扫描结果）");
  const rows = [...symbolMap].map((entry) => [
    "<code>" + esc(entry.symbol) + "</code>",
    "<code>" + esc(entry.nodeId) + "</code>",
    entry.file === undefined ? "—" : "<code>" + esc(entry.file) + "</code>",
  ]);
  return table(["符号", "节点 id", "所在文件"], rows, "映射清单为空");
}

/**
 * 面板⑦：风险与待裁决（待裁决项、评分理由、收敛计数、未知动态边说明）。
 * @param {PanelsInput["risks"]} risks
 * @returns {string}
 */
function risksPanelHtml(risks) {
  if (!Array.isArray(risks)) return emptyPanel("未提供 risks 数据（执行记录）");
  if (risks.length === 0) return emptyPanel("无风险与待裁决项登记");
  return '<ul>' + [...risks].map((entry) => '<li><span class="chip">' + esc(entry.kind) + "</span> " + esc(entry.text) + "</li>").join("") + "</ul>";
}

/**
 * 面板⑧：证据入口（基线与候选提交、diff 命令、门禁记录 id、ADR 路径）。
 * @param {PanelsInput["evidence"]} evidence
 * @returns {string}
 */
function evidencePanelHtml(evidence) {
  if (evidence === undefined || evidence === null || typeof evidence !== "object") return emptyPanel("未提供 evidence 数据（执行记录）");
  const parts = [];
  const commits = evidence.commits ?? [];
  parts.push(table(
    ["基线 / 候选", "提交号"],
    commits.map((commit) => [esc(commit.label), "<code>" + esc(commit.hash) + "</code>"]),
    "无提交号登记",
  ));
  parts.push("<p><b>diff 命令：</b>" + (evidence.diffCommand ? "<code>" + esc(evidence.diffCommand) + "</code>" : "—") + "</p>");
  parts.push("<p><b>门禁记录 id：</b>" + ((evidence.gateRecordIds ?? []).length > 0 ? (evidence.gateRecordIds ?? []).map((id) => '<span class="chip">' + esc(id) + "</span>").join(" ") : "—") + "</p>");
  parts.push("<p><b>ADR 路径：</b>" + ((evidence.adrPaths ?? []).length > 0 ? (evidence.adrPaths ?? []).map((path) => "<code>" + esc(path) + "</code>").join("、") : "—") + "</p>");
  return parts.join("\n");
}

/**
 * 面板占位（数据未提供时；图内不手写内容，只说明数据入口）。
 * @param {string} text
 * @returns {string}
 */
function emptyPanel(text) {
  return '<p class="empty">' + esc(text) + "</p>";
}

/**
 * 内联 CSS（自包含；系统字体栈，不引外部字体）。
 * @returns {string}
 */
function cssText() {
  return [
    ":root { color-scheme: light; }",
    "body { font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif; margin: 0; background: #f1f5f9; color: #0f172a; }",
    "header { padding: 16px 24px; background: #1e293b; color: #f8fafc; }",
    "header h1 { margin: 0 0 8px; font-size: 22px; }",
    "header .meta { color: #cbd5e1; font-size: 12px; margin: 4px 0; }",
    "header nav a { color: #93c5fd; margin-right: 12px; font-size: 13px; }",
    "main { padding: 16px 24px; max-width: 1200px; margin: 0 auto; }",
    "details.panel { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; margin-bottom: 12px; padding: 8px 16px; }",
    "details.panel summary { cursor: pointer; font-size: 17px; font-weight: 600; padding: 6px 0; }",
    "h3 { border-bottom: 2px solid #e2e8f0; padding-bottom: 4px; margin-top: 20px; }",
    "h4 { margin: 12px 0 4px; }",
    ".context { border: 2px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; margin: 10px 0; }",
    ".context[data-kind='core'] { border-color: #7c2d12; }",
    ".context[data-kind='supporting'] { border-color: #1e3a8a; }",
    ".context[data-kind='generic'] { border-color: #3f3f46; }",
    ".kind { display: inline-block; border-radius: 4px; padding: 1px 8px; color: #ffffff; background: #3f3f46; font-size: 12px; }",
    ".context[data-kind='core'] .kind { background: #7c2d12; }",
    ".context[data-kind='supporting'] .kind { background: #1e3a8a; }",
    ".model, .machine, .candidate { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; margin: 10px 0; background: #f8fafc; }",
    ".candidate.selected { border-color: #15803d; background: #f0fdf4; }",
    ".badge, .chip { display: inline-block; border-radius: 999px; padding: 1px 10px; font-size: 12px; background: #e2e8f0; }",
    ".badge { background: #15803d; color: #ffffff; }",
    ".pill { display: inline-block; border: 1px solid #cbd5e1; border-radius: 4px; padding: 1px 8px; font-size: 12px; margin: 2px; background: #ffffff; }",
    ".pills { line-height: 2; }",
    ".meta { color: #64748b; font-size: 12px; }",
    ".empty { color: #64748b; font-style: italic; }",
    "table { border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 13px; }",
    "th, td { border: 1px solid #cbd5e1; padding: 4px 8px; text-align: left; vertical-align: top; }",
    "th { background: #e2e8f0; }",
    "code { background: #e2e8f0; border-radius: 3px; padding: 0 4px; font-size: 12px; }",
    ".ok { color: #15803d; font-weight: 600; }",
    ".bad { color: #b91c1c; font-weight: 600; }",
    "button { margin: 8px 0; padding: 4px 12px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; cursor: pointer; }",
  ].join(" ");
}
