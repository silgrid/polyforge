export const EnvVar = 'PF_CRASH_AT';

const configured = process.env[EnvVar] ?? '';

export function at(point: string): void {
  if (configured === '' || configured !== point) return;
  process.kill(process.pid, 'SIGKILL');
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
