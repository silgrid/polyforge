import { harnessFacts, isCandidateHarness } from '@polyforge/contract';
import type { AgentTimerRow, RowLive } from '@polyforge/contract';

const units = ['KB', 'MB', 'GB', 'TB'] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

const pad = (value: number) => String(value).padStart(2, '0');
export const weekdays = ['一', '二', '三', '四', '五', '六', '日'] as const;

export function timerScheduleText(timer: Pick<AgentTimerRow, 'at' | 'days' | 'every'>): string {
  if (timer.days?.length) {
    const names = [...timer.days].sort((a, b) => a - b).map(day => weekdays[day - 1]).join('、');
    return `每周${names} ${timer.at}`;
  }
  if (timer.every) return `每隔 ${timer.every} 小时`;
  return `每天 ${timer.at}`;
}

function zonedParts(at: number, zone?: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: zone || undefined,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const values = { year: 0, month: 0, day: 0, hour: 0, minute: 0 };
  for (const part of formatter.formatToParts(at)) {
    if (part.type in values) values[part.type as keyof typeof values] = Number(part.value);
  }
  return values;
}

export function zonedDayMinute(at: number, zone?: string, now: number = Date.now()): string {
  const target = zonedParts(at, zone);
  const current = zonedParts(now, zone);
  const targetDay = Date.UTC(target.year, target.month - 1, target.day);
  const currentDay = Date.UTC(current.year, current.month - 1, current.day);
  const diff = Math.round((targetDay - currentDay) / 86_400_000);
  const clock = `${pad(target.hour)}:${pad(target.minute)}`;
  if (diff === 0) return `今天 ${clock}`;
  if (diff === 1) return `明天 ${clock}`;
  if (diff === -1) return `昨天 ${clock}`;
  if (Math.abs(diff) < 7) {
    const weekday = new Date(targetDay).getUTCDay() || 7;
    return `周${weekdays[weekday - 1]} ${clock}`;
  }
  const day = `${pad(target.month)}-${pad(target.day)}`;
  return target.year === current.year ? `${day} ${clock}` : `${target.year}-${day} ${clock}`;
}

export function absoluteTime(at: number | string | Date): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function dateMinute(at: number | string | Date, now: number = Date.now()): string {
  const text = absoluteTime(at).slice(0, -3);
  const year = absoluteTime(now).slice(0, 5);
  return text.startsWith(year) ? text.slice(year.length) : text;
}

export function clockMinute(at: number | string | Date, now: number = Date.now()): string {
  const text = dateMinute(at, now);
  return text.slice(0, -6) === dateMinute(now, now).slice(0, -6) ? text.slice(-5) : text;
}

export function dateText(at: number | string | Date): string {
  const date = new Date(at);
  return `${date.getMonth() + 1}-${pad(date.getDate())}`;
}

export function dayText(at: number | string | Date): string {
  const date = new Date(at);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function clockText(at: number | string | Date): string {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function budgetText(budget: string | undefined): string {
  const value = budget?.trim();
  if (!value) return '';
  const parts: string[] = [];
  let at = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    if (match.index !== at) return value;
    const amount = match[1]!;
    const unit = match[2]!;
    parts.push(unit === 'h' ? `${amount} 小时` : unit === 'm' ? `${amount} 分钟` : unit === 's' ? `${amount} 秒` : `${amount} 毫秒`);
    at = match.index + match[0].length;
  }
  if (!at || at !== value.length) return value;
  if (parts.length > 1 && parts.at(-1)?.endsWith(' 分钟')) {
    parts[parts.length - 1] = parts.at(-1)!.replace(/ 分钟$/, ' 分');
  }
  return parts.join(' ');
}

export function formatDuration(ms: number, coarse = false): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (coarse) {
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`;
    return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  }
  const seconds = total % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds} 秒`;
}

export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
}

export const harnessName = (name: string) => isCandidateHarness(name) ? harnessFacts[name].displayName : name;

export function modelText(live: Pick<RowLive, 'harness' | 'model'> | undefined): string | undefined {
  if (!live?.harness && !live?.model) return;
  const harness = live.harness ? harnessName(live.harness) : '';
  return live.model ? [harness, live.model].filter(Boolean).join(' · ') : `${harness} · 默认模型`;
}
