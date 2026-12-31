import { useEffect, useRef, useState } from 'react';
import { LANE_AGENT_FILE, errorText, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneRead, type LaneVersionContentView, type LaneVersionView, type ShareHubStatus, type ShareRow } from '@polyforge/contract';
import { briefFiles, contentDiff, diffContent, isBuiltin, laneBody, laneVersionName, runText, shortHash } from '../index.ts';
import { dateMinute, failedText, publishableHubs, shareAuthor, type SharesState } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, PublishShareDialog, SafeSessionMarkdown, WithdrawShareDialog } from '@polyforge/ui/kit/components';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';

type ContentState = { loading?: true; content?: LaneVersionContentView; error?: string };
type VersionsState = { loading: boolean; rows: LaneVersionView[]; error?: string };
const OFFICIAL = 'official';

export function WorkflowHistory({ client, entry, current, copies, copiesLoading, copiesUnknown, readOnly, settings, shares, onEditCopy, usingVersion, onUseVersion, onShareChanged }: {
  client: LaneClient; entry: LaneEntry; current?: LaneRead; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  readOnly: boolean; settings: OwnSettings; shares?: SharesState; onEditCopy: (place: WorkflowEditorPlace) => void;
  usingVersion: string; onUseVersion: (version?: string, onError?: (text: string) => void) => void; onShareChanged?: () => void;
}) {
  const [tick, setTick] = useState(0);
  const [versions, setVersions] = useState<VersionsState>({ loading: true, rows: [] });
  const [selected, setSelected] = useState<{ label: string; mode: 'view' | 'diff' | 'official-diff' }>();
  const [loaded, setLoaded] = useState<Record<string, ContentState>>({});
  const [confirming, setConfirming] = useState<LaneVersionView>();
  const [publishing, setPublishing] = useState<{ version: string; label: string; hubs: ShareHubStatus[] }>();
  const [withdrawing, setWithdrawing] = useState<ShareRow[]>();
  const [starting, setStarting] = useState('');
  const [actionError, setActionError] = useState('');
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => {
    let active = true;
    setVersions(previous => ({ ...previous, loading: true, error: undefined }));
    (async () => {
      try {
        const rows = await client.versions(entry.name);
        if (active) setVersions({ loading: false, rows });
      } catch (error) {
        if (active) setVersions(previous => ({ ...previous, loading: false, error: errorText(error) }));
      }
    })();
    return () => { active = false; };
  }, [client, entry.name, entry.hash, entry.versionLabel, entry.shared?.length, tick]);

  useEffect(() => { setSelected(undefined); setLoaded({}); setActionError(''); setConfirming(undefined); }, [client, entry.name]);

  const builtin = isBuiltin(entry);
  const hasOfficial = builtin || Boolean(entry.origin);
  const rows = [...versions.rows].reverse();
  const usingOfficial = entry.builtin === true || (Boolean(entry.origin) && !rows.some(row => row.current));
  const officialTitle = entry.origin ? `AIHub ${entry.origin.version}` : '官方';
  const officialMeta = entry.origin
    ? `${dateMinute(entry.origin.at)} ${shareAuthor(entry.origin, shares?.rows ?? [], 'workflow')}公开`
    : '随主机更新';
  const displayLabel = (label: string) => label === OFFICIAL ? officialTitle : laneVersionName(hasOfficial, label);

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
  const unsaved = entry.pending === true || copiesUnknown || (!!copy && (copy.hash === undefined || copy.hash !== copy.baseHash || (copy.errors?.length ?? 0) > 0));

  async function startFrom(version: LaneVersionView) {
    if (starting) return;
    setStarting(version.label); setActionError('');
    try {
      const opened = await client.startFromVersion(entry.name, version.label);
      if (alive.current) onEditCopy({ copyId: opened.id, title: opened.name ?? opened.lastSavedName ?? entry.name });
    } catch (error) {
      if (alive.current) setActionError(failedText('无法以此版本开始编辑', error));
    } finally { if (alive.current) setStarting(''); }
  }

  function askStartFrom(version: LaneVersionView) {
    if (unsaved) { setConfirming(version); setActionError(''); return; }
    void startFrom(version);
  }

  function useVersion(label?: string) {
    setActionError('');
    onUseVersion(label, setActionError);
  }

  const state = selected ? loaded[selected.label] : undefined;
  const officialState = selected?.mode === 'official-diff' ? loaded[OFFICIAL] : undefined;
  const versionContent = state?.content;
  const currentDiff = current ? contentDiff(current) : undefined;
  const lines = selected?.mode === 'diff' && versionContent && currentDiff
    ? diffContent(contentDiff(versionContent), currentDiff)
    : selected?.mode === 'official-diff' && versionContent && officialState?.content
      ? diffContent(contentDiff(officialState.content), contentDiff(versionContent))
      : undefined;
  const briefs = versionContent ? Object.entries(briefFiles(versionContent.files)) : [];
  const totalCount = rows.length + (hasOfficial ? 1 : 0);

  return <section className="wf-history" aria-label="历史版本">
    <header><h2>历史版本</h2></header>
    {versions.error ? <div className="wf-history-body wf-detail-error">
      <ErrorDetail>{`历史版本读取失败：${versions.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => setTick(value => value + 1)}>重试</Button></div>
    </div> : versions.loading && !rows.length && !hasOfficial ? <p className="wf-history-body wf-muted" role="status">正在读取历史版本…</p>
      : !totalCount ? <p className="wf-history-body wf-muted">还没有历史版本：保存有内容的变更后会在这里列出。</p>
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
                onClick={() => useVersion()}>用这个版本</Button>}
            </div>
          </li>}
          {rows.map(version => {
            const shareInfo = shares ? publishableHubs(shares.readyHubs, version.shared, entry.name, shares.rows, 'workflow') : undefined;
            const online = shareInfo?.online ?? [];
            const available = shareInfo?.available ?? [];
            return <li key={version.label} className="wf-version-row" data-version={version.label}>
              <div className="wf-version-main">
                <strong title={version.hash}>{displayLabel(version.label)}</strong>
                {version.current && <span className="pf-tag" data-tone="blue">当前版本</span>}
                {online.length > 0 && <span className="pf-tag" data-tone="green">已公开</span>}
                <span className="wf-item-meta">
                  {version.savedAt.slice(0, 10)} · <code>{shortHash(version.hash)}</code>
                  {online.length > 0 && ` · 已公开到 ${online.map(row => row.hub).join('、')}`}
                </span>
              </div>
              <div className="wf-version-actions">
                <Button kind="plain" size="small" onClick={() => choose(version.label, 'view')}>查看内容</Button>
                {hasOfficial ? <Button kind="plain" size="small" onClick={() => choose(version.label, 'official-diff')}>{entry.origin ? '对照原版' : '和官方对照'}</Button>
                  : <Button kind="plain" size="small" disabled={!current} title={!current ? '当前版本内容尚未读取' : undefined}
                    onClick={() => choose(version.label, 'diff')}>与当前对比</Button>}
                {!readOnly && !version.current && <Button size="small" busy={usingVersion === version.label} disabled={!!usingVersion}
                  onClick={() => useVersion(version.label)}>用这个版本</Button>}
                {!readOnly && <Button size="small" busy={starting === version.label} disabled={!!starting || copiesLoading}
                  title={copiesLoading ? '正在核对未保存的改动…' : undefined}
                  onClick={() => askStartFrom(version)}>以此版本开始编辑</Button>}
                {available.length > 0 && <Button size="small" onClick={() => setPublishing({ version: version.label, label: displayLabel(version.label), hubs: available })}>公开</Button>}
                {online.length > 0 && <Button size="small" kind="danger-outline" onClick={() => setWithdrawing(online)}>撤下</Button>}
              </div>
            </li>;
          })}
        </ol>}
    {totalCount > 1 && <p className="wf-history-note">新任务默认用当前版本，已经在跑的不受影响。</p>}
    {actionError && <p className="wf-history-body wf-error" role="alert">{actionError}</p>}
    {selected && (state?.loading || officialState?.loading) && <p className="wf-history-body wf-muted" role="status">正在读取版本 {displayLabel(selected.label)}…</p>}
    {selected && (state?.error || officialState?.error) && <div className="wf-history-body wf-detail-error">
      <ErrorDetail>{`版本 ${displayLabel(selected.label)} 读取失败：${state?.error ?? officialState?.error}`}</ErrorDetail>
      <div className="wf-detail-actions"><Button size="small" onClick={() => {
        if (state?.error) void loadVersion(selected.label, true);
        if (officialState?.error) void loadVersion(OFFICIAL, true);
      }}>重试</Button></div>
    </div>}
    {selected?.mode === 'view' && versionContent && <section className="wf-history-body wf-version-content" aria-label="版本内容">
      <h3>版本 {displayLabel(selected.label)} 内容 {versionContent.savedAt && <small className="wf-muted">{versionContent.savedAt.slice(0, 10)}</small>}</h3>
      <p className="wf-summary">{versionContent.header.summary}</p>
      {versionContent.header.steps.length > 0 && <ol className="wf-version-steps">{versionContent.header.steps.map(step =>
        <li key={step.id}><code>{step.id}</code> · {runText(step)}{step.budget ? ` · ${step.budget}` : ''}{step.back?.length ? ` · 返工到 ${step.back.join('、')}` : ''}</li>)}</ol>}
      <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(versionContent.files)}/></div>
      {briefs.map(([path, text]) => <details key={path} className="wf-brief">
        <summary className="pf-disclosure"><code>{path}</code></summary>
        <div className="wf-markdown"><SafeSessionMarkdown text={text}/></div>
      </details>)}
      <WorkflowAgent md={versionContent.files[LANE_AGENT_FILE]} settings={settings} />
    </section>}
    {(selected?.mode === 'diff' || selected?.mode === 'official-diff') && lines && <section className="wf-history-body wf-version-diff"
      aria-label={selected.mode === 'official-diff' ? (entry.origin ? '对照原版' : '和官方对照') : '与当前对比'}>
      <h3>{selected.mode === 'official-diff' ? `${displayLabel(selected.label)} ${entry.origin ? `对照 ${officialTitle}` : '和官方对照'}` : `版本 ${displayLabel(selected.label)} 与当前对比`}</h3>
      <ul className="wf-diff">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
    </section>}
    {confirming && <Dialog size="small" onClose={() => setConfirming(undefined)} title={`从版本 ${displayLabel(confirming.label)} 开始编辑？`} footer={<>
      <Button onClick={() => setConfirming(undefined)} disabled={!!starting}>取消</Button>
      <Button kind="primary" busy={starting === confirming.label} onClick={() => { const version = confirming; setConfirming(undefined); void startFrom(version); }}>覆盖并开始编辑</Button>
    </>}>
      <p>当前有未保存的编辑副本改动；以此版本开始编辑会覆盖副本里尚未保存的改动。</p>
    </Dialog>}
    {publishing && shares && <PublishShareDialog kind="workflow" id={entry.name} name={entry.name}
      version={publishing.version} versionLabel={publishing.label} hubs={publishing.hubs} rows={shares.rows}
      onPublish={async hub => {
        await shares.act({ action: 'publish', kind: 'workflow', hub, id: entry.name, version: publishing.version });
        setTick(value => value + 1);
        onShareChanged?.();
      }}
      onClose={() => setPublishing(undefined)} />}
    {withdrawing && shares && <WithdrawShareDialog name={entry.name} rows={withdrawing}
      onWithdraw={async row => {
        await shares.act({ action: 'withdraw', kind: 'workflow', hub: row.hub, user: row.user_id, item: row.item });
        setTick(value => value + 1);
        onShareChanged?.();
      }}
      onClose={() => setWithdrawing(undefined)} />}
  </section>;
}
