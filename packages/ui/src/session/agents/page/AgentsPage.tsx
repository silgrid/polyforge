import { useEffect, useRef, useState } from 'react';
import type { Agent, AgentChange, AgentDraft, Workspace } from '@polyforge/contract';
import { agentTypeRank, hasOnlineShare, libraryTags, partitionLibrary, pickLibraryItem, savedEditingStates, shareAuthor, useShares } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, ErrorDetail, LibraryEditingRow, LibraryEditingTag, LibraryList, LibraryTags, SafeSessionMarkdown, savedToast, ShareScopeTabs, SharedPage, toast, useAction, useConfirmAction, useInstalledFold, useShareTab } from '@polyforge/ui/kit/components';
import type { DraftEditorHost } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { agentHasListeners, agentHasTimers, agentTypeTags, useAgents } from '../agents.ts';
import type { AgentsClient, AgentsIcon } from '../agents.ts';
import { agentTexts } from '../drafts.ts';
import { onDutyRow } from '../LiaisonRestart.tsx';
import { workSummary } from '../../StartedSessions.tsx';
import type { AgentStart } from '../ProjectRows.tsx';
import { AgentDetail } from './AgentDetail.tsx';
import { AgentEditor, draftName, dropLabel } from './AgentEditor.tsx';
import { AgentFace } from './AgentFace.tsx';
import type { AgentSessions } from './AgentRuns.tsx';
import './agents-page.css';

function AgentSharePreview({ content }: { content: { opening?: string; prompt: string } }) {
  return <div className="share-preview-stack">
    <p className="share-info-note">安装后，模型、权限和各项目的开场消息都在此主机单独设置。</p>
    {content.opening && <section className="agents-card agents-said" aria-label="开场消息">
      <header><h2>开场消息</h2></header>
      <details open>
        <summary className="pf-disclosure"><b>默认</b><span>{content.opening.split('\n', 1)}</span></summary>
        <SafeSessionMarkdown text={content.opening} asWritten />
      </details>
    </section>}
    <section className="agents-card" aria-label="提示词">
      <header><h2>提示词</h2></header>
      <FoldedMarkdown text={content.prompt} asWritten />
    </section>
  </div>;
}

function agentDeletePoints(
  subject: Agent | undefined,
  drafts: readonly AgentDraft[],
  timers: Record<string, { timers: readonly unknown[] }> | undefined,
  listeners: Record<string, { listeners: readonly unknown[] }> | undefined,
  shares: ReturnType<typeof useShares>,
): string[] {
  const deletingTimers = Boolean(subject && timers?.[subject.id]?.timers.length);
  const deletingListeners = Boolean(subject && listeners?.[subject.id]?.listeners.length);
  const deletingShared = Boolean(subject && hasOnlineShare('agent', subject.id, subject.shared, shares.rows, shares.error));
  const deletedParts = [
    '历史版本',
    ...(drafts.some(row => row.id === subject?.id) ? ['未保存的修改'] : []),
    ...(deletingTimers ? ['定时器'] : []),
    ...(deletingListeners ? ['监听'] : []),
  ].join('、');
  return [
    '已经打开的会话不受影响。',
    `${deletedParts}和编辑它的对话会一并删除。`,
    ...(deletingShared ? ['AIHub 上公开的版本仍在，如需取消公开请到「AIHub 公开」。'] : []),
  ];
}

type AgentsPageProps = DraftEditorHost & {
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
  onOpenHubs: () => void;
};

export function AgentsPage({
  client, icon: Icon, onStart, onTalk, asked, onAsked, onOpenHubs, sessions, ensureSession, renderSession,
  startTryout, closeTryout, renderTryoutSession, sessionShare, onSessionShare, ...settings
}: AgentsPageProps) {
  const { agents, drafts, handover, timers, listeners, error, change, reload, refresh, latestDraft } = useAgents(client);
  const shares = useShares('agent');
  const page = useRef<HTMLElement>(null);
  const [tab, switchTab] = useShareTab(shares);
  const [installedFolded, setInstalledFolded] = useInstalledFold('agentsInstalledFolded');
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const [saving, setSaving] = useState<string[]>([]);
  const opening = useAction();
  const deleting = useConfirmAction<Agent>();
  const dropping = useConfirmAction<AgentDraft>();
  const restarting = useConfirmAction<AgentDraft & { writesDone: () => Promise<void> }>();
  const back = () => setSelected(undefined);
  const words = query.trim().toLowerCase();
  const found = agents.filter(row => {
    const author = row.origin ? shareAuthor(row.origin, shares) : '';
    return `${row.name}\n${row.note}\n${author}`.toLowerCase().includes(words);
  });
  const groupOptions = {
    name: (row: Agent) => row.name,
    builtin: (row: Agent) => row.builtin,
    origin: (row: Agent) => row.origin,
    author: (origin: NonNullable<Agent['origin']>) => shareAuthor(origin, shares),
    typeRank: (row: Agent) => agentTypeRank(row, agentHasTimers(timers, row.id)),
  };
  const { installed: allInstalled } = partitionLibrary(agents, groupOptions);
  const { installed, custom } = partitionLibrary(found, groupOptions);
  const visible = [...(words.length > 0 || !installedFolded ? installed : []), ...custom];
  const agent = pickLibraryItem({ selected, keyOf: row => row.id, all: agents, visible, installed: allInstalled });

  const draft = drafts.find(row => row.id === editing);
  const edited = agents.find(row => row.id === editing);
  const { builtin = false, fixed } = edited ?? {};
  const unsaved = agentTexts.useUnsaved(drafts);
  const savedEditing = savedEditingStates(drafts, unsaved);
  const edit = (id?: string) => void opening.run(async () => {
    if (id && agentTexts.holds(id)) return setEditing(id);
    const opened = await change({ action: 'draft', id });
    setEditing(opened?.saved);
  });

  useEffect(() => {
    if (editing && !draft) setEditing(undefined);
  }, [editing, draft]);

  useEffect(() => {
    if (!asked) return;
    onAsked();
    setSelected(asked);
    edit(asked);
  }, [asked]);

  function renderRow(row: Agent) {
    const author = row.origin ? shareAuthor(row.origin, shares) : undefined;
    const sub = author ? `${author}公开${row.note ? ` · ${row.note}` : ''}` : row.note;
    const outdated = Boolean(row.fixed && onDutyRow(sessions.rows, row.id)?.outdated);
    const tags = libraryTags({
      builtin: row.builtin,
      origin: row.origin,
      author,
      typeTags: agentTypeTags(row, agentHasTimers(timers, row.id), agentHasListeners(listeners, row.id)),
      modified: Boolean((row.builtin || row.origin) && row.version),
      officialNews: Boolean(row.news),
      shareKind: 'agent',
      shareId: row.id,
      shared: row.shared,
      shareRows: shares.rows,
      statusTags: outdated ? [{ label: '重启后生效', tone: 'amber' }] : undefined,
    });
    const rowSessions = sessions.rows.filter(({ agent: rowAgent }) => rowAgent?.id === row.id);
    return <LibraryEditingRow key={row.id} editing={savedEditing.get(row.id)} onOpen={() => setEditing(row.id)}>
      <button type="button" className="pf-list-row" aria-pressed={row === agent} onClick={() => setSelected(row.id)}>
        <AgentFace agent={row} />
        <span className="agents-row-name"><strong>{row.name}</strong><LibraryTags tags={tags} /></span>
        <span className="agents-work">{workSummary(rowSessions, sessions.activity)}</span>
        {sub && <small>{sub}</small>}
      </button>
    </LibraryEditingRow>;
  }

  const deletePoints = agentDeletePoints(deleting.subject, drafts, timers, listeners, shares);
  const draftRows = unsaved.length > 0
    ? unsaved.map(row => <div key={row.id} className="agents-draft" role="group" aria-label={draftName(row)}>
      <span className="agents-row-name">
        <strong>{draftName(row)}</strong>
        <span className="pf-tag">{row.fresh ? '新建' : '修改'}</span>
        <LibraryEditingTag editing={row.editing} onOpen={() => setEditing(row.id)} />
      </span>
      <Button size="small" onClick={() => setEditing(row.id)}>继续编辑</Button>
      <Button size="small" kind="danger-outline" onClick={() => dropping.ask(row)}>{dropLabel(row)}</Button>
    </div>)
    : undefined;

  function changeDetail(id: string, input: AgentChange) {
    setSelected(id);
    return change(input);
  }

  function editDetail(id: string) {
    setSelected(id);
    edit(id);
  }

  /** Kept by the page: an agent shown again is still locked while a setting of it is being saved. */
  const lock = (id: string) => ({ saving: saving.includes(id), hold: async (save: () => Promise<unknown>) => {
    setSaving(ids => [...ids, id]);
    try { await save(); }
    finally { setSaving(ids => ids.toSpliced(ids.indexOf(id), 1)); }
  } });

  return <main ref={page} className="agents-page" aria-label="智能体">
    {draft ? <div className="agents-content agents-content-editor">
      <AgentEditor key={draft.id} draft={draft} builtin={builtin} origin={edited?.origin}
        currentVersion={edited?.version} fixed={fixed} change={change} reload={reload}
        latestDraft={() => latestDraft(draft.id)} {...settings} {...lock(draft.id)} hostHandover={handover}
        ensureSession={ensureSession} renderSession={renderSession}
        startTryout={startTryout} closeTryout={closeTryout} renderTryoutSession={renderTryoutSession}
        sessionShare={sessionShare} onSessionShare={onSessionShare} onDrop={() => dropping.ask(draft)}
        onRestart={writesDone => restarting.ask({ ...draft, writesDone })}
        onSaved={saved => {
          setEditing(undefined);
          setSelected(draft.id);
          toast(savedToast({ builtin, origin: edited?.origin }, saved, '已保存。'));
        }} onBack={() => {
          setEditing(undefined);
          if (page.current!.clientWidth < 760) back();
        }} />
    </div> : <div className="agents-content">
      <header className="agents-head"><h1>智能体</h1>{agents.length > 0 &&
        <Button kind="primary" busy={opening.busy} onClick={() => edit()}>新建智能体</Button>}</header>
      <ShareScopeTabs tab={tab} localCount={agents.length} shares={shares} onChange={switchTab} />
      {tab === 'hub' ? <SharedPage kind="agent" shares={shares} onOpenSettings={onOpenHubs} localItems={agents}
        onInstalled={() => reload()}
        onGoLocal={id => {
          switchTab('local');
          setInstalledFolded(false);
          setSelected(id);
        }}
        renderContent={content => <AgentSharePreview content={content} />} /> : <>
      {opening.error && <ErrorDetail className="desktop-form-error">{opening.error}</ErrorDetail>}
      {error ? <div className="agents-error">
        <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
        <Button onClick={reload}>重试</Button>
      </div>
        : !agents.length && <p className="agents-empty" role="status">正在读取智能体…</p>}
      {agents.length > 0 && <div className="agents-layout" data-detail={agent?.id === selected ? '' : undefined}>
        <LibraryList ariaLabel="智能体列表" searchLabel="搜索智能体" query={query} onQuery={setQuery}
          searchIcon={<Icon name="search" />} drafts={draftRows} installed={installed} custom={custom}
          folded={installedFolded} onToggleFold={() => setInstalledFolded(!installedFolded)}
          renderRow={renderRow} emptyCustom="暂无自定义智能体，点右上角「新建智能体」创建。" emptySearch="没有匹配的智能体。" />
        {agent && <AgentDetail key={agent.id} picked={selected} {...settings} {...lock(agent.id)} hostHandover={handover}
          agent={agent} timers={timers?.[agent.id]} listeners={listeners?.[agent.id]} icon={Icon} shares={shares}
          change={input => changeDetail(agent.id, input)} onRefresh={refresh} onReload={reload}
          sessions={sessions} onStart={onStart} onTalk={onTalk}
          editing={opening.busy} onEdit={() => editDetail(agent.id)}
          onDelete={() => deleting.ask(agent)} onBack={back} />}
      </div>}
      </>}
    </div>}
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`} points={deletePoints} confirmLabel="删除"
      onConfirm={({ id }) => change({ action: 'delete', id })} done={back} />
    <ConfirmActionDialog
      action={dropping}
      title={dropping.subject ? `${dropLabel(dropping.subject)}「${draftName(dropping.subject)}」？` : ''}
      points={[
        dropping.subject?.fresh
          ? '此草稿和编辑对话都会删除。'
          : '未保存的修改会删除，已保存的不受影响。对话保留，下次编辑可继续使用。',
      ]}
      confirmLabel={dropping.subject ? dropLabel(dropping.subject) : ''}
      onConfirm={({ id }) => change({ action: 'draft-drop', id })}
      done={({ id }) => { if (editing === id) setEditing(undefined); }}
    />
    <ConfirmActionDialog action={restarting} title={`重新编辑「${restarting.subject && draftName(restarting.subject)}」？`} confirmLabel="重新编辑"
      points={['未保存的修改会删除，将从当前使用的版本重新开始。对话保留。']}
      onConfirm={async ({ id, writesDone }) => {
        await writesDone();
        await change({ action: 'draft-drop', id });
      }} done={({ id }) => edit(id)} />
  </main>;
}
