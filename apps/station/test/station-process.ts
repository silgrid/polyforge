import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { later, stop } from '../../../test/fixtures/teardown.ts';
import { cookieOf, freePort, jsonApi } from './faces/http-station.ts';

export const workflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));

const listenError = 'Could not listen on the configured workstation address';
const maxListenAttempts = 5;
const startupTimeoutMs = 30_000;

type StartedStation = {
  child: ChildProcess;
  exited: Promise<number | null>;
  port: number;
  origin: string;
  said: () => string;
};

async function startWithPortRetry(
  t: TestContext,
  spawnArgs: string[],
  cwd: string,
  baseEnv: Record<string, string>,
  pickPort: () => Promise<number>,
): Promise<StartedStation> {
  let active: ChildProcess | undefined;
  later(t, () => (active ? stop(active) : undefined));

  for (let attempt = 1; attempt <= maxListenAttempts; attempt++) {
    const port = await pickPort();
    const origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, spawnArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...baseEnv, PF_STATION_ORIGIN: origin, PF_STATION_PORT: String(port) },
    });
    active = child;
    let said = '';
    let settle!: (outcome: 'listening' | 'exited' | 'timeout') => void;
    const settled = new Promise<'listening' | 'exited' | 'timeout'>(resolve => {
      settle = resolve;
    });
    const onChunk = (chunk: Buffer) => {
      said += chunk.toString();
      if (said.includes('Workstation listening')) settle('listening');
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
    child.on('close', () => settle('exited'));
    const timer = setTimeout(() => settle('timeout'), startupTimeoutMs);
    const outcome = await settled;
    clearTimeout(timer);

    if (outcome === 'listening') {
      return { child, exited, port, origin, said: () => said };
    }
    await stop(child);
    active = undefined;
    if (outcome === 'exited' && attempt < maxListenAttempts && said.includes(listenError)) {
      continue;
    }
    const reason = outcome === 'timeout' ? `did not start listening within ${startupTimeoutMs} ms` : 'exited during startup';
    throw new Error(`the station ${reason}: ${said}`);
  }
  throw new Error('the station exhausted port listen retries');
}

export async function stationProcess(
  t: TestContext,
  toml: (workspace: string) => string,
  args: string[],
  pickPort: () => Promise<number> = freePort,
) {
  const dir = await mkdtemp(join(tmpdir(), 'station-engine-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const configDir = join(home, '.config', 'polyforge');
  const workspace = join(dir, 'workspace');
  const data = join(dir, 'data');
  const state = join(dir, 'state');
  const sock = join(dir, 'station.sock');
  const config = join(configDir, 'config.toml');
  for (const path of [configDir, workspace, state]) await mkdir(path, { recursive: true });
  await writeFile(config, toml(workspace), { mode: 0o600 });
  const password = 'fixture station password';
  const spawnArgs = [
    '--conditions=source',
    '--disable-warning=ExperimentalWarning',
    fileURLToPath(new URL('../src/src.ts', import.meta.url)),
    '--config', config,
    '--data-dir', data,
    '--workflows-dir', workflows,
    '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude',
    '--heartbeat-every', '0',
    ...args,
  ];
  const baseEnv: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    POLYFORGE_DATA_DIR: data,
    PF_DAEMON_SOCKET: sock,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    PF_STATION_PASSWORD: password,
    PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace,
    PF_STATION_PF: join(dir, 'absent-pf'),
  };
  const { child, exited, port, origin, said } = await startWithPortRetry(t, spawnArgs, dir, baseEnv, pickPort);

  const until = async <T>(check: () => T | undefined | Promise<T | undefined>, ms = 60_000): Promise<T> => {
    for (const end = Date.now() + ms; ; await new Promise(resolve => setTimeout(resolve, 50))) {
      const found = await check();
      if (found !== undefined) return found;
      assert.equal(child.exitCode, null, `the station exited: ${said()}`);
      assert.ok(Date.now() < end, said());
    }
  };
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
  const signIn = async () => {
    const auth = await send('POST', '/api/web-auth', {}, { password });
    assert.equal(auth.status, 200);
    const headers = { cookie: cookieOf(auth), origin };
    return (path: string, body?: unknown) => send(body === undefined ? 'GET' : 'PUT', path, headers, body);
  };
  return { child, exited, said, sock, config, workspace, until, socketGet, signIn };
}
