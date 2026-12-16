import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openHostLog, probeHubAt, rotateHostLogIfOversize, superviseDarwinHost } from '../src/main/darwin-supervisor.ts';

type Service = 'aihub' | 'station' | 'tailscaled';

function fixture(t: TestContext, initiallyHeld = false, invalidCommand = false) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'darwin-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const holdPath = join(dir, 'hold');
  const hold = (enabled: boolean) => enabled ? writeFileSync(holdPath, '') : rmSync(holdPath, { force: true });
  hold(initiallyHeld);
  const calls: string[] = [];
  const children = new Map<Service, EventEmitter>();
  const probes: { resolve: (ready: boolean) => void; reject: (error: Error) => void }[] = [];
  const alerts: string[] = [];
  let activeOp = false;
  // The host's own Tailscale node: off unless a test turns it on (host.json's switch is the app's own read).
  let nodeOn = false;
  const host = superviseDarwinHost({
    holdPath,
    command(service) {
      if (invalidCommand) throw new TypeError('invalid argv');
      return service === 'tailscaled' ? nodeOn ? { file: service, args: [] } : undefined : { file: service, args: [] };
    },
    hostOpActive: () => activeOp,
    onCrashLoop: service => alerts.push(service),
  }, {
    spawn({ file }) {
      const service = file as Service;
      calls.push(`start:${service}`);
      const child = Object.assign(new EventEmitter(), {
        pid: 1,
        kill(signal: string) { assert.equal(signal, 'SIGTERM'); calls.push(`stop:${service}`); return true; },
      });
      children.set(service, child);
      return child;
    },
    probeHub: () => new Promise((resolve, reject) => { probes.push({ resolve, reject }); }),
  });
  function exit(service: Service) { assert.equal(children.get(service)?.emit('exit', 1), true); }
  async function ready(value: boolean | Error = true) {
    const answer = probes.shift();
    assert.ok(answer, 'a readiness probe is pending');
    if (value instanceof Error) answer.reject(value);
    else answer.resolve(value);
    await Promise.resolve();
  }
  return { calls, hold, exit, ready, alerts, host, tick: (ms = 200) => t.mock.timers.tick(ms),
    activeOp: (active: boolean) => { activeOp = active; }, validCommand: () => { invalidCommand = false; },
    node: (on: boolean) => { nodeOn = on; } };
}

test('the readiness probe asks the built-in AIHub on the port it was given', async t => {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    asked.push(String(input));
    return { status: 401, json: async () => ({ code: 'AUTH-401' }) };
  });
  assert.equal(await probeHubAt(8437)(), true);
  assert.deepEqual(asked, ['http://127.0.0.1:8437/api/v1/me']);
  // Anything but the AIHub's own 401 is not readiness.
  t.mock.method(globalThis, 'fetch', async () => ({ status: 200, json: async () => ({ code: 'AUTH-401' }) }));
  assert.equal(await probeHubAt(8437)(), false);
});

test('hold gates initial start, drains station before hub, and release restarts in readiness order', async t => {
  const f = fixture(t, true);
  f.tick();
  assert.deepEqual(f.calls, []);
  f.hold(false);
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub']);
  await f.ready(new Error('loopback disconnected'));
  f.tick();
  await f.ready(false);
  assert.deepEqual(f.calls, ['start:aihub']);
  f.tick();
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'start:station']);

  f.hold(true);
  f.tick();
  f.hold(true);
  f.tick(30_000);
  assert.deepEqual(f.calls.slice(2), ['stop:station']);
  f.exit('station');
  assert.deepEqual(f.calls.slice(2), ['stop:station', 'stop:aihub']);
  f.exit('aihub');
  f.tick(60_000);
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.alerts, []);
  f.hold(false);
  f.tick();
  assert.deepEqual(f.calls.slice(4), ['start:aihub']);
  await f.ready();
  assert.deepEqual(f.calls.slice(4), ['start:aihub', 'start:station']);
});

test('hold applied before a probe completes prevents station startup', async t => {
  const f = fixture(t);
  f.hold(true);
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'stop:aihub']);
  f.hold(false);
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub', 'stop:aihub']);
  f.exit('aihub');
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'stop:aihub', 'start:aihub', 'start:station']);
});

test('unexpected exits retry at 1, 2, 4, 8, 16, 30, 30 seconds and notify at the third', async t => {
  const f = fixture(t);
  await f.ready();
  for (const [index, seconds] of [1, 2, 4, 8, 16, 30, 30].entries()) {
    f.exit('station');
    const before = f.calls.length;
    assert.deepEqual(f.alerts, index >= 2 ? ['station'] : []);
    f.tick(seconds * 1_000 - 1);
    assert.equal(f.calls.length, before);
    f.tick(1);
    assert.deepEqual(f.calls.slice(before), ['start:station']);
  }
  f.tick(300_200);
  f.exit('station');
  const before = f.calls.length;
  f.tick(999);
  assert.equal(f.calls.length, before);
  f.tick(1);
  assert.deepEqual(f.calls.slice(before), ['start:station']);
  assert.deepEqual(f.alerts, ['station']);
});

test('hub crash discards stale readiness and drains any station before restarting the pair', async t => {
  const f = fixture(t);
  f.exit('aihub');
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub']);
  f.tick(1_000);
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'start:aihub', 'start:station']);
  f.exit('aihub');
  f.tick(2_000);
  assert.deepEqual(f.calls.slice(3), ['stop:station']);
  f.exit('station');
  assert.deepEqual(f.calls.slice(3), ['stop:station', 'start:aihub']);
  await f.ready();
  assert.deepEqual(f.calls.slice(3), ['stop:station', 'start:aihub', 'start:station']);
  assert.deepEqual(f.alerts, []);
  f.exit('station');
  assert.deepEqual(f.alerts, ['station']);
});

test('invalid launch input never starts station and retries after correction', async t => {
  const f = fixture(t, false, true);
  f.validCommand();
  f.tick(999);
  assert.deepEqual(f.calls, []);
  f.tick(1);
  assert.deepEqual(f.calls, ['start:aihub']);
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'start:station']);
  assert.deepEqual(f.alerts, []);
});

test('a hold during backoff waits for release without a delayed duplicate start', async t => {
  const f = fixture(t);
  f.exit('aihub');
  f.hold(true);
  f.tick(2_000);
  assert.deepEqual(f.calls, ['start:aihub']);
  f.hold(false);
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub', 'start:aihub']);
  await f.ready();
  await f.ready();
  f.tick(2_000);
  assert.deepEqual(f.calls, ['start:aihub', 'start:aihub', 'start:station']);
});

test('active hostop vetoes quit; accepted quit cannot relaunch from a pending readiness probe', async t => {
  const f = fixture(t);
  f.activeOp(true);
  assert.equal(await f.host.quit(), false);
  f.exit('aihub');
  f.tick(1_000);
  f.activeOp(false);
  const done = f.host.quit();
  await f.ready();
  await f.ready();
  f.exit('aihub');
  assert.equal(await done, true);
  assert.equal(await f.host.quit(), true);
  f.tick(300_000);
  assert.deepEqual(f.calls, ['start:aihub', 'start:aihub', 'stop:aihub']);
});

test('quit during backoff stops the surviving hub and cannot relaunch station', async t => {
  const f = fixture(t);
  await f.ready();
  f.exit('station');
  const done = f.host.quit();
  f.exit('aihub');
  assert.equal(await done, true);
  f.tick(30_000);
  assert.deepEqual(f.calls, ['start:aihub', 'start:station', 'stop:aihub']);
});

test('the built-in node starts beside the readiness chain and never gates the station', async t => {
  const f = fixture(t);
  f.node(true);
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub', 'start:tailscaled']);
  await f.ready();
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub', 'start:tailscaled', 'start:station']);
});

test('the switch off stops the running node; on again starts it back', async t => {
  const f = fixture(t);
  f.node(true);
  f.tick();
  f.node(false);
  f.tick();
  assert.deepEqual(f.calls.slice(0, 3), ['start:aihub', 'start:tailscaled', 'stop:tailscaled']);
  f.exit('tailscaled');
  f.tick(30_000);
  assert.equal(f.calls.filter(call => call === 'start:tailscaled').length, 1);
  f.node(true);
  f.tick();
  assert.deepEqual(f.calls.slice(3), ['start:tailscaled']);
});

test('the switch off never starts the node, and hold and quit stop it with the services', async t => {
  const f = fixture(t);
  f.tick();
  assert.deepEqual(f.calls, ['start:aihub']);
  await f.ready();
  assert.deepEqual(f.calls, ['start:aihub', 'start:station']);
  f.node(true);
  f.tick();
  f.hold(true);
  f.tick();
  assert.deepEqual(f.calls.slice(2), ['start:tailscaled', 'stop:station']);
  f.exit('station');
  f.exit('aihub');
  assert.deepEqual(f.calls.slice(2), ['start:tailscaled', 'stop:station', 'stop:aihub', 'stop:tailscaled']);
  f.exit('tailscaled');
  f.tick();
  assert.equal(f.calls.length, 6);
});

test('the node exits back off on its own without the host\'s crash-loop alert', async t => {
  const f = fixture(t);
  f.node(true);
  f.tick();
  let starts = 1;
  for (const seconds of [1, 2]) {
    f.exit('tailscaled');
    f.tick(seconds * 1_000 - 1);
    assert.equal(f.calls.filter(call => call === 'start:tailscaled').length, starts);
    f.tick(1);
    starts++;
    assert.equal(f.calls.filter(call => call === 'start:tailscaled').length, starts);
  }
  assert.deepEqual(f.alerts, []);
});

const LOG_LIMIT = 10 * 1024 * 1024;

test('a service log opens 0600 under a missing state directory and rotates the oversize file to the one kept generation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logDir = join(dir, 'state/host/logs');
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, 'station.log');
  writeFileSync(file, 'x'.repeat(LOG_LIMIT + 1));
  writeFileSync(`${file}.1`, 'the previous generation');
  const fd = openHostLog(file);
  closeSync(fd);
  // The oversize file became the only kept generation; the fresh file starts empty and owner-only.
  assert.equal(statSync(file).size, 0);
  assert.equal(statSync(`${file}.1`).size, LOG_LIMIT + 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Under the limit nothing moves.
  writeFileSync(file, 'small');
  rotateHostLogIfOversize(file);
  assert.equal(statSync(file).size, 5);
});

test('the poll caps an oversize log by copying it aside and truncating the live file in place, each service to its own', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'darwin-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logDir = join(dir, 'logs');
  const file = join(logDir, 'aihub.log');
  const host = superviseDarwinHost({ holdPath: join(dir, 'hold'), logDir, command: () => ({ file: 'aihub', args: [] }) },
    { spawn: () => Object.assign(new EventEmitter(), { pid: 1, kill: () => true }), probeHub: () => Promise.resolve(false) });
  writeFileSync(file, 'y'.repeat(LOG_LIMIT + 1));
  // The running child's own descriptor: an append fd on the file by name, held open across the rotation.
  const live = openSync(file, 'a');
  t.mock.timers.tick(200);
  // The oversize content became the kept generation; the live file starts over and keeps taking the child's lines.
  assert.equal(statSync(`${file}.1`).size, LOG_LIMIT + 1);
  assert.equal(statSync(file).size, 0);
  writeSync(live, 'keeps writing\n');
  assert.equal(readFileSync(file, 'utf8'), 'keeps writing\n');
  assert.equal(existsSync(join(logDir, 'station.log')), false);
  closeSync(live);
  void host.quit();
});

test('the default supervisor writes each service to its own log file', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logDir = join(dir, 'logs');
  const script = 'console.log("service line"); console.error("service error"); setInterval(() => {}, 1000)';
  const host = superviseDarwinHost({
    holdPath: join(dir, 'hold'),
    logDir,
    command: service => service === 'tailscaled' ? undefined : ({ file: process.execPath, args: ['-e', script] }),
  }, { probeHub: async () => true });
  for (let i = 0; i < 50; i++) {
    try {
      if (readFileSync(join(logDir, 'aihub.log'), 'utf8').includes('service error') &&
        readFileSync(join(logDir, 'station.log'), 'utf8').includes('service error')) break;
    } catch { /* logs are still being created */ }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await host.quit();
  for (const service of ['aihub', 'station']) {
    const log = readFileSync(join(logDir, `${service}.log`), 'utf8');
    assert.ok(log.includes('service line'));
    assert.ok(log.includes('service error'));
  }
  assert.equal(existsSync(join(logDir, 'tailscaled.log')), false);
});
