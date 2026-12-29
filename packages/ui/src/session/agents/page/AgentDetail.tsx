import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, Workspace } from '@polyforge/contract';
import { BackIcon, Button, toast, useClosed } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import type { AgentsIcon } from '../agents.ts';
import { MenuPopup, MenuRow } from '../MenuPopup.tsx';
import { AgentPicks, ShareSwitch } from './AgentPicks.tsx';
import { AgentRuns } from './AgentRuns.tsx';
import type { AgentSessions } from './AgentRuns.tsx';

type Edit = Extract<AgentChange, { action: 'change' }>['change'];
const projectsOf = ({ bindings }: Workspace) =>
  bindings.flatMap(({ profile, projects }) => projects.map(project => `${profile}·${project}`)).join(' ') || '未配置项目';

export function AgentDetail({ agent, icon, workspaces, harnessCatalogs, sessionDefaults, publicSessions, sessions, change, onStart, editing, onEdit, onDelete, onBack }: {
  agent: Agent; icon: AgentsIcon; workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; publicSessions: boolean; sessions: AgentSessions;
  change: (input: AgentChange) => Promise<string | undefined>;
  onStart: (agent: string, cwd?: string) => void; editing: boolean; onEdit: () => void; onDelete: () => void; onBack?: () => void;
}) {
  const { id, builtin, ...own } = agent;
  const [anchor, setAnchor] = useState<HTMLElement>();
  const closed = useClosed();
  const save = async (edit: Edit) => {
    try { await change({ action: 'change', id, change: edit }); }
    catch (error) {
      if (closed.current) toast(`「${own.name}」没存上：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const start = (cwd?: string) => () => {
    setAnchor(undefined);
    onStart(id, cwd);
  };
  return <section className="agents-detail pf-inline-scope" aria-label="智能体详情">
    <header className="agents-detail-head">
      {onBack && <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />}
      <h1>{own.name}</h1>
      <span className="pf-tag" data-tone={builtin ? undefined : 'blue'}>{builtin ? '内置' : '自己定义的'}</span>
      <div className="agents-actions">
        <Button kind="primary" aria-haspopup="menu" onClick={event => setAnchor(event.currentTarget)}>开始会话</Button>
        <Button busy={editing} onClick={onEdit}>{builtin ? '复制一份来改' : '编辑'}</Button>
        {!builtin && <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
      </div>
    </header>
    <p className="agents-note">{own.note}</p>
    <AgentPicks agent={agent} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={picks => save({ picks })} />
    <ShareSwitch checked={own.public ?? publicSessions} onChange={shared => save({ public: shared })} />
    <AgentRuns agent={id} {...sessions} />
    <section aria-label="提示词"><h2>提示词</h2><div className="agents-prompt">{own.prompt}</div></section>
    {anchor && <MenuPopup anchor={anchor} label="在哪个工作空间干活？" onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">在哪个工作空间干活？</p>
      {workspaces.map(workspace => <MenuRow key={workspace.path} icon={icon} name="folder" title={workspace.name} note={projectsOf(workspace)}
        run={start(workspace.path)} />)}
      {workspaces.length > 0 && <hr />}
      <MenuRow icon={icon} name="session" title="不用工作空间" note="在主机根目录打开" run={start()} />
    </MenuPopup>}
  </section>;
}
