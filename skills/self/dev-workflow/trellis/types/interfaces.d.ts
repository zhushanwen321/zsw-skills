// 接口层签名（详细设计候选 A 接口层）：每个接口 = 一个模块组对外的契约；跨节点接口 = 同层两节点共同实现（I8.15）。

export interface StateMachineApi {
  /** 加载 transitions/ 下全部转移表 */
  loadTransitionTables(tablesDir: string): Promise<Record<import('../lib/types.d.ts').MachineName, { transitions: import('./outline-fill.d.ts').TransitionRule[] }>>;
  /** 求一条转移的目标状态（动态目标走解析器名；求不出 = 退出 2，docs/3 §3.2） */
  resolveTarget(rule: import('./outline-fill.d.ts').TransitionRule, currentState: string, payload: Record<string, unknown>): Promise<string>;
  /** 唯一转移入口：表外转移 fail-fast（退出 1，不猜最近，R-1） */
  transition(machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<{ from: string; to: string }>;
  /** 某状态下的全部合法事件（表外转移的报错信息用） */
  legalEvents(machine: import('../lib/types.d.ts').MachineName, state: string): Promise<string[]>;
  /** 重放转移日志重建七台状态机当前态（崩溃恢复 O39）：逐行 verifyEnvelope，不符即拒读（设施错误） */
  replayTransitions(logLines: string[]): Promise<Record<string, string>>;
}

export interface RecordStoreApi {
  /** 执行目录推导（存储根 / 任务仓名 / 分支名 / 交付名，L3） */
  resolveRunDir(args: { repoDir: string; branch: string; delivery: string }, env: Record<string, string | undefined>, options: { create: boolean }): Promise<{ runDir: string; storageRoot: string }>;
  /** 原子写 JSON（tmp + rename） */
  atomicWriteJson(file: string, value: unknown): Promise<void>;
  /** 读 JSON（文件不存在 = null） */
  readJson(file: string): Promise<unknown | null>;
  /** 哈希信封（sha256 去 hash 的 JSON） */
  hashEnvelope<T>(record: T): T & import('../lib/types.d.ts').HashEnvelope;
  /** 校验哈希信封：不符拒读 */
  verifyEnvelope(value: unknown): { ok: boolean; problems: string[] };
  /** 追加一条记录（按 schema/ 校验后写盘，D123）；jsonl 追加模式：TransitionLogEntry → log/transitions.jsonl、CaseAttempt → run/attempts/<caseId>.jsonl，每行 hashEnvelope，回执 = 该行标识（TransitionLogEntry 回执 seq 的字符串形式） */
  appendRecord(runDir: string, kind: import('../lib/types.d.ts').RecordKind, record: unknown): Promise<import('../lib/types.d.ts').Ident>;
  /** 按类型读回记录（半截或手改记录拒读；jsonl 类逐行 verifyEnvelope） */
  readRecords(runDir: string, kind: import('../lib/types.d.ts').RecordKind): Promise<unknown[]>;
  /** 按 schema 校验一条记录（不写盘） */
  validateRecord(kind: import('../lib/types.d.ts').RecordKind, record: unknown): Promise<{ ok: boolean; problems: string[] }>;
  /** 解析跨聚合引用（悬空引用 = 设施错误，D123） */
  resolveRef(runDir: string, ref: import('../lib/types.d.ts').Ident): Promise<unknown>;
}

/** 门禁证据键（TransitionKernelApi.recordEvidence 返回值；applyTransition 合并进 TransitionLogEntry 日志行，行 schema 已含这三个可选键） */
export interface TransitionEvidenceKeys {
  /** 门禁执行记录 id */
  gateRecordId: import('../lib/types.d.ts').Ident;
  /** 触发来源：调用方传入的字符串原样透传（与日志行键 gateTrigger 同义，如「节点完成门禁:层1」），不从门禁记录的 stage 派生；可选，缺省 = 不写该键（与 TransitionLogEntry.gateTrigger 可选一致） */
  gateTrigger?: string;
  /** 该门禁记录 redItems[].redItemId */
  redItemRefs: import('../lib/types.d.ts').Ident[];
}

export interface TransitionPrecheckResult {
  family: 'gated' | 'user' | 'delegated' | 'artifact' | 'interrupt';
  kernel: 'gated' | 'user' | 'delegated' | 'blockedEntry' | 'artifact' | 'interrupt';
  requiresGateRecord: boolean;
  evidence: TransitionEvidenceKeys | null;
}

/** 跨节点接缝（N1 导出 lib/state-machine.mjs 的 applyTransition / recordEvidence；落盘经 N2 的 records.appendRecord） */
export interface TransitionKernelApi {
  /** 一次转移的落盘事务（persistKernelTransition 对外化），docs/3 §3.2「门禁驱动的转移以门禁记录为证据”：payload.gateRecordId 在场时先 recordEvidence 核验取证据键（不成立 = 退出 2）→ transition 求目标 → 只把有值的证据键合并进 row（gateTrigger 缺省 / redItemRefs 为空不写）→ records.appendRecord(runDir, 'TransitionLogEntry', row) 追加 log/transitions.jsonl → state/<machine>.json 重写；先日志后视图，logSeq = 该行 seq */
  applyTransition(runDir: string, machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<{ from: string; to: string; logSeq: number }>;
  /** 门禁证据核验：门禁记录在场 ∧ 结果与事件一致（判红事件引判红记录、通过事件引通过记录；不成立抛错，退出 2 语义）后返回证据键（redItemRefs = redItems[].redItemId；gateTrigger 传入则原样透传、缺省则返回值不含该键）；不写盘 */
  recordEvidence(runDir: string, gateRecordId: import('../lib/types.d.ts').Ident, event: string, gateTrigger?: string): Promise<TransitionEvidenceKeys>;
  /**
   * @param {import('../lib/types.d.ts').MachineName} machine
   * @param {string} event
   * @returns {Promise<boolean>}
   */
  requiresGateRecord(machine: import('../lib/types.d.ts').MachineName, event: string): Promise<boolean>;
  /**
   * @param {string} runDir
   * @param {import('../lib/types.d.ts').MachineName} machine
   * @param {string} event
   * @param {Record<string, unknown>} payload
   * @returns {Promise<TransitionPrecheckResult>}
   */
  transitionPrecheck(runDir: string, machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<TransitionPrecheckResult>;
  /**
   * @param {string} runDir
   * @param {import('../lib/types.d.ts').MachineName} machine
   * @param {string} event
   * @param {Record<string, unknown>} payload
   * @returns {Promise<{ from: string; to: string; logSeq: number }>}
   */
  applyBlockedEntryFlow(runDir: string, machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<{ from: string; to: string; logSeq: number }>;
}

export interface DerivedQueryKernelApi {
  /** 检查轮次判定（docs/1 §3.0 verdict）：最新轮 ∧(criteria.result = 符合)，排除 gapId ∈ residualGapIds 的判据（已接受为残余，I1.26）；无记录 = null */
  checkRoundVerdict(rounds: import('../lib/types.d.ts').CheckRound[], key: { checkKind: string; planId?: import('../lib/types.d.ts').Ident; candidateId?: import('../lib/types.d.ts').Ident; layer?: number | import('../lib/types.d.ts').LayerName }, residualGapIds?: import('../lib/types.d.ts').Ident[]): import('../lib/types.d.ts').Verdict | null;
  /** 测试基线 commit（docs/1 §3.4 / I3.16），三支取最近一次重建：8b 后 = design.cleanupCommitHash；修订改骨架 = DesignRevision.afterCommit；停等 / 阻塞待用户 保留后 = 最近一次 user-keep commit（Delivery.commits） */
  testBaselineCommit(design: import('../lib/types.d.ts').DetailedDesign, delivery: import('../lib/types.d.ts').Delivery): import('../lib/types.d.ts').CommitHash;
}

export interface RunCliOptions {
  /** 注入位：gate 阶段类型检查命令覆盖（缺省 = languageType 映射 tsc，I3.15）；轻量命令 node -e "" 供单测用，真实 tsc 只在 UC2 端到端跑一次（I8.8） */
  typecheckCommand?: string;
}

export interface CliValidationApi {
  /** CLI gate 调度：改动清单（git）→ 标记扫描（markers）→ 类型检查（typecheck）；options.typecheckCommand 注入轻量命令代替 languageType 映射 */
  validate(runDir: string, stage: import('../lib/types.d.ts').GateStage, options?: RunCliOptions): Promise<{ ok: boolean; problems: string[]; fingerprint: string }>;
  /** 类型检查命令解析（由 languageType 决定，I3.15） */
  resolveTypecheckCommand(config: import('../lib/types.d.ts').SkillConfig): Promise<{ command: string; source: string }>;
  /** CLI 入口（N4）：第三可选参数即注入位，原样透传给 validate / gate 执行 */
  runCli(argv: string[], io: { stdout(line: string): void; stderr(line: string): void }, options?: RunCliOptions): Promise<number>;
}

export interface GateViewApi {
  /** status 视图读：七台状态机当前态 + 门禁执行记录 + 执行尝试（docs/3 §4.4）；只读，不调度类型检查 */
  readStatus(runDir: string): Promise<{ machines: Record<string, string>; nextSteps: string[]; missingRecords: string[] }>;
  /** 领域全景图 / 呈报数据（读派生 query，不落盘，docs/3 §3.6） */
  buildView(runDir: string, kind: 'outline' | 'design', id: string): Promise<unknown>;
  /** 门禁执行（N5 侧）：类型检查命令经 options.typecheckCommand 注入（缺省 = languageType 映射，I3.15）；与 CliValidationApi.validate 同一注入位 */
  runGate(runDir: string, stage: import('../lib/types.d.ts').GateStage, options?: RunCliOptions): Promise<{ result: import('../lib/types.d.ts').GateResult; recordPath: string }>;
}

export interface ProofProtocolApi {
  /** 阶段卡索引：docs/4 §9.1 37 行步骤逐行一张（reference/index.mjs） */
  stageCards(): Record<string, string>;
  /** 按步骤号取一张阶段卡（步骤 19 = 完成证明生成与已交付原子转移；缺号 = undefined） */
  stageCardOf(step: string): string | undefined;
}

export interface ProofFinishApi {
  /** 完成证明生成（九字段齐全方返回，I1.5） */
  buildProof(delivery: import('../lib/types.d.ts').Delivery): Promise<import('../lib/types.d.ts').CompletionProof>;
  /** 已交付原子转移：写 proof.json 与 state = 已交付 同一事务（I1.19） */
  finishDelivery(delivery: import('../lib/types.d.ts').Delivery): Promise<{ proofPath: string }>;
}
