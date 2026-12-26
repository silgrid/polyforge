// carries: apps/station/src/production.ts apps/station/src/station.ts apps/station/src/headless.ts packages/session/src/host.ts packages/session/src/agy-account.ts packages/session/src/adapters/acp.ts
// One conversation over two Antigravity accounts, on the host's own code: with its pages and without.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createPiAdapter, type Sessions } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { agyAccounts } from '../../../../test/fixtures/agy-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { defaultLaunch } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';
import { owner } from '../../src/services.ts';
import { createStation } from '../../src/station.ts';
import { agyStation, setEnv } from './claude-station.ts';

const T = { timeout: 60_000 };
const [asDefault, asB] = ['login of default', 'login of B'];

/** One conversation, made on the default account and resumed for each switch; every message came once, on the account in use. */
function assertOneConversation(h: Pick<ReturnType<typeof agyAccounts>, 'rows' | 'prompts'>) {
  const made = h.rows().filter(row => row.event === 'new');
  assert.equal(made.length, 1);
  const { session } = made[0]!;
  assert.deepEqual(h.rows().filter(row => row.event === 'resume').map(row => [row.session, row.signIn]), [[session, asB], [session, asDefault]]);
  assert.deepEqual(h.rows().filter(row => row.event === 'prompt').map(row => row.session), [session, session, session]);
  assert.deepEqual(h.prompts(), [['one', asDefault], ['two', asB], ['three', asDefault]]);
}

test('the page\'s conversation goes on under A, B and A again: one id, each message once', T, async t => {
  const h = await agyStation(t);
  const b = await h.add('B');
  const { sessionId } = await h.ok('/api/agent/new', { type: 'ensure_session', harness: 'antigravity', cwd: h.workspace });
  for (const [text, account] of [['one', 'default'], ['two', b], ['three', 'default']] as const) {
    await h.act({ action: 'enable', account });
    await h.ok(`/api/agent/${sessionId}`, { type: 'prompt', message: text });
    await h.until('the turn to end', () => !h.station.services.sessions.busy(sessionId));
  }
  assertOneConversation(h);
  const { context } = await h.ok(`/api/sessions/${sessionId}`);
  assert.deepEqual(context.messages.map(({ role, content }: { role: string; content: { text: string }[] }) => [role, content[0]!.text]), [
    ['user', 'one'], ['assistant', `${asDefault}: one`], ['notice', '已改用「B」'], ['user', 'two'], ['assistant', `${asB}: two`],
    ['notice', '已改用「默认账号」'], ['user', 'three'], ['assistant', `${asDefault}: three`]]);
});

/** The same conversation, said to the host's sessions themselves. */
async function talk(t: TestContext, h: ReturnType<typeof agyAccounts>, sessions: Sessions) {
  later(t, () => Promise.all([...sessions.hosts.keys()].map(id => sessions.close(id))));
  const b = await h.add('B');
  const { id } = await sessions.start(owner, { harness: 'antigravity', cwd: h.workspace });
  for (const [text, account] of [['one', 'default'], ['two', b], ['three', 'default']] as const) {
    await h.use(account);
    await sessions.turn(owner, { id, text });
  }
  assertOneConversation(h);
}

test('the same on a host without pages', T, async t => {
  const h = agyAccounts(t, 'data/station');
  await talk(t, h, headless({ ...defaultLaunch(), dataDir: join(h.root, 'data') },
    { home: h.home, cwd: h.workspace, env: { PF_STATION_AGY: h.binary }, log() {} }).sessions);
});

test('the same on a station given no Antigravity of its own', T, async t => {
  const h = agyAccounts(t);
  setEnv(t, { PF_STATION_AGY: h.binary });
  const pi = createPiAdapter();
  const station = createStation(readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: h.state, PF_STATION_WORKSPACE: h.workspace }), { pi, claude: pi });
  later(t, () => station.close());
  await talk(t, h, station.services.sessions);
});
