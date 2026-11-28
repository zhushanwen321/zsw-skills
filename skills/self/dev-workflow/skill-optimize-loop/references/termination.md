# 真实终止

## 唯一入口

`skill-optimize terminate <评测名> --reason "<原因>"` 是唯一终止入口（旧 abort 已停用）。命令先把评测置为 stopping（同时标记排除：不计入证据、不能评分），生成结构化 stopPlan，不得先登记 aborted。

每次终止分配唯一 terminationId。stopPlan 覆盖六项停止范围：打断当前执行轮、停止评测会话和它派出的全部子会话的后台任务、停止全部子会话、清空排队输入、取消定时唤醒并抑制迟到通知、清理评测派生的进程组。每项标当前能力：cli-unavailable（外部 CLI 做不了，也没有数据）或 host-action-required（能从会话库核实事实、列清单，执行要宿主做）；能核实的事实（最近活动、子会话清单、在途工具、排队输入）写进各项的 dbFacts 作辅助证据。

## 停止证据

- 每一项要有宿主确认的停止证据才算完成：`terminate <评测名> --evidence <json文件>`（每项含 confirmed、method、at、actorSession；可重复给；confirmed=false 只是登记，不算确认）。
- stopPlan 全部确认、且含迟到通知抑制已生效，才进入 aborted。这是「真实停止」的唯一达成方式：不增加静默等待，也不用归档或排除代替。
- 没有宿主逐项确认的证据，评测一直保持 stopping；status 把 stopping 列进待处理清单（terminationId、第几次停止尝试、还没确认的项）。不得输出「已停止」「已清干净」，也不得把永久停在 stopping 当作自动止损验收通过。

## 重复执行与迟到活动

- terminate 重复执行：无新活动且无未完成动作时只返回现状；发现新活动或未完成动作时重新执行停止并递增 stopAttempt，保留同一 terminationId，不清空已有证据和分析文档。
- `reconcile <评测名>`：从会话数据库只读核对终止标记之后，根会话和全部子会话有没有新请求、新在途工具、排队输入、在跑评分流程。有就回到 stopping、追加停止异常、递增 stopAttempt 并刷新 stopPlan；静默不作为停止证据，不自动进入 aborted。
- 终止之后到达的后台完成通知、定时任务、排队输入只能记录异常，不能再次启动模型轮次、工具或 workflow；停止启动后出现的任何新活动都属于异常，范围覆盖全部历史会话及其后代。

## 归档不是停止

- 归档（`set --status archived`）只是整理会话记录，不是停止证据，也不能代替终止标记。
- 评测在终止流程里（stopping）时不能确认正常结束（close 拒绝），也不能评分。
- 被终止完成的评测（aborted）不评分，但必须做分析：分析文档路径用 `set <评测名> --analysis <路径>` 登记（只对 aborted 的评测有效，路径按评测工作区根解析）；没登记之前 status 一直把它列在 abortedNeedAnalysis 里。

## 宿主能力边界（当前事实）

外部 CLI 能读会话库判断评测会话和它派出的全部子会话、以及在途轮，但不能枚举或停止其他会话的后台任务和进程组；没有终止标记存储和迟到通知抑制；InterruptSession 由宿主主会话执行。因此：

- stopPlan 各项保持 cli-unavailable / host-action-required，评测保持 stopping，直到宿主逐项确认停止证据。
- 不能承诺自动清理评测会话和它派出的全部子会话、后台任务及相关进程；能力不齐全时输出未完成清单和精确人工处置项。
- 进程归属不靠工作目录字符串或临时进程搜索猜测；数据库和进程表只能作辅助证据，不能冒充宿主的真实任务登记。
