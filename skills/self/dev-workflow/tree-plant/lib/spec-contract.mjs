// 规格模块（<specDir>/layers.mjs 与 tests.mjs）的加载与 schema 校验——7.0 的唯一权威源入口（G1/G3）。
// 为什么校验不做类型转换、不补缺省：缺字段静默回落正是 E10 要消除的风险，坏规格要在最早入口报红并给修复提示。
// 范围说明：除加载与结构校验外，本模块还交付供 root 门禁调用的纯函数核对器——层覆盖核对（C2）、
// G12 登记顺序核对（C10）、glob 枚举与每条命中 ≥1 核对（D2）、任务根 / 禁改路径前缀匹配；
// 哈希基线冻结、specDir 位置核对仍属 root 门禁（gates 枝）。结构校验通过 = G2 的骨架「可编译、显式报错」底线。

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** 带修复提示的规格错误：调用方按「问题一行、修复提示一行」打印 */
export class SpecError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

const describeValue = (v) => {
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "数组";
  if (v === null) return "null";
  return typeof v;
};
const isStr = (v) => typeof v === "string";
const isNonEmptyStr = (v) => typeof v === "string" && v.trim().length > 0;
const isStrArray = (v) => Array.isArray(v) && v.every(isNonEmptyStr);
const isStrOrStrArray = (v) => isNonEmptyStr(v) || (Array.isArray(v) && v.length > 0 && v.every(isNonEmptyStr));
/** 形态值域（6.x parseAcceptance 沿用）：真机 = 直跑真实宿主；轻量 = 进程内驱动/静态扫描，判定读对外可观察事实 */
const CASE_FORMS = new Set(["真机", "轻量"]);

function throwProblems(file, problems) {
  if (problems.length > 0) {
    throw new SpecError(`${file} 结构不符：\n- ${problems.join("\n- ")}`, "对照 SKILL.md「规格入口」修正对应字段后重跑");
  }
}

/** layers.mjs 模块校验：导出 layers、taskRoots、forbiddenPaths、lockedGlobs、sourceRefs。
 *  lockedGlobs 允许空数组（D2：任务没有设计锁定文件写 []，「full 不得为空」由 root 按档位核对）。 */
export function validateLayersModule(mod) {
  const problems = [];
  for (const key of ["layers", "taskRoots", "forbiddenPaths", "lockedGlobs", "sourceRefs"]) {
    if (mod?.[key] === undefined) problems.push(`缺导出 ${key}`);
  }
  throwProblems("layers.mjs", problems);

  const { layers, taskRoots, forbiddenPaths, lockedGlobs, sourceRefs } = mod;
  if (!Array.isArray(layers) || layers.length === 0) {
    problems.push(`layers 必须是非空层级数组（每层一个节点数组），收到 ${describeValue(layers)}`);
  }
  const seenIds = new Set();
  if (Array.isArray(layers)) {
    layers.forEach((layer, li) => {
      if (!Array.isArray(layer) || layer.length === 0) {
        problems.push(`layers[${li}] 必须是非空节点数组（空层是声明错误），收到 ${describeValue(layer)}`);
        return;
      }
      for (const node of layer) {
        if (node === null || typeof node !== "object" || Array.isArray(node)) {
          problems.push(`layers[${li}] 含非对象节点：${describeValue(node)}`);
          continue;
        }
        if (!isNonEmptyStr(node.id)) {
          problems.push(`layers[${li}] 节点缺非空字符串 id`);
          continue;
        }
        if (seenIds.has(node.id)) problems.push(`节点 id 重复：${node.id}（同层并发、跨层承接都按 id 核对）`);
        seenIds.add(node.id);
        if (!isNonEmptyStr(node.goal)) problems.push(`节点 ${node.id} 缺非空字符串 goal（父目标引用）`);
        if (node.writes !== undefined && !isStrOrStrArray(node.writes)) {
          problems.push(`节点 ${node.id} 的 writes 须为非空字符串或非空字符串数组，收到 ${describeValue(node.writes)}`);
        }
        if (node.resources !== undefined && !isStrArray(node.resources)) {
          problems.push(`节点 ${node.id} 的 resources 须为字符串数组，收到 ${describeValue(node.resources)}`);
        }
        if (node.tests !== undefined && !isStrArray(node.tests)) {
          problems.push(`节点 ${node.id} 的 tests 须为字符串数组，收到 ${describeValue(node.tests)}`);
        }
        if (node.status !== undefined && !isStr(node.status)) {
          problems.push(`节点 ${node.id} 的 status 须为字符串（未实现节点写 "notImplemented"），收到 ${describeValue(node.status)}`);
        }
        if (node.sourceRefs !== undefined && !isStrArray(node.sourceRefs)) {
          problems.push(`节点 ${node.id} 的 sourceRefs 须为字符串数组（指向 run/intent.json 消息标识），收到 ${describeValue(node.sourceRefs)}`);
        }
      }
    });
  }
  if (!isStrArray(taskRoots) || taskRoots.length === 0) {
    problems.push(`taskRoots 必须是非空字符串数组，收到 ${describeValue(taskRoots)}`);
  }
  if (!isStrArray(forbiddenPaths)) {
    problems.push(`forbiddenPaths 必须是字符串数组（可为空），收到 ${describeValue(forbiddenPaths)}`);
  }
  if (!isStrArray(lockedGlobs)) {
    problems.push(`lockedGlobs 必须是字符串数组（可为空；full 流程不得为空，命中核对在 root），收到 ${describeValue(lockedGlobs)}`);
  }
  if (!isStrArray(sourceRefs)) {
    problems.push(`sourceRefs 必须是字符串数组，收到 ${describeValue(sourceRefs)}`);
  }
  throwProblems("layers.mjs", problems);
  return mod;
}

/** tests.mjs 模块校验：导出 testGlobs、cases（有序数组 = 登记顺序，G12 按数组下标核对）。
 *  case 字段必填集合 trunk 取 id 与 命令（没有这两项的条目无法执行也无法核对）；
 *  其余字段（tests.mjs 契约）在场即做类型校验，值域随字段——形态只认 真机/轻量（缺省 = 真机，
 *  6.x 口径沿用）；上限cpu 的字面值 "unknown" 是 D3 定稿的「无法估计」记法，不是缺测——
 *  字符串类型在算术里得 NaN 会立刻暴露。 */
export function validateTestsModule(mod) {
  const problems = [];
  for (const key of ["testGlobs", "cases"]) {
    if (mod?.[key] === undefined) problems.push(`缺导出 ${key}`);
  }
  throwProblems("tests.mjs", problems);

  const { testGlobs, cases } = mod;
  if (!isStrArray(testGlobs) || testGlobs.length === 0) {
    problems.push(`testGlobs 必须是非空字符串数组（每条须命中 ≥1 文件，命中核对在 root），收到 ${describeValue(testGlobs)}`);
  }
  if (!Array.isArray(cases) || cases.length === 0) {
    problems.push(`cases 必须是非空数组（数组顺序 = 登记顺序），收到 ${describeValue(cases)}`);
  }
  const seenIds = new Set();
  if (Array.isArray(cases)) {
    cases.forEach((c, i) => {
      const at = `cases[${i}]`;
      if (c === null || typeof c !== "object" || Array.isArray(c)) {
        problems.push(`${at} 不是对象：${describeValue(c)}`);
        return;
      }
      if (!isNonEmptyStr(c.id)) {
        problems.push(`${at} 缺非空字符串 id`);
      } else if (seenIds.has(c.id)) {
        problems.push(`case id 重复：${c.id}（登记顺序与验收核对都按 id 定位）`);
      }
      if (isNonEmptyStr(c.id)) seenIds.add(c.id);
      if (!isNonEmptyStr(c["命令"])) problems.push(`${at}（${isNonEmptyStr(c.id) ? c.id : "id 缺失"}）缺非空字符串 命令`);
      for (const key of ["场景", "预期", "前置", "豁免证据链接", "验收锚"]) {
        if (c[key] !== undefined && !isStr(c[key])) {
          problems.push(`${at} 的 ${key} 须为字符串，收到 ${describeValue(c[key])}`);
        }
      }
      if (c["形态"] !== undefined && !CASE_FORMS.has(c["形态"])) {
        problems.push(`${at} 的 形态 须为 "真机" 或 "轻量"（不写 = 真机），收到 ${describeValue(c["形态"])}`);
      }
      for (const key of ["资源", "关联层"]) {
        // 资源 允许空数组（模板约定「没有则写空数组」= 无资源键）；关联层 空数组等于没标阶段，仍拒
        const emptyOk = key === "资源";
        const ok = isStrOrStrArray(c[key]) || (emptyOk && Array.isArray(c[key]) && c[key].length === 0);
        if (c[key] !== undefined && !ok) {
          problems.push(`${at} 的 ${key} 须为字符串或字符串数组${emptyOk ? "（可为空数组）" : ""}，收到 ${describeValue(c[key])}`);
        }
      }
      if (c["上限wall"] !== undefined) {
        const v = c["上限wall"];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          problems.push(`${at} 的 上限wall 须为 ≥0 的数字，收到 ${describeValue(v)}`);
        }
      }
      if (c["上限cpu"] !== undefined) {
        const v = c["上限cpu"];
        const ok = v === "unknown" || (typeof v === "number" && Number.isFinite(v) && v >= 0);
        if (!ok) problems.push(`${at} 的 上限cpu 须为 ≥0 的数字或字面值 "unknown"，收到 ${describeValue(v)}`);
      }
      if (c["超时"] !== undefined) {
        const v = c["超时"];
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
          problems.push(`${at} 的 超时 须为 >0 的数字，收到 ${describeValue(v)}`);
        }
      }
    });
  }
  throwProblems("tests.mjs", problems);
  return mod;
}

/** 规格目录唯一入口：两个固定名文件按 D2 加载并校验，返回收拢后的平面对象 */
export async function loadSpec(specDir) {
  const layersPath = join(specDir, "layers.mjs");
  const testsPath = join(specDir, "tests.mjs");
  let layersMod;
  let testsMod;
  try {
    layersMod = await import(pathToFileURL(layersPath).href);
  } catch (err) {
    throw new SpecError(`layers.mjs 加载失败：${err.message}`, `确认 ${layersPath} 在场且无语法错误——规格入口只有一个目录两个文件（D2）`);
  }
  try {
    testsMod = await import(pathToFileURL(testsPath).href);
  } catch (err) {
    throw new SpecError(`tests.mjs 加载失败：${err.message}`, `确认 ${testsPath} 在场且无语法错误——规格入口只有一个目录两个文件（D2）`);
  }
  validateLayersModule(layersMod);
  validateTestsModule(testsMod);
  return {
    specDir,
    layers: layersMod.layers,
    taskRoots: layersMod.taskRoots,
    forbiddenPaths: layersMod.forbiddenPaths,
    lockedGlobs: layersMod.lockedGlobs,
    sourceRefs: layersMod.sourceRefs,
    testGlobs: testsMod.testGlobs,
    cases: testsMod.cases,
  };
}

/** 纯层序展开（G4）：层级数组按出现顺序逐层拼接，不做图调度、不做跨层抢跑 */
export function flattenLayers(layers) {
  if (!Array.isArray(layers)) {
    throw new SpecError(`flattenLayers 收到非数组：${describeValue(layers)}`, "传入 loadSpec 返回的 layers");
  }
  const out = [];
  for (const layer of layers) {
    if (!Array.isArray(layer)) {
      throw new SpecError(`层级数组的每层必须是节点数组，收到 ${describeValue(layer)}`, "修正 layers.mjs 的 layers 结构");
    }
    for (const node of layer) {
      if (node === null || typeof node !== "object" || !isNonEmptyStr(node.id)) {
        throw new SpecError("节点缺非空字符串 id，无法按 id 遍历", "修正 layers.mjs 对应节点");
      }
      out.push(node);
    }
  }
  return out;
}

/** notImplemented 扫描（C3）：只认字面 "notImplemented"，其余 status 值不冒充未实现标记 */
export function scanNotImplemented(layers) {
  return flattenLayers(layers)
    .filter((node) => node.status === "notImplemented")
    .map((node) => node.id);
}

// ---------- 层覆盖核对（C2） ----------

/** goal 文本是否按词边界引用节点 id。规格契约只定义 goal 为「父目标引用」，机器判据取「goal 文本含上层
 *  节点 id」（与骨架样例「承接 contract」约定一致）；按词边界是为了不让「承接 contractx」冒充引用 contract。 */
function goalReferencesId(goal, id) {
  if (typeof goal !== "string") return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(goal);
}

/** 层覆盖核对（C2）：父目标无承接 / 子节点无来源任一成立即红。承接只按相邻层核对——层序语义下每层
 *  只承接上一层（G4），跳层引用说明层级拆错；有 id 的节点才参与核对（缺 id 是 schema 错，另有门禁拦）。 */
export function coverageProblems(layers) {
  if (!Array.isArray(layers)) {
    return ["层覆盖核对收到非数组 layers——先过 loadSpec / validateLayersModule 再做覆盖核对"];
  }
  const problems = [];
  const nodesOf = (layer) =>
    (Array.isArray(layer) ? layer : []).filter((n) => n !== null && typeof n === "object" && isNonEmptyStr(n.id));
  for (let li = 0; li < layers.length; li++) {
    const layer = nodesOf(layers[li]);
    const prevIds = li > 0 ? nodesOf(layers[li - 1]).map((n) => n.id) : [];
    const nextNodes = li < layers.length - 1 ? nodesOf(layers[li + 1]) : [];
    for (const node of layer) {
      if (nextNodes.length > 0 && !nextNodes.some((n) => goalReferencesId(n.goal, node.id))) {
        problems.push(
          `父目标无承接：节点 ${node.id}（层 ${li}）没有被第 ${li + 1} 层任何节点的 goal 引用——层覆盖断裂，下层任务与父目标脱钩`,
        );
      }
      if (prevIds.length > 0 && !prevIds.some((id) => goalReferencesId(node.goal, id))) {
        problems.push(
          `子节点无来源：节点 ${node.id}（层 ${li}）的 goal 没有引用第 ${li - 1} 层任何节点 id（写「承接 <上层 id>…」）——层覆盖断裂，子任务声明无来源`,
        );
      }
    }
  }
  return problems;
}

// ---------- G12 登记顺序核对（C10 的机器判据） ----------

/** trunk/E2E 行判定：关联层写 trunk 或 e2e 都算首层产物行（G12 的「E2E（trunk 关联）壳」），
 *  比较不区分大小写（6.x parseAcceptance 对关联列 toLowerCase 的沿用）。 */
function isTrunkClassRow(value) {
  return typeof value === "string" && ["trunk", "e2e"].includes(value.trim().toLowerCase());
}

/** G12 登记顺序核对：E2E/trunk 行必须先于领域流程行（数组下标核对）；一旦出现领域流程行，
 *  其后不得再有任何 E2E/trunk 行。缺关联层的行无法分类，同样报出——顺序核对按关联层分类，
 *  无法分类还静默放行等于核对没做。返回可读问题数组（供门禁逐条打印），空数组 = 通过。 */
export function registrationOrderProblems(cases) {
  if (!Array.isArray(cases) || cases.length === 0) {
    return ["登记顺序核对收到空 cases——cases 必须是非空数组（数组顺序 = 登记顺序）"];
  }
  const problems = [];
  let firstDomainIndex = -1;
  const unclassified = [];
  cases.forEach((c, i) => {
    const rel = c === null || typeof c !== "object" ? undefined : c["关联层"];
    if (typeof rel !== "string" || rel.trim() === "") {
      unclassified.push({ id: c && typeof c === "object" ? c.id : undefined, i });
      return;
    }
    if (!isTrunkClassRow(rel) && firstDomainIndex === -1) firstDomainIndex = i;
  });
  for (const u of unclassified) {
    problems.push(
      `cases[${u.i}]（${u.id ?? "id 缺失"}）缺 关联层——G12 登记顺序按关联层分类（trunk/E2E 行与领域流程行），缺该字段的行无法核对`,
    );
  }
  if (firstDomainIndex >= 0) {
    cases.forEach((c, i) => {
      const rel = c === null || typeof c !== "object" ? undefined : c["关联层"];
      if (!isTrunkClassRow(rel) || i <= firstDomainIndex) return;
      const firstDomain = cases[firstDomainIndex];
      problems.push(
        `登记顺序违反 G12：E2E/trunk 行「${c.id}」（下标 ${i}，关联层 ${rel.trim()}）出现在领域流程行「${firstDomain.id}」（下标 ${firstDomainIndex}，关联层 ${firstDomain["关联层"]}）之后——E2E case 壳是层序首层产物，须先于领域业务流程测试壳登记`,
      );
    });
  }
  return problems;
}

// ---------- glob 枚举与命中核对（D2 §2.2 第 5 条；A7/A9 已实机探针核实，见枝报告） ----------

const ENUM_MAX_BUFFER = 64 * 1024 * 1024;

/** 枚举一条 glob 命中的文件（仓库相对路径，升序返回）。契约：cwd 必须是任务仓根——实测子目录 cwd 下
 *  pattern 按 cwd 解析（--full-name 也改变不了 pattern 解析），从根调用才能保证 pattern 与返回路径都
 *  相对仓库根。实测要点：未命中与非法 pattern 都 exit 0 且空输出，「命中 0」只能按输出为空判定；
 *  git 对已跟踪与未跟踪文件分两组输出、组内不保证字典序——这里显式排序给调用方稳定顺序。 */
export function enumerateGlob(pattern, { cwd = process.cwd() } = {}) {
  const r = spawnSync(
    "git",
    ["-c", "core.quotePath=false", "ls-files", "-co", "--exclude-standard", "--", `:(glob)${pattern}`],
    { cwd, encoding: "utf8", maxBuffer: ENUM_MAX_BUFFER },
  );
  if (r.error) return { error: `git 不可用（${r.error.message}）——命中核对与哈希基线依赖 git 枚举` };
  if (r.status !== 0) return { error: `git ls-files 退出码 ${r.status}：${(r.stderr || "").trim()}` };
  return { files: r.stdout.split(/\r?\n/).filter(Boolean).sort() };
}

/** 同一枚举但不排 ignore（G3-04/F12 配套导出）：供门禁核对「锁定 glob 命中了被 .gitignore 排除的
 *  文件」——这部分文件不进哈希冻结清单，锁定承诺对它们静默失效，需要点名出声 */
export function enumerateGlobRaw(pattern, { cwd = process.cwd() } = {}) {
  const r = spawnSync(
    "git",
    ["-c", "core.quotePath=false", "ls-files", "-co", "--", `:(glob)${pattern}`],
    { cwd, encoding: "utf8", maxBuffer: ENUM_MAX_BUFFER },
  );
  if (r.error) return { error: `git 不可用（${r.error.message}）——忽略漂移核对依赖 git 枚举` };
  if (r.status !== 0) return { error: `git ls-files 退出码 ${r.status}：${(r.stderr || "").trim()}` };
  return { files: r.stdout.split(/\r?\n/).filter(Boolean).sort() };
}

/** 多条 glob 的并集（排序去重）。任一条枚举失败即整体失败透传——给半份清单比不给更危险（哈希基线会漏文件）。 */
export function enumerateGlobs(patterns, opts = {}) {
  const seen = new Set();
  for (const pattern of patterns) {
    const r = enumerateGlob(pattern, opts);
    if (r.error) return r;
    for (const f of r.files) seen.add(f);
  }
  return { files: [...seen].sort() };
}

/** 每条 glob 命中 ≥1 核对（D2：命中 0 = 拼错路径、目录已搬移或被 .gitignore 排除，是声明错误）。
 *  为什么逐条单独枚举而不是合并一次 git 调用：合并枚举拿得到并集，却无法归属哪一条没命中——
 *  D2 要求 root 点名未命中条目。field 取 lockedGlobs / testGlobs，红行文案带字段名，门禁可直接逐条打印。 */
export function globHitProblems(field, patterns, { cwd = process.cwd() } = {}) {
  const problems = [];
  for (const pattern of patterns) {
    const r = enumerateGlob(pattern, { cwd });
    if (r.error) {
      problems.push(`${field} 枚举失败（glob：${pattern}）：${r.error}`);
      continue;
    }
    if (r.files.length === 0) {
      problems.push(`${field} 的 glob 未命中任何文件：${pattern}——拼错路径、目录已搬移，或被 .gitignore 排除（D2：每条须命中 ≥1 文件）`);
    }
  }
  return problems;
}

// ---------- 任务根 / 禁改路径前缀匹配（供门禁范围核对复用） ----------

/** 仓库相对路径规范化：反斜杠转正斜杠、去 ./ 前缀与尾部 /；绝对路径与空串返回 null（不属于相对匹配范围）。
 *  "." 规范化为空串 = 仓库根本身。 */
export function normalizeRelPath(p) {
  if (typeof p !== "string") return null;
  let s = p.trim().replace(/\\/g, "/");
  if (s === "" || s.startsWith("/")) return null;
  while (s.startsWith("./")) s = s.slice(2);
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s === "." ? "" : s;
}

/** rel 是否等于 root 或位于其下。按路径段比较而非字符串前缀——startsWith 会把
 *  tree-plant-evil/ 算进 tree-plant/，段级比较才挡得住同前缀兄弟目录。root 为仓库根（规范化为
 *  空串）时匹配一切相对路径。 */
export function isUnderPath(relPath, root) {
  const rel = normalizeRelPath(relPath);
  const base = normalizeRelPath(root);
  if (rel === null || base === null) return false;
  if (base === "" || rel === base) return true;
  const segs = rel.split("/");
  const baseSegs = base.split("/");
  return segs.length > baseSegs.length && baseSegs.every((seg, i) => segs[i] === seg);
}

/** rel 是否命中 roots 中任一条（任务根白名单与禁改路径黑名单共用同一匹配语义：等于或位于其下） */
export function matchesAnyPath(relPath, roots) {
  return Array.isArray(roots) && roots.some((root) => isUnderPath(relPath, root));
}

/** 段级不区分大小写匹配（仅禁改路径核对用，G3-04 5c）：macOS 缺省卷大小写不敏感，Vendor/x 与
 *  vendor/x 在盘面上是同一路径，严格匹配会让禁改路径被改写大小写绕过；拒绝方向宁误红不误放。
 *  任务根白名单仍用严格匹配（白名单放宽即不安全方向）。 */
export function matchesAnyPathIgnoreCase(relPath, roots) {
  if (!Array.isArray(roots)) return false;
  const rel = normalizeRelPath(relPath);
  if (rel === null) return false;
  const relSegs = rel.split("/").map((s) => s.toLowerCase());
  return roots.some((root) => {
    const base = normalizeRelPath(root);
    if (base === null) return false;
    const baseSegs = base === "" ? [] : base.split("/").map((s) => s.toLowerCase());
    if (baseSegs.length === 0) return true;
    if (relSegs.length < baseSegs.length) return false;
    return baseSegs.every((s, i) => relSegs[i] === s);
  });
}
