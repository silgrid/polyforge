// carries: packages/session/src/store.ts packages/session/src/history-tail.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { SessionStore } from '../src/store.ts';

type Row = Record<string, unknown> & { id: string };

async function fixture(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-history-tail-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const { id } = store.create('claude', '/work');
  const file = join(state, 'sessions', id, 'history.jsonl');
  return { state, store, id, file };
}

const line = (row: Row) => `${JSON.stringify(row)}\n`;
const say = (id: string, role: 'user' | 'assistant', text: string, extra: Record<string, unknown> = {}): Row =>
  ({ id, message: { role, content: [{ type: 'text', text }] }, ...extra });
const call = (id: string, toolKey: string, ended?: { output: string }): Row =>
  ({ id, tool: { type: 'tool', toolKey, toolName: 'Bash', args: { command: `run ${toolKey}` }, ...(ended && { ended: true, isError: false, ...ended }) } });

/** A history page as the store answered it before it read from the end: every row parsed, the page cut from them. */
function reference(rows: Row[], tail: number, before?: string) {
  const end = before === undefined ? rows.length : rows.findIndex(row => row.id === before);
  const start = Math.max(0, end - tail);
  const page = rows.slice(start, end);
  const tools = new Map<string, Record<string, unknown>>();
  for (const row of page) if (row.tool) tools.set((row.tool as { toolKey: string }).toolKey, row.tool as Record<string, unknown>);
  for (const row of rows) {
    const tool = row.tool as { toolKey: string; ended?: boolean } | undefined;
    if (tool?.ended && tools.has(tool.toolKey)) tools.set(tool.toolKey, tool);
  }
  const opens = (row?: Row) => { const { role, source } = (row?.message ?? {}) as { role?: string; source?: string };
    return role === 'user' || (role === 'notice' && source !== 'compaction' && source !== 'error'); };
  const wake = opens(page[0]) ? undefined : rows.slice(0, start).findLast(opens);
  const woken = wake && (wake.message as { role: string }).role === 'notice';
  return {
    messages: page.map(row => row.message
      ? { ...row.message as object, ...(row.at ? { timestamp: row.at } : {}), ...(row.requestId ? { requestId: row.requestId } : {}) }
      : tools.get((row.tool as { toolKey: string }).toolKey)),
    entryIds: page.map(row => row.id), hasMore: start > 0, oldestEntryId: page[0]?.id,
    ...(woken && { wake: { entryId: wake.id, message: wake.message } }),
  };
}

/** The bytes `read` takes from files through node:fs while it runs. */
function bytesRead(t: TestContext, read: () => void): number {
  let bytes = 0;
  const whole = fs.readFileSync;
  const part = fs.readSync;
  const wholeMock = t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof whole>) => {
    const value = whole(...args);
    bytes += value.length;
    return value;
  }) as typeof whole);
  const partMock = t.mock.method(fs, 'readSync', ((...args: Parameters<typeof part>) => {
    const count = (part as (...input: unknown[]) => number)(...args);
    bytes += count;
    return count;
  }) as typeof part);
  syncBuiltinESMExports();
  try { read(); }
  finally {
    wholeMock.mock.restore();
    partMock.mock.restore();
    syncBuiltinESMExports();
  }
  return bytes;
}

test('the latest page and the one before it read the file\'s end, not the whole file', { timeout: 30_000 }, async t => {
  const { store, id, file } = await fixture(t);
  const filler = 'x'.repeat(2_000);
  const rows = Array.from({ length: 3_000 }, (_, n) => say(`row-${n}`, n % 2 ? 'assistant' : 'user', `${n} ${filler}`));
  await writeFile(file, rows.map(line).join(''));
  const size = (await readFile(file)).length;
  assert.ok(size > 5_000_000);

  let tail!: ReturnType<SessionStore['history']>;
  const latest = bytesRead(t, () => { tail = store.history(id, 50); });
  assert.deepEqual(tail, reference(rows, 50));
  assert.ok(latest < 256 * 1024, `the latest page read ${latest} of ${size} bytes`);
  let older!: ReturnType<SessionStore['history']>;
  const before = bytesRead(t, () => { older = store.history(id, 50, tail.oldestEntryId); });
  assert.deepEqual(older, reference(rows, 50, tail.oldestEntryId));
  assert.ok(before < 512 * 1024, `the page before it read ${before} of ${size} bytes`);
});

test('every page reads as when the store parsed every row: outcomes after a page, notices, request IDs, times', { timeout: 30_000 }, async t => {
  const { store, id, file } = await fixture(t);
  const rows: Row[] = [];
  for (let n = 0; n < 40; n++) {
    rows.push(say(`u${n}`, 'user', `问题 ${n}`, { at: 1_700_000_000_000 + n, ...(n % 3 ? {} : { requestId: `req-${n}` }) }));
    rows.push(call(`s${n}`, `key-${n}`));
    // Some calls end several rows later, beyond the page their start falls in.
    if (n % 4 !== 3) rows.push(call(`e${n}`, `key-${n}`, { output: `结果 ${n}` }));
    if (n % 5 === 0) rows.push({ id: `notice-${n}`, message: { role: 'notice', source: 'background_task', content: [{ type: 'text', text: '后台完成' }] } });
    rows.push(say(`a${n}`, 'assistant', `答复 ${n} ${'长'.repeat(n * 900)}`));
    if (n % 4 === 3 && n > 0) rows.push(call(`late${n}`, `key-${n}`, { output: `迟到的结果 ${n}` }));
  }
  // A key ended twice: the later outcome is the one shown.
  rows.push(call('again', 'key-0', { output: '第二次结果' }));
  // A row whose id is not its first key is still a cursor.
  rows.splice(30, 0, { message: { role: 'user', content: [{ type: 'text', text: '键序不同' }] }, id: 'odd-order' } as Row);
  await writeFile(file, rows.map(line).join(''));

  for (const tail of [1, 7, 50, 200]) {
    let before: string | undefined;
    for (;;) {
      const page = store.history(id, tail, before);
      assert.deepEqual(page, reference(rows, tail, before), `tail ${tail} before ${before}`);
      if (!page.hasMore) break;
      before = page.oldestEntryId;
    }
  }
  assert.throws(() => store.history(id, 50, 'not-a-row'), /History cursor was not found/);
});

test('a row cut short by a crash is left out of every read and dropped before the next append', async t => {
  const { store, id, file } = await fixture(t);
  const rows = [say('one', 'user', '第一条'), say('two', 'assistant', '答复')];
  await writeFile(file, rows.map(line).join(''));
  await appendFile(file, '{"id":"torn","message":{"role":"assi');
  assert.deepEqual(store.history(id, 50), reference(rows, 50));
  assert.equal(store.history(id, 1, 'two').entryIds[0], 'one');
  store.append(id, { role: 'user', content: '下一条' }, 'three');
  const kept = (await readFile(file, 'utf8')).split('\n');
  assert.deepEqual(kept.slice(0, -1).map(text => JSON.parse(text).id), ['one', 'two', 'three']);
  assert.equal(kept.at(-1), '');
});

test('turns lists every user message and nothing else', async t => {
  const { store, id, file } = await fixture(t);
  assert.deepEqual(store.turns(id), []);
  const long = '长'.repeat(400);
  const rows: Row[] = [say('u1', 'user', '第一问', { at: 1_700_000_000_000, requestId: 'req-1' }),
    say('a1', 'assistant', '答复里写着 "message":{"role":"user"'),
    call('t1', 'key-1'), call('t2', 'key-1', { output: '{"message":{"role":"user","content":[]}}' }),
    // Sent while the turn runs.
    say('u2', 'user', '插一句'),
    { id: 'n1', message: { role: 'notice', source: 'background_task', content: [{ type: 'text', text: '"message":{"role":"user"' }] } },
    { id: 'u3', message: { role: 'user', content: [{ type: 'image', sha256: 'a'.repeat(64), mimeType: 'image/png', size: 9 }] } },
    { id: 'u4', message: { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image' }, { type: 'text', text: '再说' }] } },
    say('u5', 'user', long)];
  await writeFile(file, rows.map(line).join(''));
  await appendFile(file, '{"id":"torn","message":{"role":"user","content":[');
  assert.deepEqual(store.turns(id), [{ entryId: 'u1', text: '第一问', requestId: 'req-1' }, { entryId: 'u2', text: '插一句' }, { entryId: 'u3', text: '' },
    { entryId: 'u4', text: '看图\n再说' }, { entryId: 'u5', text: '长'.repeat(300) }]);
});

test('a page reads back to a given row', async t => {
  const { store, id, file } = await fixture(t);
  const rows = Array.from({ length: 300 }, (_, n) => n % 3 === 1 ? call(`row-${n}`, `key-${n}`) : say(`row-${n}`, n % 3 ? 'assistant' : 'user', `${n}`));
  // The outcome of a call on the page, written after it.
  rows[290] = call('row-290', 'key-31', { output: '结果' });
  await writeFile(file, rows.map(line).join(''));
  assert.deepEqual(store.history(id, 1, 'row-280', 'row-30'), reference(rows, 250, 'row-280'));
  assert.deepEqual(store.history(id, 1, 'row-280', 'row-279'), reference(rows, 1, 'row-280'));
  const whole = store.history(id, 1, 'row-280', 'row-0');
  assert.deepEqual([whole.entryIds.length, whole.hasMore], [280, false]);
  // Not a row, or one that is not before the cursor.
  for (const from of ['not-a-row', 'row-281']) assert.throws(() => store.history(id, 1, 'row-280', from), /History cursor was not found/);
});

test('an empty or missing history reads as no rows, and a session without one is unused', async t => {
  const { store, id, file } = await fixture(t);
  assert.deepEqual(store.history(id, 50), { messages: [], entryIds: [], hasMore: false, oldestEntryId: undefined });
  assert.equal(store.unused(store.sessions.get(id)!), true);
  await writeFile(file, '');
  assert.deepEqual(store.history(id, 50).entryIds, []);
  assert.equal(store.unused(store.sessions.get(id)!), true);
  await writeFile(file, line(say('only', 'user', '一条')));
  assert.deepEqual(store.history(id, 50).entryIds, ['only']);
});

test('a row longer than the read size is read whole', async t => {
  const { store, id, file } = await fixture(t);
  const long = '甲'.repeat(300_000);
  const rows = [say('first', 'user', 'a'), say('long', 'assistant', long), say('last', 'user', 'b')];
  await writeFile(file, rows.map(line).join(''));
  assert.deepEqual(store.history(id, 2), reference(rows, 2));
  assert.deepEqual(store.history(id, 5, 'last'), reference(rows, 5, 'last'));
});

test('a sub-agent\'s saved card is its latest ended row, else its latest row', async t => {
  const { store, id, file } = await fixture(t);
  const agent = (rowId: string, status: string, ended: boolean, agentId = 'agent-1'): Row => ({ id: rowId, tool: { type: 'tool', toolKey: `k-${rowId}`,
    toolName: 'Agent', agent: { status, toolCount: 0, tools: [], agentId }, ...(ended && { ended: true, isError: false, output: status }) } });
  await writeFile(file, [agent('a', 'running', false), agent('b', 'completed', true), agent('c', 'running', false), agent('d', 'failed', true, 'agent-2')]
    .map(line).join(''));
  assert.equal(store.agentTool(id, 'agent-1')?.toolKey, 'k-b');
  assert.equal(store.agentTool(id, 'agent-2')?.toolKey, 'k-d');
  await writeFile(file, [agent('a', 'running', false), agent('c', 'running', false)].map(line).join(''));
  assert.equal(store.agentTool(id, 'agent-1')?.toolKey, 'k-c');
  assert.equal(store.agentTool(id, 'absent'), undefined);
});

test('a page that begins inside a wake names the notice that woke it; one a message of the user or the notice itself opens names none', async t => {
  const { store, id, file } = await fixture(t);
  const notice = (row: string, source: string): Row => ({ id: row, message: { role: 'notice', source, content: [{ type: 'text', text: `${source} ${row}` }] } });
  const calls = (name: string, count: number) => Array.from({ length: count }, (_, n) => call(`${name}-${n}`, `key-${name}-${n}`, { output: 'ok' }));
  // A message that spells a notice's bytes is no notice.
  const rows = [say('u1', 'user', '说起 "message":{"role":"notice" 的话'), ...calls('a', 4), notice('w1', 'subagent'), ...calls('b', 4),
    notice('c1', 'compaction'), ...calls('c', 4), notice('e1', 'error'), ...calls('d', 4), say('u2', 'user', '下一句'), ...calls('e', 4),
    notice('k1', 'account'), ...calls('f', 4)];
  await writeFile(file, rows.map(line).join(''));
  const wakeOf = (before: string | undefined, tail: number) => store.history(id, tail, before).wake?.entryId;
  // Inside it, past a compaction, on the compaction, past a failure and on the failure.
  assert.deepEqual([wakeOf('b-3', 2), wakeOf('c-3', 2), wakeOf('c-0', 1), wakeOf('d-3', 2), wakeOf('d-0', 1)], Array(5).fill('w1'));
  // The notice first, the user's first round, the user's later one, its message first, an account's notice before and first, the whole session.
  assert.deepEqual([wakeOf('b-0', 1), wakeOf('a-3', 2), wakeOf('e-3', 2), wakeOf('e-0', 1), wakeOf(undefined, 2), wakeOf(undefined, 5), wakeOf(undefined, 200)],
    Array(7).fill(undefined));
  assert.deepEqual(store.history(id, 1, 'b-3').wake, { entryId: 'w1', message: rows.find(row => row.id === 'w1')!.message });
  // Read back to a given row.
  assert.equal(store.history(id, 1, 'c-3', 'b-1').wake?.entryId, 'w1');
  assert.equal(store.history(id, 1, 'c-3', 'a-1').wake, undefined);
});
