import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { connectionLost, HostError, writeRefused } from './host-login.ts';
import { Button, Dialog, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { findings as readFindings, hubName, publishDraft, publishPreviewOf, readPublishPreview, registryAbsent } from './workflow-client.ts';
import { looserText } from './workflow-install.tsx';
import type { Draft, Finding, PublishPreview } from './workflow-client.ts';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView, finalLabel, Findings, scenarioLabel } from './workflow-parts.tsx';
import { useReadAgain } from './after-outage.ts';

/**
 * 发布到 AIHub (inv/dev31/workflow-design.md §5.2 发布; WF design §6, owner 12-03). The host checks the rev again for the
 * review and answers, for the chosen AIHub (a choice only when the workspace maps several), the version it would become
 * and the one it is based on (「基于 vN」, the optimistic lock), the whole diff against that version, the findings, the
 * review items and why it cannot be published; every script is shown in full and marked, each item is confirmed on its
 * own. A review that went stale meanwhile (new content, a changed script, a version published meanwhile) comes back from
 * the host and is reviewed again. An AIHub too old for public workflows says so and nothing can be published to it.
 * ×, Esc and 取消 close it at any time (owner 12-03): the review read is aborted; a publish under way goes on, and a toast
 * says how it ended.
 */
export function PublishReview({ draft, onClose, onPublished }: {
  draft: Draft; onClose: () => void; onPublished: (lane: string, version: number, profile: string, installed: string) => void;
}) {
  const [profile, setProfile] = useState<string>();
  // The AIHub the last review (or refusal) was for: the selector shows it.
  const [chosen, setChosen] = useState<string>();
  // A new workflow's scope: a project of the workspace's (the host's default, the first) unless global is chosen.
  const [scope, setScope] = useState<{ scope: 'global' | 'project'; project?: string }>();
  const [preview, setPreview] = useState<PublishPreview>();
  const [profiles, setProfiles] = useState<PublishPreview['profiles']>([]);
  const [readError, setReadError] = useState<{ text: string; absent: boolean }>();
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
    readPublishPreview(draft.id, { profile, ...scope }, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setPreview(value);
      setProfiles(value.profiles);
      setChosen(value.profile);
    }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setReadError({ text: errorText(error), absent: registryAbsent(error) });
      // The host names the AIHubs on a refusal too: an old one chosen by default leaves the others choosable.
      const choices = error instanceof HostError && Array.isArray(error.body.profiles) ? publishPreviewOf({ contentHash: '', reviewHash: '', profile: '',
        profiles: error.body.profiles }).profiles : [];
      if (choices.length) setProfiles(choices);
      if (error instanceof HostError && typeof error.body.profile === 'string') setChosen(error.body.profile);
    });
    return () => controller.abort();
  }, [draft.id, profile, scope?.scope, scope?.project, attempt]);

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
  const target = preview && profiles.find(row => row.profile === preview.profile);
  const hub = target ? hubName(target) : preview ? `AIHub ${preview.profile}` : 'AIHub';

  async function publish() {
    if (!preview) return;
    setState({ sending: true });
    try {
      const result = await publishDraft(draft.id, preview);
      const installed = preview.scope === 'project' && preview.base === 0 && preview.project ? `并安装到项目 ${preview.project}` : '';
      if (closed.current) toast(`已发布 ${result.lane} v${result.version}${installed}`);
      else onPublished(result.lane, result.version, result.profile, installed);
    } catch (error) {
      if (closed.current) {
        toast(error instanceof HostError && error.code === 'stale-preview' ? `草稿或 AIHub 上的版本在审阅期间变了，${draft.lane} 没有发布。`
          : error instanceof HostError && error.code === 'checks-failed' ? `主机重新校验未通过，${draft.lane} 没有发布。`
            : writeRefused(error) ? `AIHub 拒绝发布 ${draft.lane}：${error.message}`
              : `无法确认 ${draft.lane} 是否已发布，请刷新列表核对：${errorText(error)}`, { tone: 'error' });
      } else if (error instanceof HostError && error.code === 'stale-preview' && error.body.preview) {
        // What the person reviewed is no longer what would be published: review the new one from the start.
        setPreview(publishPreviewOf(error.body.preview));
        setConfirmed(new Set());
        setReviewed(false);
        setState({ stale: true });
      } else if (error instanceof HostError && error.code === 'checks-failed') {
        setState({ error: '主机重新校验未通过，没有发布。', failed: readFindings(error.body.findings) });
      } else {
        setState(writeRefused(error) ? { error: 'AIHub 拒绝发布，什么都没有改。', detail: error.message }
          : { error: `无法确认是否已发布，请刷新列表核对：${errorText(error)}` });
      }
    }
  }

  return <Dialog title={`发布到 AIHub：${draft.lane}`} size="large" className="wf-publish" onClose={onClose}
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" disabled={!ready} onClick={() => void publish()}>{state.sending ? '正在发布…' : preview ? `发布为 v${preview.version}` : '发布'}</Button>
    </>}>
    {profiles.length > 1 && <Field label="发布到"><select aria-label="发布到" value={chosen ?? profile ?? ''} disabled={Boolean(state.sending)}
      onChange={event => setProfile(event.target.value)}>{profiles.map(row => <option key={row.profile} value={row.profile}>{hubName(row)}</option>)}</select></Field>}
    {readError ? <>
      <ErrorDetail>{readError.absent ? readError.text : `无法生成发布预览：${readError.text}`}</ErrorDetail>
      {!readError.absent && <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>}
    </> : !preview ? <p className="wf-muted" role="status">正在重新校验并生成发布预览…</p> : <>
      <p className="wf-muted">发布到 {hub} 的公共工作流 <code>{preview.name}</code>：{preview.exists
        ? `新版本 v${preview.version}，基于 v${preview.base}（发布者 ${preview.publisher || '-'}）。`
        : '新的公共工作流，第一个版本 v1。'}名字在 AIHub 上唯一，版本发布后不可修改，只有原发布者能加版本。</p>
      {preview.exists ? <p className="wf-muted">范围：{preview.project ? `项目 ${preview.project}（新版本沿用）` : '全局（新版本沿用）'}。
        项目安装或升级到这个版本后，新工单才会用它。</p>
        : <fieldset className="wf-publish-section wf-scope"><legend>范围</legend>
          <label className="wf-review-all"><input type="radio" name="wf-scope" checked={preview.scope === 'project'} disabled={Boolean(state.sending) || !preview.projects.length}
            onChange={() => setScope({ scope: 'project', project: preview.project ?? preview.projects[0] })} />
            项目{preview.projects.length > 1 ? '' : preview.projects[0] ? ` ${preview.projects[0]}` : '（这个工作空间在该 AIHub 上没有映射项目）'}：只有项目成员看得到，发布后同时安装到这个项目</label>
          {preview.scope === 'project' && preview.projects.length > 1 && <select aria-label="项目" value={preview.project ?? ''} disabled={Boolean(state.sending)}
            onChange={event => setScope({ scope: 'project', project: event.target.value })}>{preview.projects.map(item => <option key={item} value={item}>{item}</option>)}</select>}
          <label className="wf-review-all"><input type="radio" name="wf-scope" checked={preview.scope === 'global'} disabled={Boolean(state.sending)}
            onChange={() => setScope({ scope: 'global' })} />全局：{hub} 上所有人看得到，各项目自行安装</label>
        </fieldset>}
      {preview.derivedFrom && preview.base === 0 && <p className="wf-muted">派生自 <code>{preview.derivedFrom}</code></p>}
      {state.stale && <p className="wf-error" role="alert">草稿或 AIHub 上的版本在审阅期间变了，下面是新的预览，请重新审阅。</p>}
      {preview.blockers.map(item => <p key={item} className="wf-error" role="alert">不能发布：{item}</p>)}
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
      {preview.looser.length > 0 && <section aria-label="放宽项" className="wf-publish-section">
        <h3>比默认宽松的步骤权限（{preview.looser.length}）</h3>
        <ul>{preview.looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
        <p className="wf-muted">安装或克隆它的人会看到这些放宽项并须确认；认领它的主机没确认过就把工单停在搁置。</p>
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
        <h3>完整改动（对比{preview.exists ? ` v${preview.base}` : '空白'}）</h3>
        <DiffView files={preview.diff} label="发布改动" />
      </section>
      <label className="wf-review-all"><input type="checkbox" checked={reviewed} disabled={Boolean(state.sending) || !preview.ok}
        onChange={event => setReviewed(event.target.checked)} />我已审阅以上全部改动{items.length ? '，并逐项确认了脚本与高风险项' : ''}</label>
    </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
    {state.failed && <Findings items={state.failed} label="重新校验结果" />}
  </Dialog>;
}
