import { useEffect, useState } from 'react';
import { errorText, type LaneEntry, type LaneHeader, type LaneRead, type LaneStep } from '@polyforge/contract';
import { LaneGraph, type WorkflowModels } from '@polyforge/ui';
import { Button, Dialog, ErrorDetail, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { hostJson } from '@polyforge/ui/kit/browser';
export type DetailState = { loading: boolean; read?: LaneRead; error?: string };
export function versionText(value: string | undefined) {
  if (!value) return '版本未知'; return /^\d+$/.test(value) ? `v${value}` : value;
}
export function entryVersion(entry: Pick<LaneEntry, 'versionLabel' | 'hash'>) {
  const label = entry.versionLabel || (entry.hash
    ? `sha256:${entry.hash.replace(/^sha256:/, '').slice(0, 12)}` : '');
  return versionText(label);
}
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;
function configModels(config: Record<string, unknown>, workspace: string, project: string): WorkflowModels {
  const host = strings((config.host as { value?: { default_models?: unknown } } | undefined)?.value?.default_models) ?? [];
  const proj = project ? (config.workspace as Record<string, { value?: { project?: Record<string, unknown> } }> | undefined)
    ?.[workspace]?.value?.project?.[project] as { models?: unknown; step?: Record<string, { models?: unknown }> } | undefined : undefined;
  const projectModels = strings(proj?.models); const steps: Record<string, string[]> = {};
  for (const [id, row] of Object.entries(proj?.step ?? {})) {
    const chain = strings(row?.models); if (chain?.length) steps[id] = chain;
  }
  return { host, ...(projectModels?.length ? { project: projectModels } : {}), ...(Object.keys(steps).length ? { steps } : {}) };
}
/** Reads this host's real model configuration for the selected workspace and project; unknown is not invented. */
export function useWorkflowModels(workspace: string | undefined, project: string, revision = 0): WorkflowModels | undefined {
  const [models, setModels] = useState<WorkflowModels>(); useEffect(() => {
    if (!workspace) { setModels(undefined); return; }
    const controller = new AbortController(); setModels(undefined);
    hostJson('/api/settings', { signal: controller.signal }).then(row => {
      if (controller.signal.aborted) return; const config = (row as { config?: unknown }).config;
      if (!config || typeof config !== 'object') { setModels({ host: [], error: '主机未返回模型配置' }); return; }
      setModels(configModels(config as Record<string, unknown>, workspace, project));
    }, error => {
      if (!controller.signal.aborted) setModels({ host: [], error: errorText(error) });
    }); return () => controller.abort();
  }, [workspace, project, revision]); return models;
}
const runNames: Record<LaneStep['run'], string> = { session: '会话', 'tool:sync': '工具 · 同步', 'tool:publish': '工具 · 发布', 'tool:merge': '工具 · 合入' };
const usesModel = (step: LaneStep) => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief);
function modelText(step: LaneStep, models?: WorkflowModels) {
  if (!usesModel(step)) return '工具步骤不调用模型'; if (!models) return '未知（模型配置读取中）';
  if (models.error) return `未知（${models.error}）`; const own = models.steps?.[step.id];
  if (own?.length) return `${own.join(' → ')}（步骤设置）`; if (models.project?.length) return `${models.project.join(' → ')}（项目默认）`;
  if (models.host.length) return `${models.host.join(' → ')}（主机默认）`; return '未知（未配置，请在 设置 › Harness 配置主机默认回退链）';
}
function owesText(step: LaneStep) {
  if (!step.owes?.length) return '—'; return step.owes.map(item => typeof item === 'string' ? item
    : 'file' in item ? `file:${item.file}` : 'evidence' in item ? `evidence:${item.evidence}` : `handoff:${item.handoff}`).join('、');
}
function bodyOf(files: LaneRead['files']) {
  const text = files?.['LANE.md'] ?? ''; const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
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
export function WorkflowDetail({ entry, detail, models, readOnly, canAnalyze, showBack, onBack, onRetry, onReloadList,
  onEdit, onClone, onAnalyze, onUpdate, onDelete }: {
  entry: LaneEntry; detail: DetailState; models?: WorkflowModels; readOnly: boolean; canAnalyze: boolean; showBack: boolean;
  onBack: () => void; onRetry: () => void; onReloadList: () => void; onEdit: () => void; onClone: () => void;
  onAnalyze: () => void; onUpdate: () => Promise<void>; onDelete: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState<'update' | 'delete'>(); const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(''); const [conflict, setConflict] = useState(false);
  const builtin = entry.builtin === true || entry.readonly === true || (entry.builtin === undefined && entry.source === 'factory');
  const updateLabel = entry.update?.versionLabel ?? detail.read?.update?.versionLabel; const label = versionText(detail.read?.versionLabel || entry.versionLabel
    || (entry.hash ? `sha256:${entry.hash.replace(/^sha256:/, '').slice(0, 12)}` : ''));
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
      {showBack && <Button kind="plain" className="wf-back" onClick={onBack}>‹ 列表</Button>}
      <h1>{entry.name}</h1>
      {builtin ? <span className="wf-pill">内置 · 只读</span> : <span className="wf-pill wf-local-pill">本地已修改</span>}
      <span className="wf-pill wf-version-pill">{label}</span>
      <div className="wf-detail-actions">
        {!readOnly && builtin && updateLabel && <Button kind="primary" onClick={() => open('update')}>更新到 {versionText(updateLabel)}</Button>}
        {!readOnly && !builtin && <Button onClick={onEdit}>编辑</Button>}
        {!readOnly && <Button onClick={onClone}>{builtin ? '克隆并编辑' : '克隆'}</Button>}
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
        <section className="wf-dag" aria-label="步骤图">
          <h2>执行流程 <small>实线 → 执行，虚线 ↶ 返工</small></h2>
          <LaneGraph steps={header.steps} models={models}/>
        </section>
        {detail.error && <div className="wf-detail-error" role="alert"><ErrorDetail>{detail.error}</ErrorDetail></div>}
        <Props header={header}/>
        <section aria-label="步骤详情">
          <h2>步骤详情</h2>
          <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
            <table className="wf-steps">
              <thead><tr><th scope="col">#</th><th scope="col">编号</th><th scope="col">执行类型</th><th scope="col">时限</th>
                <th scope="col">返工到</th><th scope="col">本机模型链</th><th scope="col">交付要求</th></tr></thead>
              <tbody>{header.steps.map((step, index) => <tr key={`${index}-${step.id}`}>
                <td>{index + 1}</td><td><code>{step.id}</code></td>
                <td>{runNames[step.run]}{step.run === 'tool:sync' && step.brief ? ' · 冲突时开会话' : ''}</td>
                <td>{step.budget || '主机默认'}</td>
                <td>{step.back?.join('、') || '—'}</td>
                <td>{modelText(step, models)}</td>
                <td>{owesText(step)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </section>
        <section aria-label="工作流说明">
          <h2>正文</h2>
          <div className="wf-markdown"><SafeSessionMarkdown text={bodyOf(files)}/></div>
        </section>
        {briefs.length > 0 && <section aria-label="步骤说明">
          <h2>说明文件</h2>
          {briefs.map(([path, text]) => <details key={path} className="wf-brief">
            <summary><code>{path}</code></summary>
            <div className="wf-markdown"><SafeSessionMarkdown text={text}/></div>
          </details>)}
        </section>}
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
