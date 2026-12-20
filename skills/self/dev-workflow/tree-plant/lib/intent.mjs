// 用户意图快照管理（E3/C8）：run/intent.json 的归一化导入、指纹与「重新导出」语义。
// 为什么模块不调外部 CLI：上游（会话读取工具 extract --what user-messages --json）产出 JSON 后由宿主喂给
// 本模块——模块内起进程会把「导出」绑死在特定环境工具上，探针与测试也无法用本地 fixture 驱动。
// 快照形态参照交付配置 session.cmd 产出的结构（{ details: { items: [{ turn, text }] } }）：消息标识
// 由 turn 派生为 intent-<两位序号>（与 templates/skeleton 里 sourceRefs: ["intent-01"] 的引用约定一致），
// 逐字原文在 text，摘要在可选 summary。
// 「重新导出」语义（C8）：快照冻结后手工编辑不是错误通道——重新导入上游 JSON，新快照指纹与现有不同
// → 覆盖写入并把差异（新增/变更消息条目，另含「多余」条目）登记进差异清单返回；同指纹 → 无操作。
// 指纹只认语义字段（version/session.id/messages 的 id,turn,text,summary），手工重排 JSON 键序不改变指纹；
// 条目级多余字段不参与指纹（语义惰性），下次内容不同的导出会整体覆盖清掉。
// 文件读写路径由调用方传入；落盘 JSON 为固定键序的规范形态，重跑导出逐字节一致。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { regularFileCheck } from "./fs-guard.mjs";

export const INTENT_SNAPSHOT_VERSION = 1;

const describe = (v) => {
  if (v === undefined) return "undefined";
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

/** 形态描述（G3-13）：拒绝路径不回吐内容原文（可能含密钥等敏感文本，且会落 problems.json 跨会话留存）——
 *  只报类型与长度，定位足够、内容不泄 */
const describeShape = (v) => {
  if (v === null) return "null";
  if (Array.isArray(v)) return `数组（长度 ${v.length}）`;
  if (typeof v === "string") return `字符串（长度 ${v.length}）`;
  return typeof v;
};

const isInt = (v) => typeof v === "number" && Number.isInteger(v);
const isFilled = (v) => typeof v === "string" && v.trim() !== "";

/** 消息标识：intent-<两位序号>（turn 1 → intent-01）。两位对不上时按实际位数展开，不截断 */
export function intentMessageId(turn) {
  return `intent-${String(turn).padStart(2, "0")}`;
}

// ---------- 归一化 ----------

function canonicalMessage(raw) {
  const out = { id: raw.id, turn: raw.turn, text: raw.text };
  if (raw.summary !== undefined) out.summary = raw.summary;
  return out;
}

/** 快照的规范重建（供指纹与写盘）：固定键序 { version, session: { id }, messages: [...] }，按 turn 升序 */
function canonicalSnapshot(snapshot) {
  return {
    version: snapshot.version,
    session: { id: snapshot.session.id },
    messages: [...snapshot.messages]
      .sort((a, b) => a.turn - b.turn)
      .map(canonicalMessage),
  };
}

function validateMessage(raw, at, problems, notices) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${at} 不是对象：${describeShape(raw)}`);
    return null;
  }
  const extras = Object.keys(raw).filter((k) => !["id", "turn", "text", "summary"].includes(k));
  if (extras.length > 0 && notices) notices.push(`${at} 含非语义字段（${extras.join("、")}）——已忽略，不参与指纹`);
  // 完整性（A17）：显式携带 id 字段但形态非法 = 红指认条目（不静默派生——上游显式给了坏 id 说明导出链路有问题）
  if (raw.id !== undefined && (typeof raw.id !== "string" || !isFilled(raw.id))) {
    problems.push(`${at} 显式携带的 id 须为非空字符串（缺省派生则不带 id 字段），收到 ${describeShape(raw.id)}`);
    return null;
  }
  // 摘要与原文矛盾形态：显式携带 summary 字段但为空白/占位 = 摘要缺失却声明在场，红指认不静默吞
  if (raw.summary !== undefined && typeof raw.summary === "string" && !isFilled(raw.summary)) {
    problems.push(`${at} 显式携带的 summary 为空白——摘要缺失就直接不带 summary 字段，不声明在场`);
    return null;
  }
  if (!isInt(raw.turn) || raw.turn < 1) {
    problems.push(`${at} 的 turn 须为 ≥1 的整数，收到 ${describe(raw.turn)}`);
    return null;
  }
  if (!isFilled(raw.text)) {
    problems.push(`${at} 的 text 须为非空字符串（逐字原文），收到 ${describeShape(raw.text)}`);
    return null;
  }
  if (raw.summary !== undefined && typeof raw.summary !== "string") {
    problems.push(`${at} 的 summary 须为字符串，收到 ${describeShape(raw.summary)}`);
    return null;
  }
  const id = typeof raw.id === "string" && isFilled(raw.id) ? raw.id : intentMessageId(raw.turn);
  return { id, turn: raw.turn, text: raw.text, summary: raw.summary };
}

/** 上游 JSON（session.cmd 产出的解析结果）→ 规范快照。raw 须为 { details: { items: [...] } }，
 *  每条 item：turn（≥1 整数）、text（非空字符串，逐字原文）、summary（可选字符串）。
 *  sessionId 必填（交付配置 session.id）——快照必须绑定会话标识，目标攻击按它回对原话。
 *  返回 { snapshot, problems }：problems 非空 = 上游输入不合格式，调用方红出声、不得落盘。 */
export function importIntentExport(raw, { sessionId } = {}) {
  const problems = [];
  const notices = [];
  if (!isFilled(sessionId)) {
    problems.push('sessionId 缺失——交付配置 session 须登记 {"id":"<会话标识>","cmd":"<含 {id} 占位的读取命令>"}，快照必须绑定会话标识');
    return { snapshot: null, problems };
  }
  const items = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? raw?.details?.items
    : undefined;
  if (!Array.isArray(items)) {
    problems.push(
      `上游输出缺 details.items 数组——session.cmd 须用会话读取工具的 extract --what user-messages --json 形态，收到 ${describeShape(raw?.details?.items ?? raw)}`,
    );
    return { snapshot: null, problems };
  }
  // 读取完整性（A17）：details.count 在场时清单条数必须一致——上游截断（count=17、清单 1 条）这类
  // 残缺输入以「完整快照」名义落盘，后续全部对账都建立在残缺事实上，拒绝落盘（fail-closed）
  const declaredCount = raw?.details?.count;
  if (Number.isFinite(declaredCount) && declaredCount !== items.length) {
    problems.push(
      `上游输出不完整：details.count=${declaredCount} 但 items 仅 ${items.length} 条——读取被截断（fail-closed 拒绝落盘）；分段读取（逐 --turns）补全后再导入，不得拿残缺清单出快照`,
    );
    return { snapshot: null, problems };
  }
  if (items.length === 0) {
    problems.push("上游用户消息清单为空——空快照无法支撑目标攻击回对原话；确认会话标识正确，或走目标攻击降级登记");
    return { snapshot: null, problems };
  }
  const seenTurn = new Map();
  const seenIds = new Map();
  const messages = [];
  for (const [i, item] of items.entries()) {
    const m = validateMessage(item, `items[${i}]`, problems, notices);
    if (m === null) continue;
    if (seenTurn.has(m.turn)) {
      problems.push(`items[${i}] 的 turn 与 items[${seenTurn.get(m.turn)}] 重复（${m.turn}）——消息标识按 turn 派生，重复无法定位`);
      continue;
    }
    if (seenIds.has(m.id)) {
      // 加载侧（loadIntentSnapshot）同款校验（G3-09）：显式携带的重复 id 放行会让 diffIntent 的 byId 静默丢条目
      problems.push(`items[${i}] 的 id 与 items[${seenIds.get(m.id)}] 重复（${m.id}）——消息标识重复无法定位，快照拒绝落盘`);
      continue;
    }
    seenTurn.set(m.turn, i);
    seenIds.set(m.id, i);
    messages.push(m);
  }
  if (problems.length > 0) return { snapshot: null, problems, notices };
  const snapshot = { version: INTENT_SNAPSHOT_VERSION, session: { id: sessionId }, messages };
  return { snapshot: canonicalSnapshot(snapshot), problems, notices };
}

// ---------- 快照文件读取 ----------

/** 读 run/intent.json：返回 { exists, snapshot, problems, notices }。
 *  snapshot 恒为规范形态（键序固定、按 turn 升序）——指纹与比对都基于它，不受手改键序影响。 */
export function loadIntentSnapshot(filePath) {
  let text;
  try {
    const chk = regularFileCheck(filePath);
    if (!chk.ok) {
      if (chk.code === "ENOENT") return { exists: false, snapshot: null, problems: [], notices: [] };
      return { exists: false, snapshot: null, problems: [`意图快照不可读（${filePath}）：${chk.message}`], notices: [] };
    }
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, snapshot: null, problems: [], notices: [] };
    return { exists: false, snapshot: null, problems: [`意图快照不可读（${filePath}）：${err?.message ?? err}`], notices: [] };
  }
  const problems = [];
  const notices = [];
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { exists: true, snapshot: null, problems: [`意图快照不是合法 JSON：${err?.message ?? err}——重新导出覆盖恢复`], notices };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { exists: true, snapshot: null, problems: [`意图快照顶层须是对象，收到 ${describe(data)}`], notices };
  }
  if (data.version !== INTENT_SNAPSHOT_VERSION) {
    problems.push(`意图快照版本不符：version=${describe(data.version ?? null)}，本模块只认 ${INTENT_SNAPSHOT_VERSION}——重新导出覆盖恢复`);
  }
  const sid = data?.session?.id;
  if (!isFilled(sid)) {
    problems.push(`意图快照缺 session.id（会话标识）——收到 ${describe(data?.session ?? null)}`);
  }
  if (!Array.isArray(data.messages)) {
    problems.push(`意图快照缺 messages 数组——收到 ${describeShape(data.messages ?? null)}`);
    return { exists: true, snapshot: null, problems, notices };
  }
  const seenIds = new Map();
  const messages = [];
  for (const [i, raw] of data.messages.entries()) {
    const m = validateMessage(raw, `messages[${i}]`, problems, notices);
    if (m === null) continue;
    if (seenIds.has(m.id)) {
      problems.push(`messages[${i}] 的 id 与 messages[${seenIds.get(m.id)}] 重复（${m.id}）`);
      continue;
    }
    seenIds.set(m.id, i);
    messages.push(m);
  }
  if (messages.length === 0) problems.push("意图快照 messages 为空——空快照无法支撑目标攻击回对原话，重新导出覆盖恢复");
  if (problems.length > 0) return { exists: true, snapshot: null, problems, notices };
  return { exists: true, snapshot: canonicalSnapshot({ version: data.version, session: { id: sid }, messages }), problems, notices };
}

// ---------- 指纹 ----------

/** 快照指纹：sha256(规范形态 JSON)。绑定会话标识与全部消息的 id/turn/text/summary——
 *  手工改动任何一处即指纹变化，重新导出据此走覆盖分支（C8）。 */
export function fingerprintIntent(snapshot) {
  const canonical = snapshot === null || typeof snapshot !== "object"
    ? snapshot
    : canonicalSnapshot(snapshot);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
// ---------- 差异 ----------

/** 差异清单（C8）：incoming（上游规范快照）对照 existing（盘上规范快照），三类条目——
 *  新增 = 上游在场、现有缺失（含被手工删除的条目恢复）；变更 = 双方在场但原文或摘要不一致
 *  （现有快照被改动）；多余 = 现有快照多出上游没有的条目（覆盖后移除）。每类内按 turn 升序。 */
export function diffIntent(existing, incoming) {
  if (existing === null || typeof existing !== "object" || incoming === null || typeof incoming !== "object") {
    return [];
  }
  const byId = (arr) => new Map(arr.map((m) => [m.id, m]));
  const existingById = byId(existing.messages ?? []);
  const incomingById = byId(incoming.messages ?? []);
  const sortAsc = (a, b) => a.turn - b.turn;
  const added = [];
  const changed = [];
  const extra = [];
  for (const m of incoming.messages ?? []) {
    const old = existingById.get(m.id);
    if (!old) {
      added.push({ kind: "新增", id: m.id, turn: m.turn, detail: "上游在场、现有快照缺失（被删除的条目由覆盖恢复）" });
    } else if (old.text !== m.text || old.summary !== m.summary) {
      changed.push({ kind: "变更", id: m.id, turn: m.turn, detail: "消息原文或摘要与上游不一致（现有快照被改动，覆盖恢复为上游原文）" });
    }
  }
  for (const m of existing.messages ?? []) {
    if (!incomingById.has(m.id)) {
      extra.push({ kind: "多余", id: m.id, turn: m.turn, detail: "现有快照多出上游没有的条目（覆盖后移除）" });
    }
  }
  return [...added.sort(sortAsc), ...changed.sort(sortAsc), ...extra.sort(sortAsc)];
}

// ---------- 重新导出 ----------

/** 重新导出（C8 主入口）：incoming = importIntentExport 的规范快照；snapshotPath = run/intent.json。
 *  同指纹 → 无操作（不写盘）；不同或盘上缺失/损坏 → 覆盖写，返回差异清单。
 *  盘上快照不可读或形态不符时逐条差异无从比对：按整体覆盖处理并在 notices 说明，differences 为空。
 *  返回 { action: "noop"|"written", fingerprint, differences, problems, notices }。 */
export function reexportIntentSnapshot({ snapshot, snapshotPath }) {
  const problems = [];
  const notices = [];
  if (snapshot === null || typeof snapshot !== "object" || !isFilled(snapshot?.session?.id) || !Array.isArray(snapshot?.messages)) {
    problems.push("reexportIntentSnapshot 收到非规范快照——传入 importIntentExport 的 snapshot");
    return { action: "rejected", fingerprint: null, differences: [], problems, notices };
  }
  const fingerprint = fingerprintIntent(snapshot);
  const existing = loadIntentSnapshot(snapshotPath);
  if (existing.exists && existing.problems.length === 0 && fingerprintIntent(existing.snapshot) === fingerprint) {
    return { action: "noop", fingerprint, differences: [], problems, notices };
  }
  if (existing.exists && existing.problems.length > 0) {
    notices.push(`现有快照不可读或形态不符（${existing.problems[0]}）——按整体覆盖处理，无逐条差异`);
  } else if (existing.exists) {
    notices.push(...existing.notices);
  }
  const differences = existing.exists && existing.problems.length === 0 ? diffIntent(existing.snapshot, snapshot) : [];
  // 落盘（G3-02/G3-06）：写前判常规文件（FIFO 占位会让 writeFileSync 永久阻塞），写走临时文件 + 改名
  //（中断残留半截 JSON 的读者不可见）；失败不抛栈，带可操作回执返回
  const writeFail = (err) => {
    problems.push(`意图快照写入失败：${snapshotPath}（${err?.message ?? err}）——检查交付目录权限/占用后重新导出`);
    return { action: "failed", fingerprint, differences: [], problems, notices };
  };
  const chk = regularFileCheck(snapshotPath);
  if (!chk.ok && chk.code !== "ENOENT") {
    problems.push(`意图快照落点被非常规文件占用：${snapshotPath}（${chk.message}）——移除占用后重新导出`);
    return { action: "failed", fingerprint, differences: [], problems, notices };
  }
  try {
    mkdirSync(dirname(snapshotPath), { recursive: true });
  } catch (err) {
    return writeFail(err);
  }
  const tmp = `${snapshotPath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(canonicalSnapshot(snapshot), null, 2)}\n`);
    renameSync(tmp, snapshotPath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* tmp 未落盘 */ }
    return writeFail(err);
  }
  return { action: "written", fingerprint, differences, problems, notices };
}

/** 一行汇总（供探针/宿主打印）：动作 + 差异计数 */
export function intentSummaryLine(result) {
  const r = result ?? {};
  const d = Array.isArray(r.differences) ? r.differences : [];
  const by = (kind) => d.filter((x) => x.kind === kind).length;
  if (r.action === "noop") return `重新导出：指纹一致，无操作、无差异`;
  if (r.action === "written") {
    return `重新导出：覆盖写入，差异 ${d.length} 条（新增 ${by("新增")}、变更 ${by("变更")}、多余 ${by("多余")}）`;
  }
  if (r.action === "failed") return `重新导出：落盘失败——${(r.problems ?? [])[0] ?? ""}`;
  return `重新导出：拒绝（输入不合格式）——${(r.problems ?? [])[0] ?? ""}`;
}
