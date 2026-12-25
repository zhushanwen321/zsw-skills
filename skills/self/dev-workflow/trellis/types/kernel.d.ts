/** @candidate trellis:B */
export type TransitionTargetResolver_O_B =
  | 'self'
  | 'blockedFrom'
  | 'revisionLayer'
  | 'gapLayer'
  | 'archive'
  | 'dropFromScope'
  | 'revisionFrom'
  | 'handoffExit';

/** @candidate trellis:B */
export type TransitionTableStatus_O_B = '已生成' | '已核对' | '已失效';

/** @candidate trellis:B */
export interface TransitionRule_O_B {
  from: string;
  event: string;
  to?: string;
  resolver?: TransitionTargetResolver_O_B;
}

/** @candidate trellis:B */
export interface TransitionTable_O_B {
  machine: import('../lib/types.d.ts').MachineName;
  status: TransitionTableStatus_O_B;
  rules: TransitionRule_O_B[];
  sourceFingerprint: import('../lib/types.d.ts').Hash;
}

/** @candidate trellis:B */
export interface TransitionLogEntry_O_B {
  seq: number;
  machine: import('../lib/types.d.ts').MachineName;
  from: string | null;
  event: string;
  to: string;
  gateRecordId?: import('../lib/types.d.ts').Ident;
  at: import('../lib/types.d.ts').IsoTime;
}

/** @candidate trellis:B */
export type KernelTableLoadPolicy_O_B = {
  readonly loadOnlyStatus: '已核对';
  readonly tablesDir: 'transitions/';
};

/** @candidate trellis:B */
export interface RecordFile_O_B {
  kind: import('../lib/types.d.ts').RecordKind;
  path: import('../lib/types.d.ts').FilePath;
  envelope: import('../lib/types.d.ts').HashEnvelope;
}

/** @candidate trellis:B */
export interface RecordStore_O_B {
  runDir: import('../lib/types.d.ts').FilePath;
  files: RecordFile_O_B[];
  activeDeliveryPath: import('../lib/types.d.ts').FilePath;
}
