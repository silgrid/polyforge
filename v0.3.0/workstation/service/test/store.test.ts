// carries: v0.3.0/workstation/service/store.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { SessionStore } from '../store.ts';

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

test('a session a newer version saved with a value this one does not know stays intact while the others are created and removed', async t => {
  const state = await stateDir(t);
  const first = new SessionStore(state);
  const other = first.create('claude', '/work');
  const removed = first.create('pi', '/work');
  const newer = first.create('claude', '/work', { permissionProfile: 'confirm' });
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
