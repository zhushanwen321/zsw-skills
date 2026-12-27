// 耗时预估（复用 tree-plant 的静态预排形态，键名按本包）：历史档案匹配优先，无档案按命令形态给保守缺省。

/** @typedef {import('./types.d.ts').TestArchive} TestArchive */
/** @typedef {import('./types.d.ts').NodeDeclaration} NodeDeclaration */

/** 保守缺省（毫秒）：无历史样本时按命令形态取值，宁偏大不偏小（预估只用于硬拦截协商，偏小会误拦） */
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
 * @param {TestArchive | null} archive
 * @param {string} command
 * @returns {Promise<{ estimatedMs: number; source: string }>}
 */
export async function estimateSuite(archive, command) {
  if (archive === null) return defaultEstimateByCommandShape(command);
  const samples = archive.stagedSamples !== undefined && Array.isArray(archive.stagedSamples.samples) ? archive.stagedSamples.samples : [];
  const matched = samples.filter((sample) => sample.command === command && Number.isFinite(sample.cpuMs) && Number.isFinite(sample.wallMs));
  if (matched.length === 0) return defaultEstimateByCommandShape(command);
  const latest = matched[matched.length - 1];
  // 预估取 CPU 与墙钟的较大者：CPU 是判定口径（I8.3），墙钟是实际等待，取大者不低估
  const estimatedMs = Math.max(Math.round(latest.cpuMs), Math.round(latest.wallMs));
  return { estimatedMs, source: "archive:" + latest.sampleId };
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
