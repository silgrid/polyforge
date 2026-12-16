// Polyforge Dev's one-time import offer: read the channel client's saved hosts and SSH trust beside this userData and
// copy the whitelist into an empty dev userData. Source files are only read; copies are private atomic writes.
// The importing marker is written first and the host list last: an interruption leaves a resumable partial import,
// never a half-copied target that looks finished or mixes the dev client's own identity with the source's.
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writePrivateAtomic } from './private-file.ts';
import { IMPORT_OFFER } from '../launcher/bridge.ts';
import type { ImportResult as BridgeImportResult, ImportStatus } from '../launcher/bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

export { IMPORT_OFFER };
export type ImportResult =
  | (Extract<BridgeImportResult, { ok: true }> & { notice?: string })
  | Extract<BridgeImportResult, { ok: false }>;
export type { ImportStatus };

export const DEV_CLIENT_NAME = 'Polyforge Dev';
const SOURCE_CLIENT_NAME = 'Polyforge';
export const IMPORT_MARKER = 'imported-from-polyforge.json';
const LIST_FILE = 'remote-workstations.json';
const KEYS_DIR = 'remote-workstation-keys';
const SSH_DIR = 'ssh';
const SSH_FILES = ['id_ed25519', 'id_ed25519.pub', 'known_hosts', 'targets.json', 'aihub-targets.json'];
type MarkerChoice = 'importing' | 'imported' | 'skipped';

async function exists(path: string): Promise<boolean> {
  return fs.lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function hostCount(root: string): Promise<number> {
  const bytes = await fs.readFile(join(root, LIST_FILE)).catch(() => undefined);
  if (!bytes) return 0;
  try {
    const doc = JSON.parse(bytes.toString('utf8')) as { workstations?: unknown };
    return Array.isArray(doc.workstations) ? doc.workstations.length : 0;
  } catch { return 0; }
}

async function hasSourceData(source: string): Promise<boolean> {
  if (await exists(join(source, LIST_FILE))) return true;
  for (const name of ['id_ed25519', 'known_hosts', 'targets.json']) {
    if (await exists(join(source, SSH_DIR, name))) return true;
  }
  return false;
}

/** Whether the dev userData already holds hosts, SSH trust or keys of its own (a partial import carries a marker). */
async function hasTargetData(userData: string): Promise<boolean> {
  if (await exists(join(userData, LIST_FILE))) return true;
  for (const name of SSH_FILES) if (await exists(join(userData, SSH_DIR, name))) return true;
  if (await exists(join(userData, KEYS_DIR))) {
    const names = await fs.readdir(join(userData, KEYS_DIR)).catch(() => [] as string[]);
    if (names.length > 0) return true;
  }
  return false;
}

async function readMarker(userData: string): Promise<{ exists: boolean; choice?: string; bytes?: Buffer }> {
  const path = join(userData, IMPORT_MARKER);
  if (!await exists(path)) return { exists: false };
  const bytes = await fs.readFile(path).catch(() => undefined);
  if (!bytes) return { exists: true };
  try {
    const body = JSON.parse(bytes.toString('utf8')) as { choice?: unknown };
    return { exists: true, ...(typeof body?.choice === 'string' && { choice: body.choice }), bytes };
  } catch {
    return { exists: true, bytes };
  }
}

async function writeMarker(userData: string, choice: MarkerChoice) {
  await fs.mkdir(userData, { recursive: true, mode: 0o700 });
  const body = { schema: 1, source: 'Polyforge', choice, at: new Date().toISOString() };
  await writePrivateAtomic(fs, join(userData, IMPORT_MARKER), Buffer.from(`${JSON.stringify(body)}\n`));
}

/** Reads only; the launcher asks before anything is copied. A marker still `importing` keeps the offer available so
 * the run can finish the partial copy from where it stopped. */
export async function importOffer({ appData, userData, appName }: {
  appData: string; userData: string; appName: string;
}): Promise<ImportStatus> {
  if (appName !== DEV_CLIENT_NAME || userData !== join(appData, DEV_CLIENT_NAME)) return { available: false };
  const marker = await readMarker(userData);
  if (marker.exists && marker.choice !== 'importing') return { available: false };
  if (!marker.exists && await hasTargetData(userData)) return { available: false };
  const source = join(appData, SOURCE_CLIENT_NAME);
  return await hasSourceData(source) ? { available: true, source, hosts: await hostCount(source) } : { available: false };
}

export async function importFromPolyforge({ appData, userData }: { appData: string; userData: string }): Promise<ImportResult> {
  const source = join(appData, SOURCE_CLIENT_NAME);
  try {
    if (userData !== join(appData, DEV_CLIENT_NAME)) return { ok: false, message: '只能导入到 Polyforge Dev 的数据目录。' };
    const marker = await readMarker(userData);
    if (marker.exists && marker.choice !== 'importing') return { ok: false, message: '导入已处理，不能再次导入。' };
    if (!await hasSourceData(source)) return { ok: false, message: '没有可导入的 Polyforge 数据。' };
    if (!marker.exists && await hasTargetData(userData)) return { ok: false, message: 'Polyforge Dev 已有自己的主机或 SSH 数据，不能覆盖导入。' };

    // A resumed import into a target that already has its own SSH identity skips the SSH group as a whole.
    const skipSsh = marker.exists && marker.choice === 'importing' && await exists(join(userData, SSH_DIR, 'id_ed25519'));
    const rels: string[] = [];
    if (await exists(join(source, KEYS_DIR))) {
      for (const name of (await fs.readdir(join(source, KEYS_DIR))).sort()) {
        const found = await fs.lstat(join(source, KEYS_DIR, name));
        if (found.isFile()) rels.push(join(KEYS_DIR, name));
      }
    }
    if (!skipSsh) for (const name of SSH_FILES) if (await exists(join(source, SSH_DIR, name))) rels.push(join(SSH_DIR, name));
    // The host list goes last: only once every selected key and SSH file is in place does the target look like a host list.
    if (await exists(join(source, LIST_FILE))) rels.push(LIST_FILE);

    const previousMarker = marker.exists ? marker.bytes : undefined;
    const userDataExisted = await exists(userData);
    await fs.mkdir(userData, { recursive: true, mode: 0o700 });
    let markerWritten = false;
    const created: string[] = [];
    const createdDirs: string[] = [];
    const copied: string[] = [];
    try {
      await writeMarker(userData, 'importing');
      markerWritten = true;
      for (const rel of rels) {
        const destination = join(userData, rel);
        if (await exists(destination)) continue;
        const bytes = await fs.readFile(join(source, rel));
        const parent = dirname(destination);
        if (parent !== userData && !await exists(parent)) {
          await fs.mkdir(parent, { recursive: true, mode: 0o700 });
          createdDirs.push(parent);
        }
        await writePrivateAtomic(fs, destination, bytes);
        created.push(destination);
        copied.push(rel);
      }
      await writeMarker(userData, 'imported');
      return { ok: true, hosts: await hostCount(userData), copied,
        ...(skipSsh && { notice: WORKSTATION_COPY.importHosts.sshSkipped }) };
    } catch (error) {
      for (const path of created.reverse()) await fs.rm(path, { force: true }).catch(() => {});
      for (const dir of createdDirs.reverse()) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (markerWritten) {
        if (previousMarker !== undefined) await writePrivateAtomic(fs, join(userData, IMPORT_MARKER), previousMarker).catch(() => {});
        else await fs.rm(join(userData, IMPORT_MARKER), { force: true }).catch(() => {});
      }
      if (!userDataExisted) await fs.rm(userData, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function skipImport(userData: string): Promise<void> {
  return writeMarker(userData, 'skipped');
}
