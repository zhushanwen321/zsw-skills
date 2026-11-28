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
| tree-plant | 树形交付技能（从零新线，不背 delivery 谱系）：扎根（背景拆解→方案草稿→论据事实核查三分类）与生长（主干 TDD 实机跑通→长枝→长叶补异常与单测→修剪对抗一轮→收获机器裁决）；事实核查 + 一轮定向对抗审查 + 机器终态裁决三件事之外全部还给模型，配七道确定性 gate（tree-plant.mjs）与九份来自历史捕获的缺陷检查清单；2.2.0 起支持角色分工——设计/核实/攻击/复审按「深评角色」派发环境最强档（`.tree-plant.json` 的 `subagentRoles` 映射），宿主承担调度与机械执行（3.0.0 起 subagentRoles.deepReview 必配，未配置即红）；2.3.0 起渐进式两档——默认 core 链轻量起步（D1 目标清单复杂度五维评分 ≥4 或主干首跑失败时升 full 全链），core 链终点 `finish` 轻量终裁；2.5.0 起实机 case 并发执行——`.tree-plant.json` 的 `caseConcurrency`（`"auto"` 自适应缺省：监控 CPU/内存/磁盘自动升降并发，整数固定并发，`1` 串行回退），并发下未通过的 case 自动独占复验（单独重跑一次，通过即判通过），深评降级登记由 harvest/finish 机器逐点核对；2.6.0 起交付树自包含——full 链终态证明带修剪发现摘要（计数与不修清单随交付入库），harvest/finish 机器检查文档引用的仓库内路径必须已入库（引用 `.run/` 等被忽略路径 = 红），格式演进处置按内容二选一（迁移实现，或显式不迁移+代价），题面全称失败句在设计文档按调用点逐行枚举，廉价平台契约项直接实现、登记取舍只留给高成本项；2.7.0 起缺陷检查清单与设计表补三类历史盲区——安全依据「建立后被改写」探针（动作执行前按当前状态重验依据，sv15 B 场封顶归因）、只读目录写入口按「建目录/写文件」两调用点分别注入失败、流式处理流结束对残余缓冲收尾解析（末条无终止符不丢），题面无条件保护句逐行入「开关与状态转移表」（状态列逐类枚举改写者，每行一条「改写后保护仍成立或动作拒绝」的验收 case），修复期补同构漏口核查（升格 case 覆盖破坏不变量的全部步骤，共享调用点每入口复跑同一注入）；2.8.0 起维度交叉门禁与判定输入分档——保护行加「判定输入清单」必答列（判定读取的每个状态标注来源四分类：不可变对象/工具自有且已校验的副本/工具内存态/共享可变状态，来源含共享可变状态即对手入口，行内附对手动作与平台文档出处），方案对比表加「保护范围来源」必答列（每个候选回答来源取自哪里、实验命令能不能改写它），登记出口按承诺强度分三档（一档「工具不碰受保护对象」二档「保证不了就拒绝」没有登记出口，三档恢复与受保护范围读法写「裁决请求：选定读法+代价+反例」交用户/评分方裁决，默认取宽读法按物理枚举），`xvalidate` 门禁把「运行前环境形态 × 对手动作」逐格实跑（判据只读文件系统与回执 isError，机器变异佐刀——变异体必须被网格杀死，同一保护行两轮修复上限、第三次仍红终态转 blocked-needs-user），修剪 fixed 发现的自报变异证据改为机器变异记录（门禁删命中行复跑 reproCmd 必须转红，自报文本不再被接受），交付文档出现流程内部编号须附「编号对照」小节（无对照表 = harvest 红），case 形态分层（「形态」列登记 真机/轻量，trunk 保持真机不可退让，终裁按登记形态全量重跑兜底不撤）；2.9.0 起机器变异复跑重设计为两段式——先按 `caseConcurrency` 并发做基线预检（不摘代码跑一次，必须绿并量出健康时长），再全局串行逐条摘行复跑（探针经模块导入互相牵连，两个变异同时上盘会让别的文件的探针转红——并行会产生假判定），判定二值化（变异后非零退出 = 杀死，零退出 = 存活红），挂起、超软上限（基线时长 × 2 + 20 秒）、预算到点记「未验证」不红不绿（进终态报告残余风险与终态证明单列节，交用户/评分方人工复核），整段总预算 540 秒、最坏约 9 分 10 秒自行结束；共享执行器改为进程组终止（SIGTERM 2 秒后升级 SIGKILL、后代进程全清——实机 case 超时行为连带修复：孤儿进程不再残留、不理会 SIGTERM 的命令 5 秒内被杀），宿主对 prune/harvest/xvalidate 门禁显式给足超时预算（禁止分钟级 timeout 包裹门禁重复重跑；xvalidate 不得为避开环节主动后置）；2.10.0 起维度取值双源合并与排除出口收紧——长叶期新增「对手派发」（深评角色，对抗者输入只有题面路径与设计表保护承诺清单，不给实现代码、设计文档与已有取值，为每条承诺构造「回执成功而承诺不成立」的环境形态与对手动作，无法转译为命令的路径以 hints 原样保留），gate 把对抗取值与宿主取值并集合并（同名去重）后才校验、跑网格，宿主漏行的对手取值当场红，对抗产物缺失且降级登记无记录 = 红；保护行 exclude 从单方面豁免收紧为裁决请求（一句话摘要 + 选定读法/代价/反例三要素，缺一即红），不阻塞网格但以 excluded 类别记入终态证明「机器变异未验证」节随交付入库；红格判据三类型（absent-from-disk 缺省「不删/不碰对象」/ in-commit「对象不得进提交树」/ log-consistent「提交记录与磁盘状态一致」），「判据读提交变更清单」类承诺由 in-commit 正常网格化，无法以判据形态不便为由排除；2.11.0 起 xvalidate 门禁崩溃容错与网格耗时实测——格内只读/权限/缺失类文件系统异常按格记 `cell-error`（错误类别与消息，不崩溃、不产生假判定，与「未验证」同语义进残余风险），沙箱清理前放开目录权限、清理失败记警告不再整轮作废；网格总预算改为失控防护硬顶（缺省 60 分钟，`TP_XVALIDATE_TOTAL_TIMEOUT_MS` 可调，正常场 ~23 分钟量级跑完），硬顶到点记 `budget-exceeded` 进报告并中止——网格全乘积必须完整跑完、验证强度不降，实测耗时（总耗时/实跑格数/单格均时）落 `.run/timing-xvalidate.json`；2.12.0 起门禁缺陷批修与变异去字面化——工作区污染快照改从 git 取文件清单（被忽略的构建产物不比对）且符号链接只记目标不读内容（带符号链接的仓库不再崩），acceptance 数据行列数与表头不一致即红（「并发约束/形态/超时」可选列整列静默失效的口子封掉），core 链 finish 的 trunk 形态约束放宽为「至少一条 trunk 行真机」（full 链 trunk 行仍全部真机），设计文档主干/枝清单剥反引号与引号包裹后匹配（反引号清单不再整张失配触发重跑），0 条可网格化保护行时对手产物空 rows 或「不适用」记录放行（0 保护行任务不再误红），case 超时可配（`.tree-plant.json` 的 `caseTimeoutMs` + acceptance 可选「超时」列按 case 覆盖——300 秒硬顶逼人收窄测试的实证），门禁失败时全部失败项写 `.run/<阶段>.problems.json` 并在结论行后逐项完整打印（tail 漏项盲目重跑 20 分钟的事故不再复发），文档路径提取收紧（行文里的「.js」「bash.js」片段不再当未入库路径报红——sv20 误报 18 条的实证），机器变异支持行级 `"all": true` 整组同摘（冗余保护单层摘除必然存活、宿主被迫删真保护过门禁的实证）且摘行先过 node --check 语法检查（删行即崩记无效变异不算杀死），验收命令黑名单去子串匹配（只按 runner 名精确匹配——为避「mock」字样改命令行的实证；mock/假宿主语义禁止由 card-07 对账与真机判定承担），网格总预算从固定值改为按规模动态算（未排除单格数 × 单格两遍 × 单次 2 秒 × 保守系数 2，下限 10 分钟——2026-11-28 空载实测 736 格 19.9 分钟跑完，公式留 4.9 倍余量，泄漏负载实测也覆盖；3.0.0 起协议层重构——按任务形状装配：D1 产出适用性表（破坏性操作/并发共享状态/不可信输入三问各答有或无并附证据）取代五维自评，深评角色 subagentRoles.deepReview 必配（未配置 root 与终裁即红，「未配置宿主自任」废除；派发不填档位继承宿主档位）、范围核对改任务根与禁改路径（全部枝共用 root 基线，first-parent 不含合并上游改动，逐枝文件清单退役），修剪发现先分级（severity 1–4 + reproCost + 修复波次 + 资源键，严重度一级必须修、全部波次落地只回归一次），验收锚列与用户可见结果清单（外观类 case 必须对照基准产物，主干通过接一次人工验收点——只落证据不停等），运行身份具名化（--run/TP_RUN：配置 .tree-plant/<名>.json、记录 .run/tree-plant/<名>/、未知配置键报错、文档目标被占用报错、status/explain 只读命令、abort 标记拒跑、清洁度按任务根、环境盘点四行复用项目既有验证入口、evidenceRoots 别名引用多仓证据、case 资源键排程与副作用沿用、caseTimeoutMs/testTimeoutMs 独立超时、验收命令关键词核对换事实核对、进程组退出兜底 SIGKILL、SKILL.md 拆成协议核心加 reference/ 七张阶段卡） |
| symbol-watchlist | 符号词表生成与自验工具（extract-backticks.mjs）：从设计文档提取反引号符号生成词表并自验 |
| design-code-sync | 校准代码实现与设计文档的一致性 |
| architecture-clean-domain-design | 以 DDD 与六边形架构为分析视角的领域建模与架构分析：统一语言、限界上下文、聚合不变量、圈层性质判定；只做映射与登记，不输出结构改造设计 |
| workflow-authoring | 双平台 workflow 撰写与观测接入规范：单源构建结构、GUI 泳道约束、观测接入五步、检查门禁与数据落盘 |
| skill-optimize-loop | 用 benchmark 评测优化技能的全程编排：评测进度记录与改状态前的检查（skill-optimize 命令：新建评测、确认结束、消息送达、评分准备）+ 评测提示词生成 + 扣分原因分析规则（同一缺陷再现时做推倒重来的方案审查）+ 耗时和 token 基准（超 120% 必查）+ 题目和评分标准是否合理的判断标准 |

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
| quota-wait | 模型套餐额度耗尽时挂起任务或设守望检查点；自带 CLI 轮询套餐额度，恢复或到点自动返回 |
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
