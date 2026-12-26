// carries: packages/session/src/harness/quota/index.ts packages/session/src/harness/account/sign-in.ts
// The quota of a harness that keeps several accounts: what a sign-in, a sign-out or a removal of one does to the others'.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { AccountEntry, QuotaMeter } from '@polyforge/contract';
import { createHarnessAccounts, type AccountProvider, type SignInReport } from '../src/harness/account/index.ts';
import type { SavedAccounts } from '../src/harness/account/saved.ts';
import { createHarnessQuota } from '../src/harness/quota/index.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 30_000 };
const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };
const used = (usedPercent: number): QuotaMeter[] => [{ type: 'limit', id: 'week', label: '每周', usedPercent }];

/** Accounts a, in use, and b, each with who is signed in to it; a query answers with that one's figure, or waits on `held`. */
async function host(t: TestContext, who: Record<string, number | undefined> = { a: 1, b: 2 }) {
  const root = await mkdtemp(join(tmpdir(), 'pf-account-quota-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  let saved: SavedAccounts = { names: { a: 'A', b: 'B' }, picked: 'a' };
  const state = { queried: [] as string[], held: {} as Record<string, Promise<void> | undefined>, report: undefined as SignInReport | undefined };
  const provider: AccountProvider = {
    name: 'Fixture',
    read: async (_signal, ids) => ids.map((id): AccountEntry => ({ id, state: who[id] === undefined ? 'signed-out' : 'signed-in', credential: 'login' })),
    signIn: report => { state.report = report; return { input: () => false, stop: () => report.ended(false) }; },
    signOut: async (_signal, id) => { who[id] = undefined; },
    several: { load: () => structuredClone(saved), save: accounts => { saved = accounts; }, create: () => {}, unpicked: async () => ({ login: true }) },
    quota: { interval: 0, async read({ id }) {
      state.queried.push(id);
      const figure = who[id]!;
      await state.held[id];
      return used(figure);
    } },
  };
  const accounts = createHarnessAccounts({ fixture: provider }, () => true);
  const quota = createHarnessQuota({ fixture: provider }, accounts, join(root, 'harness-quota.json'));
  later(t, () => Promise.all([accounts.close(), quota.close()]));
  return { state, who,
    act: (body: Record<string, unknown>) => accounts.act('fixture', 'owner', body),
    async signIn(account: string, person: number) {
      await accounts.act('fixture', 'owner', { action: 'start', account });
      who[account] = person;
      state.report!.ended(true);
    },
    refresh: () => quota.act('fixture', { action: 'refresh' }),
    shown: () => Object.fromEntries(Object.entries(quota.read('fixture').accounts).map(([id, { meters: [meter] }]) =>
      [id, meter?.type === 'limit' ? meter.usedPercent : undefined])) };
}

test('another person signed in to an account shows none of the figures before, and the other account keeps its own', T, async t => {
  const h = await host(t);
  await h.refresh();
  assert.deepEqual(h.shown(), { a: 1, b: 2 });
  await h.act({ action: 'sign-out', account: 'b' });
  assert.deepEqual(h.shown(), { a: 1 });
  await h.signIn('b', 3);
  assert.deepEqual(h.shown(), { a: 1 });
  await h.refresh();
  assert.deepEqual(h.shown(), { a: 1, b: 3 }, 'at once, though the other was asked just now');
});

test('a sign-in to the account in use and a removal drop only that one', T, async t => {
  const h = await host(t);
  await h.refresh();
  await h.signIn('a', 4);
  assert.deepEqual(h.shown(), { b: 2 });
  await h.refresh();
  await h.act({ action: 'remove', account: 'b' });
  assert.deepEqual(h.shown(), { a: 4 });
});

test('a figure that comes back after its account changed hands is not kept', T, async t => {
  const h = await host(t);
  const late = Promise.withResolvers<void>();
  h.state.held.b = late.promise;
  const before = h.refresh();
  await settle();
  assert.deepEqual(h.state.queried, ['a', 'b']);
  await h.signIn('b', 3);
  h.state.held.b = undefined;
  await h.refresh();
  late.resolve();
  await before;
  assert.deepEqual(h.shown(), { a: 1, b: 3 });
});

test('a refresh for an account signed in to while another is queried does not miss it', T, async t => {
  const h = await host(t, { a: 1 });
  const slow = Promise.withResolvers<void>();
  h.state.held.a = slow.promise;
  const first = h.refresh();
  await settle();
  await h.signIn('b', 2);
  const second = h.refresh();
  await settle();
  slow.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(h.shown(), { a: 1, b: 2 });
});
