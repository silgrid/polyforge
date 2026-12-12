// seams.ts — the doctor's test seams (polyforge#286 dev.29 C8; Go: the
// package variables the doctor tests swap — diskStat, measureEntry,
// exec.LookPath / ProbePython passed into the rows, os.DevNull, time.Now).
// Production code reads them through this one object; a test overrides a
// member and restores it.

import { dataDir, probePython, type PythonProbe } from '../../../../settings/src/index.ts';
import { lookPathSync } from '@polyforge/kernel';
import { cellDir } from '../../../../workspace/src/index.ts';
import type { LookPath } from './host.ts';
import type { Env } from './ladder.ts';

export const seams = {
  /** time.Now */
  now: (): Date => new Date(),
  /** exec.LookPath over the invocation's PATH */
  lookPath: (env: Env): LookPath => (name) => lookPathSync(name, env.PATH ?? ''),
  /** ProbePython */
  probePython: (env: Env): PythonProbe => probePython(env),
  /** os.DevNull */
  devNull: '/dev/null',
  /** extra KEY=VALUE pairs of the git identity probes (tests: GIT_CONFIG_NOSYSTEM=1) */
  identityEnv: [] as string[],
  /** cellcfg.CellDir(DataDir(home), cell) */
  cellDataDir: (home: string, cell: string): string => cellDir(dataDir(home), cell),
};
