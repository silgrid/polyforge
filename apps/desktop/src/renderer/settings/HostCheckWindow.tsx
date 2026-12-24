// The host check window: connects over SSH (saved app-key target or the shared SSH login panel), reads hostop status and
// says it in one verdict with its action (启动, 管理主机), four rows (supervisor, services, ports) and the log tails.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { HostStatus } from '@polyforge/host';
import { HOST_READY_POLL_MS, HOST_READY_TIMEOUT_MS, hostReady, hostVerdict } from '../../shared/host-ready.ts';
import type { HostVerdict } from '../../shared/host-ready.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { settleRemote } from '../client-workstations.ts';
import { copyText, formatDuration, relativeTime, useNow } from '@polyforge/ui/kit/browser';
import { Button, Dialog, PageTabs } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { SshLoginPanel } from './SshLoginPanel.tsx';
import type { SshConnected } from './SshLoginPanel.tsx';
import './native-wizard.css';
const copy = WORKSTATION_COPY.hostCheck;
const kindCopy = WORKSTATION_COPY.busy.kind;
const stepCopy = WORKSTATION_COPY.install.step;
const { doneMark, failMark } = WORKSTATION_COPY.install;
const failedOf = (error: unknown) => error instanceof Error ? error.message : copy.failed;
type StatusSource = { kind: 'saved'; id: string } | { kind: 'session'; id: string; hostId?: string };
type StartProblem = keyof typeof copy.startReasons | 'timeout';
function serviceText(service: HostStatus['services']['station']): string {
  if (!service.running) return copy.stopped;
  return [copy.running, ...(service.pid !== undefined ? [copy.pid(service.pid)] : []),
    ...(service.startedAt !== undefined ? [copy.startedAt(service.startedAt)] : [])].join(' · ');
}
function supervisorText(supervisor: HostStatus['supervisor']): string {
  if (!supervisor.running) return copy.stopped;
  return [copy.running, ...(supervisor.pid !== undefined ? [copy.pid(supervisor.pid)] : []),
    ...(supervisor.startedAt !== undefined ? [copy.startedAt(supervisor.startedAt)] : []),
    ...(supervisor.version !== undefined ? [copy.version(supervisor.version)] : [])].join(' · ');
}
const opWords = (op: NonNullable<HostStatus['hostOp']>) => ({ kind: kindCopy[op.kind as keyof typeof kindCopy] ?? op.kind,
  step: stepCopy[op.step as keyof typeof stepCopy] ?? op.step });
function hostOpText(op: NonNullable<HostStatus['hostOp']>): string {
  const { kind, step } = opWords(op);
  return `${kind} · ${step} · ${op.client}${op.ownerAlive ? '' : ` · ${copy.interrupted}`}`;
}
function statusSummary(status: HostStatus): string[] {
  const op = status.hostOp;
  return [
    `${copy.supervisor}: ${supervisorText(status.supervisor)}`,
    `${copy.station}: ${serviceText(status.services.station)}`,
    `${copy.aihub}: ${serviceText(status.services.aihub)}`,
    `${copy.pagePort}: ${copy.portLine(status.ports.page.port, status.ports.page.listening)}`,
    `${copy.previewPort}: ${copy.portLine(status.ports.preview.port, status.ports.preview.listening)}`,
    `${copy.aihubPort}: ${copy.portLine(status.ports.aihub.port, status.ports.aihub.listening)}`,
    `${copy.hold}: ${status.hold ? copy.holdOn : copy.holdOff}`,
    `${copy.hostOp}: ${op === null ? copy.none : hostOpText(op)}`,
  ];
}
function diagnosticText(name: string, status: HostStatus): string {
  return [
    copy.title(name),
    ...statusSummary(status),
    ...(status.stationIssue !== undefined ? [`${copy.stationIssue}: ${status.stationIssue}`] : []),
    '',
    `[${copy.logSupervisor}]`, status.logs.supervisor || copy.logEmpty,
    `[${copy.logStation}]`, status.logs.station || copy.logEmpty,
    `[${copy.logAihub}]`, status.logs.aihub || copy.logEmpty,
  ].join('\n');
}
/** What the window says at its top: a read's verdict, or that it is checking, waiting for a start, or needs a login. */
type View = HostVerdict | 'root-install' | 'checking' | 'starting' | 'login';
/** A mark's look (native-wizard.css): 'checking' spins. */
type Mark = 'pass' | 'warn' | 'fail' | 'checking' | 'unfinished';
const viewMark: Record<View, Mark> = { ok: 'pass', unreachable: 'warn', busy: 'warn', interrupted: 'warn', held: 'warn', stopped: 'fail',
  failed: 'fail', checking: 'checking', starting: 'checking', login: 'unfinished', 'not-installed': 'unfinished', 'root-install': 'unfinished' };
const markText: Record<Mark, string> = { pass: doneMark, warn: '!', fail: failMark, checking: '', unfinished: '–' };
const uptime = (startedAt: string | undefined, now: number) =>
  startedAt === undefined ? undefined : formatDuration(now - Date.parse(startedAt), true);
/** The verdict's title and the line under it; `at` is the account and address, empty when unknown. */
function viewText(view: View, status: HostStatus | undefined, now: number, at: string, error: string): [string, string] {
  const words = copy.verdict;
  if (view === 'checking') return [copy.checking, at ? words.connecting(at) : copy.connecting];
  if (view === 'starting') return [words.starting, words.startingBody];
  if (view === 'root-install') return [words.rootInstall, words.rootInstallBody];
  if (view === 'login') return [words.login, error || words.loginBody];
  if (status === undefined || view === 'not-installed') return [words.notInstalled, words.notInstalledBody(at)];
  if ((view === 'busy' || view === 'interrupted') && status.hostOp !== null) {
    const { kind, step } = opWords(status.hostOp);
    return view === 'busy' ? [words.busy(kind), words.busyBody(step, status.hostOp.client)] : [words.interrupted(kind), words.interruptedBody(step)];
  }
  if (view === 'held') return [words.held, words.heldBody];
  if (view === 'stopped') return [words.stopped, words.stoppedBody];
  if (view === 'failed') return [words.failed, status.stationIssue ?? words.failedBody];
  if (view === 'unreachable') return [words.unreachable, words.unreachableBody(status.ports.page.port)];
  return [words.ok, words.okBody(status.supervisor.version ?? status.current ?? '', uptime(status.supervisor.startedAt, now))];
}
/** One row: its mark, name, what it is doing and for how long; `pending` (checking, starting) spins instead of failing. */
function CheckRow({ name, up, pending, since, children }: { name: string; up: boolean; pending?: string; since?: string; children: ReactNode }) {
  const mark = pending !== undefined ? 'checking' : up ? 'pass' : 'fail';
  return <li data-status={mark}>
    <span className="native-wizard-mark" aria-hidden="true">{markText[mark]}</span>
    <b>{name}</b><span>{pending ?? children}</span>{pending === undefined && <small>{since}</small>}
  </li>;
}
export type HostCheckWindowProps = {
  bridge: Pick<NativeRemoteBridge, 'action' | 'check'>;
  ssh?: NativeSetupSsh;
  /** The saved SSH target to prefill the login panel when the app-key check cannot run without a login. */
  initial?: { host: string; port: number; user: string };
  /** The saved host row: its app-key target is tried first without a login panel. */
  savedHostId?: string;
  name: string;
  /** The entry that opened this window is still abnormal or disconnected: all running points at firewall or address. */
  entryDown?: boolean;
  onManage?(): void;
  /** Runs once the host is ready; a returned sentence is shown in the window. */
  onStarted?(): void | Promise<string | void>;
  onClose(): void;
};
export function HostCheckWindow({ bridge, ssh, initial, savedHostId, name, entryDown = false, onManage, onStarted, onClose }: HostCheckWindowProps) {
  const [session, setSession] = useState<string>();
  const [status, setStatus] = useState<HostStatus>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'check' | 'start' | undefined>(savedHostId === undefined ? undefined : 'check');
  const [checkedAt, setCheckedAt] = useState(0);
  const [logs, setLogs] = useState<{ open?: boolean; tab?: keyof HostStatus['logs'] }>({});
  const now = useNow();
  const [needLogin, setNeedLogin] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startProblem, setStartProblem] = useState<StartProblem>();
  const [copied, setCopied] = useState('');
  const [unavailable, setUnavailable] = useState<'not-installed' | 'root-install'>();
  const active = useRef(true);
  const statusSeq = useRef(0);
  const startingRef = useRef(false);
  const sessionRef = useRef<string | undefined>(undefined);
  const deadline = useRef(0);
  const notified = useRef(false);
  const callStatus = useCallback(async (source: StatusSource): Promise<HostStatus | 'not-installed' | 'root-install' | undefined> => {
    const seq = ++statusSeq.current;
    const live = () => active.current && statusSeq.current === seq;
    const result = source.kind === 'saved'
      ? await settleRemote(() => bridge.check(source.id, { action: 'status' }))
      : await settleRemote(() => bridge.action(source.id, { action: 'status', ...(source.hostId !== undefined && { hostId: source.hostId }) }));
    if (!live()) return undefined;
    if (!result.ok) {
      if (source.kind === 'saved' && result.code === 'not-found') {
        setNeedLogin(true); setStatus(undefined); setUnavailable(undefined); setError('');
        return undefined;
      }
      if (result.reason === 'not-installed' || result.reason === 'root-install') {
        setCheckedAt(Date.now()); setUnavailable(result.reason); setStatus(undefined); setError(''); setNeedLogin(false);
        return result.reason;
      }
      throw new Error(result.message);
    }
    if (result.status === undefined) throw new Error(copy.failed);
    setCheckedAt(Date.now()); setStatus(result.status); setUnavailable(undefined); setError(''); setNeedLogin(false);
    return result.status;
  }, [bridge]);
  useEffect(() => {
    active.current = true;
    if (savedHostId === undefined) { setNeedLogin(true); setLoading(undefined); return; }
    setLoading('check');
    void (async () => {
      try { await callStatus({ kind: 'saved', id: savedHostId }); }
      catch (failed) { if (active.current) { setError(failedOf(failed)); setNeedLogin(true); } }
      finally { if (active.current) setLoading(undefined); }
    })();
    return () => { active.current = false; statusSeq.current++; startingRef.current = false; };
  }, [callStatus, savedHostId]);
  useEffect(() => () => {
    const id = sessionRef.current;
    sessionRef.current = undefined;
    if (id !== undefined) void ssh?.close(id).catch(() => {});
    if (savedHostId !== undefined) void bridge.check(savedHostId, { action: 'close' }).catch(() => {});
  }, [ssh, bridge, savedHostId]);
  async function refreshStatus(announceLoading = false) {
    if (announceLoading) { setLoading('check'); setCopied(''); }
    try {
      if (session !== undefined) await callStatus({ kind: 'session', id: session, ...(savedHostId !== undefined && { hostId: savedHostId }) });
      else if (savedHostId !== undefined) await callStatus({ kind: 'saved', id: savedHostId });
      else setNeedLogin(true);
    } catch (failed) {
      if (active.current) setError(failedOf(failed));
    } finally {
      if (active.current && announceLoading) setLoading(undefined);
    }
  }
  async function connected(result: SshConnected) {
    sessionRef.current = result.session;
    const next = await callStatus({ kind: 'session', id: result.session, ...(savedHostId !== undefined && { hostId: savedHostId }) });
    if (next === undefined) throw new Error(copy.failed);
    if (active.current) setSession(result.session);
  }
  async function startHost() {
    if (status === undefined || !status.installed || status.hold || status.hostOp !== null || starting || startingRef.current) return;
    startingRef.current = true;
    let polling = false;
    setLoading('start');
    setStartProblem(undefined);
    setError('');
    setCopied('');
    notified.current = false;
    try {
      const result = session !== undefined
        ? await settleRemote(() => bridge.action(session, { action: 'start-host', ...(savedHostId !== undefined && { hostId: savedHostId }) }))
        : savedHostId !== undefined
          ? await settleRemote(() => bridge.check(savedHostId, { action: 'start-host' }))
          : undefined;
      if (!active.current) return;
      if (result === undefined) { setNeedLogin(true); return; }
      if (!result.ok) { setError(result.message); return; }
      const start = result.start;
      if (start === undefined) return;
      if (start.started) {
        polling = true;
        deadline.current = Date.now() + HOST_READY_TIMEOUT_MS;
        setStarting(true);
      } else if (start.reason === 'already-running') {
        await refreshStatus();
      } else {
        setStartProblem(start.reason);
        if (start.reason === 'hold' || start.reason === 'operation') await refreshStatus();
      }
    } catch (failed) {
      if (active.current) setError(failedOf(failed));
    } finally {
      if (!polling) startingRef.current = false;
      if (active.current) setLoading(undefined);
    }
  }
  useEffect(() => {
    if (!starting) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      if (Date.now() >= deadline.current) {
        startingRef.current = false;
        setStarting(false);
        setStartProblem('timeout');
        return;
      }
      await refreshStatus();
      if (cancelled) return;
      const wait = Math.min(HOST_READY_POLL_MS, Math.max(0, deadline.current - Date.now()));
      timer = setTimeout(() => { void tick(); }, wait);
    };
    timer = setTimeout(() => { void tick(); }, HOST_READY_POLL_MS);
    return () => { cancelled = true; if (timer !== undefined) clearTimeout(timer); };
  }, [starting, session, savedHostId, bridge]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!starting || status === undefined || !hostReady(status)) return;
    startingRef.current = false;
    setStarting(false);
    if (notified.current) return;
    notified.current = true;
    void Promise.resolve(onStarted?.()).then(problem => { if (problem && active.current) setError(problem); },
      failed => { if (active.current) setError(failedOf(failed)); });
  }, [starting, status, onStarted]);
  async function copyDiagnostics() {
    if (status === undefined) return;
    try {
      await copyText(diagnosticText(name, status));
      if (active.current) setCopied(copy.copied);
    } catch {
      if (active.current) setCopied(copy.copyFailed);
    }
  }
  const checking = loading === 'check';
  const verdict = status !== undefined ? hostVerdict(status, entryDown) : unavailable;
  const view: View = checking ? 'checking' : starting ? 'starting' : verdict ?? 'login';
  const at = session === undefined && initial ? `${initial.user}@${initial.host}` : '';
  const [title, body] = viewText(view, status, now, at, error);
  const logTab = logs.tab ?? (verdict !== 'failed' ? 'supervisor' : status?.services.station.running && !status.services.aihub.running ? 'aihub' : 'station');
  const logsOpen = logs.open ?? (verdict === 'failed' && !starting);
  const pending = (up?: boolean) => checking ? copy.row.checking : starting && !up ? copy.verdict.starting : undefined;
  const service = (name: string, state?: HostStatus['services']['station']) =>
    <CheckRow name={name} up={state?.running === true} pending={pending(state?.running)} since={state?.running ? uptime(state.startedAt, now) : undefined}>
      {state?.running ? copy.running : <span data-down>{copy.row.stopped}</span>}</CheckRow>;
  const ports = status && ([[copy.row.page, status.ports.page], [copy.row.preview, status.ports.preview], [copy.row.aihub, status.ports.aihub]] as const);
  const portsUp = ports?.every(([, port]) => port.listening) === true;
  return <Dialog title={copy.title(name)} onClose={onClose} size="large" footer={view === 'login' ? undefined : <>
    <span className="native-wizard-hint" role="status">{copied || (!checking && copy.checked(relativeTime(checkedAt, now)))}</span>
    {status !== undefined && <Button onClick={() => void copyDiagnostics()}>{copy.copyDiagnostic}</Button>}
    {checking && status === undefined ? <Button onClick={onClose}>{copy.cancel}</Button>
      : <Button busy={checking} disabled={starting || loading === 'start'} onClick={() => void refreshStatus(true)}>{copy.recheck}</Button>}
  </>}>
    <section className="host-check-verdict" data-status={viewMark[view]}>
      <span className="native-wizard-mark" aria-hidden="true">{markText[viewMark[view]]}</span>
      <div role="status"><b>{title}</b><p>{body}</p></div>
      {view === 'stopped' && <Button kind="primary" busy={loading === 'start'} onClick={() => void startHost()}>{copy.start}</Button>}
      {onManage && (viewMark[view] === 'warn' && view !== 'unreachable' || view === 'failed') &&
        <Button kind={view === 'failed' ? undefined : 'primary'} onClick={onManage}>{copy.manage}</Button>}
    </section>
    {startProblem !== undefined && viewMark[view] === 'fail' && <p role="alert">
      {startProblem === 'timeout' ? copy.startTimeout : copy.startReasons[startProblem]}</p>}
    {error && !checking && view !== 'login' && <p role="alert">{error}</p>}
    {view === 'login' && <SshLoginPanel ssh={ssh} initial={initial} chooseAccount={ssh !== undefined} allowPassword={ssh !== undefined}
      submitLabel={copy.connect} trustLabel={copy.trust} cancelLabel={copy.cancel} onCancel={onClose}
      pendingLabel={copy.connecting} onConnected={connected} />}
    {(checking || status !== undefined) && <ul className="host-check-rows">
      {service(copy.row.supervisor, status?.supervisor)}
      {service(copy.row.station, status?.services.station)}
      {service(copy.row.aihub, status?.services.aihub)}
      <CheckRow name={copy.row.ports} up={portsUp} pending={pending(portsUp)}>
        {ports?.map(([label, port]) => <span key={label} data-down={!port.listening || undefined}>
          {label} {port.port}{port.listening ? '' : ` ${copy.row.closed}`}</span>)}
      </CheckRow>
    </ul>}
    {status !== undefined && <details className="host-check-logs" open={logsOpen}>
      <summary onClick={event => { event.preventDefault(); setLogs({ ...logs, open: !logsOpen }); }}>{copy.logsTitle}</summary>
      <PageTabs label={copy.logsTitle} value={logTab} onChange={tab => setLogs({ ...logs, tab })}
        tabs={(['supervisor', 'station', 'aihub'] as const).map(id => ({ id, label: copy.row[id] }))} />
      <pre className="native-wizard-logtext" role="tabpanel" aria-label={copy.row[logTab]}><code>{status.logs[logTab] || copy.logEmpty}</code></pre>
    </details>}
  </Dialog>;
}
