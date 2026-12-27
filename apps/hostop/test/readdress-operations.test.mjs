import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { X509Certificate } from 'node:crypto';
import { darwinServices } from '../darwin.ts';
import { command, linuxPlatform } from '../linux.ts';
import { OpError } from '../operations.ts';
import { runReaddressOp } from '../readdress.ts';
import { claimHostOp, readHostOpEvents } from '../state.ts';
import { parseHostCert } from '@polyforge/host';

const unix = { skip: process.platform === 'win32' && 'needs the system openssl' };

/** The operation record and a fake platform that records what each step did. */
function fixture(step = 'claim') {
  const state = { id: 'op_addr', kind: 'readdress', step, phase: 'running', startedAt: '2026-12-11T09:30:00Z' };
  const disk = { time: 0, polls: 0, applied: [], restarts: 0 };
  const journal = [];
  const run = {
    read() { return { ...state }; },
    update(patch) { Object.assign(state, patch); return { ...state }; },
    append(event) { journal.push({ step: state.step, ...event }); },
    finish(terminal) { journal.push({ step: state.step, ...terminal }); state.terminal = terminal.ev; },
  };
  const platform = {
    now: () => disk.time,
    sleep: async ms => { disk.time += ms; },
    // One poll of a restarting station is still the old listener; the second already answers.
    pageReady: async () => ++disk.polls > 1,
    readdressApply: async (address, rotateCert) => { disk.applied.push([address, rotateCert]); },
    readdressRestart: async () => { disk.restarts++; },
  };
  const exec = opts => runReaddressOp(run, platform, { address: 'box.example.com:8443', ...opts });
  return { state, disk, journal, exec };
}

test('a readdress applies, restarts, waits for the page and commits, in that order', async () => {
  const f = fixture();
  assert.equal(await f.exec(), 'committed');
  const steps = f.journal.map(entry => `${entry.step}:${entry.ev}${entry.detail ? `:${entry.detail}` : ''}`);
  assert.deepEqual(f.disk.applied, [['box.example.com:8443', false]]);
  assert.equal(f.disk.restarts, 1);
  assert.deepEqual(steps, [
    'readdress-apply:start', 'readdress-apply:done',
    'readdress-restart:start', 'readdress-restart:done',
    'readdress-ready:start', 'readdress-ready:wait:page=false', 'readdress-ready:done',
    'readdress-ready:committed',
  ]);
  assert.equal(f.state.phase, 'running');
});

test('the ready step waits once a second for the page and times out naming the readiness code', async () => {
  const state = { id: 'op_addr', kind: 'readdress', step: 'claim', phase: 'running', startedAt: '2026-12-11T09:30:00Z' };
  const journal = [];
  let time = 0;
  const run = {
    read: () => ({ ...state }),
    update: patch => { Object.assign(state, patch); return { ...state }; },
    append: event => journal.push(event),
    finish: terminal => { journal.push({ step: state.step, ...terminal }); state.terminal = terminal.ev; },
  };
  assert.equal(await runReaddressOp(run, {
    now: () => time, sleep: async ms => { time += ms; }, pageReady: async () => false,
    readdressApply: async () => {}, readdressRestart: async () => {},
  }, { address: 'box.example.com:8443', readyMs: 5_000 }), 'failed');
  const waits = journal.filter(entry => entry.ev === 'wait');
  assert.deepEqual(waits.map(entry => entry.detail), ['page=false', 'page=false', 'page=false', 'page=false', 'page=false']);
  assert.deepEqual(journal.at(-1), { step: 'readdress-ready', ev: 'failed', code: 'hostop-readiness-timeout', detail: 'hostop-readiness-timeout' });
  assert.equal(state.phase, 'running');
});

test('a resume reruns from its recorded step, and the rotation flag reaches the apply step', async () => {
  const from = fixture('readdress-restart');
  assert.equal(await from.exec({ rotateCert: true }), 'committed');
  assert.deepEqual(from.disk.applied, []);   // the apply step is not repeated
  assert.equal(from.disk.restarts, 1);
  assert.equal(from.journal.at(-1).ev, 'committed');
  const fresh = fixture();
  assert.equal(await fresh.exec({ rotateCert: true }), 'committed');
  assert.deepEqual(fresh.disk.applied, [['box.example.com:8443', true]]);
  const bad = fixture('preflight');
  await assert.rejects(bad.exec(), /hostop-invalid-step/);
  const wrong = fixture();
  wrong.state.kind = 'upgrade';
  await assert.rejects(wrong.exec(), /hostop-invalid-operation/);
});

/** A real platform under a temporary home; openssl calls go to the system command, everything else to the stub. */
function host(t, app, cmd, options = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-readdress-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  mkdirSync(join(state, 'host'), { recursive: true, mode: 0o700 });
  const calls = [];
  const run = cmd ?? (async (file, args, cwd, timeout) => {
    calls.push([file, ...args]);
    if (file === '/bin/sh') return { code: 1, stdout: '', stderr: '' };
    if (file === 'openssl') return command(file, args, cwd, timeout);
    throw new Error(`unexpected command ${file}`);
  });
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_addr', kind: 'readdress', ...options }, run, app);
  return { p, state, host: join(state, 'host'), calls };
}

test('the apply step rewrites host.json and station.env to the address, and a rotation signs a fresh pair', unix, async t => {
  const f = host(t, undefined, undefined, { port: 8443 });
  await f.p.readdressApply('box.example.com:8443', false);
  assert.deepEqual(JSON.parse(readFileSync(join(f.host, 'host.json'), 'utf8')),
    { port: 8443, aihubPort: 8420, origin: 'https://box.example.com:8443', preview: 'https://box.example.com:8444' });
  assert.match(readFileSync(join(f.host, 'station.env'), 'utf8'), /^PF_STATION_ORIGIN=https:\/\/box\.example\.com:8443$/m);
  assert.match(readFileSync(join(f.host, 'station.env'), 'utf8'), /^PF_STATION_PREVIEW_ORIGIN=https:\/\/box\.example\.com:8444$/m);
  // Without a rotation no certificate appears: the pair is the install's or the rotation's business, never implicit.
  assert.equal(existsSync(join(f.host, 'tls')), false);
  await f.p.readdressApply('box.example.com:8443', true);
  const first = readFileSync(join(f.host, 'tls/server.crt'), 'utf8');
  assert.equal(new X509Certificate(first).subjectAltName, 'DNS:box.example.com, DNS:localhost, IP Address:127.0.0.1');
  assert.equal(statSync(join(f.host, 'tls/server.key')).mode & 0o777, 0o600);
  // A rerun without the rotation keeps the pair; with it, the pair is signed again for the new address.
  await f.p.readdressApply('box.example.com:8443', false);
  assert.equal(parseHostCert(readFileSync(join(f.host, 'tls/server.crt'), 'utf8')).pin, parseHostCert(first).pin);
  // A remote host fills its configured port into a bare name, so both listeners stay on the station's own ports.
  await f.p.readdressApply('other.example.com', true);
  assert.deepEqual(JSON.parse(readFileSync(join(f.host, 'host.json'), 'utf8')),
    { port: 8443, aihubPort: 8420, origin: 'https://other.example.com:8443', preview: 'https://other.example.com:8444' });
  const rotated = parseHostCert(readFileSync(join(f.host, 'tls/server.crt'), 'utf8'));
  assert.notEqual(rotated.pin, parseHostCert(first).pin);
  assert.equal(new X509Certificate(readFileSync(join(f.host, 'tls/server.crt'), 'utf8')).subjectAltName,
    'DNS:other.example.com, DNS:localhost, IP Address:127.0.0.1');
});

test('a remote host fills the configured port into a bare address and refuses a different one; the Mac keeps its bare tailnet name', async t => {
  const f = host(t, undefined, undefined, { port: 8443 });
  await f.p.readdressApply('box.example.com', false);
  assert.deepEqual(JSON.parse(readFileSync(join(f.host, 'host.json'), 'utf8')),
    { port: 8443, aihubPort: 8420, origin: 'https://box.example.com:8443', preview: 'https://box.example.com:8444' });
  assert.match(readFileSync(join(f.host, 'station.env'), 'utf8'), /^PF_STATION_ORIGIN=https:\/\/box\.example\.com:8443$/m);
  // The configured port is the address's own: naming it stays valid, naming another one is refused untouched.
  await f.p.readdressApply('box.example.com:8443', false);
  await assert.rejects(f.p.readdressApply('box.example.com:9443', false), /hostop-address-invalid/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.host, 'host.json'), 'utf8')),
    { port: 8443, aihubPort: 8420, origin: 'https://box.example.com:8443', preview: 'https://box.example.com:8444' });
  const mac = host(t, { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false,
    restartIdentity: async () => null });
  await mac.p.readdressApply('machine.tailnet.ts.net', false);
  assert.deepEqual(JSON.parse(readFileSync(join(mac.host, 'host.json'), 'utf8')),
    { port: 30141, aihubPort: 8420, origin: 'https://machine.tailnet.ts.net', preview: 'https://machine.tailnet.ts.net:8443' });
});

test('an address that is not an address is refused, and a failing openssl names the certificate code', async t => {
  const f = host(t);
  await assert.rejects(f.p.readdressApply('bad host', false), /hostop-address-invalid/);
  const failing = host(t, undefined, async file => {
    if (file === '/bin/sh') return { code: 1, stdout: '', stderr: '' };
    assert.equal(file, 'openssl');
    return { code: 1, stdout: '', stderr: '' };
  });
  await assert.rejects(failing.p.readdressApply('box.example.com', true), /hostop-cert-failed/);
});

test('the restart step holds, stops and starts the supervised services', async t => {
  const calls = [];
  let linux;
  const services = {
    lang: 'C.UTF-8', isActive: async () => false, restartIdentity: async () => null,
    async stop(port) { calls.push(['stop', port, existsSync(join(linux.host, 'hold'))]); },
    async start(port) { calls.push(['start', port, existsSync(join(linux.host, 'hold'))]); },
  };
  linux = host(t, services);
  await linux.p.readdressRestart();
  assert.deepEqual(calls, [['stop', 30141, true], ['start', 30141, false]]);
  assert.equal(existsSync(join(linux.host, 'hold')), false);
  const seen = [];
  const mac = host(t, { ...services, stop: async port => { seen.push(['stop', port, existsSync(join(mac.host, 'hold'))]); },
    start: async port => { seen.push(['start', port, existsSync(join(mac.host, 'hold'))]); } });
  await mac.p.readdressRestart();
  assert.deepEqual(seen, [['stop', 30141, true], ['start', 30141, false]]);
});

const claim = (f, id, kind = 'readdress') => claimHostOp(f.host, { id, kind, from: '0.3.0', to: '0.3.1', cmd: [], client: 'desktop' });

/** One whole readdress over the real operation record; the page answers at once. */
async function readdress(f, id, address, { rotateCert, restart = async () => {} } = {}) {
  const claimed = claim(f, id);
  assert.equal(claimed.status, 'started');
  return runReaddressOp(claimed.run, { ...f.p, readdressRestart: restart, pageReady: async () => true }, { address, rotateCert });
}

test('a refused address ends the operation and holds back nothing after it', async t => {
  const f = host(t, undefined, undefined, { port: 8443 });
  assert.equal(await readdress(f, 'op_first', 'box.example.com:8443'), 'committed');
  const before = readFileSync(join(f.host, 'host.json'), 'utf8');
  assert.equal(await readdress(f, 'op_wrong', 'box.example.com:9443'), 'failed');
  assert.equal(readHostOpEvents(f.host, 'op_wrong').at(-1).code, 'hostop-address-invalid');
  assert.equal(existsSync(join(f.host, 'host-op.json')), false);
  assert.equal(readFileSync(join(f.host, 'host.json'), 'utf8'), before);
  assert.equal(await readdress(f, 'op_right', 'other.example.com:8443'), 'committed');
  assert.equal(JSON.parse(readFileSync(join(f.host, 'host.json'), 'utf8')).origin, 'https://other.example.com:8443');
  assert.equal(claim(f, 'op_upgrade', 'upgrade').status, 'started');
});

test('a failed rotation keeps the old address and pair', unix, async t => {
  let broken = false;
  const f = host(t, undefined, async (file, args, cwd, timeout) =>
    file === 'openssl' && !broken ? command(file, args, cwd, timeout) : { code: 1, stdout: '', stderr: '' }, { port: 8443 });
  const files = () => ['host.json', 'station.env', 'tls/server.crt', 'tls/server.key'].map(name => readFileSync(join(f.host, name), 'utf8'));
  assert.equal(await readdress(f, 'op_first', 'box.example.com:8443', { rotateCert: true }), 'committed');
  const before = files();
  broken = true;
  assert.equal(await readdress(f, 'op_broken', 'other.example.com:8443', { rotateCert: true }), 'failed');
  assert.equal(readHostOpEvents(f.host, 'op_broken').at(-1).code, 'hostop-cert-failed');
  assert.deepEqual(files(), before);
  assert.deepEqual(readdirSync(join(f.host, 'tls')).sort(), ['server.crt', 'server.key']);
  broken = false;
  assert.equal(await readdress(f, 'op_again', 'other.example.com:8443', { rotateCert: true }), 'committed');
  assert.equal(new X509Certificate(files()[2]).subject, 'CN=other.example.com');
});

test('a station that never stops in time is let go on', async t => {
  const timeout = async () => { throw new OpError('hostop-supervisor-stop-timeout'); };
  const linux = { lang: 'C.UTF-8', isActive: async () => true, restartIdentity: async () => null, stop: timeout };
  // The Mac's own services, on ports something listens on for good.
  const mac = darwinServices(tmpdir(), async () => ({ code: 0, stdout: '9\n', stderr: '' }), async () => {});
  for (const [name, services, code, startFails] of [
    ['linux', linux, 'hostop-supervisor-stop-timeout', false],
    ['mac', mac, 'hostop-app-stop-timeout', false],
    ['the start fails too', linux, 'hostop-supervisor-stop-timeout', true],
  ]) await t.test(name, async t => {
    const starts = [];
    const f = host(t, { ...services, start: async port => {
      starts.push([port, existsSync(join(f.host, 'hold'))]);
      if (startFails) throw new OpError('hostop-supervisor-start-timeout');
    } });
    assert.equal(await readdress(f, 'op_slow', 'machine.tailnet.ts.net', { restart: f.p.readdressRestart }), 'failed');
    assert.equal(readHostOpEvents(f.host, 'op_slow').at(-1).code, code);
    assert.deepEqual(starts, [[30141, false]]);
    assert.equal(existsSync(join(f.host, 'hold')), false);
    assert.equal(existsSync(join(f.host, 'host-op.json')), false);
  });
});
