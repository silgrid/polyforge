// carries: apps/station/src/faces/local.ts packages/messaging/src/notices.ts packages/contract/src/ops/http.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SystemNotices } from '@polyforge/contract';
import { createMailbox, type Message } from '@polyforge/messaging';
import { createNotices } from '@polyforge/messaging/host';
import { localPages } from '../../src/faces/local.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';

const box = 'user:owner@localhost', waiting = 'ready-wait:red:wi_1:2026-12-30T00:00:00.000Z';

async function fixture(t: TestContext, kind: 'user' | 'device') {
  const state = mkdtempSync(join(tmpdir(), 'notice-pages-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const mailbox = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => undefined, admitMail: () => ({ outcome: 'accepted' }) });
  const row: Message = { id: waiting, from: box, to: box, text: '没跑起来', at: new Date().toISOString(), read: false, status: 'delivered', source: 'system', notice: true,
    hub: 'red', project: 'demo', ref: { wi: 'wi_1' }, slug: 'demo#7', reason: '没有名额' };
  await mailbox.ingest(row);
  await mailbox.ingest({ ...row, id: 'unsent:msg_1', from: 'session:1faf1898-ea66-41bb-8a09-6fa48381bdee', text: '密码是 1234', at: new Date(0).toISOString(), hub: undefined, reason: '起不来', sent: { at: new Date(0).toISOString(), to: 'user:usr_2@aihub' } });
  await mailbox.ingest({ ...row, id: 'letter-1', notice: undefined, source: 'agent', from: 'session:1faf1898-ea66-41bb-8a09-6fa48381bdee', text: '一封普通的信' });
  const { raw } = await serveRoute(t, signedIn(localPages({ notices: createNotices({ mailbox, session: () => undefined }) } as unknown as Parameters<typeof localPages>[0]), kind));
  const list = async () => ((await raw('/api/notices')).body as SystemNotices).notices;
  return { mailbox, raw, list, read: async (id: string) => (await raw(`/api/notices/${encodeURIComponent(id)}/read`, { method: 'POST' })).status };
}

for (const kind of ['user', 'device'] as const) {
  test(`the ${kind === 'user' ? 'owner' : 'paired phone'} lists the notices and marks one read, and no letter that is not a notice; one taken back is gone`, { timeout: 20_000 }, async t => {
    const { mailbox, list, read } = await fixture(t, kind);
    assert.deepEqual((await list())[1]!.letter!.text, kind === 'user' ? '密码是 1234' : undefined);
    mailbox.retract('unsent:msg_1');
    assert.deepEqual((await list()).map(({ id, read, title, reason, place }) => ({ id, read, title, reason, place })),
      [{ id: waiting, read: false, title: 'demo#7 没跑起来', reason: '没有名额', place: { profile: 'red', project: 'demo', wi: 'wi_1', slug: 'demo#7' } }]);
    assert.equal(await read('letter-1'), 404);
    assert.equal((await mailbox.local({ kind: 'user' }).inbox()).find(row => row.id === 'letter-1')!.read, false);
    assert.equal(await read(waiting), 200);
    assert.equal((await list())[0]!.read, true);
    mailbox.retract(waiting);
    assert.deepEqual(await list(), []);
  });
}
