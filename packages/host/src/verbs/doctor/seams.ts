// What the doctor's tests replace; production code reads these through this one object.

import { dataDir } from '@polyforge/settings';
import { lookPathSync } from '@polyforge/kernel';
import { hubDir } from '@polyforge/workspace';
import type { LookPath } from './host.ts';
import type { Env } from './ladder.ts';

export const seams = {
  now: (): Date => new Date(),
  lookPath: (env: Env): LookPath => (name) => lookPathSync(name, env.PATH ?? ''),
  devNull: '/dev/null',
  /** extra KEY=VALUE pairs of the git identity probes (tests: GIT_CONFIG_NOSYSTEM=1) */
  identityEnv: [] as string[],
  hubDataDir: (home: string, cell: string): string => hubDir(dataDir(home), cell),
};
