import { useEffect, useRef, useState } from 'react';
import type { Agent, AgentDraft, Workspace } from '@polyforge/contract';
import { Button, ConfirmActionDialog, ErrorDetail, ListSearch, toast, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { agentKinds } from '../AgentMenu.tsx';
import { useAgents } from '../agents.ts';
import type { AgentsClient, AgentsIcon } from '../agents.ts';
import { agentTexts } from '../drafts.ts';
import { onDutyRow } from '../LiaisonRestart.tsx';
import { workSummary } from '../../StartedSessions.tsx';
import type { AgentStart } from '../ProjectRows.tsx';
import type { DraftEditorHost } from '../../versions/DraftEditor.tsx';
import { savedToast } from '../../versions/VersionHistory.tsx';
import { AgentDetail } from './AgentDetail.tsx';
import { AgentEditor, draftName, dropLabel } from './AgentEditor.tsx';
import { AgentFace } from './AgentFace.tsx';
import type { AgentSessions } from './AgentRuns.tsx';
import './agents-page.css';

function changedTag({ builtin, version, news, fixed }: Agent) {
  if (news && !fixed) return <span className="pf-tag" data-tone="blue">官方有更新</span>;
  return builtin && version && <span className="pf-tag">改过</span>;
}

export function AgentsPage({ client, icon: Icon, onStart, onTalk, asked, onAsked, sessions, ensureSession, renderSession, sessionShare, onSessionShare, ...settings }: DraftEditorHost & {
  client: AgentsClient;
  icon: AgentsIcon;
  workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  sessionDefaults?: readonly SettingsHarnessDefaults[];
  publicSessions: boolean;
  sessions: AgentSessions;
  onStart: (start: AgentStart) => void;
  onTalk: () => void;
  asked?: string;
  onAsked: () => void;
}) {
  const { agents, drafts, handover, timers, error, change, reload, refresh, latestDraft } = useAgents(client);
  const page = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const [saving, setSaving] = useState<string[]>([]);
  const opening = useAction();
  const deleting = useConfirmAction<Agent>();
  const dropping = useConfirmAction<AgentDraft>();
  const restarting = useConfirmAction<AgentDraft & { writesDone: () => Promise<void> }>();
  const agent = agents.find(row => row.id === selected) ?? agents[0];
  const back = () => setSelected(undefined);
  const words = query.trim().toLowerCase();
  const kinds = agentKinds(agents.filter(({ name, note }) => `${name}\n${note}`.toLowerCase().includes(words)));

  const draft = drafts.find(row => row.id === editing);
  const { builtin = false, fixed } = agents.find(row => row.id === editing) ?? {};
  const unsaved = agentTexts.useUnsaved(drafts);
  const edit = (id?: string) => void opening.run(async () => {
    if (id && agentTexts.holds(id)) return setEditing(id);
    const opened = await change({ action: 'draft', id });
    setEditing(opened?.saved);
  });

  useEffect(() => {
    if (!asked) return;
    onAsked();
    setSelected(asked);
    edit(asked);
  }, [asked]);

  const restartTag = ({ id, fixed }: Agent) => fixed && onDutyRow(sessions.rows, id)?.outdated && <span className="pf-tag" data-tone="amber">重启后生效</span>;
  const hasTimers = (id: string) => Boolean(timers?.[id]?.on && timers[id]!.timers.length);
  const deletingTimers = Boolean(deleting.subject && timers?.[deleting.subject.id]?.timers.length);

  /** Kept by the page: an agent shown again is still locked while a setting of it is being saved. */
  const lock = (id: string) => ({ saving: saving.includes(id), hold: async (save: () => Promise<unknown>) => {
    setSaving(ids => [...ids, id]);
    try { await save(); }
    finally { setSaving(ids => ids.toSpliced(ids.indexOf(id), 1)); }
  } });

  return <main ref={page} className="agents-page" aria-label="智能体">
    {draft ? <div className="agents-content agents-content-editor">
      <AgentEditor key={draft.id} draft={draft} builtin={builtin} fixed={fixed} change={change} reload={reload} latestDraft={() => latestDraft(draft.id)} {...settings} {...lock(draft.id)} hostHandover={handover} ensureSession={ensureSession} renderSession={renderSession}
        sessionShare={sessionShare} onSessionShare={onSessionShare} onDrop={() => dropping.ask(draft)} onRestart={writesDone => restarting.ask({ ...draft, writesDone })}
        onSaved={saved => {
          setEditing(undefined);
          setSelected(draft.id);
          toast(savedToast({ builtin }, saved, '已保存。'));
        }} onBack={() => {
          setEditing(undefined);
          if (page.current!.clientWidth < 760) back();
        }} />
    </div> : <div className="agents-content">
      <header className="agents-head"><h1>智能体</h1>{agents.length > 0 && <>
        <span className="agents-count">{agents.length}</span>
        <Button kind="primary" busy={opening.busy} onClick={() => edit()}>新建智能体</Button></>}</header>
      {opening.error && <ErrorDetail className="desktop-form-error">{opening.error}</ErrorDetail>}
      {error ? <div className="agents-error"><ErrorDetail className="desktop-form-error">{error}</ErrorDetail><Button onClick={reload}>重试</Button></div>
        : !agents.length && <p className="agents-empty" role="status">正在读取智能体…</p>}
      {agents.length > 0 && <div className="agents-layout" data-detail={agent?.id === selected ? '' : undefined}>
        <nav className="agents-list" aria-label="智能体列表">
          <div className="list-toolbar"><ListSearch label="搜索智能体" value={query} onChange={setQuery} icon={<Icon name="search" />} /></div>
          {unsaved.length > 0 && <section aria-label="没保存的"><h2>没保存的</h2>
            {unsaved.map(row => <div key={row.id} className="agents-draft" role="group" aria-label={draftName(row)}>
              <span className="agents-row-name"><strong>{draftName(row)}</strong><span className="pf-tag">{row.fresh ? '新建' : '修改'}</span></span>
              <Button size="small" onClick={() => setEditing(row.id)}>继续编辑</Button>
              <Button size="small" kind="danger-outline" onClick={() => dropping.ask(row)}>丢弃</Button></div>)}
          </section>}
          {kinds.map(({ label, rows }) => <section key={label} aria-label={label}><h2>{label}</h2>
            {rows.map(row => <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === agent} onClick={() => setSelected(row.id)}>
              <AgentFace agent={row} />
              <span className="agents-row-name">
                <strong>{row.name}</strong>
                {row.onDuty && <span className="pf-tag" data-tone="blue">值守</span>}
                {hasTimers(row.id) && <span className="pf-tag">定时</span>}
                {changedTag(row)}
                {restartTag(row)}
                {row.callable && <span className="pf-tag">AI 可派</span>}
              </span>
              <span className="agents-work">{workSummary(sessions.rows.filter(({ agent }) => agent?.id === row.id), sessions.activity)}</span>
              {row.note && <small>{row.note}</small>}</button>)}
          </section>)}
          {!kinds.length && <p className="agents-empty">没有匹配的智能体。</p>}
        </nav>
        {agent && <AgentDetail key={agent.id} picked={selected} {...settings} {...lock(agent.id)} hostHandover={handover} agent={agent} timers={timers?.[agent.id]} icon={Icon} change={change} onRefresh={refresh} sessions={sessions} onStart={onStart} onTalk={onTalk}
          editing={opening.busy} onEdit={() => edit(agent.id)}
          onDelete={() => deleting.ask(agent)} onBack={back} />}
      </div>}
    </div>}
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`} points={['已经打开的会话不受影响。',
      `历史版本${drafts.some(row => row.id === deleting.subject?.id) ? '、没保存的修改' : ''}${deletingTimers ? '、定时器' : ''}和编辑它的聊天一起删掉。`]} confirmLabel="删除"
      onConfirm={({ id }) => change({ action: 'delete', id })} done={back} />
    <ConfirmActionDialog action={dropping} title={dropping.subject ? `${dropLabel(dropping.subject)}「${draftName(dropping.subject)}」？` : ''}
      points={[dropping.subject?.fresh ? '这份草稿和这里的聊天都会删掉。' : '没保存的修改会删掉，已保存的不受影响。聊天留着，下次编辑接着用。']} confirmLabel={dropping.subject ? dropLabel(dropping.subject) : ''}
      onConfirm={({ id }) => change({ action: 'draft-drop', id })} />
    <ConfirmActionDialog action={restarting} title={`重新编辑「${restarting.subject && draftName(restarting.subject)}」？`} confirmLabel="重新编辑"
      points={['没保存的修改会删掉，从现在在用的内容开始。聊天留着。']}
      onConfirm={async ({ id, writesDone }) => {
        await writesDone();
        await change({ action: 'draft-drop', id });
      }} done={({ id }) => edit(id)} />
  </main>;
}
