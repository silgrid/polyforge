// repochecks.ts — `pf doctor`'s "repository checks" row: the .repo clones of the mapped workspaces whose root holds a
// manifest the verification planner reads and that declare no checks of their own.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isRepoClone, repoCloneDir, ReposDir } from '@polyforge/workspace';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { capRows, type DoctorCheckItem, type Row } from './report.ts';

const manifests = ['package.json', 'go.mod', 'pyproject.toml', 'requirements.txt', 'Cargo.toml'];

export function repoChecksCheck({ present }: Pick<DoctorRun, 'present'>): Row {
  const bare: DoctorCheckItem[] = [];
  for (const ws of present) {
    let clones;
    try {
      clones = readDir(join(ws, ReposDir));
    } catch {
      continue;
    }
    for (const { name } of clones) {
      const clone = repoCloneDir(ws, name);
      if (isRepoClone(clone) && manifests.some(file => existsSync(join(clone, file))) &&
        !existsSync(join(clone, '.polyforge/verify-scope.conf'))) bare.push({ subject: `${name} (${ws})`, name, status: 'pass' });
    }
  }
  if (!bare.length) return ['pass', 'every mapped repository with a manifest declares its checks (.polyforge/verify-scope.conf)'];
  return ['pass', `no .polyforge/verify-scope.conf, so work items run the default checks: ${capRows(bare.map(item => item.subject!)).join(', ')} — ask a session to onboard the project`, bare];
}
