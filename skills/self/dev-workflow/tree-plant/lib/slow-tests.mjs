// 慢测试攻击域（G6/C4）：上限或实测任一超审查阈值（缺省 500ms）自动入攻击队列，含已豁免——
// 豁免只是允许更高上限，「慢」的规模事实不变（D1「含已豁免」）。500ms 是审查阈值非硬超时
// （硬超时关在 lib/time-limit.mjs）。豁免有效性核对：豁免必须带证据链接（豁免证据链接 非空，指向
// run/reviews/ 的叙述 md），且豁免记录的内容指纹必须与当前登记一致——上限值或依据（命令、预计值）
// 变化后旧豁免失效（C4），指纹不匹配即失效并列入须重新攻击清单。指纹 = sha256(登记四要素 canonical
// JSON)；指纹比较是纯函数，豁免记录由调用方从登记载入后传入（登记的落盘位置与读写属门禁接线，
// 本模块不碰 run/ 目录）。证据是否可采信（链接在场、伴生清单 slow-attack.json 条目判定支持且指纹
// 一致、md 判定行同值）由调用方的核验函数判定：本模块只决定怎么归类、怎么出声。

import { createHash } from "node:crypto";
import { rowWallMs, rowCpuMs } from "./time-limit.mjs";

/** G6 审查阈值缺省值（建议阈值：可按任务在 tree-plant.json 的 slowTestThresholdMs 调整） */
export const DEFAULT_SLOW_THRESHOLD_MS = 500;

const numOr = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

const validThreshold = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** 豁免记录的内容指纹：绑定 id 与「上限值或依据」（命令、预计值）。这四项任一变化指纹即变——
 *  旧豁免随之失效（C4）；场景、验收锚等描述性字段不参与（改措辞不改变攻击对象）。
 *  上限cpu 的字面 "unknown" 与未登记（undefined→null）在指纹里可区分：显式登记缺测口径是
 *  攻击时的依据之一，改成另一形态也应触发重攻击。 */
export function fingerprintExemption(c) {
  const payload = {
    id: typeof c?.id === "string" ? c.id : null,
    命令: typeof c?.["命令"] === "string" ? c["命令"] : null,
    上限wall: c?.["上限wall"] ?? null,
    上限cpu: c?.["上限cpu"] ?? null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

const evidenceOf = (c) => {
  const link = c?.["豁免证据链接"];
  return typeof link === "string" && link.trim() !== "" ? link : null;
};

/** 慢测试扫描：登记上限（预计 wall/cpu 任一 > 阈值）或实测 timing 行（实测 wall/cpu 任一 > 阈值）
 *  任一命中即慢。缺省阈值 500；阈值非法直接抛错（调用方接线错误，不该被静默放行）。
 *  两上限都缺 = 无登记依据，不判慢（与 flow-tier 慢计数同口径；缺登记由上限关红出声）。
 *  rows 可缺省（设计期只有登记值）；timing 行墙钟兼容 ms/wallMs 双字段名（rowWallMs 口径）。
 *  返回慢条目数组（空数组 = 无慢测试），每条带命中原因与豁免状态，供攻击队列与报告直接消费。 */
export function scanSlowTests(cases, { rows, slowTestThresholdMs = DEFAULT_SLOW_THRESHOLD_MS } = {}) {
  if (!validThreshold(slowTestThresholdMs)) {
    throw new Error(`slowTestThresholdMs 须为 >0 的数字，收到 ${JSON.stringify(slowTestThresholdMs ?? null)}——配置非法时扫描拒绝进行，不静默放行`);
  }
  const list = Array.isArray(cases) ? cases : [];
  const rowsById = new Map();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row !== null && typeof row === "object" && typeof row.id === "string") rowsById.set(row.id, row);
    }
  }
  const slow = [];
  for (const c of list) {
    const id = c !== null && typeof c === "object" && typeof c.id === "string" ? c.id : null;
    if (id === null) continue;
    const wallLimit = numOr(c["上限wall"]);
    const cpuLimit = numOr(c["上限cpu"]);
    const row = rowsById.get(id);
    const measuredWall = row !== undefined ? rowWallMs(row) : null;
    const rawCpu = row !== undefined ? rowCpuMs(row) : "unknown";
    const measuredCpu = typeof rawCpu === "number" ? rawCpu : null;
    const reasons = [];
    if (wallLimit !== null && wallLimit > slowTestThresholdMs) reasons.push(`上限wall ${wallLimit}ms > 阈值 ${slowTestThresholdMs}ms`);
    if (cpuLimit !== null && cpuLimit > slowTestThresholdMs) reasons.push(`上限cpu ${cpuLimit}ms > 阈值 ${slowTestThresholdMs}ms`);
    if (measuredWall !== null && measuredWall > slowTestThresholdMs) reasons.push(`实测墙钟 ${measuredWall}ms > 阈值 ${slowTestThresholdMs}ms`);
    if (measuredCpu !== null && measuredCpu > slowTestThresholdMs) reasons.push(`实测 CPU ${measuredCpu}ms > 阈值 ${slowTestThresholdMs}ms`);
    if (reasons.length === 0) continue;
    slow.push({
      id,
      byLimit: reasons.some((r) => r.startsWith("上限")),
      byMeasured: reasons.some((r) => r.startsWith("实测")),
      上限wall: wallLimit,
      上限cpu: cpuLimit,
      measuredWallMs: measuredWall,
      measuredCpuMs: measuredCpu,
      exempted: evidenceOf(c) !== null,
      evidenceLink: evidenceOf(c),
      reasons,
    });
  }
  return slow;
}

/** 豁免有效性核对（C4）：慢条目按「未豁免 → 缺攻击记录 → 指纹不符 → 证据链接无效 → 有效」五态归类。
 *  queue = 须攻击清单（未豁免 + 豁免失效全体，供攻击队列消费）；invalidExemptions = 须重新攻击
 *  清单（豁免失效子集）；validExemptions = 指纹匹配的有效豁免；problems = 豁免登记本身的格式问题
 *  （缺 id、缺指纹——登记不合格式 = 核对没做，红出声）；notices = 不拦截的口径行（残留记录、
 *  非慢 case 带链接）。records 由调用方载入：[{ id, fingerprint, ... }]，同 id 多条时取最后一条
 *  （后写覆盖 = 最近一轮攻击记录）。
 *  evidenceExists = 可选核验函数 (link, caseId, currentFingerprint) => boolean | { ok, kind, detail }，
 *  由调用方接线：验证链接指向的叙述 md 在场、位于 reviews/ 内、伴生清单 slow-attack.json 条目判定
 *  支持且指纹与当前登记一致、md 判定行与清单同值（F8：指纹是对登记明文的哈希，能读登记的一方就能
 *  现算——指纹匹配不证明攻击做过，攻击记录才是机器可判的证据）。返回对象且 ok 为假时归类与 detail
 *  取对象给的值（kind 缺省「证据链接无效」、detail 缺省本文案的通用句）；返回布尔时行为不变。未传则
 *  跳过该步（纯函数调用方），门禁必须传（伪造豁免通道在这里收口）。 */
export function reviewExemptions(cases, records, { rows, slowTestThresholdMs = DEFAULT_SLOW_THRESHOLD_MS, evidenceExists } = {}) {
  const list = Array.isArray(records) ? records : [];
  const problems = [];
  const notices = [];
  const recordById = new Map();
  for (const [i, r] of list.entries()) {
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`豁免记录[${i}] 不是对象：${JSON.stringify(r)?.slice(0, 120)}`);
      continue;
    }
    const rid = typeof r.id === "string" && r.id.trim() !== "" ? r.id : null;
    if (rid === null) {
      problems.push(`豁免记录[${i}] 缺 id——无法绑定到 case：${JSON.stringify(r).slice(0, 120)}`);
      continue;
    }
    if (typeof r.fingerprint !== "string" || r.fingerprint.trim() === "") {
      problems.push(`case ${rid} 的豁免记录缺内容指纹（fingerprint）——指纹是豁免失效核对的依据（C4），缺指纹的记录不参与核对`);
      continue;
    }
    recordById.set(rid, r);
  }
  const slow = scanSlowTests(cases, { rows, slowTestThresholdMs });
  const byId = new Map((Array.isArray(cases) ? cases : []).filter((c) => c !== null && typeof c === "object" && typeof c.id === "string").map((c) => [c.id, c]));
  const queue = [];
  const validExemptions = [];
  const invalidExemptions = [];
  const slowIds = new Set(slow.map((s) => s.id));
  for (const s of slow) {
    if (!s.exempted) {
      const entry = { id: s.id, kind: "未豁免", reasons: s.reasons, detail: "超审查阈值且无豁免证据链接——设计期攻击（C4：超 500ms 测试须被 subagent 攻击）" };
      queue.push(entry);
      continue;
    }
    const rec = recordById.get(s.id);
    if (!rec) {
      const entry = {
        id: s.id,
        kind: "缺攻击记录",
        reasons: s.reasons,
        detail: `有豁免证据链接（${s.evidenceLink}）但无豁免记录——豁免必须对应已落盘的攻击记录，先攻击并登记再豁免（C4）`,
      };
      invalidExemptions.push(entry);
      queue.push(entry);
      continue;
    }
    const fp = fingerprintExemption(byId.get(s.id));
    if (rec.fingerprint !== fp) {
      const entry = {
        id: s.id,
        kind: "指纹不符",
        reasons: s.reasons,
        detail: `豁免已失效：登记内容（命令/上限值）与 root 冻结的豁免快照不符——上限值或依据变更后旧豁免失效（C4），重新攻击改写清单条目并重跑 root 回写快照`,
      };
      invalidExemptions.push(entry);
      queue.push(entry);
      continue;
    }
    if (typeof evidenceExists === "function") {
      const verdict = evidenceExists(s.evidenceLink, s.id, fp);
      const objectVerdict = verdict !== null && typeof verdict === "object" && !Array.isArray(verdict);
      const passed = verdict === true || (objectVerdict && verdict.ok === true);
      if (!passed) {
        const pick = (v, fallback) => (typeof v === "string" && v.trim() !== "" ? v : fallback);
        const entry = {
          id: s.id,
          kind: objectVerdict ? pick(verdict.kind, "证据链接无效") : "证据链接无效",
          reasons: s.reasons,
          detail: objectVerdict
            ? pick(
                verdict.detail,
                `豁免证据链接不可采信（${s.evidenceLink}）——链接须指向 run/reviews/ 内在场常规文件，伴生清单 slow-attack.json 条目须在场、判定支持、指纹与当前登记一致，md 判定行须与清单同值（C4）；补攻击记录或重新攻击`,
              )
            : `豁免证据链接不可采信（${s.evidenceLink}）——链接须指向 run/reviews/ 内在场常规文件，伴生清单 slow-attack.json 条目须在场、判定支持、指纹与当前登记一致，md 判定行须与清单同值（C4）；补攻击记录或重新攻击`,
        };
        invalidExemptions.push(entry);
        queue.push(entry);
        continue;
      }
    }
    validExemptions.push({ id: s.id, fingerprint: fp, evidenceLink: s.evidenceLink });
  }
  for (const rid of recordById.keys()) {
    if (!slowIds.has(rid)) notices.push(`豁免记录 ${rid} 无对应慢测试（case 已不慢或已删除）——记录留存供追溯，不拦截`);
  }
  for (const c of Array.isArray(cases) ? cases : []) {
    const id = c !== null && typeof c === "object" && typeof c.id === "string" ? c.id : null;
    if (id === null || slowIds.has(id)) continue;
    if (evidenceOf(c) !== null) notices.push(`case ${id} 登记了豁免证据链接但不超审查阈值——豁免无必要，可清理登记`);
  }
  return { queue, validExemptions, invalidExemptions, problems, notices };
}
