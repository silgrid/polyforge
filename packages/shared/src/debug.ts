// The host page's 调试 panel's wire shape (polyforge#286 dev.31): what the host service's debug-snapshot.ts answers to
// GET /api/workstation/debug and the page's renderer/debug/ reads. States, counts and times only: never a prompt, a
// message, a path, a configuration value, an address, a login token or a stream id. Both sides build it field by
// field (the host from its readers, the page in parseDebugSnapshot), so a field an object gains later never rides along.

export const debugSnapshotVersion = 1;
/** The session rows a snapshot lists at most; the others are only counted (`omitted`). */
export const debugSessionRowsMax = 50;

/** One event stream of the asking login (the browser's), oldest first. Its id is never sent: `self` marks the page's own. */
export type DebugStream = {
  /** The stream the request named (`?stream=`), when it is this login's. */
  self: boolean;
  openedAt: number;
  /** The host's last frame on it, a heartbeat included. */
  lastWriteAt: number;
  watches: number;
  terminals: number;
  /** What the host has written that the connection has not taken yet. */
  queuedBytes: number;
};

export type DebugStreams = {
  max: number; heartbeatMs: number; maxQueuedBytes: number;
  /** Every login's streams open now. */
  total: number;
  /** The other logins' streams, as a count only. */
  others: number;
  /** Since the service started: streams opened, refused at `max`, and cut for a backlog beyond `maxQueuedBytes`. */
  opened: number; refused: number; cut: number;
  mine: DebugStream[];
};

/** A session the host holds a runtime host for (used since the service started); `id` only, never its title. */
export type DebugSessionRow = {
  id: string;
  harness: 'pi' | 'claude';
  kind: 'chat' | 'workflow-author';
  runtime: 'none' | 'starting' | 'ready' | 'retiring';
  /** When `runtime` took its value; null while `none`. */
  runtimeSince: number | null;
  starts: number;
  turn: 'idle' | 'waiting' | 'running';
  /** When `turn` took its value; null while `idle`. */
  turnSince: number | null;
  abortRequested: boolean;
  queued: number; tools: number; awaitingInput: number; background: number; watchers: number;
  busy: { dispatching: boolean; delivering: boolean; controlling: boolean; forking: boolean };
  journal: { head: number; kept: number; bytes: number };
  /** The last event's type (`other` when it is not a plain lower-case name) and time. */
  lastEvent: { type: string; at: number } | null;
  /** The runtime's last exit, one the host asked for included; `killed`: by SIGKILL (the OOM killer, say). */
  lastExit: { at: number; killed: boolean } | null;
};

export type DebugSnapshot = {
  version: 1;
  /** The host's clock (epoch ms): the page only takes differences of it, never compares it with its own. */
  now: number;
  service: { startedAt: number; maintenance: boolean };
  streams: DebugStreams;
  terminals: { running: number; detached: number; max: number };
  sessions: { rows: DebugSessionRow[]; omitted: number };
};
