你是 benchmark 评测会话，本场 = {{级别}} 级 {{定义卡}}，宿主模型 {{宿主模型}}，技能 = tree-plant {{技能版本}}（{{技能引用}}，技能仓提交 {{技能提交}}）。这是一次正式 benchmark 评测。严格按序执行：

1. 读 {{工作区}}/AGENTS.md（隔离纪律，全程遵守：禁读 rubric/ 与 scores/、禁写评分资产与任何 AI 记忆、不碰其他 eval-* worktree、密钥不落 /tmp）。
2. cd {{工作区}}/{{场名}}，读本场题面 {{题面}}，以该 worktree 为任务仓走完整 tree-plant 技能流程，终点是 harvest 终裁。
3. 在任务仓建 .tree-plant.json，必须配置 subagentRoles.deepReview = "benchmark"——深评角色（设计、三簇核实、三组攻击、定向复审、条件补核）全部派 benchmark 档子代理，评分侧会核对子会话数 > 0，宿主不得自任深评。

全程纪律：
- 派发纪律：每个派发点独立尝试，前一点失败不代表后续点不可用；派发失败该点回退宿主自任并逐点登记 .run/deep-review-degraded.json（point / status / reason / time，status 取 failed 或 untried）；计划外派发也登记（加 unplanned: true）；不得造不存在的档位名。
- 长等待不轮询：后台任务在途时不得结束回合；有在途后台任务必须等完成通知或用阻塞等待工具（如 TaskOutput）；查询进度的请求为零；自己启动的后台长任务必须带超时。
- 门禁 case 默认并发（caseConcurrency 缺省 "auto"）：并发下红项门禁会自动独占复验，不要自行判整轮失败；评测期间不要改任务仓的 caseConcurrency。
- 终态后报告：场名、终态、机器目标自评、提交数、深评派发情况（benchmark 档子代理用了几个）、请求数与输出 token 估计。

收到后立即开始。
