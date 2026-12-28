// trellis 技能包类型声明（纯类型，零运行时）
//
// 读者：实现与维护 trellis 的代理——lib/state-machine.mjs、lib/records.mjs、lib/queries.mjs、
// cli/trellis.mjs 的实现者，以及读记录文件排障的人。
//
// 事实源（字段名、枚举、状态、事件一律以这两份为准，本文件不新增字段）：
//   1. docs/1-领域模型.md §3（各聚合字段表）、§4（七台状态机的状态与事件）、§1（L 表英文标识）
//   2. docs/3-实现设计.md §4.2（执行目录布局与记录文件清单）、§3.3（派生 query 清单）、§3.6
//
// 派生字段约定：
//   - 文档字段表标「派生 query」的字段不落盘，由 lib/queries.mjs 现算，不进记录接口。
//   - 每个派生字段集中在对应的 `XxxDerived` 接口里，逐字段先标一行
//     JSDoc「派生 query（不落盘，由 queries.mjs 现算）」，下一行写 queries.mjs 导出的函数名与语义。
//   - 记录接口里只放落盘字段；看到某个字段不在记录接口而在 XxxDerived 里 = 它不是记录内容。
//
// 命名约定：
//   - 文档给了英文标识的字段沿用文档标识（camelCase）；文档只给中文名的字段按语义直译为
//     camelCase，注释写回文档原名。
//   - 枚举一律字面量联合，取值用文档的枚举原文（中文）；文档给了英文标识的（如 tier）用英文原值。
//   - 带路径的标识（typeCheckRecordId、hardBlockRefs 等）是跨聚合引用，只存引用不存本体（docs/3 §3.3）。
//   - 条件必填字段一律写 `?`，条件写在注释里（文档「必填」列的条件表达式，I1.17）。
//   - 记录文件带哈希信封 `{ ..., hash }`，由 lib/store.mjs 写入，属存储层，不进领域字段（docs/3 §4.3）。

/* ================= 一、通用基础类型 ================= */

/** 标识（文档类型「标识」）；跨聚合引用也用它（引用只存标识，不存本体） */
export type Ident = string;

/** 路径（文档类型「路径」，任务仓内相对路径或执行目录内相对路径；不写本机绝对路径） */
export type FilePath = string;

/** 哈希（文档类型「哈希」） */
export type Hash = string;

/** commit hash（文档类型「commit hash」） */
export type CommitHash = string;

/** 时间（文档类型「时间」，ISO 8601 字符串） */
export type IsoTime = string;

/** 文本（文档类型「文本」） */
export type Text = string;

/** 用户消息标识（文档「用户消息标识」）：原话引用类字段只能指向对话快照的 userMessages（I1.2） */
export type UserMessageRef = string;

/**
 * 证据引用（文档「证据引用」的自由形态引用：指向字段 / 代码链接 / 检查缺口 / 门禁记录）。
 * 文档未给结构，实现期落为路径或记录标识字符串。
 */
export type EvidenceRef = string;

/** 是 / 否（文档枚举「是 / 否」） */
export type YesNo = '是' | '否';

/** 档位（L37 Tier）：core / full（文档枚举原文；full 多缺陷攻击阶段） */
export type Tier = 'core' | 'full';

/** 会话平台（文档枚举「pi / zcode」） */
export type SessionPlatform = 'pi' | 'zcode';

/** 代理标识 / 会话身份（L68 骨架作者元素 = platform + sessionId；L86 实现尝试 session 同形） */
export interface SessionIdentity {
  /** 平台：pi / zcode */
  platform: SessionPlatform;
  /** 会话 ID */
  sessionId: string;
}

/** 会话清单条目（L82 SessionManifest 元素）：LLM 给出的导出范围 */
export interface SessionManifestEntry {
  sessionId: string;
  /** 平台：pi / zcode */
  platform: SessionPlatform;
  /** 与本次交付的关系（关系说明） */
  relationNote: Text;
}

/** 记录文件的哈希信封（docs/3 §4.3：每个文件 `{ …, hash }`，hash = sha256(去 hash 的 JSON)） */
export interface HashEnvelope {
  /** sha256 信封值；读时校验，不符拒读 */
  hash: Hash;
}

/* ================= 二、枚举与状态机态名（文档原文） ================= */

/** 层名（文档「层名」）：三层检查与重检报的层，也是详细设计修订所属层 */
export type LayerName = '模型' | '用例' | '接口' | '流程';

/** 判定值（L24 Verdict）：符合 / 不符合（两值） */
export type Verdict = '符合' | '不符合';

/** 判据结果（3.0 criteria.结果）：符合 / 不符合 */
export type CriterionResult = '符合' | '不符合';

/** 检查种类（3.0 checkKind，八种） */
export type CheckKind =
  | '需求梳理检查'
  | '概要设计检查'
  | '模型层检查'
  | '三层检查'
  | '详细设计检查'
  | '执行计划检查'
  | '实现检查'
  | '重检';

/** 候选状态（L62 候选 status）：在选 / 已淘汰 / 待重检 */
export type CandidateStatus = '在选' | '已淘汰' | '待重检';

/** 交付主状态机态名（4.1，12 态） */
export type DeliveryState =
  | '需求'
  | '对齐①'
  | '详细设计'
  | '对齐②'
  | '执行计划'
  | '停等'
  | '开发'
  | '缺陷攻击'
  | '验收'
  | '阻塞待用户'
  | '已交付'
  | '已放弃';

/** 阻塞来源状态（4.1）：同 DeliveryState，除 阻塞待用户 / 已交付 / 已放弃 */
export type BlockedSourceState =
  | '需求'
  | '对齐①'
  | '详细设计'
  | '对齐②'
  | '执行计划'
  | '停等'
  | '开发'
  | '缺陷攻击'
  | '验收';

/** 需求状态机态名（4.2，6 态） */
export type RequirementState =
  | '需求梳理中'
  | '需求检查中'
  | '概要设计中'
  | '概要检查中'
  | '对齐①中'
  | '已冻结';

/** 详细设计状态机态名（4.3，8 态） */
export type DetailedDesignState =
  | '模型补全中'
  | '模型检查中'
  | '三层补全中'
  | '三层检查中'
  | '耗时协商中'
  | '检查中'
  | '对齐②中'
  | '已冻结';

/** 需求条目状态机态名（4.4，3 态） */
export type RequirementItemState = '已接住' | '未接住' | '待裁决';

/** 实现记录状态机态名（4.5，4 态） */
export type ImplRecordState = '未派发' | '实现中' | '已实现' | '已集成';

/** case 状态机态名（4.6，5 态） */
export type CaseState = '已登记' | '已放行' | '已转绿' | '已超预估' | '实测通过';

/** 断言改动处置状态机态名（4.7，5 态） */
export type AssertionChangeState =
  | '已登记设计期'
  | '已注解'
  | '一致性检查中'
  | '已关闭'
  | '已打回';

/**
 * 子状态机名（4 节读法：transition 命令与 transitions/ 文件名）。
 * 事件名不在此列举：事件以《1-领域模型》4.1–4.7 的表为唯一源，由 scripts/gen-transitions.mjs 生成
 * transitions/*.json（docs/3 §3.2）；表外转移 fail-fast（R-1）。
 */
export type MachineName =
  | 'delivery'
  | 'requirement'
  | 'design'
  | 'requirement-item'
  | 'impl-record'
  | 'case'
  | 'assertion-change';

/* ================= 三、横切公共值对象（文档 3.0） ================= */

/** 检查轮次 CheckRound（L23）：需求 / 详细设计 / 执行计划 / 开发四个聚合各持一份列表 */
export interface CheckRound {
  /** 检查种类（checkKind，八种） */
  checkKind: CheckKind;
  /** 本种类内轮次号，单调递增（整数）；一轮 = 同次派发产生的记录组 */
  roundNo: number;
  /** 被审候选（候选级检查必填：概要设计检查 / 模型层检查 / 三层检查 / 详细设计检查 / 重检） */
  candidateId?: Ident;
  /** 被审层（实现检查填层号整数；重检 = 候选级重检（I7.8）填层名）；实现检查 / 重检必填 */
  layer?: number | LayerName;
  /** 判定理由，非空；引具体判据与证据位置自证（3.0 reason） */
  reason: Text;
  /** 逐判据判定结果与理由，全覆盖（3.0 criteria） */
  criteria: CheckCriterion[];
  /** 被审内容指纹（候选级检查 = 该候选指纹；实现检查 = 该层改动清单哈希）；唯一存储处 */
  designFingerprint: Hash;
  /** 被审候选代码所在的提交（候选级检查必填，I7.9） */
  candidatesCommitHash?: CommitHash;
  /** 所属执行计划份（执行计划 / 开发聚合的记录必带；设计期聚合的记录为空，I6.6） */
  planId?: Ident;
}

/** 单条判据判定（3.0 criteria 元素） */
export interface CheckCriterion {
  /** 判据 */
  criterion: Text;
  /** 结果：符合 / 不符合 */
  result: CriterionResult;
  /** 理由（非空，I7.3） */
  reason: Text;
  /** 关联缺口标识（判定值 = 不符合 的判据对应的 Gap.gapId；checkRoundVerdict 按 residualGapIds 排除，I1.26） */
  gapId?: Ident;
}

/** 检查轮次的派生字段（verdict 不写入，检查者只出 criteria，I7.5） */
export interface CheckRoundDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 checkRoundVerdict：∧(criteria.结果 = 符合)，判据集排除已接受为残余的缺口，候选经重检时按 I7.8 层级合并 */
  verdict: Verdict;
}

/** 候选评分 CandidateScore（L70）：对齐① / 对齐② 前由独立检查者对符合候选集逐候选产出 */
export interface CandidateScore {
  /** 被评候选（必须 ∈ 符合候选集） */
  candidateId: Ident;
  /** 目标适配度：候选对显式目标 / 真实目标 / 用例的达成程度 */
  goalFit: ScoreDimension;
  /** 架构合理性：限界上下文划分、唯一权威源、可扩展性上限 */
  architectureSoundness: ScoreDimension;
  /** 简单性：实体、字段、接口、流程数是否已删到不能再删 */
  simplicity: ScoreDimension;
  /** 可测试性：骨架与 case 覆盖、可观测性、依赖可隔离 */
  testability: ScoreDimension;
  /** 实施风险：10 = 风险低；改动部分、未知数、对外部依赖 */
  implementationRisk: ScoreDimension;
  /** 呈报顺序（整数）：呈报中的顺序号，同分兜底用 */
  presentationOrder: number;
}

/** 评分维度（五维共用形态）：分 0–10 + 理由 + 证据引用（必带，I7.10） */
export interface ScoreDimension {
  /** 分（0–10，含端点） */
  score: number;
  /** 理由（非空） */
  reason: Text;
  /** 证据引用（指向该候选的字段 / 代码链接 / 检查缺口） */
  evidenceRef: EvidenceRef;
}

/** 候选评分的派生字段 */
export interface CandidateScoreDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 candidateScoreAvg：综合分 = avg(五维.分)，I7.11 比较时现算 */
  overallScore: number;
}

/* ================= 四、K1 交付 Delivery（文档 3.1） ================= */

/** 交付聚合根（L1 Delivery，K1）；落盘 records/delivery.json（docs/3 §4.2） */
export interface Delivery {
  /** 交付标识 */
  deliveryId: Ident;
  /** 交付名（用户可读名，proof ① 引用；slug：小写 + 连字符） */
  name: string;
  /** 任务仓（实际 worktree 根） */
  taskRepo: FilePath;
  /** 执行目录（任务仓外；创建时事实，分支改名后不漂移） */
  runDir: FilePath;
  /** 技能配置（值对象 SkillConfig，见 3.2） */
  config: SkillConfig;
  /** 档位变化记录（追加式；配置时写入首条，触发 = 配置） */
  tierChanges: TierChange[];
  /** 交付状态（4.1，12 态） */
  state: DeliveryState;
  /** 阻塞来源状态（进入 阻塞待用户 时必填；用户处理红项后回到的状态） */
  blockedFromState?: BlockedSourceState;
  /** 对话快照（不可变；重新导出 = 整体替换，版本号 +1，旧版本不留档） */
  conversation: ConversationSnapshot;
  /** 托管切换记录（追加式；初始可为空；切换幂等，同值切换也留痕） */
  delegationTransitions: DelegationTransition[];
  /** 设计修订记录（L88，追加式不可变；每次「设计修订已完成」事件一条；被删节点快照与因果亦存于此，I5.11，字段名文档未给） */
  designRevisions: DesignRevision[];
  /** 执行计划链（L108，只存引用，按生成顺序追加，最新一份 = 末项）；首次进入执行计划状态前 ≥1 */
  plans?: PlanRef[];
  /** 基线 commit hash（配置完成时必填；解析成完整 hash 后永久锁定，交付内无修改事件，I1.13） */
  baselineCommit?: BaselineCommit;
  /** 技能版本（文本；创建时登记，不可变） */
  skillVersion: string;
  /** 呈报（进入 对齐① / 对齐② / 停等 时必填） */
  presentation?: Presentation;
  /** 放弃记录（state = 已放弃 时必填，其余状态禁填） */
  abandonment?: Abandonment;
  /** 测试档案提交（state ∈ 已交付 / 已放弃 时必填，I1.12） */
  testArchiveCommitHash?: CommitHash;
  /** 确认记录（每次停等确认追加一条；最新一条 = 当前确认，I7.15） */
  confirmations: Confirmation[];
  /** 否决（用户否决呈报的用户原话引用，可多次） */
  vetoes?: UserMessageRef[];
  /** 完成证明（state = 已交付 时必填；已放弃时禁填） */
  proof?: CompletionProof;
  /** 门禁执行记录（每道门禁每次执行一条；实际落盘为 run/gates/<gateId>.json 一条一文件，docs/3 §4.2） */
  gateRecords?: GateRecord[];
  /** 处理记录（阻塞待用户出口前必填；每条活动红项一条） */
  handlings?: HandlingRecord[];
  /** 用户改动清单（停等 / 阻塞待用户 期间用户对测试文件的改动，I9.3） */
  userChanges?: UserChange[];
  /** 托管处置（授权托管为真且遇到决策点时必填；每条进残余清单） */
  delegatedHandlings?: DelegatedHandling[];
  /** 宿主结构化 commit 记录（追加式；`commit` 命令每次一条，docs/3 §3.1；user-keep 行是派生 testBaselineCommit 第三支的来源，I9.3） */
  commits?: HostCommitRecord[];
}

/** 宿主结构化 commit 记录（Delivery.commits 元素；种类 = docs/3 §3.1 `commit` 命令的七种） */
export interface HostCommitRecord {
  /** commit 种类 */
  commitKind: 'candidate' | 'cleanup' | 'annotate-cleanup' | 'integration' | 'archive' | 'restore' | 'user-keep';
  /** commit hash */
  hash: CommitHash;
  /** 所在步骤号（docs/4 §9.1，如 4b / 7i / 13 / 18 / 停等） */
  step: string;
  /** 时间 */
  at: IsoTime;
}

/** 交付的派生字段 */
export interface DeliveryDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 deliveryTier：= last(tierChanges).后值（首条 = 配置时声明） */
  tier: Tier;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 delegatedAuthority：delegationTransitions 为空 → false（用户接管），否则取最后一条 toState = 授权托管 */
  delegatedAuthority: boolean;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 pausedDelegation：state = 阻塞待用户 ∧ 活动红项含 设施错误 / 环境阻塞 */
  pausedDelegation: boolean;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 deliveryDiffCommit：testArchiveCommitHash 链上最后一条非 .test/ 提交；.test/ 无 diff 时 = testArchiveCommitHash（I1.12） */
  deliveryDiffCommit: CommitHash;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 scaleVerdict：六项规模值与 tierThresholds 六阈值比对，任一超限即应为 full（I1.18） */
  scaleVerdict: ScaleVerdict;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 effectiveAttackCards：当前清单集 = SkillConfig.attackCards 按序应用全部 DesignRevision.configDiff 与各份 configDiff 的增 / 删（I9.4） */
  effectiveAttackCards: AttackCardEntry[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 snapshotPlatformCounts：platforms 不存 = count(sources by platform)（I3.3） */
  snapshotPlatformCounts: Record<SessionPlatform, number>;
}

/** 档位变化记录（tierChanges 元素，D109） */
export interface TierChange {
  /** 变化标识 */
  changeId: Ident;
  /** 前值（core / full）；配置时首条的前值 = 声明档位 */
  previousTier: Tier;
  /** 后值：core / full */
  nextTier: Tier;
  /** 触发：配置 / 升级 */
  trigger: '配置' | '升级';
  /** 依据数值：首条（触发 = 配置）= 六项阈值（config.tierThresholds 六值；init 时点规模未判定）；升级条（触发 = 升级）= 六项规模值（I1.18 六项与阈值比对结论） */
  basisValues: ScaleMetrics;
  /** 时间 */
  occurredAt: IsoTime;
}

/** 六项规模值 / 六阈值（I1.18、3.2 tierThresholds） */
export interface ScaleMetrics {
  /** 节点数 */
  nodeCount: number;
  /** 层数 */
  layerCount: number;
  /** 新建模块数 */
  newModuleCount: number;
  /** 必动文件总数 */
  requiredTouchFileCount: number;
  /** case 数 */
  caseCount: number;
  /** E2E case 数 */
  e2eCaseCount: number;
}

/** 规模判定结果（派生 query scaleVerdict 的形态，I1.18） */
export interface ScaleVerdict {
  /** 当前六项规模值 */
  metrics: ScaleMetrics;
  /** 助此时读到的阈值 */
  thresholds: ScaleThresholds;
  /** 是否应判定为 full（任一超限） */
  shouldBeFull: boolean;
}

/** 升到下一档的阈值（3.2 tierThresholds；技能内置默认值，用户可覆盖，配置阶段锁定） */
export interface ScaleThresholds {
  /** 节点数阈值 */
  nodeCount: number;
  /** 层数阈值 */
  layerCount: number;
  /** 新建模块数阈值 */
  newModuleCount: number;
  /** 必动文件总数阈值 */
  requiredTouchFileCount: number;
  /** case 数阈值 */
  caseCount: number;
  /** E2E case 数阈值 */
  e2eCaseCount: number;
}

/** 对话快照（L5 ConversationSnapshot，交付持有；不可变值对象） */
export interface ConversationSnapshot {
  /** 快照版本号（单调递增） */
  snapshotVersion: number;
  /** 导出时间（进入 对齐① / 对齐② / 停等 / 阻塞待用户 时登记所基于的版本号与导出时间，I2.14） */
  exportedAt: IsoTime;
  /** 会话清单条目[]：LLM 给出的导出范围，机器逐条核实存在与平台匹配 */
  sources: SessionManifestEntry[];
  /** 用户消息（≥1）：用户 text 全文逐字；唯一可被原话引用类字段引用的部分 */
  userMessages: ConversationUserMessage[];
  /** agent 条目（否）：agent 每个 turn 的全部 text 块逐字保留，不含 thinking、工具调用参数与工具返回 */
  agentEntries?: ConversationAgentEntry[];
}

/** 对话快照里的用户消息（userMessages 元素） */
export interface ConversationUserMessage {
  /** 消息标识（= 各类字段的 userMessageRef 指向） */
  messageId: Ident;
  /** 原文（text 逐字） */
  text: Text;
  /** 会话 ID */
  sessionId: string;
  /** 时间戳 */
  timestamp: IsoTime;
}

/** 对话快照里的 agent 条目（agentEntries 元素） */
export interface ConversationAgentEntry {
  /** turn 标识 */
  turnId: Ident;
  /** 会话 ID */
  sessionId: string;
  /** 序号 */
  sequence: number;
  /** text 原文 */
  text: Text;
}

/** 托管切换记录（L76 DelegationTransition；追加式） */
export interface DelegationTransition {
  /** 切换记录标识 */
  transitionId: Ident;
  /** 切换后的状态：用户接管 / 授权托管 */
  toState: '用户接管' | '授权托管';
  /** 用户原话引用（必填；须 ∈ 对话快照用户消息且未被更早切换记录使用过，I1.11） */
  userMessageRef: UserMessageRef;
  /** 发生时间 */
  occurredAt: IsoTime;
}

/** 执行计划引用（Delivery.plans 元素，L108） */
export interface PlanRef {
  /** 执行计划身份 */
  planId: Ident;
  /** 生成时间 */
  generatedAt: IsoTime;
}

/** 基线 commit hash（Delivery.baselineCommit，L29） */
export interface BaselineCommit {
  /** 完整 commit hash */
  hash: CommitHash;
  /** 来源：配置时 HEAD / 用户指定 */
  source: '配置时 HEAD' | '用户指定';
  /** 锁定时间 */
  lockedAt: IsoTime;
}

/** 停等确认记录（Delivery.confirmations 元素，I7.15） */
export interface Confirmation {
  /** 来源：用户确认 / 托管处置 / 阻塞裁决 */
  source: '用户确认' | '托管处置' | '阻塞裁决';
  /** 时间 */
  occurredAt: IsoTime;
  /** 所基于的执行计划份 */
  basedOnPlanId: Ident;
  /** 用户原话引用（来源 = 用户确认 时必填，I1.2） */
  userMessageRef?: UserMessageRef;
}

/** 放弃记录（Delivery.abandonment，D85） */
export interface Abandonment {
  /** 放弃时的交付状态（fromState） */
  fromState: DeliveryState;
  /** 原因 */
  reason: Text;
  /** 用户放弃原话引用（必须引自重新导出的快照，I1.10） */
  userMessageRef: UserMessageRef;
  /** 发生时间 */
  occurredAt: IsoTime;
}

/** 用户改动（Delivery.userChanges 元素，I9.3） */
export interface UserChange {
  /** 改动位置（文档未给结构；实现期为文件 + 位置） */
  changeLocation: unknown;
  /** 用户原话引用 */
  userMessageRef: UserMessageRef;
  /** 发现时交付状态（4.1 状态） */
  deliveryStateAtDetection: DeliveryState;
}

/** 呈报（L35 Presentation）：对齐① / 对齐② / 停等 给用户的内容 */
export interface Presentation {
  /** 候选或范围摘要 */
  candidateOrScopeSummary: Text;
  /** 评分或验收摘要（含已档位升级与依据数值，读 tierChanges，I1.18） */
  scoreOrAcceptanceSummary: Text;
  /** 模型（核心实体 / 字段 / 模型变更）；同时以领域全景图呈现，路径进 evidencePaths（D124） */
  model: {
    /** 核心实体（文档未给元素结构） */
    coreEntities: unknown[];
    /** 字段（文档未给元素结构） */
    fields: unknown[];
    /** 模型变更 */
    modelChanges: ModelChange[];
  };
  /** 关联关系（关联关系 relations） */
  relations: ModelRelation[];
  /** 状态机（状态与转移） */
  stateMachines: StateMachine[];
  /** 风险与范围差异 */
  risksAndScopeDiff: Text;
  /** 待裁决项 */
  pendingRulings: PendingRuling[];
  /** 证据路径[]（含领域全景图 views/domain-panorama-<id>.html 路径，D124） */
  evidencePaths: FilePath[];
  /** 推断项[]（I2.2 标「推断」的项） */
  inferredItems: Text[];
}

/** 红项（L49 RedItem）：门禁执行记录中的一条红项 */
export interface RedItem {
  /** 红项标识 */
  redItemId: Ident;
  /** 类别（八类） */
  category: RedItemCategory;
  /** 恢复动作（必填，可操作） */
  recoveryAction: Text;
  /** 引用：case / 节点 / 断言改动 / 需求条目 / 候选 */
  ref: RedItemRef;
}

/** 红项类别（L49，八类，文档枚举原文） */
export type RedItemCategory =
  | '实现类'
  | '设计类'
  | '方向类'
  | '需用户授权'
  | '需用户裁决'
  | '环境阻塞'
  | '设施错误'
  | '模型一致性';

/** 红项的引用形态（引用 ∈ { case, 节点, 断言改动, 需求条目, 候选 }） */
export interface RedItemRef {
  /** 被引用的对象种类 */
  kind: 'case' | '节点' | '断言改动' | '需求条目' | '候选';
  /** 对象标识 */
  id: Ident;
}

/** 处理记录（L50 HandlingRecord）：用户对一条红项的处理 */
export interface HandlingRecord {
  /** 红项引用（红项标识） */
  redItemId: Ident;
  /** 用户动作：已授权 / 已裁决 / 已修复环境 / 已接受为残余 */
  userAction: '已授权' | '已裁决' | '已修复环境' | '已接受为残余';
  /** 用户原话引用（须 ∈ 对话快照用户消息） */
  userMessageRef: UserMessageRef;
  /** 主 agent 的判断（blockedFromState 属开发期 ∧ 红项类别 ∈ 需用户授权 / 需用户裁决 时必填；设施错误 / 环境阻塞 不填） */
  agentJudgment?: AgentJudgment;
}

/** 主 agent 对「是否需要改设计」的判断（I1.26） */
export interface AgentJudgment {
  /** 改设计：是 / 否 */
  changeDesign: YesNo;
  /** 理由 */
  reason: Text;
  /** 用户原话引用 */
  userMessageRef: UserMessageRef;
}

/** 托管处置（L67 DelegatedHandling）：授权托管下宿主对决策点的自动处置记录 */
export interface DelegatedHandling {
  /** 决策点引用：红项 / 对齐① / 对齐② / 停等 / 收敛上限 */
  decisionPointRef: DelegatedDecisionPoint;
  /** 处置（对齐 = 选中候选 + 评分记录引用 + 同分处理说明，I7.11；其余决策点文档未给结构） */
  disposition: DelegatedDisposition;
  /** 依据 = 授权托管原话引用（只表示授权来源） */
  authorizationRef: UserMessageRef;
  /** 进残余清单：是 */
  goesToResidualList: YesNo;
  /** 决策时交付状态（4.1 状态） */
  deliveryStateAtDecision: DeliveryState;
  /** agentJudgment（决策点 = 红项 ∧ 来源状态 ∈ 开发期 ∧ 类别 ∈ 需用户授权 / 需用户裁决 时必填；结构同处理记录） */
  agentJudgment?: AgentJudgment;
}

/** 托管处置的决策点引用 */
export interface DelegatedDecisionPoint {
  /** 决策点种类 */
  kind: '红项' | '对齐①' | '对齐②' | '停等' | '收敛上限';
  /** 决策点标识（红项标识 / 缺口标识）；对齐 / 停等无标识 */
  id?: Ident;
}

/** 托管处置的处置内容（对齐选择时必须带选中候选 + 评分记录引用 + 同分处理说明） */
export interface DelegatedDisposition {
  /** 选中候选标识（决策点 = 对齐① / 对齐② 时必须） */
  selectedCandidateId?: Ident;
  /** 评分记录引用（候选评分记录标识[]） */
  scoreRefs?: Ident[];
  /** 同分处理说明 */
  tieBreakNote?: Text;
  /** 其余决策点的处置说明（文档未给结构） */
  note?: Text;
}

/* ================= 五、交付附属值对象（技能配置 / 门禁 / 修订 / 完成证明） ================= */

/** 技能配置（L4 SkillConfig，交付持有；字段见 3.2） */
export interface SkillConfig {
  /** 语言类型：任务仓参与 import 解析、注释扫描、候选标记识别与类型检查的语言（字符串集合，agent 填写） */
  languageType: string[];
  /** 测试命令入口：项目既有测试套件的执行命令（如 pnpm test）；无既有测试套件时为空（须显式） */
  testCommand?: string;
  /** 既有套件排除参数：testCommand 非空时必填（runner 参数） */
  testExcludeArgs?: string;
  /** 缺陷清单集：声明档位 full 时必填；core 时可空（升级后为空由 9a 判红，I1.18） */
  attackCards?: AttackCardEntry[];
  /** 升到下一档的阈值（技能内置默认值，用户可覆盖，配置阶段锁定） */
  tierThresholds: ScaleThresholds;
}

/** config.json 的形态（docs/3 §4.2）：SkillConfig 五项 + 档位声明 */
export interface SkillConfigFile extends SkillConfig {
  /** 档位声明（core / full）；录入入口，聚合侧落 Delivery.tierChanges 首条（D109） */
  tier: Tier;
}

/** 缺陷清单集条目（L102 AttackCardSet 每项 = 清单标识 + 选定理由） */
export interface AttackCardEntry {
  /** 清单标识（∈ 技能卡片库的清单，L102） */
  cardId: Ident;
  /** 选定理由（每条必带） */
  reason: Text;
}

/** 清单集变更（DesignRevision.configDiff 与 ExecutionPlan.configDiff 同形） */
export interface AttackCardDiff {
  /** 清单标识 */
  cardId: Ident;
  /** 操作：增 / 删 */
  operation: '增' | '删';
  /** 选定理由（阻塞出口引处理记录原话，设计修订引 reasonRef） */
  reason: Text;
}

/** 设计修订记录（L88 DesignRevision，交付持有；字段见 I1.16）；追加式不可变 */
export interface DesignRevision {
  /** 修订标识 */
  revisionId: Ident;
  /** 发起修订时的交付状态 ∈ {对齐②, 详细设计, 执行计划, 停等, 开发, 缺陷攻击, 验收}（阻塞出口改设计 记 详细设计） */
  initiatedFrom: '对齐②' | '详细设计' | '执行计划' | '停等' | '开发' | '缺陷攻击' | '验收';
  /** 闭环时当前 planId（attackCards-only 修订也记） */
  closedAtPlanId: Ident;
  /** 修订原因引用 */
  reasonRef: DesignRevisionReasonRef;
  /** 修订目标：需求 / 概要设计 / 详细设计 / 技能配置（attackCards） */
  target: '需求' | '概要设计' | '详细设计' | '技能配置（attackCards）';
  /** 候选标识（target 为候选级修订时的候选标识） */
  targetCandidateId?: Ident;
  /** 清单集变更（attackCards 修订必填；attackCards-only 修订时 affected 四组为空） */
  configDiff?: AttackCardDiff[];
  /** 修订前指纹 */
  beforeFingerprint: Hash;
  /** 修订后指纹（必须等于事件发生时的当前冻结指纹，不等 = 红，I1.16） */
  afterFingerprint: Hash;
  /** 受影响集合（受影响的节点 / case 只从本字段派生，不从原因文本推断） */
  affected: RevisionAffected;
  /** 范围是否变化：是 / 否 */
  scopeChanged: YesNo;
  /** 修订前 commit */
  beforeCommit: CommitHash;
  /** 修订后 commit */
  afterCommit: CommitHash;
}

/** 修订原因引用（reasonRef ∈ { 红项 id, 缺口 id, 用户原话引用, 托管处置引用, 处理记录引用 }） */
export type DesignRevisionReasonRef =
  | { kind: '红项'; id: Ident }
  | { kind: '缺口'; id: Ident }
  | { kind: '用户原话引用'; ref: UserMessageRef }
  | { kind: '托管处置'; id: Ident }
  | { kind: '处理记录'; id: Ident };

/** 设计修订的受影响集合（I1.16 affected）；deletedNodeIds 的被删节点快照由 DesignRevision 保存（I5.11） */
export interface RevisionAffected {
  /** 受影响需求条目标识 */
  requirementIds: Ident[];
  /** 受影响节点标识（含新加入节点） */
  nodeIds: Ident[];
  /** 受影响 case 标识 */
  caseIds: Ident[];
  /** 被删节点标识 */
  deletedNodeIds: Ident[];
}

/** 门禁执行记录（L51 GateRecord）：每次门禁执行留痕；落盘 run/gates/<gateId>.json 一条一文件（docs/3 §4.2） */
export interface GateRecord {
  /** 主键（3.1 门禁执行记录.标识）：调用方给值则采用，未给时 appendRecord 自动编号 g-<序号>-<阶段 slug>；落盘文件名 = gateId */
  gateId: Ident;
  /** 阶段：配置 / 需求 / 对齐① / 对齐② / 详细设计 / 执行计划 / 停等 / 开发 / 缺陷攻击 / 验收 */
  stage: GateStage;
  /** 结果：通过 / 判红 / 设施错误（只有 判红 驱动 K1 转移） */
  result: GateResult;
  /** 耗时：{ 墙钟 }；I1.24 要求旁边登记预算值 */
  duration: GateDuration;
  /** 红项（结果 = 判红 或 设施错误 时 ≥1） */
  redItems?: RedItem[];
  /** 输入指纹（本条记录对应的输入；过期红项识别依据） */
  inputFingerprint: GateInputFingerprint;
}

/** 门禁执行记录的阶段（3.1 阶段枚举原文） */
export type GateStage =
  | '配置'
  | '需求'
  | '对齐①'
  | '对齐②'
  | '详细设计'
  | '执行计划'
  | '停等'
  | '开发'
  | '缺陷攻击'
  | '验收';

/** 门禁执行记录的结果（3.1 结果枚举原文） */
export type GateResult = '通过' | '判红' | '设施错误';

/** 门禁执行记录的耗时（墙钟 + 登记预算，I1.24） */
export interface GateDuration {
  /** 墙钟（毫秒） */
  wallMs: number;
  /** 登记预算（毫秒，技能常量，I1.24；超预算 = 设施错误） */
  budgetMs?: number;
}

/** 门禁执行记录的输入指纹（基线 commit 与技能版本交付内不可变，读交付不重复存） */
export interface GateInputFingerprint {
  /** 任务仓 HEAD */
  head: CommitHash;
  /** 改动文件清单（I1.22：git diff --name-status <baselineCommit> 的完整清单） */
  changedFiles: ChangedFileEntry[];
}

/** 改动文件清单条目（I1.22：路径 + 状态 + 增删行数） */
export interface ChangedFileEntry {
  /** 路径 */
  path: FilePath;
  /** 状态（git --name-status 的状态位） */
  status: string;
  /** 增删行数：新增行数 */
  additions: number;
  /** 增删行数：删除行数 */
  deletions: number;
}

/** 完成证明（L36 CompletionProof）：九字段（O31 八 + O59 A 加 ⑨）；只在已交付时产生，已放弃不产生 */
export interface CompletionProof {
  /** ① 交付身份（交付名、档位、技能版本） */
  deliveryIdentity: ProofDeliveryIdentity;
  /** ② 终态 commit（交付改动 commit、testArchiveCommitHash、baselineCommit） */
  finalCommits: ProofFinalCommits;
  /** ③ 需求覆盖表（不可机器核的非功能性子项不进本表，进 ⑧ 不验项） */
  requirementCoverage: ProofRequirementCoverageRow[];
  /** ④ 验收判定（runId + 五合取项逐项证据引用） */
  acceptanceVerdict: ProofAcceptanceVerdict;
  /** ⑤ 逐 case 有效尝试 */
  effectiveCaseAttempts: ProofCaseAttempt[];
  /** ⑥ 断言改动处置汇总（设计期 n、已关闭 n、已打回 0） */
  assertionChangeSummary: ProofAssertionChangeSummary;
  /** ⑦ 设计对照记录引用 + 缺陷攻击记录引用 */
  designConformanceAndAttackRefs: ProofDesignConformanceAndAttackRefs;
  /** ⑧ 残余清单（托管处置 / 未裁决项 / 允许偏离 / 不验项 / 接受为残余的缺口或 case） */
  residualList: ProofResidualList;
  /** ⑨ 决策记录引用（从 K3 adrs 派生，O59 A） */
  decisionRecordRefs: ProofDecisionRecordRef[];
}

/** 完成证明 ①（交付身份） */
export interface ProofDeliveryIdentity {
  /** 交付名 */
  name: string;
  /** 档位 */
  tier: Tier;
  /** 技能版本 */
  skillVersion: string;
}

/** 完成证明 ②（终态 commit） */
export interface ProofFinalCommits {
  /** 交付改动 commit（派生 query deliveryDiffCommit，I1.12） */
  deliveryDiffCommit: CommitHash;
  /** 测试档案提交 */
  testArchiveCommitHash: CommitHash;
  /** 基线 commit hash */
  baselineCommit: CommitHash;
}

/** 完成证明 ③ 的一行（需求覆盖表） */
export interface ProofRequirementCoverageRow {
  /** 需求标识（需求条目 requirementId） */
  requirementId: Ident;
  /** 覆盖 case[]（从 case.requirementIds 反向派生） */
  caseIds: Ident[];
  /** 状态：已覆盖 */
  status: '已覆盖';
}

/** 完成证明 ④（验收判定：五合取项逐项证据引用，I1.3） */
export interface ProofAcceptanceVerdict {
  /** 最新有效验收执行的 runId */
  runId: Ident;
  /** 五合取项逐项证据引用（依次对应 I1.3 ①–⑤） */
  conjunctEvidenceRefs: [EvidenceRef, EvidenceRef, EvidenceRef, EvidenceRef, EvidenceRef];
}

/** 完成证明 ⑤ 的一行（逐 case 有效尝试） */
export interface ProofCaseAttempt {
  /** case 标识 */
  caseId: Ident;
  /** 执行尝试标识 */
  attemptId: Ident;
  /** 实测 CPU 时间（毫秒） */
  cpuMs: number;
  /** 预估时间（毫秒） */
  estimatedMs: number;
  /** 是否通过 */
  passed: boolean;
}

/** 完成证明 ⑥（断言改动处置汇总） */
export interface ProofAssertionChangeSummary {
  /** 设计期改动数（已登记设计期） */
  designStageCount: number;
  /** 已关闭数 */
  closedCount: number;
  /** 已打回数（通过时为 0） */
  rejectedCount: number;
}

/** 完成证明 ⑦（设计对照记录引用 + 缺陷攻击记录引用） */
export interface ProofDesignConformanceAndAttackRefs {
  /** 设计对照记录引用 */
  designConformanceRecordRefs: Ident[];
  /** 缺陷攻击记录引用 */
  attackRecordRefs: Ident[];
}

/** 完成证明 ⑧（残余清单） */
export interface ProofResidualList {
  /** 全部托管处置 */
  delegatedHandlings: DelegatedHandling[];
  /** 未裁决项 */
  undecidedItems: unknown[];
  /** 允许偏离 */
  allowedDeviations: DesignConformanceRuling[];
  /** 不验项（从详细设计候选 nonFunctional.子项分类 的不可机器核项派生，I8.16） */
  notVerifiedItems: NotVerifiedItem[];
  /** 接受为残余的缺口 / case（登记来源 ∈ 处理记录 / 托管处置） */
  acceptedResiduals: AcceptedResidual[];
}

/** 不验项（不可机器核的非功能性子项，I8.16） */
export interface NotVerifiedItem {
  /** 候选标识 */
  candidateId: Ident;
  /** 子项标识 */
  subitemId: Ident;
  /** 不验理由 */
  reason: Text;
}

/** 接受为残余的缺口 / case */
export interface AcceptedResidual {
  /** 种类：缺口 / case */
  kind: '缺口' | 'case';
  /** 缺口标识或 caseId */
  id: Ident;
  /** 登记来源：处理记录 / 托管处置 */
  source: '处理记录' | '托管处置';
}

/** 完成证明 ⑨ 的一行（决策记录引用，从 K3 adrs 派生） */
export interface ProofDecisionRecordRef {
  /** 架构决策记录标识 */
  adrId: Ident;
  /** 文件路径 */
  filePath: FilePath;
  /** 选定候选标识 */
  selectedCandidateId: Ident;
  /** 不采用候选标识[] */
  rejectedCandidateIds: Ident[];
}

/* ================= 六、K2 需求 Requirement（文档 3.3） ================= */

/** 需求聚合根（L52 Requirement，K2）；落盘 records/requirement.json（docs/3 §4.2） */
export interface Requirement {
  /** 显式目标（需求冻结前 ≥1） */
  statedGoals?: RequirementItem[];
  /** 真实目标（否）：用户说话背后要达成的事，可拆子目标 */
  realGoals?: RealGoal[];
  /** 约束（否）：必须满足或不得触碰的条件；否定形式即显式不做 */
  constraints?: Constraint[];
  /** 用例（需求梳理产出后 核心 ≥1） */
  useCases?: UseCase[];
  /** 待裁决项（否）：非托管且未处置项非空时阻断设计出口 */
  pendingRulings?: PendingRuling[];
  /** 规格分类（需求梳理检查前必填）：由独立检查者产出 */
  scopeClassifications?: ScopeClassification[];
  /** 现状模型（需求梳理时必填）：从源码读出的目标系统现状 */
  currentModels: CurrentModel[];
  /** 概要设计候选（概要设计候选产出后 ≥1） */
  outlines?: OutlineDesign[];
  /** 候选 commit（候选代码全部写入后必填；每次候选代码改动后重新 commit，I7.9） */
  candidatesCommitHash?: CommitHash;
  /** 选定概要设计（对齐①后必填）；指纹不存，读 rounds[].designFingerprint */
  selectedOutline?: SelectionRef;
  /** 清理 commit（冻结前必填；概要候选清理后的提交） */
  cleanupCommitHash?: CommitHash;
  /** 类型检查记录（已冻结时必填）：指向门禁记录；命令 / commitHash / 结果不存 */
  typeCheckRecordId?: Ident;
  /** 检查轮次（首次检查派发后 ≥1）：checkKind ∈ 需求梳理检查 / 概要设计检查 */
  rounds?: CheckRound[];
  /** 候选评分（对齐①前必填，符合候选集逐候选） */
  scores?: CandidateScore[];
  /** 缺口（否） */
  gaps?: Gap[];
  /** 状态（4.2，6 态） */
  state: RequirementState;
}

/** 需求的派生字段 */
export interface RequirementDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 outlineRelationsOf：候选关联边集（领域全景图数据源，docs/3 §3.6） */
  outlineRelations: ModelRelation[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 modelChangesOf：模型变更的变更类型（新增 / 删除 / 修改 / 不变）按名称 diff(currentModels, coreModels) 得出 */
  modelChanges: ModelChangeView[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 wiringConflictsOf：互斥接线的位置与分支 = { candidateCode 节点 ∣ 候选标记.候选集 ≠ ∅ } */
  wiringConflictBranches: WiringConflictBranch[];
}

/** 需求条目（L41 RequirementItem；文档另有 L54 显式目标 StatedGoal） */
export interface RequirementItem {
  /** 需求身份（详细设计检查缺口引用它） */
  requirementId: Ident;
  /** 用户消息标识（可追到用户一句话，I2.1） */
  intentRef: UserMessageRef;
  /** 原文摘录（逐字 ⊆ 该消息） */
  excerpt: Text;
  /** 状态（4.4，3 态）：已接住 / 未接住 / 待裁决 */
  state: RequirementItemState;
}

/** 真实目标（L55 RealGoal） */
export interface RealGoal {
  /** 目标标识 */
  goalId: Ident;
  /** 描述 */
  description: Text;
  /** 子目标[]（文档未列子目标字段；按 I2.2 每条子目标自带溯源） */
  subGoals?: RealGoalSubGoal[];
  /** 溯源：用户消息引用 或 推断（必填，I2.2） */
  source: GoalSource;
}

/** 真实目标的子目标（文档只写「子目标[]」，字段按 I2.2 溯源要求补齐） */
export interface RealGoalSubGoal {
  /** 子目标描述 */
  description: Text;
  /** 溯源：用户消息引用 或 推断 */
  source: GoalSource;
}

/** 溯源（真实目标 / 子目标）：追到用户一句话，或标「推断」（标推断的项必须在对齐①呈报） */
export type GoalSource =
  | { userMessageRef: UserMessageRef }
  | { inferred: true };

/** 约束（L56 Constraint）；形式 = 否定 时即显式不做（L15 Exclusion，可到路径粒度） */
export interface Constraint {
  /** 约束标识 */
  constraintId: Ident;
  /** 描述 */
  description: Text;
  /** 用户消息引用（必须是用户显式说过的消息，I2.3） */
  userMessageRef: UserMessageRef;
  /** 形式：肯定 / 否定（否定 = 显式不做） */
  form: '肯定' | '否定';
  /** 确认来源：初始原话 / 对齐确认 / 阻塞裁决 */
  confirmSource: '初始原话' | '对齐确认' | '阻塞裁决';
}

/** 用例（L57 UseCase） */
export interface UseCase {
  /** 用例标识 */
  useCaseId: Ident;
  /** 级别：核心 / 完整（核心用例对应显式目标，概要设计审核心、详细设计审全部） */
  level: UseCaseLevel;
  /** 描述（用户视角的操作序列与结果） */
  description: Text;
  /** 关联目标[]（需求条目标识 / 目标标识；每条用例至少关联一个，I2.4） */
  relatedGoalIds: Ident[];
  /** 用户消息引用（I1.2） */
  userMessageRef: UserMessageRef;
}

/** 用例级别（文档枚举「核心 / 完整」） */
export type UseCaseLevel = '核心' | '完整';

/** 待裁决项（3.3 pendingRulings 元素） */
export interface PendingRuling {
  /** 待裁决项标识 */
  pendingId: Ident;
  /** 来源：需求歧义 / 规格自加项 */
  origin: '需求歧义' | '规格自加项';
  /** 问题 */
  question: Text;
  /** 关联条目引用（需求条目 / 约束 / 用例的标识） */
  relatedItemRefs: Ident[];
  /** 用户消息引用（来源 = 需求歧义 时必填，I1.2） */
  userMessageRef?: UserMessageRef;
  /** 分类记录引用（指向规格分类记录） */
  classificationRef?: Ident;
  /** 处置状态：未处置 / 用户已裁决 / 托管已处置 / 自决（自决 = 主 agent 按 Y1/Y2 机制推导关闭，I2.13 的 未处置 = ∅ 把 自决 视为已关闭） */
  resolutionState: '未处置' | '用户已裁决' | '托管已处置' | '自决';
  /** 处置依据（处置状态 = 自决 时必填）：引 Y1/Y2 机制与依据条款 / 依据记录引用；不是用户原话，不写用户选择（自决 ≠ 用户裁决） */
  disposition?: Text;
}

/** 规格分类（L77 ScopeClassification）：独立检查者对非用户逐字条目的性质判定 */
export interface ScopeClassification {
  /** 被分类的条目引用 */
  itemRef: Ident;
  /** 性质：需求歧义 / 规格自加项 / 实现细节 */
  kind: '需求歧义' | '规格自加项' | '实现细节';
  /** 证据引用[] */
  evidenceRefs: EvidenceRef[];
  /** 理由 */
  reason: Text;
}

/** 现状模型（3.3 currentModels 元素）：需求梳理时从源码读出的目标系统现状 */
export interface CurrentModel {
  /** 上下文（现有限界上下文名称） */
  context: string;
  /** 职责 */
  responsibility: Text;
  /** 实体[{ 名称, 核心字段[], 关联[] }]（核心字段精度，与概要设计同精度） */
  entities: CurrentModelEntity[];
  /** 状态机[]（概要精度，见 StateMachine） */
  stateMachines: StateMachine[];
  /** 现状问题（文档未给条目结构） */
  problems: Text[];
}

/** 现状模型里的实体 */
export interface CurrentModelEntity {
  /** 实体名称 */
  name: string;
  /** 核心字段[]（决定身份 / 关联 / 状态转移的字段名） */
  coreFields: string[];
  /** 关联[]（文档未单列元素字段；按 relations 同形，见 ModelRelation） */
  associations: ModelRelation[];
}

/** 概要设计 OutlineDesign（L53）：需求聚合持有的值对象 */
export interface OutlineDesign {
  /** 候选标识（outlineId） */
  outlineId: Ident;
  /** 候选状态：在选 / 已淘汰 / 待重检 */
  status: CandidateStatus;
  /** 思路（小补丁 / 小范围重构 / 大范围重构 / 全部重做） */
  approach: Text;
  /** 限界上下文划分（每个上下文标注对照现状的变更类型） */
  contexts: BoundedContext[];
  /** 核心模型（领域内只含核心字段的建模；实体.关联[] 不内嵌，关联 = relations 中两端落在本实体的边） */
  coreModels: OutlineCoreModel[];
  /** 模型变更（对照现状模型；变更类型不存，按名称 diff 派生） */
  modelChanges: ModelChange[];
  /** 关联关系（否）：模型间关联 */
  relations?: ModelRelation[];
  /** 候选代码（≥1）：候选落到任务仓真实文件的 AST 节点 */
  candidateCode: CandidateCode[];
  /** 不选理由（未选时必填） */
  rejectReason?: Text;
  /** 互斥接线（否；概要候选共用到同一接线位置时必填） */
  wiringConflicts?: WiringConflict[];
}

/** 限界上下文划分条目（3.3 OutlineDesign.contexts 元素） */
export interface BoundedContext {
  /** 名称 */
  name: string;
  /** 职责 */
  responsibility: Text;
  /** 类型：核心域 / 支撑域 / 通用域（该上下文对本业务的投入定位） */
  type: '核心域' | '支撑域' | '通用域';
  /** 划分理由 */
  rationale: Text;
  /** 对照现状：新增 / 拆分 / 合并 / 收窄 / 不变 */
  comparisonToCurrent: '新增' | '拆分' | '合并' | '收窄' | '不变';
}

/** 核心模型（3.3 OutlineDesign.coreModels 元素） */
export interface OutlineCoreModel {
  /** 领域 */
  domain: string;
  /** 实体[{ 名称, 核心字段[] }] */
  entities: OutlineCoreModelEntity[];
  /** 状态机[]（概要精度，见 StateMachine） */
  stateMachines: StateMachine[];
}

/** 核心模型的实体（只含核心字段名） */
export interface OutlineCoreModelEntity {
  /** 实体名称 */
  name: string;
  /** 核心字段[]（字段名；决定身份 / 关联 / 状态转移） */
  coreFields: string[];
}

/** 模型变更条目（3.3 modelChanges 元素：实体、说明、理由）；变更类型不存，由 ModelChangeView 派生 */
export interface ModelChange {
  /** 实体（实体名称） */
  entity: string;
  /** 说明 */
  description: Text;
  /** 理由 */
  reason: Text;
}

/** 模型变更的派生视图（modelChangesOf）：带派生的变更类型 */
export interface ModelChangeView extends ModelChange {
  /** 变更类型（派生）：新增 / 删除 / 修改 / 不变 */
  changeType: '新增' | '删除' | '修改' | '不变';
}

/** 关联关系（3.3 OutlineDesign.relations 元素）：模型间关联 */
export interface ModelRelation {
  /** 从（实体名称） */
  from: string;
  /** 到（实体名称；自引用只有 从 = 到 一种） */
  to: string;
  /** 关系 */
  relation: Text;
}

/** 互斥接线登记（3.3 / 3.4 wiringConflicts 元素）：只登记 defaultCandidateId */
export interface WiringConflict {
  /** 默认候选标识（候选分派节点在共存期唯一执行的分支，L72） */
  defaultCandidateId: Ident;
}

/** 互斥接线的派生分支视图（wiringConflictsOf）：位置与分支派生自带候选集标记的节点 */
export interface WiringConflictBranch {
  /** 默认候选标识 */
  defaultCandidateId: Ident;
  /** 候选集（分派节点的候选标记.候选集） */
  candidateSet: Ident[];
  /** 分派节点（派生来源的候选代码节点） */
  dispatcherNode: CandidateCode;
}

/** 候选代码节点（L63 CandidateCode）：候选落到任务仓真实文件的 AST 节点 */
export interface CandidateCode {
  /** 节点类型：声明 / 字段或成员 / import / 调用或接线 / 测试骨架(describe·it) / 整文件 */
  nodeType:
    | '声明'
    | '字段或成员'
    | 'import'
    | '调用或接线'
    | '测试骨架(describe·it)'
    | '整文件';
  /** 符号名（概要 = 最终名_O_candidateId；详细 = 最终名_D_candidateId；互不相同） */
  symbolName: string;
  /** 候选标记 */
  candidateMarker: CandidateMarker;
  /** 代码链接 */
  codeLink: CodeLink;
}

/** 候选标记（L64 CandidateMarker）：语言适配的注解或注释，AST 能据此识别候选身份与符号边界 */
export interface CandidateMarker {
  /** 标记形态（按技能配置 languageType 选形态） */
  markerForm: string;
  /** 单个候选的 candidateId（普通候选节点） */
  candidateId?: Ident;
  /** 候选集[]（候选分派节点，I3.14） */
  candidateSet?: Ident[];
}

/** 代码链接（3.4）：文件 + 符号名（设计代理写）+ 行数 + commitHash + AST 定位（机器回填） */
export interface CodeLink {
  /** 文件 */
  file: FilePath;
  /** 符号名（设计代理写） */
  symbolName: string;
  /** 行数（辅助信息，在文件范围内） */
  lineCount: number;
  /** commitHash（该符号所在提交） */
  commitHash: CommitHash;
  /** AST 定位（机器回填） */
  astLocator: AstLocator;
}

/** AST 定位（3.4 代码链接.AST定位）：类型 ∈ 函数 / 类 / 类方法 / 字段 / 接口 / 类型别名 / describe / it */
export interface AstLocator {
  /** AST 节点类型 */
  type: '函数' | '类' | '类方法' | '字段' | '接口' | '类型别名' | 'describe' | 'it';
  /** 名称 */
  name: string;
  /** 父级（可选） */
  parent?: string;
  /** 签名（可选） */
  signature?: string;
}

/** 骨架链接（3.4 代码链接 / 骨架链接）：类型为 describe / it，并带骨架作者与耗时协商 */
export interface SkeletonLink extends CodeLink {
  /** AST 定位的类型必为 describe / it（骨架） */
  astLocator: AstLocator & { type: 'describe' | 'it' };
  /** 骨架作者[]（每个骨架 ≥1；设计代理必有，含耗时协商中改骨架） */
  shellAuthors: SessionIdentity[];
  /** 耗时协商（总审前必填，每个骨架） */
  durationNegotiation?: DurationNegotiation;
  /** 协商终审（主 agent 终审后必填，每个骨架） */
  negotiationVerdict?: NegotiationVerdict;
}

/** 状态机（值对象，概要精度；现状模型与核心模型共用，3.3） */
export interface StateMachine {
  /** 所属实体（∈ 同候选或同现状模型 实体[].名称；一个实体可挂多台） */
  ownerEntity: string;
  /** 状态（≥1）：该实体一个状态字段的枚举值集合；状态名须逐字是核心字段里某枚举字段的取值 */
  states: string[];
  /** 初始状态（∈ 状态[]） */
  initialState: string;
  /** 转移（≥1）：概要只写事件名，条件留给详细设计 */
  transitions: StateMachineTransition[];
  /** 离集（否）：状态集合之外的离开标记（如「出系统」「销毁」）；不是状态 */
  exitSet?: Text;
}

/** 状态机转移（概要精度）：从 / 到 ∈ 状态[] ∪ {离集}；事件 = 触发转移的事件名 */
export interface StateMachineTransition {
  /** 从 */
  from: string;
  /** 到 */
  to: string;
  /** 事件（事件名） */
  event: string;
}

/** 选定方向 / 选定候选的引用（Requirement.selectedOutline 与 DetailedDesign.selectedVariant 同形） */
export interface SelectionRef {
  /** 候选标识（∈ 该轮检查的符合候选集） */
  candidateId: Ident;
  /** 用户选择原话引用（非托管时必填；托管时为空） */
  userSelectionRef?: UserMessageRef;
  /** 托管处置引用（托管时必填；非托管时为空） */
  delegatedHandlingRef?: Ident;
}

/* ================= 七、K3 详细设计 DetailedDesign（文档 3.4） ================= */

/** 详细设计聚合根（L43 DetailedDesign，K3）；落盘 records/design.json（docs/3 §4.2） */
export interface DetailedDesign {
  /** 引概要设计（引需求聚合的选定概要设计；指纹与清理 commit 不存，读需求聚合） */
  outlineRef: OutlineRef;
  /** 详细设计候选（≥1）：每个候选含四层内容、候选代码、节点声明与非功能性设计（完整独立） */
  candidates: DetailedDesignCandidate[];
  /** 架构决策记录（对齐② 在选候选 ≥ 2 且选定后 ≥ 1；单候选可空） */
  adrs?: Adr[];
  /** 测试基线（详细候选清理后重建；只留 骨架链接 + 断言指纹） */
  testBaseline?: TestBaseline;
  /** 候选 commit（总审前必填；每次候选 / 骨架代码改动后重新 commit 更新，I7.9） */
  candidatesCommitHash?: CommitHash;
  /** 选定候选（对齐②后必填）；指纹不存，读 rounds[].designFingerprint */
  selectedVariant?: SelectionRef;
  /** 清理 commit（冻结前必填；详细候选清理后的提交） */
  cleanupCommitHash?: CommitHash;
  /** 类型检查记录（已冻结时必填）：指向门禁记录 */
  typeCheckRecordId?: Ident;
  /** 检查轮次（首次检查派发后 ≥1）：checkKind ∈ 模型层检查 / 三层检查 / 详细设计检查 / 重检 */
  rounds?: CheckRound[];
  /** 候选评分（对齐②前必填，符合候选集逐候选） */
  scores?: CandidateScore[];
  /** 缺口（否）：带所属层 ∈ 模型 / 用例 / 接口 / 流程 */
  gaps?: Gap[];
  /** 状态（4.3，8 态） */
  state: DetailedDesignState;
}

/** 详细设计的派生字段 */
export interface DetailedDesignDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 frozenFingerprint：= rounds[详细设计检查 ∧ 符合 ∧ candidateId = selectedVariant].latest.designFingerprint */
  frozenFingerprint: Hash;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 effectiveNodes：= selectedVariant 对应候选的 nodes（生效节点树，I3.11） */
  effectiveNodes: NodeDeclaration[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 effectiveNonFunctional：= selectedVariant 对应候选的 nonFunctional */
  effectiveNonFunctional: NonFunctionalDesign | undefined;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 commentBaselineAt：解释性注释集 @ 冻结 commit − @ baselineCommit（可重算，不作为事实源；候选标记不计入） */
  commentBaseline: unknown;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 testBaselineCommit：最近一次重建测试基线的 commit（8b 后 = cleanupCommitHash；修订改骨架 = 修订闭环 commit；停等 / 阻塞待用户 保留后 = user-keep commit） */
  testBaselineCommit: CommitHash;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 candidateContextsDiff：候选上下文对照选定概要设计 ∈ 不变 / 新增（按名称 diff） */
  candidateContextsDiff: CandidateContextsDiff[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 coreFieldFlagsOf：字段的核心标注（按 名称 ∈ outline.coreModels 核心字段） */
  coreFieldFlags: CoreFieldFlag[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 negotiationCycles：每个骨架的协商 cycle 分组、末轮与末次结论 */
  negotiationCycles: SkeletonNegotiationCycles[];
}

/** 引概要设计（DetailedDesign.outlineRef）：outlineId = 需求 selectedOutline.candidateId */
export interface OutlineRef {
  /** 选定概要设计的候选标识 */
  outlineId: Ident;
}

/** 详细设计候选（3.4 DetailedDesign.candidates 元素） */
export interface DetailedDesignCandidate {
  /** 候选身份 */
  candidateId: Ident;
  /** 思路 */
  approach: Text;
  /** 候选状态：在选 / 已淘汰 / 待重检 */
  status: CandidateStatus;
  /** 重检起点层（status = 待重检 时必填；已淘汰候选 = 淘汰层，在选候选被要求修订 = 受影响层） */
  recheckFromLayer?: LayerName;
  /** 不选理由（未选时必填；用户全否则 = 用户原话摘录 + 修订说明） */
  rejectReason?: Text;
  /** 限界上下文划分（第一步必填，逐候选；只能新增并给理由，不得删除或改名） */
  contexts?: CandidateContext[];
  /** 模型层（第一步必填，逐候选） */
  modelLayer?: ModelLayer;
  /** 用例层（第二步必填，逐候选） */
  useCaseLayer?: DetailedUseCase[];
  /** 接口层（第三步必填，逐候选） */
  interfaceLayer?: InterfaceDeclaration[];
  /** 代码流程层（第四步必填，逐候选） */
  flowLayer?: FlowDeclaration[];
  /** 候选代码（首次候选 commit 后 ≥1） */
  candidateCode?: CandidateCode[];
  /** 互斥接线（互斥接线时必填；只登记 defaultCandidateId） */
  wiringConflicts?: WiringConflict[];
  /** 非功能性设计（第四步必填，逐候选） */
  nonFunctional?: NonFunctionalDesign;
  /** 节点（三层补全后逐候选 ≥1）：该候选自己的层树 */
  nodes?: NodeDeclaration[];
}

/** 候选的限界上下文划分（3.4）：继承选定概要设计的上下文集合，只能新增 */
export interface CandidateContext {
  /** 名称 */
  name: string;
  /** 新增理由（名称 ∉ 选定概要设计.contexts 时必填） */
  newReason?: Text;
}

/** 候选上下文对照概要的派生行（candidateContextsDiff） */
export interface CandidateContextsDiff {
  /** 候选标识 */
  candidateId: Ident;
  /** 各上下文对照选定概要设计的变更类型（不存，派生） */
  contexts: { name: string; changeKind: '不变' | '新增' }[];
}

/** 字段核心标注（coreFieldFlagsOf 派生行） */
export interface CoreFieldFlag {
  /** 候选标识 */
  candidateId: Ident;
  /** 实体名称 */
  entity: string;
  /** 字段名称 */
  field: string;
  /** 是否核心字段（按 名称 ∈ 概要核心字段 派生） */
  isCore: boolean;
}

/** 模型层（3.4 modelLayer）：概要设计核心模型补全：全部字段（含非核心）、类型、约束、状态机转移条件 */
export interface ModelLayer {
  /** 实体[] */
  entities: ModelLayerEntity[];
  /** 优化检查（补全后立即做：奥卡姆剃刀 + 最小原型 + 唯一权威源） */
  optimizationCheck: OptimizationCheck;
}

/** 模型层实体 */
export interface ModelLayerEntity {
  /** 名称 */
  name: string;
  /** 字段[{ 名称, 类型, 约束 }] */
  fields: ModelField[];
  /** 关联[]（文档未单列元素字段；按 relations 同形，见 ModelRelation） */
  associations: ModelRelation[];
  /** 状态机（草细：在概要状态机上补 类型、约束 与 转移.条件） */
  stateMachines: DetailedStateMachine[];
}

/** 模型层字段 */
export interface ModelField {
  /** 名称 */
  name: string;
  /** 类型 */
  type: string;
  /** 约束 */
  constraint: Text;
}

/** 优化检查（3.4 modelLayer.优化检查：三项） */
export interface OptimizationCheck {
  /** 奥卡姆剃刀 */
  occamRazor: Text;
  /** 最小原型 */
  minimalPrototype: Text;
  /** 唯一权威源 */
  singleSourceOfTruth: Text;
}

/** 详细状态机（3.4 modelLayer.实体[].状态机）：在概要状态机之上补类型、约束与 转移.条件（I2.16 同口径校验） */
export interface DetailedStateMachine {
  /** 所属实体（∈ 同候选实体[].名称） */
  ownerEntity: string;
  /** 状态（≥1） */
  states: string[];
  /** 初始状态（∈ 状态[]） */
  initialState: string;
  /** 转移（含条件） */
  transitions: DetailedStateMachineTransition[];
  /** 离集（否） */
  exitSet?: Text;
}

/** 详细状态机转移：从 / 到 ∈ 状态[] ∪ {离集}；条件 = 转移条件（概要只写事件名） */
export interface DetailedStateMachineTransition {
  /** 从 */
  from: string;
  /** 到 */
  to: string;
  /** 条件（转移条件） */
  condition: Text;
  /** 事件（事件名，概要状态机带过来；文档详细转移只列 从 / 到 / 条件） */
  event?: string;
}

/** 用例层条目（3.4 useCaseLayer 元素）：用例补全 + E2E 测试用例骨架 */
export interface DetailedUseCase {
  /** 用例标识 */
  useCaseId: Ident;
  /** 级别（核心 / 完整） */
  level: UseCaseLevel;
  /** 操作序列[{ 步骤, 描述, 代码链接 }] */
  operationSequence: OperationStep[];
  /** 异常路径[]（文档未给元素结构；I8.14 按「用例步骤」引用它） */
  exceptionPaths: unknown[];
  /** 测试用例（E2E 骨架：骨架链接 + 断言 + 预估时间） */
  testCase: SkeletonTestCase;
}

/** 操作序列步骤 */
export interface OperationStep {
  /** 步骤 */
  step: number;
  /** 描述 */
  description: Text;
  /** 代码链接 */
  codeLink: CodeLink;
}

/** 骨架测试用例（用例层测试用例 / 接口层单测骨架 / 跨节点骨架共用形态） */
export interface SkeletonTestCase {
  /** 骨架链接 */
  skeletonLink: SkeletonLink;
  /** 断言 */
  assertion: Text;
  /** 预估时间（毫秒，CPU 时间，L17） */
  estimatedMs: number;
}

/** 跨节点骨架（接口被 ≥ 2 节点共同实现时；case.scope = 跨节点 的骨架产生点，I8.15） */
export interface CrossNodeSkeleton extends SkeletonTestCase {
  /** 涉及节点[] */
  nodeIds: Ident[];
}

/** 接口层条目（3.4 interfaceLayer 元素） */
export interface InterfaceDeclaration {
  /** 接口名 */
  interfaceName: string;
  /** 签名 */
  signature: string;
  /** 参数[{ 名称, 类型 }] */
  parameters: ParameterDeclaration[];
  /** 返回值类型 */
  returnType: string;
  /** 异常行为 */
  exceptionBehavior: Text;
  /** 用例来源（用例标识） */
  useCaseSource: Ident;
  /** 代码链接 */
  codeLink: CodeLink;
  /** 单测骨架 */
  unitSkeleton?: SkeletonTestCase;
  /** 跨节点骨架（该接口被 ≥ 2 节点共同实现时） */
  crossNodeSkeleton?: CrossNodeSkeleton;
}

/** 接口参数声明 */
export interface ParameterDeclaration {
  /** 名称 */
  name: string;
  /** 类型 */
  type: string;
}

/** 代码流程层条目（3.4 flowLayer 元素）：每个接口内部的实现流程 */
export interface FlowDeclaration {
  /** 流程标识 */
  flowId: Ident;
  /** 用例来源（用例标识） */
  useCaseSource: Ident;
  /** 调用序列[{ 方法, 代码链接 }] */
  callSequence: CallStep[];
  /** 异常路径[]（同用例层，文档未给元素结构） */
  exceptionPaths: unknown[];
  /** 单测骨架 */
  unitSkeleton: SkeletonTestCase;
}

/** 调用序列步骤 */
export interface CallStep {
  /** 方法 */
  method: string;
  /** 代码链接 */
  codeLink: CodeLink;
}

/** 非功能性设计（3.4 nonFunctional）：该候选自己的非功能性补全（不与其它候选共用） */
export interface NonFunctionalDesign {
  /** 存储容量 */
  storageCapacity: Text;
  /** 性能容量 */
  performanceCapacity: Text;
  /** 系统安全 */
  systemSecurity: Text;
  /** 业务安全 */
  businessSecurity: Text;
  /** 现有实现评估[{ 项, 合理/不合理, 理由 }] */
  existingImplementationAssessment: ExistingImplementationAssessment[];
  /** 架构校验{ 长期合理性, 单一权威源, 最小原型 } */
  architectureValidation: ArchitectureValidation;
  /** 子项分类（I8.16：可机器核项必须 ≥ 1 case 引用，不可核项必须登记 不验 + 理由） */
  subitemClassification: NonFunctionalSubitem[];
}

/** 现有实现评估条目 */
export interface ExistingImplementationAssessment {
  /** 项 */
  item: Text;
  /** 合理 / 不合理 */
  assessment: '合理' | '不合理';
  /** 理由 */
  reason: Text;
}

/** 架构校验（三项各有结论） */
export interface ArchitectureValidation {
  /** 长期合理性 */
  longTermRationality: Text;
  /** 单一权威源 */
  singleSourceOfTruth: Text;
  /** 最小原型 */
  minimalPrototype: Text;
}

/** 非功能性设计子项分类（I8.16） */
export interface NonFunctionalSubitem {
  /** 子项标识 */
  subitemId: Ident;
  /** 类别：可机器核 / 不可机器核 */
  category: '可机器核' | '不可机器核';
  /** 对应 caseId[]（类别 = 可机器核 时必填，≥1） */
  caseIds?: Ident[];
  /** 不验理由（类别 = 不可机器核 时必填） */
  notVerifiedReason?: Text;
}

/** 架构决策记录（L109 ADR）；落盘任务仓 docs/adr/NNN-<slug>.md（走项目文档通道） */
export interface Adr {
  /** 决策记录标识 */
  adrId: Ident;
  /** 决策标题 */
  title: Text;
  /** 选定候选标识 */
  selectedCandidateId: Ident;
  /** 不采用的在选候选标识[] */
  rejectedCandidateIds: Ident[];
  /** 决策理由（引候选 不选理由 / wiringConflicts / 评分理由，不得新增主张） */
  reason: Text;
  /** 影响节点标识[] */
  affectedNodeIds: Ident[];
  /** 文件路径（docs/adr/NNN-<slug>.md） */
  filePath: FilePath;
  /** 写入 commit */
  writtenCommit: CommitHash;
  /** 选择原话引用（二选一：对齐② 用户选择原话引用 或 托管处置引用，与 selectedVariant 同口径） */
  selectionRef: SelectionMaybeDelegated;
}

/** 选择引用二选一（非托管 = 用户原话，托管 = 托管处置） */
export type SelectionMaybeDelegated =
  | { userSelectionRef: UserMessageRef }
  | { delegatedHandlingRef: Ident };

/** 测试基线（3.4 testBaseline）：只留 骨架链接 + 断言指纹；实现期断言 diff 只对本基线 */
export interface TestBaseline {
  /** 骨架[{ 骨架链接, 断言指纹 }] */
  skeletons: TestBaselineSkeleton[];
}

/** 测试基线骨架行 */
export interface TestBaselineSkeleton {
  /** 骨架链接 */
  skeletonLink: SkeletonLink;
  /** 断言指纹 */
  assertionFingerprint: Hash;
}

/** 耗时协商（L79 DurationNegotiation）：四步循环，每步追加记录 */
export interface DurationNegotiation {
  /** 协商步骤记录[]（追加式，按 cycleNo、step 单调追加） */
  steps: NegotiationStep[];
}

/** 预估依据枚举（I8.9 第 ① 步必填，门禁机器核非空）：档案样本引用 带 sampleId（须 ∈ profiles 成功样本）/ runner-baseline / 无历史样本 带说明（全新仓库分支显式标此项，登记阶段 0 实测值，I8.12） */
export type EstimationBasis =
  | { kind: '档案样本引用'; sampleId: Ident }
  | { kind: 'runner-baseline' }
  | { kind: '无历史样本'; note: Text };

/** 协商步骤记录（L81 NegotiationStep）：协商中一次发言的不可变记录 */
export interface NegotiationStep {
  /** 协商轮次号（L80 cycleNo，从 1 递增，不回改历史轮） */
  cycleNo: number;
  /** 步骤：① 设计代理提预估与理由 / ② 审查 LLM 提压缩方案 / ③ 设计代理接受或拒绝 / ④ 审查 LLM 核实 */
  step: '①' | '②' | '③' | '④';
  /** 发言者（I8.9：①③ = 设计代理，②④ = 审查 LLM） */
  speaker: '设计代理' | '审查 LLM';
  /** 内容 */
  content: Text;
  /** 预估依据（仅第 ① 步必填，I8.9；门禁机器核非空） */
  basis?: EstimationBasis;
  /** 当时的骨架指纹 */
  skeletonFingerprint: Hash;
  /** 当时的预估（毫秒） */
  estimatedMs: number;
  /** 结论（仅第 ④ 步）：放过 / 不放过 */
  conclusion?: '放过' | '不放过';
  /** 时间 */
  occurredAt: IsoTime;
}

/** 协商终审（L83 NegotiationVerdict）：主 agent 只写结论与理由，不改任务仓 */
export interface NegotiationVerdict {
  /** 结论：认可 / 不认可 */
  conclusion: '认可' | '不认可';
  /** 理由 */
  reason: Text;
  /** 对应的骨架指纹 */
  skeletonFingerprint: Hash;
  /** 对应的预估（毫秒） */
  estimatedMs: number;
}

/** 协商轮次分组（negotiationCycles 派生：groups = group(steps, cycleNo)；末轮 + 末次结论，I8.9） */
export interface SkeletonNegotiationCycles {
  /** 骨架符号名（标识一个骨架） */
  skeletonSymbolName: string;
  /** 轮次分组 */
  cycles: NegotiationCycleGroup[];
  /** 末轮 = max(cycleNo) */
  latestCycleNo: number;
  /** 末次结论 = steps[step ④ ∧ cycleNo = 末轮].结论 */
  lastConclusion?: '放过' | '不放过';
}

/** 单轮协商分组 */
export interface NegotiationCycleGroup {
  /** 协商轮次号 */
  cycleNo: number;
  /** 本轮步骤记录 */
  steps: NegotiationStep[];
}

/** 节点声明（L10 Node）：层树中的一个开发单元（详细设计候选持有） */
export interface NodeDeclaration {
  /** 节点标识（全局唯一；执行计划、实现记录、case 只引用它） */
  nodeId: Ident;
  /** 父节点标识（否） */
  parentId?: Ident;
  /** 本节点要开发什么 */
  goal: Text;
  /** 必动文件[{ 路径, 必要性理由 }]：要求改动的真实文件（但不限于此） */
  requiredTouchFiles: RequiredTouchFile[];
  /** 新建模块（否）：设计期新建、落在真实位置的模块；类别决定接缝证明方式 */
  newModules?: NewModule[];
  /** 资源键（否）：同层内资源键相交的节点互斥派发 */
  resourceKeys?: ResourceKey[];
}

/** 节点的派生字段 */
export interface NodeDeclarationDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 nodeLayer：= depth(n)（沿 parentId 上行到根的边数，根 = 0） */
  layer: number;
}

/** 必动文件条目（L13 RequiredTouchFiles） */
export interface RequiredTouchFile {
  /** 路径 */
  path: FilePath;
  /** 必要性理由（必带一句「为什么必须改」，I5.5） */
  justification: Text;
}

/** 新建模块条目（3.4 节点.newModules） */
export interface NewModule {
  /** 路径 */
  path: FilePath;
  /** 模块类别：源模块 / 测试文件 / 入口文件 / 其它 */
  moduleCategory: '源模块' | '测试文件' | '入口文件' | '其它';
  /** 其它理由（类别 = 其它 时必填：被谁引用或按什么约定被读取） */
  otherReason?: Text;
}

/** 资源键（文档「资源键」） */
export type ResourceKey = string;

/** 缺口（L25 Gap）：某轮独立检查发现「某条要求未被满足」的事实记录（不可变） */
export interface Gap {
  /** 缺口身份 */
  gapId: Ident;
  /** 引需求标识（跨根读 K2，详细设计检查用） */
  requirementId?: Ident;
  /** 引需求聚合的要求（概要设计检查引 约束 / 用例 / 目标） */
  requirementRefs?: Ident[];
  /** 发现轮次（整数） */
  foundInRound: number;
  /** 所属层（模型 / 用例 / 接口 / 流程；详细设计缺口必填，判红回所属层） */
  layer?: LayerName;
  /** 缺口描述（I7.3：判定值 ≠ 符合 时每个缺口必须有描述） */
  description?: Text;
}

/* ================= 八、K3 执行计划 ExecutionPlan（文档 3.5） ================= */

/** 执行计划聚合（L44 ExecutionPlan，K3）；落盘 records/plans/<planId>.json */
export interface ExecutionPlan {
  /** 本份执行计划身份（全链唯一，L108） */
  planId: Ident;
  /** 本份生成时刻（宿主写入） */
  generatedAt: IsoTime;
  /** 资源租约（否）：节点派发时取得、已集成时释放、判红回实现中不释放 */
  leases?: ResourceLease[];
  /** 清单变更（首份 = []；阻塞出口只改清单集的新份 ≥1；其余新份 = []） */
  configDiff: AttackCardDiff[];
  /** 上一份的 planId（首份为空） */
  previousPlanId?: Ident;
  /** 对应的设计修订（scope = 修订部分 时必填；attackCards-only 闭环回开发的新份也填） */
  basedOnRevisionId?: Ident;
  /** 执行单元（≥1）：节点 | 节点组（塞入执行队列的最小单位） */
  units: ExecutionUnit[];
  /** 检查轮次（进入停等 / 开发 前 ≥1；新份生成时为空）：checkKind = 执行计划检查 */
  rounds?: CheckRound[];
}

/** 执行计划的派生字段 */
export interface ExecutionPlanDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 planScope：previousPlanId = 空 → 全量；basedOnRevisionId ≠ 空 且 非 attackCards-only 闭环新份 → 修订部分；否则 剩余部分 */
  scope: PlanScope;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 layerOrder：由节点.layer 分组派生的层序视图（不独立声明层号，I5.9） */
  layerOrder: LayerOrderEntry[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 planNodeIds：节点集 = ∪(units[].nodes)（单节点单元取自身） */
  nodeIds: Ident[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 caseOrder：case 排序（端到端 scope 先于跨节点与节点内 scope，I8.5） */
  caseOrder: Ident[];
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 estimatedTotal：整套预估 = case 预估之和（CPU 时间） */
  estimatedTotal: number;
}

/** 执行计划 scope（文档枚举：全量 / 修订部分 / 剩余部分） */
export type PlanScope = '全量' | '修订部分' | '剩余部分';

/** 单节点执行单元（执行单元之一：节点） */
export interface NodeUnit {
  /** 节点标识 */
  nodeId: Ident;
}

/** 节点组（L60 NodeGroup）：多个同层节点的组，组内并行派发、组末合并 → 集成检查 → 统一 commit */
export interface NodeGroup {
  /** 节点组标识 */
  groupId: Ident;
  /** 组内节点标识（≥2；必须同层，I5.8） */
  nodes: Ident[];
}

/** 执行单元（L61 ExecutionUnit）：节点或节点组 */
export type ExecutionUnit = NodeUnit | NodeGroup;

/** 层序条目（layerOrder 派生视图元素）：{ 层号, 执行单元标识[] } */
export interface LayerOrderEntry {
  /** 层号 */
  layer: number;
  /** 执行单元标识[] */
  unitIds: Ident[];
}

/** 资源租约（ExecutionPlan.leases 元素，I5.6） */
export interface ResourceLease {
  /** 节点标识 */
  nodeId: Ident;
  /** 资源键[]（该节点全部资源键） */
  resourceKeys: ResourceKey[];
  /** 取得时间 */
  acquiredAt: IsoTime;
  /** 释放时间（节点 已集成 时释放；判红回实现中 不释放） */
  releasedAt?: IsoTime;
}

/* ================= 九、K4 开发 Development（文档 3.6） ================= */

/** 开发聚合根（L45 Development，K4）；落盘 records/development.json */
export interface Development {
  /** 实现记录（每 planId 下每可派发节点一条，根节点不建，I6.6） */
  records: ImplementationRecord[];
  /** 检查轮次（每层至少一条）：checkKind = 实现检查，带层号（记录键含 planId） */
  rounds?: CheckRound[];
  /** 层末集成记录（每层至少一条，追加式） */
  integrations?: LayerIntegrationRecord[];
}

/** 实现记录（L48 ImplementationRecord）：某节点由哪个实现代理实现 */
export interface ImplementationRecord {
  /** 归属的执行计划（L108；旧份记录只读留档，不参与新份门禁） */
  planId: Ident;
  /** 引用设计的节点 */
  nodeId: Ident;
  /** 实现尝试（每次派发追加一条；追加式，不覆盖；未派发时为空） */
  attempts?: ImplementationAttempt[];
  /** 边界核对（已实现时必填）：必动文件未改清单（只记不判，R-4） */
  anchorCheck?: AnchorCheck;
  /** 断言改动标识（否）：本节点实现期由门禁检出并写入，实现代理不可填写 */
  changeIds?: Ident[];
  /** 状态（4.5，4 态）：未派发 / 实现中 / 已实现 / 已集成 */
  state: ImplRecordState;
}

/** 实现记录的派生字段 */
export interface ImplementationRecordDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 implRecordImplementer：= last(attempts).session（无 attempt 时为空） */
  implementer: SessionIdentity | undefined;
  /** 派生 query（不落盘，由 queries.mjs 现算；同 implRecordImplementer）：= last(attempts).session */
  session: SessionIdentity | undefined;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 anchorCheckOf：必动文件未改清单的实际路径 = requiredTouchFiles − 该 commit 改动文件；不做路径零触碰 读节点完成门禁结果 */
  anchorCheck: AnchorCheckDerived | undefined;
}

/** 实现尝试（L86 ImplementationAttempt）：节点的一次派发记录；追加式 */
export interface ImplementationAttempt {
  /** 尝试标识 */
  attemptId: Ident;
  /** 会话（implementer = session，派生） */
  session: SessionIdentity;
  /** 派发时间 */
  dispatchedAt: IsoTime;
  /** 结果：已实现 / 判红 / 打回 / 中断 */
  result: '已实现' | '判红' | '打回' | '中断';
  /** 实现提交 */
  commitHash?: CommitHash;
}

/** 边界核对（3.6 实现记录.anchorCheck）：只记必要文件未改的理由，不判红 */
export interface AnchorCheck {
  /** 必动文件未改清单[{ 理由 }]（实现代理发现某必动文件实际不需要改时逐条登记） */
  unchangedRequiredTouchFiles: UnchangedRequiredTouchFile[];
}

/** 必动文件未改条目（路径 不存，派生自 requiredTouchFiles − 该 commit 改动文件） */
export interface UnchangedRequiredTouchFile {
  /** 理由 */
  reason: Text;
}

/** 边界核对的派生视图（anchorCheckOf） */
export interface AnchorCheckDerived {
  /** 不做路径零触碰（硬约束，读节点完成门禁结果） */
  pathZeroTouch?: boolean;
  /** 必动文件未改清单（带派生出的路径） */
  unchangedRequiredTouchFiles: { path: FilePath; reason: Text }[];
}

/** 层末集成记录（L103 LayerIntegrationRecord）；追加式，每层至少一条，只有最新一条参与判定 */
export interface LayerIntegrationRecord {
  /** 记录标识 */
  recordId: Ident;
  /** 归属的执行计划份 */
  planId: Ident;
  /** 层号 */
  layer: number;
  /** 节点组[]（节点组标识） */
  nodeGroups: Ident[];
  /** 组末合并后的统一提交（无节点组时 = 本层最后一个节点 commit，即层末集成时 HEAD） */
  commitHash: CommitHash;
  /** 判据（六项全覆盖；不适用须写理由；跨节点 case 实测引用 CaseAttempt） */
  criteria: IntegrationCriterion[];
  /** 时间 */
  occurredAt: IsoTime;
}

/** 层末集成记录的派生字段 */
export interface LayerIntegrationRecordDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 layerIntegrationVerdict：判定 = ∧(判据 ∈ {通过, 不适用}) */
  verdict: '通过' | '不通过';
}

/** 层末集成的单项判据（I6.4 六项） */
export interface IntegrationCriterion {
  /** 项：类型检查 / 引用图接缝 / 互斥资源 / 组末合并 / 跨节点 case 实测 / 本层 case 无 已超预估 */
  item:
    | '类型检查'
    | '引用图接缝'
    | '互斥资源'
    | '组末合并'
    | '跨节点 case 实测'
    | '本层 case 无 已超预估';
  /** 结果：通过 / 不通过 / 不适用 */
  result: '通过' | '不通过' | '不适用';
  /** 证据引用 */
  evidenceRef: EvidenceRef;
  /** 不适用理由（结果 = 不适用 时必填） */
  notApplicableReason?: Text;
}

/* ================= 十、K5 用例与实测 CaseBook / Case（文档 3.7） ================= */

/** 用例聚合根（L46 CaseBook，K5）；落盘 records/casebook.json，case 记录在 records/cases/<caseId>.json */
export interface CaseBook {
  /** case 表（骨架形成后 ≥1；落盘按 caseId 拆文件，聚合根持索引） */
  cases?: CaseRecord[];
  /** 历史测试档案（只读快照 + 本次暂存） */
  testArchive: TestArchive;
}

/** case 记录（L16 Case；落盘 records/cases/<caseId>.json，docs/3 §4.2） */
export interface CaseRecord {
  /** 永久 case 身份（与测试代码内 caseId 标记一致；不得复用已删除 case 的 ID） */
  caseId: Ident;
  /** caseId 标记（代码链接：指向测试骨架 AST 节点的 caseId 标记） */
  caseIdMarker: CodeLink;
  /** 范围维度：节点内 / 跨节点 / 端到端（执行时点只由 scope 派生，L100） */
  scope: CaseScope;
  /** 本 case 证明的需求条目（≥1；每条 ∈ 已接住 集合） */
  requirementIds: Ident[];
  /** 非功能性引用（非功能性转 case 时指向非功能性子项）：{ 候选标识, 子项标识 } */
  nonFunctionalRef?: NonFunctionalRef;
  /** 跨 case 的显式序号 */
  order: number;
  /** 执行命令（可单选到本 case） */
  command: string;
  /** 预估时间（毫秒，CPU 时间；唯一耗时字段） */
  estimatedMs: number;
  /** 状态（4.6，5 态）：已登记 / 已放行 / 已转绿 / 已超预估 / 实测通过 */
  state: CaseState;
  /** CaseAttempt 引用（每次触发追加一条；本体在 run/attempts/<caseId>.jsonl） */
  attempts?: Ident[];
  /** 所属节点（scope ∈ 节点内 / 跨节点 必填；端到端 可填入口节点）；层号 = 该节点 layer（派生） */
  nodeId?: Ident;
  /** 骨架作者[]（≥1；宿主在 case 记录形成时从骨架链接复制；设计代理必有） */
  shellAuthors: SessionIdentity[];
  /** 耗时协商引用（执行计划检查前必填；只读核验） */
  durationNegotiationRef?: DurationNegotiationRef;
  /** 硬拦截引用（否）：指向执行计划检查门禁的红项记录 */
  hardBlockRefs?: Ident[];
}

/** case 的派生字段 */
export interface CaseRecordDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 caseLayer：跨节点 case 的层号 = 该 nodeId 节点的 layer */
  layer: number | undefined;
}

/** case 范围（L100 CaseScope，三值；文档枚举原文） */
export type CaseScope = '节点内' | '跨节点' | '端到端';

/** case 的非功能性引用 */
export interface NonFunctionalRef {
  /** 候选标识 */
  candidateId: Ident;
  /** 子项标识 */
  subitemId: Ident;
}

/** case 的耗时协商引用（3.7）：骨架链接 + 协商记录引用 + 终审引用 */
export interface DurationNegotiationRef {
  /** 骨架链接 */
  skeletonLink: SkeletonLink;
  /** 协商记录引用 */
  negotiationRef: Ident;
  /** 终审引用 */
  verdictRef: Ident;
}

/** 历史测试档案（3.7 testArchive）：只读快照 + 本次暂存 */
export interface TestArchive {
  /** manifest 引用（任务仓 .test/manifest.json） */
  manifestRef: Ident;
  /** profile 引用[]（任务仓 .test/profiles/<suiteId>.json） */
  profileRefs: Ident[];
  /** caseId 登记表引用（暂存 case-ids.pending.json / 任务仓 .test/case-ids.json） */
  caseIdRegistryRef: Ident;
  /** 本次暂存样本（含各 suite 起始 blob 哈希 startBlobHashes，I8.12） */
  stagedSamples: StagedSamples;
  /** 首次后台初始化记录（I8.12） */
  initialRun: InitialRunRecord;
}

/** 暂存的测试样本（I8.11 profiles 条目形态） */
export interface StagedSamples {
  /** 各 suite 起始 blob 哈希（suiteId → blob 哈希） */
  startBlobHashes: Record<string, Hash>;
  /** 暂存样本[]（样本条目形态按 I8.11 profiles entries） */
  samples?: TestSample[];
}

/** 测试样本条目（I8.11 profiles/<suiteId>.json entries 元素） */
export interface TestSample {
  /** 样本身份（sampleId 唯一） */
  sampleId: Ident;
  /** case 标识（可选） */
  caseId?: Ident;
  /** 命令 */
  command: string;
  /** 代码内容哈希 */
  codeHash: Hash;
  /** 结果 */
  result: string;
  /** 实测 CPU 时间（毫秒） */
  cpuMs: number;
  /** 实测墙钟（毫秒，只记录不参与判定） */
  wallMs: number;
  /** 测量时间 */
  measuredAt: IsoTime;
  /** 来源执行标识 */
  sourceRunId: Ident;
}

/** 首次后台初始化记录（3.7 initialRun） */
export interface InitialRunRecord {
  /** 状态：无需初始化 / 后台执行中 / 已完成 / 失败 */
  status: '无需初始化' | '后台执行中' | '已完成' | '失败';
  /** 执行标识 */
  runId?: Ident;
  /** 命令；状态 = 无需初始化 时不填（理由由 status 与空 startBlobHashes 派生，I8.12 全新仓库分支） */
  command?: string;
  /** 开始时间 */
  startedAt?: IsoTime;
  /** 结束时间 */
  finishedAt?: IsoTime;
}

/* ================= 十一、K6 验收 Acceptance（文档 3.8） ================= */

/** 验收聚合根（L47 Acceptance，K6）；落盘 records/acceptance.json */
export interface Acceptance {
  /** 断言改动（否）：相对基线被机器 diff 检出的测试断言增删改 */
  changes?: AssertionChange[];
  /** 一致性检查记录（否）：验收期 subagent 的派发与结构化裁决记录 */
  checks?: ConsistencyCheckRecord[];
  /** 缺陷攻击记录（档位 full 时必填）：值对象，不新建聚合 */
  attackRecords?: DefectAttackRecord[];
  /** 设计对照记录（验收时必填，每次进入验收追加一条） */
  designConformance?: DesignConformanceRecord[];
  /** 验收执行（验收时必填，追加式） */
  runs?: AcceptanceRun[];
}

/** 验收的派生字段 */
export interface AcceptanceDerived {
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 acceptanceVerdict：由交付状态 + I1.3 派生：进行中 / 已判红 / 已通过 */
  verdict: '进行中' | '已判红' | '已通过';
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 acceptanceRunIndex：序号 = index(runs[])（runId → 序号） */
  runIndex: Record<Ident, number>;
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 affectedCasesOf：缺陷攻击的受影响节点内 / 跨节点 case 与端到端 case（由发现 / 处置建议的 nodeId 与 case 记录反查） */
  affectedCases: { nodeCases: Ident[]; e2eCases: Ident[] };
  /** 派生 query（不落盘，由 queries.mjs 现算） */
  /** queries.mjs 导出函数 attackNodeIdOf：发现 / 处置建议的 nodeId（按所引文件经 必动文件 ∪ 新建模块 反查） */
  attackNodeIds: { findingItem: Text; nodeId?: Ident }[];
}

/** 断言改动（L30 AssertionChange）：相对基线被机器 diff 检出的测试断言增删改 */
export interface AssertionChange {
  /** 身份（同一断言定位的第二次及以后改动，新 changeId 以 supersedes 引用前一个） */
  changeId: Ident;
  /** 发生改动的真实测试文件 */
  testFile: FilePath;
  /** 差异摘要（文档「diffSummary」）：改动类型 + 断言定位 */
  diffSummary: AssertionDiffSummary;
  /** 变化检出时的阶段（由交付状态 + 门禁执行记录自动判定，决定处置通道，I9.3） */
  stage: AssertionChangeStage;
  /** 注解（实现期 stage = 开发 必填）：测试文件内的理由 */
  annotation?: Annotation;
  /** 一致性检查记录引用（否）：指向 checks[] 中覆盖本条 changeId 的记录 */
  consistencyCheck?: Ident[];
  /** 处置状态（4.7，5 态） */
  state: AssertionChangeState;
}

/** 断言改动差异摘要 */
export interface AssertionDiffSummary {
  /** 改动类型：增 / 删 / 改 */
  changeType: '增' | '删' | '改';
  /** 断言定位（文档未给结构；实现期为 testFile + AST 定位） */
  assertionLocator: unknown;
}

/** 注解（L31 Annotation）：实现代理改断言时写在测试文件内的理由 */
export interface Annotation {
  /** 理由文本 */
  reasonText: Text;
}

/** 断言改动阶段（3.8 stage 枚举，十值） */
export type AssertionChangeStage =
  | '需求'
  | '对齐①'
  | '对齐②'
  | '详细设计'
  | '执行计划'
  | '停等'
  | '阻塞待用户'
  | '开发'
  | '缺陷攻击'
  | '验收';

/** 一致性检查记录（3.8 checks 元素；L32 ConsistencyCheck） */
export interface ConsistencyCheckRecord {
  /** 派发轮次 */
  dispatchRound: number;
  /** 覆盖的 changeIds */
  changeIds: Ident[];
  /** 逐条裁决[] */
  rulings: ConsistencyRuling[];
}

/** 一致性检查的单条裁决 */
export interface ConsistencyRuling {
  /** 被裁决的断言改动标识 */
  changeId: Ident;
  /** 裁决：合理 / 不合理 */
  verdict: '合理' | '不合理';
  /** 理由 */
  reason: Text;
  /** 判据 */
  criteria: ConsistencyCriteria;
  /** 证据引用[] */
  evidenceRefs: EvidenceRef[];
  /** 受影响 caseIds[] */
  affectedCaseIds: Ident[];
  /** 清理核验（三项均须为 是，I9.2） */
  cleanupVerification: CleanupVerification;
}

/** 一致性检查的判据 */
export interface ConsistencyCriteria {
  /** 需求引用[] */
  requirementRefs: Ident[];
  /** 冻结设计引用[] */
  frozenDesignRefs: Ident[];
  /** 原断言行为 */
  oldAssertionBehavior: Text;
  /** 新断言行为 */
  newAssertionBehavior: Text;
  /** 行为差异是否被设计支持：是 / 否 */
  behaviorDiffSupportedByDesign: YesNo;
  /** 实现 diff 引用 */
  implementationDiffRef: EvidenceRef;
}

/** 一致性检查的清理核验（三项） */
export interface CleanupVerification {
  /** 仅删注解：是 / 否 */
  annotationOnlyRemoval: YesNo;
  /** 断言载荷逐字一致：是 / 否 */
  assertionPayloadIdentical: YesNo;
  /** 清理后重扫无额外改动：是 / 否 */
  rescanNoExtraChanges: YesNo;
}

/** 缺陷攻击记录（L101 DefectAttack，验收持有的值对象） */
export interface DefectAttackRecord {
  /** 轮次 */
  round: number;
  /** 选定清单集引用（读当前清单集 effectiveAttackCards） */
  attackCardSetRef: EvidenceRef;
  /** 发现[] */
  findings: DefectFinding[];
  /** 处置建议[] */
  dispositions: DispositionSuggestion[];
  /** 定向复审记录[] */
  targetedRechecks: TargetedRecheckRecord[];
  /** 受影响节点内 / 跨节点 case[]（派生视图：由发现 / 处置建议的 nodeId 与 case 记录反查，只读） */
  affectedNodeCases?: Ident[];
  /** 受影响端到端 case[]（派生视图，同上） */
  affectedE2eCases?: Ident[];
}

/** 缺陷攻击的一条发现 */
export interface DefectFinding {
  /** 项 */
  item: Text;
  /** 清单标识 */
  cardId: Ident;
  /** severity：高 / 中 / 低 / 零发现 */
  severity: '高' | '中' | '低' | '零发现';
  /** 引用 */
  ref: EvidenceRef;
}

/** 缺陷攻击的一条处置建议 */
export interface DispositionSuggestion {
  /** 项 */
  item: Text;
  /** 建议动作：修复 / 补 case / 改设计 / 接受为残余 */
  action: '修复' | '补 case' | '改设计' | '接受为残余';
  /** 理由 */
  reason: Text;
  /** 判红类别：实现类（修复）/ 设计类（补 case / 改设计）/ 需用户裁决（建议 接受为残余）/ 无（零发现或改码类经定向复审全部抓到） */
  redItemCategory: '实现类' | '设计类' | '需用户裁决' | '无';
}

/** 定向复审记录（I9.5）：每条改码类处置建议对应一条 */
export interface TargetedRecheckRecord {
  /** 发现项 */
  findingItem: Text;
  /** 变异位置（文件 + AST 定位） */
  mutationLocation: MutationLocation;
  /** 变异内容哈希 */
  mutationContentHash: Hash;
  /** 期望抓到的 caseId[]（至少一条节点内或跨节点 case） */
  expectedCaseIds: Ident[];
  /** 实际结果：抓到 / 未抓到 / 无可变异 */
  actualResult: '抓到' | '未抓到' | '无可变异';
  /** 证据引用（runCase 产生的 CaseAttempt） */
  evidenceRef: EvidenceRef;
  /** 还原核对 */
  restoreCheck: RestoreCheck;
  /** 还原点（I9.5：{ 文件, 原内容哈希, 暂存原文件 blob }；施加前宿主登记） */
  restorePoint?: RestorePoint;
}

/** 变异位置（文件 + AST 定位） */
export interface MutationLocation {
  /** 文件 */
  file: FilePath;
  /** AST 定位 */
  astLocator: AstLocator;
}

/** 还原核对（I9.5） */
export interface RestoreCheck {
  /** 还原后内容哈希 */
  restoredHash: Hash;
  /** = 施加前：是 / 否（否则 = 设施错误） */
  equalsPreMutation: YesNo;
}

/** 变异还原点（I9.5：宿主重启时按还原点自动还原并核哈希） */
export interface RestorePoint {
  /** 文件 */
  file: FilePath;
  /** 原内容哈希 */
  originalHash: Hash;
  /** 暂存原文件 blob */
  stagedBlob: unknown;
}

/** 设计对照记录（L105 DesignConformanceCheck）：结构忠实面的留痕；每次进入验收追加一条 */
export interface DesignConformanceRecord {
  /** 轮次 */
  round: number;
  /** 冻结设计指纹 */
  frozenDesignFingerprint: Hash;
  /** 核验项[]（B1–B5） */
  items: DesignConformanceItem[];
  /** 裁决[] */
  rulings: DesignConformanceRuling[];
}

/** 设计对照核验项（B1–B5 逐项至少「零偏离」或有偏离清单） */
export interface DesignConformanceItem {
  /** 项：B1 模型层 / B2 接口层 / B3 流程层 / B4 节点边界 / B5 跨层再偏离 */
  item: 'B1 模型层' | 'B2 接口层' | 'B3 流程层' | 'B4 节点边界' | 'B5 跨层再偏离';
  /** 方式：机器抽取 / 独立检查者读代码（首版人读，后续升级机器抽取） */
  method: '机器抽取' | '独立检查者读代码';
  /** 偏离[]（允许为空 = 零偏离） */
  deviations: DesignDeviation[];
}

/** 偏离条目 */
export interface DesignDeviation {
  /** 位置（文件 + AST 定位） */
  location: MutationLocation;
  /** 设计引用 */
  designRef: EvidenceRef;
  /** 代码引用 */
  codeRef: EvidenceRef;
}

/** 偏离裁决（裁决 ∈ 实现偏离 / 设计该改 / 允许偏离） */
export interface DesignConformanceRuling {
  /** 偏离 */
  deviation: DesignDeviation;
  /** 裁决：实现偏离 / 设计该改 / 允许偏离 */
  ruling: '实现偏离' | '设计该改' | '允许偏离';
  /** 理由 */
  reason: Text;
  /** 检查者 */
  checker: string;
  /** 红项引用（裁决 ∈ 实现偏离 / 设计该改 时产生红项） */
  redItemRef?: Ident;
}

/** 验收执行（L106 AcceptanceRun）：一个 runId = 一次进入验收，可含多次重跑；追加式 */
export interface AcceptanceRun {
  /** 进入标识 */
  runId: Ident;
  /** 进入时间 */
  enteredAt: IsoTime;
  /** 进入时内容哈希 */
  enteredContentHash: Hash;
  /** 重跑记录[]（步骤 16 注解清理改了测试文件 → 同 runId 追加一条重跑记录；只有最新重跑且哈希 = 当前内容哈希的记录参与 I1.3 ⑤） */
  reruns: AcceptanceRerun[];
}

/** 验收重跑记录（AcceptanceRun.reruns 元素） */
export interface AcceptanceRerun {
  /** 代码内容哈希 */
  codeHash: Hash;
  /** 执行范围（文档未给结构） */
  executionScope: unknown;
  /** 逐 case 结果[{ caseId, CaseAttempt 引用 }]（通过 / cpuMs / 预估 不存，读 CaseAttempt 引用） */
  caseResults: CaseResultRef[];
  /** legacyRun 引用 */
  legacyRunRef?: Ident;
  /** 设计对照记录引用 */
  designConformanceRef?: Ident;
  /** 判定：通过 / 判红 */
  verdict: '通过' | '判红';
  /** 红项引用[] */
  redItemRefs: Ident[];
  /** 时间 */
  occurredAt: IsoTime;
}

/** 验收重跑里的逐 case 结果引用 */
export interface CaseResultRef {
  /** case 标识 */
  caseId: Ident;
  /** 执行尝试引用（CaseAttempt 的 attemptId） */
  attemptRef: Ident;
}

/** 既有测试执行（L107 LegacyRun）：每条重跑记录在全量重跑通过后执行一次项目 testCommand */
export interface LegacyRun {
  /** 命令（SkillConfig.testCommand） */
  command: string;
  /** 失败数 */
  failureCount: number;
  /** 失败清单[] */
  failures: string[];
  /** 无既有套件：是 / 否（无 testCommand 或除登记 case 文件外无其它测试文件时记 是） */
  noExistingSuite: YesNo;
}

/* ================= 十二、执行尝试 CaseAttempt（L91） ================= */

/** 执行尝试（L91 CaseAttempt）：一个 case 被宿主唯一触发入口 runCase 执行一次的机器记录；追加式不可改 */
export interface CaseAttempt {
  /** 尝试标识 */
  attemptId: Ident;
  /** case 标识 */
  caseId: Ident;
  /** 开始时间 */
  startedAt: IsoTime;
  /** 开始时的 HEAD */
  headAtStart: CommitHash;
  /** 代码内容哈希（唯一口径：git write-tree 排除 .test/ 与 .gitignore 匹配项） */
  codeHash: Hash;
  /** 触发来源（4.6 / I8.8 的调用点：节点完成门禁 / 层末门禁 / 13b 端到端实测 / 验收全量重跑；I8.13 runCase 第二参数） */
  triggerSource: string;
  /** 命令 */
  command: string;
  /** 结果：通过 / 断言失败 / 超时 / 执行错误 / 过期 / 中断（进行中时未回填） */
  result?: CaseAttemptResult;
  /** 实测 CPU 时间（毫秒，用户 + 系统；参与判定，I8.3） */
  cpuMs?: number;
  /** 实测墙钟（毫秒，只记录不参与判定） */
  wallMs?: number;
  /** 结束时间（进行中时未回填） */
  finishedAt?: IsoTime;
}

/** 执行尝试结果（L91 结果枚举原文，六值） */
export type CaseAttemptResult =
  | '通过'
  | '断言失败'
  | '超时'
  | '执行错误'
  | '过期'
  | '中断';

/** 执行尝试的派生判定（I8.3 / I8.13：只读有效集中结束最晚的一条；有效性 = codeHash = 当前任务仓代码内容哈希） */
export interface CaseAttemptDerived {
  /** 尝试是否有效（codeHash = 当前内容哈希；结束时的 HEAD ≠ 开始时则结果记为 过期） */
  valid: boolean;
  /** 是否最新有效尝试（同 case 有效集中结束最晚的一条） */
  latestValid: boolean;
}

/* ================= 十三、记录类型名 → 记录接口 ================= */

/**
 * 转移日志行（docs/3 §3.2 / §4.2：log/transitions.jsonl 的一行；TransitionKernelApi.applyTransition 经 records.appendRecord 追加，
 * 每行外层带哈希信封（存储层，不进领域字段）；必填核心六字段 + 事件载荷声明的可选键）
 */
export interface TransitionLogEntry {
  /** 日志内序号，单调递增（= applyTransition 返回的 logSeq） */
  seq: number;
  /** 状态机 */
  machine: MachineName;
  /** 事件原文（docs/1 §4 表的事件列，去括注前原样） */
  event: string;
  /** 转移前状态（首行为 （初始）） */
  from: string;
  /** 转移后状态 */
  to: string;
  /** 时间 */
  at: IsoTime;
  /** 执行计划份（执行期事件） */
  planId?: Ident;
  /** 节点 */
  nodeId?: Ident;
  /** case */
  caseId?: Ident;
  /** 门禁执行记录引用（门禁驱动事件，docs/3 §3.2） */
  gateRecordId?: Ident;
  /** 门禁执行记录引用（多条） */
  gateRecordIds?: Ident[];
  /** 检查轮次引用 */
  checkRoundRef?: Ident;
  /** 检查轮次引用（多条） */
  checkRoundRefs?: Ident[];
  /** 执行尝试引用 */
  attemptRef?: Ident;
  /** 资源租约引用 */
  leaseRef?: Ident;
  /** 呈报引用 */
  presentationRef?: Ident;
  /** 对话快照引用 */
  snapshotRef?: Ident;
  /** 托管处置引用 */
  delegatedHandlingRef?: Ident;
  /** 确认记录引用 */
  confirmationRef?: Ident;
  /** 红项引用 */
  redItemRefs?: Ident[];
  /** 缺口引用 */
  gapRefs?: Ident[];
  /** 设计修订引用 */
  revisionRefs?: Ident[];
  /** 修订所属层（design 机「用户要求修订或新增候选」的分支依据，docs/3 §3.2） */
  revisionLayer?: string;
  /** 门禁触发来源 */
  gateTrigger?: string;
  /** 表行定位（docs/1 §4 表的行） */
  tableRow?: unknown;
  /** 转移条件（表行「产物 / 检查条件」列的原文，原样登记） */
  conditions?: unknown;
  /** 备注 */
  note?: Text;
}

/** 记录类型名 → 记录接口（docs/1 §3 的十个记录聚合与三张记录类表 + 转移日志行；docs/3 §4.2 的记录文件清单） */
export interface RecordKindMap {
  /** 交付聚合（records/delivery.json） */
  Delivery: Delivery;
  /** 需求聚合（records/requirement.json） */
  Requirement: Requirement;
  /** 概要设计值对象（需求聚合持有，随 requirement.json 落盘） */
  OutlineDesign: OutlineDesign;
  /** 详细设计聚合（records/design.json） */
  DetailedDesign: DetailedDesign;
  /** 执行计划聚合（records/plans/<planId>.json） */
  ExecutionPlan: ExecutionPlan;
  /** 开发聚合（records/development.json） */
  Development: Development;
  /** 用例聚合根（records/casebook.json） */
  CaseBook: CaseBook;
  /** case 记录（records/cases/<caseId>.json） */
  Case: CaseRecord;
  /** 验收聚合（records/acceptance.json） */
  Acceptance: Acceptance;
  /** 门禁执行记录（run/gates/<gateId>.json） */
  GateRecord: GateRecord;
  /** 执行尝试（run/attempts/<caseId>.jsonl） */
  CaseAttempt: CaseAttempt;
  /** 检查轮次（嵌在所属聚合的 rounds[] 里） */
  CheckRound: CheckRound;
  /** 转移日志行（log/transitions.jsonl，jsonl 追加，每行带哈希信封；读回逐行校验，不符 = 设施错误拒读） */
  TransitionLogEntry: TransitionLogEntry;
}

/** 记录类型名（RecordKindMap 的键） */
export type RecordKind = keyof RecordKindMap;

/** 按记录类型名取记录接口 */
export type RecordOf<K extends RecordKind> = RecordKindMap[K];


