// carries: apps/workstation/service/host-remote.ts apps/workstation/service/tailscale-install.ts apps/workstation/service/station.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createHostRemote, defaultHostname, hostRemoteRoute, jsonObjects, launcherStatusFrom, serveReady, tailscaleStatusFrom } from '../host-remote.ts';
import type { HostRemoteView, RemoteTimeouts } from '../host-remote.ts';
import { HttpError, json } from '../http.ts';
import { createOrigins } from '../origins.ts';
import type { RemoteOrigin } from '../origins.ts';
import { createStation } from '../station.ts';
import { installedVersion, pkgsRequest } from '../tailscale-install.ts';
import { later } from './fixtures/teardown.ts';
import { installFake, tailscaleRelease } from './tailscale-fixture.ts';

const linux = { skip: process.platform !== 'linux' && 'needs /proc and process groups', timeout: 60_000 };
const primary = 'http://127.0.0.1:30141';
type View = HostRemoteView;
type LauncherDoc = { enabled: boolean; state: string; hostname?: string; version?: string; reason?: string; log?: string[] };

/**
 * A Bundle host: the bootstrap file, the launcher's control socket answering `{command:'tailscale', action}` the way
 * launcher/tailscale.mjs does (start writes remote.json and "runs" tailscaled: fake/daemon-up; stop the reverse; restart takes
 * `current`, or with `restartError` rewrites it to the version it ran and refuses), the fake client (installed unless
 * `install: false`), a signed mirror release, and the route served with the station's origins.
 */
async function host(t: TestContext, { install = true, version = '1.104.7', mirrorVersion = '1.106.2', outdated = false, supervised = true,
  env = {}, serveHttp = false, timeouts = {} }: { install?: boolean; version?: string; mirrorVersion?: string; outdated?: boolean;
  supervised?: boolean; env?: NodeJS.ProcessEnv; serveHttp?: boolean; timeouts?: Partial<RemoteTimeouts> } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-host-remote-')));
  const state = join(root, 'state');
  const fake = join(state, 'tailscale', 'fake');
  await mkdir(join(state, 'components'), { recursive: true });
  await mkdir(fake, { recursive: true });
  const bootstrap = join(root, 'bundle.mjs');
  if (supervised) await writeFile(bootstrap, '// fake bootstrap\n');
  if (install) installFake(state, version);
  const release = tailscaleRelease(mirrorVersion);
  const launcher: LauncherDoc = { enabled: false, state: 'stopped' };
  /** `statusDelay`, `stopDelay`: the launcher answers those requests that many ms late. */
  const behaviour: { restartError?: string; startError?: string; statusDelay?: number; stopDelay?: number; restartDelay?: number } = {};
  const requests: Record<string, unknown>[] = [];
  const saveRemote = () => writeFile(join(state, 'tailscale', 'remote.json'), JSON.stringify({ enabled: launcher.enabled, hostname: launcher.hostname }));
  async function answer(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (outdated || request.command !== 'tailscale') return { error: 'invalid-command' };
    if (request.action === 'status') {
      if (behaviour.statusDelay) await delay(behaviour.statusDelay);
      return { value: launcher };
    }
    if (request.action === 'start') {
      if (behaviour.startError) return { error: behaviour.startError };
      if (request.hostname !== undefined && (typeof request.hostname !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(request.hostname))) {
        return { error: 'tailscale-hostname-invalid' };
      }
      const current = installedVersion(state);
      if (!current) return { error: 'tailscale-not-installed' };
      Object.assign(launcher, { enabled: true, state: 'running', version: current, ...(request.hostname ? { hostname: request.hostname } : {}) });
      await writeFile(join(fake, 'daemon-up'), '');
      await saveRemote();
      return { value: launcher };
    }
    if (request.action === 'stop') {
      if (behaviour.stopDelay) await delay(behaviour.stopDelay);
      Object.assign(launcher, { enabled: false, state: 'stopped' });
      delete launcher.version;
      await rm(join(fake, 'daemon-up'), { force: true });
      await saveRemote();
      return { value: launcher };
    }
    if (request.action === 'restart') {
      if (behaviour.restartDelay) await delay(behaviour.restartDelay);
      if (!launcher.enabled) return { value: launcher };
      if (behaviour.restartError) {
        await writeFile(join(state, 'tailscale', 'current'), `${launcher.version}\n`);
        return { error: behaviour.restartError };
      }
      launcher.version = installedVersion(state);
      return { value: launcher };
    }
    return { error: 'invalid-command' };
  }
  const sockets = new Set<Socket>();
  const control = createSocketServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', chunk => {
      input += chunk;
      if (!input.endsWith('\n')) return;
      const request = JSON.parse(input);
      requests.push(request);
      void answer(request).then(value => socket.end(`${JSON.stringify(value)}\n`));
    });
  });
  control.listen(join(state, 'components', 'control.sock'));
  await once(control, 'listening');

  const origin = new URL(primary);
  const origins = createOrigins(origin, { remoteHttp: serveHttp });
  const remotes: (RemoteOrigin | undefined)[] = [];
  const remote = createHostRemote({ state, bootstrap, serveHttp, env: { PF_STATION_TAILSCALE_PKGS: release.dir, ...env },
    origins: { remoteOrigin: dns => origins.remoteOrigin(dns), setRemote: value => { remotes.push(value); origins.setRemote(value); } },
    roots: release.roots, platform: 'linux', arch: 'x64', refreshMs: 0, timeouts: { cacheMs: 0, ...timeouts } });
  const server = createServer((req, res) => {
    remote.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
      if (!handled) json(res, 404, { error: 'Not found.' });
    }, (error: unknown) => {
      if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
      else json(res, 500, { error: String(error) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // run bottom up: the remote first, the temp dir last
  later(t, () => rm(root, { recursive: true, force: true }));
  later(t, () => release.cleanup());
  later(t, () => control.close());
  later(t, () => {
    server.close();
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
  });
  later(t, () => remote.close());
  const get = async (path = hostRemoteRoute) => {
    const response = await fetch(base + path);
    return { status: response.status, body: await response.json() as View & { error?: string; code?: string } };
  };
  const view = async () => {
    const answer = await get();
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const post = async (body: unknown, headers: Record<string, string> = { origin: primary }) => {
    const response = await fetch(base + hostRemoteRoute, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as View & { error?: string; code?: string; detail?: string } };
  };
  const until = async (done: (view: View) => boolean, what: string): Promise<View> => {
    let last: View | undefined;
    for (let attempt = 0; attempt < 400; attempt++) {
      last = await view();
      if (done(last)) return last;
      await delay(25);
    }
    throw new Error(`never reached ${what}: ${JSON.stringify(last)}`);
  };
  const ctl = (name: string, value = '') => writeFile(join(fake, name), value);
  const calls = async () => (await readFile(join(fake, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  const fakeState = () => JSON.parse(readFileSync(join(fake, 'state.json'), 'utf8')) as Record<string, unknown>;
  /** A host that is on and connected: enabled, running, logged in, serving. */
  const connect = async (hostname = 'polyforge') => {
    Object.assign(launcher, { enabled: true, state: 'running', hostname, version: installedVersion(state) });
    await ctl('daemon-up');
    const dns = `${hostname}.tail-fixture.ts.net`;
    await writeFile(join(fake, 'state.json'), JSON.stringify({ backend: 'Running', hostname, dns, login: 'owner@example.test',
      keyExpiry: '2027-06-01T00:00:00Z', serve: { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
        Web: { [`${dns}:443`]: { Handlers: { '/': { Proxy: primary } } }, [`${dns}:8443`]: { Handlers: { '/': { Proxy: primary } } } } } }));
  };
  /** The station's remote origin now (a function: no narrowing sticks to it). */
  const current = (): RemoteOrigin | undefined => origins.remote;
  return { base, current, root, state, fake, release, launcher, behaviour, requests, origins, remotes, remote, get, view, post, until, ctl, calls,
    fakeState, connect };
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const actions = (requests: Record<string, unknown>[]) => requests.filter(request => request.action !== 'status');

test('the parsers: launcher status, tailscale status, serve status, concatenated up --json objects, the D3 default', () => {
  assert.deepEqual(launcherStatusFrom({ enabled: true, state: 'running', version: '1.104.7', hostname: 'polyforge', reason: 'x', log: ['a\x1b', 1] }),
    { enabled: true, state: 'running', version: '1.104.7', hostname: 'polyforge', reason: 'x', log: ['a'] });
  assert.equal(launcherStatusFrom({ enabled: true, state: 'odd' }), undefined);
  assert.deepEqual(launcherStatusFrom({ enabled: false, state: 'not-installed', hostname: 'Bad Name', version: '1.0' }),
    { enabled: false, state: 'not-installed' });
  assert.deepEqual(tailscaleStatusFrom({ BackendState: 'Running', Self: { DNSName: 'Box.Tail1.ts.net.', UserID: 7, KeyExpiry: '2027-06-01T00:00:00Z' },
    User: { 7: { LoginName: 'owner@example.test' } } }), { backend: 'Running', dns: 'box.tail1.ts.net', login: 'owner@example.test',
    keyExpiry: '2027-06-01T00:00:00Z', expired: false });
  // After a logout: no name, no user; an IP or a short name is no DNS name.
  assert.deepEqual(tailscaleStatusFrom({ BackendState: 'NeedsLogin', Self: { DNSName: '', UserID: 0 } }), { backend: 'NeedsLogin', expired: false });
  assert.equal(tailscaleStatusFrom({ BackendState: 'Running', Self: { DNSName: 'box.' } })?.dns, undefined);
  assert.equal(tailscaleStatusFrom({ BackendState: 'Running', Self: { DNSName: '100.64.0.1' } })?.dns, undefined);
  assert.equal(tailscaleStatusFrom({ Self: {} }), undefined);
  // Both the host origin's 443 and its preview origin's 8443 (MAC-WEBTAB), each to the ingress.
  const web = (dns: string, port: number, proxy = primary) => ({ [`${dns}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } });
  const config = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { ...web('box.tail1.ts.net', 443), ...web('box.tail1.ts.net', 8443) } };
  assert.ok(serveReady(config, 'box.tail1.ts.net'));
  assert.ok(!serveReady(config, 'other.tail1.ts.net'));
  assert.ok(!serveReady({ ...config, TCP: { 443: {}, 8443: { HTTPS: true } } }, 'box.tail1.ts.net'));
  assert.ok(!serveReady({ ...config, TCP: { 443: { HTTPS: true } } }, 'box.tail1.ts.net'), 'no preview port');
  assert.ok(!serveReady({ TCP: { 443: { HTTPS: true } }, Web: web('box.tail1.ts.net', 443) }, 'box.tail1.ts.net'), 'no preview port');
  assert.ok(!serveReady({ TCP: config.TCP, Web: { ...web('box.tail1.ts.net', 443), ...web('box.tail1.ts.net', 8443, 'http://127.0.0.1:30142') } }, 'box.tail1.ts.net'));
  assert.ok(!serveReady({ TCP: config.TCP, Web: { ...web('box.tail1.ts.net', 443, 'http://127.0.0.1:30142'), ...web('box.tail1.ts.net', 8443) } }, 'box.tail1.ts.net'));
  assert.ok(serveReady({ TCP: { 80: { HTTP: true }, 8080: { HTTP: true } }, Web: { ...web('box.test', 80), ...web('box.test', 8080) } }, 'box.test', true));
  assert.ok(!serveReady({ TCP: { 80: { HTTP: true } }, Web: web('box.test', 80) }, 'box.test', true));
  assert.ok(!serveReady({}, 'box.tail1.ts.net'));
  assert.deepEqual(jsonObjects('{\n\t"AuthURL": "https://x/a/1",\n\t"Q": "a}\\"{b"\n}\nnoise "quoted"\n{\n  "BackendState": "Running"\n}\n{"partial":'),
    [{ AuthURL: 'https://x/a/1', Q: 'a}"{b' }, { BackendState: 'Running' }]);
  // The login is the self user's, among the users a status with peers lists; without it there is none.
  const self = { BackendState: 'Running', Self: { DNSName: 'box.tail1.ts.net.', UserID: 7 } };
  assert.equal(tailscaleStatusFrom({ ...self, User: { 9: { LoginName: 'friend@example.test' }, 7: { LoginName: 'owner@example.test' } } })?.login,
    'owner@example.test');
  assert.equal(tailscaleStatusFrom({ ...self, User: { 9: { LoginName: 'friend@example.test' } } })?.login, undefined);
  assert.equal(defaultHostname({}), 'polyforge');
  assert.equal(defaultHostname({ PF_STATION_MACHINE_NAME: 'build-01' }), 'polyforge-build-01');
  assert.equal(defaultHostname({ PF_STATION_MACHINE_NAME: 'Build_01' }), 'polyforge');
  assert.equal(defaultHostname({ PF_STATION_MACHINE_NAME: 'a'.repeat(54) }), 'polyforge');
});

test('without the Bundle launcher the route is unsupported and refuses every action with not-supervised', linux, async t => {
  const { view, post, remotes, requests } = await host(t, { supervised: false });
  const shown = await view();
  assert.equal(shown.state, 'unsupported');
  assert.equal(shown.reason, 'not-supervised');
  assert.equal(shown.enabled, false);
  assert.equal(shown.hostname, 'polyforge');
  assert.equal(shown.minimum, '1.104.7');
  const refused = await post({ action: 'enable' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'not-supervised');
  assert.equal(remotes.at(-1), undefined);
  assert.deepEqual(requests, []);
});

test('an old launcher (invalid-command) makes the route unsupported: launcher-outdated', linux, async t => {
  const { view, post } = await host(t, { outdated: true });
  const shown = await view();
  assert.equal(shown.state, 'unsupported');
  assert.equal(shown.reason, 'launcher-outdated');
  const refused = await post({ action: 'enable' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'launcher-outdated');
});

test('enable from nothing: install, start, login link, serve, connected; the remote origin follows', linux, async t => {
  const h = await host(t, { install: false });
  const off = await h.view();
  assert.equal(off.state, 'off');
  assert.equal(off.enabled, false);
  assert.equal(off.hostname, 'polyforge');
  assert.equal(off.installed, undefined);
  assert.equal(off.login, undefined, 'first use: the page shows the hostname field');
  const started = await h.post({ action: 'enable' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(['installing', 'starting', 'waiting-login'].includes(started.body.state), started.body.state);
  assert.ok(h.remote.busy);
  const waiting = await h.until(view => view.state === 'waiting-login', 'waiting-login');
  assert.equal(waiting.authUrl, 'https://login.tailscale.com/a/fixture0registration');
  assert.equal(waiting.job?.kind, 'login');
  assert.equal(waiting.job?.step, 'login');
  assert.equal(waiting.installed, '1.106.2');
  assert.equal(waiting.adminUrl, undefined);
  assert.equal((waiting as Record<string, unknown>).qr, undefined, 'the page draws QR codes itself');
  assert.deepEqual(actions(h.requests), [{ command: 'tailscale', action: 'start', hostname: 'polyforge' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(h.state, 'tailscale', 'remote.json'), 'utf8')), { enabled: true, hostname: 'polyforge' });
  await h.ctl('approve');
  const connected = await h.until(view => view.state === 'connected', 'connected');
  assert.equal(connected.enabled, true);
  assert.equal(connected.address, 'https://polyforge.tail-fixture.ts.net');
  assert.equal(connected.login, 'owner@example.test');
  assert.equal(connected.keyExpiry, '2027-06-01T00:00:00Z');
  assert.equal(connected.job, undefined);
  assert.equal(connected.allowTailnet, false);
  assert.equal(h.remote.busy, false);
  assert.equal(h.current()?.origin.origin, 'https://polyforge.tail-fixture.ts.net');
  assert.equal(h.current()?.login, 'owner@example.test');
  assert.equal(h.current()?.allowAllMembers, undefined);
  const record = join(h.state, 'tailscale', 'station.json');
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { allowTailnet: false, login: 'owner@example.test', address: 'https://polyforge.tail-fixture.ts.net' });
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(h.state, 'tailscale', 'current'), 'utf8'), '1.106.2\n');
  const calls = await h.calls();
  assert.ok(calls.includes('up --json --hostname=polyforge'), calls.join('\n'));
  // Without peers: 1.104.7 still lists the self user, whose login the D2 gate needs (the fake does the same).
  assert.ok(calls.includes('status --json --peers=false'), calls.join('\n'));
  assert.equal(calls.filter(call => call === 'serve --bg --https=443 http://127.0.0.1:30141').length, 1);
  assert.equal(calls.filter(call => call === 'serve --bg --https=8443 http://127.0.0.1:30141').length, 1, 'the preview origin\'s port');
  // Never a funnel: no command names it and serve's config has no AllowFunnel.
  assert.ok(!calls.some(call => /funnel/i.test(call)), calls.join('\n'));
  const served = h.fakeState().serve as Record<string, unknown>;
  assert.ok(served && !('AllowFunnel' in served), JSON.stringify(served));
  assert.equal((await h.until(view => view.latest !== undefined, 'latest')).latest, '1.106.2');
});

test('the hostname: the Linux default, a chosen one, an invalid one', linux, async t => {
  const linuxHost = await host(t, { env: { PF_STATION_MACHINE_NAME: 'build-01' } });
  assert.equal((await linuxHost.view()).hostname, 'polyforge-build-01');
  const h = await host(t);
  const invalid = await h.post({ action: 'enable', hostname: 'My Box' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'tailscale-hostname-invalid');
  assert.equal((await h.post({ action: 'relogin', hostname: 'studio' })).status, 400, 'only enable takes a hostname');
  assert.equal((await h.post({ action: 'enable', hostname: 42 })).status, 400);
  // Lowercased first, as the launcher wants it.
  assert.equal((await h.post({ action: 'enable', hostname: ' Studio ' })).status, 200);
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  assert.equal((await h.view()).hostname, 'studio');
  assert.deepEqual(actions(h.requests), [{ command: 'tailscale', action: 'start', hostname: 'studio' }]);
  assert.ok((await h.calls()).includes('up --json --hostname=studio'));
  await h.ctl('approve');
  assert.equal((await h.until(view => view.state === 'connected', 'connected')).address, 'https://studio.tail-fixture.ts.net');
  // A second enable while connected changes nothing.
  assert.equal((await h.post({ action: 'enable' })).status, 200);
  assert.equal((await h.until(view => view.job === undefined, 'idle')).state, 'connected');
});

test('cancel during the login kills tailscale up and turns 对外访问 off', linux, async t => {
  const h = await host(t);
  assert.equal((await h.post({ action: 'cancel' })).body.code, 'no-job');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  const pid = Number(readFileSync(join(h.fake, 'up.pid'), 'utf8'));
  assert.ok(alive(pid));
  assert.ok(existsSync(join(h.state, 'tailscale-login.json')));
  const cancelled = await h.post({ action: 'cancel' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.state, 'off');
  assert.equal(cancelled.body.login, undefined);
  assert.equal(cancelled.body.reason, undefined);
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await delay(20);
  assert.ok(!alive(pid), 'tailscale up is gone');
  assert.ok(!existsSync(join(h.state, 'tailscale-login.json')));
  assert.deepEqual(actions(h.requests).map(request => request.action), ['start', 'stop']);
});

test('a login that is not finished in time ends with login-timeout and a masked detail', linux, async t => {
  const h = await host(t, { timeouts: { loginMs: 1500 } });
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  const pid = Number(readFileSync(join(h.fake, 'up.pid'), 'utf8'));
  const failed = await h.until(view => view.state === 'error', 'error');
  assert.equal(failed.reason, 'login-timeout');
  assert.match(failed.detail ?? '', /命令：tailscale up --json --hostname=polyforge/);
  assert.ok(!(failed.detail ?? '').includes('fixture0registration'), failed.detail);
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await delay(20);
  assert.ok(!alive(pid));
  // Retry is enable again; it clears the failure.
  await h.post({ action: 'enable' });
  assert.notEqual((await h.view()).state, 'error');
});

test('tailscale up failing is daemon-failed with its output', linux, async t => {
  const h = await host(t);
  await h.ctl('up-fails');
  await h.post({ action: 'enable' });
  const failed = await h.until(view => view.state === 'error', 'error');
  assert.equal(failed.reason, 'daemon-failed');
  assert.match(failed.detail ?? '', /fixture control server refused/);
});

test('device approval: waiting-approval with the admin console, none for a custom login server', linux, async t => {
  const h = await host(t);
  await h.ctl('machine-auth');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  await h.ctl('approve');
  const approval = await h.until(view => view.state === 'waiting-approval', 'waiting-approval');
  assert.equal(approval.adminUrl, 'https://login.tailscale.com/admin/machines');
  await h.ctl('machine-approve');
  await h.until(view => view.state === 'connected', 'connected');

  const headscale = await host(t, { env: { PF_STATION_TAILSCALE_LOGIN_SERVER: 'https://hs.example.test' } });
  await headscale.ctl('machine-auth');
  await headscale.post({ action: 'enable' });
  const login = await headscale.until(view => view.state === 'waiting-login', 'waiting-login');
  assert.equal(login.authUrl, 'https://hs.example.test/a/fixture0registration');
  assert.ok((await headscale.calls()).includes('up --json --hostname=polyforge --login-server=https://hs.example.test'));
  await headscale.ctl('approve');
  const approval2 = await headscale.until(view => view.state === 'waiting-approval', 'waiting-approval');
  assert.equal(approval2.adminUrl, undefined);
});

test('HTTPS certificates not enabled: waiting-https with Tailscale\'s enable link, then connected', linux, async t => {
  const h = await host(t);
  await h.ctl('https-disabled');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  await h.ctl('approve');
  const https = await h.until(view => view.state === 'waiting-https', 'waiting-https');
  assert.equal(https.authUrl, 'https://login.tailscale.com/f/serve?node=nFixture123');
  assert.equal(https.job?.kind, 'serve');
  assert.equal(h.current(), undefined, 'not reachable before serve runs');
  await h.ctl('https-enable');
  const connected = await h.until(view => view.state === 'connected', 'connected');
  assert.equal(connected.authUrl, undefined);
  assert.equal(h.current()?.origin.origin, 'https://polyforge.tail-fixture.ts.net');
});

test('serve failing ends in serve-failed; an enable link the CLI does not wait on too', linux, async t => {
  const h = await host(t);
  await h.ctl('https-no-wait');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  await h.ctl('approve');
  const failed = await h.until(view => view.state === 'error', 'error');
  assert.equal(failed.reason, 'serve-failed');
  assert.match(failed.detail ?? '', /Serve is not enabled on your tailnet/);
  assert.equal(h.current(), undefined);
});

test('needs-reauth: an expired key or a lost login, and relogin brings it back with serve kept', linux, async t => {
  const h = await host(t);
  await h.connect();
  const now = h.fakeState();
  await writeFile(join(h.fake, 'state.json'), JSON.stringify({ ...now, backend: 'NeedsLogin', expired: true }));
  const expired = await h.view();
  assert.equal(expired.state, 'needs-reauth');
  assert.equal(expired.reason, 'key-expired');
  assert.equal(expired.login, 'owner@example.test');
  assert.equal(h.current(), undefined);
  const relogin = await h.post({ action: 'relogin' });
  assert.equal(relogin.status, 200);
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  await h.ctl('approve');
  await h.until(view => view.state === 'connected', 'connected');
  assert.equal((await h.calls()).filter(call => call.startsWith('serve --bg')).length, 0, 'serve kept across the expiry');

  await writeFile(join(h.fake, 'state.json'), JSON.stringify({ backend: 'NeedsLogin' }));
  // The read the finished job started may still be under way (a self-heal it saw half of ends at once).
  const lost = await h.until(view => view.state === 'needs-reauth', 'needs-reauth');
  assert.equal(lost.state, 'needs-reauth');
  assert.equal(lost.reason, 'logged-out');
  assert.equal(lost.login, 'owner@example.test', 'the last login is shown');

  // `tailscale down` from a terminal (Stopped): relogin brings it up without a login link.
  await writeFile(join(h.fake, 'state.json'), JSON.stringify({ ...now, backend: 'Stopped', expired: false }));
  const stopped = await h.until(view => view.state === 'needs-reauth', 'needs-reauth (Stopped)');
  assert.equal(stopped.state, 'needs-reauth');
  assert.equal(stopped.reason, 'logged-out');
  await h.post({ action: 'relogin' });
  await h.until(view => view.state === 'connected' && view.job === undefined, 'connected');
});

test('self-heal: a serve config that went away is published again on a later read, once', linux, async t => {
  const h = await host(t, { timeouts: { cacheMs: 600 } });
  await h.connect();
  assert.equal((await h.view()).state, 'connected');
  const state = h.fakeState();
  delete state.serve;
  await writeFile(join(h.fake, 'state.json'), JSON.stringify(state));
  // Within the cache the old reading stands.
  assert.equal((await h.view()).state, 'connected');
  await delay(700);
  const healing = await h.view();
  assert.ok(['starting', 'connected'].includes(healing.state), healing.state);
  assert.equal(h.remote.busy, false, 'a self-heal does not hold off a host update');
  await h.until(view => view.state === 'connected' && view.job === undefined, 'connected again');
  assert.equal((await h.calls()).filter(call => call === 'serve --bg --https=443 http://127.0.0.1:30141').length, 1);
  assert.equal((await h.calls()).filter(call => call === 'serve --bg --https=8443 http://127.0.0.1:30141').length, 1);
});

test('self-heal: a serve config without the preview port gets it again', linux, async t => {
  const h = await host(t, { timeouts: { cacheMs: 600 } });
  await h.connect();
  assert.equal((await h.view()).state, 'connected');
  const state = h.fakeState() as { serve: { TCP: Record<string, unknown>; Web: Record<string, unknown> } };
  delete state.serve.TCP['8443'];
  delete state.serve.Web['polyforge.tail-fixture.ts.net:8443'];
  await writeFile(join(h.fake, 'state.json'), JSON.stringify(state));
  await delay(700);
  await h.view();
  await h.until(view => view.state === 'connected' && view.job === undefined, 'connected again');
  assert.equal((await h.calls()).filter(call => call === 'serve --bg --https=8443 http://127.0.0.1:30141').length, 1);
  assert.ok(serveReady(h.fakeState().serve, 'polyforge.tail-fixture.ts.net'));
});

// The self-heal test's flake under load (INTEG3): a read whose `serve status` predates a heal that ends meanwhile saw serve
// missing only because that heal had not served yet; it must not start a second one. Here the heal's serve stores its
// config 150 ms late and every `serve status` answers 400 ms late with what it read first, so the view's re-read (after
// the heal started) reads before the heal served and answers after it ended.
test('self-heal: a read that a heal overtook does not heal again', linux, async t => {
  const h = await host(t, { timeouts: { cacheMs: 600 } });
  await h.connect();
  assert.equal((await h.view()).state, 'connected');
  const state = h.fakeState();
  delete state.serve;
  await writeFile(join(h.fake, 'state.json'), JSON.stringify(state));
  await h.ctl('serve-status-delay', '400');
  await h.ctl('serve-delay', '150');
  await delay(700);
  await h.view();
  await h.until(view => view.state === 'connected' && view.job === undefined, 'connected again');
  assert.equal((await h.calls()).filter(call => call === 'serve --bg --https=443 http://127.0.0.1:30141').length, 1);
});

test('disable stops tailscaled, keeps the login and the last address; enable reconnects without a login', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  const off = await h.post({ action: 'disable' });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.state, 'off');
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.login, 'owner@example.test');
  assert.equal(off.body.address, 'https://polyforge.tail-fixture.ts.net');
  assert.equal(h.current(), undefined);
  assert.equal(h.remotes.at(-1), undefined);
  assert.deepEqual(actions(h.requests).map(request => request.action), ['stop']);
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'connected', 'connected');
  const calls = await h.calls();
  assert.ok(!calls.some(call => call.startsWith('up ')), 'no new login');
  assert.ok(!calls.some(call => call.startsWith('serve --bg')), 'serve kept');
});

test('logout expires the login, forgets it and turns off; a failing logout keeps everything', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  await h.ctl('logout-fails');
  const refused = await h.post({ action: 'logout' });
  assert.equal(refused.status, 502);
  assert.equal(refused.body.code, 'logout-failed');
  assert.match(refused.body.detail ?? '', /fixture logout failure/);
  assert.equal((await h.view()).state, 'connected');
  await rm(join(h.fake, 'logout-fails'));
  const out = await h.post({ action: 'logout' });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.state, 'off');
  assert.equal(out.body.login, undefined);
  assert.equal(out.body.address, undefined);
  assert.ok((await h.calls()).includes('logout'));
  assert.deepEqual(JSON.parse(readFileSync(join(h.state, 'tailscale', 'station.json'), 'utf8')), { allowTailnet: false });
  assert.equal(h.current(), undefined);
  // From off, a logout starts tailscaled to reach the control server, then stops it again.
  h.requests.length = 0;
  assert.equal((await h.post({ action: 'logout' })).status, 200);
  assert.deepEqual(actions(h.requests).map(request => request.action), ['start', 'stop']);
});

test('update: the newest release beside the old one, current switched, the launcher restarts it', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  const started = await h.post({ action: 'update' });
  assert.equal(started.status, 200);
  assert.ok(['installing', 'starting', 'connected'].includes(started.body.state), started.body.state);
  const done = await h.until(view => view.job === undefined && view.installed === '1.106.2', 'updated');
  assert.equal(done.state, 'connected');
  assert.equal(done.reason, undefined);
  assert.equal(done.latest, '1.106.2');
  assert.equal(h.launcher.version, '1.106.2');
  assert.deepEqual(actions(h.requests).map(request => request.action), ['restart']);
  assert.deepEqual(readdirSync(join(h.state, 'tailscale', 'bin')).sort(), ['1.104.7', '1.106.2']);
  // Already the newest: nothing is installed or restarted.
  h.requests.length = 0;
  await h.post({ action: 'update' });
  await h.until(view => view.job === undefined, 'idle');
  assert.deepEqual(actions(h.requests), []);
});

test('update fallback: the launcher rolls back, the host stays connected on the old version with the reason', linux, async t => {
  const h = await host(t);
  await h.connect();
  h.behaviour.restartError = 'tailscale-update-failed';
  await h.post({ action: 'update' });
  const done = await h.until(view => view.job === undefined && view.reason !== undefined, 'rolled back');
  assert.equal(done.state, 'connected');
  assert.equal(done.reason, 'tailscale-update-failed');
  assert.equal(done.installed, '1.104.7');
  assert.equal(h.launcher.version, '1.104.7');
  // Not installed at all: nothing to update.
  const bare = await host(t, { install: false });
  assert.equal((await bare.post({ action: 'update' })).body.code, 'tailscale-not-installed');
});

test('an installed version below the minimum is replaced on enable', linux, async t => {
  const h = await host(t, { version: '1.100.0' });
  assert.equal((await h.view()).installed, '1.100.0');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  assert.equal(installedVersion(h.state), '1.106.2');
  assert.deepEqual(readdirSync(join(h.state, 'tailscale', 'bin')), ['1.106.2']);
});

test('install failures surface with their fixed reason', linux, async t => {
  const h = await host(t, { install: false });
  // A mirror without the tarball's signature: download-failed.
  await rm(join(h.release.dir, `${h.release.file}.sig`));
  await h.post({ action: 'enable' });
  const failed = await h.until(view => view.state === 'error', 'error');
  assert.equal(failed.reason, 'download-failed');
  assert.deepEqual(actions(h.requests), [], 'the launcher is not asked to start');
});

test('access: allowTailnet widens the remote origin to every tailnet member and persists', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  assert.equal(h.current()?.allowAllMembers, undefined);
  assert.equal((await h.post({ action: 'access', allowTailnet: 'yes' })).status, 400);
  const widened = await h.post({ action: 'access', allowTailnet: true });
  assert.equal(widened.status, 200);
  assert.equal(widened.body.allowTailnet, true);
  assert.equal(h.current()?.allowAllMembers, true);
  assert.equal(JSON.parse(readFileSync(join(h.state, 'tailscale', 'station.json'), 'utf8')).allowTailnet, true);
  await h.post({ action: 'access', allowTailnet: false });
  assert.equal(h.current()?.allowAllMembers, undefined);
});

test('the launcher\'s failure shows as error with its reason and log', linux, async t => {
  const h = await host(t);
  Object.assign(h.launcher, { enabled: true, state: 'failed', reason: 'tailscale-start-failed', log: ['tailscaled: bind: address in use'] });
  const failed = await h.view();
  assert.equal(failed.state, 'error');
  assert.equal(failed.reason, 'tailscale-start-failed');
  assert.match(failed.detail ?? '', /address in use/);
  h.behaviour.startError = 'tailscale-start-failed';
  await h.post({ action: 'enable' });
  const refused = await h.until(view => view.job === undefined && view.state === 'error', 'error');
  assert.equal(refused.reason, 'tailscale-start-failed');
});

test('the route\'s gates: an explicit Origin of this request, known actions and fields, no query', linux, async t => {
  const h = await host(t);
  assert.equal((await h.post({ action: 'disable' }, {})).status, 403);
  assert.equal((await h.post({ action: 'disable' }, { origin: 'https://box.tail-fixture.ts.net' })).status, 403);
  assert.equal((await h.post({ action: 'funnel' })).status, 400);
  assert.equal((await h.post({ action: 'disable', hostname: 'x' })).status, 400);
  assert.equal((await h.post({ action: 'access' })).status, 400);
  assert.equal((await h.get(`${hostRemoteRoute}?fresh=1`)).status, 400);
  assert.equal((await fetch(h.base + hostRemoteRoute, { method: 'PUT' })).status, 405);
});

test('a station that died during a login: its leftover tailscale command is killed at the next start', linux, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-remote-reap-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  child.unref();
  const pid = child.pid!;
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  await writeFile(join(root, 'tailscale-login.json'), JSON.stringify({ pid, start }));
  const remote = createHostRemote({ state: root, bootstrap: join(root, 'absent.mjs'), refreshMs: 0,
    origins: { remoteOrigin: dns => new URL(`https://${dns}`), setRemote() {} } });
  later(t, () => remote.close());
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await delay(20);
  assert.ok(!alive(pid));
  assert.ok(!existsSync(join(root, 'tailscale-login.json')));
});

test('the station serves /api/host/remote behind its login cookie; a POST needs the page\'s own Origin', linux, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-remote-station-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  const password = 'host-remote-fixture';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1:1', PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'no-pf') });
  config.bootstrap = join(root, 'absent-bundle.mjs');
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  later(t, () => station.close());
  const port = (station.server.address() as AddressInfo).port;
  config.origin.port = String(port);
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base + hostRemoteRoute)).status, 401);
  const login = await fetch(`${base}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const read = await fetch(base + hostRemoteRoute, { headers: { cookie } });
  assert.equal(read.status, 200);
  const shown = await read.json() as View;
  assert.equal(shown.state, 'unsupported');
  assert.equal(shown.reason, 'not-supervised');
  const headers = { cookie, 'content-type': 'application/json' };
  assert.equal((await fetch(base + hostRemoteRoute, { method: 'POST', headers, body: '{"action":"enable"}' })).status, 403);
  const refused = await fetch(base + hostRemoteRoute, { method: 'POST', headers: { ...headers, origin: base }, body: '{"action":"enable"}' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code?: string }).code, 'not-supervised');
});

// 评审修复 (review fixes).

test('a logout from off that fails stops tailscaled again: 对外访问 stays off', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  await h.post({ action: 'disable' });
  assert.equal(h.launcher.enabled, false);
  await h.ctl('logout-fails');
  h.requests.length = 0;
  const refused = await h.post({ action: 'logout' });
  assert.equal(refused.status, 502);
  assert.equal(refused.body.code, 'logout-failed');
  assert.equal(h.launcher.enabled, false);
  assert.equal(h.launcher.state, 'stopped');
  assert.deepEqual(actions(h.requests).map(request => request.action), ['start', 'stop']);
  const off = await h.view();
  assert.equal(off.state, 'off');
  assert.equal(off.login, 'owner@example.test', 'nothing was forgotten');
});

test('a job that ends sets the remote origin again without waiting for a read', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  assert.ok(h.current());
  h.behaviour.restartDelay = 300;
  assert.equal((await h.post({ action: 'update' })).status, 200);
  assert.ok(h.remote.busy);
  // What a read during the restart does.
  h.origins.setRemote(undefined);
  for (let attempt = 0; attempt < 400 && h.remote.busy; attempt++) await delay(25);
  for (let attempt = 0; attempt < 200 && !h.current(); attempt++) await delay(25);
  assert.equal(h.current()?.origin.origin, 'https://polyforge.tail-fixture.ts.net');
});

test('an update stops a self-heal that waits on the HTTPS link instead of being refused', linux, async t => {
  const h = await host(t);
  await h.connect();
  const state = h.fakeState();
  delete state.serve;
  await writeFile(join(h.fake, 'state.json'), JSON.stringify(state));
  await h.ctl('https-disabled');
  await h.until(view => view.state === 'waiting-https', 'waiting-https (self-heal)');
  const pid = Number(readFileSync(join(h.fake, 'serve.pid'), 'utf8'));
  const update = await h.post({ action: 'update' });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await delay(20);
  assert.ok(!alive(pid), 'the waiting serve is gone');
  for (let attempt = 0; attempt < 400 && h.launcher.version !== '1.106.2'; attempt++) await delay(25);
  assert.equal(installedVersion(h.state), '1.106.2');
  assert.equal(h.launcher.version, '1.106.2');
});

test('a POST that was waiting on the launcher when the station closed starts nothing', linux, async t => {
  const h = await host(t);
  h.behaviour.statusDelay = 300;
  const pending = h.post({ action: 'enable' });
  await delay(100);
  await h.remote.close();
  const answer = await pending;
  assert.equal(answer.status, 503);
  assert.deepEqual(actions(h.requests), []);
  assert.ok(!(await h.calls()).some(call => call.startsWith('up ')));
});

test('a read that a logout overtook does not write the login back', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  const record = join(h.state, 'tailscale', 'station.json');
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).login, 'owner@example.test');
  // This read sees `connected`, then waits in `serve status` while the logout runs to its end; without the guard it
  // would publish the remote origin and record the login again.
  await h.ctl('serve-status-delay', '700');
  const stale = h.get();
  await delay(250);
  const out = await h.post({ action: 'logout' });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  // Overtaken by the logout, the read is made again: it answers off.
  assert.equal((await stale).body.state, 'off');
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { allowTailnet: false });
  assert.equal(h.current(), undefined);
});

test('a refused login check stops nothing: disable, cancel and logout verify first', linux, async t => {
  const h = await host(t);
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  const pid = Number(readFileSync(join(h.fake, 'up.pid'), 'utf8'));
  const expired = () => { throw new HttpError(401, 'login expired'); };
  for (const action of ['disable', 'cancel', 'logout']) {
    await assert.rejects(h.remote.act({ action }, expired), /login expired/, action);
  }
  assert.ok(alive(pid), 'tailscale up still runs');
  assert.equal((await h.view()).state, 'waiting-login');
  assert.ok(!h.requests.some(request => request.action === 'stop'));
});

test('an enable while a cancel is still stopping the login is refused, not dropped', linux, async t => {
  const h = await host(t);
  await h.ctl('slow-exit');
  await h.post({ action: 'enable' });
  await h.until(view => view.state === 'waiting-login', 'waiting-login');
  const cancelling = h.post({ action: 'cancel' });
  await delay(200);
  const again = await h.post({ action: 'enable' });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, 'operation-in-progress');
  const cancelled = await cancelling;
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.state, 'off');
});

// REL1 (B3, main-session decision): while tailscaled is not ready — the launcher restarting it with a Bundle switch
// (M-design Q4), a station just started — the host answers its last connected tailnet name 503 with Retry-After
// (retryable), never 403: a phone reads 403 as 「account mismatch」 (D2).
test('while tailscaled is not ready the last connected tailnet name is reconnecting; other names, off and needs-reauth are not', linux, async t => {
  const h = await host(t);
  const name = 'polyforge.tail-fixture.ts.net';
  assert.equal(h.remote.reconnecting(name), false, 'never connected: no address to wait for');
  await h.connect();
  await h.view();
  assert.equal(h.current()?.origin.host, name);
  assert.equal(h.remote.reconnecting(name), false, 'connected: the origin itself answers');
  // The launcher restarts tailscaled: a read meanwhile clears the remote origin.
  h.launcher.state = 'starting';
  assert.equal((await h.view()).state, 'starting');
  assert.equal(h.current(), undefined);
  assert.equal(h.remote.reconnecting(name), true);
  assert.equal(h.remote.reconnecting(name.toUpperCase()), true, 'host names are case-insensitive');
  assert.equal(h.remote.reconnecting(`${name}:8443`), true, 'its preview origin too');
  assert.equal(h.remote.reconnecting(`${name}:8444`), false);
  assert.equal(h.remote.reconnecting('other.tail-fixture.ts.net'), false);
  assert.equal(h.remote.reconnecting('127.0.0.1:30141'), false);
  // tailscaled is back: the request that waits reads it again (no page, no timer here) and the origin is set.
  h.launcher.state = 'running';
  for (let attempt = 0; attempt < 200 && !h.current(); attempt++) {
    h.remote.reconnecting(name);
    await delay(25);
  }
  assert.equal(h.current()?.origin.host, name);
  assert.equal(h.remote.reconnecting(name), false);
  // A lost login is a real refusal: needs-reauth stays 403.
  const now = h.fakeState();
  await writeFile(join(h.fake, 'state.json'), JSON.stringify({ ...now, backend: 'NeedsLogin', expired: true }));
  assert.equal((await h.view()).state, 'needs-reauth');
  assert.equal(h.remote.reconnecting(name), false);
  await writeFile(join(h.fake, 'state.json'), JSON.stringify(now));
  await h.until(view => view.state === 'connected', 'connected');
  // Turned off: the address is kept for the settings page, but the name is refused.
  assert.equal((await h.post({ action: 'disable' })).body.state, 'off');
  assert.equal(h.remote.reconnecting(name), false);
});

test('a station started before tailscaled answers waits for its last connected name instead of refusing it', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  await h.remote.close();
  // The next station (a Bundle switch) on the same state: tailscaled is still restarting.
  h.launcher.state = 'starting';
  const origins = createOrigins(new URL(primary));
  const next = createHostRemote({ state: h.state, bootstrap: join(h.root, 'bundle.mjs'), origins, roots: h.release.roots,
    env: { PF_STATION_TAILSCALE_PKGS: h.release.dir }, platform: 'linux', arch: 'x64', refreshMs: 0, timeouts: { cacheMs: 0 } });
  later(t, () => next.close());
  assert.equal(next.reconnecting('polyforge.tail-fixture.ts.net'), true, 'before its first read');
  assert.equal(next.reconnecting('other.tail-fixture.ts.net'), false);
  h.launcher.state = 'running';
  for (let attempt = 0; attempt < 200 && !origins.remote; attempt++) {
    next.reconnecting('polyforge.tail-fixture.ts.net');
    await delay(25);
  }
  assert.equal(origins.remote?.origin.host, 'polyforge.tail-fixture.ts.net');
  assert.equal(origins.remote?.login, 'owner@example.test');
});

test('a station that starts before the launcher listens on its control socket waits for the last name too', linux, async t => {
  // Stage 1 starts the station first and listens on components/control.sock only once it is healthy
  // (launcher/supervise.mjs): the station's first reading is unsupported/not-supervised, which must not refuse.
  const h = await host(t);
  await h.connect();
  await h.view();
  await h.remote.close();
  const sock = join(h.state, 'components', 'control.sock');
  renameSync(sock, `${sock}.later`);
  const origins = createOrigins(new URL(primary));
  const next = createHostRemote({ state: h.state, bootstrap: join(h.root, 'bundle.mjs'), origins, roots: h.release.roots,
    env: { PF_STATION_TAILSCALE_PKGS: h.release.dir }, platform: 'linux', arch: 'x64', refreshMs: 0, timeouts: { cacheMs: 0 } });
  later(t, () => next.close());
  const first = await next.view();
  assert.equal(first.state, 'unsupported');
  assert.equal(first.reason, 'not-supervised');
  assert.equal(next.reconnecting('polyforge.tail-fixture.ts.net'), true, 'the launcher is still starting');
  renameSync(`${sock}.later`, sock);
  for (let attempt = 0; attempt < 200 && !origins.remote; attempt++) {
    next.reconnecting('polyforge.tail-fixture.ts.net');
    await delay(25);
  }
  assert.equal(origins.remote?.origin.host, 'polyforge.tail-fixture.ts.net');
});

test('without the Bundle bootstrap the last name is refused, not waited for', linux, async t => {
  const h = await host(t);
  await h.connect();
  await h.view();
  await h.remote.close();
  const origins = createOrigins(new URL(primary));
  const plain = createHostRemote({ state: h.state, bootstrap: join(h.root, 'absent-bundle.mjs'), origins, roots: h.release.roots,
    env: { PF_STATION_TAILSCALE_PKGS: h.release.dir }, platform: 'linux', arch: 'x64', refreshMs: 0, timeouts: { cacheMs: 0 } });
  later(t, () => plain.close());
  assert.equal((await plain.view()).state, 'unsupported');
  assert.equal(plain.reconnecting('polyforge.tail-fixture.ts.net'), false);
});
