import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '@polyforge/settings/host';
import { defaultLaunch } from '../src/engine/index.ts';
import { production } from '../src/production.ts';

test('the production service graph is station-local and closes before startup too', async t => {
  const create = () => {
    const root = mkdtempSync(join(tmpdir(), 'station-graph-'));
    const config = readConfig({ PF_STATION_PASSWORD: 'local-test-only', PF_STATION_ORIGIN: 'http://127.0.0.1',
      PF_STATION_WORKSPACE: root, PF_STATION_STATE: join(root, 'state') });
    const station = production(config, defaultLaunch(), { home: root, cwd: root, env: {}, log() {} });
    t.after(async () => { await station.close(); rmSync(root, { recursive: true, force: true }); });
    return station;
  };
  const first = create(), other = create();
  for (const key of ['sessions', 'bus', 'mailbox', 'slots'] as const) {
    assert.ok(first.services[key]);
    assert.notEqual(first.services[key], other.services[key]);
  }
  first.services.slots.pause();
  assert.equal(other.services.slots.snapshot().paused, false);
  assert.throws(() => first.services.hub('unknown'));
  assert.equal(first.engine(), undefined);
  await first.close();
});

test('production close stops agent timers before leaveGoOn', async t => {
  const root = mkdtempSync(join(tmpdir(), 'station-timers-close-'));
  const config = readConfig({ PF_STATION_PASSWORD: 'local-test-only', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_WORKSPACE: root, PF_STATION_STATE: join(root, 'state') });
  const station = production(config, defaultLaunch(), { home: root, cwd: root, env: {}, log() {} });
  t.after(async () => { await station.close(); rmSync(root, { recursive: true, force: true }); });
  const order: string[] = [];
  const origStop = station.services.sessions.stopTimers;
  const origLeave = station.services.leaveGoOn;
  station.services.sessions.stopTimers = () => { order.push('stopTimers'); origStop(); };
  station.services.leaveGoOn = () => { order.push('leaveGoOn'); origLeave(); };
  station.services.slots.pause();
  await station.close();
  assert.deepEqual(order.slice(0, 2), ['stopTimers', 'leaveGoOn']);
});
