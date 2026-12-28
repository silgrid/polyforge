// The Host data-dir layout (docs/reference/config.md, "Data layout"); layout-version gates the runtime. No verb of this
// release migrates a data dir from before Cells: the refusal names the last release whose pf does.

import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { diskBytes, layoutContents, layoutError, missing } from './entries.ts';
import { byteText, diagnosticString, write } from '@polyforge/kernel';

export const LayoutVersionFile = 'layout-version';
export const CurrentLayout = 'cells-v1';
export const HubsDirName = 'cells';
/**
 * Stamped in cells/default when the Host first serves a migrated data dir, before any Cell writes on the new layout: it
 * closes the rollback window.
 */
export const AcceptedWorkMarker = 'migration-accepted-work';
/** The migration's manifests and its copies of the files it rewrites in place. */
export const MigrationDirName = 'migration';

/** What a Cell writes under its directory; the migration moves the old root's copies of them into cells/default. */
export const CellMembers: readonly string[] = Object.freeze([
  'daemon-id', 'machine-key', 'runtime-state.json', 'claiming.json',
  'submit-queue.json', 'manual-models.json', 'events', 'git', 'bar-runs',
  'task-reports', 'step-agent', 'step-agent-sessions',
  'claude-config', 'summarize-cwd',
]);

export function hubDir(dataDir: string, profile: string): string {
  return join(dataDir, HubsDirName, profile).replace(/\/$/, '');
}

/** "" = none; a read failure throws. */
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

/** The state from before Cells in the data dir's root; empty = nothing to migrate. */
export function oldLayoutItems(dataDir: string): string[] {
  const out: string[] = [];
  for (const m of CellMembers) {
    try {
      fs.lstatSync(diskBytes(join(dataDir, m)));
      out.push(m);
    } catch {
    }
  }
  return out;
}

/**
 * No version over old state is refused, naming the release that migrates it: it is never migrated by itself. No version
 * over no state is a fresh data dir, which the caller initializes with initLayout.
 */
export function checkLayout(dataDir: string): { fresh: boolean } {
  const v = readLayoutVersion(dataDir);
  switch (v) {
    case CurrentLayout:
      return { fresh: false };
    case '': {
      const old = oldLayoutItems(dataDir);
      if (old.length > 0) {
        throw new Error(`data dir ${dataDir} carries the pre-Cell layout (${old.join(', ')}) and no ${LayoutVersionFile}: stop the host, run \`pf migrate cell-layout --apply --data-dir ${dataDir}\` with the pf of GitHub release v0.2.4 (the last one that has it), then start the host again`);
      }
      return { fresh: true };
    }
    default:
      throw new Error(`data dir ${dataDir} has layout version ${diagnosticString(v)}, this runtime needs ${diagnosticString(CurrentLayout)}: start the Polyforge version that wrote it`);
  }
}

/** Creates the data dir and cells/ too. */
export function initLayout(dataDir: string): void {
  const dir = join(dataDir, HubsDirName);
  try { fs.mkdirSync(diskBytes(dir), { recursive: true, mode: 0o755 }); }
  catch (err) {
    const at = (err as NodeJS.ErrnoException).code === 'ENOTDIR' ? dirname(dir) : dir;
    throw layoutError('mkdir', at, err);
  }
  write(join(dataDir, LayoutVersionFile), Buffer.from(CurrentLayout + '\n'), 0o644);
}
