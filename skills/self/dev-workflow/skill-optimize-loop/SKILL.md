---
name: skill-optimize-loop
version: 0.7.0
description: >-
  Use when 用 benchmark 评测来优化一个技能：新建评测、查评测进度、给评测会话发消息或让它接着跑、
  评分前准备、确认评测结束、每小时定时检查、分析扣分原因并改技能、判断题目和评分标准本身要不要改。
  常见说法：「跑一轮评测」「这批评测跑完了吗」「准备评分」「给那个评测会话发个消息」
  「这一版技能要不要再跑一轮」「benchmark 合理吗」。
  Not for 技能本身的开发交付（用 tree-plant）、评分流程程序的改动（用 workflow-authoring）、
  和评测无关的等待（用 zsession-wait）。
---

# skill-optimize-loop

用 benchmark 评测反复检验一个技能：跑评测、评分、找原因、改技能、再跑。本技能安排全过程，并用一个程序把每一步管住：每一步先检查，检查不过就不让往下走。

第一件事：设置 `EVAL_WORKSPACE`（评测工作区根目录）和 `EVAL_DB`（会话数据库），跑 `skill-optimize status`，再按「接下来做什么」一节决定。

## 几个词的意思

| 词 | 意思 |
|---|---|
| 评测 | 一次完整的 benchmark 评测：一个评测会话，加它的工作目录。 |
| skill-optimize | 本技能自带的命令行程序 `scripts/skill-optimize.mjs`。它记录每个评测的进度；改记录之前先检查条件，不满足就拒绝。 |
| 评测记录 | 程序记录评测进度的文件：`<评测工作区>/scripts/field-registry.json`。它是评测进度的唯一依据。 |
| 评测工作区 | 跑评测的目录。每道题、每个评测各有一个工作目录，评分目录也在它下面。 |
| 技能类型 | 被测技能用哪种方式跑。bare 不用技能，用来对照；core 是技能的轻量流程；full 是技能的完整流程。 |
| 中途转 full | 评测按 core 启动，中途按技能自己的判断改走 full。 |
| 批次 | 同一批启动的几个评测，共用一个批次号。 |
| 评测说明 | 新建评测前写的一句话：这次测什么、技能哪个版本、预期看到什么结果。 |
| 预期结果 | 事先写好的、能判断对错的结果。 |
| 评分目录 | `<评测工作区>/rubric`。它是一个独立的 git 仓库，放着评分标准、评分程序和历次评分结果。 |

## 必须做到的事

1. **汇报现状必须现查。** 汇报前重跑 `skill-optimize status`，不引用上一轮的结果，不引用 ZCode 界面显示的状态。
2. **消息排进队列不等于送到。** `skill-optimize verify-delivery` 显示队列为空才算送到。要说「已更正」，还要读评测会话的回复，确认它照做了。
3. **用户授权托管后，主会话自己决定并执行，只汇报。** 汇报写三样：选了什么、依据是什么、怎么撤回。只有三类事要停下来问用户：改目标、不可逆的删除、变更范围。
4. **扣分原因分三类**：技能流程本身能拦住的、评分标准的问题、模型能力的边界。每条结论写明证据出自哪次评测、是哪种情况。被排除的评测不作为证据。
5. **耗时和 token 有上限。** 每个等级有基准，超过基准 120% 必须审查，见 `references/lifecycle.md` 第 7 节。

## 谁做什么

| 执行者 | 只负责 |
|---|---|
| 主会话（执行本技能的会话） | 统筹、核对、做决定、提交。具体改动派子代理。 |
| 评测会话 | 只跑一道 benchmark 题。 |
| 评分流程 | 只评分。 |
| mid 子代理 | 分析原因、架构设计、审查、修改评分标准。 |
| worker 子代理 | 耗时统计、实施已经定好方案的改动。 |
| 后台等待任务 | 等某个条件成立。只用现成工具：zsession-wait、quota-wait、`skill-optimize watch`。 |

## 接下来做什么

| 要做的事 | 去看 |
|---|---|
| 新建评测 | `references/lifecycle.md` 第 1 节 |
| 每小时定时检查 | `references/lifecycle.md` 第 0 节 |
| 评测在跑，判断状态、决定怎么处理 | `references/lifecycle.md` 第 2 节 |
| 确认评测结束、评分 | `references/lifecycle.md` 第 3 节 |
| 评测停住、发消息、让它接着跑 | `references/lifecycle.md` 第 4 节 |
| 分析扣分原因 | `references/lifecycle.md` 第 5 节 |
| 改技能 | `references/lifecycle.md` 第 6 节 |
| 耗时和 token 超线、评测超时终止 | `references/lifecycle.md` 第 7 节 |
| 改本技能自己 | `references/lifecycle.md` 第 8 节 |
| 怀疑题目或评分标准本身有问题 | `references/benchmark-review.md` |
| 查某条规则是程序检查还是靠遵守 | `references/rules.md` |
| 环境自检 | `skill-optimize doctor --session <本会话id>` |

程序检查的事（[MANDATORY]）：新建评测用 `skill-optimize dispatch`，确认结束用 `skill-optimize close`，评分前用 `skill-optimize score-ready`。直接改状态绕过检查，算违规。

## 标记说明

| 标记 | 含义 | 修改约束 |
|------|------|----------|
| `[HISTORICAL]` | 从实际事故总结出来的规则 | 不允许删除或削弱，只能补充 |
| `[MANDATORY]` | 必须遵守的要求 | 不遵守会让流程出错 |
| `[OPTIONAL]` | 可选步骤 | 按实际情况决定 |
