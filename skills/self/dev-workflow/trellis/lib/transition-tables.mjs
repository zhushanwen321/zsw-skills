/**
 * 七台状态机转移表常量（0.16「代码即设计」W1 表代码化，规格 code-as-design-integration.md §4.6 表代码行 / §5.4 W1）。
 *
 * 数据 = transitions/*.json 共 255 行逐条转录（一次性转换脚本生成，非手写；行序与键序 = JSON 原序）,
 * 每张表与状态机判定的一致性由 test/machines-w1.test.mjs 协议级核锁定。
 * transitions/*.json 与 scripts/gen-transitions.mjs 在集成收尾前保留（其它并行工作包仍引用）；
 * 本模块是表的唯一权威：state-machine.mjs 只读本模块常量，不再读 JSON。
 *
 * 转录附注（表外规则处置）：impl-record 表含一条模型自declare行「已集成 / 派发中断（I1.27） / self」，
 * 源 = scripts/gen-transitions.mjs MODEL_DECLARED_EXTRA_RULES（docs/1 §4.5 无此行），随 JSON 逐条转录保留；
 * 集成收尾删除生成器与 JSON 后，本注释是该行来源的唯一登记处。
 */

/** @typedef {import('../types/outline-fill.d.ts').TransitionRule} TransitionRule */
/** @typedef {import('../types/outline-fill.d.ts').TransitionFamily} TransitionFamily */
/** @typedef {import('./types.d.ts').MachineName} MachineName */
/**
 * 转录行的宽视图：docs/1 §4.8 的证据极性 / 托管授权扩展列（生成器 deriveEvidenceResult 等写入，
 * 窄类型 TransitionRule 不含；gen-transitions.mjs GeneratedTransitionRule 同款）。
 * @typedef {TransitionRule & { evidenceResult?: "通过" | "判红", requiredRedCategory?: string, forbidRedCategory?: string, requiresDelegatedAuthority?: boolean }} TransitionTableRow
 */

/**
 * 七台状态机名清单（与 lib/types.d.ts MachineName 一致）。
 * @type {readonly MachineName[]}
 */
export const TRANSITION_MACHINE_NAMES = /** @type {readonly MachineName[]} */ (Object.freeze([
  "delivery",
  "requirement",
  "design",
  "requirement-item",
  "impl-record",
  "case",
  "assertion-change",
]));

/**
 * delivery 转移表（106 行，数据源 docs/1 §4.1）。
 * @type {readonly TransitionTableRow[]}
 */
export const DELIVERY_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"（初始）","event":"配置已填写·对话快照已导出","to":"需求","actor":"宿主","condition":"技能配置、对话快照（按会话清单导出）、基线 commit hash（配置阶段解析后锁定，I1.13）；同一事务触发步骤 2a 检查 `.test/` 并启动必要的非 E2E 后台初始化（I8.12）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"需求","event":"概要设计检查已通过（符合候选集非空）·待裁决需求已处置","to":"对齐①","actor":"独立检查者","condition":"需求聚合 = 概要检查中 → 对齐①中；符合候选集非空、未处置 pendingRulings = ∅（I2.13）；候选代码、候选 commit、评分与不选理由留档；默认呈报含模型、关联关系、状态机（D86）；进入时宿主重导出对话快照（I2.14）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐①","event":"用户已选方向·重新 commit·候选清理已完成·类型检查通过","to":"详细设计","actor":"用户 → 宿主（清理）→ 门禁（类型检查）","condition":"选定概要设计 {候选标识, 用户选择原话引用}（指纹派生读 rounds[]）（I2.10）；cleanupCommitHash；无未选符号引用、无未选候选标记（选中概要候选临时名保留）；最新 commit 上类型检查 = 通过（I2.9）；需求聚合 → 已冻结","requiresGateRecord":true,"family":"user","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐①","event":"用户要求修订或新增候选","to":"需求","actor":"用户","condition":"用户原话引用；需求聚合 对齐①中 → 概要设计中；新候选或修订候选落代码、重新 commit（I7.9）、重新检查后再呈报","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐①","event":"候选清理后门禁判红（6b：类型检查 / 候选标记清理 I3.14 / I2.9 复核）","to":"需求","actor":"门禁","condition":"红项（类别 = 设计类，带恢复动作）；需求聚合 对齐①中 → 概要设计中（4.2）；修复候选代码后重新 commit（I7.9），回概要检查中重判受影响候选（I2.11），再回对齐①中清理 + 类型检查（4.2）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"对齐①","event":"修订后继续（选定候选未变）·重新 commit·候选清理完成·类型检查通过","to":"详细设计","actor":"宿主 → 门禁","condition":"不重新选择；其余条件同「用户已选方向」行","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐①","event":"呈报已发送·授权托管为真","to":"详细设计","actor":"宿主 → 门禁","condition":"托管处置（I7.11 评分选择：综合分最高，同分依次比 架构合理性 → 简单性 → 实施风险，再同分取呈报顺序第一个）；selectedOutline.用户选择原话引用为空、托管处置引用在场；其余条件同「用户已选方向」行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"详细设计","event":"详细设计检查已通过（符合候选集非空）·待裁决需求已处置","to":"对齐②","actor":"独立检查者","condition":"详细设计聚合 = 检查中 → 对齐②中；符合候选集非空、未处置 pendingRulings = ∅；符合候选集评分；默认呈报含模型、关联关系、状态机（D86）；进入时宿主重导出对话快照（I2.14）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"详细设计","event":"全部候选偏离选定概要设计（I3.4）","to":"需求","actor":"独立检查者","condition":"全部在选候选均因偏离淘汰；需求聚合 已冻结 → 概要设计中（4.2）；selectedOutline 作废；候选 commit 留档不删","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"详细设计","event":"详细设计检查已通过·待裁决需求已处置·修订路径（选定候选未变；attackCards-only 修订不走本边，I1.16）","to":"执行计划","actor":"独立检查者 → 宿主 → 门禁","condition":"详细设计聚合 = 检查中 → 已冻结（4.3）；不重选候选；未处置 pendingRulings = ∅（I3.17）；修订改动的候选 / 骨架代码已重新 commit（candidatesCommitHash 更新，I7.9）；若重新引入候选标记或未选符号已清理（cleanupCommitHash 更新）；最新 commit 上类型检查 = 通过（I3.10）；修订改动了骨架（新增 / 改写 / 删除 case 骨架）→ 以当前 commit 重建 testBaseline（I3.16，9a ⑤ 核）；若由 DesignRevision 闭环进入（I1.16）：后指纹 = 当前冻结指纹、树不变量已核（I5.11）、新份节点集 = affected.nodeIds ∪ 涉及 case 所属节点且从未派发起步（I7.13）、旧份留档（I6.6）；生成后交付回 执行计划 经 9a → 开发（范围未变）/ 停等（范围已变）（I7.15，D120）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"详细设计","event":"attackCards-only 修订闭环（I1.16）","to":"revisionFrom","actor":"宿主","condition":"initiatedFrom ≠ 开发：不生成新份，交付回发起修订的状态；= 开发：生成 I7.14 新份 → 执行计划（L44）；候选 commit 不变","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"对齐②","event":"用户已选候选·重新 commit·候选清理已完成·类型检查通过","to":"执行计划","actor":"用户 → 宿主（清理）→ 门禁（类型检查）","condition":"selectedVariant（I3.12）；cleanupCommitHash；无未选符号引用、无候选标记与临时名；最新 commit 上类型检查 = 通过（I3.10）；生效节点 / 生效非功能性设计 = 选中候选的（I3.11）；测试基线已重建（I3.16）；详细设计聚合 → 已冻结","requiresGateRecord":true,"family":"user","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐②","event":"用户要求修订或新增候选","to":"详细设计","actor":"用户","condition":"用户原话引用；对齐②中 → 修订所属层（在选候选从受影响层起重检，新候选从模型层，I3.13）；修订 / 新增代码重新 commit（I7.9）后重检","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②","event":"候选清理后门禁判红（类型检查 / 候选标记清理 I3.14 / I5.3 / I5.4 / I5.5 / I5.9 复核 / ADR 形式核 / 冻结基线重建核）","to":"详细设计","actor":"门禁","condition":"红项（类别 = 设计类，带恢复动作）；详细设计聚合 对齐②中 → 三层补全中（4.3）；修复后重新 commit、清理、类型检查，回对齐②中或按「修订后继续」冻结","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"对齐②","event":"修订后继续（选定候选未变）·重新 commit·候选清理完成·类型检查通过","to":"执行计划","actor":"宿主 → 门禁","condition":"不重新选择；其余条件同「用户已选候选」行","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐②","event":"呈报已发送·授权托管为真","to":"执行计划","actor":"宿主 → 门禁","condition":"托管处置（I7.11 评分选择，同分规则同对齐①）；selectedVariant.用户选择原话引用为空；其余条件同「用户已选候选」行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"执行计划","event":"执行计划检查已通过·当前份 = 首份（scope = 全量）或 范围已变（basedOnRevision.scopeChanged = 是）","to":"停等","actor":"独立检查者 → 门禁 → 宿主","condition":"执行计划聚合检查轮次（执行计划检查最新轮 = 符合，I7.1）：拆解粒度合理（节点可独立派发、goal 单一、跨节点 case 归属明确，与 9.4 ⑧ 同口径）、层序 = 派生视图且与 node.layer 一致（I5.9）、节点组同层（I5.8）、必动文件逐条理由成立（I5.5）、I8.14 ①–⑥、I8.15 scope 与骨架一致、I8.16 非功能性分类完备、I7.15（检查轮次归当前 planId）、case 记录与骨架一致（I8.14 机器项 ①–⑥；⑦⑧ 为 9a LLM 项，同轮核）；停等前置处置齐备（I2.15）；规模判定已算、如需档位升级已升并记录（I1.18）；停等进入时重导出对话快照（I2.14）；呈报；任务仓 HEAD = 最新 9a 门禁记录.输入指纹.HEAD（或其后的 用户改动保留 commit），不符 = 外部改动 → 红项（类别 = 环境阻塞）→ 通用入边；节点树不变量（I5.11）；full 档清单集 ≥ 1（I1.18）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"执行计划","event":"执行计划检查已通过·当前份 = 新份 ∧ 范围未变（basedOnRevision 为空或 scopeChanged = 否）","to":"开发","actor":"独立检查者 → 门禁 → 宿主","condition":"同上 9a 全部判据；不经停等（D120：缺陷攻击 / 判红修复等产生的新份不需用户确认）；plans[] 最新一份 = 当前执行计划，其节点集从未派发起步（I7.13 / I7.14）；按层序派发；任务仓 HEAD = 最新 9a 门禁记录.输入指纹.HEAD（或其后的 用户改动保留 commit），不符 = 外部改动 → 红项（类别 = 环境阻塞）→ 通用入边；节点树不变量（I5.11）；full 档清单集 ≥ 1（I1.18）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"执行计划","event":"执行计划检查已判红·缺口属执行计划","to":"执行计划","actor":"独立检查者 → 设计代理修订","condition":"检查轮次、缺口；修订后新轮次","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"执行计划","event":"执行计划检查已判红·缺口属详细设计（含 I8.14 case 记录与骨架不一致、骨架无行为级断言 / 用例未覆盖）","to":"详细设计","actor":"门禁","condition":"详细设计聚合 已冻结 → 修订所属层（4.3）；修订后重走该层检查与总审（修订路径）；attackCards-only（含 I1.18 补选）：K3 留 已冻结（4.3 专属行），闭环后重过 9a，不重走层检查与总审","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"执行计划","event":"发现偏离选定概要设计（方向问题）","to":"需求","actor":"独立检查者","condition":"需求聚合 已冻结 → 概要设计中（4.2）；selectedOutline 作废；候选 commit 留档不删（I2.8）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"停等","event":"用户已确认","to":"开发","actor":"用户","condition":"当前执行计划（plans[] 最新一份）已经 9a 检查 = 符合（I7.15；停等期登记了用户改动且用户确认保留时，宿主以 `user-keep` commit 纳入并以该 commit 重建测试基线（8b 同口径；协商记录不可变，不重建指纹），再追加一条新的 9a 门禁执行记录，本边条件读最新一条，I9.3；该次判红 = 走 用户已否决·范围问题 边，用户未否决 → 需用户裁决 红项 → 通用入边）；进入停等的份 = 首份（scope = 全量）或 范围已变的新份（scope = 修订部分，scopeChanged = 是）；范围未变的新份不经停等（I7.15，D120）；确认读 confirmations[] 最新一条（追加式，I7.15 多次停等）：来源 = 用户确认 的原话引用（D53）且晚于停等呈报所基于的快照版本（I2.14）；托管时来源 = 托管处置；任务仓 HEAD = 最新 9a 门禁记录.输入指纹.HEAD（或其后的 用户改动保留 commit），不符 = 外部改动 → 红项（类别 = 环境阻塞）→ 通用入边","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"停等","event":"呈报已发送·授权托管为真","to":"开发","actor":"宿主","condition":"检查条件读 Delivery.delegatedAuthority","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"停等","event":"用户已否决·范围问题","to":"详细设计","actor":"用户","condition":"否决原话引用（3.1 否决字段）；详细设计聚合 已冻结 → 修订所属层；修订后重走检查（修订路径）→ 执行计划 → 停等（范围已变，再呈报）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"停等","event":"用户已否决·方向问题","to":"需求","actor":"用户","condition":"否决原话引用；需求聚合 已冻结 → 概要设计中，重选概要设计方向","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②","event":"用户已否决·方向问题","to":"需求","actor":"用户","condition":"否决原话引用；详细设计聚合 作废（候选 commit 留档不删，I3.4 全淘汰同口径）；需求聚合 已冻结 → 概要设计中（4.2）；重选概要后按初始边重建 K3","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"开发","event":"实现检查已通过·全部层已完成·端到端实测通过（档位 core）","to":"验收","actor":"独立检查者 + 层末门禁 + 端到端门禁","condition":"每层实现检查各自最新轮 = 符合（I6.2）；实现记录全部 = 已集成（R-4、I8.6）；每层一条判定 = 通过的层末集成记录（I6.4），含跨节点 case 全转绿；步骤 13b 端到端实测全部 结果 = 通过 ∧ cpuMs ≤ 预估（I8.8 ①）；门禁执行记录 = 通过（I1.7）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"开发","event":"实现检查已通过·全部层已完成·端到端实测通过（档位 full）","to":"缺陷攻击","actor":"同上","condition":"同上；档位检查条件","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"开发","event":"端到端实测不通过 / 超预估","to":"执行计划","actor":"端到端门禁","condition":"红项清单带恢复动作（D34），类别 = 实现类；生成新份 scope = 剩余部分（判红节点 nodeId 可空时取端到端 case 骨架 import 的全部节点，I7.14），经 9a → 开发重派；修复后重过该层节点内 / 跨节点实测与层末集成，再重跑全部端到端","requiresGateRecord":true,"family":"artifact","evidenceResult":"判红","requiredRedCategory":"实现类"}),
  Object.freeze({"from":"缺陷攻击","event":"缺陷攻击已判红·红项类别 = 实现类 ∧ 同轮无设计类红项·不须补 case","to":"执行计划","actor":"缺陷攻击门禁","condition":"红项清单（D34）；缺陷攻击内不修复、不重跑层末集成（Z3）；生成新份 scope = 剩余部分（节点集 = 缺陷攻击记录处置涉及的节点 + 其所在层及子孙层已集成节点，I7.14），经 9a → 开发修复；修复后由开发出口重新进缺陷攻击 = 新一轮从头攻（I9.4；重攻循环不设上限（D121），终止判据 = must-fix 清空（D128））；须补 case（定向复审未抓到）→ 走 设计类 边到详细设计（I9.5，D48）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"实现类","forbidRedCategory":"设计类"}),
  Object.freeze({"from":"缺陷攻击","event":"缺陷攻击已判红·红项类别 = 设计类","to":"详细设计","actor":"缺陷攻击门禁","condition":"红项清单（D34）；交付回 详细设计 走设计修订（4.3）→ 修订路径边生成新份（I7.13）→ 执行计划 → 9a（I7.15）→ 开发（范围未变）/ 停等（范围已变）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"开发","event":"组末合并冲突（红项·实现类）","to":"开发","actor":"层末门禁","condition":"红项带恢复动作（冲突文件与两节点，I5.8）；冲突节点实现记录 已实现 → 实现中（4.5）；修复后重过本层节点内 / 跨节点实测与集成","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"开发","event":"判红·红项类别 = 设计类","to":"详细设计","actor":"门禁","condition":"红项清单（D34）；交付回 详细设计 走设计修订（4.3 已冻结 → 修订所属层），修订闭环后新份 scope = 修订部分 → 执行计划（I7.13 / I7.15）；当前份未完成节点进新份（I7.13）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"缺陷攻击","event":"缺陷攻击已完成","to":"验收","actor":"门禁","condition":"缺陷攻击记录（验收持有值对象）；缺陷攻击记录全部处置建议已登记、定向复审全部 抓到 / 无可变异、还原核验全为 是、无活动红项（I9.1、I9.4、I9.5）；缺陷攻击内不改任务仓，无 case 回已放行（Z3）；定向复审记录（D24、I9.5）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"缺陷攻击","event":"15a 门禁发现红项·类别 = 模型一致性","to":"self","actor":"门禁","condition":"留当前状态；恢复动作 = 补记录后重跑 15a 门禁（L49）；不计入 I7.12 轮次（I1.21 同口径）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"需求","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"详细设计","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"执行计划","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"开发","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"缺陷攻击","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"验收","event":"判红·红项类别 = 模型一致性","to":"self","actor":"门禁","condition":"补记录后重跑该门禁（L49），不计 I7.12；上一行缺陷攻击自环为本行特例","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"模型一致性"}),
  Object.freeze({"from":"需求","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"详细设计","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"执行计划","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"开发","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"缺陷攻击","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"验收","event":"收敛上限触发（I7.12）·授权托管 = 真","to":"self","actor":"主 agent → 宿主","condition":"托管处置 = 接受当前轮为残余（proof ⑧，该缺口退出判据），留当前状态继续（I7.12）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"需求","event":"设计出口因待裁决需求判红·授权托管 = 假","to":"阻塞待用户","actor":"门禁","condition":"未处置 pendingRulings ≠ ∅（I2.13）；红项类别 = 需用户裁决；blockedFromState = 需求 或 详细设计；子状态机已回修订起点","requiresGateRecord":true,"family":"delegated","evidenceResult":"判红","requiredRedCategory":"需用户裁决","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"详细设计","event":"设计出口因待裁决需求判红·授权托管 = 假","to":"阻塞待用户","actor":"门禁","condition":"未处置 pendingRulings ≠ ∅（I2.13）；红项类别 = 需用户裁决；blockedFromState = 需求 或 详细设计；子状态机已回修订起点","requiresGateRecord":true,"family":"delegated","evidenceResult":"判红","requiredRedCategory":"需用户裁决","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 开发期·agentJudgment 改设计 = 是","to":"详细设计","actor":"主 agent → 宿主","condition":"处理记录覆盖活动红项（I1.6）+ agentJudgment 登记在处理记录；交付回 详细设计，4.3 已冻结 → 修订所属层（修订原因引用 = 处理记录）；修订闭环后经「详细设计 → 执行计划（修订路径）」边生成新份 scope = 修订部分（I7.13）→ 9a → 开发（范围未变）/ 停等（范围已变）（I7.15，D120）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"开发","event":"已判红·红项类别 = 方向类","to":"需求","actor":"门禁","condition":"红项清单（D34）；需求聚合 已冻结 → 概要设计中；方向类 = 偏离选定概要设计或用户否决方向","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"方向类"}),
  Object.freeze({"from":"缺陷攻击","event":"已判红·红项类别 = 方向类","to":"需求","actor":"门禁","condition":"红项清单（D34）；需求聚合 已冻结 → 概要设计中；方向类 = 偏离选定概要设计或用户否决方向","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"方向类"}),
  Object.freeze({"from":"验收","event":"已判红·红项类别 = 方向类","to":"需求","actor":"门禁","condition":"红项清单（D34）；需求聚合 已冻结 → 概要设计中；方向类 = 偏离选定概要设计或用户否决方向","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"方向类"}),
  Object.freeze({"from":"验收","event":"验收已判红·红项类别 = 实现类 ∧ 同轮无设计类红项","to":"执行计划","actor":"门禁","condition":"红项清单（D34）；E2E 在全量重跑中不通过也走此边；生成新份 scope = 剩余部分（节点集 = 判红节点 + 其所在层及子孙层已集成节点，I7.14），经 9a（I7.15）→ 开发","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"实现类","forbidRedCategory":"设计类"}),
  Object.freeze({"from":"验收","event":"验收已判红·红项类别 = 设计类","to":"详细设计","actor":"门禁","condition":"红项清单（D34）；交付回 详细设计 走设计修订（4.3）→ 修订路径边生成新份（I7.13）→ 执行计划 → 9a（I7.15）→ 开发（范围未变）/ 停等（范围已变，再呈报）；同轮实现类红项的节点并入修订份节点集（I7.13）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"开发","event":"红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）","to":"阻塞待用户","actor":"门禁","condition":"红项类别 ∈ {需用户授权, 需用户裁决, 环境阻塞, 设施错误}（H2、H10、D34、I1.21）；类别 ∈ 需用户授权 / 需用户裁决 且授权托管为真时不进（I1.8，以托管处置登记）；设施错误 / 环境阻塞 托管下也进，进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"缺陷攻击","event":"红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）","to":"阻塞待用户","actor":"门禁","condition":"红项类别 ∈ {需用户授权, 需用户裁决, 环境阻塞, 设施错误}（H2、H10、D34、I1.21）；类别 ∈ 需用户授权 / 需用户裁决 且授权托管为真时不进（I1.8，以托管处置登记）；设施错误 / 环境阻塞 托管下也进，进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"验收","event":"红项需用户 或 设施错误 / 环境阻塞（设施错误 / 环境阻塞 不限托管，I1.8）","to":"阻塞待用户","actor":"门禁","condition":"红项类别 ∈ {需用户授权, 需用户裁决, 环境阻塞, 设施错误}（H2、H10、D34、I1.21）；类别 ∈ 需用户授权 / 需用户裁决 且授权托管为真时不进（I1.8，以托管处置登记）；设施错误 / 环境阻塞 托管下也进，进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"需求","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"详细设计","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"执行计划","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐①","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐②","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"停等","event":"红项需用户 或 设施错误 / 环境阻塞（类别 ∈ 需用户授权 / 需用户裁决 时要求 授权托管 = 假，I1.8；设施错误 / 环境阻塞 不限）","to":"阻塞待用户","actor":"门禁","condition":"同上类别集（含 I2.15 待裁决未处置、I7.12 收敛上限、I1.21 设施错误、I1.24 超预算）；blockedFromState ∈ 需求 / 详细设计 / 执行计划 / 对齐① / 对齐② / 停等；进阻塞即暂停托管","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"需求","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"详细设计","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"对齐①","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"对齐②","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"执行计划","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 设计期","to":"停等","actor":"用户 → 宿主（续聊原 subagent）","condition":"处理记录覆盖活动红项（I1.6）；续聊原 subagent 同一 sessionId 按裁决与评论修改，再进检查与门禁（I1.26）；类别 ∈ 设施错误 / 环境阻塞：同样续聊原 subagent，先重跑原门禁（I1.21），不按裁决修改","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决","to":"执行计划","actor":"用户 → 主 agent（判断）→ 宿主","condition":"处理记录覆盖活动红项（I1.6）+ agentJudgment 登记在处理记录；改设计 = 是 → 详细设计（修订闭环后生成新份 scope = 修订部分 → 执行计划，I7.13 / I7.15）；改设计 = 否 → 新份 scope = 剩余部分（I7.14）→ 执行计划（I7.15）；用户处理 = 已接受为残余 且 红项不是模型一致性 → 回 blockedFromState 继续原轮次（残余进 proof ⑧，同缺口不再计入判据与 I7.12；此动作优先于 agentJudgment）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决","to":"详细设计","actor":"用户 → 主 agent（判断）→ 宿主","condition":"处理记录覆盖活动红项（I1.6）+ agentJudgment 登记在处理记录；改设计 = 是 → 详细设计（修订闭环后生成新份 scope = 修订部分 → 执行计划，I7.13 / I7.15）；改设计 = 否 → 新份 scope = 剩余部分（I7.14）→ 执行计划（I7.15）；用户处理 = 已接受为残余 且 红项不是模型一致性 → 回 blockedFromState 继续原轮次（残余进 proof ⑧，同缺口不再计入判据与 I7.12；此动作优先于 agentJudgment）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 开发期（开发 / 缺陷攻击 / 验收）·类别 ∈ 需用户授权 / 需用户裁决","to":"blockedFrom","actor":"用户 → 主 agent（判断）→ 宿主","condition":"处理记录覆盖活动红项（I1.6）+ agentJudgment 登记在处理记录；改设计 = 是 → 详细设计（修订闭环后生成新份 scope = 修订部分 → 执行计划，I7.13 / I7.15）；改设计 = 否 → 新份 scope = 剩余部分（I7.14）→ 执行计划（I7.15）；用户处理 = 已接受为残余 且 红项不是模型一致性 → 回 blockedFromState 继续原轮次（残余进 proof ⑧，同缺口不再计入判据与 I7.12；此动作优先于 agentJudgment）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已处理红项·来源 ∈ 开发期·类别 ∈ 设施错误 / 环境阻塞","to":"blockedFrom","actor":"用户 → 宿主","condition":"不填 agentJudgment、不生成新份；续聊原实现代理，先重跑原门禁（I1.21）；阻塞期间用户改动按 I9.3 登记","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决","to":"handoffExit","actor":"宿主（托管处置代替处理记录）","condition":"每条活动红项一条托管处置（I1.8）；分流同 I1.26","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"阻塞待用户","event":"托管切换·开·活动红项全部 ∈ 需用户授权 / 需用户裁决","to":"blockedFrom","actor":"宿主（托管处置代替处理记录）","condition":"每条活动红项一条托管处置（I1.8）；分流同 I1.26","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"阻塞待用户","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11，一句原话只触发一次）；切回后新决策立即按非托管处理，活动红项改走用户处理行（I1.11）；切换幂等，同值切换也留痕（D87，可反复切换）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"需求","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐①","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"详细设计","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐②","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"执行计划","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"停等","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"开发","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"缺陷攻击","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"验收","event":"托管切换·关·用户接管原话","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：任意非终态可切回用户接管，切换幂等同值也留痕；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；阻塞待用户 态同事件行见上方具体行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"需求","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"详细设计","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"执行计划","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐①","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"对齐②","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"停等","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"开发","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"缺陷攻击","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"验收","event":"托管切换·开·非阻塞态开启授权托管","to":"self","actor":"宿主","condition":"非终态通用行（R4-6 / D87 / I1.11）：非阻塞态开启授权托管，切后新决策立即按托管处理（I1.11）；userMessageRef ∈ 对话快照且未被更早切换记录使用（I1.11）；本行只切开关、不登记托管处置（活动红项的托管处置只在 阻塞待用户 态的开 行发生），故与该行分列两个事件；阻塞待用户 态不含本行（其开 行见上方具体行）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"需求","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"用户放弃原话在新导出的对话快照中、且不在进入当前状态时所用快照内（I1.10）；写 abandonment；停止新派发、释放活跃占用；I1.12 写回 `.test/`","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐①","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"详细设计","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"执行计划","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"停等","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"开发","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"缺陷攻击","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"验收","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"阻塞待用户","event":"用户已放弃","to":"已放弃","actor":"用户 → 宿主（终态归档）","condition":"同「需求 → 已放弃」条件；放弃原话可直接引用触发放弃的用户消息，不要求先构造其他红项的处理记录","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"验收","event":"验收已通过","to":"已交付","actor":"门禁","condition":"I1.3 五合取项（以最新且哈希匹配的 AcceptanceRun 为准，I9.7；结构忠实面 I9.6；legacyRun 通过或显式无既有套件，I9.8）；先按 I1.12 将暂存测试档案与 caseId 分配写回 `.test/` 并提交，记录 testArchiveCommitHash；再按 I1.19 原子转移：核五合取 → 生成九字段完成证明 → 写 state = 已交付，同一事务","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
]);

/**
 * requirement 转移表（26 行，数据源 docs/1 §4.2）。
 * @type {readonly TransitionTableRow[]}
 */
export const REQUIREMENT_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"概要设计中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"对齐①中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"需求梳理中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"需求检查中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"概要检查中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已冻结","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（结案规则见 I1.27）；按角色重派带已落盘产出，任务仓未提交候选代码保留给新代理","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"概要设计中","event":"类型检查判红（4b / 6b 提交点，I3.15）","to":"概要设计中","actor":"门禁","condition":"设计类红项；设计代理修后重新 commit / 清理后重过 6b；同缺口 2 轮上限（I7.12）→ 4.1 通用入边","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"对齐①中","event":"类型检查判红（4b / 6b 提交点，I3.15）","to":"概要设计中","actor":"门禁","condition":"设计类红项；设计代理修后重新 commit / 清理后重过 6b；同缺口 2 轮上限（I7.12）→ 4.1 通用入边","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"（初始）","event":"进入需求","to":"需求梳理中","actor":"宿主","condition":"—","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"需求梳理中","event":"需求已梳理","to":"需求检查中","actor":"设计代理","condition":"显式目标、真实目标、约束（每条带确认来源）、用例、待裁决项、现状模型","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"需求梳理中","event":"用户裁决已落入需求梳理","to":"需求梳理中","actor":"设计代理","condition":"用户裁决原话已应用为目标 / 约束 / 用例或显式不做；对应 pendingRulings 已标用户已裁决；完成后重新进需求检查","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"需求检查中","event":"需求梳理检查已判红","to":"需求梳理中","actor":"独立检查者","condition":"检查轮次（需求梳理检查最新轮 ≠ 符合）、缺口","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"需求检查中","event":"待裁决需求阻断","to":"需求梳理中","actor":"门禁","condition":"pendingRulings 有未处置项；记录需用户裁决红项；非托管由主状态机同步转阻塞待用户，托管处置后重检","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"需求检查中","event":"需求梳理检查已通过·待裁决需求已处置","to":"概要设计中","actor":"独立检查者","condition":"检查轮次（需求梳理检查最新轮 = 符合）、未处置 pendingRulings = ∅","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"概要设计中","event":"概要设计候选已产出·候选已 commit","to":"概要检查中","actor":"设计代理 → 宿主","condition":"候选（限界上下文划分、核心模型、模型变更、状态机、候选代码）、不选理由、candidatesCommitHash（I2.7、I2.8）；每次候选代码改动后重新 commit（I7.9）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"概要检查中","event":"概要设计检查已判红（符合候选集为空）","to":"概要设计中","actor":"独立检查者","condition":"检查轮次（含各在选候选的最新判定均 ≠ 符合）、缺口；不符合候选 = 已淘汰（I2.11）；要求状态更新","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"概要检查中","event":"待裁决需求阻断","to":"概要设计中","actor":"门禁","condition":"符合候选可保留，未处置 pendingRulings ≠ ∅；不强制淘汰候选；非托管主状态机同步进阻塞待用户，处置后重检","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"概要设计中","event":"用户裁决已落入需求梳理·候选未受影响","to":"概要检查中","actor":"设计代理 → 门禁","condition":"用户裁决原话已应用为目标 / 约束 / 用例或显式不做，对应 pendingRulings 已标 用户已裁决 / 托管已处置；候选代码未改动（candidatesCommitHash 不变）→ 直接重检；候选受影响（裁决改变了约束 / 用例）→ 走下一行","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"概要设计中","event":"用户裁决已落入需求梳理·候选受影响","to":"概要设计中","actor":"设计代理","condition":"按修订后的需求修订候选、重新 commit（I7.9），再走「候选已产出·已 commit」边重检","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"概要检查中","event":"概要设计检查已通过（符合候选集非空）·待裁决需求已处置","to":"对齐①中","actor":"独立检查者","condition":"检查轮次、符合候选集、符合候选集评分（I7.10）、未处置 pendingRulings = ∅","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"对齐①中","event":"用户已选方向","to":"已冻结","actor":"用户 → 宿主（清理）→ 门禁（类型检查）","condition":"选定概要设计（I2.10）；重新 commit → 候选清理（I2.9，选中概要候选临时名保留）；cleanupCommitHash；最新 commit 上类型检查 = 通过","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐①中","event":"用户要求修订或新增候选","to":"概要设计中","actor":"用户","condition":"用户原话引用；旧候选留档（I2.5）；新候选或修订候选落代码、重新 commit（I7.9）、重新检查后再呈报","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐①中","event":"候选清理后门禁判红（6b：类型检查 / 候选标记清理 I3.14 / I2.9 复核）","to":"概要设计中","actor":"门禁","condition":"红项（类别 = 设计类）；修复候选代码后重新 commit、清理、类型检查；修复后回概要检查中重判受影响候选，再回对齐①中","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"对齐①中","event":"修订后继续（选定候选未变）","to":"已冻结","actor":"宿主 → 门禁","condition":"不重新选择；重新 commit、清理、类型检查同「用户已选方向」行","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"对齐①中","event":"呈报已发送·授权托管为真","to":"已冻结","actor":"宿主 → 门禁","condition":"托管处置（I7.11 评分选择：综合分最高，同分依次比 架构合理性 → 简单性 → 实施风险，再同分取呈报顺序第一个）；清理 + 类型检查同「用户已选方向」行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"已冻结","event":"概要设计修订已发起（停等否决·方向问题 / 对齐② 否决·方向问题 / 方向类判红 / 详细设计偏离 / 执行计划发现偏离，4.1）","to":"概要设计中","actor":"设计代理","condition":"修订原因引用；旧轮次留档不覆盖（I7.2）；selectedOutline 作废；旧候选 commit 留档不删；修订闭环时写一条 DesignRevision（I1.16），删节点时存快照（I5.11）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
]);

/**
 * design 转移表（42 行，数据源 docs/1 §4.3）。
 * @type {readonly TransitionTableRow[]}
 */
export const DESIGN_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"模型补全中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"三层补全中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"耗时协商中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"模型检查中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"三层检查中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"检查中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"对齐②中","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已冻结","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"末条未完成记录丢弃（含协商记录）；按角色重派带已落盘轮次 / 协商记录 / 原代理产出","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"模型补全中","event":"类型检查判红（7a / 7i 提交点，I3.15）","to":"self","actor":"门禁","condition":"设计类红项；修后重新 commit；同缺口 2 轮上限（I7.12）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"三层补全中","event":"类型检查判红（7a / 7i 提交点，I3.15）","to":"self","actor":"门禁","condition":"设计类红项；修后重新 commit；同缺口 2 轮上限（I7.12）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"耗时协商中","event":"类型检查判红（7a / 7i 提交点，I3.15）","to":"self","actor":"门禁","condition":"设计类红项；修后重新 commit；同缺口 2 轮上限（I7.12）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"（初始）","event":"需求已冻结·概要设计已选定","to":"模型补全中","actor":"设计代理","condition":"引选定概要设计（标识 + 清理 commit；指纹派生读 rounds[]，其临时声明仍在任务仓）；全部候选初始 = 在选","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"模型补全中","event":"全部在选候选模型层已补全·已 commit","to":"模型检查中","actor":"设计代理 → 宿主","condition":"逐候选：全部字段、类型、约束、状态机转移条件；引用 / 细化概要临时声明；候选模型符号（最终名_D_candidateId）写入真实文件；奥卡姆剃刀 + 最小原型 + 唯一权威源检查；重新 commit（I7.9）；在选候选数 ≥ 1（为零 = 表外，先修订 / 新增候选）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"模型检查中","event":"模型层检查判红（该层符合候选集为空）","to":"模型补全中","actor":"独立检查者","condition":"检查记录（模型层检查，一条记录一个候选）、缺口；不符合候选 = 已淘汰（recheckFromLayer = 模型，I3.13）；回本层后显式修订或新增候选","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"模型检查中","event":"模型层检查通过（该层符合候选集非空）","to":"三层补全中","actor":"独立检查者","condition":"只带通过候选进入用例层；未通过候选 = 已淘汰（可经「候选已修订」在候选级重检，聚合状态不变）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"三层补全中","event":"全部在选候选 用例层 + 接口层 + 代码流程层 已补全·已 commit","to":"三层检查中","actor":"设计代理 → 宿主","condition":"逐候选一次补完三层：用例补全（操作序列 + 预期结果 + 异常路径）+ E2E 骨架；接口清单 + 单测骨架；代码流程 + 单测骨架 + 非功能性设计 + 现有实现评估 + 架构校验 + 节点声明（goal / layer / 必动文件 / 新建模块含类别 / 资源键）；注释基线；骨架作者[] = [设计代理]；candidatesCommitHash（I3.9、I7.9）；测试基线在清理后重建（I3.16）；在选候选数 ≥ 1","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"三层检查中","event":"三层检查判红（符合候选集为空）","to":"三层补全中","actor":"独立检查者","condition":"检查记录（三层检查，一条记录一个候选，criteria 覆盖 用例 / 接口 / 流程 三组判据）、缺口带 所属层 ∈ 用例 / 接口 / 流程；不符合候选 = 已淘汰（recheckFromLayer = 缺口所属层中最低者 ∈ 用例 / 接口 / 流程，I3.13）；回三层一次修","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"三层检查中","event":"三层检查通过（符合候选集非空）","to":"耗时协商中","actor":"独立检查者","condition":"只带通过候选进入耗时协商","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"耗时协商中","event":"每个骨架协商完成（末轮第 ④ 步 = 放过）·主 agent 终审 = 认可·改骨架候选已按 recheckFromLayer = 骨架所属层 重检通过·候选最终 commit","to":"检查中","actor":"设计代理 ↔ 审查 LLM → 主 agent → 独立检查者 → 宿主","condition":"每个骨架 durationNegotiation 齐全且 steps 单调追加（I8.9，全部骨架）；negotiationVerdict = 认可且对应当前骨架指纹；改骨架 → 该候选的重检记录 = 符合；candidatesCommitHash = 最终 commit（I7.9）；只改预估不触发重检","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"耗时协商中","event":"主 agent 终审 = 不认可·该骨架协商 cycle < 3 轮（I7.12）","to":"耗时协商中","actor":"主 agent → 设计代理","condition":"回设计代理开新协商 cycle；记录追加，不覆盖旧轮；cycle ≥ 3 轮仍不认可 → 红项（类别 = 需用户裁决）→ 4.1 通用入边 阻塞待用户（D122）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"耗时协商中","event":"协商 cycle ≥ 3·用户裁决 = 接受当前骨架（或授权托管 = 真 → 托管处置 = 接受当前骨架）","to":"检查中","actor":"用户 / 主 agent → 宿主","condition":"末轮第 ④ 步 放过 与 终审认可 视为成立（登记裁决原话或托管处置引用）；候选最终 commit 已在","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":false}),
  Object.freeze({"from":"耗时协商中","event":"协商 cycle ≥ 3·用户裁决 = 继续改骨架","to":"耗时协商中","actor":"用户 → 设计代理","condition":"cycle 计数重置为 0，按裁决改骨架重协商","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"耗时协商中","event":"改骨架后该层重检不符合·该候选淘汰·无在选候选","to":"三层补全中","actor":"独立检查者","condition":"该候选已淘汰（recheckFromLayer = 骨架所属层）；若因此无在选候选 → 回三层补全中并红项带恢复动作；否则其它候选继续协商","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"检查中","event":"详细设计检查判红（符合候选集为空·非全部因 I3.4 偏离）","to":"模型补全中","actor":"独立检查者","condition":"检查记录、缺口带所属层；不符合候选 = 已淘汰；全部因 I3.4 偏离淘汰 → 主状态机回需求（4.1）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"检查中","event":"详细设计检查判红（符合候选集为空·非全部因 I3.4 偏离）","to":"三层补全中","actor":"独立检查者","condition":"检查记录、缺口带所属层；不符合候选 = 已淘汰；全部因 I3.4 偏离淘汰 → 主状态机回需求（4.1）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"检查中","event":"详细设计检查判红·符合候选集为空且全部因 I3.4 偏离选定概要设计","to":"archive","actor":"独立检查者","condition":"与三层检查同口径；K3 候选 commit 留档不删，selectedOutline 作废由 4.2 处理","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"检查中","event":"待裁决需求阻断（未处置 pendingRulings ≠ ∅）","to":"模型补全中","actor":"门禁","condition":"候选判定保留、不淘汰；非托管主状态机同步进阻塞待用户；托管先登记托管处置，再按本边回 模型补全中 重检（与 4.2 对称）；处置后只重走受影响检查（I3.17）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"检查中","event":"详细设计检查通过（符合候选集非空）·待裁决需求已处置·首次 或 自上次对齐② 后候选集 / 在选候选指纹已变","to":"对齐②中","actor":"独立检查者","condition":"符合候选集 + 评分（I7.10）+ 未处置 pendingRulings = ∅；记录含指纹与 candidatesCommitHash","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"检查中","event":"详细设计检查通过·待裁决需求已处置·修订路径（选定候选未变）","to":"已冻结","actor":"独立检查者 → 宿主 → 门禁","condition":"不重选；未处置 pendingRulings = ∅；重新 commit + 必要清理 + 类型检查（I3.10）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"检查中","event":"修订路径冻结时门禁判红（与 8b 同集）","to":"三层补全中","actor":"宿主","condition":"修代码后重新 commit，再回 检查中（I3.15）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"对齐②中","event":"用户已选候选","to":"已冻结","actor":"用户 → 宿主（清理）→ 门禁（类型检查）","condition":"选择原话晚于对齐② 呈报所基于的快照版本（I2.14）；selectedVariant（I3.12）；重新 commit → 候选清理（I3.10：删未选节点与空文件，与概要临时声明合并并统一最终名）；cleanupCommitHash；类型检查 = 通过；测试基线重建（I3.16）；生效视图 = 选中候选（I3.11）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②中","event":"用户要求修订或新增候选","to":"模型补全中","actor":"用户","condition":"用户原话引用；旧候选留档（I3.5）；被修订在选候选 recheckFromLayer = 受影响层，新候选从模型层；重新 commit 后重检（I3.13）；聚合回到 模型补全中 或 三层补全中","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②中","event":"用户要求修订或新增候选","to":"三层补全中","actor":"用户","condition":"用户原话引用；旧候选留档（I3.5）；被修订在选候选 recheckFromLayer = 受影响层，新候选从模型层；重新 commit 后重检（I3.13）；聚合回到 模型补全中 或 三层补全中","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"对齐②中","event":"候选清理后门禁判红（8b：类型检查 / 候选标记清理 I3.14 / I5.3 / I5.4 / I5.5 / I5.9 复核 / ADR 形式核 / 冻结基线重建核）","to":"三层补全中","actor":"门禁","condition":"红项（类别 = 设计类）；修复后重新 commit、清理、类型检查","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"设计类"}),
  Object.freeze({"from":"对齐②中","event":"修订后继续（选定候选未变）","to":"已冻结","actor":"宿主 → 门禁","condition":"不重新选择；同「用户已选候选」行其余条件","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"对齐②中","event":"呈报已发送·授权托管为真","to":"已冻结","actor":"宿主 → 门禁","condition":"托管处置（I7.11 评分选择：综合分最高，同分依次比 架构合理性 → 简单性 → 实施风险，再同分取呈报顺序第一个）；其余同「用户已选候选」行","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"已冻结","event":"设计修订已发起（停等否决 / 冻结后修订 / 执行计划检查判红·属设计层 / 开发期·缺陷攻击·验收设计类判红 / 阻塞出口改设计·I1.26）","to":"模型补全中","actor":"设计代理","condition":"修订原因引用；修订所属层由修订内容判定并登记（缺口所属层 ∈ 用例 / 接口 / 流程 仍记在缺口上）；旧轮次留档不覆盖（I7.2）；修订路径终点必须重新 commit + 必要清理 + 类型检查（I3.10）；修订闭环时写一条 DesignRevision（I1.16），删节点时存快照（I5.11）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已冻结","event":"设计修订已发起（停等否决 / 冻结后修订 / 执行计划检查判红·属设计层 / 开发期·缺陷攻击·验收设计类判红 / 阻塞出口改设计·I1.26）","to":"三层补全中","actor":"设计代理","condition":"修订原因引用；修订所属层由修订内容判定并登记（缺口所属层 ∈ 用例 / 接口 / 流程 仍记在缺口上）；旧轮次留档不覆盖（I7.2）；修订路径终点必须重新 commit + 必要清理 + 类型检查（I3.10）；修订闭环时写一条 DesignRevision（I1.16），删节点时存快照（I5.11）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已冻结","event":"设计修订已发起·target = 技能配置（attackCards-only）","to":"已冻结","actor":"宿主","condition":"只改清单集引用，候选代码不变，不重新 commit","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已冻结","event":"发现偏离选定概要设计","to":"archive","actor":"独立检查者","condition":"偏离 = I3.4 可核形式任一不成立；需求聚合 已冻结 → 概要设计中","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"对齐②中","event":"用户已否决·方向问题（4.1 对齐② → 需求）","to":"archive","actor":"用户","condition":"候选 commit 留档不删；重选概要后按初始边重建","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"已冻结","event":"用户已否决·方向问题（4.1 对齐② → 需求）","to":"archive","actor":"用户","condition":"候选 commit 留档不删；重选概要后按初始边重建","requiresGateRecord":false,"family":"user"}),
]);

/**
 * requirement-item 转移表（13 行，数据源 docs/1 §4.4）。
 * @type {readonly TransitionTableRow[]}
 */
export const REQUIREMENT_ITEM_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"未接住","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"待裁决","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已接住","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"（初始）","event":"需求已梳理","to":"未接住","actor":"设计代理","condition":"默认未接住直到被证明","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"未接住","event":"当前轮独立检查确认覆盖","to":"已接住","actor":"独立检查者（经需求聚合 transition 回写，同根）","condition":"证据 = 当前检查轮次","requiresGateRecord":false,"family":"gated"}),
  Object.freeze({"from":"未接住","event":"原话歧义·需用户一句话","to":"待裁决","actor":"设计代理 / 独立检查者","condition":"待裁决项，进呈报；检查者判出的需求歧义（I2.12）经需求聚合 transition 登记","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"待裁决","event":"托管处置已登记（一律按保守读法 仍要做，I1.8）","to":"未接住","actor":"宿主（授权托管）","condition":"托管处置引用；托管不得生成显式不做（I1.9），「不做」只能由用户原话裁决；仍须再经独立检查（D51）","requiresGateRecord":false,"family":"delegated","requiresDelegatedAuthority":true}),
  Object.freeze({"from":"待裁决","event":"用户已裁决·需求仍要做","to":"未接住","actor":"用户","condition":"裁决原话引用；不得直接已接住，须再经独立检查（D51）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"待裁决","event":"用户已裁决·不做","to":"移出需求清单","actor":"用户","condition":"同一裁决原话生成显式不做（确认来源 = 阻塞裁决）；需求条目移除，历史轮次保留（D26、G15）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"未接住","event":"用户已裁决·不做（经对齐确认 / 阻塞裁决）","to":"移出需求清单","actor":"用户","condition":"同一裁决原话生成显式不做；需求条目移除，历史轮次保留（D26）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"已接住","event":"用户已裁决·不做（经对齐确认 / 阻塞裁决）","to":"移出需求清单","actor":"用户","condition":"同一裁决原话生成显式不做；需求条目移除，历史轮次保留（D26）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"已接住","event":"用户已裁决·改写需求","to":"未接住","actor":"用户","condition":"改写后的条目重新经独立检查（D51）","requiresGateRecord":false,"family":"user"}),
  Object.freeze({"from":"已接住","event":"后续轮发现缺口 / 覆盖证据失效","to":"未接住","actor":"独立检查者","condition":"新缺口留痕","requiresGateRecord":false,"family":"artifact"}),
]);

/**
 * impl-record 转移表（16 行，数据源 docs/1 §4.5）。
 * 含一条模型自declare表外行（已集成 / 派发中断（I1.27） / self），来源见文件头「转录附注」。
 * @type {readonly TransitionTableRow[]}
 */
export const IMPL_RECORD_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"已实现","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"未派发","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"实现中","event":"节点完成门禁判红·同一缺口未达上限","to":"实现中","actor":"节点完成门禁","condition":"红项（实现类）带恢复动作；续聊同一代理重做；同一 case 同一断言累计 3 轮失败 → 需用户裁决 → 4.1 通用入边（I7.12）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"实现类"}),
  Object.freeze({"from":"已实现","event":"关联代码变化（外部提交 / 其它节点改动）致本层节点内 case 实测失效（I8.13）","to":"实现中","actor":"门禁","condition":"旧实测失效、case 回已放行；外部改动 = 环境阻塞不归责代理（4.1 通用入边）；修复后重过节点完成门禁","requiresGateRecord":true,"family":"artifact","evidenceResult":"通过"}),
  Object.freeze({"from":"已实现","event":"设计修订涉及本节点·节点 ∈ 新份节点集","to":"archive","actor":"新份生成事件","condition":"旧记录留档（I6.6）；新份中从未派发起步","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已集成","event":"设计修订涉及本节点·节点 ∈ 新份节点集","to":"archive","actor":"新份生成事件","condition":"旧记录留档（I6.6）；新份中从未派发起步","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"未派发","event":"节点已派发·实现尝试已登记·I8.6 预检通过·资源租约已取得","to":"实现中","actor":"宿主","condition":"追加 attempt（I6.3）；向当前执行计划申请节点全部资源键的租约，任一被占即排队（I5.6）；租约在 已集成 时释放，判红回实现中不释放","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"实现中","event":"节点全部节点内 case 已转绿","to":"已实现","actor":"节点完成门禁","condition":"anchorCheck（不做路径零触碰 读门禁结果 + 必动未改清单理由登记，R-4）；I6.1；commit 核（I1.20）；转绿 = 该节点全部节点内 case 已转绿（派生自 K5，I8.7）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"实现中","event":"派发中断（宿主重启 / 代理会话不可恢复，重派前）","to":"未派发","actor":"宿主","condition":"attempt 结案 = 中断（I1.27）；租约释放（中断不是判红，I5.6 例外）；节点回 未派发，工作区未提交改动保留，重派发时新 attempt 输入含上次 diff 摘要（I1.26 续聊失败口径）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已实现","event":"本层实现检查判定 = 符合 ∧ 本层层末集成记录存在且判定 = 通过","to":"已集成","actor":"独立检查者 + 层末门禁","condition":"实现检查每层一次（I6.2，带层号，逐判据 I6.5）；层末集成记录（L103、I6.4）六项判据全通过（含本层 case 无 已超预估），含跨节点 case 实测引用（I8.7）；节点组：组末合并 → 集成检查 → 统一 commit，冲突 = 红（I5.8）","requiresGateRecord":false,"family":"gated"}),
  Object.freeze({"from":"已实现","event":"本层层末集成记录判定 = 不通过（类型检查 / 引用图接缝 / 互斥资源 / 跨节点 case 实测 / 本层 case 已超预估任一失败）","to":"实现中","actor":"层末门禁","condition":"红项带恢复动作（I6.4）；关联节点回实现中；资源租约不释放；修复后重过层末集成（追加新记录，I6.4 最新一条参与判定）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已实现","event":"本层实现检查已判红·同一缺口未达收敛上限（I7.12 < 3 轮）","to":"实现中","actor":"独立检查者","condition":"检查记录（实现检查）、缺口引节点；关联节点内 / 跨节点 case 回已放行，修复后必须重过本层节点内 / 跨节点实测、本层实现检查与层末集成（I6.2）；资源租约不释放","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已实现","event":"本层实现检查已判红·同一缺口已达收敛上限（I7.12 ≥ 3 轮）","to":"archive","actor":"独立检查者 → 门禁","condition":"红项（类别 = 需用户裁决，附各轮两边理由）→ 4.1 阻塞待用户；用户裁决后按 I1.26 分流（改设计 → 详细设计 → 新份；不改设计 → 新份；接受为残余 → 回开发）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红","requiredRedCategory":"需用户裁决"}),
  Object.freeze({"from":"已实现","event":"组末合并冲突（节点组）","to":"实现中","actor":"层末门禁","condition":"红项（类别 = 实现类，恢复动作 = 冲突文件与两节点，I5.8）；冲突节点回 实现中，不自动取舍；修复后重过节点内 / 跨节点实测、本层实现检查与组末合并","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已集成","event":"端到端实测 / 验收 / 缺陷攻击判红回到本节点（红项引用含 nodeId 或由 case 骨架 import 派生）","to":"archive","actor":"门禁","condition":"旧份记录留档（I6.6）；4.1 边终点 = 执行计划，新份 scope = 剩余部分（I7.14）；节点在新份中从未派发起步，不直接落实现中；修复后由新份开发出口重新进入；缺陷攻击判红阶段内不修复（Z3），修复后由新份开发出口重新进缺陷攻击 = 新一轮从头攻（I9.4）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已集成","event":"派发中断（I1.27）","to":"已集成","actor":"宿主","condition":"I1.27","requiresGateRecord":false,"family":"interrupt"}),
]);

/**
 * case 转移表（29 行，数据源 docs/1 §4.6）。
 * @type {readonly TransitionTableRow[]}
 */
export const CASE_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"已登记","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"按角色重派（进行中 attempt 的结案按 I8.13）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已放行","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"按角色重派（进行中 attempt 的结案按 I8.13）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已转绿","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"按角色重派（进行中 attempt 的结案按 I8.13）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"实测通过","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"按角色重派（进行中 attempt 的结案按 I8.13）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已超预估","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"按角色重派（进行中 attempt 的结案按 I8.13）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已登记","event":"设计修订改骨架或改预估（I7.13）","to":"已登记","actor":"设计代理（经设计修订）","condition":"回 已登记，由新份 9a 重新放行（D119-Z2）；已超预估 的改预估行见下","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已放行","event":"设计修订改骨架或改预估（I7.13）","to":"已登记","actor":"设计代理（经设计修订）","condition":"回 已登记，由新份 9a 重新放行（D119-Z2）；已超预估 的改预估行见下","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已转绿","event":"设计修订改骨架或改预估（I7.13）","to":"已登记","actor":"设计代理（经设计修订）","condition":"回 已登记，由新份 9a 重新放行（D119-Z2）；已超预估 的改预估行见下","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"实测通过","event":"设计修订改骨架或改预估（I7.13）","to":"已登记","actor":"设计代理（经设计修订）","condition":"回 已登记，由新份 9a 重新放行（D119-Z2）；已超预估 的改预估行见下","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已登记","event":"设计修订删 case","to":"archive","actor":"设计代理（经设计修订）","condition":"被删节点的 case 转为不生效并留档（I5.11），不计入门禁分母","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已放行","event":"设计修订删 case","to":"archive","actor":"设计代理（经设计修订）","condition":"被删节点的 case 转为不生效并留档（I5.11），不计入门禁分母","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已转绿","event":"设计修订删 case","to":"archive","actor":"设计代理（经设计修订）","condition":"被删节点的 case 转为不生效并留档（I5.11），不计入门禁分母","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"实测通过","event":"设计修订删 case","to":"archive","actor":"设计代理（经设计修订）","condition":"被删节点的 case 转为不生效并留档（I5.11），不计入门禁分母","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已超预估","event":"设计修订删 case","to":"archive","actor":"设计代理（经设计修订）","condition":"被删节点的 case 转为不生效并留档（I5.11），不计入门禁分母","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"骨架已形成（设计代理写入，耗时协商与终审后为最终骨架）·宿主复制 case 记录","to":"已登记","actor":"宿主","condition":"case 记录 = 骨架链接的设计期事实的复制：caseId 标记在代码内、shellAuthors[]（含设计代理）、预估时间 = 最终骨架的预估、命令、durationNegotiationRef；agent 不填写","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已登记","event":"预估时间 ≤ 500ms 或 有正当理由，且 durationNegotiationRef 指向总审前完成的协商记录（末轮第 ④ 步 = 放过）与主 agent 终审（= 认可）·case 记录与骨架一致（I8.14）","to":"已放行","actor":"执行计划检查门禁（步骤 9a）","condition":"「预估 > 500 且无正当理由」= 硬拦截红项记录，不放行；门禁只读核验，不改骨架或预估；I8.9、I8.14、I3.16","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已登记","event":"预估已修订（设计冻结前）","to":"已登记","actor":"设计代理","condition":"新预估时间（耗时协商第 ①③ 步写入），重新过放行判定；冻结后不走此边（走设计修订）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已放行","event":"本 case 实跑通过","to":"已转绿","actor":"节点完成门禁 / 层末门禁","condition":"本 case 最新实测 结果 = 通过（I8.7）；端到端不走此边","requiresGateRecord":true,"family":"artifact","evidenceResult":"通过"}),
  Object.freeze({"from":"已放行","event":"本 case 实跑失败 / 超时 / 执行错误","to":"已放行","actor":"节点完成门禁 / 层末门禁","condition":"红项带恢复动作（D34）：实跑失败 / 超时 = 实现类；执行错误（runner 崩溃）= 设施错误（I1.21，留状态重试）；不伪装转绿；判红走 4.1 对应边（节点完成判红留开发，4.5）","requiresGateRecord":true,"family":"artifact","evidenceResult":"判红"}),
  Object.freeze({"from":"已放行","event":"步骤 13b 端到端实测 或 验收全量重跑 结果 = 通过 ∧ cpuMs ≤ 预估时间","to":"实测通过","actor":"端到端门禁 / 验收门禁","condition":"两处执行时点（I8.8）；最新有效实测记录（I8.13）","requiresGateRecord":true,"family":"artifact","evidenceResult":"通过"}),
  Object.freeze({"from":"已放行","event":"步骤 13b 或 验收全量重跑 结果 ≠ 通过 或 cpuMs > 预估时间","to":"已放行","actor":"端到端门禁 / 验收门禁","condition":"红项（类别 = 实现类）带恢复动作；修复后重跑","requiresGateRecord":true,"family":"artifact","evidenceResult":"判红","requiredRedCategory":"实现类"}),
  Object.freeze({"from":"已转绿","event":"实测 结果 = 通过 ∧ cpuMs ≤ 预估时间","to":"实测通过","actor":"门禁","condition":"最新实测记录（I8.3）","requiresGateRecord":true,"family":"artifact","evidenceResult":"通过"}),
  Object.freeze({"from":"已转绿","event":"实测 结果 = 通过 ∧ cpuMs > 预估时间","to":"已超预估","actor":"门禁","condition":"红项（类别 = 实现类，恢复动作 = 优化实现：开发期 → 本层回 实现中（4.5 / I6.4）；验收期（17）→ 执行计划 剩余部分新份）；改预估 = 设计类红项 → 4.1 设计类判红边 → 详细设计（设计修订改预估，I7.13）","requiresGateRecord":true,"family":"artifact","evidenceResult":"判红","requiredRedCategory":"实现类"}),
  Object.freeze({"from":"已转绿","event":"实测 结果 ≠ 通过","to":"已放行","actor":"门禁","condition":"红项带恢复动作；不伪装实测通过","requiresGateRecord":true,"family":"artifact","evidenceResult":"判红"}),
  Object.freeze({"from":"已转绿","event":"关联节点实现检查判红 / 组末合并冲突 / 关联代码随后改动（范围 = 仓库级：任一改码即全部回已放行，I9.1）","to":"已放行","actor":"门禁","condition":"旧实测立即失效；修复后重新实跑，不得凭旧转绿直接进入层末集成","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
  Object.freeze({"from":"已超预估","event":"实现已优化（重跑 结果 = 通过 且 ≤ 预估）","to":"已转绿","actor":"实现代理","condition":"新实测记录","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已超预估","event":"关联代码变化（I8.13 哈希失效：外部提交 / 其它节点改动 / 设计修订改码）","to":"已放行","actor":"门禁","condition":"旧实测失效；重新实跑后按结果走 已转绿 / 已超预估","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已超预估","event":"设计修订已改骨架或改预估（重过执行计划检查门禁；改骨架时该 case 回 已登记，I7.13）","to":"已登记","actor":"设计代理（经设计修订）","condition":"新预估时间；修订后新轮次判定 = 符合；硬拦截重判；直接改预估回已登记是表外转移（S-03）","requiresGateRecord":true,"family":"gated","evidenceResult":"通过"}),
  Object.freeze({"from":"实测通过","event":"验收全量重跑不通过 / 交付前代码或测试变化 / 设计修订改码 / 关联节点实现检查判红 / 组末合并冲突","to":"已放行","actor":"门禁","condition":"旧实测失效；红项带恢复动作；节点内 / 跨节点在节点完成 / 层末重跑回实测通过，端到端留到开发出口（步骤 13b）或验收重跑（I8.8、I9.1）","requiresGateRecord":true,"family":"gated","evidenceResult":"判红"}),
]);

/**
 * assertion-change 转移表（23 行，数据源 docs/1 §4.7）。
 * @type {readonly TransitionTableRow[]}
 */
export const ASSERTION_CHANGE_TRANSITIONS = Object.freeze([
  Object.freeze({"from":"已注解","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27；一致性检查中的处置见下行","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已打回","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27；一致性检查中的处置见下行","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已关闭","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27；一致性检查中的处置见下行","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已登记设计期","event":"派发中断（I1.27）","to":"self","actor":"宿主","condition":"I1.27；一致性检查中的处置见下行","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"一致性检查中","event":"派发中断（I1.27）","to":"已注解","actor":"宿主","condition":"部分裁决作废，重派一致性检查 subagent（输入 = 原注解记录 + 已落盘裁决）","requiresGateRecord":false,"family":"interrupt"}),
  Object.freeze({"from":"已注解","event":"同一断言定位被再次改动·新 changeId 以 supersedes 引用本条","to":"已关闭","actor":"门禁","condition":"本条记 已关闭（被取代），新 change 从（初始）走自己的状态机（I1.3 ④ 可满足）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"一致性检查中","event":"同一断言定位被再次改动·新 changeId 以 supersedes 引用本条","to":"已关闭","actor":"门禁","condition":"本条记 已关闭（被取代），新 change 从（初始）走自己的状态机（I1.3 ④ 可满足）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"机器 diff 发现断言改动·交付处于设计期","to":"已登记设计期","actor":"门禁（K6 的 diff 门禁在设计阶段执行；4.7 归验收持有）","condition":"对交付 baselineCommit diff（I3.16）；设计 diff 清单；绑定被审设计（冻结时全部已登记设计期改动 ⊆ 最新轮被审详细设计，I1.3 ④）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"机器 diff 发现断言改动·交付处于停等 / 阻塞待用户","to":"已打回","actor":"门禁","condition":"停等期用户改动记入交付记录文件「用户改动清单」（I9.3）；不走注解；恢复后按 I9.3 停等处置口径决定是否触发设计修订","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"实现期·改动类型 = 改·有注解","to":"已注解","actor":"门禁","condition":"对清理后重建的测试基线 commit（派生 `testBaselineCommit`）diff（I3.16）；注解（理由）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"机器 diff 发现断言改动·交付处于缺陷攻击","to":"已打回","actor":"门禁","condition":"阶段内不改任务仓（Z3）；需改断言 = 红（实现类 → 执行计划 / 设计类 → 详细设计，4.1）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"机器 diff 发现断言改动·交付处于验收","to":"已打回","actor":"门禁","condition":"阶段内不重跑（Z3）；红项（类别 = 实现类）→ 4.1 验收判红边（I9.3）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"实现期·改动类型 = 改·无注解","to":"已打回","actor":"门禁","condition":"打回记录","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"（初始）","event":"实现期·改动类型 = 增 / 删","to":"已打回","actor":"门禁","condition":"打回记录；恢复动作 = 走设计修订（增删只在设计期出，D48）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已注解","event":"验收期派一致性检查","to":"一致性检查中","actor":"宿主","condition":"一致性检查记录","requiresGateRecord":false,"family":"gated"}),
  Object.freeze({"from":"一致性检查中","event":"理由不合理","to":"已打回","actor":"一致性检查","condition":"裁决 + 理由 + 判据引用 + 证据引用（结构化记录）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"一致性检查中","event":"理由合理·注解已清理·核验通过","to":"已关闭","actor":"一致性检查","condition":"裁决 + 判据 + 证据 + 受影响 caseIds + 清理后文件；核验 = 清理前后 diff 只含获准清理的注解标记，旧 / 新断言指纹与裁决时一致、断言载荷逐字不变，清理后重扫无额外改动；受影响 case 回已放行（I9.2）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"一致性检查中","event":"理由合理·清理核验失败·注解与代码不可分离","to":"已打回","actor":"机器核对","condition":"核验失败先判来源：宿主清理出错 = 设施错误（I1.21，重试）；外部改动 = 环境阻塞（4.1 通用入边）；注解与代码不可分离 = 打回（本行）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已打回","event":"重做后再次 diff·改·有注解","to":"已注解","actor":"门禁","condition":"新差异摘要","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已打回","event":"重做后再次 diff·改·仍无注解","to":"已打回","actor":"门禁","condition":"新差异摘要；同一 changeId 打回 2 轮 → 需用户裁决 → 4.1 通用入边（I7.12）","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已打回","event":"重做后再次 diff·增 / 删","to":"已打回","actor":"门禁","condition":"恢复动作 = 走设计修订","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已打回","event":"重做后再次 diff·无差异（改动已回滚）","to":"已关闭","actor":"门禁","condition":"回滚后 diff 为空 = 改动已撤销，记 已关闭（回滚），proof ⑥ 计入 已关闭","requiresGateRecord":false,"family":"artifact"}),
  Object.freeze({"from":"已打回","event":"用户停等确认·保留该改动（原话引用）","to":"已关闭","actor":"用户 → 宿主","condition":"已关闭（用户保留），理由 = 用户原话；proof ⑥ 计入 已关闭；与「已接受为残余」同构","requiresGateRecord":false,"family":"user"}),
]);

/**
 * 机名 → 表行注册表（loadTransitionTables 兼容包装的返回值来源）。
 * @type {Readonly<Record<MachineName, { transitions: readonly TransitionTableRow[] }>>}
 */
export const TRANSITION_TABLES = /** @type {Readonly<Record<MachineName, { transitions: readonly TransitionTableRow[] }>>} */ (Object.freeze({
  "delivery": { transitions: DELIVERY_TRANSITIONS },
  "requirement": { transitions: REQUIREMENT_TRANSITIONS },
  "design": { transitions: DESIGN_TRANSITIONS },
  "requirement-item": { transitions: REQUIREMENT_ITEM_TRANSITIONS },
  "impl-record": { transitions: IMPL_RECORD_TRANSITIONS },
  "case": { transitions: CASE_TRANSITIONS },
  "assertion-change": { transitions: ASSERTION_CHANGE_TRANSITIONS },
}));

/**
 * 统一查询入口（规格 §4.6：保留 getTransitionTable(machine)，loadTransitionTables 调用方迁到本入口）。
 * 表外机名 fail-fast（退出码 2，与 state-machine.mjs 未知状态机错误文案逐字一致，重放逐行核与查表共用）。
 * @param {MachineName} machine
 * @returns {readonly TransitionTableRow[]}
 */
export function getTransitionTable(machine) {
  const table = TRANSITION_TABLES[machine];
  if (!table) throw new Error("未知状态机（退出码 2）：" + machine);
  return table.transitions;
}
