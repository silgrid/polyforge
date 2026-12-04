import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Message } from '../shared/contract.ts';
import { copyText } from './clipboard.ts';
import { HistoryImages } from './HistoryImages.tsx';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { SessionIcon } from './SessionIcon.tsx';
import { fileKind, previewSessionFile, sentAttachments } from './session-upload.ts';
import type { FilePreview, SentAttachment } from './session-upload.ts';

const messageTime = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const copiedMs = 1_500;
/** What a tap on a message presses itself, rather than showing or hiding the message's actions. */
const pressable = 'a, button, input, textarea, select, summary, label, [role="button"]';

/** The streamed reply's text blocks by content index. */
export type Blocks = Record<number, string>;

/**
 * The reply still streaming, kept out of SessionView's state: a chunk renders only the streaming row (StreamingMessage),
 * not the view and its history (review R1-15). The view keeps only whether there is streamed text.
 */
export class StreamedReply {
  private blocks: Blocks = {};
  text = '';
  private readonly listeners = new Set<(text: string) => void>();

  /** Returns whether any text is streamed now. */
  update(next: Blocks | ((blocks: Blocks) => Blocks)): boolean {
    this.blocks = typeof next === 'function' ? next(this.blocks) : next;
    this.text = Object.values(this.blocks).join('\n');
    for (const listener of this.listeners) listener(this.text);
    return this.text !== '';
  }

  subscribe(listener: (text: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

/** A file the message referenced by upload path, with a lazily read text preview. */
function AttachmentRecord({ attachment, sessionId }: { attachment: SentAttachment; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ value: FilePreview } | { error: string }>();
  useEffect(() => {
    if (!open || preview) return;
    const controller = new AbortController();
    previewSessionFile(sessionId, attachment.path, controller.signal).then(value => setPreview({ value }), failure => {
      if (!controller.signal.aborted) setPreview({ error: errorText(failure) });
    });
    return () => controller.abort();
  }, [open, preview, sessionId, attachment.path]);
  return <details className="session-attachment-record" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <SessionIcon name="file" />
      <span className="session-attachment-record-title" title={attachment.path}>附件 · {attachment.name}</span>
      <span className="session-attachment-kind">{fileKind(attachment.name)}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-attachment-record-body">
      <p><code>{attachment.path}</code></p>
      {!preview ? <p role="status">正在读取预览…</p>
        : 'error' in preview ? <p role="alert">{preview.error}</p>
          : <>
            <pre tabIndex={0} aria-label={`附件预览 ${attachment.name}`}>{preview.value.text}</pre>
            {preview.value.truncated && <p>仅预览开头 64 KB。</p>}
          </>}
    </div>
  </details>;
}

/** The streaming reply's row: it renders for each chunk on its own, and keeps the thread's tail in view (`onGrow`). */
export function StreamingMessage({ reply, sessionId, onError, onGrow }: {
  reply: StreamedReply; sessionId: string; onError: (message: string) => void; onGrow: () => void;
}) {
  const [text, setText] = useState(reply.text);
  useLayoutEffect(() => {
    setText(reply.text);
    return reply.subscribe(setText);
  }, [reply]);
  useLayoutEffect(() => { onGrow(); }, [text, onGrow]);
  const value = useMemo<Message>(() => ({ role: 'assistant', text }), [text]);
  return <MessageRow value={value} sessionId={sessionId} streaming onError={onError} />;
}

/** A user message's 「从此处编辑」 and 「新会话」, the same functions for every row and render. */
export type MessageActions = { edit: (message: Message) => void; cancelEdit: () => void; fork: (entryId: string) => void };

/** Memoized: a finished row renders again only when its own props change, not for each streamed chunk or call update. */
export const MessageRow = memo(function MessageRow({ value, switchedName, switchedTitle, targetId, selected, onError, streaming = false,
  messageKey, sessionId, final = false, actions, edit, fork }: {
  value: Message; targetId?: string; selected?: boolean; onError: (message: string) => void; streaming?: boolean;
  /** A reply continues its turn under the turn's head; one written by another model than the reply before it names it. */
  switchedName?: string;
  switchedTitle?: string;
  /** Identifies the row when a tab restores its reading position. */
  messageKey?: string;
  /** The session whose working directory holds the message's attachments (their previews). */
  sessionId: string;
  /**
   * A reply that answers its ended turn keeps its actions row under it, with its time (pi-web: the time on the last reply
   * of a turn); the replies before it, and those of a turn still running, float 复制 at their top right instead.
   */
  final?: boolean;
  actions?: MessageActions;
  /** 「从此处编辑」 for a user message in the history: `editing` while the composer holds its edit, `locked` when it cannot start. */
  edit?: 'ready' | 'locked' | 'editing';
  /** 「新会话」 for a user message in the history: `busy` while it creates the session, `locked` when it cannot start. */
  fork?: 'ready' | 'locked' | 'busy';
}) {
  const assistant = value.role === 'assistant';
  const [copied, setCopied] = useState(false);
  const sent = assistant ? undefined : sentAttachments(value.text);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), copiedMs);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await copyText(value.text);
      setCopied(true);
    } catch { onError('复制失败，请手动复制。'); }
  }
  // pi-web's message actions: 复制 · 从此处编辑 · 新会话 · time under a prompt; 复制 · time under a turn's answer.
  const time = value.timestamp !== undefined && (!assistant || final) && !streaming
    ? <time dateTime={new Date(value.timestamp).toISOString()}>{messageTime.format(value.timestamp)}</time> : null;
  const canCopy = !streaming && Boolean(value.text.trim());
  // A phone has no hover (owner 2026-12-04): a tap on the message shows its actions, as hovering it does on a desktop
  // (session-view.css), and a second tap or a tap elsewhere hides them; a tap on its own buttons or links does neither.
  const [shown, setShown] = useState(false);
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!shown) return;
    const away = (event: PointerEvent) => {
      if (!(event.target instanceof Node && row.current?.contains(event.target))) setShown(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [shown]);
  const tap = (event: MouseEvent<HTMLElement>) => {
    if (!(canCopy || edit || fork) || !matchMedia('(hover: none)').matches) return;
    if (event.target instanceof Element && event.target.closest(pressable)) return;
    setShown(on => !on);
  };
  return <article ref={row} className="session-message" data-role={value.role} data-streaming={streaming || undefined} id={targetId}
    data-message-key={messageKey} data-selected={selected || undefined} data-editing={edit === 'editing' || undefined}
    data-intermediate={assistant && !final || undefined} data-actions-shown={shown || undefined} tabIndex={targetId ? -1 : undefined}
    onClick={tap}>
    {(assistant || sent?.text) && <div className="session-message-body">
      {!assistant && <h2 className="session-sr-only">你</h2>}
      {switchedName !== undefined && <p className="session-model-switch" title={switchedTitle}>改用 <span className="session-model-name">{switchedName}</span></p>}
      {assistant ? <SafeSessionMarkdown text={value.text} streaming={streaming} sessionId={sessionId} />
        : <p className="session-message-text">{sent?.text}</p>}
    </div>}
    {/* The pictures the host kept with the message (history-images.ts): they stand for its 「[图片]」. */}
    {value.images && <HistoryImages images={value.images} kind="消息图片" sessionId={sessionId} />}
    {sent && sent.attachments.length > 0 && <ul className="session-attachment-records" aria-label="消息附件">
      {sent.attachments.map(item => <li key={item.path}><AttachmentRecord attachment={item} sessionId={sessionId} /></li>)}
    </ul>}
    {(canCopy || time || edit || fork) && <div className="session-message-actions" role="group" aria-label="消息操作">
      {canCopy && <button className="session-plain" type="button" title="复制消息" data-copied={copied || undefined} onClick={() => void copy()}>
        <SessionIcon name={copied ? 'check' : 'copy'} />{copied ? '已复制' : '复制'}</button>}
      {edit && actions && (edit === 'editing'
        ? <button className="session-plain" type="button" title="取消编辑" data-active onClick={actions.cancelEdit}><SessionIcon name="close" />取消</button>
        : <button className="session-plain" type="button" title="从此处编辑，此会话内创建分支" disabled={edit === 'locked'}
          onClick={() => actions.edit(value)}><SessionIcon name="back" />从此处编辑</button>)}
      {fork && actions && value.entryId !== undefined && <button className="session-plain" type="button"
        title={fork === 'busy' ? '正在创建新会话…' : '新会话，从此处创建独立副本'} disabled={fork !== 'ready'} data-active={fork === 'busy' || undefined}
        onClick={() => actions.fork(value.entryId!)}>
        <SessionIcon name="flow" />{fork === 'busy' ? '创建中…' : '新会话'}</button>}
      {time}
    </div>}
  </article>;
});
