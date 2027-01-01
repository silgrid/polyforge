import { agentName, agentPlace, agentStateWords } from '@polyforge/contract';
import type { DashboardAgents } from '@polyforge/contract/host';
import { HostError, modelText, readDashboard, relativeTime, usePolledRead } from '@polyforge/ui/kit/browser';
import { GapNote, Loading, Pager, ReadError } from '@polyforge/ui/kit/components';
import { dashApi } from './reads.ts';

type Agent = DashboardAgents['agents'][number];
type Grouping = 'machine' | 'user' | 'none';
export type AgentsView = { all: boolean; grouping: Grouping; paging: { of: string; page: number } };
export type AgentContact = { address: string; profile: string; name: string; place: string };

const perPage = 25;
const refreshAgentsMs = 60_000;
const hour = 60 * 60_000;
const groupings: readonly { id: Grouping; label: string }[] = [
  { id: 'machine', label: '按主机分组' },
  { id: 'user', label: '按人分组' },
  { id: 'none', label: '不分组' },
];
const columns = ['Agent', '项目', '主机', 'harness · 模型', '状态'];

function countText(value: number | null | undefined, capped = false): string {
  if (value === null || value === undefined) return '—';
  return capped ? `${value}+` : String(value);
}

function Metric({ label, value, caption }: { label: string; value: string; caption?: string }) {
  return <section className="dash-metric" aria-label={label}>
    <h3>{label}</h3>
    <strong className="dash-metric-value">{value}</strong>
    {caption && <p className="dash-metric-caption">{caption}</p>}
  </section>;
}

export function AgentsPage({ profile, project, now, token = 0, view, onView, onWrite }: {
  profile: string; project: string; now: number; token?: number; view: AgentsView; onView: (next: AgentsView) => void;
  onWrite: (to: AgentContact, anchor: HTMLElement) => void;
}) {
  const read = usePolledRead(dashApi.agents(profile), readDashboard, refreshAgentsMs, token);
  const answer = read.value as DashboardAgents | undefined;
  if (!answer) return read.error ? <ReadError error={read.error} retry={read.refresh} what="无法读取 Agent 名单" /> : <Loading what="Agent 名单" />;
  if (answer.issue) return <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={read.refresh} />;

  const { all, grouping, paging } = view;
  const { me, capped = false } = answer;
  const within = (agent: Agent, ms: number) => now - Date.parse(agent.last_active_at) < ms;
  const open = answer.agents.filter(agent => !project || agent.projects?.includes(project));
  const recent = open.filter(agent => agent.work_item || within(agent, 24 * hour));
  const shown = all ? open : recent;

  const keyOf = (agent: Agent) => grouping === 'none' ? '' : grouping === 'machine' ? agent.machine_id : agent.user_id;
  const headOf = (agent: Agent) => grouping === 'machine' ? `主机：${agentPlace(agent, me)}` : `人：${agent.user_id === me ? '我' : agent.user_name}`;
  const groups = [...new Set(shown.map(keyOf))].map(key => ({ key, rows: shown.filter(agent => keyOf(agent) === key) }));
  const list = JSON.stringify([profile, project, all, grouping]);
  const page = paging.of === list ? Math.min(paging.page, Math.max(0, Math.ceil(shown.length / perPage) - 1)) : 0;
  const turn = (next: number) => onView({ ...view, paging: { of: list, page: next } });
  const onPage = groups.flatMap(group => group.rows).slice(page * perPage, (page + 1) * perPage);

  const range = (label: string, rows: Agent[], value: boolean) => <button type="button" data-tap aria-pressed={all === value} onClick={() => onView({ ...view, all: value })}>
    {label} {countText(rows.length, value && capped)}</button>;
  return <div className="dash-list">
    <div className="dash-metrics">
      <Metric label="近 1 小时活跃" value={String(shown.filter(agent => within(agent, hour)).length)} />
      <Metric label="运行中的启动智能体" value={countText(shown.filter(agent => agent.work_item).length, capped)} caption="停着待答复的也算；他人的仅算公开的" />
      <Metric label="有 Agent 的主机" value={countText(new Set(shown.map(agent => agent.machine_id)).size, capped)} />
    </div>
    <div className="dash-toolbar">
      <div className="pf-inline-segments dash-status-tabs" role="group" aria-label="范围">{range('近 24 小时', recent, false)}{range('全部', open, true)}</div>
      <select className="list-filter-select" aria-label="分组" value={grouping} onChange={event => onView({ ...view, grouping: event.target.value as Grouping })}>
        {groupings.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    <div className="dash-card dash-table-card">{shown.length ? <table className="dash-table" aria-label="Agent 名单">
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}<th><span className="shell-visually-hidden">写信</span></th></tr></thead>
      {groups.map(({ key, rows }) => {
        const here = onPage.filter(agent => keyOf(agent) === key);
        return here.length > 0 && <tbody key={key}>
          {grouping !== 'none' && <tr className="dash-group"><th colSpan={columns.length + 1} scope="rowgroup">{headOf(here[0]!)} · {rows.length} 个</th></tr>}
          {here.map(agent => {
            const name = agentName(agent), place = agentPlace(agent, me);
            return <tr key={agent.address}>
              <td data-label="Agent">{name}</td>
              <td data-label="项目">{agent.projects?.join('、') || '—'}</td>
              <td data-label="主机">{place}</td>
              <td data-label="harness · 模型">{modelText({ harness: agent.harness ?? '', model: agent.model ?? '' }) ?? '—'}</td>
              <td data-label="状态">{agent.state ? agentStateWords(agent.state, agent.state_since, now) : relativeTime(Date.parse(agent.last_active_at), now)}</td>
              <td><button type="button" className="dash-link" aria-label={`给「${name}」写信`}
                onClick={event => onWrite({ address: `${agent.address}@aihub`, profile, name, place }, event.currentTarget)}>写信</button></td>
            </tr>;
          })}
        </tbody>;
      })}
    </table> : <p className="dash-empty">{open.length ? <>近 24 小时没有活跃的 agent。 <button type="button" className="dash-link" onClick={() => onView({ ...view, all: true })}>看全部</button></>
      : project ? '这个项目里没有 agent。' : '这个 AIHub 上还没有 agent。会话的工作空间绑上它的项目后，会出现在这里。'}</p>}</div>
    {shown.length > 0 && <Pager page={page} shown={onPage.length} perPage={perPage} total={countText(shown.length, all && capped)}
      more={(page + 1) * perPage < shown.length} onTurn={turn} />}
    {capped && <p className="dash-foot">只读了最近活动的 1000 个，「全部」和这两个数可能不全。</p>}
  </div>;
}
