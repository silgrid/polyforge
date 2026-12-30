import { connectionSnapshot, retryConnections, subscribeConnection } from '../connection-status.ts';
import { probeRequests } from '../request-links.ts';
import { notePageStream, noteStreamEnd, type PageStreamDebug, type StreamEnd } from '../page-debug.ts';
import { validId } from '../http-outcome.ts';
import { errorText, record, sse } from '@polyforge/contract';
import type { Event } from '@polyforge/contract';
import type { PageClient } from '../requests/page-client.ts';

export type StreamApi = Pick<PageClient, 'openStream' | 'streamCommand'>;

export type ChannelListener = {
  event(value: unknown, seq?: number): void;
  lost(text: string): void;
};

const closedText = '事件流已关闭。可刷新历史并重新连接会话。';
export const openTimeoutMs = 10_000;
/** Must equal apps/station/src/event-stream.ts heartbeatMs (connection-timing.test.ts). */
export const hostHeartbeatMs = 2_000;
export const idleTimeoutMs = 6 * hostHeartbeatMs;
export const stallGraceMs = 50;

export type StreamHooks = { opened(): void; ended(lost?: string): void };

export const wakeStaleMs = 3_000;
const wokenTimeoutMs = 3 * hostHeartbeatMs;
const liveStreams = new Set<PageStream>();

export function wakeStreams(now = Date.now()) {
  for (const stream of [...liveStreams]) stream.expireIfQuiet(now);
  retryConnections();
  probeRequests();
}

let networkWatched = false;
function watchNetwork() {
  if (networkWatched) return;
  networkWatched = true;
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

let counted: { stream: PageStream; mine: number } | undefined;
const loginStreamsListeners = new Set<() => void>();

function countLoginStreams(next: { stream: PageStream; mine: number } | undefined) {
  if (counted?.mine === next?.mine) {
    counted = next;
    return;
  }
  counted = next;
  for (const listener of loginStreamsListeners) listener();
}

export function loginStreams(): number | null {
  return counted?.mine ?? null;
}

export function onLoginStreams(listener: () => void): () => void {
  loginStreamsListeners.add(listener);
  return () => { loginStreamsListeners.delete(listener); };
}

type HostNoticeListener = (frame: Record<string, unknown>) => void;
const hostNotices = new Set<HostNoticeListener>();

export function onHostNotice(listener: HostNoticeListener): () => void {
  hostNotices.add(listener);
  return () => { hostNotices.delete(listener); };
}

export class PageStream {
  private readonly controller = new AbortController();
  private readonly channels = new Map<string, ChannelListener>();
  // A new channel waits for closes in flight, so the host never counts a closed watch against the limit.
  private readonly closing = new Set<Promise<void>>();
  private readonly id = Promise.withResolvers<string>();
  private ended = false;
  private expired = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly api: StreamApi;
  private readonly hooks: StreamHooks;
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

  expireIfQuiet(now: number) {
    if (this.ended) return;
    const quiet = now - (this.lastFrameAt ?? this.createdAt);
    if (quiet > wakeStaleMs) this.expire();
    else if (this.lastFrameAt) this.expireIn(wokenTimeoutMs - quiet);
  }

  private expire() {
    this.expired = true;
    this.controller.abort();
  }

  private expireIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = setTimeout(() => this.expire(), stallGraceMs); }, ms);
  }

  debug(): PageStreamDebug {
    const actions = [...this.channels.values()].map(listener => this.actions.get(listener));
    return {
      createdAt: this.createdAt, openedAt: this.openedAt ?? null, lastFrameAt: this.lastFrameAt ?? null, frames: this.frames,
      heartbeats: this.heartbeats, watches: actions.filter(action => action === 'watch').length,
      terminals: actions.filter(action => action === 'shell').length, id: this.streamId ?? null, ended: this.ended,
    };
  }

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

  async command(channel: string, body: Record<string, unknown>) {
    if (!this.channels.has(channel)) throw new Error('终端已关闭。');
    await this.api.streamCommand(await this.id.promise, 'shell', { channel, ...body });
  }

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

  end() {
    this.channels.clear();
    this.finish(closedText, false, 'page');
  }

  private async read() {
    this.expireIn(openTimeoutMs);
    let text = closedText;
    let reason: StreamEnd = 'host';
    try {
      const body = await this.api.openStream(this.controller.signal);
      for await (const value of sse(body)) {
        if (this.ended) break;
        this.expireIn(idleTimeoutMs);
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
          for (const listener of hostNotices) try { listener(frame); } catch {}
          continue;
        }
        if (frame.channel === undefined && frame.type !== 'heartbeat') {
          for (const listener of hostNotices) try { listener(frame); } catch {}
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
      text = this.expired ? '等待主机事件超时。' : errorText(error);
      reason = this.expired ? 'timeout' : 'error';
    } finally {
      clearTimeout(this.timer);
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
