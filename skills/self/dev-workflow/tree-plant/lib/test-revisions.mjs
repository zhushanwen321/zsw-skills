// 测试修订登记（G5/C7）：测试与实现由不同代理生成——实现代理改测试必须登记。核对口径：root 冻结的
// testFiles 清单（[{ path, sha256 }]，D2 §2.3 冻结形态入参）逐文件重算 sha256，改动（含删除）必须有
// run/test-revisions.json 登记，登记字段 修订者/原因/关联设计问题 齐全；无登记的改动返回违规清单。
// 为什么基线清单是入参而不是本模块重新枚举：D2 的基线在 root 时刻冻结、后续门禁只对清单内文件重算，
// 重新枚举会让「清单外新增测试文件」漏进核对范围（新增测试不走修订登记，由任务根范围核对管）。
// 登记文件缺失不算问题（没有改动就没有可登记的修订），登记存在才按格式核对；登记字段与 tests.mjs
// 的中文键名同一风格。cwd = 任务仓根（哈希按基线里的仓库相对路径解析）。

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { regularFileCheck } from "./fs-guard.mjs";

/** 登记条目必须齐全的字段（任务书 C7：修订者、原因、关联设计问题） */
export const REVISION_REQUIRED_FIELDS = ["修订者", "原因", "关联设计问题"];

const describe = (v) => {
  if (v === undefined) return "undefined";
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

const isFilled = (v) => typeof v === "string" && v.trim() !== "";

/** 文件内容 sha256 + 失败原因：不可读时返回 { sha256: null, code, message }——code 区分 ENOENT
 *  （缺失，调用方按删除语义处理）与其他（不可读：权限/占用/非常规文件，恢复动作不同，不冒充缺失，G3-08）。
 *  sha256File 保持旧签名（不可读返回 null）供既有调用方。 */
export function sha256FileStatus(absPath) {
  const chk = regularFileCheck(absPath);
  if (!chk.ok) return { sha256: null, code: chk.code, message: chk.message };
  try {
    return { sha256: createHash("sha256").update(readFileSync(absPath)).digest("hex"), code: null, message: null };
  } catch (err) {
    return { sha256: null, code: err?.code ?? "EUNKNOWN", message: err?.message ?? String(err) };
  }
}

/** 文件内容 sha256；不可读（含不存在）返回 null——调用方按「文件缺失」语义处理，不抛异常打断核对；
 *  需要区分缺失与不可读的调用方改用 sha256FileStatus */
export function sha256File(absPath) {
  return sha256FileStatus(absPath).sha256;
}

/** 修订登记文件加载：数组或 { "revisions": [...] } 两种形态都收（写入方二选一，读取不做格式绑架）。
 *  文件不存在 = 空登记（不是问题——是否构成违规由 revisionProblems 按改动比对裁决）；
 *  JSON 损坏、形态不符、条目缺 文件 字段 = 问题（红出声：登记损坏 = 核对没做，不能当没登记静默放行，
 *  也不能当全部已登记假绿）。 */
export function loadTestRevisions(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, revisions: [], problems: [] };
    return { exists: false, revisions: [], problems: [`修订登记文件不可读（${filePath}）：${err?.message ?? err}`] };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { exists: true, revisions: [], problems: [`修订登记文件不是合法 JSON：${err?.message ?? err}——修正 ${filePath} 后重跑`] };
  }
  const raw = Array.isArray(data) ? data : data !== null && typeof data === "object" && Array.isArray(data.revisions) ? data.revisions : null;
  if (raw === null) {
    return { exists: true, revisions: [], problems: [`修订登记文件形态不符：须为数组或 { "revisions": [...] }，收到 ${describe(data)}`] };
  }
  const revisions = [];
  const problems = [];
  for (const [i, r] of raw.entries()) {
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`revisions[${i}] 不是对象：${describe(r)}`);
      continue;
    }
    if (!isFilled(r["文件"])) {
      problems.push(`revisions[${i}] 缺非空字符串 文件——登记无法绑定到测试文件：${describe(r)}`);
      continue;
    }
    revisions.push(r);
  }
  return { exists: true, revisions, problems };
}

const incompleteFields = (r) => REVISION_REQUIRED_FIELDS.filter((k) => !isFilled(r?.[k]));

/** 改动核对：返回 { problems, notices }。problems = 违规清单（无登记的改动、登记字段不全、基线
 *  条目形态错）；notices = 不拦截的口径行（登记指向清单外文件、登记的文件已回退与基线一致）。
 *  删除与改动同一通道：基线内文件读不到 = 已删除，同样须登记（删测试是最大的断言收缩）。 */
export function revisionProblems({ testFiles, revisions, cwd = process.cwd() } = {}) {
  const problems = [];
  const notices = [];
  if (!Array.isArray(testFiles)) {
    problems.push("revisionProblems 收到缺 testFiles 数组的输入——传入 root 冻结的 testFiles 清单（[{ path, sha256 }]）");
    return { problems, notices };
  }
  const revs = Array.isArray(revisions) ? revisions : [];
  const revByFile = new Map();
  for (const r of revs) {
    if (r !== null && typeof r === "object" && isFilled(r["文件"])) {
      if (!revByFile.has(r["文件"])) revByFile.set(r["文件"], []);
      revByFile.get(r["文件"]).push(r);
    }
  }
  const baselineFiles = new Set();
  for (const entry of testFiles) {
    if (entry === null || typeof entry !== "object" || !isFilled(entry.path) || !isFilled(entry.sha256)) {
      problems.push(`testFiles 条目形态不符（须 { path, sha256 }）：${describe(entry)}`);
      continue;
    }
    baselineFiles.add(entry.path);
    const cur = sha256FileStatus(join(cwd, entry.path));
    if (cur.sha256 === null && cur.code !== "ENOENT") {
      problems.push(`基线测试文件不可读：${entry.path}（${cur.message}）——不可读不冒充缺失（G3-08）：恢复可读（权限/占用/非常规文件占用）后重跑；确认已删除才走修订登记`);
      continue;
    }
    if (cur.sha256 === null) {
      const recs = revByFile.get(entry.path) ?? [];
      if (recs.length === 0) {
        problems.push(`基线测试文件缺失：${entry.path}——删除测试同样须修订登记（C7：删测试是最大的断言收缩）`);
      } else {
        reportIncomplete(recs, entry.path, problems, "文件已删除");
      }
      continue;
    }
    if (cur.sha256 === entry.sha256) {
      if (revByFile.has(entry.path)) notices.push(`修订登记的 ${entry.path} 当前与基线一致（可能改动后已回退）——登记留存不拦截`);
      continue;
    }
    const recs = revByFile.get(entry.path) ?? [];
    if (recs.length === 0) {
      problems.push(`测试文件已改动无登记：${entry.path}（基线 sha256 不符）——实现代理对测试的修改必须有 run/test-revisions.json 登记，字段 修订者/原因/关联设计问题 齐全（C7）`);
      continue;
    }
    reportIncomplete(recs, entry.path, problems, null);
  }
  for (const file of revByFile.keys()) {
    if (!baselineFiles.has(file)) notices.push(`修订登记指向 testFiles 清单外文件：${file}——基线保护不覆盖清单外文件（新增测试不走修订登记），登记留存`);
  }
  return { problems, notices };
}

function reportIncomplete(recs, file, problems, context) {
  const missing = [];
  for (const [i, r] of recs.entries()) {
    const absent = incompleteFields(r);
    if (absent.length > 0) missing.push(`revisions[${i}] 缺 ${absent.join("、")}`);
  }
  if (missing.length > 0) {
    problems.push(`修订登记字段不全：${file}${context ? `（${context}）` : ""}——${missing.join("；")}；登记须 修订者/原因/关联设计问题 齐全（C7）`);
  }
}
