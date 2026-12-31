import { harnessFacts, isCandidateHarness } from '@polyforge/contract';
import type { RowLive } from '@polyforge/contract';

const units = ['KB', 'MB', 'GB', 'TB'] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

const pad = (value: number) => String(value).padStart(2, '0');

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
