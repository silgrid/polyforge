// at() SIGKILLs the process when PF_CRASH_AT, read once when this module loads, names its point, so a test can kill the
// station at an exact step and check what the restart makes of the state left behind. The names are the contract's
// CRASHPOINTS.

export const EnvVar = 'PF_CRASH_AT';

const configured = process.env[EnvVar] ?? '';

/** No finally block and no flush runs. */
export function at(point: string): void {
  if (configured === '' || configured !== point) return;
  process.kill(process.pid, 'SIGKILL');
  // Nothing after the kill may run while the signal lands.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
