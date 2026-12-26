// carries: packages/session/src/host.ts packages/session/src/claude-account.ts packages/session/src/adapters/claude.ts packages/session/src/task/dispatch.ts
// Another Claude Code account put in use while sessions, steps and tasks run: each goes on under it from its next message.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeSignInEnv } from '@polyforge/contract/host';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/service';
import { TokenRegistry } from '@polyforge/identity';
import { parseCandidate } from '../src/harness/index.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';
import { ExecRunner } from '../src/task/dispatch.ts';
import { claudeAccounts, gateway, type ClaudeRow } from '../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const user = { kind: 'user' };
const [asDefault, asB, asC] = ['login of default', 'login of B', 'login of C'];
const settingsOf = ({ args = [] }: ClaudeRow) => {
  assert.ok(args.filter(arg => arg === '--settings').length <= 1, 'Claude Code reads one --settings');
  return args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : {};
};

function host(t: TestContext) {
  const h = claudeAccounts(t);
  const events: Record<string, unknown>[] = [];
  const service = sessions({
    state: h.state, workspace: h.workspace,
    adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => h.binary, h.state) },
    publish: (_topic, kind, data) => { if (kind === 'session.row') events.push(data); },
  });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  return {
    ...h, service, events,
    async open(profile?: { kind: 'step'; env: Record<string, string> }) {
      const { id } = await service.start(user, { harness: 'claude', cwd: h.workspace, ...(profile && { profile }) });
      return id;
    },
    say: (id: string, text: string) => service.turn(user, { id, text, source: 'user' }),
    /** The rows of the page, a notice by its source. */
    page: (id: string) => service.store.history(id, 100).messages.flatMap(message => {
      const { role, source, content } = message as { role: string; source?: string; content?: { text: string }[] };
      return content ? [[source ?? role, content[0]!.text]] : [];
    }),
    errors: () => events.filter(event => event.type === 'prompt_error'),
  };
}

test('a running turn ends on the account it began on; the next message waits for that process to go, then resumes on the new one', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  const id = await h.open();
  const running = h.say(id, 'hold');
  await h.until('the prompt', () => h.prompts().length === 1);
  await h.use(b);
  h.tell('go');
  await running;
  await h.say(id, 'next');
  await h.say(id, 'again');
  assert.deepEqual(h.rows().filter(row => row.kind !== 'probe').map(({ event, signIn, text }) => [event, signIn, ...(text ? [text] : [])]), [
    ['start', asDefault], ['prompt', asDefault, 'hold'], ['exit', asDefault],
    ['start', asB], ['prompt', asB, 'next'], ['prompt', asB, 'again'],
  ]);
  const [first, second] = h.starts();
  assert.deepEqual([first!.session, second!.session, second!.resumed], [id, id, true]);
  assert.deepEqual([first!.configDir, second!.configDir], [null, h.dir(b)]);
  assert.deepEqual([first!.dialog, second!.dialog], ['1', '1']);
  const mcp = `--mcp-config=${join(h.home, '.claude.json')}`;
  assert.deepEqual([first!.args!.includes(mcp), second!.args!.includes(mcp)], [false, true]);
  assert.deepEqual(h.page(id), [['user', 'hold'], ['assistant', `${asDefault}: hold`], ['account', '已改用「B」'],
    ['user', 'next'], ['assistant', `${asB}: next`], ['user', 'again'], ['assistant', `${asB}: again`]]);
  assert.deepEqual(h.errors(), []);
});

test('of several picks the last counts, back to the one it runs on changes nothing, and a session nobody writes to starts nothing', T, async t => {
  const h = host(t);
  const b = await h.add('B'), c = await h.add('C');
  const id = await h.open(), idle = await h.open();
  await h.say(id, 'one');
  for (const account of [b, 'default', c]) await h.use(account);
  assert.equal(h.starts().length, 2);
  await h.say(id, 'two');
  for (const account of [b, c]) await h.use(account);
  await h.say(id, 'three');
  assert.deepEqual(h.prompts(), [['one', gateway], ['two', asC], ['three', asC]]);
  assert.equal(h.starts().filter(row => row.session === idle).length, 1);
  assert.deepEqual(h.page(id).filter(([role]) => role === 'account'), [['account', '已改用「C」']]);
});

test('the gateway\'s settings are left alone and put aside for an account only, inside the one --settings', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  await h.say(id, 'one');
  await h.use(b);
  await h.say(id, 'two');
  await h.use('gateway');
  await h.say(id, 'three');
  assert.deepEqual(h.prompts(), [['one', gateway], ['two', asB], ['three', gateway]]);
  const [before, account, after] = h.starts();
  const depth = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' };
  assert.deepEqual([before, account, after].map(row => settingsOf(row!)), [{ env: depth },
    { apiKeyHelper: '', env: { ...depth, ...Object.fromEntries(claudeSignInEnv.map(name => [name, ''])) } }, { env: depth }]);
  assert.equal(after!.configDir, null);
  assert.ok(h.settingsKept());
  assert.deepEqual(h.page(id).filter(([role]) => role === 'account'), [['account', '已改用「B」'], ['account', '已改用「公司网关」']]);
});

test('a message sent while background work runs stays on the old account and says why; the one after its end goes to the new', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  const id = await h.open();
  await h.say(id, 'background');
  await h.use(b);
  await h.say(id, 'meanwhile');
  h.tell('bg-end');
  await h.until('the end of the background work', () => !h.service.hosts.get(id)!.backgroundRunning);
  await h.say(id, 'after');
  assert.deepEqual(h.prompts(), [['background', asDefault], ['meanwhile', asDefault], ['after', asB]]);
  assert.deepEqual(h.page(id).filter(([role]) => role !== 'assistant'), [['user', 'background'], ['account', '后台任务还在跑，这条先用原来的账号'],
    ['user', 'meanwhile'], ['account', '已改用「B」'], ['user', 'after']]);
  assert.deepEqual(h.errors(), []);
});

test('while the old process goes, a deletion is refused and leaves the session usable; a stop of the host starts nothing', T, async t => {
  for (const stop of [false, true]) await t.test(stop ? 'stop' : 'delete', async t => {
    const h = host(t);
    const b = await h.add('B');
    await h.use('default');
    const id = await h.open();
    await h.say(id, 'one');
    await h.use(b);
    h.tell('slow');
    const next = h.service.admit({ id, text: 'two', source: 'user' });
    assert.ok(!(next instanceof Promise) && next.outcome === 'accepted');
    const { submitted, done } = next.turn;
    await h.until('the old process to be closing', () => h.rows().some(row => row.event === 'closing'));
    if (stop) await h.service.close(id);
    else await assert.rejects(h.service.erase(user, { id, removeWorktrees: false }), { httpStatus: 409 });
    h.tell('gone');
    if (stop) {
      // Settled only once the prompt is given up: no start comes after it.
      await assert.rejects(submitted, { httpStatus: 409 });
      assert.equal(h.starts().length, 1);
    } else {
      await done;
      await h.until('the session to be free', () => !h.service.busy(id));
      await h.say(id, 'three');
      assert.deepEqual(h.prompts(), [['one', asDefault], ['two', asB], ['three', asB]]);
    }
  });
});

test('a step woken again resumes its session on the account in use, without the user\'s MCP servers; that is no crash', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use('default');
  const id = await h.open({ kind: 'step', env: { PF_STEP: 'build' } });
  await h.say(id, 'one');
  await h.use(b);
  await h.say(id, 'two');
  assert.deepEqual(h.starts().map(({ kind, signIn, session, resumed, dialog }) => [kind, signIn, session, resumed, dialog]),
    [['step', asDefault, id, false, '1'], ['step', asB, id, true, '1']]);
  assert.deepEqual(h.prompts(), [['one', asDefault], ['two', asB]]);
  assert.ok(h.starts().every(({ args }) => !args!.some(arg => arg.startsWith('--mcp-config'))));
  assert.equal(settingsOf(h.starts()[1]!).enabledPlugins['cc-plugin-agents-md@builtin'], false);
  assert.ok(h.service.hosts.has(id));
});

for (const [which, key] of [['a harness of one account', undefined], ['the account it runs on', 'a']] as const) {
  test(`with ${which} a live runtime has the prompt before its start returns, so a letter right behind it finds the turn begun`, T, async t => {
    const h = claudeAccounts(t);
    const store = new SessionStore(h.state);
    const prompts: string[] = [];
    const session = new SessionHost(store, store.create('claude', h.workspace), {
      ...(key && { account: () => ({ key, name: 'A' }) }),
      available: async () => true,
      start: async () => ({ ...(key && { account: key }), async prompt(text) { prompts.push(text); }, async abort() {}, close() {} }),
    }, h.workspace);
    later(t, () => session.close());
    await session.resume();
    void session.prompt('one');
    assert.deepEqual(prompts, ['one']);
  });
}

test('every attempt of a task takes the account in use then', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const runner = new ExecRunner({ piBin: '', claudeBin: () => h.binary, claudeConfigDir: '', state: h.state, piAgentDir: '', daemonID: 'd',
    socketPath: '', hub: 'default', tokens: new TokenRegistry() });
  for (const [attempt, account] of ['default', b, 'gateway'].entries()) {
    await h.use(account);
    const { err } = await runner.run(new AbortController().signal, { candidate: parseCandidate('claude:m'), prompt: `attempt ${attempt}`, maxTokens: 100,
      workDir: h.workspace, taskID: 'task_1', workItem: '', attempt, scratchTaskDir: '', scratchRawDir: '', limits: {} });
    assert.equal(err, null);
    await h.service.tasks.run(user, { harness: 'claude', cwd: h.workspace, env: {}, text: `task ${attempt}`, maxTokens: 100 });
  }
  assert.deepEqual(h.prompts(), [asDefault, asB, gateway].flatMap((signIn, at) => [[`attempt ${at}`, signIn], [`task ${at}`, signIn]]));
  assert.ok(h.starts().every(row => row.kind === 'task' && row.dialog === '1' && !row.args!.some(arg => arg.startsWith('--mcp-config'))));
  h.starts().forEach(settingsOf);
});

test('the models and commands read on one account are read again on another', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  const read = async () => {
    const live = h.service.hosts.get(id)!;
    const { catalog } = await live.harnessOptions(true, () => {}) as { catalog?: { models: { name: string }[] } };
    return [catalog?.models[0]?.name, (await live.commands(() => {})).commands.find(({ name }) => name === 'review')?.description];
  };
  assert.deepEqual(await read(), [gateway, gateway]);
  await read();
  await h.use(b);
  assert.deepEqual(await read(), [asB, asB]);
  assert.equal(h.starts().filter(row => row.kind === 'probe').length, 4);
});

test('a model the account does not have is said so in the history, and no other is taken', T, async t => {
  const h = host(t);
  const id = await h.open();
  await h.say(id, 'no model').catch(() => {});
  const [role, text] = h.page(id).at(-1)!;
  assert.equal(role, 'error');
  assert.match(text!, /^这个模型在当前账号不可用，请改模型\nThere's an issue/);
  assert.equal(h.starts().length, 1);
});
