// The 「数据迁移」 panel's requests to a target host's /api/migrations (workstation/service/migrations.ts; design
// lanes/D29/MIGX-DESIGN/design.md appendix A.1, frozen as lanes/D29/MIGX-SVC/interface.md). Two ways to reach a host: the page's own host directly (same origin,
// with the page's renewal of a lost login), and in the Mac app any other host through the main process
// (CLIENT_MIGRATION.relay, appendix A.3), which signs in to that host with its saved key and forwards
// /api/migrations/* only. Both answer the same JSON, so the panel uses one MigrationApi over either.
import { fetchWithLogin } from '../host-login.ts';
import { clientApp } from '../client-workstations.ts';
import { MIGRATION_COPY } from '../../shared/migration-copy.ts';

export const migrationsPath = '/api/migrations';
export const kitPath = '/api/migrations/kit';
/** 「⋯ → 导出」 (kept from dev.28: workstation/service/import-v02-upload.ts). */
export const exportPath = '/api/import-v02/export';

export type JobStatus = 'login' | 'ready' | 'transferring' | 'reconnecting' | 'waiting-pump' | 'verifying' | 'importable' | 'imported'
  | 'canceled' | 'failed' | 'needs-auth';

/** The service's `JobView` (MIGX-SVC/interface.md); times in epoch ms. */
export type JobView = {
  id: string;
  createdAt: number;
  updatedAt?: number;
  host: string;
  workspace: { path: string; name: string };
  source: { kind: 'ssh' | 'mac-local'; label: string; host?: string; port?: number; user?: string; container?: string; path?: string };
  status: JobStatus;
  transport?: 'samehost' | 'stream' | 'mac-local';
  fallbackReason?: string;
  sameMachine?: boolean;
  docker?: 'direct' | 'sudo' | 'denied' | 'absent';
  package?: { name: string; size: number; sha256: string };
  /** `retryIn`: seconds to the next reconnect, while `reconnecting`. */
  progress?: { received: number; size: number; rate: number; eta: number | null; stalledFor: number; attempt: number; retryIn?: number };
  error?: { code: string; message: string };
  keyRemoved: boolean;
  /** After 导入: without a Harness there is no `sessionId` and `sessionError` says why. */
  import?: { importId: string; dir: string; sessionId?: string; title?: string; sessionError?: string };
  /** In `login` only: the key line to install, the one-line command, and (no known host given) the host key to confirm. */
  publicKey?: string;
  oneLiner?: string;
  hostKey?: { line: string; fingerprint: string };
  /** mac-local: where the Mac app appends the bytes. */
  partPath?: string;
};

/** A workspace a host can take a package into. */
export type MigrationWorkspace = { path: string; name: string };
/** The host's export kit (GET /api/migrations `kit`); null: the host has none. */
export type MigrationKit = { file: string; size: number; sha256: string };
export type MigrationContainer = { id: string; name: string; image: string; state: string; candidate: boolean };
export type MigrationPackage = { path: string; size: number; mtime: number | string; sha256?: string; manifest?: Record<string, unknown> };
export type SshSource = { kind: 'ssh'; host: string; port: number; user: string; label: string; knownHost?: string };
/** This Mac's Docker (or, engine 'mac', its own files: no container); `sha256` from the package's `.sha256` file. */
export type MacLocalSource = { kind: 'mac-local'; engine: LocalSourceKind; container?: string; path: string; size: number; sha256: string };
export type ImportResult = { job: JobView; session: { id: string; title: string; harness: 'pi' | 'claude' } | { error: string } };
/** A session the host started: the page lists and opens it before the next list read. */
export type StartedSession = { id: string; title: string; harness: 'pi' | 'claude'; cwd: string };

/** A host's refusal (`status` 0: no answer), with its `code` and the body's other fields (`needed`, `free` for no-space). */
export class MigrationError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body: Record<string, unknown>;

  constructor(status: number, message: string, code?: string, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

type Method = 'GET' | 'POST' | 'DELETE';
/** One request to one host: the JSON answer, else a MigrationError. */
export type HostRequest = (method: Method, path: string, body?: unknown) => Promise<Record<string, unknown>>;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Turns a host's answer (`status`, its parsed JSON) into the body, else the MigrationError it says. */
export function answer(status: number, parsed: unknown): Record<string, unknown> {
  const body = object(parsed);
  if (status < 200 || status > 299) {
    const error = typeof body?.error === 'string' && body.error ? body.error : MIGRATION_COPY.failure.unknown(status);
    throw new MigrationError(status, error, typeof body?.code === 'string' ? body.code : undefined, body ?? {});
  }
  if (!body) throw new MigrationError(status, MIGRATION_COPY.failure.unreadable);
  return body;
}

/** The login and the package search wait on an SSH login or a find on the source machine (design §1.1: 60 s). */
const timeoutFor = (path: string) => /\/(?:login|packages)(?:\?|$)/.test(path) ? 60_000 : 30_000;

/** The page's own host, same origin. */
export const sameOriginRequest: HostRequest = async (method, path, body) => {
  let response: Response;
  try {
    response = await fetchWithLogin(path, { method, credentials: 'same-origin', redirect: 'error', cache: 'no-store', timeoutMs: timeoutFor(path),
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  } catch {
    throw new MigrationError(0, MIGRATION_COPY.failure.network, 'unreachable');
  }
  const text = await response.text().catch(() => '');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return answer(response.status, parsed);
};

// ---- The Mac app's CLIENT_MIGRATION bridge (window.polyforgeClient.migration), as frozen in lanes/D29/MIGX-MAC/
// interface.md §1. A copy of its types until lane MIGX-MAC's shared/client-app-bridge.ts reaches this branch; then
// these give way to `import type { ClientMigration, … } from '../../shared/client-app-bridge.ts'`. ----
export type LocalEngineId = 'docker-desktop' | 'docker' | 'orbstack' | 'colima';
/** 'mac': this Mac's own files (a bare-metal v0.2 pf), a typed path only. */
export type LocalSourceKind = LocalEngineId | 'mac';
export type LocalEngine = { id: LocalEngineId; socket: string; version: string };
export type MigrationFailure = {
  ok: false; code: string; message?: string; status?: number; body?: unknown; jobId?: string; detail?: string; retryAfter?: number;
};
export type MigrationResult<T extends object = object> = ({ ok: true } & T) | MigrationFailure;
export type RelayResult = MigrationResult<{ status: number; body: unknown }>;
export type MigrationBridge = {
  relay(host: string, request: { method: Method; path: string; body?: unknown }): Promise<RelayResult>;
  connectSaved(input: { target: string; source: string; workspace: string }): Promise<MigrationResult<{ job: unknown }>>;
  removeKey(input: { source: string; jobId: string }): Promise<MigrationResult>;
  saveKit(host: string): Promise<MigrationResult<{ file: string; sha256: string }>>;
  localEngines(): Promise<MigrationResult<{ engines: LocalEngine[] }>>;
  localContainers(engine: LocalEngineId): Promise<MigrationResult<{ containers: MigrationContainer[] }>>;
  localPackages(input: { engine: LocalSourceKind; container?: string; path?: string }): Promise<MigrationResult<{ packages: MigrationPackage[] }>>;
  pumpLocal(input: { jobId: string; engine: LocalSourceKind; container?: string; path: string }): Promise<MigrationResult>;
  cancelLocal(jobId: string): Promise<RelayResult>;
};

const bridgeMembers = ['relay', 'connectSaved', 'removeKey', 'saveKit', 'localEngines', 'localContainers', 'localPackages', 'pumpLocal',
  'cancelLocal'] as const satisfies readonly (keyof MigrationBridge)[];

/** The Mac app's migration bridge when it offers all of it; a browser and an older app have none (their target is this host only). */
export function migrationBridge(): MigrationBridge | undefined {
  const bridge = (clientApp() as { migration?: Partial<MigrationBridge> } | undefined)?.migration;
  return bridge && bridgeMembers.every(name => typeof bridge[name] === 'function') ? bridge as MigrationBridge : undefined;
}

/** A host other than the page's, through the main process; `name` names it in a failure. */
export function relayRequest(bridge: MigrationBridge, hostId: string, name: string): HostRequest {
  return async (method, path, body) => {
    return relayAnswer(await settleBridge(() => bridge.relay(hostId, { method, path, ...(body === undefined ? {} : { body }) })), name);
  };
}

/**
 * A bridge call whose rejection comes back as a failure: the main process rejects (REFUSED) a write from a page that is
 * not the shown one, or an argument it does not take; every other failure is a value.
 */
export async function settleBridge<T extends object>(run: () => Promise<MigrationResult<T>>): Promise<MigrationResult<T>> {
  try { return await run(); } catch { return { ok: false, code: 'refused' }; }
}

/** A relayed answer: the host's body, else its refusal or the main process's failure as a MigrationError. */
export function relayAnswer(result: RelayResult, name: string): Record<string, unknown> {
  if (!result.ok) throw bridgeError(result, name);
  return answer(result.status, result.body);
}

/** The page's words for a bridge failure without the main process's own sentence (MIGX-MAC/interface.md §1). */
const bridgeText: Record<string, (name: string, detail?: string) => string> = {
  refused: () => MIGRATION_COPY.failure.refused,
  unreachable: name => MIGRATION_COPY.failure.unreachable(name),
  timeout: name => MIGRATION_COPY.failure.unreachable(name),
  'key-rejected': name => MIGRATION_COPY.failure.keyRejected(name),
  'kit-corrupt': () => MIGRATION_COPY.failure.kitCorrupt,
  'no-local-host': () => MIGRATION_COPY.failure.noLocalHost,
  'engine-missing': () => MIGRATION_COPY.source.noEngine,
  'container-missing': () => MIGRATION_COPY.failure.containerMissing,
  'container-stopped': () => MIGRATION_COPY.source.containerStopped,
  'not-package': () => MIGRATION_COPY.source.notPackage,
  'docker-failed': (_name, detail) => MIGRATION_COPY.failure.docker(detail ?? ''),
  state: () => MIGRATION_COPY.failure.state,
};

/** A bridge call's failure as a MigrationError: a host's refusal ('host-error') keeps its status, code and body. */
export function bridgeError(result: MigrationFailure, name: string): MigrationError {
  if (typeof result.status === 'number' && result.status > 0) {
    const body = object(result.body) ?? {};
    return new MigrationError(result.status, typeof body.error === 'string' && body.error ? body.error
      : result.message ?? MIGRATION_COPY.failure.unknown(result.status), typeof body.code === 'string' ? body.code : result.code, body);
  }
  // The main process's own sentence (the target host's and the SSH codes), else the page's.
  const text = result.message ?? bridgeText[result.code]?.(name, result.detail) ?? (result.detail || MIGRATION_COPY.failure.network);
  return new MigrationError(0, text, result.code);
}

const job = (body: Record<string, unknown>): JobView => {
  const value = object(body.job);
  if (typeof value?.id !== 'string' || typeof value.status !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  return value as JobView;
};
const list = <T>(body: Record<string, unknown>, key: string): T[] => {
  const value = body[key];
  if (!Array.isArray(value)) throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  return value as T[];
};
const at = (id: string, action?: string) => `${migrationsPath}/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;

/** Appendix A.1, over one host's requests. */
export function migrationApi(request: HostRequest) {
  return {
    /**
     * The host's jobs, newest first, and its export kit; with `workspace`, that workspace's free bytes. `workspaces`: the
     * ones it can take a package into, when the host names them (the panel's ask of the service, see the handoff).
     */
    async list(workspace?: string): Promise<{ jobs: JobView[]; kit: MigrationKit | null; free?: number; workspaces?: MigrationWorkspace[] }> {
      const body = await request('GET', workspace ? `${migrationsPath}?${new URLSearchParams({ workspace })}` : migrationsPath);
      return { jobs: list<JobView>(body, 'jobs'), kit: object(body.kit) ? body.kit as MigrationKit : null,
        ...(typeof body.free === 'number' ? { free: body.free } : {}),
        ...(Array.isArray(body.workspaces) ? { workspaces: body.workspaces as MigrationWorkspace[] } : {}) };
    },
    create: async (input: { workspace: string; source: SshSource | MacLocalSource }) => job(await request('POST', migrationsPath, input)),
    login: async (id: string, input: { method: 'password'; password: string; confirmHostKey: true } | { method: 'installed'; confirmHostKey: true }) =>
      job(await request('POST', at(id, 'login'), input)),
    containers: async (id: string) => list<MigrationContainer>(await request('GET', at(id, 'containers')), 'containers'),
    async packages(id: string, container?: string, path?: string) {
      const query = new URLSearchParams({ ...(container ? { container } : {}), ...(path ? { path } : {}) }).toString();
      return list<MigrationPackage>(await request('GET', `${at(id, 'packages')}${query ? `?${query}` : ''}`), 'packages');
    },
    start: async (id: string, input: { container?: string; path: string }) => job(await request('POST', at(id, 'start'), input)),
    get: async (id: string) => job(await request('GET', at(id))),
    cancel: async (id: string) => job(await request('POST', at(id, 'cancel'))),
    retry: async (id: string) => job(await request('POST', at(id, 'retry'))),
    async importJob(id: string): Promise<ImportResult> {
      const body = await request('POST', at(id, 'import'));
      const session = object(body.session);
      if (!session) throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
      return { job: job(body), session: session as ImportResult['session'] };
    },
    remove: async (id: string) => { await request('DELETE', at(id)); },
  };
}
export type MigrationApi = ReturnType<typeof migrationApi>;

/** The kit's file name from its Content-Disposition, else the name the export skill expects. */
function kitName(disposition: string | null): string {
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '')?.[1];
  return name ? decodeURIComponent(name) : 'export-v02-kit.tar.gz';
}

/**
 * ① 「下载导出工具」 from the page's own host in a browser: the kit read with the page's login (a missing kit is
 * 404 kit-missing), handed to the browser's downloads, and its sha256 as the host names it (X-Kit-SHA256).
 */
export async function downloadKit(doc: Document = document): Promise<{ file: string; sha256: string }> {
  let response: Response;
  try { response = await fetchWithLogin(kitPath, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', timeoutMs: 120_000 }); }
  catch { throw new MigrationError(0, MIGRATION_COPY.failure.network, 'unreachable'); }
  if (!response.ok) answer(response.status, await response.json().catch(() => undefined));
  const blob = await response.blob();
  const file = kitName(response.headers.get('content-disposition'));
  const url = URL.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = file;
  link.hidden = true;
  doc.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { file, sha256: response.headers.get('x-kit-sha256') ?? '' };
}

/** 「⋯ → 导出」: the host opens the export conversation in the workspace at `path`. */
export async function exportWorkspace(path: string): Promise<StartedSession> {
  const body = await sameOriginRequest('POST', exportPath, { workspace: path });
  const session = object(body.session);
  if (typeof session?.id !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  return { ...(session as Omit<StartedSession, 'cwd'>), cwd: path };
}
