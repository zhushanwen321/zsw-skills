/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */

const DEFAULT_WHOLE_SUITE_MS = 5000;
const DEFAULT_SINGLE_FILE_MS = 800;
const DEFAULT_UNKNOWN_COMMAND_MS = 2000;

/** @param {string} command @returns {{ estimatedMs: number; source: string }} */
function defaultEstimateByCommandShape(command) {
  if (/\*/.test(command)) {
    return { estimatedMs: DEFAULT_WHOLE_SUITE_MS, source: "default:whole-suite（命令含通配，无历史样本，保守缺省）" };
  }
  if (/^node\s+--test\s+\S+\.(mjs|ts|js)\s*$/.test(command.trim())) {
    return { estimatedMs: DEFAULT_SINGLE_FILE_MS, source: "default:single-file（单测试文件，无历史样本，保守缺省）" };
  }
  return { estimatedMs: DEFAULT_UNKNOWN_COMMAND_MS, source: "default:unknown-command（未知命令形态，无历史样本，保守缺省）" };
}

/**
 * 用历史档案估算一个 suite 的耗时（复用 tree-plant 的静态预排）。
 * 预估口径 = cpuMs：I8.3（docs/1 §K5）「CPU 时间参与判定、墙钟只记录」——墙钟含调度 / IO 抖动，
 * 混进预估会让 cpuMs ≤ 预估 判定失真（OOB-2 剔除混入）。
 * 预估依据只取成功样本（I8.11：失败结果同样存档但不参与预估）；
 * 「最新」按 measuredAt 最大取（并列取数组靠后者），不按数组物理末位（OOB-2）。
 * @param {TestArchive | null} archive
 * @param {string} command
 * @returns {Promise<{ estimatedMs: number; source: string }>}
 */
export async function estimateSuite(archive, command) {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("参数错误：command 必须为非空字符串（case 执行命令，如 \"node --test test/a.test.mjs\"），收到 " + describeValue(command) + "——空命令会被当未知形态给保守缺省，掩住配置缺口");
  }
  if (archive === null) return defaultEstimateByCommandShape(command);
  const samples = archive.stagedSamples !== undefined && Array.isArray(archive.stagedSamples.samples) ? archive.stagedSamples.samples : [];
  const matched = samples.filter((sample) => sample.command === command
    && sample.result === "通过"
    && Number.isFinite(sample.cpuMs) && sample.cpuMs >= 0
    && Number.isFinite(sample.wallMs) && sample.wallMs >= 0);
  if (matched.length === 0) return defaultEstimateByCommandShape(command);
  let latest = matched[0];
  let latestAt = measuredAtKey(latest);
  for (let index = 1; index < matched.length; index += 1) {
    const at = measuredAtKey(matched[index]);
    if (at >= latestAt) { latest = matched[index]; latestAt = at; } // >= = measuredAt 并列取数组靠后者
  }
  const estimatedMs = Math.round(latest.cpuMs); // cpuMs 已过滤为有限非负，预估不掺墙钟（口径来源见函数头）
  return { estimatedMs, source: "archive:" + latest.sampleId };
}

/**
 * measuredAt 比较键：ISO 字符串解析为毫秒，number 直用；无法解析 = 最旧——不让脏时间戳炸掉预估，
 * 全部无法解析时并列退化回数组靠后者（I8.11 规定 profiles entry 必含 measuredAt，这里是脏数据防御）。
 * @param {{ measuredAt: string }} sample
 * @returns {number}
 */
function measuredAtKey(sample) {
  const raw = /** @type {unknown} */ (sample.measuredAt);
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * 错误消息里的参数值描述。
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/**
 * 解析节点的前置（层序与并发起点的输入）。
 * @param {NodeDeclaration} declaration
 * @returns {string[]}
 */
export function parsePrereqs(declaration) {
  const holder = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (declaration));
  const raw = holder.prereqs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => typeof item === "string");
}

const ESTIMATE_CONTRACT = Object.freeze({ node: "N5", stage: 2, api: ["estimateSuite", "parsePrereqs"] });
