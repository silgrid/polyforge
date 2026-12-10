// carries: apps/workstation/service/system-packages.ts
// The driver system-packages-image.sh runs inside a throwaway container of the host's base image (no compiler), as
// root, with the state directory bound from outside: the real module, the real apt-get against the real Ubuntu
// sources. `install`: install build-essential from the page's action, then gcc compiles and runs a C file. `rebuilt`
// (a new container on the same state directory): the list names build-essential, the container lacks it, startup()
// reinstalls it in the background, gcc works again. `nonroot` (as uid 1000): not-root, nothing runs. `unlisted`: the
// apt log emptied (as the image's build leaves it), jq installed from the page's action, then sl with apt-get as a
// terminal would; the view offers sl alone and 加入清单 records it. `adopted` (a new container, its apt log emptied too):
// the start reinstalls jq and sl from the list, and offers nothing afterwards. Prints one JSON line; a phase whose check fails exits 1.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSystemPackages } from '../system-packages.ts';
import type { SystemPackagesView } from '../system-packages.ts';

const [phase, state] = process.argv.slice(2);
if (!['install', 'rebuilt', 'nonroot', 'unlisted', 'adopted'].includes(phase) || !state) {
  throw new Error('usage: system-packages-image.ts install|rebuilt|nonroot|unlisted|adopted STATE');
}
// A new container of the host image starts with no apt history (its build removes /var/log/apt; ubuntu:24.04's own
// history names unminimize).
if (phase === 'unlisted' || phase === 'adopted') rmSync('/var/log/apt', { recursive: true, force: true });
mkdirSync(join(state, 'components'), { recursive: true });
const bootstrap = join(state, '..', 'bootloader');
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
let failed = false;
if (phase === 'unlisted') {
  await packages.act({ action: 'install', names: ['jq'] }, () => {});
  const installed = await settled();
  out.job = { state: installed.job?.state, error: installed.job?.error };
  // A terminal's own apt-get, against the image's sources.
  execFileSync('apt-get', ['update'], { stdio: 'ignore', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
  execFileSync('apt-get', ['install', '-y', '--no-install-recommends', 'sl'], { stdio: 'ignore', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
  const offered = await packages.view();
  out.offered = offered.unlisted ?? null;
  const adopted = await packages.act({ action: 'adopt', names: ['sl'] }, () => {});
  out.list = adopted.packages.map(row => row.name);
  out.after = adopted.unlisted ?? null;
  failed = JSON.stringify(out.offered) !== '["sl"]' || JSON.stringify(out.list) !== '["jq","sl"]' || out.after !== null;
}
if (phase === 'adopted') {
  out.missingBefore = before.missing;
  packages.startup();
  const after = await settled();
  out.job = { trigger: after.job?.trigger, state: after.job?.state, names: after.job?.names, error: after.job?.error };
  out.after = { missing: after.missing, unlisted: after.unlisted ?? null };
  out.sl = (() => { try { execFileSync('/usr/games/sl', ['-h'], { stdio: 'ignore', timeout: 5_000 }); return 'runs'; } catch (error) {
    return (error as { status?: number }).status === undefined ? 'absent' : 'present'; } })();
  // The start's own reinstall is no terminal's: nothing is offered afterwards.
  failed = JSON.stringify(before.missing) !== '["jq","sl"]' || after.job?.state !== 'done' || after.missing.length !== 0 ||
    out.sl === 'absent' || after.unlisted !== undefined;
}
if (phase === 'nonroot') {
  packages.startup();
  await delay(500);
  out.job = (await packages.view()).job ?? null;
}
console.log(JSON.stringify(out));
await packages.close();
control.close();
if (failed) process.exitCode = 1;
