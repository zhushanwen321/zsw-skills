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
