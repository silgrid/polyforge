import { useEffect, useRef, useState } from 'react';
import {
  LANE_AGENT_FILE,
  errorText,
  type AgentTextChange,
  type LaneClient,
  type LaneCopySummary,
  type LaneEntry,
  type LaneRead,
  type LaneVersionContentView,
  type LaneVersionView,
  type ShareHubStatus,
  type ShareRow,
} from '@polyforge/contract';
import { contentDiff, isTicketLane, laneBody, laneVersionName, runText, shortHash, workflowChanges } from '../index.ts';
import {
  budgetText,
  dateMinute,
  failedText,
  isLaneBuiltin,
  publishableHubs,
  shareAuthor,
  shareHistoryNote,
  type SharesState,
} from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, SafeSessionMarkdown, TextDiff, useShareVersionDialogs } from '@polyforge/ui/kit/components';
import { LaneFileList } from './lane-files.tsx';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { LaneVersionsState } from './workflow-detail.tsx';
import type { OwnSettings } from './workflow-projects.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';

type ContentState = { loading?: true; content?: LaneVersionContentView; error?: string };
const OFFICIAL = 'official';

function WorkflowVersionContent({
  label,
  content,
  settings,
  ticket,
}: {
  label: string;
  content: LaneVersionContentView;
  settings: OwnSettings;
  ticket: boolean;
}) {
  return <section className="wf-history-body wf-version-content" aria-label="版本内容">
    <h3>版本 {label} 内容 {content.savedAt && <small className="wf-muted">{content.savedAt.slice(0, 10)}</small>}</h3>
    <p className="wf-summary">{content.header.summary}</p>
    {content.header.steps.length > 0 && <ol className="wf-version-steps">{content.header.steps.map(step => {
      const backText = step.back?.length ? ` · ${ticket ? '返工到' : '退回到'} ${step.back.join('、')}` : '';
      const budget = budgetText(step.budget);
      return <li key={step.id}><code>{step.id}</code> · {runText(step)}{budget ? ` · ${budget}` : ''}{backText}</li>;
    })}</ol>}
    <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(content.files)} /></div>
    <LaneFileList files={content.files} />
    <WorkflowAgent md={content.files[LANE_AGENT_FILE]} settings={settings} ticket={ticket} />
  </section>;
}

function WorkflowVersionRow({
  entry,
  version,
  label,
  hasOfficial,
  hasCurrent,
  readOnly,
  usingVersion,
  starting,
  copiesLoading,
  shares,
  onChoose,
  onUse,
  onStartFrom,
  onPublish,
  onWithdraw,
}: {
  entry: LaneEntry;
  version: LaneVersionView;
  label: string;
  hasOfficial: boolean;
  hasCurrent: boolean;
  readOnly: boolean;
  usingVersion: string;
  starting: string;
  copiesLoading: boolean;
  shares?: SharesState;
  onChoose: (label: string, mode: 'view' | 'diff' | 'official-diff') => void;
  onUse: (version: string) => void;
  onStartFrom: (version: LaneVersionView) => void;
  onPublish: (target: { version: string; label: string; hubs: ShareHubStatus[] }) => void;
  onWithdraw: (rows: ShareRow[]) => void;
}) {
  const shareInfo = shares ? publishableHubs(shares.readyHubs, version.shared, entry.name, shares.rows, 'workflow') : undefined;
  const online = shareInfo?.online ?? [];
  const available = shareInfo?.available ?? [];

  return <li className="wf-version-row" data-version={version.label}>
    <div className="wf-version-main">
      <strong title={version.hash}>{label}</strong>
      {version.current && <span className="pf-tag" data-tone="blue">当前版本</span>}
      {online.length > 0 && <span className="pf-tag" data-tone="green">已公开</span>}
      <span className="wf-item-meta">
        {version.savedAt.slice(0, 10)} · <code>{shortHash(version.hash)}</code>
        {online.length > 0 && ` · 已公开到 ${online.map(row => row.hub).join('、')}`}
      </span>
    </div>
    <div className="wf-version-actions">
      <Button kind="plain" size="small" onClick={() => onChoose(version.label, 'view')}>查看内容</Button>
      {hasOfficial
        ? <Button kind="plain" size="small" onClick={() => onChoose(version.label, 'official-diff')}>
          {entry.origin ? '对照原版' : '和官方对照'}
        </Button>
        : <Button kind="plain" size="small" disabled={!hasCurrent} title={!hasCurrent ? '当前版本内容尚未读取' : undefined}
          onClick={() => onChoose(version.label, 'diff')}>与当前对比</Button>}
      {!readOnly && !version.current && <Button size="small" busy={usingVersion === version.label} disabled={!!usingVersion}
        onClick={() => onUse(version.label)}>用这个版本</Button>}
      {!readOnly && <Button size="small" busy={starting === version.label} disabled={!!starting || copiesLoading}
        title={copiesLoading ? '正在核对未保存的改动…' : undefined}
        onClick={() => onStartFrom(version)}>以此版本开始编辑</Button>}
      {available.length > 0 && <Button
        size="small"
        onClick={() => onPublish({ version: version.label, label, hubs: available })}
      >公开</Button>}
      {online.length > 0 && <Button size="small" kind="danger-outline" onClick={() => onWithdraw(online)}>取消公开</Button>}
    </div>
  </li>;
}

function WorkflowCompareDialog({
  title,
  before,
  after,
  loading,
  loadingText,
  error,
  changes,
  actionError,
  canUse,
  busy,
  usingBusy,
  onRetry,
  onUse,
  onClose,
}: {
  title: string;
  before: string;
  after: string;
  loading: boolean;
  loadingText: string;
  error?: string;
  changes?: readonly AgentTextChange[];
  actionError?: string;
  canUse: boolean;
  busy: boolean;
  usingBusy: boolean;
  onRetry: () => void;
  onUse: () => void;
  onClose: () => void;
}) {
  return <Dialog
    size="large"
    className="agents-diff-dialog"
    title={title}
    onClose={() => {
      if (!busy) onClose();
    }}
    footer={<>
      <Button disabled={busy} onClick={onClose}>关闭</Button>
      {canUse && <Button kind="primary" busy={usingBusy} disabled={busy} onClick={onUse}>用这个版本</Button>}
    </>}
  >
    {loading ? <p className="agents-empty" role="status">{loadingText}</p>
      : error ? <div className="agents-error" role="alert">
        <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
        <Button size="small" onClick={onRetry}>重试</Button>
      </div>
        : changes ? <TextDiff before={before} after={after} changes={changes} />
          : null}
    {actionError && <ErrorDetail className="desktop-form-error">{actionError}</ErrorDetail>}
  </Dialog>;
}

type WorkflowHistoryProps = {
  client: LaneClient;
  entry: LaneEntry;
  current?: LaneRead;
  versions: LaneVersionsState;
  onReloadVersions: () => void;
  copies: readonly LaneCopySummary[];
  copiesLoading: boolean;
  copiesUnknown: boolean;
  readOnly: boolean;
  settings: OwnSettings;
  shares?: SharesState;
  onEditCopy: (place: WorkflowEditorPlace) => void;
  usingVersion: string;
  onUseVersion: (version?: string, onError?: (text: string) => void) => Promise<void> | void;
  onShareChanged?: () => void;
};

function WorkflowOfficialRow({
  title,
  meta,
  usingOfficial,
  readOnly,
  usingVersion,
  onView,
  onUse,
}: {
  title: string;
  meta: string;
  usingOfficial: boolean;
  readOnly: boolean;
  usingVersion: string;
  onView: () => void;
  onUse: () => void;
}) {
  return <li className="wf-version-row" data-version={OFFICIAL}>
    <div className="wf-version-main">
      <strong>{title}</strong>
      {usingOfficial && <span className="pf-tag" data-tone="blue">当前版本</span>}
      <span className="wf-item-meta">{meta}</span>
    </div>
    <div className="wf-version-actions">
      <Button kind="plain" size="small" onClick={onView}>查看内容</Button>
      {!readOnly && !usingOfficial && <Button size="small" busy={usingVersion === OFFICIAL} disabled={!!usingVersion}
        onClick={onUse}>用这个版本</Button>}
    </div>
  </li>;
}

function WorkflowStartFromConfirmDialog({
  label,
  busy,
  onCancel,
  onConfirm,
}: {
  label: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return <Dialog
    size="small"
    onClose={onCancel}
    title={`从版本 ${label} 开始编辑？`}
    footer={<>
      <Button onClick={onCancel} disabled={busy}>取消</Button>
      <Button kind="primary" busy={busy} onClick={onConfirm}>覆盖并开始编辑</Button>
    </>}
  >
    <p>当前有未保存的编辑副本改动；以此版本开始编辑会覆盖副本里尚未保存的改动。</p>
  </Dialog>;
}

function buildCompareView(input: {
  selected: { label: string; mode: 'diff' | 'official-diff' };
  entry: LaneEntry;
  current?: LaneRead;
  state?: ContentState;
  officialState?: ContentState;
  officialTitle: string;
  displayLabel: (label: string) => string;
}) {
  const { selected, entry, current, state, officialState, officialTitle, displayLabel } = input;
  const versionContent = state?.content;
  const currentDiff = current ? contentDiff(current) : undefined;
  const versionTicket = versionContent ? isTicketLane(versionContent.header) : Boolean(entry.ticketOnly);
  const labelText = displayLabel(selected.label);
  const currentLabel = current?.versionLabel ? `当前版本 ${displayLabel(current.versionLabel)}` : '当前版本';
  const isOfficial = selected.mode === 'official-diff';
  const changes = !isOfficial && versionContent && currentDiff
    ? workflowChanges(contentDiff(versionContent), currentDiff, versionTicket || isTicketLane(currentDiff.header, entry.ticketOnly))
    : isOfficial && versionContent && officialState?.content
      ? workflowChanges(contentDiff(officialState.content), contentDiff(versionContent))
      : undefined;
  const rawError = state?.error ?? officialState?.error;
  return {
    title: isOfficial ? `${labelText} ${entry.origin ? `对照 ${officialTitle}` : '和官方对照'}` : `${labelText} 与当前对比`,
    before: isOfficial ? officialTitle : labelText,
    after: isOfficial ? labelText : currentLabel,
    loading: Boolean(state?.loading || officialState?.loading),
    loadingText: `正在读取版本 ${labelText}…`,
    error: rawError ? `版本 ${labelText} 读取失败：${rawError}` : undefined,
    changes,
  };
}

export function WorkflowHistory(props: WorkflowHistoryProps) {
  const {
    client, entry, current, versions, onReloadVersions, copies, copiesLoading, copiesUnknown,
    readOnly, settings, shares, onEditCopy, usingVersion, onUseVersion, onShareChanged,
  } = props;
  const [selected, setSelected] = useState<{ label: string; mode: 'view' | 'diff' | 'official-diff' }>();
  const [loaded, setLoaded] = useState<Record<string, ContentState>>({});
  const [confirming, setConfirming] = useState<LaneVersionView>();
  const [starting, setStarting] = useState('');
  const [actionError, setActionError] = useState('');
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);
  useEffect(() => {
    setSelected(undefined);
    setLoaded({});
    setActionError('');
    setConfirming(undefined);
  }, [client, entry.name]);

  const shareDialogs = useShareVersionDialogs(shares, entry.name, entry.name, () => {
    onReloadVersions();
    onShareChanged?.();
  });
  const builtin = isLaneBuiltin(entry);
  const hasOfficial = builtin || Boolean(entry.origin);
  const rows = [...versions.rows].reverse();
  const usingOfficial = entry.builtin === true || (Boolean(entry.origin) && !rows.some(row => row.current));
  const officialTitle = entry.origin ? `AIHub ${entry.origin.version}` : '官方';
  const officialMeta = entry.origin ? `${dateMinute(entry.origin.at)} ${shareAuthor(entry.origin, shares)}公开` : '随主机更新';
  const displayLabel = (label: string) => (label === OFFICIAL ? officialTitle : laneVersionName(hasOfficial, label));

  async function loadVersion(label: string, force = false) {
    if (!force && (loaded[label]?.content || loaded[label]?.loading)) return;
    setLoaded(previous => ({ ...previous, [label]: { loading: true } }));
    try {
      const content = await client.versionContent(entry.name, label);
      if (alive.current) setLoaded(previous => ({ ...previous, [label]: { content } }));
    } catch (error) {
      if (alive.current) setLoaded(previous => ({ ...previous, [label]: { error: errorText(error) } }));
    }
  }

  function choose(label: string, mode: 'view' | 'diff' | 'official-diff') {
    setActionError('');
    setSelected({ label, mode });
    void loadVersion(label);
    if (mode === 'official-diff') void loadVersion(OFFICIAL);
  }

  const copy = entry.id ? copies.find(item => item.id === entry.id) : undefined;
  const unsaved = entry.pending === true
    || copiesUnknown
    || (!!copy && (copy.hash === undefined || copy.hash !== copy.baseHash || (copy.errors?.length ?? 0) > 0));

  async function startFrom(version: LaneVersionView) {
    if (starting) return;
    setStarting(version.label);
    setActionError('');
    try {
      const opened = await client.startFromVersion(entry.name, version.label);
      if (alive.current) {
        const label = opened.name ?? opened.lastSavedName ?? entry.name;
        onEditCopy({ copyId: opened.id, title: `编辑「${label}」`, lastSavedName: opened.lastSavedName ?? entry.name });
      }
    } catch (error) {
      if (alive.current) setActionError(failedText('无法以此版本开始编辑', error));
    } finally {
      if (alive.current) setStarting('');
    }
  }

  function askStartFrom(version: LaneVersionView) {
    if (unsaved) {
      setConfirming(version);
      setActionError('');
      return;
    }
    void startFrom(version);
  }

  async function useVersion(label?: string, closeOnDone = false) {
    setActionError('');
    let failed = false;
    await onUseVersion(label, message => {
      failed = true;
      setActionError(message);
    });
    if (closeOnDone && !failed && alive.current) setSelected(undefined);
  }

  const state = selected ? loaded[selected.label] : undefined;
  const officialState = selected?.mode === 'official-diff' ? loaded[OFFICIAL] : undefined;
  const versionContent = state?.content;
  const versionTicket = versionContent ? isTicketLane(versionContent.header) : Boolean(entry.ticketOnly);
  const comparing = selected?.mode === 'diff' || selected?.mode === 'official-diff';
  const compareView = selected && selected.mode !== 'view'
    ? buildCompareView({
      selected: { label: selected.label, mode: selected.mode }, entry, current, state, officialState, officialTitle, displayLabel,
    })
    : undefined;
  const selectedRow = selected ? rows.find(row => row.label === selected.label) : undefined;
  const totalCount = rows.length + (hasOfficial ? 1 : 0);
  const historyNote = totalCount > 1
    ? `新任务默认使用当前版本，运行中的不受影响。${shareHistoryNote}`
    : totalCount === 1 ? shareHistoryNote : undefined;

  return <section className="wf-history" aria-label="历史版本">
    <header><h2>历史版本</h2></header>
    {versions.error ? <div className="wf-history-body wf-detail-error">
      <ErrorDetail>{`历史版本读取失败：${versions.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={onReloadVersions}>重试</Button></div>
    </div> : versions.loading && !rows.length && !hasOfficial ? <p className="wf-history-body wf-muted" role="status">正在读取历史版本…</p>
      : !totalCount ? <p className="wf-history-body wf-muted">暂无历史版本：保存有内容的变更后会在这里列出。</p>
        : <ol className="wf-versions">
          {hasOfficial && <WorkflowOfficialRow
            title={officialTitle}
            meta={officialMeta}
            usingOfficial={usingOfficial}
            readOnly={readOnly}
            usingVersion={usingVersion}
            onView={() => choose(OFFICIAL, 'view')}
            onUse={() => void useVersion()}
          />}
          {rows.map(version => <WorkflowVersionRow
            key={version.label}
            entry={entry}
            version={version}
            label={displayLabel(version.label)}
            hasOfficial={hasOfficial}
            hasCurrent={Boolean(current)}
            readOnly={readOnly}
            usingVersion={usingVersion}
            starting={starting}
            copiesLoading={copiesLoading}
            shares={shares}
            onChoose={choose}
            onUse={label => void useVersion(label)}
            onStartFrom={askStartFrom}
            onPublish={shareDialogs.openPublish}
            onWithdraw={shareDialogs.openWithdraw}
          />)}
        </ol>}
    {historyNote && <p className="wf-history-note">{historyNote}</p>}
    {actionError && !comparing && <p className="wf-history-body wf-error" role="alert">{actionError}</p>}
    {selected?.mode === 'view' && state?.loading && <p className="wf-history-body wf-muted" role="status">正在读取版本 {displayLabel(selected.label)}…</p>}
    {selected?.mode === 'view' && state?.error && <div className="wf-history-body wf-detail-error">
      <ErrorDetail>{`版本 ${displayLabel(selected.label)} 读取失败：${state.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => void loadVersion(selected.label, true)}>重试</Button></div>
    </div>}
    {selected?.mode === 'view' && versionContent && <WorkflowVersionContent
      label={displayLabel(selected.label)}
      content={versionContent}
      settings={settings}
      ticket={versionTicket}
    />}
    {compareView && selected && <WorkflowCompareDialog
      {...compareView}
      actionError={actionError}
      canUse={!readOnly && Boolean(selectedRow && !selectedRow.current)}
      busy={Boolean(usingVersion)}
      usingBusy={usingVersion === selected.label}
      onRetry={() => {
        if (state?.error) void loadVersion(selected.label, true);
        if (officialState?.error) void loadVersion(OFFICIAL, true);
      }}
      onUse={() => void useVersion(selected.label, true)}
      onClose={() => setSelected(undefined)}
    />}
    {confirming && <WorkflowStartFromConfirmDialog
      label={displayLabel(confirming.label)}
      busy={Boolean(starting)}
      onCancel={() => setConfirming(undefined)}
      onConfirm={() => {
        const version = confirming;
        setConfirming(undefined);
        void startFrom(version);
      }}
    />}
    {shareDialogs.dialogs}
  </section>;
}
