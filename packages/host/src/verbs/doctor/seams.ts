import { dataDir } from '@polyforge/settings';
import { lookPathSync } from '@polyforge/kernel';
import { hubDir } from '@polyforge/workspace';
import type { LookPath } from './host.ts';
import type { Env } from './ladder.ts';

export const seams = {
  now: (): Date => new Date(),
  lookPath: (env: Env): LookPath => (name) => lookPathSync(name, env.PATH ?? ''),
  devNull: '/dev/null',
  identityEnv: {} as Env,
  hubDataDir: (home: string, cell: string): string => hubDir(dataDir(home), cell),
};
