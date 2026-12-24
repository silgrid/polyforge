// 设置 › 工作空间, edited in place: each registered workspace's projects, its name, whether it is enabled, maintenance and
// deregistration; the folders to add one from; and the mappings whose directory the workstation has not registered.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { BindingResult, BuiltinState, CellRef, InitResult, ProjectCandidates, Workspace, WorkspaceBinding, WorkspaceDeregistered, WorkspaceIndex } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { aihubName, cellLabel, connectionLost, useReadAgain } from '@polyforge/ui/kit/browser';
import { InitResults } from './WorkspaceAdd.tsx';
import { Dialog, ErrorDetail, toast, useClosed } from '@polyforge/ui/kit/components';
import { InlineField, InlineSelect, InlineSwitch } from '@polyforge/ui/kit/components';
import { Button, Empty, Icon, ObjectPage, ReadState, TabPanel, usePageTab, useSettingsAction } from '@polyforge/ui/kit/components';
import { ScrollList, SettingBlock, SettingRow, SettingsCard, SettingsSection } from '@polyforge/ui/kit/components';
import { CrossButton } from '../kit/settings/unfold.tsx';
import { placeOf, placeProblem, useMoveProject } from '../kit/project-place.ts';
import type { MoveProject } from '../kit/project-place.ts';

type Target = { workspace?: string; section?: string; focus?: 'key' | 'pair' | 'name' | 'enabled' };
/** Where this page goes: the AIHubs, and 添加工作空间 at a folder. */
type Navigate = (page: 'cells' | 'workspaces', target?: Target) => void;
/** What the page reads and writes of the settings view's props (settings' types.ts SettingsViewProps, in step by hand). */
type WorkspacesPageProps = {
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  workstation?: { connected: boolean };
  onRefreshWorkspaces?: () => void;
  renderWorkspaceAdd?: (props: { path?: string; onAdded: (path: string) => void }) => ReactNode;
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  onDeregisterWorkspace?: (path: string) => Promise<WorkspaceDeregistered>;
};
const writable = (cell: CellRef) => cell.state === 'serving' || cell.state === 'degraded';
/** The Cells a workspace binds projects of: pf's unset placeholder never; the host's built-in AIHub first. */
const bindable = (cells: readonly CellRef[]) => cells.filter(cell => writable(cell) && !cell.placeholder)
  .sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
/** Why the built-in AIHub's projects cannot be chosen now, by its state. */
const builtinDownText: Partial<Record<BuiltinState, string>> = {
  stopped: '内置 AIHub 已停止，启动后可选它的项目。', disabled: '内置 AIHub 未启用，启动后可选它的项目。',
  starting: '内置 AIHub 正在启动，就绪后可选它的项目。', failed: '内置 AIHub 出现故障，暂不能选它的项目。',
};
/** A workspace's display name: 1–64 characters, no control character (workspaces.ts validName). */
const nameProblem = (value: string) => !value ? '请填写名称。' : value.length > 64 ? '名称最多 64 个字符。'
  : /\p{Cc}/u.test(value) ? '名称不能包含控制字符。' : undefined;

/** 工作空间: `target.workspace` is a workspace's path or 'unregistered' (the settings shell names one while there is any). */
export function WorkspacesTab({ props, target, navigate }: { props: WorkspacesPageProps; target: Target; navigate: Navigate }) {
  const { workspaces: index, workspacesRead: read } = props;
  const refresh = props.onRefreshWorkspaces &&
    <Button icon={<Icon name="refresh" />} disabled={read?.loading} onClick={() => props.onRefreshWorkspaces?.()}>刷新</Button>;
  if (target.section === 'add') return <ObjectPage title="添加工作空间">
    {props.renderWorkspaceAdd?.({ path: target.workspace, onAdded: path => navigate('workspaces', { workspace: path }) }) ?? <Empty>未连接主机</Empty>}
  </ObjectPage>;
  const workspace = index?.workspaces.find(item => item.path === target.workspace);
  if (index && workspace) return <WorkspaceDetail key={workspace.path} props={props} index={index} workspace={workspace} target={target}
    refresh={refresh} navigate={navigate} />;
  if (target.workspace === 'unregistered' && index?.unregistered.length) return <UnregisteredMappings props={props} refresh={refresh} navigate={navigate} />;
  return <ObjectPage title="工作空间" actions={refresh}>
    {index ? <Empty>暂无工作空间</Empty> : props.workstation?.connected === false || !read ? <Empty>未连接主机</Empty>
      : <ReadState loading={read.loading} error={read.error && '无法读取工作空间。'} detail={read.error} what="工作空间" />}
    {index && props.renderWorkspaceAdd && <Button icon={<Icon name="plus" />} onClick={() => navigate('workspaces', { section: 'add' })}>添加工作空间</Button>}
  </ObjectPage>;
}

const workspaceTabs = [
  { id: 'projects', label: '项目', sections: ['bindings'] }, { id: 'basics', label: '基本信息', sections: ['name', 'enabled'] },
  { id: 'upkeep', label: '维护', sections: ['maintenance'] },
] as const;

/** One workspace, edited in place. */
function WorkspaceDetail({ props, index, workspace, target, refresh, navigate }: {
  props: WorkspacesPageProps; index: WorkspaceIndex; workspace: Workspace; target: Target; refresh: ReactNode; navigate: Navigate;
}) {
  const [removing, setRemoving] = useState(false);
  const [tab, setTab] = usePageTab('workspace', workspaceTabs, target);
  const { onRenameWorkspace, onSetWorkspaceDisabled } = props;
  return <ObjectPage title={workspace.name} badge={workspace.disabled ? { label: '已停用', tone: 'amber' } : undefined} actions={refresh}
    tabs={workspaceTabs} tab={tab} onTab={setTab}>
    <TabPanel id="projects"><WorkspaceProjects props={props} index={index} workspace={workspace} navigate={navigate} /></TabPanel>
    <TabPanel id="basics">
      <SettingsCard>
        <SettingRow label="名称" htmlFor="workspace-name">
          <span data-settings-target="name">
            <InlineField layout="bare" label="名称" value={workspace.name} maxLength={64} validate={nameProblem}
              onSave={onRenameWorkspace && (name => onRenameWorkspace(workspace.path, name))} />
          </span>
        </SettingRow>
        <SettingRow label="目录"><code className="pf-set-mono">{workspace.path}</code></SettingRow>
        <SettingRow label="启用" htmlFor="workspace-enabled">
          <span data-settings-target="enabled">
            <InlineSwitch layout="bare" label="启用" checked={!workspace.disabled}
              onChange={onSetWorkspaceDisabled && (on => onSetWorkspaceDisabled(workspace.path, !on))} />
          </span>
        </SettingRow>
      </SettingsCard>
    </TabPanel>
    <TabPanel id="upkeep">
      <SettingsSection id="maintenance">
        <Maintenance props={props} workspace={workspace} />
        {props.onDeregisterWorkspace && <SettingRow label="注销，目录保留" controlId="workspace-deregister">
          <Button id="workspace-deregister" size="small" onClick={() => setRemoving(true)}>注销</Button>
        </SettingRow>}
      </SettingsSection>
    </TabPanel>
    {removing && props.onDeregisterWorkspace && <DeregisterWorkspace workspace={workspace} deregister={props.onDeregisterWorkspace}
      onClose={() => setRemoving(false)} onRemoved={() => setRemoving(false)} />}
  </ObjectPage>;
}

/** Each AIHub's projects a workspace could take: read again when the bindings change, and once the connection is back. */
function useCandidates(cells: readonly CellRef[], onLoadProjects: WorkspacesPageProps['onLoadProjects'], index: WorkspaceIndex) {
  const [read, setRead] = useState<Record<string, ProjectCandidates | { error: string }>>({});
  const profiles = cells.map(cell => cell.profile).join(' ');
  const [again, setAgain] = useState(0);
  const lost = useReadAgain(() => setAgain(count => count + 1));
  useEffect(() => {
    if (!onLoadProjects) return;
    let current = true;
    const settle = (profile: string, value: ProjectCandidates | { error: string }) => { if (current) setRead(previous => ({ ...previous, [profile]: value })); };
    for (const profile of profiles.split(' ').filter(Boolean)) onLoadProjects(profile).then(value => settle(profile, value),
      failure => connectionLost(failure) ? current && lost() : settle(profile, { error: errorText(failure) }));
    return () => { current = false; };
  }, [profiles, index, again]); // eslint-disable-line react-hooks/exhaustive-deps -- the reader is a new function each render
  return read;
}

/** 项目: the workspace's own, each with its AIHub and 「×」, and a choice of the ones no workspace has. */
function WorkspaceProjects({ props, index, workspace, navigate }: {
  props: WorkspacesPageProps; index: WorkspaceIndex; workspace: Workspace; navigate: Navigate;
}) {
  const cells = bindable(index.cells);
  const down = cells.flatMap(cell => cell.builtin && builtinDownText[cell.builtin] || []);
  const open = cells.filter(cell => !(cell.builtin && builtinDownText[cell.builtin]) && !placeProblem(index, cell.profile));
  const read = useCandidates(open, props.onLoadProjects, index);
  const move = useMoveProject(props);
  const free = open.flatMap(({ profile }) => {
    const found = read[profile];
    return found && 'candidates' in found && found.candidates ? found.candidates.filter(({ name }) => !placeOf(index, profile, name))
      .map(({ name }) => ({ value: JSON.stringify([profile, name]), label: `${name}（${cellLabel(index.cells, profile)}）` })) : [];
  });
  const reading = open.some(({ profile }) => !read[profile]);
  const unread = open.filter(({ profile }) => read[profile] && !('candidates' in read[profile] && read[profile].candidates));
  const mine = workspace.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })));
  if (!cells.length && !mine.length) return <SettingsCard><SettingRow label={<span className="pf-set-value">还没有可用的 AIHub</span>}>
    <Button size="small" onClick={() => navigate('cells', { section: 'add' })}>添加 AIHub</Button>
  </SettingRow></SettingsCard>;
  return <SettingsSection id="bindings">
    {mine.length ? <ScrollList tall><ul className="pf-set-list" aria-label="项目列表">
      {mine.map(({ profile, project }) => <BoundProject key={`${profile}/${project}`} hub={cellLabel(index.cells, profile)} profile={profile} project={project}
        onMove={props.onBindWorkspace && !placeProblem(index, profile) ? move : undefined} />)}
    </ul></ScrollList> : <SettingRow label={<span className="pf-set-value">还没有项目</span>} />}
    {[...new Set([...cells.flatMap(cell => placeProblem(index, cell.profile) || []), ...down,
      ...unread.map(({ profile }) => `读不到 ${aihubName(index.cells, profile)} 的项目。`)])]
      .map(text => <SettingBlock key={text}><p className="pf-settings-muted" role="note">{text}</p></SettingBlock>)}
    {/* Its choice made, the project is a row above and the select starts over. */}
    {props.onBindWorkspace && open.length > 0 && <div className="pf-set-row pf-workspace-take">
      <InlineSelect key={mine.length} layout="bare" label="放一个项目进来" value="" placeholder={reading ? '正在读取项目…' : free.length ? '放一个项目进来' : '没有空着的项目'} options={free}
        onChange={async value => {
          const [profile, name] = JSON.parse(value) as [string, string];
          await move(profile, name, workspace.path);
        }} />
    </div>}
  </SettingsSection>;
}

function BoundProject({ hub, profile, project, onMove }: { hub: string; profile: string; project: string; onMove?: MoveProject }) {
  const action = useSettingsAction();
  return <li aria-label={project}><SettingRow label={<>{project}<small>{hub}</small></>}>
    {onMove && <CrossButton label={`移出 ${project}`} disabled={action.pending} onClick={() => void action.run(() => onMove(profile, project, ''))} />}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
  </SettingRow></li>;
}

/**
 * Maintenance runs once per AIHub the workspace maps (none: once without
 * one), rebuilding the workspace's notes. The button stays off until every
 * run answered; each failed run offers its own retry.
 */
function Maintenance({ props, workspace }: { props: WorkspacesPageProps; workspace: Workspace }) {
  const { onInitWorkspace } = props;
  const [results, setResults] = useState<InitResult[]>();
  const [running, setRunning] = useState<number>();
  const profiles = workspace.bindings.length ? workspace.bindings.map(binding => binding.profile) : [null];
  const init = async (profile: string | null): Promise<InitResult> => {
    try { return await onInitWorkspace!(workspace.path, profile); }
    catch (failure) { return { ok: false, profile, error: errorText(failure) }; }
  };
  async function run() {
    setResults([]);
    for (const [at, profile] of profiles.entries()) {
      setRunning(at);
      const result = await init(profile);
      setResults(current => [...current ?? [], result]);
    }
    setRunning(undefined);
  }
  return <>
    <SettingRow label="重建工作空间说明" controlId="workspace-reinit">
      <Button id="workspace-reinit" size="small" disabled={!onInitWorkspace || running !== undefined} onClick={() => void run()}>
        {running !== undefined ? `正在重建（${running + 1}/${profiles.length}）…` : '重建'}</Button>
    </SettingRow>
    {results && results.length > 0 && <SettingBlock><InitResults results={results} cells={props.workspaces?.cells}
      onRetry={running === undefined && onInitWorkspace ? async at => {
        const result = await init(results[at].profile);
        setResults(current => current?.map((item, i) => i === at ? result : item));
      } : undefined} /></SettingBlock>}
  </>;
}

function DeregisterWorkspace({ workspace, deregister, onClose, onRemoved }: {
  workspace: Workspace; deregister: NonNullable<WorkspacesPageProps['onDeregisterWorkspace']>; onClose: () => void; onRemoved: () => void;
}) {
  const action = useSettingsAction();
  const closed = useClosed();
  return <Dialog title="注销工作空间" size="small" onClose={onClose} onSubmit={() => void action.run(async () => {
    try { await deregister(workspace.path); }
    catch (failure) {
      if (!closed.current) throw failure;
      toast(`注销工作空间 ${workspace.name}：${errorText(failure)}`, { tone: 'error' });
      return;
    }
    toast(`已注销工作空间 ${workspace.name}，文件保留。`);
    if (!closed.current) onRemoved();
  })} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={action.pending}>{action.pending ? '正在注销…' : '注销'}</Button>
  </>}>
    <p>注销工作空间 <strong>{workspace.name}</strong>（<code>{workspace.path}</code>）？</p>
    <p>移除登记和项目映射；目录和文件都保留，会话变为只读历史。</p>
    {action.error && <p className="pf-settings-error" role="alert" style={{ whiteSpace: 'pre-line' }}>{action.error}</p>}
  </Dialog>;
}

/** pf maps these directories, but the workstation has not registered them; 「登记此目录」 opens 添加工作空间 at one. */
function UnregisteredMappings({ props, refresh, navigate }: { props: WorkspacesPageProps; refresh: ReactNode; navigate: Navigate }) {
  const pending = new Map<string, Mapping[]>();
  for (const { path, ...binding } of props.workspaces?.unregistered ?? []) pending.set(path, [...pending.get(path) ?? [], binding]);
  return <ObjectPage title="未登记的映射" actions={refresh}>
    {[...pending].map(([path, bindings]) => <SettingsSection key={path} title={path} className="pf-settings-unregistered">
      <SettingRow label="映射"><span className="pf-set-value">
        {bindings.map(binding => `${aihubName(props.workspaces?.cells, binding.profile)}·${binding.projects.join(', ') || '无项目'}`).join('；')}
      </span></SettingRow>
      {props.renderWorkspaceAdd && <SettingRow label="登记此目录">
        <Button size="small" onClick={() => navigate('workspaces', { section: 'add', workspace: path })}>登记此目录</Button>
      </SettingRow>}
    </SettingsSection>)}
  </ObjectPage>;
}

type Mapping = { profile: string; projects: string[] };
