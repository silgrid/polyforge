// The manage window of a native remote Linux host (design 「管理主机」): the left nav's five sections — 概览, 版本,
// 对外访问, AIHub 数据, 卸载 — each holding one kind of operation that lives here rather than in the add-host
// wizard: upgrade, rollback, readdress with its certificate rotation, the AIHub snapshot actions and uninstall. Every
// sentence comes from packages/ui/src/kit/workstation-copy.ts's manage section; the step list, the busy and the
// interruption cards come from RemoteInstallSteps.tsx (whose own styles this window imports too: the launcher shows
// it without the wizard dialog that would otherwise bring them).
import { useEffect, useRef, useState } from 'react';
import type { SshFailure } from '../../shared/client-app-bridge.ts';
import type { NativeManage, NativePreflight, NativeProgress, NativeRequestAction } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { compareHostVersions } from '@polyforge/contract';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import { BusyCard, HostKeyCard, InstallStepBar, InstallStepList, InterruptedCard } from './RemoteInstallSteps.tsx';
import { installStageOf } from './install-progress.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import './settings-remote.css';
import './native-manage.css';

const manageCopy = WORKSTATION_COPY.manage;
const busyCopy = WORKSTATION_COPY.busy;
const statusText = WORKSTATION_COPY.install.status;
const terminal = (progress: NativeProgress | null) => progress && (progress.needsSudo ||
  ['committed', 'failed', 'rolled-back', 'stuck'].includes(progress.status) || progress.status === 'blocked' && !progress.busy);
/** The address shape a readdress accepts: a DNS name or an IPv4 literal, with an optional port. */
const hostWithPort = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/i;
/** The host:port of a recorded origin: what the access section prefills as the host's current address. */
const addressOfOrigin = (origin: string): string => {
  try {
    const url = new URL(origin);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch { return ''; }
};
/** A certificate's remaining days from its year-month expiry (its month's last day): the health check's sixty-day
 * threshold colors the access section's expiry line. */
const certDaysLeft = (validTo: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})$/.exec(validTo);
  if (!match) return undefined;
  return Math.ceil((Date.UTC(+match[1], +match[2], 0) - Date.now()) / 86_400_000);
};

/** The host whose row opened the window: its name for the title, and whether that row was online. */
export type NativeManageEntry = { name: string; online: boolean };

export function NativeManageWindow({ bridge, ssh, entry, initial, onInstall, attached, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>;
  ssh?: NativeSetupSsh;
  entry?: NativeManageEntry;
  /** The saved SSH target to start from (an offline row's or a host list row's 「管理」); without one the fields start empty. */
  initial?: { host: string; port: number; user: string };
  /** The launcher offers the install wizard when the machine has no current native install; a page only says so. */
  onInstall?(): void;
  /** The wizard's own connected SSH session, handed over from its completion or failure page: the window starts
   * inside it and never closes it (the wizard's dialog still owns the session). */
  attached?: { session: string };
  onClose(): void;
}) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(initial ? String(initial.port) : '22');
  const [user, setUser] = useState(initial?.user ?? 'root');
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const [session, setSession] = useState<string | undefined>(attached?.session);
  const [fingerprint, setFingerprint] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [requestNotice, setRequestNotice] = useState('');
  const [check, setCheck] = useState<NativePreflight>();
  const [manage, setManage] = useState<NativeManage>();
  const [section, setSection] = useState<keyof typeof manageCopy.nav>('overview');
  const [rotate, setRotate] = useState(false);
  const [manageAddress, setManageAddress] = useState('');
  const [snapshot, setSnapshot] = useState('');
  const [typedAihub, setTypedAihub] = useState('');
  const [typedUninstall, setTypedUninstall] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [auto, setAuto] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const [password, setPassword] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const locked = useRef(false);
  const target = parseSshTarget({ host, port: parsePort(port), user });
  // The busy and interrupted cards' commands name this file: the root layout's literal path, or the ordinary
  // account's own — double-quoted so the shell expands $HOME (a quoted ~ would not expand).
  const hostJson = ordinary ? '"$HOME/.local/state/polyforge/station/host/host-op.json"' : '/var/lib/polyforge/station/host/host-op.json';
  // A session handed over by the wizard stays the wizard's: closing this window leaves it open.
  const ownsSession = attached === undefined;
  useEffect(() => () => {
    if (!ownsSession) return;
    const id = active.current ?? attempt.current;
    if (id) void ssh?.close(id).catch(() => {});
  }, [ssh, ownsSession]);

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setError('');
    try { await task(); }
    catch (error) { setError(error instanceof Error ? error.message : manageCopy.failed); }
    finally { locked.current = false; setPending(false); }
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) throw new Error(result.message);
    if (result.check) setCheck(result.check);
    if (result.progress !== undefined) {
      setProgress(result.progress);
      setAuto(result.progress !== null && !terminal(result.progress));
    }
    if (result.manage) {
      setManage(result.manage);
      setSnapshot(result.manage.snapshots[0] ?? '');
      setTypedAihub('');
      setTypedUninstall('');
      // The access section starts at the host's current origin (host:port), not the bare SSH name: a port-less default
      // would move the origin to port 443 while the station still serves its own port.
      const current = result.manage.origin !== undefined ? addressOfOrigin(result.manage.origin) : '';
      setManageAddress(typed => typed.trim() ? typed : current);
    }
    return result;
  }

  // Connected: what waits (poll), the version candidates and the uninstall data, read-only; a failed read of the
  // versions or the data does not stop the rest, the sections show what they got.
  async function initialReads(id: string) {
    await request(id, { action: 'poll' });
    for (const input of [{ action: 'check' }, { action: 'check-uninstall' }] as const) {
      try { await request(id, input); }
      catch (error) { setError(error instanceof Error ? error.message : manageCopy.failed); }
    }
  }

  async function login(trust?: string) {
    if (!target.ok || !ssh) { setError(manageCopy.invalidTarget); return; }
    await run(async () => {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      attempt.current = id;
      const result = await settleRemote(() => ssh.connect({ host: target.host, port: target.port, ...(chooseAccount && { user: target.user }), attempt: id, trust }));
      if (!result.ok) {
        setFingerprint(result.code === 'host-unknown' ? result : undefined);
        setVerified(false);
        throw new Error(result.message);
      }
      active.current = result.session;
      setSession(result.session);
      setFingerprint(undefined);
      await initialReads(result.session);
    });
  }

  // A handed-over session starts inside the window without the login half.
  useEffect(() => {
    if (!attached) return;
    void run(() => initialReads(attached.session));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- The one handover this window opens with.

  useEffect(() => {
    // The loop keys on each poll's own reply: an instant one can start and end inside one task, where the pending
    // flag's true-then-false never shows as a change.
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => void run(async () => {
      try { await request(session, { action: 'poll' }); }
      catch (error) { setAuto(false); throw error; }
    }), 2000);
    return () => clearTimeout(timer);
  }, [auto, session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps -- Each turn schedules only the next poll.
  // An operation's end leaves the sections' data stale (the version, the snapshots, the address); each terminal state
  // re-reads the candidates and the uninstall data once, and 刷新 below does the same on demand.
  const reread = useRef<NativeProgress | null>(null);
  useEffect(() => {
    if (!session || pending || !progress) return;
    if (!['committed', 'failed', 'rolled-back'].includes(progress.status)) { reread.current = null; return; }
    if (reread.current === progress) return;
    reread.current = progress;
    void run(async () => { for (const input of [{ action: 'check' }, { action: 'check-uninstall' }] as const) {
      try { await request(session, input); } catch { /* the sections keep what they have */ } } });
  }, [session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps -- One re-read per terminal state.
  // The interruption card's 「续跑」 keys on the release this session knows: a preflight lists the versions and the
  // one installed. One preflight per card — a failed fetch is not retried until another record appears.
  const checkedFor = useRef<string>(undefined);
  useEffect(() => {
    const busy = progress?.busy;
    if (!session || pending || check || !progress?.interrupted || !busy || checkedFor.current === busy.id) return;
    checkedFor.current = busy.id;
    void run(async () => { await request(session, { action: 'check' }); });
  }, [session, pending, check, progress?.interrupted, progress?.busy]); // eslint-disable-line react-hooks/exhaustive-deps -- One check per interruption card.

  const action = (input: NativeRemoteAction) => {
    if (session) void run(async () => { await request(session, input); });
  };
  function start(input: Extract<NativeRemoteAction, { action: 'start' | 'uninstall' | 'aihub' | 'continue' }>) {
    if (!session) return;
    // The password is sent once with the action that needs sudo and is not kept in the window afterwards.
    const sudo = ordinary && (input.action === 'start' || input.action === 'continue') && password ? { password } : {};
    setPassword('');
    void run(async () => {
      setRequestNotice('');
      try { await request(session, { ...input, ...sudo }); }
      finally { setAuto(true); }
    });
  }
  function changeOperation(requestAction: NativeRequestAction) {
    const requestTarget = progress?.requestTarget;
    if (!session || !requestTarget) return;
    void run(async () => {
      setRequestNotice('');
      setProgress(status => status && { ...status, requestTarget: undefined });
      try {
        const reply = await request(session, { action: 'request', request: requestAction, target: requestTarget });
        setRequestNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      } finally {
        try { await request(session, { action: 'poll' }); }
        catch { setAuto(false); }
      }
    });
  }
  // The busy card's 「结束这个操作」: the operation being ended is another client's.
  function endBusyOperation() {
    const busy = progress?.busy;
    if (!session || !busy) return;
    void run(async () => {
      setRequestNotice('');
      try {
        const reply = await request(session, { action: 'request', request: 'cancel', target: { id: busy.id, attempt: busy.attempt },
          other: { kind: busy.kind, client: busy.client } });
        setRequestNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      } finally {
        try { await request(session, { action: 'poll' }); }
        catch { setAuto(false); }
      }
    });
  }
  function resumeInterrupted() {
    if (!session) return;
    void run(async () => {
      try { await request(session, { action: 'resume-interrupted' }); }
      finally { setAuto(true); }
    });
  }
  const installed = manage?.version ?? undefined;
  // Every operation needs an installed host and an idle one; the sudo continuation is the one exception (it runs while
  // the uninstall it continues is the operation in progress).
  const idle = !pending && !auto && installed !== undefined;
  const busy = progress?.busy;
  const barHidden = progress !== null && (busy !== undefined || progress.events.some(event => event.step.startsWith('aihub-') ||
    event.step.startsWith('uninstall-') || event.step.startsWith('readdress-')));
  const barDone = progress && ['committed', 'rolled-back', 'failed'].includes(progress.status)
    ? progress.status as 'committed' | 'rolled-back' | 'failed' : undefined;
  // The version section's offer: the highest candidate above the installed release, and the recorded previous one.
  const upgradeTo = check && installed !== undefined
    ? check.versions.find(candidate => compareHostVersions(candidate.version, installed) > 0) : undefined;
  const originAddress = addressOfOrigin(manage?.origin ?? '');
  const hostKey = fingerprint?.hostKey;
  const sections = Object.keys(manageCopy.nav) as (keyof typeof manageCopy.nav)[];
  return <Dialog title={manageCopy.title(entry?.name ?? host)} onClose={onClose} size="large" className="native-manage">
    {!session ? <>
      {chooseAccount && <Field label={manageCopy.connectUser}><input value={user} disabled={pending}
        onChange={event => { setUser(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>}
      <Field label={manageCopy.connectHost}><input value={host} disabled={pending} onChange={event => { setHost(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>
      <Field label={manageCopy.connectPort}><input inputMode="numeric" value={port} disabled={pending} onChange={event => { setPort(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>
      {target.ok && fingerprint && hostKey && <>
        <HostKeyCard failure={{ ...fingerprint, hostKey }} target={target} verified={verified} onVerified={setVerified} />
        <label className="workstation-dialog-check">
          <input type="checkbox" checked={verified} disabled={pending} onChange={event => setVerified(event.target.checked)} />{manageCopy.verifiedCheck}
        </label>
      </>}
      <Button disabled={pending || Boolean(fingerprint && !verified)} onClick={() => void login(verified ? hostKey?.fingerprint : undefined)}>{fingerprint ? manageCopy.trust : manageCopy.connect}</Button>{' '}
      <Button disabled={pending} onClick={() => void run(async () => { if (ssh) setPublicKey((await ssh.identity()).publicKey); })}>{manageCopy.publicKey}</Button>
      {publicKey && <p><code>{publicKey}</code></p>}
    </> : <div className="native-manage-split">
      <nav className="native-manage-side" aria-label={manageCopy.title(entry?.name ?? host)}>
        {sections.map(name => <button key={name} type="button" className="native-manage-nav"
          data-danger={name === 'uninstall' || undefined} aria-current={section === name || undefined}
          disabled={pending} onClick={() => setSection(name)}>{manageCopy.nav[name]}</button>)}
      </nav>
      <div className="native-manage-pane">
        <p className="native-manage-line"><Button size="small" disabled={pending || auto} onClick={() => void run(async () => {
          await request(session, { action: 'poll' });
          for (const input of [{ action: 'check' }, { action: 'check-uninstall' }] as const) {
            try { await request(session, input); }
            catch (error) { setError(error instanceof Error ? error.message : manageCopy.failed); }
          }
        })}>{manageCopy.refresh}</Button></p>
        {ordinary && <Field label={manageCopy.sudoLabel}>
          <input type="password" autoComplete="off" value={password} disabled={pending} onChange={event => setPassword(event.target.value)} />
        </Field>}
        {progress && <>
          {!barHidden && <InstallStepBar at={installStageOf({ connected: true, checked: true, events: progress.events, ...(barDone && { done: barDone }) })} />}
          <p role="status">{progress.reason ?? statusText[progress.status]}</p>
          {!busy && <InstallStepList events={progress.events} done={barDone} />}
          {busy && (progress.interrupted
            ? <InterruptedCard busy={busy} hostJson={hostJson}
              resumable={busy.release !== undefined &&
                ((check?.versions ?? []).some(candidate => candidate.version === busy.release) || check?.installed === busy.release)}
              onResume={resumeInterrupted} />
            : <BusyCard busy={busy} hostJson={hostJson} onCancel={endBusyOperation} />)}
          {!busy && progress.interrupted && <p className="workstation-dialog-note" role="status">{busyCopy.resumed}</p>}
          {progress.needsSudo && <Button disabled={pending} onClick={() => start({ action: 'continue' })}>{manageCopy.sudoContinue}</Button>}
          {progress.requestTarget && <p>
            <Button disabled={pending} onClick={() => changeOperation('force')}>{manageCopy.force}</Button>{' '}
            <Button disabled={pending} onClick={() => changeOperation('cancel')}>{manageCopy.cancelOp}</Button>
          </p>}
          <p><Button size="small" disabled={pending || auto} onClick={() => action({ action: 'poll' })}>{manageCopy.pollNow}</Button></p>
        </>}
        {requestNotice && <p role="status">{requestNotice}</p>}
        {section === 'overview' && <section className="native-manage-section" aria-label={manageCopy.nav.overview}>
          <dl className="native-manage-kv">
            <dt>{manageCopy.statusLabel}</dt>
            <dd><span className="native-manage-dot" data-on={entry?.online || undefined} aria-hidden="true" />
              {entry?.online ? manageCopy.running : manageCopy.offline}</dd>
            <dt>{manageCopy.versionLabel}</dt><dd>{installed ?? '—'}</dd>
            <dt>{manageCopy.sshLabel}</dt><dd>{manageCopy.sshLine(user, host, port)}</dd>
          </dl>
          {manage && manage.version === null && <>
            <p>{manageCopy.notInstalled}</p>
            {onInstall ? <Button kind="primary" onClick={onInstall}>{manageCopy.installEntry}</Button> : null}
          </>}
        </section>}
        {section === 'version' && <section className="native-manage-section" aria-label={manageCopy.nav.version}>
          <p className="native-manage-line">{upgradeTo !== undefined
            ? <><span>{manageCopy.newer(upgradeTo.version)}</span>
              <Button kind="primary" size="small" disabled={!idle} onClick={() => start({ action: 'start', start: { kind: 'upgrade', version: upgradeTo.version } })}>{manageCopy.upgrade}</Button></>
            : <span>{manageCopy.noNewer}</span>}</p>
          {check?.previous && <p className="native-manage-line">
            <Button size="small" disabled={!idle} onClick={() => start({ action: 'start', start: { kind: 'rollback', previous: check.previous! } })}>{manageCopy.rollback(check.previous.version)}</Button>
          </p>}
        </section>}
        {section === 'access' && manage && <section className="native-manage-section" aria-label={manageCopy.nav.access}>
          <Field label={manageCopy.addressLabel}><input value={manageAddress} disabled={pending || auto}
            onChange={event => setManageAddress(event.target.value)} /></Field>
          <label className="workstation-dialog-check">
            <input type="checkbox" checked={rotate} disabled={pending || auto} onChange={event => setRotate(event.target.checked)} />{manageCopy.rotateLabel}
          </label>
          <p className="native-manage-line">
            <Button kind="primary" size="small" disabled={pending || auto || installed === undefined || !hostWithPort.test(manageAddress.trim())}
              onClick={() => void run(async () => {
                setRequestNotice('');
                try { await request(session, { action: 'readdress', address: manageAddress.trim(), ...(rotate && { rotateCert: true as const }) }); }
                finally { setAuto(true); }
              })}>{manageCopy.saveAddress}</Button>
            {manage.cert?.validTo !== undefined &&
              <span className="native-manage-hint" data-warn={(certDaysLeft(manage.cert.validTo) ?? Infinity) <= 60 || undefined}>
                {manageCopy.certExpiry(manage.cert.validTo)}</span>}
            {originAddress !== '' && manageAddress.trim() !== originAddress && !rotate &&
              <span className="native-manage-hint" role="alert">{manageCopy.iphoneHint}</span>}
          </p>
        </section>}
        {section === 'aihub' && manage && <section className="native-manage-section" aria-label={manageCopy.nav.aihub}>
          {manage.version !== null && (manage.snapshots.length
            ? <p className="native-manage-line">
              <Field label={manageCopy.snapshotLabel}><select value={snapshot} disabled={pending || auto} onChange={event => setSnapshot(event.target.value)}>
                {manage.snapshots.map(name => <option key={name}>{name}</option>)}
              </select></Field>{' '}
              <Button size="small" disabled={pending || auto || !snapshot} onClick={() => start({ action: 'aihub', kind: 'aihub-restore', snapshot })}>{manageCopy.restore}</Button>
            </p>
            : <p>{manageCopy.noSnapshots}</p>)}
          {manage.version !== null && <Field label={manageCopy.typeHost(manage.hostname)}>
            <input value={typedAihub} autoComplete="off" disabled={pending || auto} onChange={event => setTypedAihub(event.target.value)} />
          </Field>}
          {manage.version !== null && <p className="native-manage-line">
            <Button kind="danger" size="small" disabled={pending || auto || typedAihub !== manage.hostname}
              onClick={() => start({ action: 'aihub', kind: 'aihub-delete' })}>{manageCopy.deleteAihub}</Button>{' '}
            <Button kind="danger" size="small" disabled={pending || auto || typedAihub !== manage.hostname}
              onClick={() => start({ action: 'aihub', kind: 'aihub-clear' })}>{manageCopy.clearQuarantine}</Button>
          </p>}
        </section>}
        {section === 'uninstall' && manage && <section className="native-manage-section" aria-label={manageCopy.nav.uninstall}>
          <p className="native-manage-line">
            <Button size="small" disabled={!idle} onClick={() => start({ action: 'uninstall', version: installed! })}>{manageCopy.uninstallKeep}</Button>{' '}
            <Button kind="danger" size="small" disabled={!idle || typedUninstall !== manage.hostname}
              onClick={() => start({ action: 'uninstall', version: installed!, deleteData: true })}>{manageCopy.uninstallRemove}</Button>
          </p>
          <p className="native-manage-hint">{manageCopy.dataNote}</p>
          <Field label={manageCopy.typeHost(manage.hostname)}>
            <input value={typedUninstall} autoComplete="off" disabled={pending || auto} onChange={event => setTypedUninstall(event.target.value)} />
          </Field>
        </section>}
      </div>
    </div>
    }
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
