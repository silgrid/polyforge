// carries: apps/workstation/service/system-packages.ts
// The driver system-packages-image.sh runs inside a throwaway container of the host's base image (no compiler), as
// root, with the state directory bound from outside: the real module, the real apt-get against the real Ubuntu
// sources. `install`: install build-essential from the page's action, then gcc compiles and runs a C file. `rebuilt`
// (a new container on the same state directory): the list names build-essential, the container lacks it, startup()
// reinstalls it in the background, gcc works again. `nonroot` (as uid 1000): not-root, nothing runs. Prints one JSON line.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSystemPackages } from '../system-packages.ts';
import type { SystemPackagesView } from '../system-packages.ts';

const [phase, state] = process.argv.slice(2);
if (!['install', 'rebuilt', 'nonroot'].includes(phase) || !state) throw new Error('usage: system-packages-image.ts install|rebuilt|nonroot STATE');
mkdirSync(join(state, 'components'), { recursive: true });
const bootstrap = join(state, '..', 'bundle.mjs');
writeFileSync(bootstrap, '');
const control = createServer();
control.listen(join(state, 'components', 'control.sock'));
await once(control, 'listening');
const packages = createSystemPackages({ state, bootstrap });

async function settled(): Promise<SystemPackagesView> {
  const deadline = Date.now() + 20 * 60_000;
  for (;;) {
    const view = await packages.view();
    if (view.job && view.job.state !== 'running') return view;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(view)}`);
    await delay(500);
  }
}

function compile(): string {
  writeFileSync('/tmp/hello.c', '#include <stdio.h>\nint main(void) { puts("hello from gcc"); return 0; }\n');
  execFileSync('gcc', ['-o', '/tmp/hello', '/tmp/hello.c']);
  return execFileSync('/tmp/hello', { encoding: 'utf8' }).trim();
}

const out: Record<string, unknown> = { phase };
const before = await packages.view();
out.before = { support: before.support, reason: before.reason, missing: before.missing, auto: before.auto, mirror: before.mirror };
if (phase === 'install') {
  await packages.act({ action: 'install', names: ['build-essential'] }, () => {});
  const after = await settled();
  out.job = { state: after.job?.state, step: after.job?.step, elapsedMs: after.job?.elapsedMs, error: after.job?.error,
    tail: after.job?.log.slice(-3) };
  out.after = { packages: after.packages, missing: after.missing };
  out.run = compile();
}
if (phase === 'rebuilt') {
  out.gccBefore = (() => { try { execFileSync('gcc', ['--version']); return 'present'; } catch { return 'absent'; } })();
  packages.startup();
  const after = await settled();
  out.job = { trigger: after.job?.trigger, action: after.job?.action, state: after.job?.state, elapsedMs: after.job?.elapsedMs,
    error: after.job?.error };
  out.after = { packages: after.packages, missing: after.missing };
  out.run = compile();
}
if (phase === 'nonroot') {
  packages.startup();
  await delay(500);
  out.job = (await packages.view()).job ?? null;
}
console.log(JSON.stringify(out));
await packages.close();
control.close();
