// A queued work item's overlay faces (polyforge#286 dev.29 E2), Go daemon/w79_queued_write_test.go and
// w79_params_test.go TestW79OverrideViewQueued by name: the param write is the whole-key read-merge-write of the
// reserved step_params attrs key (a repeat and a clear of nothing write nothing, the last clear deletes the key),
// models and skip are refused, the Cell's lane set judges the step and the param, a claim racing the write is named
// by the re-read; the queued view composes the key as the overlay layer over the model sources.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { api } from '@polyforge/pf-core/contract';
import { loadWorkspaceYAMLBytes } from '@polyforge/pf-core/config';
import { T, bench, benchCell, json, landOverrides, tempDir, tickingClock, w79Lane, writeLane, type BenchCell } from './fakes.ts';

const WI = 'wi_w79w';
/** the route's clock: every queued param entry carries this write time (Go time.Now().UTC().Format(RFC3339Nano)) */
const AT = '2026-12-02T03:04:05.678Z';
const queuedRefusal = (wi: string) =>
  `${wi} is queued: a queued work item takes its params (they ride the work item's attrs until its claim) and its capability tier (it rides this daemon's local pending record) — set the model chain or the skip switch once it runs`;

/** Go w79QueuedFixture: the Cell's lane set holds w79-lane; wi_w79w is queued on it with empty attrs. */
async function w79Queued(t: { after(fn: () => Promise<void> | void): void }) {
  const wf = await tempDir(t);
  writeLane(wf, 'w79-lane', w79Lane);
  const cell = benchCell({ workflowsDir: wf });
  landOverrides(cell.rt, tickingClock());
  cell.hub.put({ id: WI, status: 'queued', project: 'proj', bundle_name: 'w79-lane', attrs: {} });
  const b = bench(cell, undefined, () => new Date(AT));
  const post = async (req: object, wi = WI) => {
    const r = await b.call('POST', `/jobs/${wi}/overrides`, req);
    return { status: r.status, body: json(r) };
  };
  return { cell, b, post };
}

/** The item's attrs as aihub holds them. */
function attrsOf(cell: BenchCell, wi = WI): Record<string, unknown> {
  return (cell.hub.items.get(wi)!.attrs ?? {}) as Record<string, unknown>;
}

test('TestW79QueuedParamWrite: the queued param write is the whole-key read-merge-write of step_params', T, async (t) => {
  const { cell, post } = await w79Queued(t);
  // a declared param set lands in the attrs key
  let r = await post({ step: 'review', operator: 'usr_1', param: { name: 'image', value: 'reg/x:1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.posture, 'queued');
  assert.equal(r.body.published, false);
  assert.equal(
    r.body.note,
    "queued: the params ride the work item's step_params attrs key — the claim merges them into its capsule and clears the key once that publish succeeded",
  );
  assert.deepEqual(attrsOf(cell), { step_params: { review: { image: { value: 'reg/x:1', at: AT } } } });
  assert.deepEqual(r.body.step.params, [{ name: 'image', value: 'reg/x:1', by: 'usr_1' }]);
  // the runtime is not the writer of a queued param (the attrs key is)
  assert.equal(cell.rt.called('applyStepOverride').length, 0);

  // a second param of the same step merges, keeping the first; an empty value is a legal set
  r = await post({ step: 'review', operator: 'usr_2', param: { name: 'flag', value: '' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.deepEqual(attrsOf(cell), { step_params: { review: { image: { value: 'reg/x:1', at: AT }, flag: { value: '', at: AT } } } });
  // the whole key as Go's json.Marshal of the map writes it (keys sorted), under the reserved key
  assert.deepEqual(
    [cell.hub.attrsWrites.at(-1)!.req.key, (cell.hub.attrsWrites.at(-1)!.req.value as { text: string }).text],
    ['step_params', `{"review":{"flag":{"value":"","at":"${AT}"},"image":{"value":"reg/x:1","at":"${AT}"}}}`],
  );
  assert.deepEqual(r.body.step.params, [
    { name: 'flag', value: '', by: 'usr_2' },
    { name: 'image', value: 'reg/x:1', by: 'usr_2' },
  ]);

  // a repeated set is the unchanged success: no attrs write
  const writes = cell.hub.attrsWrites.length;
  r = await post({ step: 'review', operator: 'usr_1', param: { name: 'image', value: 'reg/x:1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, false);
  assert.equal(r.body.note, undefined);
  assert.equal(cell.hub.attrsWrites.length, writes, 'an unchanged success wrote attrs');

  // a clear removes the param, keeping the step's other one
  r = await post({ step: 'review', operator: 'usr_3', clear_param: 'image' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.deepEqual(attrsOf(cell), { step_params: { review: { flag: { value: '', at: AT } } } });
  // a repeated clear is the unchanged success
  r = await post({ step: 'review', operator: 'usr_3', clear_param: 'image' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, false);
  // clearing the step's last param drops the whole key (a null write deletes it)
  r = await post({ step: 'review', operator: 'usr_3', clear_param: 'flag' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((cell.hub.attrsWrites.at(-1)!.req.value as { text: string }).text, 'null');
  assert.equal(Object.hasOwn(attrsOf(cell), 'step_params'), false, 'the key is deleted, not an empty object');
});

test('TestW79QueuedWriteRefusals: models and skip are refused; the Cell\'s lane set judges the step and the param', T, async (t) => {
  const { cell, post } = await w79Queued(t);
  // the chain and the skip switch are the running ticket's
  for (const req of [
    { step: 'review', operator: 'usr_1', models: ['pi:t/m-1'] },
    { step: 'review', operator: 'usr_1', clear_models: true },
    { step: 'merge', operator: 'usr_1', skip: true },
  ]) {
    const r = await post(req);
    assert.deepEqual([r.status, r.body], [409, { code: 'DAEMON-409', detail: queuedRefusal(WI) }], JSON.stringify(req));
  }
  assert.deepEqual(attrsOf(cell), {}, 'a refused write changed attrs');
  // the write's guard is THIS machine's lane set
  for (const [req, detail] of [
    [{ step: 'nosuch', operator: 'u', param: { name: 'image', value: 'x' } }, 'the lane declares no step "nosuch"'],
    [
      { step: 'merge', operator: 'u', param: { name: 'image', value: 'x' } },
      'the lane declares no step param "image" on step merge: a param is set only where the lane declares it',
    ],
    [
      { step: 'review', operator: 'u', param: { name: 'nosuch', value: 'x' } },
      'the lane declares no step param "nosuch" on step review: a param is set only where the lane declares it',
    ],
    [{ step: 'review', operator: 'u', param: { name: 'image', value: 'two\nlines' } }, 'param image: a param value is one line (no newline)'],
    [{ step: 'review', operator: 'u', param: { name: 'image', value: 'x'.repeat(257) } }, 'param image: a param value is at most 256 bytes'],
  ] as const) {
    const r = await post(req);
    assert.deepEqual([r.status, r.body], [400, { code: 'DAEMON-400', detail }], JSON.stringify(req));
  }
  assert.equal(cell.hub.attrsWrites.length, 0);
  // a lane that does not load here names it
  cell.hub.put({ id: 'wi_w79m', status: 'queued', project: 'proj', bundle_name: 'no-such-lane', attrs: {} });
  const r = await post({ step: 'review', operator: 'u', param: { name: 'image', value: 'x' } }, 'wi_w79m');
  assert.deepEqual([r.status, r.body], [
    409,
    {
      code: 'DAEMON-409',
      detail:
        "the lane no-such-lane of proj does not load on this daemon — a queued work item's params are written against its lane (the step declarations); write them on a machine whose lane set has it",
    },
  ]);
});

test('TestW79QueuedWriteRaceNoted: a claim racing the write is named by the re-read', T, async (t) => {
  const { cell, post } = await w79Queued(t);
  const it = cell.hub.items.get(WI)!;
  // Go's fake hub runs onAttrsWrite inside the write, before it answers the item
  let onAttrsWrite: () => void = () => {};
  const write = cell.hub.writeAttrs.bind(cell.hub);
  cell.hub.writeAttrs = async (id: string, req: api.AttrsWriteRequest) => {
    await write(id, req);
    onAttrsWrite();
    return structuredClone(cell.hub.items.get(id)!);
  };

  // the claim consumed the key: the note says the params merged
  onAttrsWrite = () => {
    it.status = 'running';
    delete (it.attrs as Record<string, unknown>)['step_params'];
  };
  let r = await post({ step: 'review', operator: 'usr_1', param: { name: 'image', value: 'reg/x:1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.posture, 'queued');
  assert.equal(
    r.body.note,
    'the work item was claimed while the write landed (its status is running) and the claim merged the params into its capsule: read them with pf params',
  );

  // the claim left the key behind (it claimed before the write landed): the running ticket needs the set again
  it.status = 'queued';
  (it.attrs as Record<string, unknown>)['step_params'] = {};
  onAttrsWrite = () => {
    it.status = 'running';
  };
  r = await post({ step: 'review', operator: 'usr_1', param: { name: 'image', value: 'reg/x:2' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(
    r.body.note,
    'the work item was claimed while the write landed (its status is running) and this change did not reach its capsule: set the param on the running ticket again',
  );
});

test('TestW79OverrideViewQueued: the queued overlay view composes the attrs key over the model sources', T, async (t) => {
  const wf = await tempDir(t);
  writeLane(wf, 'w79-lane', w79Lane);
  const cell = benchCell({ workflowsDir: wf });
  cell.hub.put({
    id: 'wi_w79v',
    status: 'queued',
    project: 'proj',
    bundle_name: 'w79-lane',
    attrs: { step_params: { review: { image: { value: 'reg/ticket:3', at: '2026-01-01T00:00:00Z' } } } },
  });
  // the chain below the overlay: review's models from the workspace yaml
  cell.rt.loadWorkspaceImpl = async () => loadWorkspaceYAMLBytes('steps:\n  proj:\n    review: { models: [pi:ovtest/m-review] }\n', 'ws/.polyforge.yaml');
  const r = await bench(cell).call('GET', '/jobs/wi_w79v/overrides');
  assert.equal(r.status, 200);
  const v = json(r);
  assert.equal(v.work_item, 'wi_w79v');
  assert.equal(v.posture, 'queued');
  const byID = Object.fromEntries(v.steps.map((s: { id: string }) => [s.id, s]));
  assert.deepEqual(Object.keys(byID), ['build', 'review', 'merge']);
  assert.deepEqual(byID.review.params, [{ name: 'image', value: 'reg/ticket:3', by: 'step_params' }]);
  assert.deepEqual(byID.review.effective, ['pi:ovtest/m-review']);
  assert.equal(byID.review.source, 'steps.proj.review.models');
  assert.equal(byID.merge.skippable, true);
  assert.equal(byID.merge.pending, undefined);
  // the queued view reads the item's project, never a capsule
  assert.deepEqual(cell.rt.called('loadWorkspace').at(-1), ['proj']);
});
