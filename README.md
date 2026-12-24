# zsw-skills

个人 skills 与 agents 管理仓库。

[English](README.en.md) | 中文

## 仓库结构

```
skills/
  self/            原创 skill，按功能域分类
    dev-workflow/    常规开发流程（含双平台 workflow 脚本，见「workflow 双平台构建」）
    code-optimize/   代码优化
    thinking/        复杂问题
    prompting/       提示词与用语
    tools/           其他工具
  external/        收录的外部 skill
agents/
  self/            自用 agent（symlink 登记）
  external/        预留
scripts/           workflow 双平台构建与校验脚本
.archived/         已退役技能与产物归档（三技能谱系 V1-V6 全代，不入版本库，仅本机）
```

## Skills

### dev-workflow/ — 常规开发流程

三技能谱系（tech-design / dev-flow / delivery，V1-V6 全部代）已归档至 `.archived/`；现行交付技能为 tree-plant，一致性校准为 design-code-sync。

| Skill | 说明 |
|-------|------|
| tree-plant | 可执行规格交付技能（7.0，由 6.x 四文档流程形态转移而来）：扎根 = 写规格目录两文件（`layers.mjs` 层级/任务根/禁改路径/锁定 glob + `tests.mjs` 测试注册：输入、预期、测试耗时上限、资源、豁免证据，E2E 行登记先行）+ 导出用户意图快照 `run/intent.json` + root 冻结基线（骨架哈希 + 注释基线 + intent 指纹）；d1 目标攻击独立攻击者读用户原话对照交付，报告伴生 `goal-attack-<node>.json` 结构化引用清单，门禁做集合对表与引用逐字对照；生长 = 纯层序执行（同层并发、资源键互斥、层末集成），执行期不新增注释与文档（词法门禁拦截，指令注释白名单）；修剪 = 九份缺陷清单攻击骨架与测试注册一轮（攻击编排归宿主），攻击者落结构化清单 `run/prune-attacks/<组>.json`，宿主汇总 `run/prune-findings.json`，门禁机器对表（同 id 的 severity 必须一致、攻击者报出的发现不得从 findings 消失）+ 慢测试豁免指纹核对；finish = 双口径终裁（单条三关：墙钟 OR 上限、CPU unknown 只走墙钟分支不默认合格、硬超时绝对上限；整套第四关：墙钟合计 ≤ suiteWallLimitMs）+ 慢测试攻击队列（超 500ms 审查线自动入队，豁免须慢测试攻击者随叙述 md 产出的伴生清单 `run/reviews/slow-attack.json`（条目 caseId / verdict / fingerprint / reason）：门禁按清单对表 + 条目指纹与当前登记一致 + md 判定行同值核对，`run/exemptions.json` 由门禁 root 通过时回写，指纹不符即失效）+ 总耗时预估对比；完成证明以 `run/finish.json` 为唯一权威（terminal 单字段 + inputs[] 逐文件 sha256），人读视图经 `status --render` 按需渲染不落盘；流程档位 core/full 由 `flowTier` 配置键显式声明（规模六阈值校验，只升不降）；门禁 `cli/gate.mjs` 七命令（root/trunk/branch/prune/finish/status/explain），全部产物存任务仓外的全局产物目录（任务仓零污染）；同一 worktree 同一时刻只允许一个活跃交付（root 前置校验、finish 清理）；caseRunner 整站委托（外部 runner）已接线。6.x 评测基建（`scripts/probes/tree-plant/`、`scripts/tests/frozen-6x/`）随形态转移待按 7.0 重写 |
| trellis | 交付技能重设计（设计包定稿、实现中）：七个聚合 + 七台状态机（表外转移 fail-fast、唯一转移入口）、派生字段不落盘、跨聚合只存引用、追加式记录 + 查询派生当前值；`docs/0–4` 为唯一权威源（审计索引 / 领域模型 / 决策记录 / 实现设计 / 操作序列） |
| symbol-watchlist | 符号词表生成与自验工具（extract-backticks.mjs）：从设计文档提取反引号符号生成词表并自验 |
| design-code-sync | 校准代码实现与设计文档的一致性 |
| architecture-clean-domain-design | 以 DDD 与六边形架构为分析视角的领域建模与架构分析：统一语言、限界上下文、聚合不变量、圈层性质判定；只做映射与登记，不输出结构改造设计 |
| workflow-authoring | 双平台 workflow 撰写与观测接入规范：单源构建结构、GUI 泳道约束、观测接入五步、检查门禁与数据落盘 |
| skill-optimize-loop | 用 benchmark 评测优化技能的全程编排：v4 评测记录与改状态前的检查（skill-optimize 命令：优化目标与回合、协调写者、新建评测、确认结束、消息送达、评分准备、事件处置）+ 评测提示词生成 + 固定技能快照 + 等级×流程分类基准（超基准 120% 走真实终止；宿主停止能力不足时保持 stopping 等宿主逐项确认，不自动报已停止）+ 扣分原因分析规则（同一缺陷再现时做推倒重来的方案审查）+ PreToolUse 拦截与提交前回合核对 + 题目和评分标准是否合理的判断标准 |

内部模块 `dev-workflow/conformance-plane/` — 设计义务一致性控制平面（design-code-sync-v2 引擎的领域核；模块地图与命令见 `skills/self/dev-workflow/conformance-plane/README.md`）：

| 子目录 | 说明 |
|--------|------|
| kernel/ | 状态仓（append-only 事件 JSONL + 快照 + 单写者锁）、确定性 fold、证据哈希失效、事实 schema（全文事件词表唯一权威登记处） |
| extractors/ + checkers/ | conformance 绑定义务提取（覆盖率分母只含绑定义务）、checker registry（退出契约 0/10/20）、语义缓存、backlog 采纳闭环 |
| workspace/ + changeset/ + integration/ | 真实路径仓库清单、隔离 worktree sandbox（正式仓零写入）、多仓补丁 manifest、集成器唯一写入门径（apply 预检 + 宿主挂钩 + 两阶段提交）、文档提案裁决闭环 |
| reports/ | 四层结论派生（scriptStatus / engineOutcome / integrationOutcome / deliveryOutcome，全部从事件流 fold 计算）与五视图渲染（current/final/matrix/trajectory/ledger，落盘设计包 `<name>/v2/`） |
| migration/ | 旧 final 导入（alias + 人工映射裁决 + 四项结构校验 + 幂等重放）与按包灰度切换（cutover 标记、旧档改名归档 + tombstone 指针、Unarchived 复活通道） |

### code-optimize/ — 代码优化

| Skill | 说明 |
|-------|------|
| code-simplify | 简化代码：清理重复、死代码与本次改动 |
| code-harden | 代码生产就绪加固：异常分级、重试策略、失败语义、错误处理策略裁决 |
| code-domain-review | diff 业务逻辑正确性审查：对抗式验证意图达成、边界条件、错误路径、副作用与聚合不变量核对，内嵌 review-fix-loop 兼容 reviewer |
| code-arch-review | 单次架构走查（improve-codebase-architecture 方法论本体）：模块深浅、接缝、可测试性、依赖健康双视角，产出候选卡只审不改 |
| code-overdesign-audit | 审计过度设计与投机抽象，产出可裁决的简化候选 |
| architecture-decay-audit | 审计架构腐化：补偿机制堆积、绕弯设计等，产出可裁决的腐化清单与修复方向 |
| architecture-improve-loop | 架构改进循环：审查、修复、复审，直接落地改进候选而不止出报告 |
| test-quality | 测试设计与分层，最大化单位时间抓 bug 价值 |

### thinking/ — 复杂问题

| Skill | 说明 |
|-------|------|
| rethink | 跳出局部修补循环、从全局重新审视问题的思维框架 |
| head-on-fix | 从根源解决问题：先查清成因再动手、修法落在成因处、修到不再发生、验证后才说完成、说话带依据；正文做判定与路由，执行细节含绕路手段红绿灯表与三处带输出的自查（`references/execution.md`） |

### prompting/ — 提示词与用语

| Skill | 说明 |
|-------|------|
| meta-prompt-guidance | AI agent 提示词的设计、编写与审查方法论 |
| meta-words-guidance | 用语审查：清理黑话与难懂词，附裁决词表与扫描脚本 |

### tools/ — 其他工具

| Skill | 说明 |
|-------|------|
| anysearch | 统一搜索：通用 web、新闻、URL 提取/爬取，垂直结构化检索（股票/CVE/论文/专利）与批量并行搜索 |
| browser-automation | 网页/Electron 调试：截图、元素检查、UI 交互、网络监控 |
| npm-trusted-publisher | 检测项目公开包并配置 npm trusted publisher（GitHub Actions/GitLab/CircleCI OIDC）：扫描 pending changeset、区分新包/存量包、幂等执行 npm trust；工具自身零凭据读写，鉴权全由 npm CLI 配置链与环境变量承接 |
| quota-wait | 模型套餐额度耗尽时挂起任务或设后台等待检查点；自带 CLI 轮询套餐额度，恢复或到点自动返回 |
| user-memory | 记录与读取用户偏好、习惯 |
| worktree-manipulate | bare repo + worktree 工作区管理唯一入口 |
| zsession-wait | 等待 / 监控另一个 zcode 会话完全停止（会话静默 + subagent / workflow / 后台 bash 全收尾）的旁观 CLI；判「停止」不判「成功」 |

### external/ — 收录

| Skill | 上游 | 说明 |
|-------|------|------|
| drawio-skill | [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill) | drawio 图表绘制：流程图、架构图、ER 图 |
| emil-animate-designer | [emilkowalski/skills](https://github.com/emilkowalski/skills) | 动效方法论路由入口，9 个子 skill 收录于 `sub-skills/` |
| handoff | 收录 | 将当前会话压缩成交接文档 |
| impeccable | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | 前端界面设计、打磨与审查 |
| improve-codebase-architecture | 收录 | 架构改进与重构机会识别 |
| teach | 收录 | 交互式教学 |
| visual-explainer | 收录 | 自包含 HTML 可视化产物：图表、diff 审查、项目回顾 |

## workflow 双平台构建

dev-workflow 系 skill 的 workflow 脚本同时维护 zcode 与 pi 两个平台的版本，以单源方式管理：

- 源：`skills/self/dev-workflow/workflows/src/`，每对脚本一个 `*.shared.ts` 单源公共体加双平台壳模板
- 产物：zcode 侧 `workflows/*.dwf.ts`，pi 侧 `workflows/pi/*.js`

`scripts/` 下的校验脚本，staged 变更涉及 workflow 源或产物时由 pre-commit（`core.hooksPath` 指向 `.githooks/`）执行：

| 脚本 | 说明 |
|------|------|
| build-workflows.mjs | 从 `workflows/src/` 构建双平台产物 |
| check-workflow-parity.mjs | zcode/pi 双平台产物对账校验 |
| check-workflow-types.mjs | 用平台 facade 声明（`wf-facade.d.ts`）对 zcode 产物跑 tsc strict |

## Agents

skill 内嵌 agent 以 symlink 登记在 `agents/self/`，实体单一事实源在所属 skill 目录内，禁止复制副本进来形成双源。`agents/external/` 预留。
