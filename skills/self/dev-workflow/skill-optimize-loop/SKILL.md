---
name: skill-optimize-loop
description: >-
  Use when 派 benchmark 评测场、查评测场现状、给评测会话发消息或续跑、评分前准备、
  收场终态、每小时定时巡检、技能优化复盘、归因分析、判断 benchmark 本身是否要改，
  或说「跑一场评测」「这批场跑完了吗」「准备评分」「给某场发消息」「这一版技能要不要派场」
  「benchmark 合理性评估」。掌管评测场登记文件与机器门禁。
  Not for 技能本身的开发交付（用 tree-plant）、评分 workflow 脚本改动（用 workflow-authoring）、
  与评测无关的通用多会话等待（用 zsession-wait）。
---

# skill-optimize-loop

第一句路由：先跑 `sol status`（设置 `SOL_WORKSPACE` 指向评测工作区根）看现状，再按下表路由。

本技能用「登记文件 + 门禁与写入绑定」编排 skill↔benchmark 优化循环。现状陈述只允许引用
`sol status` 的即时输出；登记文件是场状态的唯一权威；门禁检查不过，登记不变。

## 核心原则

1. **陈述=即时查询**：汇报前重跑 `sol status` / `sol close`（检查模式），禁止引用上一轮结果或引擎快照。
2. **入队≠送达**：`sol verify-delivery` 队列清空才算投递，「已更正」还需读宿主投递后的回复核实动作。
3. **托管=定+做+报**：直接决定并执行，汇报写「选择/依据/撤回方式」；只停三类事：改 goal 本身、不可逆删除、范围变更。
4. **归因三分法**：结论归 链内可拦 / 评分侧 / 模型边界，标注证据场次与形态；`sol exclude` 过的场不进证据。

## 载体分配

| 载体 | 只用于 |
|---|---|
| 主会话（本技能执行者） | 编排、核对、综合裁决、入库提交、评分侧 subagent 派发与验收提交 |
| 独立评测会话 | 只跑 benchmark 场（CreateSession 显式宿主模型） |
| 固定评分 workflow | 只做评分（同冻结点可并行，见 score-ready 的 --allow-parallel） |
| 分析档 subagent | 归因/分析/设计（大中间输出、可丢弃） |
| 实施档 subagent | 已定方案的小改动实施，主会话验证后提交 |
| 等待 | 只用现成技能（zsession-wait / quota-wait），禁自研轮询 |

## 路由

| 用户意图 / 触发 | 操作 |
|---|---|
| 派新场 | 读 `references/lifecycle.md` 第 1 节：start-eval.sh → sol add（含定义卡+版本固定）→ sol prompt 建会话 → sol set --session → sol dispatch（门禁+写入一体） |
| 查现状 / 巡检 | `sol status`：summary.normal=true 只回一行结论；红项按第 2 节处置表行动 |
| 场到终态 / 评分 | `sol close`（终态门禁+写入）→ `sol score-ready`（评分门禁，打印四步命令）→ 固定 workflow → 入库（第 3 节） |
| 场卡住 / 发消息 / 续跑 | 读 `references/lifecycle.md` 第 4 节；发完消息 `sol verify-delivery` |
| 复盘 / 归因 | 读 `references/lifecycle.md` 第 5 节（排除场用 sol exclude） |
| 质疑 benchmark 本身 | 读 `references/benchmark-review.md`（四原则裁决） |
| 改技能版本 | 读 `references/lifecycle.md` 第 6 节；在跑场次全部 terminal 前技能仓不提交 |
| 环境自检 / 守望 | `sol doctor --session <本会话id>` |
| 事故防复发 | 读 `references/incident-clauses.md`（标注了哪些是机器强制、哪些是流程要求） |

## 关键约束

- [MANDATORY] **门禁与写入一体**：派场用 `sol dispatch`（不是 set --status dispatched）、收场用 `sol close`（不是 set --status terminal）、评分前 `sol score-ready`；绕过门禁改状态 = 违规。
- [MANDATORY] **批次纪律由门禁执行**：`sol add` 必填 `--batch`；`sol set --status scored` 必填 `--batch`（写 scoredBatch）；上一批未全部评完，下一批 dispatch 拒绝。
- [MANDATORY] **版本三层固定**：`sol add` 现场读取技能版本与提交号写进登记；`sol prompt` 把版本写进提示词；`sol score-ready` 把版本+提交号写进清单。在跑场次全部 terminal 前不提交技能仓。
- [MANDATORY] **评分只走固定 workflow**；入库只暂存本批次文件（清单 + 评分 json + 该批次的 inputs/round/scan/stats），禁整目录暂存。

---

## 标记说明

| 标记 | 含义 | 修改约束 |
|------|------|----------|
| `[HISTORICAL]` | 历史经验总结的规则。来自实际事故和教训 | **不允许删除或削弱**。只能补充 |
| `[MANDATORY]` | 流程强制要求。不遵守会导致流程失败或产生严重后果 | 必须严格遵守 |
| `[OPTIONAL]` | 可选步骤。根据实际情况决定是否执行 | 可按需调整 |
