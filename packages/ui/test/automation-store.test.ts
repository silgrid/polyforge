import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostUnavailable } from '@polyforge/contract';
import type { Automation, AutomationDraft, AutomationsReply } from '@polyforge/contract';
import { createAutomationStore } from '../src/automation/api.ts';
import { automationDraftStore } from '../src/automation/draft/index.ts';

function sample(id: string, version?: string): Automation {
  return {
    id,
    name: '检查 PR',
    note: '',
    script: 'console.log(1);',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    enabled: false,
    running: false,
    ...(version && { version }),
  };
}

function sampleDraft(id: string, editing?: 'running' | 'awaiting'): AutomationDraft {
  return {
    id,
    name: '检查 PR',
    note: '',
    script: 'console.log(1);',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    ...(editing && { editing }),
  };
}

test('createAutomationStore keeps the pre-save version baseline when a read arrives during save and runs one fresh read after save', async () => {
  let readCount = 0;
  const saveGate = Promise.withResolvers<AutomationsReply>();
  const postReadGate = Promise.withResolvers<AutomationsReply>();
  const store = createAutomationStore(
    async () => {
      readCount += 1;
      if (readCount === 1) {
        return { automations: [sample('pr-watch', '2026-12-31 10:00')], drafts: [sampleDraft('pr-watch', 'running')] };
      }
      return postReadGate.promise;
    },
    async () => saveGate.promise,
  );

  await store.read(() => {});
  assert.equal(readCount, 1);

  const saving = store.change({ action: 'draft-save', id: 'pr-watch' });
  const refresh1 = store.read(() => {}, undefined, true);
  const refresh2 = store.read(() => {}, undefined, true);
  assert.equal(readCount, 1);

  saveGate.resolve({
    saved: 'pr-watch',
    automations: [sample('pr-watch', '2027-01-01 10:01')],
    drafts: [sampleDraft('pr-watch', 'running')],
  });
  const result = await saving;
  assert.equal(result.version, '2027-01-01 10:01');
  assert.equal(result.newVersion, '2027-01-01 10:01');
  assert.equal(readCount, 2);

  postReadGate.resolve({
    automations: [sample('pr-watch', '2027-01-01 10:01')],
    drafts: [sampleDraft('pr-watch', 'awaiting')],
  });
  await Promise.all([refresh1, refresh2]);
  assert.equal(readCount, 2);
  assert.equal(store.snapshot().reply?.drafts[0]?.editing, 'awaiting');
});

test('createAutomationStore.change returns no newVersion when the version did not change', async () => {
  const reply: AutomationsReply = { automations: [sample('pr-watch', '2026-12-31 10:00')], drafts: [] };
  const saveGate = Promise.withResolvers<AutomationsReply>();
  const store = createAutomationStore(
    async () => reply,
    async () => saveGate.promise,
  );

  await store.read(() => {});
  const saving = store.change({ action: 'draft-save', id: 'pr-watch' });
  const refresh = store.read(() => {}, undefined, true);
  saveGate.resolve({ saved: 'pr-watch', ...reply });
  const result = await saving;
  await refresh;
  assert.equal(result.version, '2026-12-31 10:00');
  assert.equal(result.newVersion, undefined);
});

test('createAutomationStore.change reports newVersion for a newly created automation while a refresh is queued', async () => {
  let readReply: AutomationsReply = { automations: [], drafts: [] };
  const saveGate = Promise.withResolvers<AutomationsReply>();
  const store = createAutomationStore(
    async () => readReply,
    async () => saveGate.promise,
  );

  await store.read(() => {});
  const saving = store.change({ action: 'draft-save', id: 'fresh-draft' });
  readReply = { automations: [sample('fresh-auto', '2027-01-01 10:01')], drafts: [] };
  const refresh = store.read(() => {}, undefined, true);
  saveGate.resolve({ saved: 'fresh-auto', ...readReply });
  const result = await saving;
  await refresh;
  assert.equal(result.newVersion, '2027-01-01 10:01');
});

test('createAutomationStore silent read ignores errors and flushes a queued read after a failed write', async () => {
  let readCalls = 0;
  let failRead = false;
  const saveGate = Promise.withResolvers<AutomationsReply>();
  const postFailGate = Promise.withResolvers<AutomationsReply>();
  const store = createAutomationStore(
    async () => {
      readCalls += 1;
      if (failRead) throw new Error('临时断开');
      if (readCalls === 1) return { automations: [sample('pr-watch', '2026-12-31 10:00')], drafts: [] };
      return postFailGate.promise;
    },
    async () => saveGate.promise,
  );

  await store.read(() => {});
  failRead = true;
  await store.read(() => {}, undefined, true);
  assert.equal(store.snapshot().error, undefined);
  assert.equal(store.snapshot().reply?.automations[0]?.version, '2026-12-31 10:00');

  failRead = false;
  const failing = store.change({ action: 'draft-save', id: 'pr-watch' });
  const queued = store.read(() => {}, undefined, true);
  saveGate.reject(new Error('保存失败'));
  await assert.rejects(failing, /保存失败/);
  assert.equal(store.snapshot().writingIds.has('pr-watch'), false);

  postFailGate.resolve({ automations: [sample('pr-watch', '2027-01-01 10:02')], drafts: [] });
  await queued;
  assert.equal(store.snapshot().reply?.automations[0]?.version, '2027-01-01 10:02');
});

test('createAutomationStore silent read registers outage recovery without clearing content or setting error', async () => {
  let lostCalls = 0;
  let offline = false;
  const store = createAutomationStore(
    async () => {
      if (offline) throw new HostUnavailable('host offline');
      return { automations: [sample('pr-watch', '2026-12-31 10:00')], drafts: [sampleDraft('pr-watch', 'running')] };
    },
    async () => ({ automations: [], drafts: [] }),
  );

  await store.read(() => { lostCalls += 1; });
  offline = true;
  await store.read(() => { lostCalls += 1; }, undefined, true);
  assert.equal(lostCalls, 1);
  assert.equal(store.snapshot().error, undefined);
  assert.equal(store.snapshot().reply?.drafts[0]?.editing, 'running');
});

test('createAutomationStore preserves AbortSignal across coalesced reads so an aborted stale read never wipes a newer draft', async () => {
  const saveGate = Promise.withResolvers<AutomationsReply>();
  const coalescedReadGate = Promise.withResolvers<AutomationsReply>();
  let readCount = 0;
  let coalescedSignal: AbortSignal | undefined;
  const store = createAutomationStore(
    async signal => {
      readCount += 1;
      if (readCount === 1) return { automations: [sample('pr-watch', '2026-12-31 10:00')], drafts: [] };
      coalescedSignal = signal;
      return coalescedReadGate.promise;
    },
    async () => saveGate.promise,
  );

  await store.read(() => {});
  const controller = new AbortController();
  const saving = store.change({ action: 'draft-save', id: 'pr-watch' });
  const queued = store.read(() => {}, controller.signal, true);

  saveGate.resolve({ saved: 'pr-watch', automations: [sample('pr-watch', '2027-01-01 10:01')], drafts: [] });
  await saving;
  assert.equal(readCount, 2);
  assert.ok(coalescedSignal);
  assert.equal(coalescedSignal.aborted, false);

  controller.abort();
  assert.equal(coalescedSignal.aborted, true);

  const freshDraft = sampleDraft('new-draft-after-reopen');
  try {
    automationDraftStore.update(freshDraft, () => ({ name: '刚写的新任务' }));
    coalescedReadGate.resolve({ automations: [sample('pr-watch', '2027-01-01 10:01')], drafts: [] });
    await queued;
    assert.equal(automationDraftStore.hasPending(freshDraft.id), true);
    assert.equal(automationDraftStore.view(freshDraft).name, '刚写的新任务');
  } finally {
    automationDraftStore.clear(freshDraft.id);
  }
});
