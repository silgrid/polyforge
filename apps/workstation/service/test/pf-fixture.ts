// A Pf over a stand-in pf program (the test fixtures under test/fixtures/pf-*.mjs, or a script a test writes): each call
// runs the program with the call's equivalent command line (pfArgv), its stdin (pfStdin) and pf's environment (pfEnv),
// and its stdout, stderr and exit status become the PfResult `pf --json` would give (pfOutcome). The service's modules
// are tested against these fixtures; test/pf-direct.test.ts holds the same results against the real pf library.
import { execFile } from 'node:child_process';
import { createPf, pfArgv, pfEnv, pfOutcome, pfStdin } from '../pf-run.ts';
import type { Pf, PfCall, PfExecutor, PfResult } from '../pf-run.ts';

const maxOutputBytes = 8 * 1024 * 1024;

/** Runs `bin` for each call; `seen` (when given) receives each call as made. */
export function fixturePf(bin: string, seen?: PfCall[]): Pf {
  return createPf(fixtureExecutor(bin, seen));
}

/** The executor of fixturePf: one run of `bin` per call. */
export function fixtureExecutor(bin: string, seen?: PfCall[]): PfExecutor {
  return (call, { cwd, deadline }) => new Promise<PfResult>(resolve => {
    seen?.push(call);
    const { stdin, secret } = pfStdin(call);
    const child = execFile(bin, pfArgv(call), {
      cwd, env: pfEnv(), maxBuffer: maxOutputBytes, killSignal: 'SIGKILL', encoding: 'buffer', shell: false, signal: deadline,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(pfOutcome(stdout, stderr.toString('utf8'), 0, secret));
      const code = (error as NodeJS.ErrnoException).code as unknown;
      if (typeof code !== 'number') return resolve({ kind: 'refused', detail: `fixture pf did not run: ${String(code ?? error.signal)}`, exit: null });
      resolve(pfOutcome(stdout, stderr.toString('utf8'), code, secret));
    });
    // the program may exit before reading stdin; a broken pipe is not a result
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin ?? '');
  });
}

export { offlinePf } from '../pf-run.ts';
