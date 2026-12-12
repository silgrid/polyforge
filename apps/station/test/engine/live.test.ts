// live.test.ts — the live summary's job projection (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §2.2): one GET /status
// row (its /status job, its execution.json reading, its in-flight dispatch) onto api.MachineLiveJob — the step from the
// execution file, the harness, model and effort from the dispatch's candidate, throttled from a rate-limit backoff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { cli } from '../../../../packages/contract/index.ts';
import type { Activity } from '../../../../packages/session/src/observe/index.ts';
import { liveJob, type LiveRow } from '../../src/engine/live.ts';
import type { ExecFace } from '../../../../packages/pf-station/src/watch/index.ts';

const T = { timeout: 10_000 };

const face = (o: Partial<ExecFace> = {}): ExecFace => ({
  retryInMs: 0,
  retryCause: '',
  step: 'implement',
  round: 2,
  stepStartedAt: '2026-12-05T09:00:00.5Z',
  ...o,
});
const act = (o: Partial<Activity> = {}): Activity => ({
  step: 'implement',
  spawnN: 7,
  stepStartedAt: new Date('2026-12-05T09:30:00.123Z'),
  inDispatch: true,
  candidate: 'claude:claude-opus-5-5:high',
  harness: 'claude',
  waitCalls: 0,
  waitSeconds: 0,
  context: null,
  ...o,
});
const row = (status: Partial<cli.StatusJob>, f: ExecFace | null, a: Activity | null): LiveRow => ({
  status: { work_item_id: 'wi_1', status: 'running', ...status },
  face: f,
  act: a,
});

test('a running dispatch: step and round from execution.json, harness/model/effort from the candidate, its start, context percent', T, () => {
  const j = liveJob(row({ spawn_n: 7, context: { tokens: 82_000, window: 200_000, percent: 41.2 } }, face(), act()));
  assert.deepEqual(j, {
    wi: 'wi_1',
    state: 'running',
    throttled: false,
    step: 'implement',
    round: 2,
    spawn_n: 7,
    harness: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
    step_started_at: '2026-12-05T09:30:00.123Z',
    context_pct: 41.2,
  });
});

test('the harness default model: the harness alone; no dispatch in flight: no harness, the start from execution.json', T, () => {
  assert.deepEqual(liveJob(row({}, face({ round: 0 }), act({ candidate: '', harness: 'pi' }))), {
    wi: 'wi_1',
    state: 'running',
    throttled: false,
    step: 'implement',
    harness: 'pi',
    step_started_at: '2026-12-05T09:30:00.123Z',
  });
  assert.deepEqual(liveJob(row({}, face({ round: 0 }), act({ inDispatch: false }))), {
    wi: 'wi_1',
    state: 'running',
    throttled: false,
    step: 'implement',
    step_started_at: '2026-12-05T09:00:00.5Z',
  });
  // not running (no execution.json reading) and no dispatch: the bare state
  assert.deepEqual(liveJob(row({ status: 'paused' }, null, null)), { wi: 'wi_1', state: 'paused', throttled: false });
});

test('throttled is a pending rate-limit backoff (the /status retry_cause); another cause is not', T, () => {
  assert.equal(liveJob(row({ retry_cause: 'rate_limited', retry_in_sec: 30 }, face({ retryCause: 'rate_limited', retryInMs: 30_000 }), null)).throttled, true);
  assert.equal(liveJob(row({ retry_cause: 'upstream_transient', retry_in_sec: 30 }, face(), null)).throttled, false);
});

test('between dispatches (a backoff): the harness and model are the step\'s candidate from execution.json', T, () => {
  const j = liveJob(row({ retry_cause: 'rate_limited', retry_in_sec: 30 },
    face({ retryCause: 'rate_limited', retryInMs: 30_000, candidate: 'pi:glm-5.3' }), act({ inDispatch: false })));
  assert.deepEqual([j.throttled, j.harness, j.model, j.effort], [true, 'pi', 'glm-5.3', undefined]);
  // no candidate in the file: pi's default model, as the driver dispatches it
  const d = liveJob(row({ retry_cause: 'rate_limited', retry_in_sec: 5 }, face({ retryCause: 'rate_limited', retryInMs: 5000, candidate: '' }), null));
  assert.deepEqual([d.harness, d.model], ['pi', undefined]);
  // a dispatch in flight names its own candidate, not the file's; no backoff and no dispatch: none
  assert.equal(liveJob(row({}, face({ candidate: 'pi:glm-5.3' }), act())).model, 'claude-opus-5-5');
  assert.equal(liveJob(row({}, face({ candidate: 'pi:glm-5.3' }), null)).harness, undefined);
});
