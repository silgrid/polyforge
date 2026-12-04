import { constants, fstatSync, openSync, readFileSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { count, readCellConfig } from './cells.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import type { Pf } from './pf-run.ts';
import { askSupervisor, bundleBootstrap, bundleSupervised, hostRoute, stationLauncher } from './supervisor.ts';

// The host's built-in AIHub (polyforge#286 P1): `pf aihub` run by the Bundle bootstrap's supervisor as its third
// component, on 127.0.0.1:8420 inside the container, pf's `default` Cell (cli.toml's root table, server
// http://localhost:8420). The supervisor (stage 1, workstation/launcher/hub.mjs) owns it: start, stop, snapshots, migrations,
// its identity and <state>/aihub/state.json, the one file it writes; this station only reads that file and asks the
// supervisor over its control socket (`{command:'aihub', action:'status'|'start'|'stop'}`). GET /api/host/aihub reports
// it, POST {action:'start'|'stop'} changes it; both have /api/host/update's gates (a host login cookie — step agents
// never hold one — an explicit workstation Origin for the POST, admitted as a write, only under the Bundle bootstrap).
//
// The default Cell's identity (defaultCellIdentity) is shared by settings-service.ts, projects.ts and workspaces.ts:
// `builtin` the built-in AIHub (state.json records its identity and the default Cell still names localhost:8420),
// `placeholder` pf's unset default (no identity, no key, localhost:8420: nothing listens there), `foreign` a default Cell
// the owner pointed at another AIHub by hand (shown as before; the built-in AIHub refuses to start).
//
// A launcher from before the built-in AIHub (dev.22–24 images: no PF_STATION_LAUNCHER, CONTRACT §I6.1) answers every
// aihub command with `invalid-command`: the route reports that host as unsupported with reason `launcher-outdated` and
// refuses a start with that code, as /api/host/remote does, instead of a state it cannot know. Under the two-stage
// launcher stage 1 always knows aihub, so the same answer stays a fault (`unknown`).

export const hostAihubRoute = '/api/host/aihub';
export type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
export type DefaultCellIdentity = 'builtin' | 'placeholder' | 'foreign';
/** The built-in AIHub's administrator, as state.json and the supervisor record it (never its key). */
export type AihubAdmin = { userId: string; displayName: string; login?: string };
/** <state>/aihub/state.json as this station reads it: the supervisor's switch and identity record. */
type BuiltinRecord = { enabled: boolean; identity?: AihubAdmin & { createdAt?: string } };
export type AihubSnapshot = { name: string; createdAt?: string; kind?: 'upgrade' | 'enable'; from?: string; to?: string };
export type AihubUsage = { dataBytes?: number; snapshotBytes?: number; measuredAt?: string };
/**
 * A store the supervisor moved aside, never deleted (<state>/aihub/quarantine/<name>): when a revert or a failed upgrade
 * restored a snapshot (launcher/hub.mjs listQuarantine). `createdAt` is the UTC time its name starts with.
 */
export type AihubQuarantine = { name: string; createdAt?: string };
/** The supervisor's status of the built-in AIHub (launcher/hub.mjs). */
type AihubStatus = {
  enabled: boolean; state: AihubState; reason?: string; admin?: AihubAdmin; address?: string;
  usage?: AihubUsage; snapshots: AihubSnapshot[];
  /** Present only when there is at least one. */
  quarantine?: AihubQuarantine[];
  /** The hub log's last lines, sent while it failed. */
  log?: string[];
};
/** GET /api/host/aihub. */
export type HostAihubView = {
  /** Whether this station runs under the Bundle bootstrap: without it there is no built-in AIHub to start. */
  supported: boolean;
  /** The default Cell's identity; absent when pf's view of it could not be read. */
  identity?: DefaultCellIdentity;
  /** Where a `foreign` default Cell points. */
  defaultServer?: string;
  enabled: boolean;
  /** `unknown`: the supervisor did not answer (`reason` says why). */
  state: AihubState | 'unknown';
  reason?: string;
  admin?: AihubAdmin;
  address?: string;
  /** Where the hub's data lives on the machine that runs the container (PF_STATION_STATE_HOST/aihub/data); null unknown. */
  dataPath: string | null;
  usage?: AihubUsage;
  snapshots: AihubSnapshot[];
  /** The stores moved aside (oldest first, the newest 20), only when there is at least one: 设置 → AIHub says where they went. */
  quarantine?: AihubQuarantine[];
  log?: string[];
  /** A start or stop this station still waits on (it answered 202). */
  pending?: 'start' | 'stop';
  /** How the last start or stop that outlived its request ended, when the supervisor refused it. */
  refused?: AihubRefusal;
};
export type AihubRefusal = { action: 'start' | 'stop'; code: string; running?: number; pending?: number };
/** The default Cell as projects.ts and workspaces.ts see it: its identity and, for the built-in AIHub, its state. */
export type DefaultCell = { identity?: DefaultCellIdentity; state: AihubState | 'unknown' | 'unsupported' };

const states = new Set<AihubState>(['running', 'starting', 'stopped', 'failed', 'disabled']);
const reasonPattern = /^[a-z][a-z0-9-]{0,63}$/;
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const snapshotPattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/;
/** A quarantine entry's name: the launcher's `<UTC>-before-<snapshot>` or a snapshot's name (hub.mjs allows 200). */
const quarantinePattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,199}$/;
const versionPattern = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const maxRecordBytes = 64 * 1024;
const maxLogLines = 50;
const maxSnapshots = 20;
const maxQuarantine = 20;
/** How long a POST waits for the supervisor's answer before it answers 202 and the page polls (the socket call goes on). */
const answerWaitMs = 20_000;
/** The supervisor bounds a start at 120 s and a stop at 20 s; the socket gets a little more. */
const actionTimeoutMs = { start: 150_000, stop: 40_000 } as const;
const statusTimeoutMs = 5_000;
const cacheMs = 1_000;

function line(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) return;
  return value.trim() || undefined;
}

function adminOf(value: unknown): AihubAdmin | undefined {
  const doc = record(value);
  const userId = doc?.userId;
  const displayName = line(doc?.displayName, 128);
  if (typeof userId !== 'string' || !userIdPattern.test(userId) || !displayName) return;
  const login = line(doc?.login, 64);
  return { userId, displayName, ...(login ? { login } : {}) };
}

/** <state>/aihub/state.json, read only (the supervisor writes it); undefined when absent or unreadable. */
export function readBuiltinRecord(state: string | undefined): BuiltinRecord | undefined {
  if (!state) return;
  let fd: number;
  try { fd = openSync(join(state, 'aihub', 'state.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxRecordBytes) return;
    const doc = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))));
    if (!doc) return;
    const admin = adminOf(doc.identity);
    const createdAt = line(record(doc.identity)?.createdAt, 64);
    return { enabled: doc.enabled === true, ...(admin ? { identity: { ...admin, ...(createdAt ? { createdAt } : {}) } } : {}) };
  } catch { return; } finally { closeSync(fd); }
}

/** Whether a Cell server is the built-in AIHub's address (http://localhost:8420, with or without the root slash). */
export function isBuiltinServer(server: string): boolean {
  try {
    const url = new URL(server);
    return url.protocol === 'http:' && url.hostname === 'localhost' && url.port === '8420' && url.pathname === '/' &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

/**
 * What decides the default Cell's identity, from `pf --profile default --json config list` (`config`) and, failing its
 * `server` row, the registry's server for it: `apiKey` whether the Cell file sets a key (undefined: not reported).
 */
export function defaultCellFacts(config: Data | undefined, registryServer?: string): { apiKey?: boolean; server?: string } {
  const items = Array.isArray(config?.items) ? config.items.map(record) : [];
  const key = items.find(item => item?.key === 'api_key');
  const server = items.find(item => item?.key === 'server')?.value;
  return { ...(key ? { apiKey: key.set === true } : {}),
    ...(typeof server === 'string' && server ? { server } : registryServer ? { server: registryServer } : {}) };
}

/**
 * The default Cell's identity: `builtin` when state.json records the built-in AIHub's identity and the Cell still names
 * localhost:8420; `placeholder` when nothing is recorded, the Cell file sets no key and names localhost:8420 (or nothing);
 * `foreign` otherwise. Undefined when there is no evidence either way (no record and pf did not report the key).
 */
export function defaultCellIdentity(record: BuiltinRecord | undefined, { apiKey, server }: { apiKey?: boolean; server?: string }):
  DefaultCellIdentity | undefined {
  const local = server === undefined || isBuiltinServer(server);
  if (record?.identity) return local ? 'builtin' : 'foreign';
  if (!local || apiKey === true) return 'foreign';
  return apiKey === false ? 'placeholder' : undefined;
}

function snapshotOf(value: unknown): AihubSnapshot | undefined {
  const doc = record(value);
  const name = doc?.name;
  if (typeof name !== 'string' || !snapshotPattern.test(name)) return;
  const createdAt = line(doc?.createdAt, 64);
  const from = typeof doc?.from === 'string' && versionPattern.test(doc.from) ? doc.from : undefined;
  const to = typeof doc?.to === 'string' && versionPattern.test(doc.to) ? doc.to : undefined;
  const kind = doc?.kind === 'upgrade' || doc?.kind === 'enable' ? doc.kind : undefined;
  return { name, ...(createdAt ? { createdAt } : {}), ...(kind ? { kind } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function quarantineOf(value: unknown): AihubQuarantine | undefined {
  const doc = record(value);
  const name = doc?.name;
  if (typeof name !== 'string' || !quarantinePattern.test(name)) return;
  const createdAt = line(doc?.createdAt, 64);
  return { name, ...(createdAt ? { createdAt } : {}) };
}

/** The supervisor's status, checked field by field; undefined when it is not one. */
export function statusFrom(value: unknown): AihubStatus | undefined {
  const doc = record(value);
  const state = doc?.state;
  if (!doc || typeof state !== 'string' || !states.has(state as AihubState)) return;
  const reason = typeof doc.reason === 'string' && reasonPattern.test(doc.reason) ? doc.reason : undefined;
  const admin = adminOf(doc.admin);
  const address = typeof doc.address === 'string' && /^[0-9A-Za-z.:[\]-]{1,64}$/.test(doc.address) ? doc.address : undefined;
  const usageDoc = record(doc.usage);
  const usage = usageDoc && {
    ...(count(usageDoc.dataBytes) !== undefined ? { dataBytes: count(usageDoc.dataBytes) } : {}),
    ...(count(usageDoc.snapshotBytes) !== undefined ? { snapshotBytes: count(usageDoc.snapshotBytes) } : {}),
    ...(line(usageDoc.measuredAt, 64) ? { measuredAt: line(usageDoc.measuredAt, 64) } : {}),
  };
  const snapshots = Array.isArray(doc.snapshots) ? doc.snapshots.flatMap(item => snapshotOf(item) ?? []).slice(0, maxSnapshots) : [];
  const quarantine = Array.isArray(doc.quarantine) ? doc.quarantine.flatMap(item => quarantineOf(item) ?? []).slice(-maxQuarantine) : [];
  // Printable text only: the log is the hub's own output.
  const log = Array.isArray(doc.log) ? doc.log.flatMap(item => typeof item === 'string'
    ? [item.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)] : []).filter(Boolean).slice(-maxLogLines) : undefined;
  return { enabled: doc.enabled === true, state: state as AihubState, ...(reason ? { reason } : {}), ...(admin ? { admin } : {}),
    ...(address ? { address } : {}), ...(usage && Object.keys(usage).length ? { usage } : {}), snapshots,
    ...(quarantine.length ? { quarantine } : {}), ...(log?.length ? { log } : {}) };
}

const actionText = { start: '启动', stop: '停止' } as const;

/** The supervisor's refusal of a start or stop, in the owner's words; the code rides along for the page's own sentence. */
function refusal(action: 'start' | 'stop', answer: Data): HttpError {
  const code = typeof answer.error === 'string' && reasonPattern.test(answer.error) ? answer.error : 'operation-failed';
  const running = count(answer.running);
  const pending = count(answer.pending);
  const counts = { ...(running !== undefined ? { running } : {}), ...(pending !== undefined ? { pending } : {}) };
  const message = code === 'aihub-busy'
    ? `内置 AIHub 还有 ${running ?? 0} 个运行中、${pending ?? 0} 个待办的工单，停止会打断它们。请等它们结束后再停止。`
    : code === 'operation-in-progress' ? '主机正在进行另一项启停或更新，请稍后再试。'
    : code === 'launcher-outdated' ? '主机镜像太旧，不支持内置 AIHub。请先更新主机镜像。'
    : `内置 AIHub 未能${actionText[action]}（${code}）。`;
  return new HttpError(409, message, { code, ...counts });
}

export function createHostAihub({ state, pf, cwd, stateHost = null, bootstrap = bundleBootstrap, onChanged,
  answerWait = answerWaitMs, env = process.env }: {
  /** The station's state directory (PF_STATION_STATE), the bootstrap's too: components/control.sock, aihub/state.json. */
  state: string;
  /** The station's pf and where it runs: `pf --profile default config list` tells the default Cell's identity. */
  pf: Pf;
  cwd: string;
  /** PF_STATION_STATE_HOST: where the state directory lives on the machine that runs the container; null unknown. */
  stateHost?: string | null;
  /** The bootstrap whose presence marks a Bundle host; tests point it at a fake. */
  bootstrap?: string;
  /** Called after a start or stop ended, so the workspace index reads the Cells again. */
  onChanged?: () => void;
  /** How long a POST waits for the supervisor before it answers 202; tests shorten it. */
  answerWait?: number;
  /** Where PF_STATION_LAUNCHER comes from; tests pass their own. */
  env?: NodeJS.ProcessEnv;
}) {
  const socket = join(state, 'components', 'control.sock');
  const dataPath = stateHost ? `${stateHost.replace(/\/+$/, '')}/aihub/data` : null;
  /** The start or stop under way; `detached` once its request answered 202 and nobody waits for the answer. */
  let inflight: { action: 'start' | 'stop'; done: Promise<void>; detached: boolean } | undefined;
  let refused: AihubRefusal | undefined;
  let statusRead: { at: number; value: Promise<AihubStatus | { error: string }> } | undefined;
  let identityRead: { at: number; value: Promise<{ identity?: DefaultCellIdentity; server?: string }> } | undefined;

  const supervised = () => bundleSupervised(bootstrap, state);
  /** The supervisor's answer, its `invalid-command` from a launcher older than the built-in AIHub named so. */
  const named = (answer: Data): Data => answer.error === 'invalid-command' && !stationLauncher(env)
    ? { ...answer, error: 'launcher-outdated' } : answer;

  /** The supervisor's status, shared for a second; `{error}` with a fixed code when it did not answer one. */
  function status(fresh = false): Promise<AihubStatus | { error: string }> {
    if (!fresh && statusRead && performance.now() - statusRead.at < cacheMs) return statusRead.value;
    const value = askSupervisor(socket, { command: 'aihub', action: 'status' }, statusTimeoutMs).then(named).then(answer => {
      if (typeof answer.error === 'string') return { error: reasonPattern.test(answer.error) ? answer.error : 'operation-failed' };
      return statusFrom(answer.value) ?? { error: 'supervisor-response-invalid' };
    }, (error: Error) => ({ error: error.message }));
    statusRead = { at: performance.now(), value };
    return value;
  }

  /** The default Cell's identity from state.json and pf, shared for a second. */
  function identity(fresh = false) {
    if (!fresh && identityRead && performance.now() - identityRead.at < cacheMs) return identityRead.value;
    const value = readCellConfig(pf, cwd, 'default', fresh).then(result => {
      const facts = defaultCellFacts(result.kind === 'json' ? record(result.value) : undefined);
      const found = defaultCellIdentity(readBuiltinRecord(state), result.kind === 'json' ? facts : {});
      return { ...(found ? { identity: found } : {}), ...(found === 'foreign' && facts.server ? { server: facts.server } : {}) };
    });
    identityRead = { at: performance.now(), value };
    return value;
  }

  async function view(fresh = false): Promise<HostAihubView> {
    const supported = supervised();
    const [cell, current] = await Promise.all([identity(fresh), supported ? status(fresh) : undefined]);
    const base = { supported, ...(cell.identity ? { identity: cell.identity } : {}),
      ...(cell.server ? { defaultServer: cell.server } : {}), dataPath,
      ...(inflight ? { pending: inflight.action } : {}), ...(refused ? { refused } : {}) };
    if (!current) return { ...base, enabled: false, state: 'disabled', snapshots: [] };
    if ('error' in current && current.error === 'launcher-outdated') {
      return { ...base, supported: false, enabled: false, state: 'disabled', reason: current.error, snapshots: [] };
    }
    if ('error' in current) return { ...base, enabled: false, state: 'unknown', reason: current.error, snapshots: [] };
    return { ...base, ...current };
  }

  /** The default Cell for the project and workspace routes: its identity and, for the built-in AIHub, its state. */
  async function defaultCell(): Promise<DefaultCell> {
    const cell = await identity();
    if (cell.identity !== 'builtin') return { ...(cell.identity ? { identity: cell.identity } : {}), state: 'unsupported' };
    if (!supervised()) return { identity: 'builtin', state: 'unsupported' };
    const current = await status();
    if ('error' in current && current.error === 'launcher-outdated') return { identity: 'builtin', state: 'unsupported' };
    return { identity: 'builtin', state: 'error' in current ? 'unknown' : current.state };
  }

  /** Sends a start or stop: `call` the supervisor's answer, or the Error the socket call ended with. */
  function act(action: 'start' | 'stop') {
    refused = undefined;
    const call = askSupervisor(socket, { command: 'aihub', action }, actionTimeoutMs[action]).then(named, (error: Error) => error);
    const current: NonNullable<typeof inflight> = { action, detached: false, done: Promise.resolve() };
    current.done = call.then(answer => {
      // An answer nobody waits for any more: a refusal stays for the page's next read. A start still running at the
      // supervisor's bound (aihub-not-ready) goes on there; the status says so.
      if (current.detached && !(answer instanceof Error) && typeof answer.error === 'string' && answer.error !== 'aihub-not-ready') {
        const { extra } = refusal(action, answer);
        refused = { action, code: String(extra.code), ...(extra.running !== undefined ? { running: extra.running as number } : {}),
          ...(extra.pending !== undefined ? { pending: extra.pending as number } : {}) };
      }
    }).finally(() => {
      if (inflight === current) inflight = undefined;
      statusRead = undefined;
      identityRead = undefined;
      onChanged?.();
    });
    inflight = current;
    return { call, current };
  }

  /** GET and POST `{action:'start'|'stop'}` of /api/host/aihub. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostAihubRoute, 'built-in AIHub route', 256, { get: () => view(), async post(input, verify) {
    const { action } = input;
    if (Object.keys(input).length !== 1 || (action !== 'start' && action !== 'stop')) {
      throw new HttpError(400, 'Expected action start or stop.');
    }
    verify();
    if (!supervised()) {
      throw new HttpError(409, '此主机不由 Bundle 引导程序运行，不能在应用内启停内置 AIHub。', { code: 'not-supervised' });
    }
    if (inflight) {
      throw new HttpError(409, `内置 AIHub 正在${actionText[inflight.action]}，请等它结束。`, { code: 'operation-in-progress' });
    }
    if (action === 'start') {
      const cell = await identity(true);
      verify();
      if (cell.identity === 'foreign') {
        throw new HttpError(409, `默认连接已指向 ${cell.server ?? '另一个 AIHub'}，请先把它改成命名 AIHub，再启动内置 AIHub。`,
          { code: 'aihub-default-cell-taken', ...(cell.server ? { server: cell.server } : {}) });
      }
    }
    const { call, current } = act(action);
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([call, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), answerWait); })]);
    clearTimeout(timer);
    if (answer === undefined) current.detached = true;
    // An answer in time: the action has ended here too (its caches dropped) before the view below reads again.
    else await current.done;
    verify();
    if (answer === undefined || (!(answer instanceof Error) && answer.error === 'aihub-not-ready')) return [202, await view(true)];
    if (answer instanceof Error) {
      throw new HttpError(503, '无法连接主机的引导程序，请稍后刷新核对。', { code: answer.message });
    }
    if (typeof answer.error === 'string') throw refusal(action, answer);
    // The answer is the status after the action; the view reads it again with the identity.
    return [200, await view(true)];
  } });

  return { handle, view, defaultCell };
}
