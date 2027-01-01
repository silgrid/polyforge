import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDir as capsuleDir, Store as Ledgers, type LaneSnapshot } from '@polyforge/workflow/host';
import { CapsulesDir } from '@polyforge/workspace';
import { CapsuleJSON } from '../gitops/layout.ts';

export { capsuleDir };

function free(dir: string, wi: string): boolean {
  const found = lstatSync(dir, { throwIfNoEntry: false });
  if (!found) return true;
  if (!found.isDirectory()) return false;
  const names = readdirSync(dir);
  if (!names.length) return true;
  if (names.length > 1 || names[0] !== CapsuleJSON) return false;
  try { return JSON.parse(readFileSync(join(dir, CapsuleJSON), 'utf8')).work_item_id === wi; } catch { return false; }
}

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
  if (!placed) {
    rmSync(join(root, id), { force: true });
    symlinkSync(dir, join(root, id));
  }
  return dir;
}

export function quarantineCapsule(root: string, wi: string): string {
  const dir = capsuleDir(root, wi), aside = `${dir}.quarantined.${Date.now()}`;
  if (existsSync(dir)) renameSync(dir, aside);
  rmSync(join(root, wi), { force: true });
  return aside;
}

export function reopenRepos(lane: LaneSnapshot, dir: string) {
  if (!Array.isArray(lane.repos)) return;
  for (const repo of lane.repos as { name: string; dir: string }[]) repo.dir = join(dir, 'repos', repo.name);
}

export class Store extends Ledgers {
  constructor(root: string) {
    super(root, wi => capsuleDir(root, wi), reopenRepos);
  }
}
