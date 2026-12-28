// carries: packages/session/src/harness/quota/index.ts packages/session/src/harness/account/*.ts packages/contract/src/harness-quota.ts
// The quota of every harness's accounts, driven by harnesses that exist only here and a clock the test moves.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { AccountEntry, HarnessQuota, QuotaInterval, QuotaMeter, SignInStatus } from '@polyforge/contract';
import { candidateHarnesses, harnessFacts } from '@polyforge/contract';
import { createHarnessAccounts, type AccountProvider, type SignInReport } from '../src/harness/account/index.ts';
import { createHarnessQuota, type QuotaSource } from '../src/harness/quota/index.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 30_000 };
const minute = 60_000;
const start = Date.parse('2026-12-25T08:00:00.000Z');
const at = (minutes: number) => new Date(start + minutes * minute).toISOString();
const used = (usedPercent: number): QuotaMeter[] => [{ type: 'limit', id: 'week', label: '每周', usedPercent }];

/** What was started here has run as far as it goes without the clock. */
const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };

/** A harness with a quota: `answer` is one query of it. Its queries are counted by account. */
function fixtureHarness(answer: QuotaSource['read'] = async () => used(10), interval: QuotaInterval = 60) {
  const state = { queried: [] as string[], report: undefined as SignInReport | undefined,
    accounts: [{ id: 'default', state: 'signed-in', credential: 'login' }] as AccountEntry[], answer };
  const provider: AccountProvider = {
    name: 'Fixture',
    read: async () => state.accounts,
    signIn: report => { state.report = report; return { input: () => false, stop: () => report.ended(false) }; },
    signOut: async () => { state.accounts = [{ id: 'default', state: 'signed-out' }]; },
    quota: { interval, read: (account, query) => { state.queried.push(account.id); return state.answer(account, query); } },
  };
  return { state, provider };
}

/** A clock at `start`, and hosts one after the other on one state file. */
async function clock(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-quota-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const file = join(root, 'harness-quota.json');
  return {
    file,
    async pass(minutes: number) {
      // A minute at a time: what one tick starts sets the next timer from its own end.
      for (let left = minutes * minute; left > 0; left -= minute) {
        t.mock.timers.tick(Math.min(left, minute));
        await settle();
      }
    },
    host(provider: AccountProvider) {
      const accounts = createHarnessAccounts({ fixture: provider }, () => true);
      const quota = createHarnessQuota({ fixture: provider }, accounts, file);
      const close = async () => { await Promise.all([accounts.close(), quota.close()]); };
      later(t, close);
      return { accounts, quota, close, read: () => quota.read('fixture'),
        refresh: () => quota.act('fixture', { action: 'refresh' }), every: (interval: unknown) => quota.act('fixture', { interval }),
        signIn: async () => await accounts.act('fixture', 'owner', { action: 'start' }) as SignInStatus };
    },
  };
}
const shown = ({ accounts }: HarnessQuota) => accounts.default;

test('a harness that reports a balance to an API key works with nothing but its own provider, over a restart too', T, async t => {
  const { host } = await clock(t);
  const balance: QuotaMeter[] = [{ type: 'balance', label: '余额', total: '110.00', unit: 'CNY',
    parts: [{ label: '充值', total: '100.00' }, { label: '赠送', total: '10.00' }] }];
  const { state, provider } = fixtureHarness(async () => balance, 0);
  state.accounts = [{ id: 'default', state: 'signed-in', credential: 'api-key' }];
  const first = host(provider);
  assert.deepEqual(first.read(), { supported: true, interval: 0, accounts: {} });
  const result = { status: 'ok', checkedAt: at(0), dataAt: at(0), meters: balance };
  assert.deepEqual(await first.refresh(), { supported: true, interval: 0, accounts: { default: result } });
  await first.close();
  assert.deepEqual(shown(host(provider).read()), result);
});

test('a harness that says nothing of a quota has none to query, and one without an account is not there', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider: { quota: _, ...provider } } = fixtureHarness();
  const { quota, read, refresh, every } = host(provider);
  assert.deepEqual(read(), { supported: false, interval: 0, accounts: {} });
  await assert.rejects(refresh(), { httpStatus: 400, message: /不支持查询额度/ });
  await assert.rejects(every(30), { httpStatus: 400 });
  await pass(120);
  assert.deepEqual(state.queried, []);
  for (const harness of ['elsewhere', 'toString']) {
    assert.throws(() => quota.read(harness), { httpStatus: 404 }, harness);
    await assert.rejects(quota.act(harness, { action: 'refresh' }), { httpStatus: 404 }, harness);
  }
});

test('what every harness shares names none of them', async () => {
  const names = candidateHarnesses.flatMap(id => [id, harnessFacts[id].displayName, harnessFacts[id].command]);
  const named = new RegExp(`\\b(${[...new Set(names)].join('|')}|anthropic|gemini|codex|deepseek)\\b`, 'i');
  for (const file of ['index.ts', 'command.ts']) {
    assert.doesNotMatch(await readFile(new URL(`../src/harness/quota/${file}`, import.meta.url), 'utf8'), named, file);
  }
});

test('with no page open the host queries every 60 or 30 minutes, as chosen', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { every } = host(provider);
  await pass(1);
  assert.equal(state.queried.length, 1);
  await pass(59);
  assert.equal(state.queried.length, 1);
  await pass(1);
  assert.equal(state.queried.length, 2);
  await pass(60);
  assert.equal(state.queried.length, 3);
  await every(30);
  await pass(29);
  assert.equal(state.queried.length, 3);
  await pass(1);
  assert.equal(state.queried.length, 4);
  await pass(30);
  assert.equal(state.queried.length, 5);
});

test('switched off, the host queries nothing by itself and a manual refresh still does', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { every, refresh } = host(provider);
  const { interval, nextAt } = await every(0);
  assert.deepEqual({ interval, nextAt }, { interval: 0, nextAt: undefined });
  await pass(180);
  assert.deepEqual(state.queried, []);
  assert.equal(shown(await refresh())?.status, 'ok');
});

test('the interval and the note are the provider\'s until one is chosen', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { read, every } = host({ ...provider, quota: { ...provider.quota!, note: '先看条款' } });
  assert.deepEqual(read(), { supported: true, interval: 0, note: '先看条款', accounts: {} });
  await pass(120);
  assert.deepEqual(state.queried, []);
  assert.equal((await every(60)).interval, 60);
  await assert.rejects(every(15), { httpStatus: 400 });
  await assert.rejects(every('60'), { httpStatus: 400 });
  assert.equal(read().interval, 60);
});

test('a new interval counts from the moment it is chosen and queries nothing at once', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { refresh, every } = host(provider);
  await refresh();
  await pass(50);
  assert.equal((await every(30)).nextAt, at(80));
  await pass(29);
  assert.equal(state.queried.length, 1);
  await pass(1);
  assert.equal(state.queried.length, 2);
});

test('a manual refresh moves the next query', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { refresh, every } = host(provider);
  await every(60);
  await pass(40);
  assert.equal((await refresh()).nextAt, at(100));
  await pass(59);
  assert.equal(state.queried.length, 1);
  await pass(1);
  assert.equal(state.queried.length, 2);
});

test('after a restart an overdue query runs one minute in, one not due yet at its own time', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const first = host(provider);
  await first.refresh();
  await first.close();
  await pass(20);
  const second = host(provider);
  assert.equal(second.read().nextAt, at(60));
  await pass(5);
  assert.equal(state.queried.length, 1);
  await second.close();
  await pass(100);
  const third = host(provider);
  assert.equal(third.read().nextAt, at(126));
  assert.equal(state.queried.length, 1);
  await pass(1);
  assert.equal(state.queried.length, 2);
});

test('a failed query counts for the interval like any other, over a restart too', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness(async () => { throw new Error('no answer'); });
  const first = host(provider);
  await pass(1);
  assert.deepEqual(shown(first.read()), { status: 'failed', checkedAt: at(1), meters: [] });
  await pass(30);
  assert.equal(state.queried.length, 1, 'no retry');
  await first.close();
  const { read } = host(provider);
  assert.equal(read().nextAt, at(61));
  await pass(29);
  assert.equal(state.queried.length, 1);
  await pass(1);
  assert.equal(state.queried.length, 2);
});

test('a refresh asked for while a query runs is that query', T, async t => {
  const { host } = await clock(t);
  const answer = Promise.withResolvers<QuotaMeter[]>();
  const { state, provider } = fixtureHarness(() => answer.promise);
  const { refresh } = host(provider);
  const asked = [refresh(), refresh()];
  await settle();
  asked.push(refresh());
  await settle();
  answer.resolve(used(20));
  for (const reply of await Promise.all(asked)) assert.deepEqual(shown(reply)?.meters, used(20));
  assert.equal(state.queried.length, 1);
});

test('a query is over after 30 seconds, as a failed one', T, async t => {
  const { host } = await clock(t);
  const { provider } = fixtureHarness((_account, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))));
  const { refresh } = host(provider);
  let done = false;
  const reply = refresh().finally(() => { done = true; });
  await settle();
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  assert.equal(shown(await reply)?.status, 'failed');
});

test('several accounts are queried one after the other, each with its own result', T, async t => {
  const { host } = await clock(t);
  let running = 0;
  const { state, provider } = fixtureHarness(async ({ id }) => {
    assert.equal(++running, 1);
    await turn();
    running--;
    if (id === 'b') throw new Error('no answer');
    return used(id === 'a' ? 1 : 3);
  });
  state.accounts = ['a', 'b', 'c'].map(id => ({ id, state: 'signed-in' as const }));
  state.accounts.push({ id: 'd', state: 'signed-out' });
  const { accounts } = await host(provider).refresh();
  assert.deepEqual(state.queried, ['a', 'b', 'c']);
  assert.deepEqual(Object.entries(accounts).map(([id, { status, meters }]) => [id, status, meters]),
    [['a', 'ok', used(1)], ['b', 'failed', []], ['c', 'ok', used(3)]]);
});

test('a refresh within 60 seconds of the last query answers with its result', T, async t => {
  const { host } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { refresh } = host(provider);
  const first = await refresh();
  t.mock.timers.tick(59_999);
  assert.deepEqual(await refresh(), first);
  assert.equal(state.queried.length, 1);
  t.mock.timers.tick(1);
  assert.equal(shown(await refresh())?.checkedAt, at(1));
  assert.equal(state.queried.length, 2);
});

test('a failed query keeps the last figures and their time; an account without figures drops them', T, async t => {
  const { host, pass } = await clock(t);
  const known: boolean[] = [];
  const { state, provider } = fixtureHarness(async (_account, query) => { known.push(query.known); return used(40); }, 0);
  const { refresh } = host(provider);
  await refresh();
  await pass(5);
  state.answer = async (_account, query) => { known.push(query.known); throw new Error('no answer'); };
  assert.deepEqual(shown(await refresh()), { status: 'failed', checkedAt: at(5), dataAt: at(0), meters: used(40) });
  await pass(5);
  assert.deepEqual(shown(await refresh()), { status: 'failed', checkedAt: at(10), dataAt: at(0), meters: used(40) });
  await pass(5);
  state.answer = async (_account, query) => { known.push(query.known); return undefined; };
  assert.deepEqual(shown(await refresh()), { status: 'unavailable', checkedAt: at(15), meters: [] });
  await pass(5);
  await refresh();
  assert.deepEqual(known, [false, true, true, true, false]);
});

test('an account whose state cannot be read keeps its figures as out of date and is not queried', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { refresh } = host(provider);
  state.accounts = [{ id: 'default', state: 'unknown' }];
  assert.deepEqual((await refresh()).accounts, {});
  state.accounts = [{ id: 'default', state: 'signed-in' }];
  await refresh();
  await pass(5);
  state.accounts = [{ id: 'default', state: 'unknown' }];
  assert.deepEqual(shown(await refresh()), { status: 'failed', checkedAt: at(5), dataAt: at(0), meters: used(10) });
  assert.equal(state.queried.length, 1);
});

test('a finished sign-in and a sign-out drop the figures, in the file too, and a refresh queries at once', T, async t => {
  const { host, file } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { accounts, signIn, refresh, read } = host(provider);
  await refresh();
  await signIn();
  assert.equal(shown(read())?.status, 'ok', 'a sign-in under way changes nothing yet');
  state.report!.ended(true);
  assert.deepEqual(read().accounts, {});
  assert.doesNotMatch(await readFile(file, 'utf8'), /usedPercent/);
  await refresh();
  assert.equal(state.queried.length, 2);
  // Gone with the sign-out itself, whatever the state read after it says.
  provider.signOut = async () => { state.accounts = [{ id: 'default', state: 'unknown' }]; };
  await accounts.act('fixture', 'owner', { action: 'sign-out' });
  assert.deepEqual(read().accounts, {});
  state.accounts = [{ id: 'default', state: 'signed-in' }];
  assert.equal(shown(await refresh())?.status, 'ok');
  assert.equal(state.queried.length, 3);
});

test('a new login is queried at once where the host queries by itself', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { signIn } = host(provider);
  await pass(10);
  assert.equal(state.queried.length, 1);
  await signIn();
  state.report!.ended(true);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.queried.length, 2);
});

test('a new sign-in is asked for once with the interval off', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { accounts, signIn, read } = host(provider);
  await pass(10);
  // One that is cancelled or fails, and a sign-out that leaves another account, ask for nothing.
  provider.signOut = async () => {};
  await accounts.act('fixture', 'owner', { action: 'cancel', id: (await signIn()).id });
  await signIn();
  state.report!.ended(false);
  await accounts.act('fixture', 'owner', { action: 'sign-out' });
  assert.equal(read().nextAt, undefined);
  await pass(180);
  assert.deepEqual(state.queried, []);

  const answer = Promise.withResolvers<QuotaMeter[]>();
  state.answer = () => answer.promise;
  await signIn();
  state.report!.ended(true);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(state.queried, ['default']);
  // Until it is over the host is at it, and says so.
  assert.ok(Date.parse(read().nextAt!) <= Date.now());
  assert.deepEqual(read().accounts, {});
  answer.resolve(used(10));
  await settle();
  assert.deepEqual(shown(read())?.meters, used(10));
  assert.equal(read().nextAt, undefined);
  await pass(180);
  assert.deepEqual(state.queried, ['default']);
});

test('an account found signed out loses its figures, and a refresh queries at once after it is back', T, async t => {
  const { host } = await clock(t);
  const { state, provider } = fixtureHarness(undefined, 0);
  const { accounts, refresh, read } = host(provider);
  await refresh();
  state.accounts = [{ id: 'default', state: 'signed-out' }];
  await accounts.list('fixture');
  assert.deepEqual(read().accounts, {});
  state.accounts = [{ id: 'default', state: 'signed-in' }];
  await refresh();
  assert.equal(state.queried.length, 2);
});

test('a result that comes back after its account was dropped is not kept', T, async t => {
  const { host } = await clock(t);
  let old = Promise.withResolvers<QuotaMeter[]>();
  const { state, provider } = fixtureHarness(() => old.promise, 0);
  const { accounts, signIn, refresh, read } = host(provider);
  // A new login while the query of the old one runs: the next refresh is a query of its own.
  const before = refresh();
  await settle();
  await signIn();
  state.report!.ended(true);
  state.answer = async () => used(5);
  assert.deepEqual(shown(await refresh())?.meters, used(5));
  old.resolve(used(90));
  await before;
  assert.deepEqual(shown(read())?.meters, used(5));
  // The same when the account is only seen signed out meanwhile.
  t.mock.timers.tick(minute);
  old = Promise.withResolvers();
  state.answer = () => old.promise;
  const second = refresh();
  await settle();
  state.accounts = [{ id: 'default', state: 'signed-out' }];
  await accounts.list('fixture');
  old.resolve(used(90));
  await second;
  assert.deepEqual(read().accounts, {});
});

test('a shutdown ends the query under way', T, async t => {
  const { host } = await clock(t);
  let stopped = 0;
  const { provider } = fixtureHarness((_account, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => { stopped++; reject(new Error('stopped')); })));
  const { refresh, close, read } = host(provider);
  const running = refresh();
  await settle();
  const closed = close();
  await settle();
  assert.equal(stopped, 1);
  await Promise.all([closed, running]);
  assert.deepEqual(read().accounts, {});
});

test('after a shutdown the next query by itself never comes', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { close, read } = host(provider);
  await pass(1);
  const last = structuredClone(read());
  assert.equal(shown(last)?.status, 'ok');
  await close();
  await pass(180);
  // One that came would find the accounts closed too, and mark the figures out of date.
  assert.deepEqual(read(), last);
  assert.equal(state.queried.length, 1);
});

test('a clock set back stops neither the host\'s own queries nor a refresh, over a restart too', T, async t => {
  const { host, pass } = await clock(t);
  const { state, provider } = fixtureHarness();
  const first = host(provider);
  await first.refresh();
  const day = 24 * 60;
  t.mock.timers.setTime(start - day * minute);
  const answer = await first.refresh();
  assert.equal(state.queried.length, 2);
  assert.deepEqual([shown(answer)?.checkedAt, answer.nextAt], [at(-day), at(60 - day)]);
  await pass(60);
  assert.equal(state.queried.length, 3);
  await first.close();
  t.mock.timers.setTime(start - 2 * day * minute);
  const second = host(provider);
  assert.equal(second.read().nextAt, at(1 - 2 * day));
  await pass(1);
  assert.equal(state.queried.length, 4);
});

test('a sign-in that ends after the shutdown starts no query', T, async t => {
  const { host, pass, file } = await clock(t);
  let stopped = 0;
  const { state, provider } = fixtureHarness((_account, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => { stopped++; reject(new Error('stopped')); })));
  const { signIn, close, refresh, quota } = host(provider);
  await signIn();
  const running = refresh();
  await settle();
  const closed = close();
  state.report!.ended(true);
  await closed;
  await running;
  assert.equal(stopped, 1);
  assert.deepEqual(quota.read('fixture').accounts, {});
  await assert.rejects(refresh(), { httpStatus: 503 });
  await pass(180);
  assert.equal(state.queried.length, 1);
  assert.doesNotMatch(await readFile(file, 'utf8'), /checkedAt|since/);
});

test('the interval and the results are there after a restart, in a file of the owner\'s alone', T, async t => {
  const { host, file } = await clock(t);
  const { provider } = fixtureHarness();
  const first = host(provider);
  await first.every(30);
  const { interval, accounts } = await first.refresh();
  await first.close();
  const second = host(provider).read();
  assert.deepEqual({ interval: second.interval, accounts: second.accounts }, { interval, accounts });
  assert.equal(interval, 30);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('a request that is no refresh and no interval is refused', T, async t => {
  const { host } = await clock(t);
  const { state, provider } = fixtureHarness();
  const { quota } = host(provider);
  for (const body of [{}, { action: 'start' }, { action: 'refresh', interval: 30 }, { interval: 30, extra: 1 }, { extra: 1 }]) {
    await assert.rejects(quota.act('fixture', body), { httpStatus: 400 }, JSON.stringify(body));
  }
  assert.deepEqual(state.queried, []);
});
