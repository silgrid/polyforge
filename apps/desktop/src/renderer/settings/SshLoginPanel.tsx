import { useEffect, useRef, useState } from 'react';
import type { SshFailure, SshHostKey, SshIdentity, SshTarget } from '../../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { newAttemptId } from '../../shared/attempt-id.ts';
import { settleRemote } from '../client-workstations.ts';
import { ActionFeedback, Button, Field, useAction } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { CommandBlock, HostKeyCard } from './RemoteInstallSteps.tsx';
import './settings-remote.css';
import './native-wizard.css';
import '../workstations.css';

const { dialog: dialogCopy, ssh: sshCopy, wizard: wizardCopy, manage: manageCopy } = WORKSTATION_COPY;

export type SshConnected = { session: string; target: SshTarget; hostKey: SshHostKey };

export type SshLoginPanelProps = {
  ssh?: NativeSetupSsh;
  initial?: { host: string; port: number; user: string };
  chooseAccount: boolean;
  submitLabel: string;
  trustLabel: string;
  cancelLabel?: string;
  onCancel?(): void;
  backLabel?: string;
  onBack?(): void;
  hint?: string;
  hostHint?: string;
  userHint?: string;
  prefilled?: string;
  disabled?: boolean;
  pendingLabel: string;
  onConnected(result: SshConnected): Promise<void> | void;
  onError?(message: string): void;
  /** Called synchronously on click before the login runs, so the wizard moves its step bar at once. */
  onPending?(label: string): void;
  onSettled?(): void;
  allowPassword?: boolean;
  className?: string;
  /** Logs in with the app's key as soon as it shows; the form shows only when that fails. */
  autoConnect?: boolean;
};

const keyIsMissing = (failure: SshFailure, method: 'key' | 'password') =>
  method === 'key' && failure.code === 'auth-rejected' || failure.code === 'password-not-allowed';

export function SshLoginPanel({ ssh, initial, chooseAccount, submitLabel, trustLabel, cancelLabel, onCancel, backLabel,
  onBack, hint, hostHint, userHint = wizardCopy.userHint, prefilled, disabled = false, pendingLabel, onConnected, onError,
  onPending, onSettled, allowPassword = chooseAccount, className, autoConnect = false }: SshLoginPanelProps) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(initial ? String(initial.port) : '22');
  const [user, setUser] = useState(initial?.user ?? 'root');
  const [method, setMethod] = useState<'key' | 'password'>('key');
  const [password, setPassword] = useState('');
  const [identity, setIdentity] = useState<SshIdentity>();
  const [failure, setFailure] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [problem, setProblem] = useState('');
  const [connected, setConnected] = useState(false);
  const attempt = useRef<string | undefined>(undefined);
  const fingerprint = failure?.code === 'host-unknown' || failure?.code === 'host-changed' ? failure : undefined;
  const action = useAction();
  const manageStyle = submitLabel === manageCopy.connect || submitLabel === WORKSTATION_COPY.rowMenu.repinSubmit;
  const labels = manageStyle
    ? { host: manageCopy.connectHost, port: manageCopy.connectPort, user: manageCopy.connectUser }
    : { host: wizardCopy.address, port: wizardCopy.port, user: wizardCopy.user };
  const verifiedLabel = manageStyle ? manageCopy.verifiedCheck : wizardCopy.verified;
  const target = parseSshTarget({ host, port: parsePort(port), user: chooseAccount ? user : 'root' });
  const shownTarget: SshTarget = { host: target.ok ? target.host : host, port: target.ok ? target.port : 22,
    user: chooseAccount ? (target.ok ? target.user : user) : 'root' };
  const pending = action.isBusy('connect');
  const [automatic, setAutomatic] = useState(autoConnect && target.ok && !!ssh);

  useEffect(() => () => {
    const id = attempt.current;
    attempt.current = undefined;
    if (id) void ssh?.close(id).catch(() => {});
  }, [ssh]);

  async function login(trust?: { trust: string; replace?: true }) {
    if (!target.ok || !ssh) { setProblem(manageStyle ? manageCopy.invalidTarget : wizardCopy.connectBlocked); return; }
    setProblem('');
    onPending?.(pendingLabel);
    await action.run(async () => {
      const id = newAttemptId();
      attempt.current = id;
      const auth = method === 'password' ? { method: 'password' as const, password } : { method: 'key' as const };
      const result = await settleRemote(() => ssh.connect({
        host: target.host, port: target.port, ...(chooseAccount && { user: target.user }), attempt: id,
        ...(trust ?? {}), auth,
      }));
      if (attempt.current !== id) {
        if (result.ok) void ssh.close(result.session).catch(() => {});
        return;
      }
      if (!result.ok) {
        if (keyIsMissing(result, method)) await ssh.identity().then(setIdentity, () => {});
        setFailure(result);
        setVerified(false);
        onError?.(result.message);
        throw new Error(result.message);
      }
      setPassword('');
      // The dialog owns the session once onConnected runs; only a failed connect closes it.
      attempt.current = undefined;
      setFailure(undefined);
      setConnected(true);
      try {
        await onConnected({ session: result.session, target: { host: target.host, port: target.port, user: target.user }, hostKey: result.hostKey });
      } catch (failed) {
        void ssh?.close(result.session).catch(() => {});
        throw failed;
      } finally {
        setConnected(false);
      }
    }, { key: 'connect', slow: pendingLabel });
    onSettled?.();
  }

  useEffect(() => {
    if (automatic) void login().finally(() => setAutomatic(false));
  }, []); // Once, for the target the panel opened with.

  async function loadIdentity() {
    if (!ssh || identity) return;
    await action.run(async () => {
      try { setIdentity(await ssh.identity()); }
      catch (failed) {
        const message = failed instanceof Error ? failed.message : dialogCopy.pending;
        setProblem(message);
        onError?.(message);
      }
    }, { key: 'identity', handled: true });
  }

  function clearFailure() {
    setFailure(undefined);
    setVerified(false);
    setProblem('');
  }

  if (automatic) return <p role="status">{pendingLabel}</p>;
  const untouched = host === initial?.host && port === String(initial.port) && user === initial.user;
  return <section className={className ? `native-wizard-body ${className}` : 'native-wizard-body'}>
    {prefilled && untouched && <p className="workstation-dialog-note" role="status">{prefilled}</p>}
    <div className="native-wizard-row2">
      <Field label={labels.host} hint={hostHint} className="native-wizard-grow">
        <input name="sshHost" value={host} disabled={pending} spellCheck={false} autoComplete="off" autoFocus={!initial}
          onChange={event => { setHost(event.target.value); clearFailure(); }} />
      </Field>
      <Field label={labels.port} className="native-wizard-port">
        <input name="sshPort" inputMode="numeric" value={port} disabled={pending}
          onChange={event => { setPort(event.target.value); clearFailure(); }} />
      </Field>
    </div>
    {chooseAccount && <Field label={labels.user} hint={userHint}>
      <input name="sshUser" value={user} disabled={pending} spellCheck={false} autoComplete="off"
        onChange={event => { setUser(event.target.value); clearFailure(); }} />
    </Field>}
    {allowPassword && <div className="native-wizard-field">
      <span className="desktop-field-label">{wizardCopy.authLabel}</span>
      <div className="native-wizard-seg" role="radiogroup" aria-label={wizardCopy.authLabel}>
        {(['key', 'password'] as const).map(kind => <button key={kind} type="button" role="radio"
          aria-checked={method === kind} className={method === kind ? 'on' : undefined} disabled={pending}
          onClick={() => setMethod(kind)}>{kind === 'key' ? sshCopy.authKey : wizardCopy.authPassword}</button>)}
      </div>
    </div>}
    {allowPassword && method === 'password' && <Field label={wizardCopy.authPassword}>
      <input name="sshPassword" type="password" value={password} disabled={pending} autoComplete="off"
        onChange={event => setPassword(event.target.value)} />
    </Field>}
    <details className="native-wizard-key" onToggle={event => {
      if (event.currentTarget.open) void loadIdentity();
    }}>
      <summary>{wizardCopy.publicKeySummary}</summary>
      {identity ? <>
        {identity.regenerated && <p className="workstation-dialog-warning" role="status">{sshCopy.regenerated}</p>}
        <CommandBlock label={sshCopy.publicKey} text={identity.publicKey} copyLabel={sshCopy.copyKey} copied={sshCopy.keyCopied} />
        <CommandBlock label={wizardCopy.appendTitle} text={identity.appendCommand} copyLabel={sshCopy.copyAppend} copied={sshCopy.appendCopied} />
      </> : <p className="desktop-field-hint" role="status">{dialogCopy.pending}</p>}
    </details>
    {target.ok && fingerprint?.hostKey && <>
      <HostKeyCard failure={{ ...fingerprint, hostKey: fingerprint.hostKey }} target={shownTarget} verified={verified} onVerified={setVerified} />
      {fingerprint.code !== 'host-changed' && <label className="workstation-dialog-check">
        <input type="checkbox" checked={verified} disabled={pending} onChange={event => setVerified(event.target.checked)} />{verifiedLabel}
      </label>}
    </>}
    {problem && <p role="alert">{problem}</p>}
    <ActionFeedback action={action} at="connect" />
    {failure?.fix && <CommandBlock label={failure.message} text={failure.fix} />}
    {failure && keyIsMissing(failure, method) && identity && <div className="workstation-dialog-outcome">
      <small className="desktop-field-hint">{sshCopy.appendHint}</small>
      <CommandBlock label={sshCopy.copyAppend} text={identity.appendCommand} copyLabel={sshCopy.copyAppend} copied={sshCopy.appendCopied} />
    </div>}
    <footer className="native-wizard-foot">
      {fingerprint === undefined && <span className="native-wizard-hint">{hint ?? (target.ok ? '' : manageStyle ? manageCopy.invalidTarget : wizardCopy.connectBlocked)}</span>}
      {fingerprint === undefined
        ? (cancelLabel !== undefined && onCancel && <Button onClick={onCancel} disabled={connected}>{cancelLabel}</Button>)
        : (backLabel !== undefined && onBack
          ? <Button onClick={() => { clearFailure(); onBack(); }} disabled={pending}>{backLabel}</Button>
          : cancelLabel !== undefined && onCancel && <Button onClick={() => { clearFailure(); onCancel(); }}>{backLabel ?? cancelLabel}</Button>)}
      <Button kind="primary" type="submit" busy={pending} disabled={disabled || !target.ok || (fingerprint !== undefined && !verified)}
        onClick={() => void login(verified && fingerprint?.hostKey ? { trust: fingerprint.hostKey.fingerprint,
          ...(fingerprint.code === 'host-changed' && { replace: true as const }) } : undefined)}>
        {fingerprint ? trustLabel : submitLabel}</Button>
    </footer>
  </section>;
}

export type RepinHostPanelProps = {
  ssh?: NativeSetupSsh;
  bridge: Pick<NativeRemoteBridge, 'action'>;
  row: { id: string; name: string };
  initial?: { host: string; port: number; user: string };
  onDone?(): void;
  onClose(): void;
  className?: string;
};

export function RepinHostPanel({ ssh, bridge, row, initial, onDone, onClose, className }: RepinHostPanelProps) {
  return <SshLoginPanel ssh={ssh} initial={initial} chooseAccount allowPassword
    submitLabel={WORKSTATION_COPY.rowMenu.repinSubmit} trustLabel={manageCopy.trust}
    cancelLabel={wizardCopy.cancel} onCancel={onClose} pendingLabel={WORKSTATION_COPY.settings.repinPending}
    className={className}
    onConnected={async ({ session }) => {
      try {
        const result = await settleRemote(() => bridge.action(session, { action: 'open', name: row.name, savedId: row.id }));
        if (!result.ok) throw new Error(result.message);
        void ssh?.close(session).catch(() => {});
        onDone?.();
        onClose();
      } catch (failed) {
        void ssh?.close(session).catch(() => {});
        throw failed;
      }
    }} />;
}
