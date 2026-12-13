// carries: apps/station/src/src.ts apps/station/src/assemble.ts
// The station as the launcher starts it (polyforge#286 dev.29 F1): one process — the pages and the engine — with E6's
// launch flags. Its socket answers GET /status (with the harness facts the station probes), its pages read pf in process over that engine (the Cell registry, the
// Host file, the lanes, the version), and SIGTERM drains it to exit 0 with the socket gone. Hermetic: HOME, the config
// and the data dir in a fresh temp dir, no process.env inherited, an AIHub address nothing listens on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { later, stop } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 90_000 };
const service = fileURLToPath(new URL('..', import.meta.url));
const workflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const password = 'fixture station password';

function socketGet(sock: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, headers: { connection: 'close' } }, res => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('the station starts its engine in process: the socket answers, the pages read pf over it, SIGTERM ends it 0', T, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'station-engine-'));
  // last, once the station is gone: it writes under the data dir until then
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const configDir = join(home, '.config', 'polyforge');
  const workspace = join(dir, 'workspace');
  const data = join(dir, 'data');
  const sock = join(dir, 'station.sock');
  for (const path of [configDir, workspace, join(dir, 'state')]) await mkdir(path, { recursive: true });
  const config = join(configDir, 'config.toml');
  await writeFile(config, `[hub.default]\nserver = "http://127.0.0.1:9"\nuser_id = "usr_owner"\n\n[host]\ndefault_models = ["pi:fixture/strong"]\n`, { mode: 0o600 });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: sock, PATH: process.env.PATH ?? '/usr/bin:/bin',
    PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_PORT: String(port), PF_STATION_STATE: join(dir, 'state'),
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf'),
  };
  const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', join(service, 'src/src.ts'),
    '--config', config, '--data-dir', data, '--workflows-dir', workflows, '--server', 'http://127.0.0.1:9', '--api-key', 'k-f1',
    '--machine-id', 'm-f1', '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'],
  { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
  const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  later(t, () => stop(child));

  // The engine serves its socket and the pages their port.
  let status: { status: number; body: string } | undefined;
  for (const until = Date.now() + 60_000; !status;) {
    try { status = await socketGet(sock, '/status'); }
    catch {
      assert.equal(child.exitCode, null, `the station exited during startup: ${said}`);
      assert.ok(Date.now() < until, `the station never answered: ${said}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  assert.equal(status.status, 200, status.body);
  const facts = JSON.parse(status.body);
  assert.equal(facts.machine_id, 'm-f1');
  assert.equal(facts.workflows_dir, workflows);
  // The engine answers each Cell's harness facts from the station's own probes (harnesses.ts statuses, F3).
  const withHarnesses = await socketGet(sock, '/status?harnesses=1');
  assert.equal(withHarnesses.status, 200, withHarnesses.body);
  const harnesses = JSON.parse(withHarnesses.body).harnesses;
  assert.ok(harnesses?.pi && harnesses?.claude, withHarnesses.body);
  assert.equal(harnesses.claude.found, false, 'the configured /nonexistent/claude is reported as not found');
  for (const until = Date.now() + 30_000; !said.includes('Workstation listening');) {
    assert.ok(Date.now() < until, said);
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  // The settings page reads pf in this process over that engine: the registry (GET /profiles), the Host file, the
  // lanes (the engine's workflows dir) and the version.
  const auth = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie')!.split(';', 1)[0];
  const settings = await (await fetch(`${origin}/api/settings`, { headers: { cookie } })).json() as Record<string, any>;
  assert.equal(settings.version, 'dev', JSON.stringify(settings.failures ?? settings.issues));
  assert.deepEqual(settings.cells?.map((cell: { id: string }) => cell.id), ['default'], JSON.stringify(settings.failures ?? settings.issues));
  assert.deepEqual(settings.tiers?.find((tier: { id: string }) => tier.id === 'default')?.candidates, ['pi:fixture/strong']);
  assert.equal(settings.failures, undefined, JSON.stringify(settings.failures));

  child.kill('SIGTERM');
  assert.equal(await exited, 0, said);
  await assert.rejects(stat(sock), 'the socket is gone after the shutdown');
});
