import type { SshFailureCode } from '@polyforge/ui/kit/browser';
// Logging in to a server over SSH for the native host setup (remote-install-native.ts) and a shared AIHub's SSH login
// and upgrade (aihub-upgrade.ts). The page sends structured values only: every remote script is built here or in the
// modules it calls, from values checked again with the shared rules, so the page cannot run a command of its own. A
// session is a server this page logged in to; each request logs in again with the app key (the server's key must still
// be the remembered one). ssh2 loads on first use.
import { randomBytes } from 'node:crypto';
import type { App, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import { NATIVE_SETUP } from '../launcher/bridge.ts';
import { aihubAddress } from '../shared/aihub-upgrade.ts';
import type { AihubArch, AihubCheck, AihubSource, AihubUpgradeJob } from '../shared/aihub-upgrade.ts';
import { CLIENT_REMOTE_INSTALL } from '../shared/client-app-bridge.ts';
import { LAUNCHER_NATIVE_CHECK, NATIVE_REMOTE_IPC } from '../shared/native-remote-bridge.ts';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';
import { NativeClientError, nativeStart } from '../shared/native-remote.ts';
import type { NativeManage, NativePrepared, NativePreflight, NativeProgress, NativeRecoverOutcome, NativeRemote, NativeRemoteProgress } from '../shared/native-remote.ts';
import type { HostStartResult, HostStatus } from '@polyforge/host';
import type {
  SshAuth, SshFailure, SshHostKey, SshIdentity, SshResult, SshTarget, WorkstationId, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import {
  authorizedKeyCommand, parseRemoteMarker, parseSshTarget, remoteIssueFailure, ROOT_AUTHORIZED_KEYS, sshAuthIssue,
} from '../shared/workstation-install.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { isRecord, record } from '@polyforge/contract';
import { AihubUpgrader } from './aihub-upgrade.ts';
import { nativeIntentKey, nativeUIFlow } from './remote-install-native.ts';
import type { NativeDesktop } from './remote-install-native.ts';
import { LOCAL_ID } from './remote-workstations.ts';
import type { AppKey, SshStore } from './ssh-identity.ts';
import type { LoginAuth, LoginOptions, LoginResult, SshConnection } from './ssh-session.ts';

const { ssh: sshCopy } = WORKSTATION_COPY;

/** Every action the native bridge accepts (nativeAction's own check): the wizard and the manage window send the
 * same set whichever side of the bridge they sit on, so the launcher's whitelist is the list itself. */
const NATIVE_ACTIONS = ['check', 'start', 'poll', 'open', 'check-uninstall', 'uninstall', 'aihub', 'request', 'readdress',
  'station-log', 'resume-interrupted', 'abandon', 'status', 'start-host'] as const;

const maxSessions = 4;

/** After a password login: root only, then authorizedKeyCommand and the SELinux labels where there are any. */
export function authorizeScript(publicKey: string): string {
  const dir = ROOT_AUTHORIZED_KEYS.slice(0, ROOT_AUTHORIZED_KEYS.lastIndexOf('/'));
  return [
    'export LC_ALL=C',
    `[ "$(id -u)" = 0 ] || { printf '@pf\\terror\\tnot-root\\n'; exit 3; }`,
    `{ ${authorizedKeyCommand(publicKey)}; } || exit 1`,
    `if command -v restorecon >/dev/null 2>&1; then restorecon -R ${dir} || true; fi`,
    '',
  ].join('\n');
}

// ---- Sessions ----

type SavedHost = { id: WorkstationId; name: string; origin: string };

export type RemoteInstallDeps = {
  userData: string;
  saved(): readonly SavedHost[];
  /** main/index.ts addHost: checks, signs in, saves and opens (the calling page is detached and kept). */
  addHost(input: { name: string; origin: string; key: string; cert?: string }): Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** Same origin or a named saved host: update that row's key and pinned certificate, then open it. */
  replaceHost(input: { id: WorkstationId; origin: string; key: string; cert?: string }): Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** After a readdress committed on the saved host `id`: main updates its record (origin, pinned certificate) and page. */
  readdressed?(id: WorkstationId, record: { origin: string; cert?: string }): Promise<void>;
  /** The channel's newest shared AIHub for an arch (aihub-source.ts), for its 「升级…」; null for none, throws when unreadable. */
  aihubSource?(arch: AihubArch): Promise<AihubSource | null>;
  /** A shared AIHub's upgrade job changed (null: dismissed); for every host page. */
  notifyAihubUpgrade?(aihub: string, job: AihubUpgradeJob | null): void;
  login?: LoginOptions;
  native?: NativeDesktop;
  /** The update card of this Mac's own host page, which has no SSH login (darwin-host-app.ts); undefined without a local host. */
  localUpdate?(...args: Parameters<NativeRemoteBridge['update']>): Promise<Awaited<ReturnType<NativeRemoteBridge['update']>> | undefined>;
};

/** After the session's open succeeds: update or add the saved row, then bind the row's SSH target. A saved id only
 * updates its row when the origin matches; otherwise a row already at the origin is updated or a new row is added,
 * leaving the saved id's row alone. A refusal leaves the saved row and its target untouched. */
export async function bindOpenedHost(input: {
  saved(): readonly { id: WorkstationId; name: string; origin: string }[];
  addHost: RemoteInstallDeps['addHost'];
  replaceHost: RemoteInstallDeps['replaceHost'];
  saveTarget(id: WorkstationId, target: SshTarget): Promise<void>;
  live(): boolean;
  target: SshTarget;
  origin: string;
  name: string;
  key: string;
  cert?: string;
  savedId?: string;
}): Promise<void> {
  if (!input.live()) throw new NativeClientError('SSH 会话已关闭。');
  const rows = input.saved();
  const named = input.savedId !== undefined ? rows.find(row => row.id === input.savedId) : undefined;
  const target = named && named.origin === input.origin ? named : rows.find(row => row.origin === input.origin);
  if (target) {
    const updated = await input.replaceHost({ id: target.id, origin: input.origin, key: input.key,
      ...(input.cert !== undefined && { cert: input.cert }) });
    if (!updated.ok) throw new NativeClientError(updated.message || WORKSTATION_COPY.manage.failed);
    await input.saveTarget(target.id, input.target);
  } else {
    const added = await input.addHost({ name: input.name, origin: input.origin, key: input.key,
      ...(input.cert !== undefined && { cert: input.cert }) });
    if (!added.ok) throw new NativeClientError(added.message || WORKSTATION_COPY.manage.failed);
    await input.saveTarget(added.id, input.target);
  }
}

type LoginSlot = {
  /** Reused while alive across this window's requests; close() ends it. */
  connection?: SshConnection;
  hostKey?: SshHostKey;
  /** The login in flight for this slot, shared by concurrent requests. */
  login?: Promise<{ ok: true; connection: SshConnection; hostKey: SshHostKey } | SshFailure>;
};
type Session = LoginSlot & {
  id: string;
  owner: number;
  target: SshTarget;
  hostKey: SshHostKey;
  busy: boolean;
  /** The request in flight: close() aborts it, which drops its login or connection at once. */
  abort?: AbortController;
};
type SavedCheck = LoginSlot & { owner: number; hostId: WorkstationId };

/** A page's own id for a login still running (connect's `attempt`): what close() abandons before there is a session. */
const attemptId = /^[A-Za-z0-9_-]{16,64}$/;

const failure = (code: SshFailureCode, extra: Partial<SshFailure> = {}): SshFailure => ({ ok: false, code, message: sshCopy.fail[code], ...extra });

/** 原生主机操作失败：按错误类型给准确句子，并把原始错误和上下文写进主进程日志。 */
export function nativeFailure(error: unknown, context: string): SshFailure {
  console.error(`Native host operation failed (${context}):`, error);
  const copy = WORKSTATION_COPY.install.nativeError;
  if (isRecord(error) && error.intentWritten === true) {
    return failure('remote-failed', { message: '原生主机操作未收到确认；请重新连接并查看进度。' });
  }
  if (error instanceof NativeClientError) {
    if (error.code !== undefined) return failure('remote-failed', { message: copy[error.code]! });
    return failure('remote-failed', { message: error.message, ...(error.reason !== undefined && { reason: error.reason }) });
  }
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  return Object.hasOwn(copy, code) ? failure('remote-failed', { message: copy[code]! }) : failure('remote-failed');
}
const newId = () => randomBytes(8).toString('hex');
/** `signal` aborting drops `connection` at once; nothing once the connection has ended. */
function dropOnAbort(signal: AbortSignal, connection: SshConnection) {
  const drop = () => connection.destroy();
  signal.addEventListener('abort', drop, { once: true });
  void connection.closed.then(() => signal.removeEventListener('abort', drop));
}


export class RemoteInstaller {
  private readonly sessions = new Map<string, Session>();
  private readonly savedChecks = new Map<string, SavedCheck>();
  private readonly hostStarts = new Map<string, Promise<HostStartResult>>();
  private readonly upgradeResults = new Map<string, NativeProgress>();
  /** Logins still running, by the page's attempt id. */
  private readonly attempts = new Map<string, { owner: number; abort: AbortController }>();
  private store?: Promise<SshStore>;
  private readonly deps: RemoteInstallDeps;
  private readonly aihub: AihubUpgrader;

  constructor(deps: RemoteInstallDeps) {
    this.deps = deps;
    this.aihub = new AihubUpgrader({
      target: async aihub => (await (await this.sshStore()).aihubTargets())[aihub],
      login: target => this.appKeyLogin(target),
      source: async arch => deps.aihubSource ? deps.aihubSource(arch) : null,
      notify: (aihub, job) => deps.notifyAihubUpgrade?.(aihub, job),
    });
  }

  private keepUpgrade(key: string, progress: NativeProgress | null): void {
    if (!progress) return;
    if (progress.op?.kind === 'upgrade' && ['committed', 'rolled-back', 'failed'].includes(progress.status)) this.upgradeResults.set(key, progress);
    else if (this.upgradeResults.get(key)?.op?.id !== progress.op?.id) this.upgradeResults.delete(key);
  }

  private ssh() {
    return import('./ssh-session.ts');
  }

  private sshStore(): Promise<SshStore> {
    return this.store ??= import('./ssh-identity.ts').then(({ SshStore: Store }) => new Store(this.deps.userData));
  }

  async identity(): Promise<SshIdentity> {
    const key = await (await this.sshStore()).appKey();
    return {
      publicKey: key.publicKey, fingerprint: key.fingerprint, appendCommand: authorizedKeyCommand(key.publicKey),
      ...(key.regenerated && { regenerated: true }),
    };
  }

  async targets(): Promise<Record<WorkstationId, SshTarget>> {
    return (await this.sshStore()).targets();
  }

  async forget(id: WorkstationId): Promise<void> {
    await (await this.sshStore()).forgetTarget(id);
  }

  private loginFailure(result: Exclude<LoginResult, { ok: true }>, auth: 'key' | 'password'): SshFailure {
    const { code, hostKey, knownHostKey } = result;
    if (code === 'cancelled') return failure(code);
    if (code === 'auth-rejected') {
      return auth === 'key' ? failure(code, { message: sshCopy.keyNotOnServer })
        : failure(code, { message: sshCopy.passwordRejected, field: 'password' });
    }
    if (code === 'unreachable' || code === 'timeout') return failure(code, { field: 'sshHost' });
    return failure(code, { ...(hostKey && { hostKey }), ...(knownHostKey && { knownHostKey }) });
  }

  /**
   * Logs in to `target`; a key the user confirmed is remembered once the key exchange has passed. `signal` abandons it
   * ('cancelled'), and drops the connection if it aborts after the login.
   */
  private async login(target: SshTarget, auth: LoginAuth, trust?: string, replace?: boolean, signal?: AbortSignal): Promise<LoginResult> {
    const store = await this.sshStore();
    const { login } = await this.ssh();
    const known = await store.knownHost(target);
    const result = await login(target, auth, { known, trust, replace }, this.deps.login, signal);
    if (result.learn) await store.rememberHost(target, result.learn);
    if (result.ok && signal) {
      if (signal.aborted) {
        result.connection.destroy();
        return { ok: false, code: 'cancelled' };
      }
      dropOnAbort(signal, result.connection);
    }
    return result;
  }

  /** A login to a saved target with the app key; its server key must be the remembered one. */
  private async appKeyLogin(target: SshTarget): Promise<{ ok: true; connection: SshConnection; hostKey: SshHostKey } | SshFailure> {
    const key = await (await this.sshStore()).appKey();
    const result = await this.login(target, { privateKey: key.privateKey });
    return result.ok ? { ok: true, connection: result.connection, hostKey: result.hostKey } : this.loginFailure(result, 'key');
  }

  /** Whether the page that opened `session` still has it: closeOwner and close drop it while a request awaits. */
  private live(session: Session): boolean {
    return this.sessions.get(session.id) === session;
  }

  /** One login per slot, shared while it runs. */
  private loginSlot(slot: LoginSlot, target: SshTarget, signal?: AbortSignal) {
    if (slot.login) return slot.login;
    const pending = (async () => {
      const key = await (await this.sshStore()).appKey();
      const result = await this.login(target, { privateKey: key.privateKey }, undefined, undefined, signal);
      return result.ok ? { ok: true as const, connection: result.connection, hostKey: result.hostKey } : this.loginFailure(result, 'key');
    })();
    slot.login = pending;
    const clear = () => { if (slot.login === pending) slot.login = undefined; };
    void pending.then(clear, clear);
    return pending;
  }

  /** Runs `task` on `slot`'s live connection; logs in once when absent, and after a drop only for read-only actions. */
  private async reuse<T extends object>(slot: LoginSlot, target: SshTarget,
    task: (connection: SshConnection, hostKey: SshHostKey) => Promise<T | SshFailure>,
    options: { readOnly: boolean; signal?: AbortSignal; valid?: () => boolean }): Promise<T | SshFailure> {
    for (let attempt = 0; ; attempt++) {
      if (options.valid && !options.valid()) return failure('cancelled');
      if (!slot.connection?.alive) {
        const login = await this.loginSlot(slot, target, options.signal);
        if (!login.ok) return login;
        if (options.valid && !options.valid()) { login.connection.end(); return failure('cancelled'); }
        if (!slot.connection?.alive) { slot.connection = login.connection; slot.hostKey = login.hostKey; }
        if (slot.connection !== login.connection) login.connection.end();
      }
      const connection = slot.connection, hostKey = slot.hostKey!;
      try {
        const result = await task(connection, hostKey);
        if (connection.alive || !options.readOnly || attempt > 0) return result;
      } catch (error) {
        if (connection.alive || !options.readOnly || attempt > 0) throw error;
      }
      connection.destroy();
      slot.connection = undefined;
    }
  }

  private withLogin<T extends object>(session: Session, task: (connection: SshConnection) => Promise<T | SshFailure>,
    readOnly: boolean): Promise<T | SshFailure> {
    const signal = session.abort?.signal;
    return this.reuse(session, session.target, async connection => {
      const drop = () => connection.destroy();
      signal?.addEventListener('abort', drop, { once: true });
      try { return this.live(session) ? await task(connection) : failure('cancelled'); }
      finally { signal?.removeEventListener('abort', drop); }
    }, { readOnly, signal, valid: () => this.live(session) });
  }

  /**
   * A request on `id` from `owner`, one at a time per session. Closing the session meanwhile aborts it: its login or
   * connection is dropped at once (whatever it ran on the server loses its channel) and it ends as 'cancelled'.
   */
  private async request<T extends object>(owner: number, id: unknown, task: (session: Session) => Promise<T | SshFailure>): Promise<T | SshFailure> {
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return failure('not-found');
    if (session.busy) return failure('busy');
    session.busy = true;
    const abort = new AbortController();
    session.abort = abort;
    try {
      const result = await task(session);
      return abort.signal.aborted && (result as { ok?: boolean }).ok === false ? failure('cancelled') : result;
    } catch (error) {
      if (abort.signal.aborted) return failure('cancelled');
      console.error('SSH request failed:', (error as Error).message);
      return failure('remote-failed');
    } finally {
      if (session.abort === abort) session.abort = undefined;
      session.busy = false;
    }
  }

  /** Logs in; with the page's `attempt` id, close(owner, attempt) abandons the login while it runs. */
  async connect(owner: number, input: unknown): Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>> {
    const attempt = isRecord(input) && typeof input.attempt === 'string' && attemptId.test(input.attempt) && !this.attempts.has(input.attempt)
      ? input.attempt : undefined;
    const abort = new AbortController();
    if (attempt) this.attempts.set(attempt, { owner, abort });
    try {
      const result = await this.openSession(owner, input, abort.signal);
      if (!abort.signal.aborted) return result;
      if (result.ok) this.sessions.delete(result.session);
      return failure('cancelled');
    } catch (error) {
      if (abort.signal.aborted) return failure('cancelled');
      console.error('SSH login failed:', (error as Error).message);
      return failure('remote-failed');
    } finally { if (attempt && this.attempts.get(attempt)?.abort === abort) this.attempts.delete(attempt); }
  }

  private async openSession(owner: number, input: unknown, signal: AbortSignal): Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>> {
    const value = record(input);
    const target = parseSshTarget({ host: value.host, port: value.port, user: value.user });
    if (!target.ok) return remoteIssueFailure(target);
    const authIssue = sshAuthIssue(value.auth);
    if (authIssue) return remoteIssueFailure(authIssue);
    const auth = value.auth as SshAuth;
    const trust = typeof value.trust === 'string' ? value.trust : undefined;
    const replace = value.replace === true;
    const where: SshTarget = { host: target.host, port: target.port, user: target.user };
    const key = await (await this.sshStore()).appKey();
    const first = await this.login(where, auth.method === 'key' ? { privateKey: key.privateKey } : { password: auth.password }, trust, replace, signal);
    if (!first.ok) return this.loginFailure(first, auth.method);
    let keyAdded = false;
    if (auth.method === 'password') {
      const added = await this.authorize(first.connection, key).finally(() => first.connection.end());
      if (!added.ok) return added;
      const check = await this.login(where, { privateKey: key.privateKey }, undefined, undefined, signal);
      if (!check.ok) return check.code === 'auth-rejected' ? failure('key-not-accepted') : this.loginFailure(check, 'key');
      check.connection.end();
      keyAdded = true;
    } else first.connection.end();
    // A page may keep a few sessions (the add dialog, the settings' resource row); the oldest idle ones end beyond that.
    const idle = [...this.sessions.values()].filter(other => other.owner === owner && !other.busy);
    for (const other of idle.slice(0, Math.max(0, idle.length - maxSessions + 1))) {
      this.sessions.delete(other.id);
      other.connection?.end();
      other.connection = undefined;
    }
    const session: Session = { id: newId(), owner, target: where, hostKey: first.hostKey, busy: false };
    this.sessions.set(session.id, session);
    return { ok: true, session: session.id, hostKey: first.hostKey, keyAdded };
  }

  private async authorize(connection: SshConnection, key: AppKey): Promise<SshResult> {
    const result = await connection.run(authorizeScript(key.publicKey));
    if (result.stdout.some(line => parseRemoteMarker(line)?.type === 'error')) return failure('not-root');
    return result.code === 0 ? { ok: true } : failure('remote-failed');
  }

  nativeAvailable(): boolean {
    return this.deps.native !== undefined;
  }

  /** One start-host per host at a time; a failure deletes the slot so the next click retries. */
  private startHostOnce(key: string, start: () => Promise<HostStartResult>): Promise<HostStartResult> {
    const running = this.hostStarts.get(key);
    if (running) return running;
    const pending = start().finally(() => { if (this.hostStarts.get(key) === pending) this.hostStarts.delete(key); });
    this.hostStarts.set(key, pending);
    return pending;
  }

  private async withNativeRemote<T extends object>(desktop: NativeDesktop, connection: SshConnection, target: SshTarget,
    hostKey: SshHostKey, openError: string, task: (remote: NativeRemote) => Promise<T>): Promise<SshResult<T>> {
    try {
      const { remote } = await nativeUIFlow({ desktop, connection, userData: this.deps.userData, target, hostKey, open: async () => { throw new NativeClientError(openError); } });
      return Object.assign({ ok: true as const }, await task(remote));
    } catch (error) {
      return failure('remote-failed', { message: error instanceof NativeClientError ? error.message : WORKSTATION_COPY.manage.failed, ...(error instanceof NativeClientError && error.reason !== undefined && { reason: error.reason }) });
    }
  }

  /** Runs a saved host's 「检查」 over its saved SSH target with the app key; no saved target answers not-found. */
  async savedHostCheck(owner: number, hostId: unknown, action: unknown): Promise<SshResult<{ status?: HostStatus; start?: HostStartResult }>> {
    const desktop = this.deps.native;
    const input = isRecord(action) ? action : {};
    const key = typeof hostId === 'string' ? `${owner}:${hostId}` : '';
    if (!desktop || typeof hostId !== 'string' || !['status', 'start-host', 'close'].includes(input.action as string)) return failure('not-found');
    if (input.action === 'close') {
      const slot = this.savedChecks.get(key);
      if (slot) { this.savedChecks.delete(key); slot.connection?.end(); }
      return { ok: true };
    }
    let slot = this.savedChecks.get(key);
    if (!slot) { slot = { owner, hostId: hostId as WorkstationId }; this.savedChecks.set(key, slot); }
    const target = (await this.targets())[hostId as WorkstationId];
    if (!target || !this.deps.saved().some(row => row.id === hostId)) {
      if (this.savedChecks.get(key) === slot) { this.savedChecks.delete(key); slot.connection?.end(); }
      return failure('not-found');
    }
    return this.reuse(slot, target, (connection, hostKey) => this.withNativeRemote(desktop, connection, target, hostKey, '检查窗口不登录主机页面。', async remote => {
        if (input.action === 'status') return { status: await remote.hostStatus() };
        return { start: await this.startHostOnce(`host:${hostId}`, () => remote.startHost()) };
      }), { readOnly: input.action === 'status', valid: () => this.savedChecks.get(key) === slot });
  }

  /** 已保存主机经应用密钥 SSH 走恢复流程：临时槽位，不进 savedChecks，不依赖页面 owner；结束即断连接。 */
  async recoverSaved(hostId: unknown): Promise<SshResult<{ outcome: NativeRecoverOutcome }>> {
    const desktop = this.deps.native;
    const target = typeof hostId === 'string' ? (await this.targets())[hostId as WorkstationId] : undefined;
    const row = typeof hostId === 'string' ? this.deps.saved().find(item => item.id === hostId) : undefined;
    if (!desktop || !target || !row) return failure('not-found');
    const slot: LoginSlot = {};
    try {
      return await this.reuse(slot, target, (connection, hostKey) => this.withNativeRemote(desktop, connection, target, hostKey,
        '恢复流程不登录主机页面。', async remote => ({ outcome: await remote.recoverRemoteHost(row.origin) })), { readOnly: false, valid: () => true });
    } finally {
      slot.connection?.end();
      slot.connection = undefined;
    }
  }

  // A shown desktop surface acts on its own SSH session. Lifecycle mutations also need app confirmation.
  async nativeAction(owner: number, id: unknown, action: unknown, notify?: (event: NativeRemoteProgress) => void): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null;
    opened?: { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }; requested?: boolean;
    manage?: NativeManage; stationLog?: string;
    status?: HostStatus; start?: HostStartResult;
  }>> {
    const desktop = this.deps.native;
    const input = record(action);
    if (!desktop || typeof input.action !== 'string' || !(NATIVE_ACTIONS as readonly string[]).includes(input.action)) return failure('not-found');
    if (input.action === 'check' && input.run !== undefined &&
        (typeof input.run !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(input.run))) return failure('remote-failed');
    const readOnly = ['check', 'poll', 'status', 'station-log'].includes(input.action);
    return this.request(owner, id, session => this.withLogin(session, async connection => {
      try {
        const { remote } = await nativeUIFlow({ desktop, connection, userData: this.deps.userData, target: session.target, hostKey: session.hostKey,
          open: async (origin, name, key, cert, savedId) => {
            const store = await this.sshStore();
            await bindOpenedHost({
              saved: () => this.deps.saved(), addHost: input => this.deps.addHost(input), replaceHost: input => this.deps.replaceHost(input),
              saveTarget: (id, target) => store.saveTarget(id, target), live: () => this.live(session), target: session.target,
              origin, name, key, ...(cert !== undefined && { cert }), ...(savedId !== undefined && { savedId }),
            });
          },
        });
        if (input.action === 'check') {
          const port = input.port;
          if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port))) return failure('remote-failed');
          const run = input.run;
          return { ok: true as const, check: await remote.preflight(port, { full: input.full === true,
            ...(typeof run === 'string' && { run }), ...(notify !== undefined && { onProgress: notify }) }) };
        }
        if (input.action === 'poll') {
          const progress = await remote.poll();
          this.keepUpgrade(nativeIntentKey(session.target, session.hostKey), progress);
          await this.readdressApplied(session.target, remote, progress);
          return { ok: true as const, progress };
        }
        if (input.action === 'readdress') {
          if (typeof input.address !== 'string' || input.address === '' || input.address.length > 300 ||
              (input.rotateCert !== undefined && input.rotateCert !== true)) return failure('remote-failed');
          await remote.readdress(input.address, input.rotateCert === true);
          return { ok: true as const };
        }
        if (input.action === 'status' || input.action === 'start-host') {
          if (input.hostId !== undefined && typeof input.hostId !== 'string') return failure('remote-failed');
          if (input.action === 'status') return { ok: true as const, status: await remote.hostStatus() };
          const startKey = typeof input.hostId === 'string' ? `host:${input.hostId}`
            : `target:${session.target.user}@${session.target.host}:${session.target.port}`;
          return { ok: true as const, start: await this.startHostOnce(startKey, () => remote.startHost()) };
        }
        if (input.action === 'open' && typeof input.name === 'string') {
          const savedId = typeof input.savedId === 'string' ? input.savedId : undefined;
          const recover = input.recover === true;
          const opened = await remote.connect(input.name, savedId,
            recover ? { recover: true, onStarting: () => notify?.({ kind: 'starting-host' }) } : { recover: false });
          return { ok: true as const, opened };
        }
        if (input.action === 'check-uninstall') return { ok: true as const, manage: await remote.manage() };
        if (input.action === 'uninstall') {
          if (typeof input.version !== 'string' || (input.deleteData !== undefined && input.deleteData !== true)) return failure('remote-failed');
          const deleteData = input.deleteData === true;
          const started = await remote.uninstall(input.version, async version =>
            await desktop.confirm(session.target, { kind: 'uninstall', version, ...(deleteData && { deleteData }) }) && this.live(session), deleteData);
          return started ? { ok: true as const } : failure('cancelled');
        }
        if (input.action === 'aihub') {
          const { kind, snapshot } = input;
          if ((kind !== 'aihub-restore' && kind !== 'aihub-delete' && kind !== 'aihub-clear') ||
              (kind === 'aihub-restore') !== (typeof snapshot === 'string')) return failure('remote-failed');
          const started = await remote.aihub(kind, snapshot as string | undefined, async version =>
            await desktop.confirm(session.target, { kind, version, ...(kind === 'aihub-restore' && { snapshot: snapshot as string }) }) && this.live(session));
          return started ? { ok: true as const } : failure('cancelled');
        }
        if (input.action === 'station-log') return { ok: true as const, stationLog: await remote.stationLog() };
        if (input.action === 'resume-interrupted') return await remote.resumeInterrupted() ? { ok: true as const } : failure('not-found');
        if (input.action === 'abandon') { await remote.abandon(); return { ok: true as const }; }
        if (input.action === 'request') {
          const { id, attempt } = record(input.target);
          const { request } = input;
          if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(id) ||
              typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt <= 0 || (request !== 'force' && request !== 'cancel')) {
            return failure('remote-failed');
          }
          const operation = { id, attempt };
          // The busy card ends an operation another client started: its confirmation says so.
          const other = isRecord(input.other) && typeof input.other.kind === 'string' && typeof input.other.client === 'string' && input.other.client.length <= 100 ?
            { kind: input.other.kind, client: input.other.client } : undefined;
          if (!await desktop.confirmRequest(session.target, request, operation, other) || !this.live(session)) return failure('cancelled');
          return { ok: true as const, requested: await remote.sendRequest(operation, request) };
        }
        const start = nativeStart(input.start);
        if (input.action !== 'start' || !start) return failure('remote-failed');
        if (!await desktop.confirm(session.target, start) || !this.live(session)) return failure('cancelled');
        this.upgradeResults.delete(nativeIntentKey(session.target, session.hostKey));
        await remote.start(start, notify ? event => notify(event) : undefined);
        return { ok: true as const };
      } catch (error) {
        return nativeFailure(error, `nativeAction:${input.action}`);
      }
    }, readOnly));
  }

  /** After a committed readdress: the saved host at `target` moves to the host's new origin and certificate, then the
   * saved intent is cleared. A failed record update keeps the intent, so the next poll on either the wizard/manage
   * session or the update card returns the committed readdress again and retries. */
  private async readdressApplied(target: SshTarget, remote: NativeRemote, progress: NativeProgress | null): Promise<void> {
    if (!progress?.readdress || progress.status !== 'committed') return;
    if (this.deps.readdressed) {
      const targets = await this.targets();
      const id = Object.keys(targets).find(key => {
        const saved = targets[key as WorkstationId]!;
        return saved.host === target.host && saved.port === target.port && saved.user === target.user;
      }) as WorkstationId | undefined;
      if (id !== undefined) await this.deps.readdressed(id, await remote.readdressed());
    }
    await remote.clearIntent();
  }

  /**
   * The update card of the host page showing saved host `hostId` (§5.2), over that host's saved SSH target with the app
   * key: 'check' prepares the newest version in the background and answers what is waiting; 'start' launches the
   * prepared upgrade confirmed by the card click; 'poll' follows the operation. This Mac's own page asks the local host.
   */
  async nativeUpdate(hostId: string | undefined, action: unknown): Promise<SshResult<{ prepared?: NativePrepared | null; progress?: NativeProgress | null }>> {
    const desktop = this.deps.native;
    if (action !== 'check' && action !== 'start' && action !== 'poll') return failure('not-found');
    if (hostId === LOCAL_ID) {
      try { return await this.deps.localUpdate?.(action) ?? failure('not-found'); }
      catch (error) { return nativeFailure(error, 'localUpdate'); }
    }
    const target = hostId === undefined ? undefined : (await this.targets())[hostId];
    if (!desktop || !target) return failure('not-found');
    const key = await (await this.sshStore()).appKey();
    const login = await this.login(target, { privateKey: key.privateKey });
    if (!login.ok) return this.loginFailure(login, 'key');
    try {
      const { remote } = await nativeUIFlow({ desktop, connection: login.connection, userData: this.deps.userData, target, hostKey: login.hostKey,
        open: async () => { throw new NativeClientError('更新卡片不登录主机页面。'); } });
      if (action === 'check') return { ok: true as const, prepared: await remote.prepareUpdate() };
      const key = nativeIntentKey(target, login.hostKey);
      if (action === 'poll') {
        let progress = await remote.poll();
        this.keepUpgrade(key, progress);
        if (!progress) { progress = this.upgradeResults.get(key) ?? null; if (progress) this.upgradeResults.delete(key); }
        await this.readdressApplied(target, remote, progress);
        return { ok: true as const, progress };
      }
      const prepared = await remote.prepared();
      if (!prepared) return failure('not-found');
      const start = { kind: 'upgrade', version: prepared.version } as const;
      this.upgradeResults.delete(key);
      await remote.start(start);
      return { ok: true as const };
    } catch (error) {
      return nativeFailure(error, 'nativeUpdate');
    } finally {
      login.connection.end();
    }
  }

  /** The shared AIHubs' saved SSH targets, by AIHub address. */
  async aihubTargets(): Promise<Record<string, SshTarget>> {
    return (await this.sshStore()).aihubTargets();
  }

  /**
   * 「设置 SSH 登录…」 of a shared AIHub: saves the target of `owner`'s session `id` (connect logged in with the app key,
   * or put it on the server with the password, and remembered the server's key) for the AIHub at `aihub`.
   */
  async saveAihubTarget(owner: number, id: unknown, aihub: unknown): Promise<SshResult<{ target: SshTarget }>> {
    const address = aihubAddress(aihub);
    if (!address) return failure('invalid');
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return failure('not-found');
    await (await this.sshStore()).saveAihubTarget(address, session.target);
    return { ok: true, target: { ...session.target } };
  }

  async forgetAihubTarget(aihub: unknown): Promise<void> {
    const address = aihubAddress(aihub);
    if (address) await (await this.sshStore()).forgetAihubTarget(address);
  }

  checkAihubUpgrade(aihub: unknown): Promise<SshResult<AihubCheck>> {
    return this.aihub.check(aihub);
  }

  startAihubUpgrade(aihub: unknown, input: unknown): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>> {
    return this.aihub.start(aihub, input);
  }

  aihubUpgradeJob(aihub: unknown): AihubUpgradeJob | null {
    return this.aihub.job(aihub);
  }

  dismissAihubUpgrade(aihub: unknown): boolean {
    return this.aihub.dismiss(aihub);
  }

  /**
   * Ends the session `id`: the request in flight is aborted. An `id` that is a login attempt still running abandons that
   * login.
   */
  async close(owner: number, id: unknown): Promise<void> {
    const attempt = typeof id === 'string' ? this.attempts.get(id) : undefined;
    if (attempt && attempt.owner === owner) {
      this.attempts.delete(id as string);
      attempt.abort.abort();
      return;
    }
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.owner !== owner) return;
    this.sessions.delete(session.id);
    session.abort?.abort();
    session.connection?.end();
    session.connection = undefined;
  }

  /** The page went away: its logins are abandoned and its sessions end. */
  closeOwner(owner: number): void {
    for (const [id, attempt] of [...this.attempts]) if (attempt.owner === owner) void this.close(owner, id);
    for (const session of [...this.sessions.values()]) if (session.owner === owner) void this.close(owner, session.id);
    for (const [key, slot] of [...this.savedChecks]) {
      if (slot.owner !== owner) continue;
      this.savedChecks.delete(key);
      slot.connection?.end();
    }
  }
}

// ---- IPC ----

type RemoteInstallHost = RemoteInstallDeps & {
  ipc: Pick<IpcMain, 'handle'>;
  app: Pick<App, 'on' | 'quit'>;
  /** Resolves once the saved hosts are read. */
  ready: Promise<unknown>;
  quitting(): boolean;
  /** The host page whose main frame sent `event`, and whether it is the one shown; undefined for any other sender. */
  sender(event: IpcMainInvokeEvent): { shown: boolean; id?: string } | undefined;
  /** The app's own launcher main frame, independently of any host page. */
  launcherSender(event: IpcMainInvokeEvent): { shown: boolean } | undefined;
};

/** The refusal of a host request from any other page (index.ts uses it too). */
export const REFUSED = '此页面无权管理主机。';

/**
 * The SSH bridge's handlers: identity and targets answer any host page, the rest only the shown one, and a session only
 * the page that started it.
 */
export function registerRemoteInstall(host: RemoteInstallHost): {
  targets(): Promise<Record<WorkstationId, SshTarget>>; forget(id: WorkstationId): Promise<void>;
  recoverSaved(hostId: WorkstationId): Promise<SshResult<{ outcome: NativeRecoverOutcome }>>;
} {
  const pages = new Map<number, WebContents>();
  const owners = new Set<number>();
  const core = new RemoteInstaller({
    ...host,
    // Every host page that used the bridge.
    notifyAihubUpgrade(aihub, job) {
      for (const contents of pages.values()) if (!contents.isDestroyed()) contents.send(CLIENT_REMOTE_INSTALL.aihubUpgradeEvent, aihub, job);
    },
  });
  const channel = CLIENT_REMOTE_INSTALL;
  const bind = (sender: RemoteInstallHost['sender'], hostPages: boolean) =>
    (name: string, shownOnly: boolean, task: (this: IpcMainInvokeEvent, owner: number, ...args: unknown[]) => unknown) => {
      host.ipc.handle(name, async (event, ...args: unknown[]) => {
        const allowed = () => {
          const from = host.quitting() ? undefined : sender(event);
          return from && (!shownOnly || from.shown);
        };
        await host.ready;
        if (!allowed()) throw new Error(REFUSED);
        const contents = event.sender;
        const id = contents.id;
        if (!owners.has(id)) {
          owners.add(id);
          if (hostPages) pages.set(id, contents);
          // A closed or reloaded page loses its dialog: its sessions end.
          const gone = () => core.closeOwner(id);
          contents.on('did-navigate', gone);
          contents.once('destroyed', () => {
            pages.delete(id);
            owners.delete(id);
            gone();
          });
        }
        return task.call(event, id, ...args);
      });
    };
  const handle = bind(host.sender, true);
  // A separate IPC surface for first install; neither host pages nor step agents can invoke it.
  const notify = (sender: WebContents, channel: string) => (event: NativeRemoteProgress) => {
    if (!sender.isDestroyed()) sender.send(channel, event);
  };
  const setup = bind(host.launcherSender, false);
  setup(NATIVE_SETUP.identity, true, () => core.identity());
  setup(NATIVE_SETUP.connect, true, (owner, input) => {
    const { host, port, attempt, trust, replace, user, auth } = record(input);
    if (typeof attempt !== 'string' || !attemptId.test(attempt)) return failure('remote-failed');
    // The wizard sends the app key or a one-off password (sshAuthIssue checks it); an absent auth is the app key.
    const authIssue = auth === undefined ? undefined : sshAuthIssue(auth);
    if (authIssue) return remoteIssueFailure(authIssue);
    return core.connect(owner, { host, port, attempt, trust, user: user ?? 'root', auth: (auth as SshAuth | undefined) ?? { method: 'key' },
      ...(replace === true && { replace: true }) });
  });
  setup(NATIVE_SETUP.action, true, function (owner, id, input) {
    // The launcher's own surfaces sit on this bridge: the install wizard and the manage window it opens send every
    // action the host pages can; the mutations still pass the confirmations inside nativeAction.
    const { action } = record(input);
    if (typeof action !== 'string' || !(NATIVE_ACTIONS as readonly string[]).includes(action)) return failure('not-found');
    return core.nativeAction(owner, id, input, notify(this.sender, NATIVE_SETUP.checkProgress));
  });
  setup(NATIVE_SETUP.close, false, (owner, id) => core.close(owner, id));
  setup(LAUNCHER_NATIVE_CHECK, true, (owner, hostId, input) => core.savedHostCheck(owner, hostId, input));
  handle(channel.identity, false, () => core.identity());
  handle(channel.targets, false, () => core.targets());
  handle(channel.connect, true, (owner, input) => core.connect(owner, input));
  handle(NATIVE_REMOTE_IPC.available, false, () => core.nativeAvailable());
  handle(NATIVE_REMOTE_IPC.action, true, function (owner, id, action) {
    return core.nativeAction(owner, id, action, notify(this.sender, NATIVE_REMOTE_IPC.checkProgress));
  });
  // Any host page acts on its own saved host only; the main process maps the page to the host.
  handle(NATIVE_REMOTE_IPC.update, false, function (_owner, action) { return core.nativeUpdate(host.sender(this)?.id, action); });
  handle(NATIVE_REMOTE_IPC.check, true, function (owner, hostId, input) {
    return typeof hostId === 'string' && host.sender(this)?.id === hostId ? core.savedHostCheck(owner, hostId, input) : failure('not-found');
  });
  // A shared AIHub's SSH target and upgrade: the jobs are the app's, not a page's; their run is detached on the server,
  // so neither a closed page nor quitting stops it. Only the Mac app's pages reach these; a step agent has no way to this
  // process.
  handle(channel.aihubTargets, false, () => core.aihubTargets());
  handle(channel.saveAihubTarget, true, (owner, id, aihub) => core.saveAihubTarget(owner, id, aihub));
  handle(channel.forgetAihubTarget, true, (_owner, aihub) => core.forgetAihubTarget(aihub));
  handle(channel.checkAihubUpgrade, true, (_owner, aihub) => core.checkAihubUpgrade(aihub));
  handle(channel.startAihubUpgrade, true, (_owner, aihub, input) => core.startAihubUpgrade(aihub, input));
  handle(channel.aihubUpgradeJob, false, (_owner, aihub) => core.aihubUpgradeJob(aihub));
  handle(channel.dismissAihubUpgrade, false, (_owner, aihub) => { core.dismissAihubUpgrade(aihub); });
  // The page that opened a session may be detached by then (the new host opened): it may still close it.
  handle(channel.close, false, (owner, id) => core.close(owner, id));
  return {
    targets: () => core.targets(),
    forget: id => core.forget(id).catch(error => console.error('Cannot drop the SSH target:', (error as Error).message)),
    recoverSaved: hostId => core.recoverSaved(hostId),
  };
}
