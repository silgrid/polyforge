// carries: packages/session/src/store.ts packages/session/src/host*.ts packages/session/src/fork.ts packages/contract/src/letter.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter, ImageAttachment } from '../src/adapters/types.ts';
import { forkSession, sessions } from '../index.ts';

const owner = { kind: 'user' } as const;
const picture: ImageAttachment = { type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' };

function host(t: TestContext) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'session-blank-')));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const world = { starts: true, named: undefined as string | undefined };
  const adapter: Adapter = {
    available: async () => true,
    async start({ id, onEvent, onExit }) {
      if (!world.starts) throw new Error('fixture start failure');
      return {
        async prompt(text, images) {
          world.named = service.store.sessions.get(id)!.firstMessage;
          onEvent({ type: 'agent_start' });
          if (!text.startsWith('/')) onEvent({ type: 'message_end', message: { role: 'user',
            content: [...text ? [{ type: 'text', text }] : [], ...images ?? []] } });
          onEvent({ type: 'agent_settled' });
        },
        async abort() {}, async answer() {}, close() { setImmediate(() => onExit()); },
      };
    },
  };
  const open = () => sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const service = open();
  const send = (id: string, message: string, images: ImageAttachment[] = [], editOf?: string) =>
    service.command(owner, { session: service.store.sessions.get(id)!, images, verify() {}, admitWrite() {},
      input: { type: 'prompt', message, ...(editOf && { editOf }) } });
  const row = (id: string, from = service) => {
    const { name, blank } = from.rows(owner).sessions.find(item => item.id === id)!;
    return [name, blank === true];
  };
  const idle = async (id: string) => { while (service.busy(id)) await new Promise(resolve => setImmediate(resolve)); };
  return { state, world, service, open, send, row, idle };
}

const refusedAsUsed = (work: () => unknown) => assert.throws(work, /会话已有消息，不能删除。/);

test('a session is named by its first words as the harness takes them, echoed or not', { timeout: 20_000 }, async t => {
  const { state, world, service, send, row, idle } = host(t);
  const [spoken, command] = [1, 2].map(() => service.store.create('pi', state).id);
  assert.deepEqual([row(spoken), row(command)], [['新会话', true], ['新会话', true]]);
  await send(spoken, '帮我改登录页');
  await idle(spoken);
  assert.equal(world.named, '帮我改登录页');
  await send(command, '/compact 留要点');
  await idle(command);
  assert.equal(world.named, '/compact 留要点');
  assert.deepEqual([row(spoken), row(command)], [['帮我改登录页', false], ['/compact 留要点', false]]);
  for (const id of [spoken, command]) refusedAsUsed(() => service.removeUnused(owner, { id }));
  await send(spoken, '再改一处');
  await idle(spoken);
  assert.deepEqual(row(spoken), ['帮我改登录页', false]);
});

test('words the harness never took leave the session blank, and it can be deleted', { timeout: 20_000 }, async t => {
  const { state, world, service, send, row, idle } = host(t);
  const { id } = service.store.create('pi', state);
  world.starts = false;
  await send(id, '发不出去').catch(() => undefined);
  await idle(id);
  assert.deepEqual(row(id), ['新会话', true]);
  assert.deepEqual(service.removeUnused(owner, { id }), { ok: true, sessionId: id });
});

test('images alone name a session 图片, until words come', { timeout: 20_000 }, async t => {
  const { state, service, send, row, idle } = host(t);
  const { id } = service.store.create('pi', state);
  await send(id, '', [picture]);
  await idle(id);
  assert.deepEqual(row(id), ['图片', false]);
  await send(id, '', [picture]);
  await idle(id);
  assert.deepEqual(row(id), ['图片', false]);
  await send(id, '看这张图');
  await idle(id);
  assert.deepEqual(row(id), ['看这张图', false]);
});

test('a name of its own, or anything in the history, keeps a session from being blank', t => {
  const { state, service, row } = host(t);
  const [titled, answered] = [1, 2].map(() => service.store.create('pi', state));
  service.store.update(titled, { title: '登录页' });
  service.store.append(answered.id, { role: 'assistant', content: [{ type: 'text', text: '只有答复' }] });
  assert.deepEqual([row(titled.id), row(answered.id)], [['登录页', false], ['新会话', false]]);
});

test('a session of an agent is never blank: it goes by its agent, until its first words', { timeout: 20_000 }, async t => {
  const { state, service, send, row, idle } = host(t);
  const { id } = service.store.create('pi', state, { agent: { id: 'review', name: '代码审查', prompt: '只看不改。' } });
  assert.deepEqual(row(id), ['代码审查', false]);
  await send(id, '审查登录页');
  await idle(id);
  assert.deepEqual(row(id), ['审查登录页', false]);
});

test('going back to the first message names the session by the new words; a fork of the first message is blank', { timeout: 20_000 }, async t => {
  const { state, service, open, send, row, idle } = host(t);
  const transcript = readFileSync(new URL('../src/adapters/fixtures/pi-fork.jsonl', import.meta.url), 'utf8').replace('/fixture/project', state);
  const written = () => {
    const { id } = service.store.create('pi', state);
    writeFileSync(join(service.store.runtimeDir(id), 'main.jsonl'), transcript.replace('28df7aba-8de0-40c6-83d8-788bfa4aaff8', id));
    service.store.append(id, { role: 'user', content: [{ type: 'text', text: '第一条' }] }, 'first');
    service.store.append(id, { role: 'assistant', content: [{ type: 'text', text: '答复' }] }, 'reply');
    service.store.update(service.store.sessions.get(id)!, { firstMessage: '第一条' });
    return id;
  };
  const child = await forkSession(service.store, service.store.sessions.get(written())!, 'first', () => {});
  assert.deepEqual(row(child.id), ['新会话', true]);

  for (const [message, images, name] of [['重新开始', [], '重新开始'], ['', [picture], '图片'], ['/compact', [], '/compact']] as const) {
    const id = written();
    await send(id, message, [...images], 'first');
    assert.deepEqual(row(id), [name, false]);
    await idle(id);
    assert.deepEqual([row(id), row(id, open())], [[name, false], [name, false]]);
    refusedAsUsed(() => service.removeUnused(owner, { id }));
  }
});
