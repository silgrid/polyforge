import { useMemo, useState } from 'react';
import { harnessName } from '@polyforge/ui/kit/browser';
import { Loading } from '@polyforge/ui/kit/components';
import type { DashboardPageProps } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, harnessTone, RankBars } from '../charts/index.ts';
import type { LegendItem, RankBarRow } from '../charts/index.ts';
import { SliceBody, Tile, ViewToggle } from '../parts/index.ts';
import { everyWord, rangeWord, sinceText } from '../words.ts';
import {
  aggregateDrawerSessions,
  buildUsageModel,
  formatTokens,
  partsTip,
  quotaReason,
  type UsageModel,
  type UsageRankItem,
} from './usage.ts';
import './usage.css';

const TOP_LIMIT = 5;

function SpendCard({ page, model }: { page: DashboardPageProps; model: UsageModel }) {
  const [asTable, setAsTable] = useState(false);
  const { filter, hubs, phone, reads, onOpenDrawer } = page;
  const title = `${everyWord(filter.range)}用了多少`;
  const late = sinceText(model.since, filter.from);
  const totalLead = late ? '共' : `${rangeWord(filter.range)}共`;
  const totalWord = `${totalLead} ${formatTokens(model.total)} Token（含读缓存，包括主会话和工作流）`;
  const unprojected = model.unprojectedTokens > 0
    ? `另有 ${formatTokens(model.unprojectedTokens)}没有项目，只算在全部里`
    : undefined;
  const note = [late, totalWord, unprojected].filter(Boolean).join('，');
  const legend: LegendItem[] = model.harnesses.map(harness => ({
    label: harnessName(harness),
    color: harnessTone(harness),
  }));
  const side = <>
    <ChartLegend items={legend} />
    <ViewToggle table={asTable} onToggle={() => setAsTable(current => !current)} />
  </>;
  const openBucket = (index: number, seriesIndex?: number) => {
    const bucket = model.buckets[index];
    const slot = model.slots[index];
    if (!bucket || !slot) return;
    const harness = seriesIndex !== undefined ? model.harnesses[seriesIndex] : undefined;
    const picked = harness ? slot.rows.filter(row => row.harness === harness) : slot.rows;
    const sessions = aggregateDrawerSessions(picked, hubs);
    if (sessions.length === 0) return;
    const drawerTitle = harness ? `${bucket.title} · ${harnessName(harness)}` : bucket.title;
    onOpenDrawer({ kind: 'list', title: drawerTitle, sessions });
  };
  const empty = model.rows.length === 0 && !model.hasUnkept;

  return <Tile title={title} note={note} side={side}>
    <SliceBody slice={reads.usage} what="用量数据" empty={empty && model.silent === 0} emptyText="这段时间没有用量记录。">
      {!empty && (asTable
        ? <DataTable data={model.table} />
        : <ColumnsChart
          rows={model.buckets}
          series={model.series}
          label={title}
          height={phone ? 210 : 260}
          keptSince={model.since}
          format={formatTokens}
          tipOf={(_, index) => model.tipOf(index)}
          onSelect={(_, index) => openBucket(index)}
          onSelectSegment={(_, index, seriesIndex) => openBucket(index, seriesIndex)}
        />)}
      {empty && <p className="blank">这段时间没有用量记录。</p>}
      {model.silent > 0 && <p className="usage-foot">另有 {model.silent} 轮没报用量。</p>}
    </SliceBody>
  </Tile>;
}

function QuotaCard({ page }: { page: DashboardPageProps }) {
  const { now, reads, renderQuotaMeters, quotaAge } = page;
  const accounts = reads.quota.value?.accounts ?? [];
  const note = accounts.length > 0 ? `${accounts.length} 个账号，不分项目` : '不分项目';

  return <Tile title="账号额度" note={note}>
    <SliceBody slice={reads.quota} what="账号额度" empty={accounts.length === 0} emptyText="还没有读到账号额度。">
      <ul className="usage-quota">
        {accounts.map(account => {
          const age = quotaAge(account.quota, now);
          const reason = quotaReason(account.quota);
          return <li key={`${account.harness}:${account.account}`}>
            <header className="usage-quota-head">
              <strong>{account.name}</strong>
              <small data-stale={age.stale ? '' : undefined}>{age.text}</small>
            </header>
            {renderQuotaMeters(account.quota)}
            {reason && <p className="usage-quota-note">{reason}</p>}
          </li>;
        })}
      </ul>
    </SliceBody>
  </Tile>;
}

function RankCard({ title, what, items, page }: {
  title: string;
  what: string;
  items: readonly UsageRankItem[];
  page: DashboardPageProps;
}) {
  const rows: RankBarRow[] = items.slice(0, TOP_LIMIT).map(item => ({
    key: item.key,
    name: item.name,
    value: item.parts.total,
    color: item.color,
    tip: partsTip(item.name, item.parts),
    onClick: () => {
      const sessions = aggregateDrawerSessions(item.rows, page.hubs);
      if (sessions.length > 0) page.onOpenDrawer({ kind: 'list', title: `${item.name} 用的`, sessions });
    },
  }));
  return <Tile cols={4} title={title}>
    <SliceBody slice={page.reads.usage} what={what} empty={rows.length === 0} emptyText="这段时间没有用量记录。">
      <RankBars rows={rows} stack format={formatTokens} />
    </SliceBody>
  </Tile>;
}

function TicketsCard({ page, model }: { page: DashboardPageProps; model: UsageModel }) {
  const rows: RankBarRow[] = model.tickets.slice(0, TOP_LIMIT).map(({ key, name, parts, entry }) => ({
    key,
    name,
    value: parts.total,
    tip: partsTip(name, parts),
    onClick: entry && (() => page.onOpenDrawer({ kind: 'ticket', hub: entry.hub, id: entry.ticket.id, fallback: entry })),
  }));
  const listing = page.reads.tickets.some(slice => slice.reading && !slice.value);
  return <Tile cols={4} title="哪张工单用得多" note="主会话除外">
    {listing ? <Loading what="工单" /> : <SliceBody slice={page.reads.usage} what="工单用量" empty={rows.length === 0} emptyText="这段时间没有记到工单用量。">
      <RankBars rows={rows} stack format={formatTokens} />
    </SliceBody>}
  </Tile>;
}

export function Usage(page: DashboardPageProps) {
  const { filter, now, hubs, reads } = page;
  const model = useMemo(
    () => buildUsageModel({
      filter,
      now,
      hubs,
      reply: reads.usage.value,
      work: reads.work.value?.work,
      ticketSlices: reads.tickets,
    }),
    [filter, now, hubs, reads.usage.value, reads.work.value?.work, reads.tickets],
  );

  return <>
    <SpendCard page={page} model={model} />
    <QuotaCard page={page} />
    <RankCard title="哪个模型用得多" what="模型用量" items={model.models} page={page} />
    <RankCard title="哪个智能体用得多" what="智能体用量" items={model.actors} page={page} />
    <TicketsCard page={page} model={model} />
  </>;
}
