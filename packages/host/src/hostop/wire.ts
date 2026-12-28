// The schema of host-op.json and ops/<id>.jsonl: apps/hostop writes them, the desktop client reads them over SSH.
import { randomBytes } from 'node:crypto';

/** The AIHub ones and a readdress run the current release's script, as an uninstall does. */
export type HostOpKind = 'install' | 'upgrade' | 'rollback' | 'uninstall' | 'aihub-restore' | 'aihub-delete' | 'aihub-clear' | 'readdress';

export type HostOpPhase = 'running' | 'rolling-back' | 'stuck';

/** A page's request of a waiting operation. */
export type HostOpRequest = 'force' | 'cancel';

export type HostOpSource = Readonly<{ type: 'channel'; sha256: string }>;

export function isHostOpKind(kind: unknown): kind is HostOpKind {
  return kind === 'install' || kind === 'upgrade' || kind === 'rollback' || kind === 'uninstall' ||
    kind === 'aihub-restore' || kind === 'aihub-delete' || kind === 'aihub-clear' || kind === 'readdress';
}

export function isHostOpId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 96 && !/[^A-Za-z0-9_-]/.test(value);
}

/** `op_<UTC time to the second>Z_<2 × randomByteCount hex digits>`. */
export function newHostOpId(randomByteCount = 8): string {
  return `op_${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}Z_${randomBytes(randomByteCount).toString('hex')}`;
}

export function isHostOpSource(value: unknown): value is HostOpSource {
  if (!value || typeof value !== 'object') return false;
  const { type, sha256 } = value as Record<string, unknown>;
  return type === 'channel' && typeof sha256 === 'string' && sha256.length === 64 && /^[0-9a-f]+$/.test(sha256);
}

/** Alive means the operation is still running. */
export interface HostOpOwner {
  pid: number;
  pidStart: string;
  bootId: string;
}

/** Every name the runtime writes; the clients' copy maps each. */
export const HOST_OP_STEPS = [
  'claim', 'preflight', 'host-files', 'pause', 'stop', 'snapshot', 'select', 'migrate', 'start', 'verify', 'commit',
  'cancel', 'undo-stop', 'undo-select', 'undo-data', 'undo-start', 'undo-verify', 'undo-commit',
  'aihub-check', 'aihub-pause', 'aihub-stop', 'aihub-apply', 'aihub-start', 'aihub-ready', 'aihub-commit',
  'readdress-apply', 'readdress-restart', 'readdress-ready',
  'uninstall-pause', 'uninstall-stop', 'uninstall-files', 'uninstall-cancel',
] as const;
export type HostOpStep = (typeof HOST_OP_STEPS)[number];

export interface HostOpState extends HostOpOwner {
  v: 1;
  id: string;
  kind: HostOpKind;
  cmd: string[];
  client: string;
  from?: string;
  to?: string;
  source?: HostOpSource;
  phase: HostOpPhase;
  step: string;
  touched: boolean;
  snapshot?: string;
  created: string[];
  startedAt: string;
  attempt: number;
  request?: HostOpRequest;
  requestsClosed?: true;
}

/** Once one is written the operation is over and its record is archived. */
export type HostOpTerminalName = 'committed' | 'rolled-back' | 'failed';

/** One line of ops/<id>.jsonl. */
export type HostOpEvent = { t: string; attempt: number; step: string; detail?: string; code?: string } &
  ({ ev: 'start' | 'skip' | 'done' | 'wait' | 'fail' } | { ev: HostOpTerminalName });

export type HostOpTerminalEvent = Extract<HostOpEvent, { ev: HostOpTerminalName }>;

export function isHostOpTerminalEvent(event: { ev: string }): event is HostOpTerminalEvent {
  return event.ev === 'committed' || event.ev === 'rolled-back' || event.ev === 'failed';
}

/** Only v and the id are checked: the runtime writes the same schema. */
export function parseHostOpState(text: string): HostOpState {
  let state: HostOpState;
  try { state = JSON.parse(text) as HostOpState; } catch { throw new Error('invalid host-op state'); }
  if (state?.v !== 1 || !isHostOpId(state.id)) throw new Error('invalid host-op state');
  return state;
}

/** The last line may be a write still in flight, so it is left out. */
export function parseHostOpEvents(text: string): HostOpEvent[] {
  return text.split('\n').slice(0, -1).map(line => {
    try { return JSON.parse(line) as HostOpEvent; } catch { throw new Error('invalid host-op event'); }
  });
}
