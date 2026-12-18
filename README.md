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
| tree-plant | 树形交付技能（从零新线，不背 delivery 谱系）：扎根（背景拆解→方案草稿→论据事实核查三分类）与生长（主干 TDD 实机跑通→长枝→长叶补异常与单测→修剪对抗一轮→收获机器裁决）；事实核查 + 一轮定向对抗审查 + 机器终态裁决三件事之外全部还给模型，配六道确定性 gate（tree-plant.mjs）与九份来自历史捕获的缺陷检查清单；2.2.0 起支持角色分工——设计/核实/攻击/复审按「深评角色」派发环境最强档（`.tree-plant.json` 的 `subagentRoles` 映射），宿主承担调度与机械执行（3.0.0 起 subagentRoles.deepReview 必配，未配置即红）；2.3.0 起渐进式两档——默认 core 流程轻量起步（D1 适用性表命中——①破坏性操作有或②③全有——或主干首跑失败时升 full 流程），core 流程终点 `finish` 轻量终裁；2.5.0 起实机 case 并发执行——`.tree-plant.json` 的 `caseConcurrency`（`"auto"` 自适应缺省：监控 CPU/内存/磁盘自动升降并发，整数固定并发，`1` 串行回退），并发下未通过的 case 自动独占复验（单独重跑一次，通过即判通过），深评降级登记由 harvest/finish 机器逐点核对；2.6.0 起交付树自包含——full 流程完成证明带修剪发现摘要（计数与不修清单随交付入库），harvest/finish 机器检查文档引用的仓库内路径必须已入库（引用 `.run/` 等被忽略路径 = 红），格式演进处置按内容二选一（迁移实现，或显式不迁移+代价），题目全称失败句在设计文档按调用点逐行枚举，廉价平台契约项直接实现、登记取舍只留给高成本项；2.7.0 起缺陷检查清单与设计表补三类历史盲区——安全依据「建立后被改写」探针（动作执行前按当前状态重验依据，sv15 B 场封顶归因）、只读目录写入口按「建目录/写文件」两调用点分别注入失败、流式处理流结束对残余缓冲收尾解析（末条无终止符不丢），题目无条件保护句逐行入「开关与状态转移表」（状态列逐类枚举改写者，每行一条「改写后保护仍成立或动作拒绝」的验收 case），修复期补同构漏口核查（升格 case 覆盖破坏不变量的全部步骤，共享调用点每入口复跑同一注入）；2.8.0 起保护范围来源必答与机器变异——方案对比表加「保护范围来源」必答列（每个候选回答来源取自哪里、实验命令能不能改写它，默认取宽读法按物理枚举），修剪 fixed 发现的自报变异证据改为机器变异记录（门禁删命中行复跑 reproCmd 必须转红，自报文本不再被接受），交付文档出现流程内部编号须附「编号对照」小节（无对照表 = harvest 红），case 形态分层（「形态」列登记 真机/轻量，trunk 保持真机不可退让，终裁按登记形态全量重跑兜底不撤）；2.9.0 起机器变异复跑重设计为两段式——先按 `caseConcurrency` 并发做基线预检（不摘代码跑一次，必须绿并量出健康时长），再全局串行逐条摘行复跑（探针经模块导入互相牵连，两个变异同时上盘会让别的文件的探针转红——并行会产生假判定），判定二值化（变异后非零退出 = 杀死，零退出 = 存活红），挂起、超软上限（基线时长 × 2 + 20 秒）、预算到点记「未验证」不红不绿（进结束报告残余风险与完成证明单列节，交用户/评分方人工复核），整段总预算 540 秒、最坏约 9 分 10 秒自行结束；共享执行器改为进程组终止（SIGTERM 2 秒后升级 SIGKILL、后代进程全清——实机 case 超时行为连带修复：孤儿进程不再残留、不理会 SIGTERM 的命令 5 秒内被杀），宿主对 prune/harvest 门禁显式给足超时预算（禁止分钟级 timeout 包裹门禁重复重跑）；2.12.0 起门禁缺陷批修与变异去字面化——acceptance 数据行列数与表头不一致即红（「并发约束/形态/超时」可选列整列静默失效的口子封掉），core 流程 finish 的 trunk 形态约束放宽为「至少一条 trunk 行真机」（full 流程 trunk 行仍全部真机），设计文档主干/枝清单剥反引号与引号包裹后匹配（反引号清单不再整张失配触发重跑），case 超时可配（`.tree-plant.json` 的 `caseTimeoutMs` + acceptance 可选「超时」列按 case 覆盖——300 秒硬顶逼人收窄测试的实证），门禁失败时全部失败项写 `.run/<阶段>.problems.json` 并在结论行后逐项完整打印（tail 漏项盲目重跑 20 分钟的事故不再复发），文档路径提取收紧（行文里的「.js」「bash.js」片段不再当未入库路径报红——sv20 误报 18 条的实证），验收命令黑名单去子串匹配（只按 runner 名精确匹配——为避「mock」字样改命令行的实证；mock/假宿主语义禁止由 card-07 对账与真机判定承担）；3.0.0 起协议层重构——按任务形状装配：D1 产出适用性表（破坏性操作/并发共享状态/不可信输入三问各答有或无并附证据）取代五维自评，深评角色 subagentRoles.deepReview 必配（未配置 root 与终裁即红，「未配置宿主自任」废除；派发不填档位继承宿主档位）、范围核对改任务根与禁改路径（全部枝共用 root 基线，first-parent 不含合并上游改动，逐枝文件清单退役），修剪发现先分级（severity 1–4 + reproCost + 修复波次 + 资源键，严重度一级必须修、全部波次落地只回归一次），验收锚列与用户可见结果清单（外观类 case 必须对照基准产物，主干通过接一次人工验收点——只落证据不停等），运行身份具名化（--run/TP_RUN：配置 .tree-plant/<名>.json、记录 .run/tree-plant/<名>/、未知配置键报错、文档目标被占用报错、status/explain 只读命令、abort 标记拒跑、清洁度按任务根、环境盘点四行复用项目既有验证入口、evidenceRoots 别名引用多仓证据、case 资源键排程与副作用沿用、caseTimeoutMs/testTimeoutMs 独立超时、验收命令关键词核对换事实核对、进程组退出兜底 SIGKILL、SKILL.md 拆成协议核心加 reference/ 六张阶段卡）；4.0.0 起 full 流程收敛为六 gate（root → trunk → branch×N → leaf → prune → harvest），保护承诺全部落到设计表行处置与验收 case 加修剪机器变异；5.0.0 起 full 流程收敛为五类 gate（root → trunk → branch×N → prune → finish，status/explain 为只读命令），`leaf`/`harvest` 删除，core 与 full 都止于同一个 `finish`——全部改动结束后 finish 重新执行测试套件、类型检查与全部 case，trunk/branch 只作早期诊断；流程档位按四文档与运行记录存在判定，`chain`/`upstream`/`designApproved` 配置删除；文档变化只重跑 root、交付内容（交付文件/findings/coverage/清单）变化只重跑 prune，均以 finish 结束，首次 root 的 baseCommit 不前移；「副作用」列删除——触发外部动作的 case 必须隔离成可重跑形态，人工验收点不替代 case；`caseConcurrency` 未配置 = 固定 1，显式 `"auto"` 才自适应（独占、前置、资源键、独占复验、进程组清理保留；资源列只承诺同一次并发运行内同名资源串行）；「开关与状态转移表」新增「保护」列（保护=是的行必须引用真实验收 case，出现登记即红）；九份缺陷清单的回报格式收敛为单源；5.0.1 起进程组宽限期可用环境变量 TP_GRACE_MS（毫秒，缺省 2000）覆盖——测试把时序等待调到最小可行值；6.0.2 起设节点目标攻击——独立攻击者经会话读取工具读用户原话、先独立复述用户目标再对照当前交付（范围决定必须追到用户的一句话，发现走裁决出口，环境无会话读取工具时登记 `run/goal-attack-degraded.json`），修剪登记出口收紧到三、四级，目标清单「来源原句」列逐行非占位核对，托管授权生效的前置 = 用户确认过范围清单（root 后长枝前呈报并停等一句确认）；6.0.3 起攻击记录须含五节结构与「判定：」行、core 单刀（d1 由 root/trunk 核，finish 节点仅 full）、登记 `session` 后门禁逐条核对报告的用户消息覆盖、修剪对账攻击者落盘（severity 改写与删发现 = 红）、攻击状态（已执行/降级未执行）写进 finish.json 与完成证明，连续 3 次运行无独立检出增量按降级条款降档；6.2.0 起设计阶段带删减表（奥卡姆剃刀）——D1 产出功能与用例删减表（目标清单后、适用性表前：逐功能、逐用例问删了会怎样、能否被替代，决策四值 保留 / 删除 / 合并到 F# / 简化为，先用最小功能集约束适用性三问与方案对比）与实体删减表（方案对比后：范围是方案触及的领域上下文内全部新增、既有改动、既有复用与拟删除的对象，形态分领域概念 / 实现载体），full 写 design.md、core 写 acceptance.md「目标与边界」节（同表同款），门禁只核事实——编号 G/F/E 精确对账、合并目标存在且为保留或简化行、每个目标至少被一条保留功能承接、保留功能必在至少一枝、删除功能不得出现在枝表与用户可见结果清单、保留实体的存在理由不得只剩已删功能；D1 目标攻击报告第三节加「删减复核」子表逐 F/E 编号给支持 / 反对 / 待核实（全部保留同样复核，门禁核子表在场与编号覆盖）；删减决策依赖的可核实断言进 D2 方案前提簇，实现期前提被推翻走 D5；题目提及的能力可合并 / 简化、不得删除；托管前置呈报范围清单含两张删减表的全部非保留行与保留项复核状态；防复辟第 1 问由用户裁决豁免，豁免时无实测检出依据，删减复核出现攻击者先于 D1 自评的应删候选后补登记 |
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
