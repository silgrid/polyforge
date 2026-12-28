// The "repository checks" row: clones with a manifest the verification planner reads that declare no checks of their
// own.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mappedClones } from './clones.ts';
import type { DoctorRun } from './ladder.ts';
import { capRows, type DoctorCheckItem, type Row } from './report.ts';

const manifests = ['package.json', 'go.mod', 'pyproject.toml', 'requirements.txt', 'Cargo.toml'];

export function repoChecksCheck({ present }: Pick<DoctorRun, 'present'>): Row {
  const bare = mappedClones(present)
    .filter(({ dir }) => manifests.some(file => existsSync(join(dir, file))) && !existsSync(join(dir, '.polyforge/verify-scope.conf')))
    .map(({ ws, name }): DoctorCheckItem => ({ subject: `${name} (${ws})`, name, status: 'pass' }));
  if (!bare.length) return ['pass', 'every mapped repository with a manifest declares its checks (.polyforge/verify-scope.conf)'];
  return ['pass', `no .polyforge/verify-scope.conf, so work items run the default checks: ${capRows(bare.map(item => item.subject!)).join(', ')} — ask a session to onboard the project`, bare];
}
