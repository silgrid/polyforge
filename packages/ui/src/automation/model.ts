import type {
  Automation,
  AutomationRunStatus,
  AutomationSchedule,
  AutomationTrialEvent,
} from '@polyforge/contract';
import { HostError, libraryTags, timerScheduleText } from '@polyforge/ui/kit/browser';
import type { LibraryTag, LibraryTagTone } from '@polyforge/ui/kit/browser';

export function scheduleSummary(schedule: AutomationSchedule): string {
  if (schedule.kind === 'continuous') return '持续运行';
  if (schedule.kind === 'once') return `单次 ${schedule.at}`;
  if ('everyMinutes' in schedule) return `每 ${schedule.everyMinutes} 分钟`;
  return timerScheduleText({ at: schedule.at, days: schedule.days, every: schedule.everyHours });
}

export function scheduleDetailText(schedule: AutomationSchedule): string {
  if (schedule.kind === 'continuous') return '持续运行（主机运行时一直保持运行）';
  if (schedule.kind === 'once') return `单次 · ${schedule.at}（${schedule.zone}）`;
  if ('everyMinutes' in schedule) return `每 ${schedule.everyMinutes} 分钟`;
  return `${timerScheduleText({ at: schedule.at, days: schedule.days, every: schedule.everyHours })}（${schedule.zone}）`;
}

export function automationTypeTag(schedule: AutomationSchedule): LibraryTag {
  if (schedule.kind === 'continuous') return { label: '持续运行' };
  if (schedule.kind === 'once') return { label: '单次' };
  return { label: '重复' };
}

export function automationStatusTags(
  row: Pick<Automation, 'enabled' | 'running' | 'lastRun' | 'consecutiveFailures'>,
): LibraryTag[] {
  if (row.enabled) {
    if (row.running) return [{ label: '运行中', tone: 'blue' }];
    if (row.lastRun?.status === 'failed' || row.lastRun?.status === 'timeout') {
      return [{ label: '已启用', tone: 'green' }, { label: '最近失败', tone: 'red' }];
    }
    return [{ label: '已启用', tone: 'green' }];
  }
  if ((row.consecutiveFailures ?? 0) >= 6) return [{ label: '已停用', tone: 'red' }];
  return [{ label: '已停用' }];
}

export function automationTags(row: Automation): LibraryTag[] {
  return libraryTags({
    builtin: false,
    origin: row.origin,
    author: row.origin?.by,
    typeTags: [automationTypeTag(row.schedule)],
    modified: Boolean(row.origin && row.version),
    officialNews: Boolean(row.news),
    statusTags: automationStatusTags(row),
  });
}

export function automationVersionLabel(row: Pick<Automation, 'version' | 'origin'>): string | undefined {
  if (row.version) return row.version;
  if (row.origin) return `AIHub ${row.origin.version}`;
  return undefined;
}

const runStatuses: Record<AutomationRunStatus, { label: string; tone?: LibraryTagTone }> = {
  running: { label: '运行中', tone: 'blue' },
  ok: { label: '成功', tone: 'green' },
  failed: { label: '失败', tone: 'red' },
  timeout: { label: '超时', tone: 'red' },
  skipped: { label: '已跳过', tone: 'amber' },
  missed: { label: '错过', tone: 'amber' },
  restarted: { label: '主机重启' },
  stopped: { label: '已停止' },
};

export function runStatusInfo(status: AutomationRunStatus): { label: string; tone?: LibraryTagTone } {
  return runStatuses[status];
}

export function filterAutomations(rows: readonly Automation[], query: string): Automation[] {
  const words = query.trim().toLowerCase();
  if (!words) return [...rows];
  return rows.filter(row => {
    const haystack = [row.name, row.id, row.note, row.origin?.by ?? '', ...row.topics].join('\n').toLowerCase();
    return haystack.includes(words);
  });
}

export function existingEventsFromError(error: unknown): AutomationTrialEvent[] | undefined {
  if (!(error instanceof HostError) || error.status !== 409) return undefined;
  if (error.body.reason !== 'existing-events' || !Array.isArray(error.body.events)) return undefined;
  return error.body.events as AutomationTrialEvent[];
}
