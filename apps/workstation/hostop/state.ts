import { join } from 'node:path';
import { appendJsonLine, completeLines, durableRename, ensureDirectory, readIfPresent, replaceJson, syncPath } from './state/files.ts';
import { currentOwner, isHostOpOwnerAlive, withHostOpLock } from './state/platform.ts';
import type { HostOpOwner } from './state/platform.ts';

export { isHostOpOwnerAlive };
export type { HostOpOwner };

export type HostOpKind = 'install' | 'upgrade' | 'rollback' | 'uninstall' | 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
export type HostOpPhase = 'running' | 'rolling-back' | 'stuck';
export type HostOpRequest = 'force' | 'cancel';

interface NewHostOp {
  resume?: false;
  id: string;
  kind: HostOpKind;
  cmd: string[];
  client: string;
  from?: string;
  to?: string;
  source?: { type: 'channel' | 'dev'; sha256: string };
}

export type HostOpClaim = NewHostOp | { resume: true; id: string };
export interface HostOpState extends HostOpOwner, Omit<NewHostOp, 'resume'> {
  v: 1;
  phase: HostOpPhase;
  step: string;
  touched: boolean;
  snapshot?: string;
  created: string[];
  startedAt: string;
  attempt: number;
  request?: HostOpRequest;
  requestsClosed?: true;
  ordinaryRetirement?: { uid: number; name: string; home: string; install: string; bundle: string; entry: string; moving?: true; removingEntry?: true };
}

const patchKeys = ['phase', 'step', 'touched', 'snapshot', 'created', 'ordinaryRetirement'] as const;
export type HostOpPatch = Partial<Pick<HostOpState, (typeof patchKeys)[number]>>;

interface EventDetail {
  detail?: string;
  code?: string;
}
export interface HostOpProgress extends EventDetail {
  ev: 'start' | 'skip' | 'done' | 'wait' | 'fail';
  step?: string;
}
export interface HostOpTerminal extends EventDetail {
  ev: 'committed' | 'rolled-back' | 'failed';
}
type EventCursor = { t: string; attempt: number; step: string };
export type HostOpTerminalEvent = HostOpTerminal & EventCursor;
export type HostOpEvent = (HostOpProgress & EventCursor) | HostOpTerminalEvent;

export interface HostOpRun {
  read(): HostOpState;
  update(patch: HostOpPatch): HostOpState;
  append(event: HostOpProgress): void;
  closeRequests(expected: HostOpState['request']): boolean;
  finish(terminal: HostOpTerminal): void;
}

export type HostOpClaimResult =
  | { status: 'started' | 'resumed'; run: HostOpRun }
  | { status: 'finished'; terminal: HostOpTerminalEvent }
  | { status: 'busy'; active: HostOpState }
  | { status: 'blocked'; active: HostOpState | null };

const statePath = (hostDir: string) => join(hostDir, 'host-op.json');
const lockPath = (hostDir: string) => join(hostDir, 'host-op.lock');
const opsDir = (hostDir: string) => join(hostDir, 'ops');
const phases: ReadonlySet<HostOpPhase> = new Set(['running', 'rolling-back', 'stuck']);

function eventPath(hostDir: string, id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid host operation id');
  return join(opsDir(hostDir), `${id}.jsonl`);
}

export function readHostOp(hostDir: string): HostOpState | null {
  const data = readIfPresent(statePath(hostDir));
  if (!data) return null;
  const state: HostOpState = JSON.parse(data.toString('utf8'));
  eventPath(hostDir, state.id);
  if (state.v !== 1 || !phases.has(state.phase) || !Number.isSafeInteger(state.attempt) || state.attempt < 1
    || !Number.isSafeInteger(state.pid) || state.pid < 1 || typeof state.bootId !== 'string' || !state.bootId
    || typeof state.pidStart !== 'string' || !state.pidStart) throw new Error('Invalid host operation state');
  return state;
}

export function readHostOpEvents(hostDir: string, id: string): HostOpEvent[] {
  const data = readIfPresent(eventPath(hostDir, id));
  const lines = data && completeLines(data).toString('utf8');
  return lines ? lines.slice(0, -1).split('\n').map((line) => JSON.parse(line)) : [];
}

function isTerminal(event: { ev: string }): event is HostOpTerminal {
  return event.ev === 'committed' || event.ev === 'rolled-back' || event.ev === 'failed';
}

function terminalEvent(hostDir: string, id: string, attempt?: number): HostOpTerminalEvent | undefined {
  const last = readHostOpEvents(hostDir, id).at(-1);
  if (last && (attempt === undefined || last.attempt === attempt) && isTerminal(last)) return last;
  return undefined;
}

function appendEvent(hostDir: string, state: Pick<HostOpState, 'id' | 'attempt' | 'step'>, event: HostOpProgress | HostOpTerminal): void {
  const step = 'step' in event ? event.step ?? state.step : state.step;
  appendJsonLine(eventPath(hostDir, state.id), {
    t: new Date().toISOString(), attempt: state.attempt, step, ev: event.ev, detail: event.detail, code: event.code,
  } satisfies HostOpEvent);
}

function syncTerminal(hostDir: string, id: string): void {
  // A killed writer may have left a visible terminal without reaching fsync.
  syncPath(eventPath(hostDir, id));
  syncPath(opsDir(hostDir));
}

function archive(hostDir: string): void {
  durableRename(statePath(hostDir), join(hostDir, 'host-op.last.json'));
}

function save(hostDir: string, state: HostOpState): HostOpState {
  replaceJson(statePath(hostDir), state);
  return state;
}

function getRun(hostDir: string, claimed: HostOpState): HostOpRun {
  const read = () => {
    const state = readHostOp(hostDir);
    if (!state || state.id !== claimed.id || state.attempt !== claimed.attempt || state.pid !== claimed.pid
      || state.pidStart !== claimed.pidStart || state.bootId !== claimed.bootId
      || terminalEvent(hostDir, state.id, state.attempt)) throw new Error('Host operation ownership lost or terminal');
    return state;
  };
  const mutate = <T>(turn: (state: HostOpState) => T) => withHostOpLock(lockPath(hostDir), () => turn(read()));
  return {
    read,
    update: (patch) => mutate((state) => {
      for (const key of Object.keys(patch)) {
        if (!patchKeys.includes(key as (typeof patchKeys)[number])) throw new Error(`Invalid host operation patch key: ${key}`);
      }
      if ('phase' in patch && (!patch.phase || !phases.has(patch.phase))) throw new Error('Invalid host operation phase');
      return save(hostDir, { ...state, ...patch });
    }),
    append: (event) => mutate((state) => {
      if (isTerminal(event)) throw new Error('Use finish for a terminal event');
      appendEvent(hostDir, state, event);
    }),
    closeRequests: (expected) => mutate((state) => {
      if (state.request !== expected) return false;
      if (state.requestsClosed) syncPath(hostDir);
      else save(hostDir, { ...state, requestsClosed: true });
      return true;
    }),
    finish: (terminal) => mutate((state) => {
      if (!isTerminal(terminal)) throw new Error('Expected host operation terminal');
      appendEvent(hostDir, state, terminal);
      if (state.phase !== 'stuck' || terminal.ev !== 'failed') archive(hostDir);
    }),
  };
}

export function claimHostOp(hostDir: string, claim: HostOpClaim): HostOpClaimResult {
  eventPath(hostDir, claim.id);
  ensureDirectory(hostDir);
  return withHostOpLock(lockPath(hostDir), () => {
    let active = readHostOp(hostDir);
    const terminal = active && terminalEvent(hostDir, active.id, active.attempt);
    if (active && terminal && !(active.phase === 'stuck' && terminal.ev === 'failed')) {
      syncTerminal(hostDir, active.id);
      archive(hostDir);
      active = null;
    }
    if (active?.id !== claim.id) {
      const previous = terminalEvent(hostDir, claim.id);
      if (previous) {
        syncTerminal(hostDir, claim.id);
        syncPath(hostDir);
        return { status: 'finished', terminal: previous };
      }
    }

    if (active && isHostOpOwnerAlive(active)) {
      if (!claim.resume && claim.id !== active.id) {
        ensureDirectory(opsDir(hostDir));
        appendEvent(hostDir, { id: claim.id, attempt: 0, step: 'claim' }, { ev: 'failed', code: 'busy', detail: active.client });
      }
      return { status: 'busy', active };
    }
    if (claim.resume) {
      if (!active || active.id !== claim.id) return { status: 'blocked', active };
      if (terminal) syncTerminal(hostDir, active.id);
      const state = save(hostDir, { ...active, ...currentOwner(), attempt: active.attempt + (terminal ? 1 : 0) });
      return { status: 'resumed', run: getRun(hostDir, state) };
    }
    if (active) {
      if (claim.id === active.id || active.phase !== 'stuck' || !terminal || claim.kind !== 'install') {
        return { status: 'blocked', active };
      }
      syncTerminal(hostDir, active.id);
    }

    ensureDirectory(opsDir(hostDir));
    const { id, kind, cmd, client, from, to, source } = claim;
    const state = save(hostDir, {
      v: 1, id, kind, cmd, client, from, to, source, ...currentOwner(), phase: 'running', step: 'claim',
      touched: false, created: [], snapshot: active?.snapshot, startedAt: new Date().toISOString(), attempt: 1,
    });
    return { status: 'started', run: getRun(hostDir, state) };
  });
}

export function requestHostOp(hostDir: string, id: string, attempt: number, request: HostOpRequest): boolean {
  eventPath(hostDir, id);
  if (request !== 'force' && request !== 'cancel') throw new Error('Invalid host operation request');
  if (!readHostOp(hostDir)) return false;
  return withHostOpLock(lockPath(hostDir), () => {
    const state = readHostOp(hostDir);
    if (!state || state.id !== id || state.attempt !== attempt || state.phase !== 'running' || state.requestsClosed
      || terminalEvent(hostDir, id, attempt) || (state.request === 'cancel' && request === 'force')) return false;
    // Repeat the durable write even for the same value: its first writer may have died after rename.
    save(hostDir, { ...state, request });
    return true;
  });
}
