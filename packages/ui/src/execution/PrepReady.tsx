import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cardStatuses, errorText, startable, submitRefusal, workedBySession } from '@polyforge/contract';
import type { CardRow, PrepAction, SubmitReply, SubmitStage, TicketBrief, TicketReview, WorkRow } from '@polyforge/contract';
import { HostError, hostJson, writeRefused } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, SafeSessionMarkdown, toast, useClosed } from '@polyforge/ui/kit/components';

type PrepTarget = { wi: string; profile: string; workspace?: string };

/** The one write of a person's decision on a ticket: the host's `POST /api/polyforge/prep`. */
function prepRequest({ wi, profile, workspace }: PrepTarget, action: PrepAction, approve = false) {
  return hostJson('/api/polyforge/prep', { method: 'POST', body: {
    wi, profile, ...(workspace ? { workspace } : {}), action, ...(approve ? { approve: true } : {}),
  } });
}

/** Why a decision wrote nothing: the person may not decide it, or the ticket moved on meanwhile; else the host's own words. */
function prepRefusal(error: Error): string {
  const status = error instanceof HostError ? error.status : undefined;
  if (status === 403) return '只有工单的报告人、项目维护者或管理员能做这一步，什么都没有改。';
  if (status === 409) return '没有放行：工单可能已经变了，或者主机不允许这一步，原因见下。刷新后再看。';
  return '主机拒绝了这次操作，什么都没有改。';
}

/** `close`: a failed close, refused or without a readable answer. */
type Failure = { error: string; detail?: string; stage?: SubmitStage; close?: 'refused' | 'unknown' };

/** A failed confirmation as the page shows it: refused (nothing written) or unknown (it may have been written). */
function prepFailure(error: unknown): Failure {
  return writeRefused(error) ? { error: prepRefusal(error), detail: error.message } : { error: `无法确认是否已记下：${errorText(error)}` };
}

/** A failed submit: before the ticket turned ready, after it, or without a readable answer; each can be sent again. */
function submitFailure(error: unknown): Failure {
  const refusal = error instanceof HostError ? submitRefusal(error.body) : undefined;
  if (refusal) return { stage: refusal.stage, detail: refusal.reason, error: refusal.stage === 'before_ready'
    ? '没有开跑，工单没有变。原因见下，处理后可以再点一次。' : '没有跑起来，原因见下。' };
  return writeRefused(error) ? prepFailure(error) : { error: `没有收到结果，可能已经开跑：${errorText(error).replace(/。$/, '')}。可以再点一次，不会重复开跑。` };
}

/** A failed close: refused in the host's own words, which say all there is to say, or without a readable answer. */
function closeFailure(error: unknown): Failure {
  return writeRefused(error) ? { error: `没有关票：${error.message}`, close: 'refused' }
    : { error: `没有收到结果，可能已经关掉：${errorText(error).replace(/。$/, '')}。可以再点一次。`, close: 'unknown' };
}

/** The host's two fixed reasons for a wait; any other shows as it comes. */
const queuedWords: Record<string, string> = { 'starting on this host': '正在开跑', 'waiting for a free execution slot': '等空位' };

/** Submits a ticket and says in a toast that it runs or queues; `approve`: a maintainer agrees to what an AI filed. */
async function sendSubmit(target: PrepTarget, name: string, approve?: boolean) {
  const { state, queuedReason } = await prepRequest(target, 'submit', approve) as SubmitReply;
  toast(state === 'claimed' ? `${name} 已开跑` : `${name} 已提交，在排队${queuedReason ? `：${queuedWords[queuedReason] ?? queuedReason}` : ''}`);
}

export const toastClosed = (name: string) => toast(`${name} 已关票`);

/** Closes a ticket its owner checked and says so in a toast. */
async function sendClose(target: PrepTarget, name: string) {
  await prepRequest(target, 'close');
  toastClosed(name);
}

/** The close of a card in the 队列 tab; answers why the ticket is not closed, or nothing. */
export async function closeCard({ wi, slug, profile, workspace }: CardRow): Promise<Failure | undefined> {
  try { await sendClose({ wi: wi!, profile, workspace }, slug ?? wi!); } catch (error) { return closeFailure(error); }
}

/** The submit of a card in the 队列 tab; answers why the ticket does not run, in one line, or nothing. */
export async function submitCard({ wi, slug, profile, workspace, approval }: CardRow): Promise<Failure | undefined> {
  try { await sendSubmit({ wi: wi!, profile, workspace }, slug ?? wi!, approval); } catch (error) {
    const { stage, error: message, detail } = submitFailure(error);
    if (stage) return { error: `${stage === 'before_ready' ? '没有开跑' : '没有跑起来'}：${detail}` };
    return { error: detail ? `${message}（${detail}）` : message };
  }
}

/**
 * A refused submit in the words of the ticket's status as read after it: someone else may have moved it, and the AIHub
 * sends a ticket whose predecessor failed back in the write that made it ready.
 */
function refusedAs(status: string, stage: SubmitStage): string | undefined {
  if (status === 'draft') return '没有开跑，工单现在是草稿。原因见下。';
  if (stage === 'before_ready') return;
  return status === 'needs_owner' ? '没有跑起来，工单又回到等你确认。原因见下。' : '工单已经就绪，但还没跑起来。原因见下，可以再点一次「开跑」。';
}

/** Puts the focus a disabled button dropped back into the box when its write failed. */
function useFocusBack(failed: boolean, item?: WorkRow) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (failed && document.activeElement === document.body) box.current?.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true });
  }, [failed, item]);
  return box;
}

/** A decision's failure: the friendly refusal, and the host's original words visible when they say more (e.g. a refused dependency edge). */
function PrepFailure({ state }: { state: Partial<Failure> }) {
  if (!state.error) return null;
  const original = state.detail && state.detail.trim() !== state.error.trim() ? state.detail : undefined;
  return <>
    <ErrorDetail className="work-prep-ready-error" detail={state.detail}>{state.error}</ErrorDetail>
    {original && <p className="work-prep-ready-original">{original}</p>}
  </>;
}

function Brief({ brief, title }: { brief?: TicketBrief; title: string }) {
  return <div className="work-prep-brief">
    {brief ? <>
      <span><b>做什么：</b>{brief.what}</span>
      <span><b>为什么：</b>{brief.why}</span>
      <span><b>做完后：</b>{brief.after}</span>
    </> : <strong>{title}</strong>}
  </div>;
}

/** A plan review as written: its conclusion, what to change, or the owner's words for no review. */
function Review({ review }: { review: TicketReview }) {
  const label = review.verdict === 'waived' ? '没有审查' : review.verdict === 'pass' ? '审查结论' : '审查没过，要改的点';
  return <section className="work-prep-review" aria-label={label}>
    <strong>{label}</strong>
    <div className="work-prep-review-text" tabIndex={0}><SafeSessionMarkdown text={review.text} /></div>
  </section>;
}

/**
 * The AIHub's comment on a ticket it sent back because a predecessor failed (its opening words are the AIHub's
 * cascadeComment); a later review of the ticket has dealt with it.
 */
function predecessorComment(item: WorkRow): string | undefined {
  const comments = item.comments ?? [];
  const at = comments.findLastIndex(({ body }) => /^前置票 .*不会再完成/.test(body));
  if (at >= 0 && !comments.slice(at + 1).some(({ body }) => body.includes('等你确认'))) return comments[at].body;
}

/**
 * What a ticket that does not run asks of a person: a draft to be talked through, a reviewed ticket to be
 * confirmed (one click confirms and submits, a maintainer's approval included), a ready one that nothing holds to be
 * run, one whose start failed to be retried; a ready or queued one that waits says what for, and one that is done and
 * only waits for its owner's check is closed from here. One component through them all, so a refusal stays readable
 * when the ticket turned ready under it. `chat`: the page's 「在会话里聊」. onDecided follows every
 * answer, so the page reads the ticket again.
 */
export function PrepDecision({ item, workspace, chat, onDecided }: {
  item: WorkRow; workspace?: string; chat?: ReactNode; onDecided: () => void;
}) {
  const closed = useClosed();
  // `answered`: the ticket as shown when the answer came; the same object until the page has read it again.
  const [state, setState] = useState<Partial<Failure> & { sending?: true; accepted?: true; answered?: WorkRow }>({});
  const shown = useRef(item);
  shown.current = item;
  const name = item.slug ?? item.id, bySession = workedBySession(item.bundle);
  const reread = state.answered !== item;
  const display = item.displayStatus ?? item.status, reason = item.displayReason;
  // A draft and a ticket to be confirmed ask for that first, whatever became of an earlier start.
  const asks = item.status === 'draft' || item.status === 'needs_owner';
  const failed = !asks && display === 'start_failed', queued = !asks && display === 'queued', check = !asks && display === 'awaiting_check';
  // The start failed anew since the answer: that is the later word.
  const failure = failed && state.answered && state.answered.displayReason !== reason ? {}
    : state.stage && reread && !failed ? { ...state, error: refusedAs(item.status, state.stage) ?? state.error } : state;
  const box = useFocusBack(Boolean(state.error), item);
  const hidden = !asks && !failed && !check && !startable(display, reason);
  // Hidden with a card all the same: in the line or running, by someone else's submit.
  const going = display !== 'ready' && cardStatuses.some(({ value }) => value === display);
  useEffect(() => {
    if (!hidden || !state.error) return;
    if (state.close === 'refused') toast(`${name} ${state.error}`, { tone: 'error' });
    else if (state.close && item.status === 'done') toastClosed(name);
    else if (state.stage && !going) toast(`${name} 没有开跑：${state.detail}`, { tone: 'error' });
    setState({});
  }, [hidden, going, state, name, item.status]);
  async function decide() {
    setState({ sending: true });
    try {
      const target = { wi: item.id, profile: item.profile, workspace };
      await (check ? sendClose(target, name) : sendSubmit(target, name, item.approval));
      setState({ accepted: true, answered: shown.current });
      if (!closed.current) onDecided();
    } catch (error) {
      const failure = check ? closeFailure(error) : submitFailure(error);
      // The page moved to another ticket meanwhile: the reason has no other place to show.
      if (closed.current) return toast(`${name}：${failure.error}${failure.detail ? `（${failure.detail}）` : ''}`, { tone: 'error' });
      setState({ ...failure, answered: shown.current });
      onDecided();
    }
  }
  const accepted = state.accepted && !reread;
  const run = (label: string) => <Button kind="primary" size="small" className="work-prep-run" disabled={Boolean(state.sending) || accepted} onClick={() => void decide()}>
    {state.sending ? check ? '正在关票…' : '正在提交…' : accepted ? check ? '已关票' : '已提交' : label}</Button>;
  const { review } = item;

  if (!asks && display === 'ready' && reason) return <div className="work-callout work-prep-decision" role="group" aria-label="还不能开跑">
    <strong>{bySession ? '已经就绪' : '已经就绪，现在还不能开跑'}</strong><p>{reason}</p></div>;
  if (queued && reason) return <div className="work-callout work-prep-decision" role="group" aria-label="排队中"><p>{reason}</p></div>;
  if (hidden) return null;
  if (failed) return <div className="work-callout work-prep-decision" role="group" aria-label="没跑起来">
    {reason && !failure.detail && <p>{reason}</p>}
    <div ref={box} className="work-prep-actions">{run('重试')}<PrepFailure state={failure} /></div>
  </div>;
  if (check) return <div className="work-callout work-prep-decision" role="group" aria-label="等你核对">
    <p>{reason}</p>
    <div ref={box} className="work-prep-actions">{run('核对通过，关票')}<PrepFailure state={failure} /></div>
  </div>;
  if (item.status === 'draft') return <div className="work-callout work-prep-decision" role="group" aria-label="还没聊清楚">
    <strong>还没聊清楚</strong>
    <p>{bySession ? '由主会话做，在会话里说一声就开始。' : '先在会话里说清要做什么、怎么算做完，审查一遍后再由你确认开跑。'}</p>
    {review && (review.verdict === 'revise' || review.verdict === 'reject') && <Review review={review} />}
    <div ref={box} className="work-prep-actions">{chat ?? <span>现在还不能新建会话，稍后这里会出现「在会话里聊」。</span>}
      <PrepFailure state={failure} /></div>
  </div>;
  if (item.status === 'needs_owner') {
    const predecessor = predecessorComment(item);
    return <div className="work-callout work-prep-decision" role="group" aria-label="等你确认">
      <Brief brief={item.brief} title={item.goal || name} />
      <strong>等你确认</strong>
      {predecessor && <section className="work-prep-review" aria-label="前置票没有完成">
        <strong>前置票没有完成</strong><SafeSessionMarkdown text={predecessor} /></section>}
      {review && <Review review={review} />}
      {!item.bundle && <p>这张票还没有工作流，不能开跑：先在会话里审查一次，审查通过时会绑上。</p>}
      {bySession && <p>{reason}</p>}
      {item.bundle && !bySession && item.approval && <p>这张票是 AI 建的，点「确认并开跑」也表示你同意做这件事。</p>}
      <div ref={box} className="work-prep-actions">
        {item.bundle && !bySession && run('确认并开跑')}
        {chat}
        <PrepFailure state={failure} />
      </div>
    </div>;
  }
  return <div className="work-callout work-prep-decision" role="group" aria-label="还没开跑">
    <strong>已经就绪，还没开跑</strong>
    <div ref={box} className="work-prep-actions">{run('开跑')}<PrepFailure state={failure} /></div>
  </div>;
}

/** A version ticket's release confirmation: one click sends it, a refusal shows under the button. */
function ReadyButton({ target, label, sendingLabel, done, onReady }: {
  target: PrepTarget; label: string; sendingLabel: string; done: string; onReady: () => void;
}) {
  const [state, setState] = useState<Partial<Failure> & { sending?: true; done?: true }>({});
  const box = useFocusBack(Boolean(state.error));
  async function send() {
    setState({ sending: true });
    try {
      await prepRequest(target, 'confirm');
      toast(done);
      setState({ done: true });
      onReady();
    } catch (error) {
      setState(prepFailure(error));
    }
  }
  return <div ref={box} className="work-prep-actions">
    <Button kind="primary" size="small" disabled={Boolean(state.sending || state.done)} onClick={() => void send()}>
      {state.sending ? sendingLabel : state.done ? '已确认' : label}</Button>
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
    <ReadyButton target={target} label="确认发版" sendingLabel="正在确认…" done={`已确认发版：版本 ${version} 转为就绪`} onReady={onDecided} />
  </div>;
}
