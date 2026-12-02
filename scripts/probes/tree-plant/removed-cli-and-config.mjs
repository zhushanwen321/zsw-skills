// P3 删除旧入口：chain/upstream/designApproved 作为未知键报错；leaf/harvest 拒绝并给新用法；
// usage/explain 只列 root/trunk/branch/prune/finish/status/explain。
import fs from "node:fs";
import path from "node:path";
import {
  checkEq, checkMatch, checkNoMatch, makeFixture, rmFixture, runCli, probeMain,
  runDirOf,
} from "./helpers.mjs";

const LEGAL_KEYS = "合法键：testCommand、typecheckCommand、ignoreChangedPaths、subagentRoles、caseConcurrency、caseTimeoutMs、testTimeoutMs、evidenceRoots、caseRunner";

probeMain("P3", async () => {
  // —— 旧配置键按未知键报错并列出合法键，不静默忽略
  for (const [key, value] of [["chain", "x"], ["upstream", "y"], ["designApproved", true]]) {
    const dir = makeFixture({ config: { [key]: value } });
    try {
      const r = runCli(dir, ["root"]);
      checkEq(r.status, 1, `旧配置键 ${key} 应使 root 非零`);
      const out = r.stdout + r.stderr;
      checkMatch(out, new RegExp(`存在无法识别的配置键：${key}`), `点名旧键 ${key}`);
      checkEq(out.includes(LEGAL_KEYS), true, `应列出全部合法键（输出：${out.slice(0, 300)}）`);
      checkEq(fs.existsSync(path.join(runDirOf(dir), "run", "root.json")), false, "拒绝时不写记录");
    } finally {
      rmFixture(dir);
    }
  }

  // —— leaf/harvest 拒绝并给新用法（finish）
  for (const gone of ["leaf", "harvest"]) {
    const dir = makeFixture();
    try {
      const r = runCli(dir, [gone]);
      checkEq(r.status === 0, false, `${gone} 应返回非零`);
      const out = r.stdout + r.stderr;
      checkMatch(out, new RegExp(`子命令「${gone}」已删除`), `点名已删除命令 ${gone}`);
      checkMatch(out, /统一用 finish 终裁/, "说明新终裁");
      checkMatch(out, /tree-plant\.mjs --run <运行名> finish/, "给出新用法命令");
      // explain 也不再收已删除命令
      const ex = runCli(dir, ["explain", gone]);
      checkEq(ex.status, 1, `explain ${gone} 应拒绝`);
      checkMatch(ex.stdout + ex.stderr, new RegExp(`explain 没有命令「${gone}」的契约`), `explain 点名 ${gone} 无契约`);
    } finally {
      rmFixture(dir);
    }
  }

  // —— usage 只列七类命令，不出现已删除命令
  const dir = makeFixture();
  try {
    const usage = runCli(dir, ["no-such-command"]);
    checkEq(usage.status, 2, "未知命令退出码 2");
    const out = usage.stdout + usage.stderr;
    checkMatch(out, /用法：tree-plant\.mjs --run <运行名> <root\|trunk\|branch\|prune\|finish\|status\|explain>/, "usage 行只列七类命令");
    checkNoMatch(out, /leaf|harvest/, "usage 不再出现已删除命令");
    // 五道 gate 的契约逐一在场；status/explain 作为命令本身可调用
    for (const gate of ["root", "trunk", "branch", "prune", "finish"]) {
      const ex = runCli(dir, ["explain", gate]);
      checkEq(ex.status, 0, `explain ${gate} 应可用`);
      checkMatch(ex.stdout, new RegExp(`# ${gate} 门禁契约`), `explain ${gate} 输出契约`);
      checkNoMatch(ex.stdout, /leaf|harvest/, `explain ${gate} 契约不提已删除命令`);
    }
    const st = runCli(dir, ["status"]);
    checkEq(st.status, 0, "status 只读命令可用");
  } finally {
    rmFixture(dir);
  }
});
