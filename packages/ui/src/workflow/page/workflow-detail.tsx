import { useState, type ReactNode } from 'react';
import { LANE_AGENT_FILE, errorText, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneHeader, type LaneRead, type LaneStep, type LaneTrial } from '@polyforge/contract';
import { LaneGraph, TrialResult, briefFiles, isBuiltin, laneBody, runText, shortHash, useTrial, versionText } from '../index.ts';
import { failedText, usePhone } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, Dialog, ErrorDetail, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { WorkflowHistory } from './workflow-history.tsx';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';
import { RunHistory, StartRun, type RunsPort } from './workflow-runs.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';
export type DetailState = { loading: boolean; read?: LaneRead; error?: string };
export function entryVersion(entry: Pick<LaneEntry, 'versionLabel' | 'hash'>) {
  const label = entry.versionLabel || (entry.hash
    ? `sha256:${shortHash(entry.hash)}` : '');
  return versionText(label);
}
function owesText(step: LaneStep) {
  if (!step.owes?.length) return '—'; return step.owes.map(item => typeof item === 'string' ? item
    : 'file' in item ? `file:${item.file}` : 'evidence' in item ? `evidence:${item.evidence}` : `handoff:${item.handoff}`).join('、');
}
function Props({ header }: { header: LaneHeader }) {
  const keys = Object.keys(header.params ?? {}); const parts = [
    `最多返工 ${header.max_rework ?? 2} 次`,
    header.acceptance === 'none' ? '不需要验收' : '需要验收',
    header.exclusive ? '同项目一次只跑一张票' : '同项目可同时跑多张票',
    ...(header.branch ? [`子票分支 ${header.branch}`] : []),
    ...(header.fits?.conf_paths ? [`只用于 ${header.fits.conf_paths} 声明的路径`] : []),
    ...(keys.length ? [`可调参数：${keys.join('、')}`] : []),
  ]; return <p className="wf-rules">{parts.join(' · ')}</p>;
}
export function WorkflowDetail({ entry, detail, readOnly, canAnalyze, analyzeNote, showBack, client, copies, copiesLoading, copiesUnknown, onEditCopy,
  onBack, onRetry, onReloadList, onAnalyze, onAskTrial, onEdit, onClone, onDelete, settings, projects, runs }: {
  entry: LaneEntry; detail: DetailState; readOnly: boolean; canAnalyze: boolean; analyzeNote?: string; showBack: boolean;
  client: LaneClient; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  onEditCopy: (place: WorkflowEditorPlace) => void;
  onBack: () => void; onRetry: () => void; onReloadList: () => void;
  onAnalyze: () => void; onAskTrial?: (trial: LaneTrial) => void; onEdit?: () => void; onClone?: () => void; onDelete: () => Promise<void>;
  settings: OwnSettings; projects: ReactNode; runs?: RunsPort;
}) {
  const phone = usePhone();
  const [confirming, setConfirming] = useState(false); const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(''); const [conflict, setConflict] = useState(false);
  const builtin = isBuiltin(entry);
  const hash = detail.read?.hash, trial = useTrial(hash);
  const label = versionText(detail.read?.versionLabel || entry.versionLabel
    || (entry.hash ? `sha256:${shortHash(entry.hash)}` : ''));
  const header = detail.read?.header; const files = detail.read?.files ?? {};
  const error = detail.error ?? entry.error; const briefs = Object.entries(briefFiles(files));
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
  return <section className="wf-detail-pane" aria-label="工作流详情">
    <header className="wf-detail-head">
      {showBack && <Button kind={phone ? 'icon' : 'plain'} className="wf-back" data-back-action="" aria-label="返回列表" title={phone ? '返回列表' : undefined}
        icon={<BackIcon />} onClick={onBack}>{!phone && '返回列表'}</Button>}
      <h1>{entry.name}</h1>
      {builtin ? <span className="pf-tag">内置 · 只读</span> : <span className="pf-tag" data-tone="blue">本地已修改</span>}
      <span className="pf-tag">{label}</span>
      <div className="wf-detail-actions">
        {runs && header && (entry.ticketOnly
          ? <>
            <span className="wf-need-ticket">要有票才能跑</span>
            <Button onClick={runs.onQueue}>去票队列</Button>
          </>
          : <StartRun key={entry.name} {...runs} name={entry.name} params={header.params} />)}
        {!readOnly && !builtin && onEdit && <Button onClick={onEdit}>编辑</Button>}
        {!readOnly && onClone && <Button onClick={onClone}>克隆并编辑</Button>}
        <Button disabled={!hash} busy={trial.run?.busy} onClick={() => { if (hash) trial.start(hash, () => client.trial(entry.name)); }}>试跑</Button>
        <Button disabled={!canAnalyze} title={!canAnalyze ? analyzeNote : undefined} onClick={onAnalyze}>分析</Button>
        {!readOnly && !builtin && <Button kind="danger-outline" onClick={open}>删除</Button>}
      </div>
    </header>
    {detail.loading && !header ? <p className="wf-muted" role="status">正在读取工作流…</p>
      : error || !header ? <div className="wf-detail-error" role="alert">
        <ErrorDetail>{error || '无法读取工作流。'}</ErrorDetail>
        {entry.error && !builtin && !readOnly && <p className="wf-muted">点「编辑」，改好后点「保存」，就能恢复。</p>}
        <div className="wf-detail-actions"><Button onClick={onRetry}>重试读取</Button></div>
      </div>
      : <>
        <p className="wf-summary">{header.summary}</p>
        <TrialResult run={trial.run} onPath={trial.choose} onAsk={onAskTrial} readOnly={readOnly}/>
        <section className="wf-dag" aria-label={`${entry.name} 步骤图`}>
          <h2>执行流程 <small>实线 → 执行，虚线 ↶ 返工</small></h2>
          <LaneGraph steps={header.steps} trial={trial.row}/>
        </section>
        {detail.error && <div className="wf-detail-error" role="alert"><ErrorDetail>{detail.error}</ErrorDetail></div>}
        <Props header={header}/>
        {runs && !entry.ticketOnly && <RunHistory key={entry.name} {...runs} name={entry.name} />}
        <section aria-label="步骤详情">
          <h2>步骤详情</h2>
          <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
            <table className="wf-steps">
              <thead><tr><th scope="col" className="wf-step-short">#</th><th scope="col" className="wf-step-short">编号</th><th scope="col" className="wf-step-short">执行类型</th><th scope="col" className="wf-step-short">时限</th>
                <th scope="col" className="wf-step-short">返工到</th><th scope="col" className="wf-step-wide">交付要求</th></tr></thead>
              <tbody>{header.steps.map((step, index) => <tr key={`${index}-${step.id}`}>
                <td className="wf-step-short">{index + 1}</td><td className="wf-step-short"><code>{step.id}</code></td>
                <td className="wf-step-short">{runText(step)}{step.run === 'tool:sync' && step.brief ? ' · 冲突时开会话' : ''}</td>
                <td className="wf-step-short">{step.budget || '主机默认'}</td>
                <td className="wf-step-short">{step.back?.join('、') || '—'}</td>
                <td className="wf-step-wide">{owesText(step)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </section>
        <section aria-label="工作流说明">
          <details className="wf-brief">
            <summary className="pf-disclosure">正文</summary>
            <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(files)}/></div>
          </details>
        </section>
        {briefs.length > 0 && <section aria-label="步骤说明">
          <h2>说明文件</h2>
          {briefs.map(([path, text]) => <details key={path} className="wf-brief">
            <summary className="pf-disclosure"><code>{path}</code></summary>
            <div className="wf-markdown"><SafeSessionMarkdown text={text}/></div>
          </details>)}
        </section>}
        <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} />
        {projects}
        {!builtin && <WorkflowHistory client={client} entry={entry} current={detail.read} copies={copies} copiesLoading={copiesLoading}
          copiesUnknown={copiesUnknown} readOnly={readOnly} settings={settings} onEditCopy={onEditCopy}/>}
      </>}
    {confirming && <Dialog size="small" onClose={() => { setConfirming(false); setActionError(''); }} footer={<>
      <Button onClick={() => { setConfirming(false); setActionError(''); }} disabled={busy}>取消</Button>
      <Button kind="danger" busy={busy} onClick={() => void remove()}>删除</Button>
    </>} title={`删除 ${entry.name}？`}>
      <p>删除后，新工单不能再选它。</p>
      {actionError && <div role="alert" className="wf-error">
        <p>{actionError}</p>
        {conflict && <Button size="small" onClick={() => { setConfirming(false); onReloadList(); }}>重新加载</Button>}
      </div>}
    </Dialog>}
  </section>;
}
