import { queueSections, type CardStatusValue } from '../card-status.ts';
import { readyOrder } from './schedule-order.ts';

/** What places one card of the 队列 group; `after`: the slugs of the tickets it waits for. */
export interface QueueKeys {
  status: CardStatusValue;
  slug: string;
  priority: string;
  createdAt: string;
  after: readonly string[];
}
type Entry<T> = { row: T; k: QueueKeys };

/**
 * The cards of the 队列 group in the order they show: section by section, in one by priority, then age, and a ticket
 * after those of its section it waits for. Tickets that wait for each other go by age. It is no promise of the order
 * the host claims them in.
 */
export function queueOrder<T>(rows: readonly T[], keys: (row: T) => QueueKeys): T[] {
  const entries = rows.map((row) => ({ row, k: keys(row) }));
  return queueSections.flatMap(({ statuses }) =>
    afterBlockers(entries.filter(({ k }) => (statuses as readonly CardStatusValue[]).includes(k.status))).map(({ row }) => row));
}

function afterBlockers<T>(section: readonly Entry<T>[]): Entry<T>[] {
  const left = readyOrder(section, ({ k }) => ({ waitedBy: 0, priority: k.priority, createdAt: k.createdAt }));
  const bySlug = new Map(left.map((entry) => [entry.k.slug, entry]));
  const direct = (entry: Entry<T>) => entry.k.after.flatMap((slug) => bySlug.get(slug) ?? []);
  /** Every ticket of the section it waits for, directly or through others; itself when it waits in a circle. */
  const awaited = new Map(left.map((entry) => {
    const all = new Set(direct(entry));
    for (const next of all) for (const further of direct(next)) all.add(further);
    return [entry, all];
  }));
  // In a circle only the older of two goes first, so some ticket is always free to be placed.
  const blockers = new Map(left.map((entry) => [entry, [...awaited.get(entry)!].filter((other) =>
    !awaited.get(other)!.has(entry) || other.k.createdAt < entry.k.createdAt)]));
  const placed = new Set<Entry<T>>();
  while (left.length > 0) {
    const free = left.findIndex((entry) => blockers.get(entry)!.every((other) => placed.has(other)));
    placed.add(left.splice(free, 1)[0]!);
  }
  return [...placed];
}
