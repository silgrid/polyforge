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

test('createDraftStore keeps the error when a silent reset read overlaps an initial read or merges with an ordinary read and both fail with 500', async () => {
  const firstGate = deferred<Reply>();
  const secondGate = deferred<Reply>();
  let readCalls = 0;
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: () => {
      readCalls++;
      return readCalls === 1 ? firstGate.promise : secondGate.promise;
    },
    change: async () => ({ saved: 'a', items: [], drafts: [] }),
    rows: current => current.items,
    shown: () => {},
  });

  const initial = store.read(() => {});
  const reset = store.read(() => {}, true);
  assert.equal(readCalls, 1);
  firstGate.reject(new Error('主机请求失败（HTTP 500）。'));
  await initial;
  assert.equal(store.snapshot().error, '主机请求失败（HTTP 500）。');
  assert.equal(readCalls, 2);

  secondGate.reject(new Error('主机请求失败（HTTP 500）。'));
  await reset;
  assert.equal(store.snapshot().error, '主机请求失败（HTTP 500）。');

  const saveGate = deferred<Reply & { saved?: string }>();
  const mergedGate = deferred<Reply>();
  const store2 = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: () => mergedGate.promise,
    change: () => saveGate.promise,
    rows: current => current.items,
    shown: () => {},
  });
  const saving = store2.change({ id: 'a' });
  const quietQueued = store2.read(() => {}, true);
  const ordinaryQueued = store2.read(() => {});
  saveGate.resolve({ saved: 'a', items: [], drafts: [] });
  await saving;
  mergedGate.reject(new Error('主机请求失败（HTTP 500）。'));
  await Promise.all([quietQueued, ordinaryQueued]);
  assert.equal(store2.snapshot().error, '主机请求失败（HTTP 500）。');
});

test('createDraftStore delivers updates to a surviving subscriber when another subscriber closes mid-read', async () => {
  const firstGate = deferred<Reply>();
  const secondGate = deferred<Reply>();
  let readCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => {
      readCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await (readCalls === 1 ? firstGate.promise : secondGate.promise);
      } finally {
        inFlight--;
      }
    },
    change: async () => ({ saved: 'a', items: [], drafts: [] }),
    rows: current => current.items,
    shown: () => {},
  });

  const seenByA: (string | undefined)[] = [];
  const unsubA = store.subscribe(() => {
    seenByA.push(store.snapshot().reply.items[0]?.version);
  });
  const unsubB = store.subscribe(() => {});

  const readA = store.read(() => {}, true);
  const readB = store.read(() => {}, true);
  unsubB();

  firstGate.resolve({ items: [{ id: 'a', version: '20261231.1' }], drafts: [] });
  await readA;
  secondGate.reject(new Error('closed'));
  await readB;
  unsubA();

  assert.equal(maxInFlight, 1);
  assert.deepEqual(seenByA, ['20261231.1']);
  assert.equal(store.snapshot().reply.items[0]?.version, '20261231.1');
});

test('createDraftStore calls lost for every merged subscriber on outage so all reload on recovery', async () => {
  const saveGate = deferred<Reply & { saved?: string }>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: async () => { throw new HostUnavailable('host offline'); },
    change: () => saveGate.promise,
    rows: current => current.items,
    shown: () => {},
  });

  let lostA = 0;
  let lostB = 0;
  const saving = store.change({ id: 'a' });
  const readA = store.read(() => { lostA++; }, true);
  const readB = store.read(() => { lostB++; }, true);
  saveGate.resolve({ saved: 'a', items: [{ id: 'a', version: '20261230.1' }], drafts: [] });
  await saving;
  await Promise.all([readA, readB]);

  assert.equal(lostA, 1);
  assert.equal(lostB, 1);
  assert.equal(store.snapshot().error, undefined);
});

test('createDraftStore keeps the read already in flight when the write that started after it fails', async () => {
  const readGate = deferred<Reply>();
  const saveGate = deferred<Reply & { saved?: string }>();
  const store = createDraftStore<Reply, { id: string }>({
    none: { items: [], drafts: [] },
    read: () => readGate.promise,
    change: () => saveGate.promise,
    rows: reply => reply.items,
    shown: () => {},
  });

  const reading = store.read(() => {}, true);
  const saving = store.change({ id: 'a' });
  saveGate.reject(new Error('保存失败'));
  await assert.rejects(saving, /保存失败/);
  readGate.resolve({ items: [{ id: 'a', version: '20261231.1' }], drafts: [] });
  await reading;
  assert.equal(store.snapshot().reply.items[0]?.version, '20261231.1');
});
