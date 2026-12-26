// The host page's 调试 panel (client README「调试面板」): a read-only view of this page's
// connections to its host and of what the host holds — on a desktop the right side panel's fifth panel, one column,
// 主机资源 on top (HostResources.tsx); on a phone 设置 › 主机 › 调试, without 主机资源. Opening it only reads: once a second
// this page's own bookkeeping (shared/page-debug.ts, no request), and while it is shown and the page visible one
// GET /api/workstation/debug every 2 s (and on a desktop GET /api/workstation/resources every 5 s). It starts, keeps or
// reconnects nothing, writes no client state of its own, and shows states, counts and times only (titles from the page's
// own list).
import { Component, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { harnessFacts, hostHolds } from '@polyforge/contract';
import type { DebugSessionRow, DebugSnapshot } from '@polyforge/contract';
import { connectionSnapshot } from '@polyforge/ui/kit/browser';
import { hostHoldLabels, sessionHoldLabels } from './maintenance-holds.ts';
import { readPageDebug, startVisibilityTracking } from '@polyforge/ui/kit/browser';
import type { PageDebug, StreamEnd } from '@polyforge/ui/kit/browser';
import { copyText } from '@polyforge/ui/kit/browser';
import { formatBytes, formatDuration } from '@polyforge/ui/kit/browser';
import { phoneShell } from '@polyforge/ui/kit/browser';
import { pageFetch } from '@polyforge/ui/kit/requests';
import { usePoll } from '@polyforge/ui/kit/browser';
import { Button } from '@polyforge/ui/kit/components';
import { HostResources } from './HostResources.tsx';
import {
  ago, copyJson, debugIssues, debugPollMs, debugPollTimeoutMs, debugTickMs, debugVerdict, emptyServerReading, hostNow, loopbackHost,
  parseDebugSnapshot, pollAnswered, pollCancelled, pollFailed, pollStarted, poolCount, roundTrips, routeLabel, sourceLabels, streamChannels,
  streamState,
} from './debug-state.ts';
import type { ConnectionView, DebugInput, DebugWiring, PageEnv, ServerReading } from './debug-state.ts';
import './debug-panel.css';

export type DebugPanelProps = {
  /** `side`: the desktop's right side panel; `page`: 设置 › 主机 › 调试 on a phone. */
  variant: 'side' | 'page';
  /** Whether it shows (a settings page not shown reads nothing). */
  active: boolean;
  /** A session's sidebar title, from the page's own list; on the screen only, never in the copy. */
  titleOf: (id: string) => string | undefined;
  /** The versions the page has already read; nothing is requested for them. */
  versions: { client?: string; host?: string };
  /** The page's own wiring (debug-state.ts DebugWiring): the shell's connection bar and event stream, which the panel reads but does not own. */
  wiring: DebugWiring;
  onClose?: () => void;
  /** The side panel's 主机资源 card (a desktop's only). */
  resources?: boolean;
};

const failedText = '调试面板无法显示，请关闭后重新打开。';
const shellLabels: Record<PageEnv['shell'], string> = { browser: '浏览器', 'mac-app': 'Mac 应用', android: 'Android 应用', ios: 'iPhone 应用' };
const endLabels: Record<StreamEnd, string> = { timeout: '超时', host: '主机关闭', error: '出错', page: '页面关闭' };
const runtimeLabels: Record<DebugSessionRow['runtime'], string> = { none: '无', starting: '启动中', ready: '就绪', retiring: '退出中' };
const busyLabels: Record<keyof DebugSessionRow['busy'], string> = {
  dispatching: sessionHoldLabels.dispatching, delivering: sessionHoldLabels.delivering, controlling: sessionHoldLabels.controlling,
  forking: sessionHoldLabels.forking,
};
const shortId = (id: string) => id.length > 10 ? `${id.slice(0, 8)}…` : id;
const shown = () => document.visibilityState === 'visible';

/** The page's surroundings, fixed for its life: its shell, the protocol it loaded over, https or not, loopback or not. */
function readEnv(wiring: DebugWiring): PageEnv {
  const shell = phoneShell() ?? ((window as Window & { polyforgeClient?: unknown }).polyforgeClient ? 'mac-app' : 'browser');
  const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return { shell, protocol: wiring.protocolOf(navigation?.nextHopProtocol, location.protocol), scheme: location.protocol === 'https:' ? 'https' : 'http',
    loopback: loopbackHost(location.hostname) };
}

/** The connection bar's state on the browser's epoch clock; its first cause's words (`detail`) are never read. */
function connectionView(): ConnectionView {
  const { down, since, sources, pending } = connectionSnapshot();
  return { down, since: down ? Math.round(Date.now() - (performance.now() - since)) : 0, sources: [...sources], pending };
}

/** A render failure stays inside the panel: one sentence, the page goes on. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="debug-failed" role="alert">{failedText}</p> : this.props.children; }
}

export function DebugPanel(props: DebugPanelProps) {
  // The side panel closes like the other four: ✕, its top bar icon, or Escape inside the side panel (App.tsx).
  if (props.variant === 'side') {
    return <aside id="debug-panel" className="shell-sidepanel debug-panel" data-variant="side" aria-label="调试">
      <Boundary><Panel {...props} /></Boundary>
    </aside>;
  }
  return <section id="debug-panel" className="debug-panel" data-variant="page" aria-label="调试">
    <Boundary><Panel {...props} /></Boundary>
  </section>;
}

function Panel({ variant, active, titleOf, versions, wiring, onClose, resources }: DebugPanelProps) {
  const env = useMemo(() => readEnv(wiring), [wiring]);
  const [visible, setVisible] = useState(shown);
  const [reading, setReading] = useState<{ page: PageDebug; connection: ConnectionView } | null>(null);
  const [server, setServer] = useState<ServerReading>(emptyServerReading);
  const [copied, setCopied] = useState(false);
  const read = useCallback(() => setReading({ page: readPageDebug(), connection: connectionView() }), []);

  useEffect(() => { startVisibilityTracking(); }, []);
  useEffect(() => {
    const change = () => { setVisible(shown()); read(); };
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, [read]);
  // Once a second while shown and visible: the page's own bookkeeping, no request.
  useEffect(() => {
    if (!active || !visible) return;
    read();
    const timer = setInterval(read, debugTickMs);
    return () => clearInterval(timer);
  }, [active, visible, read]);

  // The one request. Not PiWeb's (an unanswered request would take the connection bar's `request` link down) nor
  // fetchWithLogin (a 401 would ask for the key): a full connection pool must not make the panel change the page, so it
  // is the one link that does not report to connection-status.ts.
  usePoll(async signal => {
    const page = readPageDebug();
    const stream = page.stream && !page.stream.ended ? page.stream.id : null;
    const started = Date.now();
    setServer(current => pollStarted(current, started));
    const timeout = AbortSignal.timeout(debugPollTimeoutMs);
    try {
      const response = await pageFetch(`/api/workstation/debug${stream ? `?stream=${encodeURIComponent(stream)}` : ''}`,
        { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, timeout]) });
      const headersAt = Date.now();
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (signal.aborted) return setServer(pollCancelled);
        const status = response.status;
        return setServer(current => pollFailed(current, { kind: status === 401 ? 'login' : 'http', status, at: headersAt }, headersAt - started));
      }
      const snapshot = parseDebugSnapshot(await response.json().catch(() => undefined));
      if (signal.aborted) return setServer(pollCancelled);
      const at = Date.now();
      // A body cut by the 5 s limit is a timeout, not a wrong answer.
      setServer(current => snapshot ? pollAnswered(current, { snapshot, at, roundTripMs: headersAt - started, sentStream: stream })
        : pollFailed(current, { kind: timeout.aborted ? 'timeout' : 'invalid', status: timeout.aborted ? null : response.status, at }, at - started));
    } catch {
      if (signal.aborted) return setServer(pollCancelled);
      const at = Date.now();
      setServer(current => pollFailed(current, { kind: timeout.aborted ? 'timeout' : 'network', status: null, at }, at - started));
    }
  }, active ? debugPollMs : undefined, [active], active);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_400);
    return () => clearTimeout(timer);
  }, [copied]);

  const input: DebugInput | null = reading && { page: reading.page, env, connection: reading.connection, server, wiring };
  const name = (id: string) => titleOf(id) ?? shortId(id);
  const issues = input ? debugIssues(input, name) : [];
  const verdict = debugVerdict(input, issues);
  const copy = () => {
    if (!input) return;
    void copyText(JSON.stringify(copyJson(input, versions, Date.now()), null, 2)).then(() => setCopied(true), () => undefined);
  };

  return <>
    <header className="debug-head">
      {variant === 'side' && <h2>调试</h2>}
      <span className="debug-verdict" data-tone={verdict.tone} role="status">{verdict.text}</span>
      <span className="debug-head-tools">
        <Button size="small" disabled={!input} onClick={copy}>{copied ? '已复制' : '复制 JSON'}</Button>
        {onClose && <button type="button" className="shell-button shell-icon-button" aria-label="关闭调试栏" title="关闭调试栏" onClick={onClose}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"
            aria-hidden="true"><path d="m3.5 3.5 9 9m0-9-9 9" /></svg></button>}
      </span>
    </header>
    <div className="debug-body">
      {resources && <HostResources active={active} />}
      {issues.length > 0 && <ul className="debug-issues" aria-label="问题">
        {issues.map(issue => <li key={issue.id} data-tone={issue.tone} data-issue={issue.id}>{issue.text}</li>)}
      </ul>}
      {input && <div className="debug-sections">
        <PageSection input={input} />
        <StreamSection input={input} />
        <HostSection input={input} name={name} />
      </div>}
    </div>
  </>;
}

function Row({ label, children, sub, tone }: { label: string; children: ReactNode; sub?: ReactNode; tone?: 'warning' | 'error' | 'ok' | 'dim' }) {
  return <div className="debug-row" data-tone={tone}>
    <dt>{label}</dt>
    <dd><span>{children}</span>{sub && <small>{sub}</small>}</dd>
  </div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="debug-section" aria-label={title}>
    <h3>{title}</h3>
    <dl>{children}</dl>
  </section>;
}

const joinParts = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' · ');

function PageSection({ input }: { input: DebugInput }) {
  const { page, env, connection, server, wiring } = input;
  const now = page.at;
  const inFlight = [...page.requests.inFlight].sort((a, b) => a.startedAt - b.startedAt);
  const trips = roundTrips(page.requests.samples);
  const watches = page.workstation?.watches ?? [];
  const last = server.samples.at(-1);
  return <Section title="本页面">
    <Row label="外壳">{shellLabels[env.shell]}</Row>
    <Row label="协议" sub={env.protocol === 'http/1.1' ? `每个源 ${wiring.http1Connections} 个连接，所有标签页共用` : undefined}>{env.protocol ?? '未知'}</Row>
    <Row label="连接方式">{joinParts([env.scheme === 'https' ? 'HTTPS' : 'HTTP', env.loopback ? '本机回环' : '非回环'])}</Row>
    <Row label="可见性" sub={page.visibility.trackingSince !== null ? joinParts([`隐藏过 ${page.visibility.hiddenCount} 次`,
      page.visibility.lastHiddenAt !== null && `上次隐藏于 ${ago(now - page.visibility.lastHiddenAt)}`]) : undefined}>
      {page.visibility.hidden ? '隐藏' : '可见'}</Row>
    {/* Only when it has something to say: a connection that is fine is the header's 正常 (UI audit D-A1). */}
    {(connection.down || connection.pending > 0) && <Row label="连接状态" tone={connection.down ? 'warning' : undefined}
      sub={connection.pending ? `${connection.pending} 条消息待发送` : undefined}>
      {connection.down ? `断开 ${formatDuration(now - connection.since)}（${connection.sources.map(source => sourceLabels[source]).join('、')}）` : '已连接'}
    </Row>}
    <Row label="进行中的请求" sub={inFlight.length ? <span className="debug-lines">{inFlight.slice(0, 6).map((request, index) =>
      <span key={index}>{`${request.method} ${routeLabel(request.route)} · 已等待 ${formatDuration(now - request.startedAt)}`}</span>)}</span> : undefined}>
      {inFlight.length ? `${inFlight.length} 个，最久 ${formatDuration(now - inFlight[0].startedAt)}` : '无'}
    </Row>
    <Row label="请求统计" sub={trips ? `最近 ${page.requests.samples.length} 次：中位 ${trips.p50Ms} ms · 最长 ${trips.maxMs} ms` : undefined}>
      {`已完成 ${page.requests.done} · 失败 ${page.requests.failed} · 超时 ${page.requests.timedOut}`}
    </Row>
    <Row label="调试轮询" sub={<Spark samples={server.samples} />}>
      {joinParts([last ? (last.failed ? '上次失败' : `往返 ${last.ms} ms`) : '尚未应答', `次数 ${server.requests}`, `失败 ${server.failures}`])}
    </Row>
    <Row label="本页观看">{`会话 ${watches.length} 个（就绪 ${watches.filter(watch => watch.ready).length}）· 终端 ${page.workstation?.terminals ?? 0} 个`}</Row>
  </Section>;
}

/** The poll's last round trips: the 5 s timeout is full height, on a square root; a failure is full and marked. */
function Spark({ samples }: { samples: ServerReading['samples'] }) {
  if (!samples.length) return null;
  return <svg className="debug-spark" viewBox={`0 0 ${samples.length * 4} 16`} preserveAspectRatio="none" aria-hidden="true">
    {samples.map((sample, index) => {
      const height = sample.failed ? 16 : Math.max(1, Math.round(Math.sqrt(Math.min(sample.ms, debugPollTimeoutMs) / debugPollTimeoutMs) * 16));
      return <rect key={index} x={index * 4} y={16 - height} width="3" height={height} data-failed={sample.failed || undefined} />;
    })}
  </svg>;
}

function StreamSection({ input }: { input: DebugInput }) {
  const { page, server, wiring } = input;
  const now = page.at;
  const state = streamState(page);
  const live = page.stream && !page.stream.ended ? page.stream : null;
  const workstation = page.workstation;
  const snapshot = server.snapshot;
  const hostTime = hostNow(server, now);
  const self = snapshot?.streams.mine.find(stream => stream.self);
  const pool = poolCount(input);
  const stateText = state === 'none' ? '未打开（没有会话或终端需要）'
    : state === 'connecting' ? `连接中 ${formatDuration(now - live!.createdAt)}${workstation?.streamDown ? `（第 ${workstation.reopenAttempt} 次重连）` : ''}`
    : state === 'connected' ? '已连接'
    : `重连中（第 ${workstation!.reopenAttempt} 次${workstation!.reopenDueAt !== null ? `，${formatDuration(Math.max(0, workstation!.reopenDueAt - now))}后` : ''}）`;
  const silent = live && live.lastFrameAt !== null ? now - live.lastFrameAt : null;
  return <Section title="事件流">
    <Row label="状态" tone={state === 'retrying' ? 'error' : state === 'connected' ? 'ok' : undefined}>{stateText}</Row>
    {live && live.openedAt !== null && <Row label="时间" sub={silent !== null ? <Freshness ageMs={silent} /> : undefined}>
      {joinParts([`打开于 ${ago(now - live.openedAt)}`, silent !== null && `上次收到数据 ${ago(silent)}`])}</Row>}
    {live && <Row label="帧">{`数据帧 ${live.frames} · 心跳 ${live.heartbeats}`}</Row>}
    {live && <Row label="频道">{`会话 ${live.watches}/${streamChannels.watches} · 终端 ${live.terminals}/${streamChannels.terminals}`}</Row>}
    {page.lastEnd && <Row label="上次结束">{`${endLabels[page.lastEnd.reason]} · ${ago(now - page.lastEnd.at)}`}</Row>}
    {snapshot && hostTime !== null && <>
      <Row label="本页的流在主机上" tone={live?.id && !self ? 'warning' : undefined}>
        {self ? joinParts(['在', `积压 ${formatBytes(self.queuedBytes)} / ${formatBytes(snapshot.streams.maxQueuedBytes)}`,
          `主机上次写入 ${ago(hostTime - self.lastWriteAt)}`]) : '不在'}
      </Row>
      <Row label="本浏览器的流" sub={snapshot.streams.mine.length ? <span className="debug-lines">{snapshot.streams.mine.map((stream, index) =>
        <span key={index}>{joinParts([stream.self ? '本页' : '其他页面', `打开 ${ago(hostTime - stream.openedAt)}`, `会话 ${stream.watches}`,
          `终端 ${stream.terminals}`, `积压 ${formatBytes(stream.queuedBytes)}`])}</span>)}</span> : undefined}>
        {`${snapshot.streams.mine.length} 条（本页 ${self ? 1 : 0} · 其他页面 ${snapshot.streams.mine.length - (self ? 1 : 0)}）`}
      </Row>
      <Row label="主机合计" sub={`自启动以来：打开 ${snapshot.streams.opened} · 因满 ${snapshot.streams.max} 被拒 ${snapshot.streams.refused} · 因积压被断开 ${snapshot.streams.cut}`}>
        {`事件流 ${snapshot.streams.total}/${snapshot.streams.max}（其中其他登录 ${snapshot.streams.others} 条）`}
      </Row>
      <Row label="终端">{`运行 ${snapshot.terminals.running}/${snapshot.terminals.max} · 已分离 ${snapshot.terminals.detached}`}</Row>
    </>}
    {pool && <Row label="连接表" tone={pool.total >= wiring.http1Connections ? 'error' : pool.total >= wiring.http1Connections - 1 ? 'warning' : undefined}
      sub={`至少占用 ${Math.min(pool.total, wiring.http1Connections)}/${wiring.http1Connections}：事件流 ${pool.streams} · 本页请求 ${pool.requests} · 调试请求 ${pool.poll}（只计已等待 1 秒以上的请求）`}>
      <span className="debug-pool" aria-hidden="true">{Array.from({ length: wiring.http1Connections }, (_, index) =>
        <span key={index} data-kind={index < pool.streams ? 'stream' : index < pool.streams + pool.requests ? 'request'
          : index < pool.total ? 'poll' : 'free'} />)}</span>
    </Row>}
  </Section>;
}

/** Since the stream's last frame, against the 30 s after which the page reconnects; a mark at each 10 s heartbeat. */
function Freshness({ ageMs }: { ageMs: number }) {
  const fraction = Math.min(1, ageMs / 30_000);
  return <span className="debug-fresh" data-tone={ageMs >= 20_000 ? 'warning' : undefined} aria-hidden="true">
    <span style={{ width: `${fraction * 100}%` }} />
  </span>;
}

function HostSection({ input, name }: { input: DebugInput; name: (id: string) => string }) {
  const { page, server } = input;
  const snapshot = server.snapshot;
  const hostTime = hostNow(server, page.at);
  const watched = new Set((page.workstation?.watches ?? []).map(watch => watch.id));
  return <Section title="主机">
    {!snapshot || hostTime === null ? <Row label="主机读数">{server.failure ? '无法读取' : '等待主机…'}</Row> : <>
      <Row label="主机服务" sub={server.receivedAt !== null ? `读到于 ${ago(page.at - server.receivedAt)}` : undefined}
        tone={snapshot.service.maintenance ? 'warning' : undefined}>
        {joinParts([`已运行 ${formatDuration(hostTime - snapshot.service.startedAt)}`, snapshot.service.maintenance && '维护中'])}
      </Row>
      <MaintenanceHolds snapshot={snapshot} hostTime={hostTime} name={name} />
      <Row label="会话运行时" sub={snapshot.sessions.omitted ? `另有 ${snapshot.sessions.omitted} 个空闲会话未列出` : undefined}>
        {snapshot.sessions.rows.length ? `${snapshot.sessions.rows.length} 个` : '无（本次启动以来没有用过会话）'}
      </Row>
      {snapshot.sessions.rows.length > 0 && <div className="debug-sessions">
        {[...snapshot.sessions.rows].sort((a, b) => Number(watched.has(b.id)) - Number(watched.has(a.id))).map(row =>
          <SessionRow key={row.id} row={row} hostTime={hostTime} name={name(row.id)} mine={watched.has(row.id)} />)}
      </div>}
    </>}
  </Section>;
}

/**
 * What would hold off maintenance (a host update) now: the host's holds, then each locked session by name. The same
 * items a refused update names.
 */
function MaintenanceHolds({ snapshot, hostTime, name }: { snapshot: DebugSnapshot; hostTime: number; name: (id: string) => string }) {
  const { writes } = snapshot.holds;
  const items = hostHolds.filter(hold => hold === 'writes' ? writes.count > 0 : snapshot.holds[hold]).map(hold => hold === 'writes'
    ? `${hostHoldLabels.writes}（${writes.count} 个${writes.oldest ? `，最久 ${formatDuration(hostTime - writes.oldest.since)}，${writes.oldest.route}` : ''}）`
    : hostHoldLabels[hold]);
  for (const row of snapshot.sessions.rows) if (row.locked) items.push(`会话「${name(row.id)}」`);
  return <Row label="维护阻挡" tone={items.length ? 'warning' : undefined}
    sub={items.length ? <span className="debug-lines">{items.map(item => <span key={item}>{item}</span>)}</span> : undefined}>
    {items.length ? `${items.length} 项（这时主机更新会被拒绝）` : '无'}
  </Row>;
}

function SessionRow({ row, hostTime, name, mine }: { row: DebugSessionRow; hostTime: number; name: string; mine: boolean }) {
  const busy = (Object.keys(busyLabels) as (keyof DebugSessionRow['busy'])[]).filter(key => row.busy[key]).map(key => busyLabels[key]);
  const runtime = joinParts([row.runtime === 'starting' && row.runtimeSince !== null ? `启动中 ${formatDuration(hostTime - row.runtimeSince)}`
    : runtimeLabels[row.runtime], `启动 ${row.starts} 次`]);
  const turn = row.turn === 'idle' ? '空闲' : row.turnSince === null ? (row.turn === 'waiting' ? '等待运行时' : '运行中')
    : `${row.turn === 'waiting' ? '等待运行时' : '运行中'} ${formatDuration(hostTime - row.turnSince)}`;
  return <article className="debug-session" data-session={row.id} aria-label={name}>
    <div className="debug-session-name">
      <strong>{name}</strong>
      {mine && <span className="debug-tag">本页</span>}
      <span className="debug-tag">{row.harness === 'claude' ? 'Claude' : harnessFacts[row.harness].displayName}</span>
      {row.locked && <span className="debug-tag" data-tone="warning">锁定</span>}
      {row.runtimeBusy && <span className="debug-tag" data-tone="warning">{sessionHoldLabels.runtimeBusy}</span>}
      {busy.map(label => <span key={label} className="debug-tag" data-tone="warning">{label}</span>)}
    </div>
    <div>{joinParts([`运行时 ${runtime}`, `本轮 ${turn}`, row.abortRequested && '已请求中止'])}</div>
    <div>{joinParts([`排队 ${row.queued}`, `工具 ${row.tools}`, `等待输入 ${row.awaitingInput}`, `后台 ${row.background}`,
      `观看者 ${row.watchers}${mine ? '（其中本页 1）' : ''}`])}</div>
    <small>{joinParts([`日志 seq ${row.journal.head} · 保留 ${row.journal.kept}/2000 条 · ${formatBytes(row.journal.bytes)}/2 MB`,
      row.lastEvent && `上次事件 ${row.lastEvent.type} · ${ago(hostTime - row.lastEvent.at)}`,
      row.lastExit && `上次退出 ${ago(hostTime - row.lastExit.at)}${row.lastExit.killed ? '（被系统强制结束，SIGKILL）' : ''}`])}</small>
  </article>;
}
