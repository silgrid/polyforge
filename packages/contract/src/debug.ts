export const debugSnapshotVersion = 3;
export const debugSessionRowsMax = 50;

export type DebugStream = {
  self: boolean;
  openedAt: number;
  lastWriteAt: number;
  watches: number;
  terminals: number;
  queuedBytes: number;
};

export type DebugStreams = {
  max: number; heartbeatMs: number; maxQueuedBytes: number;
  total: number;
  others: number;
  opened: number; refused: number; cut: number;
  mine: DebugStream[];
};

export const sessionHolds = ['turn', 'awaitingInput', 'runtimeBusy', 'starting', 'retiring', 'dispatching', 'delivering',
  'controlling', 'forking'] as const;
export type SessionHold = typeof sessionHolds[number];

export const hostHolds = ['writes', 'harnesses', 'terminals', 'accounts', 'github'] as const;
export type HostHold = typeof hostHolds[number];

export type MaintenanceHold = { item: HostHold } | { item: 'session'; sessionId: string; holds: SessionHold[] };

export type DebugSessionRow = {
  id: string;
  harness: import('./candidate.ts').CandidateHarness;
  kind: 'chat';
  runtime: 'none' | 'starting' | 'ready' | 'retiring';
  runtimeSince: number | null;
  starts: number;
  turn: 'idle' | 'waiting' | 'running';
  turnSince: number | null;
  abortRequested: boolean;
  queued: number; tools: number; awaitingInput: number; background: number; watchers: number;
  busy: { dispatching: boolean; delivering: boolean; controlling: boolean; forking: boolean };
  runtimeBusy: boolean;
  locked: boolean;
  journal: { head: number; kept: number; bytes: number };
  lastEvent: { type: string; at: number } | null;
  lastExit: { at: number; killed: boolean } | null;
};

export type DebugHolds = {
  writes: { count: number; oldest: { route: string; since: number } | null };
} & Record<Exclude<HostHold, 'writes'>, boolean>;

export type DebugSnapshot = {
  version: 3;
  now: number;
  service: { startedAt: number; maintenance: boolean };
  holds: DebugHolds;
  streams: DebugStreams;
  terminals: { running: number; detached: number; max: number };
  sessions: { rows: DebugSessionRow[]; omitted: number };
};
