import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LANE_FORMAT, laneClient, type CallRequest, type LaneMetric, type LaneStep } from '../src/index.ts';

test('lane steps carry an optional summary-column metric', () => {
  const metrics: LaneMetric[] = ['review', 'fixup', 'verification'];
  const steps: LaneStep[] = metrics.map(metric => ({ id: metric, run: 'session', metric }));
  const plain: LaneStep = { id: 'plain', run: 'session' };
  assert.equal(LANE_FORMAT, 1);
  assert.deepEqual(steps.map(step => step.metric), metrics);
  assert.equal(plain.metric, undefined);
});

test('the lane client names no workspace or project: a host has one set', async () => {
  const seen: CallRequest[] = [];
  const lanes = laneClient(async request => { seen.push(request); return { lanes: [], copies: [], versions: [], sessions: [] }; });
  await lanes.list();
  await lanes.read('note');
  await lanes.saveCopy('wf_0123456789abcdef');
  await lanes.versionContent('note', '20261224.1');
  await lanes.startFromVersion('note', '20261224.1');
  await lanes.ensureWorkflowSession({ id: 'wf_0123456789abcdef', harness: 'pi' });
  await lanes.workflowSessions();
  await lanes.workflowSessions({ id: 'wf_0123456789abcdef' });
  assert.deepEqual(seen.map(({ method, path }) => `${method} ${path}`), [
    'GET /api/lanes', 'GET /api/lanes/read?name=note', 'POST /api/lanes/copies/wf_0123456789abcdef/save',
    'GET /api/lanes/versions/content?name=note&version=20261224.1', 'POST /api/lanes/versions/start', 'POST /api/lanes/sessions',
    'GET /api/lanes/sessions', 'GET /api/lanes/sessions?id=wf_0123456789abcdef',
  ]);
  assert.deepEqual(seen.at(-3)?.body, { id: 'wf_0123456789abcdef', harness: 'pi' });
});
