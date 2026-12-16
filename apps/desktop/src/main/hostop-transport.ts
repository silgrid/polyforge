import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { parseProcStat } from '@polyforge/kernel';
import {
  isHostOpId, isHostOpKind, isHostOpSource, isHostOpTerminalEvent,
  type HostOpEvent, type HostOpSource, type HostOpState, type HostOpTerminalEvent,
} from '@polyforge/host';
import { checkHostOpId, hostOpPath, isHostVersion } from './hostop-paths.ts';

// Only main-process administrators with an already trusted SSH login can reach this transport.
export type ExecResult = { code: number; stdout: string; stderr: string };
export interface HostOpTransport {
  exec(argv: readonly string[], stdin: string | null, deadline?: number): Promise<ExecResult>;
}

export const rootInstall = '/opt/polyforge';
// The AIHub operations and a readdress run the current release's script: `from` names it, as for an uninstall.
export type HostOpRequest = Readonly<{
  id: string; releaseDir: string; releaseSource: HostOpSource; client: string;
} & ({ to: string } & ({ kind: 'install'; address?: string; port?: number; aihubPort?: number } | { kind: 'upgrade' } |
  { kind: 'rollback'; snapshot: string; targetSource: HostOpSource }) | { from: string } & ({ kind: 'uninstall'; deleteData?: true } |
  { kind: 'aihub-restore'; snapshot: string } | { kind: 'aihub-delete' | 'aihub-clear' } | { kind: 'readdress'; address: string; rotateCert?: true }))>;

// The same address shape the hostop CLI accepts: a DNS name or an IPv4 literal with an optional port, never IPv6.
const hostAddress = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/i;

const snapshotName = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,199}$/;

export function buildHostOpArgv(op: HostOpRequest): string[] {
  checkHostOpId(op.id);
  const dir = hostOpPath(op.releaseDir, 'release directory');
  if (!isHostOpKind(op.kind)) throw new Error('invalid host-op kind');
  if (posix.basename(posix.dirname(dir)) !== 'releases' || !isHostVersion(posix.basename(dir))) throw new Error('invalid release directory');
  if ('from' in op ? !isHostVersion(op.from) || posix.basename(dir) !== op.from :
    !isHostVersion(op.to) || (op.kind !== 'rollback' && posix.basename(dir) !== op.to)) throw new Error('invalid target version');
  if (typeof op.client !== 'string' || !op.client || op.client.length > 100 || op.client.startsWith('--') || /[\x00-\x1f\x7f]/.test(op.client)) {
    throw new Error('invalid client label');
  }
  if (!isHostOpSource(op.releaseSource) || (op.kind === 'rollback' && !isHostOpSource(op.targetSource))) {
    throw new Error('invalid release provenance');
  }
  const argv = [posix.join(dir, 'runtime/bin/node'), posix.join(dir, 'hostop/hostop.mjs'),
    op.kind, '--op', op.id, ...(op.kind === 'uninstall' ? ['--from', op.from] : 'to' in op ? ['--to', op.to] : []), '--client', op.client];
  if (op.kind === 'install' || op.kind === 'readdress') {
    // The hostop CLI validates the same shape; a port may ride the address (a remote install's) or not (a bare name).
    // The Mac app's own install names no address at all, a readdress always names one.
    if (op.address !== undefined) {
      if (!hostAddress.test(op.address)) throw new Error('invalid host address');
      argv.push('--address', op.address);
    }
  }
  if (op.kind === 'readdress' && op.rotateCert === true) argv.push('--rotate-cert');
  if (op.kind === 'uninstall' && op.deleteData === true) argv.push('--delete-data');
  if (op.kind === 'install') {
    if (op.port !== undefined) {
      if (!Number.isInteger(op.port) || op.port < 1024 || op.port > 65534) throw new Error('invalid host port');
      argv.push('--port', String(op.port));
    }
    // The page, preview and AIHub listeners must differ; 8419/8420 are not reserved on their own.
    if (op.aihubPort !== undefined) {
      if (!Number.isInteger(op.aihubPort) || op.aihubPort < 1024 || op.aihubPort > 65534 ||
          op.port !== undefined && (op.aihubPort === op.port || op.aihubPort === op.port + 1)) throw new Error('invalid AIHub port');
      argv.push('--aihub-port', String(op.aihubPort));
    }
  } else if (op.kind === 'rollback' || op.kind === 'aihub-restore') {
    if (!matching(op.snapshot, snapshotName) || op.snapshot.endsWith('.partial')) {
      throw new Error('invalid rollback release or snapshot');
    }
    argv.push('--snapshot', op.snapshot);
  }
  return argv;
}

type RemoteMode = 'linux-root' | 'linux-user';
type ExecLaunch = { method: 'exec'; argv: string[] };
type LocalLaunch = { method: 'spawn'; argv: string[]; options: { detached: true; stdio: 'ignore' } };

export function buildHostOpLaunch(mode: RemoteMode, argv: readonly string[]): ExecLaunch;
export function buildHostOpLaunch(mode: 'local', argv: readonly string[]): LocalLaunch;
export function buildHostOpLaunch(mode: RemoteMode | 'local', argv: readonly string[]): ExecLaunch | LocalLaunch {
  const id = argv[4];
  checkHostOpId(id);
  if (mode === 'local') return { method: 'spawn', argv: [...argv], options: { detached: true, stdio: 'ignore' } };
  if (mode === 'linux-root') {
    // The root layout uses literal paths; do not let systemd interpret substitutions in argv.
    if (!argv[0]?.startsWith(`${rootInstall}/releases/`) || argv.some(arg => /[$%]/.test(arg))) {
      throw new Error('invalid systemd host-op argument');
    }
    // One unit per launch: the host's claim alone decides which launch runs the operation. A unit named after the
    // operation would refuse a second launch while the first is still starting, and the client would see that as an error.
    return { method: 'exec', argv: ['/usr/bin/systemd-run', `--unit=polyforge-op-${id}-${randomBytes(4).toString('hex')}`, '--collect', '--', ...argv] };
  }
  if (mode !== 'linux-user') throw new Error('invalid host-op launch mode');
  return { method: 'exec', argv: ['/bin/sh', '-c', 'exec /usr/bin/setsid -f /usr/bin/nohup /usr/bin/env -u NODE_OPTIONS -u NODE_PATH "$@" </dev/null >/dev/null 2>&1',
    'hostop', ...argv] };
}

export async function startHostOp(transport: HostOpTransport, mode: RemoteMode, op: HostOpRequest): Promise<void> {
  const dir = hostOpPath(op.releaseDir, 'release directory');
  const invocation = buildHostOpLaunch(mode, buildHostOpArgv(op));
  await verifyRelease(transport, dir, posix.basename(dir), op.releaseSource);
  if (op.kind === 'rollback') await verifyRelease(transport, posix.join(posix.dirname(dir), op.to), op.to, op.targetSource);
  const result = await transport.exec(invocation.argv, null);
  if (result.code !== 0) throw new Error(`Detached host-op launch exited with ${result.code}; check the operation log.`);
}

const checkRelease = `[ -x "$1/runtime/bin/node" ] && [ -f "$1/hostop/hostop.mjs" ] && exec cat -- "$1/.release.json"
exit 1`;

/** The release must be unpacked and record the source the operation was started for. */
export async function verifyRelease(transport: HostOpTransport, dir: string, version: string, source: HostOpSource): Promise<void> {
  const r = await transport.exec(['/bin/sh', '-c', checkRelease, 'hostop-release', dir], null);
  if (r.code !== 0) throw new Error('could not verify host-op release');
  const meta = record(r.stdout, 'release metadata');
  if (meta.version !== version || !isHostOpSource(meta.source) || meta.source.type !== source.type || meta.source.sha256 !== source.sha256) {
    throw new Error('host-op release provenance mismatch');
  }
}

export type HostOpFiles = { stateJson: string | null; eventJsonl: string };
export type HostOpRecovery = { id: string; attempt: number; step: string; attempts: number };
export type HostOpResume = { status: 'resume'; argv: string[]; recovery: HostOpRecovery; state: HostOpState; events: HostOpEvent[] };
export type HostOpInspection =
  | { status: 'terminal'; event: HostOpTerminalEvent; events: HostOpEvent[] }
  | { status: 'waiting'; events: HostOpEvent[] }
  | { status: 'stuck' | 'running' | 'pid-unknown' | 'needs-sudo' | 'retry-limit'; state: HostOpState; events: HostOpEvent[] }
  | { status: 'busy' | 'interrupted'; state: HostOpState; events: HostOpEvent[] }
  | HostOpResume;
/** The foreign candidate inspectSnapshot hands over: another client's operation, its owner not probed yet. */
type HostOpForeign = { status: 'foreign'; state: HostOpState; events: HostOpEvent[] };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const matching = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value) && !value.endsWith('\n');

function record(text: string, label: string): Record<string, unknown> {
  try {
    const x: unknown = JSON.parse(text);
    if (x && typeof x === 'object' && !Array.isArray(x)) return x as Record<string, unknown>;
  } catch { /* rejected below */ }
  throw new Error(`invalid host-op ${label}`);
}

/** The state record the runtime wrote; the same schema it saves, so only v and the id are checked. */
export function parseHostOpState(text: string): HostOpState {
  let state: HostOpState;
  try { state = JSON.parse(text) as HostOpState; } catch { throw new Error('invalid host-op state'); }
  if (state?.v !== 1 || !isHostOpId(state.id)) throw new Error('invalid host-op state');
  return state;
}

/** The event lines, one JSON record each; the last line may be a write still in flight. */
export function parseHostOpEvents(text: string): HostOpEvent[] {
  return text.split('\n').slice(0, -1).map(line => {
    try { return JSON.parse(line) as HostOpEvent; } catch { throw new Error('invalid host-op event'); }
  });
}

const readOptional = `[ -e "$1" ] || exit 44
exec cat -- "$1"`;

async function readHostOpFile(transport: HostOpTransport, path: string): Promise<string | null> {
  const r = await transport.exec(['sh', '-c', readOptional, 'hostop-read', path], null);
  if (r.code === 44) return null;
  if (r.code !== 0) throw new Error('could not read host-op files');
  return r.stdout;
}

export async function readHostOpFiles(transport: HostOpTransport, hostDir: string, id: string): Promise<HostOpFiles> {
  const dir = hostOpPath(hostDir, 'host state directory');
  checkHostOpId(id);
  const stateJson = await readHostOpFile(transport, posix.join(dir, 'host-op.json'));
  const eventJsonl = await readHostOpFile(transport, posix.join(dir, 'ops', `${id}.jsonl`)) ?? '';
  return { stateJson, eventJsonl };
}

const procIdentity = `cat /proc/sys/kernel/random/boot_id || exit 1
cat -- "/proc/$1/stat" 2>/dev/null || printf 'absent\\n'`;

export async function probeHostOpOwner(transport: HostOpTransport, state: HostOpState): Promise<'alive' | 'dead' | 'unknown'> {
  const r = await transport.exec(['sh', '-c', procIdentity, 'hostop-pid', String(state.pid)], null);
  if (r.code !== 0 || r.stderr !== '') return 'unknown';
  const lines = /^([^\n]+)\n([\s\S]+)\n$/.exec(r.stdout);
  if (!lines || !matching(lines[1], uuid)) return 'unknown';
  if (lines[1] !== state.bootId || lines[2] === 'absent') return 'dead';
  const fields = parseProcStat(lines[2]);
  if (!fields) return 'unknown';
  return fields.start === state.pidStart && !/^[ZX]$/.test(fields.state) ? 'alive' : 'dead';
}

function inspectSnapshot(op: Pick<HostOpRequest, 'id'>, files: HostOpFiles):
  HostOpInspection | { status: 'active'; state: HostOpState; events: HostOpEvent[] } | HostOpForeign {
  const events = parseHostOpEvents(files.eventJsonl);
  const last = events.at(-1);
  const outcome = last && isHostOpTerminalEvent(last) ? last : undefined;
  const completed = outcome && outcome.ev !== 'failed';
  let state: HostOpState | null;
  try {
    state = files.stateJson === null ? null : parseHostOpState(files.stateJson);
  } catch (error) {
    // Commit and rollback can be visible before the active record is archived.
    if (completed) return { status: 'terminal', event: outcome, events };
    throw error;
  }
  if (state?.id !== op.id) {
    if (outcome) return { status: 'terminal', event: outcome, events };
    return state ? { status: 'foreign', state, events } : { status: 'waiting', events };
  }
  if (last && last.attempt > state.attempt) return { status: 'waiting', events };
  if (outcome?.attempt === state.attempt && (state.phase !== 'stuck' || completed)) return { status: 'terminal', event: outcome, events };
  if (state.phase === 'stuck') return { status: 'stuck', state, events };
  return { status: 'active', state, events };
}

/** Advisory only: claimHostOp on the host decides whether a replay runs. */
export async function inspectHostOp(transport: HostOpTransport, hostDir: string, op: Pick<HostOpRequest, 'id'>, files: HostOpFiles,
  recovery?: HostOpRecovery): Promise<HostOpInspection> {
  const view = inspectSnapshot(op, files);
  if (view.status === 'stuck') {
    // A stuck record whose owner is gone is an interruption (old or foreign), not a live operation.
    const owner = await probeHostOpOwner(transport, view.state);
    return owner === 'dead' ? { status: 'interrupted', state: view.state, events: view.events } : view;
  }
  if (view.status !== 'active') {
    // Another client's operation: probe its owner before calling it busy — a dead one is an interruption to show.
    if (view.status !== 'foreign') return view;
    const own = await readHostOpFiles(transport, hostDir, view.state.id);
    const events = parseHostOpEvents(own.eventJsonl);
    const owner = await probeHostOpOwner(transport, view.state);
    return { status: owner === 'dead' ? 'interrupted' : 'busy', state: view.state, events };
  }
  const { state, events } = view;
  const owner = await probeHostOpOwner(transport, state);
  if (owner === 'alive') return { status: 'running', state, events };
  if (owner === 'unknown') return { status: 'pid-unknown', state, events };
  const last = events.at(-1);
  if (last?.ev === 'wait' && last.code === 'needs-sudo' && last.attempt === state.attempt) return { status: 'needs-sudo', state, events };
  const count = recovery?.id === op.id && recovery.step === state.step && recovery.attempt === state.attempt ? recovery.attempts : 0;
  if (count >= 3) return { status: 'retry-limit', state, events };
  return { status: 'resume', state, events, argv: [...state.cmd, '--resume'],
    recovery: { id: op.id, attempt: state.attempt, step: state.step, attempts: count + 1 } };
}

export async function pollHostOp(transport: HostOpTransport, hostDir: string, op: Pick<HostOpRequest, 'id'>,
  recovery?: HostOpRecovery): Promise<HostOpInspection> {
  return inspectHostOp(transport, hostDir, op, await readHostOpFiles(transport, hostDir, op.id), recovery);
}

/** The operation host-op.json names, with its own event log — the busy detail a blocked client shows. */
export async function readActiveHostOp(transport: HostOpTransport, hostDir: string):
  Promise<{ state: HostOpState; events: HostOpEvent[] } | null> {
  const dir = hostOpPath(hostDir, 'host state directory');
  const stateJson = await readHostOpFile(transport, posix.join(dir, 'host-op.json'));
  if (stateJson === null) return null;
  const state = parseHostOpState(stateJson);
  return { state, events: parseHostOpEvents(await readHostOpFile(transport, posix.join(dir, 'ops', `${state.id}.jsonl`)) ?? '') };
}

const artifactCheck = `set -eu
hd=$1; id=$2; s=0; e=0; a=0
if [ -e "$hd/host-op.json" ]; then s=1; fi
if [ -e "$hd/ops/$id.jsonl" ]; then e=1; fi
if [ -e "$hd/host-op.last.json" ] && grep -qF -- "$id" "$hd/host-op.last.json"; then a=1; fi
printf '{"state":%s,"events":%s,"archive":%s}\\n' "$s" "$e" "$a"`;

/** Which records of `id` remain on the host: active state, event log, last archive. The event log alone does not
 * prove an operation is active (a waiting record with no terminal event expires when state and archive are gone). */
export async function readHostRecords(transport: HostOpTransport, hostDir: string, id: string):
  Promise<{ state: boolean; events: boolean; archive: boolean }> {
  const dir = hostOpPath(hostDir, 'host state directory');
  checkHostOpId(id);
  const r = await transport.exec(['sh', '-c', artifactCheck, 'hostop-artifacts', dir, id], null);
  if (r.code !== 0) throw new Error('could not read host-op records');
  let parsed: unknown;
  try { parsed = JSON.parse(r.stdout.trim()); } catch { throw new Error('invalid host-op records'); }
  if (!parsed || typeof parsed !== 'object') throw new Error('invalid host-op records');
  const p = parsed as Record<string, unknown>;
  return { state: p.state === 1, events: p.events === 1, archive: p.archive === 1 };
}

// An uninstall whose bundle is already gone cannot replay itself; only the directory removal and the terminal remain.
const finishUninstall = `set -eu
if [ -x "$1" ] && [ -f "$2" ]; then exit 10; fi
rm -rf -- "$3" "$4"
printf '%s\n' "$5" >> "$6/ops/$7.jsonl"
mv -f -- "$6/host-op.json" "$6/host-op.last.json"`;

/** Runs the recorded command again with --resume, in the same detached way it was first started. */
export async function resumeHostOp(transport: HostOpTransport, mode: RemoteMode, decision: Pick<HostOpResume, 'state'>, hostDir: string): Promise<void> {
  const { state } = decision;
  const argv = [...state.cmd, '--resume'];
  if (state.kind === 'uninstall') {
    const install = state.cmd[0]!.split('/releases/')[0]!;
    const entry = mode === 'linux-root' ? '/usr/local/bin/pf' : `${install.replace(/\/\.local\/lib\/polyforge$/, '')}/.local/bin/pf`;
    const line = JSON.stringify({ t: new Date().toISOString(), attempt: state.attempt, step: state.step, ev: 'committed' });
    const r = await transport.exec(['/bin/sh', '-c', finishUninstall, 'hostop-finish', state.cmd[0]!, state.cmd[1]!, install, entry, line,
      hostOpPath(hostDir, 'host state directory'), state.id], null);
    if (r.code === 0) return;
    if (r.code !== 10) throw new Error('could not finish the uninstall');
  }
  const result = await transport.exec(buildHostOpLaunch(mode, argv).argv, null);
  if (result.code !== 0) throw new Error(`Detached host-op launch exited with ${result.code}; check the operation log.`);
}
