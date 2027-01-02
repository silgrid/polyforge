import { useEffect, useState } from 'react';
import { errorText, hasNews, onlineMark } from '@polyforge/contract';
import type { Agent, AgentChange, AgentListeners as AgentListenersState, AgentTimers as AgentTimersState, Workspace } from '@polyforge/contract';
import { libraryTags, readShareContent, shareAuthor } from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import { Button, ChoiceError, LibraryHead, OfficialUpdate, SafeSessionMarkdown, ShareUpdate, toast, useClosed, useVersions, VersionDialog, VersionHistory, versionName } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import { projectName } from '../../model/session-groups.ts';
import { agentTypeTags, readVersions } from '../agents.ts';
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
import { AgentListeners } from './AgentListeners.tsx';
import { AgentTimers } from './AgentTimers.tsx';

type Edit = Extract<AgentChange, { action: 'change' }>['change'];

export function AgentDetail({
  agent, timers, listeners, icon, workspaces, sessions, picked, shares, change,
  onRefresh, onReload, onStart, onTalk, editing, onEdit, onDelete, onBack, ...host
}: AgentSettingsHost & {
  agent: Agent;
  timers?: AgentTimersState;
  listeners?: AgentListenersState;
  icon: AgentsIcon;
  workspaces: Workspace[];
  sessions: AgentSessions;
  picked?: string;
  shares?: SharesState;
  change: ChangeAgent;
  onRefresh: () => void;
  onReload?: () => void;
  onStart: (start: AgentStart) => void;
  onTalk: () => void;
  editing: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onBack: () => void;
}) {
  const { id, builtin, fixed, ...own } = agent;
  const { handOver, ...listed } = sessions;
  const [anchor, setAnchor] = useState<HTMLElement>();
  const closed = useClosed();
  const where = own.onDuty ? '在哪个工作空间值守？' : '在哪个项目干活？';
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
      if (closed.current) toast(`「${own.name}」保存失败：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const save = (edit: Edit) => send({ action: 'change', id, change: edit });
  const versions = useVersions(agent, readVersions, send);
  const currentShared = versions.history?.versions.find(row => row.version === agent.version)?.shared;
  const currentPublished = onlineMark('agent', currentShared, agent.id, shareRows).length > 0;
  const hasTimers = Boolean(timers?.on && timers.timers.length > 0);
  const hasListeners = Boolean(listeners?.on && listeners.listeners.length > 0);
  const outdated = Boolean(fixed && onDutyRow(sessions.rows, id)?.outdated);
  const tags = libraryTags({
    builtin,
    origin: agent.origin,
    author,
    typeTags: agentTypeTags(agent, hasTimers, hasListeners),
    modified: Boolean((builtin || agent.origin) && agent.version),
    officialNews: Boolean(agent.news),
    shareKind: 'agent',
    shareId: id,
    shared: agent.shared,
    published: currentPublished,
    shareRows,
    statusTags: outdated ? [{ label: '重启后生效', tone: 'amber' }] : undefined,
  });
  const versionLabel = agent.version || agent.origin ? versionName(agent, agent.version) : undefined;
  const changeLines = useWhole(own.handover ?? {}, handover => save({ handover }));
  const openings = [...own.opening ? [{ key: '', name: '默认', place: '', text: own.opening }] : [],
    ...Object.entries(own.openings ?? {}).map(([key, text]) => ({ key, name: projectName(key), place: placeOf(workspaces, key), text }))];
  const useButton = fixed
    ? <Button kind="primary" onClick={onTalk}>和它聊</Button>
    : <Button kind="primary" aria-haspopup="menu" onClick={event => setAnchor(event.currentTarget)}>开始会话</Button>;
  return <section className="agents-detail pf-inline-scope" aria-label="智能体详情">
    <LibraryHead
      title={own.name}
      tags={tags}
      version={versionLabel}
      face={<AgentFace agent={agent} />}
      note={<>{showHub ? `${agent.origin!.hub} · ` : ''}{own.note}</>}
      onBack={onBack}
      use={useButton}
      onEdit={onEdit}
      editBusy={editing}
      onDelete={!builtin ? onDelete : undefined}
    />
    {fixed && <LiaisonRestart session={onDutyRow(sessions.rows, id)} handOver={handOver} />}
    {agent.news && <OfficialUpdate versions={versions} />}
    {shareNews && shares && <ShareUpdate
      subject={agent} news={shareNews} shares={shares} versions={versions} onChanged={() => onReload?.()}
    />}
    {!versions.viewed && <ChoiceError versions={versions} />}
    <div className="agents-cols">
      {!fixed && <AgentRuns key={picked} agent={id} workspaces={workspaces} {...listed} />}
      {openings.length > 0 && <section className="agents-card agents-said" aria-label="开场消息"><header><h2>开场消息</h2></header>
        {openings.map(({ key, name, place, text }) => <details key={key}>
          <summary className="pf-disclosure"><b>{name}</b>{place && <small>{place}</small>}<span>{text.split('\n', 1)}</span></summary>
          <SafeSessionMarkdown text={text} asWritten /></details>)}</section>}
      <section className="agents-card" aria-label="提示词">
        <header><h2>提示词</h2></header>
        <FoldedMarkdown text={own.prompt} asWritten />
      </section>
      {fixed && <FixedText text={fixed} />}
      <VersionHistory subject={agent} versions={versions} shares={shares} onShareChanged={onReload}
        note={own.onDuty ? '值守会话在下次切换新会话时使用当前版本。' : '此后新建的会话使用当前版本，已打开的不受影响。'} />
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
          listeners={<AgentListeners
            agent={agent}
            entry={listeners}
            workspaces={workspaces}
            sessionDefaults={host.sessionDefaults}
            onRefresh={onRefresh}
            onSave={(on, list) => send({ action: 'listeners', id, on, listeners: list })}
          />}
        />}
    </div>
    {anchor && <MenuPopup anchor={anchor} label={where} onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">{where}</p>
      <AgentPlaces icon={icon} agent={agent} sessions={sessions.rows} workspaces={workspaces.filter(item => !item.disabled)}
        onPick={start => {
          setAnchor(undefined);
          onStart(start);
        }} />
    </MenuPopup>}
    <VersionDialog subject={agent} versions={versions} parts={agentParts(workspaces)} shareNews={shareNews} shares={shares}
      readShareCompare={(news, signal) => readShareContent({
        kind: 'agent', hub: news.hub, user: news.user_id, item: news.item, as: id,
      }, signal).then(reply => reply.compare)}
      onShareChanged={onReload} />
  </section>;
}
