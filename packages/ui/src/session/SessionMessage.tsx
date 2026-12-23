import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { ImageAttachment, Message, ReplyStamp } from '@polyforge/contract';
import type { PendingPhase } from './pending-send.ts';
import { dateMinute, formatDuration } from '../kit/format.ts';
import { CopyButton } from '../kit/CopyButton.tsx';
import { BackIcon } from '../kit/ui/icons.tsx';
import { HistoryImages } from './HistoryImages.tsx';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { fileKind, previewSessionFile, sentAttachments } from '../kit/session-upload.ts';
import type { TurnActivity } from './TurnActivity.tsx';
import { TokenEstimate, rateTier, streamRateKey, streamRateStart, streamTokensPerSecond } from './stream-token-rate.ts';
import type { RateTier, StreamRateStart } from './stream-token-rate.ts';
import type { FilePreview, SentAttachment } from '../kit/session-upload.ts';

/** What a tap on a message presses itself, rather than showing or hiding the message's actions. */
const pressable = 'a, button, input, textarea, select, summary, label, [role="button"]';

/** The streamed reply's text blocks by content index. */
export type Blocks = Record<number, string>;

/**
 * The reply still streaming, kept out of SessionView's state: a chunk renders only the streaming row (StreamingMessage),
 * not the view and its history (review R1-15). The view keeps only whether there is streamed text.
 */
export class StreamedReply {
  private current: Blocks = {};
  private thoughts: Blocks = {};
  text = '';
  /** Its thinking summary so far, its blocks joined. */
  thinking = '';
  /** 显示思考过程: whether thinking alone makes the reply show. */
  showThinking = true;
  /** The reply's stamp from its start (wire.ts), which keys its rate; none for a reply this view joined without one. */
  stamp?: ReplyStamp;
  /** Counts the replies: each whole new set of blocks — a reply's start, or the end of one — is another. */
  generation = 0;
  private readonly listeners = new Set<(text: string) => void>();

  get blocks(): Readonly<Blocks> { return this.current; }
  /** Its thinking blocks, shown or not. */
  get thoughtBlocks(): Readonly<Blocks> { return this.thoughts; }

  /**
   * Returns whether the reply shows now (`shows`). Whole blocks (not a change of the current ones) start another reply,
   * with the thinking it had so far (`thoughts`).
   */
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

  /** A piece of its thinking at content index `index`; returns whether the reply shows now. */
  think(index: number, text: string): boolean {
    this.thoughts = { ...this.thoughts, [index]: (this.thoughts[index] ?? '') + text };
    return this.changed();
  }

  /** The model wrote something of it: text, or thinking (shown or not). */
  get writes(): boolean {
    return this.text !== '' || this.thinking !== '';
  }

  /** There is text, or thinking to show. */
  get shows(): boolean {
    return this.text !== '' || (this.showThinking && this.thinking !== '');
  }

  private changed(): boolean {
    this.text = Object.values(this.current).join('\n');
    this.thinking = Object.values(this.thoughts).join('\n\n');
    for (const listener of this.listeners) listener(this.text);
    return this.shows;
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

/**
 * Calls `listener` once in the next animation frame however many times the reply changed before it: the chunks that
 * arrive within one frame render once (a frame's worth of Markdown parsed once, not once per chunk). Returns the
 * unsubscribe.
 */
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

/** The streaming reply's row: it renders once a frame on its own, and keeps the thread's tail in view (`onGrow`). */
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

/** What each rate colour stands for, in the badge's title. */
const tierTitle: Record<RateTier, string> = {
  fast: '估算速率：快（≥50 Token/秒）', good: '估算速率：较快（30–50 Token/秒）',
  fair: '估算速率：一般（15–30 Token/秒）', slow: '估算速率：慢（<15 Token/秒）',
};

/**
 * The streaming reply's estimated output tokens and, once it has streamed for half a second, its tokens per second, beside
 * the head's model while it streams (pi-web MessageView.tsx:740-825). As pi-web getTokenEstimateText they count its text,
 * its thinking (shown or not) and the arguments of the calls it writes; the page has only a call's size, at four bytes a
 * token, and keeps it counted once the call is written, as the reply's block it is. The rate's start is kept per reply
 * (stream-token-rate.ts), so a view that shows the reply again — with its text so far — goes on with the same measurement.
 */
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

/** A user message's 「从此处编辑」 and 「新会话」, the same functions for every row and render. */
export type MessageActions = { edit: (message: Message) => void; cancelEdit: () => void; fork: (entryId: string) => void };

/**
 * Whether 「从此处编辑」 and 「新会话」 cannot start now (a turn running, a send or a fork under way): one value for every row,
 * read by the buttons themselves, so a turn's start or end renders the buttons, not each message row (MessageRow).
 * `editWhy`: why 「从此处编辑」 cannot, when the reason outlasts the turn (background work the edit would end).
 */
export const MessageLocks = createContext<{ edit: boolean; fork: boolean; editWhy?: string }>({ edit: false, fork: false });

function EditButton({ value, actions }: { value: Message; actions: MessageActions }) {
  const { edit: locked, editWhy } = useContext(MessageLocks);
  return <button className="session-plain" type="button" title={editWhy ?? '从此处编辑，此会话内创建分支'} disabled={locked}
    onClick={() => actions.edit(value)}><BackIcon className="session-icon" strokeWidth={16 / 15} />从此处编辑</button>;
}

function ForkButton({ entryId, actions, busy }: { entryId: string; actions: MessageActions; busy: boolean }) {
  const locked = useContext(MessageLocks).fork;
  return <button className="session-plain" type="button"
    title={busy ? '正在创建新会话…' : '新会话，从此处创建独立副本'} disabled={busy || locked} data-active={busy || undefined}
    onClick={() => actions.fork(entryId)}>
    <SessionIcon name="flow" />{busy ? '创建中…' : '新会话'}</button>;
}

/** 显示思考过程 (设置 › 使用偏好): off, a reply shows no thinking and one of thinking alone shows nothing. */
export const ShowThinking = createContext(true);

// A long summary as pieces at its paragraphs: a streamed piece lays out only the last one again (pi-web ThinkingText).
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

/** The first line of a thinking summary, its Markdown marks left out: the folded summary's line (pi-web getThinkingPreview). */
export function thinkingPreview(text: string): string {
  const line = text.trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? '';
  return line.replace(/^(?:#{1,6}\s+|>\s*)/, '').replace(/(\*\*|__|`)/g, '').trim();
}

/**
 * A reply's thinking summary above its text (pi-web ThinkingBlock): one line, the summary's first line and how long it
 * thought (rounded, none under half a second), folded while the model thinks too (`live`, its line pulsing), as pi-web's
 * default; a press opens or closes it, which it keeps while the row lasts.
 */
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

/** Memoized: a finished row renders again only when its own props change, not for each streamed chunk or call update. */
export const MessageRow = memo(function MessageRow({ value, switchedName, switchedTitle, targetId, selected, onError, streaming = false,
  messageKey, hostInputLabel, sessionId, final = false, quietTime = false, actions, edit, fork, pending }: {
  value: Message; targetId?: string; selected?: boolean; onError: (message: string) => void; streaming?: boolean;
  /** A reply continues its turn under the turn's head; one written by another model than the reply before it names it. */
  switchedName?: string;
  switchedTitle?: string;
  /** Identifies the row when a tab restores its reading position. */
  messageKey?: string;
  /** This user message is the host's input (no requestId): folded under this label until opened. */
  hostInputLabel?: string;
  /** The session whose working directory holds the message's attachments (their previews). */
  sessionId: string;
  /**
   * A reply that answers its ended turn keeps its actions row under it, with its time (pi-web: the time on the last reply
   * of a turn); the replies before it, and those of a turn still running, keep 复制 alone in the row under their text.
   */
  final?: boolean;
  /** A phone's message close to the one before it (session-time.ts quietTimes): its time shows only while tapped. */
  quietTime?: boolean;
  actions?: MessageActions;
  /** 「从此处编辑」 for a user message in the history: `editing` while the composer holds its edit (locked: MessageLocks). */
  edit?: 'ready' | 'editing';
  /** 「新会话」 for a user message in the history: `busy` while it creates the session (locked: MessageLocks). */
  fork?: 'ready' | 'busy';
  /**
   * A message the page sent that the host has not shown yet (pending-send.ts): its pictures as the composer held them,
   * and its state under it.
   */
  pending?: { phase: PendingPhase; images: readonly ImageAttachment[]; status?: ReactNode };
}) {
  const assistant = value.role === 'assistant';
  const showThinking = useContext(ShowThinking);
  const thinking = assistant && showThinking ? value.thinking : undefined;
  const sent = assistant ? undefined : sentAttachments(value.text);
  // pi-web's message actions: 复制 · 从此处编辑 · 新会话 · time under a prompt; 复制 · time under a turn's answer.
  const timed = value.timestamp !== undefined && (!assistant || final) && !streaming;
  const canCopy = !streaming && Boolean(value.text.trim());
  // A phone has no hover (owner 2026-12-04): a tap on the message shows its actions, as hovering it does on a desktop
  // (session-view.css), and a second tap or a tap elsewhere hides them; a tap on its own buttons or links does neither.
  const [shown, setShown] = useState(false);
  const [hostOpen, setHostOpen] = useState(false);
  const row = useRef<HTMLElement>(null);
  // Hidden on the tap's click, before its target's own handler (capture), not on its pointerdown: a row that folds away
  // (a phone's quiet time, polyforge#318) would move what the finger is on before the click lands.
  useEffect(() => {
    if (!shown) return;
    const away = (event: Event) => {
      if (!(event.target instanceof Node && row.current?.contains(event.target))) setShown(false);
    };
    document.addEventListener('click', away, true);
    return () => document.removeEventListener('click', away, true);
  }, [shown]);
  // A quiet time (a phone's, close to the message before) shows with the actions a tap shows.
  const time = timed && (!quietTime || shown)
    ? <time dateTime={new Date(value.timestamp!).toISOString()}>{dateMinute(value.timestamp!)}</time> : null;
  const tap = (event: MouseEvent<HTMLElement>) => {
    if (!(canCopy || edit || fork || (timed && quietTime)) || !matchMedia('(hover: none)').matches) return;
    if (event.target instanceof Element && event.target.closest(pressable)) return;
    setShown(on => !on);
  };
  // A reply of thinking alone, its thinking not shown: nothing of it shows.
  if (assistant && !value.text && !value.images && !thinking) return null;
  if (hostInputLabel && !assistant && !streaming && !pending) {
    return <article ref={row} className="session-message session-host-input" data-role="user" data-host-input data-open={hostOpen || undefined}
      data-actions-shown={hostOpen || undefined} data-message-key={messageKey} id={targetId} tabIndex={targetId ? -1 : undefined}>
      <button type="button" className="session-host-input-toggle" aria-expanded={hostOpen} onClick={() => setHostOpen(!hostOpen)}>
        <span>{hostInputLabel}</span><span className="session-host-input-chevron" aria-hidden="true">›</span>
      </button>
      {hostOpen && <div className="session-host-input-body">
        <pre className="session-host-input-raw" tabIndex={0}>{value.text}</pre>
        {canCopy && <div className="session-message-actions" role="group" aria-label="消息操作">
          <CopyButton className="session-plain" title="复制消息" text={value.text} onFailed={() => onError('复制失败，请手动复制。')} />
        </div>}
      </div>}
    </article>;
  }
  return <article ref={row} className="session-message" data-role={value.role} data-streaming={streaming || undefined} id={targetId}
    data-message-key={messageKey} data-selected={selected || undefined} data-editing={edit === 'editing' || undefined}
    data-intermediate={assistant && !final || undefined} data-actions-shown={shown || undefined} tabIndex={targetId ? -1 : undefined}
    data-pending={pending?.phase} onClick={tap}>
    {(assistant || sent?.text) && <div className="session-message-body">
      {!assistant && <h2 className="session-sr-only">你</h2>}
      {switchedName !== undefined && <p className="session-model-switch" title={switchedTitle}>改用 <span className="session-model-name">{switchedName}</span></p>}
      {thinking && <ThinkingFold text={thinking} durationMs={value.thinkingMs} live={streaming && !value.text} />}
      {assistant ? value.text && <SafeSessionMarkdown text={value.text} streaming={streaming} sessionId={sessionId} />
        : <p className="session-message-text">{sent?.text}</p>}
    </div>}
    {/* The pictures the host kept with the message (history-images.ts): they stand for its 「[图片]」. */}
    {value.images && <HistoryImages images={value.images} kind="消息图片" sessionId={sessionId} />}
    {pending && pending.images.length > 0 && <ul className="session-pending-images" aria-label="待发送的图片">
      {pending.images.map((image, index) => <li key={index}>
        <img src={`data:${image.mimeType};base64,${image.data}`} alt={`图片 ${index + 1}`} /></li>)}
    </ul>}
    {sent && sent.attachments.length > 0 && <ul className="session-attachment-records" aria-label="消息附件">
      {sent.attachments.map(item => <li key={item.path}><AttachmentRecord attachment={item} sessionId={sessionId} /></li>)}
    </ul>}
    {(canCopy || time || edit || fork) && <div className="session-message-actions" role="group" aria-label="消息操作">
      {canCopy && <CopyButton className="session-plain" title="复制消息" text={value.text} onFailed={() => onError('复制失败，请手动复制。')} />}
      {edit && actions && (edit === 'editing'
        ? <button className="session-plain" type="button" title="取消编辑" data-active onClick={actions.cancelEdit}><SessionIcon name="close" />取消</button>
        : <EditButton value={value} actions={actions} />)}
      {fork && actions && value.entryId !== undefined && <ForkButton entryId={value.entryId} actions={actions} busy={fork === 'busy'} />}
      {time}
    </div>}
    {pending?.status}
  </article>;
});
