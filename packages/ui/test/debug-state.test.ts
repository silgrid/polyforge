import assert from 'node:assert/strict';
import test from 'node:test';
import type { DebugSessionRow, DebugSnapshot } from '@polyforge/contract';
import {
  copyJson, debugIssues, debugVerdict, emptyServerReading, hostNow, parseDebugSnapshot, pollAnswered, pollCancelled, pollFailed,
  pollStarted, streamState,
} from '../src/host/debug/debug-state.ts';
import type { DebugInput, DebugIssue, DebugWiring, ServerReading } from '../src/host/debug/debug-state.ts';
import type { PageDebug } from '@polyforge/ui/kit/browser';

// The 调试 panel's judgments (packages/ui/src/host/debug/debug-state.ts; client README「调试面板」): each issue by its trigger, and
// quiet just short of it; errors before warnings; the verdict's order; the host's times on the host's clock; the
// cross-checks only about what the page had before the request left; the copy carries ids, never titles.

const now = 1_764_900_000_000;
const streamId = '0f8c2a4e-1b3d-4c5e-8f6a-7b8c9d0e1f2a';
const sent = now - 600;

const row = (id: string, change: Partial<DebugSessionRow> = {}): DebugSessionRow => ({
  id, harness: 'pi', kind: 'chat', runtime: 'ready', runtimeSince: now - 90_000, starts: 1, turn: 'idle', turnSince: null,
  abortRequested: false, queued: 0, tools: 0, awaitingInput: 0, background: 0, watchers: 1,
  busy: { dispatching: false, delivering: false, controlling: false, forking: false }, runtimeBusy: false, locked: false,
  journal: { head: 12, kept: 12, bytes: 3_000 }, lastEvent: { type: 'agent_settled', at: now - 80_000 }, lastExit: null, ...change,
});

function snapshot(change: (value: DebugSnapshot) => void = () => undefined): DebugSnapshot {
  const value: DebugSnapshot = {
    version: 2, now: now - 100,
    service: { startedAt: now - 3_600_000, maintenance: false },
    holds: { writes: { count: 0, oldest: null }, harnesses: false, terminals: false, claudeAccount: false, agyAccount: false, github: false },
    streams: { max: 64, heartbeatMs: 10_000, maxQueuedBytes: 4 * 1024 * 1024, total: 2, others: 0, opened: 5, refused: 0, cut: 0,
      mine: [{ self: true, openedAt: now - 60_000, lastWriteAt: now - 2_000, watches: 1, terminals: 0, queuedBytes: 0 },
        { self: false, openedAt: now - 30_000, lastWriteAt: now - 3_000, watches: 1, terminals: 0, queuedBytes: 0 }] },
    terminals: { running: 0, detached: 0, max: 8 },
    sessions: { rows: [row('s1')], omitted: 0 },
  };
  change(value);
  return value;
}

function page(change: (value: PageDebug) => void = () => undefined): PageDebug {
  const value: PageDebug = {
    at: now,
    requests: { inFlight: [], done: 40, failed: 0, timedOut: 0, samples: [12, 30, 18] },
    stream: { createdAt: now - 61_000, openedAt: now - 60_000, lastFrameAt: now - 1_000, frames: 30, heartbeats: 6, watches: 1,
      terminals: 0, id: streamId, ended: false },
    lastEnd: null,
    streamEnds: { timeout: 0, host: 0, error: 0, page: 0 },
    outages: [],
    workstation: { streamDown: false, reopenAttempt: 0, reopenDueAt: null, hasStream: true,
      watches: [{ id: 's1', ready: true, readyAt: now - 59_000 }], terminals: 0 },
    visibility: { hidden: false, trackingSince: now - 10_000, lastHiddenAt: null, hiddenCount: 0 },
  };
  change(value);
  return value;
}

function server(change: Partial<ServerReading> = {}, value = snapshot()): ServerReading {
  return { ...emptyServerReading, snapshot: value, receivedAt: now - 500, roundTripMs: 100, sentStream: streamId, requests: 3,
    refusedBase: value.streams.refused, ...change };
}

const quiet = (change: Partial<DebugInput> = {}): DebugInput => ({
  page: page(), env: { shell: 'browser', protocol: 'http/1.1', scheme: 'http', loopback: true },
  connection: { down: false, since: 0, sources: [], pending: 0 }, server: server(), wiring, ...change,
});
/** The page's wiring as the desktop passes it (connection-bar-state.ts, shared/page-stream.ts). */
const wiring: DebugWiring = { http1Connections: 6, linkDownAfterMs: 2_000, hostHeartbeatMs: 2_000, idleTimeoutMs: 6_000,
  protocolOf: () => 'http/1.1' };
const names = (id: string) => ({ s1: '修复登录', s2: '写文档' } as Record<string, string>)[id] ?? id.slice(0, 8);
const ids = (input: DebugInput) => debugIssues(input, names).map(issue => issue.id);
const issue = (input: DebugInput, id: string): DebugIssue | undefined => debugIssues(input, names).find(item => item.id === id);

test('a quiet page and host raise no issue, and the verdict is 正常', { timeout: 5_000 }, () => {
  const input = quiet();
  assert.deepEqual(ids(input), []);
  assert.deepEqual(debugVerdict(input, []), { kind: 'ok', tone: 'ok', count: 0, text: '正常' });
});

test('the poll: one issue at most, by its last outcome, slow before it times out', { timeout: 5_000 }, () => {
  assert.equal(issue(quiet({ server: server({ inFlightSince: now - 2_000 }) }), 'poll-slow')?.tone, 'warning');
  assert.deepEqual(ids(quiet({ server: server({ inFlightSince: now - 1_999 }) })), []);
  const failed = (kind: 'timeout' | 'login' | 'http' | 'network' | 'invalid', status: number | null = null) =>
    debugIssues(quiet({ server: server({ failure: { kind, status, at: now - 1_000 }, inFlightSince: now - 3_000 }) }), names)
      .filter(item => item.id.startsWith('poll-'));
  assert.deepEqual(failed('timeout').map(item => [item.id, item.tone]), [['poll-timeout', 'warning']]);
  assert.match(failed('timeout')[0].text, /5 秒内无应答.*6 个/);
  assert.deepEqual(failed('login').map(item => [item.id, item.tone]), [['poll-login', 'error']]);
  assert.deepEqual(failed('http', 500).map(item => item.id), ['poll-http']);
  assert.match(failed('http', 500)[0].text, /HTTP 500/);
  assert.match(failed('http', 404)[0].text, /HTTP 404（主机版本不提供调试快照）/);
  assert.deepEqual(failed('network').map(item => [item.id, item.tone]), [['poll-network', 'error']]);
  assert.deepEqual(failed('invalid').map(item => [item.id, item.tone]), [['poll-invalid', 'error']]);
});

test('the poll state: a failure stays until an answer, an abort of the panel counts nothing', { timeout: 5_000 }, () => {
  let reading = pollStarted(emptyServerReading, now);
  assert.equal(reading.inFlightSince, now);
  reading = pollFailed(reading, { kind: 'timeout', status: null, at: now + 5_000 }, 5_000);
  assert.deepEqual([reading.requests, reading.failures, reading.inFlightSince, reading.failure?.kind], [1, 1, null, 'timeout']);
  reading = pollStarted(reading, now + 6_000);
  reading = pollCancelled(reading);
  assert.deepEqual([reading.requests, reading.failures, reading.inFlightSince, reading.failure?.kind], [1, 1, null, 'timeout']);
  const first = snapshot(value => { value.streams.refused = 5; });
  reading = pollAnswered(pollStarted(reading, now + 7_000), { snapshot: first, at: now + 7_050, roundTripMs: 50, sentStream: streamId });
  assert.deepEqual([reading.requests, reading.failure, reading.refusedBase, reading.receivedAt], [2, null, 5, now + 7_050]);
  reading = pollAnswered(reading, { snapshot: snapshot(value => { value.streams.refused = 7; }), at: now + 9_000, roundTripMs: 40, sentStream: null });
  assert.equal(reading.refusedBase, 5, 'the base is the first answer after the panel opened');
  assert.deepEqual(reading.samples.map(sample => [sample.ms, sample.failed]), [[5_000, true], [50, false], [40, false]]);
  for (let i = 0; i < 40; i++) reading = pollAnswered(reading, { snapshot: first, at: now + 10_000 + i, roundTripMs: i, sentStream: null });
  assert.equal(reading.samples.length, 30);
});

test('pool: HTTP/1.1 streams of this login plus requests waiting 1 s or more; quiet at 4 and on HTTP/2', { timeout: 5_000 }, () => {
  const streams = (count: number) => snapshot(value => {
    value.streams.mine = Array.from({ length: count }, (_, i) => ({ self: i === 0, openedAt: now - 60_000 + i, lastWriteAt: now - 1_000,
      watches: 1, terminals: 0, queuedBytes: 0 }));
    value.streams.total = count;
  });
  const waiting = (ages: number[]) => page(value => { value.requests.inFlight = ages.map(age => ({ method: 'GET', route: '/api/sessions', startedAt: now - age })); });
  assert.deepEqual(ids(quiet({ server: server({}, streams(4)) })), []);
  const five = issue(quiet({ server: server({}, streams(5)) }), 'pool');
  assert.equal(five?.tone, 'warning');
  assert.match(five!.text, /六个连接中的 5 个（5 个页面的事件流，本页 0 个进行中请求）/);
  assert.equal(issue(quiet({ server: server({}, streams(6)) }), 'pool')?.tone, 'error');
  assert.equal(issue(quiet({ server: server({}, streams(4)), page: waiting([1_000]) }), 'pool')?.tone, 'warning');
  assert.deepEqual(ids(quiet({ server: server({}, streams(4)), page: waiting([999]) })), [], 'a request under 1 s holds nothing yet');
  assert.equal(issue(quiet({ server: server({ inFlightSince: now - 1_000 }, streams(5)) }), 'pool')?.tone, 'error', 'the poll waiting 1 s counts');
  assert.deepEqual(ids(quiet({ server: server({}, streams(10)), env: { shell: 'browser', protocol: 'h2', scheme: 'https', loopback: false } }))
    .filter(id => id === 'pool'), []);
  // No answer lately: this page's own connected stream counts as one.
  const failure = { kind: 'timeout' as const, status: null, at: now - 1_000 };
  assert.match(issue(quiet({ server: server({ failure }, streams(6)), page: waiting([2_000, 2_000, 2_000, 2_000]) }), 'pool')!.text, /中的 5 个（1 个页面/);
  assert.deepEqual(ids(quiet({ server: server({ failure }, streams(6)), page: waiting([2_000, 2_000, 2_000]) })).filter(id => id === 'pool'), []);
});

test('requests stuck, the link down, the stream retrying or silent: each by its threshold', { timeout: 5_000 }, () => {
  const stuck = page(value => { value.requests.inFlight = [{ method: 'POST', route: '/api/agent', startedAt: now - 25_000 }]; });
  assert.match(issue(quiet({ page: stuck }), 'requests-stuck')!.text, /1 个请求超过 25 秒仍未应答（最久 25 秒，POST \/api\/agent）/);
  assert.equal(issue(quiet({ page: page(value => { value.requests.inFlight = [{ method: 'GET', route: 'other', startedAt: now - 24_999 }]; }) }), 'requests-stuck'), undefined);

  // The same moment the connection bar shows (connection-bar-state.ts showAfterMs).
  assert.match(issue(quiet({ connection: { down: true, since: now - 2_000, sources: ['stream', 'request'], pending: 2 } }), 'link-down')!.text,
    /连接已断开 2 秒（事件流、短请求）/);
  assert.equal(issue(quiet({ connection: { down: true, since: now - 1_999, sources: ['stream'], pending: 0 } }), 'link-down'), undefined);

  const retrying = page(value => {
    value.stream = { ...value.stream!, ended: true };
    value.workstation = { ...value.workstation!, streamDown: true, hasStream: false, reopenAttempt: 3, reopenDueAt: now + 4_000 };
  });
  const issueOf = issue(quiet({ page: retrying }), 'stream-retrying');
  assert.equal(issueOf?.tone, 'error');
  assert.match(issueOf!.text, /4 秒后第 3 次重连/);
  const attempting = page(value => {
    value.stream = { ...value.stream!, id: null, openedAt: null };
    value.workstation = { ...value.workstation!, streamDown: true, hasStream: true, reopenAttempt: 3, reopenDueAt: now - 1 };
  });
  assert.match(issue(quiet({ page: attempting }), 'stream-retrying')!.text, /正在第 3 次重连/);
  // A stream that ended without channels: not opened, no issue.
  const none = page(value => { value.stream = { ...value.stream!, ended: true }; value.workstation = { ...value.workstation!, hasStream: false, watches: [] }; });
  assert.deepEqual(ids(quiet({ page: none, server: server({ sentStream: null }) })), []);
  assert.equal(streamState(none), 'none');
  assert.equal(streamState(retrying), 'retrying');
  assert.equal(streamState(attempting), 'connecting');
  assert.equal(streamState(page()), 'connected');

  // Two heartbeats missed: before the watchdog's three end the stream.
  const silent = issue(quiet({ page: page(value => { value.stream!.lastFrameAt = now - 4_000; }) }), 'stream-silent');
  assert.equal(silent?.tone, 'warning');
  assert.equal(silent!.text, '事件流 4 秒没有收到数据（主机每 2 秒发一次心跳，6 秒无数据页面就会重连）');
  assert.equal(issue(quiet({ page: page(value => { value.stream!.lastFrameAt = now - 3_999; }) }), 'stream-silent'), undefined);
  assert.equal(issue(quiet({ page: page(value => { value.stream = { ...value.stream!, id: null, openedAt: null, lastFrameAt: now - 25_000 }; }) }),
    'stream-silent'), undefined, 'a stream still connecting is not silent');
});

test("the cross-checks judge only what the page had before the request left", { timeout: 5_000 }, () => {
  const noSelf = snapshot(value => { value.streams.mine[0].self = false; });
  assert.equal(issue(quiet({ server: server({}, noSelf) }), 'no-server-stream')?.tone, 'warning');
  // Opened after the request left (sent = received − round trip): not judged.
  assert.equal(issue(quiet({ server: server({}, noSelf), page: page(value => { value.stream!.openedAt = sent; }) }), 'no-server-stream'), undefined);
  assert.equal(issue(quiet({ server: server({}, noSelf), page: page(value => { value.stream!.openedAt = sent - 1; }) }), 'no-server-stream')?.id,
    'no-server-stream');
  // The page's stream is another one now.
  assert.equal(issue(quiet({ server: server({}, noSelf), page: page(value => { value.stream!.id = 'aaaaaaaa-1b3d-4c5e-8f6a-7b8c9d0e1f2a'; }) }),
    'no-server-stream'), undefined);

  const unwatched = snapshot(value => { value.sessions.rows = [row('s1', { watchers: 0 })]; });
  assert.match(issue(quiet({ server: server({}, unwatched) }), 'no-server-watch')!.text, /会话「修复登录」没有观看者/);
  assert.equal(issue(quiet({ server: server({}, unwatched), page: page(value => { value.workstation!.watches[0].readyAt = sent; }) }),
    'no-server-watch'), undefined);
  assert.equal(issue(quiet({ server: server({}, snapshot(value => { value.sessions.rows = []; value.sessions.omitted = 60; })) }), 'no-server-watch'),
    undefined, 'a row past the cut is not judged');
  // One cause, one issue: no stream on the host says it already.
  const neither = snapshot(value => { value.streams.mine[0].self = false; value.sessions.rows = [row('s1', { watchers: 0 })]; });
  assert.deepEqual(ids(quiet({ server: server({}, neither) })), ['no-server-stream']);
});

test("the host's numbers: backlog, the cap, refusals since the panel opened, and the sessions' waits", { timeout: 5_000 }, () => {
  assert.match(issue(quiet({ server: server({}, snapshot(value => { value.streams.mine[0].queuedBytes = 1_048_576; })) }), 'backlog')!.text, /积压了 1 MB/);
  assert.equal(issue(quiet({ server: server({}, snapshot(value => { value.streams.mine[0].queuedBytes = 1_048_575; })) }), 'backlog'), undefined);
  assert.match(issue(quiet({ server: server({}, snapshot(value => { value.streams.total = 56; })) }), 'streams-near-cap')!.text, /56 条事件流，上限 64/);
  assert.equal(issue(quiet({ server: server({}, snapshot(value => { value.streams.total = 55; })) }), 'streams-near-cap'), undefined);
  const refused = snapshot(value => { value.streams.refused = 7; });
  assert.match(issue(quiet({ server: server({ refusedBase: 5 }, refused) }), 'streams-refused')!.text, /拒绝了 2 次/);
  assert.equal(issue(quiet({ server: server({ refusedBase: 7 }, refused) }), 'streams-refused'), undefined);

  // The host's clock: its `now` plus the time since the answer came; the browser's clock is never compared with it.
  const skewed = (rows: DebugSessionRow[]) => server({ receivedAt: now - 500 }, snapshot(value => { value.now = 5_000_000; value.sessions.rows = rows; }));
  const hostTime = 5_000_000 + 500;
  assert.equal(hostNow(skewed([]), now), hostTime);
  assert.match(issue(quiet({ server: skewed([row('s2', { runtime: 'starting', runtimeSince: hostTime - 30_000 })]) }), 'runtime-slow-start')!.text,
    /会话「写文档」的运行时启动已用了 30 秒/);
  assert.equal(issue(quiet({ server: skewed([row('s2', { runtime: 'starting', runtimeSince: hostTime - 29_999 })]) }), 'runtime-slow-start'), undefined);
  assert.match(issue(quiet({ server: skewed([row('s2', { turn: 'waiting', turnSince: hostTime - 30_000 })]) }), 'turn-waiting')!.text,
    /会话「写文档」的消息已等待 30 秒/);
  assert.equal(issue(quiet({ server: skewed([row('s2', { turn: 'waiting', turnSince: hostTime - 29_999 })]) }), 'turn-waiting'), undefined);
  assert.match(issue(quiet({ server: skewed([row('s2', { lastExit: { at: hostTime - 599_999, killed: true } })]) }), 'runtime-killed')!.text,
    /会话「写文档」的运行时 9 分 59 秒前被系统强制结束（可能是内存不足）/);
  assert.equal(issue(quiet({ server: skewed([row('s2', { lastExit: { at: hostTime - 600_000, killed: true } })]) }), 'runtime-killed'), undefined);
  assert.equal(issue(quiet({ server: skewed([row('s2', { lastExit: { at: hostTime - 1_000, killed: false } })]) }), 'runtime-killed'), undefined);
});

test('states shown in place are no issue: hidden, not opened, maintenance, a short start, input awaited, running, background', { timeout: 5_000 }, () => {
  const busy = snapshot(value => {
    value.service.maintenance = true;
    value.sessions.rows = [row('s1', { runtime: 'starting', runtimeSince: value.now - 10_000, turn: 'running', turnSince: value.now - 5_000,
      awaitingInput: 1, background: 2 })];
  });
  assert.deepEqual(ids(quiet({ server: server({}, busy) })), []);
});

test('errors come first, then warnings, each in the table order; the verdict reads, pauses, counts, waits or says 正常', { timeout: 5_000 }, () => {
  const input = quiet({
    connection: { down: true, since: now - 5_000, sources: ['request'], pending: 0 },
    server: server({ failure: { kind: 'network', status: null, at: now - 100 } }, snapshot(value => { value.streams.total = 60; })),
    page: page(value => {
      value.workstation = { ...value.workstation!, streamDown: true, hasStream: false, reopenAttempt: 1, reopenDueAt: now + 1_000 };
      value.stream = { ...value.stream!, ended: true };
    }),
  });
  const list = debugIssues(input, names);
  assert.deepEqual(list.map(item => item.id), ['poll-network', 'stream-retrying', 'link-down', 'streams-near-cap']);
  assert.deepEqual(debugVerdict(input, list), { kind: 'issues', tone: 'error', count: 4, text: '问题：4' });
  const warned = quiet({ server: server({}, snapshot(value => { value.streams.total = 60; })) });
  assert.deepEqual(debugVerdict(warned, debugIssues(warned, names)), { kind: 'issues', tone: 'warning', count: 1, text: '问题：1' });
  assert.equal(debugVerdict(null, []).text, '正在读取…');
  const hidden = quiet({ page: page(value => { value.visibility.hidden = true; }) });
  assert.equal(debugVerdict(hidden, debugIssues(hidden, names)).text, '已暂停（页面隐藏）');
  const waiting = quiet({ server: emptyServerReading });
  assert.deepEqual(ids(waiting), []);
  assert.equal(debugVerdict(waiting, []).text, '等待主机…');
});

test('only an answer of the snapshot shape is read, rebuilt field by field: unknown fields are dropped', { timeout: 5_000 }, () => {
  const value = snapshot();
  const extended = structuredClone(value) as unknown as Record<string, any>;
  extended.extra = 'CANARY';
  extended.service.secret = 'CANARY';
  extended.streams.mine[0].id = streamId;
  extended.sessions.rows[0].title = 'CANARY';
  extended.sessions.rows[0].busy.other = true;
  extended.holds.other = true;
  extended.holds.writes.oldest = { route: '/api/agent/:id', since: now - 1_000, path: 'CANARY' };
  value.holds.writes.oldest = { route: '/api/agent/:id', since: now - 1_000 };
  const parsed = parseDebugSnapshot(extended);
  assert.deepEqual(parsed, value);
  assert.ok(!JSON.stringify(parsed).includes('CANARY') && !JSON.stringify(parsed).includes(streamId));
  for (const broken of [null, [], { ...value, version: 1 }, { ...value, now: -1 }, { ...value, streams: { ...value.streams, mine: [{}] } },
    { ...value, holds: undefined }, { ...value, holds: { ...value.holds, github: 'yes' } },
    { ...value, holds: { ...value.holds, writes: { count: 1, oldest: { route: '/api/agent/abc def', since: now } } } },
    { ...value, sessions: { rows: [{ ...row('x'), locked: undefined }], omitted: 0 } },
    { ...value, sessions: { rows: [{ ...row('x'), runtime: 'flying' }], omitted: 0 } }, { ...value, terminals: undefined }]) {
    assert.equal(parseDebugSnapshot(broken), null);
  }
});

test('the copy: a versioned object with the session ids, no title, no stream id, no path', { timeout: 5_000 }, () => {
  const input = quiet({
    server: server({}, snapshot(value => { value.sessions.rows = [row('s1', { watchers: 0 })]; })),
    page: page(value => { value.requests.inFlight = [{ method: 'GET', route: '/api/sessions', startedAt: now - 1_500 }]; }),
  });
  const copied = copyJson(input, { host: 'v0.3.0-dev.31', client: undefined }, now + 10);
  const text = JSON.stringify(copied);
  assert.equal(copied.kind, 'polyforge-debug/1');
  assert.equal(copied.copiedAt, now + 10);
  assert.deepEqual(copied.versions, { host: 'v0.3.0-dev.31' });
  assert.ok(!text.includes(streamId), 'no stream id');
  assert.ok(!text.includes('修复登录'), 'no title');
  assert.match(copied.issues.find(item => item.id === 'no-server-watch')!.text, /会话「s1」/);
  assert.deepEqual(copied.page.requests.inFlight, [{ method: 'GET', route: '/api/sessions', ageMs: 1_500 }]);
  assert.equal(copied.page.stream.state, 'connected');
  assert.deepEqual(copied.page.watching, { sessions: 1, ready: 1, terminals: 0 });
  assert.equal(copied.server?.sessions.rows[0].id, 's1');
  assert.deepEqual(Object.keys(copied.page.connection).sort(), ['down', 'pending', 'since', 'sources']);
});

test('the copy carries the page\'s latest outages (when, how long, which links) and its streams\' ends by reason', { timeout: 5_000 }, () => {
  const input = quiet({
    page: page(value => {
      value.outages = [{ at: now - 60_000, ms: 12_000, sources: ['request', 'stream'] }, { at: now - 5_000, ms: null, sources: ['session'] }];
      value.streamEnds = { timeout: 2, host: 0, error: 1, page: 0 };
    }),
  });
  const copied = copyJson(input, {}, now);
  assert.deepEqual(copied.page.outages, [{ at: now - 60_000, ms: 12_000, sources: ['request', 'stream'] }, { at: now - 5_000, ms: null, sources: ['session'] }]);
  assert.deepEqual(copied.page.stream.ends, { timeout: 2, host: 0, error: 1, page: 0 });
});
