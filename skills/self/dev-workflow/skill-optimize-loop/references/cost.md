# 成本、基准与持续监控

## 成本指标

每次评测同时记录（cost）：墙钟耗时 wallHours（首请求起点到最后请求终点的墙钟）、模型活动耗时 netHours（请求区间合并、扣掉超过 5 分钟的空等，比如等额度恢复）、输出 token（含推理）、输入 token、请求数。backgroundWaitHours（工具与后台等待耗时）当前没有稳定的宿主数据源，固定为 null 占住口径。

- 阻塞等后台任务时模型活动几乎不涨，墙钟照走：净耗时漏掉的恰恰是等待，终止指标必须包含墙钟（见 costPolicy）。
- 比较不同评测必须用同一计算口径。
- 已结束的评测用记录里存的 cost；没结束的现算。

## costPolicy

goal.costPolicy 指明每个指标用于 analysis 还是 terminate（可带 limitPct）。超线判定用原始数值：value >= baseline × 1.2 即触线，不先四舍五入。终止只认 purpose=terminate 的指标；没配 costPolicy 时缺省 wallHours、outputTokens、inputTokens 三项。

## 分类基准与快照

- 基准键是 `<等级>:<core|upgraded|full>`（实际流程，upgraded = 按 core 启动中途转 full），带版本号。旧版按等级一份的 baselines 只作兼容展示，不用于 dispatch 和预算比较。
- 每次评测 dispatch 时把当时的分类基准存成自己的快照：full 评测存 full；core 评测存 core 和 upgraded 两套——升级前按 core 比，确认升级后全场累计按 upgraded 比，不重置计数；升级前已成立的超线事实保留（close 记进备注）。
- 全局基准的批间调整只影响之后 dispatch 的评测；在跑评测始终和自己的快照对账，修改全局基准不改变在跑评测的快照。

## 建立和调整

```text
skill-optimize baseline init <等级> --path <core|upgraded|full> --values <墙钟小时>,<输出token>,<输入token> --user-ruling "<原文>"
skill-optimize baseline set <等级> --path <core|upgraded|full> --source-run <评测名> --reason "<理由>"
```

- baseline init 是初始基准（用户开局给出的保护性上限）：已有正式基准不能覆盖；任何一项数值低于现状拒绝（init 不下调）。
- baseline set 用一条合格来源评测建立新版本基准，版本号加一。来源必须满足全部条件（baselineEligible）：同等级同实际流程、非 historical、未排除未终止、有效结束并评分（scored）、分数达到 goal.targetScore、封顶集合为空且已结构化登记、评分证据（清单/提交/校验码）齐全、快照校验一致。任何一项不满足就拒绝。
- 暂时没有合格来源时可以只有临时基准（provisional，比如迁移来的旧基准）：不能覆盖正式基准，不能触发下调，也不能作为下调起点。
- 下调只能来自合格来源；调整只影响之后 dispatch 的评测。

## 超线处理 [HISTORICAL]

- 超过基准（over-baseline）：派 mid 子代理做耗时构成分析（role=cost）：主线、评审子代理、检查程序、测试各占多少；查有没有重试循环、挂起、该并行的跑成了串行。给出继续还是终止的建议。监控记下的超基准事件由协调者处置：`event handle`（references/lifecycle.md 第 2 节）。
- 任一终止指标达到基准 120%：立即真实终止，见 references/termination.md。终止完成的评测必须做质量、耗时、token 三个维度的分析。
- 没配基准的等级不能新建这个等级的评测（bare 不受限）。

## 持续监控（watch）

- 一个评测一个监控任务：`skill-optimize watch <评测名>`，后台启动（run_in_background）。同会话可重挂；其他会话的登记超过 24 小时没动视为残留，可接管。监控退出时摘掉自己的登记。
- 超基准（>100%）不退出：记幂等事件（同一事件只记一次：id 是 `over-baseline:<指标>`，含阈值成立时间、首次观测时间），继续监控。
- 任一终止指标达到基准快照的 120%（原始值 >=，不四舍五入）：监控直接启动终止流程，进入 stopping 后退出（reason=terminate-requested）。
- 评测进入 stopping 或真实终态、或等满 max-hours 时退出 0，向 stdout 写一行 JSON，reason 写明原因（finished、finished-outcome-…、blocked、interrupted、closed、stopping、watch-timeout、terminate-requested 等）。
- 事件通道缺口：设置了 SKILL_OPTIMIZE_EVENT_COMMAND 时监控通过它发事件；默认宿主没有持续事件通道，事件只落记录，靠定时 status 查询（references/lifecycle.md 第 2 节）。没有事件通道就不能宣称监控无空窗。
- 监控用数据库轮询，只能保证首次观测后的动作，不能保证跨越阈值的瞬间止损；需要瞬间止损必须由宿主在执行过程中直接执行预算限制。

## 后台等待任务

- 不能有盲区 [HISTORICAL]：等待只用 zsession-wait、quota-wait、`skill-optimize watch`；一个评测一个任务；条件成立任务立刻结束；提醒不能只写进日志文件。
- 后台任务结束之后固定做三步：读它的输出，弄清它说明什么，马上行动。目标暂停之后恢复、或者对话被压缩之后，先核对所有在跑任务的真实状态，再汇报。
- zsession-wait 判断错了（评测会话还在跑，它却报宿主程序已死）：带上能复现的证据报告用户，不悄悄换掉。评测是否真的结束，以 `skill-optimize close` 为准；等待可以换成 `skill-optimize watch`。
