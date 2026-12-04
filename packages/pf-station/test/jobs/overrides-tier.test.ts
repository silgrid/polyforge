// The overlay's capability tier (polyforge#286 dev.29 E2), Go daemon/tier_precedence_test.go by name: a catalog tier
// expands and names itself, an explicit chain masks it, `default` means unset, a tier the catalog lacks or a
// malformed name is refused, a clear repeats as the unchanged success, a view read emits no composition event; the
// queued posture writes the tier to the Cell's pending record and shows it pending.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadWorkspaceYAMLBytes } from '@polyforge/pf-core/config';
import { T, bench, benchCell, landOverrides, ovFixture, tempDir, tickingClock, w79Lane, writeLane } from './fakes.ts';

const reviewYAML = 'steps:\n  proj:\n    review: { models: [pi:ovtest/m-review] }\n';
const malformed = 'tier: "Main" is not a tier name (^[a-z][a-z0-9-]{0,39}$, the lane tier grammar)';
const noTier = (tiers: string) =>
  `tier: the Host [step_tiers] catalog declares no tier "nosuch" — its tiers are ${tiers}; set one of them or clear the tier (\`--clear-tier\`)`;

test('TestTierPrecedenceSourceAndEvent: the tier source labels, the masking chain, `default`, the refusals, the clears', T, async (t) => {
  const f = await ovFixture(t, 'wi_tier1', { catalog: { main: ['pi:ovtest/tier-a', 'claude:tier-b'], default: ['pi:ovtest/tier-default'] } });
  f.cell.rt.loadWorkspaceImpl = async () => loadWorkspaceYAMLBytes(reviewYAML, join(f.ws, '.polyforge.yaml'));

  let r = await f.post({ step: 'review', operator: 'usr_1', tier: 'main' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.step.tier, 'main');
  assert.equal(r.body.step.tier_by, 'usr_1');

  // the view: the expanded tier, over the yaml step entry, names itself
  let row = await f.row('review');
  assert.equal(row.tier, 'main');
  assert.equal(row.source, 'step override tier main');
  assert.deepEqual(row.effective, ['pi:ovtest/tier-a', 'claude:tier-b']);

  // an explicit overlay chain outranks the tier and masks it
  r = await f.post({ step: 'review', operator: 'usr_2', models: ['pi:ovtest/m-two'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  row = await f.row('review');
  assert.equal(row.tier, 'main');
  assert.equal(row.source, 'step override');
  assert.deepEqual(row.effective, ['pi:ovtest/m-two']);

  // `default` means unset: the yaml step entry governs, no fallback reason is named
  assert.equal((await f.post({ step: 'review', operator: 'usr_3', clear_models: true })).status, 200);
  assert.equal((await f.post({ step: 'review', operator: 'usr_3', tier: 'default' })).status, 200);
  row = await f.row('review');
  assert.equal(row.tier, 'default');
  assert.equal(row.tier_fallback ?? '', '');
  assert.equal(row.source, 'steps.proj.review.models');
  assert.deepEqual(row.effective, ['pi:ovtest/m-review']);

  // a tier the catalog lacks, a malformed name and an unknown step are refused
  r = await f.post({ step: 'review', operator: 'usr_4', tier: 'nosuch' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: noTier('default, main') }]);
  r = await f.post({ step: 'review', operator: 'usr_4', tier: 'Main' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: malformed }]);
  r = await f.post({ step: 'nosuch', operator: 'usr_4', tier: 'main' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: 'the lane declares no step "nosuch"' }]);

  // clear, and a second clear is the unchanged success
  r = await f.post({ step: 'review', operator: 'usr_5', clear_tier: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  r = await f.post({ step: 'review', operator: 'usr_5', clear_tier: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, false);
  row = await f.row('review');
  assert.equal(row.tier ?? '', '');
  assert.equal(row.source, 'steps.proj.review.models');

  // a view read appends no event (the fallback event is a dispatch composition's, never a read's)
  assert.deepEqual(f.cell.obs.appended, []);
});

test('TestOverrideTierPostures: the queued tier rides the pending record, shows pending, and repeats unchanged', T, async (t) => {
  const wf = await tempDir(t);
  writeLane(wf, 'w79-lane', w79Lane);
  const cell = benchCell({ workflowsDir: wf });
  cell.rt.catalog = new Map([['main', ['pi:prov/main']]]);
  landOverrides(cell.rt, tickingClock());
  const wi = 'wi_tierq';
  cell.hub.put({ id: wi, status: 'queued', project: 'proj', bundle_name: 'w79-lane', attrs: {} });
  const b = bench(cell);
  const post = async (req: object) => {
    const res = await b.call('POST', `/jobs/${wi}/overrides`, req);
    return { status: res.status, body: JSON.parse(Buffer.from(res.body).toString('utf8')) };
  };

  let r = await post({ step: 'review', operator: 'usr_1', tier: 'main' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.posture, 'queued');
  assert.equal(r.body.published, false);
  assert.equal(
    r.body.note,
    "queued: the tier rides this daemon's local pending record — the next claim of the work item on this machine carries it into the fresh capsule (a claim on another machine does not inherit it; set it there instead)",
  );
  assert.equal(r.body.step.tier, 'main');
  assert.equal(r.body.step.pending, true);
  assert.equal(r.body.step.source, 'step override (pending)');
  // the runtime took the tier change alone, for this daemon's pending record (no sealed scene)
  assert.deepEqual(cell.rt.called('applyStepOverride').at(-1)?.[1], { step: 'review', operator: 'usr_1', tier: 'main', clearTier: false });
  // a repeated set changes nothing
  r = await post({ step: 'review', operator: 'usr_2', tier: 'main' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, false);

  const v = await b.call('GET', `/jobs/${wi}/overrides`);
  assert.equal(v.status, 200);
  const view = JSON.parse(Buffer.from(v.body).toString('utf8'));
  const row = view.steps.find((s: { id: string }) => s.id === 'review');
  assert.equal(row.tier, 'main');
  assert.equal(row.pending, true);
  assert.equal(row.source, 'step override (pending) tier main');
  assert.deepEqual(row.effective, ['pi:prov/main']);

  r = await post({ step: 'review', operator: 'usr_3', clear_tier: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  r = await post({ step: 'review', operator: 'usr_3', clear_tier: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, false);

  // a queued ticket still refuses the model chain (the chain waits for the ticket to run)
  r = await post({ step: 'review', operator: 'usr_4', models: ['pi:prov/m'] });
  assert.deepEqual([r.status, r.body], [
    409,
    {
      code: 'DAEMON-409',
      detail: `${wi} is queued: a queued work item takes its params (they ride the work item's attrs until its claim) and its capability tier (it rides this daemon's local pending record) — set the model chain or the skip switch once it runs`,
    },
  ]);

  // the queued write's own validation
  r = await post({ step: 'review', operator: 'usr_5', tier: 'nosuch' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: noTier('main') }]);
  r = await post({ step: 'review', operator: 'usr_5', tier: 'Main' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: malformed }]);
  r = await post({ step: 'nosuch', operator: 'usr_5', tier: 'main' });
  assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail: 'the lane declares no step "nosuch"' }]);
});
