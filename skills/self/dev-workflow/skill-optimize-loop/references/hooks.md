# hook 拦截与提交前检查

hook 是提前提醒和常见路径拦截，不是不可绕过的安全边界；最终交付物和提交前的 diff 检查才是权威。拦截只对协调写者生效：worker 会话、评测会话、普通开发会话一律放行。

## PreToolUse guard

`scripts/pretooluse-guard.mjs`：stdin 读一行 ZCode hook JSON（session_id、tool_name、tool_input），拦截时输出 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<恢复动作>"}}`（退出 0），其余情况退出 0 放行。任何前提读不到——没有 EVAL_WORKSPACE、评测记录不是 v4、没有 goal、当前工具调用者不是协调写者、stdin 解析失败——一律放行（fail-open），避免阻塞普通开发。

| 工具 | 检查 |
|---|---|
| Agent | 任务书首行必须带机器可读标记 `skill-optimize-guard: {"iteration":"<回合id>","role":"analysis\|counter\|implementation\|cost"}`；回合存在且处于 approved/implementing（role=cost 可以是 evaluating）；子代理类型必须等于 goal.analysisSubagent（analysis/counter/cost）或 goal.implementationSubagent（implementation）。不满足 deny，reason 给恢复动作 |
| Write / Edit | 协调者对受保护路径的直接写 deny：路径在活跃回合（approved/implementing）scope 内 → 派 worker 实施；写本技能自身文件而当前没有活跃回合 → 先建回合；有活跃回合但路径不在其 scope → 把路径加进 scope 或派 worker。scope 是 JSON 数组或换行分隔的路径（相对评测工作区或相对本技能目录） |
| CreateSession | 只检查带 `skill-optimize-eval=true` 标记（input 字段，或 project/description 文本含标记）的调用：要求对应评测已 add 预登记、根模型等于 goal.benchmarkModel。不带标记的普通会话不受影响 |

配套规则：

- 主会话每次决策前、恢复会话和压缩后实时跑 `skill-optimize status`，以当前用户消息和实时记录为准；不新增按条注入旧状态的 hook，避免过期目标与当前指令争夺优先级。
- 不解析 Bash 命令字符串来重建权限系统。
- 角色（analysisSubagent / implementationSubagent）用宿主真实标识登记，不使用不存在的抽象类型名；具体选择遵守用户当时的模型裁决。
- 启用前实机验证：新 hook 的拒绝结果与现有自动放行 hook 同时存在时，拒绝是否仍然生效；hook 输出的 JSON 只用宿主认识的键，多余键会导致输出被丢弃。

## Git 提交前检查

`scripts/check-skill-optimize-guard.mjs`（由 `.githooks/pre-commit` 以仓库根为 cwd 调用）。只有四个条件同时满足才启用：能读到 EVAL_WORKSPACE、评测记录是 v4、已有 goal、staged 文件命中某个回合的 scope 或本技能自身文件；否则直接通过，不阻塞无关提交。

启用后逐项核对，缺任何一项退出 1 并逐条输出缺项和恢复动作：

| 检查项 | 要求 |
|---|---|
| 回合对应 | staged 改动能对应 approved/implementing 回合的 scope；命中本技能自身文件的提交同样要有活跃回合 |
| worker 会话 | 对应回合的 workerSessionId 已登记（`iteration register-worker`） |
| 交付物 | 对应回合的 delivery 非空（`iteration register-delivery`：补丁或文件清单、内容整体校验码、测试证据） |

提交前检查是权威核对，覆盖累计 diff、文件范围、交付物和测试结果。它只能证明「核对了 worker 交付物及最终内容」，不声称能证明每一次字节写入的作者。

## 宿主能力缺口总表

| 能力 | 现状 | 降级方式 |
|---|---|---|
| 持续事件通道 | 默认没有（可选 SKILL_OPTIMIZE_EVENT_COMMAND） | 事件落评测记录，靠定时 status 查询和 event handle 处置 |
| 枚举/停止其他会话的后台任务与进程组 | 无 | stopPlan 标 cli-unavailable，保持 stopping 等宿主处置 |
| 终止标记存储、迟到通知抑制 | 无 | 迟到通知靠 reconcile 记录异常；抑制项确认前不进入 aborted |
| 跨越阈值的瞬间止损 | 数据库轮询做不到 | 只能保证首次观测后的动作 |
