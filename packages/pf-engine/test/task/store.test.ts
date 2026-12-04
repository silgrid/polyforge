// store.ts (polyforge#286 dev.29 E8): Go internal/polyforge/task/store_test.go reproduced (4/4) — the atomic
// round trip, caller/reporter keys, list order and retention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReportsDirName, RetentionMaxEntries, StateCompleted, Store, type Task } from '../../src/task/index.ts';

const opts = { timeout: 20_000 };

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'E8-store-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

function rfc(ms: number): string {
  return new Date(ms).toISOString();
}

function rec(id: string, createdMs: number, extra: Partial<Task> = {}): Task {
  return { id, spec: { project: '', max_duration_ns: 0, max_tokens: 0 }, state: 'running', created_at: rfc(createdMs), wall_consumed_ns: 0, tokens_consumed: 0, ...extra };
}

test('TestStoreSaveLoadRoundTrip', opts, async (t) => {
  const data = await tempDir(t);
  const s = new Store(data);
  assert.equal(s.dir(), join(data, ReportsDirName));
  const now = Math.floor(Date.now() / 1000) * 1000;
  const tk: Task = {
    id: 'task_0123456789abcdef', spec: { project: 'demo', prompt: 'hi', max_duration_ns: 60e9, max_tokens: 5 },
    state: StateCompleted, created_at: rfc(now), started_at: rfc(now), ended_at: rfc(now + 1000),
    candidate: 'pi:m', wall_consumed_ns: 1e9, tokens_consumed: 3, report: 'the full report body', truncated: true,
  };
  await s.save(tk);
  const got = await s.load(tk.id);
  assert.ok(got);
  assert.equal(got.id, tk.id);
  assert.equal(got.state, StateCompleted);
  assert.equal(got.report, tk.report);
  assert.equal(got.truncated, true);
  assert.equal(got.spec.project, 'demo');
  // no temp files left behind; the file is 0600
  assert.deepEqual(await readdir(s.dir()), [tk.id + '.json']);
  assert.equal((await stat(join(s.dir(), tk.id + '.json'))).mode & 0o777, 0o600);
  assert.equal(await s.load('task_ffffffffffffffff'), null);
});

test('TestStoreKeepsCallerAndReporter', opts, async (t) => {
  const s = new Store(await tempDir(t));
  const tk = rec('task_00000000000000a1', Date.now(), {
    state: StateCompleted, spec: { project: 'demo', max_duration_ns: 60e9, max_tokens: 5, caller_id: 'usr_carol', reporter: 'Carol' },
  });
  await s.save(tk);
  const raw = await readFile(join(s.dir(), tk.id + '.json'), 'utf8');
  for (const want of ['"caller_id":"usr_carol"', '"reporter":"Carol"']) assert.ok(raw.includes(want), raw);
  const got = await s.load(tk.id);
  assert.equal(got?.spec.caller_id, 'usr_carol');
  assert.equal(got?.spec.reporter, 'Carol');
});

test('TestStoreListOrderAndEmpty', opts, async (t) => {
  const s = new Store(await tempDir(t));
  assert.deepEqual(await s.list(), []);
  const base = Date.now();
  // written newest-first so the order is the store's, not the write order's
  for (const [i, id] of ['task_0000000000000003', 'task_0000000000000002', 'task_0000000000000001'].entries()) {
    await s.save(rec(id, base + (2 - i) * 60_000));
  }
  assert.deepEqual((await s.list()).map((x) => x.id), ['task_0000000000000001', 'task_0000000000000002', 'task_0000000000000003']);
  // a temp file, a dot file, a directory and a non-JSON entry are skipped
  const { mkdir, writeFile } = await import('node:fs/promises');
  await writeFile(join(s.dir(), '.task_0000000000000009.json.123.tmp'), 'x');
  await writeFile(join(s.dir(), '.hidden.json'), 'x');
  await writeFile(join(s.dir(), 'notes.txt'), 'x');
  await mkdir(join(s.dir(), 'sub.json'));
  assert.equal((await s.list()).length, 3);
});

test('TestStoreRetention', opts, async (t) => {
  const s = new Store(await tempDir(t));
  const now = Date.now();
  for (let i = 0; i < 60; i++) {
    await s.save(rec(`task_${i.toString(16).padStart(16, '0')}`, now - (60 - i) * 60_000));
  }
  const old = rec('task_00000000000000ff', now - 8 * 24 * 3600_000);
  await s.save(old);
  assert.equal(await s.prune(new Date(now)), 11);
  const got = await s.list();
  assert.equal(got.length, RetentionMaxEntries);
  assert.ok(!got.some((x) => x.id === old.id));
  assert.ok(await s.load(`task_${(59).toString(16).padStart(16, '0')}`));
  assert.equal(await s.prune(new Date(now)), 0);
});

test('a zero created_at is the oldest: pruned regardless of rank', opts, async (t) => {
  const s = new Store(await tempDir(t));
  await s.save(rec('task_00000000000000b1', Date.now(), { created_at: '0001-01-01T00:00:00Z' }));
  await s.save(rec('task_00000000000000b2', Date.now()));
  assert.equal(await s.prune(new Date()), 1);
  assert.deepEqual((await s.list()).map((x) => x.id), ['task_00000000000000b2']);
});

test('an unreadable record rejects naming it; an empty id is refused', opts, async (t) => {
  const s = new Store(await tempDir(t));
  await s.save(rec('task_00000000000000c1', Date.now()));
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(s.dir(), 'task_00000000000000c2.json'), '{not json');
  await assert.rejects(s.load('task_00000000000000c2'), /^PfError: task report task_00000000000000c2: unreadable: /);
  await assert.rejects(s.list(), /task report task_00000000000000c2: unreadable/);
  await assert.rejects(s.save(rec('', Date.now())), { message: 'task report: empty id' });
});
