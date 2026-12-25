// 接口层签名（详细设计候选 A 接口层）：每个接口 = 一个模块组对外的契约；跨节点接口 = 同层两节点共同实现（I8.15）。

/** @candidate trellis:A */
export interface StateMachineApi_D_A {
  /** 加载 transitions/ 下全部转移表 */
  loadTransitionTables(tablesDir: string): Promise<Record<import('../lib/types.d.ts').MachineName, { transitions: import('./outline-fill.d.ts').TransitionRule_D_A[] }>>;
  /** 求一条转移的目标状态（动态目标走解析器名；求不出 = 退出 2，docs/3 §3.2） */
  resolveTarget(rule: import('./outline-fill.d.ts').TransitionRule_O_A, currentState: string, payload: Record<string, unknown>): Promise<string>;
  /** 唯一转移入口：表外转移 fail-fast（退出 1，不猜最近，R-1） */
  transition(machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<{ from: string; to: string }>;
  /** 某状态下的全部合法事件（表外转移的报错信息用） */
  legalEvents(machine: import('../lib/types.d.ts').MachineName, state: string): Promise<string[]>;
  /** 重放转移日志重建七台状态机当前态（崩溃恢复 O39） */
  replayTransitions(logLines: string[]): Promise<Record<string, string>>;
}

/** @candidate trellis:A */
export interface RecordStoreApi_D_A {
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
  /** 追加一条记录（按 schema/ 校验后写盘，D123） */
  appendRecord(runDir: string, kind: import('../lib/types.d.ts').RecordKind, record: unknown): Promise<import('../lib/types.d.ts').Ident>;
  /** 按类型读回记录（半截或手改记录拒读） */
  readRecords(runDir: string, kind: import('../lib/types.d.ts').RecordKind): Promise<unknown[]>;
  /** 按 schema 校验一条记录（不写盘） */
  validateRecord(kind: import('../lib/types.d.ts').RecordKind, record: unknown): Promise<{ ok: boolean; problems: string[] }>;
  /** 解析跨聚合引用（悬空引用 = 设施错误，D123） */
  resolveRef(runDir: string, ref: import('../lib/types.d.ts').Ident): Promise<unknown>;
}

/** @candidate trellis:A */
export interface TransitionKernelApi_D_A {
  /** 一次转移的落盘事务：转移日志追加 + state/<machine>.json 重写（docs/3 §3.2） */
  applyTransition(runDir: string, machine: import('../lib/types.d.ts').MachineName, event: string, payload: Record<string, unknown>): Promise<{ from: string; to: string; logSeq: number }>;
  /** 写入事件声明的产物（门禁记录引用 / 用户原话引用 / 处理记录） */
  recordEvidence(runDir: string, gateRecordId: import('../lib/types.d.ts').Ident): Promise<void>;
}

/** @candidate trellis:A */
export interface RunCliOptions_D_A {
  /** 注入位：gate 阶段类型检查命令覆盖（缺省 = languageType 映射 tsc / vue-tsc，I3.15）；轻量命令 node -e "" 供单测用，真实 tsc 只在 UC2 端到端跑一次（I8.8） */
  typecheckCommand?: string;
}

/** @candidate trellis:A */
export interface CliValidationApi_D_A {
  /** CLI gate 调度：改动清单（git）→ 标记扫描（markers）→ 类型检查（typecheck）；options.typecheckCommand 注入轻量命令代替 languageType 映射 */
  validate(runDir: string, stage: import('../lib/types.d.ts').GateStage, options?: RunCliOptions_D_A): Promise<{ ok: boolean; problems: string[]; fingerprint: string }>;
  /** 类型检查命令解析（由 languageType 决定，I3.15） */
  resolveTypecheckCommand(config: import('../lib/types.d.ts').SkillConfig): Promise<{ command: string; source: string }>;
  /** CLI 入口（N4）：第三可选参数即注入位，原样透传给 validate / gate 执行 */
  runCli(argv: string[], io: { stdout(line: string): void; stderr(line: string): void }, options?: RunCliOptions_D_A): Promise<number>;
}

/** @candidate trellis:A */
export interface GateViewApi_D_A {
  /** status 视图读：七台状态机当前态 + 门禁执行记录 + 执行尝试（docs/3 §4.4）；只读，不调度类型检查 */
  readStatus(runDir: string): Promise<{ machines: Record<string, string>; nextSteps: string[]; missingRecords: string[] }>;
  /** 领域全景图 / 呈报数据（读派生 query，不落盘，docs/3 §3.6） */
  buildView(runDir: string, kind: 'outline' | 'design', id: string): Promise<unknown>;
  /** 门禁执行（N5 侧）：类型检查命令经 options.typecheckCommand 注入（缺省 = languageType 映射，I3.15）；与 CliValidationApi_D_A.validate 同一注入位 */
  runGate(runDir: string, stage: import('../lib/types.d.ts').GateStage, options?: RunCliOptions_D_A): Promise<{ result: import('../lib/types.d.ts').GateResult; recordPath: string }>;
}

/** @candidate trellis:A */
export interface ProofProtocolApi_D_A {
  /** 阶段卡索引：docs/4 §9.1 37 行步骤逐行一张（reference/index.mjs） */
  stageCards(): Record<string, string>;
  /** 按步骤号取一张阶段卡（步骤 19 = 完成证明生成与已交付原子转移；缺号 = undefined） */
  stageCardOf(step: string): string | undefined;
}

/** @candidate trellis:A */
export interface ProofFinishApi_D_A {
  /** 完成证明生成（九字段齐全方返回，I1.5） */
  buildProof(delivery: import('../lib/types.d.ts').Delivery): Promise<import('../lib/types.d.ts').CompletionProof>;
  /** 已交付原子转移：写 proof.json 与 state = 已交付 同一事务（I1.19） */
  finishDelivery(delivery: import('../lib/types.d.ts').Delivery): Promise<{ proofPath: string }>;
}
