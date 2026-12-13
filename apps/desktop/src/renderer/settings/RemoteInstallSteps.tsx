// The SSH login of the native host setup and a shared AIHub's 「设置 SSH 登录…」: the login fields, the host key card and why a
// login was refused. The dialogs own the state and the bridge calls; these components only show it. Every sentence
// comes from shared/workstation-copy.ts.
import { useEffect, useId, useState } from 'react';
import type { Ref } from 'react';
import type { RemoteInstallField, SshFailure, SshHostKey, SshIdentity, SshTarget } from '../../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { hostKeyCheckCommand } from '../../shared/workstation-install.ts';
import { copyText } from '@polyforge/ui/kit/browser';
import { Button, Field } from '@polyforge/ui/kit/components';

const { dialog: dialogCopy, ssh: sshCopy, wizard, check: checkCopy } = WORKSTATION_COPY;

/** A command to run on the server (or paste), read-only and copyable, with its own 「已复制」. */
export function CommandBlock({ label, text, copyLabel = checkCopy.copyFix, copied = wizard.copied }: {
  label: string; text: string; copyLabel?: string; copied?: string;
}) {
  const [status, setStatus] = useState('');
  useEffect(() => { setStatus(''); }, [text]);
  return <div className="workstation-dialog-fix">
    <pre className="workstation-dialog-command" aria-label={label} tabIndex={0}><code>{text}</code></pre>
    <div className="workstation-dialog-copy">
      <Button size="small" onClick={() => copyText(text).then(() => setStatus(copied), () => setStatus(dialogCopy.copyFailed))}>{copyLabel}</Button>
      <span className="desktop-field-hint" role="status">{status}</span>
    </div>
  </div>;
}

export type SshFormValues = { host: string; port: string; user: string; method: 'key' | 'password'; password: string };

/**
 * 「SSH 登录」: server, port, user (root only), and the login method: the app key's append command (it carries the
 * key, so the key is not shown apart) or a one-time password.
 */
export function SshLoginFields({ values, identity, identityError, problem, busy, passwordRef, hostHint = sshCopy.hostHint, onChange, onTouch }: {
  values: SshFormValues;
  identity?: SshIdentity;
  identityError?: string;
  problem(field: RemoteInstallField): string | undefined;
  busy: boolean;
  passwordRef?: Ref<HTMLInputElement>;
  /** Where the server's default comes from (a host's address by default; a shared AIHub's address for its SSH login). */
  hostHint?: string;
  onChange(next: Partial<SshFormValues>): void;
  onTouch(field: RemoteInstallField): void;
}) {
  const ids = useId();
  const [copied, setCopied] = useState('');
  function copy(text: string, done: string) {
    copyText(text).then(() => setCopied(done), () => setCopied(dialogCopy.copyFailed));
  }
  return <section className="workstation-dialog-section workstation-dialog-ssh" aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{sshCopy.section}</h3>
    <div className="workstation-dialog-ssh-target">
      <Field label={sshCopy.host} error={problem('sshHost')}>
        <input name="sshHost" value={values.host} autoComplete="off" spellCheck={false} disabled={busy} aria-describedby={`${ids}-host`}
          onChange={event => onChange({ host: event.target.value })} onBlur={() => onTouch('sshHost')} />
      </Field>
      <Field label={sshCopy.port} error={problem('sshPort')} className="workstation-dialog-ssh-port">
        <input name="sshPort" value={values.port} inputMode="numeric" autoComplete="off" disabled={busy}
          onChange={event => onChange({ port: event.target.value })} onBlur={() => onTouch('sshPort')} />
      </Field>
      <Field label={sshCopy.user} error={problem('sshUser')} className="workstation-dialog-ssh-user">
        <input name="sshUser" value={values.user} autoComplete="off" spellCheck={false} disabled={busy} aria-describedby={`${ids}-user`}
          onChange={event => onChange({ user: event.target.value })} onBlur={() => onTouch('sshUser')} />
      </Field>
      <small id={`${ids}-host`} className="desktop-field-hint">{hostHint}</small>
      <small id={`${ids}-user`} className="workstation-dialog-root">{sshCopy.userHint}</small>
    </div>
    <fieldset className="workstation-dialog-auth" disabled={busy}>
      <legend className="desktop-field-label">{sshCopy.auth}</legend>
      {(['key', 'password'] as const).map(method => <label key={method}>
        <input type="radio" name="sshAuth" value={method} checked={values.method === method}
          onChange={() => onChange({ method })} />{method === 'key' ? sshCopy.authKey : sshCopy.authPassword}
      </label>)}
    </fieldset>
    {values.method === 'password'
      ? <Field label={sshCopy.password} error={problem('password')}>
        <input ref={passwordRef} name="sshPassword" type="password" value={values.password} autoComplete="off" spellCheck={false}
          disabled={busy} onChange={event => onChange({ password: event.target.value })} onBlur={() => onTouch('password')} />
      </Field>
      : <div className="workstation-dialog-pubkey" role="group" aria-label={sshCopy.publicKey}>
        {identity ? <>
          {identity.regenerated && <p className="workstation-dialog-warning" role="status">{sshCopy.regenerated}</p>}
          <small className="desktop-field-hint">{sshCopy.appendHint}</small>
          <pre className="workstation-dialog-command" aria-label={sshCopy.copyAppend} tabIndex={0}><code>{identity.appendCommand}</code></pre>
          <div className="workstation-dialog-copy">
            <Button size="small" onClick={() => copy(identity.publicKey, sshCopy.keyCopied)}>{sshCopy.copyKey}</Button>
            <Button size="small" onClick={() => copy(identity.appendCommand, sshCopy.appendCopied)}>{sshCopy.copyAppend}</Button>
            <span className="desktop-field-hint" role="status">{copied}</span>
          </div>
        </> : identityError ? <p className="desktop-field-error" role="alert">{identityError}</p>
          : <p className="workstation-dialog-note" role="status">{dialogCopy.pending}</p>}
      </div>}
  </section>;
}


/** ② 登录 while the login runs. */
export function LoginPending({ target }: { target: SshTarget }) {
  return <p className="workstation-dialog-note" role="status">{sshCopy.connecting} {wizard.target(target.user, target.host, target.port)}</p>;
}

function keyText(key: SshHostKey) {
  return `${key.algorithm} ${key.fingerprint}`;
}

/**
 * ② 登录's host key card: a first login shows the server's fingerprint to compare; a changed one warns, shows both
 * and needs 「我已在服务器上核对」 ticked before the dialog's 「我已核对，信任新指纹」 works.
 */
export function HostKeyCard({ failure, target, verified, onVerified }: {
  failure: SshFailure & { hostKey: SshHostKey }; target: SshTarget; verified: boolean; onVerified(value: boolean): void;
}) {
  const ids = useId();
  const changed = failure.code === 'host-changed';
  const command = hostKeyCheckCommand(failure.hostKey.algorithm);
  return <section className="workstation-dialog-card" data-tone={changed ? 'danger' : undefined} aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{changed ? wizard.hostChanged(target.host, target.port) : sshCopy.hostUnknownTitle(target.host, target.port)}</h3>
    {changed && <p className="workstation-dialog-warning" role="alert">{failure.message}</p>}
    <dl className="workstation-dialog-info">
      {changed && failure.knownHostKey && <><dt>{sshCopy.knownKey}</dt><dd><code>{keyText(failure.knownHostKey)}</code></dd></>}
      <dt>{changed ? sshCopy.newKey : sshCopy.fingerprint}</dt><dd><code>{keyText(failure.hostKey)}</code></dd>
    </dl>
    {command && <><small className="desktop-field-hint">{sshCopy.verifyHint}</small><CommandBlock label={sshCopy.verifyHint} text={command} /></>}
    {changed && <label className="workstation-dialog-check">
      <input type="checkbox" checked={verified} onChange={event => onVerified(event.target.checked)} />{sshCopy.verified}
    </label>}
  </section>;
}

/** ② 登录 refused: why, and when the app key is the way in, the line that adds it on the server. */
export function LoginProblem({ failure, identity, keyLogin }: { failure: SshFailure; identity?: SshIdentity; keyLogin: boolean }) {
  return <div className="workstation-dialog-outcome">
    <p className="desktop-form-error" role="alert">{failure.message}</p>
    {failure.fix && <CommandBlock label={failure.message} text={failure.fix} />}
    {((keyLogin && failure.code === 'auth-rejected') || failure.code === 'password-not-allowed') && identity && <>
      <small className="desktop-field-hint">{sshCopy.appendHint}</small>
      <CommandBlock label={sshCopy.copyAppend} text={identity.appendCommand} copyLabel={sshCopy.copyAppend} copied={sshCopy.appendCopied} />
    </>}
  </div>;
}
