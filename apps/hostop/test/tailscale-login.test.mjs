import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linuxPlatform, sudo, systemctl, tailscaleUnit } from '../linux.ts';
import { OpError } from '../operations.ts';

const dns = 'build01.fixture-tail.ts.net';
const authUrl = 'https://login.tailscale.com/a/1a2b3c4d5e6f';

/** A remote install's platform over a fake shell: every command is answered by the script. */
function platform(t, options, script) {
  const home = mkdtempSync(join(tmpdir(), 'hostop-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  const host = join(state, 'host'), cli = join(home, '.local/lib/polyforge/current/tailscale/tailscale');
  const socket = join(state, 'tailscale/tailscaled.sock');
  mkdirSync(host, { recursive: true, mode: 0o700 });
  const calls = [], notes = [];
  const note = detail => notes.push(detail);
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home },
    { id: 'op_login', kind: 'install', remote: true, port: 30141, aihubPort: 8455, ...options },
    async (file, args, cwd) => {
      assert.equal(cwd, home);
      // The unit control goes through sudo for an ordinary account; the script sees plain systemctl.
      if (file === sudo) { assert.deepEqual(args.slice(0, 2), ['-n', '--']); [file, ...args] = args.slice(2); }
      if (file !== systemctl) {
        assert.equal(file, cli);
        assert.deepEqual(args.slice(0, 2), ['--socket', socket]);
        args = args.slice(2);
      }
      calls.push([file, ...args]);
      const answer = script(args, calls.length);
      return typeof answer === 'number' ? { code: answer, stdout: '', stderr: '' } :
        { code: 0, stdout: typeof answer === 'string' ? answer : JSON.stringify(answer), stderr: '' };
    });
  return { p, calls, notes, note, host, state, home };
}

const running = { BackendState: 'Running', Self: { DNSName: `${dns}.` }, CertDomains: [dns] };
const needsLogin = { BackendState: 'NeedsLogin', AuthURL: authUrl };

test('a remote install logs the node in and moves the ts.net origin into the host files', async t => {
  let polls = 0;
  const { p, calls, notes, note, host } = platform(t, { hostname: 'build01' }, args => {
    if (args[0] === 'start') return '';
    if (args[0] === 'up') {
      assert.deepEqual(args, ['up', '--hostname', 'build01', '--timeout=2s']);
      return '';
    }
    return ++polls < 3 ? needsLogin : running;
  });
  let time = 0;
  p.now = () => time;
  p.sleep = async () => { time += 2_000; };
  await p.tailscaleLogin(note);
  // Two refused polls, then Running, then the origin read: the login link is noted once per new URL.
  assert.equal(polls, 4);
  assert.deepEqual(notes, [`auth-url=${authUrl}`]);
  assert.deepEqual(calls[0], [systemctl, 'start', tailscaleUnit]);
  assert.deepEqual(JSON.parse(readFileSync(join(host, 'host.json'), 'utf8')),
    { port: 30141, aihubPort: 8455, hostname: 'build01', origin: `https://${dns}`, preview: `https://${dns}:8443` });
  const env = readFileSync(join(host, 'station.env'), 'utf8');
  assert.match(env, new RegExp(`^PF_STATION_ORIGIN=https://${dns.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(env, /^PF_STATION_PREVIEW_ORIGIN=https:\/\/.+:8443$/m);
  assert.match(env, /^PF_STATION_AIHUB_PORT=8455$/m);
});

test('the auth key file is read once: a failed up deletes it and the next pass takes the link path', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'tailscale-auth.key');
  writeFileSync(key, 'tskey-fixture\n', { mode: 0o600 });
  let upFails = true;
  const { p, notes, note, host, calls } = platform(t, { hostname: 'build01', authKey: `file:${key}` }, args => {
    if (args[0] === 'start') return '';
    if (args[0] === 'up') return upFails ? 1 : '';
    return upFails ? needsLogin : running;
  });
  let time = 0;
  p.now = () => time;
  p.sleep = async () => { time += 2_000; };
  await assert.rejects(p.tailscaleLogin(note), e => e instanceof OpError && e.message === 'hostop-tailscale-login-failed');
  // The key never reached a second command and is gone after the first.
  assert.equal(existsSync(key), false);
  assert.equal(calls.some(([, ...args]) => args.join(' ').includes('tskey')), false);
  upFails = false;
  notes.length = 0;
  await p.tailscaleLogin(note);
  assert.deepEqual(notes, []);
  assert.equal(JSON.parse(readFileSync(join(host, 'host.json'), 'utf8')).origin, `https://${dns}`);
});

test('waiting for the login link ends at the deadline', async t => {
  const { p, notes, note } = platform(t, { hostname: 'build01' },
    args => args[0] === 'start' || args[0] === 'up' ? '' : needsLogin);
  let time = 0;
  const slept = [];
  p.now = () => time;
  p.sleep = async ms => { time += ms; slept.push(ms); };
  await assert.rejects(p.tailscaleLogin(note), e => e instanceof OpError && e.message === 'hostop-tailscale-login-timeout');
  assert.deepEqual(notes, [`auth-url=${authUrl}`]);
  assert.equal(Math.max(...slept), 2_000);
  assert.equal(time, 600_000);
});

test('a Mac host, a local install and a replayed operation run no login commands', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const noCommand = async () => { throw new Error('no command expected'); };
  const mac = { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
  for (const [options, app] of [
    [{ kind: 'upgrade', remote: true }, undefined],
    [{ kind: 'install', remote: false }, undefined],
    [{ kind: 'install', remote: true }, mac],
  ]) {
    const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_login', ...options }, noCommand, app);
    await p.tailscaleLogin(() => assert.fail('no login link expected'));
  }
});

test('publish configures Serve on the node for exactly the free listeners of the host ports', async t => {
  const web = {}, tcp = {};
  const { p, calls } = platform(t, {}, args => {
    if (args[0] === 'status') return running;
    if (args[0] === 'serve' && args[1] === 'status') return { TCP: tcp, Web: web };
    const external = args[2].split('=')[1];
    tcp[external] = { HTTPS: true };
    web[`${dns}:${external}`] = { Handlers: { '/': { Proxy: args[3] } } };
    return '';
  });
  await p.publish();
  await p.publish();
  const serveCalls = calls.filter(([file]) => file !== systemctl).map(([, ...args]) => args.join(' '));
  assert.deepEqual(serveCalls, [
    'status --json',
    'serve status --json',
    'serve --bg --https=443 http://127.0.0.1:30141',
    'serve --bg --https=8443 http://127.0.0.1:30142',
    'status --json',
    'serve status --json',
  ]);
  assert.deepEqual(Object.keys(web).sort(), [`${dns}:443`, `${dns}:8443`]);
});

test('a foreign Serve listener on the node is a conflict, never silently replaced', async t => {
  const foreign = { TCP: { 443: { HTTPS: true } }, Web: { [`${dns}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } };
  const { p } = platform(t, {}, args => args[0] === 'status' ? running : args[1] === 'status' ? foreign : '');
  await assert.rejects(p.publish(), e => e instanceof OpError && e.message === 'hostop-tailscale-port-conflict');
});
