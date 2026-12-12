// AIHub client, the fleet's live view and ?mine= (polyforge#286 dev.31
// FLEET-HUB): the request each call puts on the wire, and the answer it
// makes of AIHub's. A Go-client vector cannot carry these — the frozen Go
// client predates them — so an in-process transport records the exchange.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, type HubExchange, type HubTransport } from '../src/aihub/index.ts';

/** A transport that records each exchange and answers 200 with body. */
function recorder(body: string): { transport: HubTransport; got: HubExchange[] } {
  const got: HubExchange[] = [];
  return {
    got,
    transport: {
      async send(x: HubExchange) {
        got.push(x);
        return { status: 200, headers: { 'content-type': ['application/json'] }, body: Buffer.from(body) };
      },
    },
  };
}

const LIVE = JSON.stringify({
  as_of: '2026-12-05T10:00:00Z',
  mine: 'any',
  stale_after_seconds: 120,
  drop_after_seconds: 300,
  admin_view: false,
  machines: [
    {
      machine_id: 'm-a',
      received_at: '2026-12-05T09:59:50Z',
      as_of: '2026-12-05T09:59:49Z',
      age_seconds: 10,
      stale: false,
      jobs: [
        {
          wi: 'wi_1', state: 'running', step: 'implement', round: 2, spawn_n: 7, harness: 'claude', model: 'm', effort: 'high',
          step_started_at: '2026-12-05T09:50:00Z', throttled: false, context_pct: 41.2,
          // an older AIHub's live row still carries a question: the client reads past it
          question: { id: 'q_1', since: '2026-12-05T09:58:00Z', summary: 'which?' }, project: 'alpha', slug: 'alpha#3',
        },
      ],
    },
  ],
});

test('fleetLive: GET /api/v1/fleet/live with the set query parameters, decoded as api.FleetLive', { timeout: 10_000 }, async () => {
  const r = recorder(LIVE);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  const v = await c.fleetLive({ project: 'alpha', mine: 'any', machine: 'm-a' });
  assert.equal(r.got[0]!.method, 'GET');
  assert.equal(r.got[0]!.requestURI, '/api/v1/fleet/live?machine=m-a&mine=any&project=alpha');
  assert.equal(v.mine, 'any');
  assert.equal(v.admin_view, false);
  const job = v.machines![0]!.jobs![0]!;
  assert.deepEqual([job.slug, job.state, job.round, job.context_pct], ['alpha#3', 'running', 2, 41.2]);
  assert.ok(!('question' in job), 'the retired question is not decoded');

  await c.fleetLive({});
  assert.equal(r.got[1]!.requestURI, '/api/v1/fleet/live', 'no parameter, no query');
});

test('fleetLiveRaw: the answer byte for byte (--json hands it through)', { timeout: 10_000 }, async () => {
  const r = recorder(LIVE);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  const raw = await c.fleetLiveRaw({ mine: 'ran' });
  assert.equal(r.got[0]!.requestURI, '/api/v1/fleet/live?mine=ran');
  assert.equal(raw!.toString(), LIVE);
});

test('work-item lists: mine= rides the filter like the others; absent, it is left off', { timeout: 10_000 }, async () => {
  const r = recorder('{"items":[],"total":0,"next_cursor":"","mine":"reported"}');
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  await c.listWorkItemSummariesRaw({ project: 'alpha', status: 'queued', mine: 'reported' });
  await c.listWorkItems({ mine: 'assigned', limit: 5 });
  await c.listWorkItemsFilteredRaw({ project: 'alpha' });
  assert.deepEqual(r.got.map((x) => x.requestURI), [
    '/api/v1/work-items/summary?mine=reported&project=alpha&status=queued',
    '/api/v1/work-items?limit=5&mine=assigned',
    '/api/v1/work-items?project=alpha',
  ]);
});
