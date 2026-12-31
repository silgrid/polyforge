import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Adapter } from '@polyforge/session/host';
import { owner, stationServices } from '../src/services.ts';

test('station assembles a local directory without a Hub connection', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-directory-'));
  const adapter: Adapter = {
    available: async () => true,
    async start() {
      return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
    },
  };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const { store } = station.sessions;
  store.update(store.sessions.get(session.id)!, { firstMessage: '帮我看看' });
  t.after(async () => {
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  const listed = station.directory.list(owner);
  assert.deepEqual(listed.map(member => [member.address, member.role, member.scope.wi]), [
    [`agent:${session.id}@localhost`, 'session', undefined],
  ]);
  const resolved = station.directory.resolve(owner, `agent:${session.id.slice(0, 8)}@localhost`);
  assert.equal(resolved.kind, 'unique');
});

test('a list of sessions asks once for each directory', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-directory-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, start: async () => assert.fail('nothing starts') };
  const asked: string[] = [];
  const workspaces = {
    of: (cwd: string) => { asked.push('of'); return cwd; },
    deletedAt: () => { asked.push('deleted'); return undefined; },
    disabledAt: () => { asked.push('disabled'); return false; },
    protectedPath: () => false, pairs: () => [],
  };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter }, workspaces } as unknown as Parameters<typeof stationServices>[0]);
  const { store } = station.sessions;
  for (let i = 0; i < 3; i++) store.update(store.create('pi', state), { firstMessage: '帮我看看' });
  asked.length = 0;
  assert.deepEqual(station.directory.list(owner).map(member => member.workspace), [state, state, state]);
  assert.deepEqual(asked.sort(), ['deleted', 'disabled', 'of']);
  asked.length = 0;
  assert.deepEqual(station.sessions.rows(owner).sessions.map(row => row.workspace), [state, state, state]);
  assert.deepEqual(asked.sort(), ['deleted', 'of']);
});

test('a host starts on the sessions an older one started and left public, and closes them', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-directory-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, start: async () => assert.fail('nothing starts') };
  const open = () => stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } }).sessions.store;
  const store = open(), { id } = store.create('pi', state);
  store.update(store.sessions.get(id)!, { startedBy: 'starter', public: true });
  rmSync(join(state, 'started-private'));
  assert.equal(open().sessions.get(id)!.public, false);
  assert.equal(existsSync(join(state, 'started-private')), true);
});
