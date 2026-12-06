// 运行态势 (design v2 §4): the numbers it can count — dev.31 adds the live view's: the slots in use (an admin's), the whole
// fleet's questions and the rate-limited jobs —, one small line under a block naming those it cannot yet (owner 12-06,
// UI-COPY: no dashed cell each), 异常汇总, 需要关注 (one row per work item, the host's order) and 项目分布 — or, 只看我的,
// my numbers and 我的执行.
import type { ReactNode } from 'react';
import type { AttentionRow, DashboardOverview, DashboardStatus, Row } from '@polyforge/shared';
import { statusLabel, stepLabel } from '../WorkStepPreview.tsx';
import { countText, later, laterLine, machineLabel, reasonLabels, sinceText, spanText, stepText } from './model.ts';
import type { ActiveTag, Later } from './model.ts';
import { ItemName, SettingsJump, Tag } from './parts.tsx';
import { NoProjects } from './ProjectsPage.tsx';

type Props = {
  /**
   * A phone (polyforge#318): 只看我的's numbers and 需要关注's first ten — no line of numbers to come, no 我的执行
   * (我的工单 lists them).
   */
  phone?: boolean;
  overview: DashboardOverview;
  /** The AIHub's name, as the page writes it. */
  aihub: string;
  now: number;
  /** Shows 执行 at a status, narrowed by a 「仅看」 tag. */
  onActive: (status: DashboardStatus, tag?: ActiveTag) => void;
  onItem: (row: Row) => void;
  onAnswer: (wi: string) => void;
};

/** One number of the grid: what was counted, a button to 执行 when `to` is given. */
function Metric({ label, value, caption, to, tone }: {
  label: string; value: string; caption?: ReactNode; to?: () => void; tone?: 'amber' | 'red';
}) {
  return <section className="dash-metric" aria-label={label}>
    <h3>{label}</h3>
    {to ? <button type="button" className="dash-metric-value" data-tone={tone} title="在「执行」中查看" onClick={to}>{value}</button>
      : <strong className="dash-metric-value" data-tone={tone}>{value}</strong>}
    {caption && <p className="dash-metric-caption">{caption}</p>}
  </section>;
}

/** The numbers of a block that come with a later release: one small line under it, their reasons its title. */
function LaterLine({ entries }: { entries: readonly (readonly [string, Later])[] }) {
  const line = laterLine(entries);
  return <p className="dash-later-line" title={line.reasons}>{line.text}</p>;
}

/** How many of 需要关注's rows a phone shows. */
const phoneAttention = 10;

const reasonTone = { awaiting: 'amber', stale: 'red', blocked: 'red', throttled: 'red', awaitingElsewhere: 'amber', paused: 'neutral' } as const;

/** 需要关注: one row per work item with all its reasons; 本机待答 offers 「去答复 ›」. */
function Attention({ overview, onItem, onAnswer, onMore, phone }: Pick<Props, 'overview' | 'onItem' | 'onAnswer' | 'phone'> & { onMore: () => void }) {
  const { attentionTotal } = overview;
  const attention = phone ? overview.attention.slice(0, phoneAttention) : overview.attention;
  return <section className="dash-card" aria-labelledby="dash-attention">
    <h3 className="dash-card-head" id="dash-attention">需要关注（{attentionTotal}）</h3>
    {attention.length ? <ul className="dash-rows">{attention.map((row: AttentionRow) => <li key={row.id}>
      <button type="button" className="dash-row" onClick={() => onItem(row)}>
        <span className="dash-row-main"><span className="dash-row-name"><ItemName row={row} /></span>
          <small>{[row.project, machineLabel(row), row.live && stepText(row.live, stepLabel)].filter(Boolean).join(' · ')}</small></span>
        <span className="dash-row-tags">{row.reasons.map(reason => <Tag key={reason} tone={reasonTone[reason]}>{reasonLabels[reason]}</Tag>)}</span>
      </button>
      {row.reasons.includes('awaiting') && <button type="button" className="dash-link dash-answer" onClick={() => onAnswer(row.id)}>去答复 ›</button>}
    </li>)}</ul> : <p className="dash-empty">没有需要关注的工单。</p>}
    {attentionTotal > attention.length && <button type="button" className="dash-link dash-more" onClick={onMore}>
      还有 {attentionTotal - attention.length} 张，在「{phone ? '我的工单' : '执行'}」中查看 ›</button>}
  </section>;
}

/** 项目分布: each readable project's running, queued and blocked work items, and whether this host maps it. */
function Projects({ overview, aihub }: { overview: DashboardOverview; aihub: string }) {
  const names = overview.projects?.map(project => project.name) ?? Object.keys(overview.byProject);
  const project = (name: string) => overview.projects?.find(row => row.name === name);
  return <section className="dash-card" aria-labelledby="dash-by-project">
    <h3 className="dash-card-head" id="dash-by-project">项目分布</h3>
    {names.length ? <table className="dash-table dash-compact" aria-labelledby="dash-by-project">
      <thead><tr><th scope="col">项目</th><th scope="col">运行</th><th scope="col">排队</th><th scope="col">受阻</th><th scope="col">本机绑定</th></tr></thead>
      <tbody>{names.map(name => {
        const counts = overview.byProject[name];
        const row = project(name);
        return <tr key={name}>
          <th scope="row" data-label="项目">{name}{row?.status === 'deactivated' && <Tag>已停用</Tag>}</th>
          <td data-label="运行">{countText(counts?.running ?? 0)}</td>
          <td data-label="排队">{countText(counts?.queued ?? 0)}</td>
          <td data-label="受阻">{countText(counts?.blocked ?? 0)}</td>
          <td data-label="本机绑定">{!row || row.status === 'deactivated' ? '—' : row.bound.length
            ? <span className="dash-good" title={row.bound.join('\n')}>已绑定</span>
            : <span className="dash-bind"><span className="dash-warn">未绑定</span><SettingsJump jump={{ to: 'workspaces' }} /></span>}</td>
        </tr>;
      })}</tbody>
    </table> : <NoProjects aihub={aihub} admin={Boolean(overview.me?.admin && !overview.me.projectScope)} />}
  </section>;
}

/** 我的执行: my latest running, paused or blocked work items. */
function Recent({ rows, now, onItem }: { rows: Row[]; now: number; onItem: (row: Row) => void }) {
  return <section className="dash-card" aria-labelledby="dash-recent">
    <h3 className="dash-card-head" id="dash-recent">我的执行（最近 {rows.length} 张）</h3>
    {rows.length ? <ul className="dash-rows">{rows.map(row => <li key={row.id}>
      <button type="button" className="dash-row" onClick={() => onItem(row)}>
        <span className="dash-row-main"><span className="dash-row-name"><ItemName row={row} /></span>
          <small>{[row.project, machineLabel(row), sinceText(row.startedAt, now)].filter(Boolean).join(' · ')}</small></span>
        <span className="dash-row-tags"><Tag tone={row.status === 'running' ? 'blue' : 'neutral'}>{statusLabel(row.status)}</Tag></span>
      </button>
    </li>)}</ul> : <p className="dash-empty">目前没有我的运行中、暂停或受阻的工单。</p>}
  </section>;
}

/** The words of a number the live view gives, when the AIHub has none (it predates the view). */
const liveMissing = '此 AIHub 版本不提供';

export function OverviewPage({ phone = false, overview, aihub, now, onActive, onItem, onAnswer }: Props) {
  const { counts, me, stale, queueWait, slots } = overview;
  const capped = (status: DashboardStatus) => counts.capped.includes(status);
  const admin = Boolean(me?.admin && !me.projectScope);
  const onMore = () => onActive('running');
  const unsupported = overview.live === 'unsupported';
  // 等待答复: this host's and, from the live view, every other machine's (both known: one number)
  const awaiting = counts.awaitingLocal !== null && counts.awaitingElsewhere !== null ? counts.awaitingLocal + counts.awaitingElsewhere : counts.awaitingLocal;
  const awaitingCaption = counts.awaitingElsewhere !== null ? `本机 ${countText(counts.awaitingLocal)} · 他机 ${counts.awaitingElsewhere}`
    : `本机待答${unsupported ? `；他机待答${liveMissing}` : ''}`;
  const toAwaiting = awaiting ? () => onActive('running', { kind: 'awaiting' }) : undefined;
  const throttled = <Metric label="限流中" value={countText(counts.throttled)} caption={unsupported ? liveMissing : '当前派发在等限流退避'}
    tone={counts.throttled ? 'red' : undefined} to={counts.throttled ? () => onActive('running', { kind: 'throttled' }) : undefined} />;
  if (overview.lens === 'mine') {
    return <div className="dash-overview">
      <div className="dash-metrics">
        <Metric label="我的运行中" value={countText(counts.running, capped('running'))} caption="我提的、指派给我的、我的机器跑的"
          to={() => onActive('running')} />
        <Metric label="我的排队" value={countText(counts.queued, capped('queued'))} caption="可执行、等待认领" to={() => onActive('queued')} />
        <Metric label="待我答复" value={countText(awaiting)} caption={awaitingCaption} tone={awaiting ? 'amber' : undefined} to={toAwaiting} />
        {/* A phone's five (UI audit H-B5): running, queued, awaiting, lost and throttled; 受阻 · 暂停 is in 我的工单. */}
        {phone ? <>
          <Metric label="失联" value={countText(stale?.items.length)} tone={stale?.items.length ? 'red' : undefined}
            caption={stale ? '机器心跳超时的工单' : '仅 AIHub 管理员可见'}
            to={stale?.items.length ? () => onActive('running', { kind: 'stale' }) : undefined} />
          {throttled}
        </> : <Metric label="我的受阻 · 暂停" value={`${countText(counts.blocked, capped('blocked'))} · ${countText(counts.paused, capped('paused'))}`}
          caption="需要我处理或续跑" to={() => onActive('blocked')} />}
      </div>
      {!phone && <LaterLine entries={[['我的今日成本', later.cost], ['我的失败（24 小时）', later.failed]]} />}
      <div className="dash-columns">
        <Attention overview={overview} onItem={onItem} onAnswer={onAnswer} onMore={onMore} phone={phone} />
        {!phone && <Recent rows={overview.recent ?? []} now={now} onItem={onItem} />}
      </div>
    </div>;
  }
  return <div className="dash-overview">
    <div className="dash-metrics">
      <Metric label="运行中" value={countText(counts.running, capped('running'))} caption={admin ? slots
        ? `已用 / 总槽位 ${slots.busy}/${slots.max}${slots.staleJobs ? ` · 失联机器另持有 ${slots.staleJobs} 张` : ''}`
        : `运行中的工单${unsupported ? `；槽位${liveMissing}` : ''}` : '运行中（你可读的项目）· 槽位仅 AIHub 管理员可见'}
        to={() => onActive('running')} />
      <Metric label="排队深度" value={countText(counts.queued, capped('queued'))} caption="可执行、等待认领" to={() => onActive('queued')} />
      <Metric label="排队已等待" value={queueWait ? `p50 ${spanText(queueWait.p50)}` : '—'}
        caption={queueWait ? `p95 ${spanText(queueWait.p95)} · 按进入排队的时间近似` : counts.queued === 0 ? '当前没有排队的工单' : undefined} />
      <Metric label="等待答复" value={countText(awaiting)} caption={awaitingCaption} tone={awaiting ? 'amber' : undefined} to={toAwaiting} />
    </div>
    <LaterLine entries={[['每小时吞吐', later.throughput], ['成功率', later.successRate], ['今日 token', later.tokens], ['今日成本', later.cost]]} />
    <section className="dash-card dash-anomalies" aria-labelledby="dash-anomalies">
      <h3 className="dash-card-head" id="dash-anomalies">异常汇总</h3>
      <div className="dash-metrics">
        {admin ? <Metric label="机器失联" value={countText(stale?.machines.length)} tone={stale?.machines.length ? 'red' : undefined}
          caption={stale ? `心跳超时 · 持有 ${stale.items.length} 张` : undefined}
          to={stale?.items.length ? () => onActive('running', { kind: 'stale' }) : undefined} />
          : <Metric label="机器失联" value="—" caption="仅 AIHub 管理员可见" />}
        {throttled}
      </div>
      <LaterLine entries={[['卡住超时', later.stuck], ['失败（24 小时）', later.failed]]} />
    </section>
    <div className="dash-columns">
      <Attention overview={overview} onItem={onItem} onAnswer={onAnswer} onMore={onMore} />
      <Projects overview={overview} aihub={aihub} />
    </div>
  </div>;
}
