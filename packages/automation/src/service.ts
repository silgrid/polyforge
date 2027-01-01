import {
  type Agent,
  type AutomationDetailReply,
  type AutomationDraft,
  type AutomationEventsReply,
  type AutomationExistingChoice,
  type AutomationRunOutputReply,
  type AutomationsReply,
  type AutomationTrial,
  type AutomationTrialEvent,
  type AutomationVersions,
  type Principal as ContractPrincipal,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { createDraftChats } from '@polyforge/session/host';
import { automationAuthoring, createAutomationDrafts } from './drafts.ts';
import type { EventStore } from './events.ts';
import { createAutomationRunner } from './runner.ts';
import { nextAutomationAt } from './schedule.ts';
import { createAutomationScheduler, type AutomationNotice } from './scheduler.ts';
import { automationInUse, automationVersions, createAutomationStore, emptyAutomationState } from './store.ts';

export type { AutomationNotice };

export type DraftChatPort<Principal> = (spec: {
  home: (id: string) => string;
  dir: (id: unknown) => string;
  authoring: Agent;
}) => ReturnType<typeof createDraftChats<Principal>>;

export type AutomationsOptions<Principal> = {
  state: string;
  events: EventStore;
  draftChats?: DraftChatPort<Principal>;
  notify?: (notice: AutomationNotice) => void;
  onChange?: (detail: { kind: string; id?: string }) => void;
  now?: () => number;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  secrets?: readonly string[];
  nodeBin?: string;
  log?: (line: string) => void;
  tickIntervalMs?: number;
  continuousBackoffBaseMs?: number;
  continuousBackoffMaxMs?: number;
  continuousStableMs?: number;
  continuousLogLimitBytes?: number;
  trialTimeoutMs?: number;
  continuousTrialTimeoutMs?: number;
};

function parseExistingChoice(raw: unknown): AutomationExistingChoice | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'skip' || raw === 'send') return raw;
  throw failure(400, 'existing 只能是 skip 或 send。');
}

export function createAutomations<Principal>(options: AutomationsOptions<Principal>) {
  const { state, events } = options;
  const nowOf = options.now ?? (() => Date.now());
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });

  const store = createAutomationStore(state);
  const drafts = createAutomationDrafts(state, automationVersions);
  const chats = options.draftChats?.({ home: drafts.home, dir: drafts.dir, authoring: automationAuthoring });

  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  }

  const runner = createAutomationRunner({
    state,
    events,
    now: nowOf,
    baseEnv: options.baseEnv,
    secrets: options.secrets,
    nodeBin: options.nodeBin,
    log,
    continuousLogLimitBytes: options.continuousLogLimitBytes,
    trialTimeoutMs: options.trialTimeoutMs,
    continuousTrialTimeoutMs: options.continuousTrialTimeoutMs,
    onTrialChanged: id => options.onChange?.({ kind: 'trial.changed', id }),
  });

  const scheduler = createAutomationScheduler({
    store,
    runner,
    serial,
    now: nowOf,
    log,
    notify: options.notify,
    onChange: options.onChange,
    tickIntervalMs: options.tickIntervalMs,
    continuousBackoffBaseMs: options.continuousBackoffBaseMs,
    continuousBackoffMaxMs: options.continuousBackoffMaxMs,
    continuousStableMs: options.continuousStableMs,
  });

  function pendingEventsOf(trial: AutomationTrial | undefined): AutomationTrialEvent[] {
    if (!trial || trial.status === 'running') return [];
    const seen = new Set<string>();
    const pending: AutomationTrialEvent[] = [];
    for (const ev of trial.events) {
      const key = `${ev.topic}\0${ev.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!events.isSeen(ev.topic, ev.id)) pending.push({ ...ev, seen: false });
    }
    return pending;
  }

  function applyExistingChoice(
    automationId: string,
    trial: AutomationTrial | undefined,
    existing: AutomationExistingChoice | undefined,
  ): void {
    const pending = pendingEventsOf(trial);
    if (pending.length === 0) return;
    if (existing === undefined) {
      throw failure(409, `现在就有 ${pending.length} 条事件，要处理吗？`, {
        reason: 'existing-events',
        count: pending.length,
        events: pending,
      });
    }
    if (existing === 'skip') {
      events.markSeen(pending.map(({ topic, id }) => ({ topic, id })));
      return;
    }
    for (const ev of pending) {
      events.send({
        topic: ev.topic,
        id: ev.id,
        title: ev.title,
        ...(ev.data !== undefined && { data: ev.data }),
        mode: 'live',
        source: 'automation',
        automationId,
        runId: trial!.runId,
      });
    }
  }

  function read(): AutomationsReply {
    const saved = store.loadAutomations();
    const states = store.loadStates();
    const automations = Object.keys(saved).map(id => {
      const kept = saved[id]!;
      const current = automationInUse(kept);
      return store.projectRow(
        id,
        kept,
        states[id] ?? emptyAutomationState(),
        runner.trialOf(id, current.script),
        runner.isLiveRunning(id),
      );
    });
    const draftRows = drafts.ids().map((id): AutomationDraft => {
      const base = Object.hasOwn(saved, id)
        ? drafts.read(id, saved[id]!, automationInUse(saved[id]!))
        : drafts.readFresh(id);
      const trial = runner.trialOf(id, base.script);
      return trial ? { ...base, trial } : base;
    });
    return { automations, drafts: draftRows };
  }

  function detail(id: string): AutomationDetailReply {
    const reply = read();
    const automation = reply.automations.find(item => item.id === id);
    const draft = reply.drafts.find(item => item.id === id);
    if (!automation && !draft) throw failure(404, '没有这个自动化任务。');
    const trial = draft?.trial ?? automation?.trial;
    return {
      ...(automation && { automation }),
      ...(draft && { draft }),
      runs: automation?.runs ?? [],
      events: automation ? events.list({ automationId: id, limit: 50 }) : [],
      pendingEvents: pendingEventsOf(trial),
    };
  }

  function versions(id: unknown): AutomationVersions {
    const saved = store.loadAutomations();
    if (typeof id !== 'string' || !Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    const kept = saved[id]!;
    return automationVersions.versionsReply(kept, automationInUse(kept));
  }

  function readRun(id: string, runId: string): AutomationRunOutputReply {
    const saved = store.loadAutomations();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    const run = store.loadStates()[id]?.runs.find(item => item.id === runId);
    if (!run) throw failure(404, '没有这次运行记录。');
    const logContent = runner.readLog(id, runId);
    return {
      run,
      output: logContent?.output ?? run.outputTail ?? '',
      ...(logContent?.truncated && { truncated: true }),
    };
  }

  function listEvents(filter: { topic?: string; automationId?: string; limit?: number } = {}): AutomationEventsReply {
    return { events: events.list(filter) };
  }

  async function saveFresh(principal: Principal, id: unknown, overwrite: unknown): Promise<string> {
    drafts.dir(id);
    const draftId = id as string;
    const first = drafts.prepareFreshSave(draftId, overwrite);
    if (Object.hasOwn(store.loadAutomations(), first.slug)) {
      throw failure(409, `调用名「${first.slug}」已被占用，请换一个。`, { reason: 'taken' });
    }
    await runner.stopTrial(draftId);
    const carriedTrial = runner.trialOf(draftId, first.text.script);
    if (chats) await chats.eraseChats(principal, draftId);
    const { slug, text } = drafts.prepareFreshSave(draftId, overwrite);
    const saved = store.loadAutomations();
    if (Object.hasOwn(saved, slug)) {
      throw failure(409, `调用名「${slug}」已被占用，请换一个。`, { reason: 'taken' });
    }
    saved[slug] = automationVersions.addVersion({}, text);
    store.saveAutomations(saved);
    runner.writeScriptFiles(slug, text.script);
    drafts.remove(draftId);
    runner.clearTrial(draftId);
    if (carriedTrial && carriedTrial.status !== 'running' && text.script === first.text.script) {
      runner.setTrial(slug, text.script, carriedTrial);
    }
    options.onChange?.({ kind: 'automation.changed', id: slug });
    return slug;
  }

  async function saveExisting(
    principal: Principal,
    id: string,
    anyway: unknown,
    overwrite: unknown,
    existing: AutomationExistingChoice | undefined,
  ): Promise<string> {
    const before = store.loadAutomations()[id]!;
    const beforeUse = automationInUse(before);
    const preview = drafts.prepareExistingSave(id, before, beforeUse, anyway, overwrite);
    const enabled = store.loadStates()[id]?.enabled === true;
    await runner.stopTrial(id);
    if (enabled && preview !== undefined && existing === undefined) {
      const pending = pendingEventsOf(runner.trialOf(id, preview.script));
      if (pending.length > 0) {
        throw failure(409, `现在就有 ${pending.length} 条事件，要处理吗？`, {
          reason: 'existing-events',
          count: pending.length,
          events: pending,
        });
      }
    }
    if (chats) await chats.putAway(principal, id);
    const saved = store.loadAutomations();
    const kept = saved[id]!;
    const text = drafts.prepareExistingSave(id, kept, automationInUse(kept), anyway, overwrite);
    if (text !== undefined) {
      const nowEnabled = store.loadStates()[id]?.enabled === true;
      const trial = runner.trialOf(id, text.script);
      if (nowEnabled && existing === undefined && pendingEventsOf(trial).length > 0) {
        applyExistingChoice(id, trial, undefined);
      }
      saved[id] = overwrite === true ? automationVersions.replaceVersion(kept, text) : automationVersions.addVersion(kept, text);
      store.saveAutomations(saved);
      runner.writeScriptFiles(id, text.script);
      if (nowEnabled) applyExistingChoice(id, trial, existing);
      await scheduler.applyScheduleChange(id, beforeUse, text);
    }
    drafts.remove(id);
    options.onChange?.({ kind: 'automation.changed', id });
    return id;
  }

  async function enableAutomation(id: string, existing: AutomationExistingChoice | undefined): Promise<void> {
    const kept = store.loadAutomations()[id];
    if (!kept) throw failure(404, '没有这个自动化任务。');
    const current = automationInUse(kept);
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    if (entry.enabled) return;
    applyExistingChoice(id, runner.trialOf(id, current.script), existing);
    entry.enabled = true;
    entry.consecutiveFailures = 0;
    if (current.schedule.kind === 'continuous') {
      delete entry.nextAt;
      store.saveStates(states);
      await scheduler.launchIfContinuous(id);
    } else {
      entry.nextAt = nextAutomationAt(current.schedule, nowOf());
      store.saveStates(states);
    }
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function disableAutomation(id: string): Promise<void> {
    if (!Object.hasOwn(store.loadAutomations(), id)) throw failure(404, '没有这个自动化任务。');
    scheduler.cancelRetry(id);
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    entry.enabled = false;
    delete entry.nextAt;
    store.saveStates(states);
    await runner.stopLive(id, '已停用');
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function startTrialAction(id: unknown): Promise<string> {
    if (typeof id !== 'string' || !id) throw failure(400, '缺少自动化任务编号。');
    const saved = store.loadAutomations();
    const hasSaved = Object.hasOwn(saved, id);
    const hasDraft = drafts.ids().includes(id);
    if (!hasSaved && !hasDraft) throw failure(404, '没有这个自动化任务。');
    const runnable = hasDraft
      ? drafts.runnable(id, !hasSaved)
      : { script: automationInUse(saved[id]!).script, continuous: automationInUse(saved[id]!).schedule.kind === 'continuous' };
    const trial = await runner.startTrial({
      targetId: id,
      ...(hasSaved && { automationId: id }),
      script: runnable.script,
      continuous: runnable.continuous,
    });
    return trial.runId;
  }

  async function removeAutomation(principal: Principal, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw failure(404, '没有这个自动化任务。');
    const saved = store.loadAutomations();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    scheduler.cancelRetry(id);
    await runner.stopLive(id, '已删除');
    await runner.stopTrial(id);
    runner.clearTrial(id);
    if (chats) await chats.eraseChats(principal, id);
    if (drafts.ids().includes(id)) drafts.remove(id);
    delete saved[id];
    store.saveAutomations(saved);
    const states = store.loadStates();
    delete states[id];
    store.saveStates(states);
    runner.removeFiles(id);
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function useVersion(id: string, version: unknown): Promise<void> {
    const saved = store.loadAutomations();
    const kept = saved[id]!;
    const before = automationInUse(kept);
    if (kept.official && version === undefined) {
      delete kept.using;
      delete kept.seen;
    } else {
      automationVersions.versionText(kept, version);
      kept.using = version as string;
    }
    store.saveAutomations(saved);
    const after = automationInUse(kept);
    runner.writeScriptFiles(id, after.script);
    await scheduler.applyScheduleChange(id, before, after);
    options.onChange?.({ kind: 'automation.changed', id });
  }

  async function change(principal: Principal, input: Record<string, unknown>): Promise<AutomationsReply> {
    const { action, id } = input;
    if (action === 'draft' && id === undefined) {
      const opened = drafts.openFresh(new Set(Object.keys(store.loadAutomations())));
      options.onChange?.({ kind: 'automation.changed', id: opened });
      return { ...read(), saved: opened };
    }
    if (action === 'delete') {
      await removeAutomation(principal, id);
      return read();
    }
    if (action === 'trial') return { ...read(), runId: await startTrialAction(id) };
    if (action === 'trial-stop') {
      if (typeof id !== 'string') throw failure(400, '缺少自动化任务编号。');
      await runner.stopTrial(id);
      return read();
    }
    const saved = store.loadAutomations();
    const exists = typeof id === 'string' && Object.hasOwn(saved, id);
    if (action === 'draft-change') {
      const { contentChanged } = drafts.write(id, input, !exists);
      if (contentChanged && typeof id === 'string') {
        await runner.stopTrial(id);
        runner.clearTrial(id);
      }
      options.onChange?.({ kind: 'automation.changed', ...(typeof id === 'string' && { id }) });
      return read();
    }
    if (action === 'draft-drop') {
      drafts.dir(id);
      const draftId = id as string;
      await runner.stopTrial(draftId);
      runner.clearTrial(draftId);
      if (chats) await (exists ? chats.putAway(principal, draftId) : chats.eraseChats(principal, draftId));
      drafts.remove(draftId);
      options.onChange?.({ kind: 'automation.changed', id: draftId });
      return read();
    }
    if (action === 'draft-save') {
      const choice = parseExistingChoice(input.existing);
      const savedId = exists
        ? await saveExisting(principal, id as string, input.anyway, input.overwrite, choice)
        : await saveFresh(principal, id, input.overwrite);
      return { ...read(), saved: savedId };
    }
    if (!exists) throw failure(404, '没有这个自动化任务。');
    const automationId = id as string;
    if (action === 'draft') {
      drafts.open(automationId, saved[automationId]!, automationInUse(saved[automationId]!));
      options.onChange?.({ kind: 'automation.changed', id: automationId });
      return { ...read(), saved: automationId };
    }
    if (action === 'use') {
      await useVersion(automationId, input.version);
      return read();
    }
    if (action === 'keep') {
      delete saved[automationId]!.seen;
      store.saveAutomations(saved);
      options.onChange?.({ kind: 'automation.changed', id: automationId });
      return read();
    }
    if (action === 'enable') {
      await enableAutomation(automationId, parseExistingChoice(input.existing));
      return read();
    }
    if (action === 'disable') {
      await disableAutomation(automationId);
      return read();
    }
    throw failure(400, '自动化请求无效。');
  }

  async function ensure(principal: Principal, id: unknown) {
    if (!chats) throw failure(503, '编辑会话未启用。');
    return await chats.ensure(principal, id);
  }

  return {
    read,
    detail,
    versions,
    readRun,
    listEvents,
    change: (principal: Principal, input: Record<string, unknown>) => serial(() => change(principal, input)),
    ensure: (principal: Principal, id: unknown) => serial(() => ensure(principal, id)),
    start: scheduler.start,
    stop: scheduler.stop,
    tick: scheduler.tick,
    resolveRun: runner.resolveRun,
    isReady: runner.isReady,
  };
}

export type Automations<Principal = ContractPrincipal> = ReturnType<typeof createAutomations<Principal>>;
