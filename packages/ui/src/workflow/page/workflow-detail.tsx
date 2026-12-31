import { useEffect, useState, type ReactNode } from 'react';
import { LANE_AGENT_FILE, errorText, hasNews, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneFiles, type LaneHeader, type LaneRead, type LaneStep, type LaneTrial, type LaneVersionContentView, type ShareRow } from '@polyforge/contract';
import { parseHeader } from '@polyforge/workflow/model';
import { LaneGraph, TrialResult, briefFiles, contentDiff, diffContent, isBuiltin, laneBody, laneVersionName, runText, shortHash, useTrial } from '../index.ts';
import { failedText, hasOnlineShare, readShareContent, shareAuthor, usePhone, type SharesState } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, Dialog, ErrorDetail, SafeSessionMarkdown, ShareNewsNotice, toast } from '@polyforge/ui/kit/components';
import { WorkflowHistory } from './workflow-history.tsx';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';
import { RunHistory, StartRun, type RunsPort } from './workflow-runs.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';

export type DetailState = { loading: boolean; read?: LaneRead; error?: string };

export function entryVersion(entry: Pick<LaneEntry, 'builtin' | 'customized' | 'origin' | 'versionLabel' | 'hash'>) {
  if (entry.builtin) return '官方';
  const label = entry.versionLabel || (entry.hash ? `sha256:${shortHash(entry.hash)}` : '');
  if (entry.origin && label.startsWith('AIHub ')) return label;
  return laneVersionName(entry.customized || Boolean(entry.origin), label);
}

function owesText(step: LaneStep) {
  if (!step.owes?.length) return '—';
  return step.owes.map(item => typeof item === 'string' ? item
    : 'file' in item ? `file:${item.file}` : 'evidence' in item ? `evidence:${item.evidence}` : `handoff:${item.handoff}`).join('、');
}

function Props({ header }: { header: LaneHeader }) {
  const keys = Object.keys(header.params ?? {});
  const parts = [
    `最多返工 ${header.max_rework ?? 2} 次`,
    header.acceptance === 'none' ? '不需要验收' : '需要验收',
    header.exclusive ? '同项目一次只跑一张票' : '同项目可同时跑多张票',
    ...(header.branch ? [`子票分支 ${header.branch}`] : []),
    ...(header.fits?.conf_paths ? [`只用于 ${header.fits.conf_paths} 声明的路径`] : []),
    ...(keys.length ? [`可调参数：${keys.join('、')}`] : []),
  ];
  return <p className="wf-rules">{parts.join(' · ')}</p>;
}

function StepsTable({ steps }: { steps: readonly LaneStep[] }) {
  return <section aria-label="步骤详情">
    <h2>步骤详情</h2>
    <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
      <table className="wf-steps">
        <thead><tr>
          <th scope="col" className="wf-step-short">#</th>
          <th scope="col" className="wf-step-short">编号</th>
          <th scope="col" className="wf-step-short">执行类型</th>
          <th scope="col" className="wf-step-short">时限</th>
          <th scope="col" className="wf-step-short">返工到</th>
          <th scope="col" className="wf-step-wide">交付要求</th>
        </tr></thead>
        <tbody>{steps.map((step, index) => <tr key={`${index}-${step.id}`}>
          <td className="wf-step-short">{index + 1}</td>
          <td className="wf-step-short"><code>{step.id}</code></td>
          <td className="wf-step-short">{runText(step)}{step.run === 'tool:sync' && step.brief ? ' · 冲突时开会话' : ''}</td>
          <td className="wf-step-short">{step.budget || '主机默认'}</td>
          <td className="wf-step-short">{step.back?.join('、') || '—'}</td>
          <td className="wf-step-wide">{owesText(step)}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
}

function FilesSections({ files }: { files: LaneFiles }) {
  const briefs = Object.entries(briefFiles(files));
  return <>
    <section aria-label="工作流说明">
      <details className="wf-brief">
        <summary className="pf-disclosure">正文</summary>
        <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(files)} /></div>
      </details>
    </section>
    {briefs.length > 0 && <section aria-label="步骤说明">
      <h2>说明文件</h2>
      {briefs.map(([path, text]) => <details key={path} className="wf-brief">
        <summary className="pf-disclosure"><code>{path}</code></summary>
        {path.endsWith('.md')
          ? <div className="wf-markdown"><SafeSessionMarkdown text={text} /></div>
          : <pre className="wf-markdown">{text}</pre>}
      </details>)}
    </section>}
  </>;
}

export function WorkflowSharePreview({ files, settings }: { files: LaneFiles; settings: OwnSettings }) {
  let header: LaneHeader;
  try {
    header = parseHeader(files['LANE.md'] ?? '');
  } catch (caught) {
    return <ErrorDetail className="desktop-form-error">{`无法解析工作流：${errorText(caught)}`}</ErrorDetail>;
  }
  return <div className="share-preview-stack">
    {header.summary && <p className="wf-summary">{header.summary}</p>}
    <section className="wf-dag" aria-label={`${header.lane} 步骤图`}>
      <h2>执行流程 <small>实线 → 执行，虚线 ↶ 返工</small></h2>
      <LaneGraph steps={header.steps} />
    </section>
    <Props header={header} />
    <StepsTable steps={header.steps} />
    <FilesSections files={files} />
    <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} />
  </div>;
}

type NewsState = { loading: boolean; official?: LaneVersionContentView; seen?: LaneVersionContentView; error?: string };

function OfficialNewsDialog({ name, current, readOnly, busy, action, actionError, state, onRetry, onClose, onUseOfficial, onKeepMine }: {
  name: string; current?: LaneRead; readOnly: boolean; busy: boolean; action: string; actionError: string;
  state: NewsState; onRetry: () => void; onClose: () => void; onUseOfficial: () => void; onKeepMine: () => void;
}) {
  const [mine, setMine] = useState(false);
  const officialLines = state.seen && state.official ? diffContent(contentDiff(state.seen), contentDiff(state.official)) : undefined;
  const mineLines = state.official && current ? diffContent(contentDiff(state.official), contentDiff(current)) : undefined;
  const lines = mine ? mineLines : officialLines;
  return <Dialog size="large" title={`「${name}」官方有更新`} onClose={onClose}
    footer={readOnly ? <Button onClick={onClose}>关闭</Button> : <>
      <Button disabled={busy} busy={action === 'keep'} onClick={onKeepMine}>继续用我的</Button>
      <Button kind="primary" disabled={busy} busy={action === 'official'} onClick={onUseOfficial}>改用官方</Button>
    </>}>
    <div className="pf-inline-segments wf-news-side" role="group" aria-label="看哪份差别">
      <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>官方改了什么</button>
      <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>和我的对照</button>
    </div>
    {state.loading ? <p className="wf-muted" role="status">正在读取官方版本…</p>
      : state.error ? <div className="wf-detail-error" role="alert">
        <ErrorDetail>{state.error}</ErrorDetail>
        <div className="wf-detail-actions"><Button size="small" onClick={onRetry}>重试</Button></div>
      </div>
      : lines && <ul className="wf-diff">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    {actionError && <ErrorDetail className="desktop-form-error">{actionError}</ErrorDetail>}
  </Dialog>;
}

type ShareNewsCompareState = { loading: boolean; installed?: LaneVersionContentView; incoming?: { header: LaneHeader; files: LaneFiles }; error?: string };

function ShareWorkflowNewsDialog({ name, editedLocally, current, busy, action, actionError, state, onRetry, onClose, onAdopt, onKeep }: {
  name: string; editedLocally: boolean; current?: LaneRead; busy: boolean; action: string; actionError: string;
  state: ShareNewsCompareState; onRetry: () => void; onClose: () => void; onAdopt: () => void; onKeep: () => void;
}) {
  const [mine, setMine] = useState(false);
  const upstreamLines = state.installed && state.incoming ? diffContent(contentDiff(state.installed), contentDiff(state.incoming)) : undefined;
  const mineLines = state.incoming && current ? diffContent(contentDiff(state.incoming), contentDiff(current)) : undefined;
  const lines = editedLocally && mine ? mineLines : upstreamLines;

  return <Dialog size="large" title={`「${name}」有新版本`} onClose={onClose}
    footer={<>
      <Button disabled={busy} busy={action === 'keep'} onClick={onKeep}>继续用我的</Button>
      <Button kind="primary" disabled={busy} busy={action === 'adopt'} onClick={onAdopt}>改用新的</Button>
    </>}>
    {editedLocally && <div className="pf-inline-segments wf-news-side" role="group" aria-label="看哪份差别">
      <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>新版本改了什么</button>
      <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>和我的对照</button>
    </div>}
    {state.loading ? <p className="wf-muted" role="status">正在读取新版本对比…</p>
      : state.error ? <div className="wf-detail-error" role="alert">
        <ErrorDetail>{state.error}</ErrorDetail>
        <div className="wf-detail-actions"><Button size="small" onClick={onRetry}>重试</Button></div>
      </div>
      : lines && <ul className="wf-diff">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    {actionError && <ErrorDetail className="desktop-form-error">{actionError}</ErrorDetail>}
  </Dialog>;
}

export function WorkflowDetail({ entry, detail, readOnly, canAnalyze, analyzeNote, showBack, client, copies, copiesLoading, copiesUnknown, onEditCopy,
  onBack, onRetry, onReloadList, onAnalyze, onAskTrial, onEdit, onClone, onDelete, settings, projects, runs, shares }: {
  entry: LaneEntry; detail: DetailState; readOnly: boolean; canAnalyze: boolean; analyzeNote?: string; showBack: boolean;
  client: LaneClient; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  onEditCopy: (place: WorkflowEditorPlace) => void;
  onBack: () => void; onRetry: () => void; onReloadList: () => void;
  onAnalyze: () => void; onAskTrial?: (trial: LaneTrial) => void; onEdit?: () => void; onClone?: () => void; onDelete: () => Promise<void>;
  settings: OwnSettings; projects: ReactNode; runs?: RunsPort; shares?: SharesState;
}) {
  const phone = usePhone();
  const [confirming, setConfirming] = useState(false); const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(''); const [conflict, setConflict] = useState(false);
  const [newsOpen, setNewsOpen] = useState(false);
  const [newsState, setNewsState] = useState<NewsState>({ loading: false });
  const [shareNewsOpen, setShareNewsOpen] = useState(false);
  const [shareNewsState, setShareNewsState] = useState<ShareNewsCompareState>({ loading: false });
  const [newsAction, setNewsAction] = useState('');
  const [newsError, setNewsError] = useState('');

  useEffect(() => {
    setNewsOpen(false);
    setNewsState({ loading: false });
    setShareNewsOpen(false);
    setShareNewsState({ loading: false });
    setNewsAction('');
    setNewsError('');
  }, [entry.name]);

  const builtin = isBuiltin(entry);
  const official = entry.builtin === true;
  const customized = Boolean(entry.customized || detail.read?.customized);
  const hasOfficialNews = Boolean(entry.news || detail.read?.news);
  const shareRows = shares?.rows ?? [];
  const shareNews = hasNews('workflow', entry.origin, shareRows, entry.shared);
  const author = entry.origin ? shareAuthor(entry.origin, shareRows, 'workflow') : undefined;
  const hash = detail.read?.hash, trial = useTrial(hash);
  const rawLabel = detail.read?.versionLabel || entry.versionLabel || (entry.hash ? `sha256:${shortHash(entry.hash)}` : '');
  const usingInstalledOfficial = Boolean(entry.origin && rawLabel === `AIHub ${entry.origin.version}`);
  const label = entry.origin && usingInstalledOfficial ? rawLabel : laneVersionName(customized || Boolean(entry.origin), rawLabel);
  const header = detail.read?.header; const files = detail.read?.files ?? {};
  const error = detail.error ?? entry.error;
  const publishedOnline = hasOnlineShare('workflow', entry.name, entry.shared, shareRows, shares?.error);

  function open() { setConfirming(true); setActionError(''); setConflict(false); }
  async function remove() {
    if (busy) return; setBusy(true); setActionError(''); setConflict(false);
    try {
      await onDelete(); setConfirming(false);
    } catch (caught) {
      setActionError(failedText('删除失败', caught));
      setConflict(/冲突|变化|changed|conflict/i.test(errorText(caught)));
    } finally { setBusy(false); }
  }

  async function loadNews() {
    setNewsState({ loading: true });
    try {
      const [seen, officialView] = await Promise.all([
        client.versionContent(entry.name, 'seen'),
        client.versionContent(entry.name, 'official'),
      ]);
      setNewsState({ loading: false, seen, official: officialView });
    } catch (caught) {
      setNewsState({ loading: false, error: errorText(caught) });
    }
  }

  async function loadShareNews(target: ShareRow) {
    setShareNewsState({ loading: true });
    try {
      const [installed, fetched] = await Promise.all([
        client.versionContent(entry.name, 'official'),
        readShareContent({ kind: 'workflow', hub: target.hub, user: target.user_id, item: target.item, as: entry.name }),
      ]);
      const incomingFiles = fetched.compare?.files ?? fetched.content.files;
      const incomingHeader = parseHeader(incomingFiles['LANE.md'] ?? '');
      setShareNewsState({ loading: false, installed, incoming: { header: incomingHeader, files: incomingFiles } });
    } catch (caught) {
      setShareNewsState({ loading: false, error: errorText(caught) });
    }
  }

  function openNews() {
    setNewsError('');
    setNewsOpen(true);
    void loadNews();
  }

  function openShareNews() {
    if (!shareNews) return;
    setNewsError('');
    setShareNewsOpen(true);
    void loadShareNews(shareNews);
  }

  async function useVersion(version?: string, onError?: (text: string) => void) {
    if (newsAction) return;
    setNewsAction(version ?? 'official');
    setNewsError('');
    try {
      await client.useVersion(entry.name, version);
      setNewsOpen(false);
      const officialName = entry.origin ? `AIHub ${entry.origin.version}` : '官方';
      toast(version
        ? `现在用的是${builtin || entry.origin ? '' : ' '}${laneVersionName(builtin || Boolean(entry.origin), version)}。`
        : `现在用的是${entry.origin ? ' ' : ''}${officialName}。你改的都在「历史版本」里。`);
      onReloadList();
    } catch (caught) {
      const message = failedText('切换版本失败', caught);
      if (onError) onError(message);
      else setNewsError(message);
    } finally {
      setNewsAction('');
    }
  }

  async function keepMine() {
    if (newsAction) return;
    setNewsAction('keep');
    setNewsError('');
    try {
      await client.keepMine(entry.name);
      setNewsOpen(false);
      toast('继续用你的。官方下次再更新，还会提示。');
      onReloadList();
    } catch (caught) {
      setNewsError(errorText(caught));
    } finally {
      setNewsAction('');
    }
  }

  async function adoptShareNews() {
    if (!shares || !shareNews || newsAction) return;
    setNewsAction('adopt');
    setNewsError('');
    try {
      await shares.act({ action: 'adopt', kind: 'workflow', id: entry.name });
      setShareNewsOpen(false);
      toast(`已改用新版本（AIHub ${shareNews.version}）。你以前的版本还在「历史版本」里。`);
      onReloadList();
    } catch (caught) {
      setNewsError(errorText(caught));
    } finally {
      setNewsAction('');
    }
  }

  async function keepShareNews() {
    if (!shares || !shareNews || newsAction) return;
    setNewsAction('keep');
    setNewsError('');
    try {
      await shares.act({ action: 'keep', kind: 'workflow', id: entry.name, hash: shareNews.hash });
      setShareNewsOpen(false);
      toast('继续用你的。对方下次再公开新版本，还会提醒。');
      onReloadList();
    } catch (caught) {
      setNewsError(errorText(caught));
    } finally {
      setNewsAction('');
    }
  }

  return <section className="wf-detail-pane" aria-label="工作流详情">
    <header className="wf-detail-head">
      {showBack && <Button kind={phone ? 'icon' : 'plain'} className="wf-back" data-back-action="" aria-label="返回列表" title={phone ? '返回列表' : undefined}
        icon={<BackIcon />} onClick={onBack}>{!phone && '返回列表'}</Button>}
      <h1>{entry.name}</h1>
      {official ? <>
        <span className="pf-tag">内置</span>
        <span className="pf-tag">官方</span>
      </> : customized ? <>
        <span className="pf-tag">内置</span>
        <span className="pf-tag" data-tone="blue">{label}</span>
      </> : entry.origin ? <>
        <span className="pf-tag">来自 AIHub · {author}</span>
        <span className="pf-tag" data-tone={usingInstalledOfficial ? undefined : 'blue'}>{label}</span>
      </> : <>
        <span className="pf-tag" data-tone="blue">本地已修改</span>
        <span className="pf-tag">{label}</span>
      </>}
      <div className="wf-detail-actions">
        {runs && header && (entry.ticketOnly
          ? <>
            <span className="wf-need-ticket">要有票才能跑</span>
            <Button onClick={runs.onQueue}>去票队列</Button>
          </>
          : <StartRun key={entry.name} {...runs} name={entry.name} params={header.params} />)}
        {!readOnly && onEdit && <Button onClick={onEdit}>编辑</Button>}
        {!readOnly && onClone && <Button onClick={onClone}>复制一份</Button>}
        <Button disabled={!hash} busy={trial.run?.busy} onClick={() => { if (hash) trial.start(hash, () => client.trial(entry.name)); }}>试跑</Button>
        <Button disabled={!canAnalyze} title={!canAnalyze ? analyzeNote : undefined} onClick={onAnalyze}>分析</Button>
        {!readOnly && !builtin && <Button kind="danger-outline" onClick={open}>删除</Button>}
      </div>
    </header>
    {hasOfficialNews && <section className="pf-notice" aria-label="官方有更新">
      <span role="status">官方有更新，你改的没有动。</span>
      <div>
        <Button kind="plain" size="small" onClick={openNews}>看改了什么</Button>
        {!readOnly && <>
          <Button size="small" disabled={!!newsAction} busy={newsAction === 'official'} onClick={() => void useVersion()}>改用官方</Button>
          <Button size="small" disabled={!!newsAction} busy={newsAction === 'keep'} onClick={() => void keepMine()}>继续用我的</Button>
        </>}
      </div>
    </section>}
    {shareNews && shares && <ShareNewsNotice news={shareNews} busy={!!newsAction} activeAction={newsAction}
      onCompare={openShareNews} onAdopt={() => void adoptShareNews()} onKeep={() => void keepShareNews()} />}
    {newsError && !newsOpen && !shareNewsOpen && <ErrorDetail className="desktop-form-error">{newsError}</ErrorDetail>}
    {detail.loading && !header ? <p className="wf-muted" role="status">正在读取工作流…</p>
      : error || !header ? <div className="wf-detail-error" role="alert">
        <ErrorDetail>{error || '无法读取工作流。'}</ErrorDetail>
        {entry.error && !official && !readOnly && <p className="wf-muted">点「编辑」，改好后点「保存」，就能恢复。</p>}
        <div className="wf-detail-actions"><Button onClick={onRetry}>重试读取</Button></div>
      </div>
      : <>
        <p className="wf-summary">{header.summary}</p>
        <TrialResult run={trial.run} onPath={trial.choose} onAsk={onAskTrial} readOnly={readOnly} />
        <section className="wf-dag" aria-label={`${entry.name} 步骤图`}>
          <h2>执行流程 <small>实线 → 执行，虚线 ↶ 返工</small></h2>
          <LaneGraph steps={header.steps} trial={trial.row} />
        </section>
        {detail.error && <div className="wf-detail-error" role="alert"><ErrorDetail>{detail.error}</ErrorDetail></div>}
        <Props header={header} />
        {runs && !entry.ticketOnly && <RunHistory key={entry.name} {...runs} name={entry.name} />}
        <StepsTable steps={header.steps} />
        <FilesSections files={files} />
        <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} />
        {projects}
        <WorkflowHistory client={client} entry={entry} current={detail.read} copies={copies} copiesLoading={copiesLoading}
          copiesUnknown={copiesUnknown} readOnly={readOnly} settings={settings} shares={shares} onEditCopy={onEditCopy}
          usingVersion={newsAction} onUseVersion={useVersion} onShareChanged={onReloadList} />
      </>}
    {newsOpen && <OfficialNewsDialog name={entry.name} current={detail.read} readOnly={readOnly} busy={!!newsAction}
      action={newsAction} actionError={newsError} state={newsState} onRetry={() => void loadNews()}
      onClose={() => setNewsOpen(false)} onUseOfficial={() => void useVersion()} onKeepMine={() => void keepMine()} />}
    {shareNewsOpen && shareNews && <ShareWorkflowNewsDialog name={entry.name} editedLocally={!usingInstalledOfficial}
      current={detail.read} busy={!!newsAction} action={newsAction} actionError={newsError} state={shareNewsState}
      onRetry={() => void loadShareNews(shareNews)} onClose={() => setShareNewsOpen(false)}
      onAdopt={() => void adoptShareNews()} onKeep={() => void keepShareNews()} />}
    {confirming && <Dialog size="small" onClose={() => { setConfirming(false); setActionError(''); }} footer={<>
      <Button onClick={() => { setConfirming(false); setActionError(''); }} disabled={busy}>取消</Button>
      <Button kind="danger" busy={busy} onClick={() => void remove()}>删除</Button>
    </>} title={`删除 ${entry.name}？`}>
      <p>删除后，新工单不能再选它。</p>
      {publishedOnline && <p>AIHub 上公开的那份还在，要撤下请到「AIHub 公开」。</p>}
      {actionError && <div role="alert" className="wf-error">
        <p>{actionError}</p>
        {conflict && <Button size="small" onClick={() => { setConfirming(false); onReloadList(); }}>重新加载</Button>}
      </div>}
    </Dialog>}
  </section>;
}
