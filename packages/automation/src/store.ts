import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  object as record,
  type AgentTextChange,
  type Automation,
  type AutomationRun,
  type AutomationSchedule,
  type AutomationText,
  type AutomationTrial,
  type ShareOrigin,
} from '@polyforge/contract';
import { failure, writeFileAtomic } from '@polyforge/kernel';
import { createVersions, linesBetween, textIn, type Versions } from '@polyforge/session/host';
import type { AutomationInUse } from './drafts.ts';
import type { OrphanedRun } from './runner.ts';
import { formatScheduleText } from './schedule.ts';

export const MAX_RUN_HISTORY = 20;

export type KeptAutomation = Versions<AutomationText> & { origin?: ShareOrigin };
export type SavedAutomations = Record<string, KeptAutomation>;
export type StoredAutomationState = {
  enabled: boolean;
  nextAt?: number;
  scheduled?: AutomationSchedule;
  consecutiveFailures?: number;
  runs: AutomationRun[];
};
export type SavedAutomationStates = Record<string, StoredAutomationState>;

export function pickAutomationText(text: AutomationText): AutomationText {
  return {
    name: text.name,
    note: text.note,
    script: text.script,
    schedule: { ...text.schedule },
    topics: [...text.topics],
    ...(text.timeoutMinutes !== undefined && { timeoutMinutes: text.timeoutMinutes }),
  };
}

export function automationChanges(before: AutomationText, after: AutomationText): AgentTextChange[] {
  const fields: [string, string, string][] = [
    ['name', before.name, after.name],
    ['note', before.note, after.note],
    ['schedule', formatScheduleText(before.schedule), formatScheduleText(after.schedule)],
    ['topics', before.topics.join('\n'), after.topics.join('\n')],
    ['timeoutMinutes', String(before.timeoutMinutes ?? ''), String(after.timeoutMinutes ?? '')],
    ['script', before.script, after.script],
  ];
  return fields
    .filter(([, oldVal, newVal]) => oldVal !== newVal)
    .map(([part, oldVal, newVal]) => ({ part, lines: linesBetween(oldVal, newVal) }));
}

export const automationVersions = createVersions<AutomationText>({
  pick: pickAutomationText,
  changes: automationChanges,
});

export function shouldDisableAfterOnceRun(
  startedSchedule: AutomationSchedule | undefined,
  currentSchedule: AutomationSchedule | undefined,
): boolean {
  return startedSchedule?.kind === 'once'
    && currentSchedule !== undefined
    && isDeepStrictEqual(startedSchedule, currentSchedule);
}

export function automationInUse(kept: KeptAutomation): AutomationInUse {
  const content = kept.using ? automationVersions.versionText(kept, kept.using) : kept.official!;
  return { ...pickAutomationText(content), ...(kept.using && { version: kept.using }) };
}

function jsonStore<T extends Record<string, unknown>>(file: string, label: string) {
  return {
    load(): T {
      try {
        const parsed = record(JSON.parse(textIn(file) ?? '{}'));
        if (parsed) return parsed as T;
      } catch {}
      throw failure(500, `${label}读不出来，没有改动它：${file}`);
    },
    save(data: T): void {
      try { writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`); }
      catch { throw failure(503, `无法保存${label}。`); }
    },
  };
}

export function createAutomationStore(state: string) {
  const automations = jsonStore<SavedAutomations>(join(state, 'automations.json'), '自动化任务的设置');
  const states = jsonStore<SavedAutomationStates>(join(state, 'automation-state.json'), '自动化任务的状态');

  function stateOf(all: SavedAutomationStates, id: string): StoredAutomationState {
    return (all[id] ??= { enabled: false, runs: [] });
  }

  function upsertRun(entry: StoredAutomationState, run: AutomationRun): void {
    const idx = entry.runs.findIndex(item => item.id === run.id);
    if (idx >= 0) entry.runs[idx] = run;
    else entry.runs.unshift(run);
    if (entry.runs.length > MAX_RUN_HISTORY) entry.runs = entry.runs.slice(0, MAX_RUN_HISTORY);
  }

  function recordOrphans(orphans: readonly OrphanedRun[], saved: SavedAutomations, at: number): void {
    if (orphans.length === 0) return;
    const all = states.load();
    for (const orphan of orphans) {
      if (!orphan.automationId) continue;
      const entry = stateOf(all, orphan.automationId);
      upsertRun(entry, {
        id: orphan.runId,
        startedAt: orphan.startedAt,
        endedAt: at,
        durationMs: Math.max(0, at - orphan.startedAt),
        status: 'restarted',
        reason: '主机重启',
        ...(orphan.outputTail !== undefined && { outputTail: orphan.outputTail }),
      });
      const kept = saved[orphan.automationId];
      const currentSchedule = kept ? automationInUse(kept).schedule : undefined;
      if (shouldDisableAfterOnceRun(orphan.schedule, currentSchedule)) {
        entry.enabled = false;
        delete entry.nextAt;
        delete entry.scheduled;
      }
    }
    states.save(all);
  }

  function projectRow(
    id: string,
    kept: KeptAutomation,
    entry: StoredAutomationState | undefined,
    trial: AutomationTrial | undefined,
    isRunning: boolean,
  ): Automation {
    const current = automationInUse(kept);
    const row = entry ?? { enabled: false, runs: [] };
    const shared = automationVersions.sharedMarks(kept);
    return {
      id,
      ...current,
      enabled: row.enabled,
      ...(kept.seen && { news: true }),
      ...(kept.origin && { origin: kept.origin }),
      ...(shared.length > 0 && { shared }),
      ...(row.enabled && row.nextAt !== undefined && { nextAt: row.nextAt }),
      ...(row.runs[0] && { lastRun: row.runs[0] }),
      runs: row.runs,
      ...(trial && { trial }),
      running: isRunning,
      ...(row.consecutiveFailures ? { consecutiveFailures: row.consecutiveFailures } : {}),
    };
  }

  return {
    loadAutomations: automations.load,
    saveAutomations: automations.save,
    loadStates: states.load,
    saveStates: states.save,
    stateOf,
    upsertRun,
    recordOrphans,
    projectRow,
  };
}
