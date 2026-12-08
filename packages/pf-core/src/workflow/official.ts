// official.ts — the official lane set a host Bundle carries: `<workflows>/_official.json`, written when the Bundle is
// packed (apps/workstation/bundle/package.mjs) and covered by the Bundle's signature, so a host trusts it as far as it
// trusts its own release. A lane or schedule version whose content hash the set names is one this project released:
// a copy from a market or an install of it skips the item-by-item review, and its looser access counts as confirmed.
// Any other version is a third party's and keeps the full review.
//
//   {"version":1,"release":"<v>","lanes":[{name,kind,hash,contract}],"history":[{name,hash,release}]}
//
// The hash is the lane directory's content hash, which is the workflowArchiveHash of its archive, so a market version
// copied under its own name keeps it. history lists every official hash so far (this release's too), each with the
// release that first shipped it. A host without the file (a development checkout, an earlier Bundle) has an empty
// set; a set that cannot be read counts as empty too, so nothing is trusted by mistake.

import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join } from '../gostd/filepath.ts';
import { compareGo } from '../gostd/text.ts';
import { contentHash } from './snapshot.ts';

/** OfficialFile: the set's file under the Bundle's workflows dir. */
export const OfficialFile = '_official.json';

/** One official lane or schedule of this release. */
export interface OfficialLane {
  name: string;
  kind: 'lane' | 'schedule';
  hash: string;
  contract: number;
}

/** One official hash ever released, with the release that first shipped it. */
export interface OfficialHistory {
  name: string;
  hash: string;
  release: string;
}

export interface OfficialSet {
  version: 1;
  release: string;
  lanes: OfficialLane[];
  history: OfficialHistory[];
}

/** What a host knows about one official hash. */
export interface OfficialMatch {
  name: string;
  release: string;
}

const hashRe = /^sha256:[0-9a-f]{64}$/;

/** emptyOfficialSet: the set of a host that carries none. */
export function emptyOfficialSet(): OfficialSet {
  return { version: 1, release: '', lanes: [], history: [] };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(join(e.parentPath, e.name).slice(dir.length + 1).split('\\').join('/'));
  }
  return out;
}

/** The top-level `contract: N` of a definition file (0 when it declares none). */
function declaredContract(file: string): number {
  const m = /^contract:[ \t]*([0-9]+)[ \t]*(#.*)?$/m.exec(readFileSync(file, 'utf8'));
  return m === null ? 0 : Number(m[1]);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * buildOfficialSet: the set of the lanes and schedules under root (a Bundle's workflows dir) for release; previous,
 * the set of the release before, carries its history forward.
 */
export function buildOfficialSet(root: string, release: string, previous?: OfficialSet | null): OfficialSet {
  const lanes: OfficialLane[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    const dir = join(root, e.name);
    if (!isFile(join(dir, 'workflow.yaml'))) continue;
    lanes.push({ name: e.name, kind: 'lane', hash: contentHash(dir, filesUnder(dir)), contract: declaredContract(join(dir, 'workflow.yaml')) });
  }
  const schedules = join(root, '_schedules');
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(schedules, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  for (const e of entries) {
    const dir = join(schedules, e.name);
    if (!e.isDirectory() || !isFile(join(dir, 'schedule.yaml'))) continue;
    lanes.push({ name: e.name, kind: 'schedule', hash: contentHash(dir, filesUnder(dir)), contract: declaredContract(join(dir, 'schedule.yaml')) });
  }
  lanes.sort((a, b) => compareGo(a.kind, b.kind) || compareGo(a.name, b.name));
  const history: OfficialHistory[] = [];
  const seen = new Set<string>();
  const add = (h: OfficialHistory): void => {
    if (seen.has(h.hash)) return;
    seen.add(h.hash);
    history.push(h);
  };
  for (const h of previous?.history ?? []) add(h);
  for (const l of previous?.lanes ?? []) add({ name: l.name, hash: l.hash, release: previous!.release });
  for (const l of lanes) add({ name: l.name, hash: l.hash, release });
  return { version: 1, release, lanes, history };
}

/** parseOfficialSet: a set's JSON text checked field by field; anything else throws. */
export function parseOfficialSet(text: string): OfficialSet {
  const v = JSON.parse(text) as Partial<OfficialSet> | null;
  const str = (x: unknown): x is string => typeof x === 'string';
  if (v === null || typeof v !== 'object' || v.version !== 1 || !str(v.release) || !Array.isArray(v.lanes) || !Array.isArray(v.history)) {
    throw new Error(`${OfficialFile} is not an official lane set (version 1)`);
  }
  for (const l of v.lanes) {
    if (!str(l?.name) || (l.kind !== 'lane' && l.kind !== 'schedule') || !str(l.hash) || !hashRe.test(l.hash) || !Number.isSafeInteger(l.contract)) {
      throw new Error(`${OfficialFile} names a lane it cannot describe: ${JSON.stringify(l)}`);
    }
  }
  for (const h of v.history) {
    if (!str(h?.name) || !str(h.hash) || !hashRe.test(h.hash) || !str(h.release)) throw new Error(`${OfficialFile} has a history entry it cannot describe: ${JSON.stringify(h)}`);
  }
  return v as OfficialSet;
}

/** readOfficialSet: the set under root (empty when root carries none); a set that cannot be read throws. */
export function readOfficialSet(root: string): OfficialSet {
  if (root === '') return emptyOfficialSet();
  let text: string;
  try {
    text = readFileSync(join(root, OfficialFile), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyOfficialSet();
    throw err;
  }
  return parseOfficialSet(text);
}

/** officialOf: the official lane hash names (this release's or an earlier one's), null for a third party's. */
export function officialOf(set: OfficialSet, hash: string): OfficialMatch | null {
  if (hash === '') return null;
  const now = set.lanes.find((l) => l.hash === hash);
  if (now !== undefined) return { name: now.name, release: set.release };
  const was = set.history.find((h) => h.hash === hash);
  return was === undefined ? null : { name: was.name, release: was.release };
}

/** officialHere: officialOf over root's set; an unreadable set trusts nothing (onError hears why). */
export function officialHere(root: string, hash: string, onError?: (err: unknown) => void): OfficialMatch | null {
  try {
    return officialOf(readOfficialSet(root), hash);
  } catch (err) {
    onError?.(err);
    return null;
  }
}

/** officialLaneOf: this release's official version of lane name (null when the set names none). */
export function officialLaneOf(set: OfficialSet, name: string, kind: 'lane' | 'schedule' = 'lane'): OfficialLane | null {
  return set.lanes.find((l) => l.name === name && l.kind === kind) ?? null;
}
