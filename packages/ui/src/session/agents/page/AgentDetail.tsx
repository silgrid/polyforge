import { Fragment, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, AgentsReply, Workspace } from '@polyforge/contract';
import { BackIcon, Button, toast, useClosed } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { projectName } from '../../model/session-groups.ts';
import type { AgentsIcon } from '../agents.ts';
import { MenuPopup } from '../MenuPopup.tsx';
import { AgentPlaces, placeOf, type AgentStart } from '../ProjectRows.tsx';
import { AgentHandover } from './AgentHandover.tsx';
import { AgentPicks, ShareSwitch, useWhole } from './AgentPicks.tsx';
import { AgentRuns } from './AgentRuns.tsx';
import type { AgentSessions } from './AgentRuns.tsx';

type Edit = Extract<AgentChange, { action: 'change' }>['change'];

export function AgentDetail({ agent, icon, workspaces, harnessCatalogs, sessionDefaults, hostHandover, publicSessions, sessions, change, onStart, editing, onEdit, onDelete, onBack }: {
  agent: Agent; icon: AgentsIcon; workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; hostHandover?: AgentsReply['handover']; publicSessions: boolean; sessions: AgentSessions;
  change: (input: AgentChange) => Promise<string | undefined>;
  onStart: (start: AgentStart) => void; editing: boolean; onEdit: () => void; onDelete: () => void; onBack?: () => void;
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
  const changeLines = useWhole(own.handover ?? {}, handover => save({ handover }));
  const openings = Object.entries(own.openings ?? {});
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
    <AgentHandover own={own.handover} host={hostHandover} change={changeLines} />
    <ShareSwitch checked={own.public ?? publicSessions} onChange={shared => save({ public: shared })} />
    <AgentRuns agent={id} workspaces={workspaces} {...sessions} />
    {(own.opening || openings.length > 0) && <section aria-label="开场消息"><h2>开场消息</h2><dl className="agents-prompt agents-opening-list">
      {own.opening && <><dt>默认</dt><dd>{own.opening}</dd></>}
      {openings.map(([key, text]) => <Fragment key={key}><dt>{projectName(key)}<small>{placeOf(workspaces, key)}</small></dt><dd>{text}</dd></Fragment>)}</dl></section>}
    <section aria-label="提示词"><h2>提示词</h2><div className="agents-prompt">{own.prompt}</div></section>
    {anchor && <MenuPopup anchor={anchor} label="在哪个项目干活？" onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">在哪个项目干活？</p>
      <AgentPlaces icon={icon} agent={agent} workspaces={workspaces.filter(item => !item.disabled)}
        onPick={start => { setAnchor(undefined); onStart(start); }} />
    </MenuPopup>}
  </section>;
}
