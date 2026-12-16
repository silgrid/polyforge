// Polyforge Dev's one-time import offer: read the channel client's saved hosts and SSH trust beside this userData and
// copy the whitelist into an empty dev userData. Source files are only read; copies are private atomic writes.
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writePrivateAtomic } from './private-file.ts';
import { IMPORT_OFFER } from '../launcher/bridge.ts';
import type { ImportResult, ImportStatus } from '../launcher/bridge.ts';

export { IMPORT_OFFER };
export type { ImportResult, ImportStatus };

export const DEV_CLIENT_NAME = 'Polyforge Dev';
const SOURCE_CLIENT_NAME = 'Polyforge';
export const IMPORT_MARKER = 'imported-from-polyforge.json';
const LIST_FILE = 'remote-workstations.json';
const KEYS_DIR = 'remote-workstation-keys';
const SSH_DIR = 'ssh';
const SSH_FILES = ['id_ed25519', 'id_ed25519.pub', 'known_hosts', 'targets.json', 'aihub-targets.json'];

async function exists(path: string): Promise<boolean> {
  return fs.lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function hostCount(source: string): Promise<number> {
  const bytes = await fs.readFile(join(source, LIST_FILE)).catch(() => undefined);
  if (!bytes) return 0;
  try {
    const doc = JSON.parse(bytes.toString('utf8')) as { workstations?: unknown };
    return Array.isArray(doc.workstations) ? doc.workstations.length : 0;
  } catch { return 0; }
}

async function writeMarker(userData: string, choice: 'imported' | 'skipped') {
  await fs.mkdir(userData, { recursive: true, mode: 0o700 });
  const body = { schema: 1, source: 'Polyforge', choice, at: new Date().toISOString() };
  await writePrivateAtomic(fs, join(userData, IMPORT_MARKER), Buffer.from(`${JSON.stringify(body)}\n`));
}

/** Reads only; the launcher asks before anything is copied. */
export async function importOffer({ appData, userData, appName }: {
  appData: string; userData: string; appName: string;
}): Promise<ImportStatus> {
  if (appName !== DEV_CLIENT_NAME || userData !== join(appData, DEV_CLIENT_NAME)) return { available: false };
  if (await exists(join(userData, IMPORT_MARKER))) return { available: false };
  if (await exists(join(userData, LIST_FILE)) || await exists(join(userData, SSH_DIR, 'id_ed25519'))) return { available: false };
  const source = join(appData, SOURCE_CLIENT_NAME);
  const hasSource = await exists(join(source, LIST_FILE)) || await exists(join(source, SSH_DIR, 'id_ed25519')) ||
    await exists(join(source, SSH_DIR, 'known_hosts')) || await exists(join(source, SSH_DIR, 'targets.json'));
  return hasSource ? { available: true, source, hosts: await hostCount(source) } : { available: false };
}

export async function importFromPolyforge({ appData, userData }: { appData: string; userData: string }): Promise<ImportResult> {
  const source = join(appData, SOURCE_CLIENT_NAME);
  try {
    const rels: string[] = [];
    if (await exists(join(source, LIST_FILE))) rels.push(LIST_FILE);
    if (await exists(join(source, KEYS_DIR))) {
      for (const name of await fs.readdir(join(source, KEYS_DIR))) {
        const found = await fs.lstat(join(source, KEYS_DIR, name));
        if (found.isFile()) rels.push(join(KEYS_DIR, name));
      }
    }
    for (const name of SSH_FILES) if (await exists(join(source, SSH_DIR, name))) rels.push(join(SSH_DIR, name));
    const copies: { rel: string; bytes: Buffer }[] = [];
    for (const rel of rels) copies.push({ rel, bytes: await fs.readFile(join(source, rel)) });
    await fs.mkdir(userData, { recursive: true, mode: 0o700 });
    const created: string[] = [];
    const createdDirs: string[] = [];
    const copied: string[] = [];
    try {
      for (const { rel, bytes } of copies) {
        const destination = join(userData, rel);
        if (await exists(destination)) continue;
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
      return { ok: true, hosts: await hostCount(source), copied };
    } catch (error) {
      for (const path of created.reverse()) await fs.rm(path, { force: true }).catch(() => {});
      for (const dir of createdDirs.reverse()) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function skipImport(userData: string): Promise<void> {
  return writeMarker(userData, 'skipped');
}
