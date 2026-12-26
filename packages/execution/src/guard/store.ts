import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import { CapsulesDir } from '@polyforge/workspace';
import { CapsuleJSON } from '../gitops/layout.ts';
import type { LedgerEntry, Run } from './model.ts';

/** A ticket's capsule by its real path: where its entry under `root` links to, which can be gone, or that entry itself when it is a directory. */
export function capsuleDir(root: string, wi: string): string {
  const entry = join(root, wi);
  return lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(entry) : entry;
}

/** Whether a ticket without an entry may take a directory of the workspace: a missing one, or what its killed placement left. Anything more, its own former scene included, can hold work with no other copy. */
function free(dir: string, wi: string): boolean {
  const found = lstatSync(dir, { throwIfNoEntry: false });
  if (!found) return true;
  if (!found.isDirectory()) return false;
  const names = readdirSync(dir);
  if (!names.length) return true;
  if (names.length > 1 || names[0] !== CapsuleJSON) return false;
  try { return JSON.parse(readFileSync(join(dir, CapsuleJSON), 'utf8')).work_item_id === wi; } catch { return false; }
}

/** Makes the ticket's capsule in its project's workspace and its entry under `root`, before anything is written into it; one that has a capsule keeps it. */
export function placeCapsule(root: string, workspace: string, { id, project, seq }: { id: string; project: string; seq: number }): string {
  let dir = capsuleDir(root, id);
  const placed = existsSync(dir);
  if (!placed) {
    const name = join(workspace, CapsulesDir, `${project}-${seq}`);
    dir = name;
    for (let n = 2; !free(dir, id); n++) dir = `${name}-${n}`;
    mkdirSync(dir, { recursive: true });
  }
  const identity = join(dir, CapsuleJSON);
  if (!placed || !existsSync(identity)) writeFileSync(identity, JSON.stringify({ work_item_id: id, project }));
  // The link comes last: without it a killed placement starts over and finds its directory by the identity.
  if (!placed) {
    rmSync(join(root, id), { force: true });
    symlinkSync(dir, join(root, id));
  }
  return dir;
}

/** Moves a capsule out of the next checkout's way, beside where it was: `root` can be on another mount. Answers its new path. */
export function quarantineCapsule(root: string, wi: string): string {
  const dir = capsuleDir(root, wi), aside = `${dir}.quarantined.${Date.now()}`;
  if (existsSync(dir)) renameSync(dir, aside);
  rmSync(join(root, wi), { force: true });
  return aside;
}

export class Store {
  readonly #root: string;
  constructor(root: string) {
    this.#root = root;
    mkdirSync(root, { recursive: true });
  }

  dir(wi: string): string {
    return capsuleDir(this.#root, wi);
  }

  tickets(): string[] {
    return readdirSync(this.#root, { withFileTypes: true })
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.includes('.quarantined.')).map(e => e.name);
  }

  ledger(wi: string): LedgerEntry[] {
    const path = join(this.dir(wi), 'ledger.jsonl');
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    // The newline commits a record. Never append onto a torn UTF-8 suffix.
    const size = bytes.lastIndexOf(10) + 1;
    if (size < bytes.length) truncateSync(path, size);
    if (!size) return [];
    const entries: LedgerEntry[] = bytes.toString('utf8', 0, size - 1).split('\n').map(line => JSON.parse(line));
    const opened = entries[0]?.change;
    // The clone location belongs to this station, not the author of the first entry.
    if (opened?.kind === 'run.opened' && Array.isArray(opened.lane.repos)) {
      for (const repo of opened.lane.repos) repo.dir = join(this.dir(wi), 'repos', repo.name);
    }
    return entries;
  }

  append(wi: string, entry: LedgerEntry) {
    const dir = this.dir(wi);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'ledger.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600, flush: true });
  }

  // The capsule is sealed and will be replaced by the next checkout.
  pending(wi: string): { seq: number; steps: string[]; settings: Run['settings'] } | undefined {
    const file = join(this.#root, '.overrides', wi);
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  }

  defer(run: Run, steps: string[]) {
    const { wi, seq, settings } = run;
    write(join(this.#root, '.overrides', wi), Buffer.from(JSON.stringify({ seq, steps, settings })), 0o600);
  }

  clearPending(wi: string) {
    rmSync(join(this.#root, '.overrides', wi), { force: true });
  }

  snapshot(run: Run) {
    const file = join(this.dir(run.wi), 'run.json'), bytes = Buffer.from(JSON.stringify(run) + '\n');
    // Every start replays every ticket, and an ended one's age decides when its clones go.
    if (existsSync(file) && readFileSync(file).equals(bytes)) return;
    write(file, bytes, 0o600);
  }
}
