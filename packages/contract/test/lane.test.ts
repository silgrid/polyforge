import assert from 'node:assert/strict';
import { test } from 'node:test';
import { laneClient, type CallRequest } from '../src/index.ts';

test('the lane client names no workspace or project: a host has one set', async () => {
  const seen: CallRequest[] = [];
  const lanes = laneClient(async request => { seen.push(request); return { lanes: [], copies: [], versions: [], sessions: [] }; });
  await lanes.list();
  await lanes.read('note');
  await lanes.saveCopy('wf_0123456789abcdef');
  await lanes.saveCopy('wf_0123456789abcdef', { overwrite: true, ifHash: 'sha256:abc' });
  await lanes.versionContent('note', '20261224.1');
  await lanes.startFromVersion('note', '20261224.1');
  await lanes.useVersion('note', '20261224.1');
  await lanes.useVersion('note');
  await lanes.keepMine('note');
  await lanes.trial('note');
  await lanes.trialCopy('wf_0123456789abcdef');
  await lanes.ensureWorkflowSession({ id: 'wf_0123456789abcdef', harness: 'pi' });
  await lanes.workflowSessions();
  await lanes.workflowSessions({ id: 'wf_0123456789abcdef' });
  assert.deepEqual(seen.map(({ method, path }) => `${method} ${path}`), [
    'GET /api/lanes', 'GET /api/lanes/read?name=note',
    'POST /api/lanes/copies/wf_0123456789abcdef/save',
    'POST /api/lanes/copies/wf_0123456789abcdef/save',
    'GET /api/lanes/versions/content?name=note&version=20261224.1', 'POST /api/lanes/versions/start',
    'POST /api/lanes/versions/use', 'POST /api/lanes/versions/use', 'POST /api/lanes/versions/keep',
    'GET /api/lanes/trial?name=note', 'GET /api/lanes/copies/wf_0123456789abcdef/trial', 'POST /api/lanes/sessions',
    'GET /api/lanes/sessions', 'GET /api/lanes/sessions?id=wf_0123456789abcdef',
  ]);
  assert.deepEqual(seen[3]?.body, { overwrite: true, ifHash: 'sha256:abc' });
  assert.deepEqual(seen[6]?.body, { name: 'note', version: '20261224.1' });
  assert.deepEqual(seen[7]?.body, { name: 'note' });
  assert.deepEqual(seen[8]?.body, { name: 'note' });
  assert.deepEqual(seen.at(-3)?.body, { id: 'wf_0123456789abcdef', harness: 'pi' });
});
