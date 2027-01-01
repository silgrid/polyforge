import { useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type { AutomationChange, AutomationDraft, AutomationSchedule } from '@polyforge/contract';

export type PendingAutomationFields = {
  name?: string;
  slug?: string;
  note?: string;
  script?: string;
  schedule?: AutomationSchedule;
  topics?: string[];
  timeoutText?: string;
};

export type AutomationDraftView = {
  name: string;
  slug: string;
  note: string;
  script: string;
  schedule?: AutomationSchedule;
  topics: string[];
  timeoutText: string;
};

type DraftEntry = {
  fields: PendingAutomationFields;
  error?: string;
};

type SendChange = (input: AutomationChange) => Promise<unknown>;

export function parseTimeoutText(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
    return { ok: false, error: '单次超时须为 1 到 1440 分钟的整数。' };
  }
  return { ok: true, value: parsed };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function savedValueOf(draft: AutomationDraft, key: keyof PendingAutomationFields): unknown {
  if (key === 'slug') return draft.slug ?? '';
  if (key === 'timeoutText') return draft.timeoutMinutes === undefined ? '' : String(draft.timeoutMinutes);
  return draft[key];
}

function mergeView(draft: AutomationDraft, fields: PendingAutomationFields | undefined): AutomationDraftView {
  return {
    name: fields?.name ?? draft.name,
    slug: fields?.slug ?? draft.slug ?? '',
    note: fields?.note ?? draft.note,
    script: fields?.script ?? draft.script,
    schedule: fields?.schedule ?? draft.schedule,
    topics: fields?.topics ?? draft.topics,
    timeoutText: fields?.timeoutText ?? (draft.timeoutMinutes === undefined ? '' : String(draft.timeoutMinutes)),
  };
}

function hasFields(fields: PendingAutomationFields): boolean {
  return Object.keys(fields).length > 0;
}

export function createAutomationDraftStore() {
  const entries = new Map<string, DraftEntry>();
  const inFlight = new Map<string, PendingAutomationFields>();
  const chains = new Map<string, Promise<boolean>>();
  const listeners = new Set<() => void>();
  let version = 0;

  const notify = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  function hasPending(id: string): boolean {
    const entry = entries.get(id);
    return Boolean(entry && (hasFields(entry.fields) || entry.error));
  }

  function view(draft: AutomationDraft): AutomationDraftView {
    return mergeView(draft, entries.get(draft.id)?.fields);
  }

  function update(draft: AutomationDraft, patch: (current: AutomationDraftView) => PendingAutomationFields): void {
    const current = view(draft);
    const delta = patch(current);
    const existing = entries.get(draft.id);
    const sending = inFlight.get(draft.id);
    const next: PendingAutomationFields = { ...(existing?.fields ?? {}) };
    for (const [rawKey, value] of Object.entries(delta)) {
      const key = rawKey as keyof PendingAutomationFields;
      if (value === undefined || (sameValue(value, savedValueOf(draft, key)) && sending?.[key] === undefined)) {
        delete next[key];
      } else {
        (next as Record<string, unknown>)[key] = value;
      }
    }
    if (hasFields(next)) entries.set(draft.id, { fields: next });
    else entries.delete(draft.id);
    notify();
  }

  function revertField(id: string, key: keyof PendingAutomationFields): void {
    const entry = entries.get(id);
    if (!entry) return;
    const next: PendingAutomationFields = { ...entry.fields };
    delete next[key];
    if (hasFields(next)) entries.set(id, { fields: next, ...(entry.error && { error: entry.error }) });
    else entries.delete(id);
    notify();
  }

  function clear(id: string): void {
    if (!entries.delete(id)) return;
    notify();
  }

  function dropRemoved(drafts: readonly AutomationDraft[]): void {
    const valid = new Set(drafts.map(row => row.id));
    let changed = false;
    for (const [id, entry] of entries) {
      if (!valid.has(id)) {
        entries.delete(id);
        changed = true;
        continue;
      }
      const server = drafts.find(row => row.id === id)!;
      if (server.problem) {
        const scriptOnly = entry.fields.script !== undefined ? { script: entry.fields.script } : {};
        if (!sameValue(scriptOnly, entry.fields)) {
          if (hasFields(scriptOnly)) entries.set(id, { fields: scriptOnly });
          else entries.delete(id);
          changed = true;
        }
      }
    }
    if (changed) notify();
  }

  async function runFlush(id: string, send: SendChange): Promise<boolean> {
    while (true) {
      const entry = entries.get(id);
      if (!entry || !hasFields(entry.fields)) return true;
      const snapshot: PendingAutomationFields = { ...entry.fields };
      const body: Record<string, unknown> = { action: 'draft-change', id };
      if (snapshot.timeoutText !== undefined) {
        const parsed = parseTimeoutText(snapshot.timeoutText);
        if (!parsed.ok) return false;
        body.timeoutMinutes = parsed.value;
      }
      for (const key of ['name', 'slug', 'note', 'script', 'schedule', 'topics'] as const) {
        if (snapshot[key] !== undefined) body[key] = snapshot[key];
      }
      inFlight.set(id, snapshot);
      try {
        await send(body as AutomationChange);
      } catch (caught) {
        const latest = entries.get(id);
        if (latest) entries.set(id, { fields: latest.fields, error: errorText(caught) });
        notify();
        return false;
      } finally {
        if (inFlight.get(id) === snapshot) inFlight.delete(id);
      }
      const latest = entries.get(id);
      if (!latest) return true;
      const remaining: PendingAutomationFields = { ...latest.fields };
      for (const key of Object.keys(snapshot) as (keyof PendingAutomationFields)[]) {
        if (sameValue(remaining[key], snapshot[key])) delete remaining[key];
      }
      if (hasFields(remaining)) entries.set(id, { fields: remaining });
      else entries.delete(id);
      notify();
    }
  }

  function flush(id: string, send: SendChange): Promise<boolean> {
    const prev = chains.get(id);
    const next = prev ? prev.catch(() => true).then(() => runFlush(id, send)) : runFlush(id, send);
    const tracked = next.finally(() => {
      if (chains.get(id) === tracked) chains.delete(id);
    });
    chains.set(id, tracked);
    return tracked;
  }

  function writesDone(id: string): Promise<void> {
    return (chains.get(id) ?? Promise.resolve(true)).then(() => undefined);
  }

  function useDraftState(draft: AutomationDraft) {
    useSyncExternalStore(subscribe, () => version);
    const entry = entries.get(draft.id);
    const current = mergeView(draft, entry?.fields);
    const timeoutCheck = current.schedule?.kind === 'continuous'
      ? { ok: true as const, value: null }
      : parseTimeoutText(current.timeoutText);
    return {
      current,
      unsaved: hasPending(draft.id),
      error: entry?.error,
      timeoutError: timeoutCheck.ok ? undefined : timeoutCheck.error,
    };
  }

  function useUnsavedDrafts(drafts: readonly AutomationDraft[]): AutomationDraft[] {
    useSyncExternalStore(subscribe, () => version);
    return drafts.filter(row => !row.untouched || hasPending(row.id));
  }

  return {
    hasPending,
    errorOf: (id: string) => entries.get(id)?.error,
    anyUnsaved: () => [...entries.keys()].some(hasPending),
    view,
    update,
    revertField,
    clear,
    dropRemoved,
    flush,
    writesDone,
    useDraftState,
    useUnsavedDrafts,
  };
}

export const automationDraftStore = createAutomationDraftStore();
export const automationTextUnsaved = automationDraftStore.anyUnsaved;
