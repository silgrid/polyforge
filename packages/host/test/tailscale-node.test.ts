// carries: packages/host/src/tailscale-node.ts
// The host's own userspace node as pure functions over an injected CLI: the startup arguments, the login's two paths
// (an auth key file, or login-link polling that notes each new URL once), the ts.net name, Serve's check-and-fill and
// the health probe's seven states. Every call is answered by a stand-in; no test touches a real tailnet.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  applyTailscaleServe, parseTailscaleStatus, tailscaleCliPath, tailscaleDnsName, tailscaleHealth,
  tailscaleLogin, tailscaleSocket, tailscaledArgs, TailscaleOpError,
} from '../src/tailscale-node.ts';
import type { TailscaleCli } from '../src/tailscale-node.ts';

const dns = 'build01.fixture-tail.ts.net';
const authUrl = 'https://login.tailscale.com/a/1a2b3c4d5e6f';
const running = { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [dns] };
const needsLogin = { BackendState: 'NeedsLogin', AuthURL: authUrl };
const fail = { code: 1, stdout: '', stderr: 'stand-in failure' };

/** A stand-in CLI: every call goes through `answer`, and the caller can inspect what was asked. */
function standIn(answer: (args: readonly string[]) => { code: number; stdout: string; stderr: string }) {
  const calls: string[][] = [], timeouts: (number | undefined)[] = [];
  const cli: TailscaleCli = async (args, timeout) => { calls.push([...args]); timeouts.push(timeout); return answer(args); };
  return { cli, calls, timeouts };
}
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const jsonOk = (value: unknown) => ok(JSON.stringify(value));
const isCode = (error: unknown, code: string) => error instanceof TailscaleOpError && error.code === code;

test('the userspace node keeps its state and socket under the state directory and its CLI under the release', () => {
  assert.deepEqual(tailscaledArgs('/state'), ['--tun=userspace-networking', '--statedir=/state/tailscale',
    '--socket=/state/tailscale/tailscaled.sock', '--port=0', '--no-logs-no-support']);
  assert.equal(tailscaleSocket('/state'), '/state/tailscale/tailscaled.sock');
  assert.equal(tailscaleCliPath('/opt/polyforge'), '/opt/polyforge/current/tailscale/tailscale');
});

test('status parsing needs a backend state and fills the rest from what is there', () => {
  assert.deepEqual(parseTailscaleStatus(JSON.stringify(running)),
    { backendState: 'Running', authURL: '', dnsName: `${dns}.`, certDomains: [dns] });
  assert.deepEqual(parseTailscaleStatus(JSON.stringify(needsLogin)),
    { backendState: 'NeedsLogin', authURL: authUrl, dnsName: '', certDomains: [] });
  // A CertDomains that is not a list of strings reads as none.
  const malformed = parseTailscaleStatus(JSON.stringify({ BackendState: 'Running', CertDomains: 'x' }));
  assert.deepEqual(malformed?.certDomains, []);
  assert.equal(parseTailscaleStatus('not json'), undefined);
  assert.equal(parseTailscaleStatus('null'), undefined);
  assert.equal(parseTailscaleStatus('{"CertDomains": []}'), undefined);
});

test('login with an auth key file passes it to up once and leaves the file to the caller', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tailscale-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'auth.key');
  writeFileSync(key, 'tskey-fixture\n', { mode: 0o600 });
  const { cli, calls, timeouts } = standIn(args => args[0] === 'up' ? ok('') : fail);
  await tailscaleLogin(cli, { authKeyFile: key, note: () => assert.fail('no login link expected'),
    now: () => 0, sleep: async () => {} });
  assert.deepEqual(calls, [['up', `--auth-key=file:${key}`, '--timeout=60s']]);
  assert.equal(timeouts[0], 90_000);
  assert.equal(existsSync(key), true);
  const broken = standIn(() => fail);
  await assert.rejects(tailscaleLogin(broken.cli, { authKeyFile: key, note: () => assert.fail('no link'),
    now: () => 0, sleep: async () => {} }), error => isCode(error, 'login-failed'));
});

test('the login link is noted once per new URL and polling ends at Running', async () => {
  let polls = 0;
  const { cli, calls } = standIn(args => args[0] === 'up' ? ok('') : ++polls < 3 ? jsonOk(needsLogin) : jsonOk(running));
  const notes: string[] = [];
  let time = 0;
  // A key file that is not there any more takes the link path, like a resumed install.
  await tailscaleLogin(cli, { hostname: 'build01', authKeyFile: '/nonexistent/auth.key',
    note: detail => notes.push(detail), now: () => time, sleep: async ms => { time += ms; } });
  assert.deepEqual(calls[0], ['up', '--hostname', 'build01', '--timeout=2s']);
  assert.equal(polls, 3);
  assert.deepEqual(notes, [`auth-url=${authUrl}`]);
});

test('waiting for the login link ends at the deadline', async () => {
  const { cli } = standIn(args => args[0] === 'up' ? ok('') : jsonOk(needsLogin));
  const notes: string[] = [];
  const slept: number[] = [];
  let time = 0;
  await assert.rejects(tailscaleLogin(cli, { note: detail => notes.push(detail), now: () => time,
    sleep: async ms => { time += ms; slept.push(ms); }, timeoutMs: 10_000 }), error => isCode(error, 'login-timeout'));
  assert.deepEqual(notes, [`auth-url=${authUrl}`]);
  assert.equal(Math.max(...slept), 2_000);
  assert.equal(time, 10_000);
});

test('the ts.net name is the signed-in node\'s cert domain without the trailing dot', async () => {
  const named = standIn(() => jsonOk(running));
  assert.equal(await tailscaleDnsName(named.cli), dns);
  for (const shape of [
    needsLogin,
    { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: ['other.fixture-tail.ts.net'] },
    { BackendState: 'Running', Self: { DNSName: 'build01.example.com' }, CertDomains: ['build01.example.com'] },
  ]) {
    const other = standIn(() => jsonOk(shape));
    assert.equal(await tailscaleDnsName(other.cli), undefined, JSON.stringify(shape));
  }
  const broken = standIn(() => fail);
  assert.equal(await tailscaleDnsName(broken.cli), undefined);
});

test('serve fills exactly the free listeners of the host ports and a second pass adds nothing', async () => {
  const web: Record<string, unknown> = {}, tcp: Record<string, unknown> = {};
  const { cli, calls } = standIn(args => {
    if (args[1] === 'status') return jsonOk({ TCP: tcp, Web: web });
    const external = args[2]!.split('=')[1];
    tcp[external] = { HTTPS: true };
    web[`${dns}:${external}`] = { Handlers: { '/': { Proxy: args[3] } } };
    return ok('');
  });
  await applyTailscaleServe(cli, { port: 30141, dns });
  await applyTailscaleServe(cli, { port: 30141, dns });
  assert.deepEqual(calls.map(([, ...args]) => args.join(' ')), [
    'status --json', '--bg --https=443 http://127.0.0.1:30141', '--bg --https=8443 http://127.0.0.1:30142', 'status --json',
  ]);
  assert.deepEqual(Object.keys(web).sort(), [`${dns}:443`, `${dns}:8443`]);
});

test('a foreign serve listener is a conflict, never silently replaced', async () => {
  const foreign = { TCP: { 443: { HTTPS: true } },
    Web: { [`${dns}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } };
  const conflict = standIn(args => args[1] === 'status' ? jsonOk(foreign) : fail);
  await assert.rejects(applyTailscaleServe(conflict.cli, { port: 30141, dns }), error => isCode(error, 'port-conflict'));
  const unreadable = standIn(() => fail);
  await assert.rejects(applyTailscaleServe(unreadable.cli, { port: 30141, dns }), error => isCode(error, 'serve-status-failed'));
  const refused = standIn(args => args[1] === 'status' ? jsonOk({}) : fail);
  await assert.rejects(applyTailscaleServe(refused.cli, { port: 30141, dns }), error => isCode(error, 'serve-failed'));
});

test('health reads one state per answer and never revives a missing CLI', async () => {
  const port = 30141;
  const serving = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
    Web: Object.fromEntries([443, 8443].map((external, i) =>
      [`${dns}:${external}`, { Handlers: { '/': { Proxy: `http://127.0.0.1:${port + i}` } } }])) };
  const healthOf = async (backend: unknown, serve: unknown = serving) => {
    const answered = standIn(args => ok(args[0] === 'serve' ? typeof serve === 'string' ? serve : JSON.stringify(serve) : JSON.stringify(backend)));
    return { state: await tailscaleHealth(answered.cli, { port }), calls: answered.calls };
  };
  const first = await healthOf(running);
  assert.equal(first.state, 'serving');
  assert.deepEqual(first.calls[0], ['status', '--json', '--peers=false']);
  assert.equal((await healthOf(needsLogin)).state, 'signed-out');
  for (const backend of ['Stopped', 'Starting', 'NeedsMachineAuth']) {
    assert.equal((await healthOf({ BackendState: backend })).state, 'not-running', backend);
  }
  assert.equal((await healthOf({ BackendState: 'NoState' })).state, 'unavailable');
  assert.equal((await healthOf({ BackendState: 'Running', Self: {}, CertDomains: [dns] })).state, 'unavailable');
  assert.equal((await healthOf({ BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: null })).state, 'no-certificate');
  const wrongPort = structuredClone(serving);
  (wrongPort.Web[`${dns}:8443`] as { Handlers: Record<string, { Proxy: string }> }).Handlers['/'].Proxy = `http://127.0.0.1:${port}`;
  assert.equal((await healthOf(running, wrongPort)).state, 'serve-not-ready');
  assert.equal((await healthOf(running, 'null')).state, 'serve-not-ready');
  assert.equal((await healthOf(running, 'not json')).state, 'serve-unavailable');
  assert.equal((await healthOf(running, 7)).state, 'serve-unavailable');
  const failed = standIn(() => fail);
  assert.equal(await tailscaleHealth(failed.cli, { port }), 'unavailable');
  const refusedServe = standIn(args => args[0] === 'serve' ? fail : jsonOk(running));
  assert.equal(await tailscaleHealth(refusedServe.cli, { port }), 'serve-unavailable');
});

test('the operation error is its code', () => {
  const error = new TailscaleOpError('port-conflict');
  assert.equal(error.code, 'port-conflict');
  assert.equal(error.message, 'port-conflict');
});
