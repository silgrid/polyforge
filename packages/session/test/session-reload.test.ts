// carries: packages/session/src/host*.ts packages/session/src/adapters/claude.ts packages/session/src/adapters/types.ts packages/session/src/claude-account.ts
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PfError } from '@polyforge/kernel';
import { createClaudeAdapter, createPiAdapter, sessions } from '@polyforge/session/host';
import { claudeAccounts } from '../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../test/fixtures/teardown.ts';

const T = { timeout: 60_000 };
const user = { kind: 'user' };
const server = (name: string, status: string, tools = 0) => ({ name, status, tools: Array.from({ length: tools }, (_, at) => ({ name: `tool-${at}` })),
  scope: 'user', config: { url: 'https://S-HOST.example.test', headers: { Authorization: 'S-HEADER' } }, ...(status === 'failed' && { error: 'S-ERROR' }) });

function host(t: TestContext) {
  const h = claudeAccounts(t);
  const events: Record<string, unknown>[] = [];
  const service = sessions({
    state: h.state, workspace: h.workspace,
    adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => h.binary, h.state) },
    publish: (_topic, kind, data) => { if (kind === 'session.row') events.push(data); },
  });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const said = (id: string) => service.store.history(id, 100).messages.flatMap(message => {
    const { role, source, content } = message as { role: string; source?: string; content?: { text: string }[] };
    return content ? [[source ?? role, content[0]!.text]] : [];
  });
  const notes = (id: string) => said(id).filter(([role]) => role === 'account').map(([, text]) => text);
  return {
    ...h, service, events, said, notes,
    open: async () => (await service.start(user, { harness: 'claude', cwd: h.workspace })).id,
    say: (id: string, text: string) => service.turn(user, { id, text, source: 'user' }),
    reload: (id: string) => service.hostFor(service.store.sessions.get(id)!).reload(() => {}),
    note: (id: string, count = 1) => h.until(`note ${count}`, () => notes(id).length >= count),
    order: () => h.rows().filter(row => ['start', 'prompt', 'exit'].includes(row.event)).map(({ event, resumed, text }) => [event, ...(event === 'start' ? [resumed] : text ? [text] : [])]),
  };
}

test("reload restarts the session's process: the old one is gone first, the conversation goes on, and one line names the MCP servers", T, async t => {
  const h = host(t);
  h.mcp([server('docs', 'connected', 3), server('jira', 'needs-auth'), server('old', 'disabled'), server('files', 'connected', 5), server('db', 'failed')]);
  const id = await h.open();
  await h.say(id, 'one');
  await h.reload(id);
  await h.note(id);
  await h.say(id, 'two');
  assert.deepEqual(h.order(), [['start', false], ['prompt', 'one'], ['exit'], ['start', true], ['prompt', 'two']]);
  assert.deepEqual(h.starts().map(row => row.session), [id, id]);
  assert.deepEqual(h.said(id).map(([role]) => role), ['user', 'assistant', 'account', 'user', 'assistant']);
  assert.deepEqual(h.notes(id), ['已重新加载插件和 MCP：docs 3 个工具，files 5 个工具。要登录：jira，在终端运行 claude mcp login --no-browser jira ，登录好再加载一次。没连上：db。']);
  assert.equal(h.events.filter(event => JSON.stringify(event).includes('已重新加载')).length, 1);
  for (const kept of [JSON.stringify(h.events), readFileSync(join(h.state, 'sessions', id, 'history.jsonl'), 'utf8')]) assert.doesNotMatch(kept, /S-|tool-0/);
});

test('a running turn, a question and background work each refuse the reload with why, and the process stays', T, async t => {
  const h = host(t);
  const refused = async (id: string, reason: string, text: string) => {
    const before = h.starts().length;
    await assert.rejects(h.reload(id), error => {
      assert.ok(error instanceof PfError);
      assert.deepEqual([error.httpStatus, error.detail, error.extra!.toJSON()], [409, text, { accepted: false, reason }]);
      return true;
    });
    assert.equal(h.starts().length, before);
    assert.equal(h.rows().filter(row => row.event === 'exit').length, 0);
    assert.deepEqual(h.notes(id), []);
  };
  const running = await h.open(), asking = await h.open(), background = await h.open();
  const held = h.say(running, 'hold');
  await h.until('the prompt', () => h.prompts().length === 1);
  await refused(running, 'turn-running', '这一轮还在运行：等它结束或先停止，再重新加载。');
  h.tell('go');
  await held;
  const asked = h.say(asking, 'ask first');
  await h.until('the question', () => h.service.hosts.get(asking)!.status().awaitingInput);
  await refused(asking, 'awaiting-input', '会话在等你答复：答复后再重新加载。');
  const { id } = h.events.find(event => event.type === 'extension_ui_request') as { id: string };
  await h.service.hosts.get(asking)!.answer(id, { confirmed: true });
  await asked;
  await h.say(background, 'background');
  await refused(background, 'background-work', '后台任务还在运行，重新加载会结束它们：等它们结束或先停止，再重新加载。');
  h.tell('bg-end');
  await h.until('the end of the background work', () => !h.service.hosts.get(background)!.backgroundRunning);
  await h.reload(background);
  await h.note(background);
  assert.deepEqual(h.notes(background), ['已重新加载插件和 MCP，没有连着的 MCP。']);
});

test('a session without a process is started by the reload', T, async t => {
  const h = host(t);
  const id = await h.open();
  await h.say(id, 'one');
  await h.service.close(id);
  await h.reload(id);
  await h.note(id);
  assert.deepEqual(h.order(), [['start', false], ['prompt', 'one'], ['exit'], ['start', true]]);
});

test('a message sent during the reload waits for the new process and goes to it once', T, async t => {
  const h = host(t);
  const id = await h.open();
  await h.say(id, 'one');
  h.tell('slow');
  const reloading = h.reload(id);
  await h.until('the old process to be closing', () => h.rows().some(row => row.event === 'closing'));
  const now = h.service.admit({ id, text: 'now', source: 'user' });
  assert.ok(!(now instanceof Promise) && now.outcome === 'deferred');
  assert.equal(now.reason, 'session-busy');
  await assert.rejects(h.reload(id), { httpStatus: 409, detail: '会话正在处理另一条命令，请稍后再重新加载。' });
  const sent = h.say(id, 'two');
  h.tell('gone');
  await reloading;
  await sent;
  assert.deepEqual(h.order(), [['start', false], ['prompt', 'one'], ['exit'], ['start', true], ['prompt', 'two']]);
});

test('servers still connecting are asked for each second, thirty times at most; a message goes out meanwhile', T, async t => {
  const h = host(t);
  h.mcp([server('docs', 'connected', 1), server('slow', 'pending')]);
  const id = await h.open();
  await h.reload(id);
  const asked = () => h.rows().filter(row => row.event === 'mcp-status').length;
  await h.until('the first question', () => asked() === 1);
  await h.say(id, 'meanwhile');
  assert.deepEqual(h.notes(id), []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const end = Date.now() + 30_000; !h.notes(id).length && Date.now() < end;) {
    t.mock.timers.tick(100);
    await delay(10);
  }
  t.mock.timers.reset();
  assert.equal(asked(), 30);
  assert.deepEqual(h.notes(id), ['已重新加载插件和 MCP：docs 1 个工具。没连上：slow。']);
});

test('states that come during a turn are written after its end, never inside it', T, async t => {
  const h = host(t);
  h.mcp([server('docs', 'pending')], [server('docs', 'connected', 1)]);
  const id = await h.open();
  await h.reload(id);
  await h.until('the first question', () => h.rows().some(row => row.event === 'mcp-status'));
  const held = h.say(id, 'hold');
  await h.until('the second question', () => h.rows().filter(row => row.event === 'mcp-status').length === 2);
  await delay(100);
  assert.deepEqual([h.service.hosts.get(id)!.status().running, h.notes(id)], [true, []]);
  h.tell('go');
  await held;
  assert.deepEqual(h.said(id).map(([role]) => role), ['user', 'assistant', 'account']);
  await h.say(id, 'next');
  assert.equal(h.notes(id).length, 1);
});

test('a connector of the claude.ai account, whose name no terminal command takes, is signed in inside Claude', T, async t => {
  const h = host(t);
  h.mcp([server('jira', 'needs-auth'), server('claude.ai Gmail', 'needs-auth'), server('claude.ai Google Drive', 'needs-auth')]);
  const id = await h.open();
  await h.reload(id);
  await h.note(id);
  assert.deepEqual(h.notes(id), ['已重新加载插件和 MCP，没有连着的 MCP。要登录：jira，在终端运行 claude mcp login --no-browser jira ；claude.ai Gmail、claude.ai Google Drive，在 Claude 里输入 /mcp 登录，登录好再加载一次。']);
});

test('the 「/」 list is read again after a reload, so the commands of a new plugin are in it', T, async t => {
  const h = host(t);
  const id = await h.open();
  const read = () => h.service.hosts.get(id)!.commands(() => {});
  const probes = () => h.starts().filter(row => row.kind === 'probe').length;
  await read();
  await read();
  assert.equal(probes(), 1);
  await h.reload(id);
  await read();
  assert.equal(probes(), 2);
});

test('on a further account the new process takes the servers added since, and the sign-in is the one of its own directory', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.use(b);
  writeFileSync(join(h.home, '.claude.json'), '{}');
  h.mcp([server('team', 'needs-auth'), server('wiki', 'needs-auth')]);
  const id = await h.open();
  await h.say(id, 'one');
  writeFileSync(join(h.home, '.claude.json'), '{"mcpServers":{"team":{"command":"team"}}}');
  await h.reload(id);
  await h.note(id);
  const mcp = `--mcp-config=${join(h.home, '.claude.json')}`;
  assert.deepEqual(h.starts().map(row => [row.configDir, row.args!.includes(mcp), row.resumed]), [[h.dir(b), false, false], [h.dir(b), true, true]]);
  assert.deepEqual(h.notes(id), [`已重新加载插件和 MCP，没有连着的 MCP。要登录：team、wiki，在终端运行 CLAUDE_CONFIG_DIR='${h.dir(b)}' claude --mcp-config="$HOME/.claude.json" ，进去后输入 /mcp 登录，登录好再加载一次。`]);
});

test('a status that cannot be read is said so, a process that ends meanwhile leaves no line, and the session goes on', T, async t => {
  const h = host(t);
  const id = await h.open();
  h.mcp('refuse');
  await h.reload(id);
  await h.note(id);
  assert.deepEqual(h.notes(id), ['已重新加载插件和 MCP，没能读到 MCP 的状态。']);
  await h.say(id, 'one');
  h.mcp('exit');
  await h.reload(id);
  await h.until('the process to end', () => h.service.hosts.get(id)!.debug().runtime === 'none');
  await delay(50);
  assert.equal(h.notes(id).length, 1);
  await h.say(id, 'two');
  assert.deepEqual(h.prompts().map(([text]) => text), ['one', 'two']);
});
