// The station as the launcher starts it: src.ts in a process of its own, the pages and the engine. Hermetic: HOME, the
// config, the data and the state in a fresh temp dir, no process.env inherited, an AIHub address nothing listens on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { later, stop } from '../../../test/fixtures/teardown.ts';
import { cookieOf, freePort, jsonApi } from './faces/http-station.ts';

export const workflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));

/** Starts it with `toml` (given its workspace root) as config.toml and `args` beside the usual flags. */
export async function stationProcess(t: TestContext, toml: (workspace: string) => string, args: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'station-engine-'));
  // last, once the station is gone: it writes under the data dir until then
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), configDir = join(home, '.config', 'polyforge'), workspace = join(dir, 'workspace');
  const data = join(dir, 'data'), state = join(dir, 'state'), sock = join(dir, 'station.sock'), config = join(configDir, 'config.toml');
  for (const path of [configDir, workspace, state]) await mkdir(path, { recursive: true });
  await writeFile(config, toml(workspace), { mode: 0o600 });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const password = 'fixture station password';
  const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/src.ts', import.meta.url)),
    '--config', config, '--data-dir', data, '--workflows-dir', workflows, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: sock, PATH: process.env.PATH ?? '/usr/bin:/bin',
    PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_PORT: String(port), PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf'),
  } });
  let said = '';
  child.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
  const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  later(t, () => stop(child));

  /** Waits until `check` answers something, while the process lives. */
  const until = async <T>(check: () => T | undefined | Promise<T | undefined>, ms = 60_000): Promise<T> => {
    for (const end = Date.now() + ms; ; await new Promise(resolve => setTimeout(resolve, 50))) {
      const found = await check();
      if (found !== undefined) return found;
      assert.equal(child.exitCode, null, `the station exited: ${said}`);
      assert.ok(Date.now() < end, said);
    }
  };
  /** GET on the engine's socket. */
  const socketGet = (path: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ socketPath: sock, path, headers: { connection: 'close' } }, res => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const send = jsonApi(port);
  /** Logs the page in; the result calls the API as that page. */
  const signIn = async () => {
    const auth = await send('POST', '/api/web-auth', {}, { password });
    assert.equal(auth.status, 200);
    const headers = { cookie: cookieOf(auth), origin };
    return (path: string, body?: unknown) => send(body === undefined ? 'GET' : 'PUT', path, headers, body);
  };
  return { child, exited, said: () => said, sock, config, workspace, until, socketGet, signIn };
}
