import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/contract';
import type {
  ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsHub, ProjectsList, ProjectUser, ProjectWrite,
} from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { ConfirmActionDialog, ErrorDetail, useConfirmAction } from '../kit/ui/index.ts';
import { connectionLost, HostError } from '../kit/host-login.ts';
import { GroupField, GroupSelect, InlineAdd, InlineField, InlineRefusal, InlineSelect, useInlineGroup } from '../kit/settings/inline.tsx';
import { readProject, readProjects, searchUsers, writeProject } from './projects-client.ts';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, Help, Icon, PageHead, PageTabs, ReadState, useDetailLevel, usePageTab } from '../kit/settings/ui.tsx';
import { PageBody, SettingBlock, SettingCard, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { PROJECT_READONLY_NOTE, projectTabs, ProjectSettingsTab, useProjectSettings } from './ProjectSettings.tsx';
import './settings-projects.css';
import { useReadAgain } from '../kit/after-outage.ts';
import { cellName } from '../kit/aihub-label.ts';

// 设置 › AIHub › 项目: each AIHub's projects I can see on the left, one project's members and repos on
// the right (lanes are installed for every project, on the 工作流 page). AIHub decides every permission; the page offers what the host derived (canManage, canCreate, reposBlock)
// and shows a refusal in the host's words. Every change is made in place (inline.tsx); removing a member or a repo asks
// first. A key the AIHub refused offers 「更换密钥 ›」, straight to that AIHub's key field on 连接 (S13).

const roleText: Record<ProjectRole, string> = { maintainer: '维护者', writer: '可写', viewer: '只读' };
const roleOptions = (['maintainer', 'writer', 'viewer'] as const).map(value => ({ value, label: roleText[value] }));
const kindText = { human: '人', machine: '机器', unknown: '类型未知' } as const;
const lastMaintainerText = '项目至少要保留一名维护者，不能移除或降级。';

type Selection = { profile: string; name: string };
type Read<T> = { loading: boolean; data?: T; error?: { message: string; detail?: string } };

const failureOf = (failure: unknown) => ({ message: errorText(failure), detail: failureDetail(failure) || undefined });
const aborted = (failure: unknown) => failure instanceof DOMException && failure.name === 'AbortError';
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/**
 * A read's issue in one line, pf's words under 「详情」; an AIHub that refused the host's key (AUTH-401) offers to change
 * it, on 连接 at that AIHub's key field.
 */
function Issue({ issue, profile, navigate }: { issue: { error: string; code?: string; detail?: string }; profile: string; navigate?: Navigate }) {
  return <div className="pf-projects-issue">
    <ErrorDetail role="status" detail={issue.detail}>{issue.error}</ErrorDetail>
    {issue.code === 'AUTH-401' && navigate && <Button size="small" onClick={() => navigate('cells', { cell: profile, focus: 'key' })}>更换密钥 ›</Button>}
  </div>;
}

function myRoleText(row: ProjectRow, cell: ProjectsHub | undefined) {
  return row.myRole ? roleText[row.myRole] : cell?.me?.admin ? '管理员' : cell?.me ? '非成员' : '角色未知';
}

/** A project's line in a list: my role and its member count. */
export const projectMeta = (row: ProjectRow, cell: ProjectsHub | undefined) => `${myRoleText(row, cell)} · ${row.memberCount} 名成员`;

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

/**
 * 项目 as a page of its own (a phone's AIHub › 项目): every AIHub's projects on the left, one project on the right.
 * `target`: the project (of the AIHub `cell`) it opens on.
 */
export function SettingsProjects({ props, target = {}, navigate }: {
  props: SettingsViewProps; target?: SettingsTarget; navigate?: Navigate;
}) {
  const projects = useProjectList(Boolean(props.workstation?.connected));
  return <ProjectsView props={props} target={target} navigate={navigate} projects={projects} />;
}

/**
 * One AIHub's projects as the 项目 tab of its page (a desktop's AIHub): the project picked in the AIHub
 * list on the left (`project`), or, none picked, that AIHub's projects with 「新建项目」; `onSelect` picks one.
 */
export type ProjectsPane = { profile: string; project?: string; onSelect: (project: string) => void;
  /** The project tab 设置 opened at. */
  section?: string;
  /** The workflow the project's 工作流 tab opens at. */
  workflow?: string;
  /** Counts the AIHub page's 「刷新」: the project shown is read again on each. */
  revision: number };

export function ProjectsView({ props, target = {}, navigate, projects, pane }: {
  props: SettingsViewProps; target?: SettingsTarget; navigate?: Navigate; projects: ProjectList; pane?: ProjectsPane;
}) {
  const connected = Boolean(props.workstation?.connected);
  const { list, loadList } = projects;
  const [picked, setSelection] = useState<Selection | undefined>(target.cell && target.project ? { profile: target.cell, name: target.project } : undefined);
  // A pane's selection is its AIHub page's.
  const selection = pane ? pane.project ? { profile: pane.profile, name: pane.project } : undefined : picked;
  const [detail, setDetail] = useState<Read<ProjectDetail>>({ loading: false });
  const detailAbort = useRef<AbortController>(undefined);
  const shownDetail = useRef<Selection>(undefined);
  const detailLost = useReadAgain(() => { if (shownDetail.current) void loadDetail(shownDetail.current); });

  const loadDetail = useCallback(async (target: Selection) => {
    shownDetail.current = target;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    setDetail(previous => ({ loading: true, data: previous.data?.profile === target.profile && previous.data.project.name === target.name ? previous.data : undefined }));
    try {
      const data = await readProject(target.profile, target.name, controller.signal);
      if (!controller.signal.aborted) setDetail({ loading: false, data });
    } catch (failure) {
      if (aborted(failure) || controller.signal.aborted) return;
      if (connectionLost(failure)) detailLost();
      else setDetail({ loading: false, error: failureOf(failure) });
    }
  }, [detailLost]);

  useEffect(() => () => detailAbort.current?.abort(), []);

  // The first listed project shows until one is picked (a pane shows its AIHub's projects instead); a project that left
  // the list (I left it) is dropped.
  const cells = list.data?.cells ?? [];
  const listed = (target?: Selection) => Boolean(target && cells.some(cell => cell.profile === target.profile &&
    cell.projects?.some(row => row.name === target.name)));
  const first = pane ? undefined : cells.flatMap(cell => (cell.projects ?? []).map(row => ({ profile: cell.profile, name: row.name })))[0];
  const shown = listed(selection) ? selection : first;
  const shownKey = shown && JSON.stringify([shown.profile, shown.name]);
  // On a phone the projects are a list; the one picked shows a level deeper under its name (ui.tsx useDetailLevel). One
  // that left the list (I left it) takes a phone back to the list.
  const level = useDetailLevel(shown?.name);
  const gone = Boolean(selection && list.data && !listed(selection));
  const { close } = level;
  useEffect(() => { if (gone) close(); }, [gone, close]);
  useEffect(() => {
    if (!shown) { detailAbort.current?.abort(); setDetail({ loading: false }); return; }
    void loadDetail(shown);
  }, [shownKey, loadDetail, pane?.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  /** After a write: the answer's detail when it came, else a fresh read; the list follows quietly (roles, counts). */
  function written(target: Selection, next: ProjectDetail | undefined) {
    if (next) setDetail({ loading: false, data: next });
    else void loadDetail(target);
    void loadList(true);
  }

  async function create(cell: ProjectsHub, draft: { name: string; description: string }) {
    const { detail: next } = await writeProject({ action: 'create', profile: cell.profile, name: draft.name,
      ...(draft.description ? { description: draft.description } : {}) });
    // The new project is selected once the list carries it; its detail is the answer's until read again.
    if (pane) pane.onSelect(draft.name);
    else setSelection({ profile: cell.profile, name: draft.name });
    await loadList(true);
    if (next) setDetail({ loading: false, data: next });
  }

  const selectedCell = shown && cells.find(cell => cell.profile === shown.profile);
  const onWrite = async (input: ProjectWrite) => {
    const { detail: next } = await writeProject(input);
    if (shown) written(shown, next);
  };
  if (pane) {
    const cell = cells.find(item => item.profile === pane.profile);
    if (!connected) return <Empty>未连接主机。</Empty>;
    if (!list.data) return <ReadState loading={list.loading} error={list.error?.message} detail={list.error?.detail} what="项目" />;
    return shown ? <ProjectPanel key={shownKey} cell={selectedCell} read={detail} onRetry={() => void loadDetail(shown)} navigate={navigate}
      section={pane.section} workflow={pane.workflow} props={props} onOpenConnections={navigate && (() => navigate('models', { section: 'auth' }))}
      onWrite={onWrite} /> : cell ? <ProjectGroup cell={cell} navigate={navigate}
      onSelect={pane.onSelect} onCreate={draft => create(cell, draft)} /> : <Empty>{list.data.unavailable ?? '此 AIHub 暂无项目信息。'}</Empty>;
  }
  return <>
    {/* 刷新 reads the list and the open project again (a refusal that asks for a refresh means the project). */}
    {!level.detail && <PageHead title="项目" description="各 AIHub 上你可见的项目，及其成员与仓库。"
      actions={connected && <Button icon={<Icon name="refresh" />} disabled={list.loading} onClick={() => {
        void loadList();
        if (shown) void loadDetail(shown);
      }}>刷新</Button>} />}
    {!connected ? <Empty>未连接主机。</Empty> : !level.detail && <ReadState loading={list.loading && !list.data}
      error={list.error?.message ?? list.data?.unavailable} detail={list.error?.detail} what="项目" />}
    {list.data && <div className="pf-settings-split pf-projects-split">
      <nav className="pf-projects-nav" aria-label="项目列表" hidden={level.detail}>
        {cells.map(cell => <ProjectGroup key={cell.profile} cell={cell} selected={shown} navigate={navigate}
          onSelect={name => { setSelection({ profile: cell.profile, name }); level.open(); }} onCreate={draft => create(cell, draft)} />)}
        {cells.length === 0 && !list.data.unavailable && <Empty>此主机还没有 AIHub。</Empty>}
        {cells.length === 0 && !list.data.unavailable && navigate &&
          <Button size="small" onClick={() => navigate('cells')}>去添加 AIHub ›</Button>}
      </nav>
      <section className="pf-settings-detail" aria-label="项目详情" hidden={level.list}>
        {shown ? <ProjectPanel key={shownKey} cell={selectedCell} read={detail} onRetry={() => void loadDetail(shown)} navigate={navigate}
          section={target.section} workflow={target.workflow} props={props} onOpenConnections={navigate && (() => navigate('models', { section: 'auth' }))}
          onWrite={onWrite} /> : cells.length > 0 && <Empty>选择左侧的项目查看成员。</Empty>}
      </section>
    </div>}
  </>;
}

/** One AIHub's project creation in the AIHub's own page: its read issue, 「新建项目」 and why it cannot create. */
export function HubProjects({ cell, navigate, onCreate }: {
  cell: ProjectsHub; navigate?: Navigate; onCreate: (draft: { name: string; description: string }) => Promise<void>;
}) {
  return <section className="pf-projects-group" aria-label={cellName(cell)}>
    <h3 className="pf-projects-group-head"><span className="pf-settings-grow">{cellName(cell)}
      <small>{cell.me ? `以 ${cell.me.displayName} 身份` : cell.builtin ? '仅主机内部' : cell.server ?? ''}</small></span>
      {cell.me?.admin && <span className="pf-settings-badge" data-tone="blue">管理员</span>}
    </h3>
    <ProjectCreate cell={cell} navigate={navigate} onCreate={onCreate} />
  </section>;
}

function ProjectCreate({ cell, navigate, onCreate }: {
  cell: ProjectsHub; navigate?: Navigate; onCreate: (draft: { name: string; description: string }) => Promise<void>;
}) {
  const block = cell.createBlock && cell.createBlock !== cell.issue?.error ? cell.createBlock : undefined;
  const stopped = cell.builtin && cell.issue?.reason === 'stopped';
  return <>
    {cell.issue && <Issue issue={cell.issue} profile={cell.profile} navigate={navigate} />}
    {!stopped && <InlineAdd label="新建项目" groupLabel={`在 ${cellName(cell)} 新建项目`} disabled={!cell.canCreate}
      values={{ name: '', description: '' }} hint="Enter 新建 · Esc 取消" onSave={onCreate}>
      <GroupField name="name" label="项目名" mono maxLength={40} placeholder="例如 my-project"
        validate={value => newProjectName.test(value) ? undefined : '只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。'} />
      <GroupField name="description" label="描述（可选）" maxLength={500}
        validate={value => value.length > 500 ? '描述最多 500 个字符。' : undefined} />
      <Help>你将成为维护者；项目名建好后不能修改。</Help>
    </InlineAdd>}
    {!cell.canCreate && block && <p className="pf-settings-muted pf-projects-create-block">{block}</p>}
  </>;
}

function ProjectGroup({ cell, selected, onSelect, onCreate, navigate }: {
  cell: ProjectsHub; selected?: Selection; onSelect: (name: string) => void;
  onCreate: (draft: { name: string; description: string }) => Promise<void>;
  navigate?: Navigate;
}) {
  const projects = cell.projects ?? [];
  return <section className="pf-projects-group" aria-label={cellName(cell)}>
    <h3 className="pf-projects-group-head">
      <span className="pf-settings-grow">{cellName(cell)}
        <small>{cell.me ? `以 ${cell.me.displayName} 身份` : cell.builtin ? '仅主机内部' : cell.server ?? ''}</small></span>
      {cell.me?.admin && <span className="pf-settings-badge" data-tone="blue">管理员</span>}
    </h3>
    {projects.map(row => <button type="button" key={row.name} className="pf-settings-list-row" data-status={row.status}
      aria-pressed={selected?.profile === cell.profile && selected.name === row.name} onClick={() => onSelect(row.name)}>
      <span className="pf-settings-grow">{row.name}{row.status === 'deactivated' && '（已停用）'}
        <small>{projectMeta(row, cell)}</small></span>
    </button>)}
    {cell.projects && projects.length === 0 && <Empty>{cell.builtin ? '还没有项目' : '暂无项目'}</Empty>}
    {cell.builtin && cell.projects && projects.length === 0 && cell.canCreate && <p className="pf-settings-muted pf-projects-builtin-hint">
      也可以在「工作空间」里一键「新建项目并绑定」。</p>}
    <ProjectCreate cell={cell} navigate={navigate} onCreate={onCreate} />
  </section>;
}

function ProjectPanel({ cell, read, onRetry, onWrite, navigate, section, workflow, props, onOpenConnections }: {
  cell?: ProjectsHub; read: Read<ProjectDetail>; onRetry: () => void; onWrite: (input: ProjectWrite) => Promise<void>; navigate?: Navigate;
  section?: string; workflow?: string; props: SettingsViewProps; onOpenConnections?: () => void;
}) {
  const data = read.data;
  if (!data) return <ReadState loading={!read.error} error={read.error?.message} detail={read.error?.detail} what="项目成员" onRetry={onRetry} />;
  return <ProjectPanelBody cell={cell} data={data} read={read} onRetry={onRetry} onWrite={onWrite} navigate={navigate}
    section={section} workflow={workflow} props={props} onOpenConnections={onOpenConnections} />;
}

function ProjectPanelBody({ cell, data, read, onRetry, onWrite, navigate, section, workflow, props, onOpenConnections }: {
  cell?: ProjectsHub; data: ProjectDetail; read: Read<ProjectDetail>; onRetry: () => void; onWrite: (input: ProjectWrite) => Promise<void>;
  navigate?: Navigate; section?: string; workflow?: string; props: SettingsViewProps; onOpenConnections?: () => void;
}) {
  const [tab, setTab] = usePageTab(projectTabs, section);
  const settingsState = useProjectSettings(data.profile, data.project.name);
  const { project, members, issue } = data;
  const maintainers = members.filter(member => member.role === 'maintainer').length;
  const role = myRoleText(project, cell);
  const hub = cellName(cell ?? { profile: data.profile });
  const canManage = project.canManage && !issue;
  const maxRunning = project.maxRunning;
  return <PageBody className="pf-project-page">
    <PageHead object title={project.name} badge={project.status === 'deactivated' ? { label: '已停用', tone: 'amber' } : undefined}
      description={project.description} />
    <SettingsCard>
      <SettingRow label="AIHub"><span className="pf-set-value">{hub}</span></SettingRow>
      <SettingRow label="我的角色"><span>{role}</span></SettingRow>
    </SettingsCard>
    {!project.canManage && <p className="pf-set-value pf-project-readonly" role="note">{PROJECT_READONLY_NOTE}</p>}
    {issue && <Issue issue={issue} profile={data.profile} navigate={navigate} />}
    {read.error && <ErrorDetail className="pf-settings-error" detail={read.error.detail}>{read.error.message}</ErrorDetail>}
    <PageTabs className="pf-projects-tabs" label={`${project.name} 设置`} tabs={projectTabs} value={tab} onChange={setTab} />
    <div role="tabpanel" hidden={tab !== 'overview'}>
      <SettingsSection title="运行" id="overview">
        <MaxRunningRow value={maxRunning} editable={canManage} profile={data.profile} project={project.name} onWrite={onWrite} />
      </SettingsSection>
      <SettingsSection title={`成员（${members.length}）`} help="成员变动最多两分钟后同步到团队消息的联系人。">
        <SettingBlock>
          {!project.canManage && !issue && <p className="pf-set-value pf-project-note" role="note">
            {project.myRole ? `你是「${role}」成员，只能查看成员。` : '你不能管理此项目的成员。'}</p>}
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
        </SettingBlock>
      </SettingsSection>
      <RepoSection data={data} role={role} onWrite={onWrite} />
    </div>
    {tab !== 'overview' && <div role="tabpanel">
      <ProjectSettingsTab tab={tab} state={settingsState} canManage={project.canManage && !issue} catalogs={props.harnessCatalogs}
        workspaces={props.workspaces} workspacesRead={props.workspacesRead} profile={data.profile} project={project.name}
        initialWorkflow={workflow}
        renderLaneGraph={props.renderLaneGraph} stepUsesSession={props.stepUsesSession}
        hostModels={props.tiers?.find(tier => tier.id === 'default')?.candidates} onOpenConnections={onOpenConnections} />
    </div>}
  </PageBody>;
}

/** 最大并发: a numeric field saved on Enter against the project write route. */
function MaxRunningRow({ value, editable, onWrite, profile, project }: {
  value: number | undefined; editable: boolean; onWrite: (input: ProjectWrite) => Promise<void>; profile: string; project: string;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  const [error, setError] = useState<string>();
  useEffect(() => { setDraft(value === undefined ? '' : String(value)); }, [value]);
  async function save() {
    const next = Number(draft);
    if (!/^\d+$/.test(draft) || next < 1 || next > 1000) { setError('最大并发须为 1–1000 的整数。'); return; }
    setError(undefined);
    if (next === value) return;
    try { await onWrite({ action: 'max-running', profile, project, maxRunning: next }); }
    catch (failure) { setError(errorText(failure)); }
  }
  return <SettingRow label="最大并发" htmlFor={id} help="同时运行的工单上限（1–1000）。" error={error}>
    <input id={id} className="pf-set-input pf-set-number" inputMode="numeric" value={draft}
      placeholder={value === undefined ? '未知' : '默认 8'} readOnly={!editable}
      onChange={event => { setDraft(event.target.value); setError(undefined); }}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void save(); } }}
      onBlur={() => { if (!error) setDraft(value === undefined ? '' : String(value)); }} />
  </SettingRow>;
}

/**
 * 仓库: the project's task-repo inventory (AIHub projects.repos), cloned into each claimed work item as repos/<name>. A
 * manager adds one (with a description or not), changes an address or a description in place and deletes one after a
 * confirmation; a list pf would not write back as it is (reposBlock) and a non-manager read it only.
 */
function RepoSection({ data, role, onWrite }: {
  data: ProjectDetail; role: string; onWrite: (input: ProjectWrite) => Promise<void>;
}) {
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
    ? !issue && (project.myRole ? `你是「${role}」成员，只能查看仓库。` : '你不能管理此项目的仓库。')
    : reposBlock;
  return <SettingsSection title={`仓库（${repos.length}）`} help="认领工单时用主机自己的 git 凭据克隆这些仓库，克隆到工单目录下的 repos/<仓库名>。">
    <SettingBlock>
      {note && <p className="pf-set-value pf-project-note" role="note">{note}</p>}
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
    </SettingBlock>
  </SettingsSection>;
}

/** A row's 「删除」/「移除」 at its end, apart from the row's everyday controls (K18); it asks first. */
function RemoveButton({ label, disabled, title, onClick }: { label: string; disabled?: boolean; title?: string; onClick: () => void }) {
  return <Button size="small" kind="plain" className="pf-projects-remove" disabled={disabled} title={title} onClick={onClick}>{label}</Button>;
}

function RepoRow({ repo, editable, onEdit, onDescribe, onRemove }: {
  repo: ProjectRepoRow; editable: boolean; onEdit: (url: string) => Promise<void>; onDescribe: (description: string) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const confirm = useConfirmAction();
  return <li className="pf-projects-repo" aria-label={repo.name}>
    <div className="pf-projects-repo-line">
      <code className="pf-projects-repo-name">{repo.name}</code>
      {editable
        ? <InlineField className="pf-projects-repo-url" layout="bare" label={`${repo.name} 的地址`} mono maxLength={2048} value={repo.url}
          validate={repoUrlProblem} onSave={onEdit} />
        : <code className="pf-projects-repo-url">{repo.url}</code>}
      {editable && <RemoveButton label="删除" onClick={() => confirm.ask(true)} />}
    </div>
    {editable
      ? <InlineField className="pf-projects-repo-note" layout="bare" label={`${repo.name} 的说明`} maxLength={500}
        value={repo.description ?? ''} placeholder="添加说明" validate={repoDescriptionProblem} onSave={onDescribe} />
      : repo.description && <p className="pf-settings-muted pf-projects-repo-note">{repo.description}</p>}
    <ConfirmActionDialog action={confirm} title={`从项目删除仓库 ${repo.name}？`} confirmLabel="删除" onConfirm={onRemove}
      result={`已从项目删除仓库 ${repo.name}。`}
      points={['认领工单时不再克隆此仓库。', '登记了它的排队工单将无法认领。', '远端仓库本身不受影响。']} />
  </li>;
}

function MemberRow({ member, canManage, last, onRole, onRemove }: {
  member: ProjectMemberRow; canManage: boolean; last: boolean;
  onRole: (role: ProjectRole) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const confirm = useConfirmAction();
  const name = member.me ? `${member.displayName}（我）` : member.displayName;
  const points: ReactNode[] = [
    '对方将失去此项目的权限。',
    member.kind === 'machine' ? '对应主机不能再认领此项目的工单。' : '对方运行中的工单将无法回写。',
    ...member.me ? ['移除自己后你将看不到此项目。'] : [],
  ];
  return <li className="pf-projects-member" aria-label={member.displayName}>
    <div className="pf-settings-harness-line">
      <span className="pf-settings-grow">{name}<small><code>{member.id}</code> · {kindText[member.kind]}</small></span>
      {canManage ? <span className="pf-projects-member-actions">
        <InlineSelect layout="bare" label={`${member.displayName} 的角色`} value={member.role} options={roleOptions}
          disabled={last} onChange={next => onRole(next as ProjectRole)} />
        <RemoveButton label="移除" disabled={last} title={last ? lastMaintainerText : undefined} onClick={() => confirm.ask(true)} />
      </span> : <span className="pf-settings-badge" data-tone={member.role === 'maintainer' ? 'blue' : undefined}>{roleText[member.role]}</span>}
    </div>
    {canManage && last && <p className="pf-settings-muted pf-projects-member-note">{lastMaintainerText}</p>}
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
