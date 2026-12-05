// seams.ts — the doctor's test seams (polyforge#286 dev.29 C8; Go: the
// package variables the doctor tests swap — diskStat, measureEntry,
// exec.LookPath / ProbePython passed into the rows, os.DevNull, time.Now).
// Production code reads them through this one object; a test overrides a
// member and restores it.

import { dataDir } from '@polyforge/pf-core/config';
import { cellDir } from '@polyforge/pf-core/layout';
import { lookPath, environ } from './proc.ts';
import { probePythonWith, type LookPath, type ProbePython } from './host.ts';
import type { Env } from './ladder.ts';

export const seams = {
  /** time.Now */
  now: (): Date => new Date(),
  /** exec.LookPath over the invocation's PATH */
  lookPath: (env: Env): LookPath => (name) => lookPath(name, env.PATH ?? '') ?? new Error(`exec: "${name}": executable file not found in $PATH`),
  /** ProbePython */
  probePython: (env: Env): ProbePython => probePythonWith(environ(env), env.PATH ?? ''),
  /** os.DevNull */
  devNull: '/dev/null',
  /** extra KEY=VALUE pairs of the git identity probes (tests: GIT_CONFIG_NOSYSTEM=1) */
  identityEnv: [] as string[],
  /** cellcfg.CellDir(DataDir(home), cell) */
  cellDataDir: (home: string, cell: string): string => cellDir(dataDir(home), cell),
};
