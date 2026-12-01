// The remote hosts this Mac knows: userData/remote-workstations.json (0600, never a key) and one key file per host in
// userData/remote-workstation-keys/ (0700; each file 0600, format byte 0 then the UTF-8 key, as local-auth.ts writes
// the local password). Both sit in userData, the same trust boundary as the local password: no keychain, no
// safeStorage. Every write goes through one promise queue, since page and launcher requests interleave.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkstationId, WorkstationInstall } from '../shared/client-app-bridge.ts';
import { installPathIssue, keyIssue, MAX_KEY_BYTES, nameIssue, parseOrigin } from '../shared/workstation-install.ts';
import type { WorkstationIssue } from '../shared/workstation-install.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

export const REMOTE_LIST_FILE = 'remote-workstations.json';
export const REMOTE_KEYS_DIR = 'remote-workstation-keys';
/** The id of the host the app showed last, read at the next start. */
export const LAST_WORKSTATION_FILE = 'last-workstation';
export const LOCAL_ID = 'local';
const remoteId = /^r-[0-9a-f]{16}$/;
const maxListBytes = 1024 * 1024;

export type RemoteRecord = { id: WorkstationId; name: string; origin: string; install?: WorkstationInstall };
/** The file-system calls the store makes; a test replaces one to make it fail. */
export type StoreFs = Pick<typeof fsPromises, 'open' | 'writeFile' | 'rename' | 'rm' | 'mkdir' | 'readdir' | 'lstat'>;
export type StoreResult<T> = ({ ok: true } & T) | WorkstationIssue;

export function isRemoteId(id: unknown): id is WorkstationId {
  return typeof id === 'string' && remoteId.test(id);
}

function sameInstall(value: unknown): WorkstationInstall | undefined {
  const install = value as WorkstationInstall;
  if (!install || typeof install !== 'object' || Object.keys(install).length !== 5) return undefined;
  const { scheme, host, port, dataDir, workspaceDir } = install;
  if ((scheme !== 'https' && scheme !== 'http') || typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      installPathIssue(dataDir, workspaceDir)) return undefined;
  return { scheme, host, port, dataDir, workspaceDir };
}

/** A saved row exactly as this module writes it, or undefined. */
function record(value: unknown): RemoteRecord | undefined {
  const row = value as Record<string, unknown>;
  if (!row || typeof row !== 'object') return undefined;
  const keys = Object.keys(row);
  if (!isRemoteId(row.id) || typeof row.name !== 'string' || row.name !== row.name.trim() || nameIssue(row.name, [])) return undefined;
  const address = parseOrigin(row.origin);
  if (!address.ok || address.origin !== row.origin || address.origin === LOCAL_ORIGIN) return undefined;
  if (row.install === undefined) return keys.length === 3 ? { id: row.id, name: row.name, origin: row.origin } : undefined;
  const install = sameInstall(row.install);
  return install && keys.length === 4 ? { id: row.id, name: row.name, origin: row.origin, install } : undefined;
}

function invalidList(): never {
  throw new Error('Invalid remote host list.');
}

/** The uid that must own the files; absent off POSIX. */
const uid = () => process.getuid?.();

export class RemoteWorkstations {
  readonly listPath: string;
  readonly keysDir: string;
  readonly lastPath: string;
  private rows: RemoteRecord[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(userData: string, private readonly fs: StoreFs = fsPromises, private readonly now: () => Date = () => new Date()) {
    this.listPath = join(userData, REMOTE_LIST_FILE);
    this.keysDir = join(userData, REMOTE_KEYS_DIR);
    this.lastPath = join(userData, LAST_WORKSTATION_FILE);
  }

  /** The saved remote hosts, in the order added. */
  list(): RemoteRecord[] {
    return this.rows.map(row => ({ ...row, ...(row.install && { install: { ...row.install } }) }));
  }

  get(id: WorkstationId): RemoteRecord | undefined {
    return this.list().find(row => row.id === id);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Reads the list once at start. A damaged list (not JSON of schema 1, the wrong mode or owner, a link) is renamed
   * to remote-workstations.json.invalid-<time> and the app starts with none; `invalid` names that file, and orphan
   * keys are kept for a manual repair. With a readable list, key files of hosts no longer listed are removed: they
   * are left by a crash between the two writes of an add or a remove.
   */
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
    const file = await this.fs.open(this.listPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (!file) return [];
    try {
      const st = await file.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== uid() || st.nlink !== 1 || st.size > maxListBytes) invalidList();
      const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile()));
      if (doc?.schema !== 1 || !Array.isArray(doc.workstations) || Object.keys(doc).length !== 2) invalidList();
      const rows = (doc.workstations as unknown[]).map(record);
      if (rows.some(row => !row)) invalidList();
      const valid = rows as RemoteRecord[];
      const unique = (values: string[]) => new Set(values).size === values.length;
      if (!unique(valid.map(row => row.id)) || !unique(valid.map(row => row.name)) || !unique(valid.map(row => row.origin))) invalidList();
      return valid;
    } finally { await file.close(); }
  }

  private async keysDirectory(create: boolean): Promise<boolean> {
    const st = await this.fs.lstat(this.keysDir).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    if (!st) {
      if (!create) return false;
      await this.fs.mkdir(this.keysDir, { mode: 0o700 });
      await this.syncDirectory(join(this.keysDir, '..'));
      return true;
    }
    if (!st.isDirectory() || (st.mode & 0o777) !== 0o700 || st.uid !== uid()) throw new Error('Invalid remote host key directory.');
    return true;
  }

  private async removeOrphans() {
    if (!await this.keysDirectory(false)) return;
    const listed = new Set(this.rows.map(row => row.id));
    for (const name of await this.fs.readdir(this.keysDir)) {
      if (!listed.has(name)) await this.fs.rm(join(this.keysDir, name), { force: true, recursive: true });
    }
  }

  private async syncDirectory(path: string) {
    const dir = await this.fs.open(path, constants.O_RDONLY);
    try { await dir.sync(); } finally { await dir.close(); }
  }

  /** Writes `bytes` to `path` (0600) through a temporary file and a rename, then syncs the directory. */
  private async writeAtomic(path: string, bytes: Buffer, directory: string) {
    const pending = `${path}.${randomBytes(8).toString('hex')}`;
    try {
      await this.fs.writeFile(pending, bytes, { mode: 0o600, flag: 'wx', flush: true });
      await this.fs.rename(pending, path);
    } finally { await this.fs.rm(pending, { force: true }); }
    await this.syncDirectory(directory);
  }

  private async writeList(rows: RemoteRecord[]) {
    const doc = { schema: 1, workstations: rows };
    await this.writeAtomic(this.listPath, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`), join(this.listPath, '..'));
    this.rows = rows;
  }

  private async writeKey(id: WorkstationId, key: string) {
    await this.keysDirectory(true);
    await this.writeAtomic(join(this.keysDir, id), Buffer.concat([Buffer.from([0]), Buffer.from(key, 'utf8')]), this.keysDir);
  }

  /** The saved key of `id`; throws when it is missing or its file is not a private key file. */
  async readKey(id: WorkstationId): Promise<string> {
    if (!isRemoteId(id)) throw new Error('Invalid remote host id.');
    await this.keysDirectory(false);
    const file = await this.fs.open(join(this.keysDir, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await file.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== uid() || st.nlink !== 1 || st.size > 1 + MAX_KEY_BYTES) {
        throw new Error('Invalid remote host key file.');
      }
      const [format, ...data] = await file.readFile();
      const key = format === 0 ? new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(data)) : '';
      if (keyIssue(key)) throw new Error('Invalid remote host key.');
      return key;
    } finally { await file.close(); }
  }

  /** Checks a name and an origin against the other saved hosts; `except` is the host being changed. */
  private issue(name: string | undefined, origin: string | undefined, except?: WorkstationId): WorkstationIssue | undefined {
    const others = this.rows.filter(row => row.id !== except);
    if (name !== undefined) {
      const found = nameIssue(name, others.map(row => row.name));
      if (found) return found;
    }
    if (origin !== undefined) {
      const address = parseOrigin(origin);
      if (!address.ok) return address;
      if (address.origin === LOCAL_ORIGIN) return { ok: false, code: 'duplicate', field: 'address', message: WORKSTATION_COPY.err.isLocal };
      if (others.some(row => row.origin === address.origin)) {
        return { ok: false, code: 'duplicate', field: 'address', message: WORKSTATION_COPY.err.duplicate };
      }
    }
  }

  /** Saves a new host: its key first, then the list; a failed list write removes the key again. */
  add(input: { name: string; origin: string; key: string; install?: WorkstationInstall }): Promise<StoreResult<{ record: RemoteRecord }>> {
    return this.serial(async () => {
      const found = this.issue(input.name, input.origin) ?? keyIssue(input.key);
      if (found) return found;
      const install = input.install && sameInstall(input.install);
      if (input.install && !install) return { ok: false, code: 'invalid', field: 'dataDir', message: WORKSTATION_COPY.err.dataDir } as const;
      const address = parseOrigin(input.origin);
      if (!address.ok) return address;
      const row: RemoteRecord = { id: `r-${randomBytes(8).toString('hex')}`, name: input.name.trim(), origin: address.origin, ...(install && { install }) };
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

  /** Changes a host's name, origin or key (an empty or missing key keeps the saved one); the id stays. */
  update(id: WorkstationId, change: { name?: string; origin?: string; key?: string }): Promise<StoreResult<{ record: RemoteRecord }>> {
    return this.serial(async () => {
      const index = this.rows.findIndex(row => row.id === id);
      if (index < 0) return { ok: false, code: 'invalid', field: 'name', message: WORKSTATION_COPY.fail.notFound } as const;
      const found = this.issue(change.name, change.origin, id) ?? (change.key ? keyIssue(change.key) : undefined);
      if (found) return found;
      const current = this.rows[index];
      const origin = change.origin === undefined ? current.origin : (parseOrigin(change.origin) as { origin: string }).origin;
      const row: RemoteRecord = { ...current, ...(change.name !== undefined && { name: change.name.trim() }), origin };
      // The install parameters describe the address the host was installed with; a new address drops them.
      if (origin !== current.origin) delete row.install;
      if (change.key) await this.writeKey(id, change.key);
      if (row.name !== current.name || row.origin !== current.origin || !!row.install !== !!current.install) {
        await this.writeList(this.rows.map(other => other.id === id ? row : other));
      }
      return { ok: true, record: { ...row } };
    });
  }

  /** Removes a host: the list first, then its key. Returns false for an unknown id. */
  remove(id: WorkstationId): Promise<boolean> {
    return this.serial(async () => {
      if (!this.rows.some(row => row.id === id)) return false;
      await this.writeList(this.rows.filter(row => row.id !== id));
      await this.fs.rm(join(this.keysDir, id), { force: true });
      return true;
    });
  }

  /** The host shown last ('local' or a remote id), if it was saved and still looks like an id. */
  async readLast(): Promise<WorkstationId | undefined> {
    try {
      const file = await this.fs.open(this.lastPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = await file.stat();
        if (!st.isFile() || st.size > 64) return undefined;
        const id = (await file.readFile()).toString('utf8').trim();
        return id === LOCAL_ID || isRemoteId(id) ? id : undefined;
      } finally { await file.close(); }
    } catch { return undefined; }
  }

  /** Records the host now shown, for the next start. */
  saveLast(id: WorkstationId): Promise<void> {
    return this.serial(() => this.writeAtomic(this.lastPath, Buffer.from(`${id}\n`), join(this.lastPath, '..')));
  }
}
