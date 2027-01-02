import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftStore } from '../src/kit/library/draft-store.ts';

type Item = { id: string; version?: string };
type Reply = { items: Item[]; drafts: { id: string }[] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('createDraftStore.change keeps the pre-save version baseline when a quiet read returns first', async () => {
  let readReply: Reply = { items: [{ id: 'a', version: '20261230.1' }], drafts: [] };
  const saveGate = deferred<Reply & { saved?: string }>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => readReply,
    change: async () => saveGate.promise,
    rows: reply => reply.items,
    shown: () => {},
  });

  await store.read(() => {});
  assert.equal(store.snapshot().reply.items[0]?.version, '20261230.1');

  const saving = store.change({ id: 'a' });
  readReply = { items: [{ id: 'a', version: '20261231.1' }], drafts: [] };
  await store.read(() => {}, true);
  assert.equal(store.snapshot().reply.items[0]?.version, '20261231.1');

  saveGate.resolve({ saved: 'a', items: [{ id: 'a', version: '20261231.1' }], drafts: [] });
  const result = await saving;
  assert.equal(result.saved, 'a');
  assert.equal(result.version, '20261231.1');
  assert.equal(result.newVersion, '20261231.1');
});

test('createDraftStore.change reports no newVersion when the version did not change', async () => {
  const reply: Reply = { items: [{ id: 'a', version: '20261230.1' }], drafts: [] };
  const saveGate = deferred<Reply & { saved?: string }>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => reply,
    change: async () => saveGate.promise,
    rows: current => current.items,
    shown: () => {},
  });

  await store.read(() => {});
  const saving = store.change({ id: 'a' });
  await store.read(() => {}, true);
  saveGate.resolve({ saved: 'a', ...reply });
  const result = await saving;
  assert.equal(result.version, '20261230.1');
  assert.equal(result.newVersion, undefined);
});

test('createDraftStore.change reports newVersion for a newly created item even if read sees it first', async () => {
  let readReply: Reply = { items: [], drafts: [] };
  const saveGate = deferred<Reply & { saved?: string }>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => readReply,
    change: async () => saveGate.promise,
    rows: current => current.items,
    shown: () => {},
  });

  await store.read(() => {});
  const saving = store.change({ id: 'fresh' });
  readReply = { items: [{ id: 'fresh', version: '20261231.1' }], drafts: [] };
  await store.read(() => {}, true);
  saveGate.resolve({ saved: 'fresh', items: [{ id: 'fresh', version: '20261231.1' }], drafts: [] });
  const result = await saving;
  assert.equal(result.newVersion, '20261231.1');
});
