// The pages write every size, moment and length of time through these.

const units = ['KB', 'MB', 'GB', 'TB'] as const;

/** 1024 to a unit, written KB/MB/GB: 「512 B」「3.4 KB」「6 MB」「1.2 GB」. Not a number, or below zero, reads 0 B. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** Local time, 「2026-12-02 14:03:05」. Empty for a value that is no time. */
export function absoluteTime(at: number | string | Date): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Local time: 「12-04 19:30」 within `now`'s year, 「2025-12-04 19:30」 in another. Empty for a value that is no time. */
export function dateMinute(at: number | string | Date, now: number = Date.now()): string {
  const text = absoluteTime(at).slice(0, -3);
  const year = absoluteTime(now).slice(0, 5);
  return text.startsWith(year) ? text.slice(year.length) : text;
}

/** 「19:30」 today, 「12-04 19:30」 on another day. */
export function clockMinute(at: number | string | Date, now: number = Date.now()): string {
  const text = dateMinute(at, now);
  return text.slice(0, -6) === dateMinute(now, now).slice(0, -6) ? text.slice(-5) : text;
}

/** 14 秒, then 3 分 5 秒, then 1 小时 2 分 5 秒; `coarse`: 45 秒, 39 分钟, 2 小时 34 分, 3 天 2 小时. */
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

/** 「9:05」 (minutes:seconds), rounded up to a whole second. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
}
