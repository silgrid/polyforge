// The 调试 panel's pure part (client README「调试面板」): the host's answer read field by field,
// the poll's state, the issues and the verdict, the connection table and the copy. No DOM, no clock of its own: the
// panel (DebugPanel.tsx) passes what it read and when. The page's own times are on the browser's clock; the host's are
// read on the host's clock (its `now` plus the time since the answer came), never compared with the browser's.
import { candidateHarnesses, debugSnapshotVersion, hostHolds } from '@polyforge/contract';
import type { DebugHolds, DebugSessionRow, DebugSnapshot, DebugStream } from '@polyforge/contract';
import type { ConnectionSource } from '@polyforge/ui/kit/browser';
import type { PageDebug } from '@polyforge/ui/kit/browser';
import { epochMs, isCount, isRecord } from '@polyforge/contract';
import { formatBytes, formatDuration } from '@polyforge/ui/kit/browser';

export const debugTickMs = 1_000;
export const debugPollMs = 2_000;
export const debugPollTimeoutMs = 5_000;
/** One page stream's channels of each kind (station/src/event-stream.ts maxStreamWatches, maxStreamTerminals). */
export const streamChannels = { watches: 16, terminals: 4 };
const occupiedMs = 1_000;
const stuckMs = 25_000;
/** Two heartbeats missed: one short of the watchdog that ends the stream. */
const silentMs = (wiring: DebugWiring) => 2 * wiring.hostHeartbeatMs;
const backlogBytes = 1024 * 1024;
const nearCap = 56;
const slowStartMs = 30_000;
const waitingMs = 30_000;
const killedWindowMs = 10 * 60_000;
const sampleCount = 30;

// ---- The host's answer ----

const time = epochMs;
const timeOrNull = (value: unknown): value is number | null => value === null || epochMs(value);
const flag = (value: unknown): value is boolean => typeof value === 'boolean';
const oneOf = <T extends string>(value: unknown, values: readonly T[]): value is T => values.includes(value as T);

function stream(value: unknown): DebugStream | undefined {
  if (!isRecord(value)) return;
  const { self, openedAt, lastWriteAt, watches, terminals, queuedBytes } = value;
  if (!flag(self) || !time(openedAt) || !time(lastWriteAt) || !isCount(watches) || !isCount(terminals) || !isCount(queuedBytes)) return;
  return { self, openedAt, lastWriteAt, watches, terminals, queuedBytes };
}

function sessionRow(value: unknown): DebugSessionRow | undefined {
  if (!isRecord(value)) return;
  const { id, harness, kind, runtime, runtimeSince, starts, turn, turnSince, abortRequested, queued, tools, awaitingInput, background,
    watchers, busy, runtimeBusy, locked, journal, lastEvent, lastExit } = value;
  if (typeof id !== 'string' || !id || id.length > 128 || !oneOf(harness, candidateHarnesses) ||
    kind !== 'chat' || !oneOf(runtime, ['none', 'starting', 'ready', 'retiring'] as const) ||
    !timeOrNull(runtimeSince) || !isCount(starts) || !oneOf(turn, ['idle', 'waiting', 'running'] as const) || !timeOrNull(turnSince) ||
    !flag(abortRequested) || !isCount(queued) || !isCount(tools) || !isCount(awaitingInput) || !isCount(background) || !isCount(watchers) ||
    !isRecord(busy) || !flag(busy.dispatching) || !flag(busy.delivering) || !flag(busy.controlling) || !flag(busy.forking) ||
    !flag(runtimeBusy) || !flag(locked) || !isRecord(journal) || !isCount(journal.head) || !isCount(journal.kept) || !isCount(journal.bytes)) return;
  const event = lastEvent === null ? null : isRecord(lastEvent) && typeof lastEvent.type === 'string' && /^[a-z_]{1,40}$/.test(lastEvent.type) &&
    time(lastEvent.at) ? { type: lastEvent.type, at: lastEvent.at } : undefined;
  const exit = lastExit === null ? null : isRecord(lastExit) && time(lastExit.at) && flag(lastExit.killed)
    ? { at: lastExit.at, killed: lastExit.killed } : undefined;
  if (event === undefined || exit === undefined) return;
  return {
    id, harness, kind, runtime, runtimeSince, starts, turn, turnSince, abortRequested, queued, tools, awaitingInput, background, watchers,
    busy: { dispatching: busy.dispatching, delivering: busy.delivering, controlling: busy.controlling, forking: busy.forking },
    runtimeBusy, locked, journal: { head: journal.head, kept: journal.kept, bytes: journal.bytes }, lastEvent: event, lastExit: exit,
  };
}

const writeRoute = /^\/api(?:\/(?:[a-z][a-z0-9-]{0,31}|:id)){0,2}$|^other$/;

/** The host-wide holds: the write requests in flight and each job's flag. */
function holds(value: unknown): DebugHolds | undefined {
  if (!isRecord(value) || !isRecord(value.writes) || !isCount(value.writes.count)) return;
  const { oldest } = value.writes;
  const first = oldest === null ? null : isRecord(oldest) && typeof oldest.route === 'string' && writeRoute.test(oldest.route) &&
    time(oldest.since) ? { route: oldest.route, since: oldest.since } : undefined;
  const flags = hostHolds.filter(name => name !== 'writes');
  if (first === undefined || !flags.every(name => flag(value[name]))) return;
  return { writes: { count: value.writes.count, oldest: first },
    ...Object.fromEntries(flags.map(name => [name, value[name] as boolean])) } as DebugHolds;
}

/**
 * The host's answer as the snapshot it should be, rebuilt field by field (a field the host adds later is dropped, so it
 * never reaches the copy); null for anything else.
 */
export function parseDebugSnapshot(value: unknown): DebugSnapshot | null {
  if (!isRecord(value) || value.version !== debugSnapshotVersion || !time(value.now)) return null;
  const { service, streams, terminals, sessions } = value;
  if (!isRecord(service) || !time(service.startedAt) || !flag(service.maintenance)) return null;
  const held = holds(value.holds);
  if (!held) return null;
  if (!isRecord(streams) || ![streams.max, streams.heartbeatMs, streams.maxQueuedBytes, streams.total, streams.others, streams.opened,
    streams.refused, streams.cut].every(isCount) || !Array.isArray(streams.mine)) return null;
  const mine = streams.mine.map(stream);
  if (!isRecord(terminals) || !isCount(terminals.running) || !isCount(terminals.detached) || !isCount(terminals.max)) return null;
  if (!isRecord(sessions) || !Array.isArray(sessions.rows) || !isCount(sessions.omitted)) return null;
  const rows = sessions.rows.map(sessionRow);
  if (mine.some(item => !item) || rows.some(item => !item)) return null;
  const count = (key: string) => streams[key] as number;
  return {
    version: debugSnapshotVersion, now: value.now,
    service: { startedAt: service.startedAt, maintenance: service.maintenance },
    holds: held,
    streams: { max: count('max'), heartbeatMs: count('heartbeatMs'), maxQueuedBytes: count('maxQueuedBytes'), total: count('total'),
      others: count('others'), opened: count('opened'), refused: count('refused'), cut: count('cut'), mine: mine as DebugStream[] },
    terminals: { running: terminals.running, detached: terminals.detached, max: terminals.max },
    sessions: { rows: rows as DebugSessionRow[], omitted: sessions.omitted },
  };
}

// ---- The poll ----

export type PollFailure = { kind: 'timeout' | 'login' | 'http' | 'network' | 'invalid'; status: number | null; at: number };
/** One poll's round trip; a failed one is drawn at full height (the 5 s timeout). */
export type PollSample = { ms: number; failed: boolean };

/** What the panel's polls learnt: the last good answer, the newest failure (until an answer), the one under way. */
export type ServerReading = {
  snapshot: DebugSnapshot | null;
  /** When the last good answer came, its round trip, and the stream its request named. */
  receivedAt: number | null; roundTripMs: number | null; sentStream: string | null;
  failure: PollFailure | null;
  inFlightSince: number | null;
  requests: number; failures: number;
  samples: PollSample[];
  /** The host's `refused` in the first answer after the panel opened: refusals since are the panel's issue. */
  refusedBase: number | null;
};

export const emptyServerReading: ServerReading = {
  snapshot: null, receivedAt: null, roundTripMs: null, sentStream: null, failure: null, inFlightSince: null, requests: 0, failures: 0,
  samples: [], refusedBase: null,
};

const sampled = (samples: PollSample[], sample: PollSample) => [...samples, sample].slice(-sampleCount);

export const pollStarted = (reading: ServerReading, at: number): ServerReading => ({ ...reading, inFlightSince: at });
/** The panel let the poll go (closed, hidden page, a change): nothing is counted. */
export const pollCancelled = (reading: ServerReading): ServerReading => ({ ...reading, inFlightSince: null });

export function pollAnswered(reading: ServerReading, { snapshot, at, roundTripMs, sentStream }:
  { snapshot: DebugSnapshot; at: number; roundTripMs: number; sentStream: string | null }): ServerReading {
  return {
    ...reading, snapshot, receivedAt: at, roundTripMs, sentStream, failure: null, inFlightSince: null, requests: reading.requests + 1,
    samples: sampled(reading.samples, { ms: roundTripMs, failed: false }), refusedBase: reading.refusedBase ?? snapshot.streams.refused,
  };
}

export function pollFailed(reading: ServerReading, failure: PollFailure, roundTripMs: number): ServerReading {
  return {
    ...reading, failure, inFlightSince: null, requests: reading.requests + 1, failures: reading.failures + 1,
    samples: sampled(reading.samples, { ms: Math.max(roundTripMs, debugPollTimeoutMs), failed: true }),
  };
}

// ---- The page's surroundings ----

export type PageShell = 'browser' | 'mac-app' | 'android' | 'ios';
export type PageEnv = { shell: PageShell; protocol: string | null; scheme: 'https' | 'http'; loopback: boolean };

export const loopbackHost = (hostname: string) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);

/**
 * The page's wiring this panel reads against: HTTP/1.1's connections per origin, when the connection bar shows a drop,
 * the event stream's heartbeat and idle timeout, and how the page's protocol is read — the desktop shell's own settings
 * (connection-bar-state.ts, the page stream), injected by the composition that mounts the panel.
 */
export type DebugWiring = {
  http1Connections: number;
  /** The connection bar shows a drop after this long down. */
  linkDownAfterMs: number;
  hostHeartbeatMs: number;
  idleTimeoutMs: number;
  /** The protocol the page loaded over (connection-bar-state.ts). */
  protocolOf: (navigation: string | undefined, locationProtocol: string) => string | null;
};

/** The connection bar's state, its start on the browser's epoch clock; its first cause's words are never read. */
export type ConnectionView = { down: boolean; since: number; sources: ConnectionSource[]; pending: number };

export type DebugInput = { page: PageDebug; env: PageEnv; connection: ConnectionView; server: ServerReading; wiring: DebugWiring };

export type StreamState = 'none' | 'connecting' | 'connected' | 'retrying';

/** The page's event stream: not opened (nothing needs it), connecting, connected, or lost and waiting to reopen. */
export function streamState(page: PageDebug): StreamState {
  const live = page.stream && !page.stream.ended ? page.stream : undefined;
  if (page.workstation?.streamDown && !page.workstation.hasStream) return 'retrying';
  if (!live) return 'none';
  return live.id === null ? 'connecting' : 'connected';
}

const connectedStream = (page: PageDebug) => page.stream && !page.stream.ended && page.stream.id !== null ? page.stream : undefined;

/** The host's time now: its `now` plus what passed on the browser's clock since the answer came. */
export function hostNow(server: ServerReading, localNow: number): number | null {
  return server.snapshot && server.receivedAt !== null ? server.snapshot.now + Math.max(0, localNow - server.receivedAt) : null;
}

/** When the last good answer's request left (received − round trip): the cross-checks judge only facts older than it. */
const sentAt = (server: ServerReading) => server.receivedAt !== null && server.roundTripMs !== null ? server.receivedAt - server.roundTripMs : null;

export type PoolCount = {
  /** This login's streams on the host (or, without an answer lately, this page's own connected one). */
  streams: number;
  /** This page's requests waiting 1 s or more. */
  requests: number;
  /** The panel's poll waiting 1 s or more. */
  poll: number;
  total: number;
};

/** What this browser holds of HTTP/1.1's six connections to this host, at least; null on another protocol. */
export function poolCount({ page, env, server }: DebugInput): PoolCount | null {
  if (env.protocol !== 'http/1.1') return null;
  const streams = server.snapshot && !server.failure ? server.snapshot.streams.mine.length : connectedStream(page) ? 1 : 0;
  const requests = page.requests.inFlight.filter(request => page.at - request.startedAt >= occupiedMs).length;
  const poll = server.inFlightSince !== null && page.at - server.inFlightSince >= occupiedMs ? 1 : 0;
  return { streams, requests, poll, total: streams + requests + poll };
}

// ---- Issues and the verdict ----

export type IssueId =
  | 'poll-timeout' | 'poll-slow' | 'poll-login' | 'poll-http' | 'poll-network' | 'poll-invalid' | 'pool' | 'requests-stuck' | 'link-down'
  | 'stream-retrying' | 'stream-silent' | 'no-server-stream' | 'no-server-watch' | 'backlog' | 'streams-near-cap' | 'streams-refused'
  | 'runtime-slow-start' | 'turn-waiting' | 'runtime-killed';
export type DebugIssue = { id: IssueId; tone: 'error' | 'warning'; text: string };

export const sourceLabels: Record<ConnectionSource, string> = {
  stream: '事件流', request: '短请求', session: '会话', terminal: '终端', shell: '应用外壳', browser: '网络',
};
export const routeLabel = (route: string) => route === 'other' ? '其他路径' : route;
/** A span of time before now, as the panel writes it: `formatDuration(ms)` + 前. */
export const ago = (ms: number) => `${formatDuration(ms)}前`;

/** Names joined: at most three, then how many more. */
function joined(items: string[]): string {
  const shown = items.slice(0, 3).map(item => `「${item}」`).join('、');
  return items.length > 3 ? `${shown} 等 ${items.length} 个` : shown;
}

/**
 * The issues now, errors first, then warnings, each in this order. `name` gives a session's name: the sidebar's title on
 * the screen, its id in the copy.
 */
export function debugIssues(input: DebugInput, name: (id: string) => string): DebugIssue[] {
  const { page, connection, server, wiring } = input;
  const http1Connections = wiring.http1Connections;
  const now = page.at;
  const issues: DebugIssue[] = [];
  const add = (id: IssueId, tone: DebugIssue['tone'], text: string) => { issues.push({ id, tone, text }); };

  const failure = server.failure;
  if (failure?.kind === 'timeout') {
    add('poll-timeout', 'warning', `${debugPollTimeoutMs / 1000} 秒内无应答：浏览器到此主机的连接可能已全部占满（HTTP/1.1 每个源最多 ${http1Connections} 个，所有标签页共用）`);
  } else if (failure?.kind === 'login') add('poll-login', 'error', '主机登录已失效（调试面板不会弹出登录框，请在页面上重新登录）');
  else if (failure?.kind === 'http') {
    add('poll-http', 'error', `主机返回 HTTP ${failure.status ?? '?'}${failure.status === 404 ? '（主机版本不提供调试快照）' : ''}`);
  } else if (failure?.kind === 'network') add('poll-network', 'error', '请求失败（网络或主机不可用）');
  else if (failure?.kind === 'invalid') add('poll-invalid', 'error', '主机的应答不是调试快照');
  else if (server.inFlightSince !== null && now - server.inFlightSince >= debugPollMs) {
    add('poll-slow', 'warning', `调试请求已等待 ${formatDuration(now - server.inFlightSince)}，尚无应答`);
  }

  const pool = poolCount(input);
  if (pool && pool.total >= http1Connections - 1) {
    add('pool', pool.total >= http1Connections ? 'error' : 'warning', `本浏览器在这台主机上至少占用了 HTTP/1.1 六个连接中的 ${pool.total} 个` +
      `（${pool.streams} 个页面的事件流，本页 ${pool.requests + pool.poll} 个进行中请求）`);
  }

  const stuck = page.requests.inFlight.filter(request => now - request.startedAt >= stuckMs).sort((a, b) => a.startedAt - b.startedAt);
  if (stuck.length) {
    add('requests-stuck', 'warning', `本页有 ${stuck.length} 个请求超过 ${stuckMs / 1000} 秒仍未应答` +
      `（最久 ${formatDuration(now - stuck[0].startedAt)}，${stuck[0].method} ${routeLabel(stuck[0].route)}）`);
  }

  if (connection.down && now - connection.since >= wiring.linkDownAfterMs) {
    add('link-down', 'warning', `连接已断开 ${formatDuration(now - connection.since)}（${connection.sources.map(source => sourceLabels[source]).join('、')}）`);
  }

  const workstation = page.workstation;
  if (workstation?.streamDown) {
    const next = workstation.reopenAttempt;
    add('stream-retrying', 'error', !workstation.hasStream && workstation.reopenDueAt !== null
      ? `事件流已断开，${formatDuration(Math.max(0, workstation.reopenDueAt - now))}后第 ${next} 次重连`
      : `事件流已断开，正在第 ${next} 次重连`);
  }

  const live = connectedStream(page);
  if (live && live.lastFrameAt !== null && now - live.lastFrameAt >= silentMs(wiring)) {
    add('stream-silent', 'warning', `事件流 ${formatDuration(now - live.lastFrameAt)}没有收到数据` +
      `（主机每 ${wiring.hostHeartbeatMs / 1000} 秒发一次心跳，${wiring.idleTimeoutMs / 1000} 秒无数据页面就会重连）`);
  }

  const snapshot = server.snapshot;
  const left = sentAt(server);
  if (snapshot && left !== null) {
    const noStream = Boolean(live && server.sentStream !== null && live.id === server.sentStream && live.openedAt !== null &&
      live.openedAt < left && !snapshot.streams.mine.some(item => item.self));
    if (noStream) add('no-server-stream', 'warning', '主机上没有本页的事件流（连接可能已被代理或主机断开，页面还没察觉）');
    const unwatched = noStream ? [] : (workstation?.watches ?? []).filter(watch => watch.ready && watch.readyAt !== null && watch.readyAt < left &&
      snapshot.sessions.rows.some(item => item.id === watch.id && item.watchers === 0));
    if (unwatched.length) {
      add('no-server-watch', 'warning', `主机上会话${joined(unwatched.map(watch => name(watch.id)))}没有观看者，本页却还在等它的事件`);
    }
  }

  if (snapshot) {
    const self = snapshot.streams.mine.find(item => item.self);
    if (self && self.queuedBytes >= backlogBytes) {
      add('backlog', 'warning', `本页事件流在主机上积压了 ${formatBytes(self.queuedBytes)}（达到 ${formatBytes(snapshot.streams.maxQueuedBytes)} 会被主机断开）`);
    }
    if (snapshot.streams.total >= nearCap) add('streams-near-cap', 'warning', `主机已打开 ${snapshot.streams.total} 条事件流，上限 ${snapshot.streams.max}`);
    const refused = server.refusedBase === null ? 0 : snapshot.streams.refused - server.refusedBase;
    if (refused > 0) add('streams-refused', 'warning', `主机拒绝了 ${refused} 次新事件流（已满 ${snapshot.streams.max} 条）`);

    const hostTime = hostNow(server, now)!;
    const longest = (rows: DebugSessionRow[], since: (row: DebugSessionRow) => number) =>
      formatDuration(Math.max(...rows.map(item => hostTime - since(item))));
    const starting = snapshot.sessions.rows.filter(item => item.runtime === 'starting' && item.runtimeSince !== null &&
      hostTime - item.runtimeSince >= slowStartMs);
    if (starting.length) {
      add('runtime-slow-start', 'warning', `会话${joined(starting.map(item => name(item.id)))}的运行时启动已用了 ${longest(starting, item => item.runtimeSince!)}`);
    }
    const waiting = snapshot.sessions.rows.filter(item => item.turn === 'waiting' && item.turnSince !== null && hostTime - item.turnSince >= waitingMs);
    if (waiting.length) {
      add('turn-waiting', 'warning', `会话${joined(waiting.map(item => name(item.id)))}的消息已等待 ${longest(waiting, item => item.turnSince!)}，运行时尚未开始处理`);
    }
    const killed = snapshot.sessions.rows.filter(item => item.lastExit?.killed && hostTime - item.lastExit.at < killedWindowMs)
      .sort((a, b) => b.lastExit!.at - a.lastExit!.at);
    if (killed.length) {
      add('runtime-killed', 'warning', `会话${joined(killed.map(item => name(item.id)))}的运行时 ${ago(hostTime - killed[0].lastExit!.at)}被系统强制结束（可能是内存不足）`);
    }
  }

  // Array.prototype.sort is stable: each tone keeps the order above.
  return issues.sort((a, b) => Number(b.tone === 'error') - Number(a.tone === 'error'));
}

export type DebugVerdict = { kind: 'reading' | 'hidden' | 'issues' | 'waiting' | 'ok'; tone: 'dim' | 'ok' | 'warning' | 'error'; count: number; text: string };

/** The header's one word: reading, paused, the number of issues, waiting for the host, or 正常. */
export function debugVerdict(input: DebugInput | null, issues: readonly DebugIssue[]): DebugVerdict {
  if (!input) return { kind: 'reading', tone: 'dim', count: 0, text: '正在读取…' };
  if (input.page.visibility.hidden) return { kind: 'hidden', tone: 'dim', count: 0, text: '已暂停（页面隐藏）' };
  if (issues.length) {
    return { kind: 'issues', tone: issues.some(issue => issue.tone === 'error') ? 'error' : 'warning', count: issues.length, text: `问题：${issues.length}` };
  }
  if (!input.server.snapshot) return { kind: 'waiting', tone: 'dim', count: 0, text: '等待主机…' };
  return { kind: 'ok', tone: 'ok', count: 0, text: '正常' };
}

// ---- The copy ----

/** The median and the longest of the round trips; null without one. */
export function roundTrips(samples: readonly number[]): { p50Ms: number; maxMs: number } | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50Ms: sorted[Math.floor((sorted.length - 1) / 2)], maxMs: sorted[sorted.length - 1] };
}

/**
 * 「复制 JSON」: what the panel shows, as data, safe by construction — the host's answer as parseDebugSnapshot rebuilt it,
 * the page's routes to their first /api/ segment, sessions by id (the issues' words too), no title, no stream id, no
 * address, no error's own words. `versions`: only those the page already read.
 */
export function copyJson(input: DebugInput, versions: { client?: string; host?: string }, copiedAt: number) {
  const { page, env, connection, server } = input;
  const trips = roundTrips(page.requests.samples);
  const workstation = page.workstation;
  const live = page.stream && !page.stream.ended ? page.stream : null;
  const known = Object.fromEntries(Object.entries(versions).filter(([, value]) => typeof value === 'string' && value)) as { client?: string; host?: string };
  return {
    kind: 'polyforge-debug/1' as const,
    copiedAt,
    page: {
      shell: env.shell, protocol: env.protocol, scheme: env.scheme, loopback: env.loopback,
      visibility: { state: page.visibility.hidden ? 'hidden' : 'visible', hiddenCount: page.visibility.hiddenCount, lastHiddenAt: page.visibility.lastHiddenAt },
      connection: { down: connection.down, since: connection.since, sources: [...connection.sources], pending: connection.pending },
      requests: {
        inFlight: page.requests.inFlight.slice(0, 20).map(request => ({ method: request.method, route: request.route, ageMs: Math.max(0, page.at - request.startedAt) })),
        done: page.requests.done, failed: page.requests.failed, timedOut: page.requests.timedOut, p50Ms: trips?.p50Ms ?? null, maxMs: trips?.maxMs ?? null,
      },
      stream: {
        state: streamState(page), createdAt: live?.createdAt ?? null, openedAt: live?.openedAt ?? null, lastFrameAt: live?.lastFrameAt ?? null,
        frames: live?.frames ?? 0, heartbeats: live?.heartbeats ?? 0, watches: live?.watches ?? 0, terminals: live?.terminals ?? 0,
        reopenAttempt: workstation?.reopenAttempt ?? 0, reopenDueAt: workstation?.reopenDueAt ?? null,
        lastEnd: page.lastEnd ? { reason: page.lastEnd.reason, at: page.lastEnd.at } : null,
        ends: { ...page.streamEnds },
      },
      outages: page.outages.map(({ at, ms, sources }) => ({ at, ms, sources: [...sources] })),
      watching: {
        sessions: workstation?.watches.length ?? 0, ready: workstation?.watches.filter(watch => watch.ready).length ?? 0,
        terminals: workstation?.terminals ?? 0,
      },
    },
    server: server.snapshot,
    poll: {
      requests: server.requests, failures: server.failures, roundTripMs: server.roundTripMs,
      lastFailure: server.failure ? { kind: server.failure.kind, status: server.failure.status, at: server.failure.at } : null,
    },
    issues: debugIssues(input, id => id).map(({ id, tone, text }) => ({ id, tone, text })),
    ...(Object.keys(known).length ? { versions: known } : {}),
  };
}
