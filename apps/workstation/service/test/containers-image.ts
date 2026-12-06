// The container engine end to end in a privileged host container (not part of `npm test`: it downloads Kiri's package
// from GitHub and images from Docker Hub). Run by test/containers-image.sh, bundled into one file, as the station
// user, in a container started as root with PF_STATION_USER so enter-station.sh started the real engine gate: the real
// route (host-containers.ts) asks over a control socket the real launcher component (launcher/container-engine.mjs,
// dispatched as supervise.mjs does), which has the gate run the real Kiri. Prints one JSON report on stdout and a
// progress line per step on stderr.
//   node containers-e2e.mjs [smoke|full|unprivileged]   (full adds the buildx build; unprivileged: the container is
//   not privileged, so there is no gate and enable is refused)
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
// @ts-expect-error The launcher is JavaScript (node: built-ins only, no declarations).
import { containerEngine } from '../../launcher/container-engine.mjs';
// @ts-expect-error The launcher is JavaScript (node: built-ins only, no declarations).
import { controlServer } from '../../launcher/control.mjs';
import { createHostContainers } from '../host-containers.ts';
import type { ContainersView } from '../host-containers.ts';

const mode = process.argv[2] ?? 'full';
const state = process.env.PF_STATION_STATE ?? '/var/lib/polyforge/station';
const home = process.env.HOME!;
const report: Record<string, unknown>[] = [];
const verify = () => {};
const say = (step: string, value: unknown) => {
  report.push({ step, value });
  console.error(JSON.stringify({ step, value }).slice(0, 600));
};

// The launcher's side: the control socket answering `containers` as supervise.mjs does.
mkdirSync(join(state, 'components'), { recursive: true });
const engine = containerEngine({ state }, { halted: () => false });
const connections = new Set<import('node:net').Socket>();
const control = controlServer((input: { command?: string }) => {
  if (input.command === 'containers') return engine.dispatch(input);
  throw Object.assign(new Error('invalid-command'));
}, connections);
await new Promise<void>(resolve => control.listen(join(state, 'components', 'control.sock'), resolve));
const bootstrap = join(state, 'e2e-bootstrap.mjs');
writeFileSync(bootstrap, '');
const containers = createHostContainers({ state, bootstrap, home, fixup: fileURLToPath(new URL('../adapters/oci-fixup.mjs', import.meta.url)) });

const run = (file: string, args: string[], ms = 600_000) => new Promise<{ code: number | null; out: string }>(resolve => {
  execFile(file, args, { env: { ...process.env, PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin` }, timeout: ms, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
      out: `${stdout}${stderr}`.trim().split('\n').slice(-12).join('\n') }));
});
async function until(done: (view: ContainersView) => boolean, ms: number): Promise<ContainersView> {
  const deadline = Date.now() + ms;
  for (;;) {
    const view = await containers.view();
    if (done(view) || Date.now() > deadline) return view;
    await delay(500);
  }
}

try {
  say('uid', `${process.getuid?.()}:${process.getgid?.()}`);
  say('before', await containers.view());
  if (mode === 'unprivileged') {
    say('enable refused', await containers.act({ action: 'enable' }, verify).then(view => ({ answered: view }),
      (error: { status?: number; message?: string; extra?: unknown }) => ({ status: error.status, message: error.message, extra: error.extra })));
    throw new Error('done');
  }
  const began = performance.now();
  say('enable', await containers.act({ action: 'enable' }, verify));
  const ready = await until(view => !['installing', 'starting'].includes(view.state), 900_000);
  say('ready', { ...ready, seconds: Math.round((performance.now() - began) / 1000) });
  say('installed', readdirSync(join(state, 'containers', 'bin', '0.3.0')).sort());
  say('docker version', await run('docker', ['version', '--format', '{{.Server.Version}} {{.Client.Version}}']));
  // The default bridge network needs nftables' masquerade in the kernel the container shares: a kernel that cannot
  // load the module (no modprobe, as on the development server) refuses it, so the bridge run is recorded, not
  // required; --network none and --network host need nothing of the kind.
  say('docker run (bridge)', await run('docker', ['run', '--rm', 'alpine:3.20', 'true']));
  say('docker run (none)', await run('docker', ['run', '--rm', '--network', 'none', 'alpine:3.20', 'sh', '-c', 'echo hello-from-kiri; id -u']));
  say('docker run (host)', await run('docker', ['run', '--rm', '--network', 'host', 'alpine:3.20', 'sh', '-c',
    'wget -q -O /dev/null -T 10 https://registry-1.docker.io/v2/ 2>&1; echo exit=$?']));
  if (mode === 'full') {
    const context = join(home, 'pf-e2e-build');
    mkdirSync(context, { recursive: true });
    writeFileSync(join(context, 'Dockerfile'), 'FROM alpine:3.20\nRUN echo built-by-buildx > /built\nCMD ["cat", "/built"]\n');
    say('buildx create', await run('docker', ['buildx', 'create', '--name', 'pf-e2e', '--driver', 'docker-container',
      '--driver-opt', 'network=host', '--bootstrap', '--use']));
    say('buildx build', await run('docker', ['buildx', 'build', '--load', '-t', 'pf-e2e-built:1', context]));
    say('run built', await run('docker', ['run', '--rm', '--network', 'none', 'pf-e2e-built:1']));
  }
  say('disable', await containers.act({ action: 'disable' }, verify));
  say('docker after disable', await run('docker', ['version', '--format', '{{.Server.Version}}'], 20_000));
  say('data kept', existsSync(join(state, 'containers', 'lib')) && existsSync(join(state, 'containers', 'home')));
  const again = performance.now();
  await containers.act({ action: 'enable' }, verify);
  const back = await until(view => !['installing', 'starting'].includes(view.state), 300_000);
  say('re-enable', { state: back.state, seconds: Math.round((performance.now() - again) / 1000) });
  say('images kept', await run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}']));
  if (mode === 'full') await run('docker', ['buildx', 'rm', 'pf-e2e']);
  say('final disable', await containers.act({ action: 'disable' }, verify));
} catch (error) {
  if ((error as Error).message !== 'done') say('error', String((error as Error).stack ?? error));
} finally {
  await containers.close();
  await engine.stop();
  control.close();
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exit(0);
}
