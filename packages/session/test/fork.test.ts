// carries: packages/session/src/fork.ts packages/session/src/adapters/claude-fork.ts packages/session/src/adapters/codex-threads.ts
import assert from 'node:assert/strict';
import fs, { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forkSession, rewindSession } from '../src/fork.ts';
import { SessionStore } from '../src/store.ts';

const fixture = new URL('../src/adapters/fixtures/claude-fork.jsonl', import.meta.url);
const native = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('分叉只读一次会话记录：a Claude fork or rewind reads the source transcript once', { timeout: 10_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-fork-')));
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  });
  const state = join(root, 'state'), project = join(root, '.claude', 'projects', 'fixture');
  await Promise.all([mkdir(state), mkdir(project, { recursive: true })]);
  const store = new SessionStore(state);
  const session = store.create('claude', '/work');
  const source = join(project, `${session.id}.jsonl`);
  await writeFile(source, (await readFile(fixture, 'utf8')).replaceAll('@SESSION@', session.id).replaceAll('@CWD@', '/work'));
  const say = (role: string, content: object, id: string) => store.append(session.id, { role, content: [content] }, id);
  say('user', { type: 'text', text: '第一问\n原样' }, 'first');
  say('assistant', { type: 'text', text: '第一答' }, 'reply');
  say('user', { type: 'image' }, 'image');
  say('assistant', { type: 'text', text: '已查看' }, 'seen');
  say('user', { type: 'text', text: 'branch here' }, 'branch');

  const open = fs.open;
  let reads = 0;
  const counted = t.mock.method(fs, 'open', (...args: Parameters<typeof open>) => {
    if (args[0] === source) reads++;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { counted.mock.restore(); syncBuiltinESMExports(); });

  const child = await forkSession(store, session, 'branch', () => {});
  assert.equal(reads, 1);
  const copied = (await readFile(join(project, `${child.id}.jsonl`), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(copied.map(row => row.uuid), [1, 2, 3, 15, 6, 7, 9, 10, 11].map(native));
  assert.deepEqual(store.history(child.id, 50).messages, store.history(session.id, 50).messages.slice(0, 4));

  reads = 0;
  assert.deepEqual(await rewindSession(store, session, 'branch', '换个问法'), { resumeAt: native(11) });
  assert.equal(reads, 1);
});

test('a message after a stop, a steer or /compact is still found: the page and Claude list different rows', { timeout: 10_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-fork-')));
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  });
  const state = join(root, 'state'), project = join(root, '.claude', 'projects', 'fixture');
  await Promise.all([mkdir(state), mkdir(project, { recursive: true })]);
  const store = new SessionStore(state);
  const session = store.create('claude', '/work');
  const bodies = [
    { type: 'user', message: { role: 'user', content: 'start' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } },
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'go on' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
    { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' } },
    { type: 'user', message: { role: 'user', content: 'go on' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
    { type: 'user', message: { role: 'user', content: 'go on' } },
  ];
  await writeFile(join(project, `${session.id}.jsonl`), bodies.map((body, index) => JSON.stringify({ ...body, uuid: native(index + 1),
    parentUuid: index ? native(index) : null, sessionId: session.id, cwd: '/work' })).join('\n') + '\n');
  for (const [id, role, text] of [['start', 'user', 'start'], ['working', 'assistant', 'working'], ['steer', 'user', 'go on'],
    ['compact', 'user', '/compact'], ['second', 'user', 'go on'], ['done', 'assistant', 'done'], ['third', 'user', 'go on']]) {
    store.append(session.id, { role, content: [{ type: 'text', text }] }, id);
  }
  const point = async (row: string) => (await rewindSession(store, session, row, 'edited')).resumeAt;
  assert.deepEqual([await point('steer'), await point('second'), await point('third')], [2, 5, 7].map(native));
  await assert.rejects(point('compact'), /「\/」命令/);
  const child = await forkSession(store, session, 'third', () => {});
  assert.deepEqual(store.history(child.id, 50).messages, store.history(session.id, 50).messages.slice(0, 6));

  const pi = store.create('pi', '/work');
  await mkdir(store.runtimeDir(pi.id), { recursive: true });
  const timestamp = '2026-12-29T00:00:00.000Z';
  const said = (id: string, parentId: string | null, role: string, text: string) =>
    ({ type: 'message', id, parentId, timestamp, message: { role, content: [{ type: 'text', text }] } });
  await writeFile(join(store.runtimeDir(pi.id), 'pi.jsonl'), [{ type: 'session', version: 3, id: pi.id, timestamp, cwd: '/work' },
    said('a', null, 'user', 'start'), said('b', 'a', 'assistant', 'done'), said('c', 'b', 'user', 'after')]
    .map(row => JSON.stringify(row)).join('\n') + '\n');
  for (const [id, role, text] of [['start', 'user', 'start'], ['done', 'assistant', 'done'], ['compact', 'user', '/compact'], ['after', 'user', 'after']]) {
    store.append(pi.id, { role, content: [{ type: 'text', text }] }, id);
  }
  const branch = await forkSession(store, pi, 'after', () => {});
  assert.deepEqual(store.history(branch.id, 50).messages, store.history(pi.id, 50).messages.slice(0, 2));
});

test('Codex goes on from any message that opened a turn, the first too; a message put into a turn is refused', { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-fork-')));
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = root;
  delete process.env.CODEX_HOME;
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const binary = join(root, 'codex.mjs'), kept = join(root, '.codex', 'threads.json');
  await Promise.all([mkdir(join(root, 'state')), mkdir(join(root, '.codex')), copyFile(new URL('../src/adapters/fixtures/codex.mjs', import.meta.url), binary)]);
  await chmod(binary, 0o700);
  const asked = (...content: object[]) => ({ type: 'userMessage', id: 'u', clientId: null, content });
  const text = (value: string) => ({ type: 'text', text: value, text_elements: [] });
  const turns = [
    { id: 't1', items: [asked(text('go on')), asked(text('插一句'))] },
    { id: 't2', items: [{ type: 'contextCompaction', id: 'c' }] },
    { id: 't3', items: [asked(text('看图'), { type: 'image', imageRef: 'x' })] },
    { id: 't4', items: [asked(text('Background task `b` completed'))] },
    ...Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, items: [asked(text(`第 ${index} 问`))] })),
    { id: 't5', items: [asked(text('插一句'))] },
  ];
  await writeFile(kept, JSON.stringify({ source: { turns } }));
  const threads = async () => JSON.parse(await readFile(kept, 'utf8')) as Record<string, { from?: string; turns: { id: string }[] }>;
  const store = new SessionStore(join(root, 'state'));
  const session = store.create('codex', '/work');
  const rows: [string, string, object[]][] = [['first', 'user', [text('go on')]], ['steer', 'user', [text('插一句')]], ['a1', 'assistant', [text('答')]],
    ['compact', 'user', [text('/compact')]], ['image', 'user', [text('看图'), { type: 'image' }]], ['a2', 'assistant', [text('答')]],
    ...Array.from({ length: 20 }, (_, index): [string, string, object[]] => [`n${index}`, 'user', [text(`第 ${index} 问`)]]), ['last', 'user', [text('插一句')]]];
  for (const [id, role, content] of rows) store.append(session.id, { role, content }, id);
  const point = async (row: string) => (await rewindSession(store, session, row, 'edited', binary)).resumeAt;
  await assert.rejects(point('first'), /这条消息不能续写/, 'a session that never ran has no thread');
  const runtime = store.runtimeDir(session.id);
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, 'codex-session.json'), JSON.stringify({ version: 1, threadId: 'source' }));

  assert.deepEqual([await point('first'), await point('image'), await point('last')], ['t1', 't3', 't5']);
  for (const row of ['steer', 'compact']) {
    await assert.rejects(point(row), /这条消息不能续写/);
    await assert.rejects(forkSession(store, session, row, () => {}, binary), /这条消息不能续写/);
  }
  const history = (id: string) => store.history(id, 100).messages;
  const threadFile = async (id: string) => JSON.parse(await readFile(join(store.runtimeDir(id), 'codex-session.json'), 'utf8')) as { threadId: string; path?: string };
  const mapped = async (id: string) => (await threadFile(id)).threadId;
  const branch = await forkSession(store, session, 'image', () => {}, binary);
  const { from, turns: copied } = (await threads())[await mapped(branch.id)]!;
  assert.deepEqual([from, copied.map(({ id }) => id)], ['source', ['t1', 't2']]);
  assert.equal((await threadFile(branch.id)).path, `/rollouts/${await mapped(branch.id)}.jsonl`);
  assert.deepEqual(history(branch.id), history(session.id).slice(0, 4));
  const fresh = await forkSession(store, session, 'first', () => {}, binary);
  assert.deepEqual(history(fresh.id), []);
  await assert.rejects(mapped(fresh.id), { code: 'ENOENT' }, 'nothing before the first message: a new thread');

  const before = Object.keys(await threads());
  let checks = 0;
  await assert.rejects(forkSession(store, session, 'image', () => { if (++checks > 1) throw new Error('moved on'); }, binary), /moved on/);
  assert.deepEqual(Object.keys(await threads()), before, 'a fork that is not kept leaves no thread');
  await writeFile(kept, '{}');
  await assert.rejects(point('first'), /cannot be safely forked/);
});
