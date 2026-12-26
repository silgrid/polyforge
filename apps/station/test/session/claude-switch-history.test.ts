// carries: apps/station/src/production.ts apps/station/src/station.ts apps/station/src/headless.ts packages/session/src/host.ts packages/session/src/claude-account.ts
// One conversation over several Claude Code accounts and a gateway, on the host's own code: with its pages and without.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeSignInEnv } from '@polyforge/contract/host';
import type { Sessions } from '@polyforge/session/service';
import { claudeAccounts, gateway, type ClaudeRow } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { defaultLaunch } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';
import { owner } from '../../src/services.ts';
import { claudeStation } from './claude-station.ts';

const T = { timeout: 60_000 };
/** The sign-in settings a start carries. */
const signInSettings = ({ args = [] }: ClaudeRow) => {
  const { env = {}, apiKeyHelper } = JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}');
  return { apiKeyHelper, env: Object.fromEntries(Object.entries(env).filter(([name]) => claudeSignInEnv.includes(name))) };
};
const loginAlone = { apiKeyHelper: '', env: Object.fromEntries(claudeSignInEnv.map(name => [name, ''])) };
const untouched = { apiKeyHelper: undefined, env: {} };

test('the page\'s conversation goes on under A, B and A again: one id, one history', T, async t => {
  const h = await claudeStation(t);
  const b = await h.add('B');
  const { sessionId } = await h.ok('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd: h.workspace });
  for (const [text, account] of [['one', 'default'], ['two', b], ['three', 'default']] as const) {
    await h.act({ action: 'enable', account });
    await h.ok(`/api/agent/${sessionId}`, { type: 'prompt', message: text });
    await h.until('the turn to end', () => !h.station.services.sessions.busy(sessionId));
  }
  assert.deepEqual(h.history(sessionId), [{ text: 'one', signIn: 'login of default' }, { text: 'two', signIn: 'login of B' },
    { text: 'three', signIn: 'login of default' }]);
  assert.deepEqual(h.starts().filter(row => row.kind === 'session').map(row => [row.session, row.resumed, row.configDir]),
    [[sessionId, false, null], [sessionId, true, h.dir(b)], [sessionId, true, null]]);
  const { context } = await h.ok(`/api/sessions/${sessionId}`);
  assert.deepEqual(context.messages.map(({ role, content }: { role: string; content: { text: string }[] }) => [role, content[0]!.text]), [
    ['user', 'one'], ['assistant', 'login of default: one'], ['notice', '已改用「B」'], ['user', 'two'], ['assistant', 'login of B: two'],
    ['notice', '已改用「默认账号」'], ['user', 'three'], ['assistant', 'login of default: three']]);
});

/** A chat, a ticket butler, a step and a task before and after each switch between the gateway and an account. */
async function everywhere(h: Pick<ReturnType<typeof claudeAccounts>, 'starts' | 'history' | 'settingsKept' | 'workspace' | 'dir'>, sessions: Sessions, b: string, use: (account: string) => Promise<unknown>) {
  const at = { harness: 'claude' as const, cwd: h.workspace };
  const ids = [
    await sessions.start(owner, at),
    await sessions.start(owner, { ...at, profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } }, butler: { cell: 'c', project: 'p', wi: 'w', generation: 1 } }),
    await sessions.start(owner, { ...at, profile: { kind: 'step', env: { PF_STEP: 'build' } } }),
  ].map(({ id }) => id);
  const round = async (text: string) => {
    for (const id of ids) await sessions.turn(owner, { id, text });
    await sessions.tasks.run(owner, { ...at, env: { PF_TASK_ID: 'task_1' }, text, maxTokens: 100 });
  };
  await round('one');
  await use(b);
  await round('two');
  await use('gateway');
  await round('three');
  const starts = h.starts().filter(row => row.kind !== 'probe');
  const of = (id: string) => starts.filter(row => row.session === id);
  const expected = [[gateway, null, untouched], ['login of B', h.dir(b), loginAlone], [gateway, null, untouched]];
  for (const rows of [...ids.map(of), starts.filter(row => row.kind === 'task')]) {
    assert.deepEqual(rows.map(row => [row.signIn, row.configDir, signInSettings(row)]), expected, rows[0]?.kind);
    assert.ok(rows.every(row => row.dialog === '1'));
  }
  assert.equal(starts.length, 12);
  for (const id of ids) assert.deepEqual(h.history(id).map(({ text }) => text), ['one', 'two', 'three']);
  assert.ok(h.settingsKept());
}

test('to and from the gateway: chats, butlers, steps and task attempts of a host with pages', T, async t => {
  const h = await claudeStation(t);
  await everywhere(h, h.station.services.sessions, await h.add('B'), account => h.act({ action: 'enable', account }));
});

test('to and from the gateway: the same on a host without pages', T, async t => {
  const h = claudeAccounts(t, 'data/station');
  const { sessions } = headless({ ...defaultLaunch(), dataDir: join(h.root, 'data'), claudeBin: h.binary }, { home: h.home, cwd: h.workspace, env: {}, log() {} });
  later(t, () => Promise.all([...sessions.hosts.keys()].map(id => sessions.close(id))));
  await everywhere(h, sessions, await h.add('B'), h.use);
});
