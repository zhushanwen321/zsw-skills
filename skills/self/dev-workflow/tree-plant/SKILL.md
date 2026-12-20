---
name: tree-plant
version: 7.2.1
description: >-
  Use when 用户说「设计并实现」「按目标与验收开发」且任务有可实机验证的交付物。可执行规格交付协议，
  档位 core/full 由交付配置 flowTier 显式声明（规模六阈值校验，只升不降）。扎根 = 写规格目录两文件
  （layers.mjs 层级/任务根/禁改路径/锁定 glob + tests.mjs 测试注册：输入、预期、测试耗时上限、资源、豁免证据，
  登记顺序 E2E 行先行）+ 导出用户意图快照 run/intent.json + root 冻结基线；d1 目标攻击（独立攻击者读
  用户原话、先复述目标再对照规格，范围决定必须追到用户的一句话，环境无会话读取工具时登记降级）；
  生长 = 层序执行（层内并发、资源键互斥、层末真实集成、notImplemented 不计通过、新增解释性注释被
  门禁拦截、实现代理改测试须登记）；full 流程修剪 = 九份缺陷清单攻击骨架与测试注册；finish = 双口径
  终裁（墙钟 + CPU 上限三关、整套墙钟关、慢测试攻击核对、预估 vs 实测对比）+ 程序生成完成证明。
  说明性内容由只读生成视图承担（范围确认/验收表/流程图），不写设计文档；注释只写为什么。
  门禁走 cli/gate.mjs（root/trunk/branch/prune/finish/status/explain），质量敏感环节按深评角色派发，
  subagentRoles.deepReview 必配；托管授权生效的前置 = 用户确认过范围清单（从生成视图取）。
  Not for 纯调研、无可实机验证交付物的任务、用户明确要求跳过验证直接写代码。
---

# tree-plant（可执行规格：先扎根，再生长）

技能只做模型自发不做或做不稳的四件事，其余全部还给模型：

| 机制 | 一句话 | 为什么需要 |
|---|---|---|
| 可执行规格 | 设计期直接产出可编译骨架（`<specDir>/layers.mjs`）与测试注册（`tests.mjs`），它们是唯一权威源——不写设计文档 | 模型写文档再翻译成代码必然漂移；每类事实一个修改入口，改也只改一处 |
| 生成视图 | 范围确认 / 验收表 / 流程图三视图由规格程序生成、只读（手工编辑被下次生成覆盖） | 禁文档后读者仍要有叙述面；视图随规格重生成，永不失真 |
| 对抗检查 | d1 目标攻击 + 慢测试设计期攻击 + 九份缺陷清单修剪（full） | 出题与判卷同体时范围会收窄；行为级缺陷读源码防不住；慢测试不审查会持续累积 |
| finish 机器终裁 | 测试套件 + 全部 case 重跑（墙钟 + CPU 双口径上限）+ 攻击核对 + 程序生成完成证明 | 模型「验收」= 自己说自己完成；旧 pass 记录不带来免跑 |

## 规格入口（唯一权威源）

规格目录 `<specDir>`（交付配置 `specDir`，缺省 `spec`，不得落在 test/tests/__tests__ 内）只有两个固定名文件，整份从 `templates/skeleton/` 拷起改：

**layers.mjs**——层级与范围的唯一修改点：

| 导出 | 形态 | 说明 |
|---|---|---|
| `layers` | 层级数组，每层节点数组 | 层序 = 执行顺序（纯层序，无图调度）；同层并发。节点：`id`（全局唯一）、`goal`（父目标引用，下层写「承接 <上层id>…」，层覆盖核对按它判断裂）、`writes`（写入范围 glob）、`resources`（资源键，同键不并跑）、`tests`（关联单测路径）、`status: "notImplemented"`（显式未实现，不计通过）、`sourceRefs`（指向 intent 消息标识） |
| `taskRoots` | 字符串数组 | 改动范围白名单（相对任务仓根，路径段级比较）；规格目录自动计入 |
| `forbiddenPaths` | 字符串数组 | 禁改路径，改动命中即红 |
| `lockedGlobs` | glob 数组 | 设计锁定文件，root 逐文件哈希冻结；每条须命中 ≥1 文件；full 档位不得为空 |
| `sourceRefs` | 字符串数组 | 整份规格对应的 intent 消息标识 |
| `goals` / `exclusions` | 可选，字符串数组 | 目标清单 / 显式不做——声明后进范围确认视图；不声明时视图按「未声明」渲染并提示 |

**tests.mjs**——测试注册的唯一修改点，验收以它为唯一仲裁：

| 导出 | 形态 | 说明 |
|---|---|---|
| `testGlobs` | glob 数组 | 测试代码文件，每条须命中 ≥1 文件 |
| `cases` | 有序数组 | **登记顺序 = G12**：E2E/trunk 行（`关联层: "trunk"`）必须先于领域流程行；case 写法六条纪律见模板头注释（修剪清单 7 按此核对） |

case 字段：`id`、`命令` 必填；`关联层` 必填（G12 顺序核对与分阶段执行都靠它）；其余在场即校验——`场景`、`预期`（分号分隔 `exit:N` / `contains:子串` / `not-contains:子串`，缺省 exit:0）、`前置`（同阶段 case id，或记号「独占」）、`资源`（独占资源键）、`形态`（真机/轻量，缺省真机）、`上限wall` / `上限cpu`（毫秒；cpu 无法估计写字面值 `"unknown"`——是显式登记缺测口径，不是漏填；两上限都空 = 无放行依据，root/finish 红）、`超时`（缺省沿用 caseTimeoutMs）、`豁免证据链接`（指向 `run/reviews/slow-attack.md`；豁免有效三判据见上限语义段）、`验收锚`。

`关联层` 是自由阶段标签：`trunk`（及代码认可的别名 `e2e`，比较不区分大小写）表示 trunk 阶段，其余标签各对应 `branch --name <关联层标签>` 的一个阶段；标签与 layers 数组下标没有机器绑定，对应关系由宿主在层级与登记之间保持一致。

上限语义（G6/G7）：500ms（`slowTestThresholdMs`，缺省 500）是**审查阈值**非硬超时——上限或实测任一超阈值自动入慢测试攻击队列，豁免 = 允许更高上限，须同时登记上限值与证据链接；单条放行三关 = 上限关（wall ≤ 上限wall **或** cpu ≤ 上限cpu，任一放行）→ 硬超时关（绝对上限）→ 功能断言关；整套第四关 = 全部墙钟合计 ≤ `suiteWallLimitMs`（未配置则该关不启用、报告注明）。root 核对设计期慢测试攻击：超阈值 case 未取得有效豁免（未豁免、缺攻击记录、指纹不符、证据链接无效）即入队列，队列非空 root 红——core 档位没有 prune 轮，轻档不能等到 finish 才出声；豁免有效 = 伴生清单 `run/reviews/slow-attack.json` 条目 verdict「支持」+ 条目指纹与当前登记一致 + 叙述 md `run/reviews/slow-attack.md` 判定行同值（`豁免证据链接` 指向该 md）；`run/exemptions.json` 是门禁 root 通过时从清单回写的冻结快照，宿主不手写。

## 交付目录与 CLI

全部产物存任务仓外（任务仓零污染），`cli/gate.mjs` 在任务仓根运行：

```
node cli/gate.mjs --run <交付名> <root|trunk|branch|prune|finish|status|explain> [--name <关联层标签>]
# 或 --run-dir <交付目录绝对路径> 直指交付目录（测试与编排形态）；--cwd 可指定任务仓根
```

退出码：通过 0、门禁失败 1（读 `run/<阶段>.problems.json` 修任务仓）、用法错误或门禁内部错误 2（都不是任务仓问题，不进重跑循环；内部错误 stderr 首行标「内部错误」并带堆栈）。`explain <命令>` 打印检查契约；`status` 只读列记录有效性与下一步（不写任何文件，不创建目录）。交付配置 `tree-plant.json`（交付目录下）合法键：`testCommand`、`typecheckCommand`、`ignoreChangedPaths`、`subagentRoles`、`caseConcurrency`、`caseTimeoutMs`、`testTimeoutMs`、`caseRunner`、`session`、`relatedTestCommand` + `specVersion`（=1 必填）、`flowTier`（core/full 必填）、`specDir`、`slowTestThresholdMs`（缺省 500）、`suiteWallLimitMs`；`subagentRoles.deepReview` 必配（未配 root 红）；无法识别的键报错。三条专项：`caseRunner`（非空字符串 shell 命令）把整站 case 委托给外部运行器，调用形态与契约见 `reference/gates-cli.md`，与 `caseConcurrency`（≠1）冲突即红；`evidenceRoots` 配置即红（7.0 门禁不读该键，从配置删掉，跨仓证据落法见 `reference/real-repo.md`）；`session` 只在宿主导出 intent 快照时使用，门禁只核形态、不执行其中的命令。

同一 worktree 单活跃交付（门禁强制的跨交付批次互斥）：登记文件 `<TP_HOME>/active/<任务仓根 realpath 哈希前 16 位>.json`，内容 `{ repoDir, runDir, branch, rootedAt }`。`root` 前置：登记指向别的交付批次且那个交付批次已 root、未 finish = 红（提示含登记文件路径与删除动作）；`root` 通过时写登记（先登记再建基线，写不进即整体红）；`finish` 收尾删登记（`delivered` 与 `blocked-needs-user` 两种终态都算收尾）；登记不可读、损坏或形态不符 = 红（损坏不冒充缺失）；`status` 打印登记行（本交付批次 / 别的交付批次 <交付目录> / 无）。并行任务走不同 worktree。

存储根重定向接口与后果（登记）：`TP_HOME` 可把整个交付目录树（intent 用户原话、攻击记录、豁免、全部门禁记录）改基址；`TP_RUN` 同理改交付归属。后果三条：① 全部交付记录随基址整体迁移，与缺省树（`~/.tree-plant/`）互不可见——`status` 只看当前基址；② 门禁对基址下的记录只做完整性校验（内嵌哈希），不验证目录归属——把 TP_HOME 指向共享/不可信目录等于把门禁证据交给该目录的写权限方，是使用者的责任；③ 测试隔离与生产存储混用时数据互相可见，自行隔离（登记取舍：不内建隔离，代价大于收益）。

6.x 旧交付目录只读并存、不迁移：判别 = 目录的 `tree-plant.json` 无 `specVersion`/`flowTier`。写命令对旧目录直接红出声（配置校验先于一切写盘，不崩溃不静默改写）；`status` 对旧目录只读可用；在途的 6.x 交付不由 7.0 CLI 续跑，按旧流程收尾（从 git 历史取回转正提交之前的 CLI 副本在原目录续跑）。

路径别名与范围核对边界（登记，五形态）：

| 形态 | 现状 |
|---|---|
| symlink 指向范围外 | 改动清单含符号链接即红（链接可把写入引到范围外目标，范围核对与冻结清单都看不到目标内容）；链接指向范围外目标的「经由链接写入」在链接本身不变时 git status 不可见——唯一防线是「任务范围内不得出现链接改动」这一红线，登记为已知边界 |
| 大小写不敏感卷 | 禁改路径按段级不区分大小写匹配（macOS 缺省卷上 `Vendor/x` 与 `vendor/x` 写盘后是同一文件，拒绝方向宁误红不误放）；任务根白名单仍严格匹配（放宽白名单是不安全方向），大小写不敏感卷上白名单条目须与实际文件名大小写一致 |
| 尾斜杠 | 归一化后匹配（`normalizeRelPath` 去尾 `/`），无边界 |
| git worktree 同库多开 | 交付目录按 `<仓库目录名>/<分支名>` 归档，同名仓 + 同分支会归档到同一目录互踩——用 `--run-dir` 直指或改交付名区分（登记取舍：不读 worktree 元数据） |
| bare 布局 | 未支持未测：gate 要求工作树（git 命令在 bare 仓失败会红出声，不假绿） |

gate 自身零网络：不声明为门禁目标（登记取舍）。实现侧静态事实：spawn 目标仅 `git` 与 `sh`、无网络客户端 import——由修剪 card-06 静态核对承载；运行时 socket 拦截探针不做（正对照与拦截器自证的维护成本超过该阴性目标的价值）。case/测试命令的网络行为属任务仓自身验证入口，不归门禁管。

```
<TP_HOME 缺省 ~/.tree-plant>/<仓目录名>/<分支名>/<slug>-<日期>/
├── tree-plant.json              交付配置
└── run/
    ├── intent.json              用户意图快照（只读；手工编辑后重新导出覆盖并登记差异）
    ├── views/                   scope.md / cases.md / flow.md（程序生成，只读）
    ├── reviews/                 slow-attack.md 慢测试攻击叙述（豁免证据链接指向它）+ slow-attack.json 伴生清单（条目 {caseId, verdict, fingerprint, reason}，门禁对账的唯一依据）
    ├── goal-attack-d1.md / goal-attack-finish.md   目标攻击叙述（判定行 + 五节，人读）
    ├── goal-attack-d1.json / goal-attack-finish.json   目标攻击伴生清单（messages 逐字引用 + verdict，门禁对账的唯一依据）
    ├── goal-attack-degraded.json   攻击降级登记（[{node, reason}]，降级 = 已声明的未执行）
    ├── prune-attacks/<组>.json   修剪攻击结构化清单（findings[{id,severity,category,finding}]，与 prune-findings 对表）
    ├── evidence/                unverified-risks.json（未核实风险）、env-inventory.json（环境盘点两行：真机验证入口、登记清单）、assumptions.json（推断 / 虚构登记）与原始证据
    ├── comment-baseline.json    解释性注释基线（root 冻结；内嵌内容哈希，手改即拒）
    ├── test-revisions.json      测试修订登记（实现代理改测试必登记：修订者/原因/关联设计问题）
    ├── exemptions.json          慢测试豁免快照（门禁 root 通过时从伴生清单回写，宿主不写）
    ├── prune-findings.json      修剪发现（full；零发现写 []）
    ├── re-review.md             定向复审记录（人读；显式进 pruneInputHash，门禁不读正文）
    ├── <阶段>.json              门禁权威状态（内嵌内容哈希，手改即拒）
    ├── timing-<阶段>.json / timing-history.jsonl   墙钟 + CPU 双口径耗时
    └── delivery.md              未通过结果文件（仅 blocked-needs-user 时落盘：红项内嵌；delivered 完成证明 = finish.json，人读视图 status --render）
```

## 全流程

```
扎根（骨架 + 测试注册 + intent 快照导出）→ d1 目标攻击 → root 冻结基线
  → 生长（层序执行：逐层实现，层内并发、层末真实集成）
  → [full] 修剪（九份清单攻击骨架与测试注册）→ finish 终裁
```

**档位**：`flowTier: "core"` 起步；声明 core 但规模达六阈值任一（case 12 / 慢 4 / 层 3 / 节点 10 / 锁定文件 16 / 资源键 3）root 红不自动升级；档位只升不降。声明 core 的交付批次在 `trunk` 不通过时固定打印「升级评估」行（根因是实现困难 → `flowTier` 改成 `"full"` 并重跑 root；根因是核错契约 → 补核后重跑 trunk 维持 core；full 无升级可评）；`finish` 核对交付配置 `flowTier` 与 root 记录的 `flow` 一致，不一致红。适用性三问照旧辅助选档：①破坏性操作有一，或②并发共享状态、③不可信输入全有 → full；修剪轮不设适用条件，九份清单始终执行。

### 扎根

1. 宿主盘点任务仓既有验证入口（测试 / 类型检查 / 真机验证），填交付配置 `testCommand` / `typecheckCommand`；环境盘点两行（真机验证入口、登记清单）落 `run/evidence/env-inventory.json`——缺失出声、在场核形态、损坏红。
2. 深评角色产骨架与测试注册：拷 `templates/skeleton/` 两文件进 `<specDir>/`，按节点提示填写——层级拆到「每节点一个可派发任务」，测试注册每行带输入、预期、上限、验收锚；E2E/trunk 行先登记（G12）；事实唯一表达 = 骨架 why 注释，推断与虚构只登记 `run/evidence/assumptions.json`。
3. 导出 intent 快照：宿主运行会话读取工具（交付配置 `session.cmd`，含 `{id}` 占位）取用户消息 JSON → `lib/intent.mjs` 的 `importIntentExport`（喂 `{ details: { items: [{ turn, text }] } }` 与 `session.id`）→ `reexportIntentSnapshot` 落盘 `run/intent.json`。快照只读：手工编辑后重新导出会覆盖恢复并登记差异清单（新增/变更/多余条目）；同指纹重导出无操作。
4. d1 目标攻击（core/full 都做）：派独立攻击者（深评角色，派发不填模型档位），任务书只给交付目录与规格路径，宿主不经手需求转述。攻击者自己读 `run/intent.json` 用户原话，先逐字复述理解的目标，再对照规格（层级、目标、显式不做、case 覆盖）逐条核对；产物 = 伴生清单 `run/goal-attack-d1.json`（门禁对账的唯一依据）+ 叙述 md `run/goal-attack-d1.md`（人读，门禁只核判定行）：json 含 `node`、`verdict`（符合 | 部分覆盖 | 不符合）、`messages[]`（{id: "intent-NN", turn, quote 逐字原文——剥 taiji-skill-data 块与 taiji:msg 注释}）、`reductionReview[]`（d1 必填，{id, verdict: 支持|反对|待核实, reason}）、`readAfterNode[]`；md 写叙述节 + 判定行（须与 json verdict 同值）。门禁对账 = 集合对表（清单 msgId ⊇ intent.json 快照全集）+ quote 归一化逐字对照（不一致红指认 intent-NN）；伴生清单不在场 = 记录不在场（只写叙述 md 同样红，md 不是对账依据）；门禁不读会话、不执行 `session.cmd`。发现交宿主修订规格后重导出/重攻一轮，不与攻击者迭代到收敛；环境无会话读取工具或派发重派仍失败时登记 `run/goal-attack-degraded.json`（降级写进 finish 记录，不与「已执行」同形；登记合法的节点不红，也不需要伴生清单）。full 流程 finish 前再攻一次（finish 节点）。
5. `root`：冻结全部基线——规格加载与 schema、层覆盖核对（C2）、G12 登记顺序（C10）、E10 档位判定（只升不降）、放行口径预检（每 case 须有上限与硬超时依据）、总耗时预估（G13：超上限 / 不可判定红）、设计期慢测试攻击队列核对（队列非空红）、骨架哈希基线（lockedGlobs + 规格两文件）、测试注册基线、注释基线快照（非 js/ts 扩展名不解析，逐文件登记 `limitations[]`，出声不拦截）、intent 指纹、D1 目标攻击伴生清单核对、生成三视图、范围核对（改动 ⊆ 任务根 ∪ 规格目录）、同一 worktree 单活跃交付（已有活跃交付红）。`layers.mjs` 未声明 `goals` / `exclusions` 时 root 出声（视图按未声明渲染）。root 记录 `skillVersion` 与 `limitations[]`；首次 root 记录 baseCommit，重跑不前移；通过后写活跃交付登记。

### 生长（层序执行）

宿主经 `lib/executor.mjs` 的 `runLayers` 逐层执行：层内节点按并发度受控并发、声明同一资源键的节点互斥；层内全部节点落地且层末集成核对通过才进下一层（层末真实集成由集成核对器承担——mock 通过不等于真实时序通过）。执行纪律：

- 实现代理只改节点 `writes` 命中的文件；范围越界由门禁范围核对拦。
- **实现代理改测试必须登记** `run/test-revisions.json`（字段：修订者、原因、关联设计问题）——测试与实现由不同代理生成（无登记的改动 trunk/branch/finish 全红）。
- **新增/改写解释性注释被门禁拦截**：root 已冻结注释基线，开发期新增即红（报红指出文件：行号与内容）——实现代理移除该注释；必要解释走设计修订（改规格注释并重跑 root）。基线注释被删、新增工具指令注释只出声进 notes，不拦截；技能版本与 root 记录不同也只出声（重跑 root 刷新基线）。注释只写「为什么」，小决策写注释不写文档；跨任务仍有效的重大取舍写进任务仓自己的 ADR 记录（按任务仓既有约定落点，不由本技能另建文档）。
- `status: "notImplemented"` 节点不执行、被扫描器报出、不计通过；填满实现后必须删除标记。
- trunk / branch 门禁是早期诊断：跑各自关联 case（双口径记账 + 预期判据）、测试套件（branch 另跑 `relatedTestCommand`，未配置红、`"none"` 显式豁免、`{changed}`/`{baseCommit}` 占位展开、零改动短路）与层末静态核对（notImplemented 出声、节点关联单测在场）；pass 记录不参与 finish 终态。

### 修剪（仅 full）

九份缺陷清单（`cards/card-01`–`card-09`）攻击对象 = 骨架与测试注册（不再是文档）；攻击编排（派 subagent）归宿主，九份清单按 card-01–03 / card-04–06 / card-07–09 分三组并行各攻一轮，攻击者随写随落结构化清单 `run/prune-attacks/<组>.json`（`findings[{id, severity, category, finding}]`，md 报告供人读）——门禁按落盘清单与 `run/prune-findings.json` 机器对表（同 id severity 必须一致、攻击者报出的发现不得从 findings 消失）：`run/prune-findings.json` 在场（零发现写 `[]`）、`run/reviews/` 攻击记录在场且指纹入 prune 记录。发现逐条响应后重跑 `prune`——它算 `pruneInputHash`（技能版本 + 冻结骨架 + findings + 攻击记录 + 攻击者落盘清单 + 登记文件的新鲜度指纹，组成见 `reference/prune.md`），finish 据此核对修剪证据未过期。慢测试豁免快照 `run/exemptions.json`（`[{ id, fingerprint }]`，指纹 = `lib/slow-tests.mjs` fingerprintExemption）是门禁 root 通过时从伴生清单 `run/reviews/slow-attack.json` 的「支持」条目回写的冻结快照，宿主不手写——上限值或依据变更后旧豁免失效（指纹不符），重新攻击改写清单条目并重跑 root 回写快照。

### finish（唯一最终命令）

`root` 是两档共同前置（core 与 full 都要 root 当前有效）；full 另需 prune 当前有效（`pruneInputHash` 复核）。交付配置的 `flowTier` 与 root 记录的 `flow` 不一致 = 红（改回 root 记录的档位，或重跑 root 换档，只升不降）。重跑测试套件、类型检查与**全部 case**（trunk 阶段先行、按阶段并发，旧记录不带来免跑），聚合判定：

- 单条三关（上限关 / 硬超时关 / 功能断言关）+ 整套墙钟关——`lib/time-limit.mjs` 裁决，缺上限或缺超时 = 红出声不静默放行。
- 慢测试攻击核对——队列未清空（未豁免、缺攻击记录、指纹失效、证据链接无效）红。
- 预估 vs 实测对比——预估超支只出明细不判红（实测以三关为准）；预估不可判定（undetermined）红。
- notImplemented 节点红（C3）；范围核对与任务根内清洁度红则拦终裁。
- E9 未核实风险（`run/evidence/unverified-risks.json`，可选登记）进报告。
- 终态单字段权威：finish.json 的 `terminal`（`delivered` / `blocked-needs-user`）是唯一判定位，`pass` 由它派生；红项在 `checks[]` 与 `report`；`inputs[]` 登记本次判定消费的每份 run 记录（文件名 + sha256）。**完成证明不落盘 md**：finish.json 是唯一权威完成记录，人读视图 `status --render` 按需渲染 stdout（同一份 finish.json 渲染结果确定，finish 重跑刷新实测数字）；blocked 时另落 `run/delivery.md`（红项内嵌的未通过结果文件，不是完成证明，处理后重跑 finish 刷新）。

敏感内容与落盘权限（登记，显式不做）：run/intent.json 逐字保存用户消息原文（C8 设计要求，目标攻击须回对原话）——**不做密钥拦截/脱敏**（拦截必误报且原文完整性优先；会话含密钥时不要对该会话做导出，登记取舍）；落盘权限沿用缺省（文件 0644 & umask、目录 0777 & umask，单机信任模型，**不内建收紧**——多用户机上跑敏感任务自行收紧 umask，登记取舍）。

**变更恢复顺序**：

| 变化了什么 | 恢复顺序 |
|---|---|
| 规格两文件或锁定文件（骨架变化） | `root` → 重跑受影响门禁 |
| 实现文件 | trunk / branch 诊断 → `finish` |
| 攻击记录 / findings / 豁免登记（full） | `prune` → `finish` |
| intent.json | 重新导出（差异登记）→ 重跑受影响门禁 |
| 交付配置 `flowTier` | 改回 root 记录的档位，或重跑 `root` 换档（只升不降）→ 重跑受影响门禁 |

**重跑纪律**：finish 全量一轮很贵。红掉之后只有一种走法——拿齐全部失败项（`run/<阶段>.problems.json` + 逐 case 输出），一个修复子代理按清单全量修复（每行给根因 + 修复 + 最小子集验证），宿主逐行核对后再跑一次。「修一条跑一轮」「为看是不是偶发而重跑」都是违规。

阶段卡（按需加载，每张开头写本阶段的输入、产物、门禁契约）：扎根 `reference/ground.md`（规格两文件、intent 导出、d1 攻击与 root 的操作序列）、生长 `reference/growth.md`（层序执行协议与执行代理任务书）、修剪 `reference/prune.md`（九份清单三组攻击、处置分级与定向复审，仅 full）、节点目标攻击 `reference/goal-attack.md`（d1/finish 两刀攻击协议与固定任务书）、派发 `reference/dispatch.md`（角色分工、派发点、交接三原则与健康检查）、真实仓库适配 `reference/real-repo.md`（交付身份、中止标记、后台进程与多仓边界）、门禁与 CLI `reference/gates-cli.md`（七命令、交付配置全集、交付目录布局与重跑纪律）。

## 托管前置

- **授权托管生效的前置 = 用户确认过本次范围清单**，清单从生成视图取：`run/views/scope.md`（任务根、禁改路径、显式不做、目标清单摘要）+ `run/views/cases.md`（验收全表）。root 之后、生长之前宿主把两份视图原样呈报用户——用户看得到「包含什么、排除什么」；授权托管发生在呈报之前时，先呈报再继续，**停等一句确认**。确认之后不再逐项请示，验收点照旧只落证据不停等。
- 「显式不做」行不是可省略项：layers.mjs 未声明 exclusions 时视图按未声明渲染并提示——范围呈报必须能回答「排除了什么」。
- 压缩之后的第一个动作：重读范围视图并向用户复述本次范围与不覆盖项。

## 十一条规则

1. 契约事实唯一权威源 = 真实依赖源码；mock 只能从真实源生成——生成物是否真从真实源生成，由修剪 card-07 对账（gate 不做生成物 diff 校验，显式降级）
2. 主干 = 真实宿主第一条端到端路径；它的 case 以 `关联层: "trunk"` 先行登记，禁止 mock 顶替
3. 生长纪律：一节点一目标、只改 `writes` 命中范围；契约新面与高风险节点先行（层序即优先级）
4. 节点不改骨架与测试注册；要动 = 设计修订，改 `<specDir>/` 两文件并重跑 root（范围由任务根与禁改路径机器核对，全部 case 由 finish 全量回归兜底）
5. 设计只准建立在事实上：未核实的断言登记 `run/evidence/unverified-risks.json`（finish 带进报告），虚构论据删除依赖它的方案分支
6. 修剪一轮 + 一次定向复审；发现须附可复现命令与证据输出并进结构化清单（机器变异复跑显式不做——登记取舍（读法 / 代价 / 反例）见 `reference/prune.md`「机器变异取舍」；定向复审承担复现转绿与人工变异核对），无法复现的疑点只能走裁决请求（registered = 裁决请求：读法 + 代价 + 反例，交用户裁决）
7. 验收仲裁权只属 tests.mjs 登记的 case；上限、资源、豁免证据都在登记行上，门禁不接受口头豁免
8. 非功能只做「不做的话三个月内必出问题」的项，其余登记进 layers.mjs `exclusions`（视图可见）；显式不做不是放弃记录，是范围呈报的一部分
9. 终裁机器裁决（finish），终态两值 delivered / blocked-needs-user（blocked 时 delivery.md 内嵌红项清单，重跑 finish 刷新）；残余风险登记进结束报告
10. 否定性结论（「平台没有 X」）须附搜索范围证明；发明平台侧不存在的信号/字段前，先读平台分发源码枚举同类真实信号——SDK 的类型定义不是平台全量
11. 范围决定必须追得到用户的一句话：d1 后（core/full）与 finish 前（full）各派一次独立目标攻击者，攻击对象含 intent 快照与生成视图；攻击记录缺失或不完整（或未降级登记）时对应门禁拒绝；降级 = 已声明的未执行，写进 finish 记录与完成证明，不与「已执行」同形

## 防复辟判据（改本技能前先过四问）

1. 每份产物：模型没有这个流程时会自己写吗？（流程发明的新义务 = 复辟。用户点名且有实测检出依据的机制可由用户裁决豁免本问——节点目标攻击已获豁免：2026-12 重放 4/4 检出真偏离；**设计期骨架与测试注册同获豁免：用户裁决 7.0 形态本身，规格两文件 + intent 快照是流程的新义务，豁免依据 = 2026-12 实测骨架替代旧文档流程后设计与实现零转录**）
2. gate 核的是事实还是裁的是质量？（核事实一次可判；出现「打回重做」式检查=复辟）
3. 循环总数 ≤ 2 且各一轮？（d1 目标攻击一轮 + prune 一轮，慢测试设计期攻击随骨架一轮、不迭代到收敛；任何「迭代到收敛」=复辟。目标攻击的 finish 节点是用户点名的例外，单轮不收敛）
4. 产物读者是人还是下游流程？（删掉 gate 仍有用的是给人读的——生成视图属于此类；为 gate 消费而活的文档=复辟）

## 降级条款

对照实验中若修剪一轮的真缺陷捕获增量 < 1 条/小时，本技能降级为双护栏形态（只留意图快照核对 + finish 机器终态裁决，删修剪与逐枝细分）。节点目标攻击同口径：连续 3 个交付批次的目标攻击报告没有检出任何宿主自查未发现的目标偏离（对照「宿主响应」——发现若全部已被宿主事先列出，即无独立检出增量），core 免 d1 攻击、full 降为单刀；其后再次出现攻击者先于宿主的检出即恢复。降级决定连同三次报告路径登记进结束报告，由用户复核。模型档位降级纪律：派发不填模型档位；宿主自任只在环境没有子代理派发工具时使用并登记。
