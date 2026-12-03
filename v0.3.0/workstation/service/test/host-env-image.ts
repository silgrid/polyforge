// Real mise in base image B through host-env.ts (not part of `npm test`: it downloads toolchains). Run by
// test/host-env-image.sh inside the image as its node user, network allowed; prints one JSON report on stdout.
//   node test/host-env-image.ts [china|official|cancel|all|node26]
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostEnv } from '../host-env.ts';
import type { HostEnvStatus, MirrorChoice, ToolId } from '../host-env.ts';

const home = process.env.HOME!;
const data = process.env.MISE_DATA_DIR!;
const state = '/tmp/pf-host-env-state';
mkdirSync(state, { recursive: true });
let frames = 0;
let lines = 0;
const hostEnv = createHostEnv({ state, broadcast: frame => { frames++; lines += (frame.lines as string[]).length; } });
const verify = () => {};
const report: Record<string, unknown>[] = [];

const du = (path: string) => {
  try { return Number(execFileSync('du', ['-sm', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\t')[0]); }
  catch { return undefined; }
};
const sizeOf = (tool: ToolId) => tool === 'rust' ? du(join(home, '.rustup')) : du(join(data, 'installs', tool));

async function until(done: (status: HostEnvStatus) => boolean): Promise<HostEnvStatus> {
  for (;;) {
    const status = await hostEnv.status();
    if (done(status)) return status;
    await delay(250);
  }
}

async function run(mirror: MirrorChoice, action: 'install' | 'remove' | 'default', tool: ToolId, version: string, check?: string[]) {
  await hostEnv.act({ action: 'mirror', mirror }, verify);
  const before = sizeOf(tool) ?? 0;
  const started = performance.now();
  const framesBefore = frames;
  const first = await hostEnv.act({ action, tool, version }, verify);
  const id = first.job!.id;
  const end = await until(status => status.job?.id === id && status.job.state !== 'running');
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  const row = end.tools.find(item => item.id === tool)!;
  let probe: string | undefined;
  if (check) {
    try { probe = execFileSync(join(data, 'shims', check[0]), check.slice(1), { encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin' } }).trim(); }
    catch (error) { probe = `FAILED: ${(error as Error).message.split('\n')[0]}`; }
  }
  const entry = { mirror, action, tool, version, state: end.job!.state, seconds, sizeMiB: (sizeOf(tool) ?? 0) - before,
    installed: row.installed, configured: row.configured, probe, frames: frames - framesBefore, error: end.job!.error,
    detail: end.job!.detail, logTail: end.job!.log.slice(-6) };
  report.push(entry);
  console.error(JSON.stringify({ tool, version, mirror, action, state: entry.state, seconds, sizeMiB: entry.sizeMiB, probe, error: entry.error }));
}

async function cancelCase() {
  await hostEnv.act({ action: 'mirror', mirror: 'official' }, verify);
  // Rust (≈600 MiB through rustup) is the one install slow enough on a fast link to be cancelled midway.
  const first = await hostEnv.act({ action: 'install', tool: 'rust', version: 'stable' }, verify);
  await delay(4000);
  const started = performance.now();
  const cancelled = await hostEnv.act({ action: 'cancel' }, verify).catch((error: Error) => ({ job: { state: `not cancelled: ${error.message}`, log: [] as string[] } }));
  const after = await hostEnv.status();
  const leftovers = (() => {
    try { return execFileSync('ls', ['-a', join(data, 'installs', 'rust'), join(home, '.rustup', 'toolchains')], { encoding: 'utf8' }).split('\n').filter(Boolean); }
    catch { return []; }
  })();
  report.push({ case: 'cancel', id: first.job!.id, state: cancelled.job?.state, cancelMs: Math.round(performance.now() - started),
    rust: after.tools.find(item => item.id === 'rust')?.installed, rustupMiB: du(join(home, '.rustup')), leftovers, logTail: cancelled.job?.log.slice(-5) });
  console.error(JSON.stringify(report.at(-1)));
  // A later install of the same version still works.
  await run('official', 'install', 'rust', 'stable', ['rustc', '--version']);
}

const mode = process.argv[2] ?? 'all';
const t0 = performance.now();
console.error(JSON.stringify({ mise: (await hostEnv.status()).mise }));
if (mode === 'china' || mode === 'all') {
  await run('china', 'install', 'node', '26', ['node', '--version']);
  await run('china', 'install', 'go', '1.27', ['go', 'version']);
  await run('china', 'install', 'python', '3.15', ['python3', '--version']);
  await run('china', 'install', 'rust', 'stable', ['rustc', '--version']);
  await run('china', 'install', 'java', 'temurin-25', ['java', '-version']);
}
if (mode === 'official' || mode === 'all') {
  await run('official', 'install', 'node', '24', ['node', '--version']);
  await run('official', 'install', 'go', '1.26', ['go', 'version']);
  await run('official', 'install', 'python', '3.14', ['python3', '--version']);
}
if (mode === 'cancel' || mode === 'all') await cancelCase();
if (mode === 'node26') await run('china', 'install', 'node', '26', ['node', '--version']);
if (mode === 'all') {
  const status = await hostEnv.status();
  const node24 = status.tools.find(item => item.id === 'node')!.installed.find(item => item.version.startsWith('24.'));
  if (node24) await run('official', 'remove', 'node', node24.version);
  const python = status.tools.find(item => item.id === 'python')!.installed.find(item => item.version.startsWith('3.15.'));
  if (python) await run('official', 'default', 'python', python.version, ['python3', '--version']);
  const rust = status.tools.find(item => item.id === 'rust')!.installed[0];
  if (rust) await run('official', 'remove', 'rust', rust.version);
}
const final = await hostEnv.status();
await hostEnv.close();
console.log(JSON.stringify({ totalSeconds: Math.round((performance.now() - t0) / 1000), frames, lines, report,
  final: { mise: final.mise, tools: final.tools.map(({ id, installed, configured }) => ({ id, installed, configured })) },
  config: execFileSync('cat', [join(process.env.MISE_CONFIG_DIR!, 'config.toml')], { encoding: 'utf8' }) }, null, 2));
