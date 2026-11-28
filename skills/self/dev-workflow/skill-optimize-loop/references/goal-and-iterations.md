# 优化目标与优化回合

## 优化目标（goal）

目标写在评测记录（v4 的 goal 字段）里，是这一轮调优的验收要求。只能由协调写者改，每次改动带 `--user-ruling` 记下用户裁决原文（原文或记录位置）：

```text
skill-optimize goal set <字段> <值> --user-ruling "<原文>"
skill-optimize goal show
```

| 字段 | 含义 |
|---|---|
| targetScore | 每次有效评测的最低分数 |
| levelOrder | 调优顺序（a、b、c） |
| requiredCombinations | 必须达标的「等级 × 实际流程」组合，每个组合写 minValidRuns（需要几次有效评测）和 countsTowardFinal（最终验证是否计入次数） |
| qualityFirst | 达标前是否禁止主动降低验证强度 |
| benchmarkModel | 评测根会话模型 |
| benchmarkSubagent | 评测内子代理实际用的模型（单个或 JSON 数组） |
| scoringModel | 评分流程用的模型 |
| analysisSubagent | 分析、反证、成本核算用的真实子代理类型 |
| implementationSubagent | 实施用的真实子代理类型 |
| costPolicy | 每个成本指标用于分析（analysis）还是终止（terminate），及各自阈值 |

- 实际流程分三种：core、upgraded（按 core 启动中途转 full）、full。每个组合分别计数，full 的成绩不能证明 core 达标。
- 程序不猜次数：minValidRuns 是用户验收政策，不声称统计保证。
- 目标最终达成时，所有组合必须基于同一个最终技能快照达标；调完一个等级又改了共享技能内容，其余等级要用最终快照重验。
- 进度现算：`goal show` 按「实际流程已登记 + 已结束 + 未排除 + 分数达标」数出每个组合的有效评测次数，不保存第二份派生状态。

## 有效评测

一次评测同时满足以下条件才计入目标：

- 技能快照校验一致（评测期间未变）。
- 隔离检查通过，根会话和全部子会话的实际模型符合目标。
- 评审子代理按目标正常派出。
- 结束检查通过，会话结果正常，评分记录有效。
- 没有规则封顶，没有排除或终止。
- 实际流程已结构化登记（actualPath，close 按结束检查结果文件登记）。

评分记录必须有评分清单、评分程序提交、结果校验码、总分和封顶集合（`set --caps / --score-manifest / --score-commit / --score-hash` 登记）。`baselineEligible`（能否下调成本基准）的定义见 references/cost.md。

## 协调写者与写事务

- 写命令（goal / iteration / baseline / config / add / set / exclude / dispatch / close / event handle）核对协调写者：EVAL_SESSION（或 --coordinator-session）与记录里登记的一致，否则拒绝。
- 登记或移交协调权：`skill-optimize takeover --session <会话id> --user-ruling "<原文>"`，写者编号（epoch）加一；旧主会话恢复后写命令被拒，只能读。
- 监控与终止服务（watch / terminate / reconcile）不是协调者：用 EVAL_SESSION 或 --actor-session 标明身份，只改目标评测的事件、停止状态和停止证据。
- 读取—检查—修改—写入在同一个锁内完成，revision 单调递增；写命令可带 --expected-revision，对不上拒绝。旧版记录只能用 migrate-v4 迁移（操作见 references/lifecycle.md 第 1 节）；任何程序遇到更高 schemaVersion 直接拒绝；只读命令不迁移、不写回。

## 回合状态机

| 当前状态 | 命令 | 下一状态 | 必须满足的条件 |
|---|---|---|---|
| draft | `iteration create --record <回合记录>` | draft | 记录文件必填 id、kind（deterministic\|behavior）、hypothesis、impact；同 id 的 draft 可整份替换，id 被非 draft 占用后换新 id |
| draft | `iteration approve <回合>` | approved | 证据（evidence）、范围（scope）、验证计划（verificationPlan）、成本预估（costEstimate）齐全 |
| approved | `iteration implementation-start <回合> --worker-type <真实子代理类型>` | implementing | worker 类型与 goal.implementationSubagent 一致 |
| implementing | `iteration register-worker <回合> --worker-session <会话id>` | implementing | 登记 Agent 返回的实际 worker 会话 |
| implementing | `iteration register-delivery <回合> --delivery <交付物json文件>` | implementing | 登记 worker 交付物（补丁或文件清单、内容整体校验码、测试证据）；Git 提交前检查要求它非空 |
| implementing | `iteration evaluation-start <回合> --candidate-commit <提交号>` | evaluating | worker 会话已登记；候选提交是 40 位完整提交号 |
| implementing | `iteration revise <回合>` | draft | worker 已停止；交付物保留供审查 |
| evaluating | `iteration accept <回合>` | closed(accepted) | 相关评测都已结束（或真实停止）；接受后工作区和回合的 stableCommit 推进到候选提交 |
| evaluating | `iteration reject <回合> --reason "<原因>"` | closed(rejected) | 相关评测都已结束；stableCommit 不变 |
| 任意非终态 | `iteration cancel <回合> --reason "<原因>"` | closed(cancelled) | 实施者和相关评测已停止；迟到报告只能追加证据 |

closed 不重开；下一回合从当时的 stableCommit 开始。查看现状：`iteration status [回合]`。

## 两类改动与证据路径

程序只区分两条证据路径，不靠文字自动判定改动手笔大小：

- **确定性修复**（kind=deterministic）：程序、状态、消息或已有明确行为之间的矛盾。用故障注入、定向测试和集成测试证明。互不相关的可以合批；整批退化整批不接受，再拆分定位。
- **行为或架构变化**（kind=behavior）：改变被测技能的行为、流程、检查覆盖、成本结构或用户可见约定。用 benchmark、历史答卷和隔离实验验证。一次评测只验证一个主要机制，不把多个因果假设混在一起。

分类按距最近稳定提交的累计改动判断，不能靠拆成多个提交绕过；无法确定时按行为或架构路径。命令行参数、数据 schema、依赖、hook、派发点、检查入口和状态文件的变化要标出影响面，但文件类型本身不决定证据路径。

行为或架构变化要比较「不改」「最小修复」「删除或简化已有机制」，都不行才比较重新设计。新增机制必须说明它取代或删除了什么；新增长期运行的检查，先在隔离副本实测成本再进 benchmark。

## worker 交付与验收

- 先 implementation-start 拿到回合绑定，再派 worker；Agent 返回后 register-worker。没有登记实际 worker 会话，不能进入评测。
- worker 在从 stableCommit 物化的独立工作副本中实施，交付补丁、预期文件内容整体校验码和测试证据。主会话不手写实现，只用程序应用交付物、核对最终内容和批准范围；不一致退回 worker。
- scope 是本回合允许修改的范围（JSON 数组或换行分隔的路径）。worker 超出累计批准范围，提交前检查拒绝。
- Agent 任务书首行带机器可读标记（规则见 references/hooks.md）；worker 不承担架构裁决。

## 技能快照

- 非 bare 评测 add 时从回合候选提交物化独立快照到 `<评测工作区>/snapshots/<评测名>/`（git archive 解包，逐文件 sha256 清单再整体 sha256）。提示词只引用快照，不引用会变的安装目录。
- dispatch 和 close 都重算快照校验码，对不上就拦。close 遇到快照在评测期间变过，直接判定该评测无效（标记排除、阻止评分），没有人工放行入口。
- 后续新提交不影响在跑评测。被拒回合的工作副本保留核查；下一回合必须从 stableCommit 重新物化，不在失败副本上叠加。
