// The remote hosts this Mac knows: remote-workstations.json (never a key) and one key file per host in
// remote-workstation-keys/, format byte 0 then the UTF-8 key. Private files in userData (private-file.ts) are the trust
// boundary: no keychain, no safeStorage. Every write goes through one promise queue, since page and launcher requests
// interleave.
import { randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkstationId } from '../shared/client-app-bridge.ts';
import { keyIssue, MAX_KEY_BYTES } from '../shared/workstation-install.ts';
import type { WorkstationIssue } from '../shared/workstation-install.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { ProxyMode } from './host-proxy.ts';
import { privateDirectory, readPrivateFile, serialQueue, writePrivateAtomic } from './private-file.ts';

export const REMOTE_LIST_FILE = 'remote-workstations.json';
export const REMOTE_KEYS_DIR = 'remote-workstation-keys';
/** The id of the host the app showed last, read at the next start. */
export const LAST_WORKSTATION_FILE = 'last-workstation';
export const LOCAL_ID = 'local';
const remoteId = /^r-[0-9a-f]{16}$/;
const maxListBytes = 1024 * 1024;

/** Absent `proxy`: through this Mac's system proxy. `cert`: the host's own certificate, pinned in its partition. */
export type RemoteRecord = { id: WorkstationId; name: string; origin: string; proxy?: 'direct'; cert?: string };
type Network = { proxy?: ProxyMode; cert?: string };
/** The calls the store makes; a test replaces one to make it fail. */
export type StoreFs = Pick<typeof fsPromises, 'open' | 'writeFile' | 'rename' | 'rm' | 'mkdir' | 'readdir' | 'lstat'>;
type StoreResult<T> = ({ ok: true } & T) | WorkstationIssue;

export function isRemoteId(id: unknown): id is WorkstationId {
  return typeof id === 'string' && remoteId.test(id);
}

/** The list is this module's own private file, so the fields are taken as read. */
function record(value: unknown): RemoteRecord {
  const row = value as Record<string, unknown>;
  return { id: row.id as WorkstationId, name: row.name as string, origin: row.origin as string,
    ...(row.proxy === 'direct' && { proxy: 'direct' as const }), ...(typeof row.cert === 'string' && { cert: row.cert }) };
}

/** An absent `cert` keeps the saved pin. */
function network(change: Network): Pick<RemoteRecord, 'proxy' | 'cert'> {
  return { ...(change.proxy === 'direct' && { proxy: 'direct' as const }),
    ...(change.cert !== undefined && { cert: change.cert }) };
}

function invalidList(): never {
  throw new Error('Invalid remote host list.');
}

const duplicateOrigin = { ok: false, code: 'duplicate', field: 'address', message: WORKSTATION_COPY.err.duplicate } as const;

export class RemoteWorkstations {
  readonly listPath: string;
  readonly keysDir: string;
  readonly lastPath: string;
  private rows: RemoteRecord[] = [];
  private readonly serial = serialQueue();

  private readonly fs: StoreFs;
  private readonly now: () => Date;

  constructor(userData: string, fs: StoreFs = fsPromises, now: () => Date = () => new Date()) {
    this.fs = fs;
    this.now = now;
    this.listPath = join(userData, REMOTE_LIST_FILE);
    this.keysDir = join(userData, REMOTE_KEYS_DIR);
    this.lastPath = join(userData, LAST_WORKSTATION_FILE);
  }

    /** In the order added. */
  list(): RemoteRecord[] {
    return this.rows.map(row => ({ ...row }));
  }

  get(id: WorkstationId): RemoteRecord | undefined {
    return this.list().find(row => row.id === id);
  }

    /** A damaged list is renamed to remote-workstations.json.invalid-<time> (`invalid`) and the app starts with none; its keys
     * are kept for a manual repair. With a readable list, key files of hosts not on it are removed: a crash between the two
     * writes of an add or a remove leaves them. */
  load(): Promise<{ invalid?: string }> {
    return this.serial(async () => {
      let rows: RemoteRecord[];
      try {
        rows = await this.readList();
      } catch {
        const invalid = `${this.listPath}.invalid-${this.now().toISOString().replace(/[:.]/g, '-')}`;
        this.rows = [];
        try {
          await this.fs.rename(this.listPath, invalid);
        } catch { return { invalid: this.listPath }; }
        return { invalid };
      }
      this.rows = rows;
      await this.removeOrphans().catch(error => console.error('Cannot remove orphan remote host keys:', error));
      return {};
    });
  }

  private async readList(): Promise<RemoteRecord[]> {
    const bytes = await readPrivateFile(this.fs, this.listPath, maxListBytes, 'Invalid remote host list.')
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (!bytes) return [];
    const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as { schema?: unknown; workstations?: unknown };
    if (doc?.schema !== 1 || !Array.isArray(doc.workstations)) invalidList();
    return (doc.workstations as unknown[]).map(record);
  }

  private keysDirectory(create: boolean): Promise<boolean> {
    return privateDirectory(this.fs, this.keysDir, create, 'Invalid remote host key directory.');
  }

  private async removeOrphans() {
    if (!await this.keysDirectory(false)) return;
    const listed = new Set(this.rows.map(row => row.id));
    for (const name of await this.fs.readdir(this.keysDir)) {
      if (!listed.has(name)) await this.fs.rm(join(this.keysDir, name), { force: true, recursive: true });
    }
  }

  private writeAtomic(path: string, bytes: Buffer) {
    return writePrivateAtomic(this.fs, path, bytes);
  }

  private async writeList(rows: RemoteRecord[]) {
    const doc = { schema: 1, workstations: rows };
    await this.writeAtomic(this.listPath, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`));
    this.rows = rows;
  }

  private async writeKey(id: WorkstationId, key: string) {
    await this.keysDirectory(true);
    await this.writeAtomic(join(this.keysDir, id), Buffer.concat([Buffer.from([0]), Buffer.from(key, 'utf8')]));
  }

    /** Throws when it is missing or its file is not a private key file. */
  async readKey(id: WorkstationId): Promise<string> {
    if (!isRemoteId(id)) throw new Error('Invalid remote host id.');
    await this.keysDirectory(false);
    const [format, ...data] = await readPrivateFile(this.fs, join(this.keysDir, id), 1 + MAX_KEY_BYTES, 'Invalid remote host key file.');
    const key = format === 0 ? new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(data)) : '';
    if (keyIssue(key)) throw new Error('Invalid remote host key.');
    return key;
  }

    /** The key first, then the list; a failed list write removes the key again. Two rows never share one origin. */
  add(input: { name: string; origin: string; key: string } & Network): Promise<StoreResult<{ record: RemoteRecord }>> {
    return this.serial(async () => {
      if (this.rows.some(row => row.origin === input.origin)) return duplicateOrigin;
      const row: RemoteRecord = { id: `r-${randomBytes(8).toString('hex')}`, name: input.name.trim(), origin: input.origin, ...network(input) };
      await this.writeKey(row.id, input.key);
      try {
        await this.writeList([...this.rows, row]);
      } catch (error) {
        await this.fs.rm(join(this.keysDir, row.id), { force: true }).catch(() => {});
        throw error;
      }
      return { ok: true, record: { ...row } };
    });
  }

    /** An empty or missing key keeps the saved one. */
  update(id: WorkstationId, change: { name?: string; origin?: string; key?: string } & Network): Promise<StoreResult<{ record: RemoteRecord }>> {
    return this.serial(async () => {
      const index = this.rows.findIndex(row => row.id === id);
      if (index < 0) return { ok: false, code: 'invalid', field: 'name', message: WORKSTATION_COPY.fail.notFound } as const;
      const current = this.rows[index]!;
      const { proxy: _proxy, ...rest } = current;
      const row: RemoteRecord = { ...rest, ...(change.name !== undefined && { name: change.name.trim() }),
        origin: change.origin ?? current.origin,
        ...network({ proxy: change.proxy ?? current.proxy ?? 'system', ...(change.cert !== undefined && { cert: change.cert }) }) };
      if (this.rows.some(other => other.id !== id && other.origin === row.origin)) return duplicateOrigin;
      if (change.key) await this.writeKey(id, change.key);
      if (JSON.stringify(row) !== JSON.stringify(current)) await this.writeList(this.rows.map(other => other.id === id ? row : other));
      return { ok: true, record: { ...row } };
    });
  }

    /** The list first, then the key. False for an unknown id. */
  remove(id: WorkstationId): Promise<boolean> {
    return this.serial(async () => {
      if (!this.rows.some(row => row.id === id)) return false;
      await this.writeList(this.rows.filter(row => row.id !== id));
      await this.fs.rm(join(this.keysDir, id), { force: true });
      return true;
    });
  }

    /** Undefined unless one was saved and still looks like an id. */
  async readLast(): Promise<WorkstationId | undefined> {
    const id = (await readPrivateFile(this.fs, this.lastPath, 64).catch(() => undefined))?.toString('utf8').trim();
    return id === LOCAL_ID || isRemoteId(id) ? id : undefined;
  }

  saveLast(id: WorkstationId): Promise<void> {
    return this.serial(() => this.writeAtomic(this.lastPath, Buffer.from(`${id}\n`)));
  }
}
