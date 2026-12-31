import { useEffect, useState } from 'react';
import { errorText, hasNews, onlineMark } from '@polyforge/contract';
import type { Agent, AgentChange, AgentTimers as AgentTimersState, Workspace } from '@polyforge/contract';
import { shareAuthor } from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, SafeSessionMarkdown, toast, useClosed } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import { projectName } from '../../model/session-groups.ts';
import { ChoiceError, OfficialUpdate, ShareUpdate, useVersions, VersionDialog, VersionHistory, versionName } from '../../versions/VersionHistory.tsx';
import { readVersions } from '../agents.ts';
import type { AgentsIcon, ChangeAgent } from '../agents.ts';
import { MenuPopup } from '../MenuPopup.tsx';
import { LiaisonRestart, onDutyRow } from '../LiaisonRestart.tsx';
import { AgentPlaces, placeOf, type AgentStart } from '../ProjectRows.tsx';
import { agentParts } from './agent-parts.tsx';
import { AgentFace } from './AgentFace.tsx';
import { useWhole } from './AgentPicks.tsx';
import { AgentRuns } from './AgentRuns.tsx';
import type { AgentSessions } from './AgentRuns.tsx';
import { AgentSettings, FixedSettings, FixedText } from './AgentSettings.tsx';
import type { AgentSettingsHost } from './AgentSettings.tsx';
import { AgentTimers } from './AgentTimers.tsx';

const builtinTag = (agent: Agent) => agent.version ? `内置 · ${versionName(agent, agent.version)}` : '内置';

type Edit = Extract<AgentChange, { action: 'change' }>['change'];

export function AgentDetail({ agent, timers, icon, workspaces, sessions, picked, shares, change, onRefresh, onReload, onStart, onTalk, editing, onEdit, onDelete, onBack, ...host }: AgentSettingsHost & {
  agent: Agent; timers?: AgentTimersState; icon: AgentsIcon; workspaces: Workspace[]; sessions: AgentSessions; picked?: string;
  shares?: SharesState;
  change: ChangeAgent; onRefresh: () => void; onReload?: () => void;
  onStart: (start: AgentStart) => void; onTalk: () => void; editing: boolean; onEdit: () => void; onDelete: () => void; onBack: () => void;
}) {
  const { id, builtin, fixed, ...own } = agent;
  const { handOver, ...listed } = sessions;
  const [anchor, setAnchor] = useState<HTMLElement>();
  const closed = useClosed(), where = own.onDuty ? '在哪个工作空间值守？' : '在哪个项目干活？';
  const shareRows = shares?.rows ?? [];
  const shareNews = hasNews('agent', agent.origin, shareRows, agent.shared);
  const author = agent.origin ? shareAuthor(agent.origin, shares) : undefined;
  const showHub = Boolean(agent.origin && (shares?.hubs.length ?? 0) > 1);
  useEffect(() => {
    if (fixed) return;
    const interval = setInterval(onRefresh, 30_000);
    return () => clearInterval(interval);
  }, [fixed, onRefresh]);
  const send = async (input: AgentChange) => {
    try { await change(input); }
    catch (error) {
      if (closed.current) toast(`「${own.name}」没存上：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const save = (edit: Edit) => send({ action: 'change', id, change: edit });
  const versions = useVersions(agent, readVersions, send);
  const currentShared = versions.history?.versions.find(row => row.version === agent.version)?.shared;
  const currentPublished = onlineMark('agent', currentShared, agent.id, shareRows).length > 0;
  const changeLines = useWhole(own.handover ?? {}, handover => save({ handover }));
  const openings = [...own.opening ? [{ key: '', name: '默认', place: '', text: own.opening }] : [],
    ...Object.entries(own.openings ?? {}).map(([key, text]) => ({ key, name: projectName(key), place: placeOf(workspaces, key), text }))];
  return <section className="agents-detail pf-inline-scope" aria-label="智能体详情">
    <header className="agents-detail-head">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />
      <AgentFace agent={agent} />
      <div className="agents-who">
        <div className="agents-row-name">
          <h1>{own.name}</h1>
          {builtin ? <span className="pf-tag">{builtinTag(agent)}</span>
            : agent.origin ? <>
              <span className="pf-tag">来自 AIHub · {author}</span>
              <span className="pf-tag" data-tone={agent.version ? 'blue' : undefined}>{versionName(agent, agent.version)}</span>
            </> : <span className="pf-tag" data-tone="blue">自己定义的</span>}
          {currentPublished && <span className="pf-tag" data-tone="green">已公开</span>}
        </div>
        <p className="agents-note">{showHub ? `${agent.origin!.hub} · ` : ''}{own.note}</p>
      </div>
      <div className="agents-actions">
        {fixed ? <Button kind="primary" onClick={onTalk}>和它聊</Button>
          : <Button kind="primary" aria-haspopup="menu" onClick={event => setAnchor(event.currentTarget)}>开始会话</Button>}
        <Button busy={editing} onClick={onEdit}>编辑</Button>
        {!builtin && <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
      </div>
    </header>
    {fixed && <LiaisonRestart session={onDutyRow(sessions.rows, id)} handOver={handOver} />}
    {agent.news && <OfficialUpdate versions={versions} />}
    {shareNews && shares && <ShareUpdate subject={agent} news={shareNews} shares={shares} versions={versions} onChanged={() => onReload?.()} />}
    {!versions.viewed && <ChoiceError versions={versions} />}
    <div className="agents-cols">
      {!fixed && <AgentRuns key={picked} agent={id} workspaces={workspaces} {...listed} />}
      {openings.length > 0 && <section className="agents-card agents-said" aria-label="开场消息"><header><h2>开场消息</h2></header>
        {openings.map(({ key, name, place, text }) => <details key={key}>
          <summary className="pf-disclosure"><b>{name}</b>{place && <small>{place}</small>}<span>{text.split('\n', 1)}</span></summary>
          <SafeSessionMarkdown text={text} asWritten /></details>)}</section>}
      <section className="agents-card" aria-label="提示词"><header><h2>提示词</h2></header><FoldedMarkdown text={own.prompt} asWritten /></section>
      {fixed && <FixedText text={fixed} />}
      <VersionHistory subject={agent} versions={versions} shares={shares} onShareChanged={onReload}
        note={own.onDuty ? '值守的会话下次换新时才用当前版本。' : '以后新开的会话用当前版本，开着的不变。'} />
      {fixed ? <FixedSettings {...host} agent={agent} onPicks={picks => save({ picks })} />
        : <AgentSettings
          {...host}
          agent={agent}
          onPicks={picks => save({ picks })}
          onLines={changeLines}
          onCall={callable => save({ callable })}
          onShare={shared => save({ public: shared })}
          onDuty={onDuty => save({ onDuty })}
          timers={<AgentTimers
            agent={agent}
            entry={timers}
            workspaces={workspaces}
            sessions={sessions}
            sessionDefaults={host.sessionDefaults}
            onSave={(on, list) => send({ action: 'timers', id, on, timers: list })}
          />}
        />}
    </div>
    {anchor && <MenuPopup anchor={anchor} label={where} onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">{where}</p>
      <AgentPlaces icon={icon} agent={agent} sessions={sessions.rows} workspaces={workspaces.filter(item => !item.disabled)}
        onPick={start => { setAnchor(undefined); onStart(start); }} />
    </MenuPopup>}
    <VersionDialog subject={agent} versions={versions} parts={agentParts(workspaces)} shareNews={shareNews} shares={shares} onShareChanged={onReload} />
  </section>;
}
