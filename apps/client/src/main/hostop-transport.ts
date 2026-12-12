import { posix } from 'node:path';
import { parseHostVersion, parseReleasePayloadVersion } from '@polyforge/shared';
import { checkHostOpId, hostOpPath, isHostOpId, isHostOpSource, isHostVersion, type HostOpSource } from './hostop-paths.ts';

export type { HostOpSource } from './hostop-paths.ts';

// Only main-process administrators with an already trusted SSH login can reach this transport.
export type ExecResult = { code: number; stdout: string; stderr: string };
export interface HostOpTransport {
  exec(argv: readonly string[], stdin: string | null): Promise<ExecResult>;
}

export const rootInstall = '/opt/polyforge';
export const retiredInstall = '/opt/polyforge.uninstalled';
export const rootHostDir = '/var/lib/polyforge/station/host';
type HostOpKind = 'install' | 'upgrade' | 'rollback' | 'uninstall';
export type HostOpRequest = Readonly<{
  id: string; releaseDir: string; releaseSource: HostOpSource; client: string;
} & ({ to: string } & ({ kind: 'install'; port?: number; remote?: boolean } | { kind: 'upgrade' } |
  { kind: 'rollback'; snapshot: string; targetSource: HostOpSource }) | { kind: 'uninstall'; from: string })>;
type StateKind = HostOpKind | 'aihub-restore' | 'aihub-delete' | 'aihub-clear';

const launchKind = (kind: unknown): kind is HostOpKind => kind === 'install' || kind === 'upgrade' || kind === 'rollback' || kind === 'uninstall';
const stateKind = (kind: unknown): kind is StateKind => launchKind(kind) ||
  kind === 'aihub-restore' || kind === 'aihub-delete' || kind === 'aihub-clear';
const snapshotName = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,199}$/;

export function buildHostOpArgv(op: HostOpRequest, ordinaryUninstall = false): string[] {
  checkHostOpId(op.id);
  const dir = hostOpPath(op.releaseDir, 'release directory');
  if (!launchKind(op.kind)) throw new Error('invalid host-op kind');
  if (posix.basename(posix.dirname(dir)) !== 'releases' || !isHostVersion(posix.basename(dir))) throw new Error('invalid release directory');
  if (op.kind === 'uninstall' ? !isHostVersion(op.from) || (ordinaryUninstall ? posix.basename(dir) !== op.from : op.releaseDir !== `${rootInstall}/releases/${op.from}`) :
    !isHostVersion(op.to) || (op.kind !== 'rollback' && posix.basename(dir) !== op.to)) throw new Error('invalid target version');
  if (typeof op.client !== 'string' || !op.client || op.client.length > 100 || op.client.startsWith('--') || /[\x00-\x1f\x7f]/.test(op.client)) {
    throw new Error('invalid client label');
  }
  if (!isHostOpSource(op.releaseSource) || (op.kind === 'rollback' && !isHostOpSource(op.targetSource))) {
    throw new Error('invalid release provenance');
  }
  const argv = [posix.join(dir, 'runtime/bin/node'), posix.join(dir, 'hostop/hostop.mjs'),
    op.kind, '--op', op.id, ...(op.kind === 'uninstall' ? ['--from', op.from] : ['--to', op.to]), '--client', op.client];
  if (op.kind === 'install') {
    if (op.port !== undefined) {
      if (!Number.isInteger(op.port) || op.port < 1024 || op.port > 65534 || op.port === 8419 || op.port === 8420) {
        throw new Error('invalid host port');
      }
      argv.push('--port', String(op.port));
    }
    if (op.remote === true) argv.push('--remote');
  } else if (op.kind === 'rollback') {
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
  if (argv[2] === 'uninstall' && mode !== 'linux-root') throw new Error('uninstall requires direct root SSH');
  if (mode === 'local') return { method: 'spawn', argv: [...argv], options: { detached: true, stdio: 'ignore' } };
  if (mode === 'linux-root') {
    // The root layout uses literal paths; do not let systemd interpret substitutions in argv.
    const retired = argv[2] === 'uninstall' && argv.at(-1) === '--resume' && argv[5] === '--from' && isHostVersion(argv[6]) &&
      argv[0] === `${retiredInstall}/releases/${argv[6]}/runtime/bin/node` && argv[1] === `${retiredInstall}/releases/${argv[6]}/hostop/hostop.mjs`;
    if ((!argv[0]?.startsWith(`${rootInstall}/releases/`) && !retired) || argv.some(arg => /[$%]/.test(arg))) {
      throw new Error('invalid systemd host-op argument');
    }
    return { method: 'exec', argv: ['/usr/bin/systemd-run', `--unit=polyforge-op-${id}`, '--collect', '--', ...argv] };
  }
  if (mode !== 'linux-user') throw new Error('invalid host-op launch mode');
  return { method: 'exec', argv: ['/bin/sh', '-c', 'exec /usr/bin/setsid -f /usr/bin/nohup /usr/bin/env -u NODE_OPTIONS -u NODE_PATH "$@" </dev/null >/dev/null 2>&1',
    'hostop', ...argv] };
}

type ExpectedReleaseFields = Readonly<{ platform: string; minClient: string }>;

export async function startHostOp(transport: HostOpTransport, mode: RemoteMode, op: HostOpRequest, uid?: string): Promise<void> {
  if (op.kind === 'uninstall' && (mode !== 'linux-root' || !await isRootHostOpAccount(transport))) {
    throw new Error('uninstall requires direct root SSH');
  }
  await launch(transport, mode, op, buildHostOpArgv(op), undefined, uid);
}

export async function startOrdinaryInstall(transport: HostOpTransport, op: Extract<HostOpRequest, { kind: 'install' }>,
  uid: string, expected: ExpectedReleaseFields, live: () => boolean): Promise<void> {
  const kind = parseReleasePayloadVersion(op.to)?.kind;
  if (!/^[1-9][0-9]{0,9}(?![\s\S])/.test(uid) || Number(uid) >= 0xffffffff ||
      (op.releaseSource.type === 'dev' ? !parseHostVersion(op.to)?.local : kind !== 'stable' && kind !== 'rc')) {
    throw new Error('invalid ordinary install identity or source');
  }
  const { argv } = buildHostOpLaunch('linux-user', buildHostOpArgv(op));
  await verifyRelease(transport, 'linux-user', op.releaseDir, op.to, op.releaseSource, expected);
  if (!live()) throw new Error('ordinary install session closed');
  const result = await transport.exec(withLoginUid(argv, uid), null);
  if (result.code !== 0) throw new Error('ordinary host-op launch not confirmed');
}

const checkRelease = `set -eu
for file in "$1" "$1/runtime" "$1/runtime/bin" "$1/runtime/bin/node" "$1/hostop" "$1/hostop/hostop.mjs" "$1/.release.json"; do
  [ -e "$file" ] && [ ! -L "$file" ] || exit 1
done
[ -f "$1/runtime/bin/node" ] && [ -x "$1/runtime/bin/node" ] && [ -f "$1/hostop/hostop.mjs" ] && [ -f "$1/.release.json" ] || exit 1
[ "$(realpath -e -- "$1")" = "$1" ] || exit 1
if [ "$2" = linux-root ]; then
  # Node starts before the host-op CLI can enforce root-controlled ancestry.
  for path in / /opt "\${1%/releases/*}" "\${1%/*}" "$1" "$1/runtime" "$1/runtime/bin" "$1/runtime/bin/node" "$1/hostop" "$1/hostop/hostop.mjs" "$1/.release.json"; do
    [ "$(stat -c %u -- "$path")" = 0 ] || exit 1
    mode=$(stat -c %a -- "$path") || exit 1
    [ "$((0$mode & 022))" -eq 0 ] || exit 1
  done
fi
exec cat -- "$1/.release.json"`;

function sameSource(actual: unknown, expected: HostOpSource): boolean {
  return isHostOpSource(actual) && actual.type === expected.type && actual.sha256 === expected.sha256;
}

export async function readHostOpReleaseSource(transport: HostOpTransport, mode: RemoteMode, dir: string, version: string,
  expected?: ExpectedReleaseFields): Promise<HostOpSource> {
  const r = await transport.exec(['/bin/sh', '-c', checkRelease, 'hostop-release', dir, mode], null);
  if (r.code !== 0 || r.stderr) throw new Error('could not verify host-op release');
  const meta = record(r.stdout, 'release metadata');
  if (meta.version !== version || !isHostOpSource(meta.source) ||
      (expected && (meta.platform !== expected.platform || meta.minClient !== expected.minClient))) throw new Error('host-op release provenance mismatch');
  return { type: meta.source.type, sha256: meta.source.sha256 };
}

export async function verifyRelease(transport: HostOpTransport, mode: RemoteMode, dir: string, version: string, source: HostOpSource,
  expected?: ExpectedReleaseFields): Promise<void> {
  if (!sameSource(await readHostOpReleaseSource(transport, mode, dir, version, expected), source)) throw new Error('host-op release provenance mismatch');
}

// Bind the login UID in the same command that launches ordinary-account bytes.
function withLoginUid(argv: string[], uid: string): string[] {
  if (!/^[1-9][0-9]{0,9}(?![\s\S])/.test(uid) || Number(uid) >= 0xffffffff) throw new Error('invalid ordinary host-op UID');
  return [argv[0]!, argv[1]!, '[ "$(/usr/bin/id -u)" = "$1" ] && [ "$(/usr/bin/id -ru)" = "$1" ] || exit 1\nshift\n' + argv[2],
    argv[3]!, uid, ...argv.slice(4)];
}

async function launch(transport: HostOpTransport, mode: RemoteMode, op: HostOpRequest, argv: string[],
  dir = hostOpPath(op.releaseDir, 'release directory'), uid?: string): Promise<void> {
  const invocation = buildHostOpLaunch(mode, argv);
  await verifyRelease(transport, mode, dir, posix.basename(dir), op.releaseSource);
  if (op.kind === 'rollback') await verifyRelease(transport, mode, posix.join(posix.dirname(dir), op.to), op.to, op.targetSource);
  const result = await transport.exec(mode === 'linux-user' && uid ? withLoginUid(invocation.argv, uid) : invocation.argv, null);
  if (result.code !== 0) throw new Error(`Detached host-op launch exited with ${result.code}; check the operation log.`);
}

export interface HostOpState {
  v: 1; id: string; kind: StateKind; cmd: string[]; pid: number; pidStart: string; bootId: string; attempt: number;
  phase: 'running' | 'rolling-back' | 'stuck'; step: string; client: string;
  source?: HostOpSource; from?: string; to?: string;
  request?: 'force' | 'cancel'; requestsClosed?: true;
}

type Terminal = 'committed' | 'rolled-back' | 'failed';
export type HostOpEvent = { t: string; attempt: number; step: string; detail?: string; code?: string } &
  ({ ev: 'start' | 'skip' | 'done' | 'wait' | 'fail' } | { ev: Terminal });
type TerminalEvent = Extract<HostOpEvent, { ev: Terminal }>;
const terminal = (e: HostOpEvent): e is TerminalEvent => e.ev === 'committed' || e.ev === 'rolled-back' || e.ev === 'failed';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ticks = /^\d{1,24}$/;
const integer = (value: unknown, min: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const matching = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value) && !value.endsWith('\n');

function record(text: string, label: string): Record<string, unknown> {
  try {
    const x: unknown = JSON.parse(text);
    if (x && typeof x === 'object' && !Array.isArray(x)) return x as Record<string, unknown>;
  } catch { /* rejected below */ }
  throw new Error(`invalid host-op ${label}`);
}

export function parseHostOpState(text: string): HostOpState {
  const { v, id, kind, cmd, pid, pidStart, bootId, attempt, phase, step, client, source, from, to, request, requestsClosed } = record(text, 'state');
  if (v !== 1 || !isHostOpId(id) || !stateKind(kind) || !Array.isArray(cmd) || cmd.length === 0 ||
      cmd.some(arg => typeof arg !== 'string' || arg.includes('\0')) || !integer(pid, 1) || pid > 0x7fffffff ||
      !matching(pidStart, ticks) || !matching(bootId, uuid) || !integer(attempt, 1) ||
      (phase !== 'running' && phase !== 'rolling-back' && phase !== 'stuck') || typeof step !== 'string' || typeof client !== 'string' ||
      (source !== undefined && !isHostOpSource(source)) || (from !== undefined && typeof from !== 'string') ||
      (to !== undefined && typeof to !== 'string') || (request !== undefined && request !== 'force' && request !== 'cancel') ||
      (requestsClosed !== undefined && requestsClosed !== true)) {
    throw new Error('invalid host-op state');
  }
  return { v, id, kind, cmd, pid, pidStart, bootId, attempt, phase, step, client, source, from, to,
    ...(request && { request }), ...(requestsClosed && { requestsClosed }) };
}

export function parseHostOpEvents(text: string): HostOpEvent[] {
  return text.split('\n').slice(0, -1).map(line => {
    const { t, attempt, step, ev, detail, code } = record(line, 'event');
    if (typeof t !== 'string' || !integer(attempt, 0) || typeof step !== 'string' ||
        (ev !== 'start' && ev !== 'skip' && ev !== 'done' && ev !== 'wait' && ev !== 'fail' &&
          ev !== 'committed' && ev !== 'rolled-back' && ev !== 'failed') ||
        (detail !== undefined && typeof detail !== 'string') || (code !== undefined && typeof code !== 'string')) {
      throw new Error('invalid host-op event');
    }
    return { t, attempt, step, ev, ...(detail !== undefined && { detail }), ...(code !== undefined && { code }) };
  });
}

export type HostOpFiles = { stateJson: string | null; eventJsonl: string };
export type HostOpRecovery = { id: string; attempt: number; step: string; attempts: number };
export type HostOpResume = { status: 'resume'; argv: string[]; recovery: HostOpRecovery; state: HostOpState; events: HostOpEvent[] };
export type HostOpInspection =
  | { status: 'terminal'; event: TerminalEvent; events: HostOpEvent[] }
  | { status: 'waiting'; events: HostOpEvent[] }
  | { status: 'busy' | 'stuck' | 'running' | 'pid-unknown' | 'command-mismatch' | 'retry-limit'; state: HostOpState; events: HostOpEvent[] }
  | HostOpResume;

const readOptional = `if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 44; fi
[ ! -L "$1" ] && [ -f "$1" ] || exit 1
if [ "\${2-}" = root ]; then
  [ "$(stat -c %u -- "$1")" = 0 ] || exit 1
  mode=$(stat -c %a -- "$1") || exit 1
  [ "$((0$mode & 022))" -eq 0 ] || exit 1
fi
exec cat -- "$1"`;

async function readHostOpFile(transport: HostOpTransport, path: string, owner?: 'root'): Promise<string | null> {
  const r = await transport.exec(['sh', '-c', readOptional, 'hostop-read', path, ...(owner ? [owner] : [])], null);
  if (r.code === 44 && r.stdout === '' && r.stderr === '') return null;
  if (r.code !== 0 || r.stderr !== '') throw new Error('could not read host-op files');
  return r.stdout;
}

const idleRootState = `set -eu
path=$1
while :; do
  [ ! -L "$path" ] && [ -d "$path" ] && [ "$(stat -c %u -- "$path")" = 0 ] || exit 1
  mode=$(stat -c %a -- "$path") || exit 1
  [ "$((0$mode & 022))" -eq 0 ] || exit 1
  [ "$path" != / ] || break
  path=\${path%/*}; path=\${path:-/}
done
for marker in hold host-op.json; do
  [ ! -e "$1/$marker" ] && [ ! -L "$1/$marker" ] || exit 1
done
if [ -e "$1/ops" ] || [ -L "$1/ops" ]; then
  [ ! -L "$1/ops" ] && [ -d "$1/ops" ] && [ "$(stat -c %u -- "$1/ops")" = 0 ] || exit 1
  mode=$(stat -c %a -- "$1/ops") || exit 1
  [ "$((0$mode & 022))" -eq 0 ] || exit 1
fi`;

/** Read-only snapshot, not a reservation. A terminal event does not make an active record idle. */
export async function readIdleRootHistory(transport: HostOpTransport, candidate?: { version: string; source: HostOpSource }): Promise<string> {
  const requireIdle = async () => {
    const r = await transport.exec(['/bin/sh', '-c', idleRootState, 'hostop-idle-root', rootHostDir], null);
    if (r.code !== 0 || r.stdout || r.stderr) throw new Error('native host operation state is busy or uncertain');
  };
  await requireIdle();
  const path = posix.join(rootHostDir, 'host-op.last.json');
  const history = await readHostOpFile(transport, path, 'root');
  if (history !== null) {
    const last = parseHostOpState(history);
    const events = await readHostOpFile(transport, posix.join(rootHostDir, 'ops', `${last.id}.jsonl`), 'root');
    const outcome = events?.endsWith('\n') ? parseHostOpEvents(events).at(-1) : undefined;
    if (!outcome || !terminal(outcome) || outcome.attempt !== last.attempt) throw new Error('native host operation outcome is uncertain');
    if (candidate && last.kind === 'upgrade' && outcome.ev === 'rolled-back' && last.to === candidate.version && sameSource(last.source, candidate.source)) {
      throw new Error('this native release was rolled back; use the manual upgrade flow');
    }
  }
  if (await readHostOpFile(transport, path, 'root') !== history) throw new Error('native host operation history changed');
  await requireIdle();
  return history ?? '';
}

export async function readHostOpFiles(transport: HostOpTransport, hostDir: string, id: string): Promise<HostOpFiles> {
  const dir = hostOpPath(hostDir, 'host state directory');
  checkHostOpId(id);
  const stateJson = await readHostOpFile(transport, posix.join(dir, 'host-op.json'));
  const eventJsonl = await readHostOpFile(transport, posix.join(dir, 'ops', `${id}.jsonl`)) ?? '';
  return { stateJson, eventJsonl };
}

/** A first install can be observed after a lost delivery, but its event file alone cannot attest to provenance. */
export async function inspectOrdinaryInstall(transport: HostOpTransport, hostDir: string, op: Extract<HostOpRequest, { kind: 'install' }>): Promise<HostOpInspection> {
  const dir = hostOpPath(hostDir, 'host state directory');
  const files = await readHostOpFiles(transport, dir, op.id);
  const active = files.stateJson === null ? null : parseHostOpState(files.stateJson);
  const argv = buildHostOpArgv(op);
  if (active?.id === op.id) {
    if (!matchesIntent(active, op, argv) || active.from !== undefined) return { status: 'command-mismatch', state: active, events: [] };
    const inspection = await inspectHostOp(transport, op, files);
    return { ...inspection, events: inspection.events.filter(event => event.attempt === active.attempt) };
  }
  const archived = await readHostOpFile(transport, posix.join(dir, 'host-op.last.json'));
  const state = archived === null ? null : parseHostOpState(archived);
  if (state?.id !== op.id) return active ? { status: 'busy', state: active, events: [] } : { status: 'waiting', events: [] };
  if (!matchesIntent(state, op, argv) || state.from !== undefined) return { status: 'command-mismatch', state, events: [] };
  const snapshot = inspectSnapshot(op, argv, { ...files, stateJson: archived });
  return snapshot.status === 'terminal' ? { ...snapshot, events: snapshot.events.filter(event => event.attempt === state.attempt) } :
    { status: 'waiting', events: [] };
}

const procIdentity = `cat /proc/sys/kernel/random/boot_id || exit 1
if stat=$(cat -- "/proc/$1/stat" 2>/dev/null); then
  printf '%s\\n' "$stat"
else
  # A hidden proc entry can still belong to a live owner.
  error=$(LC_ALL=C /usr/bin/kill -0 "$1" 2>&1) && exit 1
  case "$error" in
    *": ($1): No such process") ;;
    *) exit 1 ;;
  esac
  printf 'absent\\n'
fi`;

async function probe(transport: HostOpTransport, state: HostOpState): Promise<'alive' | 'dead' | 'unknown'> {
  const r = await transport.exec(['sh', '-c', procIdentity, 'hostop-pid', String(state.pid)], null);
  if (r.code !== 0 || r.stderr !== '') return 'unknown';
  const lines = /^([^\n]+)\n([\s\S]+)\n$/.exec(r.stdout);
  if (!lines || !matching(lines[1], uuid)) return 'unknown';
  if (lines[1] !== state.bootId || lines[2] === 'absent') return 'dead';
  const stat = lines[2];
  if (!stat.startsWith(`${state.pid} (`) || stat.lastIndexOf(') ') < 0) return 'unknown';
  // comm is parenthesized but can itself contain spaces, newlines and parentheses.
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
  if (!matching(fields[0], /^[A-Za-z]$/) || !matching(fields[19], ticks)) return 'unknown';
  return fields[19] === state.pidStart && !/^[ZXx]$/.test(fields[0]) ? 'alive' : 'dead';
}

function sameCommand(recorded: readonly string[], canonical: readonly string[]): boolean {
  return recorded.length === canonical.length && canonical.every((arg, i) => recorded[i] === arg);
}

function matchesIntent(state: HostOpState, op: HostOpRequest, argv: readonly string[]): boolean {
  return state.id === op.id && state.kind === op.kind && state.client === op.client &&
    (op.kind === 'uninstall' ? state.from === op.from && state.to === undefined : state.to === op.to) &&
    sameSource(state.source, op.kind === 'rollback' ? op.targetSource : op.releaseSource) &&
    (op.kind !== 'rollback' || state.from === posix.basename(hostOpPath(op.releaseDir, 'release directory'))) &&
    sameCommand(state.cmd, argv);
}

function inspectSnapshot(op: HostOpRequest, argv: string[], files: HostOpFiles, observedAttempt = 0):
  HostOpInspection | { status: 'active'; state: HostOpState; events: HostOpEvent[] } {
  const events = parseHostOpEvents(files.eventJsonl);
  const last = events.at(-1);
  const outcome = last && terminal(last) && last.attempt >= observedAttempt ? last : undefined;
  const completed = outcome && outcome.ev !== 'failed';
  let state: HostOpState | null;
  try {
    state = files.stateJson === null ? null : parseHostOpState(files.stateJson);
  } catch (error) {
    // Commit and rollback can be visible before the active record is archived.
    if (op.kind !== 'uninstall' && completed) return { status: 'terminal', event: outcome, events };
    throw error;
  }
  if (state?.id !== op.id) {
    if (outcome) return { status: 'terminal', event: outcome, events };
    return state ? { status: 'busy', state, events } : { status: 'waiting', events };
  }
  if (last && last.attempt > state.attempt) return { status: 'waiting', events };
  const matches = matchesIntent(state, op, argv);
  if (op.kind === 'uninstall' && !matches) return { status: 'command-mismatch', state, events };
  if (outcome?.attempt === state.attempt && (state.phase !== 'stuck' || (op.kind !== 'uninstall' && completed))) {
    return matches ? { status: 'terminal', event: outcome, events } : { status: 'command-mismatch', state, events };
  }
  if (state.phase === 'stuck') return { status: 'stuck', state, events };
  if (!matches) return { status: 'command-mismatch', state, events };
  return { status: 'active', state, events };
}

export async function inspectHostOp(transport: HostOpTransport, op: HostOpRequest, files: HostOpFiles,
  recovery?: HostOpRecovery, reread?: () => Promise<HostOpFiles>, retryStuck = false): Promise<HostOpInspection> {
  const argv = buildHostOpArgv(op, retryStuck && op.kind === 'uninstall');
  const inspect = (snapshot: HostOpFiles, attempt = 0) => {
    const view = inspectSnapshot(op, argv, snapshot, attempt);
    if (retryStuck && op.kind === 'uninstall' && view.status === 'terminal' && view.event.ev === 'committed' && snapshot.stateJson) {
      const state = parseHostOpState(snapshot.stateJson);
      if (state.step === 'ordinary-cleanup' && matchesIntent(state, op, argv)) return { status: 'active' as const, state, events: view.events };
    }
    return retryStuck && view.status === 'stuck' && matchesIntent(view.state, op, argv) ? { ...view, status: 'active' as const } : view;
  };
  const initial = inspect(files);
  if (initial.status !== 'active') return initial;
  let { events } = initial;
  const { state } = initial;
  const owner = await probe(transport, state);
  if (owner === 'alive') return { status: 'running', state, events };
  if (owner === 'unknown') return { status: 'pid-unknown', state, events };
  if (reread) {
    // The old owner can append its terminal just before exiting, or a new owner may have claimed the lock.
    const fresh = await reread();
    const latest = inspect(fresh, state.attempt);
    if (latest.status !== 'active') return latest;
    events = latest.events;
    if (fresh.stateJson !== files.stateJson || fresh.eventJsonl !== files.eventJsonl) return { status: 'waiting', events };
  }
  const count = recovery?.id === op.id && recovery.step === state.step && recovery.attempt === state.attempt ? recovery.attempts : 0;
  if (count >= 3) return { status: 'retry-limit', state, events };
  return { status: 'resume', state, events, argv: [...argv, '--resume'],
    recovery: { id: op.id, attempt: state.attempt, step: state.step, attempts: count + 1 } };
}

export async function pollHostOp(transport: HostOpTransport, hostDir: string, op: HostOpRequest,
  recovery?: HostOpRecovery, retryStuck = false): Promise<HostOpInspection> {
  const read = async () => {
    const files = await readHostOpFiles(transport, hostDir, op.id);
    if (retryStuck && op.kind === 'uninstall' && (!files.stateJson || parseHostOpState(files.stateJson).id !== op.id)) {
      const event = parseHostOpEvents(files.eventJsonl).at(-1);
      if (event?.ev === 'committed') {
        const last = await readHostOpFile(transport, posix.join(hostDir, 'host-op.last.json'));
        const state = last && parseHostOpState(last);
        if (!state || !matchesIntent(state, op, buildHostOpArgv(op, true)) || state.step !== 'ordinary-cleanup' ||
            event.attempt !== state.attempt) throw new Error('unconfirmed ordinary uninstall');
      }
    }
    return files;
  };
  return inspectHostOp(transport, op, await read(), recovery, read, retryStuck);
}

export async function resumeHostOp(transport: HostOpTransport, mode: RemoteMode, op: HostOpRequest, decision: HostOpResume, uid?: string): Promise<void> {
  const canonical = buildHostOpArgv(op);
  const argv = [...canonical, '--resume'];
  if (decision.status !== 'resume' || (decision.state.phase === 'stuck' && !(mode === 'linux-user' && uid &&
      (op.kind === 'upgrade' || op.kind === 'rollback'))) || !matchesIntent(decision.state, op, canonical) ||
      !sameCommand(decision.argv, argv)) {
    throw new Error('invalid host-op resume decision');
  }
  if (op.kind === 'uninstall') {
    if (mode !== 'linux-root' || !await isRootHostOpAccount(transport)) throw new Error('uninstall requires direct root SSH');
    const fresh = await pollHostOp(transport, rootHostDir, op);
    if (fresh.status !== 'resume' || fresh.state.attempt !== decision.state.attempt || fresh.state.step !== decision.state.step ||
        fresh.state.pid !== decision.state.pid || fresh.state.pidStart !== decision.state.pidStart || fresh.state.bootId !== decision.state.bootId) {
      throw new Error('uninstall no longer matches the recovery decision');
    }
    const { original, retired } = await rootInstallSlots(transport);
    if (original && !retired) return launch(transport, mode, op, argv);
    if (!original && retired && fresh.state.step === 'retire-installation') {
      const dir = `${retiredInstall}/releases/${op.from}`;
      return launch(transport, mode, op, [`${dir}/runtime/bin/node`, `${dir}/hostop/hostop.mjs`, ...argv.slice(2)], dir);
    }
    throw new Error('uninstall recovery cannot establish the installation location');
  }
  // The snapshot is advisory: only claimHostOp on the host can authorize execution.
  await launch(transport, mode, op, argv, undefined, uid);
}

export async function isRootHostOpAccount(transport: HostOpTransport): Promise<boolean> {
  const r = await transport.exec(['id', '-u'], null);
  return r.code === 0 && !r.stderr && r.stdout.trim() === '0';
}

export async function rootInstallSlots(transport: HostOpTransport): Promise<{ original: boolean; retired: boolean }> {
  const r = await transport.exec(['find', '/opt', '-maxdepth', '1', '(', '-name', posix.basename(rootInstall), '-o',
    '-name', posix.basename(retiredInstall), ')', '-printf', '%f\\n'], null);
  const names = r.stdout.trim().split('\n').filter(Boolean);
  if (r.code !== 0 || r.stderr || names.some(name => name !== posix.basename(rootInstall) && name !== posix.basename(retiredInstall))) {
    throw new Error('could not establish root installation location');
  }
  return { original: names.includes(posix.basename(rootInstall)), retired: names.includes(posix.basename(retiredInstall)) };
}

type Request = 'force' | 'cancel';
export interface HostOpRequestWriter {
  request(hostDir: string, id: string, attempt: number, request: Request): Promise<boolean>;
}

export async function requestHostOp(writer: HostOpRequestWriter, hostDir: string,
  owner: Pick<HostOpState, 'id' | 'attempt'>, request: Request): Promise<boolean> {
  const dir = hostOpPath(hostDir, 'host state directory');
  checkHostOpId(owner.id);
  if (!integer(owner.attempt, 1) || (request !== 'force' && request !== 'cancel')) throw new Error('invalid host-op request');
  // This must be the host's atomic request API, not a read/modify/rename of the owner file.
  return writer.request(dir, owner.id, owner.attempt, request);
}
