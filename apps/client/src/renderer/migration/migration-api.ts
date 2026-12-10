// The 「数据迁移」 page's and the workspace menu's requests to this host (workstation/service/import-v02-upload.ts), same
// origin, with the page's renewal of a lost login.
import { fetchWithLogin } from '../host-login.ts';
import { MIGRATION_COPY } from '../../shared/migration-copy.ts';
import type { ExportKit } from '../../shared/migration-copy.ts';
import { isRecord, record } from '../../shared/wire.ts';

export const kitPath = '/api/import-v02/kit';
export const importPath = '/api/import-v02/import';
export const exportPath = '/api/import-v02/export';

/** The contract and the published export skill this host names; `kit` null: the host has none (run from source). */
export type KitInfo = { contract: string; kit: ExportKit | null };
/** A session the host started: the page lists and opens it before the next list read. */
export type StartedSession = { id: string; title: string; harness: 'pi' | 'claude'; cwd: string };
/** 「导入」's answer: the landed package and its conversation, or why none was opened. */
export type Imported = { pkg8: string; duplicate: boolean; session: StartedSession | { error: string } };

/** A host's refusal (`status` 0: no answer), with its `code` and the body's other fields. */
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

/** Turns a host's answer (`status`, its parsed JSON) into the body, else the MigrationError it says. */
export function answer(status: number, parsed: unknown): Record<string, unknown> {
  const body = record(parsed);
  if (status < 200 || status > 299) {
    const error = typeof body.error === 'string' && body.error ? body.error : MIGRATION_COPY.failure.unknown(status);
    throw new MigrationError(status, error, typeof body.code === 'string' ? body.code : undefined, body);
  }
  if (!isRecord(parsed)) throw new MigrationError(status, MIGRATION_COPY.failure.unreadable);
  return parsed;
}

/** 「导入」 hashes the whole package on the host before it answers. */
const timeoutFor = (path: string) => path === importPath ? 600_000 : 30_000;

async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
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
}

export async function readKit(): Promise<KitInfo> {
  const body = await request('GET', kitPath);
  const kit = record(body.kit);
  if (typeof body.contract !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  if (body.kit === null) return { contract: body.contract, kit: null };
  if (typeof kit.url !== 'string' || typeof kit.sha256 !== 'string' || typeof kit.size !== 'number') {
    throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  }
  return { contract: body.contract, kit: { url: kit.url, sha256: kit.sha256, size: kit.size } };
}

/** 「导入」: the host lands the one package in the workspace's v02-import/ and opens its import conversation. */
export async function importDropped(path: string): Promise<Imported> {
  const body = await request('POST', importPath, { workspace: path });
  const landed = record(body.import);
  const session = record(body.session);
  if (typeof landed.importId !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  const pkg8 = landed.importId.slice(0, 8);
  const duplicate = body.duplicate === true;
  if (typeof session.error === 'string') return { pkg8, duplicate, session: { error: session.error } };
  if (typeof session.id !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  return { pkg8, duplicate, session: { ...(session as Omit<StartedSession, 'cwd'>), cwd: path } };
}

/** 「⋯ → 导出」: the host opens the export conversation in the workspace at `path`. */
export async function exportWorkspace(path: string): Promise<StartedSession> {
  const body = await request('POST', exportPath, { workspace: path });
  const session = record(body.session);
  if (typeof session.id !== 'string') throw new MigrationError(200, MIGRATION_COPY.failure.unreadable);
  return { ...(session as Omit<StartedSession, 'cwd'>), cwd: path };
}
