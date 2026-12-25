import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Adapter } from '@polyforge/session/service';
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
