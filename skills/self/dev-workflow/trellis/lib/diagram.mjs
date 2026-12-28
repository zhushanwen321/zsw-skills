import { join } from "node:path";
import { readRecords } from "./records.mjs";
import { coreFieldFlagsOf, outlineRelationsOf } from "./queries.mjs";
import { writeView } from "./views.mjs";

/** @typedef {import('./types.d.ts').Requirement} Requirement */
/** @typedef {import('./types.d.ts').DetailedDesign} DetailedDesign */
/** @typedef {import('./types.d.ts').Presentation} Presentation */

/** @typedef {{ kind: "outline" | "design"; candidateId: string; contexts: Array<{ name: string; type: string }>; entities: Array<{ name: string; coreFields: string[]; fields: Array<{ name: string; type: string }> }>; stateMachines: Array<{ ownerEntity: string; states: string[]; initialState: string; exitSet?: string; transitions: Array<{ from: string; to: string; event: string }> }>; relations: Array<{ from: string; to: string; relation: string }> }} PanoramaModel */
/** @typedef {{ x: number; y: number; w: number; h: number }} Box */
/** @typedef {{ name: string; type: string; box: Box }} ContextBand */
/** @typedef {{ name: string; box: Box; coreFields: string[]; states: string[]; machineIndex: number }} CardLayout */
/** @typedef {{ from: Box; to: Box; label: string; dashed: boolean; junction: { x: number; y: number } | null }} EdgeLayout */
/** @typedef {{ bands: ContextBand[]; cards: CardLayout[]; edges: EdgeLayout[]; machines: Array<{ ownerEntity: string; states: string[]; initialState: string; transitions: Array<{ from: string; to: string; event: string }> }>; width: number; height: number }} Layout */

/**
 * 由记录构造全景图模型（只读派生，不写记录；docs/3 §3.6）。
 * @param {{ requirement?: Requirement; design?: DetailedDesign }} records
 * @param {"outline" | "design"} kind
 * @returns {Promise<unknown>}
 */
export async function buildPanoramaModel(records, kind) {
  const source = /** @type {{ requirement?: unknown; design?: unknown }} */ (records !== null && typeof records === "object" && !Array.isArray(records) ? records : {});
  if (kind === "outline") return outlineModelOf(objectOf(source.requirement));
  if (kind === "design") return designModelOf(objectOf(source.requirement), objectOf(source.design));
  throw new Error("设施错误（退出码 2）：diagram.buildPanoramaModel 种类须为 outline / design，实际：" + String(kind));
}

/**
 * 模型门禁 I2.16：六项模型一致性 + 图边可追溯。
 * @param {unknown} model buildPanoramaModel 的产物
 * @returns {Promise<{ ok: boolean; problems: string[] }>}
 */
export async function checkModelGate(model) {
  const normalized = normalizeModel(model);
  /** @type {string[]} */
  const problems = [];
  const entityNames = new Set(normalized.entities.map((entity) => entity.name));
  normalized.relations.forEach((relation, index) => {
    if (!entityNames.has(relation.from) || !entityNames.has(relation.to)) {
      problems.push("① 关联端点不在全候选实体[].名称（第 " + String(index + 1) + " 条）：" + relation.from + " → " + relation.to);
    }
  });
  for (const machine of normalized.stateMachines) {
    const owner = normalized.entities.find((entity) => entity.name === machine.ownerEntity);
    if (owner === undefined) {
      problems.push("② 状态机所属实体不在同候选实体[].名称：" + machine.ownerEntity);
      continue;
    }
    const enumValues = enumValuesOf(owner);
    for (const state of machine.states) {
      if (!enumValues.has(state)) {
        problems.push("③ 状态 " + state + " ∉ 所属实体 " + machine.ownerEntity + " 的枚举字段取值（枚举：" + (enumValues.size > 0 ? [...enumValues].join("、") : "无枚举字段，该实体不得挂状态机") + "）");
      }
    }
    if (!machine.states.includes(machine.initialState)) {
      problems.push("④ 初始状态 ∉ 状态[]：" + machine.initialState);
    }
    const exit = typeof machine.exitSet === "string" && machine.exitSet.length > 0 ? machine.exitSet : null;
    for (const transition of machine.transitions) {
      const fromOk = machine.states.includes(transition.from) || (exit !== null && transition.from === exit);
      const toOk = machine.states.includes(transition.to) || (exit !== null && transition.to === exit);
      if (!fromOk || !toOk) {
        problems.push("⑤ 转移端点 ∉ 状态[] ∪ {离集}：" + transition.from + " → " + transition.to + "（事件 " + transition.event + "；" + (exit === null ? "离集未填，到只能是状态" : "离集：" + exit) + "）");
      }
    }
  }
  for (const machine of normalized.stateMachines) {
    for (const state of machine.states) {
      if (state === machine.initialState) continue;
      if (!machine.transitions.some((transition) => transition.to === state)) {
        problems.push("⑥ 非初始状态无入边（不可达状态）：" + machine.ownerEntity + " · " + state);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 渲染单页 HTML（内嵌渲染库与数据，不联网；布局确定性）。
 * @param {unknown} model
 * @returns {Promise<string>}
 */
export async function renderPanoramaHtml(model) {
  const normalized = normalizeModel(model);
  return htmlOf(normalized);
}

/**
 * 生成并写 views/domain-panorama-<id>.html。
 * @param {string} runDir
 * @param {"outline" | "design"} kind
 * @param {string} id
 * @returns {Promise<{ path: string; ok: boolean; problems: string[] }>}
 */
export async function writePanorama(runDir, kind, id) {
  const requirement = await aggregateAt(runDir, "Requirement");
  const design = await aggregateAt(runDir, "DetailedDesign");
  const scoped = scopeToCandidate({ requirement, design }, kind, id);
  const model = await buildPanoramaModel(/** @type {{ requirement?: Requirement; design?: DetailedDesign }} */ (/** @type {unknown} */ (scoped)), kind);
  const gate = await checkModelGate(model);
  if (!gate.ok) return { path: "", ok: false, problems: gate.problems };
  const html = await renderPanoramaHtml(model);
  const dir = join(runDir, "views");
  const name = "domain-panorama-" + id + ".html";
  await writeView(dir, name, html);
  return { path: join(dir, name), ok: true, problems: [] };
}

/**
 * 呈报渲染（模型 / 关联 / 状态机三项同时给全景图路径）。
 * @param {Presentation} presentation
 * @returns {Promise<string>}
 */
export async function renderPresentation(presentation) {
  const record = objectOf(presentation);
  const panoramaPath = arrayOf(record.evidencePaths).map((entry) => stringOf(entry)).find((path) => path.includes("domain-panorama")) ?? "";
  const panoramaNote = panoramaPath === "" ? "" : "（领域全景图：" + panoramaPath + "）";
  const model = objectOf(record.model);
  const lines = [
    "# 呈报",
    "",
    "- 候选或范围摘要：" + stringOf(record.candidateOrScopeSummary),
    "- 评分或验收摘要：" + stringOf(record.scoreOrAcceptanceSummary),
    "- 风险与范围差异：" + stringOf(record.risksAndScopeDiff),
    "",
    "## 模型" + panoramaNote,
    "",
    "- 核心实体：" + String(arrayOf(model.coreEntities).length) + " 项",
    "- 字段：" + String(arrayOf(model.fields).length) + " 项",
    ...arrayOf(model.modelChanges).map((change) => {
      const row = objectOf(change);
      return "- 模型变更：" + stringOf(row.entity) + "：" + stringOf(row.description) + "（理由：" + stringOf(row.reason) + "）";
    }),
    "",
    "## 关联" + panoramaNote,
    "",
    ...arrayOf(record.relations).map((relation) => {
      const row = objectOf(relation);
      return "- " + stringOf(row.from) + " → " + stringOf(row.to) + "（" + stringOf(row.relation) + "）";
    }),
    "",
    "## 状态机" + panoramaNote,
    "",
    ...arrayOf(record.stateMachines).map((machine) => {
      const row = objectOf(machine);
      return "- " + stringOf(row.ownerEntity) + "：初始 " + stringOf(row.initialState) + "，状态 " + arrayOf(row.states).map((state) => stringOf(state)).join("、") + "，转移 " + String(arrayOf(row.transitions).length) + " 条";
    }),
    "",
    "## 待裁决项",
    "",
    ...arrayOf(record.pendingRulings).map((ruling) => "- " + stringOf(objectOf(ruling).rulingId) + "：" + stringOf(objectOf(ruling).question)),
    "",
    "## 推断项",
    "",
    ...arrayOf(record.inferredItems).map((item) => "- " + stringOf(item)),
  ];
  return lines.join("\n");
}

/**
 * @param {{ requirement: Record<string, unknown> | null; design: Record<string, unknown> | null }} aggregates
 * @param {"outline" | "design"} kind
 * @param {string} id
 * @returns {{ requirement?: Record<string, unknown>; design?: Record<string, unknown> }}
 */
function scopeToCandidate(aggregates, kind, id) {
  if (kind === "outline") {
    const requirement = aggregates.requirement;
    if (requirement === null) return {};
    const outlines = arrayOf(requirement.outlines);
    const found = findIdentifiedBy(outlines, "outlineId", id);
    if (found === undefined) return {};
    return { requirement: { ...requirement, outlines: [found] } };
  }
  const design = aggregates.design;
  if (design === null) return {};
  const candidates = arrayOf(design.candidates);
  const found = findIdentifiedBy(candidates, "candidateId", id);
  if (found === undefined) return {};
  return { design: { ...design, candidates: [found] }, requirement: aggregates.requirement === null ? undefined : aggregates.requirement };
}

/**
 * @param {string} runDir
 * @param {import('./types.d.ts').RecordKind} kind
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function aggregateAt(runDir, kind) {
  try {
    const records = await readRecords(runDir, kind);
    const first = records[0];
    return first === undefined ? null : objectOf(first);
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>} requirement
 * @returns {Promise<PanoramaModel>}
 */
async function outlineModelOf(requirement) {
  const outlines = arrayOf(requirement.outlines);
  const selectedId = stringOf(objectOf(requirement.selectedOutline).candidateId);
  const outline = findIdentifiedBy(outlines, "outlineId", selectedId) ?? (outlines.length > 0 ? objectOf(outlines[0]) : null);
  const outlineRecord = outline === null ? {} : outline;
  /** @type {PanoramaModel['entities']} */
  const entities = [];
  /** @type {PanoramaModel['stateMachines']} */
  const stateMachines = [];
  for (const coreModel of arrayOf(outlineRecord.coreModels)) {
    const model = objectOf(coreModel);
    for (const entity of arrayOf(model.entities)) {
      const record = objectOf(entity);
      entities.push({ name: stringOf(record.name), coreFields: arrayOf(record.coreFields).map((field) => stringOf(field)), fields: [] });
    }
    for (const machine of arrayOf(model.stateMachines)) stateMachines.push(normalizeMachine(machine));
  }
  const relations = outlineRelationsOf(/** @type {import('./types.d.ts').OutlineDesign} */ (/** @type {unknown} */ (outlineRecord))).map((relation) => ({
    from: stringOf(objectOf(relation).from),
    to: stringOf(objectOf(relation).to),
    relation: stringOf(objectOf(relation).relation),
  }));
  const contexts = arrayOf(outlineRecord.contexts).map((context) => {
    const record = objectOf(context);
    return { name: stringOf(record.name), type: stringOf(record.type) };
  });
  return {
    kind: "outline",
    candidateId: stringOf(outlineRecord.outlineId),
    contexts,
    entities,
    stateMachines,
    relations,
  };
}

/**
 * @param {Record<string, unknown>} requirement
 * @param {Record<string, unknown>} design
 * @returns {Promise<PanoramaModel>}
 */
async function designModelOf(requirement, design) {
  const candidates = arrayOf(design.candidates);
  const selectedId = stringOf(objectOf(design.selectedVariant).candidateId);
  const candidate = findIdentifiedBy(candidates, "candidateId", selectedId) ?? (candidates.length > 0 ? objectOf(candidates[0]) : null);
  if (candidate === null) {
    return { kind: "design", candidateId: "", contexts: [], entities: [], stateMachines: [], relations: [] };
  }
  const candidateDesign = /** @type {import('./types.d.ts').DetailedDesignCandidate} */ (/** @type {unknown} */ (candidate));
  const outlineRecord = outlineForContextTypes(requirement);
  const outlineForFlags = /** @type {import('./types.d.ts').OutlineDesign} */ (/** @type {unknown} */ (outlineRecord));
  /** @type {PanoramaModel['entities']} */
  const entities = [];
  /** @type {PanoramaModel['stateMachines']} */
  const stateMachines = [];
  for (const entity of arrayOf(objectOf(candidate.modelLayer).entities)) {
    const record = objectOf(entity);
    const name = stringOf(record.name);
    const fields = arrayOf(record.fields).map((field) => {
      const row = objectOf(field);
      return { name: stringOf(row.name), type: stringOf(row.type) };
    });
    const coreFieldNames = new Set(coreFieldFlagsOf(candidateDesign, name, outlineForFlags).filter((flag) => flag.isCore).map((flag) => flag.field));
    entities.push({
      name,
      coreFields: fields.filter((field) => coreFieldNames.has(field.name)).map((field) => field.name),
      fields,
    });
    for (const machine of arrayOf(record.stateMachines)) stateMachines.push(normalizeMachine(machine));
  }
  const relationKeys = new Set();
  /** @type {PanoramaModel['relations']} */
  const relations = [];
  const addRelation = (/** @type {{ from: string; to: string; relation: string }} */ relation) => {
    const key = relation.from + "→" + relation.to + "→" + relation.relation;
    if (relationKeys.has(key) || relation.from.length === 0 || relation.to.length === 0) return;
    relationKeys.add(key);
    relations.push(relation);
  };
  for (const entityRecord of arrayOf(objectOf(candidate.modelLayer).entities)) {
    const record = objectOf(entityRecord);
    for (const association of arrayOf(record.associations)) {
      const row = objectOf(association);
      addRelation({ from: stringOf(row.from), to: stringOf(row.to), relation: stringOf(row.relation) });
    }
  }
  for (const relation of outlineRelationsOf(outlineForFlags)) {
    addRelation({ from: stringOf(objectOf(relation).from), to: stringOf(objectOf(relation).to), relation: stringOf(objectOf(relation).relation) });
  }
  const contexts = arrayOf(objectOf(candidate.contexts)).map((context) => {
    const name = stringOf(objectOf(context).name);
    return { name, type: outlineContextTypeOf(outlineRecord, name) };
  });
  return {
    kind: "design",
    candidateId: stringOf(candidate.candidateId),
    contexts,
    entities,
    stateMachines,
    relations,
  };
}

/**
 * @param {Record<string, unknown>} requirement
 * @returns {Record<string, unknown>}
 */
function outlineForContextTypes(requirement) {
  const outlines = arrayOf(requirement.outlines);
  const selectedId = stringOf(objectOf(requirement.selectedOutline).candidateId);
  return findIdentifiedBy(outlines, "outlineId", selectedId) ?? (outlines.length > 0 ? objectOf(outlines[0]) : {});
}

/**
 * @param {Record<string, unknown>} outline
 * @param {string} name
 * @returns {string}
 */
function outlineContextTypeOf(outline, name) {
  for (const context of arrayOf(outline.contexts)) {
    const record = objectOf(context);
    if (stringOf(record.name) === name) return stringOf(record.type);
  }
  return "";
}

/**
 * @param {unknown} value
 * @returns {PanoramaModel['stateMachines'][number]}
 */
function normalizeMachine(value) {
  const machine = objectOf(value);
  const exitSet = stringOf(machine.exitSet);
  return {
    ownerEntity: stringOf(machine.ownerEntity),
    states: arrayOf(machine.states).map((state) => stringOf(state)),
    initialState: stringOf(machine.initialState),
    exitSet: exitSet.length > 0 ? exitSet : undefined,
    transitions: arrayOf(machine.transitions).map((transition) => {
      const row = objectOf(transition);
      return { from: stringOf(row.from), to: stringOf(row.to), event: stringOf(row.event) };
    }),
  };
}

/**
 * @param {unknown} model
 * @returns {PanoramaModel}
 */
function normalizeModel(model) {
  const source = objectOf(model);
  return {
    kind: source.kind === "design" ? "design" : "outline",
    candidateId: stringOf(source.candidateId),
    contexts: arrayOf(source.contexts).map((context) => {
      const record = objectOf(context);
      return { name: stringOf(record.name), type: stringOf(record.type) };
    }),
    entities: arrayOf(source.entities).map((entity) => {
      const record = objectOf(entity);
      return {
        name: stringOf(record.name),
        coreFields: arrayOf(record.coreFields).map((field) => stringOf(field)),
        fields: arrayOf(record.fields).map((field) => {
          const row = objectOf(field);
          return { name: stringOf(row.name), type: stringOf(row.type) };
        }),
      };
    }),
    stateMachines: arrayOf(source.stateMachines).map((machine) => normalizeMachine(machine)),
    relations: arrayOf(source.relations).map((relation) => {
      const record = objectOf(relation);
      return { from: stringOf(record.from), to: stringOf(record.to), relation: stringOf(record.relation) };
    }),
  };
}

/**
 * @param {{ name: string; coreFields: string[]; fields: Array<{ name: string; type: string }> }} entity
 * @returns {Set<string>}
 */
function enumValuesOf(entity) {
  const values = new Set();
  for (const field of entity.coreFields) {
    const colon = field.indexOf("：");
    const asciiColon = field.indexOf(":");
    const cut = colon >= 0 && (asciiColon < 0 || colon < asciiColon) ? colon : asciiColon;
    if (cut < 0) continue;
    for (const piece of field.slice(cut + 1).split("|")) {
      const value = piece.trim();
      if (value.length > 0) values.add(value);
    }
  }
  for (const field of entity.fields) {
    if (!field.type.includes("|")) continue;
    for (const piece of field.type.split("|")) {
      const value = piece.trim();
      if (value.length > 0) values.add(value);
    }
  }
  return values;
}

/**
 * @param {PanoramaModel} model
 * @returns {Layout}
 */
function layoutOf(model) {
  const MARGIN = 24;
  const BAND_W = 300;
  const BAND_H = 44;
  const BAND_GAP = 16;
  const CARD_W = 260;
  const CARD_H = 96;
  const CARD_GAP_X = 28;
  const CARD_GAP_Y = 36;
  const bands = model.contexts.map((context, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    return { name: context.name, type: context.type, box: { x: MARGIN + column * (BAND_W + BAND_GAP), y: MARGIN + row * (BAND_H + BAND_GAP), w: BAND_W, h: BAND_H } };
  });
  const gridTop = MARGIN + (bands.length > 0 ? Math.ceil(bands.length / 2) * (BAND_H + BAND_GAP) : 0);
  const cards = model.entities.map((entity, index) => {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const machineIndex = model.stateMachines.findIndex((machine) => machine.ownerEntity === entity.name);
    return {
      name: entity.name,
      coreFields: entity.coreFields.slice(0, 3),
      states: model.stateMachines.filter((machine) => machine.ownerEntity === entity.name).flatMap((machine) => machine.states),
      machineIndex,
      box: { x: MARGIN + column * (CARD_W + CARD_GAP_X), y: gridTop + row * (CARD_H + CARD_GAP_Y), w: CARD_W, h: CARD_H },
    };
  });
  const cardByName = new Map(cards.map((card) => [card.name, card]));
  /** @type {Map<string, number>} */
  const incoming = new Map();
  for (const relation of model.relations) {
    const key = relation.to;
    incoming.set(key, (incoming.get(key) ?? 0) + 1);
  }
  const edges = model.relations.flatMap((relation) => {
    const from = cardByName.get(relation.from);
    const to = cardByName.get(relation.to);
    if (from === undefined || to === undefined) return [];
    const count = incoming.get(relation.to) ?? 0;
    return [{
      from: from.box,
      to: to.box,
      label: relation.relation,
      dashed: false,
      junction: count >= 3 ? { x: to.box.x + to.box.w / 2, y: to.box.y - 14 } : null,
    }];
  });
  const machineCards = model.stateMachines
    .map((machine) => cardByName.get(machine.ownerEntity))
    .filter((card) => card !== undefined);
  const cardBottom = cards.reduce((max, card) => Math.max(max, card.box.y + card.box.h), 0);
  const drawerHintH = machineCards.length > 0 ? 80 : 0;
  const width = MARGIN * 2 + Math.max(
    bands.length > 0 ? 2 * BAND_W + BAND_GAP : 0,
    cards.length > 0 ? 3 * CARD_W + 2 * CARD_GAP_X : 0,
  );
  const height = cardBottom + MARGIN + drawerHintH;
  return {
    bands,
    cards,
    edges,
    machines: model.stateMachines.map((machine) => ({ ownerEntity: machine.ownerEntity, states: machine.states, initialState: machine.initialState, transitions: machine.transitions })),
    width,
    height,
  };
}

const TYPE_COLORS = Object.freeze({ "核心域": "#f0c24b", "支撑域": "#8fce8f", "通用域": "#b39ddb" });

/**
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * @param {PanoramaModel} model
 * @returns {string}
 */
function htmlOf(model) {
  const layout = layoutOf(model);
  const bandSvgs = layout.bands.map((band) => {
    const fill = (/** @type {Record<string, string>} */ (/** @type {unknown} */ (TYPE_COLORS)))[band.type] ?? "#cfcfcf";
    return '<g><rect x="' + band.box.x + '" y="' + band.box.y + '" width="' + band.box.w + '" height="' + band.box.h + '" rx="6" fill="' + fill + '" stroke="#666"/><text x="' + (band.box.x + 10) + '" y="' + (band.box.y + 20) + '" font-size="13" font-weight="bold">' + escapeHtml(band.name) + "</text>" + '<text x="' + (band.box.x + 10) + '" y="' + (band.box.y + 36) + '" font-size="11">' + escapeHtml(band.type === "" ? "类型：记录未填" : band.type) + "</text></g>";
  });
  const cardSvgs = layout.cards.map((card) => {
    const fieldLines = card.coreFields.map((field, line) => '<text x="' + (card.box.x + 10) + '" y="' + (card.box.y + 30 + line * 14) + '" font-size="11">' + escapeHtml(field) + "</text>").join("");
    const stateChips = card.states.slice(0, 4).map((state, chip) => {
      const x = card.box.x + 10 + chip * 58;
      const y = card.box.y + card.box.h - 22;
      return '<g><rect x="' + x + '" y="' + y + '" width="54" height="16" rx="8" fill="#eef"/><text x="' + (x + 6) + '" y="' + (y + 12) + '" font-size="10">' + escapeHtml(state) + "</text></g>";
    }).join("");
    const drawerMark = card.machineIndex >= 0 ? '<circle cx="' + (card.box.x + card.box.w - 10) + '" cy="' + (card.box.y + 10) + '" r="4" fill="#c06" data-machine="' + String(card.machineIndex) + '"/>' : "";
    return '<g><rect x="' + card.box.x + '" y="' + card.box.y + '" width="' + card.box.w + '" height="' + card.box.h + '" rx="4" fill="#fff" stroke="#369" stroke-width="1.5"/>' + '<text x="' + (card.box.x + 10) + '" y="' + (card.box.y + 18) + '" font-size="12" font-weight="bold">' + escapeHtml(card.name) + "</text>" + fieldLines + stateChips + drawerMark + "</g>";
  });
  const edgeSvgs = layout.edges.map((edge) => {
    const x1 = edge.from.x + edge.from.w / 2;
    const y1 = edge.from.y + edge.from.h / 2;
    const x2 = edge.to.x + edge.to.w / 2;
    const y2 = edge.to.y + edge.to.h / 2;
    const line = '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="#888" marker-end="url(#arrow)"/>';
    const label = '<text x="' + String((x1 + x2) / 2) + '" y="' + String((y1 + y2) / 2 - 4) + '" font-size="10" fill="#555">' + escapeHtml(edge.label) + "</text>";
    const junction = edge.junction === null ? "" : '<circle cx="' + edge.junction.x + '" cy="' + edge.junction.y + '" r="4" fill="#c06"/>';
    return line + label + junction;
  }).join("");
  // 抽屉展示态数据在 Node 侧逐字段 escapeHtml（INJ-6）：state / event / ownerEntity / 迁移表均来自设计记录，
  // 可能含 <script> 类标记，抽屉脚本把它们拼进 innerHTML——浏览器端拿到的是已转义实体，不再有可执行标记；
  // 内联上下文与 MACHINES 行同款做 < → \u003c 防护（防 </script> 提前封住脚本标签）
  const drawerMachines = layout.machines.map((machine) => ({
    ownerEntity: escapeHtml(String(machine.ownerEntity)),
    initialState: escapeHtml(String(machine.initialState)),
    states: machine.states.map((state) => escapeHtml(String(state))),
    transitions: machine.transitions.map((transition) => ({ from: escapeHtml(String(transition.from)), to: escapeHtml(String(transition.to)), event: escapeHtml(String(transition.event)) })),
  }));
  const machinesData = JSON.stringify(drawerMachines).replaceAll("<", "\\u003c");
  return [
    "<!doctype html>",
    '<html lang="zh">',
    "<head>",
    '<meta charset="utf-8">',
    "<title>领域全景图（" + model.kind + " " + escapeHtml(model.candidateId) + "）</title>",
    "<style>body{font-family:sans-serif;margin:12px;background:#fafafa}h1{font-size:16px}svg{background:#fff;border:1px solid #ddd}#drawer{border:1px solid #ccc;padding:8px;margin-top:8px;min-height:60px;font-size:12px}</style>",
    "</head>",
    "<body>",
    "<h1>领域全景图（" + escapeHtml(model.kind) + " " + escapeHtml(model.candidateId) + "）</h1>",
    '<svg width="' + String(layout.width) + '" height="' + String(layout.height) + '" viewBox="0 0 ' + String(layout.width) + " " + String(layout.height) + '">',
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#888"/></marker></defs>',
    bandSvgs.join(""),
    cardSvgs.join(""),
    edgeSvgs,
    "</svg>",
    '<div id="drawer">点击实体卡片右上的状态机标记，这里画该节点的一台状态机（状态围成一圈，迁移带事件名短标签；迁移表默认折叠）。</div>',
    "<script>",
    "const MACHINES = " + machinesData.replaceAll("<", "\\u003c") + ";",
    "function polar(cx, cy, r, i, n) { const a = Math.PI * 2 * i / n - Math.PI / 2; return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }; }",
    "document.querySelectorAll('[data-machine]').forEach((mark) => { mark.addEventListener('click', () => { const machine = MACHINES[Number(mark.getAttribute('data-machine'))]; if (!machine) return; const n = Math.max(machine.states.length, 1); const cx = 160; const cy = 150; let svg = '<svg width=\"320\" height=\"300\">'; machine.states.forEach((state, i) => { const p = polar(cx, cy, 90, i, n); svg += '<circle cx=\"' + p.x + '\" cy=\"' + p.y + '\" r=\"26\" fill=\"' + (state === machine.initialState ? '#f0c24b' : '#eef') + '\" stroke=\"#369\"/><text x=\"' + (p.x - 20) + '\" y=\"' + (p.y + 4) + '\" font-size=\"11\">' + state + '</text>'; }); machine.transitions.forEach((t) => { const fi = machine.states.indexOf(t.from); const ti = machine.states.indexOf(t.to); if (fi < 0 || ti < 0) return; const p1 = polar(cx, cy, 90, fi, n); const p2 = polar(cx, cy, 90, ti, n); svg += '<line x1=\"' + p1.x + '\" y1=\"' + p1.y + '\" x2=\"' + p2.x + '\" y2=\"' + p2.y + '\" stroke=\"#888\"/><text x=\"' + ((p1.x + p2.x) / 2 - 14) + '\" y=\"' + ((p1.y + p2.y) / 2 - 4) + '\" font-size=\"10\">' + t.event + '</text>'; }); svg += '</svg><details><summary>迁移表</summary><pre>' + JSON.stringify(machine.transitions, null, 1) + '</pre></details>'; document.getElementById('drawer').innerHTML = '<b>' + machine.ownerEntity + '</b>' + svg; }); });",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * @param {unknown[]} entries
 * @param {string} key
 * @param {string} id
 * @returns {Record<string, unknown> | undefined}
 */
function findIdentifiedBy(entries, key, id) {
  if (id.length === 0) return undefined;
  return entries.map((entry) => objectOf(entry)).find((entry) => stringOf(entry[key]) === id);
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function objectOf(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** @param {unknown} value @returns {unknown[]} */
function arrayOf(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {unknown} value @returns {string} */
function stringOf(value) {
  return typeof value === "string" ? value : "";
}

const DIAGRAM_CONTRACT = Object.freeze({ node: "N6", stage: 3, api: ["buildPanoramaModel", "checkModelGate", "renderPanoramaHtml", "writePanorama", "renderPresentation"] });
