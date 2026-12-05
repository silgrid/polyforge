import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { HostError } from '../host-login.ts';
import { GroupField, GroupSelect, InlineAdd, InlineField, InlineRefusal, InlineSelect, useInlineGroup } from './inline.tsx';
import {
  readProject, readProjects, repoDescriptionProblem, repoNameProblem, repoUrlProblem, searchUsers, writeProject,
} from './projects-client.ts';
import type {
  ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsCell, ProjectsList, ProjectUser, ProjectWrite,
} from './projects-client.ts';
import type { HostAihubRead } from './aihub-client.ts';
import { newProjectName } from './aihub-first-use.ts';
import type { SettingsTarget, SettingsViewProps } from './types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import './settings-projects.css';

// 设置 → Polyforge → 项目 (polyforge#286): each AIHub's projects I can see on the left, one project's members and repos
// on the right. AIHub decides every permission; the page offers what the host derived (canManage, canCreate, reposBlock)
// and shows a refusal in the host's words. Every change is made in place (inline.tsx); removing a member or a repo asks
// first.

const roleText: Record<ProjectRole, string> = { maintainer: '维护者', writer: '可写', viewer: '只读' };
const roleOptions = (['maintainer', 'writer', 'viewer'] as const).map(value => ({ value, label: roleText[value] }));
const kindText = { human: '人', machine: '机器', unknown: '类型未知' } as const;
const lastMaintainerText = '项目至少要保留一名维护者，不能移除或降级。';

type Selection = { profile: string; name: string };
type Read<T> = { loading: boolean; data?: T; error?: { message: string; detail?: string } };

const failureOf = (failure: unknown) => ({ message: errorText(failure), detail: failureDetail(failure) || undefined });
const aborted = (failure: unknown) => failure instanceof DOMException && failure.name === 'AbortError';
const cellName = (cell: ProjectsCell) => cell.builtin ? '内置 AIHub' : cell.profile === 'default' ? 'default（默认 AIHub）' : cell.profile;

function myRoleText(row: ProjectRow, cell: ProjectsCell | undefined) {
  return row.myRole ? roleText[row.myRole] : cell?.me?.admin ? '管理员' : cell?.me ? '非成员' : '角色未知';
}

/**
 * `aihub`: the host's built-in AIHub (aihub-client.ts): its group offers 「启动」 while it is stopped. `target`: the
 * project (of the AIHub `cell`) it opens on.
 */
export function SettingsProjects({ props, aihub, target = {} }: { props: SettingsViewProps; aihub?: HostAihubRead; target?: SettingsTarget }) {
  const connected = Boolean(props.workstation?.connected);
  const [list, setList] = useState<Read<ProjectsList>>({ loading: connected });
  const [selection, setSelection] = useState<Selection | undefined>(target.cell && target.project ? { profile: target.cell, name: target.project } : undefined);
  const [detail, setDetail] = useState<Read<ProjectDetail>>({ loading: false });
  const listAbort = useRef<AbortController>(undefined);
  const detailAbort = useRef<AbortController>(undefined);

  const loadList = useCallback(async (quiet = false) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    if (!quiet) setList(previous => ({ ...previous, loading: true, error: undefined }));
    try {
      const data = await readProjects(controller.signal);
      if (!controller.signal.aborted) setList({ loading: false, data });
    } catch (failure) {
      if (!aborted(failure) && !controller.signal.aborted) setList(previous => ({ ...previous, loading: false, error: failureOf(failure) }));
    }
  }, []);

  const loadDetail = useCallback(async (target: Selection) => {
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    setDetail(previous => ({ loading: true, data: previous.data?.profile === target.profile && previous.data.project.name === target.name ? previous.data : undefined }));
    try {
      const data = await readProject(target.profile, target.name, controller.signal);
      if (!controller.signal.aborted) setDetail({ loading: false, data });
    } catch (failure) {
      if (!aborted(failure) && !controller.signal.aborted) setDetail({ loading: false, error: failureOf(failure) });
    }
  }, []);

  useEffect(() => {
    if (connected) void loadList();
    return () => { listAbort.current?.abort(); detailAbort.current?.abort(); };
  }, [connected, loadList]);

  // The built-in AIHub started or stopped: its group is read again.
  const hubState = aihub?.data?.pending ? 'pending' : aihub?.data?.state;
  const seenHub = useRef(hubState);
  useEffect(() => {
    if (seenHub.current !== undefined && hubState !== undefined && seenHub.current !== hubState && hubState !== 'pending' && connected) {
      void loadList(true);
    }
    seenHub.current = hubState;
  }, [hubState, connected, loadList]);

  // The first listed project shows until one is picked; a project that left the list (I left it) is dropped.
  const cells = list.data?.cells ?? [];
  const listed = (target?: Selection) => Boolean(target && cells.some(cell => cell.profile === target.profile &&
    cell.projects?.some(row => row.name === target.name)));
  const first = cells.flatMap(cell => (cell.projects ?? []).map(row => ({ profile: cell.profile, name: row.name })))[0];
  const shown = listed(selection) ? selection : first;
  const shownKey = shown && JSON.stringify([shown.profile, shown.name]);
  useEffect(() => {
    if (!shown) { detailAbort.current?.abort(); setDetail({ loading: false }); return; }
    void loadDetail(shown);
  }, [shownKey, loadDetail]);

  /** After a write: the answer's detail when it came, else a fresh read; the list follows quietly (roles, counts). */
  function written(target: Selection, next: ProjectDetail | undefined) {
    if (next) setDetail({ loading: false, data: next });
    else void loadDetail(target);
    void loadList(true);
  }

  async function create(cell: ProjectsCell, draft: { name: string; description: string }) {
    const { detail: next } = await writeProject({ action: 'create', profile: cell.profile, name: draft.name,
      ...(draft.description ? { description: draft.description } : {}) });
    // The new project is selected once the list carries it; its detail is the answer's until read again.
    setSelection({ profile: cell.profile, name: draft.name });
    await loadList(true);
    if (next) setDetail({ loading: false, data: next });
  }

  const blocked = !connected ? '未连接主机。' : list.loading && !list.data ? '正在读取项目…' : undefined;
  const selectedCell = shown && cells.find(cell => cell.profile === shown.profile);
  return <>
    <PageHead title="项目" description="各 AIHub 上你可见的项目，及其成员与仓库。"
      actions={connected && <Button icon={<Icon name="refresh" />} disabled={list.loading} onClick={() => {
        // The open project is read again too: a refusal that asks for a refresh (a repo re-pointed elsewhere) means it.
        void loadList();
        if (shown) void loadDetail(shown);
      }}>刷新</Button>} />
    {blocked && <p className="pf-settings-muted" role="status">{blocked}</p>}
    {list.error && <div className="pf-settings-read-state">
      <ErrorDetail className="pf-settings-error" detail={list.error.detail}>{list.error.message}</ErrorDetail>
      <Button onClick={() => void loadList()}>重试</Button>
    </div>}
    {list.data?.unavailable && <div className="pf-settings-read-state">
      <p className="pf-settings-error" role="alert">{list.data.unavailable}</p>
      <Button onClick={() => void loadList()}>重试</Button>
    </div>}
    {list.data && <div className="pf-settings-split pf-projects-split">
      <nav className="pf-projects-nav" aria-label="项目列表">
        {cells.map(cell => <ProjectGroup key={cell.profile} cell={cell} selected={shown} aihub={cell.builtin ? aihub : undefined}
          onSelect={name => setSelection({ profile: cell.profile, name })} onCreate={draft => create(cell, draft)} />)}
        {cells.length === 0 && !list.data.unavailable && <Empty>主机尚未连接 AIHub，请先在「AIHub」标签添加。</Empty>}
      </nav>
      <section className="pf-settings-detail" aria-label="项目详情">
        {shown ? <ProjectPanel key={shownKey} cell={selectedCell} read={detail} onRetry={() => void loadDetail(shown)}
          onWrite={async input => {
            const { detail: next } = await writeProject(input);
            written(shown, next);
          }} /> : cells.length > 0 && <Empty>选择左侧的项目查看成员。</Empty>}
      </section>
    </div>}
  </>;
}

function ProjectGroup({ cell, selected, onSelect, onCreate, aihub }: {
  cell: ProjectsCell; selected?: Selection; onSelect: (name: string) => void;
  onCreate: (draft: { name: string; description: string }) => Promise<void>;
  /** The built-in AIHub's group: while it is stopped, 「启动」 starts it here. */
  aihub?: HostAihubRead;
}) {
  const projects = cell.projects ?? [];
  const block = cell.createBlock && cell.createBlock !== cell.issue?.error ? cell.createBlock : undefined;
  const stopped = cell.builtin && cell.issue?.reason === 'stopped';
  const hub = aihub?.data;
  const startable = Boolean(stopped && hub?.supported && !hub.pending && (hub.state === 'stopped' || hub.state === 'disabled') &&
    hub.identity !== 'foreign');
  const start = useSettingsAction();
  return <section className="pf-projects-group" aria-label={cell.builtin ? '内置 AIHub' : `AIHub ${cell.profile}`}>
    <h3 className="pf-projects-group-head">
      <span className="pf-settings-grow">{cellName(cell)}
        <small>{cell.me ? `以 ${cell.me.displayName} 身份` : cell.builtin ? '仅主机内部 · localhost:8420' : cell.server ?? ''}</small></span>
      {cell.me?.admin && <span className="pf-settings-badge" data-tone="blue">管理员</span>}
    </h3>
    {cell.issue && <ErrorDetail className="pf-projects-issue" role="status" detail={cell.issue.detail}>{cell.issue.error}</ErrorDetail>}
    {projects.map(row => <button type="button" key={row.name} className="pf-settings-list-row" data-status={row.status}
      aria-pressed={selected?.profile === cell.profile && selected.name === row.name} onClick={() => onSelect(row.name)}>
      <span className="pf-settings-grow">{row.name}{row.status === 'deactivated' && '（已停用）'}
        <small>{myRoleText(row, cell)} · {row.memberCount} 名成员</small></span>
    </button>)}
    {cell.projects && projects.length === 0 && <Empty>{cell.builtin ? '还没有项目' : '暂无项目'}</Empty>}
    {cell.builtin && cell.projects && projects.length === 0 && cell.canCreate && <p className="pf-settings-muted pf-projects-builtin-hint">
      也可以在「工作空间」里为一个目录一键「新建项目并绑定」。</p>}
    {startable && aihub && <Button className="pf-projects-builtin-start" size="small" disabled={start.pending}
      onClick={() => void start.run(() => aihub.change('start'))}>{start.pending ? '正在启动…' : '启动'}</Button>}
    {start.error && <ErrorDetail className="pf-settings-error" detail={start.detail}>{start.error}</ErrorDetail>}
    {!stopped && <InlineAdd label="新建项目" groupLabel={`在 ${cell.builtin ? '内置 AIHub' : cell.profile} 新建项目`} disabled={!cell.canCreate}
      values={{ name: '', description: '' }} hint="Enter 新建 · Esc 取消" onSave={onCreate}>
      <GroupField name="name" label="项目名" mono maxLength={40} placeholder="例如 my-project"
        validate={value => newProjectName.test(value) ? undefined : '只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。'} />
      <GroupField name="description" label="描述（可选）" maxLength={500}
        validate={value => value.length > 500 ? '描述最多 500 个字符。' : undefined} />
      <p className="pf-settings-muted">你将成为该项目的维护者；项目名建好后不能修改。</p>
    </InlineAdd>}
    {!cell.canCreate && block && <p className="pf-settings-muted pf-projects-create-block">{block}</p>}
  </section>;
}

function ProjectPanel({ cell, read, onRetry, onWrite }: {
  cell?: ProjectsCell; read: Read<ProjectDetail>; onRetry: () => void; onWrite: (input: ProjectWrite) => Promise<void>;
}) {
  const data = read.data;
  if (!data) {
    if (read.error) return <div className="pf-settings-read-state">
      <ErrorDetail className="pf-settings-error" detail={read.error.detail}>{read.error.message}</ErrorDetail>
      <Button onClick={onRetry}>重试</Button>
    </div>;
    return <p className="pf-settings-muted" role="status">正在读取项目成员…</p>;
  }
  const { project, members, issue } = data;
  const maintainers = members.filter(member => member.role === 'maintainer').length;
  const role = myRoleText(project, cell);
  return <>
    <PageHead title={project.name} description={project.description} />
    <dl className="pf-settings-info" aria-label="项目信息">
      <dt>AIHub</dt><dd>{cell ? cellName(cell) : data.profile}</dd>
      <dt>状态</dt><dd>{project.status === 'deactivated' ? '已停用' : '正常'}</dd>
      <dt>我的角色</dt><dd>{role}</dd>
    </dl>
    {issue && <ErrorDetail className="pf-projects-issue" role="status" detail={issue.detail}>{issue.error}</ErrorDetail>}
    {read.error && <ErrorDetail className="pf-settings-error" detail={read.error.detail}>{read.error.message}</ErrorDetail>}
    <section className="pf-settings-group" aria-label="成员">
      <SectionHead title={`成员（${members.length}）`} />
      {!project.canManage && !issue && <p className="pf-settings-muted" role="note">
        {project.myRole ? `你在此项目是「${role}」成员，只能查看成员列表。` : '你不能管理此项目的成员。'}</p>}
      <ul className="pf-projects-members" aria-label="成员列表">
        {members.map(member => <MemberRow key={member.id} member={member} canManage={project.canManage}
          last={member.role === 'maintainer' && maintainers === 1}
          onRole={next => onWrite({ action: 'member-role', profile: data.profile, project: project.name, user: member.id, role: next })}
          onRemove={() => onWrite({ action: 'member-remove', profile: data.profile, project: project.name, user: member.id })} />)}
      </ul>
      {members.length === 0 && <Empty>暂无成员</Empty>}
      {project.canManage && <InlineAdd label="添加成员" groupLabel={`添加成员到 ${project.name}`} hint="Enter 添加 · Esc 取消"
        values={{ query: '', user: '', role: 'writer' }}
        validate={draft => draft.user ? undefined : '请先按显示名搜索，并选择一名用户。'}
        onSave={draft => onWrite({ action: 'member-add', profile: data.profile, project: project.name, user: draft.user,
          role: draft.role as ProjectRole })}>
        <UserPicker profile={data.profile} members={members} />
        <GroupSelect name="role" label="角色" options={roleOptions} />
      </InlineAdd>}
      <p className="pf-settings-muted">成员变动最多两分钟后同步到团队消息的联系人。</p>
    </section>
    <RepoSection data={data} role={role} onWrite={onWrite} />
  </>;
}

/**
 * 仓库: the project's task-repo inventory (AIHub projects.repos), cloned into each claimed work item as repos/<name>. A
 * manager adds one (with a description or not), changes an address or a description in place and deletes one after a
 * confirmation; a list pf would not write back as it is (reposBlock) and a non-manager read it only.
 */
function RepoSection({ data, role, onWrite }: { data: ProjectDetail; role: string; onWrite: (input: ProjectWrite) => Promise<void> }) {
  const { project, repos, reposBlock, issue } = data;
  const editable = project.canManage && !reposBlock;
  const target = { profile: data.profile, project: project.name };
  // A host refusal about one field (a name the project has) shows under that field of the group.
  async function write(input: ProjectWrite) {
    try { await onWrite(input); } catch (failure) {
      throw failure instanceof HostError && typeof failure.body.field === 'string' && failure.body.field
        ? new InlineRefusal(failure.message, failure.body.field) : failure;
    }
  }
  const note = !project.canManage
    ? !issue && (project.myRole ? `你在此项目是「${role}」成员，只能查看仓库。` : '你不能管理此项目的仓库。')
    : reposBlock;
  return <section className="pf-settings-group" aria-label="仓库">
    <SectionHead title={`仓库（${repos.length}）`} />
    {note && <p className="pf-settings-muted" role="note">{note}</p>}
    <ul className="pf-projects-repos" aria-label="仓库列表">
      {/* Two repos of one name (AIHub checks nothing): the host tells them apart by the address shown, the key by the index. */}
      {repos.map((repo, index) => <RepoRow key={repos.findIndex(row => row.name === repo.name) === index ? repo.name : `${repo.name}#${index}`}
        repo={repo} editable={editable}
        onEdit={url => write({ action: 'repo-edit', ...target, name: repo.name, was: repo.url, url })}
        onDescribe={description => write({ action: 'repo-edit', ...target, name: repo.name, was: repo.url, description,
          wasDescription: repo.description ?? '' })}
        onRemove={() => write({ action: 'repo-remove', ...target, name: repo.name, was: repo.url })} />)}
    </ul>
    {repos.length === 0 && <Empty>暂无仓库</Empty>}
    {editable && <InlineAdd label="添加仓库" groupLabel={`添加仓库到 ${project.name}`} hint="Enter 添加 · Esc 取消"
      values={{ name: '', url: '', description: '' }} onSave={draft => write({ action: 'repo-add', ...target, name: draft.name,
        url: draft.url, ...(draft.description ? { description: draft.description } : {}) })}>
      <GroupField name="name" label="仓库名" mono maxLength={64} placeholder="例如 my-repo" validate={repoNameProblem} />
      <GroupField name="url" label="地址" mono maxLength={2048} placeholder="例如 https://github.com/org/repo.git" validate={repoUrlProblem} />
      <GroupField name="description" label="说明" maxLength={500} placeholder="可不填，例如 主干代码" validate={repoDescriptionProblem} />
    </InlineAdd>}
    <p className="pf-settings-muted">认领工单的主机用自己的 git 凭据，把这些仓库克隆到工单目录下的 <code>{'repos/<仓库名>'}</code>。</p>
  </section>;
}

function RepoRow({ repo, editable, onEdit, onDescribe, onRemove }: {
  repo: ProjectRepoRow; editable: boolean; onEdit: (url: string) => Promise<void>; onDescribe: (description: string) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const action = useSettingsAction();
  return <li className="pf-projects-repo" aria-label={repo.name}>
    <div className="pf-projects-repo-line">
      <code className="pf-projects-repo-name">{repo.name}</code>
      {editable
        ? <InlineField className="pf-projects-repo-url" layout="bare" label={`${repo.name} 的地址`} mono maxLength={2048} value={repo.url}
          validate={repoUrlProblem} onSave={onEdit} />
        : <code className="pf-projects-repo-url">{repo.url}</code>}
      {editable && <Button size="small" disabled={action.pending}
        onClick={() => { action.clearError(); setConfirming(true); }}>{action.pending ? '正在删除…' : '删除'}</Button>}
    </div>
    {editable
      ? <InlineField className="pf-projects-repo-note" layout="bare" label={`${repo.name} 的说明`} maxLength={500}
        value={repo.description ?? ''} placeholder="添加说明" validate={repoDescriptionProblem} onSave={onDescribe} />
      : repo.description && <p className="pf-settings-muted pf-projects-repo-note">{repo.description}</p>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {confirming && <ConfirmDialog title={`从项目删除仓库 ${repo.name}？`} confirmLabel="确认删除" danger
      onCancel={() => setConfirming(false)} onConfirm={() => {
        setConfirming(false);
        void action.run(onRemove);
      }} message={<ul className="pf-projects-confirm">
        <li>认领工单时不再克隆 <code>{repo.name}</code>（<code>{repo.url}</code>）。</li>
        <li>已登记此仓库的排队工单将无法认领，直到重新添加同名仓库。</li>
        <li>远端仓库本身不受影响。</li>
      </ul>} />}
  </li>;
}

function MemberRow({ member, canManage, last, onRole, onRemove }: {
  member: ProjectMemberRow; canManage: boolean; last: boolean;
  onRole: (role: ProjectRole) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const action = useSettingsAction();
  const name = member.me ? `${member.displayName}（我）` : member.displayName;
  return <li className="pf-projects-member" aria-label={member.displayName}>
    <div className="pf-settings-harness-line">
      <span className="pf-settings-grow">{name}<small><code>{member.id}</code> · {kindText[member.kind]}</small></span>
      {canManage ? <span className="pf-projects-member-actions">
        <InlineSelect layout="bare" label={`${member.displayName} 的角色`} value={member.role} options={roleOptions}
          disabled={last || action.pending} onChange={next => onRole(next as ProjectRole)} />
        <Button size="small" disabled={last || action.pending} title={last ? lastMaintainerText : undefined}
          onClick={() => { action.clearError(); setConfirming(true); }}>{action.pending ? '正在移除…' : '移除'}</Button>
      </span> : <span className="pf-settings-badge" data-tone={member.role === 'maintainer' ? 'blue' : undefined}>{roleText[member.role]}</span>}
    </div>
    {canManage && last && <p className="pf-settings-muted pf-projects-member-note">{lastMaintainerText}</p>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {confirming && <ConfirmDialog title={`从项目移除 ${member.displayName}？`} confirmLabel="确认移除" danger
      onCancel={() => setConfirming(false)} onConfirm={() => {
        setConfirming(false);
        void action.run(onRemove);
      }} message={<ul className="pf-projects-confirm">
        <li>{member.displayName}（<code>{member.id}</code>）将不再是此项目的成员。</li>
        {member.kind === 'machine'
          ? <li>对应主机将无法再认领此项目的工单。</li>
          : <li>对方正在运行的工单将无法回写，需要维护者执行 force-end。</li>}
        {member.me && <li>移除自己后，你将看不到此项目（管理员除外）。</li>}
      </ul>} />}
  </li>;
}

/** The 「添加成员」 picker: people found by display name, the id beside a name two people share; members are greyed. */
function UserPicker({ profile, members }: { profile: string; members: readonly ProjectMemberRow[] }) {
  const { draft, set, saving } = useInlineGroup<{ query: string; user: string; role: string }>();
  const [found, setFound] = useState<{ query: string; users: ProjectUser[]; total: number }>();
  const [error, setError] = useState<{ message: string; detail?: string }>();
  const [searching, setSearching] = useState(false);
  const name = useId();
  const query = draft.query.trim();

  useEffect(() => {
    if (!query) { setFound(undefined); setError(undefined); setSearching(false); return; }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      searchUsers(profile, query, controller.signal).then(result => {
        setFound({ query, ...result });
        setError(undefined);
        setSearching(false);
      }, failure => {
        if (aborted(failure)) return;
        setFound(undefined);
        setError(failureOf(failure));
        setSearching(false);
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [profile, query]);

  const users = found?.users ?? [];
  const counts = new Map<string, number>();
  for (const user of users) counts.set(user.displayName, (counts.get(user.displayName) ?? 0) + 1);
  return <div className="pf-projects-picker">
    <div className="pf-inline-stack">
      <label className="pf-inline-stack-label" htmlFor={`${name}-search`}>用户</label>
      <input id={`${name}-search`} className="pf-inline-input" value={draft.query} placeholder="按显示名搜索" spellCheck={false}
        autoComplete="off" readOnly={saving} onChange={event => { set('query', event.target.value); set('user', ''); }} />
    </div>
    {searching && <p className="pf-settings-muted" role="status">正在搜索…</p>}
    {error && <ErrorDetail className="pf-settings-error" detail={error.detail}>{error.message}</ErrorDetail>}
    {found && !searching && (users.length ? <fieldset className="pf-projects-results">
      <legend>搜索结果</legend>
      {users.map(user => {
        const member = members.some(row => row.id === user.id);
        return <label key={user.id} data-checked={draft.user === user.id || undefined} data-member={member || undefined}>
          <input type="radio" name={name} value={user.id} checked={draft.user === user.id} disabled={member}
            onChange={() => set('user', user.id)} />
          <span>{user.displayName}{(counts.get(user.displayName) ?? 0) > 1 && <> <code>{user.id}</code></>}
            {member && <small>（已是成员）</small>}</span>
        </label>;
      })}
      {found.total > users.length && <small>只显示前 {users.length} 个，共 {found.total} 个匹配，请输入更完整的显示名。</small>}
    </fieldset> : <p className="pf-settings-muted" role="status">没有显示名含「{found.query}」的用户。</p>)}
  </div>;
}
