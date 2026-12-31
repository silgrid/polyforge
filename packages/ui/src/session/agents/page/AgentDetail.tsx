import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, Workspace } from '@polyforge/contract';
import { BackIcon, Button, SafeSessionMarkdown, toast, useClosed } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import { projectName } from '../../model/session-groups.ts';
import type { AgentsIcon, ChangeAgent } from '../agents.ts';
import { MenuPopup } from '../MenuPopup.tsx';
import { AgentPlaces, placeOf, type AgentStart } from '../ProjectRows.tsx';
import { AgentFace } from './AgentFace.tsx';
import { AgentHistory, builtinTag, ChoiceError, OfficialUpdate, useVersions, VersionDialog } from './AgentHistory.tsx';
import { useWhole } from './AgentPicks.tsx';
import { AgentRuns } from './AgentRuns.tsx';
import type { AgentSessions } from './AgentRuns.tsx';
import { AgentSettings } from './AgentSettings.tsx';
import type { AgentSettingsHost } from './AgentSettings.tsx';

type Edit = Extract<AgentChange, { action: 'change' }>['change'];

export function AgentDetail({ agent, icon, workspaces, sessions, picked, change, onStart, editing, onEdit, onDelete, onBack, ...host }: AgentSettingsHost & {
  agent: Agent; icon: AgentsIcon; workspaces: Workspace[]; sessions: AgentSessions; picked?: string;
  change: ChangeAgent;
  onStart: (start: AgentStart) => void; editing: boolean; onEdit: () => void; onDelete: () => void; onBack: () => void;
}) {
  const { id, builtin, ...own } = agent;
  const [anchor, setAnchor] = useState<HTMLElement>();
  const closed = useClosed(), where = own.onDuty ? '在哪个工作空间值守？' : '在哪个项目干活？';
  const send = async (input: AgentChange) => {
    try { await change(input); }
    catch (error) {
      if (closed.current) toast(`「${own.name}」没存上：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const save = (edit: Edit) => send({ action: 'change', id, change: edit });
  const versions = useVersions(agent, send);
  const changeLines = useWhole(own.handover ?? {}, handover => save({ handover }));
  const openings = [...own.opening ? [{ key: '', name: '默认', place: '', text: own.opening }] : [],
    ...Object.entries(own.openings ?? {}).map(([key, text]) => ({ key, name: projectName(key), place: placeOf(workspaces, key), text }))];
  return <section className="agents-detail pf-inline-scope" aria-label="智能体详情">
    <header className="agents-detail-head">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />
      <AgentFace agent={agent} />
      <div className="agents-who">
        <div className="agents-row-name"><h1>{own.name}</h1><span className="pf-tag" data-tone={builtin ? undefined : 'blue'}>{builtin ? builtinTag(agent) : '自己定义的'}</span></div>
        <p className="agents-note">{own.note}</p>
      </div>
      <div className="agents-actions">
        <Button kind="primary" aria-haspopup="menu" onClick={event => setAnchor(event.currentTarget)}>开始会话</Button>
        <Button busy={editing} onClick={onEdit}>编辑</Button>
        {!builtin && <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
      </div>
    </header>
    {agent.news && <OfficialUpdate versions={versions} />}
    {!versions.viewed && <ChoiceError versions={versions} />}
    <div className="agents-cols">
      <AgentRuns key={picked} agent={id} workspaces={workspaces} {...sessions} />
      {openings.length > 0 && <section className="agents-card agents-said" aria-label="开场消息"><header><h2>开场消息</h2></header>
        {openings.map(({ key, name, place, text }) => <details key={key}>
          <summary className="pf-disclosure"><b>{name}</b>{place && <small>{place}</small>}<span>{text.split('\n', 1)}</span></summary>
          <SafeSessionMarkdown text={text} asWritten /></details>)}</section>}
      <section className="agents-card" aria-label="提示词"><header><h2>提示词</h2></header><FoldedMarkdown text={own.prompt} asWritten /></section>
      <AgentHistory agent={agent} versions={versions} />
      <AgentSettings {...host} agent={agent} onPicks={picks => save({ picks })} onLines={changeLines} onCall={callable => save({ callable })} onShare={shared => save({ public: shared })} onDuty={onDuty => save({ onDuty })} />
    </div>
    {anchor && <MenuPopup anchor={anchor} label={where} onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">{where}</p>
      <AgentPlaces icon={icon} agent={agent} sessions={sessions.rows} workspaces={workspaces.filter(item => !item.disabled)}
        onPick={start => { setAnchor(undefined); onStart(start); }} />
    </MenuPopup>}
    <VersionDialog agent={agent} versions={versions} workspaces={workspaces} />
  </section>;
}
