// carries: packages/session/src/agy-account.ts packages/session/src/harness/antigravity.ts packages/session/src/harness/account/antigravity.ts packages/session/src/harness/quota/antigravity.ts packages/session/src/adapters/acp.ts
// The arguments of every Antigravity command the host runs, by the account it runs on.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SignInStatus } from '@polyforge/contract';
import { agyAccount } from '../src/agy-account.ts';
import { createAntigravityAdapter } from '../src/harness/antigravity.ts';
import { agyAccounts } from '../../../test/fixtures/agy-accounts.mts';

const T = { timeout: 60_000 };

function host(t: TestContext) {
  const h = agyAccounts(t);
  const adapter = createAntigravityAdapter(() => h.binary, h.state);
  let runs = 0;
  return {
    ...h, adapter,
    /** Starts one as a session, the butler's or a step's, and closes it; its key. */
    async run(over: { env?: Record<string, string>; dispatch?: { kind: 'step'; env: Record<string, string>; access: { network: 'open' } } } = {}) {
      const runtime = await adapter.start({ id: 'agy', cwd: h.workspace, stateDir: join(h.root, `run-${++runs}`), access: undefined, onEvent() {}, onExit() {}, ...over });
      await runtime.close();
      return runtime.account;
    },
    /** Reads the models, and waits for the end of the conversation that made. */
    async models() {
      const cleaned = () => h.commands().filter(args => args.includes('conversations')).length;
      const before = cleaned();
      const catalog = await adapter.catalog!(h.workspace);
      await h.until('the cleanup', () => cleaned() > before);
      return catalog?.models[0]?.name;
    },
  };
}
const step = { dispatch: { kind: 'step', env: { PF_STEP: 'build' }, access: { network: 'open' } } } as const;
const butler = { env: { PF_ACTOR: 'butler' } };

/** What the host runs for one account, in order: a session, the butler, a step, the models, the login, the quota, the sign-out. */
async function everyCommand(h: ReturnType<typeof host>, account?: string) {
  const from = h.rows().length;
  const keys = [await h.run(), await h.run(butler), await h.run(step)];
  await h.models();
  const { id } = await h.act({ action: 'start', ...(account && { account }) }) as unknown as SignInStatus;
  const status = () => h.accounts.signIn('antigravity', 'owner', id);
  await h.until('the link', () => status().input === true);
  await h.accounts.act('antigravity', 'owner', { action: 'input', id, input: 'code' });
  await h.until('the sign-in', () => status().state === 'done');
  await h.quota.read({ id: account ?? 'default', state: 'signed-in' }, { signal: new AbortController().signal, known: false });
  const rows = h.rows().slice(from);
  const conversation = rows.filter(row => row.event === 'new').at(-1)!.session!;
  return { keys, runs: rows.filter(row => row.event === 'run'), conversation };
}
const expected = (conversation: string) =>
  [['acp'], ['acp'], ['acp'], ['acp'], ['conversations', 'clean', '--yes', conversation], ['login', '--no-browser'], ['usage', '--json']];
const isStatus = (args: string[] | undefined) => args!.at(-1) === '--status';

for (const picked of [false, true]) {
  test(`with ${picked ? 'the default account picked' : 'nothing picked'} no command has another argument than without accounts`, T, async t => {
    const h = host(t);
    if (picked) await h.use('default');
    const { keys, runs, conversation } = await everyCommand(h);
    assert.deepEqual(keys, ['default', 'default', 'default']);
    assert.deepEqual(runs.map(({ args }) => args).filter(args => !isStatus(args)), expected(conversation));
    assert.deepEqual([runs[1]!.actor, runs[2]!.step], ['butler', 'build']);
    await h.act({ action: 'sign-out' });
    assert.deepEqual(h.commands().at(-1), ['logout']);
    for (const { args } of h.rows()) if (args && isStatus(args)) assert.deepEqual(args, ['login', '--status']);
    assert.equal(agyAccount(h.state).key, 'default');
  });
}

test('with another account in use every command names its directory, before the subcommand', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use(b);
  const own = ['--app_data_dir', `polyforge-${b}`];
  const { keys, runs, conversation } = await everyCommand(h, b);
  assert.deepEqual(keys, [b, b, b]);
  assert.deepEqual(runs.map(({ args }) => args).filter(args => !isStatus(args)), expected(conversation).map(args => [...own, ...args]));
  assert.deepEqual([runs[1]!.actor, runs[2]!.step], ['butler', 'build']);
  const from = h.rows().length;
  await h.accounts.list('antigravity');
  assert.deepEqual(h.rows().slice(from).map(({ args }) => args!.join(' ')).sort(), [`${own.join(' ')} login --status`, 'login --status']);
  await h.use('default');
  await h.act({ action: 'sign-out', account: b });
  assert.deepEqual(h.commands().at(-1), [...own, 'logout']);
  assert.equal(await h.run(), 'default');
});

test('an account switched while the models are read: the conversation that made is cleaned where it was made', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use(b);
  h.tell('hold-new');
  const reading = h.models();
  await h.until('the conversation', () => h.rows().some(row => row.event === 'new'));
  await h.use('default');
  h.tell('go');
  assert.equal(await reading, 'login of B');
  const { session } = h.rows().find(row => row.event === 'new')!;
  assert.deepEqual(h.commands(), [['acp'], ['conversations', 'clean', '--yes', session]].map(args => ['--app_data_dir', `polyforge-${b}`, ...args]));
  assert.equal(await h.models(), 'login of default');
});
