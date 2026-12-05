// The data migration panel's main-process half (shared/client-app-bridge.ts ClientMigration; MIGX design §1.1, §2, §6).
// The panel lives in the shown host's page; a job belongs to its target host B. A page cannot reach another host
// itself (its own origin, memory partitions, SameSite cookies, no CORS), so it asks this process, which forwards only
// B's /api/migrations routes in the relay table, through B's own partition and login: a lost login is signed in again
// once with B's saved key (remote) or the local login (this Mac's host). A route's own 401 (a wrong SSH password)
// is never sent again: a password is used once. Reads come from any host page, writes only from the shown one.
// The same process installs and removes B's one-time key on a saved host with the app key (ssh2), saves B's export
// kit, installs this Mac's host's kit into an old container of this Mac's Docker, and moves a package from this Mac's
// Docker into this Mac's host (migration-pump.ts). Nothing here logs: a
// password and the app key pass through.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { App, BaseWindow, ClientRequest, Dialog, IncomingMessage, IpcMain, IpcMainInvokeEvent, Net, Session } from 'electron';
import { CLIENT_MIGRATION } from '../shared/client-app-bridge.ts';
import type {
  ClientMigration, LocalEngineId, MigrationFailure, MigrationFailureCode, MigrationRelayResult, MigrationResult, SshTarget, WorkstationFailure,
  WorkstationId, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { shellQuote } from '../shared/workstation-install.ts';
import { bundledEngine } from './kiri-runtime.ts';
import { CONTAINER_ID, ENGINE_IDS, ENGINE_SOCKETS, KIRI_CONTAINER, LocalMigration } from './migration-pump.ts';
import type { PumpJobs } from './migration-pump.ts';
import { AuthNetworkError, authFailure, netRequest, networkErrorKind } from './remote-auth.ts';
import type { AuthRequest } from './remote-auth.ts';
import { REFUSED } from './remote-install.ts';
import type { LoginOptions } from './ssh-session.ts';

const { fail: failText, ssh: sshCopy } = WORKSTATION_COPY;

/** A POST body the relay forwards, serialized. */
export const RELAY_REQUEST_LIMIT = 64 * 1024;
/** B's answer the relay reads. */
export const RELAY_RESPONSE_LIMIT = 1024 * 1024;
/** B's export kit (GET /api/migrations/kit). */
export const KIT_LIMIT = 64 * 1024 * 1024;
const KIT_TIMEOUT = 120_000;
const KIT_NAME = 'export-v02-kit.tar.gz';
const SSH_DEADLINE = 30_000;
const jobIdPattern = /^[0-9a-f]{16}$/;
/** A.3: the one line B's one-time key adds, as B makes it. */
export const MIGRATION_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=* pf-migx:([0-9a-f]{16}):[A-Za-z0-9._-]{1,64}$/;

// The relay table (design §1.1): '/api/migrations', '/<id>' or '/<id>/<action>', an optional plain query.
const relayPath = /^\/api\/migrations(?:\/([0-9a-f]{16})(?:\/(login|containers|packages|start|cancel|retry|import|kit))?)?(?:\?[A-Za-z0-9%._~=&/-]{0,2048})?$/;
const routeMethods: Record<string, readonly string[]> = {
  list: ['GET', 'POST'], job: ['GET', 'DELETE'],
  login: ['POST'], start: ['POST'], cancel: ['POST'], retry: ['POST'], import: ['POST'], kit: ['POST'],
  containers: ['GET'], packages: ['GET'],
};
/** B logs in over SSH (login), runs a find with its own 20 s limit (packages) or installs the kit over SSH (kit). */
const slowRoutes = new Set(['login', 'packages', 'kit']);

/** The route of a relayed request and its timeout; undefined for anything outside the table. */
export function relayRoute(method: unknown, path: unknown): { timeout: number } | undefined {
  if (typeof method !== 'string' || typeof path !== 'string') return undefined;
  const match = relayPath.exec(path);
  if (!match) return undefined;
  const route = match[2] ?? (match[1] ? 'job' : 'list');
  if (!routeMethods[route].includes(method)) return undefined;
  return { timeout: slowRoutes.has(route) ? 60_000 : 30_000 };
}

/** One target host as this process reaches it: its own partition and login. */
export type MigrationHost = {
  /** The host's name in the failure sentences. */
  name: string;
  /** netRequest to `path` on the host through its partition, reading at most `maxBody` bytes. */
  request(path: string, maxBody: number): AuthRequest;
  /** A GET of `path` as raw bytes with the response headers (the kit). */
  download(path: string, maxBody: number, timeout: number): Promise<{ status: number; body: Buffer; headers: Record<string, string> }>;
  /** Signs the partition in again (the saved key, or the local login); a failure comes back as a value. */
  signIn(): Promise<WorkstationResult>;
};

/** The host page that called, and whether it is the one shown. */
export type MigrationSender = { id: WorkstationId; shown: boolean };

/** What connectSaved and removeKey need of the app's SSH files (ssh-identity.ts SshStore). */
export type SshAccess = {
  targets(): Promise<Record<WorkstationId, SshTarget>>;
  knownHost(target: SshTarget): Promise<Buffer | undefined>;
  appKey(): Promise<{ privateKey: string }>;
};

export type MigrationDeps = {
  /** The host `id` names, if this Mac has it; 'local' is this Mac's own host. */
  host(id: WorkstationId): MigrationHost | undefined;
  /** This app has its own host (a packaged Mac app with Kiri). */
  hasLocal: boolean;
  /** A saved remote host's name (the source's label); undefined for anything else. */
  hostName?(id: WorkstationId): string | undefined;
  ssh?(): Promise<SshAccess>;
  login?: LoginOptions;
  /** The save panel for the kit: the chosen path, or undefined when dismissed. */
  save?(defaultName: string): Promise<string | undefined>;
  writeFile?(path: string, bytes: Buffer): Promise<void>;
};

// Copied as is from the design's experiments (MIGX-DESIGN/exp/install-key.sh, remove-key.sh), the scripts B runs too
// (workstation/service migration-scripts/): POSIX sh for GNU and BSD. The expiry is the source's local time.
export const INSTALL_KEY_SCRIPT = `umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || exit 10
exp=$(date -d '+24 hours' +%Y%m%d%H%M 2>/dev/null || date -v+24H +%Y%m%d%H%M) || exit 11
printf 'restrict,expiry-time="%s" %s\\n' "$exp" "$PUB" >> "$HOME/.ssh/authorized_keys" || exit 12
chmod 600 "$HOME/.ssh/authorized_keys"
`;
export const REMOVE_KEY_SCRIPT = `f="$HOME/.ssh/authorized_keys"; [ -f "$f" ] || exit 0
t="$f.pf-migx.$$"
grep -vF " $TAG" "$f" > "$t"; rc=$?
[ $rc -le 1 ] || { rm -f "$t"; exit 20; }
cat "$t" > "$f"; rm -f "$t"
`;
/**
 * 「把导出工具装进这个容器」 for 本机 Docker 里的旧容器 (installKit), run in the container with the kit as a plain tar on
 * stdin. Byte for byte the service's installKitScript (workstation/service migration-scripts.ts, which the target host
 * runs over its ssh for the other sources); test/migration-main.test.ts pins the two. One copy once the shared package
 * (SHARED) lands.
 */
export const INSTALL_KIT_SCRIPT = `# Installs the export kit (a plain tar on stdin: export-v02/SKILL.md, export-v02/export-v02.mjs) into Pi's and
# Claude Code's skills directories as export-v02. Each copy is unpacked into a temporary directory beside its
# target, checked, then renamed over the old export-v02; a failure puts back what was there and leaves no
# temporary directory. Prints each installed directory. Exits 31 (the tar), 32 (a file missing), 33 (a directory
# not writable), 34 (a rename).
umask 022
p="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills"
c="$HOME/.claude/skills"
n=".export-v02.new.$$"
trap 'rm -rf "$p/$n" "$c/$n"' EXIT
mkdir -p "$p" "$c" || exit 33
set -- "$p"
[ "$(cd "$p" && pwd -P)" = "$(cd "$c" && pwd -P)" ] || set -- "$p" "$c"
for d; do mkdir "$d/$n" || exit 33; done
tar -xf - -C "$p/$n" || { echo '导出工具解不开（容器里要有 tar）' >&2; exit 31; }
whole() { [ -s "$1/$n/export-v02/SKILL.md" ] && [ -s "$1/$n/export-v02/export-v02.mjs" ]; }
whole "$p" || { echo '导出工具不完整' >&2; exit 32; }
if [ $# -gt 1 ]; then cp -R "$p/$n/export-v02" "$c/$n/" && whole "$c" || exit 33; fi
had() { [ -e "$1" ] || [ -L "$1" ]; }
swap() {
  if had "$1/export-v02"; then mv "$1/export-v02" "$1/$n/old" || return 1; fi
  mv "$1/$n/export-v02" "$1/export-v02" && return 0
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
  return 1
}
undo() {
  mv "$1/export-v02" "$1/$n/export-v02" || return 1
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
}
swap "$p" || exit 34
if [ $# -gt 1 ]; then swap "$c" || { undo "$p"; exit 34; }; fi
for d; do printf '%s\\n' "$d/export-v02"; done
`;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const refuse = (): never => { throw new Error(REFUSED); };
const failure = (code: MigrationFailureCode, extra: Partial<MigrationFailure> = {}): MigrationFailure => ({ ok: false, code, ...extra });

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

/** A target host's failure (remote-auth.ts authFailure, a sign-in's) as the page gets it: code, sentence, retry-after. */
function hostFailure({ code, message, retryAfter }: WorkstationFailure): MigrationFailure {
  return { ok: false, code: code as MigrationFailureCode, message, ...(retryAfter !== undefined && { retryAfter }) };
}

/** The failure for a request that got no answer, in the target host's words. */
function networkFailure(error: unknown, name: string): MigrationFailure {
  if (!(error instanceof AuthNetworkError)) return hostFailure(authFailure('unreachable', name));
  return hostFailure(authFailure(error.kind === 'redirect' ? 'not-workstation' : error.kind, name));
}

/** A 401 of the host's login (station.ts loginRequired), not of a route: B's routes answer every error with a `code`. */
function lostLogin(status: number, body: unknown): boolean {
  return status === 401 && !(isRecord(body) && typeof body.code === 'string');
}

/**
 * A GET of `path` on `origin` through `profile`, as netRequest makes it, keeping the bytes and the headers: the kit.
 * Fails with an AuthNetworkError.
 */
export function netDownload(net: Pick<Net, 'request'>, profile: Session, origin: string): MigrationHost['download'] {
  return (path, maxBody, timeout) => new Promise((resolve, reject) => {
    let request: ClientRequest;
    let done = false;
    const finish = (error?: AuthNetworkError, value?: { status: number; body: Buffer; headers: Record<string, string> }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        try { request.abort(); } catch { /* already ended */ }
        reject(error);
      } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new AuthNetworkError('timeout')), timeout);
    try {
      request = net.request({
        method: 'GET', url: `${origin}${path}`, session: profile, origin, credentials: 'include', redirect: 'error', cache: 'no-store',
      });
    } catch (error) {
      finish(new AuthNetworkError(networkErrorKind(String(error)), String(error)));
      return;
    }
    request.on('response', (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBody) finish(new AuthNetworkError('unreachable', 'Response too large.'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : String(value);
        finish(undefined, { status: response.statusCode, body: Buffer.concat(chunks), headers });
      });
      response.on('error', () => finish(new AuthNetworkError('unreachable')));
    });
    request.on('error', error => finish(new AuthNetworkError(networkErrorKind(error.message), error.message)));
    request.end();
  });
}

/** SSH login failures in the SSH install's words (remote-install.ts loginFailure). */
function sshFailure(code: string): MigrationFailure {
  if (code === 'host-unknown') return failure('ssh-host-unknown', { message: sshCopy.fail['host-unknown'] });
  if (code === 'host-changed') return failure('ssh-host-changed', { message: sshCopy.fail['host-changed'] });
  if (code === 'auth-rejected' || code === 'password-not-allowed') return failure('ssh-key-rejected', { message: sshCopy.keyNotOnServer });
  if (code === 'timeout') return failure('ssh-timeout', { message: sshCopy.fail.timeout });
  return failure('ssh-unreachable', { message: sshCopy.fail.unreachable });
}

export class Migrations {
  private readonly deps: MigrationDeps;
  /** This Mac's Docker and the pump; set by registerMigration (a Mac app with its own host). */
  local?: LocalMigration;

  constructor(deps: MigrationDeps) {
    this.deps = deps;
  }

  private target(id: unknown): MigrationHost | MigrationFailure {
    if (typeof id !== 'string') return refuse();
    if (id === 'local' && !this.deps.hasLocal) return failure('no-local-host');
    return this.deps.host(id) ?? failure('not-found', { message: failText.notFound });
  }

  /**
   * One request to `host`, signed in again once on a lost login. Any status comes back with B's JSON as is; no answer,
   * a body that is not JSON, or a login the saved key no longer opens is a failure in the host's words.
   */
  private async send(host: MigrationHost, method: 'GET' | 'POST' | 'DELETE', path: string, body: string | undefined,
    timeout: number): Promise<MigrationRelayResult> {
    const once = async () => {
      const answer = await host.request(path, RELAY_RESPONSE_LIMIT)({ method, ...(body !== undefined && { body }), credentials: 'include', timeout });
      const parsed = parseJson(answer.body);
      return parsed.ok ? { status: answer.status, body: parsed.value } : undefined;
    };
    try {
      let answer = await once();
      if (answer && lostLogin(answer.status, answer.body)) {
        const signedIn = await host.signIn();
        if (!signedIn.ok) return hostFailure(signedIn);
        answer = await once();
        if (answer && lostLogin(answer.status, answer.body)) return hostFailure(authFailure('key-rejected', host.name));
      }
      if (!answer) return hostFailure(authFailure('not-workstation', host.name));
      return { ok: true, status: answer.status, body: answer.body };
    } catch (error) {
      return networkFailure(error, host.name);
    }
  }

  /** The page's request to `hostId`: refused (rejects) outside the relay table, as a write from a page not shown, or too large. */
  async relay(from: MigrationSender, hostId: unknown, request: unknown): Promise<MigrationRelayResult> {
    if (!isRecord(request)) return refuse();
    const { method, path, body } = request;
    const route = relayRoute(method, path);
    if (!route) return refuse();
    if (method !== 'GET' && !from.shown) return refuse();
    let text: string | undefined;
    if (body !== undefined) {
      if (method !== 'POST') return refuse();
      text = JSON.stringify(body);
      if (typeof text !== 'string' || Buffer.byteLength(text) > RELAY_REQUEST_LIMIT) return refuse();
    }
    const host = this.target(hostId);
    if ('ok' in host) return host;
    return this.send(host, method as 'GET' | 'POST' | 'DELETE', path as string, text, route.timeout);
  }

  /** This process's own requests to this Mac's host (the pump: a job, the list, pumped, cancel). */
  localJobs(): PumpJobs {
    const call = (method: 'GET' | 'POST', path: string, body?: object) => {
      const host = this.target('local');
      return 'ok' in host ? Promise.resolve(host) : this.send(host, method, path, body && JSON.stringify(body), 30_000);
    };
    return {
      get: id => call('GET', `/api/migrations/${id}`),
      list: () => call('GET', '/api/migrations'),
      pumped: (id, size) => call('POST', `/api/migrations/${id}/pumped`, { size }),
      cancel: id => call('POST', `/api/migrations/${id}/cancel`),
    };
  }

  /** The saved host `id`'s SSH target, the app's remembered key for it and the app key; a failure when any is missing. */
  private async sshOf(id: WorkstationId) {
    if (!this.deps.ssh) return failure('no-ssh-target');
    const ssh = await this.deps.ssh();
    const target = (await ssh.targets())[id];
    if (!target) return failure('no-ssh-target');
    const known = await ssh.knownHost(target);
    if (!known) return failure('ssh-host-unknown', { message: sshCopy.fail['host-unknown'] });
    return { ok: true as const, target, known, key: await ssh.appKey() };
  }

  /** Runs `script` on `target` as its SSH user with the app key; the server's key must be the remembered one. */
  private async runSsh(access: { target: SshTarget; known: Buffer; key: { privateKey: string } }, script: string): Promise<MigrationResult> {
    const { login } = await import('./ssh-session.ts');
    const logged = await login(access.target, { privateKey: access.key.privateKey }, { known: access.known }, this.deps.login);
    if (!logged.ok) return sshFailure(logged.code);
    try {
      const result = await logged.connection.run(script, SSH_DEADLINE);
      if (result.code === 0) return { ok: true };
      if (result.timedOut) return failure('ssh-timeout', { message: sshCopy.commandTimeout });
      if (result.lost) return failure('ssh-unreachable', { message: sshCopy.fail.disconnected });
      const detail = result.stderr.filter(line => line.trim()).at(-1);
      return failure('ssh-failed', { message: sshCopy.fail['remote-failed'], ...(detail && { detail }) });
    } finally {
      logged.connection.end();
    }
  }

  /**
   * A saved host as the source (design §1.1): ① POST /api/migrations on `target` with the source's SSH target and its
   * known_hosts line, ② B's one-time public key from its answer, ③ that key appended on the source over SSH with the app
   * key, ④ POST …/login { method:'installed' }. A failure after ① carries the job's id.
   */
  async connectSaved(from: MigrationSender, input: unknown): Promise<MigrationResult<{ job: unknown }>> {
    if (!from.shown || !isRecord(input)) return refuse();
    const { target: targetId, source, workspace } = input;
    if (typeof source !== 'string' || typeof workspace !== 'string' || !workspace || workspace.length > 4096) return refuse();
    const host = this.target(targetId);
    if ('ok' in host) return host;
    const label = this.deps.hostName?.(source);
    if (!label) return failure('no-ssh-target');
    const access = await this.sshOf(source);
    if (!access.ok) return access;
    const { target, known } = access;
    const { knownHostLine } = await import('./ssh-identity.ts');
    const created = await this.send(host, 'POST', '/api/migrations', JSON.stringify({
      workspace, source: { kind: 'ssh', host: target.host, port: target.port, user: target.user, label, knownHost: knownHostLine(target, known) },
    }), 30_000);
    if (!created.ok) return created;
    const job = isRecord(created.body) ? created.body.job : undefined;
    if (created.status !== 200 || !isRecord(job)) return failure('host-error', { status: created.status, body: created.body });
    const jobId = typeof job.id === 'string' && jobIdPattern.test(job.id) ? job.id : undefined;
    const publicKey = typeof job.publicKey === 'string' ? job.publicKey : undefined;
    const marked = publicKey ? MIGRATION_KEY.exec(publicKey) : null;
    if (!jobId || !marked || marked[1] !== jobId) return failure('host-error', { status: created.status, body: created.body, ...(jobId && { jobId }) });
    const installed = await this.runSsh(access, `PUB=${shellQuote(publicKey!)}\n${INSTALL_KEY_SCRIPT}`);
    if (!installed.ok) return { ...installed, jobId };
    const login = await this.send(host, 'POST', `/api/migrations/${jobId}/login`, JSON.stringify({ method: 'installed', confirmHostKey: true }), 60_000);
    if (!login.ok) return { ...login, jobId };
    const after = isRecord(login.body) ? login.body.job : undefined;
    if (login.status !== 200 || !isRecord(after)) return failure('host-error', { status: login.status, body: login.body, jobId });
    return { ok: true, job: after };
  }

  /** Removes job `jobId`'s key line from the saved host `source` over SSH (B could not: design §2 「删不掉时」). */
  async removeKey(from: MigrationSender, input: unknown): Promise<MigrationResult> {
    if (!from.shown || !isRecord(input)) return refuse();
    const { source, jobId } = input;
    if (typeof source !== 'string' || typeof jobId !== 'string' || !jobIdPattern.test(jobId)) return refuse();
    const access = await this.sshOf(source);
    if (!access.ok) return access;
    return this.runSsh(access, `TAG=${shellQuote(`pf-migx:${jobId}:`)}\n${REMOVE_KEY_SCRIPT}`);
  }

  /** B's export kit, checked against its X-Kit-SHA256, saved where the user chooses. */
  async saveKit(from: MigrationSender, hostId: unknown): Promise<MigrationResult<{ file: string; sha256: string }>> {
    if (!from.shown) return refuse();
    const host = this.target(hostId);
    if ('ok' in host) return host;
    const kit = await this.fetchKit(host);
    if (!kit.ok) return kit;
    const file = await this.deps.save?.(kit.name ?? KIT_NAME);
    if (!file) return failure('cancelled');
    await (this.deps.writeFile ?? ((target, bytes) => writeFile(target, bytes)))(file, kit.bytes);
    return { ok: true, file, sha256: kit.sha256 };
  }

  /** `host`'s GET /api/migrations/kit (a lost login signed in once), checked against its X-Kit-SHA256; `name` from its Content-Disposition. */
  private async fetchKit(host: MigrationHost): Promise<MigrationResult<{ bytes: Buffer; sha256: string; name?: string }>> {
    const path = '/api/migrations/kit';
    let answer;
    try {
      answer = await host.download(path, KIT_LIMIT, KIT_TIMEOUT);
      if (answer.status === 401) {
        const parsed = parseJson(answer.body.toString('utf8'));
        if (lostLogin(401, parsed.ok ? parsed.value : undefined)) {
          const signedIn = await host.signIn();
          if (!signedIn.ok) return hostFailure(signedIn);
          answer = await host.download(path, KIT_LIMIT, KIT_TIMEOUT);
        }
      }
    } catch (error) {
      return networkFailure(error, host.name);
    }
    if (answer.status !== 200) {
      const parsed = parseJson(answer.body.toString('utf8'));
      if (lostLogin(answer.status, parsed.ok ? parsed.value : undefined)) return hostFailure(authFailure('key-rejected', host.name));
      return failure('host-error', { status: answer.status, body: parsed.ok ? parsed.value : null });
    }
    const sha256 = createHash('sha256').update(answer.body).digest('hex');
    const expected = answer.headers['x-kit-sha256'];
    if (expected !== undefined && expected.toLowerCase() !== sha256) return failure('kit-corrupt');
    const named = /filename="([A-Za-z0-9._-]{1,128})"/.exec(answer.headers['content-disposition'] ?? '')?.[1];
    return { ok: true, bytes: answer.body, sha256, ...(named && !named.startsWith('.') && { name: named }) };
  }

  /**
   * 「把导出工具装进这个容器」 for 本机 Docker 里的旧容器: this Mac's host's kit (the only target such a source has), unpacked
   * to a plain tar, into a running container of `engine` (LocalMigration.installKit).
   */
  async installKit(from: MigrationSender, input: unknown): Promise<MigrationResult<{ installed: string[] }>> {
    if (!from.shown || !isRecord(input)) return refuse();
    const { engine, container } = input;
    if (!ENGINE_IDS.includes(engine as LocalEngineId) || typeof container !== 'string' || !CONTAINER_ID.test(container)) return refuse();
    const local = this.localOrFailure();
    if (!(local instanceof LocalMigration)) return local;
    const host = this.target('local');
    if ('ok' in host) return host;
    const kit = await this.fetchKit(host);
    if (!kit.ok) return kit;
    let tar: Buffer;
    try { tar = gunzipSync(kit.bytes); } catch { return failure('kit-corrupt'); }
    return local.installKit(engine as LocalEngineId, container, tar, INSTALL_KIT_SCRIPT);
  }

  private localOrFailure(): LocalMigration | MigrationFailure {
    return this.deps.hasLocal && this.local ? this.local : failure('no-local-host');
  }

  async localEngines(_from: MigrationSender) {
    const local = this.localOrFailure();
    return local instanceof LocalMigration ? local.engines() : local;
  }

  async localContainers(_from: MigrationSender, engine: unknown) {
    const local = this.localOrFailure();
    return local instanceof LocalMigration ? local.containers(engine) : local;
  }

  async localPackages(_from: MigrationSender, input: unknown) {
    const local = this.localOrFailure();
    return local instanceof LocalMigration ? local.packages(input) : local;
  }

  async pumpLocal(from: MigrationSender, input: unknown) {
    if (!from.shown) return refuse();
    const local = this.localOrFailure();
    return local instanceof LocalMigration ? local.pump(input) : local;
  }

  async cancelLocal(from: MigrationSender, jobId: unknown): Promise<MigrationRelayResult> {
    if (!from.shown) return refuse();
    const local = this.localOrFailure();
    return local instanceof LocalMigration ? local.cancel(jobId) : local;
  }
}

/** A host's partition and login as index.ts has them. */
export type MigrationRegistration = {
  ipc: Pick<IpcMain, 'handle'>;
  app: Pick<App, 'on' | 'getPath'>;
  ready: Promise<unknown>;
  quitting(): boolean;
  /** The host page whose main frame sent `event`, and whether it is shown; undefined for any other sender. */
  sender(event: IpcMainInvokeEvent): MigrationSender | undefined;
  net: Pick<Net, 'request'>;
  /** index.ts workstationSession: a remote host's memory partition, or this Mac's host's (owned). */
  partition(origin: string, owned: boolean): Session;
  remote(id: WorkstationId): { name: string; origin: string } | undefined;
  readKey(id: WorkstationId): Promise<string>;
  signInRemote(origin: string, name: string, key: string, reuse: boolean): Promise<WorkstationResult>;
  /** This Mac's host, when the app has one: whether it runs, and its login into `profile` (local-ipc.ts signInLocal). */
  local?: { running(): boolean; signIn(profile: Session): Promise<boolean> };
  userData: string;
  home: string;
  dialog: Pick<Dialog, 'showSaveDialog'>;
  window(): BaseWindow | undefined;
};

/** How often the app looks whether its own host has started, to resume mac-local jobs (design §6). */
const RESUME_POLL = 5_000;

/** The migration channels; every handler checks its sender first and rejects REFUSED for any other. */
export function registerMigration(reg: MigrationRegistration): Migrations {
  const remoteHost = (id: WorkstationId): MigrationHost | undefined => {
    const row = reg.remote(id);
    if (!row) return undefined;
    const profile = reg.partition(row.origin, false);
    return {
      name: row.name,
      request: (path, maxBody) => netRequest(reg.net, profile, row.origin, path, undefined, maxBody),
      download: netDownload(reg.net, profile, row.origin),
      async signIn() {
        const key = await reg.readKey(id).catch(() => undefined);
        return key === undefined ? authFailure('key-rejected', row.name) : reg.signInRemote(row.origin, row.name, key, true);
      },
    };
  };
  const ownHost = (): MigrationHost | undefined => {
    const local = reg.local;
    if (!local) return undefined;
    const profile = reg.partition(LOCAL_ORIGIN, true);
    return {
      name: TERM.local,
      request: (path, maxBody) => netRequest(reg.net, profile, LOCAL_ORIGIN, path, undefined, maxBody),
      download: netDownload(reg.net, profile, LOCAL_ORIGIN),
      async signIn() {
        const signedIn = local.running() && await local.signIn(profile).catch(() => false);
        return signedIn ? { ok: true } : authFailure('unreachable', TERM.local);
      },
    };
  };
  let store: Promise<SshAccess> | undefined;
  const core = new Migrations({
    host: id => id === 'local' ? ownHost() : remoteHost(id),
    hasLocal: !!reg.local,
    hostName: id => id === 'local' ? undefined : reg.remote(id)?.name,
    ssh: () => store ??= import('./ssh-identity.ts').then(({ SshStore }) => new SshStore(reg.userData)),
    async save(name) {
      const window = reg.window();
      const options = { defaultPath: join(reg.app.getPath('downloads'), name) };
      const answer = window ? await reg.dialog.showSaveDialog(window, options) : await reg.dialog.showSaveDialog(options);
      return answer.canceled || !answer.filePath ? undefined : answer.filePath;
    },
  });
  if (reg.local) {
    const running = reg.local.running;
    // The bundled Docker CLI (Kiri.app/Contents/Resources/bin/docker) beside the kiri engine.
    const docker = join(dirname(dirname(bundledEngine(reg.userData))), 'Resources', 'bin', 'docker');
    const local = core.local = new LocalMigration({
      docker, sockets: ENGINE_SOCKETS(reg.home), kiri: ['--context', 'kiri'], kiriSocket: join(reg.home, '.kiri/run/docker.sock'),
      kiriContainer: KIRI_CONTAINER, jobs: core.localJobs(), localRunning: running,
    });
    // Each time this Mac's host is up again (the app's start included), its unfinished mac-local jobs go on.
    let resumed = false;
    const watch = setInterval(() => {
      if (!running()) { resumed = false; return; }
      if (!resumed) void local.resumeAll().then(done => { if (done) resumed = true; });
    }, RESUME_POLL);
    watch.unref?.();
    reg.app.on('before-quit', () => {
      clearInterval(watch);
      local.stopAll();
    });
  }
  const handle = (channel: string, task: (from: MigrationSender, ...args: unknown[]) => unknown) => {
    reg.ipc.handle(channel, async (event, ...args: unknown[]) => {
      const from = reg.quitting() ? undefined : reg.sender(event);
      if (!from) throw new Error(REFUSED);
      await reg.ready;
      return task(from, ...args);
    });
  };
  const channel = CLIENT_MIGRATION;
  const handlers: Record<keyof ClientMigration, (from: MigrationSender, ...args: unknown[]) => unknown> = {
    relay: (from, host, request) => core.relay(from, host, request),
    connectSaved: (from, input) => core.connectSaved(from, input),
    removeKey: (from, input) => core.removeKey(from, input),
    saveKit: (from, host) => core.saveKit(from, host),
    localEngines: from => core.localEngines(from),
    localContainers: (from, engine) => core.localContainers(from, engine),
    localPackages: (from, input) => core.localPackages(from, input),
    pumpLocal: (from, input) => core.pumpLocal(from, input),
    cancelLocal: (from, jobId) => core.cancelLocal(from, jobId),
    installKit: (from, input) => core.installKit(from, input),
  };
  for (const [name, task] of Object.entries(handlers)) handle(channel[name as keyof ClientMigration], task);
  return core;
}
