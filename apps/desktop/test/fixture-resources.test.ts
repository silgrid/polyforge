import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { HostResourceHistory, HostResources } from '@polyforge/contract';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

type ResourcesWithHistory = HostResources & { history: HostResourceHistory };

const troughAt = 1798759402472;

async function startFixture(t: TestContext, initialClock: number) {
  let clock = initialClock;
  t.mock.method(Date, 'now', () => clock);
  const server: Server = createFixture();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const reset = await fetch(`${origin}/__fixture/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resources: 'linux', resourcesNow: initialClock }),
  });
  assert.equal(reset.status, 200);
  const auth = await fetch(`${origin}/api/web-auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'fixture-secret' }),
  });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie.startsWith('pi_web_session='));
  const read = async <T extends HostResources>(query = ''): Promise<T> => {
    const res = await fetch(`${origin}/api/workstation/resources${query}`, { headers: { cookie } });
    assert.equal(res.status, 200);
    return await res.json() as T;
  };
  return {
    advance: (ms: number) => { clock += ms; },
    read,
  };
}

function cpuCoresBetween(before: HostResources, after: HostResources): number {
  assert.notEqual(before.cpu.usageMs, null);
  assert.notEqual(after.cpu.usageMs, null);
  return (after.cpu.usageMs! - before.cpu.usageMs!) / (after.now - before.now);
}

test('linux resource history stays between 4 and 8 cores at the wave trough', async t => {
  const fixture = await startFixture(t, troughAt);
  const first = await fixture.read<ResourcesWithHistory>('?window=5m');
  const last = first.history.points.at(-1);
  assert.ok(last && last.cpuCores !== null);
  assert.ok(last.cpuCores > 4 && last.cpuCores < 8, `expected 4 < cpuCores < 8, got ${last.cpuCores}`);
});

test('linux resource usage rate stays between 4 and 8 cores over a 10s interval', async t => {
  const fixture = await startFixture(t, troughAt);
  const first = await fixture.read<ResourcesWithHistory>('?window=5m');
  fixture.advance(10_000);
  const second = await fixture.read<HostResources>();
  const cores = cpuCoresBetween(first, second);
  assert.ok(cores > 4 && cores < 8, `expected 4 < cores < 8 over 10s, got ${cores}`);
});

test('linux resource usage rate stays between 4 and 8 cores over a 0.5s interval', async t => {
  const fixture = await startFixture(t, troughAt);
  const first = await fixture.read<ResourcesWithHistory>('?window=5m');
  fixture.advance(10_000);
  const second = await fixture.read<HostResources>();
  fixture.advance(500);
  const third = await fixture.read<HostResources>();
  const cores = cpuCoresBetween(second, third);
  assert.ok(cores > 4 && cores < 8, `expected 4 < cores < 8 over 0.5s, got ${cores}`);
});
