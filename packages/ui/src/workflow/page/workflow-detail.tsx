import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { LANE_AGENT_FILE, TICKET_LANE_FIELDS, errorText, hasNews, onlineMark, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneFiles, type LaneHeader, type LaneRead, type LaneStep, type LaneTrial, type LaneVersionView } from '@polyforge/contract';
import { parseHeader } from '@polyforge/workflow/model';
import { LaneGraph, TrialResult, briefFiles, contentDiff, isTicketLane, laneBody, laneVersionName, runText, shortHash, stepBriefNote, useTrial, workflowChanges } from '../index.ts';
import { budgetText, failedText, hasOnlineShare, isInstalledVersion, isLaneBuiltin, isLaneModified, libraryTags, readShareContent, shareAuthor, usePhone, useScopedRead, type SharesState } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, ErrorDetail, LibraryHead, NewsCompareDialog, SafeSessionMarkdown, ShareNewsNotice, TextDiff, toast, useAction, useConfirmAction, useShareNewsActions } from '@polyforge/ui/kit/components';
import { WorkflowHistory } from './workflow-history.tsx';
import { LaneFileList } from './lane-files.tsx';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';
import { RunHistory, StartRun, type RunsPort } from './workflow-runs.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';

export type DetailState = { loading: boolean; read?: LaneRead; error?: string };
export type LaneVersionsState = { loading: boolean; rows: LaneVersionView[]; error?: string };

function owesText(step: LaneStep) {
  if (!step.owes?.length) return '—';
  return step.owes.map(item => typeof item === 'string' ? item
    : 'file' in item ? `file:${item.file}` : 'evidence' in item ? `evidence:${item.evidence}` : `handoff:${item.handoff}`).join('、');
}
function Props({ header, ticket }: { header: LaneHeader; ticket: boolean }) {
  const keys = Object.keys(header.params ?? {});
  const parts = ticket ? [
    `最多返工 ${header.max_rework ?? 2} 次`,
    header.acceptance === 'none' ? '不需要验收' : '需要验收',
    header.exclusive ? '同项目同时仅执行一张工单' : '同项目可同时执行多张工单',
    ...(header.branch ? [`子工单分支 ${header.branch}`] : []),
    ...(header.fits?.conf_paths ? [`只用于 ${header.fits.conf_paths} 声明的路径`] : []),
    ...(keys.length ? [`可调参数：${keys.join('、')}`] : []),
  ] : [
    `最多退回 ${header.max_rework ?? 2} 次`,
    header.exclusive ? '同一工作空间同时仅执行一个' : '同一工作空间可同时执行多个',
    ...(keys.length ? [`可调参数：${keys.join('、')}`] : []),
  ];
  return <p className="wf-rules">{parts.join(' · ')}</p>;
}

function StepsTable({ steps, ticket }: { steps: readonly LaneStep[]; ticket: boolean }) {
  return <section aria-label="步骤详情">
    <h2>步骤详情</h2>
    <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
      <table className="wf-steps">
        <thead><tr>
          <th scope="col" className="wf-step-short">#</th>
          <th scope="col" className="wf-step-short">编号</th>
          <th scope="col" className="wf-step-short">执行类型</th>
          <th scope="col" className="wf-step-short">时限</th>
          <th scope="col" className="wf-step-short">{ticket ? '返工到' : '退回到'}</th>
          <th scope="col" className="wf-step-wide">交付要求</th>
        </tr></thead>
        <tbody>{steps.map((step, index) => {
          const note = stepBriefNote(step);
          return <tr key={`${index}-${step.id}`}>
            <td className="wf-step-short">{index + 1}</td>
            <td className="wf-step-short"><code>{step.id}</code></td>
            <td className="wf-step-short">{runText(step)}{note ? ` · ${note}` : ''}</td>
            <td className="wf-step-short">{budgetText(step.budget) || '主机默认'}</td>
            <td className="wf-step-short">{step.back?.join('、') || '—'}</td>
            <td className="wf-step-wide">{owesText(step)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </section>;
}

function FilesSections({ files }: { files: LaneFiles }) {
  return <>
    <section aria-label="工作流说明">
      <details className="wf-brief">
        <summary className="pf-disclosure">正文</summary>
        <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(files)}/></div>
      </details>
    </section>
    {Object.keys(briefFiles(files)).length > 0 && <section aria-label="步骤说明">
      <h2>说明文件</h2>
      <LaneFileList files={files} />
    </section>}
  </>;
}

export function WorkflowSharePreview({ files, settings }: { files: LaneFiles; settings: OwnSettings }) {
  let header: LaneHeader;
  try {
    header = parseHeader(files['LANE.md'] ?? '', undefined, TICKET_LANE_FIELDS);
  } catch (caught) {
    return <ErrorDetail className="desktop-form-error">{`无法解析工作流：${errorText(caught)}`}</ErrorDetail>;
  }
  const ticket = isTicketLane(header);
  const backLabel = ticket ? '返工' : '退回';
  return <div className="share-preview-stack">
    {header.summary && <p className="wf-summary">{header.summary}</p>}
    <section className="wf-dag" aria-label={`${header.lane} 步骤图`}>
      <h2>执行流程 <small>实线 → 前进，虚线框条件步骤，橙色虚线 ↶ {backLabel}</small></h2>
      <LaneGraph steps={header.steps} pipelines={header.pipelines} backLabel={backLabel}/>
    </section>
    <Props header={header} ticket={ticket}/>
    <StepsTable steps={header.steps} ticket={ticket} />
    <FilesSections files={files} />
    <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} ticket={ticket} />
  </div>;
}

type DiffCompareState = {
  loading: boolean;
  base?: { header: LaneHeader; files: LaneFiles };
  incoming?: { header: LaneHeader; files: LaneFiles };
  error?: string;
};

function WorkflowNewsDialog({
  mode,
  entry,
  detailRead,
  label,
  usingInstalledOfficial,
  shareNews,
  compare,
  readOnly,
  anyVersionBusy,
  versionAction,
  shareActions,
  onRetry,
  onKeepMine,
  onUseOfficial,
  onClose,
}: {
  mode: 'official' | 'share';
  entry: LaneEntry;
  detailRead?: LaneRead;
  label: string;
  usingInstalledOfficial: boolean;
  shareNews?: ReturnType<typeof hasNews>;
  compare: DiffCompareState;
  readOnly: boolean;
  anyVersionBusy: boolean;
  versionAction: ReturnType<typeof useAction>;
  shareActions: ReturnType<typeof useShareNewsActions>;
  onRetry: () => void;
  onKeepMine: () => void;
  onUseOfficial: () => void;
  onClose: () => void;
}) {
  const upstreamChanges = compare.base && compare.incoming
    ? workflowChanges(contentDiff(compare.base), contentDiff(compare.incoming))
    : undefined;
  const mineChanges = compare.incoming && detailRead
    ? workflowChanges(
      contentDiff(compare.incoming),
      contentDiff(detailRead),
      isTicketLane(compare.incoming.header) || isTicketLane(detailRead.header, entry.ticketOnly),
    )
    : undefined;
  const upstreamBefore = mode === 'share' && entry.origin ? `已安装的 ${entry.origin.version}` : '旧版官方';
  const upstreamAfter = mode === 'share' && shareNews ? `新版本 ${shareNews.version}` : '新版官方';
  const mineBefore = mode === 'share' && shareNews ? `新版本 ${shareNews.version}` : '新版官方';

  return <NewsCompareDialog
    title={mode === 'official' ? `「${entry.name}」官方有更新` : `「${entry.name}」有新版本`}
    upstreamLabel={mode === 'official' ? '官方改了什么' : '新版本改了什么'}
    busy={anyVersionBusy}
    loading={compare.loading}
    loadingText={mode === 'official' ? '正在读取官方版本…' : '正在读取新版本对比…'}
    loadError={compare.error}
    onRetry={onRetry}
    onClose={onClose}
    footer={mode === 'share' ? shareActions.footer : readOnly ? <Button onClick={onClose}>关闭</Button> : <>
      <Button disabled={anyVersionBusy} busy={versionAction.isBusy('keep')} onClick={onKeepMine}>继续用我的</Button>
      <Button kind="primary" disabled={anyVersionBusy} busy={versionAction.isBusy('official')} onClick={onUseOfficial}>改用官方</Button>
    </>}
    error={mode === 'share'
      ? shareActions.error
      : versionAction.error && <ErrorDetail className="desktop-form-error">{versionAction.error}</ErrorDetail>}
    upstream={upstreamChanges && <TextDiff before={upstreamBefore} after={upstreamAfter} changes={upstreamChanges} />}
    mine={mode === 'official' || !usingInstalledOfficial
      ? (mineChanges ? <TextDiff before={mineBefore} after={label} changes={mineChanges} /> : null)
      : undefined}
  />;
}

type DetailProps = {
  entry: LaneEntry; detail: DetailState; readOnly: boolean; canAnalyze: boolean; analyzeNote?: string; showBack: boolean;
  client: LaneClient; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  onEditCopy: (place: WorkflowEditorPlace) => void;
  onBack: () => void; onRetry: () => void; onReloadList: () => void;
  onAnalyze: () => void; onAskTrial?: (trial: LaneTrial) => void; onEdit?: () => void; onClone?: () => void;
  onDelete: (target: LaneEntry) => Promise<void>;
  settings: OwnSettings; projects: ReactNode; runs?: RunsPort; shares?: SharesState;
};

function useWorkflowVersions({ client, entry, showHistory, shareNews, shares, onReloadList }: {
  client: LaneClient; entry: LaneEntry; showHistory: boolean; shareNews?: ReturnType<typeof hasNews>;
  shares?: SharesState; onReloadList: () => void;
}) {
  const [newsMode, setNewsMode] = useState<'official' | 'share'>();
  const [compare, setCompare] = useState<DiffCompareState>({ loading: false });
  const versionAction = useAction();

  useEffect(() => {
    setNewsMode(undefined);
    setCompare({ loading: false });
    versionAction.clearError();
  }, [entry.name]);

  const builtin = isLaneBuiltin(entry);
  const shareRows = shares?.rows ?? [];
  const readVersions = useCallback(() => client.versions(entry.name), [client, entry.name]);
  const versionsRead = useScopedRead(entry.name, showHistory, readVersions, errorText);
  const versionSig = [
    entry.hash ?? '',
    entry.versionLabel ?? '',
    entry.builtin ? '1' : '0',
    entry.customized ? '1' : '0',
    entry.news ? '1' : '0',
    entry.origin?.version ?? '',
    entry.origin?.hash ?? '',
    entry.shared?.length ?? 0,
  ].join('\0');
  const lastVersion = useRef<{ name: string; sig: string } | undefined>(undefined);
  useEffect(() => {
    if (!showHistory) return;
    if (lastVersion.current?.name === entry.name && lastVersion.current.sig !== versionSig) {
      versionsRead.refresh();
    }
    lastVersion.current = { name: entry.name, sig: versionSig };
  }, [showHistory, entry.name, versionSig, versionsRead.refresh]);

  const versions: LaneVersionsState = {
    loading: versionsRead.loading,
    rows: versionsRead.current?.data ?? [],
    error: versionsRead.current?.failure,
  };
  const currentVersion = versions.rows.find(row => row.current);
  const currentPublished = onlineMark('workflow', currentVersion?.shared, entry.name, shareRows).length > 0;
  const shareActions = useShareNewsActions(shares, entry.name, shareNews, () => {
    setNewsMode(undefined);
    onReloadList();
  });
  const anyVersionBusy = versionAction.busy || shareActions.action.busy;

  async function loadCompare(mode: 'official' | 'share') {
    setCompare({ loading: true });
    try {
      if (mode === 'official') {
        const [base, incoming] = await Promise.all([
          client.versionContent(entry.name, 'seen'),
          client.versionContent(entry.name, 'official'),
        ]);
        setCompare({ loading: false, base, incoming });
      } else if (shareNews) {
        const [base, fetched] = await Promise.all([
          client.versionContent(entry.name, 'official'),
          readShareContent({ kind: 'workflow', hub: shareNews.hub, user: shareNews.user_id, item: shareNews.item, as: entry.name }),
        ]);
        const incomingFiles = fetched.compare?.files ?? fetched.content.files;
        const incomingHeader = parseHeader(incomingFiles['LANE.md'] ?? '', undefined, TICKET_LANE_FIELDS);
        setCompare({ loading: false, base, incoming: { header: incomingHeader, files: incomingFiles } });
      }
    } catch (caught) {
      setCompare({ loading: false, error: errorText(caught) });
    }
  }

  function openCompare(mode: 'official' | 'share') {
    if (mode === 'share' && !shareNews) return;
    versionAction.clearError();
    shareActions.action.clearError();
    setNewsMode(mode);
    void loadCompare(mode);
  }

  async function useVersion(version?: string, onError?: (text: string) => void) {
    if (anyVersionBusy) return;
    await versionAction.run(async () => {
      try {
        await client.useVersion(entry.name, version);
      } catch (caught) {
        const message = failedText('切换版本失败', caught);
        if (onError) {
          onError(message);
          return;
        }
        throw new Error(message);
      }
      setNewsMode(undefined);
      const officialName = entry.origin ? `AIHub ${entry.origin.version}` : '官方';
      toast(version
        ? `现在用的是${builtin || entry.origin ? '' : ' '}${laneVersionName(builtin || Boolean(entry.origin), version)}。`
        : `现在用的是${entry.origin ? ' ' : ''}${officialName}。你改的都在「历史版本」里。`);
      onReloadList();
    }, { key: version ?? 'official' });
  }

  function keepMine() {
    if (anyVersionBusy) return;
    void versionAction.run(async () => {
      await client.keepMine(entry.name);
      setNewsMode(undefined);
      toast('继续用你的。官方下次再更新，还会提示。');
      onReloadList();
    }, { key: 'keep' });
  }

  const usingVersion = versionAction.busy
    ? (versionAction.active ?? '')
    : shareActions.action.busy ? 'share' : '';

  return {
    versions, reloadVersions: versionsRead.refresh, currentPublished, newsMode,
    closeNews: () => setNewsMode(undefined), compare, versionAction, shareActions,
    anyVersionBusy, usingVersion, loadCompare, openCompare, useVersion, keepMine,
  };
}

type WorkflowVersions = ReturnType<typeof useWorkflowVersions>;

function WorkflowDetailBody({
  entry, detail, header, files, error, official, readOnly, trial, ticket, backLabel, runs, settings, projects,
  client, copies, copiesLoading, copiesUnknown, shares, versionState, onRetry, onAskTrial, onEditCopy, onReloadList,
}: Pick<DetailProps, 'entry' | 'detail' | 'readOnly' | 'runs' | 'settings' | 'projects' | 'client' | 'copies'
  | 'copiesLoading' | 'copiesUnknown' | 'shares' | 'onRetry' | 'onAskTrial' | 'onEditCopy' | 'onReloadList'> & {
  header?: LaneHeader; files: LaneFiles; error?: string; official: boolean;
  trial: ReturnType<typeof useTrial>; ticket: boolean; backLabel: string; versionState: WorkflowVersions;
}) {
  if (detail.loading && !header) return <p className="wf-muted" role="status">正在读取工作流…</p>;
  if (error || !header) {
    return <div className="wf-detail-error" role="alert">
      <ErrorDetail>{error || '无法读取工作流。'}</ErrorDetail>
      {entry.error && !official && !readOnly && <p className="wf-muted">点击「编辑」，修复后点击「保存」即可恢复。</p>}
      <div className="wf-detail-actions"><Button onClick={onRetry}>重试读取</Button></div>
    </div>;
  }
  return <>
    <p className="wf-summary">{header.summary}</p>
    <TrialResult run={trial.run} onPath={trial.choose} onAsk={onAskTrial} readOnly={readOnly}/>
    <section className="wf-dag" aria-label={`${entry.name} 步骤图`}>
      <h2>执行流程 <small>实线 → 前进，虚线框条件步骤，橙色虚线 ↶ {backLabel}</small></h2>
      <LaneGraph steps={header.steps} pipelines={header.pipelines} trial={trial.row} backLabel={backLabel}/>
    </section>
    {detail.error && <div className="wf-detail-error" role="alert"><ErrorDetail>{detail.error}</ErrorDetail></div>}
    <Props header={header} ticket={ticket}/>
    {runs && !entry.ticketOnly && <RunHistory key={entry.name} {...runs} name={entry.name} />}
    <StepsTable steps={header.steps} ticket={ticket} />
    <FilesSections files={files} />
    <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} ticket={ticket} />
    {projects}
    <WorkflowHistory client={client} entry={entry} current={detail.read} versions={versionState.versions}
      onReloadVersions={versionState.reloadVersions} copies={copies} copiesLoading={copiesLoading}
      copiesUnknown={copiesUnknown} readOnly={readOnly} settings={settings} shares={shares} onEditCopy={onEditCopy}
      usingVersion={versionState.usingVersion} onUseVersion={versionState.useVersion} onShareChanged={onReloadList} />
  </>;
}

export function WorkflowDetail({
  entry, detail, readOnly, canAnalyze, analyzeNote, showBack, client, copies, copiesLoading, copiesUnknown, onEditCopy,
  onBack, onRetry, onReloadList, onAnalyze, onAskTrial, onEdit, onClone, onDelete, settings, projects, runs, shares,
}: DetailProps) {
  const phone = usePhone();
  const deleting = useConfirmAction<LaneEntry>();
  const [deleteConflict, setDeleteConflict] = useState(false);

  const builtin = isLaneBuiltin(entry);
  const official = entry.builtin === true;
  const customized = Boolean(entry.customized);
  const hasOfficialNews = Boolean(entry.news);
  const shareRows = shares?.rows ?? [];
  const shareNews = hasNews('workflow', entry.origin, shareRows, entry.shared);
  const author = entry.origin ? shareAuthor(entry.origin, shares) : undefined;
  const hash = detail.read?.hash;
  const trial = useTrial(hash);
  const rawLabel = (entry.pending ? undefined : entry.versionLabel)
    || detail.read?.versionLabel
    || (entry.hash ? `sha256:${shortHash(entry.hash)}` : '');
  const usingInstalledOfficial = isInstalledVersion(entry.origin, rawLabel);
  const label = usingInstalledOfficial ? rawLabel : laneVersionName(customized || Boolean(entry.origin), rawLabel);
  const header = detail.read?.header;
  const files = detail.read?.files ?? {};
  const error = detail.error ?? entry.error;
  const publishedOnline = hasOnlineShare('workflow', entry.name, entry.shared, shareRows, shares?.error);
  const showHistory = Boolean(!error && header);
  const versionState = useWorkflowVersions({ client, entry, showHistory, shareNews, shares, onReloadList });
  const {
    currentPublished, newsMode, closeNews, compare, versionAction, shareActions,
    anyVersionBusy, loadCompare, openCompare, useVersion, keepMine,
  } = versionState;

  function askDelete() {
    setDeleteConflict(false);
    deleting.ask({ ...entry, hash: entry.hash ?? detail.read?.hash });
  }

  async function confirmDelete(target: LaneEntry) {
    setDeleteConflict(false);
    try {
      await onDelete(target);
    } catch (caught) {
      setDeleteConflict(/冲突|变化|changed|conflict/i.test(errorText(caught)));
      throw caught;
    }
  }

  const tags = libraryTags({
    builtin,
    origin: entry.origin,
    author,
    modified: isLaneModified({ customized, origin: entry.origin, versionLabel: rawLabel, pending: entry.pending }),
    officialNews: hasOfficialNews,
    shareKind: 'workflow',
    shareId: entry.name,
    shared: entry.shared,
    published: currentPublished,
    shareRows,
    statusTags: entry.pending ? [{ label: '待完成保存', tone: 'amber' }] : undefined,
  });
  const versionTag = official || entry.pending ? undefined : label || undefined;
  const useActionControl = runs && header && (entry.ticketOnly
    ? <>
      <span className="wf-need-ticket">需要工单才能执行</span>
      <Button onClick={runs.onQueue}>去工单队列</Button>
    </>
    : <StartRun key={entry.name} {...runs} name={entry.name} params={header.params} />);
  const extraActions = <>
    <Button disabled={!hash} busy={trial.run?.busy}
      onClick={() => { if (hash) trial.start(hash, () => client.trial(entry.name)); }}>试跑</Button>
    <Button disabled={!canAnalyze} title={!canAnalyze ? analyzeNote : undefined} onClick={onAnalyze}>分析</Button>
  </>;
  const ticket = header ? isTicketLane(header, entry.ticketOnly) : Boolean(entry.ticketOnly);
  const backLabel = ticket ? '返工' : '退回';
  const deletePoints = [
    ticket ? '删除后，新工单不能再选它。' : '删除后，不能再开新的运行。',
    ...(publishedOnline ? ['AIHub 上公开的版本仍在，如需取消公开请到「AIHub 公开」。'] : []),
  ];

  return <section className="wf-detail-pane" aria-label="工作流详情">
    <LibraryHead
      title={entry.name}
      tags={tags}
      version={versionTag}
      onBack={onBack}
      showBack={showBack}
      backText={!phone ? '返回列表' : undefined}
      use={useActionControl}
      onEdit={!readOnly ? onEdit : undefined}
      onClone={!readOnly ? onClone : undefined}
      extra={extraActions}
      onDelete={!readOnly && !builtin ? askDelete : undefined}
    />
    {hasOfficialNews && <section className="pf-notice" aria-label="官方有更新">
      <span role="status">官方有更新，你改的没有动。</span>
      <div>
        <Button kind="plain" size="small" disabled={anyVersionBusy} onClick={() => openCompare('official')}>查看改动</Button>
        {!readOnly && <>
          <Button size="small" disabled={anyVersionBusy} busy={versionAction.isBusy('official')}
            onClick={() => void useVersion()}>改用官方</Button>
          <Button size="small" disabled={anyVersionBusy} busy={versionAction.isBusy('keep')} onClick={keepMine}>继续用我的</Button>
        </>}
      </div>
    </section>}
    {shareNews && shares && <ShareNewsNotice news={shareNews} busy={anyVersionBusy} activeAction={shareActions.action.active}
      onCompare={() => openCompare('share')} onAdopt={shareActions.adopt} onKeep={shareActions.keep} />}
    {versionAction.error && newsMode !== 'official' && <ErrorDetail className="desktop-form-error">{versionAction.error}</ErrorDetail>}
    {newsMode !== 'share' && shareActions.error}
    <WorkflowDetailBody entry={entry} detail={detail} header={header} files={files} error={error} official={official}
      readOnly={readOnly} trial={trial} ticket={ticket} backLabel={backLabel} runs={runs} settings={settings}
      projects={projects} client={client} copies={copies} copiesLoading={copiesLoading} copiesUnknown={copiesUnknown}
      shares={shares} versionState={versionState} onRetry={onRetry} onAskTrial={onAskTrial} onEditCopy={onEditCopy}
      onReloadList={onReloadList} />
    {newsMode && (newsMode === 'official' || shareNews) && <WorkflowNewsDialog
      mode={newsMode}
      entry={entry}
      detailRead={detail.read}
      label={label}
      usingInstalledOfficial={usingInstalledOfficial}
      shareNews={shareNews}
      compare={compare}
      readOnly={readOnly}
      anyVersionBusy={anyVersionBusy}
      versionAction={versionAction}
      shareActions={shareActions}
      onRetry={() => void loadCompare(newsMode)}
      onKeepMine={keepMine}
      onUseOfficial={() => void useVersion()}
      onClose={closeNews}
    />}
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name ?? ''}」？`}
      points={deletePoints} confirmLabel="删除" onConfirm={confirmDelete}
      more={deleting.failure && deleteConflict
        ? <Button size="small" onClick={() => {
          deleting.cancel();
          onReloadList();
        }}>重新加载</Button>
        : undefined} />
  </section>;
}
