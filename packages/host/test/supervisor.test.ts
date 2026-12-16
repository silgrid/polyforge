import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  LOG_LIMIT, SERVICE_START_MARKER_PREFIX, SERVICE_START_MARKER_RE, serviceStartMarker, superviseHost,
  type ServiceRecord, type ServiceSpec,
} from '../src/supervisor.ts';
type FakeChild = EventEmitter & { pid: number; kill(signal: string): boolean };
const spec = (name: string, extra: Partial<ServiceSpec> = {}): ServiceSpec => ({
  name, command: () => ({ file: name, args: [] }), ...extra,
});

function rig(t: TestContext, services: ServiceSpec[], options: { logDir?: string; onCrashLoop?: (service: string) => void;
  onServices?: (services: Record<string, ServiceRecord>) => void; pidStart?: (pid: number) => string | undefined } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'host-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const holdPath = join(dir, 'hold'), calls: string[] = [], children = new Map<string, FakeChild>();
  let nextPid = 100;
  const host = superviseHost(services, {
    holdPath, logDir: options.logDir, onCrashLoop: options.onCrashLoop, onServices: options.onServices,
  }, {
    spawn(_command, service) {
      calls.push(`start:${service}`);
      const child = Object.assign(new EventEmitter(), {
        pid: nextPid++,
        kill(signal: string) { calls.push(`stop:${service}:${signal}`); return true; },
      });
      children.set(service, child);
      return child;
    },
    pidStart: options.pidStart ?? (() => undefined),
  });
  return {
    dir, holdPath, calls, children, host,
    hold: (on: boolean) => on ? writeFileSync(holdPath, '') : rmSync(holdPath, { force: true }),
    tick: (ms = 200) => t.mock.timers.tick(ms),
    exit: (service: string) => assert.equal(children.get(service)?.emit('exit', 1), true),
  };
}
test('services wait for their dependency readiness and stop in reverse dependency order under hold', async t => {
  const probes: ((ready: boolean) => void)[] = [];
  const f = rig(t, [
    spec('aihub', { ready: () => new Promise(resolve => probes.push(resolve)) }),
    spec('station', { after: 'aihub' }),
    spec('tailscaled', { quiet: true }),
  ]);
  assert.deepEqual(f.calls, ['start:aihub', 'start:tailscaled']);
  probes.shift()!(false);
  await Promise.resolve();
  f.tick(1_000);
  assert.deepEqual(f.calls, ['start:aihub', 'start:tailscaled']);
  probes.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(f.calls, ['start:aihub', 'start:tailscaled', 'start:station']);
  f.hold(true);
  f.tick();
  assert.deepEqual(f.calls.slice(3), ['stop:station:SIGTERM']);
  f.exit('station');
  assert.deepEqual(f.calls.slice(3), ['stop:station:SIGTERM', 'stop:aihub:SIGTERM']);
  f.exit('aihub');
  assert.deepEqual(f.calls.slice(3), ['stop:station:SIGTERM', 'stop:aihub:SIGTERM', 'stop:tailscaled:SIGTERM']);
  f.exit('tailscaled');
  f.tick(60_000);
  assert.equal(f.calls.length, 6);
  f.hold(false);
  f.tick();
  assert.deepEqual(f.calls.slice(6), ['start:aihub', 'start:tailscaled']);
  const done = f.host.quit();
  f.exit('aihub');
  f.exit('tailscaled');
  assert.equal(await done, true);
});
test('unexpected exits back off up to 30 seconds and notify after two failures in the window', t => {
  const alerts: string[] = [];
  const f = rig(t, [spec('svc')], { onCrashLoop: service => alerts.push(service) });
  for (const [index, seconds] of [1, 2, 4, 8, 16, 30, 30].entries()) {
    f.exit('svc');
    const before = f.calls.length;
    assert.deepEqual(alerts, index >= 2 ? ['svc'] : []);
    f.tick(seconds * 1_000 - 1);
    assert.equal(f.calls.length, before);
    f.tick(1);
    assert.deepEqual(f.calls.slice(before), ['start:svc']);
  }
});
test('a quiet service backs off without raising the crash-loop notification', t => {
  const alerts: string[] = [];
  const f = rig(t, [spec('node', { quiet: true })], { onCrashLoop: service => alerts.push(service) });
  f.exit('node');
  f.tick(1_000);
  f.exit('node');
  f.tick(2_000);
  f.exit('node');
  f.tick(4_000);
  assert.deepEqual(alerts, []);
  assert.equal(f.calls.filter(call => call === 'start:node').length, 4);
});
test('each start writes a marker line and the poll rotates an oversize log in place', t => {
  const at = '2026-01-02T03:04:05.000Z';
  assert.equal(serviceStartMarker(at), `--- polyforge start ${at} ---`);
  assert.ok(SERVICE_START_MARKER_RE.test(serviceStartMarker()));
  assert.ok(serviceStartMarker().startsWith(SERVICE_START_MARKER_PREFIX));
  assert.equal(SERVICE_START_MARKER_RE.test('--- polyforge start not-a-time ---'), false);
  const logDir = join(mkdtempSync(join(tmpdir(), 'host-supervisor-logs-')), 'logs');
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const f = rig(t, [spec('svc')], { logDir });
  const file = join(logDir, 'svc.log');
  assert.match(readFileSync(file, 'utf8'), /^--- polyforge start \S+ ---\n$/);
  f.exit('svc');
  f.tick(1_000);
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(line => SERVICE_START_MARKER_RE.test(line)).length, 2);
  writeFileSync(file, 'z'.repeat(LOG_LIMIT + 1));
  f.tick(200);
  assert.equal(statSync(`${file}.1`).size, LOG_LIMIT + 1);
  assert.equal(statSync(file).size, 0);
  void f.host.quit();
});
test('stopTimeoutMs sends SIGKILL only after the timeout while a stop stays pending', t => {
  const f = rig(t, [spec('svc', { stopTimeoutMs: 500 })]);
  f.hold(true);
  f.tick();
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM']);
  f.tick(499);
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM']);
  f.tick(1);
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM', 'stop:svc:SIGKILL']);
  f.exit('svc');
});
test('onServices reports started services with pid and start time and removes them on exit', async t => {
  const probes: ((ready: boolean) => void)[] = [], updates: Record<string, ServiceRecord>[] = [];
  const f = rig(t, [
    spec('aihub', { ready: () => new Promise(resolve => probes.push(resolve)) }),
    spec('station', { after: 'aihub' }),
  ], {
    onServices: services => updates.push(services),
    pidStart: pid => pid === 101 ? undefined : `start-${pid}`,
  });
  const startedAt = '1970-01-01T00:00:00.000Z';
  assert.deepEqual(updates.at(-1), { aihub: { pid: 100, pidStart: 'start-100', startedAt } });
  probes.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(updates.at(-1), {
    aihub: { pid: 100, pidStart: 'start-100', startedAt },
    station: { pid: 101, pidStart: '', startedAt },
  });
  f.exit('aihub');
  assert.deepEqual(Object.keys(updates.at(-1)!), ['station']);
  f.exit('station');
  assert.deepEqual(updates.at(-1), {});
});
test('quit stops the running service, resolves after its exit, and never launches again', async t => {
  const f = rig(t, [spec('svc', { stopTimeoutMs: 1_000 })]);
  const done = f.host.quit();
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM']);
  f.tick(999);
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM']);
  f.exit('svc');
  assert.equal(await done, true);
  assert.equal(await f.host.quit(), true);
  f.tick(60_000);
  assert.deepEqual(f.calls, ['start:svc', 'stop:svc:SIGTERM']);
});
