// 「添加远程 Linux 主机」：四步向导 ① 连接 ② 检查 ③ 安装 ④ 完成。安装向导只管装与连接已有主机；
// 升级、回滚、改地址、AIHub、卸载在单独的「管理主机」窗口。每个句子的键见 packages/ui/src/kit/workstation-copy.ts。
import { useEffect, useId, useRef, useState } from 'react';
import type { SshFailure, SshIdentity } from '../../shared/client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeStart } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import { copyText, useNow } from '@polyforge/ui/kit/browser';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { BusyCard, CommandBlock, HostKeyCard, InstallStepBar, InstallStepList, InterruptedCard } from './RemoteInstallSteps.tsx';
import { engineRefusalLine, installBarOf, installStepRows, wizardScreenOf } from './install-progress.ts';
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

export function NativeRemoteDialog({ bridge, ssh, initial, onManage, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>; ssh?: NativeSetupSsh; onClose(): void;
  /** The saved SSH target to start from (an offline row's 「管理（SSH）」): absent, the fields start empty. */
  initial?: { host: string; port: number; user: string };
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const locked = useRef(false);
  // The install this visit owns, by op id: one it started, or an in-flight record it adopted on connecting. A
  // finished record from an earlier visit never passes for it (the screen derivation keys on it).
  const ownOp = useRef<{ started: boolean; id?: string }>({ started: false });
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const target = parseSshTarget({ host, port: parsePort(port), user: user || 'root' });
  const hostJson = hostJsonOf(ordinary);

  useEffect(() => () => {
    const id = active.current ?? attempt.current;
    if (id) void ssh?.close(id).catch(() => {});
  }, [ssh]);

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setError('');
    try { await task(); }
    catch (failed) { setError(failed instanceof Error ? failed.message : manageCopy.failed); }
    finally { locked.current = false; setPending(false); }
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) throw new Error(result.message);
    if (result.check) {
      setCheck(result.check);
      // The chosen candidate survives a recheck only while it stays listed and installable.
      setCandidate(current => result.check!.versions.some(item => item.version === current && !item.incompatible) ? current
        : result.check!.versions.find(item => !item.incompatible)?.version ?? '');
      if (result.check.port !== undefined) {
        setPagePort(String(result.check.port));
        setCheckedPort(result.check.port);
      }
    }
    if (result.progress !== undefined) {
      setProgress(result.progress);
      const live = result.progress !== null && !['committed', 'failed', 'rolled-back', 'stuck'].includes(result.progress.status) &&
        (result.progress.status !== 'blocked' || result.progress.busy !== undefined);
      setAuto(live);
      const op = result.progress?.op;
      const inFlight = result.progress !== null && ['waiting', 'running', 'stuck'].includes(result.progress.status);
      if (op?.kind === 'install' && (inFlight || ownOp.current.started)) ownOp.current = { started: false, id: op.id };
    }
    if (result.opened) { setOpened(result.opened); setAuto(false); }
    return result;
  }

  async function login(trust?: string) {
    if (!target.ok || !ssh) { setError(wizardCopy.connectBlocked); return; }
    await run(async () => {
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
      // The host's external address defaults to the server this SSH login reached; the port to what the preflight picks.
      setAddress(current => current.trim() ? current : target.host);
      // The done page's name starts from the same server, so 「打开主机」 works without typing one.
      setName(current => current.trim() ? current : target.host);
      const reply = await request(result.session, { action: 'poll' });
      const polled = reply.progress ?? null;
      const live = polled !== null && (polled.busy !== undefined || ['waiting', 'running', 'stuck'].includes(polled.status));
      if (!live) await request(result.session, { action: 'check' });
    });
  }

  function backToConnect() {
    const id = active.current;
    if (id) void ssh?.close(id).catch(() => {});
    active.current = undefined;
    setSession(undefined);
    setCheck(undefined);
    setProgress(null);
    setAuto(false);
    setStationLog(undefined);
    setCandidate('');
    setCheckedPort(undefined);
    setPagePort('');
    setFingerprint(undefined);
    setVerified(false);
  }

  // The auto-poll while an operation runs: each turn schedules only the next one.
  useEffect(() => {
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => void run(async () => {
      try { await request(session, { action: 'poll' }); }
      catch (failed) { setAuto(false); throw failed; }
    }), 2000);
    return () => clearTimeout(timer);
    // `progress` re-arms the loop even when a fast reply batches the pending flip into one commit.
  }, [auto, session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // A failure or a rollback pulls the station service's own log once per outcome (read-only); the next outcome
  // refetches. A failed pull is not retried — the host's answer would not change on its own.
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
    void run(async () => { setStationLog((await request(session, { action: 'station-log' })).stationLog ?? ''); });
  }, [session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // The interruption card's 「续跑」 keys on the release this session knows: a preflight lists the candidates and
  // the one installed. One preflight per card — a failed fetch is not retried until another record appears.
  const checkedFor = useRef<string>(undefined);
  useEffect(() => {
    const busy = progress?.busy;
    if (!session || pending || check || !progress?.interrupted || !busy || checkedFor.current === busy.id) return;
    checkedFor.current = busy.id;
    void run(async () => { await request(session, { action: 'check' }); });
  }, [session, pending, check, progress?.interrupted, progress?.busy]); // eslint-disable-line react-hooks/exhaustive-deps

  function start(input: Extract<NativeRemoteAction, { action: 'start' }>) {
    if (!session) return;
    // The sudo password is sent once with the action that needs it and is not kept in the dialog afterwards.
    const sudo = ordinary && input.action === 'start' && sudoPassword ? { password: sudoPassword } : {};
    setSudoPassword('');
    void run(async () => {
      setNotice('');
      try {
        await request(session, { ...input, ...sudo });
        // The operation this start recorded is this visit's own: its outcome moves the screen.
        ownOp.current.started = true;
      }
      finally { setAuto(true); }
    });
  }

  /** 「取消安装」: the request the operation's own target accepts; the outcome arrives with the next poll. */
  function cancelInstall() {
    const targetted = progress?.requestTarget;
    if (!session || !targetted) return;
    void run(async () => {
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
    void run(async () => {
      setNotice('');
      const reply = await request(session, { action: 'request', request: 'force', target: targetted });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  /** 「查询操作进度」: one manual poll once the auto one stopped (an error or a stuck operation); the reply
   * re-arms it when the operation is live again. */
  function refreshProgress() {
    if (!session) return;
    void run(async () => { await request(session, { action: 'poll' }); });
  }

  // The busy card's 「结束这个操作」: the operation being ended is another client's.
  function endBusyOperation() {
    const busy = progress?.busy;
    if (!session || !busy) return;
    void run(async () => {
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
    void run(async () => {
      try {
        await request(session, { action: 'resume-interrupted' });
        ownOp.current.started = true;
      }
      finally { setAuto(true); }
    });
  }

  // A port typed or changed re-runs the preflight with it: a taken pair fails the check instead of being swapped.
  const namedPort = pagePort.trim() === '' ? undefined : Number(pagePort);
  const portOk = namedPort === undefined || (Number.isInteger(namedPort) && namedPort >= 1024 && namedPort <= 65534);
  useEffect(() => {
    if (!session || pending || namedPort === checkedPort || !portOk) return;
    setCheckedPort(namedPort);
    void run(async () => { await request(session, { action: 'check', ...(namedPort !== undefined && { port: namedPort }) }); });
  }, [session, pending, namedPort, checkedPort, portOk]); // eslint-disable-line react-hooks/exhaustive-deps

  // The screens: the derivation is a pure function (install-progress.ts), keyed on the install this visit owns.
  const failedChecks = check ? check.checks.some(row => row.status === 'fail') : false;
  const connectable = check?.installed !== undefined && check.installedIncompatible !== true;
  const screen = wizardScreenOf({ connected: session !== undefined, opened: opened !== undefined, progress,
    ...(ownOp.current.id !== undefined && { adopted: ownOp.current.id }) });
  const stage = screen === 'connect' ? 0 : screen === 'checks' ? 1 : screen === 'install' ? 2 : 3;
  const barError = screen === 'checks' ? failedChecks : screen === 'install' &&
    progress !== null && ['failed', 'rolled-back'].includes(progress.status);
  const installable = !failedChecks && candidate !== '' && address.trim() !== '' && hostOnly.test(address.trim()) && portOk;
  const openable = name.trim() !== '';
  // An adopted progress has no preflight behind it: the version it is installing is the record's own, and the
  // failure card's retry reuses it instead of sending an empty one.
  const ownInstall = progress?.op !== undefined && progress.op.id === ownOp.current.id && progress.op.kind === 'install'
    ? progress.op : undefined;
  const installing = candidate !== '' ? candidate : ownInstall?.to ?? '';
  const externalPort = namedPort !== undefined && portOk ? namedPort : check?.port;
  const ids = useId();

  /** 「重新检查」/「返回检查」: both drop the polled record first, so a finished operation from an earlier
   * visit cannot hold the screen, and the preflight that follows is this screen's own fresh answer. */
  function recheck() {
    if (!session) return;
    setProgress(null);
    void run(async () => { await request(session, { action: 'check', ...(namedPort !== undefined && portOk && { port: namedPort }) }); });
  }

  return <Dialog title={wizardCopy.title} onClose={onClose} size="large">
    <InstallStepBar at={stage} error={barError} />
    {screen === 'connect' && <section className="native-wizard-body">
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
        if (event.currentTarget.open && !identity && ssh) void run(async () => setIdentity(await ssh.identity()));
      }}>
        <summary>{wizardCopy.publicKeySummary}</summary>
        {identity ? <>
          <CommandBlock label={sshCopy.publicKey} text={identity.publicKey} copyLabel={sshCopy.copyKey} copied={sshCopy.keyCopied} />
          <CommandBlock label={wizardCopy.appendTitle} text={identity.appendCommand}
            copyLabel={sshCopy.copyAppend} copied={sshCopy.appendCopied} />
        </> : <p className="desktop-field-hint" role="status">{dialogCopy.pending}</p>}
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
        {fingerprint === undefined
          ? <Button onClick={onClose}>{wizardCopy.cancel}</Button>
          : <Button onClick={() => { setFingerprint(undefined); setVerified(false); }}>{wizardCopy.back}</Button>}
        <Button kind="primary" disabled={pending || !target.ok || (fingerprint !== undefined && !verified)}
          onClick={() => void login(verified && fingerprint?.hostKey ? fingerprint.hostKey.fingerprint : undefined)}>
          {fingerprint ? wizardCopy.trust : wizardCopy.connect}</Button>
      </footer>
    </section>}
    {screen === 'checks' && <section className="native-wizard-body">
      {pending && <p className="desktop-field-hint" role="status">{dialogCopy.pending}</p>}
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
        {check.installed !== undefined && <p className={connectable ? 'native-wizard-installed' : 'native-wizard-installed off'}>
          {connectable ? wizardCopy.installedLine(check.installed) : wizardCopy.installedIncompatibleLine}</p>}
        <h4>{wizardCopy.externalTitle}</h4>
        <div className="native-wizard-row2">
          <Field label={wizardCopy.externalAddress} hint={wizardCopy.externalAddressHint} className="native-wizard-grow">
            <input value={address} disabled={pending} spellCheck={false} autoComplete="off"
              onChange={event => setAddress(event.target.value)} />
          </Field>
          <Field label={wizardCopy.externalPort} className="native-wizard-port"
            error={namedPort !== undefined && !portOk ? wizardCopy.portRange : undefined}>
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
        {connectable && <Field label={dialogCopy.name}>
          <input value={name} disabled={pending} onChange={event => setName(event.target.value)} />
        </Field>}
        {ordinary && candidate !== '' && <Field label={wizardCopy.sudoLabel}>
          <input type="password" value={sudoPassword} disabled={pending} autoComplete="off"
            onChange={event => setSudoPassword(event.target.value)} />
        </Field>}
      </>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {!connectable && !installable && check !== undefined && (failedChecks || candidate === '' && check.versions.length > 0 ||
          address.trim() === '' || !hostOnly.test(address.trim())) && <span className="native-wizard-hint">
          {failedChecks ? wizardCopy.installBlocked : candidate === '' ? wizardCopy.noVersions
            : wizardCopy.addressBlocked}</span>}
        {connectable && !openable && <span className="native-wizard-hint">{WORKSTATION_COPY.err.name}</span>}
        <Button onClick={backToConnect} disabled={pending || auto}>{wizardCopy.back}</Button>
        <Button disabled={pending || auto} onClick={recheck}>{wizardCopy.recheck}</Button>
        {connectable
          ? <Button kind="primary" disabled={pending || auto || !openable}
            onClick={() => void run(async () => { await request(session!, { action: 'open', name: name.trim() }); })}>
            {wizardCopy.connectExisting}</Button>
          : <Button kind="primary" disabled={pending || auto || !installable}
            onClick={() => start({ action: 'start', start: { kind: 'install', version: candidate, address: address.trim(),
              ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}>
            {wizardCopy.install}</Button>}
      </footer>
    </section>}
    {screen === 'install' && progress !== null && <InstallScreen
      progress={progress} version={installing} stationLog={stationLog} logOpen={logOpen} onLogOpen={setLogOpen}
      notice={notice} error={error} pending={pending} auto={auto} ordinary={ordinary} hostJson={hostJson}
      sudoPassword={sudoPassword} onSudoPassword={setSudoPassword}
      resumable={progress.busy !== undefined && progress.interrupted === true && progress.busy.release !== undefined &&
        ((check?.versions ?? []).some(item => item.version === progress.busy!.release) || check?.installed === progress.busy.release)}
      onEndBusy={endBusyOperation} onResume={resumeInterrupted}
      onRecheck={recheck} onRefresh={refreshProgress} onForce={forceContinue}
      onManage={onManage !== undefined && session !== undefined
        ? () => onManage(name.trim() !== '' ? name.trim() : host.trim(), session) : undefined}
      onRetry={() => start({ action: 'start', start: { kind: 'install', version: installing, address: address.trim(),
        ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}
      onCancel={cancelInstall} onBackground={onClose} />}
    {screen === 'done' && <section aria-labelledby={`${ids}-done`} className="native-wizard-body native-wizard-center">
      <div className="native-wizard-big-ok" aria-hidden="true">✓</div>
      <h3>{wizardCopy.doneTitle}</h3>
      <dl className="native-wizard-info">
        <div><dt>{wizardCopy.rowName}</dt><dd>
          <input className="native-wizard-inline" value={name} disabled={opened !== undefined}
            onChange={event => setName(event.target.value)} aria-label={wizardCopy.rowName} />
        </dd></div>
        <div><dt>{wizardCopy.rowAddress}</dt><dd><b>{opened?.origin ??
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
        {onManage !== undefined && session !== undefined &&
          <Button onClick={() => onManage(name.trim() !== '' ? name.trim() : host.trim(), session)}>{wizardCopy.manage}</Button>}
        <Button onClick={onClose}>{wizardCopy.close}</Button>
        {opened !== undefined
          ? <span className="native-wizard-hint">{wizardCopy.openedNote}</span>
          : <Button kind="primary" disabled={pending || !openable}
            onClick={() => void run(async () => { await request(session!, { action: 'open', name: name.trim() }); })}>
            {wizardCopy.open}</Button>}
      </footer>
    </section>}
  </Dialog>;
}

/** ③ 安装：its own operation's bar and steps, or another client's busy card or a dead owner's interruption;
 * a failed one gets the reason, the engine's refusal line and the host log, and offers a retry — an ordinary
 * account's sudo password goes with it, asked beside the button again (the first start spent it). */
function InstallScreen({ progress, version, stationLog, logOpen, onLogOpen, notice, error, pending, auto, ordinary,
  hostJson, sudoPassword, onSudoPassword, resumable, onEndBusy, onResume, onRecheck, onRefresh, onForce, onManage,
  onRetry, onCancel, onBackground }: {
  progress: NativeProgress; version: string; stationLog?: string; logOpen: boolean; onLogOpen(open: boolean): void;
  notice: string; error: string; pending: boolean; auto: boolean; ordinary: boolean; hostJson: string;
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
  const attempt = progress.events.at(-1)?.attempt;
  const startedAt = progress.events.find(event => event.attempt === attempt && event.t !== undefined)?.t;
  const elapsed = startedAt !== undefined && !failed && !busy ? Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000)) : undefined;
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
      {busy !== undefined || failed
        ? <>
          {busy !== undefined && <Button onClick={onBackground}>{wizardCopy.close}</Button>}
          {busy !== undefined && !auto && <Button onClick={onRefresh}>{manageCopy.pollNow}</Button>}
          {failed && <>
            {onManage !== undefined && <Button onClick={onManage}>{wizardCopy.manage}</Button>}
            <Button onClick={() => { void copyText([progress.reason ?? installCopy.status[progress.status],
              engineLine, stationLog].filter(Boolean).join('\n')); }}>
              {wizardCopy.copyDiagnostic}</Button>
            <Button onClick={onRecheck}>{wizardCopy.backToCheck}</Button>
            <Button kind="primary" disabled={pending || auto} onClick={onRetry}>{wizardCopy.retry}</Button>
          </>}
        </>
        : <>
          <span className="native-wizard-hint">{wizardCopy.backgroundHint}</span>
          {!auto && <Button onClick={onRefresh}>{manageCopy.pollNow}</Button>}
          <Button onClick={onBackground}>{wizardCopy.background}</Button>
          {progress.requestTarget !== undefined && <Button onClick={onForce}>{manageCopy.force}</Button>}
          <Button kind="danger" disabled={pending || progress.requestTarget === undefined} onClick={onCancel}>
            {wizardCopy.cancelInstall}</Button>
        </>}
    </footer>
  </>;
}
