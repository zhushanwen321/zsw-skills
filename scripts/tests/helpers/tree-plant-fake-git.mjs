// tree-plant 集成测试的原始 Git 替身：维护仓库事实模型（提交哈希与父提交、每提交改动路径、
// tracked 集合、工作区修改/未跟踪、当前 HEAD），按 gitRunner(args) 生成与真实 git 同形的原始输出
// （stdout/stderr/status 的形态在 /tmp 对真实 git 实测后逐字段对齐：porcelain v1/v2、log 三种形态、
// ls-files、diff --name-only、rev-parse）。硬约束：
// - 未知命令、未知参数、未知 revision 一律抛错——禁止「默认返回干净」；替身接不住的调用宁可让测试红
// - status 严格区分 --untracked-files=all 与普通口径（普通口径把全未跟踪目录折叠成 dir/）
// - 替身只产出 git 的原始输出：scopeProblems / cleanlinessLeftover / 完成证明 之类的业务结论不进替身
// - 非 ASCII 路径按 core.quotePath=false 的字面输出（门禁的 git() 恒带该配置；替身剥掉 -c 段后分发）

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const ZERO_HASH = "0".repeat(40);

/** gitignore 最小实现：fixtures 只写「.run/」这类目录前缀行与精确名；其余形态（通配、否定）视为不支持——
 *  替身接不住就抛错，不静默当成未忽略（静默会让 .run/ 进 status，门禁结论直接错） */
function parseIgnoreRules(dir) {
  const file = path.join(dir, ".gitignore");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).map((raw) => {
    const line = raw.trim();
    if (line.includes("*") || line.startsWith("!")) {
      throw new Error(`fake git: .gitignore 规则不支持（只支持目录前缀与精确名）：${JSON.stringify(raw)}`);
    }
    return line.endsWith("/") ? { kind: "prefix", value: line.slice(0, -1) } : { kind: "exact", value: line };
  });
}

const ignoredBy = (rules, rel) => rules.some((r) => (r.kind === "prefix" ? rel === r.value || rel.startsWith(`${r.value}/`) : rel === r.value));

/** 递归读工作区（跳过 .git）：路径 → 内容哈希。目录为空时不出现在快照里（git 同样不跟踪空目录） */
function worktreeFiles(dir, rules) {
  const out = new Map();
  const visit = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(abs, e.name);
      if (e.name === ".git") continue;
      if (e.isDirectory()) visit(p, r);
      else if (e.isFile()) {
        if (ignoredBy(rules, r)) continue;
        out.set(r, sha1(fs.readFileSync(p)));
      }
    }
  };
  visit(dir, "");
  return out;
}

/** log 三种形态共用的提交行走：从 end 沿第一父链回到 start（不含）。未知 revision 抛错（禁默认返空） */
function firstParentWalk(model, start, end) {
  const resolve = (ref) => {
    if (ref === "HEAD") return model.headHash();
    if (model.commits.has(ref)) return ref;
    throw new Error(`fake git: 未知 revision，不返回空历史兜底：${JSON.stringify(ref)}`);
  };
  const begin = resolve(start);
  let cur = resolve(end);
  const out = [];
  let guard = 0;
  while (cur && cur !== begin) {
    if (++guard > 10000) throw new Error("fake git: 提交图过长（疑似环）");
    const c = model.commits.get(cur);
    out.push(c);
    cur = c.parents[0] ?? null;
  }
  if (cur !== begin) throw new Error(`fake git: 起点 revision 不在 ${JSON.stringify(end)} 的第一父链上：${JSON.stringify(start)}`);
  return out;
}

/** 与 parent1 树的差异路径（并集键、排除相等、按路径排序）——diff --name-only 与 log --name-only 同一口径 */
function treeDiff(fromTree, toTree) {
  const keys = new Set([...fromTree.keys(), ...toTree.keys()]);
  return [...keys].filter((k) => (fromTree.get(k) ?? null) !== (toTree.get(k) ?? null)).sort();
}

export class FakeGit {
  /** dir：仓库根（真实目录，工作区状态读真实文件系统）。seeded=true 时按「当前文件已全部提交」建初始提交，
   *  这是 makeFixture 的建仓形态；init 形态（空仓）由 opts.empty 走显式 init 命令 */
  constructor(dir, { seeded = true } = {}) {
    this.dir = dir;
    this.commits = new Map();
    this.branches = new Map();
    this.headBranch = "main";
    this.index = new Map();
    this.blobs = new Map();
    this.calls = [];
    this.seq = 0;
    if (seeded) {
      const tree = this.worktreeMap();
      this.rememberBlobs(tree);
      const hash = this.newHash("seed");
      this.commits.set(hash, { hash, parents: [], subject: "fixture", tree });
      this.branches.set(this.headBranch, hash);
      this.index = new Map(tree);
    }
  }

  newHash(tag) {
    this.seq += 1;
    return sha1(`tree-plant-fake-git:${tag}:${this.seq}`);
  }

  headHash() {
    return this.branches.get(this.headBranch) ?? null;
  }

  /** 路径 → 哈希 的树登记内容块（内容以 哈希 → Buffer 保存，供分支切换物化工作区） */
  rememberBlobs(tree) {
    for (const [p, h] of tree) {
      if (this.blobs.has(h)) continue;
      try {
        this.blobs.set(h, fs.readFileSync(path.join(this.dir, p)));
      } catch {
        throw new Error(`fake git: 无法登记内容块（文件应已在盘上）：${p}`);
      }
    }
  }

  rules() {
    return parseIgnoreRules(this.dir);
  }

  worktreeMap() {
    return worktreeFiles(this.dir, this.rules());
  }

  // ---- 测试侧仓库构造 API（与 run() 同一模型，构造提交图不走 spawn） ----

  /** add -A + commit：测试体的提交走这里（真实仓 fixture 的真 git 提交由测试另行执行，两边共用同一模型语义） */
  commitAll(msg) {
    this.run(["add", "-A"]);
    return this.run(["commit", "-qm", msg]);
  }

  /** 把初始提交的哈希换成真实仓的哈希：混合形态 fixture（真实 CLI 的 root 记录 + 进程内替身门禁）用，
   *  让替身能解析真实记录里的 baseCommit（解析不了就抛错，绝不静默返空历史） */
  adoptHead(realHash) {
    const cur = this.headHash();
    const commit = this.commits.get(cur);
    this.commits.delete(cur);
    commit.hash = realHash;
    this.commits.set(realHash, commit);
    this.branches.set(this.headBranch, realHash);
  }

  /** 把替身的提交哈希对齐真实仓的哈希（混合形态 fixture：真实 CLI 轮写出真实哈希的记录，
   *  进程内轮的替身要写出逐字节相同的记录）。pairs = [[fakeHash, realHash]]；分支指针与父引用一起改指 */
  adoptCommitHashes(pairs) {
    for (const [from, to] of pairs) {
      const commit = this.commits.get(from);
      if (!commit) throw new Error(`fake git: adoptCommitHashes 未知哈希：${from}`);
      this.commits.delete(from);
      commit.hash = to;
      this.commits.set(to, commit);
      for (const other of this.commits.values()) {
        other.parents = other.parents.map((h) => (h === from ? to : h));
      }
      for (const [name, h] of this.branches) {
        if (h === from) this.branches.set(name, to);
      }
    }
  }

  /** 按提交图规格推进模型（与测试侧 fast-import 同一份规格）：specs = [{ subject, parents, files }]，
   *  files 是 路径 → 内容（字符串）；parents 缺省 [当前 HEAD]。merge 提交由 parents 长度区分 */
  importCommits(specs) {
    for (const spec of specs) {
      const parent = spec.parents ?? [this.headHash()];
      const headTree = parent[0] ? this.commits.get(parent[0]).tree : new Map();
      const tree = new Map(headTree);
      for (const [p, content] of Object.entries(spec.files)) {
        const h = sha1(Buffer.from(content, "utf8"));
        tree.set(p, h);
        this.blobs.set(h, Buffer.from(content, "utf8"));
      }
      const hash = this.newHash(spec.subject);
      this.commits.set(hash, { hash, parents: parent, subject: spec.subject, tree });
      this.branches.set(this.headBranch, hash);
      this.index = new Map(tree);
    }
    return this.headHash();
  }

  checkoutNewBranch(name) {
    this.branches.set(name, this.headHash());
    this.headBranch = name;
  }

  /** 只切 HEAD 指针不物化工作区：混合形态 fixture（真实工作区归真实 git 管）的替身图推进用 */
  switchBranch(name) {
    if (!this.branches.has(name)) this.branches.set(name, this.headHash());
    this.headBranch = name;
  }

  checkout(name) {
    if (!this.branches.has(name)) throw new Error(`fake git: checkout 未知分支：${name}`);
    this.headBranch = name;
    const tree = this.commits.get(this.headHash()).tree;
    const worktree = this.worktreeMap();
    // 删除目标树没有的文件（真实 checkout 同步工作区；空目录一并清理）
    for (const p of worktree.keys()) {
      if (!tree.has(p)) {
        fs.rmSync(path.join(this.dir, p));
        let d = path.dirname(p);
        while (d !== this.dir && d !== path.parse(this.dir).root) {
          try { fs.rmdirSync(d); } catch { break; }
          d = path.dirname(d);
        }
      }
    }
    // 目标树有、工作区内容不同 → 写回内容块；index 切到目标树
    for (const [p, h] of tree) {
      if (worktree.get(p) !== h) {
        fs.mkdirSync(path.dirname(path.join(this.dir, p)), { recursive: true });
        fs.writeFileSync(path.join(this.dir, p), this.blobs.get(h));
      }
    }
    this.index = new Map(tree);
  }

  abbrevRef() {
    return this.headBranch;
  }

  // ---- gitRunner 形态的入口：剥 -c 配置段后分发；未知命令/参数抛错 ----

  run(args) {
    this.calls.push([...args]);
    const rest = [...args];
    while (rest[0] === "-c") rest.splice(0, 2);
    const [cmd, ...tail] = rest;
    switch (cmd) {
      case "status": return this.cmdStatus(tail);
      case "branch": return this.cmdBranchShowCurrent(tail);
      case "log": return this.cmdLog(tail);
      case "rev-parse": return this.cmdRevParse(tail);
      case "ls-files": {
        // 支持两种形态：裸 ls-files（全量）与 ls-files -- <路径前缀>（迁移判断跟踪状态用）
        const dashDash = tail.indexOf("--");
        let pathspec = null;
        if (dashDash >= 0) {
          const rest = tail.slice(dashDash + 1).filter((a) => a !== "-z");
          if (rest.length !== 1) throw new Error(`fake git: ls-files -- 后须恰一个路径：${JSON.stringify(tail)}`);
          pathspec = rest[0].replace(/\\/g, "/");
          if (tail.slice(0, dashDash).length > 0) throw new Error(`fake git: ls-files 不支持的参数：${JSON.stringify(tail)}`);
        } else {
          const unexpected = tail.filter((a) => a !== "-z");
          if (unexpected.length) throw new Error(`fake git: ls-files 不支持的参数：${JSON.stringify(tail)}`);
        }
        const keys = [...this.index.keys()].sort();
        const matched = pathspec === null
          ? keys
          : keys.filter((k) => k === pathspec || k.startsWith(`${pathspec}/`));
        return { status: 0, stdout: matched.length ? matched.map((k) => `${k}\n`).join("") : "", stderr: "" };
      }
      case "diff": return this.cmdDiff(tail);
      case "add": return this.cmdAdd(tail);
      case "commit": return this.cmdCommit(tail);
      case "checkout": return this.cmdCheckout(tail);
      case "merge": return this.cmdMerge(tail);
      default:
        throw new Error(`fake git: 不支持的 git 子命令（门禁只允许已建模的形态）：${JSON.stringify(args)}`);
    }
  }

  cmdAdd(tail) {
    const rest = tail.filter((a) => !a.startsWith("-"));
    const flags = tail.filter((a) => a.startsWith("-"));
    if (flags.length === 1 && ["-A", "--all"].includes(flags[0]) && rest.length === 0) {
      this.index = this.worktreeMap();
      this.rememberBlobs(this.index);
      return { status: 0, stdout: "", stderr: "" };
    }
    // add <路径前缀>：只把该前缀下的工作区文件进 index（迁移场景的选择性提交用）
    if (flags.length === 0 && rest.length === 1) {
      const prefix = rest[0].replace(/\\/g, "/").replace(/\/+$/, "");
      const all = this.worktreeMap();
      const picked = new Map([...all].filter(([k]) => k === prefix || k.startsWith(`${prefix}/`)));
      this.index = new Map([...this.index, ...picked]);
      this.rememberBlobs(picked);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`fake git: add 只支持 -A 或单个路径前缀：${JSON.stringify(tail)}`);
  }

  cmdCommit(tail) {
    let quiet = false;
    let msg = null;
    for (let i = 0; i < tail.length; i++) {
      const a = tail[i];
      if (a === "-q") { quiet = true; continue; }
      if (a === "-m") { msg = tail[++i]; continue; }
      if (a === "-qm") { quiet = true; msg = tail[++i]; continue; }
      throw new Error(`fake git: commit 不支持的参数：${JSON.stringify(a)}`);
    }
    if (msg === null) throw new Error("fake git: commit 需要 -m");
    if (this.index.size === 0) throw new Error("fake git: commit 于空仓（测试 fixture 应先 add -A）");
    const head = this.headHash();
    const headTree = head ? this.commits.get(head).tree : new Map();
    const changed = treeDiff(headTree, this.index);
    const hash = this.newHash(msg);
    this.commits.set(hash, { hash, parents: head ? [head] : [], subject: msg, tree: new Map(this.index) });
    this.branches.set(this.headBranch, hash);
    return { status: 0, stdout: quiet ? "" : `[${this.headBranch} ${hash.slice(0, 7)}] ${msg}\n`, stderr: "" };
  }

  cmdCheckout(tail) {
    if (tail[0] === "-qb" || tail[0] === "-b") {
      const name = tail[1];
      if (typeof name !== "string" || name.startsWith("-")) throw new Error(`fake git: checkout -b 需要分支名：${JSON.stringify(tail)}`);
      this.checkoutNewBranch(name);
      return { status: 0, stdout: "", stderr: "" };
    }
    const rest = tail.filter((a) => a !== "-q");
    if (rest.length !== 1 || rest[0].startsWith("-")) throw new Error(`fake git: checkout 只支持切分支：${JSON.stringify(tail)}`);
    this.checkout(rest[0]);
    return { status: 0, stdout: "", stderr: "" };
  }

  cmdMerge(tail) {
    // 形态固定：--no-ff --no-edit -m <msg> <分支>（无冲突场景；冲突即抛——替身不构造冲突合并）
    let msg = null;
    let branch = null;
    for (let i = 0; i < tail.length; i++) {
      const a = tail[i];
      if (a === "--no-ff" || a === "--no-edit") continue;
      if (a === "-m") { msg = tail[++i]; continue; }
      if (branch !== null) throw new Error(`fake git: merge 只支持一个分支：${JSON.stringify(tail)}`);
      branch = a;
    }
    if (msg === null || branch === null) throw new Error(`fake git: merge 需要 -m 与分支：${JSON.stringify(tail)}`);
    const theirs = this.branches.get(branch);
    if (!theirs) throw new Error(`fake git: merge 未知分支：${branch}`);
    const ours = this.headHash();
    const base = this.mergeBase(ours, theirs);
    const baseTree = this.commits.get(base)?.tree ?? new Map();
    const oursTree = this.commits.get(ours).tree;
    const theirsTree = this.commits.get(theirs).tree;
    const merged = new Map(oursTree);
    for (const k of new Set([...theirsTree.keys(), ...baseTree.keys()])) {
      const b = baseTree.get(k) ?? null;
      const t = theirsTree.get(k) ?? null;
      const o = oursTree.get(k) ?? null;
      if (o === t) continue;
      if (o === b) merged.set(k, t);
      else if (t === b) { /* 我方已改：保留 */ }
      else throw new Error(`fake git: 合并冲突（测试 fixture 不应构造冲突合并）：${k}`);
    }
    const hash = this.newHash(msg);
    this.commits.set(hash, { hash, parents: [ours, theirs], subject: msg, tree: merged });
    this.branches.set(this.headBranch, hash);
    // 真实 git 的合并会更新 index 与工作区（上游新文件落盘）：不同步会让下一个提交把合并文件当「删除」
    this.index = new Map(merged);
    for (const [p, h] of merged) {
      const abs = path.join(this.dir, p);
      const onDisk = (() => { try { return sha1(fs.readFileSync(abs)); } catch { return null; } })();
      if (onDisk !== h) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, this.blobs.get(h));
      }
    }
    return { status: 0, stdout: `Merge made by the 'ort' strategy.\n`, stderr: "" };
  }

  mergeBase(a, b) {
    const ancestorsOf = (h) => {
      const seen = new Set();
      const stack = [h];
      while (stack.length) {
        const c = this.commits.get(stack.pop());
        if (!c) continue;
        seen.add(c.hash);
        for (const p of c.parents) stack.push(p);
      }
      return seen;
    };
    const aAnc = ancestorsOf(a);
    const queue = [b];
    const seen = new Set();
    while (queue.length) {
      const h = queue.shift();
      if (aAnc.has(h)) return h;
      const c = this.commits.get(h);
      if (!c || seen.has(h)) continue;
      seen.add(h);
      queue.push(...c.parents);
    }
    throw new Error(`fake git: 找不到合并基：${a} ${b}`);
  }

  cmdRevParse(tail) {
    if (tail[0] === "HEAD" && tail.length === 1) {
      const head = this.headHash();
      if (!head) return { status: 128, stdout: "", stderr: "fatal: ambiguous argument 'HEAD': unknown revision\n" };
      return { status: 0, stdout: `${head}\n`, stderr: "" };
    }
    if (tail[0] === "--abbrev-ref" && tail[1] === "HEAD") {
      return { status: 0, stdout: `${this.headBranch}\n`, stderr: "" };
    }
    throw new Error(`fake git: rev-parse 不支持的参数：${JSON.stringify(tail)}`);
  }

  /** branch --show-current：当前分支名；运行目录按分支归档，门禁启动靠它解析运行身份。
   *  替身没有 detached HEAD 状态（该场景由真实 git 的 fixture 承担） */
  cmdBranchShowCurrent(tail) {
    if (tail.length !== 1 || tail[0] !== "--show-current") {
      throw new Error(`fake git: branch 只支持 --show-current：${JSON.stringify(tail)}`);
    }
    return { status: 0, stdout: this.headBranch ? `${this.headBranch}\n` : "\n", stderr: "" };
  }

  cmdDiff(tail) {
    if (tail[0] === "--quiet" && tail.length === 1) {
      throw new Error("fake git: diff --quiet 不建模（真实仓的 case 命令走真 git；替身出现该调用说明接线错了）");
    }
    if (tail[0] === "--name-only" && tail.length === 3) {
      const a = this.resolveCommit(tail[1]);
      const b = this.resolveCommit(tail[2]);
      return { status: 0, stdout: treeDiff(this.commits.get(a).tree, this.commits.get(b).tree).map((p) => `${p}\n`).join(""), stderr: "" };
    }
    throw new Error(`fake git: diff 不支持的参数：${JSON.stringify(tail)}`);
  }

  resolveCommit(ref) {
    const m = /^(.+)\^1$/.exec(ref);
    const base = m ? m[1] : ref;
    const hash = base === "HEAD" ? this.headHash() : base;
    if (!this.commits.has(hash)) throw new Error(`fake git: 未知 revision：${JSON.stringify(ref)}`);
    return hash;
  }

  cmdLog(tail) {
    let firstParent = false;
    let noMerges = false;
    let mergesOnly = false;
    let nameOnly = false;
    let diffMergesFirstParent = false;
    let format = null;
    let range = null;
    for (const a of tail) {
      if (a === "--first-parent") { firstParent = true; continue; }
      if (a === "--no-merges") { noMerges = true; continue; }
      if (a === "--merges") { mergesOnly = true; continue; }
      if (a === "--name-only") { nameOnly = true; continue; }
      if (a === "--diff-merges=first-parent") { diffMergesFirstParent = true; continue; }
      if (a.startsWith("--format=")) { format = a.slice("--format=".length); continue; }
      if (/^[0-9a-f]{40}\.\.HEAD$/.test(a) || /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/.test(a)) { range = a; continue; }
      throw new Error(`fake git: log 不支持的参数：${JSON.stringify(a)}（argv：${JSON.stringify(tail)}）`);
    }
    if (format === null || range === null || (noMerges && mergesOnly)) {
      throw new Error(`fake git: log 形态不完整（format/range 必须齐备）：${JSON.stringify(tail)}`);
    }
    const [start, end] = range.split("..");
    const walk = firstParent ? firstParentWalk(this, start, end || "HEAD") : this.ancestorWalk(start, end || "HEAD");
    const lines = [];
    for (const c of walk) {
      const isMerge = c.parents.length > 1;
      if (isMerge && noMerges) continue;
      if (!isMerge && mergesOnly) continue;
      if (format !== "") {
        if (format === "COMMIT %H %P %s") lines.push(`COMMIT ${c.hash} ${c.parents.join(" ")} ${c.subject}`);
        else if (format === "%H %s") lines.push(`${c.hash} ${c.subject}`);
        else throw new Error(`fake git: 不支持的 log format：${JSON.stringify(format)}`);
        // 真实 git：非空 format 带 --name-only 时，format 行与文件清单之间有一行空行（实测形态）
        if (nameOnly) lines.push("");
      }
      if (!nameOnly) continue;
      // merge 提交的文件清单只在显式 --diff-merges=first-parent 时给（与真实 git 的旗标语义一致）
      if (isMerge && !diffMergesFirstParent) continue;
      const parentTree = c.parents[0] ? this.commits.get(c.parents[0]).tree : new Map();
      for (const p of treeDiff(parentTree, c.tree)) lines.push(p);
    }
    return { status: 0, stdout: lines.map((l) => `${l}\n`).join(""), stderr: "" };
  }

  /** 非 first-parent 形态（旧 git 回退的 log --merges）的全祖先遍历：end 可达而 start 不可达的提交 */
  ancestorWalk(start, end) {
    if (end === "HEAD") end = this.headHash();
    const ancestorsOf = (h) => {
      const seen = new Set();
      const stack = [h];
      while (stack.length) {
        const c = this.commits.get(stack.pop());
        if (!c || seen.has(c.hash)) continue;
        seen.add(c.hash);
        for (const p of c.parents) stack.push(p);
      }
      return seen;
    };
    const excluded = ancestorsOf(start);
    const included = ancestorsOf(end);
    // 真实 git 按提交时间倒序；fixtures 里提交按时间顺序构造，按发现序的逆序近似（新提交先发现）
    const discovered = [];
    const stack = [end];
    const seen = new Set();
    while (stack.length) {
      const c = this.commits.get(stack.pop());
      if (!c || seen.has(c.hash)) continue;
      seen.add(c.hash);
      if (!excluded.has(c.hash) && included.has(c.hash)) discovered.push(c);
      for (const p of c.parents) stack.push(p);
    }
    return discovered.reverse().filter((c) => !excluded.has(c.hash));
  }

  cmdStatus(tail) {
    let porcelainV1 = false;
    let porcelainV2 = false;
    let branch = false;
    let untrackedAll = false;
    for (const a of tail) {
      if (a === "--porcelain") { porcelainV1 = true; continue; }
      if (a === "--porcelain=v2") { porcelainV2 = true; continue; }
      if (a === "--branch") { branch = true; continue; }
      if (a === "--untracked-files=all") { untrackedAll = true; continue; }
      throw new Error(`fake git: status 不支持的参数：${JSON.stringify(a)}（argv：${JSON.stringify(tail)}）`);
    }
    if (!porcelainV1 && !porcelainV2) throw new Error(`fake git: status 需要 --porcelain：${JSON.stringify(tail)}`);

    const head = this.headHash();
    const headTree = head ? this.commits.get(head).tree : new Map();
    const index = this.index;
    const worktree = this.worktreeMap();

    // 三方比对：HEAD 树 / index / 工作区。tracked = index ∪ HEAD 树键（提交后 index == HEAD 树）
    const entries = [];
    const paths = [...new Set([...headTree.keys(), ...index.keys(), ...worktree.keys()])].sort();
    for (const p of paths) {
      const inHead = headTree.has(p);
      const inIndex = index.has(p);
      const inWork = worktree.has(p);
      if (!inHead && !inIndex && inWork) { entries.push({ path: p, x: "?", y: "?", untracked: true }); continue; }
      if (!inWork && !inIndex) { /* HEAD 有、index 与工作区都没有：已提交删除，无行 */ continue; }
      const x = !inHead && inIndex ? "A" : (inHead && !inIndex ? "D" : (inIndex && headTree.get(p) !== index.get(p) ? "M" : " "));
      const y = !inWork && inIndex ? "D" : (inWork && (!inIndex || worktree.get(p) !== index.get(p)) ? "M" : " ");
      if (x === " " && y === " ") continue;
      entries.push({ path: p, x, y, untracked: false });
    }

    const untrackedMark = porcelainV2 ? "? " : "?? ";
    const lines = [];
    if (porcelainV2 && branch) {
      lines.push(`# branch.oid ${head ?? "(initial)"}`);
      lines.push(`# branch.head ${this.headBranch}`);
    }
    // 普通口径折叠全未跟踪目录（目录树内没有任何 tracked 文件时输出 ?? dir/ 一次，位置按目录路径排序）
    const collapse = !untrackedAll;
    const emittedDirs = new Set();
    for (const e of entries) {
      if (!e.untracked) { lines.push(this.statusLine(e, porcelainV2, headTree, index)); continue; }
      if (!collapse) { lines.push(`${untrackedMark}${e.path}`); continue; }
      let top = null;
      const segs = e.path.split("/").slice(0, -1);
      for (let i = segs.length; i >= 1; i--) {
        const d = segs.slice(0, i).join("/");
        const hasTracked = [...headTree.keys(), ...index.keys()].some((k) => k === d || k.startsWith(`${d}/`));
        if (hasTracked) break;
        top = d;
      }
      if (top === null) { lines.push(`${untrackedMark}${e.path}`); continue; }
      if (!emittedDirs.has(top)) { emittedDirs.add(top); lines.push(`${untrackedMark}${top}/`); }
    }
    return { status: 0, stdout: lines.map((l) => `${l}\n`).join(""), stderr: "" };
  }

  statusLine(e, v2, headTree, index) {
    const path = e.path;
    if (!v2) return `${e.x}${e.y} ${path}`;
    // porcelain v2 的未变一侧用「.」占位（不是空格）：字段按空格切分，XY 必须是两个非空字符
    const dot = (c) => (c === " " ? "." : c);
    const hH = headTree.get(path) ?? ZERO_HASH;
    const hI = index.get(path) ?? ZERO_HASH;
    return `1 ${dot(e.x)}${dot(e.y)} N... 100644 100644 100644 ${hH} ${hI} ${path}`;
  }
}

export default FakeGit;
