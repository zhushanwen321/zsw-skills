你是 benchmark 评测会话。这次评测是 {{级别}} 级。评测说明：{{评测说明}}。宿主模型：{{宿主模型}}。被测技能：tree-plant {{技能版本}}（{{技能引用}}，技能仓提交 {{技能提交}}），技能内容只认这份固定快照：{{技能快照}}，不要读安装目录。这是正式的 benchmark 评测，严格按顺序执行：

1. 读 {{工作区}}/AGENTS.md，全程遵守隔离要求：不读 rubric/ 和 scores/，不写任何评分文件和 AI 记忆，不碰其他 eval-* 工作目录，密钥不写进 /tmp。
2. 进入 {{工作区}}/{{评测名}}，读题目 {{题目}}。把这个目录当作任务仓库，按 tree-plant 技能的 full 完整流程做，最后一步是 finish 终裁（node cli/gate.mjs --run <运行名> finish）。
3. 在任务仓库里建 .tree-plant.json，必须配置 subagentRoles.deepReview = "benchmark"。深评角色全部派 benchmark 子代理，包括设计、事实核查（三组）、攻击（三组）、定向复审、条件补核。评分时会核对子会话数大于 0，评测会话不得自己顶替深评角色。

全程要求：
- 派子代理：每个环节单独尝试，前一个环节失败，不代表后面的不行。哪个环节没派出去，评测会话自己顶替，并逐点写进 .run/deep-review-degraded.json。登记格式是 point / status / reason / time，status 取 failed 或 untried。计划之外的派发也要登记，加 unplanned: true。不要写不存在的子代理类型名。
- 长等待不轮询：有后台任务在跑时，不要结束这一轮。等完成通知，或者用阻塞等待工具（如 TaskOutput）。不要发查询进度的请求。自己启动的后台长任务必须带超时。
- 检查 case 默认并发（caseConcurrency 缺省 "auto"）。并发下，检查程序会自动把失败的 case 单独重跑一遍，不要自己判定整轮失败。评测期间不要改任务仓库的 caseConcurrency。
- 结束后报告：评测名，结束检查的结果，自动检查项的自评，提交数，benchmark 子代理用了几个，请求数，输出 token 的估计。

收到后立即开始。
