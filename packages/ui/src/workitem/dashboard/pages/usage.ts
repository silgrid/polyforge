import type { AccountQuota, Harness, TicketWork, UsageReply, UsageRow } from '@polyforge/contract';
import { clockMinute, harnessName } from '../../../kit/format.ts';
import type {
  DashboardFilter, DrawerSessionItem, DrawerTicketEntry, HubOption, HubTicketsSlice,
} from '../board.ts';
import { collectTicketEntries, matchesProject, projectDisplay } from '../board.ts';
import { timeBuckets } from '../charts/buckets.ts';
import type { ChartSeries, TableData } from '../charts/buckets.ts';
import { harnessTone } from '../charts/colors.ts';
import type { ChartTone } from '../charts/colors.ts';
import { round1 } from '../charts/scale.ts';
import type { ChartTip } from '../charts/Tooltip.tsx';

const HARNESS_ORDER: readonly Harness[] = ['claude', 'codex', 'pi', 'antigravity'];

export type TokenParts = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  turns: number;
};

export type UsageRankItem = {
  key: string;
  name: string;
  color?: ChartTone;
  parts: TokenParts;
  rows: UsageRow[];
};

export type UsageTicketRankItem = UsageRankItem & {
  hub: string;
  wi: string;
  entry?: DrawerTicketEntry;
};

function emptyParts(): TokenParts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0 };
}

function addParts(target: TokenParts, row: UsageRow): void {
  target.input += row.input;
  target.output += row.output;
  target.cacheRead += row.cacheRead;
  target.cacheWrite += row.cacheWrite;
  target.total += rowTotal(row);
  target.turns += row.turns;
}

export function rowTotal(row: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number {
  return row.input + row.output + row.cacheRead + row.cacheWrite;
}

export function formatTokens(value: number): string {
  if (value <= 0) return '0';
  if (value >= 100_000_000) {
    const scaled = value / 100_000_000;
    return `${scaled >= 100 ? Math.round(scaled) : round1(scaled)} 亿`;
  }
  if (value >= 10_000) {
    const scaled = value / 10_000;
    return `${scaled >= 1000 ? Math.round(scaled) : round1(scaled)} 万`;
  }
  return value.toLocaleString('en-US');
}

export function usageActor(row: Pick<UsageRow, 'kind' | 'agent' | 'harness'>): { key: string; name: string } {
  if (row.kind === 'main') return { key: 'kind:main', name: '主会话' };
  if (row.kind === 'step') return { key: 'kind:step', name: '工作流步骤' };
  if (row.kind === 'butler') return { key: 'kind:butler', name: '票和工作流的管家' };
  if (row.agent) return { key: `agent:${row.agent.id}`, name: row.agent.name };
  return { key: `adhoc:${row.harness}`, name: `临时开的 ${harnessName(row.harness)}` };
}

function usageModel(row: Pick<UsageRow, 'harness' | 'model'>): { key: string; name: string; color: ChartTone } {
  const label = harnessName(row.harness);
  const name = row.model ? `${row.model} · ${label}` : `未记模型 · ${label}`;
  return { key: `${row.harness}\0${row.model ?? ''}`, name, color: harnessTone(row.harness) };
}

function latestSessionTickets(work: readonly TicketWork[] | undefined): Map<string, { hub: string; wi: string }> {
  const best = new Map<string, { hub: string; wi: string; at: number }>();
  for (const item of work ?? []) {
    for (const session of item.sessions) {
      const prev = best.get(session.session);
      if (!prev || session.at > prev.at) {
        best.set(session.session, { hub: item.hub, wi: item.wi, at: session.at });
      }
    }
  }
  return new Map([...best.entries()].map(([id, ref]) => [id, { hub: ref.hub, wi: ref.wi }]));
}

function ticketOfRow(
  row: UsageRow,
  sessionTickets: ReadonlyMap<string, { hub: string; wi: string }>,
): { hub: string; wi: string } | undefined {
  if (row.kind === 'main') return undefined;
  if (row.hub && row.wi) return { hub: row.hub, wi: row.wi };
  return row.kind === 'agent' ? sessionTickets.get(row.session) : undefined;
}

function sortRank<T extends UsageRankItem>(items: T[]): T[] {
  return items.sort((a, b) => b.parts.total - a.parts.total || a.name.localeCompare(b.name, 'zh-CN'));
}

function groupRank<K extends { key: string; name: string; color?: ChartTone }>(
  rows: readonly UsageRow[],
  make: (row: UsageRow) => K | undefined,
): (K & { parts: TokenParts; rows: UsageRow[] })[] {
  const map = new Map<string, K & { parts: TokenParts; rows: UsageRow[] }>();
  for (const row of rows) {
    const info = make(row);
    if (!info) continue;
    let item = map.get(info.key);
    if (!item) {
      item = { ...info, parts: emptyParts(), rows: [] };
      map.set(info.key, item);
    }
    addParts(item.parts, row);
    item.rows.push(row);
  }
  return sortRank([...map.values()]);
}

export function aggregateDrawerSessions(
  rows: readonly UsageRow[],
  hubs: readonly HubOption[],
): DrawerSessionItem[] {
  const bySession = new Map<string, { row: UsageRow; parts: TokenParts }>();
  for (const row of rows) {
    let entry = bySession.get(row.session);
    if (!entry) {
      entry = { row, parts: emptyParts() };
      bySession.set(row.session, entry);
    }
    addParts(entry.parts, row);
  }
  return [...bySession.values()]
    .sort((a, b) => b.parts.total - a.parts.total || a.row.title.localeCompare(b.row.title, 'zh-CN'))
    .map(({ row, parts }) => ({
      session: row.session,
      title: row.title,
      harness: row.harness,
      meta: [
        usageActor(row).name,
        row.project ? projectDisplay(row.project, hubs) : undefined,
        `${parts.turns} 轮`,
        row.gone ? '已删' : undefined,
      ].filter(Boolean).join(' · '),
      value: formatTokens(parts.total),
      ...(row.gone ? { gone: true as const } : {}),
    }));
}

export function quotaStatus(quota: AccountQuota | undefined, now: number): {
  text: string;
  stale: boolean;
  reason?: string;
} {
  if (!quota) return { text: '额度未知', stale: false, reason: '还没有查到额度。' };
  if (quota.status === 'unavailable') {
    return {
      text: `查不到额度 · ${clockMinute(quota.checkedAt, now)} 查询`,
      stale: false,
      reason: quota.meters.length === 0 ? '这个账号查不到额度。' : undefined,
    };
  }
  const age = quota.dataAt ? `${clockMinute(quota.dataAt, now)} 更新` : '额度未知';
  if (quota.status === 'failed') {
    return {
      text: `查询失败 · ${age}`,
      stale: true,
      reason: quota.meters.length === 0 ? '上次查询失败，暂无额度数据。' : undefined,
    };
  }
  return {
    text: quota.dataAt ? `${clockMinute(quota.dataAt, now)} 更新` : `${clockMinute(quota.checkedAt, now)} 查询`,
    stale: false,
  };
}

export function partsTip(title: string, parts: TokenParts, extraRows: ChartTip['rows'] = []): ChartTip {
  return {
    title,
    rows: [
      { label: '输入', value: formatTokens(parts.input) },
      { label: '输出', value: formatTokens(parts.output) },
      { label: '读缓存', value: formatTokens(parts.cacheRead) },
      { label: '写缓存', value: formatTokens(parts.cacheWrite) },
      ...extraRows,
    ],
    foot: parts.turns > 0 ? `共 ${formatTokens(parts.total)} Token · ${parts.turns} 轮` : undefined,
  };
}

function buildUsageSlots(buckets: readonly { to: number }[], rows: readonly UsageRow[], since?: number) {
  const slots = buckets.map(bucket => ({
    ...emptyParts(),
    unkept: since !== undefined && bucket.to <= since,
    byHarness: new Map<Harness, number>(),
    rows: [] as UsageRow[],
  }));
  for (const row of rows) {
    const slot = slots[row.slot]!;
    addParts(slot, row);
    slot.byHarness.set(row.harness, (slot.byHarness.get(row.harness) ?? 0) + rowTotal(row));
    slot.rows.push(row);
  }
  return slots;
}

function buildUsageTable(
  buckets: readonly { title: string }[],
  slots: readonly ReturnType<typeof buildUsageSlots>[number][],
): TableData {
  return {
    headers: ['时间', '输入', '输出', '读缓存', '写缓存', '合计'],
    rows: buckets.map((bucket, index) => {
      const slot = slots[index]!;
      return slot.unkept
        ? [bucket.title, '没记', '没记', '没记', '没记', '没记']
        : [
          bucket.title,
          formatTokens(slot.input),
          formatTokens(slot.output),
          formatTokens(slot.cacheRead),
          formatTokens(slot.cacheWrite),
          formatTokens(slot.total),
        ];
    }),
  };
}

export function buildUsageModel(input: {
  filter: DashboardFilter;
  now: number;
  hubs: readonly HubOption[];
  reply?: UsageReply;
  work?: readonly TicketWork[];
  ticketSlices: readonly HubTicketsSlice[];
}) {
  const { filter, now, reply, work, ticketSlices } = input;
  const buckets = timeBuckets(filter.range, now);
  const since = reply?.since;
  const allRows = (reply?.rows ?? []).filter(row => row.slot >= 0 && row.slot < buckets.length);
  const rows = allRows.filter(row => matchesProject(row.project, filter.project));
  const unprojectedTokens = filter.project
    ? allRows.filter(row => !row.project).reduce((sum, row) => sum + rowTotal(row), 0)
    : 0;
  const extraHarnesses = [...new Set(rows.map(row => row.harness))].filter(h => !HARNESS_ORDER.includes(h));
  const harnesses: Harness[] = [...HARNESS_ORDER, ...extraHarnesses];
  const slots = buildUsageSlots(buckets, rows, since);
  const series: ChartSeries[] = harnesses.map(harness => ({
    name: harnessName(harness),
    color: harnessTone(harness),
    values: slots.map(slot => (slot.unkept ? null : (slot.byHarness.get(harness) ?? 0))),
  }));
  const tipOf = (index: number): ChartTip => {
    const slot = slots[index]!;
    const harnessRows = harnesses
      .filter(harness => (slot.byHarness.get(harness) ?? 0) > 0)
      .map(harness => ({
        tone: harnessTone(harness),
        label: harnessName(harness),
        value: formatTokens(slot.byHarness.get(harness)!),
      }));
    return partsTip(buckets[index]!.title, slot, harnessRows);
  };
  const sessionTickets = latestSessionTickets(work);
  const entryMap = new Map<string, DrawerTicketEntry>(
    collectTicketEntries(ticketSlices, work, '').map(entry => [`${entry.hub}/${entry.ticket.id}`, entry]),
  );
  const tickets: UsageTicketRankItem[] = groupRank(rows, row => {
    const ref = ticketOfRow(row, sessionTickets);
    if (!ref) return undefined;
    const key = `${ref.hub}/${ref.wi}`;
    const entry = entryMap.get(key);
    return { key, hub: ref.hub, wi: ref.wi, entry, name: entry?.ticket.title ?? ref.wi };
  });

  return {
    buckets,
    since,
    silent: reply?.silent ?? 0,
    rows,
    total: rows.reduce((sum, row) => sum + rowTotal(row), 0),
    unprojectedTokens,
    hasUnkept: slots.some(slot => slot.unkept),
    harnesses,
    slots,
    series,
    table: buildUsageTable(buckets, slots),
    tipOf,
    models: groupRank(rows, usageModel),
    actors: groupRank(rows, usageActor),
    tickets,
  };
}

export type UsageModel = ReturnType<typeof buildUsageModel>;
