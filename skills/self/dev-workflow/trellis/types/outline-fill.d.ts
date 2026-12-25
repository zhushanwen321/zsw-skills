/** @candidate trellis:A */
export type TransitionTargetResolver_O_A =
  | 'self'
  | 'blockedFrom'
  | 'revisionLayer'
  | 'gapLayer'
  | 'archive'
  | 'dropFromScope'
  | 'revisionFrom'
  | 'handoffExit';

/** @candidate trellis:A */
export interface TransitionRule_O_A {
  from: string;
  event: string;
  to: string | TransitionTargetResolver_O_A;
}

/** @candidate trellis:A */
export interface TransitionTableFile_O_A {
  machine: import('../lib/types.d.ts').MachineName;
  rules: TransitionRule_O_A[];
}

/** @candidate trellis:A */
export interface MarkerScan_O_A {
  kind: '候选标记' | 'caseId 标记' | '解释性注释';
  file: import('../lib/types.d.ts').FilePath;
  line: number;
  candidateId?: string;
  caseId?: string;
}

/** @candidate trellis:A */
export interface PanoramaModel_O_A {
  contexts: Array<{ name: string; type: '核心域' | '支撑域' | '通用域'; models: string[] }>;
  entities: Array<{ name: string; coreFields: string[] }>;
  stateMachines: import('../lib/types.d.ts').StateMachine[];
  relations: import('../lib/types.d.ts').ModelRelation[];
}

/** @candidate trellis:A */
export interface StatusView_O_A {
  machines: Partial<Record<import('../lib/types.d.ts').MachineName, string>>;
  legalEvents: string[];
  consistency: { ok: boolean; problems: string[] };
}

/** @candidate trellis:A */
export type TransitionTargetResolver_D_A = {
  [K in TransitionTargetResolver_O_A]: {
    resolver: K;
    /** 事件载荷里取目标状态用的键（求不出 = 退出 2，docs/3 §3.2） */
    payloadKey: string | null;
  };
}[TransitionTargetResolver_O_A];

/** @candidate trellis:A */
export interface TransitionRule_D_A extends TransitionRule_O_A {
  /** 触发者（docs/1 §4 表「触发者」列） */
  actor: string;
  /** 产物 / 检查条件（docs/1 §4 表最后一列；转移成立须核） */
  condition: string;
  /** 门禁驱动的转移：事件载荷必带 gateRecordId（docs/3 §3.2） */
  requiresGateRecord: boolean;
}

/** @candidate trellis:A */
export interface TransitionTableFile_D_A extends TransitionTableFile_O_A {
  /** 文档源节号（docs/1 §4.1–4.7 之一；转表只从文档表生成，docs/3 §3.2） */
  sourceSection: string;
  /** 表原文指纹（sha256，三方一致测试比对基准） */
  docFingerprint: import('../lib/types.d.ts').Hash;
}

/** @candidate trellis:A */
export interface MarkerScan_D_A extends MarkerScan_O_A {
  /** 列号（AST 定位后的精确位置） */
  column: number;
  /** 命中的符号名（AST 节点名；整文件扫描为空） */
  symbolName?: string;
}

/** @candidate trellis:A */
export interface PanoramaModel_D_A extends PanoramaModel_O_A {
  /** 图标题（diagram 命令的候选标识） */
  label: string;
  /** 布局：限界上下文两列 + 容器内按声明顺序贪心装行（docs/3 §3.6） */
  layout: { columns: 2; order: 'declaration' };
}

/** @candidate trellis:A */
export interface StatusView_D_A extends StatusView_O_A {
  /** 下一步建议（当前态的合法事件 + 缺哪条记录，docs/3 §4.4） */
  nextSteps: string[];
  /** 缺失的必填记录（按交付状态派生，I1.17） */
  missingRecords: string[];
}
