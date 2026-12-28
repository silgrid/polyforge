// carries: packages/settings/src/session-sharing.ts apps/station/src/settings/settings-service.ts apps/station/src/services.ts packages/session/src/service/sharing.ts
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPublicSessions, savePublicSessions } from '@polyforge/settings/host';
import { sharingHost } from '../sharing-host.ts';

const T = { timeout: 60_000 }, soon = { timeout: 20_000 };

test('the host switch is kept in a file of its own: public without one, private when it cannot be read', T, async t => {
  const host = await sharingHost(t);
  const file = join(host.state, 'session-sharing.json');
  const { page } = await host.start();
  const before = readFileSync(host.config, 'utf8');
  const shown = async () => (await page('GET', '/api/settings')).body.publicSessions;
  assert.deepEqual([existsSync(file), await shown()], [false, true]);

  const save = (body: object) => page('POST', '/api/settings/config', { kind: 'session-sharing', ...body });
  assert.deepEqual(await save({ public: false }), { status: 200, body: { kind: 'session-sharing' } });
  assert.deepEqual([JSON.parse(readFileSync(file, 'utf8')), await shown()], [{ public: false }, false]);
  assert.equal((await save({ public: 'yes' })).status, 400);
  assert.equal((await save({ public: true })).status, 200);
  assert.equal(await shown(), true);
  assert.equal(readFileSync(host.config, 'utf8'), before);

  for (const broken of ['{', '[]', '{}', '{"public":"yes"}']) {
    writeFileSync(file, broken);
    assert.equal(readPublicSessions(host.state), false, broken);
  }
  savePublicSessions(host.state, true);
  assert.equal(readPublicSessions(host.state), true);
});

test('the switch tells AIHub at once, for the sessions that follow the host alone', T, async t => {
  const host = await sharingHost(t);
  const { page, services } = await host.start();
  const { store } = services.sessions;
  const [follows, own, archived] = [0, 1, 2].map(() => store.create('pi', host.workspace).id) as [string, string, string];
  for (const id of [follows, own, archived]) store.update(store.sessions.get(id)!, { firstMessage: '帮我看看' });
  store.stage('pi', host.workspace, undefined, undefined, 'step').publish();
  store.create('pi', host.workspace, undefined, { kind: 'workflow', workflow: { id: 'wf_0123456789abcdef' } });
  assert.equal((await page('PATCH', `/api/sessions/${own}`, { public: false })).body.public, undefined);
  assert.equal((await page('PATCH', `/api/sessions/${archived}`, { archived: true })).status, 200);
  const last = () => Object.fromEntries(host.reports().at(-1)?.agents?.map(row => [row.id, row.public === true]) ?? []);
  await t.waitFor(() => assert.deepEqual(last(), { [follows]: true, [own]: false }), soon);

  const again = t.mock.method(services.office, 'sessionsChanged');
  for (const shared of [false, true]) {
    assert.equal((await page('POST', '/api/settings/config', { kind: 'session-sharing', public: shared })).status, 200);
    await t.waitFor(() => assert.deepEqual(last(), { [follows]: shared, [own]: false }), soon);
  }
  assert.equal(again.mock.callCount(), 2);
  const { sessions } = (await page<{ sessions: { id: string; public?: boolean }[] }>('GET', '/api/sessions')).body;
  assert.deepEqual(sessions.filter(row => row.public).map(row => row.id).sort(), [follows, archived].sort());
});
