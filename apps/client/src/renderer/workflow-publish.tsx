import { useEffect, useState } from 'react';
import { errorText, WriteRefused } from '../shared/contract.ts';
import { Button, Dialog, ErrorDetail, toast, useClosed } from './ui/index.ts';
import { findings as readFindings, publishDraft, publishPreviewOf, readPublishPreview, WorkflowRefusal } from './workflow-client.ts';
import type { Draft, Finding, PublishPreview } from './workflow-client.ts';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView, finalLabel, Findings, scenarioLabel } from './workflow-parts.tsx';

/**
 * 发布审阅 (WF design §6, owner 12-03). The host checks the rev again for the preview and answers the whole diff against the
 * published lane, the findings and the review items; every script is shown in full and marked, each item is confirmed on
 * its own, and only a preview the host calls publishable can be published. A preview that went stale meanwhile (new
 * content, a changed script, another lane published) comes back from the host and is reviewed again. ×, Esc and 取消
 * close it at any time (owner 12-03): the preview read is aborted; a publish under way goes on, and a toast says how it ended.
 */
export function PublishReview({ draft, onClose, onPublished }: {
  draft: Draft; onClose: () => void; onPublished: (lane: string, version: number) => void;
}) {
  const [preview, setPreview] = useState<PublishPreview>();
  const [readError, setReadError] = useState<string>();
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; failed?: Finding[]; stale?: true }>({});
  const [attempt, setAttempt] = useState(0);
  const closed = useClosed();
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setReadError(undefined);
    readPublishPreview(draft.id, controller.signal).then(value => { if (!controller.signal.aborted) setPreview(value); },
      error => { if (!controller.signal.aborted) setReadError(errorText(error)); });
    return () => controller.abort();
  }, [draft.id, attempt]);

  const items = preview ? reviewChecklist(preview.review) : [];
  // The simulation shown is the one of the rev under review, if it ran.
  const simulated = preview && draft.rev.rev === preview.rev ? draft.rev.simulate : null;
  const scenarios = simulated?.scenarios ?? [];
  const failedScenarios = scenarios.filter(run => !run.ok);
  const errors = preview?.findings.filter(item => item.severity === 'error').length ?? 0;
  const ready = Boolean(preview?.ok) && reviewed && items.every(item => confirmed.has(item.id)) && !state.sending;
  const toggle = (id: string, on: boolean) => setConfirmed(current => {
    const next = new Set(current);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  async function publish() {
    if (!preview) return;
    setState({ sending: true });
    try {
      const result = await publishDraft(draft.id, preview);
      if (closed.current) toast(`已发布 ${result.lane} v${result.version}`);
      else onPublished(result.lane, result.version);
    } catch (error) {
      if (closed.current) {
        toast(error instanceof WorkflowRefusal && error.code === 'stale-preview' ? `草稿或工作流在审阅期间变了，${draft.lane} 没有发布。`
          : error instanceof WorkflowRefusal && error.code === 'checks-failed' ? `主机重新校验未通过，${draft.lane} 没有发布。`
            : error instanceof WriteRefused ? `主机拒绝发布 ${draft.lane}，工作空间里的工作流未改动：${error.message}`
              : `无法确认 ${draft.lane} 是否已发布，请刷新列表核对：${errorText(error)}`, { tone: 'error' });
      } else if (error instanceof WorkflowRefusal && error.code === 'stale-preview' && error.body.preview) {
        // What the person reviewed is no longer what would be written: review the new preview from the start.
        setPreview(publishPreviewOf(error.body.preview));
        setConfirmed(new Set());
        setReviewed(false);
        setState({ stale: true });
      } else if (error instanceof WorkflowRefusal && error.code === 'checks-failed') {
        setState({ error: '主机重新校验未通过，没有发布。', failed: readFindings(error.body.findings) });
      } else {
        setState(error instanceof WriteRefused ? { error: '主机拒绝发布，工作空间里的工作流未改动。', detail: error.message }
          : { error: `无法确认是否已发布，请刷新列表核对：${errorText(error)}` });
      }
    }
  }

  return <Dialog title={`发布工作流 ${draft.lane}`} size="large" className="wf-publish" onClose={onClose}
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" disabled={!ready} onClick={() => void publish()}>{state.sending ? '正在发布…' : preview ? `发布 rev ${preview.rev}` : '发布'}</Button>
    </>}>
    {readError ? <ErrorDetail>{`无法读取发布预览：${readError}`}</ErrorDetail> : !preview ? <p className="wf-muted" role="status">正在重新校验并生成发布预览…</p> : <>
      <p className="wf-muted">发布到工作空间 <code>{draft.workspace}</code> 的 <code>.polyforge/workflows/{draft.lane}/</code>
        {preview.target.exists ? `，替换当前发布版${preview.target.version ? `（v${preview.target.version}）` : ''}` : '（新工作流）'}。
        仅本主机可执行；已在运行的工单不受影响，之后认领或恢复的工单使用新版本。</p>
      {state.stale && <p className="wf-error" role="alert">草稿或工作空间里的工作流在审阅期间变了，下面是新的预览，请重新审阅。</p>}
      {preview.refusal && <p className="wf-error" role="alert">不能发布：{preview.refusal}</p>}
      <section aria-label="校验结果" className="wf-publish-section">
        <h3>校验（rev {preview.rev}） {preview.ok ? <small className="wf-badge" data-tone="green">可以发布</small>
          : <small className="wf-badge" data-tone="red">{errors ? `${errors} 个错误` : '不能发布'}</small>}</h3>
        <Findings items={preview.findings} label="发布前校验结果" />
      </section>
      <section aria-label="模拟摘要" className="wf-publish-section">
        <h3>模拟运行 {scenarios.length ? <small className="wf-badge" data-tone={failedScenarios.length ? 'amber' : 'green'}>
          {scenarios.length - failedScenarios.length}/{scenarios.length} 通过</small> : null}</h3>
        {scenarios.length ? <ul className="wf-scenario-summary">{scenarios.map(run => <li key={run.name} data-ok={run.ok || undefined}>
          <span>{scenarioLabel(run)}</span><small>{finalLabel(run.final)} · 回退 {run.rewinds} · 人工点 {run.asks}{run.ok ? '' : ' · 不符'}</small>
        </li>)}</ul> : <p className="wf-muted">rev {preview.rev} 尚未运行模拟。可以先在「测试案例」里运行。</p>}
      </section>
      {(preview.workItems.length > 0 || preview.queueIssues.length > 0) && <section aria-label="未完成的工单" className="wf-publish-section">
        <h3>使用这个工作流的未完成工单（{preview.workItems.length}）</h3>
        <ul className="wf-work-items">{preview.workItems.map(item => <li key={`${item.profile}:${item.id}`}>
          <code>{item.slug ?? item.id}</code><span>{item.goal}</span><small>{item.status}</small></li>)}</ul>
        {preview.queueIssues.map(issue => <p key={issue} className="wf-muted">{issue}</p>)}
        <p className="wf-muted">在跑的工单用认领时的快照，不受影响；恢复（resume）后会用新版本。</p>
      </section>}
      <section aria-label="需要逐项确认" className="wf-publish-section">
        <h3>需要逐项确认（{items.length}）</h3>
        {items.length ? <ul className="wf-review-items">
          {items.map(item => <li key={item.id} data-kind={item.kind}>
            <label><input type="checkbox" checked={confirmed.has(item.id)}
              disabled={Boolean(state.sending) || (item.kind === 'script' && item.content === undefined)}
              onChange={event => toggle(item.id, event.target.checked)} aria-label={`已审阅 ${item.title}`} />
              <span><strong>{item.kind === 'script' ? '脚本 ' : '高风险 '}{item.title}</strong><small>{item.detail}</small></span></label>
            {item.kind === 'script' && (item.content !== undefined
              ? <pre className="wf-script" aria-label={`脚本 ${item.title} 全文`}>{item.content}</pre>
              : <p className="wf-error" role="alert">主机没有给出这个脚本的内容，无法审阅。</p>)}
          </li>)}
        </ul> : <p className="wf-muted">没有脚本和高风险项。</p>}
      </section>
      <section aria-label="完整改动" className="wf-publish-section">
        <h3>完整改动（对比{preview.target.exists ? '当前发布版' : '空白'}）</h3>
        <DiffView files={preview.diff} label="发布改动" />
      </section>
      <label className="wf-review-all"><input type="checkbox" checked={reviewed} disabled={Boolean(state.sending) || !preview.ok}
        onChange={event => setReviewed(event.target.checked)} />我已审阅以上全部改动{items.length ? '，并逐项确认了脚本与高风险项' : ''}</label>
    </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
    {state.failed && <Findings items={state.failed} label="重新校验结果" />}
    {readError && <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>}
  </Dialog>;
}
