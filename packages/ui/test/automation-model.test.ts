// carries: packages/ui/src/automation/model.ts, packages/ui/src/automation/api.ts, packages/ui/src/workitem/labels.tsx, packages/ui/src/workflow/model.ts
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import type { Automation, AutomationChange, AutomationDraft, AutomationsReply, ShareRow } from '@polyforge/contract';
import { HostError, partitionLibrary } from '@polyforge/ui/kit/browser';
import { createAutomationStore } from '../src/automation/api.ts';
import { createAutomationDraftStore, parseTimeoutText } from '../src/automation/draft/index.ts';
import {
  automationTags,
  automationVersionLabel,
  existingEventsFromError,
  filterAutomations,
  runStatusInfo,
  scheduleDetailText,
  scheduleSummary,
} from '../src/automation/model.ts';
import { budgetText } from '../src/kit/format.ts';

function loadTsx<T>(relPath: string): T {
  const code = buildSync({
    entryPoints: [new URL(relPath, import.meta.url).pathname],
    bundle: true, jsx: 'automatic', external: ['react'], format: 'cjs', write: false, loader: { '.css': 'empty' },
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const req = createRequire(import.meta.url);
  new Function('module', 'require', code)(mod, req);
  return mod.exports as T;
}

function sample(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'pr-watch',
    name: '检查待审 PR',
    note: '轮询 GitHub 待评审的 PR',
    script: 'console.log("ok");',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    enabled: true,
    ...overrides,
  };
}

test('schedule formatting covers minute repeat, hour/day/week repeat, once, and continuous', () => {
  assert.equal(scheduleSummary({ kind: 'repeat', everyMinutes: 5 }), '每 5 分钟');
  assert.equal(scheduleSummary({ kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai' }), '每天 09:00');
  assert.equal(scheduleSummary({ kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', everyHours: 4 }), '每隔 4 小时');
  assert.equal(scheduleSummary({ kind: 'repeat', at: '09:30', zone: 'Asia/Shanghai', days: [1, 3, 5] }), '每周一、三、五 09:30');
  assert.equal(scheduleSummary({ kind: 'once', at: '2027-01-02 10:00', zone: 'Asia/Shanghai' }), '单次 2027-01-02 10:00');
  assert.equal(scheduleSummary({ kind: 'continuous' }), '持续运行');

  assert.equal(scheduleDetailText({ kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai' }), '每天 09:00（Asia/Shanghai）');
  assert.equal(scheduleDetailText({ kind: 'once', at: '2027-01-02 10:00', zone: 'UTC' }), '单次 · 2027-01-02 10:00（UTC）');
  assert.equal(scheduleDetailText({ kind: 'continuous' }), '持续运行（主机运行时一直保持运行）');
});

test('automation tags and library grouping separate installed and custom entries and reflect live status', () => {
  const installed = sample({
    id: 'ci-watch',
    name: 'CI 失败监控',
    origin: { hub: 'team', user: 'u1', by: '周遥', item: 'ci-watch', version: '2026-12-30', hash: 'h1', at: '2026-12-30 10:00' },
    version: '2026-12-31',
    enabled: false,
    consecutiveFailures: 6,
    schedule: { kind: 'continuous' },
  });
  const running = sample({ id: 'sync-loop', name: '同步状态', enabled: true, running: true, schedule: { kind: 'continuous' } });
  const failed = sample({
    id: 'nightly-check',
    name: '夜间巡检',
    enabled: true,
    lastRun: { id: 'r1', startedAt: 1000, status: 'failed', reason: '退出码 1' },
  });

  const groups = partitionLibrary([failed, installed, running], {
    name: row => row.name,
    builtin: () => false,
    origin: row => row.origin,
  });
  assert.deepEqual(groups.installed.map(row => row.id), ['ci-watch']);
  assert.deepEqual(groups.custom.map(row => row.id), ['sync-loop', 'nightly-check']);

  assert.deepEqual(automationTags(installed), [
    { label: 'AIHub · 周遥' },
    { label: '持续运行' },
    { label: '已修改' },
    { label: '已停用', tone: 'red' },
  ]);
  assert.deepEqual(automationTags(running), [
    { label: '持续运行' },
    { label: '运行中', tone: 'blue' },
  ]);
  assert.deepEqual(automationTags(failed), [
    { label: '重复' },
    { label: '已启用', tone: 'green' },
    { label: '最近失败', tone: 'red' },
  ]);
  assert.equal(automationVersionLabel(installed), '2026-12-31');
  assert.equal(automationVersionLabel({ origin: installed.origin }), 'AIHub 2026-12-30');
  assert.equal(automationVersionLabel({}), undefined);
});

test('run status info maps every automation run status', () => {
  assert.deepEqual(runStatusInfo('running'), { label: '运行中', tone: 'blue' });
  assert.deepEqual(runStatusInfo('ok'), { label: '成功', tone: 'green' });
  assert.deepEqual(runStatusInfo('failed'), { label: '失败', tone: 'red' });
  assert.deepEqual(runStatusInfo('timeout'), { label: '超时', tone: 'red' });
  assert.deepEqual(runStatusInfo('skipped'), { label: '已跳过', tone: 'amber' });
  assert.deepEqual(runStatusInfo('missed'), { label: '错过', tone: 'amber' });
  assert.deepEqual(runStatusInfo('restarted'), { label: '主机重启' });
  assert.deepEqual(runStatusInfo('stopped'), { label: '已停止' });
});

test('filterAutomations matches name, id, note, topic, and author; existingEventsFromError reads 409 conflict payload', () => {
  const rows = [
    sample({ id: 'pr-watch', name: '检查待审 PR', topics: ['github.review'] }),
    sample({
      id: 'ci-watch',
      name: 'CI 监控',
      note: '拉取构建状态',
      topics: ['ci.failed'],
      origin: { hub: 'team', user: 'u1', by: '周遥', item: 'ci-watch', version: '1', hash: 'h', at: '2026-12-30 10:00' },
    }),
  ];
  assert.deepEqual(filterAutomations(rows, 'github.review').map(row => row.id), ['pr-watch']);
  assert.deepEqual(filterAutomations(rows, '周遥').map(row => row.id), ['ci-watch']);
  assert.deepEqual(filterAutomations(rows, '构建').map(row => row.id), ['ci-watch']);

  const events = [{ topic: 'github.review', id: 'pr-1', title: '修登录', seen: false, at: 100 }];
  const conflict = new HostError('现在就有 1 条事件，要处理吗？', {
    status: 409,
    body: { reason: 'existing-events', count: 1, events },
  });
  assert.deepEqual(existingEventsFromError(conflict), events);
  assert.equal(existingEventsFromError(new HostError('失败', { status: 500 })), undefined);
});

test('createAutomationStore discards stale reads that settle after a write', async () => {
  const stale = Promise.withResolvers<AutomationsReply>();
  const initial = sample({ id: 'pr-watch', enabled: true });
  const disabled = sample({ id: 'pr-watch', enabled: false });
  const store = createAutomationStore(
    () => stale.promise,
    async () => ({ automations: [disabled], drafts: [] }),
  );

  const pendingRead = store.read(() => {});
  await store.change({ action: 'disable', id: 'pr-watch' });
  assert.equal(store.snapshot().reply?.automations[0]?.enabled, false);

  stale.resolve({ automations: [initial], drafts: [] });
  await pendingRead;
  assert.equal(store.snapshot().reply?.automations[0]?.enabled, false);
  assert.equal(store.snapshot().writeRevs['pr-watch'], 1);
  assert.equal(store.snapshot().writingIds.has('pr-watch'), false);
});

test('createAutomationStore tracks writingIds while a write is in flight and bumps writeRevs on settle', async () => {
  const pending = Promise.withResolvers<AutomationsReply>();
  const initial = sample({ id: 'pr-watch', enabled: true });
  const disabled = sample({ id: 'pr-watch', enabled: false });
  const store = createAutomationStore(
    async () => ({ automations: [initial], drafts: [] }),
    () => pending.promise,
  );
  await store.read(() => {});
  const writing = store.change({ action: 'disable', id: 'pr-watch' });
  assert.equal(store.snapshot().writingIds.has('pr-watch'), true);
  assert.equal(store.snapshot().writeRevs['pr-watch'], undefined);

  pending.resolve({ automations: [disabled], drafts: [] });
  await writing;
  assert.equal(store.snapshot().writingIds.has('pr-watch'), false);
  assert.equal(store.snapshot().writeRevs['pr-watch'], 1);
  assert.equal(store.snapshot().reply?.automations[0]?.enabled, false);
});

test('automationTags reflects AIHub published and update badges from share rows', () => {
  const origin = { hub: 'team', user: 'u1', by: '周遥', item: 'pr-watch', version: 'v1', hash: 'h1', at: '2026-12-30 10:00' };
  const rows: ShareRow[] = [
    {
      hub: 'team', kind: 'automation', user_id: 'u1', user_name: '周遥', item: 'pr-watch',
      name: 'PR 巡检', note: '', version: 'v2', hash: 'h2', shared_at: '2027-01-01T08:00:00Z',
      mine: false, removable: false,
    },
  ];
  const installed = sample({ id: 'pr-watch', origin, enabled: false });
  const tags = automationTags(installed, { shareRows: rows, author: '周遥' });
  assert.deepEqual(tags.map(tag => tag.label), ['AIHub · 周遥', '重复', '有更新', '已停用']);
});

test('workflow status labels translate waiting and stopped and budgetText formats short durations in Chinese', () => {
  const { statusLabel } = loadTsx<typeof import('../src/workitem/labels.tsx')>('../src/workitem/labels.tsx');
  assert.equal(statusLabel('waiting'), '等你答复');
  assert.equal(statusLabel('stopped'), '已暂停');
  assert.equal(budgetText('30m'), '30 分钟');
  assert.equal(budgetText('15m'), '15 分钟');
  assert.equal(budgetText('1h'), '1 小时');
  assert.equal(budgetText('1h30m'), '1 小时 30 分');
  assert.equal(budgetText('45s'), '45 秒');
  assert.equal(budgetText('500ms'), '500 毫秒');
  assert.equal(budgetText(undefined), '');
  assert.equal(budgetText('custom'), 'custom');
});

test('createAutomationDraftStore merges rapid edits serially, retains failed writes, validates timeout, and tracks unsaved state', async () => {
  assert.deepEqual(parseTimeoutText(''), { ok: true, value: null });
  assert.deepEqual(parseTimeoutText('45'), { ok: true, value: 45 });
  assert.equal(parseTimeoutText('0').ok, false);
  assert.equal(parseTimeoutText('1.5').ok, false);
  assert.equal(parseTimeoutText('abc').ok, false);

  const store = createAutomationDraftStore();
  let serverDraft: AutomationDraft = {
    id: 'pr-watch',
    name: '检查 PR',
    note: '',
    script: 'console.log(1);',
    schedule: { kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', days: [1] },
    topics: ['github.review'],
    timeoutMinutes: 15,
  };
  const sent: AutomationChange[] = [];
  const first = Promise.withResolvers<void>();
  let failNext = false;
  const send = async (input: AutomationChange) => {
    sent.push(input);
    if (sent.length === 1) await first.promise;
    if (failNext) {
      failNext = false;
      throw new Error('写入失败');
    }
    if (input.action === 'draft-change') {
      if (input.schedule !== undefined) serverDraft = { ...serverDraft, schedule: input.schedule };
      if (input.topics !== undefined) serverDraft = { ...serverDraft, topics: input.topics };
      if (input.timeoutMinutes === null) {
        const { timeoutMinutes: _drop, ...rest } = serverDraft;
        serverDraft = rest;
      } else if (input.timeoutMinutes !== undefined) {
        serverDraft = { ...serverDraft, timeoutMinutes: input.timeoutMinutes };
      }
    }
  };

  store.update(serverDraft, () => ({ schedule: { kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', days: [1, 3] } }));
  const flush1 = store.flush(serverDraft.id, send);
  store.update(serverDraft, view => {
    const days = view.schedule?.kind === 'repeat' && 'days' in view.schedule ? view.schedule.days ?? [] : [];
    return { schedule: { kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', days: [...days, 5] } };
  });
  store.update(serverDraft, view => ({ topics: [...view.topics, 'ci.failed'] }));
  const flush2 = store.flush(serverDraft.id, send);
  assert.equal(store.anyUnsaved(), true);

  first.resolve();
  assert.equal(await flush1, true);
  assert.equal(await flush2, true);
  assert.equal(store.anyUnsaved(), false);
  assert.deepEqual(serverDraft.schedule, { kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai', days: [1, 3, 5] });
  assert.deepEqual(serverDraft.topics, ['github.review', 'ci.failed']);

  failNext = true;
  store.update(serverDraft, () => ({ topics: ['github.review'] }));
  assert.equal(await store.flush(serverDraft.id, send), false);
  assert.equal(store.errorOf(serverDraft.id), '写入失败');
  assert.deepEqual(store.view(serverDraft).topics, ['github.review']);
  assert.equal(store.anyUnsaved(), true);

  assert.equal(await store.flush(serverDraft.id, send), true);
  assert.equal(store.errorOf(serverDraft.id), undefined);
  assert.deepEqual(serverDraft.topics, ['github.review']);

  const aiUpdated: AutomationDraft = { ...serverDraft, timeoutMinutes: 45 };
  assert.equal(store.view(aiUpdated).timeoutText, '45');
  store.update(aiUpdated, () => ({ timeoutText: '9999' }));
  assert.equal(await store.flush(aiUpdated.id, send), false);
  assert.equal(store.view(aiUpdated).timeoutText, '9999');
  assert.equal(store.anyUnsaved(), true);

  store.clear(aiUpdated.id);
  let scriptDraft: AutomationDraft = { ...aiUpdated, script: 'A' };
  const scriptSent: string[] = [];
  const holdB = Promise.withResolvers<void>();
  const sendScript = async (input: AutomationChange) => {
    if (input.action === 'draft-change' && input.script !== undefined) {
      scriptSent.push(input.script);
      if (scriptSent.length === 1) await holdB.promise;
      scriptDraft = { ...scriptDraft, script: input.script };
    }
  };
  store.update(scriptDraft, () => ({ script: 'B' }));
  const flushingB = store.flush(scriptDraft.id, sendScript);
  store.update(scriptDraft, () => ({ script: 'A' }));
  assert.equal(store.anyUnsaved(), true);
  assert.equal(store.view(scriptDraft).script, 'A');
  holdB.resolve();
  assert.equal(await flushingB, true);
  assert.deepEqual(scriptSent, ['B', 'A']);
  assert.equal(scriptDraft.script, 'A');
  assert.equal(store.anyUnsaved(), false);
});
