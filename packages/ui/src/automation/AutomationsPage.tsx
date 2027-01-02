import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, RefObject } from 'react';
import type { Automation, AutomationChange, AutomationDraft, LibraryEditingState, SharedAutomationContent } from '@polyforge/contract';
import {
  hasOnlineShare,
  isCustom,
  partitionLibrary,
  pickLibraryItem,
  savedEditingStates,
  shareAuthor,
  useHighlightedCode,
  useShares,
} from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import {
  BackIcon,
  Button,
  ConfirmActionDialog,
  EmptyState,
  ErrorDetail,
  LibraryEditingRow,
  LibraryEditingTag,
  LibraryList,
  LibraryTags,
  savedToast,
  SharedPage,
  ShareScopeTabs,
  toast,
  useAction,
  useClosed,
  useConfirmAction,
  useInstalledFold,
  useShareTab,
} from '@polyforge/ui/kit/components';
import type { DraftEditorHost } from '@polyforge/ui/kit/components';
import { usePageState } from '@polyforge/ui/kit/state';
import { useAutomations } from './api.ts';
import type { AutomationChangeResult } from './api.ts';
import { automationDraftStore } from './draft/index.ts';
import { AutomationDetail } from './AutomationDetail.tsx';
import {
  automationDraftName,
  automationDropLabel,
  AutomationEditor,
} from './AutomationEditor.tsx';
import type { AutomationSaved } from './AutomationEditor.tsx';
import type { ActiveListenerInfo } from './AutomationEvents.tsx';
import { automationTags, filterAutomations, scheduleDetailText, scheduleSummary } from './model.ts';
import { nextSeenFailed, orderAutomationsFailedFirst, unseenFailedAutomations } from './status/index.ts';
import type { AutomationAsk } from './status/index.ts';
import { automationStore } from './store.ts';
import './automations-page.css';

const listWidth = 760;

function usePageWide(ref: RefObject<HTMLElement | null>, active: boolean): boolean | undefined {
  const [wide, setWide] = useState<boolean>();
  useLayoutEffect(() => {
    if (!active || !ref.current) return;
    const node = ref.current;
    const measure = () => setWide(node.clientWidth >= listWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, active]);
  return wide;
}

function AutomationSharePreview({ content }: { content: SharedAutomationContent }) {
  const highlighted = useHighlightedCode(content.script, 'typescript');
  const timeoutText = content.schedule.kind === 'continuous'
    ? '持续运行，不设单次超时'
    : `${content.timeoutMinutes ?? 30} 分钟`;

  return <div className="share-preview-stack">
    <p className="share-info-note">安装后默认停用，启用前会先让你核对脚本内容。</p>
    <section className="automation-card automation-plan" aria-label="计划和 topic">
      <header><h2>计划和 topic</h2></header>
      <dl className="automation-facts">
        <div><dt>执行计划</dt><dd>{scheduleDetailText(content.schedule)}</dd></div>
        <div><dt>单次超时</dt><dd>{timeoutText}</dd></div>
        <div>
          <dt>会发的 topic</dt>
          <dd>
            {content.topics.length > 0
              ? <span className="automation-topic-list">
                {content.topics.map(topic => <code key={topic} className="automation-topic">{topic}</code>)}
              </span>
              : <span className="automation-muted">未声明（只执行，或使用 default）</span>}
          </dd>
        </div>
      </dl>
    </section>
    <section className="automation-card automation-script" aria-label="脚本">
      <header><h2>脚本</h2><span className="pf-tag">main.ts</span></header>
      <pre className="automation-code-box code-highlight"><code>{highlighted ?? content.script}</code></pre>
    </section>
  </div>;
}

function AutomationRow({
  row,
  selected,
  shares,
  editing,
  onSelect,
  onOpenEditing,
}: {
  row: Automation;
  selected: boolean;
  shares: SharesState;
  editing?: LibraryEditingState;
  onSelect: (id: string) => void;
  onOpenEditing: (id: string) => void;
}) {
  const author = row.origin ? shareAuthor(row.origin, shares) : undefined;
  const tags = automationTags(row, { author, shareRows: shares.rows });
  const sub = [scheduleSummary(row.schedule), row.note].filter(Boolean).join(' · ');
  return <LibraryEditingRow editing={editing} onOpen={() => onOpenEditing(row.id)}>
    <button type="button" className="pf-list-row" aria-pressed={selected} onClick={() => onSelect(row.id)}>
      <span className="agents-face" data-face={[...row.name][0]} data-own={isCustom(row) || undefined} aria-hidden="true" />
      <span className="agents-row-name"><strong>{row.name}</strong><LibraryTags tags={tags} /></span>
      <small>{sub}</small>
    </button>
  </LibraryEditingRow>;
}

function AutomationDraftRow({
  row,
  automations,
  onContinue,
  onDrop,
}: {
  row: AutomationDraft;
  automations: readonly Automation[];
  onContinue: (id: string) => void;
  onDrop: (row: AutomationDraft) => void;
}) {
  const label = automationDraftName(row, automations);
  return <div className="agents-draft" role="group" aria-label={label}>
    <span className="agents-row-name">
      <strong>{label}</strong>
      <span className="pf-tag">{row.fresh ? '新建' : '修改'}</span>
      <LibraryEditingTag editing={row.editing} onOpen={() => onContinue(row.id)} />
    </span>
    <Button size="small" onClick={() => onContinue(row.id)}>继续编辑</Button>
    <Button size="small" kind="danger-outline" onClick={() => onDrop(row)}>{automationDropLabel(row)}</Button>
  </div>;
}

function partitionAutomations(
  automations: readonly Automation[],
  query: string,
  installedFolded: boolean,
  shares: SharesState,
) {
  const options = {
    name: (row: Automation) => row.name,
    builtin: () => false,
    origin: (row: Automation) => row.origin,
    author: (origin: NonNullable<Automation['origin']>) => shareAuthor(origin, shares),
  };
  const { installed: allInstalledRaw } = partitionLibrary(automations, options);
  const { installed: filteredInstalled, custom: filteredCustom } = partitionLibrary(filterAutomations(automations, query), options);
  const allInstalled = orderAutomationsFailedFirst(allInstalledRaw);
  const installed = orderAutomationsFailedFirst(filteredInstalled);
  const custom = orderAutomationsFailedFirst(filteredCustom);
  const visible = [...(query.trim().length > 0 || !installedFolded ? installed : []), ...custom];
  return { allInstalled, installed, custom, visible };
}

function EmptyAutomations() {
  return <EmptyState className="automation-empty-page" title="暂无自动化任务">
    自动化任务按计划在主机上运行 TypeScript 脚本，可单独执行，也可通过 <code>pf event send</code> 发出事件由智能体监听处理。
    点击右上角「新建自动化」和 AI 聊清楚触发条件与脚本逻辑即可创建，也可以从「AIHub 公开」安装。
  </EmptyState>;
}

function MissingAutomationView({
  id,
  showBack,
  onBack,
}: {
  id: string;
  showBack: boolean;
  onBack: () => void;
}) {
  return <section className="agents-detail" aria-label="自动化详情">
    {showBack && <div className="automation-missing-bar">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />}
        onClick={onBack} />
    </div>}
    <EmptyState className="automation-empty-page" title="此任务已删除">
      这条提醒对应的自动化任务（<code>{id}</code>）已不存在。
    </EmptyState>
  </section>;
}

function AutomationConfirmDialogs({
  automations,
  drafts,
  shares,
  deleting,
  dropping,
  restarting,
  change,
  onDeleted,
  onDropped,
  onRestarted,
}: {
  automations: readonly Automation[];
  drafts: readonly AutomationDraft[];
  shares: SharesState;
  deleting: ReturnType<typeof useConfirmAction<Automation>>;
  dropping: ReturnType<typeof useConfirmAction<AutomationDraft>>;
  restarting: ReturnType<typeof useConfirmAction<AutomationDraft & { writesDone: () => Promise<void> }>>;
  change: (input: AutomationChange) => Promise<AutomationChangeResult>;
  onDeleted: () => void;
  onDropped: (id: string) => void;
  onRestarted: (id: string) => void;
}) {
  const deletingShared = Boolean(
    deleting.subject && hasOnlineShare('automation', deleting.subject.id, deleting.subject.shared, shares.rows, shares.error),
  );
  const deletePoints = [
    '正在运行的脚本会立即停止。',
    `历史版本${drafts.some(row => row.id === deleting.subject?.id) ? '、未保存的修改' : ''}、运行记录和此任务的本地数据目录会一并删除。`,
    ...(deletingShared ? ['AIHub 上公开的版本仍在，如需取消公开请到「AIHub 公开」。'] : []),
  ];
  const dropTitle = dropping.subject
    ? `${automationDropLabel(dropping.subject)}「${automationDraftName(dropping.subject, automations)}」？`
    : '';
  const dropPoints = [dropping.subject?.fresh
    ? '此草稿和编辑对话都会删除。'
    : '未保存的修改会删除，已保存的不受影响。对话保留，下次编辑可继续使用。'];

  return <>
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`} points={deletePoints}
      confirmLabel="删除" onConfirm={({ id }) => change({ action: 'delete', id })} done={onDeleted} />
    <ConfirmActionDialog action={dropping} title={dropTitle} points={dropPoints}
      confirmLabel={dropping.subject ? automationDropLabel(dropping.subject) : ''}
      onConfirm={async ({ id }) => {
        await change({ action: 'draft-drop', id });
        automationDraftStore.clear(id);
      }}
      done={({ id }) => onDropped(id)} />
    <ConfirmActionDialog action={restarting}
      title={`重新编辑「${restarting.subject ? automationDraftName(restarting.subject, automations) : ''}」？`}
      confirmLabel="重新编辑" points={['未保存的修改会删除，将从当前使用的版本重新开始。对话保留。']}
      onConfirm={async ({ id, writesDone }) => {
        await writesDone();
        await change({ action: 'draft-drop', id });
        automationDraftStore.clear(id);
      }}
      done={({ id }) => onRestarted(id)} />
  </>;
}

function useAutomationSelection(options: {
  automations: readonly Automation[];
  loaded: boolean;
  shares: SharesState;
  wide: boolean | undefined;
  asked?: AutomationAsk;
  onAsked?: () => void;
  reload: () => void;
  onResetView: () => void;
}) {
  const { automations, loaded, shares, wide, asked, onAsked, reload, onResetView } = options;
  const { state: pageState, store: pageStore } = usePageState();
  const closed = useClosed();
  const [installedFolded, setInstalledFolded] = useInstalledFold('automationsInstalledFolded');
  const [selected, setSelected] = useState<string>();
  const [askedId, setAskedId] = useState<string>();
  const [askedSeq, setAskedSeq] = useState(0);
  const [pendingList, setPendingList] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!asked) return;
    onResetView();
    if (asked.clearSearch) setQuery('');
    if (asked.id !== undefined) {
      setPendingList(false);
      setAskedId(asked.id);
      setAskedSeq(asked.seq);
      setSelected(asked.id);
    } else if (asked.list) {
      setAskedId(undefined);
      setSelected(undefined);
      setPendingList(true);
    }
    reload();
    onAsked?.();
  }, [asked, reload, onAsked, onResetView]);

  const groups = partitionAutomations(automations, query, installedFolded, shares);
  const seenFailed = pageState.automationFailedSeen;
  useEffect(() => {
    if (!pendingList || !loaded || wide === undefined) return;
    if (unseenFailedAutomations(groups.allInstalled, seenFailed).length > 0) setInstalledFolded(false);
    if (wide) {
      const firstUnseen = unseenFailedAutomations([...groups.allInstalled, ...groups.custom], seenFailed)[0];
      if (firstUnseen) setSelected(firstUnseen.id);
    }
    setPendingList(false);
  }, [pendingList, loaded, wide, groups.allInstalled, groups.custom, seenFailed]);

  const askedTarget = askedId ? automations.find(row => row.id === askedId) : undefined;
  const missingAsked = loaded && askedId && !askedTarget ? askedId : undefined;
  useEffect(() => {
    if (askedSeq > 0 && askedTarget?.origin) setInstalledFolded(false);
  }, [askedSeq, askedTarget?.id, Boolean(askedTarget?.origin)]);

  const markSeenFailure = useCallback((id: string, seenAt: number) => {
    const existing = pageStore.snapshot().automationFailedSeen?.[id];
    if (existing !== undefined && existing >= seenAt) return;
    void pageStore.reload().then(() => {
      if (closed.current) return;
      const current = pageStore.snapshot().automationFailedSeen;
      const rows = automationStore.snapshot().reply?.automations ?? [];
      pageStore.update({ automationFailedSeen: nextSeenFailed(current, rows, id, seenAt) });
    });
  }, [pageStore, closed]);

  const selectRow = (id: string) => {
    setPendingList(false);
    setAskedId(undefined);
    setSelected(id);
  };

  const clearSelection = () => {
    setPendingList(false);
    setAskedId(undefined);
    setSelected(undefined);
  };

  return {
    ...groups,
    installedFolded,
    setInstalledFolded,
    selected,
    pendingList,
    query,
    setQuery,
    missingAsked,
    selectRow,
    clearSelection,
    markSeenFailure,
  };
}

export function AutomationsPage({
  icon: Icon,
  blocked,
  connectionAction,
  asked,
  onAsked,
  onOpenHubs,
  agentNames,
  activeListeners,
  onOpenSession,
  ...editorHost
}: DraftEditorHost & {
  icon: ComponentType<{ name: 'search' }>;
  blocked?: string;
  connectionAction?: { label: string; run: () => void };
  asked?: AutomationAsk;
  onAsked?: () => void;
  onOpenHubs?: () => void;
  agentNames?: ReadonlyMap<string, string>;
  activeListeners?: ReadonlyMap<string, ActiveListenerInfo>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { automations, drafts, loaded, error, writingIds, writeRevs, change, reload, latestDraft } =
    useAutomations(blocked === undefined);
  const shares = useShares('automation', blocked === undefined);
  const page = useRef<HTMLElement>(null);
  const wide = usePageWide(page, blocked === undefined);
  const [tab, switchTab] = useShareTab(shares);
  const [editing, setEditing] = useState<string>();
  const opening = useAction();
  const deleting = useConfirmAction<Automation>();
  const dropping = useConfirmAction<AutomationDraft>();
  const restarting = useConfirmAction<AutomationDraft & { writesDone: () => Promise<void> }>();
  const resetView = useCallback(() => {
    setEditing(undefined);
    switchTab('local');
  }, [switchTab]);

  const {
    allInstalled, installed, custom, visible, installedFolded, setInstalledFolded,
    selected, pendingList, query, setQuery, missingAsked, selectRow, clearSelection, markSeenFailure,
  } = useAutomationSelection({
    automations, loaded, shares, wide, asked, onAsked, reload, onResetView: resetView,
  });

  const draft = drafts.find(row => row.id === editing);
  useEffect(() => {
    if (editing && !draft) setEditing(undefined);
  }, [editing, draft]);

  if (blocked !== undefined) {
    return <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
      {blocked}
    </EmptyState>;
  }

  const edited = automations.find(row => row.id === editing);
  const unsaved = automationDraftStore.useUnsavedDrafts(drafts);
  const savedEditing = savedEditingStates(drafts, unsaved);

  const edit = (id?: string) => void opening.run(async () => {
    if (id && automationDraftStore.hasPending(id)) {
      setEditing(id);
      return;
    }
    const opened = await change({ action: 'draft', id });
    if (opened.saved) setEditing(opened.saved);
  });

  function saved(target: Automation | undefined, result: AutomationSaved) {
    setEditing(undefined);
    if (result.id) selectRow(result.id);
    toast(savedToast({ builtin: false, origin: target?.origin }, result, '未作改动，不生成新版本。'));
  }

  function leaveEditor() {
    setEditing(undefined);
    if ((page.current?.clientWidth ?? listWidth) < listWidth) clearSelection();
  }

  const automation = missingAsked
    ? undefined
    : pickLibraryItem({ selected, keyOf: row => row.id, all: automations, visible, installed: allInstalled });

  const draftRows = unsaved.length > 0
    ? unsaved.map(row => <AutomationDraftRow key={row.id} row={row} automations={automations}
      onContinue={setEditing} onDrop={item => dropping.ask(item)} />)
    : undefined;
  const missingView = missingAsked && <MissingAutomationView
    id={missingAsked}
    showBack={automations.length > 0 || unsaved.length > 0}
    onBack={clearSelection}
  />;
  const inDetail = Boolean(missingAsked) || (automation !== undefined && automation.id === selected);
  const detailVisible = tab === 'local' && !draft && !missingAsked && !pendingList && (inDetail || Boolean(wide));

  return <main ref={page} className="agents-page" aria-label="自动化">
    {draft ? <div className="agents-content agents-content-editor">
      <AutomationEditor key={draft.id} {...editorHost} automation={edited} draft={draft} change={change} reload={reload}
        latestDraft={() => latestDraft(draft.id)} onSaved={result => saved(edited, result)}
        onDrop={() => dropping.ask(draft)} onRestart={writesDone => restarting.ask({ ...draft, writesDone })} onBack={leaveEditor} />
    </div> : <div className="agents-content">
      <header className="agents-head">
        <h1>自动化</h1>
        {loaded && !error && <Button kind="primary" busy={opening.busy} onClick={() => edit()}>新建自动化</Button>}
      </header>
      <ShareScopeTabs tab={tab} localCount={automations.length} shares={shares} onChange={switchTab} />
      {tab === 'hub' ? <SharedPage kind="automation" shares={shares} localItems={automations}
        onOpenSettings={() => onOpenHubs?.()} onInstalled={() => reload()}
        onGoLocal={id => {
          switchTab('local');
          setInstalledFolded(false);
          selectRow(id);
        }}
        renderContent={content => <AutomationSharePreview content={content} />} /> : <>
        {opening.error && <ErrorDetail className="desktop-form-error">{opening.error}</ErrorDetail>}
        {error && <div className="agents-error">
          <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
          <Button onClick={reload}>重试</Button>
        </div>}
        {!loaded && !error && <p className="agents-empty" role="status">正在读取自动化…</p>}
        {loaded && !error && automations.length === 0 && !unsaved.length && (missingView || <EmptyAutomations />)}
        {(automations.length > 0 || unsaved.length > 0) && <div className="agents-layout" data-detail={inDetail ? '' : undefined}>
          <LibraryList ariaLabel="自动化列表"
            intro={<p className="agents-note">主机按计划运行 TypeScript 脚本，可发出事件交由智能体处理。</p>}
            searchLabel="搜索自动化" query={query} onQuery={setQuery} searchIcon={<Icon name="search" />}
            drafts={draftRows} installed={installed} custom={custom} folded={installedFolded}
            onToggleFold={() => setInstalledFolded(!installedFolded)}
            renderRow={row => <AutomationRow key={row.id} row={row} selected={row === automation} shares={shares}
              editing={savedEditing.get(row.id)} onSelect={selectRow} onOpenEditing={setEditing} />}
            emptyCustom="暂无自定义自动化任务，点击右上角「新建自动化」创建。" emptySearch="没有匹配的自动化任务。" />
          {missingView || (automation && <AutomationDetail key={automation.id} automation={automation}
            draft={drafts.find(row => row.id === automation.id)} writing={writingIds.has(automation.id)}
            writeRev={writeRevs[automation.id] ?? 0} detailVisible={detailVisible} shares={shares}
            agentNames={agentNames} activeListeners={activeListeners} opening={opening.busy} change={change}
            onReload={reload} onSeenFailure={markSeenFailure} onEdit={() => edit(automation.id)}
            onDelete={() => deleting.ask(automation)} onBack={clearSelection} onOpenSession={onOpenSession} />)}
        </div>}
      </>}
    </div>}
    <AutomationConfirmDialogs automations={automations} drafts={drafts} shares={shares}
      deleting={deleting} dropping={dropping} restarting={restarting} change={change}
      onDeleted={clearSelection} onDropped={id => { if (editing === id) setEditing(undefined); }} onRestarted={edit} />
  </main>;
}
