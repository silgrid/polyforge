// carries: packages/session/src/host.ts packages/session/src/agy-account.ts packages/session/src/adapters/acp.ts
// Another Antigravity account put in use while a session runs: it goes on under it from its next message.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAntigravityAdapter, createPiAdapter, sessions } from '@polyforge/session/service';
import { agyAccounts } from '../../../test/fixtures/agy-accounts.mts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const user = { kind: 'user' };
const [asDefault, asB] = ['login of default', 'login of B'];

function host(t: TestContext) {
  const h = agyAccounts(t);
  const events: Record<string, unknown>[] = [];
  const pi = createPiAdapter();
  const service = sessions({
    state: h.state, workspace: h.workspace, adapters: { pi, claude: pi, antigravity: createAntigravityAdapter(() => h.binary, h.state) },
    publish: (_topic, kind, data) => { if (kind === 'session.row') events.push(data); },
  });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  return {
    ...h, service, events,
    async open(model?: string) {
      return (await service.start(user, { harness: 'antigravity', cwd: h.workspace, ...(model && { requested: { model: { id: model } } }) })).id;
    },
    say: (id: string, text: string) => service.turn(user, { id, text, source: 'user' }),
    /** The rows of the page, a notice by its source. */
    page: (id: string) => service.store.history(id, 100).messages.flatMap(message => {
      const { role, source, content } = message as { role: string; source?: string; content?: { text: string }[] };
      return content ? [[source ?? role, content[0]!.text]] : [];
    }),
    /** What the sessions' processes did; the accounts service's own commands left out. */
    acp: () => h.rows().flatMap(({ event, signIn, text, session, args }) => event === 'run' ? args!.at(-1) === 'acp' ? [['run', signIn]] : []
      : [[event, signIn, event === 'prompt' ? text : session]]),
  };
}

test('a running turn ends on the account it began on; the next message waits for that process to go, then resumes the conversation on the new one', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  const running = h.say(id, 'hold');
  await h.until('the prompt', () => h.prompts().length === 1);
  await h.use(b);
  h.tell('go');
  await running;
  await h.say(id, 'next');
  await h.say(id, 'again');
  await h.use('default');
  await h.say(id, 'back');
  const conversation = h.rows().find(row => row.event === 'new')!.session;
  assert.deepEqual(h.acp(), [
    ['run', asDefault], ['new', asDefault, conversation], ['prompt', asDefault, 'hold'], ['exit', asDefault, conversation],
    ['run', asB], ['resume', asB, conversation], ['prompt', asB, 'next'], ['prompt', asB, 'again'], ['exit', asB, conversation],
    ['run', asDefault], ['resume', asDefault, conversation], ['prompt', asDefault, 'back'],
  ]);
  assert.deepEqual(h.page(id), [['user', 'hold'], ['assistant', `${asDefault}: hold`], ['account', '已改用「B」'],
    ['user', 'next'], ['assistant', `${asB}: next`], ['user', 'again'], ['assistant', `${asB}: again`],
    ['account', '已改用「默认账号」'], ['user', 'back'], ['assistant', `${asDefault}: back`]]);
  assert.deepEqual(h.events.filter(event => event.type === 'prompt_error'), []);
});

test('the default account picked after nothing was changes no process', T, async t => {
  const h = host(t);
  const id = await h.open();
  await h.say(id, 'one');
  await h.use('default');
  await h.say(id, 'two');
  assert.deepEqual(h.commands(), [['acp']]);
  assert.deepEqual(h.page(id).filter(([source]) => source === 'account'), []);
});

test('an account that cannot resume the conversation: the page has agy\'s own words, and the conversation stays for the other one', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  await h.say(id, 'one');
  const mapping = join(h.service.store.runtimeDir(id), 'acp-session.json');
  assert.ok(existsSync(mapping));
  const [before, history] = [readFileSync(mapping, 'utf8'), h.page(id)];
  h.tell('refuse');
  await h.use(b);
  const words = `${asB} may not open this conversation.`;
  await assert.rejects(h.say(id, 'two'), { message: words });
  assert.deepEqual(h.events.filter(event => event.type === 'prompt_error').map(({ errorMessage }) => errorMessage), [words]);
  assert.equal(readFileSync(mapping, 'utf8'), before);
  assert.deepEqual(h.page(id).slice(0, history.length), history);
  assert.deepEqual(h.prompts(), [['one', asDefault]]);
  assert.equal(h.rows().filter(row => row.event === 'new').length, 1);
  rmSync(join(h.home, 'refuse'));
  await h.use('default');
  await h.say(id, 'three');
  assert.deepEqual(h.prompts(), [['one', asDefault], ['three', asDefault]]);
});

test('an account without the session\'s model: the page has agy\'s own words, and the message is not sent', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open('only-default');
  await h.say(id, 'one');
  await h.use(b);
  const words = `${asB} has no model only-default.`;
  await assert.rejects(h.say(id, 'two'), { message: words });
  assert.deepEqual(h.events.filter(event => event.type === 'prompt_error').map(({ errorMessage }) => errorMessage), [words]);
  assert.deepEqual(h.prompts(), [['one', asDefault]]);
});
