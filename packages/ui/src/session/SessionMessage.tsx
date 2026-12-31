import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { errorText, replyParts } from '@polyforge/contract';
import type { ImageAttachment, Message, ReplyStamp } from '@polyforge/contract';
import type { PendingPhase } from './pending-send.ts';
import { clockMinute, dateMinute, formatDuration } from '../kit/format.ts';
import { CopyButton } from '../kit/CopyButton.tsx';
import { BackIcon } from '../kit/ui/icons.tsx';
import { toast } from '../kit/ui/index.ts';
import { HistoryImages } from './HistoryImages.tsx';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { fileKind, previewSessionFile, sentAttachments } from '../kit/session-upload.ts';
import { QuotedCard } from './QuotedCard.tsx';
import { readQuoted, splitAppended } from './quoted-message.ts';
import type { TurnActivity } from './TurnActivity.tsx';
import { TokenEstimate, rateTier, streamRateKey, streamRateStart, streamTokensPerSecond } from './stream-token-rate.ts';
import type { RateTier, StreamRateStart } from './stream-token-rate.ts';
import type { FilePreview, SentAttachment } from '../kit/session-upload.ts';

const pressable = 'a, button, input, textarea, select, summary, label, [role="button"]';

export type Blocks = Record<number, string>;

/** Kept out of SessionView's state: a chunk must render only the streaming row. */
export class StreamedReply {
  private current: Blocks = {};
  private thoughts: Blocks = {};
  text = '';
  thinking = '';
  showThinking = true;
  stamp?: ReplyStamp;
  generation = 0;
  private readonly listeners = new Set<(text: string) => void>();

  get blocks(): Readonly<Blocks> { return this.current; }
  get thoughtBlocks(): Readonly<Blocks> { return this.thoughts; }

  update(next: Blocks | ((blocks: Blocks) => Blocks), stamp?: ReplyStamp, thoughts: Blocks = {}): boolean {
    if (typeof next === 'function') this.current = next(this.current);
    else {
      this.current = next;
      this.thoughts = thoughts;
      this.stamp = stamp;
      this.generation++;
    }
    return this.changed();
  }

  think(index: number, text: string): boolean {
    this.thoughts = { ...this.thoughts, [index]: (this.thoughts[index] ?? '') + text };
    return this.changed();
  }

  get writes(): boolean {
    return this.text !== '' || this.thinking !== '';
  }

  get shows(): boolean {
    return this.text !== '' || (this.showThinking && this.thinking !== '');
  }

  private changed(): boolean {
    const { text, thinking } = replyParts(this.current, this.thoughts, true);
    this.text = text;
    this.thinking = thinking;
    for (const listener of this.listeners) listener(this.text);
    return this.shows;
  }

  subscribe(listener: (text: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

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

function onReplyFrame(reply: StreamedReply, listener: () => void) {
  let frame = 0;
  const unsubscribe = reply.subscribe(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      listener();
    });
  });
  return () => {
    unsubscribe();
    cancelAnimationFrame(frame);
  };
}

export function StreamingMessage({ reply, sessionId, onError, onGrow }: {
  reply: StreamedReply; sessionId: string; onError: (message: string) => void; onGrow: () => void;
}) {
  const [text, setText] = useState(reply.text);
  const [thinking, setThinking] = useState(reply.thinking);
  useLayoutEffect(() => {
    setText(reply.text);
    setThinking(reply.thinking);
    return onReplyFrame(reply, () => {
      setText(reply.text);
      setThinking(reply.thinking);
    });
  }, [reply]);
  useLayoutEffect(() => { onGrow(); }, [text, thinking, onGrow]);
  const value = useMemo<Message>(() => ({ role: 'assistant', text, ...(thinking ? { thinking } : {}) }), [text, thinking]);
  return <MessageRow value={value} sessionId={sessionId} streaming onError={onError} />;
}

const tierTitle: Record<RateTier, string> = {
  fast: '估算速率：快（≥50 Token/秒）', good: '估算速率：较快（30–50 Token/秒）',
  fair: '估算速率：一般（15–30 Token/秒）', slow: '估算速率：慢（<15 Token/秒）',
};

export function StreamRate({ reply, activity }: { reply: StreamedReply; activity?: TurnActivity }) {
  const [tokens, setTokens] = useState(0);
  const [rate, setRate] = useState<number | null>(null);
  useEffect(() => {
    let generation = reply.generation;
    let estimate = new TokenEstimate();
    let calls = new Map<number, number>();
    let start: StreamRateStart | null = null;
    let count = 0;
    const read = () => {
      if (reply.generation !== generation) {
        generation = reply.generation;
        estimate = new TokenEstimate();
        calls = new Map();
        start = null;
        setRate(null);
      }
      for (const [index, bytes] of activity?.calls ?? []) calls.set(index, Math.max(calls.get(index) ?? 0, bytes));
      const blocks: Record<string, string> = {};
      for (const [index, text] of Object.entries(reply.blocks)) blocks[`text:${index}`] = text;
      for (const [index, text] of Object.entries(reply.thoughtBlocks)) blocks[`thinking:${index}`] = text;
      count = estimate.count(blocks) + [...calls.values()].reduce((sum, bytes) => sum + bytes / 4, 0);
      setTokens(count);
    };
    read();
    const unsubscribe = reply.subscribe(read);
    const unwatch = activity?.subscribe(read);
    const tick = setInterval(() => {
      if (count === 0) return;
      const now = Date.now();
      start ??= streamRateStart(streamRateKey(reply.stamp), count, now);
      const value = streamTokensPerSecond(start, count, now);
      if (value !== null) setRate(value);
    }, 300);
    return () => {
      unsubscribe();
      unwatch?.();
      clearInterval(tick);
    };
  }, [reply, activity]);
  const shown = Math.round(tokens);
  if (shown <= 0) return null;
  const tier = rate === null ? null : rateTier(rate);
  return <span className="session-stream-rate" title="流式输出期间的估算 Token 数">
    <span className="session-stream-tokens"><SessionIcon name="output" /><span className="session-sr-only">估算输出 Token </span>{shown}</span>
    {rate !== null && tier !== null
      && <span className="session-stream-tps" data-tier={tier} title={tierTitle[tier]}>{rate.toFixed(1)} t/s</span>}
  </span>;
}

export type MessageActions = { edit: (message: Message) => void; cancelEdit: () => void; fork: (entryId: string) => void };

export const MessageLocks = createContext<{ edit?: string; fork?: string }>({});

function EditButton({ value, actions }: { value: Message; actions: MessageActions }) {
  const locked = useContext(MessageLocks).edit, why = value.harness ? '换 Harness 以前的消息，不能从此处编辑。' : locked;
  return <button className="session-plain" type="button" title={why ?? '从此处编辑，此会话内创建分支'} aria-disabled={why ? true : undefined}
    onClick={() => why ? toast(why) : actions.edit(value)}><BackIcon className="session-icon" strokeWidth={16 / 15} />从此处编辑</button>;
}

function ForkButton({ entryId, before, actions, busy }: { entryId: string; before: boolean; actions: MessageActions; busy: boolean }) {
  const locked = useContext(MessageLocks).fork, why = before ? '换 Harness 以前的消息，不能从此处新开会话。' : locked;
  return <button className="session-plain" type="button"
    title={why ?? '新会话，从此处创建独立副本'} aria-disabled={why ? true : undefined} data-active={busy || undefined}
    onClick={() => why ? toast(why) : actions.fork(entryId)}>
    <SessionIcon name="flow" />{busy ? '创建中…' : '新会话'}</button>;
}

export const ShowThinking = createContext(true);

const thinkingPiece = 2_000;
function thinkingPieces(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > thinkingPiece) {
    const at = rest.lastIndexOf('\n', thinkingPiece);
    const cut = at > 0 ? at + 1 : thinkingPiece;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces;
}

export function thinkingPreview(text: string): string {
  const line = text.trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? '';
  return line.replace(/^(?:#{1,6}\s+|>\s*)/, '').replace(/(\*\*|__|`)/g, '').trim();
}

function ThinkingFold({ text, durationMs, live }: { text: string; durationMs?: number; live: boolean }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const pieces = useMemo(() => open ? thinkingPieces(text) : [], [open, text]);
  const seconds = !live && durationMs ? Math.round(durationMs / 1000) : 0;
  const preview = open ? '' : thinkingPreview(text);
  return <div className="session-thinking" data-open={open || undefined} data-live={live || undefined}>
    <button type="button" className="session-thinking-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined}
      title="思考过程" onClick={() => setOpen(!open)}>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true"><polyline points="4 2.5 7.5 6 4 9.5" /></svg>
      {preview ? <span className="session-thinking-preview"><span className="session-sr-only">思考过程：</span>{preview}</span>
        : <span>思考过程</span>}
      {seconds > 0 && <span className="session-thinking-time"><span className="session-sr-only">，已思考 </span>{formatDuration(seconds * 1000)}</span>}
    </button>
    {open && <div id={bodyId} className="session-thinking-body">{pieces.map((piece, index) => <div key={index}>{piece}</div>)}</div>}
  </div>;
}

export function InputSender({ who, at, letter }: { who: string; at?: number; letter?: boolean }) {
  return <div className="session-input-who">{letter && <SessionIcon name="letter" />}<h2>{who}</h2>
    {at !== undefined && <time dateTime={new Date(at).toISOString()} title={dateMinute(at)}>{clockMinute(at)}</time>}</div>;
}

export function useTapped() {
  const [shown, setShown] = useState(false);
  const row = useRef<HTMLElement>(null);
  // On the tap's click, not its pointerdown: a row that folds away would move what the finger is on.
  useEffect(() => {
    if (!shown) return;
    const away = (event: Event) => {
      if (!(event.target instanceof Node && row.current?.contains(event.target))) setShown(false);
    };
    document.addEventListener('click', away, true);
    return () => document.removeEventListener('click', away, true);
  }, [shown]);
  const tap = (event: MouseEvent<HTMLElement>) => {
    if (!matchMedia('(hover: none)').matches || (event.target instanceof Element && event.target.closest(pressable))) return;
    setShown(on => !on);
  };
  return { row, shown, tap };
}

export const MessageRow = memo(function MessageRow({ value, switchedName, switchedTitle, targetId, selected, onError, streaming = false,
  messageKey, named = false, sessionId, final = false, quietTime = false, actions, edit, fork, pending }: {
  value: Message; targetId?: string; selected?: boolean; onError: (message: string) => void; streaming?: boolean;
  switchedName?: string;
  switchedTitle?: string;
  messageKey?: string;
  named?: boolean;
  sessionId: string;
  final?: boolean;
  quietTime?: boolean;
  actions?: MessageActions;
  edit?: 'ready' | 'editing';
  fork?: 'ready' | 'busy';
  pending?: { phase: PendingPhase; images: readonly ImageAttachment[]; status?: ReactNode };
}) {
  const assistant = value.role === 'assistant';
  const showThinking = useContext(ShowThinking);
  const thinking = assistant && showThinking ? value.thinking : undefined;
  const { own, cards } = assistant ? { own: value.text, cards: [] } : splitAppended(value.text);
  const quoted = assistant ? undefined : readQuoted(own);
  const sent = assistant ? undefined : sentAttachments(quoted?.own ?? own);
  const timed = value.timestamp !== undefined && (!assistant || final) && !streaming;
  const scheduled = !assistant && Boolean(value.requestId?.startsWith('timer:'));
  const canCopy = !streaming && Boolean(value.text.trim());
  const { row, shown, tap: press } = useTapped();
  const time = timed && !named && (!quietTime || shown)
    ? <time dateTime={new Date(value.timestamp!).toISOString()}>{dateMinute(value.timestamp!)}</time> : null;
  const tap = canCopy || edit || fork || (timed && quietTime) ? press : undefined;
  if (assistant && !value.text && !value.images && !thinking) return null;
  const toolbar = (canCopy || time || scheduled || edit || fork) && <div className="session-message-actions" role="group" aria-label="消息操作">
    {canCopy && <CopyButton className="session-plain" title="复制消息" text={quoted ? [quoted.body, quoted.own, value.text.slice(own.length).trim()].filter(Boolean).join('\n\n') : value.text} onFailed={() => onError('复制失败，请手动复制。')} />}
    {edit && actions && (edit === 'editing'
      ? <button className="session-plain" type="button" title="取消编辑" data-active onClick={actions.cancelEdit}><SessionIcon name="close" />取消</button>
      : <EditButton value={value} actions={actions} />)}
    {fork && actions && value.entryId !== undefined && <ForkButton entryId={value.entryId} before={Boolean(value.harness)} actions={actions} busy={fork === 'busy'} />}
    {time}
    {scheduled && <span className="pf-tag">定时发出</span>}
  </div>;
  return <article ref={row} className="session-message" data-role={value.role} data-streaming={streaming || undefined} id={targetId}
    data-from={named ? 'you' : undefined}
    data-message-key={messageKey} data-selected={selected || undefined} data-editing={edit === 'editing' || undefined}
    data-intermediate={assistant && !final || undefined} data-actions-shown={shown || undefined} tabIndex={targetId ? -1 : undefined}
    data-pending={pending?.phase} onClick={tap}>
    {named && <InputSender who="你" at={value.timestamp} />}
    {!assistant && value.images && <HistoryImages images={value.images} kind="消息图片" sessionId={sessionId} />}
    {pending && pending.images.length > 0 && <ul className="history-images" aria-label="待发送的图片">
      {pending.images.map((image, index) => <li key={index}>
        <span className="history-image"><img src={`data:${image.mimeType};base64,${image.data}`} alt={`图片 ${index + 1}`} /></span></li>)}
    </ul>}
    {(assistant || sent?.text || quoted || cards.length > 0) && <div className="session-message-body">
      {!assistant && !named && <h2 className="session-sr-only">你</h2>}
      {switchedName !== undefined && <p className="session-model-switch" title={switchedTitle}>改用 <span className="session-model-name">{switchedName}</span></p>}
      {thinking && <ThinkingFold text={thinking} durationMs={value.thinkingMs} live={streaming && !value.text} />}
      {quoted && <QuotedCard quoted={quoted} />}
      {cards.map(card => <QuotedCard key={card.title} quoted={card} />)}
      {assistant ? value.text && <SafeSessionMarkdown text={value.text} streaming={streaming} sessionId={sessionId} />
        : sent?.text && <p className="session-message-text">{sent.text}</p>}
    </div>}
    {assistant && value.images && <HistoryImages images={value.images} kind="消息图片" sessionId={sessionId} />}
    {sent && sent.attachments.length > 0 && <ul className="session-attachment-records" aria-label="消息附件">
      {sent.attachments.map(item => <li key={item.path}><AttachmentRecord attachment={item} sessionId={sessionId} /></li>)}
    </ul>}
    {toolbar}
    {pending?.status}
  </article>;
});
