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

// why(ADR-013): 判定口径用 cpuMs，墙钟只记录不参与判罚
/**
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
    if (at >= latestAt) { latest = matched[index]; latestAt = at; } 
  }
  const estimatedMs = Math.round(latest.cpuMs); 
  return { estimatedMs, source: "archive:" + latest.sampleId };
}

/**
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
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/**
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
