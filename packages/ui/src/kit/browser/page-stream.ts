// The page's one event stream and its channels (shared/page-stream.ts until #572 T3E): every watched session and every
// terminal is a channel on one SSE stream, ended and opened again by the connection bar's links, the page coming back
// and the network changing.
import { connectionSnapshot, retryConnections, subscribeConnection } from '../connection-status.ts';
import { probeRequests } from '../request-links.ts';
import { notePageStream, noteStreamEnd, type PageStreamDebug, type StreamEnd } from '../page-debug.ts';
import { validId } from '../http-outcome.ts';
import { errorText, record, sse } from '@polyforge/contract';
import type { Event } from '@polyforge/contract';
import type { PageClient } from '@polyforge/contract';

/** What a stream needs of the page client: its event stream and the channels' short requests on it. */
export type StreamApi = Pick<PageClient, 'openStream' | 'streamCommand'>;

export type ChannelListener = {
  /** One event of the channel (`seq`: a session event's place in its journal); a throw ends the channel with the error's text. */
  event(value: unknown, seq?: number): void;
  /** The channel ended without the page closing it: the stream closed, or the host ended the channel. */
  lost(text: string): void;
};

const closedText = '事件流已关闭。可刷新历史并重新连接会话。';
/** Room for a phone's radio waking cold and a TLS handshake; a stream not open by then is opened again. */
export const openTimeoutMs = 10_000;
/** The host's heartbeat: equal to station/src/event-stream.ts heartbeatMs (connection-timing.test.ts). */
export const hostHeartbeatMs = 2_000;
/** Three of the host's heartbeats without a frame: dropped. */
export const idleTimeoutMs = 3 * hostHeartbeatMs;
/**
 * A page that stalled (a starved process, a busy or frozen tab) runs its due timers before the frames that came
 * meanwhile are read: a watchdog that fires waits this much more, and any frame read by then keeps the stream.
 */
export const stallGraceMs = 50;

/** What the stream's owner hears: its first frame came (`opened`); it ended (`lost`: by itself, with channels still on it). */
export type StreamHooks = { opened(): void; ended(lost?: string): void };

/**
 * One heartbeat and a round trip: a stream this quiet when the page comes back or the network changes has likely died
 * without a close (a phone's network switched or slept), so it is not left to the watchdog (idleTimeoutMs).
 */
export const wakeStaleMs = 3_000;
const liveStreams = new Set<PageStream>();

/**
 * The page came back (visible again), the system went online or its network changed (Wi-Fi to cellular, say): a stream
 * gone quiet ends now, and every link that is down reconnects at once.
 */
export function wakeStreams(now = Date.now()) {
  for (const stream of [...liveStreams]) stream.expireIfQuiet(now);
  retryConnections();
  probeRequests();
}

let networkWatched = false;
function watchNetwork() {
  if (networkWatched) return;
  networkWatched = true;
  // The host answered a short request again after none did: the path is back, so a stream still quiet or still opening
  // from the outage (its packets in a long retransmit backoff) is replaced now rather than at its own timeout.
  let requestsDown = false;
  subscribeConnection(() => {
    const down = connectionSnapshot().sources.includes('request');
    if (requestsDown && !down) wakeStreams();
    requestsDown = down;
  });
  const connection = (globalThis.navigator as { connection?: EventTarget } | undefined)?.connection;
  connection?.addEventListener?.('change', () => wakeStreams());
  const page = globalThis as { addEventListener?: (type: string, listener: () => void) => void;
    document?: { visibilityState: string; addEventListener(type: string, listener: () => void): void } };
  page.addEventListener?.('online', () => wakeStreams());
  page.document?.addEventListener('visibilitychange', () => { if (page.document?.visibilityState === 'visible') wakeStreams(); });
}

// The page's newest stream and its first frame's `mine`, until that stream ends (loginStreams).
let counted: { stream: PageStream; mine: number } | undefined;
const loginStreamsListeners = new Set<() => void>();

function countLoginStreams(next: { stream: PageStream; mine: number } | undefined) {
  if (counted?.mine === next?.mine) {
    counted = next;
    return;
  }
  counted = next;
  // A listener's failure never ends the stream.
  for (const listener of loginStreamsListeners) try { listener(); } catch { /* not told */ }
}

/**
 * This login's event streams on the host as the page's newest stream's first frame counted them, that stream included
 * (`{type:'stream', id, mine}`, station/src/event-stream.ts); null before that frame, from a host that sends no
 * count, and once that stream ended. The connection bar's HTTP/1.1 hint reads it (renderer/ConnectionBar.tsx): it is
 * assigned as the stream goes, no request and no timer of its own.
 */
export function loginStreams(): number | null {
  return counted?.mine ?? null;
}

/** Hears loginStreams change. Returns the unsubscribe. */
export function onLoginStreams(listener: () => void): () => void {
  loginStreamsListeners.add(listener);
  return () => { loginStreamsListeners.delete(listener); };
}

type HostNoticeListener = (frame: Record<string, unknown>) => void;
const hostNotices = new Set<HostNoticeListener>();

/**
 * Listens to the host-wide frames of every page stream: those without a channel other than the heartbeat, such as
 * `{type:'host-memory'}`, and each stream's first frame, `{type:'stream'}`. Returns the unsubscribe.
 */
export function onHostNotice(listener: HostNoticeListener): () => void {
  hostNotices.add(listener);
  return () => { hostNotices.delete(listener); };
}

/**
 * The page's one event stream (`GET /api/stream`, station/service.md「Event stream」). Every watched session
 * and every terminal is a channel on it, opened and closed with short POSTs. It opens when the first channel needs it;
 * when it ends, every channel still on it is told (`lost`), and the next channel opens a new stream.
 */
export class PageStream {
  private readonly controller = new AbortController();
  private readonly channels = new Map<string, ChannelListener>();
  // Closes still in flight: a new channel waits for them, so the host never counts a closed watch against the limit.
  private readonly closing = new Set<Promise<void>>();
  private readonly id = Promise.withResolvers<string>();
  private ended = false;
  // Ended by wakeStreams, as its watchdog would have.
  private expired = false;
  private readonly api: StreamApi;
  private readonly hooks: StreamHooks;
  // The 调试 panel's (debug(), page-debug.ts): only assigned as the stream goes. Each channel's action, by its listener.
  private readonly createdAt = Date.now();
  private openedAt?: number;
  private lastFrameAt?: number;
  private frames = 0;
  private heartbeats = 0;
  private streamId?: string;
  private readonly actions = new WeakMap<ChannelListener, 'watch' | 'shell' | 'topics'>();

  constructor(api: StreamApi, hooks: StreamHooks) {
    this.api = api;
    this.hooks = hooks;
    this.id.promise.catch(() => undefined);
    watchNetwork();
    liveStreams.add(this);
    notePageStream(this);
    void this.read();
  }

  /** Ends the stream as timed out when its last frame, or its start if none came yet, is older than wakeStaleMs (wakeStreams). */
  expireIfQuiet(now: number) {
    if (this.ended || now - (this.lastFrameAt ?? this.createdAt) <= wakeStaleMs) return;
    this.expired = true;
    this.controller.abort();
  }

  /** What the 调试 panel reads (page-debug.ts); `id` only for its `?stream=`. */
  debug(): PageStreamDebug {
    const actions = [...this.channels.values()].map(listener => this.actions.get(listener));
    return {
      createdAt: this.createdAt, openedAt: this.openedAt ?? null, lastFrameAt: this.lastFrameAt ?? null, frames: this.frames,
      heartbeats: this.heartbeats, watches: actions.filter(action => action === 'watch').length,
      terminals: actions.filter(action => action === 'shell').length, id: this.streamId ?? null, ended: this.ended,
    };
  }

  /**
   * Adds a channel, then asks the host for it (`watch` a session or `shell` to start a terminal). Rejects when the host
   * refused it or the stream ended first; the channel is then gone and `listener` is not told.
   */
  async open(action: 'watch' | 'shell', channel: string, body: Record<string, unknown>, listener: ChannelListener) {
    if (this.ended) throw new Error(closedText);
    this.channels.set(channel, listener);
    this.actions.set(listener, body.topics ? 'topics' : action);
    try {
      const id = await this.id.promise;
      await Promise.all(this.closing);
      if (this.channels.get(channel) !== listener) throw new Error(closedText);
      await this.api.streamCommand(id, action, { channel, ...body });
      // Closed while the host was opening it: that close may have reached the host first, so close it again.
      if (this.channels.get(channel) !== listener) {
        this.tell(channel);
        throw new Error(closedText);
      }
    } catch (error) {
      if (this.channels.get(channel) === listener) this.channels.delete(channel);
      throw error;
    }
  }

  /** Terminal input or a new size, on an open terminal channel. */
  async command(channel: string, body: Record<string, unknown>) {
    if (!this.channels.has(channel)) throw new Error('终端已关闭。');
    await this.api.streamCommand(await this.id.promise, 'shell', { channel, ...body });
  }

  /**
   * The page closes a channel: an unwatch or a stopped terminal. `terminal`, a terminal's host id, stops that terminal
   * also when this stream does not hold it (its own stream dropped).
   */
  close(channel: string, terminal?: string) {
    if (this.channels.delete(channel) || terminal) this.tell(channel, terminal);
  }

  private tell(channel: string, terminal?: string) {
    if (this.ended) return;
    const request: Promise<void> = this.id.promise
      .then(id => this.api.streamCommand(id, 'close', { channel, ...(terminal && { terminal }) }))
      .catch(() => undefined)
      .finally(() => { this.closing.delete(request); });
    this.closing.add(request);
  }

  /** Ends the stream without telling its channels (a disconnect or a host switch). */
  end() {
    this.channels.clear();
    this.finish(closedText, false, 'page');
  }

  private async read() {
    let timedOut = false;
    const abort = () => { timedOut = true; this.controller.abort(); };
    // Each frame read replaces `timer`, so one read within the grace clears it.
    const expire = () => { timer = setTimeout(abort, stallGraceMs); };
    let timer = setTimeout(expire, openTimeoutMs);
    let text = closedText;
    let reason: StreamEnd = 'host';
    try {
      const body = await this.api.openStream(this.controller.signal);
      for await (const value of sse(body)) {
        if (this.ended) break;
        clearTimeout(timer);
        timer = setTimeout(expire, idleTimeoutMs);
        const frame = record(value);
        this.lastFrameAt = Date.now();
        if (frame.type === 'heartbeat') this.heartbeats++;
        else this.frames++;
        if (frame.type === 'stream') {
          if (!validId(frame.id)) throw new Error('主机未返回有效的事件流标识。');
          this.streamId = frame.id;
          this.openedAt = this.lastFrameAt;
          countLoginStreams(Number.isSafeInteger(frame.mine) && (frame.mine as number) >= 1 ? { stream: this, mine: frame.mine as number } : undefined);
          this.id.resolve(frame.id);
          this.hooks.opened();
          for (const listener of hostNotices) try { listener(frame); } catch { /* the notice is lost */ }
          continue;
        }
        if (frame.channel === undefined && frame.type !== 'heartbeat') {
          // A listener's failure never ends the stream.
          for (const listener of hostNotices) try { listener(frame); } catch { /* the notice is lost */ }
          continue;
        }
        const channel = typeof frame.channel === 'string' ? frame.channel : '';
        const listener = this.channels.get(channel);
        if (!listener) continue;
        if (frame.end === true) {
          this.channels.delete(channel);
          listener.lost(closedText);
          continue;
        }
        try { listener.event(frame.event, Number.isSafeInteger(frame.seq) ? frame.seq as number : undefined); } catch (error) {
          if (this.channels.get(channel) !== listener) continue;
          this.close(channel);
          listener.lost(errorText(error));
        }
      }
    } catch (error) {
      text = timedOut || this.expired ? '等待主机事件超时。' : errorText(error);
      reason = timedOut || this.expired ? 'timeout' : 'error';
    } finally {
      clearTimeout(timer);
      this.finish(text, true, reason);
    }
  }

  private finish(text: string, unexpected: boolean, reason: StreamEnd) {
    if (this.ended) return;
    this.ended = true;
    liveStreams.delete(this);
    noteStreamEnd(reason);
    if (counted?.stream === this) countLoginStreams(undefined);
    this.id.reject(new Error(text));
    this.controller.abort();
    this.hooks.ended(unexpected && this.channels.size ? text : undefined);
    const listeners = [...this.channels.values()];
    this.channels.clear();
    for (const listener of listeners) listener.lost(text);
  }
}

/**
 * A terminal channel's event (workspace-shell.ts): `ready` (the terminal's host id and the offset of the output that
 * follows), base64 `output`, then `exit` when the host ended it.
 */
export function terminalEvent(value: unknown): Event {
  const event = record(value);
  if (event.type === 'ready') {
    return { type: 'terminal-ready', ...(validId(event.terminal) && Number.isSafeInteger(event.offset) && (event.offset as number) >= 0
      ? { terminal: event.terminal, offset: event.offset as number } : {}) };
  }
  if (event.type === 'output' && typeof event.data === 'string' && event.data.length <= 10_924) return { type: 'terminal-output', data: event.data };
  if (event.type === 'exit') {
    const code = typeof event.code === 'number' && Number.isInteger(event.code) ? event.code : null;
    return { type: 'terminal-exit', code, ...(typeof event.reason === 'string' ? { reason: event.reason.slice(0, 64) } : {}) };
  }
  throw new Error('主机返回了无法识别的终端事件。');
}
