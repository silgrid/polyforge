// 「添加远程 Linux 主机」：四步向导 ① 连接 ② 检查 ③ 安装 ④ 完成。安装向导只管装与连接已有主机；
// 升级、回滚、改地址、AIHub、卸载在单独的「管理主机」窗口。每个句子的键见 packages/ui/src/kit/workstation-copy.ts。
import { useEffect, useId, useRef, useState } from 'react';
import type { SshFailure, SshIdentity } from '../../shared/client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeStart } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { nameIssue, parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { ActionFeedback, Button, Dialog, Field, useAction } from '@polyforge/ui/kit/components';
import { copyText, useNow } from '@polyforge/ui/kit/browser';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { BusyCard, CommandBlock, HostKeyCard, InstallStepBar, InstallStepList, InterruptedCard } from './RemoteInstallSteps.tsx';
import { engineRefusalLine, installBarOf, installElapsedSeconds, installStepRows, legacyInterrupted, wizardScreenOf, wizardStepBar } from './install-progress.ts';
import type { WizardFlow as InstallFlow, WizardPending } from './install-progress.ts';
import './settings-remote.css';
import './native-wizard.css';

const wizardCopy = WORKSTATION_COPY.wizard;
const { dialog: dialogCopy, ssh: sshCopy, check: checkCopy, install: installCopy, busy: busyCopy, manage: manageCopy } = WORKSTATION_COPY;

/** The copyable fix of a failed check, where one exists: the packages the message names, on the Debian family. */
const checkFixes: Partial<Record<string, (ordinary: boolean) => string>> = {
  tools: ordinary => ordinary ? 'apt-get install -y tar sha256sum sudo setsid nohup openssl'
    : 'apt-get install -y curl tar sha256sum systemd-run openssl',
  git: () => 'apt-get install -y git',
};

// The address shape an install accepts: a DNS name or an IPv4 literal; the install's port rides separately.
const hostOnly = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// The busy and interrupted cards' commands name this file: the root layout's literal path, or the ordinary
// account's own — double-quoted so the shell expands $HOME (a quoted ~ would not expand).
const hostJsonOf = (ordinary: boolean) => ordinary ? '"$HOME/.local/state/polyforge/station/host/host-op.json"'
  : '/var/lib/polyforge/station/host/host-op.json';

type OpenedHost = { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } };

export function NativeRemoteDialog({ bridge, ssh, initial, autoCloseOnOpen, onManage, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>; ssh?: NativeSetupSsh; onClose(): void;
  /** The saved SSH target to start from (an offline row's 「管理（SSH）」): absent, the fields start empty. */
  initial?: { host: string; port: number; user: string };
  /** Opened from the launcher: close once open succeeded (main already presented the host page). */
  autoCloseOnOpen?: boolean;
  /** ④/失败卡「管理主机」: hand this dialog's SSH session to the manage window (the page renders it beside this
   * dialog; the launcher opens it over the same page). Absent, the buttons do not show. */
  onManage?(name: string, session: string): void;
}) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(initial ? String(initial.port) : '22');
  const [user, setUser] = useState(initial?.user ?? 'root');
  const [authMethod, setAuthMethod] = useState<'key' | 'password'>('key');
  const [sshPassword, setSshPassword] = useState('');
  const [identity, setIdentity] = useState<SshIdentity>();
  const [session, setSession] = useState<string>();
  const [fingerprint, setFingerprint] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [check, setCheck] = useState<NativePreflight>();
  const [address, setAddress] = useState('');
  const [pagePort, setPagePort] = useState('');
  const [checkedPort, setCheckedPort] = useState<number | undefined>();
  const [candidate, setCandidate] = useState('');
  const [sudoPassword, setSudoPassword] = useState('');
  const [name, setName] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [stationLog, setStationLog] = useState<string>();
  const [logOpen, setLogOpen] = useState(false);
  const [auto, setAuto] = useState(false);
  const [opened, setOpened] = useState<OpenedHost>();
  const [upgrading, setUpgrading] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ kind: WizardPending; key: string; label: string }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const running = useRef(false);
  const action = useAction();
  const pending = action.busy;
  const checkRef = useRef<NativePreflight | undefined>(undefined);
  const progressRef = useRef<NativeProgress | null>(null);
  // The install/upgrade this visit owns, by op id: one it started, or an in-flight record it adopted on connecting.
  const ownOp = useRef<{ started: boolean; id?: string }>({ started: false });
  const ownSince = useRef(0);
  const waitingSince = useRef<number>(undefined);
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const target = parseSshTarget({ host, port: parsePort(port), user: user || 'root' });
  const hostJson = hostJsonOf(ordinary);

  /** Runs one user action: pending bar state and busy are set synchronously in the click handler. */
  function act(key: string, label: string, kind: WizardPending | undefined, work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setError('');
    if (kind) setPendingAction({ kind, key, label });
    void action.run(async () => {
      try { await work(); }
      finally { running.current = false; setPendingAction(undefined); }
    }, { key, slow: label });
  }

  /** A background call (auto-poll, log pull, re-check): keeps its failure in `error`, never moves the step bar. */
  function background(key: string, work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    void action.run(async () => {
      try { await work(); }
      catch (failed) { setError(failed instanceof Error ? failed.message : manageCopy.failed); }
      finally { running.current = false; }
    }, { key, handled: true });
  }

  useEffect(() => () => {
    const id = active.current ?? attempt.current;
    if (id) void ssh?.close(id).catch(() => {});
  }, [ssh]);

  /** Adopts an in-flight install/upgrade record only when it is this visit's own or names a version this session knows. */
  function adopt(next: NativeProgress | null, known: NativePreflight | undefined) {
    const op = next?.op;
    if (!next || next.busy !== undefined || !op || (op.kind !== 'install' && op.kind !== 'upgrade') ||
        !['waiting', 'running', 'stuck'].includes(next.status)) return;
    if (ownOp.current.started) { ownOp.current = { started: false, id: op.id }; return; }
    if (ownOp.current.id !== undefined) return;
    if (op.kind === 'install' && known && op.to !== undefined &&
        (op.to === known.installed || (known.versions ?? []).some(item => item.version === op.to))) {
      ownOp.current = { started: false, id: op.id };
      ownSince.current = Date.now();
    }
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) throw new Error(result.message);
    if (result.check) {
      const next = result.check;
      checkRef.current = next;
      setCheck(next);
      setCandidate(current => next.versions.some(item => item.version === current && !item.incompatible) ? current
        : next.versions.find(item => !item.incompatible)?.version ?? '');
      if (next.port !== undefined) { setPagePort(String(next.port)); setCheckedPort(next.port); }
      if (next.mode === 'connect' && next.connect) {
        const hostname = next.connect.hostname;
        setName(current => current.trim() !== '' && current !== (target.ok ? target.host : host) ? current : hostname);
      }
      adopt(progressRef.current, next);
    }
    if (result.progress !== undefined) {
      const next = result.progress;
      if (next?.status === 'expired') {
        progressRef.current = null;
        setProgress(null);
        ownOp.current = { started: false };
        setAuto(false);
        setNotice(installCopy.expired);
      } else {
        progressRef.current = next;
        setProgress(next);
        const live = next !== null && !['committed', 'failed', 'rolled-back', 'stuck', 'expired'].includes(next.status) &&
          (next.status !== 'blocked' || next.busy !== undefined);
        setAuto(live);
        adopt(next, checkRef.current);
      }
    }
    if (result.opened) {
      setOpened(result.opened);
      setAuto(false);
      if (autoCloseOnOpen) setTimeout(onClose, 0);
    }
    return result;
  }

  async function login(trust?: string) {
    if (!target.ok || !ssh) { setError(wizardCopy.connectBlocked); return; }
    act('connect', wizardCopy.connecting, 'checking', async () => {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      attempt.current = id;
      const auth = authMethod === 'password' ? { method: 'password' as const, password: sshPassword } : { method: 'key' as const };
      const result = await settleRemote(() => ssh.connect({
        host: target.host, port: target.port, ...(chooseAccount && { user: target.user }), attempt: id, trust,
        ...(chooseAccount && { auth }),
      }));
      setSshPassword('');
      if (!result.ok) {
        setFingerprint(result.code === 'host-unknown' || result.code === 'host-changed' ? result : undefined);
        setVerified(false);
        throw new Error(result.message);
      }
      active.current = result.session;
      setSession(result.session);
      setFingerprint(undefined);
      setAddress(current => current.trim() ? current : target.host);
      setName(current => current.trim() ? current : target.host);
      const reply = await request(result.session, { action: 'poll' });
      const polled = reply.progress ?? null;
      // Always check: the connection screen needs the installed details, and the busy card needs resumable knowledge.
      try { await request(result.session, { action: 'check' }); }
      catch (failed) { if (!polled || polled.busy === undefined) throw failed; }
    });
  }

  function backToConnect() {
    const id = active.current;
    if (id) void ssh?.close(id).catch(() => {});
    active.current = undefined;
    setSession(undefined);
    checkRef.current = undefined;
    setCheck(undefined);
    progressRef.current = null;
    setProgress(null);
    setAuto(false);
    setUpgrading(false);
    setStationLog(undefined);
    setCandidate('');
    setCheckedPort(undefined);
    setPagePort('');
    setFingerprint(undefined);
    setVerified(false);
    setNotice('');
    action.clearError();
  }

  // The auto-poll while an operation runs: each turn schedules only the next one.
  useEffect(() => {
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => background('auto', async () => {
      try { await request(session, { action: 'poll' }); }
      catch (failed) { setAuto(false); throw failed; }
    }), 2000);
    return () => clearTimeout(timer);
    // `progress` re-arms the loop even when a fast reply batches the pending flip into one commit.
  }, [auto, session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // A failure or a rollback pulls the station service's own log once per outcome (read-only).
  const logPulled = useRef(false);
  useEffect(() => {
    if (!session || pending) return;
    if (!progress || !['failed', 'rolled-back'].includes(progress.status)) {
      if (logPulled.current) { logPulled.current = false; setStationLog(undefined); setLogOpen(false); }
      return;
    }
    if (logPulled.current) return;
    logPulled.current = true;
    setLogOpen(true);
    background('log', async () => { setStationLog((await request(session, { action: 'station-log' })).stationLog ?? ''); });
  }, [session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // The interruption card's 「续跑」 and the unknown-version card's resumable check key on the release this session knows.
  const checkedFor = useRef<string>(undefined);
  useEffect(() => {
    const busy = progress?.busy;
    if (!session || pending || check || !progress?.interrupted || !busy || checkedFor.current === busy.id) return;
    checkedFor.current = busy.id;
    background('recheck', async () => { await request(session, { action: 'check' }); });
  }, [session, pending, check, progress?.interrupted, progress?.busy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Waiting over a minute offers 「放弃这条记录」: time starts when this waiting state is first seen.
  const waiting = progress?.status === 'waiting' && progress.busy === undefined && progress.needsSudo !== true;
  useEffect(() => {
    if (!waiting) { waitingSince.current = undefined; return; }
    if (waitingSince.current === undefined) waitingSince.current = Date.now();
  }, [waiting]);
  const now = useNow(1_000, waiting);
  const canAbandon = waiting && waitingSince.current !== undefined && now - waitingSince.current >= 60_000;

  function start(input: Extract<NativeRemoteAction, { action: 'start' }>) {
    if (!session) return;
    const sudo = ordinary && input.action === 'start' && sudoPassword ? { password: sudoPassword } : {};
    setSudoPassword('');
    act('install', wizardCopy.startingInstall, 'installing', async () => {
      setNotice('');
      ownSince.current = Date.now();
      try {
        await request(session, { ...input, ...sudo });
        ownOp.current.started = true;
      } finally { setAuto(true); }
    });
  }

  function upgradeHost() {
    if (!session) return;
    const before = check;
    act('upgrade', wizardCopy.pendingUpgrade, 'upgrading', async () => {
      setNotice('');
      const reply = await request(session, { action: 'check', full: true });
      const next = reply.check?.versions.find(item => !item.incompatible);
      if (!next) {
        if (before) { checkRef.current = before; setCheck(before); }
        throw new Error(wizardCopy.noVersions);
      }
      setUpgrading(true);
      setCandidate(next.version);
      ownSince.current = Date.now();
      await request(session, { action: 'start', start: { kind: 'upgrade', version: next.version } });
      ownOp.current.started = true;
      setAuto(true);
    });
  }

  function openHost() {
    if (!session) return;
    act('open', wizardCopy.connectingHost, 'opening', async () => {
      await request(session, { action: 'open', name: name.trim() || checkRef.current?.connect?.hostname || host.trim() });
    });
  }

  function abandon() {
    if (!session) return;
    act('abandon', wizardCopy.pendingAbandon, undefined, async () => {
      await request(session, { action: 'abandon' });
      progressRef.current = null;
      setProgress(null);
      ownOp.current = { started: false };
      setNotice('');
      await request(session, { action: 'check' });
    });
  }

  /** 「取消安装」: the request the operation's own target accepts; the outcome arrives with the next poll. */
  function cancelInstall() {
    const targetted = progress?.requestTarget;
    if (!session || !targetted) return;
    act('cancel', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      setProgress(status => status && { ...status, requestTarget: undefined });
      const reply = await request(session, { action: 'request', request: 'cancel', target: targetted });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  /** 「强制继续」: the request a stuck operation's own target accepts; the outcome arrives with the next poll. */
  function forceContinue() {
    const targetted = progress?.requestTarget;
    if (!session || !targetted) return;
    act('force', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      const reply = await request(session, { action: 'request', request: 'force', target: targetted });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  /** 「查询操作进度」: one manual poll once the auto one stopped. */
  function refreshProgress() {
    if (!session) return;
    act('refresh', wizardCopy.requesting, undefined, async () => { await request(session, { action: 'poll' }); });
  }

  // The busy card's 「结束这个操作」: the operation being ended is another client's.
  function endBusyOperation() {
    const busy = progress?.busy;
    if (!session || !busy) return;
    act('end', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      const reply = await request(session, { action: 'request', request: 'cancel', target: { id: busy.id, attempt: busy.attempt },
        other: { kind: busy.kind, client: busy.client } });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  function resumeInterrupted() {
    if (!session) return;
    act('resume', wizardCopy.requesting, undefined, async () => {
      try {
        await request(session, { action: 'resume-interrupted' });
        ownOp.current.started = true;
      } finally { setAuto(true); }
    });
  }

  // A port typed or changed re-runs the preflight with it: a taken pair fails the check instead of being swapped.
  const namedPort = pagePort.trim() === '' ? undefined : Number(pagePort);
  const portOk = namedPort === undefined || (Number.isInteger(namedPort) && namedPort >= 1024 && namedPort <= 65534);
  useEffect(() => {
    if (!session || pending || namedPort === checkedPort || !portOk) return;
    setCheckedPort(namedPort);
    background('recheck', async () => { await request(session, { action: 'check', ...(namedPort !== undefined && { port: namedPort }) }); });
  }, [session, pending, namedPort, checkedPort, portOk]); // eslint-disable-line react-hooks/exhaustive-deps

  // The screens: the derivation is a pure function (install-progress.ts), keyed on the install this visit owns.
  const failedChecks = check ? check.checks.some(row => row.status === 'fail') : false;
  const incompatible = check?.installedIncompatible === true || check?.connect?.incompatible !== undefined;
  const connectable = check?.installed !== undefined && !incompatible;
  const rootBlocked = check?.rootInstall === true && ordinary;
  const nameValid = name.trim() !== '' && nameIssue(name.trim(), []) === undefined;
  const flow: InstallFlow = check?.mode === 'connect' && !upgrading ? 'connect' : 'install';
  const screen = wizardScreenOf({ connected: session !== undefined, opened: opened !== undefined, progress,
    ...(check?.mode !== undefined && { checkMode: check.mode }), ...(upgrading && { upgrading }),
    ...(ownOp.current.id !== undefined && { adopted: ownOp.current.id }) });
  // While the first check is still running the ① screen (and its busy button) stays until the answer picks ②/③.
  const displayScreen = screen === 'checks' && check === undefined && progress === null && pendingAction?.kind === 'checking'
    ? 'connect' : screen;
  const barError = (screen === 'checks' || screen === 'connect-existing' ? failedChecks
    : screen === 'install' && progress !== null && ['failed', 'rolled-back'].includes(progress.status)) === true;
  const bar = wizardStepBar({ screen: displayScreen, flow, ...(barError && { error: true }),
    ...(pendingAction !== undefined && { pending: pendingAction.kind }) });
  const installable = !failedChecks && candidate !== '' && address.trim() !== '' && hostOnly.test(address.trim()) && portOk;
  const openable = name.trim() !== '';
  const ownInstall = progress?.op !== undefined && progress.op.id === ownOp.current.id && progress.op.kind === 'install'
    ? progress.op : undefined;
  const installing = candidate !== '' ? candidate : ownInstall?.to ?? '';
  const externalPort = namedPort !== undefined && portOk ? namedPort : check?.port;
  const legacy = legacyInterrupted(progress, check);
  const shownProgress = legacy !== undefined && progress !== null ? { ...progress, busy: legacy, interrupted: true as const } : progress;
  const ids = useId();

  /** 「重新检查」/「返回检查」: both drop the polled record first, so a finished operation from an earlier
   * visit cannot hold the screen, and the preflight that follows is this screen's own fresh answer. */
  function recheck() {
    if (!session) return;
    progressRef.current = null;
    setProgress(null);
    act('recheck', wizardCopy.checking, 'checking', async () => {
      setNotice('');
      await request(session, { action: 'check', ...(namedPort !== undefined && portOk && { port: namedPort }) });
    });
  }

  return <Dialog title={wizardCopy.title} onClose={onClose} size="large">
    <InstallStepBar at={bar.at} error={bar.error} variant={bar.variant} />
    {pendingAction && <p className="native-wizard-pending" role="status">{pendingAction.label}</p>}
    {displayScreen === 'connect' && <section className="native-wizard-body">
      <div className="native-wizard-row2">
        <Field label={wizardCopy.address} className="native-wizard-grow">
          <input value={host} disabled={pending} spellCheck={false} autoComplete="off" autoFocus
            onChange={event => { setHost(event.target.value); setFingerprint(undefined); setVerified(false); }} />
        </Field>
        <Field label={wizardCopy.port} className="native-wizard-port">
          <input inputMode="numeric" value={port} disabled={pending}
            onChange={event => { setPort(event.target.value); setFingerprint(undefined); setVerified(false); }} />
        </Field>
      </div>
      {chooseAccount && <Field label={wizardCopy.user} hint={wizardCopy.userHint}>
        <input value={user} disabled={pending} spellCheck={false} autoComplete="off"
          onChange={event => { setUser(event.target.value); setFingerprint(undefined); setVerified(false); }} />
      </Field>}
      <div className="native-wizard-field">
        <span className="desktop-field-label">{wizardCopy.authLabel}</span>
        <div className="native-wizard-seg" role="radiogroup" aria-label={wizardCopy.authLabel}>
          {(['key', 'password'] as const).map(method => <button key={method} type="button" role="radio"
            aria-checked={authMethod === method} className={authMethod === method ? 'on' : undefined} disabled={pending}
            onClick={() => setAuthMethod(method)}>{method === 'key' ? sshCopy.authKey : wizardCopy.authPassword}</button>)}
        </div>
      </div>
      {authMethod === 'password' && <Field label={wizardCopy.authPassword}>
        <input type="password" value={sshPassword} disabled={pending} autoComplete="off"
          onChange={event => setSshPassword(event.target.value)} />
      </Field>}
      <details className="native-wizard-key" onToggle={event => {
        if (event.currentTarget.open && !identity && ssh) background('identity', async () => setIdentity(await ssh.identity()));
      }}>
        <summary>{wizardCopy.publicKeySummary}</summary>
        {identity ? <CommandBlock label={sshCopy.publicKey} text={identity.publicKey} copyLabel={sshCopy.copyKey} copied={sshCopy.keyCopied} />
          : <p className="desktop-field-hint" role="status">{dialogCopy.pending}</p>}
      </details>
      {target.ok && fingerprint?.hostKey && <>
        <HostKeyCard failure={{ ...fingerprint, hostKey: fingerprint.hostKey }} target={target} verified={verified} onVerified={setVerified} />
        {fingerprint.code !== 'host-changed' && <label className="workstation-dialog-check">
          <input type="checkbox" checked={verified} disabled={pending} onChange={event => setVerified(event.target.checked)} />{wizardCopy.verified}
        </label>}
      </>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {fingerprint === undefined && <span className="native-wizard-hint">{target.ok ? wizardCopy.connectHint : wizardCopy.connectBlocked}</span>}
        <ActionFeedback action={action} at="connect" />
        {fingerprint === undefined
          ? <Button onClick={onClose}>{wizardCopy.cancel}</Button>
          : <Button onClick={() => { setFingerprint(undefined); setVerified(false); }}>{wizardCopy.back}</Button>}
        <Button kind="primary" busy={action.isBusy('connect')}
          disabled={pending || !target.ok || (fingerprint !== undefined && !verified)}
          onClick={() => login(verified && fingerprint?.hostKey ? fingerprint.hostKey.fingerprint : undefined)}>
          {fingerprint ? wizardCopy.trust : wizardCopy.connect}</Button>
      </footer>
    </section>}
    {displayScreen === 'connect-existing' && check?.connect && <section className="native-wizard-body">
      {notice && <p role="status">{notice}</p>}
      <dl className="native-wizard-info">
        <div><dt>{wizardCopy.existingVersion}</dt><dd>{check.connect.version}</dd></div>
        <div><dt>{wizardCopy.existingAddress}</dt><dd><code>{check.connect.origin}</code></dd></div>
        <div><dt>{wizardCopy.existingCert}</dt><dd>{check.connect.cert
          ? `${wizardCopy.certPinned} ${check.connect.cert.fingerprint256}${check.connect.cert.validTo !== undefined ? ` · ${wizardCopy.certExpiry(check.connect.cert.validTo)}` : ''}`
          : wizardCopy.certUnpinned}</dd></div>
        <div><dt>{wizardCopy.existingHostname}</dt><dd>
          <input value={name} disabled={pending} aria-label={wizardCopy.existingHostname}
            onChange={event => setName(event.target.value)} />
        </dd></div>
      </dl>
      {check.checks.filter(row => row.status !== 'pass').length > 0 && <ul className="native-wizard-checks">
        {check.checks.filter(row => row.status !== 'pass').map(row => <li key={row.id} data-status={row.status}>
          <span className="native-wizard-mark" aria-hidden="true">{row.status === 'warn' ? '!' : installCopy.failMark}</span>
          <span>{row.message}</span>
          {row.status === 'fail' && checkFixes[row.id] &&
            <CommandBlock label={row.message} text={checkFixes[row.id]!(ordinary)} />}
        </li>)}
      </ul>}
      {incompatible && <p className="native-wizard-installed off">{wizardCopy.installedIncompatibleLine(check.installed ?? check.connect.version)}</p>}
      {check.rootInstall && ordinary && <p role="alert">{wizardCopy.rootInstallBlocked}</p>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        <span className="native-wizard-hint">{rootBlocked ? wizardCopy.rootInstallBlocked : failedChecks ? wizardCopy.connectExistingBlocked
          : !nameValid ? WORKSTATION_COPY.err.name : ''}</span>
        <ActionFeedback action={action} at="open" />
        <ActionFeedback action={action} at="upgrade" />
        <Button onClick={backToConnect} disabled={pending || auto}>{wizardCopy.back}</Button>
        {incompatible
          ? <Button kind="primary" busy={action.isBusy('upgrade')} disabled={pending || failedChecks || rootBlocked || !nameValid || auto}
            onClick={upgradeHost}>{wizardCopy.upgradeHost}</Button>
          : <Button kind="primary" busy={action.isBusy('open')} disabled={pending || failedChecks || !connectable || rootBlocked || !nameValid || auto}
            onClick={openHost}>{wizardCopy.connectExisting}</Button>}
      </footer>
    </section>}
    {displayScreen === 'checks' && <section className="native-wizard-body">
      {notice && <p role="status">{notice}</p>}
      {check && <ul className="native-wizard-checks">
        {check.checks.map(row => <li key={row.id} data-status={row.status}>
          <span className="native-wizard-mark" aria-hidden="true">
            {row.status === 'pass' ? installCopy.doneMark : row.status === 'warn' ? '!' : installCopy.failMark}</span>
          <span>{row.message}</span>
          {row.status === 'fail' && checkFixes[row.id] &&
            <CommandBlock label={row.message} text={checkFixes[row.id]!(ordinary)} />}
        </li>)}
      </ul>}
      {check && !failedChecks && <>
        {check.installed !== undefined && <p className={incompatible ? 'native-wizard-installed off' : 'native-wizard-installed'}>
          {incompatible ? wizardCopy.installedIncompatibleLine(check.installed) : wizardCopy.installedLine(check.installed)}</p>}
        <h4>{wizardCopy.externalTitle}</h4>
        <div className="native-wizard-row2">
          <Field label={wizardCopy.externalAddress} hint={wizardCopy.externalAddressHint} className="native-wizard-grow">
            <input value={address} disabled={pending} spellCheck={false} autoComplete="off"
              onChange={event => setAddress(event.target.value)} />
          </Field>
          <Field label={wizardCopy.externalPort} error={namedPort !== undefined && !portOk ? wizardCopy.portRange : undefined}>
            <input inputMode="numeric" value={pagePort} disabled={pending} onChange={event => setPagePort(event.target.value)} />
          </Field>
        </div>
        {externalPort !== undefined && <p className="native-wizard-banner">{checkCopy.firewall(externalPort)}</p>}
        <h4>{wizardCopy.versionTitle}</h4>
        {check.versions.length ? <div className="native-wizard-versions" role="radiogroup" aria-label={wizardCopy.versionTitle}>
          {check.versions.map(item => <label key={item.version}
            className={item.version === candidate && !item.incompatible ? 'on' : undefined}>
            <input type="radio" name={`${ids}-version`} checked={item.version === candidate} disabled={pending || item.incompatible !== undefined}
              onChange={() => setCandidate(item.version)} />
            <b>{item.version}</b>
            <span className="native-wizard-tag">{item.source.type === 'dev' ? checkCopy.devTag : checkCopy.channelTag(item.source.channel)}</span>
            {item.source.type === 'dev' && <span className="native-wizard-sub">{checkCopy.devSource}</span>}
            {item.incompatible !== undefined && <span className="native-wizard-sub">{item.incompatible}</span>}
          </label>)}
        </div> : <p className="desktop-field-hint">{wizardCopy.noVersions}</p>}
        {ordinary && candidate !== '' && <Field label={wizardCopy.sudoLabel}>
          <input type="password" value={sudoPassword} disabled={pending} autoComplete="off"
            onChange={event => setSudoPassword(event.target.value)} />
        </Field>}
      </>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {!installable && check !== undefined && (rootBlocked || failedChecks || candidate === '' && check.versions.length > 0 ||
          address.trim() === '' || !hostOnly.test(address.trim())) && <span className="native-wizard-hint">
          {rootBlocked ? wizardCopy.rootInstallBlocked : failedChecks ? wizardCopy.installBlocked : candidate === '' ? wizardCopy.noVersions
            : wizardCopy.addressBlocked}</span>}
        <ActionFeedback action={action} at="recheck" />
        <ActionFeedback action={action} at="install" />
        <ActionFeedback action={action} at="upgrade" />
        <Button onClick={backToConnect} disabled={pending || auto}>{wizardCopy.back}</Button>
        <Button busy={action.isBusy('recheck')} disabled={pending || auto} onClick={recheck}>{wizardCopy.recheck}</Button>
        <Button kind="primary" busy={action.isBusy('install')} disabled={pending || auto || !installable || rootBlocked}
          onClick={() => start({ action: 'start', start: { kind: 'install', version: candidate, address: address.trim(),
            ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}>
          {wizardCopy.install}</Button>
      </footer>
    </section>}
    {displayScreen === 'install' && shownProgress !== null && <InstallScreen
      action={action} progress={shownProgress} version={installing} stationLog={stationLog} logOpen={logOpen} onLogOpen={setLogOpen}
      notice={notice} error={error} pending={pending} auto={auto} ordinary={ordinary} hostJson={hostJson}
      ownOpId={ownOp.current.id} ownSince={ownSince.current} canAbandon={canAbandon} onAbandon={abandon}
      sudoPassword={sudoPassword} onSudoPassword={setSudoPassword}
      resumable={legacy === undefined && progress !== null && progress.busy !== undefined && progress.interrupted === true &&
        progress.busy.release !== undefined &&
        ((check?.versions ?? []).some(item => item.version === progress.busy!.release) || check?.installed === progress.busy.release)}
      onEndBusy={endBusyOperation} onResume={resumeInterrupted}
      onRecheck={recheck} onRefresh={refreshProgress} onForce={forceContinue}
      onManage={onManage !== undefined && session !== undefined
        ? () => onManage(name.trim() !== '' ? name.trim() : host.trim(), session) : undefined}
      onRetry={() => start({ action: 'start', start: { kind: 'install', version: installing, address: address.trim(),
        ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}
      onCancel={cancelInstall} onBackground={onClose} />}
    {displayScreen === 'done' && <section aria-labelledby={`${ids}-done`} className="native-wizard-body native-wizard-center">
      <div className="native-wizard-big-ok" aria-hidden="true">✓</div>
      <h3>{flow === 'connect' ? wizardCopy.connectedTitle : wizardCopy.doneTitle}</h3>
      <dl className="native-wizard-info">
        <div><dt>{wizardCopy.rowName}</dt><dd>
          <input className="native-wizard-inline" value={name} disabled={opened !== undefined}
            onChange={event => setName(event.target.value)} aria-label={wizardCopy.rowName} />
        </dd></div>
        <div><dt>{wizardCopy.rowAddress}</dt><dd><b>{opened?.origin ?? check?.connect?.origin ??
          `https://${address.trim()}${externalPort !== undefined ? `:${externalPort}` : ''}`}</b></dd></div>
        <div><dt>{wizardCopy.rowCert}</dt><dd><b>{opened?.cert
          ? `${wizardCopy.certPinned} ${opened.cert.fingerprint256}${opened.cert.validTo !== undefined ? ` · ${wizardCopy.certExpiry(opened.cert.validTo)}` : ''}`
          : wizardCopy.certTBD}</b></dd></div>
        <div><dt>{wizardCopy.rowVersion}</dt><dd><b>{opened?.version ?? check?.installed ?? candidate}</b></dd></div>
      </dl>
      <p className="desktop-field-hint">{wizardCopy.nextStep}</p>
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot native-wizard-center-foot">
        {opened === undefined && !openable && <span className="native-wizard-hint">{WORKSTATION_COPY.err.name}</span>}
        <ActionFeedback action={action} at="open" />
        {onManage !== undefined && session !== undefined &&
          <Button onClick={() => onManage(name.trim() !== '' ? name.trim() : host.trim(), session)}>{wizardCopy.manage}</Button>}
        <Button onClick={onClose}>{wizardCopy.close}</Button>
        {opened !== undefined
          ? <span className="native-wizard-hint">{wizardCopy.openedNote}</span>
          : <Button kind="primary" busy={action.isBusy('open')} disabled={pending || !openable} onClick={openHost}>
            {wizardCopy.open}</Button>}
      </footer>
    </section>}
  </Dialog>;
}

/** ③ 安装：its own operation's bar and steps, or another client's busy card or a dead owner's interruption;
 * a failed one gets the reason, the engine's refusal line and the host log, and offers a retry — an ordinary
 * account's sudo password goes with it, asked beside the button again (the first start spent it). */
function InstallScreen({ action, progress, version, stationLog, logOpen, onLogOpen, notice, error, pending, auto, ordinary,
  hostJson, ownOpId, ownSince, canAbandon, onAbandon, sudoPassword, onSudoPassword, resumable, onEndBusy, onResume,
  onRecheck, onRefresh, onForce, onManage, onRetry, onCancel, onBackground }: {
  action: ReturnType<typeof useAction>;
  progress: NativeProgress; version: string; stationLog?: string; logOpen: boolean; onLogOpen(open: boolean): void;
  notice: string; error: string; pending: boolean; auto: boolean; ordinary: boolean; hostJson: string;
  ownOpId?: string; ownSince: number; canAbandon: boolean; onAbandon(): void;
  sudoPassword: string; onSudoPassword(value: string): void;
  resumable: boolean; onEndBusy(): void; onResume(): void; onRecheck(): void; onRefresh(): void; onForce(): void;
  onManage?(): void;
  onRetry(): void; onCancel(): void;
  onBackground(): void;
}) {
  const busy = progress.busy;
  const failed = ['failed', 'rolled-back'].includes(progress.status);
  const done = ['committed', 'rolled-back', 'failed'].includes(progress.status)
    ? progress.status as 'committed' | 'rolled-back' | 'failed' : undefined;
  const rows = installStepRows(progress.events);
  const now = useNow(1_000, !failed && !busy);
  const elapsed = installElapsedSeconds({ progress, ...(ownOpId !== undefined && { ownOpId }), ownSince, now });
  const engineLine = failed ? engineRefusalLine(stationLog) : undefined;
  return <>
    {busy !== undefined
      ? progress.interrupted
        ? <InterruptedCard busy={busy} hostJson={hostJson} resumable={resumable} onResume={onResume} onRecheck={onRecheck} />
        : <BusyCard busy={busy} hostJson={hostJson} onCancel={onEndBusy} />
      : failed
        ? <section className="workstation-dialog-card" data-tone="danger">
          <h3>{progress.reason ?? installCopy.status[progress.status]}</h3>
          {engineLine !== undefined && <>
            <p>{wizardCopy.engineIntro}</p>
            <pre className="native-wizard-quote"><code>{engineLine}</code></pre>
          </>}
          {progress.status === 'rolled-back' && <p className="desktop-field-hint">{wizardCopy.rolledBackNote}</p>}
        </section>
        : <>
          <p className="desktop-field-hint" role="status">{progress.reason ?? installCopy.status[progress.status]}</p>
          <div className="native-wizard-progress"><div style={{ width: `${Math.round(installBarOf(rows, done) * 100)}%` }} /></div>
          <div className="native-wizard-prog-meta">
            <span>{version !== '' ? wizardCopy.installing(version) : installCopy.status[progress.status]}</span>
            <span>{elapsed !== undefined ? wizardCopy.elapsed(elapsed) : ''}</span>
          </div>
        </>}
    {!busy && <InstallStepList events={progress.events} done={done} />}
    {!busy && <details className="native-wizard-log" open={logOpen || failed}
      onToggle={event => onLogOpen(event.currentTarget.open)}>
      <summary>{failed ? installCopy.stationLogTitle : installCopy.logToggle}</summary>
      {failed
        ? <pre className="native-wizard-logtext"><code>{stationLog !== undefined ? stationLog || installCopy.stationLogEmpty
          : dialogCopy.pending}</code></pre>
        : <ol>{progress.events.map((event, i) =>
          <li key={i}>{event.step} · {event.ev}{event.code ? ` · ${event.code}` : ''}{event.detail ? `：${event.detail}` : ''}</li>)}</ol>}
    </details>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {failed && ordinary && <Field label={wizardCopy.sudoLabel}>
      <input type="password" value={sudoPassword} disabled={pending} autoComplete="off"
        onChange={event => onSudoPassword(event.target.value)} />
    </Field>}
    <footer className="native-wizard-foot">
      <ActionFeedback action={action} at="install" />
      <ActionFeedback action={action} at="abandon" />
      <ActionFeedback action={action} at="cancel" />
      <ActionFeedback action={action} at="force" />
      <ActionFeedback action={action} at="refresh" />
      <ActionFeedback action={action} at="recheck" />
      <ActionFeedback action={action} at="resume" />
      <ActionFeedback action={action} at="end" />
      {busy !== undefined || failed
        ? <>
          {busy !== undefined && <Button onClick={onBackground}>{wizardCopy.close}</Button>}
          {busy !== undefined && !auto && <Button busy={action.isBusy('refresh')} onClick={onRefresh}>{manageCopy.pollNow}</Button>}
          {failed && <>
            {onManage !== undefined && <Button onClick={onManage}>{wizardCopy.manage}</Button>}
            <Button onClick={() => { void copyText([progress.reason ?? installCopy.status[progress.status],
              engineLine, stationLog].filter(Boolean).join('\n')); }}>
              {wizardCopy.copyDiagnostic}</Button>
            <Button busy={action.isBusy('recheck')} disabled={pending || auto} onClick={onRecheck}>{wizardCopy.backToCheck}</Button>
            <Button kind="primary" busy={action.isBusy('install')} disabled={pending || auto} onClick={onRetry}>{wizardCopy.retry}</Button>
          </>}
        </>
        : <>
          <span className="native-wizard-hint">{wizardCopy.backgroundHint}</span>
          {canAbandon && <Button busy={action.isBusy('abandon')} disabled={pending} onClick={onAbandon}>{wizardCopy.abandonRecord}</Button>}
          {!auto && <Button busy={action.isBusy('refresh')} onClick={onRefresh}>{manageCopy.pollNow}</Button>}
          <Button onClick={onBackground}>{wizardCopy.background}</Button>
          {progress.requestTarget !== undefined &&
            <Button busy={action.isBusy('force')} onClick={onForce}>{manageCopy.force}</Button>}
          <Button kind="danger" busy={action.isBusy('cancel')} disabled={pending || progress.requestTarget === undefined} onClick={onCancel}>
            {wizardCopy.cancelInstall}</Button>
        </>}
    </footer>
  </>;
}
