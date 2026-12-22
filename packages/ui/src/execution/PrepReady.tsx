import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { TicketBrief } from '@polyforge/contract';
import { HostError, hostJson, writeRefused } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, toast } from '@polyforge/ui/kit/components';

/**
 * A work item waiting on a person (needs_owner) moved on to ready: the host's `POST /api/polyforge/prep` confirm, the
 * in-process `pf file analysis confirm` — every recommendation written into 「已定」, `approve` a maintainer's approval
 * of an AI-started ticket, `bundle` the lane bound in the same write. Any page that lets a person release such a work
 * item uses this one write and this one button, so the refusals read the same everywhere.
 */
export type PrepTarget = { wi: string; profile: string; workspace?: string };

export function prepRequest(target: PrepTarget, action: 'confirm' | 'answer', extra: { text?: string; approve?: boolean; bundle?: string } = {}) {
  const { wi, profile, workspace } = target;
  return hostJson('/api/polyforge/prep', { method: 'POST', body: {
    wi, profile, ...(workspace ? { workspace } : {}), action,
    ...(extra.text !== undefined ? { text: extra.text } : {}), ...(extra.approve ? { approve: true } : {}), ...(extra.bundle ? { bundle: extra.bundle } : {}),
  } });
}

/** Why a preparation decision wrote nothing: the person may not decide it, or the ticket moved on meanwhile; else the host's own words. */
export function prepRefusal(error: Error): string {
  const status = error instanceof HostError ? error.status : undefined;
  if (status === 403) return '只有工单的报告人、项目维护者或管理员能做这一步，什么都没有改。';
  if (status === 409) return '没有放行：工单可能已经变了，或者主机不允许这一步，原因见下。刷新后再看。';
  return '主机拒绝了这次操作，什么都没有改。';
}

/** A failed decision as the page shows it: refused (nothing written) or unknown (it may have been written). */
export function prepFailure(error: unknown): { error: string; detail?: string } {
  return writeRefused(error) ? { error: prepRefusal(error), detail: error.message } : { error: `无法确认是否已记下：${errorText(error)}` };
}

/** A decision's failure: the friendly refusal, and the host's original words visible when they say more (e.g. a refused dependency edge). */
function PrepFailure({ state }: { state: { error?: string; detail?: string } }) {
  if (!state.error) return null;
  const original = state.detail && state.detail.trim() !== state.error.trim() ? state.detail : undefined;
  return <>
    <ErrorDetail className="work-prep-ready-error" detail={state.detail}>{state.error}</ErrorDetail>
    {original && <p className="work-prep-ready-original">{original}</p>}
  </>;
}

/**
 * The 「待人回答 → 就绪」 button: one click sends the confirm, toasts `done`, then `onReady`; a failure shows under the
 * button. `busy` reports a send in flight so a page can hold its other actions meanwhile.
 */
export function ReadyButton({ target, label, sendingLabel = '正在放行…', done, approve, bundle, disabled, onReady, onBusy }: {
  target: PrepTarget; label: string; sendingLabel?: string; done: string; approve?: boolean; bundle?: string; disabled?: boolean;
  onReady: () => void; onBusy?: (busy: boolean) => void;
}) {
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  async function send() {
    setState({ sending: true });
    onBusy?.(true);
    try {
      await prepRequest(target, 'confirm', { approve, bundle });
      toast(done);
      setState({});
      onReady();
    } catch (error) {
      setState(prepFailure(error));
    } finally {
      onBusy?.(false);
    }
  }
  return <>
    <Button kind="primary" size="small" disabled={Boolean(state.sending) || disabled} onClick={() => void send()}>
      {state.sending ? sendingLabel : label}</Button>
    <PrepFailure state={state} />
  </>;
}

export type PrepLanes = (workspace: string, project: string, signal: AbortSignal) => Promise<readonly { name: string }[]>;

/**
 * 待人回答: the preparation put questions to a person (they are in the work item's comments). The three brief lines show
 * at the top (the ticket title when it has none); 可以跑 accepts every recommendation; 回答并重新分析 records the
 * answers and lets the analysis update its plan. A work item an AI started also needs a maintainer's approval, given
 * with either; the AIHub refuses it from anyone else. A ticket filed without a lane (`suggested`: the lane its analysis
 * named, '' none) is confirmed with a lane, the suggested one unless the person picks another; the lane is bound in the
 * same write.
 */
export function PrepDecision({ wi, profile, project, workspace, aiStarted, onDecided, suggested, asks, lanes, brief, title }: {
  wi: string; profile: string; project: string; workspace?: string; aiStarted: boolean; onDecided: () => void; suggested?: string;
  asks?: readonly { trigger: string; text: string }[];
  /** The three plain-language lines from the ticket body; `title` shows instead when it has none. */
  brief?: TicketBrief; title?: string;
  /** The lanes a person may pick instead of the suggested one, injected by the composition (this host's own list). */
  lanes?: PrepLanes;
}) {
  const [text, setText] = useState('');
  const [approve, setApprove] = useState(false);
  const [lane, setLane] = useState(suggested ?? '');
  const [names, setNames] = useState<string[]>([]);
  const [releasing, setReleasing] = useState(false);
  const [state, setState] = useState<{ sending?: 'answer'; error?: string; detail?: string }>({});
  const target = { wi, profile, ...(workspace ? { workspace } : {}) };
  const choosing = suggested !== undefined;
  useEffect(() => {
    if (!choosing || !workspace || !lanes) return;
    const controller = new AbortController();
    // the lanes a person may pick instead: this host's installed lanes, then the workspace's own
    lanes(workspace, project, controller.signal).then(list => {
      if (controller.signal.aborted) return;
      setNames(list.map(row => row.name));
    }, () => undefined);
    return () => controller.abort();
  }, [choosing, workspace, profile, project, lanes]);
  const blocked = (aiStarted && !approve) || (choosing && !lane);
  async function answer() {
    setState({ sending: 'answer' });
    try {
      await prepRequest(target, 'answer', { text, approve });
      toast('已记下回答，工单回到草稿重新分析');
      setState({});
      setText('');
      onDecided();
    } catch (error) {
      setState(prepFailure(error));
    }
  }
  const options = lane && !names.includes(lane) ? [lane, ...names] : names;
  return <div className="work-callout work-prep-decision" role="group" aria-label="待人回答">
    <div className="work-prep-brief">
      {brief ? <>
        <span><b>做什么：</b>{brief.what}</span>
        <span><b>为什么：</b>{brief.why}</span>
        <span><b>做完后：</b>{brief.after}</span>
      </> : <strong>{title}</strong>}
    </div>
    <strong>等你确认</strong>
    <p>主机检查出的其他问题（例如前置票失败、报告缺项）写在工单评论里。有不同意见就写下回答，分析会据此更新方案。</p>
    {asks && asks.length > 0 && <ol className="work-prep-asks" aria-label="问人清单">
      {asks.map((ask, index) => <li key={index}><span className="work-prep-trigger">{ask.trigger}</span>{ask.text}</li>)}</ol>}
    {choosing && <label className="work-prep-lane">工作流
      <select aria-label="工作流" value={lane} onChange={event => setLane(event.target.value)}>
        {!lane && <option value="">分析没有建议，请选一个</option>}
        {options.map(name => <option key={name} value={name}>{name === suggested ? `${name}（分析建议）` : name}</option>)}
      </select></label>}
    {aiStarted && <label className="work-prep-approve"><input type="checkbox" checked={approve} onChange={event => setApprove(event.target.checked)} />
      同意立项（这张工单由 AI 发起，需要维护者同意）</label>}
    <textarea aria-label="回答" rows={4} value={text} onChange={event => setText(event.target.value)} placeholder="写下你的回答（可选）" />
    <div className="work-prep-actions">
      <ReadyButton target={target} label={choosing ? '绑定工作流并放行' : '可以跑'} approve={approve} bundle={choosing && lane ? lane : undefined}
        done={choosing ? `已绑定工作流 ${lane} 并放行，工单转为就绪` : '已放行，工单转为就绪'}
        disabled={Boolean(state.sending) || blocked} onBusy={setReleasing} onReady={onDecided} />
      {asks && asks.length > 0 && <span className="work-prep-accept">会接受上面每条推荐</span>}
      <Button size="small" disabled={Boolean(state.sending) || releasing || !text.trim()} onClick={() => void answer()}>
        {state.sending === 'answer' ? '正在提交…' : '回答并重新分析'}</Button>
    </div>
    <PrepFailure state={state} />
  </div>;
}

/**
 * A version ticket the release gate handed over (needs_owner): its confirmation is a maintainer's release
 * confirmation — the host judges the gate again, then binds the release lane and makes the ticket ready in one write.
 */
export function ReleaseDecision({ wi, profile, workspace, version, onDecided }: {
  wi: string; profile: string; workspace?: string; version: string; onDecided: () => void;
}) {
  const target = { wi, profile, ...(workspace ? { workspace } : {}) };
  return <div className="work-callout work-prep-decision" role="group" aria-label="确认发版">
    <strong>版本 {version} 在等维护者确认发版</strong>
    <p>发版门禁的第 1–5 项已经通过，结论写在正文的「发版门禁」一节。确认时主机会再查一遍，通过后绑定发版工作流、转为就绪，随后开始发版。只有项目维护者或管理员能确认。</p>
    <div className="work-prep-actions">
      <ReadyButton target={target} label="确认发版" sendingLabel="正在确认…" done={`已确认发版：版本 ${version} 转为就绪`} onReady={onDecided} />
    </div>
  </div>;
}
