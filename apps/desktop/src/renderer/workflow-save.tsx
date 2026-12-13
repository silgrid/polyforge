import { useEffect, useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { connectionLost, HostError, writeRefused } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, toast, useClosed } from '@polyforge/ui/kit/components';
import { findings as readFindings, readSavePreview, saveDraft, savePreviewOf } from './workflow-client.ts';
import type { Draft, Finding, SavePreview } from './workflow-client.ts';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView, finalLabel, Findings, scenarioLabel } from './workflow-parts.tsx';
import { useReadAgain } from '@polyforge/ui/kit/browser';

/**
 * 保存到已安装. The host checks the rev again for the review and answers the installed lane
 * it replaces (or that it is a new one), the whole diff against it, the findings, the review items and why it cannot be
 * saved; every script is shown in full, and each item — a script, a high-risk key such as access looser than the
 * default — is ticked on its own before the save: saving is the owner's confirmation of what the lane may do here. A
 * review that went stale meanwhile (new content, a changed script) comes back from the host and is reviewed again.
 * ×, Esc and 取消 close it at any time: the review read is aborted; a save under way goes on, and a toast
 * says how it ended.
 */
export function SaveReview({ draft, onClose, onSaved }: { draft: Draft; onClose: () => void; onSaved: (lane: string) => void }) {
  const [preview, setPreview] = useState<SavePreview>();
  const [readError, setReadError] = useState<string>();
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState(false);
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; failed?: Finding[]; stale?: true }>({});
  const [attempt, setAttempt] = useState(0);
  const closed = useClosed();
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(() => setAttempt(value => value + 1));
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setReadError(undefined);
    setConfirmed(new Set());
    setReviewed(false);
    readSavePreview(draft.id, controller.signal).then(value => { if (!controller.signal.aborted) setPreview(value); }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setReadError(errorText(error));
    });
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

  async function save() {
    if (!preview) return;
    setState({ sending: true });
    try {
      const result = await saveDraft(draft.id, preview);
      if (closed.current) toast(`已保存 ${result.lane}，新领的工单按它运行`);
      else onSaved(result.lane);
    } catch (error) {
      if (closed.current) {
        toast(error instanceof HostError && error.code === 'stale-preview' ? `草稿在审阅期间变了，${draft.lane} 没有保存。`
          : error instanceof HostError && error.code === 'checks-failed' ? `主机重新校验未通过，${draft.lane} 没有保存。`
            : writeRefused(error) ? `主机拒绝保存 ${draft.lane}：${error.message}`
              : `无法确认 ${draft.lane} 是否已保存，请刷新列表核对：${errorText(error)}`, { tone: 'error' });
      } else if (error instanceof HostError && error.code === 'stale-preview' && error.body.preview) {
        // What the person reviewed is no longer what would be saved: review the new one from the start.
        setPreview(savePreviewOf(error.body.preview));
        setConfirmed(new Set());
        setReviewed(false);
        setState({ stale: true });
      } else if (error instanceof HostError && error.code === 'checks-failed') {
        setState({ error: '主机重新校验未通过，没有保存。', failed: readFindings(error.body.findings) });
      } else {
        setState(writeRefused(error) ? { error: '主机拒绝保存，什么都没有改。', detail: error.message }
          : { error: `无法确认是否已保存，请刷新列表核对：${errorText(error)}` });
      }
    }
  }

  return <Dialog title={`保存到已安装：${draft.lane}`} size="large" className="wf-publish" onClose={onClose}
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" disabled={!ready} onClick={() => void save()}>{state.sending ? '正在保存…' : '保存'}</Button>
    </>}>
    {readError ? <>
      <ErrorDetail>{`无法生成保存预览：${readError}`}</ErrorDetail>
      <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>
    </> : !preview ? <p className="wf-muted" role="status">正在重新校验并生成保存预览…</p> : <>
      <p className="wf-muted">{preview.exists
        ? `替换这台主机上已安装的 ${preview.lane}${preview.origin === 'factory' ? '（出厂工作流：保存后显示为「已修改」，随时可以换回出厂版本）' : ''}。`
        : `作为新的工作流 ${preview.lane} 装到这台主机上。`}之后新领的工单按它运行，已经在跑的工单不受影响。</p>
      {state.stale && <p className="wf-error" role="alert">草稿在审阅期间变了，下面是新的预览，请重新审阅。</p>}
      {preview.blockers.map(item => <p key={item} className="wf-error" role="alert">不能保存：{item}</p>)}
      <section aria-label="校验结果" className="wf-publish-section">
        <h3>校验（rev {preview.rev}） {preview.ok ? <small className="wf-badge" data-tone="green">可以保存</small>
          : <small className="wf-badge" data-tone="red">{errors ? `${errors} 个错误` : '不能保存'}</small>}</h3>
        <Findings items={preview.findings} label="保存前校验结果" />
      </section>
      <section aria-label="模拟摘要" className="wf-publish-section">
        <h3>模拟运行 {scenarios.length ? <small className="wf-badge" data-tone={failedScenarios.length ? 'amber' : 'green'}>
          {scenarios.length - failedScenarios.length}/{scenarios.length} 通过</small> : null}</h3>
        {scenarios.length ? <ul className="wf-scenario-summary">{scenarios.map(run => <li key={run.name} data-ok={run.ok || undefined}>
          <span>{scenarioLabel(run)}</span><small>{finalLabel(run.final)} · 回退 {run.rewinds}{run.ok ? '' : ' · 不符'}</small>
        </li>)}</ul> : <p className="wf-muted">rev {preview.rev} 尚未运行模拟。可以先在「测试案例」里运行。</p>}
      </section>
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
        <h3>完整改动（对比{preview.exists ? '已安装的版本' : '空白'}）</h3>
        <DiffView files={preview.diff} label="保存改动" />
      </section>
      <label className="wf-review-all"><input type="checkbox" checked={reviewed} disabled={Boolean(state.sending) || !preview.ok}
        onChange={event => setReviewed(event.target.checked)} />我已审阅以上全部改动{items.length ? '，并逐项确认了脚本与高风险项' : ''}</label>
    </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
    {state.failed && <Findings items={state.failed} label="重新校验结果" />}
  </Dialog>;
}
