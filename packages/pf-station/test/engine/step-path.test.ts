// The step PATH with [daemon] command_path unset (polyforge#286 dev.31): the station hands its engine an environment
// whose PATH carries mise's shims first (apps/workstation/service/src.ts withMiseShims) — the process's own PATH does
// not. GET /status's step_path, and so `pf doctor`'s 「daemon command path」 and 「host prerequisites」 rows, read that
// environment's PATH: a real in-process engine (createEngine + start, a hermetic environment, an AIHub address nothing
// listens on) and the real `pf doctor` as a child process on its socket. A fake shim `go` stands for mise's: it needs
// MISE_DATA_DIR, as a shim does to find its version. Run it in a network namespace (tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createEngine } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';

const T = { timeout: 120_000 };
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const PF_MAIN = fileURLToPath(new URL('../../../pf-cli/src/main.ts', import.meta.url));

test('command_path unset: step_path is the PATH the station hands its engine, so pf doctor finds mise\'s go there', T, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-step-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const xdg = join(home, '.config');
  const conf = join(xdg, 'polyforge');
  const data = join(dir, 'data');
  const ws = join(dir, 'ws');
  const mise = join(dir, 'mise');
  const shims = join(mise, 'shims');
  for (const d of [home, conf, ws, shims]) await mkdir(d, { recursive: true });
  const go = join(shims, 'go');
  await writeFile(go, '#!/bin/sh\ntest -n "$MISE_DATA_DIR" || { echo "mise ERROR No version is set for shim: go" >&2; exit 1; }\necho "go version go1.26.11-fake"\n');
  await chmod(go, 0o755);
  // a Go clone of the workspace declaring go as its host prerequisite
  const clone = join(ws, '.repo', 'app');
  await mkdir(join(clone, '.polyforge'), { recursive: true });
  await writeFile(join(clone, 'go.mod'), 'module x.test/app\n');
  await writeFile(join(clone, '.polyforge', 'verify-scope.conf'), 'host_requires=go|go version|install Go with mise\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']]) {
    execFileSync('git', ['-C', clone, ...args], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  }
  await writeFile(join(conf, 'cli.toml'), `[workspace."${ws}"]\nprojects = ["p"]\n`, { mode: 0o600 });
  const socket = join(dir, 'd.sock');
  const ownPath = process.env.PATH ?? '/usr/bin:/bin';
  assert.ok(!ownPath.split(':').includes(shims));
  const env = { HOME: home, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(home, '.local/share'), PATH: `${shims}:${ownPath}`, MISE_DATA_DIR: mise };
  const launch = parseEngineArgs([
    '--socket', socket, '--data-dir', data, '--config', join(conf, 'cli.toml'), '--server', 'http://127.0.0.1:9',
    '--api-key', 'k-step-path', '--machine-id', 'm-step-path', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0',
  ]);
  const engine = await createEngine(launch, { env, home, cwd: dir, log: () => {} });
  await engine.start();
  t.after(() => engine.shutdown('test'));

  const res = await engine.router.dispatch({ method: 'GET', path: '/status', body: null }, { kind: 'user', profile: 'default' });
  const status = JSON.parse(Buffer.from(res.body ?? []).toString('utf8'));
  assert.equal(status.command_path, env.PATH, 'unset, the in-process commands run under the engine environment\'s PATH');
  assert.equal(status.step_path, env.PATH);

  // the owner's pf doctor, from a terminal that has mise's directories but not its shims on PATH
  const { stdout } = await promisify(execFile)(process.execPath, ['--conditions=source', '--input-type=module', '-e',
    `import { main } from ${JSON.stringify(PF_MAIN)}; await main(process.argv.slice(1));`, '--', '--json', 'doctor'], {
    cwd: ws, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: ownPath, HOME: home, XDG_CONFIG_HOME: xdg, POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: socket, MISE_DATA_DIR: mise },
  }).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
  const checks = (JSON.parse(stdout.trim()) as { checks: { name: string; status: string; detail: string }[] }).checks;
  const row = (name: string) => checks.find((c) => c.name === name) ?? assert.fail(`no ${name} row in ${JSON.stringify(checks.map((c) => c.name))}`);
  assert.ok(row('daemon command path').detail.includes(`\`go\` → ${go}`), row('daemon command path').detail);
  const prereq = row('host prerequisites');
  assert.equal(prereq.status, 'pass', prereq.detail);
  assert.ok(prereq.detail.includes('go — go version go1.26.11-fake'), prereq.detail);
});
