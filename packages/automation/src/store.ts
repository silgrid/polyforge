import { join } from 'node:path';
import {
  object as record,
  type AgentTextChange,
  type Automation,
  type AutomationRun,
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
  consecutiveFailures?: number;
  runs: AutomationRun[];
};
export type SavedAutomationStates = Record<string, StoredAutomationState>;

export function pickAutomationText(text: AutomationText): AutomationText {
  return {
    name: text.name,
    note: text.note,
    script: text.script,
    schedule: structuredClone(text.schedule),
    topics: [...text.topics],
    ...(text.timeoutMinutes !== undefined && { timeoutMinutes: text.timeoutMinutes }),
  };
}

function automationChanges(before: AutomationText, after: AutomationText): AgentTextChange[] {
  const fields: [string, string, string][] = [
    ['name', before.name, after.name],
    ['note', before.note, after.note],
    ['schedule', formatScheduleText(before.schedule), formatScheduleText(after.schedule)],
    ['topics', before.topics.join('\n'), after.topics.join('\n')],
    [
      'timeoutMinutes',
      before.timeoutMinutes ? String(before.timeoutMinutes) : '',
      after.timeoutMinutes ? String(after.timeoutMinutes) : '',
    ],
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

export function automationInUse(kept: KeptAutomation): AutomationInUse {
  const content = kept.using ? automationVersions.versionText(kept, kept.using) : kept.official!;
  return { ...pickAutomationText(content), ...(kept.using && { version: kept.using }) };
}

export function emptyAutomationState(): StoredAutomationState {
  return { enabled: false, runs: [] };
}

export function createAutomationStore(state: string) {
  const automationsFile = join(state, 'automations.json');
  const stateFile = join(state, 'automation-state.json');

  function loadAutomations(): SavedAutomations {
    try {
      const parsed = record(JSON.parse(textIn(automationsFile) ?? '{}'));
      if (parsed) return parsed as SavedAutomations;
    } catch {}
    throw failure(500, `自动化任务的设置读不出来，没有改动它：${automationsFile}`);
  }

  function saveAutomations(data: SavedAutomations): void {
    try { writeFileAtomic(automationsFile, `${JSON.stringify(data, null, 2)}\n`); }
    catch { throw failure(503, '无法保存自动化任务。'); }
  }

  function loadStates(): SavedAutomationStates {
    try {
      const parsed = record(JSON.parse(textIn(stateFile) ?? '{}'));
      if (parsed) return parsed as SavedAutomationStates;
    } catch {}
    throw failure(500, `自动化任务的状态读不出来，没有改动它：${stateFile}`);
  }

  function saveStates(data: SavedAutomationStates): void {
    try { writeFileAtomic(stateFile, `${JSON.stringify(data, null, 2)}\n`); }
    catch { throw failure(503, '无法保存自动化任务状态。'); }
  }

  function stateOf(states: SavedAutomationStates, id: string): StoredAutomationState {
    if (!states[id]) states[id] = emptyAutomationState();
    return states[id]!;
  }

  function upsertRun(entry: StoredAutomationState, run: AutomationRun): void {
    const idx = entry.runs.findIndex(item => item.id === run.id);
    if (idx >= 0) entry.runs[idx] = run;
    else entry.runs.unshift(run);
    if (entry.runs.length > MAX_RUN_HISTORY) entry.runs = entry.runs.slice(0, MAX_RUN_HISTORY);
  }

  function recordOrphans(orphans: readonly OrphanedRun[], saved: SavedAutomations, at: number): void {
    if (orphans.length === 0) return;
    const states = loadStates();
    for (const orphan of orphans) {
      if (!orphan.automationId) continue;
      const entry = stateOf(states, orphan.automationId);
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
      if (kept && automationInUse(kept).schedule.kind === 'once') {
        entry.enabled = false;
        delete entry.nextAt;
      }
    }
    saveStates(states);
  }

  function projectRow(
    id: string,
    kept: KeptAutomation,
    entry: StoredAutomationState,
    trial: AutomationTrial | undefined,
    isRunning: boolean,
  ): Automation {
    const current = automationInUse(kept);
    const shared = automationVersions.sharedMarks(kept);
    return {
      id,
      name: current.name,
      note: current.note,
      script: current.script,
      schedule: current.schedule,
      topics: current.topics,
      ...(current.timeoutMinutes !== undefined && { timeoutMinutes: current.timeoutMinutes }),
      enabled: entry.enabled,
      ...(current.version && { version: current.version }),
      ...(kept.seen && { news: true }),
      ...(kept.origin && { origin: kept.origin }),
      ...(shared.length > 0 && { shared }),
      ...(entry.enabled && entry.nextAt !== undefined && { nextAt: entry.nextAt }),
      ...(entry.runs[0] && { lastRun: entry.runs[0] }),
      runs: entry.runs,
      ...(trial && { trial }),
      running: isRunning,
      ...(entry.consecutiveFailures ? { consecutiveFailures: entry.consecutiveFailures } : {}),
    };
  }

  return {
    loadAutomations,
    saveAutomations,
    loadStates,
    saveStates,
    stateOf,
    upsertRun,
    recordOrphans,
    projectRow,
  };
}
