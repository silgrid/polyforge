// datadir.ts — the Host data-dir layout (polyforge#286 dev.29 B2: a port
// of internal/polyforge/cellcfg/layout.go; docs/reference/config.md,
// "Data layout"): the Host root keeps the Host state; every Cell's state
// lives under <data-dir>/cells/<profile>/; layout-version gates the
// runtime.
//
// Not ported as is: cellcfg/hostlock.go (the data dir's flock'd
// daemon.lock). Its invariant — one station per data dir, so one owner per
// work item — is the station's data-dir guard <data-dir>/station.lock
// (pf-station src/engine/datalock.ts, on R1's holder record in
// config/writelock.ts; a kill -9's leftover is judged dead and taken over).
//
// The refusal texts are kept verbatim, including the ones naming
// `pf migrate cell-layout`, a verb dev.29 deletes: the texts are part of
// the byte-for-byte contract until the lane that drops the verb rewrites
// them.

import * as fs from 'node:fs';
import { goQuote, trimSpace, decodeGoString } from '../config/go/text.ts';
import { isNotExist, pathError } from '../config/go/oserr.ts';
import { base, closeQuiet, createTemp, dir, fsPath, join, mkdirAll, readFile, removeQuiet, rename, writeAll } from '../atomicfile/goos.ts';

export const LayoutVersionFile = 'layout-version';
export const CurrentLayout = 'cells-v1';
export const CellsDirName = 'cells';
/**
 * AcceptedWorkMarker is stamped in cells/default by the Host when it first
 * serves a migrated data dir, before any Cell writes state on the new
 * layout: it closes the rollback window.
 */
export const AcceptedWorkMarker = 'migration-accepted-work';
/** MigrationDirName holds the migration manifests and the pre-migration copies of the files the migration rewrites in place. */
export const MigrationDirName = 'migration';

/**
 * CellMembers are the per-Cell state items (files and directories) a Cell
 * writes under its directory; the migration moves the old root's copies of
 * them into cells/default.
 */
export const CellMembers: readonly string[] = Object.freeze([
  'daemon-id', 'machine-key', 'runtime-state.json', 'claiming.json',
  'submit-queue.json', 'manual-models.json', 'events', 'git', 'bar-runs',
  'model-health.json', 'task-reports', 'step-agent', 'step-agent-sessions',
  'claude-config', 'summarize-cwd', 'analysis-queue.json',
]);

/** cellDir answers a Cell's state directory. */
export function cellDir(dataDir: string, profile: string): string {
  return join(dataDir, CellsDirName, profile);
}

/** readLayoutVersion answers the data dir's layout version ("" = none); a read failure throws Go's PathError text. */
export function readLayoutVersion(dataDir: string): string {
  let raw: Buffer;
  try {
    raw = readFile(join(dataDir, LayoutVersionFile));
  } catch (err) {
    if (isNotExist(err)) return '';
    throw err;
  }
  return trimSpace(decodeGoString(raw));
}

/** oldLayoutItems lists the pre-Cell state items present in the data dir's root (empty = nothing to migrate). */
export function oldLayoutItems(dataDir: string): string[] {
  const out: string[] = [];
  for (const m of CellMembers) {
    try {
      fs.lstatSync(fsPath(join(dataDir, m)));
      out.push(m);
    } catch {
      // absent or unreadable: not an item
    }
  }
  return out;
}

const migrateHint = 'run `pf migrate cell-layout` (plan) then `pf migrate cell-layout --apply` with the daemon stopped';

/**
 * checkLayout gates the runtime on the data dir's layout: the current
 * version passes; a different version is refused; no version over
 * pre-Cell state is refused naming the migration (never auto-migrated);
 * no version over no state is a fresh data dir (fresh=true: the caller
 * initializes it with initLayout). A refusal throws Go's text.
 */
export function checkLayout(dataDir: string): { fresh: boolean } {
  const v = readLayoutVersion(dataDir);
  switch (v) {
    case CurrentLayout:
      return { fresh: false };
    case '': {
      const old = oldLayoutItems(dataDir);
      if (old.length > 0) {
        throw new Error(`data dir ${dataDir} carries the pre-Cell layout (${old.join(', ')}) and no ${LayoutVersionFile}: ${migrateHint}`);
      }
      return { fresh: true };
    }
    default:
      throw new Error(`data dir ${dataDir} has layout version ${goQuote(v)}, this runtime needs ${goQuote(CurrentLayout)}: upgrade or downgrade pf to match, or ${migrateHint}`);
  }
}

/** initLayout writes the current layout version into a fresh data dir (creating it and cells/). */
export function initLayout(dataDir: string): void {
  mkdirAll(join(dataDir, CellsDirName), 0o755);
  writeAtomic(join(dataDir, LayoutVersionFile), Buffer.from(CurrentLayout + '\n'), 0o644);
}

/**
 * writeAtomic is layout.go's own writer: a `.<base>.tmp-<decimal uint32>`
 * temp beside path, written, chmodded, fsynced, closed and renamed; the
 * temp is removed on every path (a no-op after the rename). No parent
 * directory fsync — unlike atomicfile.write.
 */
function writeAtomic(path: string, data: Uint8Array, mode: number): void {
  const { fd, name } = createTemp(dir(path), '.' + base(path) + '.tmp-*');
  try {
    try {
      writeAll(fd, name, data);
    } catch (err) {
      closeQuiet(fd);
      throw err;
    }
    try {
      fs.fchmodSync(fd, mode);
    } catch (err) {
      closeQuiet(fd);
      throw pathError('chmod', name, err);
    }
    try {
      fs.fsyncSync(fd);
    } catch (err) {
      closeQuiet(fd);
      throw pathError('sync', name, err);
    }
    try {
      fs.closeSync(fd);
    } catch (err) {
      throw pathError('close', name, err);
    }
    rename(name, path);
  } finally {
    removeQuiet(name);
  }
}
