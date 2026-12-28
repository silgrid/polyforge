import type { Session } from '@polyforge/contract';

export const defaultRecentDays = 15;
export const maxRecentDays = 365;
const maxRules = 64;
const maxRuleLength = 200;
const day = 24 * 60 * 60 * 1000;

export function hideRules(lines: readonly string[]): string[] {
  const rules = lines.map(line => line.trim().slice(0, maxRuleLength)).filter(Boolean);
  return [...new Set(rules)].slice(0, maxRules);
}

export function recentDays(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maxRecentDays ? value : undefined;
}

export function matchesHideRules(row: Pick<Session, 'title'>, rules: readonly string[]): boolean {
  const title = row.title.toLowerCase();
  return rules.some(rule => title.includes(rule.toLowerCase()));
}

export function outsideRecentDays(row: Pick<Session, 'modified'>, days: number, now: number): boolean {
  return days > 0 && row.modified !== undefined && now - row.modified >= days * day;
}

export type SessionFilter = { rules: readonly string[]; showFiltered: boolean; days: number };

export function filterSessions<T extends Pick<Session, 'id' | 'title' | 'modified'>>(rows: readonly T[], filter: SessionFilter,
  keep: ReadonlySet<string>, now = Date.now()) {
  const visible: T[] = [];
  let filtered = 0;
  let aged = 0;
  for (const row of rows) {
    if (keep.has(row.id)) { visible.push(row); continue; }
    if (outsideRecentDays(row, filter.days, now)) { aged++; continue; }
    if (matchesHideRules(row, filter.rules)) {
      filtered++;
      if (!filter.showFiltered) continue;
    }
    visible.push(row);
  }
  return { visible, filtered, aged };
}
