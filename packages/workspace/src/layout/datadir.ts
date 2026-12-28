import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { diskBytes, layoutContents, layoutError, missing } from './entries.ts';
import { byteText, diagnosticString, write } from '@polyforge/kernel';

export const LayoutVersionFile = 'layout-version';
export const CurrentLayout = 'cells-v1';
export const HubsDirName = 'cells';

export const CellMembers: readonly string[] = Object.freeze([
  'daemon-id', 'machine-key', 'runtime-state.json', 'claiming.json',
  'submit-queue.json', 'manual-models.json', 'events', 'git', 'bar-runs',
  'task-reports', 'step-agent', 'step-agent-sessions',
  'claude-config', 'summarize-cwd',
]);

export function hubDir(dataDir: string, profile: string): string {
  return join(dataDir, HubsDirName, profile).replace(/\/$/, '');
}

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

export function checkLayout(dataDir: string): { fresh: boolean } {
  const v = readLayoutVersion(dataDir);
  switch (v) {
    case CurrentLayout:
      return { fresh: false };
    case '': {
      const old = oldLayoutItems(dataDir);
      if (old.length > 0) {
        throw new Error(`data dir ${dataDir} carries the pre-Cell layout (${old.join(', ')}) and no ${LayoutVersionFile}: this layout is too old for this version to use`);
      }
      return { fresh: true };
    }
    default:
      throw new Error(`data dir ${dataDir} has layout version ${diagnosticString(v)}, this runtime needs ${diagnosticString(CurrentLayout)}: start the Polyforge version that wrote it`);
  }
}

export function initLayout(dataDir: string): void {
  const dir = join(dataDir, HubsDirName);
  try { fs.mkdirSync(diskBytes(dir), { recursive: true, mode: 0o755 }); }
  catch (err) {
    const at = (err as NodeJS.ErrnoException).code === 'ENOTDIR' ? dirname(dir) : dir;
    throw layoutError('mkdir', at, err);
  }
  write(join(dataDir, LayoutVersionFile), Buffer.from(CurrentLayout + '\n'), 0o644);
}
