import type { Bus } from '@polyforge/events';
import { selection } from './events.ts';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { BackgroundTask, DebugStreams } from '@polyforge/contract';
import type { SessionHost } from '@polyforge/session/service';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { validId } from '@polyforge/session/service';
import type { Session } from '@polyforge/session/service';
import { maxShellRequestBytes, shellSize } from '@polyforge/files';
import type { ShellSink, WorkspaceShell } from '@polyforge/files';

/** The short requests on one page's event stream: `POST /api/stream/<id>/{watch,shell,close}`. */
export const streamRoute = /^\/api\/stream\/([a-f0-9-]{36})\/(watch|shell|close)$/;
/** Sessions one stream may watch at a time: a page's panes, and the sessions behind their tabs with messages still to send. */
export const maxStreamWatches = 16;
/** Terminals one stream may run at a time, as many as a page's Shell shows; the workstation caps all of them too. */
export const maxStreamTerminals = 4;
export const maxStreams = 64;
// A stream that cannot take this much more is cut; its page reconnects.
export const maxBufferedBytes = 4 * 1024 * 1024;
// A terminal's output waits while this much of its stream is still unsent.
const maxShellBacklog = 256 * 1024;
/**
 * The page counts a stream silent for 3 heartbeats as dropped (the page stream's hostHeartbeatMs, packages/ui/src/kit/browser/page-stream.ts, kept equal
 * to this by connection-timing.test.ts). Short, so a stream a mobile network let die silently is noticed in seconds and a
 * carrier NAT's idle mapping stays warm.
 */
export const heartbeatMs = 2_000;
const epochPattern = /^[a-f0-9-]{36}$/;

type Channel = { unsubscribe: () => void } | { session: string; unsubscribe: () => void } | { terminal: string; sink: ShellSink };
/** `openedAt`, `lastWriteAt`: the 调试 panel's times (debug()), assigned where the stream opens and writes. */
type Stream = { token: string; res: ServerResponse; channels: Map<string, Channel>; openedAt: number; lastWriteAt: number };
/** What debug() reads for the asking login; `watched`: the sessions its named stream watches (the rows' order, never sent). */
export type StreamsDebug = Omit<DebugStreams, 'max' | 'heartbeatMs' | 'maxQueuedBytes'> & { watched: string[] };

/**
 * One event stream per page (`GET /api/stream`): every session the page watches and every terminal it runs is a
 * channel on it. Its first frame names it and counts its login's streams open then, this one included
 * (`{type:'stream', id, mine}`: what the page's HTTP/1.1 hint reads, debug()'s `mine` as a number); every later frame is a heartbeat,
 * `{channel, event}` (`{channel, seq, event}` for a session's event: its place in the session's journal, host.ts),
 * `{channel, end: true}` when the service ends a channel by itself, or a host-wide frame without a
 * channel (`broadcast`). The first frame's `backgrounds` (`[{session, task}]`) is every session's background work running
 * then; each later report of it is broadcast as `{type:'background', session, task}` (station.ts), so a page sees all
 * of it with no watch per session. A stream belongs to the
 * login that opened it. When it closes, its watches end and its terminals are detached: they keep running for a while,
 * and a later stream of the same login may attach them again (workspace-shell.ts).
 */
export function createEventStreams({ bus, active, device, session, host, shells, backgrounds }: {
  bus?: Bus;
  active(token: string): boolean;
  device?(token: string): boolean;
  session(id: string): Session | undefined;
  host(session: Session): SessionHost | undefined;
  shells: WorkspaceShell;
  backgrounds(): { session: string; task: BackgroundTask }[];
}) {
  const streams = new Map<string, Stream>();
  // Since the service started (the 调试 panel): streams opened, refused at maxStreams, and cut for their backlog.
  let opened = 0;
  let refused = 0;
  let cut = 0;

  /** The streams of `token`'s login open now: debug()'s `mine` counted. */
  function owned(token: string): number {
    let count = 0;
    for (const stream of streams.values()) if (stream.token === token) count++;
    return count;
  }

  function write(stream: Stream, frame: Data): boolean {
    const { res } = stream;
    if (res.writableEnded || res.destroyed) return false;
    if (!active(stream.token)) { res.end(); return false; }
    const text = `data: ${JSON.stringify(frame)}\n\n`;
    if (res.writableLength + Buffer.byteLength(text) > maxBufferedBytes) { cut++; res.destroy(); return false; }
    res.write(text);
    stream.lastWriteAt = Date.now();
    return true;
  }

  /** Workflow sessions are host-only; a paired device's stream never watches or shells them. */
  function refuseDeviceWorkflow(token: string, target: Session | undefined): void {
    if (target?.kind === 'workflow' && device?.(token)) throw new HttpError(403, '工作流会话只能在主机上打开。');
  }

  /** Ends a channel: a terminal stops when the page closed it, and is only detached when its stream dropped. */
  function drop(stream: Stream, name: string, closed = true): void {
    const channel = stream.channels.get(name);
    if (!channel) return;
    stream.channels.delete(name);
    if ('unsubscribe' in channel) channel.unsubscribe();
    else if (closed) shells.stop(channel.terminal);
    else shells.detach(channel.terminal, channel.sink);
  }

  function open(res: ServerResponse, token: string): void {
    if (streams.size >= maxStreams) {
      refused++;
      throw new HttpError(503, 'Too many open event streams.');
    }
    const id = randomUUID();
    const now = Date.now();
    const stream: Stream = { token, res, channels: new Map(), openedAt: now, lastWriteAt: now };
    streams.set(id, stream);
    opened++;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' });
    write(stream, { type: 'stream', id, mine: owned(token), backgrounds: backgrounds() });
    // The client resets its idle timer on data frames, not on SSE comments.
    const heartbeat = setInterval(() => write(stream, { type: 'heartbeat' }), heartbeatMs);
    heartbeat.unref();
    res.once('close', () => {
      clearInterval(heartbeat);
      streams.delete(id);
      for (const name of [...stream.channels.keys()]) drop(stream, name, false);
    });
  }

  /**
   * `epoch` and `since` (together or neither): the journal and the seq of the last event the page saw of this session,
   * from its watch before its connection dropped. When the host still keeps every event after it, the channel gets those
   * events and the live ones (`resumed: true`), without the state replay the page already has; otherwise it is a new
   * watch and the page reads the history again.
   */
  function watch(res: ServerResponse, stream: Stream, name: string, body: Data): void {
    if (bus && body.topics !== undefined) {
      if (Object.keys(body).some(key => !['channel', 'topics', 'since'].includes(key))) {
        throw new HttpError(400, 'Expected channel, topics and an optional cursor.');
      }
      const { topics, cursor } = selection(body.topics, body.since);
      if (stream.channels.has(name)) throw new HttpError(409, 'The channel is already open.');
      for (const topic of topics) {
        if (topic.startsWith('session/')) refuseDeviceWorkflow(stream.token, session(topic.slice('session/'.length)));
      }
      const unsubscribe = bus.subscribe(topics, cursor, event => {
        write(stream, { channel: name, event });
      }, () => {
        drop(stream, name);
        write(stream, { channel: name, end: true });
      });
      stream.channels.set(name, { unsubscribe });
      return json(res, 200, { ok: true });
    }
    const resume = body.epoch !== undefined || body.since !== undefined;
    if (Object.keys(body).length !== (resume ? 4 : 2) || typeof body.session !== 'string' || (resume &&
        (typeof body.epoch !== 'string' || !epochPattern.test(body.epoch) || !Number.isSafeInteger(body.since) || (body.since as number) < 0))) {
      throw new HttpError(400, 'Expected channel, session, and an optional epoch with since.');
    }
    if (stream.channels.has(name)) throw new HttpError(409, 'The channel is already open.');
    const target = session(body.session);
    if (!target) throw new HttpError(404, 'Session not found.');
    refuseDeviceWorkflow(stream.token, target);
    if ([...stream.channels.values()].filter(channel => 'session' in channel).length >= maxStreamWatches) {
      throw new HttpError(429, `An event stream watches at most ${maxStreamWatches} sessions.`);
    }
    const runtime = host(target);
    if (!runtime) throw new HttpError(409, 'Session is not running.', { code: 'not-running' });
    const missed = resume ? runtime.missed(body.epoch as string, body.since as number) : undefined;
    const send = (event: Data, seq?: number) => { write(stream, { channel: name, ...(seq !== undefined && { seq }), event }); };
    send({ type: 'connected', sessionId: target.id, isStreaming: runtime.status().running, epoch: runtime.epoch, seq: runtime.head,
      resumed: missed !== undefined });
    for (const { seq, event } of missed ?? []) send(event, seq);
    stream.channels.set(name, { session: target.id, unsubscribe: runtime.subscribe(send, !missed) });
    json(res, 200, { ok: true });
  }

  function shell(res: ServerResponse, stream: Stream, token: string, name: string, body: Data): void {
    if (body.type !== 'open' && body.type !== 'attach') {
      const channel = stream.channels.get(name);
      if (!channel || !('terminal' in channel)) throw new HttpError(404, 'Terminal not found.');
      shells.write(channel.terminal, token, body);
      return json(res, 200, { ok: true });
    }
    // Without a session the terminal starts in the workspace root; with one, in that session's directory, or its folder `path`. `attach` takes a running
    // terminal of this login (its host id, from its `ready`) onto this channel, with its output from byte `since`.
    const attach = body.type === 'attach';
    if (attach ? Object.keys(body).some(key => !['channel', 'type', 'terminal', 'since'].includes(key)) || !validId(body.terminal)
      : Object.keys(body).some(key => !['channel', 'type', 'session', 'path', 'cols', 'rows'].includes(key)) ||
        (body.session !== undefined && typeof body.session !== 'string') ||
        (body.path !== undefined && (typeof body.path !== 'string' || body.session === undefined))) {
      throw new HttpError(400, attach ? 'Expected channel, terminal and since.' : 'Expected channel, cols, rows and an optional session and its folder.');
    }
    if (stream.channels.has(name)) throw new HttpError(409, 'The channel is already open.');
    const target = typeof body.session === 'string' ? session(body.session) : undefined;
    if (typeof body.session === 'string' && !target) throw new HttpError(404, 'Session not found.');
    refuseDeviceWorkflow(token, target);
    // A channel of this stream that holds the terminal being attached gives it up, so it takes no second place.
    if ([...stream.channels.values()].filter(channel => 'terminal' in channel && !(attach && channel.terminal === body.terminal)).length >=
        maxStreamTerminals) {
      throw new HttpError(429, `每个页面最多运行 ${maxStreamTerminals} 个终端。`);
    }
    let terminal = attach ? body.terminal as string : '';
    const sink: ShellSink = {
      send: event => write(stream, { channel: name, event }),
      throttle(output: Readable) {
        if (stream.res.writableLength <= maxShellBacklog || output.isPaused()) return;
        output.pause();
        stream.res.once('drain', () => output.resume());
      },
      end() {
        const channel = stream.channels.get(name);
        if (!channel || !('sink' in channel) || channel.sink !== sink) return;
        stream.channels.delete(name);
        write(stream, { channel: name, end: true });
      },
    };
    if (attach) {
      // Held before the replay is written, so the stream's close finds the channel and detaches the terminal again.
      stream.channels.set(name, { terminal, sink });
      try { shells.attach(sink, token, terminal, body.since); } catch (error) {
        const held = stream.channels.get(name);
        if (held && 'sink' in held && held.sink === sink) stream.channels.delete(name);
        throw error;
      }
    } else {
      terminal = shells.open(sink, token, target?.cwd, shellSize(body), body.path as string | undefined);
      stream.channels.set(name, { terminal, sink });
    }
    json(res, 200, { ok: true });
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, token: string, id: string, action: string): Promise<void> {
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'Event stream requests do not accept query parameters.');
    const body = await readJson(req, action === 'shell' ? maxShellRequestBytes : 512);
    const stream = streams.get(id);
    // Another login's request finds no stream: it cannot tell a foreign stream from a closed one.
    if (!stream || stream.token !== token || stream.res.writableEnded || stream.res.destroyed) {
      throw new HttpError(404, 'Event stream not found.');
    }
    const name = body.channel;
    if (!validId(name)) throw new HttpError(400, 'Expected a channel identifier.');
    if (action === 'watch') return watch(res, stream, name, body);
    if (action === 'shell') return shell(res, stream, token, name, body);
    // `terminal` names a terminal of this login on a channel the page has dropped (its stream dropped): it stops too.
    if (Object.keys(body).some(key => key !== 'channel' && key !== 'terminal') || (body.terminal !== undefined && !validId(body.terminal))) {
      throw new HttpError(400, 'Expected channel and an optional terminal.');
    }
    drop(stream, name);
    if (typeof body.terminal === 'string') shells.stop(body.terminal, token);
    json(res, 200, { ok: true });
  }

  return {
    open,
    handle,
    /** A removed session: its watches end with `{channel, end: true}`. */
    endSession(id: string): void {
      for (const stream of streams.values()) {
        for (const [name, channel] of [...stream.channels]) {
          if (!('session' in channel) || channel.session !== id) continue;
          drop(stream, name);
          write(stream, { channel: name, end: true });
        }
      }
    },
    /** A host-wide frame outside any channel (`{type:'host-memory', …}`) to every open stream; pages ignore types they do not know. */
    broadcast(frame: Data): void {
      for (const stream of streams.values()) write(stream, frame);
    },
    /** After a logout: the streams of every ended login close. */
    revokeInactive(): void {
      for (const stream of streams.values()) if (!active(stream.token)) stream.res.end();
    },
    close(): void {
      for (const stream of streams.values()) stream.res.end();
    },
    /**
     * The 调试 panel's view (debug-snapshot.ts): every login's streams as a count, `token`'s own in the order they opened (the map's), the one
     * named `self` marked (only when it is `token`'s). Reads only: no frame is written (write() would end a stream whose
     * login ended), no stream id or token is returned.
     */
    debug(token: string, self: string | undefined): StreamsDebug {
      const mine: StreamsDebug['mine'] = [];
      let watched: string[] = [];
      for (const [id, stream] of streams) {
        if (stream.token !== token) continue;
        const channels = [...stream.channels.values()];
        const sessions = channels.flatMap(channel => 'session' in channel ? [channel.session] : []);
        if (id === self) watched = sessions;
        mine.push({ self: id === self, openedAt: stream.openedAt, lastWriteAt: stream.lastWriteAt, watches: sessions.length,
          terminals: channels.filter(channel => 'terminal' in channel).length, queuedBytes: stream.res.writableLength });
      }
      return { total: streams.size, others: streams.size - mine.length, opened, refused, cut, mine, watched };
    },
  };
}
