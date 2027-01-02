import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostUnavailable } from '@polyforge/contract';
import { createDraftStore } from '../src/kit/library/draft-store.ts';
import { savedEditingStates } from '../src/kit/library/library.ts';

type Item = { id: string; version?: string };
type Draft = { id: string; editing?: 'running' | 'awaiting' };
type Reply = { items: Item[]; drafts: Draft[] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('createDraftStore merges refreshes arriving during a write, runs one read after save, and keeps awaiting over stale running', async () => {
  let readCount = 0;
  let readReply: Reply = {
    items: [{ id: 'a', version: '20261230.1' }],
    drafts: [{ id: 'a', editing: 'running' }],
  };
  const saveGate = deferred<Reply & { saved?: string }>();
  const postReadGate = deferred<Reply>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => {
      readCount++;
      if (readCount === 1) return readReply;
      return postReadGate.promise;
    },
    change: async () => saveGate.promise,
    rows: reply => reply.items,
    shown: () => {},
  });

  await store.read(() => {});
  assert.equal(readCount, 1);
  assert.equal(store.snapshot().reply.items[0]?.version, '20261230.1');
  assert.equal(store.snapshot().reply.drafts[0]?.editing, 'running');

  const saving = store.change({ id: 'a' });
  const refresh1 = store.read(() => {}, true);
  const refresh2 = store.read(() => {}, true);
  assert.equal(readCount, 1);

  saveGate.resolve({
    saved: 'a',
    items: [{ id: 'a', version: '20261231.1' }],
    drafts: [{ id: 'a', editing: 'running' }],
  });
  const result = await saving;
  assert.equal(result.saved, 'a');
  assert.equal(result.version, '20261231.1');
  assert.equal(result.newVersion, '20261231.1');
  assert.equal(readCount, 2);

  postReadGate.resolve({
    items: [{ id: 'a', version: '20261231.1' }],
    drafts: [{ id: 'a', editing: 'awaiting' }],
  });
  await Promise.all([refresh1, refresh2]);
  assert.equal(readCount, 2);
  assert.equal(store.snapshot().reply.drafts[0]?.editing, 'awaiting');
});

test('createDraftStore drops a pre-write read that resolves late with stale state and still flushes a queued read after a failed write', async () => {
  const staleReadGate = deferred<Reply>();
  const postFailReadGate = deferred<Reply>();
  const firstSaveGate = deferred<Reply & { saved?: string }>();
  const failingSaveGate = deferred<Reply & { saved?: string }>();
  let readCalls = 0;
  let changeCalls = 0;
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => {
      readCalls++;
      if (readCalls === 1) return staleReadGate.promise;
      return postFailReadGate.promise;
    },
    change: async () => {
      changeCalls++;
      return changeCalls === 1 ? firstSaveGate.promise : failingSaveGate.promise;
    },
    rows: reply => reply.items,
    shown: () => {},
  });

  const staleRead = store.read(() => {}, true);
  const firstSave = store.change({ id: 'a' });
  firstSaveGate.resolve({
    saved: 'a',
    items: [{ id: 'a', version: '20261231.1' }],
    drafts: [{ id: 'a', editing: 'awaiting' }],
  });
  await firstSave;

  staleReadGate.resolve({
    items: [{ id: 'a', version: '20261230.1' }],
    drafts: [{ id: 'a', editing: 'running' }],
  });
  await staleRead;
  assert.equal(store.snapshot().reply.items[0]?.version, '20261231.1');
  assert.equal(store.snapshot().reply.drafts[0]?.editing, 'awaiting');

  const failingSave = store.change({ id: 'a' });
  const queuedRefresh = store.read(() => {}, true);
  assert.equal(readCalls, 1);
  failingSaveGate.reject(new Error('保存失败'));
  await assert.rejects(failingSave, /保存失败/);
  assert.equal(readCalls, 2);

  postFailReadGate.resolve({
    items: [{ id: 'a', version: '20261231.2' }],
    drafts: [],
  });
  await queuedRefresh;
  assert.equal(store.snapshot().reply.items[0]?.version, '20261231.2');
  assert.deepEqual(store.snapshot().reply.drafts, []);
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
  const refresh = store.read(() => {}, true);
  saveGate.resolve({ saved: 'a', ...reply });
  const result = await saving;
  await refresh;
  assert.equal(result.version, '20261230.1');
  assert.equal(result.newVersion, undefined);
});

test('createDraftStore.change reports newVersion for a newly created item while a refresh is queued', async () => {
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
  const refresh = store.read(() => {}, true);
  saveGate.resolve({ saved: 'fresh', items: [{ id: 'fresh', version: '20261231.1' }], drafts: [] });
  const result = await saving;
  await refresh;
  assert.equal(result.newVersion, '20261231.1');
});

test('createDraftStore silent read registers outage recovery without clearing content or setting error', async () => {
  let lostCalls = 0;
  let offline = false;
  const initial: Reply = {
    items: [{ id: 'a', version: '20261230.1' }],
    drafts: [{ id: 'a', editing: 'running' }],
  };
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => {
      if (offline) throw new HostUnavailable('host offline');
      return initial;
    },
    change: async () => ({ saved: 'a', ...initial }),
    rows: current => current.items,
    shown: () => {},
  });

  await store.read(() => { lostCalls += 1; });
  offline = true;
  await store.read(() => { lostCalls += 1; }, true);
  assert.equal(lostCalls, 1);
  assert.equal(store.snapshot().error, undefined);
  assert.equal(store.snapshot().reply.drafts[0]?.editing, 'running');
});

test('savedEditingStates maps only editing drafts outside the unsaved list', () => {
  const states = savedEditingStates(
    [
      { id: 'saved-running', editing: 'running' },
      { id: 'saved-awaiting', editing: 'awaiting' },
      { id: 'unsaved-running', editing: 'running' },
      { id: 'idle' },
    ],
    [{ id: 'unsaved-running' }],
  );
  assert.deepEqual([...states.entries()], [
    ['saved-running', 'running'],
    ['saved-awaiting', 'awaiting'],
  ]);
});
