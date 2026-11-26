---
name: skill-optimize-loop
description: >-
  Use when 派 benchmark 评测场、管理评测场在途状态、评分前准备、技能优化复盘、
  归因分析、判断 benchmark 本身是否要改，或说「跑一场评测」「这批场跑完了吗」
  「准备评分」「这一版技能要不要派场」「benchmark 合理性评估」。
  掌管评测场登记文件与机器门禁的技能优化闭环。
  Not for 技能本身的开发交付（用 tree-plant）、评分 workflow 脚本改动（用
  workflow-authoring）、与评分无关的通用多会话等待（用 zsession-wait）。
---

# skill-optimize-loop：技能优化闭环

以「评测场登记文件 + 机器门禁」驱动 skill↔benchmark 优化循环的编排技能。一切现状
陈述只允许引用 `sol status` 的即时输出；登记文件是场状态的唯一权威。

## 核心原则

1. **陈述=即时查询**：汇报前重查硬指标（`sol status` / `sol confirm-terminal`），禁止用上一轮结果或引擎快照口径说话。
2. **入队≠送达**：消息投递要 `sol verify-delivery` 确认队列已空，且读过宿主投递后的回复才算「已更正」。
3. **托管=定+做+报**：直接决定并执行，汇报写「选择/依据/撤回方式」；只停三类事：改 goal 本身、不可逆删除、范围变更。
4. **归因三分法**：每个结论归到 链内可拦 / 评分侧 / 模型边界，并标注证据场次与形态；被排除的场次不得进入改进证据。

## 载体分配（谁做什么）

| 载体 | 只用于 |
|---|---|
| 主会话（本技能执行者） | 编排、核对、综合裁决、入库提交、对口会话通信 |
| 独立评测会话 | 只跑 benchmark 场（CreateSession 显式宿主模型） |
| 固定评分 workflow | 只做评分（唯一合法评分载体，同冻结点可并行） |
| 分析档 subagent | 归因/分析/设计类（大中间输出、可丢弃） |
| 实施档 subagent | 已定方案的小改动实施，主会话验证后提交 |
| 等待 | 只用现成技能（zsession-wait / quota-wait），禁自研轮询 |

## 路由

| 用户意图 / 触发 | 操作 |
|---|---|
| 派新场（或评估能否派） | 读 `references/lifecycle.md` 第 1 节，按序跑 `sol verify-dispatch` → `start-eval.sh` → `sol add` → `sol prompt` 建会话 |
| 查在途场现状 / 巡检 | 跑 `sol status`，只处理非正常行；一切正常只回一行结论 |
| 场到终态 / 准备评分 | 读 `references/lifecycle.md` 第 3 节：`sol confirm-terminal` → `sol score-prep` → 固定 workflow → 入库 |
| 场卡住 / 要发消息 / 续跑 | 读 `references/lifecycle.md` 第 4 节（续跑不重建；`sol verify-delivery`） |
| 评分完成后复盘 / 归因 | 读 `references/lifecycle.md` 第 5 节（归因三分法 + 效率账，分析派 subagent，主会话核实后采信） |
| 质疑 benchmark 本身（题面/评分口径/探针） | 读 `references/benchmark-review.md`（四原则裁决大流程） |
| 改技能版本 | 读 `references/lifecycle.md` 第 6 节（条款门禁：测试/用语/双语 README/版本 bump） |
| 每小时定时巡检触发 | 读 `references/lifecycle.md` 第 7 节（巡检只处理红项；不派新场、不改版本） |
| 出过的事故怎么防复发 | 读 `references/incident-clauses.md`（事故条款，[HISTORICAL]） |

## 关键约束

- [MANDATORY] **派场必须走机器门禁**：`sol verify-dispatch` 不过不得 CreateSession；上批未评完（派出/在跑/已终态未评分）或并行达上限时禁止派场。
- [MANDATORY] **登记是唯一写入点**：场的状态变化必须 `sol set`，手工改登记文件或绕过登记直接派场/评分都算违规操作。
- [MANDATORY] **定义卡先行**：`sol add` 必须带 `--card`（本格测什么/技能版本/可证伪预期）；无定义卡的场 `sol prompt` 与 `sol verify-dispatch` 都会拒绝。
- [MANDATORY] **评分只走固定 workflow**，评分前跑 `sol score-prep`（在跑 workflow=0、评分仓无本批外脏文件、清单冻结校验）。
- [MANDATORY] **不可逆动作先列清单**：删除/覆盖前列出将影响的对象，执行后逐项报结果。

---

## 标记说明

| 标记 | 含义 | 修改约束 |
|------|------|----------|
| `[HISTORICAL]` | 历史经验总结的规则。来自实际事故和教训 | **不允许删除或削弱**。只能补充 |
| `[MANDATORY]` | 流程强制要求。不遵守会导致流程失败或产生严重后果 | 必须严格遵守 |
| `[OPTIONAL]` | 可选步骤。根据实际情况决定是否执行 | 可按需调整 |
