import {
  type Agent, type AutomationDetailReply, type AutomationDraft, type AutomationEventsReply,
  type AutomationExistingChoice, type AutomationRunOutputReply, type AutomationsReply,
  type AutomationTrial, type AutomationTrialEvent, type AutomationVersions, type Principal as ContractPrincipal,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { createDraftChats } from '@polyforge/session/host';
import { automationAuthoring, createAutomationDrafts } from './drafts.ts';
import type { EventStore } from './events.ts';
import { createAutomationRunner, type AutomationTiming } from './runner.ts';
import { nextAutomationAt } from './schedule.ts';
import { createAutomationScheduler, type AutomationNotice } from './scheduler.ts';
import { createAutomationShares } from './shares.ts';
import { automationInUse, automationVersions, createAutomationStore } from './store.ts';

export type { AutomationNotice };

export type DraftChatPort<Principal> = (spec: {
  home: (id: string) => string; dir: (id: unknown) => string; authoring: Agent;
}) => ReturnType<typeof createDraftChats<Principal>>;

export type AutomationsOptions<Principal> = {
  state: string;
  events: EventStore;
  draftChats?: DraftChatPort<Principal>;
  notify?: (notice: AutomationNotice) => void;
  onChange?: (detail: { kind: string; id?: string }) => void;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  secrets?: readonly string[];
  log?: (line: string) => void;
  timing?: AutomationTiming;
};

function parseExisting(raw: unknown): AutomationExistingChoice | undefined {
  if (raw === undefined || raw === 'skip' || raw === 'send') return raw;
  throw failure(400, 'existing 只能是 skip 或 send。');
}

export function createAutomations<Principal>(options: AutomationsOptions<Principal>) {
  const { state, events } = options;
  const nowOf = options.now ?? (() => Date.now());
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });
  const changed = (id?: string) => options.onChange?.({ kind: 'automation.changed', ...(id && { id }) });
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
    state, events, now: nowOf, env: options.env, secrets: options.secrets, log, timing: options.timing,
    onTrialChanged: id => options.onChange?.({ kind: 'trial.changed', id }),
  });
  const scheduler = createAutomationScheduler({
    store, runner, serial, now: nowOf, log, notify: options.notify, onChange: options.onChange, timing: options.timing,
  });
  const shares = createAutomationShares({ store, runner, scheduler, serial, changed });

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

  function requireExisting(pending: AutomationTrialEvent[], existing: AutomationExistingChoice | undefined): void {
    if (pending.length === 0 || existing !== undefined) return;
    throw failure(409, `现在就有 ${pending.length} 条事件，要处理吗？`, { reason: 'existing-events', count: pending.length, events: pending });
  }

  function applyExisting(automationId: string, trial: AutomationTrial | undefined, existing: AutomationExistingChoice | undefined): void {
    const pending = pendingEventsOf(trial);
    requireExisting(pending, existing);
    if (pending.length === 0) return;
    if (existing === 'skip') {
      events.markSeen(pending.map(({ topic, id }) => ({ topic, id })));
      return;
    }
    for (const ev of pending) {
      events.send({
        topic: ev.topic, id: ev.id, title: ev.title, ...(ev.data !== undefined && { data: ev.data }),
        mode: 'live', source: 'automation', automationId, runId: trial!.runId,
      });
    }
  }

  function read(): AutomationsReply {
    const saved = store.loadAutomations();
    const states = store.loadStates();
    const automations = Object.keys(saved).map(id => {
      const kept = saved[id]!;
      return store.projectRow(id, kept, states[id], runner.trialOf(id, automationInUse(kept).script), runner.isLiveRunning(id));
    });
    const draftRows = drafts.ids().map((id): AutomationDraft => {
      const base = Object.hasOwn(saved, id) ? drafts.read(id, { kept: saved[id]!, inUse: automationInUse(saved[id]!) }) : drafts.read(id);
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
    return {
      ...(automation && { automation }),
      ...(draft && { draft }),
      runs: automation?.runs ?? [],
      events: automation ? events.list({ automationId: id, limit: 50 }) : [],
      pendingEvents: pendingEventsOf(draft?.trial ?? automation?.trial),
    };
  }

  function versions(id: unknown): AutomationVersions {
    const saved = store.loadAutomations();
    if (typeof id !== 'string' || !Object.hasOwn(saved, id)) throw failure(404, '没有这个自动化任务。');
    return automationVersions.versionsReply(saved[id]!, automationInUse(saved[id]!));
  }

  function readRun(id: string, runId: string): AutomationRunOutputReply {
    if (!Object.hasOwn(store.loadAutomations(), id)) throw failure(404, '没有这个自动化任务。');
    const run = store.loadStates()[id]?.runs.find(item => item.id === runId);
    if (!run) throw failure(404, '没有这次运行记录。');
    const logContent = runner.readLog(id, runId);
    return { run, output: logContent?.output ?? run.outputTail ?? '', ...(logContent?.truncated && { truncated: true }) };
  }

  async function saveFresh(principal: Principal, id: unknown, overwrite: unknown): Promise<string> {
    const draftId = id as string;
    const first = drafts.prepareFreshSave(draftId, overwrite);
    if (Object.hasOwn(store.loadAutomations(), first.slug)) throw failure(409, `调用名「${first.slug}」已被占用，请换一个。`, { reason: 'taken' });
    await runner.stopTrial(draftId);
    const carried = runner.trialOf(draftId, first.text.script);
    if (chats) await chats.eraseChats(principal, draftId);
    const { slug, text } = drafts.prepareFreshSave(draftId, overwrite);
    const saved = store.loadAutomations();
    if (Object.hasOwn(saved, slug)) throw failure(409, `调用名「${slug}」已被占用，请换一个。`, { reason: 'taken' });
    saved[slug] = automationVersions.addVersion({}, text);
    store.saveAutomations(saved);
    runner.writeScriptFiles(slug, text.script);
    drafts.remove(draftId);
    runner.clearTrial(draftId);
    if (carried && carried.status !== 'running' && text.script === first.text.script) runner.setTrial(slug, text.script, carried);
    changed(slug);
    return slug;
  }

  async function saveExisting(
    principal: Principal, id: string, anyway: unknown, overwrite: unknown, existing: AutomationExistingChoice | undefined,
  ): Promise<string> {
    const before = store.loadAutomations()[id]!;
    const beforeUse = automationInUse(before);
    const preview = drafts.prepareExistingSave(id, before, beforeUse, anyway, overwrite);
    await runner.stopTrial(id);
    if (store.loadStates()[id]?.enabled && preview !== undefined) {
      requireExisting(pendingEventsOf(runner.trialOf(id, preview.script)), existing);
    }
    if (chats) await chats.putAway(principal, id);
    const saved = store.loadAutomations();
    const kept = saved[id]!;
    const text = drafts.prepareExistingSave(id, kept, automationInUse(kept), anyway, overwrite);
    if (text !== undefined) {
      const nowEnabled = store.loadStates()[id]?.enabled === true;
      const trial = runner.trialOf(id, text.script);
      if (nowEnabled) requireExisting(pendingEventsOf(trial), existing);
      saved[id] = overwrite === true ? automationVersions.replaceVersion(kept, text) : automationVersions.addVersion(kept, text);
      store.saveAutomations(saved);
      runner.writeScriptFiles(id, text.script);
      if (nowEnabled) applyExisting(id, trial, existing);
      await scheduler.applyScheduleChange(id, beforeUse, text);
    }
    drafts.remove(id);
    changed(id);
    return id;
  }

  async function enableAutomation(id: string, existing: AutomationExistingChoice | undefined): Promise<void> {
    const current = automationInUse(store.loadAutomations()[id]!);
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    if (entry.enabled) return;
    applyExisting(id, runner.trialOf(id, current.script), existing);
    entry.enabled = true;
    entry.consecutiveFailures = 0;
    entry.scheduled = { ...current.schedule };
    if (current.schedule.kind === 'continuous') {
      delete entry.nextAt;
      store.saveStates(states);
      await scheduler.launchIfContinuous(id);
    } else {
      entry.nextAt = nextAutomationAt(current.schedule, nowOf());
      store.saveStates(states);
    }
    changed(id);
  }

  async function disableAutomation(id: string): Promise<void> {
    scheduler.cancelRetry(id);
    const states = store.loadStates();
    const entry = store.stateOf(states, id);
    entry.enabled = false;
    delete entry.nextAt;
    delete entry.scheduled;
    store.saveStates(states);
    await runner.stopLive(id, '已停用');
    changed(id);
  }

  async function removeAutomation(principal: Principal, id: string): Promise<void> {
    scheduler.cancelRetry(id);
    await runner.stopLive(id, '已删除');
    await runner.stopTrial(id);
    runner.clearTrial(id);
    if (chats) await chats.eraseChats(principal, id);
    if (drafts.ids().includes(id)) drafts.remove(id);
    const saved = store.loadAutomations();
    delete saved[id];
    store.saveAutomations(saved);
    const states = store.loadStates();
    delete states[id];
    store.saveStates(states);
    runner.removeFiles(id);
    changed(id);
  }

  async function change(principal: Principal, input: Record<string, unknown>): Promise<AutomationsReply> {
    const { action, id } = input;
    if (action === 'draft' && id === undefined) {
      const opened = drafts.openFresh(new Set(Object.keys(store.loadAutomations())));
      changed(opened);
      return { ...read(), saved: opened };
    }
    const saved = store.loadAutomations();
    const exists = typeof id === 'string' && Object.hasOwn(saved, id);
    if (action === 'trial') {
      if (typeof id !== 'string' || !id) throw failure(400, '缺少自动化任务编号。');
      const hasDraft = drafts.ids().includes(id);
      if (!exists && !hasDraft) throw failure(404, '没有这个自动化任务。');
      const runnable = hasDraft
        ? drafts.runnable(id, !exists)
        : { script: automationInUse(saved[id]!).script, continuous: automationInUse(saved[id]!).schedule.kind === 'continuous' };
      const trial = await runner.startTrial({ targetId: id, ...(exists && { automationId: id }), ...runnable });
      return { ...read(), runId: trial.runId };
    }
    if (action === 'trial-stop') {
      if (typeof id !== 'string') throw failure(400, '缺少自动化任务编号。');
      await runner.stopTrial(id);
      return read();
    }
    if (action === 'draft-change') {
      const { contentChanged } = drafts.write(id, input, !exists);
      if (contentChanged && typeof id === 'string') {
        await runner.stopTrial(id);
        runner.clearTrial(id);
      }
      changed(typeof id === 'string' ? id : undefined);
      return read();
    }
    if (action === 'draft-drop') {
      drafts.dir(id);
      const draftId = id as string;
      await runner.stopTrial(draftId);
      runner.clearTrial(draftId);
      if (chats) await (exists ? chats.putAway(principal, draftId) : chats.eraseChats(principal, draftId));
      drafts.remove(draftId);
      changed(draftId);
      return read();
    }
    if (action === 'draft-save') {
      const choice = parseExisting(input.existing);
      const savedId = exists
        ? await saveExisting(principal, id as string, input.anyway, input.overwrite, choice)
        : await saveFresh(principal, id, input.overwrite);
      return { ...read(), saved: savedId };
    }
    if (!exists) throw failure(404, '没有这个自动化任务。');
    const automationId = id as string;
    if (action === 'delete') {
      await removeAutomation(principal, automationId);
      return read();
    }
    if (action === 'draft') {
      drafts.open(automationId, saved[automationId]!, automationInUse(saved[automationId]!));
      changed(automationId);
      return { ...read(), saved: automationId };
    }
    if (action === 'use') {
      const kept = saved[automationId]!;
      const before = automationInUse(kept);
      if (kept.official && input.version === undefined) {
        delete kept.using;
        delete kept.seen;
      } else {
        automationVersions.versionText(kept, input.version);
        kept.using = input.version as string;
      }
      store.saveAutomations(saved);
      const after = automationInUse(kept);
      runner.writeScriptFiles(automationId, after.script);
      await scheduler.applyScheduleChange(automationId, before, after);
      changed(automationId);
      return read();
    }
    if (action === 'keep') {
      delete saved[automationId]!.seen;
      store.saveAutomations(saved);
      changed(automationId);
      return read();
    }
    if (action === 'enable') {
      await enableAutomation(automationId, parseExisting(input.existing));
      return read();
    }
    if (action === 'disable') {
      await disableAutomation(automationId);
      return read();
    }
    throw failure(400, '自动化请求无效。');
  }

  return {
    read, detail, versions, readRun, shares,
    listEvents: (filter: { topic?: string; automationId?: string; limit?: number } = {}): AutomationEventsReply => ({
      events: events.list(filter),
    }),
    change: (principal: Principal, input: Record<string, unknown>) => serial(() => change(principal, input)),
    ensure: (principal: Principal, id: unknown) => serial(() => {
      if (!chats) throw failure(503, '编辑会话未启用。');
      return chats.ensure(principal, id);
    }),
    start: scheduler.start, stop: scheduler.stop, tick: scheduler.tick,
    resolveRun: runner.resolveRun, isReady: runner.isReady,
  };
}

export type Automations<Principal = ContractPrincipal> = ReturnType<typeof createAutomations<Principal>>;
