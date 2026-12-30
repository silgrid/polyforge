import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { later, stop } from '../../../../test/fixtures/teardown.ts';
import { stationEntries } from '../../bundle/package.mjs';

export const repo = fileURLToPath(new URL('../../../..', import.meta.url));
export const version = '0.3.0-rc.5';
export const minClient = '0.3.0-rc.4';
export const fixtureKey = 'fixture-only-host-key';

async function ports(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = 20_000 + 2 * Math.floor(Math.random() * 5_000);
    const pair = [port, port + 1].map(at => createServer().listen(at, '127.0.0.1'));
    try { await Promise.all(pair.map(server => once(server, 'listening'))); return port; }
    catch {}
    finally { for (const server of pair) server.close(); }
  }
  throw new Error('no consecutive loopback ports available');
}

export function call(socketPath: string, path: string, method = 'GET', body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {} }, res => {
      let response = '';
      res.setEncoding('utf8').on('data', chunk => { response += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: response }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function nativeHost(t: TestContext, hub = true) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-native-station-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const install = join(dir, 'install');
  const release = join(install, 'releases', version);
  const home = join(dir, 'home');
  const config = join(home, '.config/polyforge');
  const state = join(dir, 'state');
  const socket = join(home, '.local/share/polyforge/daemon.sock');
  const current = join(install, 'current');
  for (const path of ['bin', 'runtime/bin', 'station', 'web']) await mkdir(join(release, path), { recursive: true });
  await mkdir(config, { recursive: true });
  await mkdir(join(state, 'host'), { recursive: true });
  await symlink(release, current);
  await symlink(process.execPath, join(release, 'runtime/bin/node'));
  await symlink(join(repo, 'workflows'), join(release, 'workflows'));
  await writeFile(join(release, 'web/index.html'), '<!doctype html>native page');
  await writeFile(join(release, '.release.json'), JSON.stringify({ version, minClient }));
  await writeFile(join(state, 'host/host-key'), fixtureKey + '\n', { mode: 0o600 });
  const ws = join(home, 'workspace');
  await mkdir(ws);
  const connection = '[hub.default]\nserver = "http://127.0.0.1:9"\napi_key = "fixture"\nuser_id = "usr_owner"\n';
  await writeFile(join(config, 'config.toml'), `${hub ? connection : ''}[workspace."${ws}"]\nname = "fixture"\n${hub ? `[workspace."${ws}".project.fixture]\nhub = "default"\n` : ''}`, { mode: 0o600 });
  const env = { HOME: home, PATH: `${join(current, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`, PF_STATION_STATE: state,
    PF_STATION_ORIGIN: 'https://fixture.example.ts.net', PF_STATION_PREVIEW_ORIGIN: 'https://fixture.example.ts.net:8443', PF_STATION_PORT: String(await ports()) };
  const built = join(dir, 'built');
  execFileSync(process.execPath, [join(repo, 'apps/station/bundle/build-station.mjs'), '--out', built, '--version', version]);
  for (const [from, name, mode] of await stationEntries(built)) {
    await mkdir(dirname(join(release, name)), { recursive: true });
    await copyFile(from, join(release, name));
    await chmod(join(release, name), mode);
  }
  execFileSync(process.execPath, [join(repo, 'apps/pf/scripts/build.mjs'), '--outfile', join(release, 'bin/pf.mjs'), '--version', version]);
  await writeFile(join(release, 'bin/pf'), '#!/bin/sh\nexec "${0%/*}/../runtime/bin/node" "${0%/*}/pf.mjs" "$@"\n', { mode: 0o755 });
  const start = async (engine = true) => {
    const child = spawn(join(current, 'runtime/bin/node'), [join(current, 'station/station.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    later(t, () => stop(child));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output += data; });
    const until = Date.now() + 30_000;
    for (;;) {
      const status = engine ? await call(socket, '/status').catch(() => undefined)
        : await fetch(`http://127.0.0.1:${env.PF_STATION_PORT}/api/version`).then(async res => ({ status: res.status, body: await res.text() }), () => undefined);
      if (status?.status === 200) { assert.equal(JSON.parse(status.body).version, version); break; }
      assert.ok(child.exitCode === null && Date.now() < until, `native station did not serve its ordinary HOME socket: ${output}`);
      await delay(50);
    }
    return async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
      const exited = once(child, 'exit');
      child.kill(signal);
      assert.deepEqual(await exited, signal === 'SIGTERM' ? [0, null] : [null, signal], output);
    };
  };
  return { dir, install, release, config, state, current, home, ws, socket, env, start };
}
