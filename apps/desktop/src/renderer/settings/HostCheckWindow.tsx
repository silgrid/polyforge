// The host check window: connects over SSH (saved app-key target or the shared SSH login panel), reads hostop status,
// shows the supervisor, services, ports, hold/host-op state and log tails, and offers 启动 when the supervisor is not running.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostStatus } from '@polyforge/host';
import { HOST_READY_POLL_MS, HOST_READY_TIMEOUT_MS, hostBusyMessage, hostReady } from '../../shared/host-ready.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { settleRemote } from '../client-workstations.ts';
import { copyText } from '@polyforge/ui/kit/browser';
import { Button, Dialog } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { SshLoginPanel } from './SshLoginPanel.tsx';
import type { SshConnected } from './SshLoginPanel.tsx';
import './settings-remote.css';
import './native-wizard.css';
const copy = WORKSTATION_COPY.hostCheck;
const checkCopy = WORKSTATION_COPY.check;
const wizardCopy = WORKSTATION_COPY.wizard;
const kindCopy = WORKSTATION_COPY.busy.kind;
const stepCopy = WORKSTATION_COPY.install.step;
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
function hostOpText(op: NonNullable<HostStatus['hostOp']>): string {
  const kind = kindCopy[op.kind as keyof typeof kindCopy] ?? op.kind;
  const step = stepCopy[op.step as keyof typeof stepCopy] ?? op.step;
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
  const [loading, setLoading] = useState(false);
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
        setUnavailable(result.reason); setStatus(undefined); setError(''); setNeedLogin(false);
        return result.reason;
      }
      throw new Error(result.message);
    }
    if (result.status === undefined) throw new Error(copy.failed);
    setStatus(result.status); setUnavailable(undefined); setError(''); setNeedLogin(false);
    return result.status;
  }, [bridge]);
  useEffect(() => {
    active.current = true;
    if (savedHostId === undefined) { setNeedLogin(true); setLoading(false); return; }
    setLoading(true);
    void (async () => {
      try { await callStatus({ kind: 'saved', id: savedHostId }); }
      catch (failed) { if (active.current) { setError(failedOf(failed)); setNeedLogin(true); } }
      finally { if (active.current) setLoading(false); }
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
    if (announceLoading) { setLoading(true); setCopied(''); }
    try {
      if (session !== undefined) await callStatus({ kind: 'session', id: session, ...(savedHostId !== undefined && { hostId: savedHostId }) });
      else if (savedHostId !== undefined) await callStatus({ kind: 'saved', id: savedHostId });
      else setNeedLogin(true);
    } catch (failed) {
      if (active.current) setError(failedOf(failed));
    } finally {
      if (active.current && announceLoading) setLoading(false);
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
    setLoading(true);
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
      if (active.current) setLoading(false);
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
  const op = status?.hostOp ?? null;
  const interrupted = op !== null && !op.ownerAlive;
  const blocked = status !== undefined && (status.hold || status.hostOp !== null);
  const firewall = status !== undefined && entryDown && status.supervisor.running && status.services.station.running &&
    status.services.aihub.running && status.ports.page.listening;
  const showStart = status !== undefined && status.installed && !status.supervisor.running && !blocked && !starting;
  return <Dialog title={copy.title(name)} onClose={onClose} size="large">
    {status === undefined && loading && <p className="desktop-field-hint" role="status">{copy.checking}</p>}
    {status === undefined && !loading && (unavailable !== undefined ? <>
      <p role="alert">{unavailable === 'root-install' ? wizardCopy.rootInstallBlocked : checkCopy.notInstalled}</p>
      <footer className="native-wizard-foot">
        <Button busy={loading} onClick={() => void refreshStatus(true)}>{copy.refresh}</Button>
      </footer>
    </> : <>
      {error && <p role="alert">{error}</p>}
      <SshLoginPanel ssh={ssh} initial={initial} chooseAccount={ssh !== undefined} allowPassword={ssh !== undefined}
        submitLabel={copy.connect} trustLabel={copy.trust} cancelLabel={copy.cancel} onCancel={onClose}
        pendingLabel={copy.connecting} onConnected={connected} />
    </>)}
    {status !== undefined && <>
      {(!status.installed || status.current === null) && <p className="native-wizard-banner">{checkCopy.notInstalled}</p>}
      {blocked && <section className="workstation-dialog-card" data-tone="warn">
        <h3>{interrupted ? copy.interruptedTitle : copy.inProgress}</h3>
        <p>{hostBusyMessage(status)}</p>
        {onManage && <Button onClick={onManage}>{copy.manage}</Button>}
      </section>}
      {firewall && <p className="native-wizard-banner">{copy.firewall(status.ports.page.port)}</p>}
      <dl className="native-wizard-info">
        <div><dt>{copy.supervisor}</dt><dd>{supervisorText(status.supervisor)}</dd></div>
        <div><dt>{copy.station}</dt><dd>{serviceText(status.services.station)}</dd></div>
        <div><dt>{copy.aihub}</dt><dd>{serviceText(status.services.aihub)}</dd></div>
        <div><dt>{copy.pagePort}</dt><dd>{copy.portLine(status.ports.page.port, status.ports.page.listening)}</dd></div>
        <div><dt>{copy.previewPort}</dt><dd>{copy.portLine(status.ports.preview.port, status.ports.preview.listening)}</dd></div>
        <div><dt>{copy.aihubPort}</dt><dd>{copy.portLine(status.ports.aihub.port, status.ports.aihub.listening)}</dd></div>
        <div><dt>{copy.hold}</dt><dd>{status.hold ? copy.holdOn : copy.holdOff}</dd></div>
        <div><dt>{copy.hostOp}</dt><dd>{op === null ? copy.none : hostOpText(op)}</dd></div>
      </dl>
      {status.stationIssue !== undefined && <section>
        <h4>{copy.stationIssue}</h4>
        <pre className="native-wizard-quote"><code>{status.stationIssue}</code></pre>
      </section>}
      <h4>{copy.logsTitle}</h4>
      {([['supervisor', copy.logSupervisor], ['station', copy.logStation], ['aihub', copy.logAihub]] as const).map(([key, label]) =>
        <details key={key} className="native-wizard-log" open>
          <summary>{label}</summary>
          <pre className="native-wizard-logtext"><code>{status.logs[key] || copy.logEmpty}</code></pre>
        </details>)}
      {starting && <p role="status">{copy.startingWait}</p>}
      {startProblem !== undefined && <p role="alert">
        {startProblem === 'timeout' ? copy.startTimeout : copy.startReasons[startProblem]}
        {onManage && (startProblem === 'hold' || startProblem === 'operation') &&
          <Button onClick={onManage}>{copy.manage}</Button>}
      </p>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {copied && <span className="native-wizard-hint" role="status">{copied}</span>}
        <Button busy={loading} disabled={starting} onClick={() => void refreshStatus(true)}>{copy.refresh}</Button>
        <Button onClick={() => void copyDiagnostics()}>{copy.copyDiagnostic}</Button>
        {showStart && <Button kind="primary" busy={loading} disabled={loading} onClick={() => void startHost()}>{copy.start}</Button>}
      </footer>
    </>}
  </Dialog>;
}
