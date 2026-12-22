import { Fragment, useEffect, useMemo, useState } from 'react';
import { errorText, type LaneClient, type LaneCopySummary, type LaneEntry, type LaneHeader, type LaneRead, type LaneStep } from '@polyforge/contract';
import { LaneGraph, harnessModelText, isBuiltin, laneBody, runText, shortHash, stepModel, versionText, type WorkflowModels } from '@polyforge/ui';
import { Button, Dialog, ErrorDetail, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { readProjectSettings } from '@polyforge/ui/hub';
import { hostJson } from '@polyforge/ui/kit/browser';
import { WorkflowHistory } from './workflow-history.tsx';
import type { WorkflowEditorPlace } from './workflow-editor.tsx';
import { configModels, projectHub } from './workflow-models.ts';
export type DetailState = { loading: boolean; read?: LaneRead; error?: string };
export function entryVersion(entry: Pick<LaneEntry, 'versionLabel' | 'hash'>) {
  const label = entry.versionLabel || (entry.hash
    ? `sha256:${shortHash(entry.hash)}` : '');
  return versionText(label);
}
/** Reads this host's real model configuration for the selected workspace and project; unknown is not invented. */
export function useWorkflowModels(workspace: string | undefined, project: string, lane: string | undefined, revision = 0): WorkflowModels | undefined {
  const [source, setSource] = useState<{ config?: Record<string, unknown>; answer?: unknown; error?: string }>();
  useEffect(() => {
    if (!workspace) { setSource(undefined); return; }
    const controller = new AbortController(); setSource(undefined);
    void (async () => {
      let config: Record<string, unknown> | undefined;
      try {
        const row = await hostJson('/api/settings', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const value = (row as { config?: unknown }).config;
        if (!value || typeof value !== 'object') { setSource({ error: '主机未返回模型配置' }); return; }
        config = value as Record<string, unknown>;
        const hub = projectHub(config, workspace, project);
        if (!hub) { setSource({ config }); return; }
        const answer = await readProjectSettings(hub, project, controller.signal);
        if (!controller.signal.aborted) setSource({ config, answer });
      } catch (error) {
        if (!controller.signal.aborted) setSource({ ...(config ? { config } : {}), error: errorText(error) });
      }
    })();
    return () => controller.abort();
  }, [workspace, project, revision]);
  return useMemo(() => {
    if (!workspace || !source) return undefined;
    if (!source.config) return { host: [], error: source.error ?? '主机未返回模型配置' };
    if (source.error) return { host: configModels(source.config, undefined, workspace, project).host, error: source.error };
    return configModels(source.config, source.answer, workspace, project, lane);
  }, [source, workspace, project, lane]);
}
/** A chain by short names, in order; each full candidate is in its title. */
const chain = (models: readonly string[]) => models.map((candidate, index) =>
  <Fragment key={candidate}>{index > 0 && ' → '}<span title={candidate}>{harnessModelText(candidate)}</span></Fragment>);
function ModelCell({ step, models, onProjectOverride }: { step: LaneStep; models?: WorkflowModels; onProjectOverride?: () => void }) {
  const found = stepModel(step, models);
  if (found.kind === 'tool') return <>工具步骤不调用模型</>;
  const host = models?.host ?? [];
  const own = models && !models.error ? models.steps?.[step.id] ?? models.project : undefined;
  const source = models?.steps?.[step.id]?.length ? '步骤设置' : models?.project?.length ? '项目默认' : undefined;
  const text = !models ? '未知（模型配置读取中）' : models.error ? `未知（${models.error}）`
    : host.length ? <>主机默认：{chain(host)}</> : '未配置：去项目设置或主机默认回退链';
  return <div className="wf-model-cell">
    <span>{text}</span>
    {own?.length ? <small>项目覆盖：{chain(own)}（{source}）</small> : null}
    {onProjectOverride && <button type="button" className="wf-project-override" aria-label={`步骤 ${step.id} 的项目覆盖 ›`} onClick={onProjectOverride}>项目覆盖 ›</button>}
  </div>;
}
function owesText(step: LaneStep) {
  if (!step.owes?.length) return '—'; return step.owes.map(item => typeof item === 'string' ? item
    : 'file' in item ? `file:${item.file}` : 'evidence' in item ? `evidence:${item.evidence}` : `handoff:${item.handoff}`).join('、');
}
function Props({ header }: { header: LaneHeader }) {
  const keys = Object.keys(header.params ?? {}); const rows: [string, string][] = [
    ['返工上限', header.max_rework !== undefined ? String(header.max_rework) : '未设置'],
    ['验收', header.acceptance === 'required' ? '需要' : header.acceptance === 'none' ? '不需要' : '未设置'],
    ['同项目独占', header.exclusive ? '是' : '否'],
    ['子任务分支', header.branch ?? '未设置'],
    ['适用路径', header.fits?.conf_paths ?? '未设置'],
    ['参数', keys.length ? `${keys.length} 个：${keys.join('、')}` : '无'],
  ]; return <dl className="wf-props">{rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}
/** One installed workflow's read-only detail; actions are handed to the page (none on a phone/narrow page). */
export function WorkflowDetail({ entry, detail, models, readOnly, canAnalyze, showBack, client, copies, copiesLoading, copiesUnknown, onEditCopy,
  onBack, onRetry, onReloadList, onAnalyze, onEdit, onClone, onUpdate, onDelete, onProjectOverride }: {
  entry: LaneEntry; detail: DetailState; models?: WorkflowModels; readOnly: boolean; canAnalyze: boolean; showBack: boolean;
  client: LaneClient; copies: readonly LaneCopySummary[]; copiesLoading: boolean; copiesUnknown: boolean;
  onEditCopy: (place: WorkflowEditorPlace) => void;
  onBack: () => void; onRetry: () => void; onReloadList: () => void;
  onAnalyze: () => void; onEdit?: () => void; onClone?: () => void; onUpdate: () => Promise<void>; onDelete: () => Promise<void>;
  onProjectOverride?: () => void;
}) {
  const [confirming, setConfirming] = useState<'update' | 'delete'>(); const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(''); const [conflict, setConflict] = useState(false);
  const builtin = isBuiltin(entry);
  const updateLabel = entry.update?.versionLabel ?? detail.read?.update?.versionLabel; const label = versionText(detail.read?.versionLabel || entry.versionLabel
    || (entry.hash ? `sha256:${shortHash(entry.hash)}` : ''));
  const header = detail.read?.header; const files = detail.read?.files ?? {};
  const error = detail.error ?? entry.error; const briefs = Object.entries(files).filter(([path]) => path !== 'LANE.md');
  function open(which: 'update' | 'delete') { setConfirming(which); setActionError(''); setConflict(false); }
  async function run(which: 'update' | 'delete') {
    if (busy) return; setBusy(true); setActionError(''); setConflict(false);
    try {
      await (which === 'update' ? onUpdate() : onDelete()); setConfirming(undefined);
    } catch (caught) {
      const text = errorText(caught); setActionError(text);
      setConflict(/冲突|变化|changed|conflict/i.test(text));
    } finally { setBusy(false); }
  }
  return <section className="wf-detail-pane" aria-label="工作流详情">
    <header className="wf-detail-head">
      {showBack && <Button kind="plain" className="wf-back" data-back-action="" onClick={onBack}>‹ 列表</Button>}
      <h1>{entry.name}</h1>
      {builtin ? <span className="wf-pill">内置 · 只读</span> : <span className="wf-pill wf-local-pill">本地已修改</span>}
      <span className="wf-pill wf-version-pill">{label}</span>
      <div className="wf-detail-actions">
        {!readOnly && builtin && updateLabel && <Button kind="primary" onClick={() => open('update')}>更新到 {versionText(updateLabel)}</Button>}
        {!readOnly && !builtin && onEdit && <Button onClick={onEdit}>编辑</Button>}
        {!readOnly && onClone && <Button onClick={onClone}>克隆并编辑</Button>}
        <Button disabled={!canAnalyze} title={!canAnalyze ? '未配置 AIHub · 项目，无法分析' : undefined} onClick={onAnalyze}>分析</Button>
        {!readOnly && <Button kind="danger" onClick={() => open('delete')}>删除</Button>}
      </div>
    </header>
    {detail.loading && !header ? <p className="wf-muted" role="status">正在读取工作流…</p>
      : error || !header ? <div className="wf-detail-error" role="alert">
        <ErrorDetail>{error || '无法读取工作流。'}</ErrorDetail>
        <div className="wf-detail-actions"><Button onClick={onRetry}>重试读取</Button></div>
      </div>
      : <>
        <p className="wf-summary">{header.summary}</p>
        <section className="wf-dag" aria-label={`${entry.name} 步骤图`}>
          <h2>执行流程 <small>实线 → 执行，虚线 ↶ 返工</small></h2>
          <LaneGraph steps={header.steps} models={models}/>
        </section>
        {detail.error && <div className="wf-detail-error" role="alert"><ErrorDetail>{detail.error}</ErrorDetail></div>}
        <Props header={header}/>
        <section aria-label="步骤详情">
          <h2>步骤详情</h2>
          <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
            <table className="wf-steps">
              <thead><tr><th scope="col" className="wf-step-short">#</th><th scope="col" className="wf-step-short">编号</th><th scope="col" className="wf-step-short">执行类型</th><th scope="col" className="wf-step-short">时限</th>
                <th scope="col" className="wf-step-short">返工到</th><th scope="col" className="wf-step-wide">本机模型链</th><th scope="col" className="wf-step-wide">交付要求</th></tr></thead>
              <tbody>{header.steps.map((step, index) => <tr key={`${index}-${step.id}`}>
                <td className="wf-step-short">{index + 1}</td><td className="wf-step-short"><code>{step.id}</code></td>
                <td className="wf-step-short">{runText[step.run]}{step.run === 'tool:sync' && step.brief ? ' · 冲突时开会话' : ''}</td>
                <td className="wf-step-short">{step.budget || '主机默认'}</td>
                <td className="wf-step-short">{step.back?.join('、') || '—'}</td>
                <td className="wf-step-wide"><ModelCell step={step} models={models} onProjectOverride={onProjectOverride} /></td>
                <td className="wf-step-wide">{owesText(step)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </section>
        <section aria-label="工作流说明">
          <details className="wf-brief">
            <summary>正文</summary>
            <div className="wf-markdown"><SafeSessionMarkdown text={laneBody(files)}/></div>
          </details>
        </section>
        {briefs.length > 0 && <section aria-label="步骤说明">
          <h2>说明文件</h2>
          {briefs.map(([path, text]) => <details key={path} className="wf-brief">
            <summary><code>{path}</code></summary>
            <div className="wf-markdown"><SafeSessionMarkdown text={text}/></div>
          </details>)}
        </section>}
        <WorkflowHistory client={client} entry={entry} current={detail.read} copies={copies} copiesLoading={copiesLoading}
          copiesUnknown={copiesUnknown} readOnly={readOnly} onEditCopy={onEditCopy}/>
      </>}
    {confirming && <Dialog size="small" onClose={() => { setConfirming(undefined); setActionError(''); }} footer={<>
      <Button onClick={() => { setConfirming(undefined); setActionError(''); }} disabled={busy}>取消</Button>
      <Button kind={confirming === 'delete' ? 'danger' : 'primary'} busy={busy} onClick={() => void run(confirming)}>
        {confirming === 'delete' ? '删除' : '确认更新'}
      </Button>
    </>} title={confirming === 'delete' ? `删除 ${entry.name}？` : `更新 ${entry.name} 到 ${versionText(updateLabel)}？`}>
      {confirming === 'delete'
        ? <p>删除后，新工单将无法再选择这个工作流。升级主机也不会将它重新安装。</p>
        : <><p>只更新内置的 {entry.name}，已克隆的工作流保持不变。</p>
          <p className="wf-muted">主机升级会保留当前工作流版本。只有在这里确认，才会更新。</p></>}
      {actionError && <div role="alert" className="wf-error">
        <p>{confirming === 'delete' ? '删除失败' : '更新失败'}：{actionError}</p>
        {conflict && <Button size="small" onClick={() => { setConfirming(undefined); onReloadList(); }}>重新加载</Button>}
      </div>}
    </Dialog>}
  </section>;
}
