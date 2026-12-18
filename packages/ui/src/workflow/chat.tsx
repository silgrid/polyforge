import { useRef, useState } from 'react';
import { errorText, type LaneChatMessage, type LaneClient, type LaneDraft, type LaneDraftContent, type LaneDraftProposal, type LaneDraftUpdate } from '@polyforge/contract';
import { Button, Field } from '../kit/components/index.ts';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { contentKey } from './draft.ts';
import { runText } from './model.ts';
import type { WorkflowModels } from './types.ts';
type SessionApi = { change: (patch: LaneDraftUpdate) => void; flush: () => Promise<boolean>; adopt: (draft: LaneDraft) => void; adoptChat: (draft: LaneDraft, requestKey: string) => boolean;
  hold: (value: boolean) => void; snapshot: () => LaneDraft | undefined };
const text = (value: unknown) => value === undefined ? '未设置' : typeof value === 'string' ? value : JSON.stringify(value);
function lineDiff(label: string, before: string, after: string) {
  if (before === after) return [];
  const left = before.split('\n'), right = after.split('\n'), lines: string[] = [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    if (left[i] !== undefined && left[i] !== '' && right[i] !== undefined && right[i] !== '') lines.push(`${label} 第 ${i + 1} 行：${left[i]} → ${right[i]}`);
    else if (right[i] !== undefined && right[i] !== '') lines.push(`${label} 新增第 ${i + 1} 行：${right[i]}`);
    else if (left[i] !== undefined && left[i] !== '') lines.push(`${label} 删除第 ${i + 1} 行：${left[i]}`);
  }
  return lines;
}
const stepInfo = (step: LaneDraftContent['header']['steps'][number]) => {
  const parts = [`执行 ${runText[step.run]}`]; if (step.budget) parts.push(`时限 ${step.budget}`); if (step.back?.length) parts.push(`返工 ${step.back.join('、')}`); if (step.brief) parts.push(`说明路径 ${step.brief}`);
  const extra: Record<string, unknown> = { ...step }; for (const key of ['id', 'run', 'budget', 'back', 'brief']) delete extra[key]; for (const [key, value] of Object.entries(extra)) parts.push(`${key} ${text(value)}`); return parts.join('；');
};
export function diffContent(before: LaneDraftContent, after: LaneDraftContent): string[] {
  const lines: string[] = [];
  if (before.name !== after.name) lines.push(`名称：${before.name || '未命名'} → ${after.name || '未命名'}`); if (before.summary !== after.summary) lines.push(`说明：${before.summary || '（空）'} → ${after.summary || '（空）'}`);
  const oldSteps = new Map(before.header.steps.map(step => [step.id, step])), newSteps = new Map(after.header.steps.map(step => [step.id, step]));
  for (const [id, step] of newSteps) {
    const prev = oldSteps.get(id);
    if (!prev) { lines.push(`新增步骤 ${id || '未命名'}：${stepInfo(step)}`); continue; }
    const parts: string[] = [], left: Record<string, unknown> = { ...prev }, right: Record<string, unknown> = { ...step };
    if (prev.run !== step.run) parts.push(`执行 ${runText[prev.run]} → ${runText[step.run]}`);
    if ((prev.budget ?? '') !== (step.budget ?? '')) parts.push(`时限 ${prev.budget || '主机默认'} → ${step.budget || '主机默认'}`);
    if ((prev.back ?? []).join(',') !== (step.back ?? []).join(',')) parts.push(`返工 ${prev.back?.join('、') || '无'} → ${step.back?.join('、') || '无'}`);
    if ((prev.brief ?? '') !== (step.brief ?? '')) parts.push(`说明路径 ${prev.brief || '无'} → ${step.brief || '无'}`);
    for (const key of ['id', 'run', 'budget', 'back', 'brief']) { delete left[key]; delete right[key]; }
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) parts.push(`${key} ${text(left[key])} → ${text(right[key])}`);
    if (parts.length) lines.push(`修改步骤 ${id || '未命名'}：${parts.join('；')}`);
  }
  for (const [id, prev] of oldSteps) if (!newSteps.has(id)) lines.push(`移除步骤 ${id || '未命名'}：${stepInfo(prev)}`);
  if (before.header.steps.map(step => step.id).join('\n') !== after.header.steps.map(step => step.id).join('\n')
    && oldSteps.size === newSteps.size && !lines.some(line => line.startsWith('新增步骤') || line.startsWith('移除步骤'))) lines.push('调整步骤顺序');
  const oldRest: Record<string, unknown> = { ...before.header }, newRest: Record<string, unknown> = { ...after.header };
  for (const key of ['steps', 'lane', 'format', 'summary']) { delete oldRest[key]; delete newRest[key]; }
  for (const key of new Set([...Object.keys(oldRest), ...Object.keys(newRest)])) if (JSON.stringify(oldRest[key]) !== JSON.stringify(newRest[key])) lines.push(`高级参数 ${key}：${text(oldRest[key])} → ${text(newRest[key])}`);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (!(path in before.files)) { lines.push(`新增说明 ${path}`); lines.push(...lineDiff(`说明 ${path}`, '', after.files[path])); } else if (!(path in after.files)) lines.push(`移除说明 ${path}`); else lines.push(...lineDiff(`说明 ${path}`, before.files[path], after.files[path]));
  }
  lines.push(...lineDiff('正文', before.body, after.body));
  return lines.length ? lines : ['与当前草稿没有内容差异'];
}
function modelNotice(models?: WorkflowModels) {
  if (!models) return '主机模型配置未知；仍可手动编辑。';
  if (models.error) return `模型配置读取失败（${models.error}）；仍可手动编辑。`;
  if (!models.host.length) return '主机未配置默认模型；AI 对话不可用，仍可手动编辑。';
  return `当前主机模型：${models.host.join(' → ')}`;
}
export function useDraftChat(client: LaneClient, models: WorkflowModels | undefined, session: SessionApi) {
  const [sending, setSending] = useState(false);
  const [pendingText, setPendingText] = useState<string>();
  const [chatError, setChatError] = useState('');
  const [failedText, setFailedText] = useState<string>();
  const [applying, setApplying] = useState<string>();
  const [applyErrors, setApplyErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const activeRef = useRef<Promise<void> | null>(null);
  async function runChat(message?: string, retry = false) {
    setChatError(''); setFailedText(undefined); setNotice('');
    const controller = new AbortController();
    controllerRef.current = controller; session.hold(true);
    setSending(true); setPendingText(retry ? undefined : message);
    const work = (async () => {
      try {
        if (!(await session.flush())) { setChatError('草稿尚未保存，无法发送；请先重试保存。'); if (!retry && message !== undefined) setFailedText(message); return; }
        if (controller.signal.aborted) { setChatError('已取消发送，可重试。'); if (!retry && message !== undefined) setFailedText(message); return; }
        const base = session.snapshot();
        if (!base) return;
        const requestKey = contentKey(base);
        const result = await client.chatDraft(base.id, retry ? { ifRevision: base.revision, retryLast: true }
          : { ifRevision: base.revision, message: message ?? '' }, controller.signal);
        if (controller.signal.aborted) throw new Error('已取消发送');
        if (session.adoptChat(result, requestKey)) { setChatError(''); setFailedText(undefined); }
        else setChatError('AI 回复期间草稿内容已在其他窗口更新，请选择载入最新草稿或用本地修改覆盖最新。');
      } catch (error) {
        if (controller.signal.aborted) setChatError('已取消发送，可重试。');
        else {
          const text = errorText(error);
          setChatError(/不可用|unavailable|模型|配置/i.test(text)
            ? `${text}；请检查主机模型配置或服务是否可用，仍可手动编辑。` : `${text}；仍可手动编辑。`);
        }
        if (!retry && message !== undefined) setFailedText(message);
      } finally {
        if (controllerRef.current === controller) controllerRef.current = undefined;
        session.hold(false); setSending(false); setPendingText(undefined);
      }
    })();
    activeRef.current = work; await work;
    if (activeRef.current === work) activeRef.current = null;
  }
  function send() {
    if (sending || applying || activeRef.current) return Promise.resolve();
    const message = (session.snapshot()?.input ?? '').trim();
    return message ? runChat(message) : Promise.resolve();
  }
  function retryLast() {
    if (sending || applying || activeRef.current) return Promise.resolve();
    if (failedText) return runChat(failedText);
    const current = session.snapshot();
    if (current?.conversation.at(-1)?.role === 'error') return runChat(undefined, true);
    const lastUser = [...(current?.conversation ?? [])].reverse().find(message => message.role === 'user');
    const text = lastUser && 'text' in lastUser ? lastUser.text : (current?.input ?? '').trim();
    return text ? runChat(text) : Promise.resolve();
  }
  function abortAndWait() {
    controllerRef.current?.abort();
    return activeRef.current ? activeRef.current.catch(() => {}) : Promise.resolve();
  }
  async function apply(proposal: LaneDraftProposal) {
    if (applying || sending || activeRef.current) return;
    setApplyErrors(previous => ({ ...previous, [proposal.id]: '' }));
    session.hold(true); setApplying(proposal.id);
    const work = (async () => {
      try {
        if (!(await session.flush())) { setApplyErrors(previous => ({ ...previous, [proposal.id]: '草稿尚未保存，无法应用建议。' })); return; }
        const base = session.snapshot();
        if (!base) return;
        const result = await client.applyProposal(base.id, { ifRevision: base.revision, proposalId: proposal.id });
        session.adopt(result); setNotice('已应用 AI 建议，尚未保存到本地。');
        setApplyErrors(previous => ({ ...previous, [proposal.id]: '' }));
      } catch (error) {
        const text = errorText(error);
        const stale = /过期|stale|revision|修订|\b409\b/i.test(text) || (error as { status?: number }).status === 409
          || (error as { code?: string }).code === 'lane-stale';
        setApplyErrors(previous => ({ ...previous, [proposal.id]: stale
          ? `建议已过期，未覆盖当前草稿（${text}）。请重新发送请求生成新建议。` : `无法应用建议：${text}` }));
      } finally { session.hold(false); setApplying(undefined); }
    })();
    activeRef.current = work; await work;
    if (activeRef.current === work) activeRef.current = null;
  }
  return { sending, pendingText, chatError, failedText, applying, applyErrors, notice, send, retryLast, abortAndWait, inFlight: () => !!controllerRef.current || !!activeRef.current, cancel: () => controllerRef.current?.abort(), apply };
}
export type DraftChat = ReturnType<typeof useDraftChat>;
export function ChatPanel({ draft, models, chat, folded, disabled, onInput }: {
  draft: LaneDraft; models?: WorkflowModels; chat: DraftChat; folded: boolean; disabled: boolean; onInput: (value: string) => void;
}) {
  const lastError = draft.conversation.at(-1)?.role === 'error';
  const showRetry = !chat.sending && (!!chat.chatError || lastError);
  return <section className="wf-chat" aria-label="AI 对话" hidden={folded}>
    <header className="wf-chat-head"><strong>AI 对话</strong></header>
    <p className={`wf-model-hint${models?.error || (models && !models.host.length) ? ' warn' : ''}`}>{modelNotice(models)}</p>
    <div className="wf-thread" aria-label="对话记录">
      {!draft.conversation.length && !chat.sending && <p className="wf-chat-empty">{draft.header.steps.length
        ? '描述你想调整的内容；发送后由主机已配置模型给出回答或修改建议。'
        : '描述你想完成的任务，或手动添加步骤；发送后由主机已配置模型起草。'}</p>}
      {draft.conversation.map(message => <Message key={message.id} message={message} draft={draft} chat={chat}/>)}
      {chat.pendingText && <p className="wf-msg me">{chat.pendingText}</p>}
      {chat.sending && <p className="wf-chat-status">等待模型回复…</p>}
      {chat.chatError && <p className="wf-msg error" role="alert">{chat.chatError}</p>}
    </div>
    <Field label="对话内容"><textarea aria-label="对话内容" rows={3} value={draft.input} disabled={disabled}
      placeholder="描述工作流或修改要求…" onChange={event => onInput(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void chat.send(); } }}/></Field>
    <div className="wf-chat-actions">
      {showRetry && <Button kind="secondary" onClick={() => void chat.retryLast()} disabled={disabled}>重试</Button>}
      {chat.sending && <Button kind="secondary" onClick={() => chat.cancel()}>取消</Button>}
      <Button kind="primary" busy={chat.sending} disabled={disabled || !draft.input.trim()} onClick={() => void chat.send()}>发送</Button>
    </div>
  </section>;
}
function Message({ message, draft, chat }: { message: LaneChatMessage; draft: LaneDraft; chat: DraftChat }) {
  return <article className={`wf-msg ${message.role}`}>
    {message.role === 'error' ? <p>{message.text}</p> : <SafeSessionMarkdown text={message.text}/>}
    {message.role === 'assistant' && message.proposal && <ProposalCard proposal={message.proposal} draft={draft} chat={chat}/>}
  </article>;
}
function ProposalCard({ proposal, draft, chat }: { proposal: LaneDraftProposal; draft: LaneDraft; chat: DraftChat }) {
  const changes = diffContent(draft, proposal), error = chat.applyErrors[proposal.id];
  return <section className="wf-proposal" aria-label="AI 建议">
    <p className="wf-proposal-title">建议：{proposal.name || '未命名'} · 基于修订 {proposal.baseRevision}</p>
    <ul className="wf-diff">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>
    {error && <p className="wf-error" role="alert">{error}</p>}
    <div className="wf-proposal-actions"><Button kind="primary" size="small" busy={chat.applying === proposal.id}
      disabled={!!chat.applying || chat.sending} onClick={() => void chat.apply(proposal)}>应用到草稿</Button></div>
  </section>;
}
