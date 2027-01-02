import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LANE_AGENT_FILE,
  errorText,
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

function officialCacheKey(entry: LaneEntry): string {
  if (entry.origin) {
    return `${OFFICIAL}\0${entry.origin.hub}\0${entry.origin.user}\0${entry.origin.item}\0${entry.origin.version}\0${entry.origin.hash}`;
  }
  return `${OFFICIAL}\0${entry.builtin ? (entry.hash ?? '') : ''}\0${entry.news ? 'news' : ''}`;
}

function WorkflowVersionContent({
  label, content, settings, ticket,
}: {
  label: string; content: LaneVersionContentView; settings: OwnSettings; ticket: boolean;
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
  entry, version, label, hasOfficial, hasCurrent, readOnly, usingVersion, starting, copiesLoading, shares,
  onChoose, onUse, onStartFrom, onPublish, onWithdraw,
}: {
  entry: LaneEntry; version: LaneVersionView; label: string; hasOfficial: boolean; hasCurrent: boolean;
  readOnly: boolean; usingVersion: string; starting: string; copiesLoading: boolean; shares?: SharesState;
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
  selected, entry, current, state, officialState, officialTitle, displayLabel,
  canUse, usingVersion, actionError, onRetry, onUse, onClose,
}: {
  selected: { label: string; mode: 'diff' | 'official-diff' };
  entry: LaneEntry; current?: LaneRead; state?: ContentState; officialState?: ContentState;
  officialTitle: string; displayLabel: (label: string) => string;
  canUse: boolean; usingVersion: string; actionError?: string;
  onRetry: () => void; onUse: () => void; onClose: () => void;
}) {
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
  const loading = Boolean(state?.loading || officialState?.loading || (!changes && !state?.error && !officialState?.error));
  const rawError = state?.error ?? officialState?.error;
  const busy = Boolean(usingVersion);

  return <Dialog
    size="large"
    className="agents-diff-dialog"
    title={isOfficial ? `${labelText} ${entry.origin ? `对照 ${officialTitle}` : '和官方对照'}` : `${labelText} 与当前对比`}
    onClose={() => { if (!busy) onClose(); }}
    footer={<>
      <Button disabled={busy} onClick={onClose}>关闭</Button>
      {canUse && <Button kind="primary" busy={usingVersion === selected.label} disabled={busy} onClick={onUse}>用这个版本</Button>}
    </>}
  >
    {loading ? <p className="agents-empty" role="status">正在读取版本 {labelText}…</p>
      : rawError ? <div className="agents-error" role="alert">
        <ErrorDetail className="desktop-form-error">{`版本 ${labelText} 读取失败：${rawError}`}</ErrorDetail>
        <Button size="small" onClick={onRetry}>重试</Button>
      </div>
        : changes ? <TextDiff
          before={isOfficial ? officialTitle : labelText}
          after={isOfficial ? labelText : currentLabel}
          changes={changes}
        />
          : null}
    {actionError && <ErrorDetail className="desktop-form-error">{actionError}</ErrorDetail>}
  </Dialog>;
}

type WorkflowHistoryProps = {
  client: LaneClient; entry: LaneEntry; current?: LaneRead; versions: LaneVersionsState;
  onReloadVersions: () => void; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  readOnly: boolean; settings: OwnSettings; shares?: SharesState; onEditCopy: (place: WorkflowEditorPlace) => void;
  usingVersion: string; onUseVersion: (version?: string, onError?: (text: string) => void) => Promise<void> | void;
  onShareChanged?: () => void;
};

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
  const laneNameRef = useRef(entry.name);
  const loadedRef = useRef<Record<string, ContentState>>({});
  laneNameRef.current = entry.name;
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => {
    setSelected(undefined);
    loadedRef.current = {};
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
  const officialKey = officialCacheKey(entry);
  const selectedRow = selected ? rows.find(item => item.label === selected.label) : undefined;
  const selectedKey = selected
    ? (selected.label === OFFICIAL ? officialKey : `${selected.label}\0${selectedRow?.hash ?? ''}`)
    : undefined;
  const needsOfficial = selected?.mode === 'official-diff';

  const loadVersion = useCallback(async (label: string, key: string, force = false) => {
    const existing = loadedRef.current[key];
    if (!force && (existing?.content || existing?.loading)) return;
    const laneName = entry.name;
    loadedRef.current = { ...loadedRef.current, [key]: { loading: true } };
    setLoaded(loadedRef.current);
    try {
      const content = await client.versionContent(laneName, label);
      if (alive.current && laneNameRef.current === laneName) {
        loadedRef.current = { ...loadedRef.current, [key]: { content } };
        setLoaded(loadedRef.current);
      }
    } catch (error) {
      if (alive.current && laneNameRef.current === laneName) {
        loadedRef.current = { ...loadedRef.current, [key]: { error: errorText(error) } };
        setLoaded(loadedRef.current);
      }
    }
  }, [client, entry.name]);

  useEffect(() => {
    if (selected && selectedKey) void loadVersion(selected.label, selectedKey);
  }, [selected?.label, selectedKey, loadVersion]);
  useEffect(() => {
    if (needsOfficial) void loadVersion(OFFICIAL, officialKey);
  }, [needsOfficial, officialKey, loadVersion]);

  function choose(label: string, mode: 'view' | 'diff' | 'official-diff') {
    setActionError('');
    setSelected({ label, mode });
  }

  const copy = entry.id ? copies.find(item => item.id === entry.id) : undefined;
  const unsaved = entry.pending === true || copiesUnknown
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

  const state = selectedKey ? loaded[selectedKey] : undefined;
  const officialState = needsOfficial ? loaded[officialKey] : undefined;
  const versionContent = state?.content;
  const versionTicket = versionContent ? isTicketLane(versionContent.header) : Boolean(entry.ticketOnly);
  const comparing = Boolean(selected && selected.mode !== 'view');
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
          {hasOfficial && <li key={OFFICIAL} className="wf-version-row" data-version={OFFICIAL}>
            <div className="wf-version-main">
              <strong>{officialTitle}</strong>
              {usingOfficial && <span className="pf-tag" data-tone="blue">当前版本</span>}
              <span className="wf-item-meta">{officialMeta}</span>
            </div>
            <div className="wf-version-actions">
              <Button kind="plain" size="small" onClick={() => choose(OFFICIAL, 'view')}>查看内容</Button>
              {!readOnly && !usingOfficial && <Button size="small" busy={usingVersion === OFFICIAL} disabled={!!usingVersion}
                onClick={() => void useVersion()}>用这个版本</Button>}
            </div>
          </li>}
          {rows.map(version => <WorkflowVersionRow key={version.label} entry={entry} version={version}
            label={displayLabel(version.label)} hasOfficial={hasOfficial} hasCurrent={Boolean(current)} readOnly={readOnly}
            usingVersion={usingVersion} starting={starting} copiesLoading={copiesLoading} shares={shares}
            onChoose={choose} onUse={label => void useVersion(label)} onStartFrom={askStartFrom}
            onPublish={shareDialogs.openPublish} onWithdraw={shareDialogs.openWithdraw} />)}
        </ol>}
    {historyNote && <p className="wf-history-note">{historyNote}</p>}
    {actionError && !comparing && <p className="wf-history-body wf-error" role="alert">{actionError}</p>}
    {selected?.mode === 'view' && state?.loading && <p className="wf-history-body wf-muted" role="status">正在读取版本 {displayLabel(selected.label)}…</p>}
    {selected?.mode === 'view' && state?.error && selectedKey && <div className="wf-history-body wf-detail-error">
      <ErrorDetail>{`版本 ${displayLabel(selected.label)} 读取失败：${state.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => void loadVersion(selected.label, selectedKey, true)}>重试</Button></div>
    </div>}
    {selected?.mode === 'view' && versionContent && <WorkflowVersionContent
      label={displayLabel(selected.label)} content={versionContent} settings={settings} ticket={versionTicket} />}
    {selected && selected.mode !== 'view' && selectedKey && <WorkflowCompareDialog
      selected={{ label: selected.label, mode: selected.mode }} entry={entry} current={current}
      state={state} officialState={officialState} officialTitle={officialTitle} displayLabel={displayLabel}
      canUse={!readOnly && Boolean(selectedRow && !selectedRow.current)} usingVersion={usingVersion} actionError={actionError}
      onRetry={() => {
        if (state?.error) void loadVersion(selected.label, selectedKey, true);
        if (officialState?.error) void loadVersion(OFFICIAL, officialKey, true);
      }}
      onUse={() => void useVersion(selected.label, true)} onClose={() => setSelected(undefined)} />}
    {confirming && <Dialog size="small" onClose={() => setConfirming(undefined)} title={`从版本 ${displayLabel(confirming.label)} 开始编辑？`} footer={<>
      <Button onClick={() => setConfirming(undefined)} disabled={!!starting}>取消</Button>
      <Button kind="primary" busy={starting === confirming.label} onClick={() => {
        const version = confirming;
        setConfirming(undefined);
        void startFrom(version);
      }}>覆盖并开始编辑</Button>
    </>}>
      <p>当前有未保存的编辑副本改动；以此版本开始编辑会覆盖副本里尚未保存的改动。</p>
    </Dialog>}
    {shareDialogs.dialogs}
  </section>;
}
