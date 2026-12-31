import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { AihubClient, type HubExchange } from '../src/aihub/index.ts';

function client(body: unknown = {}) {
  const seen: HubExchange[] = [];
  const hub = new AihubClient('http://hub.test', 'key', {
    transport: {
      async send(exchange) {
        seen.push(exchange);
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
      },
    },
  });
  hub.setMachineIdentity('m-one', generateKeyPairSync('ed25519').privateKey);
  const calls = () => seen.map(x => `${x.method} ${x.requestURI}${x.headers.some(h => /^x-pf-signature$/i.test(h)) ? ' signed' : ''}`);
  return { hub, calls };
}

test('dashboardWorkItems sends query parameters without machine signature and decodes the reply', async () => {
  const reply = {
    people: { u1: '林川' },
    projects: ['polyforge'],
    items: [{
      id: 'wi_1',
      slug: 'polyforge#1',
      goal: '测试',
      project: 'polyforge',
      status: 'running',
      created_at: '2026-12-30T08:00:00Z',
      updated_at: '2026-12-31T08:00:00Z',
    }],
    before: { polyforge: 2 },
  };
  const { hub, calls } = client(reply);
  const got = await hub.dashboardWorkItems({
    from: '2026-12-25T00:00:00Z',
    to: '2026-12-31T23:59:59Z',
    before: '2026-12-18T00:00:00Z',
    mine: 'any',
    project: 'polyforge',
  });
  assert.deepEqual(got, reply);
  assert.deepEqual(calls(), [
    'GET /api/v1/dashboard/work-items?before=2026-12-18T00%3A00%3A00Z&from=2026-12-25T00%3A00%3A00Z&mine=any&project=polyforge&to=2026-12-31T23%3A59%3A59Z',
  ]);
});

test('dashboardLinks reads team collaboration counts with optional range parameters', async () => {
  const reply = {
    people: [{ id: 'u1', name: '林川', since: '2026-12-20T00:00:00Z', busy: 1 }],
    nodes: [{ id: 'p:u1', kind: 'person', name: '林川' }],
    starts: [{ at: '2026-12-31T08:00:00Z', person: 'u1', from: 'p:u1', to: 'a:code', count: 2 }],
    letters: [{ at: '2026-12-31T08:15:00Z', a: 'u1', b: 'u2', count: 1 }],
  };
  const { hub, calls } = client(reply);
  const got = await hub.dashboardLinks({ from: '2026-12-25T00:00:00Z', to: '2026-12-31T23:59:59Z' });
  assert.deepEqual(got, reply);
  await hub.dashboardLinks();
  assert.deepEqual(calls(), [
    'GET /api/v1/dashboard/links?from=2026-12-25T00%3A00%3A00Z&to=2026-12-31T23%3A59%3A59Z',
    'GET /api/v1/dashboard/links',
  ]);
});
