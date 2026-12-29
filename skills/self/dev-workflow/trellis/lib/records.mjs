import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RECORD_SCHEMA_FILES } from "../schema/registry.mjs";
import { assertSafeRefId, atomicWriteJson, hashEnvelope, nextSequence, peekVerifiedBody, readEnvelopeJson, verifyEnvelope } from "./store.mjs";

/** @typedef {import('./types.d.ts').Ident} Ident */
/** @typedef {import('./types.d.ts').RecordKind} RecordKind */
/** @typedef {import('./types.d.ts').GateRecord} GateRecord */

const SKILL_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** @type {Map<string, unknown>} */
const schemaCache = new Map();

/** @param {RecordKind} kind @returns {Record<string, unknown>} */
function schemaOf(kind) {
  const cached = schemaCache.get(kind);
  if (cached) return /** @type {Record<string, unknown>} */ (cached);
  const relPath = RECORD_SCHEMA_FILES[kind];
  if (!relPath) throw new Error("未知记录类型（设施错误）：" + String(kind));
  const schema = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, relPath), "utf8"));
  schemaCache.set(kind, schema);
  return /** @type {Record<string, unknown>} */ (schema);
}

/** @param {string} t @param {unknown} v @returns {boolean} */
function typeMatches(t, v) {
  if (t === "object") return v !== null && typeof v === "object" && !Array.isArray(v);
  if (t === "array") return Array.isArray(v);
  if (t === "string") return typeof v === "string";
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  if (t === "integer") return typeof v === "number" && Number.isInteger(v);
  if (t === "boolean") return typeof v === "boolean";
  if (t === "null") return v === null;
  return true;
}

/** @param {unknown} a @param {unknown} b @returns {boolean} */
function jsonEquals(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** @param {unknown} schema @param {unknown} value @param {string} at @param {string[]} problems @returns {void} */
function validateValue(schema, value, at, problems) {
  if (schema === true || schema === undefined || schema === null) return;
  if (schema === false) {
    problems.push(at + ": 不允许出现");
    return;
  }
  if (typeof schema !== "object" || Array.isArray(schema)) return;
  const node = /** @type {Record<string, unknown>} */ (schema);
  if (Array.isArray(node.type)) {
    if (!node.type.some((t) => typeMatches(String(t), value))) problems.push(at + " 应为 " + node.type.join(" | ") + "，实际 " + typeof value);
  } else if (typeof node.type === "string" && !typeMatches(node.type, value)) {
    problems.push(at + " 应为 " + node.type + "，实际 " + (value === null ? "null" : typeof value));
    return;
  }
  if (Array.isArray(node.enum) && !node.enum.some((allowed) => jsonEquals(allowed, value))) {
    problems.push(at + " 应为枚举值之一（" + node.enum.map((e) => JSON.stringify(e)).join(" / ") + "），实际 " + JSON.stringify(value));
  }
  if ("const" in node && !jsonEquals(node.const, value)) {
    problems.push(at + " 应为 " + JSON.stringify(node.const) + "，实际 " + JSON.stringify(value));
  }
  if (typeof value === "string") {
    if (typeof node.minLength === "number" && value.length < /** @type {number} */ (node.minLength)) problems.push(at + " 长度应 ≥ " + String(node.minLength));
    if (typeof node.maxLength === "number" && value.length > /** @type {number} */ (node.maxLength)) problems.push(at + " 长度应 ≤ " + String(node.maxLength));
    if (typeof node.pattern === "string" && !(new RegExp(node.pattern, "u")).test(value)) problems.push(at + " 应匹配 " + node.pattern);
  }
  if (typeof value === "number") {
    if (typeof node.minimum === "number" && value < node.minimum) problems.push(at + " 应 ≥ " + String(node.minimum));
    if (typeof node.maximum === "number" && value > node.maximum) problems.push(at + " 应 ≤ " + String(node.maximum));
    if (typeof node.exclusiveMinimum === "number" && value <= node.exclusiveMinimum) problems.push(at + " 应 > " + String(node.exclusiveMinimum));
    if (typeof node.exclusiveMaximum === "number" && value >= node.exclusiveMaximum) problems.push(at + " 应 < " + String(node.exclusiveMaximum));
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) problems.push(at + " 条目数应 ≥ " + String(node.minItems));
    if (typeof node.maxItems === "number" && value.length > node.maxItems) problems.push(at + " 条目数应 ≤ " + String(node.maxItems));
    if (node.items && typeof node.items === "object") {
      value.forEach((item, i) => validateValue(node.items, item, at + "[" + i + "]", problems));
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const objectValue = /** @type {Record<string, unknown>} */ (value);
    const properties = (node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)) ? /** @type {Record<string, unknown>} */ (node.properties) : {};
    for (const key of /** @type {string[]} */ (Array.isArray(node.required) ? node.required : [])) {
      if (!(key in objectValue)) problems.push((at ? at + "." : "") + key + " 缺必填字段");
    }
    for (const key of Object.keys(properties)) {
      if (key in objectValue) validateValue(properties[key], objectValue[key], (at ? at + "." : "") + key, problems);
    }
    if (node.additionalProperties === false) {
      for (const key of Object.keys(objectValue)) {
        if (!(key in properties)) problems.push((at ? at + "." : "") + key + " 是 schema 未声明的字段");
      }
    }
  }
  if (Array.isArray(node.allOf)) {
    for (const sub of node.allOf) validateValue(sub, value, at, problems);
  }
  if (Array.isArray(node.anyOf)) {
    const satisfied = node.anyOf.some((sub) => {
      /** @type {string[]} */
      const branchProblems = [];
      validateValue(sub, value, at, branchProblems);
      return branchProblems.length === 0;
    });
    if (!satisfied) problems.push(at + " 应满足 anyOf 之一");
  }
  if (Array.isArray(node.oneOf)) {
    const satisfiedCount = node.oneOf.filter((sub) => {
      /** @type {string[]} */
      const branchProblems = [];
      validateValue(sub, value, at, branchProblems);
      return branchProblems.length === 0;
    }).length;
    if (satisfiedCount !== 1) problems.push(at + " 应恰好满足 oneOf 之一（实际 " + String(satisfiedCount) + "）");
  }
  if (node.not && typeof node.not === "object" && !Array.isArray(node.not)) {
    /** @type {string[]} */
    const notProblems = [];
    validateValue(node.not, value, at, notProblems);
    if (notProblems.length === 0) problems.push(at + " 应不满足 not 条件");
  }
  if (node.if && typeof node.if === "object" && !Array.isArray(node.if)) {
    /** @type {string[]} */
    const ifProblems = [];
    validateValue(node.if, value, at, ifProblems);
    if (ifProblems.length === 0) {
      if (node.then && typeof node.then === "object") validateValue(node.then, value, at, problems);
    } else if (node.else && typeof node.else === "object") {
      validateValue(node.else, value, at, problems);
    }
  }
}

// why(ADR-017): 0.16 改名写入桥：只补缺失，不改调用方签名，不留旧名回退
/** @type {Record<string, { at: "root" | "rounds[]", from: string, to: string }>} */
const FIELD_ALIASES = Object.freeze({
  CheckRound: { at: "root", from: "designFingerprint", to: "skeletonTreeHash" },
  Requirement: { at: "rounds[]", from: "designFingerprint", to: "skeletonTreeHash" },
  DetailedDesign: { at: "rounds[]", from: "designFingerprint", to: "skeletonTreeHash" },
  Development: { at: "rounds[]", from: "designFingerprint", to: "skeletonTreeHash" },
  ExecutionPlan: { at: "rounds[]", from: "designFingerprint", to: "skeletonTreeHash" },
});

/**
 * @param {RecordKind} kind
 * @param {unknown} record
 * @returns {unknown}
 */
function materializeFieldAliases(kind, record) {
  const rule = FIELD_ALIASES[kind];
  if (!rule || record === null || typeof record !== "object" || Array.isArray(record)) return record;
  const source = /** @type {Record<string, unknown>} */ (record);
  if (rule.at === "root") {
    if (rule.to in source || !(rule.from in source)) return record;
    return { ...source, [rule.to]: source[rule.from] };
  }
  const rounds = source.rounds;
  if (!Array.isArray(rounds)) return record;
  /** @type {unknown[] | null} */
  let patched = null;
  const next = rounds.map((round, i) => {
    if (round === null || typeof round !== "object" || Array.isArray(round)) return round;
    const item = /** @type {Record<string, unknown>} */ (round);
    if (rule.to in item || !(rule.from in item)) return round;
    if (patched === null) patched = [...rounds];
    patched[i] = { ...item, [rule.to]: item[rule.from] };
    return patched[i];
  });
  return patched === null ? record : { ...source, rounds: next };
}

/**
 * @param {RecordKind} kind
 * @param {unknown} record
 * @returns {Promise<{ ok: boolean; problems: string[] }>}
 */
export async function validateRecord(kind, record) {
  const schema = schemaOf(kind);
  /** @type {string[]} */
  const problems = [];
  validateValue(schema, materializeFieldAliases(kind, record), "", problems);
  return { ok: problems.length === 0, problems };
}

/** @param {RecordKind} kind @returns {string} */
function identityKeyOf(kind) {
  switch (kind) {
    case "Delivery": return "deliveryId";
    case "ExecutionPlan": return "planId";
    case "Case": return "caseId";
    case "CaseAttempt": return "attemptId";
    default: return "";
  }
}

const REQUIREMENT_ROUND_KINDS = new Set(["需求梳理检查", "概要设计检查"]);
const DESIGN_ROUND_KINDS = new Set(["模型层检查", "三层检查", "详细设计检查", "重检"]);

/**
 * @param {{ checkKind?: unknown; planId?: unknown }} round
 * @returns {{ file: string; kind: RecordKind }}
 */
function checkRoundTarget(round) {
  const checkKind = String(round.checkKind ?? "");
  if (REQUIREMENT_ROUND_KINDS.has(checkKind)) return { file: "records/requirement.json", kind: "Requirement" };
  if (DESIGN_ROUND_KINDS.has(checkKind)) return { file: "records/design.json", kind: "DetailedDesign" };
  if (checkKind === "执行计划检查") {
    const planId = String(round.planId ?? "");
    if (!planId) throw new Error("执行计划检查轮次缺 planId（设施错误，I6.6）");
    return { file: "records/plans/" + planId + ".json", kind: "ExecutionPlan" };
  }
  if (checkKind === "实现检查") return { file: "records/development.json", kind: "Development" };
  throw new Error("未知检查种类（设施错误）：" + checkKind);
}

// why(ADR-017): 追加式白名单：磁盘既有成员必须原样保留在新数组前缀
/** @type {Record<string, string[]>} */
const APPEND_ONLY_FIELDS = Object.freeze({
  Delivery: ["tierChanges", "delegationTransitions", "designRevisions", "plans", "confirmations", "vetoes", "gateRecords", "handlings", "delegatedHandlings", "commits"],
  Requirement: ["statedGoals", "useCases", "pendingRulings", "currentModels", "outlines", "rounds"],
  DetailedDesign: ["candidates", "rounds"],
  ExecutionPlan: ["rounds"],
  Development: ["records", "rounds", "integrations"],
  CaseBook: ["cases"],
  Case: ["attempts"],
  Acceptance: ["runs", "designConformance", "changes", "checks", "attackRecords"],
});

// why(ADR-017): 前缀保留核：清空 / 换序 / 改写即拒写
/**
 * @param {string} file
 * @param {string} kind
 * @param {Record<string, unknown>} body
 * @returns {Promise<void>}
 */
async function enforceAppendOnlyFields(file, kind, body) {
  const fields = APPEND_ONLY_FIELDS[kind];
  if (!fields) return;
  // why(ADR-017): 已验证体缓存只作只读前缀比对；未命中回退真读真验
  const current = (await peekVerifiedBody(file)) ?? (await readEnvelopeJson(file));
  if (current === null || typeof current !== "object" || Array.isArray(current)) return;
  const currentRecord = /** @type {Record<string, unknown>} */ (current);
  for (const field of fields) {
    const oldArray = currentRecord[field];
    if (!Array.isArray(oldArray) || oldArray.length === 0) continue;
    const newArray = body[field];
    if (!Array.isArray(newArray)) {
      throw new Error("追加式记录只追加，拒写（设施错误，CD-5）：" + kind + "." + field + " 磁盘已有 " + oldArray.length + " 条，新记录缺该字段（等效清空）；恢复动作 = 在既有数组前缀原样保留的基础上只追加新成员");
    }
    const firstBroken = newArray.length < oldArray.length ? newArray.length : -1;
    let brokenIndex = firstBroken;
    if (brokenIndex < 0) {
      for (let i = 0; i < oldArray.length; i += 1) {
        if (!jsonEquals(oldArray[i], newArray[i])) {
          brokenIndex = i;
          break;
        }
      }
    }
    if (brokenIndex >= 0) {
      throw new Error("追加式记录只追加，拒写（设施错误，CD-5）：" + kind + "." + field + " 磁盘既有 " + oldArray.length + " 条被清空 / 换序 / 改写，首个被破坏的成员序号 = " + brokenIndex + "；恢复动作 = 在既有数组前缀原样保留的基础上只追加新成员");
    }
  }
}

// why(ADR-017): open 'wx' 独占成锁，锁覆盖读视图 → 日志追加 → 视图写回全程
const TRANSITION_LOCK_STALE_MS = 10_000;
const TRANSITION_LOCK_MAX_WAIT_MS = 5_000;
const TRANSITION_LOCK_POLL_MS = 20;

/** @param {number} ms @returns {Promise<void>} */
function sleepFor(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @template T
 * @param {string} runDir
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransitionLock(runDir, fn) {
  const lockFile = path.join(runDir, "log", "transitions.jsonl.lock");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + TRANSITION_LOCK_MAX_WAIT_MS;
  const marker = JSON.stringify({ holder: "tlock-" + Math.random().toString(16).slice(2), heldAt: new Date().toISOString() });
  /** @type {number} */
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockFile, "wx");
      break;
    } catch (cause) {
      if (!(cause instanceof Error) || /** @type {{code?: string}} */ (cause).code !== "EEXIST") {
        throw new Error("设施错误（退出码 2）：转移写锁创建失败：" + lockFile + "：" + (cause instanceof Error ? cause.message : String(cause)));
      }
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockFile).mtimeMs > TRANSITION_LOCK_STALE_MS;
      } catch {
        continue; 
      }
      if (stale) {
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error("设施错误（退出码 2）：转移写锁被其它进程持有（等待 " + String(TRANSITION_LOCK_MAX_WAIT_MS) + "ms 超时）：lock=" + lockFile + "；恢复动作 = 稍后重发同一转移；持续失败时确认无并发转移进程后删除残留锁文件重试");
      }
      await sleepFor(TRANSITION_LOCK_POLL_MS);
    }
  }
  try {
    fs.writeFileSync(fd, marker, "utf8");
    // why(ADR-017): 进临界区前读回路径核标记，防误删刚重建的新锁
    let owned = false;
    try {
      owned = fs.readFileSync(lockFile, "utf8") === marker;
    } catch {
      owned = false;
    }
    if (!owned) {
      throw new Error("设施错误（退出码 2）：转移写锁被并发接管（持有令牌不符）：lock=" + lockFile + "；恢复动作 = 稍后重发同一转移");
    }
    return await fn();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lockFile, { force: true });
  }
}

// why(ADR-017): 写前预演：不写盘先判会不会被拒，避免留下已推进的日志
/**
 * @param {string} runDir
 * @param {RecordKind} kind
 * @param {unknown} record
 * @returns {Promise<void>}
 */
export async function prevalidateRecord(runDir, kind, record) {
  const verdict = await validateRecord(kind, record);
  if (!verdict.ok) {
    throw new Error("记录未通过 schema 校验，拒写（写前预演）：" + String(kind) + "；" + verdict.problems.join("；"));
  }
  if (!(kind in APPEND_ONLY_FIELDS)) return;
  const targetFile = await targetFileOf(kind, /** @type {Record<string, unknown>} */ (record));
  await enforceAppendOnlyFields(path.join(runDir, targetFile), kind, /** @type {Record<string, unknown>} */ (record));
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} body
 * @returns {Promise<string>}
 */
export async function appendTransitionLogLineLocked(runDir, body) {
  const logFile = path.join(runDir, "log", "transitions.jsonl");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const seq = lastTransitionSeq(logFile) + 1;
  fs.appendFileSync(logFile, JSON.stringify(hashEnvelope({ ...body, seq })) + "\n", "utf8");
  return String(seq);
}

/** @param {string} file @returns {number} */
function lastTransitionSeq(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      const seq = parsed !== null && typeof parsed === "object" && typeof /** @type {{seq?: unknown}} */ (parsed).seq === "number" ? /** @type {{seq: number}} */ (parsed).seq : 0;
      if (seq > 0) return seq;
    } catch {
      continue;
    }
  }
  return 0;
}

/** @param {RecordKind} kind @param {Record<string, unknown>} record @returns {Promise<string>} */
async function targetFileOf(kind, record) {
  switch (kind) {
    case "Delivery": return "records/delivery.json";
    case "Requirement": return "records/requirement.json";
    case "DetailedDesign": return "records/design.json";
    case "ExecutionPlan": return "records/plans/" + String(record.planId) + ".json";
    case "Development": return "records/development.json";
    case "CaseBook": return "records/casebook.json";
    case "Case": return "records/cases/" + String(record.caseId) + ".json";
    case "Acceptance": return "records/acceptance.json";
    default: throw new Error("非整文件记录类型（设施错误）：" + String(kind));
  }
}

/**
 * @param {string} runDir
 * @param {RecordKind} kind
 * @param {unknown} record
 * @returns {Promise<Ident>}
 */
export async function appendRecord(runDir, kind, record) {
  /** @type {Record<string, unknown>} */
  let body = /** @type {Record<string, unknown>} */ (record);
  if (kind === "GateRecord" && !(typeof body.gateId === "string" && body.gateId.length > 0)) {
    // why(ADR-017): gateId 缺省由记录层铸号，文件名与 gateId 用同一个值
    const seq = await nextSequence(path.join(runDir, "run", "gates"), "g-");
    body = { ...body, gateId: "g-" + seq + "-" + String(body.stage ?? "gate").replace(/[^\p{L}\p{N}]+/gu, "-") };
  }
  const verdict = await validateRecord(kind, body);
  if (!verdict.ok) {
    throw new Error("记录未通过 schema 校验，拒写：" + String(kind) + "；" + verdict.problems.join("；"));
  }
  if (kind === "TransitionLogEntry") {
    return withTransitionLock(runDir, () => appendTransitionLogLineLocked(runDir, body));
  }
  if (kind === "GateRecord") {
    const id = String(body.gateId);
    await atomicWriteJson(path.join(runDir, "run", "gates", id + ".json"), hashEnvelope(body));
    return id;
  }
  if (kind === "CaseAttempt") {
    const caseId = String(body.caseId ?? "unknown");
    const attemptId = typeof body.attemptId === "string" && body.attemptId.length > 0 ? body.attemptId : "attempt-" + String(Date.now()) + "-" + Math.random().toString(16).slice(2);
    fs.mkdirSync(path.join(runDir, "run", "attempts"), { recursive: true });
    const line = JSON.stringify(hashEnvelope({ ...body, attemptId })) + "\n";
    fs.appendFileSync(path.join(runDir, "run", "attempts", caseId + ".jsonl"), line, "utf8");
    return attemptId;
  }
  if (kind === "CheckRound") {
    const target = checkRoundTarget(body);
    const aggregate = await readEnvelopeJson(path.join(runDir, target.file));
    if (aggregate === null || typeof aggregate !== "object" || Array.isArray(aggregate)) {
      throw new Error("悬空引用（设施错误）：检查轮次的归属聚合不存在：" + target.file);
    }
    const host = /** @type {Record<string, unknown>} */ (aggregate);
    const rounds = Array.isArray(host.rounds) ? /** @type {unknown[]} */ (host.rounds) : [];
    rounds.push(body);
    host.rounds = rounds;
    const hostVerdict = await validateRecord(target.kind, host);
    if (!hostVerdict.ok) {
      throw new Error("检查轮次写入后宿主聚合未通过 schema 校验，拒写（设施错误，CD-8）：" + target.file + "；" + hostVerdict.problems.join("；"));
    }
    await atomicWriteJson(path.join(runDir, target.file), hashEnvelope(host));
    const roundNo = typeof body.roundNo === "number" ? body.roundNo : "?";
    const suffix = typeof body.candidateId === "string" ? "-" + body.candidateId : "";
    return String(body.checkKind ?? "round") + "-" + String(roundNo) + suffix;
  }
  const identityKey = identityKeyOf(kind);
  const id = identityKey && typeof body[identityKey] === "string" ? String(body[identityKey]) : String(kind);
  const targetFile = await targetFileOf(kind, body);
  await enforceAppendOnlyFields(path.join(runDir, targetFile), kind, body);
  await atomicWriteJson(path.join(runDir, targetFile), hashEnvelope(body));
  return id;
}

/** @param {string} runDir @param {string} relPath @returns {Promise<unknown[]>} */
async function readAggregateRounds(runDir, relPath) {
  const aggregate = await readEnvelopeJson(path.join(runDir, relPath));
  if (aggregate === null || typeof aggregate !== "object" || Array.isArray(aggregate)) return [];
  const rounds = /** @type {Record<string, unknown>} */ (aggregate).rounds;
  return Array.isArray(rounds) ? rounds : [];
}

/**
 * @param {string} runDir
 * @param {RecordKind} kind
 * @returns {Promise<unknown[]>}
 */
export async function readRecords(runDir, kind) {
  if (kind === "TransitionLogEntry") {
    let raw;
    try {
      raw = fs.readFileSync(path.join(runDir, "log", "transitions.jsonl"), "utf8");
    } catch {
      return [];
    }
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    if (lines.length === 0) return [];
    let trailingParsed = null;
    try {
      trailingParsed = JSON.parse(lines[lines.length - 1]);
    } catch {
      trailingParsed = null;
    }
    const completeLines = trailingParsed === null ? lines.slice(0, -1) : lines;
    const records = [];
    for (const line of completeLines) {
      const parsed = JSON.parse(line);
      const envelopeVerdict = verifyEnvelope(parsed);
      if (!envelopeVerdict.ok) {
        throw new Error("哈希信封不符（手改记录，拒读）：log/transitions.jsonl；" + envelopeVerdict.problems.join("；"));
      }
      records.push(parsed);
    }
    return records;
  }
  if (kind === "GateRecord") {
    const gatesDir = path.join(runDir, "run", "gates");
    let names = [];
    try {
      names = fs.readdirSync(gatesDir);
    } catch {
      return [];
    }
    // why(ADR-017): 追加序按 mtime，同 mtime 按文件名字典序
    const entries = names
      .filter((n) => n.endsWith(".json"))
      .map((n) => {
        let mtime = 0;
        try {
          mtime = fs.statSync(path.join(gatesDir, n)).mtimeMs;
        } catch {
          mtime = 0;
        }
        return { n, mtime };
      })
      .sort((a, b) => (a.mtime !== b.mtime ? a.mtime - b.mtime : a.n < b.n ? -1 : 1));
    const records = [];
    for (const { n } of entries) {
      const value = await readEnvelopeJson(path.join(gatesDir, n));
      if (value !== null) records.push(value);
    }
    return records;
  }
  if (kind === "CaseAttempt") {
    const attemptsDir = path.join(runDir, "run", "attempts");
    let names = [];
    try {
      names = fs.readdirSync(attemptsDir);
    } catch {
      return [];
    }
    const records = [];
    for (const name of names.filter((n) => n.endsWith(".jsonl")).sort()) {
      const raw = fs.readFileSync(path.join(attemptsDir, name), "utf8");
      for (const line of raw.split("\n")) {
        if (line.trim().length === 0) continue;
        const parsed = JSON.parse(line);
        const envelopeVerdict = verifyEnvelope(parsed);
        if (!envelopeVerdict.ok) {
          throw new Error("哈希信封不符（手改记录，拒读）：run/attempts/" + name + "；" + envelopeVerdict.problems.join("；"));
        }
        records.push(parsed);
      }
    }
    return records;
  }
  if (kind === "CheckRound") {
    const records = [];
    for (const relPath of ["records/requirement.json", "records/design.json", "records/development.json"]) {
      records.push(...await readAggregateRounds(runDir, relPath));
    }
    let planFiles = /** @type {string[]} */ ([]);
    try {
      planFiles = fs.readdirSync(path.join(runDir, "records", "plans")).filter((n) => n.endsWith(".json")).sort();
    } catch {
      planFiles = [];
    }
    for (const name of planFiles) records.push(...await readAggregateRounds(runDir, "records/plans/" + name));
    return records;
  }
  if (kind === "ExecutionPlan" || kind === "Case") {
    const subdir = kind === "ExecutionPlan" ? "records/plans" : "records/cases";
    let names = [];
    try {
      names = fs.readdirSync(path.join(runDir, subdir)).filter((n) => n.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const records = [];
    for (const name of names) {
      const value = await readEnvelopeJson(path.join(runDir, subdir, name));
      if (value !== null) records.push(value);
    }
    return records;
  }
  const file = path.join(runDir, await targetFileOf(kind, {}));
  const value = await readEnvelopeJson(file);
  return value === null ? [] : [value];
}

/** @param {Record<string, unknown>} element @param {string} selector @returns {boolean} */
function elementMatchesSelector(element, selector) {
  for (const [key, value] of Object.entries(element)) {
    if ((key === "id" || key.endsWith("Id")) && value === selector) return true;
  }
  for (const value of Object.values(element)) {
    if (typeof value === "string" && value === selector) return true;
  }
  return false;
}

/** @param {unknown} current @param {string} key @param {string} selector @param {string} ref @returns {unknown} */
function navigateArraySelector(current, key, selector, ref) {
  if (current === null || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("悬空引用（设施错误）：字段路径不可解析：" + ref);
  }
  const array = /** @type {Record<string, unknown>} */ (current)[key];
  if (!Array.isArray(array)) throw new Error("悬空引用（设施错误）：字段不是数组：" + ref);
  const index = /^\d+$/.test(selector) ? Number(selector) : -1;
  if (index >= 0) {
    if (index >= array.length) throw new Error("悬空引用（设施错误）：数组下标越界：" + ref);
    return array[index];
  }
  const found = array.findIndex((element) => element !== null && typeof element === "object" && !Array.isArray(element) && elementMatchesSelector(/** @type {Record<string, unknown>} */ (element), selector));
  if (found < 0) throw new Error("悬空引用（设施错误）：数组内找不到标识 " + selector + "：" + ref);
  return array[found];
}

/**
 * @param {string} runDir
 * @param {Ident} ref
 * @returns {Promise<unknown>}
 */
export async function resolveRef(runDir, ref) {
  const text = String(ref);
  const hashIndex = text.indexOf("#");
  const relPath = hashIndex >= 0 ? text.slice(0, hashIndex) : text;
  const fieldPath = hashIndex >= 0 ? text.slice(hashIndex + 1) : "";
  if (relPath.length > 0) {
    // why(ADR-017): 记录标识拼路径前逐段校验，禁上级段 / 绝对形态 / 反斜杠
    for (const segment of relPath.split("/")) {
      assertSafeRefId("resolveRef.relPath 段", segment);
    }
    const value = await readEnvelopeJson(path.join(runDir, relPath));
    if (value !== null) {
      let current = /** @type {unknown} */ (value);
      if (fieldPath.length > 0) {
        for (const segment of fieldPath.split(".")) {
          const bracket = segment.match(/^([^\[\]]+)\[(.+)\]$/);
          const key = bracket ? bracket[1] : segment;
          if (bracket) {
            current = navigateArraySelector(current, key, bracket[2], text);
          } else {
            const holder = (current !== null && typeof current === "object" && !Array.isArray(current)) ? /** @type {Record<string, unknown>} */ (current) : null;
            if (!holder || !(key in holder)) {
              throw new Error("悬空引用（设施错误）：字段路径不可解析：" + text);
            }
            current = holder[key];
          }
        }
      }
      return current;
    }
  }
  if (hashIndex >= 0) {
    throw new Error("悬空引用（设施错误）：引用文件不存在：" + text);
  }
  for (const candidate of ["run/gates/" + text + ".json", "records/cases/" + text + ".json", "records/plans/" + text + ".json"]) {
    const value = await readEnvelopeJson(path.join(runDir, candidate));
    if (value !== null) return value;
  }
  throw new Error("悬空引用（设施错误）：无法解析引用：" + text);
}

const RECORDS_CONTRACT = Object.freeze({ node: "N2", stage: 1, api: ["appendRecord", "readRecords", "validateRecord", "resolveRef"] });
