// datadir.ts — the Host data-dir layout (polyforge#286 dev.29 B2: a port
// of internal/polyforge/cellcfg/layout.go; docs/reference/config.md,
// "Data layout"): the Host root keeps the Host state; every Cell's state
// lives under <data-dir>/cells/<profile>/; layout-version gates the
// runtime.
//
// Not ported here: cellcfg/hostlock.go (the data dir's flock'd
// daemon.lock). The station takes that same lock — one engine per data
// dir, so one owner per work item, a dev.28 Go daemon included — in
// pf-station src/engine/datalock.ts (flock(1) on <data-dir>/daemon.lock,
// held by a child for the station's lifetime).
//
// The refusal texts are kept verbatim, including the ones naming
// `pf migrate cell-layout`, a verb dev.29 deletes: the texts are part of
// the byte-for-byte contract until the lane that drops the verb rewrites
// them.

import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { diskBytes, layoutContents, layoutError, missing } from './entries.ts';
import { byteText, diagnosticString, write } from '@polyforge/kernel';

export const LayoutVersionFile = 'layout-version';
export const CurrentLayout = 'cells-v1';
export const HubsDirName = 'cells';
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
  'task-reports', 'step-agent', 'step-agent-sessions',
  'claude-config', 'summarize-cwd', 'analysis-queue.json',
]);

/** cellDir answers a Cell's state directory. */
export function hubDir(dataDir: string, profile: string): string {
  return join(dataDir, HubsDirName, profile).replace(/\/$/, '');
}

/** readLayoutVersion answers the data dir's layout version ("" = none); a read failure throws Go's PathError text. */
export function readLayoutVersion(dataDir: string): string {
  let raw: Buffer;
  try {
    raw = layoutContents(join(dataDir, LayoutVersionFile));
  } catch (err) {
    if (missing(err)) return '';
    throw err;
  }
  return byteText(raw).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

/** oldLayoutItems lists the pre-Cell state items present in the data dir's root (empty = nothing to migrate). */
export function oldLayoutItems(dataDir: string): string[] {
  const out: string[] = [];
  for (const m of CellMembers) {
    try {
      fs.lstatSync(diskBytes(join(dataDir, m)));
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
      throw new Error(`data dir ${dataDir} has layout version ${diagnosticString(v)}, this runtime needs ${diagnosticString(CurrentLayout)}: upgrade or downgrade pf to match, or ${migrateHint}`);
  }
}

/** initLayout writes the current layout version into a fresh data dir (creating it and cells/). */
export function initLayout(dataDir: string): void {
  const dir = join(dataDir, HubsDirName);
  try { fs.mkdirSync(diskBytes(dir), { recursive: true, mode: 0o755 }); }
  catch (err) {
    const at = (err as NodeJS.ErrnoException).code === 'ENOTDIR' ? dirname(dir) : dir;
    throw layoutError('mkdir', at, err);
  }
  write(join(dataDir, LayoutVersionFile), Buffer.from(CurrentLayout + '\n'), 0o644);
}
