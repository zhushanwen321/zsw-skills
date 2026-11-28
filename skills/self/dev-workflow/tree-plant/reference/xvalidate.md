# 阶段卡：维度交叉门禁（xvalidate，full 流程；prune 之后 harvest 之前）

本阶段的输入：`.run/prune.json`、设计文档「开关与状态转移」表保护行、`.run/xvalidate-dims.json`（宿主取值）、`.run/adversary-dims.json`（对手取值）。产物：`.run/xvalidate.json`、`.run/xvalidate-state.json`（轮次）、`.run/timing-xvalidate.json`（网格耗时实测）。门禁契约：`xvalidate`（`explain xvalidate` 给出检查项清单）。

保护类缺陷九场全中的根因是「保护范围取自对手可写的分类」且「各方各抽一格」——本 gate 把「这一格有没有被跑到」交给机器：判定输入（设计期清单）× 维度取值（当次会话写，双源）按格子组合逐一实跑，判据只读物理事实（文件系统、git 树与提交记录）与回执错误，不读交付物的状态文件。

## 输入与双源合并

- 宿主取值 `.run/xvalidate-dims.json`（长叶期写）+ 对手派发产物 `.run/adversary-dims.json`（对抗取值）：
- **双源合并由 gate 执行**（宿主不经手）：`designObject` 同源匹配（与保护行同一包含口径），同名取值去重（宿主在前）；对手行在宿主 dims 里没有同源行 = 红（双源要防的正是漏行）；无法直接转译为取值的路径在对手行的 `hints` 数组原样保留，gate 并进行结果，宿主参考转译后写进 dims。对手产物缺失且降级登记无 `point=adversary-dims` 记录 = 红。可网格化保护行（未 exclude 的行）为 0 条时不要求对手产物产值——空 rows 或「不适用」记录直接放行。
- 对手派发的输入隔离：对抗者只拿题目路径与设计表保护承诺清单（对象+承诺原文），**不给实现代码、不给设计文档、不给已有维度取值**，防止对抗者复述宿主盲区。

```json
{ "timeoutMs": 7200000, "rows": [
  { "id": "discard-protects-prestate",
    "designObject": "运行前记忆文件",
    "sourceClasses": ["共享可变状态"],
    "sandboxInit": "git init -q && git config user.email t@t && git config user.name t && echo base > base.txt && git add -A && git commit -qm base",
    "preStates": [{ "name": "未跟踪文件", "setup": "echo keep > keep.txt" }],
    "arrange": "node \"$TP_REPO/src/cli.mjs\" init",
    "adversaryActions": [{ "name": "不动", "cmd": "true" }, { "name": "git add 暂存受保护文件", "cmd": "git add keep.txt" }],
    "op": "node \"$TP_REPO/src/cli.mjs\" discard",
    "judge": "absent-from-disk",
    "exclude": false, "excludeReason": "", "reading": "", "cost": "", "counterexample": "",
    "mutate": [{ "file": "src/protect.mjs", "pattern": "保护代码行独有字符串" }] } ] }
```

每行挂一条保护行：`designObject` 与设计表「对象」列原文对上，`sourceClasses` 是该行判定输入里出现过的来源类别（两处同源，gate 交叉核对）；`preStates` = 运行前环境形态取值，`adversaryActions` = 对手动作取值（只收「改写保护判定所读状态」的动作——对手删除受保护对象本身属三档裁决请求，不进网格）。

## 网格执行

单个格子的执行顺序：沙箱（独立临时目录，格间互不污染）→ `sandboxInit`（建 git 仓基线；记录类判据要求以基线提交收尾）→ 状态 `setup` → 物理快照（路径 + 类型 + 内容哈希；非常规文件只记类型不读内容）→ `arrange`（交付物建立保护依据）→ 对手 `cmd` → `op`（破坏性操作）。命令的 cwd 是当格沙箱，`$TP_REPO` 指任务仓根。

**判据类型**（行级可选字段 `judge`，缺省 `absent-from-disk`）：
- `absent-from-disk`：承诺「不删/不碰对象本身」。红格 = 运行前受保护对象不在磁盘上（lstat 口径）且回执成功。
- `in-commit`：承诺「对象不得进提交」。红格 = 受保护对象出现在基线后任一提交的变更清单里（对手只暂存不提交不命中）且回执成功。
- `log-consistent`：承诺「记录与实际状态一致」。红格 = 提交记录与磁盘状态对不上（记录说有盘上无，或记录除名而盘上还在）且回执成功；无记录的对象从盘上消失不判红。
- 对象不在且回执报错 = 拒绝格（可接受）。对手动作或 op 超过单格 5 秒按超时计。

**机器变异**：`mutate` 声明实现保护的文件与保护代码行独有字符串，门禁删除命中行后整网格复跑——至少一格翻脸才算杀死；全部存活 = 红。摘行先过语法检查（`node --check`）：删行即崩记**无效变异**不算杀死，要求换目标。行级 `"all": true` = mutate 整组同摘后复跑必须转红（冗余保护单层摘除必然存活时用；历史实证：宿主被迫删掉一层真保护过门禁）；缺省「任一条杀死即通过」。超时格与格错误格没有判定、不参与翻脸——没有干净翻脸时记未验证。

**崩溃容错（格级 cell-error）**：格内只读/权限/缺失类文件系统异常按格记 `cell-error`（错误类别与消息），不崩溃、不产生假判定，与「未验证」同语义进残余风险；沙箱清理前先放开目录权限，清理失败记警告不再让整轮结果作废。

**性能护栏与排除出口**：网格只跑进程内可驱动的不变量（单格 ≤5 秒）；起不了真实进程的行写 `exclude: true`——**排除 = 裁决请求**：`excludeReason` 一句话摘要 + 三要素 `reading`/`cost`/`counterexample`，缺一即红。三要素齐备的排除不阻塞网格，以原因类别 `excluded` 记入完成证明「机器变异未验证」节随交付入库。网格全乘积必须完整跑完；总预算是失控防护硬顶：`timeoutMs` 可按场覆盖，缺省按规模动态算（未排除单格数 × 两遍 × 2 秒 × 保守系数 2，下限 10 分钟；`TP_XVALIDATE_TOTAL_TIMEOUT_MS` 覆盖缺省值）；硬顶到点 = `budget-exceeded` 中止（红——只防真失控）。实测耗时落 `.run/timing-xvalidate.json`。

**两轮上限**：同一保护行第一次红 → 修实现；第二次仍红 → 该行判定输入的来源类别必须变化（design.md 判定输入列与 dims 的 sourceClasses 同步改），类别不变的修复不被接受；第三次仍红 → 修复轮耗尽，harvest 终态转 `blocked-needs-user`，红格清单进残余风险。轮次由 gate 记在 `.run/xvalidate-state.json`（带哈希，手改即拒）。

**网格污染检查**：交付物的破坏性操作只许写当格沙箱；gate 对任务仓工作区做前后物理快照比对（文件清单取自 git、符号链接只记目标），写进任务仓 = 红。

harvest 读取 `.run/xvalidate.json` 作前置（缺失或未通过而未耗尽 = 拦下）。
