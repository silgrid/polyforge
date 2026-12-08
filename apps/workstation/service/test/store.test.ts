// carries: apps/workstation/service/store.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { allowAll, presets } from '@polyforge/harness/access';
import type { Access } from '@polyforge/harness/access';
import { SessionStore } from '../store.ts';
import type { Harness } from '../store.ts';

async function stateDir(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-store-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
}

/** Starts a store on `state` and returns it with the lines it wrote to stderr. */
function start(t: TestContext, state: string) {
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try { return { store: new SessionStore(state), reports: stderr.mock.calls.map(call => String(call.arguments[0])) }; }
  finally { stderr.mock.restore(); }
}

test('a session whose meta.json does not read is skipped and reported, its files left as they are', async t => {
  const state = await stateDir(t);
  const kept = new SessionStore(state).create('pi', '/work');
  const sessions = join(state, 'sessions');
  const unparsable = '00000000-0000-4000-8000-000000000001';
  const absent = '00000000-0000-4000-8000-000000000002';
  await mkdir(join(sessions, unparsable));
  await writeFile(join(sessions, unparsable, 'meta.json'), '{"id":');
  await writeFile(join(sessions, unparsable, 'history.jsonl'), '{"id":"row"}\n');
  await mkdir(join(sessions, absent));

  const { store, reports } = start(t, state);
  assert.deepEqual([...store.sessions.keys()], [kept.id]);
  assert.equal(reports.length, 1);
  assert.match(reports[0], new RegExp(`${unparsable}.*${absent}|${absent}.*${unparsable}`));
  assert.equal(await readFile(join(sessions, unparsable, 'meta.json'), 'utf8'), '{"id":');
  assert.equal(await readFile(join(sessions, unparsable, 'history.jsonl'), 'utf8'), '{"id":"row"}\n');
  assert.deepEqual(await readdir(join(sessions, absent)), []);
});

test('a reply keeps its thinking summary in the history, up to 64 KB, and a reply of thinking alone is kept too', async t => {
  const store = new SessionStore(await stateDir(t));
  const { id } = store.create('claude', '/work');
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '先看清单。', durationMs: 2400, signature: 'c2ln' },
    { type: 'text', text: '先读清单。' }] });
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '要读 checklist.md。', thinkingSignature: 'x' }] });
  // Only its signature (Claude's omitted display): nothing to keep, as before.
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'c2ln' }] });
  // A user's message never carries thinking.
  store.append(id, { role: 'user', content: [{ type: 'thinking', thinking: '不算' }, { type: 'text', text: '好' }] });
  const long = `${'想'.repeat(30_000)}`;
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: long }, { type: 'text', text: '完' }] });
  const { messages } = store.history(id, 50);
  assert.deepEqual(messages.slice(0, 3).map(row => (row as { content: unknown }).content), [
    [{ type: 'thinking', thinking: '先看清单。', durationMs: 2400 }, { type: 'text', text: '先读清单。' }],
    [{ type: 'thinking', thinking: '要读 checklist.md。' }],
    [{ type: 'text', text: '好' }],
  ]);
  const cut = ((messages[3] as { content: { thinking?: string }[] }).content[0].thinking)!;
  assert.ok(Buffer.byteLength(cut) <= 64 * 1024 + 64);
  assert.ok(cut.startsWith('想'.repeat(21_845)));
  assert.ok(cut.endsWith('…（思考已截断）'));
  assert.ok(!cut.includes('\uFFFD'));
});

test('a fork matches its history by what the replies say, whether the harness keeps thinking apart or with the text', async t => {
  const store = new SessionStore(await stateDir(t));
  const { id } = store.create('claude', '/work');
  const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text' as const, text }] });
  store.append(id, say('user', '第一问'));
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '想想' }, { type: 'text', text: '第一答' }] });
  store.append(id, { role: 'assistant', content: [{ type: 'thinking', thinking: '再读个文件' }] });
  store.append(id, say('user', '第二问'));
  const anchor = (message: { content: unknown[] }) => JSON.stringify(message.content).includes('第二问');
  const kept = (rows: object[]) => rows.map(row => JSON.stringify(row));
  // Claude's native prefix: text only. Pi's: the thinking with its text, and a reply of thinking alone.
  const claudeLike = store.forkHistory(id, [say('user', '第一问'), say('assistant', '第一答')], anchor);
  const piLike = store.forkHistory(id, [say('user', '第一问'),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想想' }, { type: 'text', text: '第一答' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '再读个文件' }] }], anchor);
  for (const rows of [claudeLike, piLike]) {
    assert.equal(rows.length, 3);
    assert.match(kept(rows)[2], /再读个文件/);
  }
});

test('a session a newer version saved with a value this one does not know stays intact while the others are created and removed', async t => {
  const state = await stateDir(t);
  const first = new SessionStore(state);
  const other = first.create('claude', '/work');
  const removed = first.create('pi', '/work');
  const newer = first.create('claude', '/work', { access: presets.ask });
  const meta = join(state, 'sessions', newer.id, 'meta.json');
  const written = JSON.stringify({ ...newer, permissionProfile: 'future' });
  await writeFile(meta, written);
  // A crash inside remove() left its trash directory: the start removes it and nothing else.
  await mkdir(join(state, 'sessions', '.removed-abc123'));

  const { store, reports } = start(t, state);
  assert.deepEqual([...store.sessions.keys()].sort(), [other.id, removed.id].sort());
  assert.equal(reports.length, 1);
  assert.match(reports[0], new RegExp(newer.id));
  const created = store.create('pi', '/work');
  store.remove(removed.id);
  assert.deepEqual((await readdir(join(state, 'sessions'))).sort(), [other.id, created.id, newer.id].sort());
  assert.equal(await readFile(meta, 'utf8'), written);

  // Started again, by this version or the newer one, the directory is still there as that version wrote it.
  assert.deepEqual([...start(t, state).store.sessions.keys()].sort(), [other.id, created.id].sort());
  assert.equal(await readFile(meta, 'utf8'), written);
});

// ---------------------------------------------------------------------------------------------------------------------
// The authorization point and its rollback projection (permissions.ts T1–T3; auth-model §3.2)

const meta = async (state: string, id: string) => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
const piConfirm: Access = { ...presets.workspace, autonomy: 'ask' };

/** How dev.30's store reads a meta.json's permission (REL30 store.ts:192-214): the profile, strictly; any other key rides along. */
function dev30Profile(value: Record<string, unknown>): string | undefined | 'unreadable' {
  const profile = value.permissionProfile;
  return profile === undefined || profile === 'confirm' || profile === 'workspace' || profile === 'read-only' ? profile as string | undefined : 'unreadable';
}

test('a dev.30 session reads as the point its profile ran, on each harness, and is written back with the same profile beside it', async t => {
  const state = await stateDir(t);
  const cases: [Harness, string | undefined, Access | undefined][] = [
    ['pi', undefined, undefined], ['pi', 'confirm', piConfirm], ['pi', 'workspace', presets.workspace], ['pi', 'read-only', presets['read-only']],
    ['claude', undefined, undefined], ['claude', 'confirm', presets.ask], ['claude', 'workspace', presets.workspace],
    ['claude', 'read-only', presets['read-only']],
  ];
  const ids: string[] = [];
  const first = new SessionStore(state);
  for (const [harness, profile] of cases) {
    const session = first.create(harness, '/work');
    // dev.30's meta.json: no access key
    const { access: _none, ...rest } = await meta(state, session.id);
    await writeFile(join(state, 'sessions', session.id, 'meta.json'), JSON.stringify({ ...rest, ...(profile ? { permissionProfile: profile } : {}) }));
    ids.push(session.id);
  }
  const { store } = start(t, state);
  for (const [i, [harness, profile, access]] of cases.entries()) {
    const session = store.sessions.get(ids[i])!;
    assert.deepEqual(session.access, access, `${harness} ${profile}`);
    assert.equal(Object.hasOwn(session, 'permissionProfile'), false);
    store.update(session, { title: 'renamed' });
    const written = await meta(state, ids[i]);
    assert.deepEqual([written.access, dev30Profile(written)], [access, profile], `${harness} ${profile}`);
  }
});

test('dev.31 writes the point and a projection dev.30 reads as the same or a stricter profile; 全部放行 writes neither', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const expected: [Access, string | undefined][] = [
    [allowAll, undefined], [presets.ask, 'confirm'], [presets.guard, 'confirm'], [presets.workspace, 'workspace'],
    [presets['read-only'], 'read-only'],
  ];
  for (const harness of ['pi', 'claude'] as const) {
    for (const [access, profile] of expected) {
      const session = store.create(harness, '/work', { access });
      const written = await meta(state, session.id);
      assert.equal(dev30Profile(written), profile, `${harness} ${JSON.stringify(access)}`);
      assert.deepEqual(written.access, profile === undefined ? undefined : access);
      assert.deepEqual(session.access, profile === undefined ? undefined : access);
    }
  }
  // A change to 全部放行 removes both keys; a change back writes both again.
  const session = store.create('claude', '/work', { access: presets.guard });
  store.update(session, { access: allowAll });
  assert.deepEqual([(await meta(state, session.id)).access, dev30Profile(await meta(state, session.id))], [undefined, undefined]);
  assert.equal(session.access, undefined);
  store.update(session, { access: presets['read-only'] });
  assert.deepEqual([(await meta(state, session.id)).access, dev30Profile(await meta(state, session.id))], [presets['read-only'], 'read-only']);
});

test('upgrade → rollback → upgrade: a profile dev.30 changed or cleared meanwhile replaces the point; an untouched one keeps it', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const changed = store.create('claude', '/work', { access: presets.guard });
  const cleared = store.create('pi', '/work', { access: presets.guard });
  const untouched = store.create('pi', '/work', { access: presets.guard });
  // dev.30 rewrites a meta.json with its unknown keys kept (REL30 store.ts update: { ...session, ...patch }).
  const dev30Update = async (id: string, profile: string | undefined) => {
    const { permissionProfile: _old, ...rest } = await meta(state, id);
    await writeFile(join(state, 'sessions', id, 'meta.json'), JSON.stringify({ ...rest, ...(profile ? { permissionProfile: profile } : {}) }));
  };
  await dev30Update(changed.id, 'read-only');
  await dev30Update(cleared.id, undefined);
  const { store: again } = start(t, state);
  assert.deepEqual(again.sessions.get(changed.id)!.access, presets['read-only']);
  assert.equal(again.sessions.get(cleared.id)!.access, undefined);
  assert.deepEqual(again.sessions.get(untouched.id)!.access, presets.guard);
  // The next write settles the file on the point that won.
  again.update(again.sessions.get(changed.id)!, { title: 'x' });
  assert.deepEqual([(await meta(state, changed.id)).access, (await meta(state, changed.id)).permissionProfile], [presets['read-only'], 'read-only']);
});

test('a stored point that does not read leaves the session out, its meta.json as it was', async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const session = store.create('claude', '/work', { access: presets.guard });
  const file = join(state, 'sessions', session.id, 'meta.json');
  const written = JSON.stringify({ ...await meta(state, session.id), access: { ...presets.guard, autonomy: 'auto' } });
  await writeFile(file, written);
  const { store: again, reports } = start(t, state);
  assert.equal(again.sessions.has(session.id), false);
  assert.match(reports.join(''), new RegExp(session.id));
  assert.equal(await readFile(file, 'utf8'), written);
});

test('a butler session keeps its project and generation; a butler key that does not read leaves the session out', { timeout: 5_000 }, async t => {
  const state = await stateDir(t);
  const made = new SessionStore(state).create('claude', '/work', undefined, { kind: 'butler', butler: { cell: 'default', project: 'alpha', generation: 2 } });
  const bad = new SessionStore(state).create('pi', '/work', undefined, { kind: 'butler', butler: { cell: 'default', project: 'beta', generation: 1 } });
  const metaFile = join(state, 'sessions', bad.id, 'meta.json');
  const meta = JSON.parse(await readFile(metaFile, 'utf8'));
  await writeFile(metaFile, JSON.stringify({ ...meta, butler: { ...meta.butler, generation: 0 } }));
  const { store, reports } = start(t, state);
  assert.deepEqual(store.sessions.get(made.id)?.butler, { cell: 'default', project: 'alpha', generation: 2 });
  assert.equal(store.sessions.get(made.id)?.kind, 'butler');
  assert.equal(store.sessions.has(bad.id), false);
  assert.match(reports.join(''), new RegExp(bad.id));
});
