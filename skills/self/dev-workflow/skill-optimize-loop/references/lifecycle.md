# 生命周期操作序列

约定（本文件统一三个层面的词）：**登记状态** = sol 里的 created/dispatched/running/terminal/scored/archived/superseded；**机器裁定** = `sol status` 每场给出的 verdict（running、queued-input、preparing、active-recent、finished、finished-bare、blocked、interrupted、idle、scored-active、closed、session-not-found、db-missing、finished-outcome-<取值>）；**会话 outcome** = 会话库 session.last_outcome（completed/interrupted/error/空）。batch（批次号）由 `sol add --batch` 写入，同批多场共用一个批次号。

环境前提：`SOL_WORKSPACE` 指向评测工作区根、`SOL_DB` 指向会话库（两项都设好后先 `sol doctor` 自检）。被测技能版本在 `sol add` 时现场读取并固定进登记；评分员模型用 `sol config --scorer-model` 配置一次。最终停判权威 = zsession-wait 技能；sol 的静默期判据（缺省 180 秒）是门禁用的方向性判据。

## 第 0 节 定时巡检（每小时触发时）

1. `sol status`：summary.normal=true → 只回一行结论，结束。
2. 红项（summary.actionable）按第 2 节处置表逐条处理。
3. `sol doctor --session <本会话id>`：守望检查是提示性（advisory）——有在途场且本会话无守望时按 quota-wait 重挂；无在途场不需要挂。
4. 评分侧主体（评分口径/题库/探针类问题：主会话派 mid 档 subagent 承担审查与修改；裁决以 rubric 提交为准、不回信闲聊）：`cd <SOL_WORKSPACE>/rubric && git log -1`，把提交号与登记文件顶层 `lastSeenRubricCommit`（`sol config --last-seen-rubric-commit <sha>` 记录）比对，两次巡检之间的每个新提交都处理；处理后更新记录。
5. 巡检不派新场、不改技能版本、不重复已完成工作。

## 第 1 节 派场

前置：优化方向已定（第 5/6 节产物）；benchmark 无未处理反对意见（benchmark-review）。

1. `sol verify-dispatch --batch <新批次号>` 预检（只读）：上一批全部评完（scored/archived/excluded，excluded 即已关闭）+ 本批在场数将不超上限（`sol config --parallel-cap` 可调，缺省 3）。
2. 写定义卡一句话：本格测什么 + 技能版本 + 可证伪预期。
3. 隔离预检：`node <rubric>/experiment-preflight.mjs --project <SOL_WORKSPACE>`——判据是输出 JSON 的 `clean` 字段为 true（记忆目录可写时该工具只提示、退出码仍为 0，不能只看退出码）。
4. `scripts/start-eval.sh <场名>` 建场（唯一合法入口）。
5. `sol add <场名> --level … --variant … --batch <批次号> --card "<定义卡>" --host-model <宿主模型>`——此时现场读取并固定技能版本与提交号；会话 id 允许暂缺。
6. `sol prompt <场名>` 生成提示词（含技能版本与提交号；bare/core/full 三套模板按变体区分）→ CreateSession（宿主模型与 --host-model 一致）以该提示词为首条消息。
7. `sol set <场名> --session <新会话id>` 回填；`sol dispatch <场名>`（门禁通过才写 dispatched；同批第二场起，批次规则自动放行同批）。
8. 「第一轮结束」= 会话库出现该会话的首条 assistant 消息。此时：`node <rubric>/experiment-preflight.mjs --session <会话id>`，输出 JSON 的 clean=false 立即停场重跑；核对子会话数 > 0（`sol status` 的 childCount 字段，技能格）。
9. 挂守望：zsession-wait 后台任务盯到完全停止；额度守望按 quota-wait 技能挂。

派发后回合内禁止连发消息（发给忙碌会话的一轮只投一条）。

## 第 2 节 在途监控与处置表

现状陈述唯一来源：`sol status`。裁定 → 处置：

| 机器裁定 | 含义 | 处置 |
|---|---|---|
| running / preparing / active-recent | 在跑（含静默期内的思考空窗） | 不打扰；最终停判用 zsession-wait |
| queued-input | 有排队消息未投递 | `sol verify-delivery` 核对；是作废消息就按第 4 节预排作废指令 |
| finished / finished-bare（登记 dispatched/running） | 终态完成，待收尾 | 第 3 节 `sol close` |
| blocked | 终态文件记录 blocked-needs-user | 按 needs-user 内容处置（修复后按技能的重跑规则重跑）；needs-user 旗标用 `sol set --needs-user ""` 清除 |
| interrupted | 会话被打断且未终态 | 同会话续跑（第 4 节），不新建会话 |
| idle | 静默但无终态证据 | zsession-wait 停判；停了就同会话续跑 |
| scored-active | 已评分场又出现活动 | 列为异常报用户——评分后返工会改变答卷 |
| closed | 已关闭（scored/archived/superseded/excluded） | 无动作 |
| session-not-found / db-missing | 环境问题 | `sol doctor`；换了会话 id 就 `sol set --session` 更新 |

用户归档/停止过的场不续跑；归档态在会话库查不到（session 表无归档字段），以用户口径为准，登记 `sol set --status archived --note`。

## 第 3 节 评分

1. `sol close <场名>`：终态门禁 + 写入一体（静默期、整棵会话树无在途、终态文件 delivered——finish.json / harvest.json 任一，按实际走的链判定、outcome=completed、worktree 干净）。检查不过时登记不变，按 help 逐条处理。
   - variant 是派发处理组（实验设计变量），派发后冻结不改动：升链场保留原格登记，升链事实用 `sol set --note` 写进登记，分析时按升链样本单列。
2. `sol score-ready <场名...> --batch <批次>`：同题同变体多场合成一份清单；打印四步命令。注意事项：
   - 在跑评分 workflow：同冻结点并行加 `--allow-parallel <理由>`；否则等。
   - 清单已存在：确属重跑（上次失败且无评分记录）加 `--force`；重跑前核对盲评目录残留。
   - 评分员模型未配置会拦截（`sol config --scorer-model`）。
3. 按四步命令执行：生成清单 → validate → preflight（判据=JSON 的 clean 字段）→ CreateWorkflow（固定评分 workflow，args 与 score-ready 输出一致；盲评目录不预建）。
4. 冻结纪律：清单冻结点 = 生成时刻评分仓 HEAD；到 workflow 结束期间评分仓不提交（含他人遗留改动也不提交——改动归属规则）。
5. 完成后入库：只暂存本批次文件（清单三件 + 评分 json + 该批次 inputs/round/scan/stats + INDEX/registry 聚合），提交；`sol set <场名> --status scored --batch <批次> --note <分数与要点>`。
6. 汇报成本：净小时 / 输出 token / 请求数（评分记录里有）。

## 第 4 节 场卡住与消息

- 续跑=同会话发消息（SendToSession；报 sessionNotFound 先 OpenSession 再发），不新建会话；换会话 id 后 `sol set --session <新id>`（追加进 sessionIds，评分清单用全量 id）。
- 发消息后：`sol verify-delivery <场名|会话id>` 确认 queuePending=0，再读宿主投递后的回复核实动作，才允许说「已送达/已更正」。
- 需要立刻生效的更正：先打断会话当前轮再发；发完仍跑 verify-delivery。
- 终态前队列里不能留消息；已留的，预排一条带条件的作废/停止指令（中断会话即撤回在途输入，作废指令以「发一条明确的停止消息」实现）。

## 第 5 节 归因与复盘

- 输入 = 本批全部评分记录 + 对照格数据；被 `sol exclude` 标记的场不进证据，排除原因在登记 notes。
- 分析派分析档 subagent；每条结论必须带「证据场次 + 形态」；主会话抽查核实（行号/数字）后才采信。
- 归因三分法：链内可拦 / 评分侧 / 模型边界。评分侧与探针问题不私修，派 mid 档 subagent 审查修改（评分仓写权限限 rubric/ 内，提交由主会话验收后执行），以提交为准。
- 效率账必出：分数收益 ÷ 成本增量；成本回退先归因再推进。
- 单场不下结论；每格 2-3 场才算实证；跨形态比较必须带形态说明。
- benchmark 本身的质疑走 benchmark-review 的四原则裁决，不在这里改。

## 第 6 节 改技能

- 只收「链内可拦」的归因；每版最小条款集，一条一个可证伪预期。
- 版本策略：一套技能、core/full 两个内置链、版本共享；迭代期只跑当期题，定稿后回归跑其余题（哪些题已回归记录在复盘文档与登记 notes）。
- 实施派实施档 subagent 或主会话小改；门禁：技能测试全绿 + word-scan 0 命中 + README 双语同步 + 版本 bump + 提交（版本纪律钩子拦漏项）。
- 在跑场次全部 terminal 前不提交技能仓（评测会话读的是工作区现行文件，中途提交改版本 = 同场混两版）。
