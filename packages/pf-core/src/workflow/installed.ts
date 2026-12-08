// installed.ts — a host's installed lanes: one lane tree under its data dir (<data-dir>/workflows/), the workflows dir
// its engine runs. The Bundle's workflows dir is only the factory source: syncInstalled brings it in before the engine
// starts (docs/reference/workflow-contract.md, "Installed lanes").
//
//   <local>/_*                the host program's trees (_shared, _schema, _authoring, _official.json): the release's, whole
//   <local>/<lane>/           an installed lane, a factory one or the owner's own
//   <local>/_butler/          the butler's handbook: synced as a lane is (the owner may edit it and restore it)
//   <local>/_installed.json   {version:1, release, lanes:{<name>:{factory_hash, origin, update?, retired?}}}
//   <local>/.tmp-*            a lane being swapped in; whatever is left of one at the next sync is removed
//
// Crash safety: every lane is copied to a .tmp- directory and renamed into place, the record written last and
// atomically, so a sync cut short anywhere ends, at the next run, where a whole one would. A lane the owner changed
// is never overwritten by a sync; only restoreFactory replaces it.

import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { at } from '../crashpoint/index.ts';
import { join } from '../gostd/filepath.ts';
import { laneDirHash } from './lanepin.ts';
import { OfficialFile, officialOf, readOfficialSet, type OfficialSet } from './official.ts';

/** InstalledLanesDir: the installed lanes' directory under the host data dir. */
export const InstalledLanesDir = 'workflows';

/** InstalledFile: the record of the installed lanes, beside them. */
export const InstalledFile = '_installed.json';

export interface InstalledEntry {
  /** the factory version this lane was last reconciled with ('' for the owner's own lane) */
  factory_hash: string;
  origin: 'factory' | 'user';
  /** a newer factory version the owner has not taken: their edited copy stays until they choose */
  update?: string;
  /** a factory lane the release no longer ships: kept as it is */
  retired?: boolean;
}

export interface InstalledRecord {
  version: 1;
  release: string;
  lanes: Record<string, InstalledEntry>;
}

/** One installed lane as a list shows it. */
export interface InstalledRow {
  name: string;
  origin: 'factory' | 'user';
  /** factory: as shipped; modified: edited; update: edited and a newer factory version waits; user: the owner's; retired */
  state: 'factory' | 'modified' | 'update' | 'user' | 'retired';
  hash: string;
  factory_hash: string;
  update?: string;
}

const tmpPrefix = '.tmp-';

/** EditableHostTrees: the `_` trees an owner may edit; a sync treats each as a factory lane, never replacing an edit. */
export const EditableHostTrees: readonly string[] = ['_butler'];

/** isFactorySource: dir is a Bundle's workflows dir (the packer writes its official set); a dev checkout is not. */
export function isFactorySource(dir: string): boolean {
  try {
    return fs.statSync(join(dir, OfficialFile)).isFile() && fs.statSync(join(dir, '_shared')).isDirectory();
  } catch {
    return false;
  }
}

/** readInstalled: the record under local; none (empty) when absent or unreadable — a sync then judges lanes by content. */
export function readInstalled(local: string): InstalledRecord {
  try {
    const v = JSON.parse(fs.readFileSync(join(local, InstalledFile), 'utf8')) as Partial<InstalledRecord> | null;
    if (v !== null && typeof v === 'object' && v.version === 1 && typeof v.release === 'string' && v.lanes !== null && typeof v.lanes === 'object') {
      return v as InstalledRecord;
    }
  } catch {
    // absent or broken: nothing recorded
  }
  return { version: 1, release: '', lanes: {} };
}

/** hasInstalledRecord: local is a host's installed lane tree (it carries the record); a development checkout is not. */
export function hasInstalledRecord(local: string): boolean {
  return fs.existsSync(join(local, InstalledFile));
}

function writeInstalled(local: string, rec: InstalledRecord): void {
  const tmp = join(local, `${tmpPrefix}${InstalledFile}-${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o644 });
  fs.renameSync(tmp, join(local, InstalledFile));
}

/** laneNames: the lane directories under root and the editable host trees it carries, in name order. */
function laneNames(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && (!e.name.startsWith('_') || EditableHostTrees.includes(e.name)))
    .map((e) => e.name)
    .sort();
}

function hashOr(dir: string): string {
  try {
    return laneDirHash(dir);
  } catch {
    return '';
  }
}

/** replace: src copied over local/name through a .tmp- directory (a missing src removes it). */
function replace(src: string | null, local: string, name: string): void {
  const tag = randomBytes(4).toString('hex');
  const dst = join(local, name);
  let staged = '';
  if (src !== null) {
    staged = join(local, `${tmpPrefix}${name}-${tag}`);
    fs.cpSync(src, staged, { recursive: true, verbatimSymlinks: true });
  }
  const old = join(local, `${tmpPrefix}old-${name}-${tag}`);
  if (fs.existsSync(dst)) {
    fs.renameSync(dst, old);
    at('installed.lane-swapping');
  }
  if (staged !== '') fs.renameSync(staged, dst);
  fs.rmSync(old, { recursive: true, force: true });
}

/**
 * syncInstalled: the factory source brought into the installed tree local. The host program's `_` trees are
 * replaced whole; a factory lane missing here is installed, one unchanged since its last install (or matching any
 * official version so far) follows the release, one the owner edited stays and is flagged with the new version; the
 * owner's own lanes and the lanes the release stopped shipping stay. Throws when factory is no factory source.
 */
export function syncInstalled(factory: string, local: string): InstalledRecord {
  if (!isFactorySource(factory)) throw new Error(`${factory} is not a factory lane set (no ${OfficialFile} or _shared)`);
  const official: OfficialSet = readOfficialSet(factory);
  fs.mkdirSync(local, { recursive: true, mode: 0o755 });
  for (const n of fs.readdirSync(local)) if (n.startsWith(tmpPrefix)) fs.rmSync(join(local, n), { recursive: true, force: true });
  const before = readInstalled(local);
  // the host program's trees: exactly the release's
  const shipped = new Set(fs.readdirSync(factory).filter((n) => n.startsWith('_') && !EditableHostTrees.includes(n)));
  for (const n of fs.readdirSync(local)) {
    if (n.startsWith('_') && n !== InstalledFile && !shipped.has(n) && !EditableHostTrees.includes(n)) fs.rmSync(join(local, n), { recursive: true, force: true });
  }
  for (const n of shipped) {
    const src = join(factory, n);
    if (fs.statSync(src).isDirectory()) {
      replace(src, local, n);
    } else {
      const tmp = join(local, `${tmpPrefix}${n}-${randomBytes(4).toString('hex')}`);
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, join(local, n));
    }
  }
  const lanes: Record<string, InstalledEntry> = {};
  const factoryLanes = laneNames(factory);
  for (const name of factoryLanes) {
    const fh = laneDirHash(join(factory, name));
    const was = before.lanes[name];
    const here = fs.existsSync(join(local, name)) ? hashOr(join(local, name)) : null;
    if (here === null || here === fh || (was !== undefined && was.origin === 'factory' && here === was.factory_hash) || officialOf(official, here) !== null) {
      if (here !== fh) replace(join(factory, name), local, name);
      lanes[name] = { factory_hash: fh, origin: 'factory' };
      continue;
    }
    const base = was?.factory_hash ?? '';
    lanes[name] = { factory_hash: base, origin: was?.origin ?? 'factory', ...(fh !== base ? { update: fh } : {}) };
  }
  for (const name of laneNames(local)) {
    if (factoryLanes.includes(name)) continue;
    const was = before.lanes[name];
    lanes[name] = was !== undefined && was.origin === 'factory'
      ? { factory_hash: was.factory_hash, origin: 'factory', retired: true }
      : { factory_hash: '', origin: 'user' };
  }
  const rec: InstalledRecord = { version: 1, release: official.release, lanes };
  writeInstalled(local, rec);
  return rec;
}

/** installedState: every installed lane under local, in name order, with its state. */
export function installedState(local: string): InstalledRow[] {
  const rec = readInstalled(local);
  let names: string[];
  try {
    names = laneNames(local);
  } catch {
    return [];
  }
  return names.map((name) => {
    const e = rec.lanes[name] ?? { factory_hash: '', origin: 'user' as const };
    const hash = hashOr(join(local, name));
    let state: InstalledRow['state'];
    if (e.retired === true) state = 'retired';
    else if (e.update !== undefined) state = 'update';
    else if (e.origin === 'user') state = 'user';
    else state = hash === e.factory_hash ? 'factory' : 'modified';
    return { name, origin: e.origin, state, hash, factory_hash: e.factory_hash, ...(e.update !== undefined ? { update: e.update } : {}) };
  });
}

/** restoreFactory: the factory lane name put back over the installed one (throws for a lane the release does not ship). */
export function restoreFactory(factory: string, local: string, name: string): void {
  if (!laneNames(factory).includes(name)) throw new Error(`${name} is not a factory lane of this release`);
  const fh = laneDirHash(join(factory, name));
  replace(join(factory, name), local, name);
  const rec = readInstalled(local);
  rec.lanes[name] = { factory_hash: fh, origin: 'factory' };
  writeInstalled(local, rec);
}

/**
 * saveInstalled: the lane directory src put in place as the installed lane name; a name the record does not know joins
 * as the owner's own, a factory lane saved over stays a factory lane (its state reads modified).
 */
export function saveInstalled(src: string, local: string, name: string): void {
  replace(src, local, name);
  const rec = readInstalled(local);
  if (rec.lanes[name] === undefined) {
    rec.lanes[name] = { factory_hash: '', origin: 'user' };
    writeInstalled(local, rec);
  }
}

/**
 * removeInstalled: the installed lane name removed — the owner's own, or a factory lane the release no longer ships. A
 * factory lane the release ships is refused: the next sync would install it again; restoreFactory puts it back instead.
 */
export function removeInstalled(local: string, name: string): void {
  const rec = readInstalled(local);
  const e = rec.lanes[name];
  if (!fs.existsSync(join(local, name))) throw new Error(`no installed lane ${name}`);
  if (e !== undefined && e.origin === 'factory' && e.retired !== true) throw new Error(`${name} is a factory lane: restore it instead`);
  replace(null, local, name);
  if (e !== undefined) {
    delete rec.lanes[name];
    writeInstalled(local, rec);
  }
}

/** keepMine: the owner keeps their edited lane name; the waiting factory version is no longer offered. */
export function keepMine(local: string, name: string): void {
  const rec = readInstalled(local);
  const e = rec.lanes[name];
  if (e === undefined || !fs.existsSync(join(local, name))) throw new Error(`no installed lane ${name}`);
  if (e.update !== undefined) {
    rec.lanes[name] = { factory_hash: e.update, origin: e.origin };
    writeInstalled(local, rec);
  }
}
