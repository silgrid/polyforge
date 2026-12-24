import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EngineTransport } from '@polyforge/contract/host';
import { readDaemonFacts } from '../src/host-facts.ts';

const engine = (status: unknown) => ({ request: async () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(status)) }) }) as unknown as EngineTransport;

test('the station names both workflow directories, or the lanes are unknown', async () => {
  const both = { workflows_dir: '/pkg/workflows', custom_workflows_dir: '/data/custom-workflows' };
  assert.deepEqual(await readDaemonFacts(engine(both)), { reachable: true, laneRoots: { factory: '/pkg/workflows', custom: '/data/custom-workflows' } });
  assert.deepEqual(await readDaemonFacts(engine({ workflows_dir: '/pkg/workflows' })), { reachable: true, laneRoots: null });
  const down = { request: async () => { throw new Error('down'); } } as unknown as EngineTransport;
  assert.deepEqual(await readDaemonFacts(down), { reachable: false, laneRoots: null });
});
