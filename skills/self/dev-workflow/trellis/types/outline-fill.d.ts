export type TransitionTargetResolver = {
  [K in 'self' | 'blockedFrom' | 'revisionLayer' | 'gapLayer' | 'archive' | 'dropFromScope' | 'revisionFrom' | 'handoffExit']: {
    resolver: K;
    payloadKey: string | null;
  };
};

export type TransitionFamily = 'gated' | 'user' | 'delegated' | 'artifact' | 'interrupt';

export interface TransitionRule {
  from: string;
  event: string;
  to: string | keyof TransitionTargetResolver;
  actor: string;
  condition: string;
  requiresGateRecord: boolean;
  family: TransitionFamily;
}

export interface TransitionTableFile {
  machine: import('../lib/types.d.ts').MachineName;
  rules: TransitionRule[];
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
  symbolName?: string;
}

export interface StatusView {
  machines: Partial<Record<import('../lib/types.d.ts').MachineName, string>>;
  legalEvents: string[];
  consistency: { ok: boolean; problems: string[] };
  nextSteps: string[];
  missingRecords: string[];
}
