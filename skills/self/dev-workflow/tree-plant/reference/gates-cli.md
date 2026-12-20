# 阶段卡：门禁与 CLI（命令、配置、交付目录、重跑纪律）

在任务仓根目录运行。全部产物存任务仓外的交付目录 `~/.tree-plant/<仓库目录名>/<分支名>/<slug>-<日期>/`（`TP_HOME` 改基址）；跨交付批次的活跃登记落在 `<TP_HOME>/active/`，不属任何单个交付目录。每个写命令：跑该阶段检查 → 写交付目录 `run/` 下 `<阶段>.json`（内嵌内容哈希，手改即被后续命令拒绝）→ 失败时给出可操作的修复提示、另把全部失败项写 `run/<阶段>.problems.json` 并在结论行之后逐项完整打印。

```
node ~/.agents/skills/tree-plant/cli/gate.mjs --run <交付名> <root|trunk|branch|prune|finish|status|explain> [--name <关联层标签>]
# 或 --run-dir <交付目录绝对路径> 直指交付目录（测试与编排形态）；--cwd <路径> 指定任务仓根
```

退出码：通过 0、门禁失败 1（读 `run/<阶段>.problems.json` 修任务仓）、用法错误或门禁内部错误 2（两者都不是任务仓问题，不进重跑循环；内部错误 stderr 首行标「内部错误」并带堆栈，用法错误首行是「用法：」；已删除的旧子命令同样按用法错误拒绝）。`--run <交付名>`（或环境变量 `TP_RUN`）必填，缺省拒绝启动；交付名 slug 化后作交付目录路径段（非字母数字字符转连字符，上限 96 字符），同名沿用最近的 `<slug>-<日期>` 目录（跨日继续同一次任务）。

启动前置（每道命令）：任务仓必须是 git 仓库且不在 detached HEAD；交付目录 `run/` 有 `ABORTED` 标记 = 拒跑（每道门禁的记录写盘前还会复查一次，中止后不再产生新证据）。

同一 worktree 单活跃交付（只由 `root` 前置强制）：登记文件 `<TP_HOME>/active/<任务仓根 realpath 哈希前 16 位>.json`，内容 `{ repoDir, runDir, branch, rootedAt }`；登记指向的别的交付目录有 `run/root.json` 且无 `run/finish.json` = 活跃 → 新 `root` 红（提示含该交付目录、登记文件路径与删除动作）；登记指向本交付批次、目录已不存在或已 finish = 不活跃，可覆盖。`root` 通过时先写登记再建基线（写不进整体红）；`finish` 收尾删本交付批次的登记（`delivered` 与 `blocked-needs-user` 两种终态都算收尾）；登记不可读、损坏或形态不符 = 红（损坏不冒充缺失，读不到就不放行）；`status` 打印登记行（本交付批次 / 别的交付批次 / 无）。并行任务走不同 worktree。

## 七命令

- `root`：同一 worktree 单活跃交付（已有活跃交付红）、规格目录两文件可加载（loadSpec + schema 校验）、层覆盖核对、lockedGlobs/testGlobs 每条命中 ≥1、G12 登记顺序（trunk 行先行）、E10 档位判定（specVersion/flowTier 必填 + 六阈值校验，只升不降）、放行口径预检（每 case 须有上限与硬超时依据）、总耗时预估（超上限/不可判定红）、设计期慢测试攻击核对（超阈值 case 无有效豁免即入队列，队列非空红；伴生清单 `run/reviews/slow-attack.json` 条目在场、判定支持、指纹与登记一致，叙述 md 判定行与清单同值；通过时从清单回写 `run/exemptions.json`）、骨架哈希基线冻结（lockedGlobs + 规格两文件 sha256）、测试注册基线（testGlobs sha256）、注释基线快照（非 js/ts 扩展名登记进记录的 `limitations[]`，出声不拦截）、E9 事实核查登记（`run/evidence/env-inventory.json` 两行、`run/evidence/assumptions.json` 推断 / 虚构两类，可选——缺失出声、在场核形态、损坏红）、intent.json 在场与指纹、生成三视图（run/views/）、范围核对（改动 ⊆ 任务根 ∪ 规格目录，禁改路径零触碰；节点声明 writes 时改动文件须有节点认领）、D1 节点攻击伴生清单核对（`run/goal-attack-d1.json` 集合对表 + quote 逐字对照；叙述 md 只核判定行且须与 JSON verdict 同值；含降级登记）、subagentRoles.deepReview 必配。`layers.mjs` 未声明 `goals` / `exclusions` 时出声（视图按未声明渲染）。红 root 不刷新任何基线也不写活跃登记；首次通过记录 baseCommit（重跑不前移）与 `skillVersion`、`limitations[]`，通过时写活跃交付登记。
- `trunk`：root 记录当前有效（哈希）、骨架冻结复检、intent 指纹复检、注释基线比对（新增/改写解释性注释报红；基线注释被删、新增指令注释只出声）、测试修订登记核对、技能版本漂移出声、trunk 关联 case 全跑（双口径记账 + 预期判据）、testCommand 测试套件 + typecheckCommand（配置时）、层末静态核对（notImplemented 出声、节点关联单测在场）、范围核对。core 档位由 trunk 兜底重核 D1 攻击记录；core 档位 trunk 不通过时固定打印「升级评估」行（根因是实现困难 → `flowTier` 改成 `"full"` 并重跑 root，只升不降；根因是核错契约 → 补核后重跑 trunk 维持 core；full 不打印）。
- `branch --name <关联层标签>`：trunk 记录当前有效、该标签的 case 全跑、relatedTestCommand（未配置红；"none" 显式豁免；`{changed}`/`{baseCommit}` 占位展开、零改动短路）、基线复检与范围核对（同 trunk）。
- `prune`：仅 full；全部枝提交（任务根内工作区干净）、基线复检、`run/prune-findings.json` 在场与形态、`run/reviews/` 攻击记录在场 + 逐文件 sha256 指纹、复审记录 `run/re-review.md` 在场（进指纹）、prune-attacks 结构化清单与 findings 对表（发现不得消失、severity 不得改写）、慢测试豁免指纹核对（失效出声，finish 终裁）、pruneInputHash 计算。攻击编排归宿主，壳只核对记录。
- `finish`：root 前置（core 与 full 都要）；交付配置的 `flowTier` 与 root 记录的 `flow` 不一致 = 红；full 另需 prune 当前有效（pruneInputHash 复核）。notImplemented 拦、测试套件与类型检查重跑、全部 case 按阶段重跑（trunk 先行、旧记录不沿用）、双口径上限判定（单条三关 + 整套墙钟关）、慢测试豁免有效性核对（伴生清单条目在场、判定支持、指纹与登记一致，叙述 md 判定行与清单同值，队列未清空红）、预估 vs 实测对比（不可判定红、超支只出明细）、E9 事实核查登记核对与进报告（缺失出声、在场核形态、损坏红；未核实风险原样带出，环境盘点与论据分类进 `report.evidence`）、范围与清洁度（入口时 + 终态前各一次）、D1 与 finish 节点攻击记录核对、完成证明 = finish.json（delivered 与 blocked-needs-user 两种终态都清理本交付批次的活跃登记）。
- `status`：只读（不创建目录、不写任何文件）——列出各阶段记录的通过状态、哈希完整性、骨架基线与 intent 漂移、HEAD 前移提示、活跃交付登记行（本交付批次 / 别的交付批次 <交付目录> / 无；登记问题原样打印）、下一步命令建议；`--render` 从 run/finish.json 渲染完成证明视图到 stdout。
- `explain <命令>`：只读打印该命令的检查项清单、输入、产物与常见失败——不必读源码就知道查什么。

流程链：full = root → trunk → branch×N → prune → finish；core = root → trunk → finish。

## 交付配置（交付目录下的 tree-plant.json）

合法键全集（无法识别的键立即报错并列出全部合法键，不静默忽略）：

| 键 | 取值 | 缺省 | 说明 |
|---|---|---|---|
| `specVersion` | 整数，本版只接受 1 | 必填 | 规格版本声明；缺失或不受支持 root 红 |
| `flowTier` | `"core"` / `"full"` | 必填 | 档位显式声明；声明 core 但六阈值任一命中 root 红不自动升级；只升不降 |
| `specDir` | 任务仓相对路径 | `"spec"` | 规格目录；不得位于 test/tests/__tests__ 扫描目录内 |
| `slowTestThresholdMs` | >0 数字 | 500 | 慢测试审查阈值 |
| `suiteWallLimitMs` | 正整数 | 未配置 = 整套墙钟关不启用（报告注明） | 全部 case 墙钟合计上限 |
| `testCommand` | shell 命令 | 缺省读 package.json `scripts.test` | 全量单测口径；两处都没有测试套件关红 |
| `typecheckCommand` | shell 命令 | 无（不跑） | 配置时 trunk/finish 跑 |
| `subagentRoles` | 对象 | 必填 | `deepReview` 必配（未配 root 红） |
| `caseConcurrency` | ≥1 整数或 `"auto"` | 1（串行） | case 并发度；auto 取 3 |
| `caseTimeoutMs` | 正整数毫秒 | 300000 | 单条 case 缺省超时 |
| `testTimeoutMs` | 正整数毫秒 | 回落 caseTimeoutMs | 测试套件与类型检查超时 |
| `session` | `{ "id", "cmd" }`，cmd 含 `{id}` 占位 | 未登记 | 仅宿主导出 intent 快照时用（见 `reference/ground.md` 导出片段）；门禁只做形态校验，不执行 cmd、不做会话消息对账 |
| `relatedTestCommand` | shell 命令或 `"none"` | 未配置 = branch 红 | 改动相关单测；`{changed}`/`{baseCommit}` 占位、零改动短路 |
| `ignoreChangedPaths` | 字符串数组 | 空 | 清洁度过滤（gitignore 风格模式） |
| `evidenceRoots` | — | — | **配置即红**（7.0 门禁不读该键）：从交付配置删除该键；跨仓证据写进骨架注释的 why 并在 `run/evidence/unverified-risks.json` 登记未核实项 |
| `caseRunner` | 非空字符串 shell 命令 | 未配置 = 内置并发池 | 整站委托：调用形态、in/out 契约与退出码见下「caseRunner 整站委托」；`caseConcurrency` 显式配成 ≠1 时冲突红（删掉该键或写成 1） |

## caseRunner 整站委托

- 调用形态：`<caseRunner> --cases <in.json> --out <out.json>`（经 `sh -c`，cwd = 任务仓根）；整站总超时 = 各 case 超时之和（单条缺省取 `超时` → `caseTimeoutMs` → 300000）。
- `run/case-runner-<阶段标签>-in.json`（数组，每项 `{ id, cmd, verdicts, prereqs, exclusive }`；`verdicts` = `预期` 按分号拆开的判据数组，未写 `预期` 为 `["exit:0"]`）→ 先删残留 `-out.json` 再调运行器；跑完两个临时文件都删（运行器没写新 `out.json` 时不得误读旧结果判绿）。
- `-out.json` 两形态：数组（逐案行，无并发记录）或 `{ concurrency, cases }`；逐案行 `{ id, exit, ms, cpuMs?, stdout }`。判据判定留在门禁侧（对 `exit` 与 `stdout` 跑 `预期` 判据），不采信运行器自报通过。
- 退出码契约：`0` 全部通过；`1` 有案失败（`out.json` 仍写出，逐案按判据判）；`2` 运行器环境故障（站级红，带 stderr 尾部）；`4` 运行器报 `GATE-BUDGET-EXCEEDED <秒>`（站级红）；其他非 0/1 且无结果文件 = 调用失败（站级红，带 stderr 尾部与总超时提示）。
- 记账：运行器未回报的 case、前置未通过或前置悬空的 case 按未执行记失败（前置未过不采信运行器回报，迭代到不动点覆盖前置链）；`timing` 行与其他路径同形 `{ id, ms, cpuMs, run: "main", alone: true }`（未执行行 `ms: 0`、`cpuMs: "unknown"` 并带 `cpuNote`）。
- 并发记录透传：`concurrency` = `{ mode: "runner", cap: 1, ...运行器回报的 concurrency }`（无并发记录时回落 `{ mode: "runner", cap: 1 }`），按阶段标签写进 trunk / branch / finish 记录的 `concurrency` 字段；`timing-<阶段>.json` 另带 `runner: [{ label, ms, cpuMs, exit, timedOut }]`（运行器自身双口径与退出码）。

## 交付目录布局

```
~/.tree-plant/<仓目录名>/<分支名>/<slug>-<日期>/
├── tree-plant.json              交付配置
└── run/
    ├── intent.json              用户意图快照（只读；手工编辑后重新导出覆盖并登记差异）
    ├── views/                   scope.md / cases.md / flow.md（程序生成，只读）
    ├── reviews/                 攻击记录（slow-attack.json 慢测试攻击伴生清单 + slow-attack.md 叙述，每 case 一行判定；豁免证据链接指向 slow-attack.md）
    ├── evidence/                env-inventory.json（环境盘点两行）、assumptions.json（论据分类：推断 / 虚构）、unverified-risks.json（未核实风险）与原始证据
    ├── prune-attacks/<组>.json  修剪攻击结构化清单（与 prune-findings.json 对表）
    ├── goal-attack-<node>.md    目标攻击叙述报告（人读；门禁只核判定行，须与伴生清单 verdict 同值）
    ├── goal-attack-<node>.json  目标攻击伴生清单（messages 逐字引用 + verdict，门禁对账的唯一依据）
    ├── goal-attack-degraded.json   攻击降级登记（[{node, reason}]）
    ├── comment-baseline.json    解释性注释基线（内嵌内容哈希，手改即拒）
    ├── test-revisions.json      测试修订登记（修订者/原因/关联设计问题）
    ├── exemptions.json          慢测试豁免指纹快照（root 通过时从 slow-attack.json 回写，宿主不写）
    ├── prune-findings.json      修剪发现（full；零发现写 []）
    ├── re-review.md             定向复审记录（full；人读，进 pruneInputHash）
    ├── <阶段>.json              门禁权威状态（内嵌内容哈希，手改即拒）
    ├── <阶段>.problems.json     最近一轮红项清单
    ├── timing-<阶段>.json / timing-history.jsonl   墙钟 + CPU 双口径耗时
    └── delivery.md              仅 blocked-needs-user 时落盘（红项内嵌的未通过结果文件）
```

跨交付批次登记（不属任何交付目录）：`<TP_HOME>/active/<任务仓根 realpath 哈希前 16 位>.json`，内容 `{ repoDir, runDir, branch, rootedAt }`——`root` 通过时写，`finish` 收尾时删（见「启动前置」）。

## 耗时记录（timing 双口径）

- `run/timing-<阶段>.json`：`{ phase, generatedAt, caseMs: [...] }`；`caseMs` 每行 `{ id, ms, cpuMs, cpuNote? }`——`ms` 是墙钟毫秒，`cpuMs` 是 CPU 毫秒或字面值 `"unknown"`（孤儿残留、超时终止、解析失败都记 unknown，不默认合格）；`cpuNote` 在场时说明记 unknown 的原因。
- `run/timing-history.jsonl`：每轮门禁追加一行 `{ phase, pass, generatedAt, totalMs, caseCount, flow, cpuTotalMs, cpuUnknownCount }`——覆盖状态与追加流水分工。
- 单条命令的返回上界 = 超时 + SIGTERM 宽限 2 秒 + exit 后流 EOF 宽限（缺省 500ms，环境变量 `TP_GRACE_MS` 覆盖）；`TP_GRACE_MS` 非正整数在首条命令前红出声，不静默回落缺省值。
- `caseRunner` 模式的 `timing-<阶段>.json` 另带 `runner: [{ label, ms, cpuMs, exit, timedOut }]`，逐案行带 `run: "main"`、`alone: true`。

## finish.json 与完成证明

`run/finish.json` 是唯一权威完成记录，关键字段：

- `terminal`：`"delivered"` / `"blocked-needs-user"`——唯一判定位；`pass` 由它派生（兼容读点保留）。
- `checks[]`：本轮全部红项（空数组 = 通过）。
- `report`：内嵌判定报告——逐 case 三关结果、慢测试攻击三态（队列/失效豁免/有效豁免）、预估结果与预估 vs 实测对比、未核实风险、事实核查记录（`evidence`：环境盘点逐行、论据 推断 / 虚构 计数与行）、limitations（含 root 期注释基线限制原样带出）、累计计数、报告层红项与口径注记；不含时间戳等非确定值。
- `inputs[]`：本次判定消费的每份 run 记录（文件名 + sha256）：`run/root.json`、`run/prune.json`（full）、`run/prune-findings.json`、`run/re-review.md`（full）、`run/exemptions.json`、`run/evidence/env-inventory.json`、`run/evidence/assumptions.json`、`run/evidence/unverified-risks.json`、`run/intent.json`、`run/goal-attack-d1.json`、`run/goal-attack-finish.json`（full）——在场者逐件计入。
- `goalAttack`：`{ d1, finish, d1Coverage? }`——节点攻击状态 `record` / `degraded` / `missing`（core 的 finish 节点为 `not-required`）；`d1Coverage` = `{ expected, covered }`（d1 伴生清单对账覆盖数）。
- `concurrency`：caseRunner 模式下按阶段标签透传运行器回报的并发记录（如 `{ trunk: { mode: "pool", cap: 4 } }`）；未用 caseRunner 无此字段。
- `hash`：内嵌内容哈希，手改即被后续命令拒绝。

终态两值的行为：delivered 时**不落盘任何 md**（残留的 run/delivery.md 被删除），人读视图 `status --render` 按需渲染 stdout——渲染输入 = 这份 finish.json，同一份记录渲染结果确定（不含时间戳）；finish 重跑会刷新实测数字，那是新记录不是新渲染。blocked-needs-user 时另落 `run/delivery.md`——红项内嵌的未通过结果文件，不是完成证明，处理后重跑 finish 刷新。

完成证明视图标题两行：delivered 渲染为「完成证明视图（由 run/finish.json 渲染；同一记录渲染结果确定，finish 重跑会刷新实测数字）」，blocked 渲染为「交付终态（由 run/finish.json 渲染；终态 blocked-needs-user，处理后重跑 finish 刷新记录）」。两态视图节序列相同：判定摘要 → 逐 case 结果（三关判定）→ 慢测试攻击（队列 / 失效豁免 / 有效豁免）→ 预估 vs 实测 → 未核实风险 → 事实核查记录（E9）→ limitations → 累计计数；blocked 额外多出「红项清单」一节。「事实核查记录（E9）」节的数据只取 finish.json 的 `report.evidence`（不直读 `run/evidence/*.json`——`status --render` 从 finish.json 重渲染才确定）：环境盘点逐行、两类计数、虚构行逐条带处置、推断行列 id。

## 变更恢复顺序

| 变化了什么 | 恢复顺序 |
|---|---|
| 规格两文件或锁定文件（骨架变化） | `root` → 重跑受影响门禁 |
| 实现文件 | trunk / branch 诊断 → `finish` |
| 攻击记录 / findings / 豁免登记（full） | `prune` → `finish` |
| intent.json | 重新导出（差异登记）→ 重跑受影响门禁 |
| 交付配置 `flowTier` | 改回 root 记录的档位，或重跑 `root` 换档（只升不降）→ 重跑受影响门禁（`finish` 发现 `flowTier` 与 root 记录 `flow` 不一致即红） |
| 交付配置改 `specDir` / `slowTestThresholdMs` 等基线相关键 | `root` → 重跑受影响门禁 |

## 重跑纪律

宿主对 prune/finish 显式给足超时预算（prune ≥30 分钟、finish 按 case 数与测试套件给足）；**禁止用分钟级 timeout 包裹门禁后重复重跑**。一次门禁运行很贵，红掉之后的目标只有一个：把全部失败项一次拿齐、一次修完，再跑第二轮。「修一条就重跑」「为看是不是偶发而重跑」「等环境稳定再跑」「没有清单就重跑」都是违规。红灯后的固定顺序（四步，缺一步不开跑）：

1. **拿齐清单**：读 `run/<阶段>.problems.json` 与门禁输出的逐 case 结果；输出被截断的失败 case 单独跑拿完整输出；清单每一行 = 一个失败项 + 它的输出位置。
2. **派修复子代理全量查明与修复**：一个子代理、一份任务书（骨架见 `reference/dispatch.md`），输入是整份清单与输出索引。每行给根因、修复、最小子集验证——单条 case / 单个测试文件单独跑绿。**子代理不重跑门禁当验证**；偶发失败按测试稳定性缺陷查根因修掉，不靠重试。
3. **宿主核对后再跑**：逐行核对子集验证证据，没有证据的行不算修完；过运行前检查——case 依赖的实例/端口按 `资源` 列核对（残留进程已精确终止、端口空闲、需在线的实例已在线且端口段不重叠）、记录与产物改动已全部落盘并提交、共享实体漂移已刷新、`explain <命令>` 核对本轮改动涉及的检查项与输入格式（格式类问题不靠跑门禁发现）。
4. **再跑一次门禁**。第二轮仍红：回到第 1 步，清单 = 本轮全部失败项。

短路执行只省本轮时间，不省下一轮的发现——第一层红修掉再跑才看见第二层红，本可以一轮拿齐的失败项变成了多轮。开跑前说得出这轮要验证的是哪几行、每行的子集验证证据在哪。

## 本技能单测

仓库 CI 跑本技能单测（`node --test` 跑本技能的测试文件）；门禁行为的权威源是 `cli/gate.mjs` 与 `lib/` 源码。
