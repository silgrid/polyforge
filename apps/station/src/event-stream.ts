import type { Bus } from '@polyforge/events';
import { selection } from './events.ts';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { BackgroundTask, DebugStreams } from '@polyforge/contract';
import type { SessionHost } from '@polyforge/session/host';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { validId } from '@polyforge/session/host';
import type { Session } from '@polyforge/session/host';
import { maxShellRequestBytes, shellSize } from '@polyforge/files';
import type { ShellSink, WorkspaceShell } from '@polyforge/files';

export const streamRoute = /^\/api\/stream\/([a-f0-9-]{36})\/(watch|shell|close)$/;
export const maxStreamWatches = 16;
export const maxStreamTerminals = 4;
export const maxStreams = 64;
export const maxBufferedBytes = 4 * 1024 * 1024;
const maxShellBacklog = 256 * 1024;
/** Must equal hostHeartbeatMs in packages/ui/src/kit/browser/page-stream.ts; short enough to keep a carrier NAT's mapping warm. */
export const heartbeatMs = 2_000;
const epochPattern = /^[a-f0-9-]{36}$/;

type Channel = { unsubscribe: () => void } | { session: string; unsubscribe: () => void } | { terminal: string; sink: ShellSink };
type Stream = { token: string; res: ServerResponse; channels: Map<string, Channel>; openedAt: number; lastWriteAt: number };
export type StreamsDebug = Omit<DebugStreams, 'max' | 'heartbeatMs' | 'maxQueuedBytes'> & { watched: string[] };

export function createEventStreams({ bus, active, device, session, place, host, shells, backgrounds }: {
  bus?: Bus;
  active(token: string): boolean;
  device?(token: string): boolean;
  session(id: string): Session | undefined;
  place(id: string): { cwd: string } | undefined;
  host(session: Session): SessionHost | undefined;
  shells: WorkspaceShell;
  backgrounds(): { session: string; task: BackgroundTask }[];
}) {
  const streams = new Map<string, Stream>();
  let opened = 0;
  let refused = 0;
  let cut = 0;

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

  function refuseDeviceWorkflow(token: string, target: Session | undefined): void {
    if (target?.kind === 'workflow' && device?.(token)) throw new HttpError(403, '工作流会话只能在主机上打开。');
  }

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
    // A data frame, not an SSE comment: the client resets its idle timer on data frames only.
    const heartbeat = setInterval(() => write(stream, { type: 'heartbeat' }), heartbeatMs);
    heartbeat.unref();
    res.once('close', () => {
      clearInterval(heartbeat);
      streams.delete(id);
      for (const name of [...stream.channels.keys()]) drop(stream, name, false);
    });
  }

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
    join(stream, name, runtime, target.id, resume ? runtime.missed(body.epoch as string, body.since as number) : undefined);
    json(res, 200, { ok: true });
  }

  function join(stream: Stream, name: string, runtime: SessionHost, id: string, missed?: ReturnType<SessionHost['missed']>): void {
    const send = (event: Data, seq?: number) => { write(stream, { channel: name, ...(seq !== undefined && { seq }), event }); };
    send({ type: 'connected', sessionId: id, isStreaming: runtime.status().running, epoch: runtime.epoch, seq: runtime.head,
      resumed: missed !== undefined });
    for (const { seq, event } of missed ?? []) send(event, seq);
    stream.channels.set(name, { session: id, unsubscribe: runtime.subscribe(send, !missed) });
  }

  function shell(res: ServerResponse, stream: Stream, token: string, name: string, body: Data): void {
    if (body.type !== 'open' && body.type !== 'attach') {
      const channel = stream.channels.get(name);
      if (!channel || !('terminal' in channel)) throw new HttpError(404, 'Terminal not found.');
      shells.write(channel.terminal, token, body);
      return json(res, 200, { ok: true });
    }
    const attach = body.type === 'attach';
    if (attach ? Object.keys(body).some(key => !['channel', 'type', 'terminal', 'since'].includes(key)) || !validId(body.terminal)
      : Object.keys(body).some(key => !['channel', 'type', 'session', 'path', 'cols', 'rows'].includes(key)) ||
        (body.session !== undefined && typeof body.session !== 'string') ||
        (body.path !== undefined && (typeof body.path !== 'string' || body.session === undefined))) {
      throw new HttpError(400, attach ? 'Expected channel, terminal and since.' : 'Expected channel, cols, rows and an optional session and its folder.');
    }
    if (stream.channels.has(name)) throw new HttpError(409, 'The channel is already open.');
    const target = typeof body.session === 'string' ? place(body.session) : undefined;
    if (typeof body.session === 'string' && !target) throw new HttpError(404, 'Session not found.');
    if (typeof body.session === 'string') refuseDeviceWorkflow(token, session(body.session));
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
    if (!stream || stream.token !== token || stream.res.writableEnded || stream.res.destroyed) {
      throw new HttpError(404, 'Event stream not found.');
    }
    const name = body.channel;
    if (!validId(name)) throw new HttpError(400, 'Expected a channel identifier.');
    if (action === 'watch') return watch(res, stream, name, body);
    if (action === 'shell') return shell(res, stream, token, name, body);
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
    endSession(id: string): void {
      for (const stream of streams.values()) {
        for (const [name, channel] of [...stream.channels]) {
          if (!('session' in channel) || channel.session !== id) continue;
          drop(stream, name);
          write(stream, { channel: name, end: true });
        }
      }
    },
    follow(id: string): void {
      for (const stream of streams.values()) {
        for (const [name, channel] of stream.channels) {
          if (!('session' in channel) || channel.session !== id) continue;
          channel.unsubscribe();
          join(stream, name, host(session(id)!)!, id);
        }
      }
    },
    broadcast(frame: Data): void {
      for (const stream of streams.values()) write(stream, frame);
    },
    revokeInactive(): void {
      for (const stream of streams.values()) if (!active(stream.token)) stream.res.end();
    },
    close(): void {
      for (const stream of streams.values()) stream.res.end();
    },
    /** Reads only: write() would end a stream whose login ended. */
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
