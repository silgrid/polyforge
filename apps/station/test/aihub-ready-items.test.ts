// AIHub client, the auto-pull's ready-queue read (polyforge#295 QUEUE-LOAD):
// readyItems asks for ?view=items and answers each executable row with the
// content facts the drain checks read — AIHub's content_facts when it
// echoes the view, else (an AIHub that does not know the parameter answers
// the three-segment queue with full rows) the facts of the row's own
// content. A Go-client vector cannot carry this — the frozen Go client
// predates it — so an in-process transport records the exchange.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AihubClient, AihubError, type HubExchange, type HubTransport } from '@polyforge/hub';
import { contentFactsOf } from '@polyforge/execution';

function recorder(status: number, body: string): { transport: HubTransport; got: HubExchange[] } {
  const got: HubExchange[] = [];
  return {
    got,
    transport: {
      async send(x: HubExchange) {
        got.push(x);
        return { status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(body) };
      },
    },
  };
}

const MARKED = '## 验收\n\n- AC1 x\n\n## 分析\n\n<!-- pf:auto-analysis task_0123456789abcdef unconfirmed -->\nthe draft\n';
const row = (id: string, extra: Record<string, unknown>) => ({
  id, slug: 'alpha#' + id.slice(-1), seq: 1, project_id: 'prj_1', project: 'alpha', goal: 'g', parent_id: null, status: 'queued',
  priority: 'high', milestone: null, labels: null, reporter: 'usr_1', assignee: null, waiting_on: null, bundle_name: 'develop',
  lane_pin: { hash: 'h1', source: 'public' }, created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-06T00:00:01Z', closed_at: null,
  landing_lock: { state: 'none', observed_at: '2026-12-06T00:00:02Z', as_of: '2026-12-06T00:00:02Z' }, clean_pause: false, comments: null, ...extra,
});

test('readyItems: GET ready-queue?view=items, rows with AIHub\'s content_facts', { timeout: 10_000 }, async () => {
  const body = JSON.stringify({
    project: 'alpha', view: 'items',
    items: [
      row('wi_1', { content: null, attrs: null, content_facts: { acceptance: true, analysis: true, analysis_unconfirmed: true } }),
      row('wi_2', { content: null, attrs: null, content_facts: { acceptance: false, analysis: false, analysis_unconfirmed: false } }),
    ],
  });
  const r = recorder(200, body);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  const got = await c.readyItems('my proj/x', '', () => assert.fail('a slim row already has its facts'));
  assert.equal(r.got[0]!.method, 'GET');
  assert.equal(r.got[0]!.requestURI, '/api/v1/projects/my%20proj%2Fx/ready-queue?view=items');
  assert.deepEqual(got.map((x) => [x.item.id, x.item.bundle_name, x.item.lane_pin?.hash, x.item.priority, x.item.updated_at, x.item.project]), [
    ['wi_1', 'develop', 'h1', 'high', '2026-12-06T00:00:01Z', 'alpha'],
    ['wi_2', 'develop', 'h1', 'high', '2026-12-06T00:00:01Z', 'alpha'],
  ]);
  assert.deepEqual(got.map((x) => x.facts), [
    { acceptance: true, analysis: true, analysis_unconfirmed: true },
    { acceptance: false, analysis: false, analysis_unconfirmed: false },
  ]);
});

test('readyItems: an AIHub that ignores view= (no echo) answers full rows; the facts come from their content', { timeout: 10_000 }, async () => {
  // dev.31's answer: three segments, full rows, no view echo
  const body = JSON.stringify({
    project: 'alpha',
    items: [row('wi_1', { content: MARKED, attrs: { split: { origin: 'x' } } }), row('wi_2', { content: null, attrs: null })],
    running: [row('wi_3', { status: 'running', content: MARKED, attrs: null })],
    paused: [],
  });
  const c = new AihubClient('http://hub.invalid', 'k', { transport: recorder(200, body).transport });
  const documents: string[] = [];
  const got = await c.readyItems('alpha', '', content => {
    documents.push(content);
    return contentFactsOf(content);
  });
  assert.deepEqual(documents, [MARKED, '']);
  assert.deepEqual(got.map((x) => x.item.id), ['wi_1', 'wi_2'], 'the executable segment only');
  assert.deepEqual(got.map((x) => x.facts), [
    { acceptance: true, analysis: true, analysis_unconfirmed: true },
    { acceptance: false, analysis: false, analysis_unconfirmed: false },
  ]);
});

test('readyItems: a refusal is the typed error queue() raises', { timeout: 10_000 }, async () => {
  for (const [status, code] of [[403, 'AUTH-403'], [400, 'CORE-400']] as const) {
    const c = new AihubClient('http://hub.invalid', 'k', { transport: recorder(status, JSON.stringify({ code, detail: 'no' })).transport });
    await assert.rejects(c.readyItems('alpha', '', contentFactsOf), (e: unknown) => e instanceof AihubError && e.code === code);
  }
});

test('readyItems: the analysis facts ride the row; a row without them has none', { timeout: 10_000 }, async () => {
  const facts = { acceptance: true, analysis: true, analysis_unconfirmed: false };
  const body = JSON.stringify({
    project: 'alpha', view: 'items',
    items: [
      row('wi_1', { content: null, attrs: null, content_facts: facts, components: ['app:core', 'app:ui'], foundational: true }),
      row('wi_2', { content: null, attrs: null, content_facts: facts, components: null, foundational: false }),
    ],
  });
  const c = new AihubClient('http://hub.invalid', 'k', { transport: recorder(200, body).transport });
  const got = await c.readyItems('alpha', '', contentFactsOf);
  assert.deepEqual(got.map((x) => x.analysis), [{ components: ['app:core', 'app:ui'], foundational: true }, undefined]);
});

test('readyItems: held_by rides the claim facts; a row nothing holds answers \'\'', { timeout: 10_000 }, async () => {
  const facts = { acceptance: true, analysis: true, analysis_unconfirmed: false };
  const body = JSON.stringify({
    project: 'alpha', view: 'items',
    items: [
      row('wi_1', { content: null, attrs: null, content_facts: facts, held_by: 'component app:core is taken by alpha#3 (running)' }),
      row('wi_2', { content: null, attrs: null, content_facts: facts }),
    ],
  });
  const c = new AihubClient('http://hub.invalid', 'k', { transport: recorder(200, body).transport });
  const got = await c.readyItems('alpha', '', contentFactsOf);
  assert.deepEqual(got.map((x) => x.claim.heldBy), ['component app:core is taken by alpha#3 (running)', '']);
});

test('writeAnalysisFacts: a signed PUT of both facts under the work item', { timeout: 10_000 }, async () => {
  const r = recorder(200, JSON.stringify(row('wi_1', { content: null, attrs: { components: ['app:core'], foundational: false } })));
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  c.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  const wi = await c.writeAnalysisFacts('alpha#1', { components: ['app:core'], foundational: false });
  assert.equal(wi.id, 'wi_1');
  assert.equal(r.got[0]!.method, 'PUT');
  assert.equal(r.got[0]!.requestURI, '/api/v1/work-items/alpha%231/analysis-facts');
  const sent = JSON.parse(r.got[0]!.body!.toString());
  assert.deepEqual([sent.components, sent.foundational, typeof sent.nonce], [['app:core'], false, 'string']);
  const h = r.got[0]!.headers;
  assert.ok(h.some((v, i) => i % 2 === 0 && v.toLowerCase() === 'x-pf-machine-id' && h[i + 1] === 'm1'), 'signed by the machine');
});

test('readyItems: with a machine, the read asks for held_by as that machine would claim', { timeout: 10_000 }, async () => {
  const r = recorder(200, JSON.stringify({ project: 'alpha', view: 'items', items: [] }));
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  await c.readyItems('alpha', 'm 1', contentFactsOf);
  assert.equal(r.got[0]!.requestURI, '/api/v1/projects/alpha/ready-queue?machine=m+1&view=items');
});

test('setPrimaryMachine: PUT under the machine', { timeout: 10_000 }, async () => {
  const r = recorder(200, JSON.stringify({ id: 'usr_1', display_name: 'me', user_type: 'human', role: 'writer', primary_machine_id: 'm1' }));
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  await c.setPrimaryMachine('m1');
  assert.equal(r.got[0]!.method, 'PUT');
  assert.equal(r.got[0]!.requestURI, '/api/v1/machines/m1/primary');
});
