// The manage window of a native remote Linux host. It imports RemoteInstallSteps.tsx's styles too: the launcher shows it
// without the wizard dialog that would otherwise bring them.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { HostStatus } from '@polyforge/host';
import type { NativeManage, NativePreflight, NativeProgress } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { compareHostVersions } from '@polyforge/contract';
import { ActionFeedback, Button, Dialog, Field, useAction } from '@polyforge/ui/kit/components';
import { BusyCard, InstallStepBar, InstallStepList, InterruptedCard } from './RemoteInstallSteps.tsx';
import { SshLoginPanel } from './SshLoginPanel.tsx';
import { installStageOf, outcomeOf } from './install-progress.ts';
import { useNativeSession } from './useNativeSession.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import './settings-remote.css';
import './native-manage.css';

const manageCopy = WORKSTATION_COPY.manage;
const busyCopy = WORKSTATION_COPY.busy;
const statusText = WORKSTATION_COPY.install.status;
/** As a readdress accepts it: a DNS name or an IPv4 literal, with an optional port. */
const hostWithPort = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/i;
const addressOfOrigin = (origin: string): string => {
  try {
    const url = new URL(origin);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch { return ''; }
};
/** Counted to the last day of the expiry month; the health check's sixty-day threshold colors the expiry line. */
const certDaysLeft = (validTo: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})$/.exec(validTo);
  if (!match) return undefined;
  return Math.ceil((Date.UTC(+match[1], +match[2], 0) - Date.now()) / 86_400_000);
};

export type NativeManageEntry = { name: string };

export function NativeManageWindow({ bridge, ssh, entry, initial, onInstall, attached, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>;
  ssh?: NativeSetupSsh;
  entry?: NativeManageEntry;
  /** The saved SSH target to start from; without one the fields start empty. */
  initial?: { host: string; port: number; user: string };
  /** The launcher offers the install wizard when the machine has no current native install; a page only says so. */
  onInstall?(): void;
  /** The wizard's own connected SSH session: the window starts inside it and owns it, closing the session when it closes. */
  attached?: { session: string };
  onClose(): void;
}) {
  const feedback = useAction();
  const pending = feedback.busy;
  const [error, setError] = useState('');
  const [check, setCheck] = useState<NativePreflight>();
  const [manage, setManage] = useState<NativeManage>();
  const [hostStatus, setHostStatus] = useState<HostStatus>();
  const [section, setSection] = useState<keyof typeof manageCopy.nav>('overview');
  const [rotate, setRotate] = useState(false);
  const [manageAddress, setManageAddress] = useState('');
  const [snapshot, setSnapshot] = useState('');
  const [typedAihub, setTypedAihub] = useState('');
  const [typedUninstall, setTypedUninstall] = useState('');
  const { session, login, hostJson, progress, auto, setAuto, notice, setNotice, connect, request, change, endOther, resume } = useNativeSession({
    bridge, ssh, initial, pending, onBusy: 'follow',
    act: (key, label, work) => void run(work, label, key),
    background: work => void run(work),
    onReply(reply) {
      if (reply.check) setCheck(reply.check);
      if (!reply.manage) return;
      setManage(reply.manage);
      setSnapshot(reply.manage.snapshots[0] ?? '');
      setTypedAihub('');
      setTypedUninstall('');
      // Starts at the host's current host:port, not the bare SSH name: a port-less default would move the origin to port 443
      // while the station still serves its own port.
      const current = reply.manage.origin !== undefined ? addressOfOrigin(reply.manage.origin) : '';
      setManageAddress(typed => typed.trim() ? typed : current);
    },
  });

  async function run(task: () => Promise<void>, slow?: string, key = 'manage') {
    await feedback.run(async () => {
      setError('');
      try { await task(); }
      catch (error) { setError(error instanceof Error ? error.message : manageCopy.failed); }
    }, { key, slow, handled: true });
  }

  async function readStatus(id: string) {
    try {
      const reply = await request(id, { action: 'status' });
      if (reply.status !== undefined) setHostStatus(reply.status);
    } catch (error) {
      const reason = (error as { reason?: string }).reason;
      if (reason === 'not-installed') return;
      setError(error instanceof Error ? error.message : manageCopy.failed);
    }
  }

  // Read-only; a failed read does not stop the rest, the sections show what they got.
  async function initialReads(id: string) {
    await request(id, { action: 'poll' });
    await readStatus(id);
    for (const input of [{ action: 'check' }, { action: 'check-uninstall' }] as const) {
      try { await request(id, input); }
      catch (error) { setError(error instanceof Error ? error.message : manageCopy.failed); }
    }
  }

  // Before the first paint, so the login half never shows.
  useLayoutEffect(() => {
    if (!attached) return;
    connect(attached.session);
    void run(() => initialReads(attached.session));
  }, []);

  // An operation's end leaves the sections' data stale (the version, the snapshots, the address).
  const reread = useRef<NativeProgress | null>(null);
  useEffect(() => {
    if (!session || pending || !progress) return;
    if (!outcomeOf(progress)) { reread.current = null; return; }
    if (reread.current === progress) return;
    reread.current = progress;
    void run(async () => { for (const input of [{ action: 'check' }, { action: 'check-uninstall' }] as const) {
      try { await request(session, input); } catch { /* the sections keep what they have */ } } });
  }, [session, pending, progress]); // One re-read per terminal state.
  // 「续跑」 keys on the release this session knows, so the card needs a preflight; a failed one is not retried until another
  // record appears.
  const checkedFor = useRef<string>(undefined);
  useEffect(() => {
    const busy = progress?.busy;
    if (!session || pending || check || !progress?.interrupted || !busy || checkedFor.current === busy.id) return;
    checkedFor.current = busy.id;
    void run(async () => { await request(session, { action: 'check' }); });
  }, [session, pending, check, progress?.interrupted, progress?.busy]); // One check per interruption card.

  const action = (input: NativeRemoteAction) => {
    if (session) void run(async () => { await request(session, input); }, manageCopy.checking, 'poll');
  };
  function start(input: Extract<NativeRemoteAction, { action: 'start' | 'uninstall' | 'aihub' | 'readdress' }>, key = 'start', label: string = manageCopy.starting) {
    if (!session) return;
    void run(async () => {
      setNotice('');
      try { await request(session, input); }
      finally { setAuto(true); }
    }, label, key);
  }
  const installed = manage?.version ?? undefined;
  const running = hostStatus !== undefined && hostStatus.installed && hostStatus.supervisor.running &&
    hostStatus.services.station.running && hostStatus.services.aihub.running;
  // Every operation needs an installed host and an idle one.
  const idle = !pending && !auto && installed !== undefined;
  const busy = progress?.busy;
  const barHidden = progress !== null && (busy !== undefined || progress.events.some(event => event.step.startsWith('aihub-') ||
    event.step.startsWith('uninstall-') || event.step.startsWith('readdress-')));
  const barDone = outcomeOf(progress);
  // The highest candidate above the installed release.
  const upgradeTo = check && installed !== undefined
    ? check.versions.find(candidate => compareHostVersions(candidate.version, installed) > 0) : undefined;
  const originAddress = addressOfOrigin(manage?.origin ?? '');
  const sections = Object.keys(manageCopy.nav) as (keyof typeof manageCopy.nav)[];
  return <Dialog title={manageCopy.title(entry?.name ?? login.host)} onClose={onClose} size="large" className="native-manage">
    {!session && !attached ? <SshLoginPanel ssh={ssh} initial={initial} autoConnect={!!initial} chooseAccount={!!ssh}
        submitLabel={manageCopy.connect} trustLabel={manageCopy.trust} pendingLabel={manageCopy.connecting} disabled={pending}
        onConnected={async result => {
          connect(result.session, result.target);
          await initialReads(result.session);
        }} /> : <div className="native-manage-split">
      <nav className="native-manage-side" aria-label={manageCopy.title(entry?.name ?? login.host)}>
        {sections.map(name => <button key={name} type="button" className="native-manage-nav"
          data-danger={name === 'uninstall' || undefined} aria-current={section === name || undefined}
          disabled={pending} onClick={() => setSection(name)}>{manageCopy.nav[name]}</button>)}
      </nav>
      <div className="native-manage-pane">
        <p className="native-manage-line"><Button size="small" busy={feedback.isBusy('refresh')} disabled={pending || auto} onClick={() => void run(async () => {
          await initialReads(session!);
        }, manageCopy.checking, 'refresh')}>{manageCopy.refresh}</Button></p>
        {progress && <>
          {!barHidden && <InstallStepBar at={installStageOf({ connected: true, events: progress.events, ...(barDone && { done: barDone }) })} />}
          <p role="status">{progress.reason ?? statusText[progress.status]}</p>
          {!busy && <InstallStepList events={progress.events} done={barDone} />}
          {busy && (progress.interrupted
            ? <InterruptedCard busy={busy} hostJson={hostJson}
              resumable={busy.phase !== 'stuck' && busy.release !== undefined &&
                ((check?.versions ?? []).some(candidate => candidate.version === busy.release) || check?.installed === busy.release)}
              onResume={resume} />
            : <BusyCard busy={busy} hostJson={hostJson} onCancel={endOther} />)}
          {!busy && progress.interrupted && <p className="workstation-dialog-note" role="status">{busyCopy.resumed}</p>}
          {progress.requestTarget && <p>
            <Button busy={feedback.isBusy('force')} disabled={pending} onClick={() => change('force')}>{manageCopy.force}</Button>{' '}
            <Button busy={feedback.isBusy('cancel')} disabled={pending} onClick={() => change('cancel')}>{manageCopy.cancelOp}</Button>
          </p>}
          <p><Button size="small" busy={feedback.isBusy('poll')} disabled={pending || auto} onClick={() => action({ action: 'poll' })}>{manageCopy.pollNow}</Button></p>
        </>}
        {notice && <p role="status">{notice}</p>}
        {section === 'overview' && <section className="native-manage-section" aria-label={manageCopy.nav.overview}>
          <dl className="native-manage-kv">
            <dt>{manageCopy.statusLabel}</dt>
            <dd><span className="native-manage-dot" data-on={running || undefined} aria-hidden="true" />
              {hostStatus === undefined ? '—' : running ? manageCopy.running : manageCopy.offline}</dd>
            <dt>{manageCopy.versionLabel}</dt><dd>{installed ?? '—'}</dd>
            <dt>{manageCopy.sshLabel}</dt><dd>{manageCopy.sshLine(login.user, login.host, String(login.port))}</dd>
          </dl>
          {manage && manage.version === null && <>
            <p>{manageCopy.notInstalled}</p>
            {onInstall ? <Button kind="primary" onClick={onInstall}>{manageCopy.installEntry}</Button> : null}
          </>}
        </section>}
        {section === 'version' && <section className="native-manage-section" aria-label={manageCopy.nav.version}>
          <p className="native-manage-line">{upgradeTo !== undefined
            ? <><span>{manageCopy.newer(upgradeTo.version)}</span>
              <Button kind="primary" size="small" busy={feedback.isBusy('start')} disabled={!idle} onClick={() => start({ action: 'start', start: { kind: 'upgrade', version: upgradeTo.version } })}>{manageCopy.upgrade}</Button></>
            : <span>{manageCopy.noNewer}</span>}</p>
          {check?.previous && <p className="native-manage-line">
            <Button size="small" busy={feedback.isBusy('start')} disabled={!idle} onClick={() => start({ action: 'start', start: { kind: 'rollback', previous: check.previous! } })}>{manageCopy.rollback(check.previous.version)}</Button>
          </p>}
        </section>}
        {section === 'access' && manage && <section className="native-manage-section" aria-label={manageCopy.nav.access}>
          <Field label={manageCopy.addressLabel}><input value={manageAddress} disabled={pending || auto}
            onChange={event => setManageAddress(event.target.value)} /></Field>
          <label className="workstation-dialog-check">
            <input type="checkbox" checked={rotate} disabled={pending || auto} onChange={event => setRotate(event.target.checked)} />{manageCopy.rotateLabel}
          </label>
          <p className="native-manage-line">
            <Button kind="primary" size="small" busy={feedback.isBusy('readdress')} disabled={pending || auto || installed === undefined || !hostWithPort.test(manageAddress.trim())}
              onClick={() => start({ action: 'readdress', address: manageAddress.trim(), ...(rotate && { rotateCert: true as const }) },
                'readdress', manageCopy.saving)}>{manageCopy.saveAddress}</Button>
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
              <Button size="small" busy={feedback.isBusy('start')} disabled={pending || auto || !snapshot} onClick={() => start({ action: 'aihub', kind: 'aihub-restore', snapshot })}>{manageCopy.restore}</Button>
            </p>
            : <p>{manageCopy.noSnapshots}</p>)}
          {manage.version !== null && <Field label={manageCopy.typeHost(manage.hostname)}>
            <input value={typedAihub} autoComplete="off" disabled={pending || auto} onChange={event => setTypedAihub(event.target.value)} />
          </Field>}
          {manage.version !== null && <p className="native-manage-line">
            <Button kind="danger" size="small" busy={feedback.isBusy('start')} disabled={pending || auto || typedAihub !== manage.hostname}
              onClick={() => start({ action: 'aihub', kind: 'aihub-delete' })}>{manageCopy.deleteAihub}</Button>{' '}
            <Button kind="danger" size="small" busy={feedback.isBusy('start')} disabled={pending || auto || typedAihub !== manage.hostname}
              onClick={() => start({ action: 'aihub', kind: 'aihub-clear' })}>{manageCopy.clearQuarantine}</Button>
          </p>}
        </section>}
        {section === 'uninstall' && manage && <section className="native-manage-section" aria-label={manageCopy.nav.uninstall}>
          <p className="native-manage-line">
            <Button size="small" busy={feedback.isBusy('start')} disabled={!idle} onClick={() => start({ action: 'uninstall', version: installed! })}>{manageCopy.uninstallKeep}</Button>{' '}
            <Button kind="danger" size="small" busy={feedback.isBusy('start')} disabled={!idle || typedUninstall !== manage.hostname}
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
    <ActionFeedback action={feedback} />
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
