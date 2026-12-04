// @polyforge/pf-core/crashpoint — the deterministic kill -9 of the crash tests (polyforge#286 dev.29 K0 F2; Go:
// internal/polyforge/crashpoint/crashpoint.go). at() SIGKILLs the process when the PF_CRASH_AT environment
// variable, read once when this module loads, names the point it is called with, so a test can kill the station
// at an exact step of its work and assert what the restart makes of the state left behind. With the variable unset
// at() does nothing. The point names are the contract's CRASHPOINTS (@polyforge/pf-core/contract).

/** EnvVar names the crash point the process dies at. */
export const EnvVar = 'PF_CRASH_AT';

const configured = process.env[EnvVar] ?? '';

/** At: SIGKILL (no finally block, no flush runs) when point is the configured crash point. */
export function at(point: string): void {
  if (configured === '' || configured !== point) return;
  process.kill(process.pid, 'SIGKILL');
  // Go's `select {}`: nothing after the kill runs while the signal lands.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
