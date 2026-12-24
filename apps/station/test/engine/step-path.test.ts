// Without host.command_path, doctor needs the station's effective environment,
// whose PATH carries the owner's ~/.local/bin first (apps/station/src/src.ts withUserBin) — the process's own
// PATH does not. GET /status's step_path, and so `pf doctor`'s 「daemon command path」 and 「host prerequisites」 rows,
// read that environment's PATH: a real in-process engine (createEngine + start, a hermetic environment, an AIHub address
// nothing listens on) and the real `pf doctor` as a child process on its socket. A fake `go` in ~/.local/bin stands for
// the owner's own install. Run it in a network namespace (tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createEngine } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { later, stop } from '../../../../test/fixtures/teardown.ts';

const T = { timeout: 120_000 };
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const STATION = fileURLToPath(new URL('../../src/src.ts', import.meta.url));
const PF_MAIN = fileURLToPath(new URL('../../../../apps/pf/src/main.ts', import.meta.url));

test('a relative data override roots the cell step directory without moving the client socket', T, async t => {
  const root = await mkdtemp(join(tmpdir(), 'step-root-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.toml');
  await writeFile(config, '[hub.default]\nserver = "http://127.0.0.1:9"\n', { mode: 0o600 });
  const env = { HOME: root, PATH: process.env.PATH, POLYFORGE_DATA_DIR: join(root, 'client') };
  const launch = parseEngineArgs(['--data-dir', 'daemon', '--config', config, '--workflows-dir', WORKFLOWS,
    '--api-key', 'fixture', '--machine-id', 'fixture', '--pi-bin', '/nonexistent/pi', '--heartbeat-every', '0']);
  const engine = await createEngine(launch, { env, home: root, cwd: root, log() {} });
  later(t, () => engine.shutdown('test'));
  await engine.start();
  assert.equal(engine.socket, join(root, 'client', 'daemon.sock'));
  assert.ok((await stat(join(root, 'daemon/harness/cells/default/step-agent'))).isDirectory());
});

test('command_path unset: step_path is the PATH the station hands its engine, so pf doctor finds the go in ~/.local/bin', T, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-step-path-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const xdg = join(home, '.config');
  const conf = join(xdg, 'polyforge');
  const data = join(dir, 'data');
  const ws = join(dir, 'ws');
  const userBin = join(home, '.local', 'bin');
  for (const d of [home, conf, ws, userBin]) await mkdir(d, { recursive: true });
  const go = join(userBin, 'go');
  await writeFile(go, '#!/bin/sh\necho "go version go1.26.11-fake"\n');
  await chmod(go, 0o755);
  // a Go clone of the workspace declaring go as its host prerequisite
  const clone = join(ws, '.repo', 'app');
  await mkdir(join(clone, '.polyforge'), { recursive: true });
  await writeFile(join(clone, 'go.mod'), 'module x.test/app\n');
  await writeFile(join(clone, '.polyforge', 'verify-scope.conf'), 'host_requires=go|go version|install Go into ~/.local\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']]) {
    execFileSync('git', ['-C', clone, ...args], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  }
  await writeFile(join(conf, 'config.toml'), `[hub.default]\nserver = "http://127.0.0.1:9"\n[workspace."${ws}"]\nname = "ws"\nproject.p.hub = "default"\n`, { mode: 0o600 });
  const socket = join(dir, 'd.sock');
  const ownPath = process.env.PATH ?? '/usr/bin:/bin';
  assert.ok(!ownPath.split(':').includes(userBin));
  const env = { HOME: home, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(home, '.local/share'), PATH: `${userBin}:${ownPath}` };
  const launch = parseEngineArgs([
    '--socket', socket, '--data-dir', data, '--config', join(conf, 'config.toml'), '--server', 'http://127.0.0.1:9',
    '--api-key', 'k-step-path', '--machine-id', 'm-step-path', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0',
  ]);
  const engine = await createEngine(launch, { env, home, cwd: dir, log: () => {} });
  later(t, () => engine.shutdown('test'));
  await engine.start();

  const res = await engine.router.dispatch({ method: 'GET', path: '/status', body: null }, { kind: 'user', profile: 'default' });
  const status = JSON.parse(Buffer.from(res.body ?? []).toString('utf8'));
  assert.equal(status.command_path, env.PATH, 'unset, the in-process commands run under the engine environment\'s PATH');
  assert.equal(status.step_path, env.PATH);

  // the owner's pf doctor, from a shell whose PATH lacks ~/.local/bin
  const { stdout } = await promisify(execFile)(process.execPath, ['--conditions=source', '--input-type=module', '-e',
    `import { main } from ${JSON.stringify(PF_MAIN)}; await main(process.argv.slice(1));`, '--', '--json', 'doctor'], {
    cwd: ws, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: ownPath, HOME: home, XDG_CONFIG_HOME: xdg, POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: socket },
  }).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
  const checks = (JSON.parse(stdout.trim()) as { checks: { name: string; status: string; detail: string }[] }).checks;
  const row = (name: string) => checks.find((c) => c.name === name) ?? assert.fail(`no ${name} row in ${JSON.stringify(checks.map((c) => c.name))}`);
  assert.ok(row('daemon command path').detail.includes(`\`go\` → ${go}`), row('daemon command path').detail);
  const prereq = row('host prerequisites');
  assert.equal(prereq.status, 'pass', prereq.detail);
  assert.ok(prereq.detail.includes('go — go version go1.26.11-fake'), prereq.detail);
});

for (const [platform, added] of [['darwin', '/opt/homebrew/bin:'], ['linux', '']] as const) {
  test(`a host whose station.env predates Homebrew's directory starts on ${platform} with ${added || 'its PATH as it is'}`, T, async t => {
    const home = await mkdtemp(join(tmpdir(), 'pf-station-path-'));
    later(t, () => rm(home, { recursive: true, force: true }));
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await mkdir(join(home, 'ws'));
    const config = join(home, 'config.toml');
    await writeFile(config, '[hub.default]\nserver = "http://127.0.0.1:9"\n', { mode: 0o600 });
    // The platform is the test's; at its end the process says the PATH its harness lookups read.
    const preload = `Object.defineProperty(process, 'platform', { value: '${platform}' });
      process.on('exit', () => process.stdout.write('PATH=' + process.env.PATH + '\\n'));`;
    const child = spawn(process.execPath, ['--conditions=source', '--import', `data:text/javascript,${encodeURIComponent(preload)}`, STATION,
      '--config', config, '--data-dir', join(home, 'data'), '--workflows-dir', WORKFLOWS, '--api-key', 'fixture', '--machine-id', 'fixture',
      '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: home, PATH: `${home}/.local/bin:/usr/bin:/bin`, PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: `http://127.0.0.1:${port}`,
        PF_STATION_PORT: String(port), PF_STATION_STATE: join(home, 'state'), PF_STATION_WORKSPACE: join(home, 'ws') } });
    later(t, () => stop(child));
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk: string) => { said += chunk; });
    const closed = once(child, 'close');
    while (!said.includes('Workstation listening') && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 50));
    child.kill('SIGTERM');
    await closed;
    assert.equal(/^PATH=(.*)$/m.exec(said)?.[1], `${home}/.local/bin:${added}/usr/bin:/bin`, said);
  });
}
