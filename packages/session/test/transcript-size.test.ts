// carries: packages/session/src/transcript-size.ts packages/session/src/service/pages.ts packages/session/src/adapters/codex-threads.ts packages/session/src/adapters/claude-fork.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { sessions, type Harness } from '@polyforge/session/host';
import { saveCodexThread } from '../src/adapters/codex-threads.ts';

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-transcript-size-')));
  const saved = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    process.env.HOME = saved;
    await rm(root, { recursive: true, force: true });
  });
  const service = sessions({ state: root, workspace: root, adapters: {} as never, publish() {} });
  const { store } = service;
  const file = async (path: string, bytes: number) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
    await truncate(path, bytes);
  };
  const age = (id: string) => service.rows({ kind: 'user' }).sessions.find(row => row.id === id)!.age;
  const until = async (id: string, bytes: number) => {
    for (const end = Date.now() + 10_000; age(id)?.bytes !== bytes; await sleep(5)) assert.ok(Date.now() < end, `${JSON.stringify(age(id))} is not ${bytes}`);
  };
  const open = (harness: Harness) => {
    const session = store.create(harness, root);
    store.append(session.id, { role: 'user', content: '开始' });
    return session;
  };
  return { root, store, file, age, until, open, claude: (id: string) => join(root, 'home', '.claude', 'projects', '-work', `${id}.jsonl`) };
}

test('Claude Code, Pi and Codex each have the size of their own record, a huge one too', async t => {
  const h = await setup(t);
  const [claude, pi, codex] = [h.open('claude'), h.open('pi'), h.open('codex')];
  await h.file(h.claude(claude.id), 100_000_000_000);
  await h.file(join(h.store.runtimeDir(pi.id), '2026_x.jsonl'), 200);
  await h.file(join(h.root, 'codex', 'rollout-x.jsonl'), 300);
  saveCodexThread(h.store.runtimeDir(codex.id), 'thread', join(h.root, 'codex', 'rollout-x.jsonl'));
  await h.until(claude.id, 100_000_000_000);
  await h.until(pi.id, 200);
  await h.until(codex.id, 300);
  assert.deepEqual(h.age(claude.id), { rounds: 1, worked: 0, bytes: 100_000_000_000 });
});

test('the list does not wait for a size, and a session without a record has none', async t => {
  const h = await setup(t);
  const [claude, none, codex, antigravity] = [h.open('claude'), h.open('claude'), h.open('codex'), h.open('antigravity')];
  await h.file(h.claude(claude.id), 100);
  saveCodexThread(h.store.runtimeDir(codex.id), 'thread');
  await h.file(join(h.store.runtimeDir(antigravity.id), 'conversation.jsonl'), 100);
  assert.equal(h.age(claude.id)!.bytes, undefined);
  await h.until(claude.id, 100);
  await sleep(100);
  for (const { id } of [none, codex, antigravity]) assert.equal('bytes' in h.age(id)!, false);
});

test('a record is looked at again only once the history has changed', async t => {
  const h = await setup(t);
  const session = h.open('claude');
  await h.file(h.claude(session.id), 100);
  await h.until(session.id, 100);
  await h.file(h.claude(session.id), 500);
  h.age(session.id);
  await sleep(100);
  assert.equal(h.age(session.id)!.bytes, 100);
  h.store.append(session.id, { role: 'assistant', content: '好' });
  await h.until(session.id, 500);
});
