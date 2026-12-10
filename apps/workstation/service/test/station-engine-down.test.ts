// carries: apps/workstation/service/src.ts apps/workstation/service/engine-state.ts apps/workstation/service/station-pf.ts
// dev.28's recoverability in the TS station (polyforge#286 dev.29): a configuration the engine refuses (a workspace
// mapped to a directory that is gone) leaves the pages up; Settings reads the AIHub list from the files and says why
// the engine does not run, in words that name no 「Cell」; unbinding the workspace there writes the file; the engine
// starts again a second after that write. Hermetic, as station-engine.test.ts: HOME, config, data and state in a fresh
// temp dir, no process.env inherited, an AIHub address nothing listens on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { engineDownText, engineRetryMs } from '../engine-state.ts';
import { later, stop } from './fixtures/teardown.ts';

const T = { timeout: 120_000 };
const service = fileURLToPath(new URL('..', import.meta.url));
const workflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const password = 'fixture station password';
// Words no page may use (owner rule): the four, and pf's English one.
const banned = /工作站|客户端|宿主机|Cell/;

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

test('the engine retries after 30 s, doubling to 5 min; the page sentence names no Cell', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(engineRetryMs), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
  const said = engineDownText('default Cell (/h/cli.toml): workspace /w/demo: stat /w/demo: no such file or directory (config /h/cli.toml)');
  assert.equal(said, '执行引擎未运行：default AIHub (/h/cli.toml): workspace /w/demo: stat /w/demo: no such file or directory (config /h/cli.toml)。修正配置后会自动恢复。');
  assert.doesNotMatch(said, banned);
  assert.equal(engineDownText('starting'), '执行引擎正在启动，请稍后再试。');
  // The default system packages missing is no configuration to fix: the station installs them and starts the engine then.
  assert.equal(engineDownText('组件未装好：缺 git、python3（正在后台安装）。'), '执行引擎未运行：组件未装好：缺 git、python3（正在后台安装）。装好后会自动启动。');
});

test('an engine refused by a gone workspace: pages up, Settings says why and unbinds it, the engine starts a second later', T, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'station-engine-down-'));
  // last, once the station is gone: it writes under the data dir until then
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const configDir = join(home, '.config', 'polyforge');
  const root = join(dir, 'workspace');
  const gone = join(root, 'demo');
  const data = join(dir, 'data');
  const state = join(dir, 'state');
  const sock = join(dir, 'station.sock');
  for (const path of [configDir, root, state]) await mkdir(path, { recursive: true });
  const config = join(configDir, 'cli.toml');
  // The registered workspace demo, mapped in the default AIHub, its folder deleted by hand.
  await writeFile(config, `server = "http://127.0.0.1:9"\napi_key = "k-f2"\nuser_id = "usr_owner"\n\n[workspace."${gone}"]\nprojects = ["demo"]\n`, { mode: 0o600 });
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [{ path: gone, name: 'demo', addedAt: '2026-12-04T00:00:00.000Z' }] }));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: sock, PATH: process.env.PATH ?? '/usr/bin:/bin',
    PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_PORT: String(port), PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: root, PF_STATION_PF: join(dir, 'absent-pf'),
  };
  const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', join(service, 'src.ts'),
    '--config', config, '--data-dir', data, '--workflows-dir', workflows, '--machine-id', 'm-f2', '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
  const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  later(t, () => stop(child));

  // The engine refuses; the pages serve.
  for (const until = Date.now() + 60_000; !said.includes('refusing to start') || !said.includes('Workstation listening');) {
    assert.equal(child.exitCode, null, said);
    assert.ok(Date.now() < until, said);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await assert.rejects(socketGet(sock, '/status'), 'no engine socket while it is refused');
  const auth = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie')!.split(';', 1)[0];
  const get = async (path: string) => (await fetch(`${origin}${path}`, { headers: { cookie } })).json() as Promise<Record<string, any>>;

  // Settings: why, from the files: the AIHub list (default degraded, its execution closed by the engine), one sentence.
  const settings = await get('/api/settings');
  assert.match(settings.issues?.engine ?? '', /^执行引擎未运行：.*demo.*修正配置后会自动恢复。$/, JSON.stringify(settings.issues));
  assert.doesNotMatch(settings.issues.engine, banned);
  assert.deepEqual(settings.cells?.map((cell: Record<string, unknown>) => [cell.id, cell.state, cell.executionDisabledReason]), [['default', 'degraded', 'engine-down']],
    JSON.stringify(settings.failures ?? settings.cells));
  // A page call the engine must answer says the same sentence.
  const projects = await get('/api/workspaces/projects?profile=default');
  assert.doesNotMatch(JSON.stringify(projects), banned);

  // The workspace and its mapping read from the files; unbinding it (projects cleared) writes the file.
  const index = await get('/api/workspaces');
  const demo = index.workspaces?.find((row: Record<string, unknown>) => row.path === gone);
  assert.deepEqual(demo?.bindings, [{ profile: 'default', projects: ['demo'] }], JSON.stringify(index));
  const hash = index.cells?.find((cell: Record<string, unknown>) => cell.profile === 'default')?.configHash;
  assert.match(hash ?? '', /^[0-9a-f]{64}$/, JSON.stringify(index.cells));
  const bind = await fetch(`${origin}/api/workspaces/binding`, { method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ path: gone, profile: 'default', projects: [], expectHash: hash }) });
  assert.equal(bind.status, 200, await bind.clone().text());
  assert.doesNotMatch(await readFile(config, 'utf8'), /\[workspace\./);

  // The engine starts again right after that write: its socket answers, Settings has nothing to say.
  let status: { status: number; body: string } | undefined;
  for (const until = Date.now() + 20_000; !status;) {
    try { status = await socketGet(sock, '/status'); }
    catch {
      assert.ok(Date.now() < until, `the engine did not start again after the fix: ${said}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  assert.equal(status.status, 200, status.body);
  const after = await get('/api/settings');
  assert.equal(after.issues?.engine, undefined);
  assert.equal(after.cells?.[0]?.state, 'serving', JSON.stringify(after.cells));

  child.kill('SIGTERM');
  assert.equal(await exited, 0, said);
});
