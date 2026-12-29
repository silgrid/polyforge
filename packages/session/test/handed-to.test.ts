// carries: packages/session/src/store.ts
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionStore } from '../src/store.ts';

test('a handed over session leads to the last one that took over, also after a restart, until it is taken back', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-handed-to-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const [first, second, third] = [store.create('claude', '/work'), store.create('claude', '/work'), store.create('codex', '/work')];
  assert.equal(store.heir(first.id), first.id);
  store.update(first, { archived: true, handedTo: second.id });
  store.update(second, { archived: true, handedTo: third.id });
  assert.equal(store.heir(first.id), third.id);
  const again = new SessionStore(state);
  assert.equal(again.heir(first.id), third.id);
  again.update(again.sessions.get(first.id)!, { archived: undefined, handedTo: undefined });
  assert.equal(again.heir(first.id), first.id);
  assert.equal(again.heir('unknown'), 'unknown');
});
