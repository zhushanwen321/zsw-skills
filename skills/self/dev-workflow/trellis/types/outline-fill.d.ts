export type TransitionTargetResolver = {
  [K in 'self' | 'blockedFrom' | 'revisionLayer' | 'gapLayer' | 'archive' | 'dropFromScope' | 'revisionFrom' | 'handoffExit']: {
    resolver: K;
    /** 事件载荷里取目标状态用的键（求不出 = 退出 2，docs/3 §3.2） */
    payloadKey: string | null;
  };
};

export type TransitionFamily = 'gated' | 'user' | 'delegated' | 'artifact' | 'interrupt';

export interface TransitionRule {
  from: string;
  event: string;
  to: string | keyof TransitionTargetResolver;
  /** 触发者（docs/1 §4 表「触发者」列） */
  actor: string;
  /** 产物 / 检查条件（docs/1 §4 表最后一列；转移成立须核） */
  condition: string;
  /** 门禁驱动的转移：事件载荷必带 gateRecordId（docs/3 §3.2）；值来自 docs/1 §4.8 */
  requiresGateRecord: boolean;
  /** 转移类别：决定走哪一组检查（docs/1 §4.8「状态机 × 事件」行） */
  family: TransitionFamily;
}

export interface TransitionTableFile {
  machine: import('../lib/types.d.ts').MachineName;
  rules: TransitionRule[];
  /** 文档源节号（docs/1 §4.1–4.7 之一；转表只从文档表生成，docs/3 §3.2）；类别与需门禁记录两列来自 docs/1 §4.8 */
  sourceSection: string;
}

export interface PanoramaModel {
  contexts: Array<{ name: string; type: '核心域' | '支撑域' | '通用域'; models: string[] }>;
  entities: Array<{ name: string; coreFields: string[] }>;
  stateMachines: import('../lib/types.d.ts').StateMachine[];
  relations: import('../lib/types.d.ts').ModelRelation[];
}

export interface MarkerScan {
  kind: '候选标记' | 'caseId 标记' | '解释性注释';
  file: import('../lib/types.d.ts').FilePath;
  line: number;
  candidateId?: string;
  caseId?: string;
  /** 命中的符号名（AST 节点名；整文件扫描为空） */
  symbolName?: string;
}

export interface StatusView {
  machines: Partial<Record<import('../lib/types.d.ts').MachineName, string>>;
  legalEvents: string[];
  consistency: { ok: boolean; problems: string[] };
  /** 下一步建议（当前态的合法事件 + 缺哪条记录，docs/3 §4.4） */
  nextSteps: string[];
  /** 缺失的必填记录（按交付状态派生，I1.17） */
  missingRecords: string[];
}
