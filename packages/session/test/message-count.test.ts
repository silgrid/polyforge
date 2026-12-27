// carries: packages/session/src/store.ts packages/session/src/message-count.ts packages/session/src/history-tail.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionStore } from '../src/store.ts';

async function fixture(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-message-count-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const session = store.create('claude', '/work');
  return { state, store, session, file: join(state, 'sessions', session.id, 'history.jsonl') };
}

const say = (id: string, role: 'user' | 'assistant', text: string) =>
  `${JSON.stringify({ id, message: { role, content: [{ type: 'text', text }] } })}\n`;
/** `count` messages of `bytes` characters each, a tool row between two of them. */
const talk = (count: number, bytes = 10) => Array.from({ length: count }, (_, n) =>
  say(`m${n}`, n % 2 ? 'assistant' : 'user', 'x'.repeat(bytes))
    + `${JSON.stringify({ id: `t${n}`, tool: { type: 'tool', toolKey: `k${n}`, toolName: 'Bash', args: { command: '{"message":{"role":"user"' } } })}\n`).join('');

/** Reads the count until the store has it (the first count of a history runs behind the answers). */
async function counted(store: SessionStore, id: string) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const count = store.messageCount(store.sessions.get(id)!);
    if (count !== undefined) return count;
    await sleep(5);
  }
  throw new Error('the history was not counted within 20 s');
}

/** The bytes `read` takes from files while it runs. */
function bytesRead(t: TestContext, read: () => void): number {
  let bytes = 0;
  const original = fs.readSync;
  const mock = t.mock.method(fs, 'readSync', ((...args: unknown[]) => {
    const count = (original as (...input: unknown[]) => number)(...args);
    bytes += count;
    return count;
  }) as typeof original);
  syncBuiltinESMExports();
  try { read(); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  return bytes;
}

test('a session counts what the user and the AI said: no tool call, no notice, no reply of thinking alone', async t => {
  const { state, store, session } = await fixture(t);
  assert.equal(store.messageCount(session), 0);
  store.append(session.id, { role: 'user', content: '读一下清单' });
  store.append(session.id, { role: 'assistant', content: [{ type: 'thinking', thinking: '先找文件。' }] });
  store.appendTool(session.id, { type: 'tool', toolKey: 'k1', toolName: 'Read', args: { path: '{"message":{"role":"user"' } });
  store.appendTool(session.id, { type: 'tool', toolKey: 'k1', toolName: 'Read', ended: true, output: '"message":{"role":"assistant"' });
  store.append(session.id, { role: 'custom', customType: 'polyforge.wake-notification', content: '自行开始的一轮' });
  store.append(session.id, { role: 'assistant', content: [{ type: 'thinking', thinking: '够了。' }, { type: 'text', text: '清单有三项。' }] });
  assert.equal(store.messageCount(session), 2);
  // A new message counts in the next answer.
  store.append(session.id, { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: '' }] });
  assert.equal(store.messageCount(session), 3);
  // A restarted host counts the same.
  assert.equal(await counted(new SessionStore(state), session.id), 3);
});

test('a counted history is not read again while its file stays the same, and then only its new rows are', async t => {
  const { store, session, file } = await fixture(t);
  await writeFile(file, talk(4_000, 500));
  assert.equal(await counted(store, session.id), 4_000);
  assert.equal(bytesRead(t, () => assert.equal(store.messageCount(session), 4_000)), 0);
  const added = say('new-1', 'user', '再来') + say('new-2', 'assistant', '好');
  await appendFile(file, added);
  // A row an append left unfinished counts once it is whole.
  const [half, rest] = [say('new-3', 'user', '半行').slice(0, 30), say('new-3', 'user', '半行').slice(30)];
  await appendFile(file, half);
  const read = bytesRead(t, () => assert.equal(store.messageCount(session), 4_002));
  assert.ok(read <= Buffer.byteLength(added + half), `read ${read} bytes`);
  await appendFile(file, rest);
  assert.equal(store.messageCount(session), 4_003);
});

test('the first count of a long history runs behind the answers, which leave the count out until it is there', { timeout: 60_000 }, async t => {
  const { store, session, file } = await fixture(t);
  // One row longer than any block it is read by, too.
  await writeFile(file, talk(20_000, 1_000) + say('long', 'user', 'y'.repeat(3_000_000)));
  assert.ok((await stat(file)).size > 20_000_000);
  const short = store.create('pi', '/work');
  await writeFile(join(file, '..', '..', short.id, 'history.jsonl'), talk(3));
  assert.equal(bytesRead(t, () => {
    assert.equal(store.messageCount(session), undefined);
    assert.equal(store.messageCount(short), undefined);
  }), 0);
  // Between two blocks the host answers others.
  let turns = 0;
  const ticking = setInterval(() => { turns++; }, 1);
  t.after(() => clearInterval(ticking));
  assert.equal(await counted(store, session.id), 20_001);
  clearInterval(ticking);
  assert.ok(turns > 5, `the event loop turned ${turns} times`);
  assert.equal(await counted(store, short.id), 3);
});

test('a history cut by 从此处编辑 is counted again, and one with a broken row has no count', async t => {
  const { store, session, file } = await fixture(t);
  await writeFile(file, talk(10));
  assert.equal(await counted(store, session.id), 10);
  store.truncateHistory(session.id, 'm6');
  store.append(session.id, { role: 'user', content: '换个问法' });
  assert.equal(await counted(store, session.id), 7);

  const broken = store.create('claude', '/work');
  await writeFile(join(file, '..', '..', broken.id, 'history.jsonl'), `${say('a', 'user', '好')}{"id":"b","message":{"role":"user",\n`);
  assert.equal(store.messageCount(broken), undefined);
  await sleep(100);
  assert.equal(store.messageCount(broken), undefined);
});

test('a history that could not be read is read again with the next list, one with a broken row is not', async t => {
  const { store, session, file } = await fixture(t);
  await writeFile(file, talk(10));
  const open = fs.openSync;
  let refusals = 0;
  let opens = 0;
  const mock = t.mock.method(fs, 'openSync', ((...args: Parameters<typeof open>) => {
    opens++;
    if (refusals) {
      refusals--;
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' });
    }
    return open(...args);
  }) as typeof open);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  // The first count, then the few new rows of a counted history: each fails once, its file unchanged after it.
  refusals = 1;
  assert.equal(store.messageCount(session), undefined);
  while (!opens) await sleep(5);
  assert.equal(await counted(store, session.id), 10);
  await appendFile(file, say('new', 'user', '再来'));
  refusals = 1;
  assert.equal(store.messageCount(session), 10);
  assert.equal(store.messageCount(session), 11);

  const broken = store.create('claude', '/work');
  await writeFile(join(file, '..', '..', broken.id, 'history.jsonl'), '{"id":"b","message":{"role":"user",\n');
  opens = 0;
  assert.equal(store.messageCount(broken), undefined);
  while (!opens) await sleep(5);
  for (let list = 0; list < 5; list++) {
    assert.equal(store.messageCount(broken), undefined);
    await sleep(5);
  }
  assert.equal(opens, 1);
});
