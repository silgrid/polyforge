// The overlay without the capability tier (polyforge#316): the write face refuses a tier action as the unknown field
// it now is, and a queued work item's refusal no longer offers one (a dev.31 record's tier fields drop on decode:
// pf-engine overrides.test.ts TestW316OldTierFieldsDropOnRead).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { T, bench, benchCell, landOverrides, ovFixture, tempDir, tickingClock, w79Lane, writeLane } from '../../../pf-station/test/jobs/fakes.ts';

test('W316: a tier or clear_tier write is an unknown field, refused before anything is recorded', T, async (t) => {
  const f = await ovFixture(t, 'wi_w316a', { catalog: { default: ['pi:ovtest/d'], main: ['pi:ovtest/main'] } });
  for (const body of [{ step: 'review', operator: 'usr_1', tier: 'main' }, { step: 'review', operator: 'usr_1', clear_tier: true }]) {
    const r = await f.post(body as never);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DAEMON-400');
    assert.match(r.body.detail, /^decode: json: unknown field "(tier|clear_tier)"$/);
  }
  assert.deepEqual(f.cell.rt.called('applyStepOverride'), []);
});

test('W316: a queued work item refuses the model chain without offering a tier; its view names no tier', T, async (t) => {
  const wf = await tempDir(t);
  writeLane(wf, 'w79-lane', w79Lane);
  const cell = benchCell({ workflowsDir: wf });
  landOverrides(cell.rt, tickingClock());
  const wi = 'wi_w316q';
  cell.hub.put({ id: wi, status: 'ready', project: 'proj', bundle_name: 'w79-lane', attrs: {} });
  // a chain a parked turn left in the pending record
  cell.rt.pending.set(wi, new Map([['build', { models: ['pi:prov/kept'], models_by: 'usr_0', models_at: '2026-11-23T01:00:00Z' }]]));
  const b = bench(cell);
  const r = await b.call('POST', `/jobs/${wi}/overrides`, { step: 'review', operator: 'usr_4', models: ['pi:prov/m'] });
  assert.equal(r.status, 409);
  assert.deepEqual(JSON.parse(Buffer.from(r.body).toString('utf8')), {
    code: 'DAEMON-409',
    detail: `${wi} is queued: a queued work item takes its params (they ride the work item's attrs until its claim) — set the model chain or the skip switch once it runs`,
  });
  const v = await b.call('GET', `/jobs/${wi}/overrides`);
  assert.equal(v.status, 200);
  const text = Buffer.from(v.body).toString('utf8');
  assert.ok(!text.includes('tier'), text);
  const view = JSON.parse(text);
  const build = view.steps.find((s: { id: string }) => s.id === 'build');
  assert.deepEqual([build.models, build.pending, build.source], [['pi:prov/kept'], true, 'step override (pending)']);
});
