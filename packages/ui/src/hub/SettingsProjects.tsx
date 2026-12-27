import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/contract';
import type {
  ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsHub, ProjectsList, ProjectUser, ProjectWrite,
} from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { ConfirmActionDialog, ErrorDetail, toast, useConfirmAction } from '../kit/ui/index.ts';
import { connectionLost, HostError } from '../kit/host-login.ts';
import { GroupField, GroupSelect, InlineField, InlineRefusal, InlineSelect, useInlineGroup } from '../kit/settings/inline.tsx';
import { AddRow, FoldRow, RemoveButton } from '../kit/settings/rows.tsx';
import { placeOf, placeProblem, useMoveProject } from '../kit/project-place.ts';
import type { MoveProject } from '../kit/project-place.ts';
import { readProject, readProjects, searchUsers, writeProject } from './projects-client.ts';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, Icon, ObjectPage, ReadState, StatusBadge, TabPanel, usePageTab } from '../kit/settings/ui.tsx';
import { HelpTip, ScrollList, SettingBlock, SettingsCard, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { projectTabs, ProjectSettingsTab, SettingsProblem, useProjectSettings } from './ProjectSettings.tsx';
import './settings-projects.css';
import { useReadAgain } from '../kit/after-outage.ts';
import { cellName } from '../kit/aihub-label.ts';

// 设置 › AIHub: an AIHub's projects I can see (its 项目 tab) and a project's own page. AIHub decides every permission; the page offers what the host derived (canManage, canCreate, reposBlock)
// and shows a refusal in the host's words. Every change is made in place (inline.tsx, rows.tsx); removing a member or a repo asks
// first. A key the AIHub refused offers 「更换密钥 ›」, straight to that AIHub's key field on 连接 (S13).

const roleText: Record<ProjectRole, string> = { maintainer: '维护者', writer: '可写', viewer: '只读' };
const roleOptions = (['maintainer', 'writer', 'viewer'] as const).map(value => ({ value, label: roleText[value] }));
const kindText = { machine: '机器', unknown: '类型未知' } as const;
const lastMaintainerText = '项目至少要留一名维护者。';

type Read<T> = { loading: boolean; data?: T; error?: { message: string; detail?: string } };

const failureOf = (failure: unknown) => ({ message: errorText(failure), detail: failureDetail(failure) || undefined });
const aborted = (failure: unknown) => failure instanceof DOMException && failure.name === 'AbortError';
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/**
 * A read's issue in one line, pf's words under 「详情」; an AIHub that refused the host's key (AUTH-401) offers to change
 * it, on 连接 at that AIHub's key field.
 */
function Issue({ issue, profile, navigate }: { issue: { error: string; code?: string; detail?: string }; profile: string; navigate: Navigate }) {
  return <div className="pf-projects-issue">
    <ErrorDetail role="status" detail={issue.detail}>{issue.error}</ErrorDetail>
    {issue.code === 'AUTH-401' && <Button size="small" onClick={() => navigate('cells', { cell: profile, focus: 'key' })}>更换密钥 ›</Button>}
  </div>;
}

/** Every AIHub's projects I can see (GET /api/settings/projects). */
export type ProjectList = { list: Read<ProjectsList>; loadList: (quiet?: boolean) => Promise<void> };

export function useProjectList(connected: boolean): ProjectList {
  const [list, setList] = useState<Read<ProjectsList>>({ loading: connected });
  const listAbort = useRef<AbortController>(undefined);
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const listLost = useReadAgain(() => void loadList());
  const loadList = useCallback(async (quiet = false) => {
    listAbort.current?.abort();
    const controller = new AbortController();
    listAbort.current = controller;
    if (!quiet) setList(previous => ({ ...previous, loading: true, error: undefined }));
    try {
      const data = await readProjects(controller.signal);
      if (!controller.signal.aborted) setList({ loading: false, data });
    } catch (failure) {
      if (aborted(failure) || controller.signal.aborted) return;
      if (connectionLost(failure)) listLost();
      else setList(previous => ({ ...previous, loading: false, error: failureOf(failure) }));
    }
  }, [listLost]);
  useEffect(() => {
    if (connected) void loadList();
    return () => listAbort.current?.abort();
  }, [connected, loadList]);
  return { list, loadList };
}

/** One project's page: the settings shell shows it once the list has it, or while the list is on its way. */
export function ProjectPage({ props, projects, profile, target, navigate, revision, onRefresh }: {
  props: SettingsViewProps; projects: ProjectList; profile: string;
  /** The project (`project`), and the place on it 设置 opened at. */
  target: SettingsTarget; navigate: Navigate;
  /** Counts the page's 「刷新」: the project is read again on each. */
  revision: number; onRefresh: () => void;
}) {
  const { list, loadList } = projects;
  const name = target.project;
  const connected = Boolean(props.workstation?.connected);
  const [detail, setDetail] = useState<Read<ProjectDetail>>({ loading: false });
  const abort = useRef<AbortController>(undefined);
  const lost = useReadAgain(() => void load());
  const load = useCallback(async () => {
    if (!name) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setDetail(previous => ({ loading: true, data: previous.data }));
    try {
      const data = await readProject(profile, name, controller.signal);
      if (!controller.signal.aborted) setDetail({ loading: false, data });
    } catch (failure) {
      if (aborted(failure) || controller.signal.aborted) return;
      if (connectionLost(failure)) lost();
      else setDetail({ loading: false, error: failureOf(failure) });
    }
  }, [profile, name, lost]);
  const known = Boolean(list.data);
  useEffect(() => {
    if (known) void load();
    return () => abort.current?.abort();
  }, [known, load, revision]);

  /** The answer's detail when it came, else a fresh read; the list follows quietly (roles, counts). */
  async function onWrite(input: ProjectWrite) {
    const { detail: next } = await writeProject(input);
    if (next) setDetail({ loading: false, data: next });
    else void load();
    void loadList(true);
  }

  const refresh = connected && <Button icon={<Icon name="refresh" />} disabled={list.loading} onClick={onRefresh}>刷新</Button>;
  if (!detail.data) return <ObjectPage title={name ?? '项目'} actions={refresh}>
    {!connected ? <Empty>未连接主机。</Empty>
      : !known ? <ReadState loading={list.loading} error={list.error?.message} detail={list.error?.detail} what="项目" />
      : <ReadState loading={!detail.error} error={detail.error?.message} detail={detail.error?.detail} what="项目成员" onRetry={() => void load()} />}
  </ObjectPage>;
  return <ProjectPanel data={detail.data} read={detail} refresh={refresh}
    onWrite={onWrite} navigate={navigate} target={target} props={props} revision={revision} />;
}

/** The workspace of this host a project is in, to change; one that is off, or not registered, is listed only while the project is in it. */
function PlaceSelect({ props, profile, project, onMove }: { props: SettingsViewProps; profile: string; project: string; onMove: MoveProject }) {
  const index = props.workspaces;
  const at = placeOf(index, profile, project) ?? '';
  const spaces = index?.workspaces.filter(space => !space.disabled || space.path === at) ?? [];
  return <InlineSelect layout="bare" label={`${project} 的工作空间`} value={index && at} placeholder="未知"
    options={[{ value: '', label: '不用' }, ...spaces.map(space => ({ value: space.path, label: space.name })),
      ...at && !spaces.some(space => space.path === at) ? [{ value: at, label: at }] : []]}
    onChange={index && props.onBindWorkspace && !placeProblem(index, profile) ? to => onMove(profile, project, to) : undefined} />;
}

/** An AIHub's 项目 tab: its projects, each with its workspace; the ones in none fold behind 「其余 N 个」. */
export function HubProjects({ props, projects, profile, connected, navigate, onSelect }: {
  props: SettingsViewProps; projects: ProjectList; profile: string; connected: boolean; navigate: Navigate; onSelect: (name: string) => void;
}) {
  const { list, loadList } = projects;
  const move = useMoveProject(props);
  const [picked, setAll] = useState<boolean>();
  const [term, setTerm] = useState('');
  const form = useRef<HTMLSpanElement>(null);
  if (!connected) return <Empty>未连接主机。</Empty>;
  if (!list.data) return <ReadState loading={list.loading} error={list.error?.message} detail={list.error?.detail} what="项目" />;
  const cell = list.data.cells.find(item => item.profile === profile);
  if (!cell && list.loading) return <ReadState loading what="项目" />;
  if (!cell) return <Empty>{list.data.unavailable ?? '此 AIHub 暂无项目信息。'}</Empty>;
  async function create({ name, description }: { name: string; description: string }) {
    const shown = () => form.current?.checkVisibility();
    try { await writeProject({ action: 'create', profile, name, ...(description ? { description } : {}) }); }
    catch (failure) {
      if (!shown()) toast(`新建项目 ${name} 出错：${errorText(failure)}`, { tone: 'error' });
      throw failure;
    }
    await loadList(true);
    if (shown()) onSelect(name);
    else toast(`已新建项目 ${name}。`);
  }
  const used = cell.projects?.filter(row => placeOf(props.workspaces, profile, row.name)) ?? [];
  const rest = cell.projects?.filter(row => !used.includes(row)) ?? [];
  // With none in a workspace there is nothing else to show.
  const all = picked ?? !used.length;
  const line = (row: ProjectRow) => <SettingRow key={row.name} label={<>{row.name} {row.status === 'deactivated' && <StatusBadge label="已停用" tone="amber" />}</>}>
    <PlaceSelect props={props} profile={profile} project={row.name} onMove={(...input) => { setAll(all || undefined); return move(...input); }} />
  </SettingRow>;
  const problem = placeProblem(props.workspaces, profile);
  const block = cell.createBlock && cell.createBlock !== cell.issue?.error ? cell.createBlock : undefined;
  return <SettingsCard className="pf-projects">
    {cell.issue && <SettingBlock><Issue issue={cell.issue} profile={profile} navigate={navigate} /></SettingBlock>}
    {problem && <SettingBlock><p className="pf-settings-error" role="note">{problem}</p></SettingBlock>}
    {cell.projects && cell.projects.length > 0 && <div className="pf-set-row pf-projects-head"><span>项目</span><span>工作空间</span></div>}
    {used.length > 0 && <ScrollList tall={!all}>{used.map(line)}</ScrollList>}
    {rest.length > 0 && <div className="pf-set-row">
      <button type="button" className="pf-set-link" aria-expanded={all} onClick={() => { setAll(!all); setTerm(''); }}>{all ? '收起' : `其余 ${rest.length} 个`}</button>
      {all && rest.length > 6 && <input type="search" className="pf-set-input pf-projects-search" aria-label="搜索项目" placeholder="搜索" value={term}
        onChange={event => setTerm(event.target.value)} />}
    </div>}
    {all && rest.length > 0 && <ScrollList>{rest.filter(row => row.name.includes(term.trim())).map(line)}</ScrollList>}
    {cell.projects?.length === 0 && <SettingBlock><Empty>还没有项目</Empty></SettingBlock>}
    {!(cell.builtin && cell.issue?.reason === 'stopped') && <AddRow label="新建项目" groupLabel={`在 ${cellName(cell)} 新建项目`} disabled={!cell.canCreate}
      values={{ name: '', description: '' }} onSave={create}>
      <span ref={form} style={{ position: 'absolute' }} />
      <GroupField name="name" label="项目名" layout="bare" mono maxLength={40} placeholder="项目名，建好后不能改"
        validate={value => newProjectName.test(value) ? undefined : '只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。'} />
      <GroupField name="description" label="描述" layout="bare" maxLength={500} placeholder="描述（可空）"
        validate={value => value.length > 500 ? '描述最多 500 个字符。' : undefined} />
    </AddRow>}
    {!cell.canCreate && block && <SettingBlock><p className="pf-settings-muted" role="note">{block}</p></SettingBlock>}
  </SettingsCard>;
}

const scopes = { host: ['仅此主机', '别的主机各设各的'], shared: ['项目共用', '改了对所有成员和主机生效'] } as const;

/** The part of a project's tab that is this host's own, or that every member and host shares. */
function ScopeGroup({ scope, readOnly, children }: { scope: keyof typeof scopes; readOnly?: boolean; children: ReactNode }) {
  const id = useId();
  const [title, note] = scopes[scope];
  return <section className="pf-project-scope" aria-labelledby={id}>
    <header>
      <h3 id={id}>{title}</h3><span>{note}</span>
      {readOnly && <p className="pf-project-readonly" role="note">只读：需要维护者（maintainer）权限才能修改项目设置。</p>}
    </header>
    {children}
  </section>;
}

function ProjectPanel({ data, read, refresh, onWrite, navigate, target, props, revision }: {
  data: ProjectDetail; read: Read<ProjectDetail>; refresh: ReactNode; onWrite: (input: ProjectWrite) => Promise<void>;
  navigate: Navigate; target: SettingsTarget; props: SettingsViewProps; revision: number;
}) {
  const [tab, setTab] = usePageTab('project', projectTabs, target);
  const settingsState = useProjectSettings(data.profile, data.project.name, revision);
  const { project, members, issue } = data;
  const maintainers = members.filter(member => member.role === 'maintainer').length;
  const move = useMoveProject(props);
  const canManage = project.canManage && !issue;
  const readOnly = !project.canManage && !issue;
  const maxRunning = project.maxRunning;
  const settingsOf = (shown: Parameters<typeof ProjectSettingsTab>[0]['tab']) => <ProjectSettingsTab tab={shown} state={settingsState}
    catalogs={props.harnessCatalogs} profile={data.profile} project={project.name} initialWorkflow={target.workflow}
    renderHandbook={props.renderHandbook} renderLaneGraph={props.renderLaneGraph} stepUsesSession={props.stepUsesSession}
    hostModels={props.tiers?.find(tier => tier.id === 'default')?.candidates} onOpenConnections={() => navigate('models', { section: 'auth' })} />;
  return <ObjectPage className="pf-project-page" title={project.name} badge={project.status === 'deactivated' ? { label: '已停用', tone: 'amber' } : undefined}
    actions={refresh} tabs={projectTabs} tab={tab} onTab={setTab}>
    {issue && <Issue issue={issue} profile={data.profile} navigate={navigate} />}
    {read.error && <ErrorDetail className="pf-settings-error" detail={read.error.detail}>{read.error.message}</ErrorDetail>}
    {settingsState.record?.problems && <SettingsProblem problems={settingsState.record.problems} file={settingsState.record.file} state={settingsState} />}
    <TabPanel id="overview">
      <ScopeGroup scope="host">
        <SettingsSection id="overview">
          <SettingRow label="工作空间" error={placeProblem(props.workspaces, data.profile)}>
            <PlaceSelect props={props} profile={data.profile} project={project.name} onMove={move} />
          </SettingRow>
        </SettingsSection>
        {settingsOf('overview')}
      </ScopeGroup>
      <ScopeGroup scope="shared" readOnly={readOnly}>
        <SettingsSection>
          <SettingRow label="同时跑的工单">
            <InlineField label="同时跑的工单" layout="bare" value={maxRunning === undefined ? '' : String(maxRunning)} inputMode="numeric"
              placeholder={maxRunning === undefined ? '未知' : '默认 8'}
              onSave={canManage ? async value => {
                if (Number(value) !== maxRunning) await onWrite({ action: 'max-running', profile: data.profile, project: project.name, maxRunning: Number(value) });
              } : undefined}
              validate={value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 1000 ? undefined : '请填 1–1000 的整数。'} />
          </SettingRow>
          {project.description && <SettingRow label="描述"><span className="pf-set-value">{project.description}</span></SettingRow>}
        </SettingsSection>
        <RepoSection data={data} onWrite={onWrite} />
      </ScopeGroup>
    </TabPanel>
    <TabPanel id="members"><ScopeGroup scope="shared" readOnly={readOnly}>
      <SettingsCard>
        <ScrollList tall><ul className="pf-set-list" aria-label="成员列表">
          {members.map(member => <MemberRow key={member.id} member={member} canManage={project.canManage}
            shared={members.filter(row => row.displayName === member.displayName).length > 1}
            last={member.role === 'maintainer' && maintainers === 1}
            onRole={next => onWrite({ action: 'member-role', profile: data.profile, project: project.name, user: member.id, role: next })}
            onRemove={() => onWrite({ action: 'member-remove', profile: data.profile, project: project.name, user: member.id })} />)}
        </ul></ScrollList>
        {members.length === 0 && <SettingBlock><Empty>暂无成员</Empty></SettingBlock>}
        {project.canManage && <AddRow label="添加成员" groupLabel={`添加成员到 ${project.name}`}
          values={{ query: '', user: '', role: 'writer' }}
          validate={draft => draft.user ? undefined : '请先按显示名搜索，并选择一名用户。'}
          onSave={draft => onWrite({ action: 'member-add', profile: data.profile, project: project.name, user: draft.user,
            role: draft.role as ProjectRole })}>
          <UserPicker profile={data.profile} members={members} />
          <GroupSelect name="role" label="角色" layout="bare" options={roleOptions} />
        </AddRow>}
      </SettingsCard>
    </ScopeGroup></TabPanel>
    <TabPanel id="workflows">{tab === 'workflows' && <ScopeGroup scope="host">{settingsOf('workflows')}</ScopeGroup>}</TabPanel>
    {/* Mounted while another tab shows: it may hold unsaved text. */}
    <TabPanel id="memory"><ScopeGroup scope="host">{settingsOf('memory')}</ScopeGroup></TabPanel>
  </ObjectPage>;
}

/**
 * 仓库: the project's task-repo inventory (AIHub projects.repos), cloned into each claimed work item as repos/<name>. A
 * manager changes it; a list pf would not write back as it is (reposBlock) and a non-manager read it only.
 */
function RepoSection({ data, onWrite }: {
  data: ProjectDetail; onWrite: (input: ProjectWrite) => Promise<void>;
}) {
  const { project, repos, reposBlock } = data;
  const [open, setOpen] = useState<number>();
  const editable = project.canManage && !reposBlock;
  const target = { profile: data.profile, project: project.name };
  // A host refusal about one field (a name the project has) shows under that field of the group.
  async function write(input: ProjectWrite) {
    try { await onWrite(input); } catch (failure) {
      throw failure instanceof HostError && typeof failure.body.field === 'string' && failure.body.field
        ? new InlineRefusal(failure.message, failure.body.field) : failure;
    }
  }
  return <SettingsSection title="仓库">
    {repos.length > 0 && <ScrollList><ul className="pf-set-list" aria-label="仓库列表">
      {/* Two repos of one name (AIHub checks nothing): the host tells them apart by the address shown, the key by the index. */}
      {repos.map((repo, index) => <RepoRow key={repos.findIndex(row => row.name === repo.name) === index ? repo.name : `${repo.name}#${index}`}
        repo={repo} editable={editable} open={open === index} onToggle={() => setOpen(open === index ? undefined : index)}
        onEdit={url => write({ action: 'repo-edit', ...target, name: repo.name, was: repo.url, url })}
        onDescribe={description => write({ action: 'repo-edit', ...target, name: repo.name, was: repo.url, description,
          wasDescription: repo.description ?? '' })}
        onRemove={() => write({ action: 'repo-remove', ...target, name: repo.name, was: repo.url })} />)}
    </ul></ScrollList>}
    {project.canManage && reposBlock && <SettingBlock><p className="pf-set-value" role="note">{reposBlock}</p></SettingBlock>}
    {!repos.length && !editable && <SettingBlock><Empty>还没有仓库</Empty></SettingBlock>}
    {editable && <AddRow label="添加仓库" groupLabel={`添加仓库到 ${project.name}`}
      values={{ name: '', url: '', description: '' }} onSave={draft => write({ action: 'repo-add', ...target, name: draft.name,
        url: draft.url, ...(draft.description ? { description: draft.description } : {}) })}>
      <GroupField name="name" label="名称" layout="bare" maxLength={64} placeholder="名称" validate={repoNameProblem} />
      <GroupField name="url" label="地址" layout="bare" maxLength={2048} placeholder="https://…" validate={repoUrlProblem} />
      <GroupField name="description" label="说明" layout="bare" maxLength={500} placeholder="说明（可空）" validate={repoDescriptionProblem} />
    </AddRow>}
  </SettingsSection>;
}

/** A repo: its name opens its address and description to change; 「×」 asks first. */
function RepoRow({ repo, editable, open, onToggle, onEdit, onDescribe, onRemove }: {
  repo: ProjectRepoRow; editable: boolean; open: boolean; onToggle: () => void;
  onEdit: (url: string) => Promise<void>; onDescribe: (description: string) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const confirm = useConfirmAction();
  const facts = [repo.url, repo.description].filter(Boolean).join(' · ');
  return <li aria-label={repo.name}>
    {editable ? <FoldRow name={repo.name} note={facts} open={open} onToggle={onToggle}
      control={<RemoveButton label={`删除 ${repo.name}`} onClick={() => confirm.ask(true)} />}>
      <SettingRow label="地址"><InlineField layout="bare" label={`${repo.name} 的地址`} mono maxLength={2048} value={repo.url} validate={repoUrlProblem} onSave={onEdit} /></SettingRow>
      <SettingRow label="说明"><InlineField layout="bare" label={`${repo.name} 的说明`} maxLength={500} value={repo.description ?? ''} placeholder="可空"
        validate={repoDescriptionProblem} onSave={onDescribe} /></SettingRow>
    </FoldRow> : <SettingRow label={<>{repo.name}<small>{facts}</small></>} />}
    <ConfirmActionDialog action={confirm} title={`从项目删除仓库 ${repo.name}？`} confirmLabel="删除" onConfirm={onRemove}
      result={`已从项目删除仓库 ${repo.name}。`}
      points={['认领工单时不再克隆此仓库。', '登记了它的排队工单将无法认领。', '远端仓库本身不受影响。']} />
  </li>;
}

function MemberRow({ member, canManage, shared, last, onRole, onRemove }: {
  member: ProjectMemberRow; canManage: boolean; last: boolean;
  /** Another member has this name: the row says the id. */
  shared: boolean;
  onRole: (role: ProjectRole) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const confirm = useConfirmAction();
  const name = member.me ? `${member.displayName}（我）` : member.displayName;
  const points: ReactNode[] = [
    '对方将失去此项目的权限。',
    member.kind === 'machine' ? '对应主机不能再认领此项目的工单。' : '对方运行中的工单将无法回写。',
    ...member.me ? ['移除自己后你将看不到此项目。'] : [],
  ];
  const facts = [shared && member.id, member.kind !== 'human' && kindText[member.kind]].filter(Boolean).join(' · ');
  return <li aria-label={member.displayName}>
    <SettingRow label={<>{name}{facts && <small>{facts}</small>}</>} help={canManage && last && lastMaintainerText}>
      {canManage ? <>
        <InlineSelect layout="bare" label={`${member.displayName} 的角色`} value={member.role} options={roleOptions}
          disabled={last} onChange={next => onRole(next as ProjectRole)} />
        {!last && <RemoveButton label={`移除 ${member.displayName}`} onClick={() => confirm.ask(true)} />}
      </> : <span className="pf-set-value">{roleText[member.role]}</span>}
    </SettingRow>
    <ConfirmActionDialog action={confirm} title={`从项目移除 ${member.displayName}？`} confirmLabel="移除" onConfirm={onRemove}
      result={`已从项目移除 ${member.displayName}。`} points={points} />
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
  return <>
    <span className="pf-inline-control"><input className="pf-inline-input" aria-label="用户" value={draft.query} placeholder="名字" spellCheck={false}
      autoComplete="off" readOnly={saving} onChange={event => { set('query', event.target.value); set('user', ''); }} /></span>
    <div className="pf-projects-picker">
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
    </div>
  </>;
}
