# 生命周期操作序列

环境事实（以本机为准，变更时先核实再改）：评测工作区缺省 `SOL_WORKSPACE`
（benchmark-eval-workspace）；会话库 `~/.zcode/cli/db/db.sqlite`（session 表无
「正在运行」字段，活状态只能靠 in-flight 证据 + last_outcome + 终态文件推断）；
场名模板 `eval-<级别>-<模型短名>-<技能标识>-<yyyymmdd>-r<N>`；批次简写 svN =
技能版本映射，登记在登记文件的 `skillRef` 字段（不再依赖记忆）。

## 1. 派场（S1）

前置：优化方向已定（第 5/6 节的产物），benchmark 合理性无未处理反对意见（benchmark-review）。

1. `sol verify-dispatch` —— 必须全绿（ok=true）。拒绝项逐条处理后重跑。
2. 写定义卡一句话：本格测什么（题/格/链/形态）+ 技能版本 + 可证伪预期。进 `sol add --card`。
3. 预检：`node <rubric>/experiment-preflight.mjs --project <工作区>` 不干净不得派。
4. `scripts/start-eval.sh <场名>`（唯一合法建场入口，自带查重与隔离纪律输出）。
5. `sol add <场名> --level … --variant … --session <占位sessId待建会话后补>` —— 先登记占位
   不行：add 要求真实会话 id。顺序改为：先 CreateSession 拿 id，再 `sol add`。
6. `sol prompt <场名>` 生成提示词 → 首条消息发给会话（创建会话时的 prompt）。
7. 第一轮结束后：`node <rubric>/experiment-preflight.mjs --session <sessId>` 不干净立即停场重跑。
8. `sol set <场名> --status dispatched`；核对子会话数 > 0（技能格）。
9. 挂守望：`zsession-wait` 后台任务盯到完全停止；额度守望按 quota-wait 技能挂。

派发后回合内禁止：向忙碌会话连发消息（一轮只投一条）。

## 2. 在途监控（S2）

- 现状陈述唯一来源：`sol status`。verdict 语义：
  - `running`：有在途工具或 workflow —— 不打扰。
  - `queued-input`：有排队消息未投递 —— 检查是不是要作废的旧消息（入队≠送达）。
  - `idle-no-terminal`：会话静默但无终态文件 —— 先 `zsession-wait` 做最终停判；
    停判为停 → 同会话续聊（SendToSession；报 sessionNotFound 先 OpenSession），不新建会话。
  - `interrupted-no-terminal`：被打断且未终态 —— 同会话续跑。
  - `finished`：终态文件 + 会话收敛 —— 进第 3 节。
- 用户归档/停止过的场不续跑；归档态在会话库不可见（session 表无归档字段），
  以用户口径为准，登记里记 `archived`。

## 3. 评分（S3）

1. `sol confirm-terminal <场名>` —— 四项检查全绿才继续；停判疑虑用 zsession-wait 做最终停判。
2. `sol set <场名> --status terminal`
3. `sol score-prep <场名>` —— 校验在跑 workflow=0、评分仓脏文件、给出清单命令。
   冻结纪律：清单冻结点 = 生成时刻评分仓 HEAD；此后到 workflow 结束期间评分仓不提交。
   两个评分 workflow 的清单冻结在同一 HEAD 时允许并行。
4. 生成清单 → validate → preflight（`score-prep` 输出的四条命令按序执行）。
5. CreateWorkflow（先加载 dynamic-workflows 技能）：固定评分 workflow、评分员模型按
   当前纪律、args `{manifest, finalize:true, analyze:true}`；盲评目录不预建。
6. 完成后入库：只暂存本批次文件（评分 json + experiments/清单三件 + inputs + round +
   scan + stats + INDEX/registry 聚合），提交；`sol set <场名> --status scored --note <批次与分数>`。
7. 汇报成本：净小时 / 输出 token / 请求数（评分记录里有）。

## 4. 场卡住与消息（S4）

- 续跑=同会话发消息，报 sessionNotFound 才 OpenSession；换了会话把新 id
  `sol set --session <新id>` 并记进评分记录。
- 发消息后：`sol verify-delivery <场名>` 确认 queuePending=0，再读宿主投递后的
  回复核实其动作，才允许说「已送达/已更正」。
- 需要立刻生效的更正：先打断会话当前轮，再发；发完仍走 verify-delivery。
- 终态前队列里不能留消息；已留的，预排一条带条件的作废/停止指令。

## 5. 归因与复盘（S5）

- 输入 = 本批全部评分记录 + 对照格数据。被用户排除的场次不进证据。
- 分析派分析档 subagent（GLM 中档）；每条结论必须带「证据场次 + 形态」；
  主会话抽查核实（行号/数字）后才采信。
- 归因三分法：链内可拦 / 评分侧 / 模型边界。评分侧与探针问题不私修，
  送对口会话（Benchmark设计-V1）裁决，以提交为准、不回信闲聊。
- 效率账必出：分数收益 ÷ 成本增量；成本回退先归因再推进。
- 单场不下结论；每格 2-3 场才算实证。跨形态比较必须带形态说明。

## 6. 改技能（S6）

- 只收「链内可拦」的归因；每版最小条款集，一条一个可证伪预期。
- 实施派实施档 subagent 或主会话小改；门禁：技能测试全绿 + word-scan 0 命中 +
  README 双语同步 + 版本 bump + 提交（版本纪律钩子会拦漏项）。
- 版本策略（2026-11-26 起，用户定）：一套技能、core/full 两个内置链、版本共享；
  迭代期只跑当期题，定稿后回归跑其余题。

## 7. 定时巡检（S0，每小时触发时）

1. `sol status` —— 一切正常（无 running 卡死、无 idle-no-terminal、无 queued-input）
   只回一行结论。
2. 红项逐条处理（第 2/4 节）；终态完成未评分的进第 3 节。
3. `ps aux | grep zqw-watch`：无本会话守望进程 → 按 quota-wait 技能重挂（后台）。
4. 评分仓 `git log -1`：对口会话有新提交 → 读提交说明处理并登记。
5. 巡检不派新场、不改技能版本、不重复已完成工作。
