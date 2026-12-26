// 项目 (design v1 §5.2, v2 §7): every project the key may read, and one project's members, repos, latest work
// items, where this host maps it and what of it runs now. Read-only: changes are 「去设置 › 项目」.
import type { DashboardOverview, DashboardProjectDetail, ProjectRole, Row } from '@polyforge/contract';
import { workflowLabel } from '@polyforge/contract';
import { statusLabel } from '../labels.tsx';
import { countText } from './model.ts';
import { GapNote, ItemName, Loading, ReadError, SettingsJump, Tag } from './parts.tsx';
import { dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

const roleLabels: Readonly<Record<ProjectRole, string>> = { maintainer: '维护者', writer: '可写', viewer: '只读' };
const roleText = (role: ProjectRole | null) => role ? roleLabels[role] : '非成员';

function Detail({ profile, name, overview, onItem, token }: {
  profile: string; name: string; overview: DashboardOverview; onItem: (row: Row) => void; token: number;
}) {
  const read = usePolledRead(dashboardPaths.project(profile, name), readDashboard, refreshMs.project, token);
  const detail = read.value as DashboardProjectDetail | undefined;
  const now = overview.byProject[name];
  if (!detail) return read.error ? <ReadError error={read.error} retry={read.refresh} what={`无法读取项目 ${name}`} /> : <Loading what={`项目 ${name}`} />;
  const { project, members, repos, recent } = detail;
  return <div className="dash-project">
    <header className="dash-detail-head">
      <h3>{project.name}{project.status === 'deactivated' && <Tag>已停用</Tag>}</h3>
      <SettingsJump jump={{ to: 'project', project: project.name }} />
    </header>
    <p className="dash-summary">我的角色 {roleText(project.myRole)} · 成员 {project.memberCount} · 仓库 {project.repoCount}</p>
    {project.description && <p className="dash-prose">{project.description}</p>}
    <p className="dash-summary">现在：运行 {countText(now?.running ?? 0)} · 就绪 {overview.lens === 'mine' ? '—' : countText(now?.ready ?? 0)} · 搁置
      {` ${countText(now?.parked ?? 0)}`}</p>
    <p className="dash-bind">本机绑定：{project.bound.length ? <span className="dash-good">{project.bound.join('、')}</span>
      : <><span className="dash-warn">本机未绑定</span><SettingsJump jump={{ to: 'workspaces' }} /></>}</p>
    {project.canManage && <p className="dash-foot">可在设置中管理成员与仓库。</p>}
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    <GapNote gap={detail} retry={read.refresh} />
    <div className="dash-columns">
      <section className="dash-card" aria-labelledby="dash-members">
        <h4 className="dash-card-head" id="dash-members">成员（{members.length}）</h4>
        {members.length ? <ul className="dash-plain dash-members">{members.map(member => <li key={member.id}>
          {member.displayName}{member.me && '（我）'} <small>{roleLabels[member.role]}</small></li>)}</ul> : <p className="dash-empty">没有成员。</p>}
      </section>
      <section className="dash-card" aria-labelledby="dash-repos">
        <h4 className="dash-card-head" id="dash-repos">仓库（{repos.length}）</h4>
        {repos.length ? <ul className="dash-plain">{repos.map(repo => <li key={repo.name}>
          <strong>{repo.name}</strong> <code>{repo.url}</code>{repo.description && <small>{repo.description}</small>}</li>)}</ul>
          : <p className="dash-empty">没有登记仓库。</p>}
      </section>
    </div>
    {recent && <section className="dash-card" aria-labelledby="dash-project-recent">
      <h4 className="dash-card-head" id="dash-project-recent">最近工单（{recent.length}）</h4>
      {recent.length ? <ul className="dash-rows">{recent.map(row => <li key={row.id}>
        <button type="button" className="dash-row" onClick={() => onItem(row)}>
          <span className="dash-row-main"><span className="dash-row-name"><ItemName row={row} /></span><small>{workflowLabel(row.bundle) ?? '—'}</small></span>
          <span className="dash-row-tags"><Tag>{statusLabel(row.status)}</Tag></span>
        </button></li>)}</ul> : <p className="dash-empty">还没有工单。</p>}
    </section>}
  </div>;
}

/** No project to show: the sentence for an admin (none on the AIHub) or anyone else (a member of none), and the jump. */
export function NoProjects({ aihub, admin }: { aihub: string; admin: boolean }) {
  return <div className="dash-empty-state">
    <p className="dash-empty">{admin ? `${aihub} 还没有项目。` : `你在 ${aihub} 上还不是任何项目的成员。`}</p>
    <SettingsJump jump={{ to: 'project' }} />
  </div>;
}

export function ProjectsPage({ profile, aihub, overview, selected, onSelect, onItem, token }: {
  profile: string; aihub: string; overview: DashboardOverview; selected?: string; onSelect: (name: string | undefined) => void;
  onItem: (row: Row) => void; token: number;
}) {
  const projects = overview.projects ?? [];
  const admin = Boolean(overview.me?.admin && !overview.me.projectScope);
  if (!overview.projects) return <p className="dash-empty">项目列表没有读到。</p>;
  if (!projects.length) return <NoProjects aihub={aihub} admin={admin} />;
  const shown = projects.find(project => project.name === selected);
  return <div className="dash-projects" data-detail={shown ? true : undefined}>
    <nav className="dash-card dash-project-list" aria-label="项目列表"><ul>{projects.map(project => <li key={project.id}>
      <button type="button" aria-pressed={project.name === shown?.name} data-deactivated={project.status === 'deactivated' || undefined}
        onClick={() => onSelect(project.name)}><span>{project.name}</span><small>{roleText(project.myRole)}
          {project.status === 'deactivated' ? ' · 已停用' : ''}</small></button></li>)}</ul></nav>
    {shown ? <section className="dash-card dash-project-detail" aria-label="项目详情">
      <button type="button" className="dash-link dash-detail-back" data-back-action onClick={() => onSelect(undefined)}>返回列表</button>
      <Detail key={shown.name} profile={profile} name={shown.name} overview={overview} onItem={onItem} token={token} />
    </section> : <p className="dash-detail-empty">选择一个项目查看成员、仓库与最近工单。</p>}
  </div>;
}
