import { useEffect, useId, useRef, useState } from 'react';
import type { WorkstationDraft, WorkstationFailure, WorkstationId, WorkstationResult } from '../../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { keyIssue, nameIssue, parseAddress, splitPastedAddress } from '../../shared/workstation-install.ts';
import type { FieldIssue, WorkstationIssue, WorkstationScheme } from '../../shared/workstation-install.ts';
import { settle } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { ActionFeedback, Button, Dialog, Field, useAction } from '@polyforge/ui/kit/components';
import { CommandBlock } from './RemoteInstallSteps.tsx';
import '../workstations.css';

const { dialog: copy, err, manual: manualCopy } = WORKSTATION_COPY;
type FormField = WorkstationIssue['field'];
type Touched = ReadonlySet<FormField>;
type Certificate = NonNullable<WorkstationFailure['certificate']>;

/** The form field a bridge failure points at; none shows under the form. */
function formField(field: WorkstationFailure['field']): FormField | undefined {
  return field === 'origin' ? 'address' : field === 'install' ? undefined : field;
}

/**
 * The page's id for a call the dialog may abandon (the hosts bridge's `attempt`): 32 hex digits, from getRandomValues,
 * which a host page over plain HTTP has too.
 */
function newAttempt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function initialEndpoint(origin: string | undefined): { scheme: WorkstationScheme; address: string } {
  if (!origin) return { scheme: 'https', address: '' };
  return splitPastedAddress(origin) ?? { scheme: 'https', address: origin };
}

export type WorkstationDialogProps = {
  hosts: ClientHosts;
  onClose(): void;
  /** 手动添加（高级）标题；默认 copy.addTitle。启动页与主机页统一传 manual.formTitle。 */
  title?: string;
  /** D3：提供时在表单上显示「通过 SSH 连接（自动读取证书和主机密钥）」。 */
  onSsh?(): void;
  /** 已保存主机时本地重复检查用；默认 []。 */
  taken?: { names: readonly string[]; origins: readonly string[] };
  /** 成功保存（add 返回 id）后回调；默认 onClose。 */
  onAdded?(result: { id: WorkstationId }): void;
  /** 表单初始地址/名称（可选）。 */
  initial?: { name?: string; origin?: string };
};

/**
 * 「手动添加（高级）」: a running host's name, address and key. Nothing is saved until the host accepts the key; the page keeps
 * no key, the Mac app stores it. A self-signed certificate is shown for checking before its PEM is sent with the retry.
 */
export function WorkstationDialog({ hosts, onClose, title, onSsh, taken, onAdded, initial }: WorkstationDialogProps) {
  const ids = useId();
  const start = initialEndpoint(initial?.origin);
  const [name, setName] = useState(initial?.name ?? '');
  const [scheme, setScheme] = useState<WorkstationScheme>(start.scheme);
  const [address, setAddress] = useState(start.address);
  const [key, setKey] = useState('');
  // A field's problem shows once the field lost focus, or after 「测试」 or the submit was tried.
  const [touched, setTouched] = useState<Touched>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<WorkstationFailure>();
  const [tested, setTested] = useState(false);
  const [certificate, setCertificate] = useState<Certificate>();
  const [verified, setVerified] = useState(false);
  const action = useAction();
  // × and Esc close the dialog at any time: what is still running is abandoned, and a late answer changes nothing once
  // `closed` is set.
  const closed = useRef(false);
  const abandon = useRef(new Set<() => void>());
  useEffect(() => () => abandonAll(), []);

  const others = hosts.rows ?? [];
  const names = [...others.map(row => row.name), ...(taken?.names ?? [])];
  const origins = [...others.map(row => row.origin), ...(taken?.origins ?? [])];
  const parsed = parseAddress(scheme, address);
  const addressIssue = !parsed.ok ? parsed
    : parsed.origin === LOCAL_ORIGIN ? issue('address', err.isLocal)
      : origins.includes(parsed.origin) ? issue('address', err.duplicate) : undefined;
  const hostIssues = collect([nameIssue(name, names), addressIssue, keyIssue(key)]);

  const shows = (field: FormField) => attempted || touched.has(field);
  const failureField = failure && formField(failure.field);
  // What the app said about a field stays until the field changes; then the form's own rules speak.
  const problem = (field: FormField) => (failureField === field ? failure?.message : undefined)
    || (shows(field) && hostIssues.get(field)) || undefined;
  const formError = failure && !failureField ? failure.message : undefined;

  function touch(...fields: FormField[]) {
    setTouched(current => fields.every(field => current.has(field)) ? current : new Set([...current, ...fields]));
  }

  /** Any change drops what the last 「测试」 or submit said; an endpoint/key change also drops a captured certificate. */
  function changed(clearCertificate = false) {
    setFailure(undefined);
    setTested(false);
    action.clearError();
    if (clearCertificate) {
      setCertificate(undefined);
      setVerified(false);
    }
  }

  function abandonAll() {
    closed.current = true;
    const running = [...abandon.current];
    abandon.current.clear();
    for (const abandonIt of running) abandonIt();
  }

  /** 「测试」 and the add through the hosts bridge, abandoned by its own `attempt`. */
  async function hostCall<T>(call: (attempt: string) => Promise<T>): Promise<T> {
    const attempt = newAttempt();
    const abandonIt = () => {
      const abort = hosts.bridge.abort;
      if (typeof abort === 'function') void abort(attempt).catch(() => {});
    };
    abandon.current.add(abandonIt);
    try { return await call(attempt); } finally { abandon.current.delete(abandonIt); }
  }

  /** 「测试」 needs the address and key; the submit needs every field. */
  function runHost(which: 'test' | 'save', fields: readonly FormField[],
    call: (origin: string, attempt: string, cert: string | undefined) => Promise<WorkstationResult>) {
    if (action.busy) return;
    if (which === 'save') setAttempted(true);
    else touch(...fields);
    setFailure(undefined);
    setTested(false);
    action.clearError();
    if (!parsed.ok || (which === 'save' ? hostIssues.size > 0 : fields.some(field => hostIssues.has(field)))) return;
    if (which === 'save' && certificate && !verified) return;
    const origin = parsed.origin;
    const cert = certificate && verified ? certificate.pem : undefined;
    void action.run(async () => {
      const result = await hostCall(attempt => call(origin, attempt, cert));
      if (closed.current) return;
      if (!result.ok) {
        if (result.code === 'tls' && result.certificate) {
          setFailure(undefined);
          setCertificate(result.certificate);
          setVerified(false);
        } else setFailure(result);
        return;
      }
      if (which === 'test') { setTested(true); return; }
      const id = (result as { id?: WorkstationId }).id;
      if (onAdded && id !== undefined) onAdded({ id });
      else onClose();
    }, { key: which, slow: which === 'test' ? copy.testing : copy.saving, handled: true });
  }

  function test() {
    void runHost('test', ['address', 'key'],
      (origin, attempt, cert) => settle(() => hosts.bridge.test({ origin, ...(key && { key }), ...(cert && { cert }), attempt })));
  }

  function add() {
    const draft = (origin: string): WorkstationDraft => ({ name: name.trim(), origin, key });
    void runHost('save', [],
      (origin, attempt, cert) => settle(() => hosts.bridge.add({ ...draft(origin), ...(cert && { cert }), attempt })));
  }

  function close() {
    abandonAll();
    onClose();
  }

  const addressHint = [copy.addressHintConnect, scheme === 'http' ? copy.httpHint : ''].filter(Boolean).join(' ');
  const addressError = problem('address');
  const busy = action.busy;
  const needsVerify = Boolean(certificate) && !verified;
  const hostLabel = parsed.ok ? parsed.origin.replace(/^https?:\/\//, '') : address.trim();
  const footer = <>
    <Button onClick={close} disabled={busy}>{copy.cancel}</Button>
    <Button disabled={busy} busy={action.isBusy('test')} onClick={test}>{copy.test}</Button>
    <Button kind="primary" type="submit" disabled={busy || needsVerify} busy={action.isBusy('save')}
      aria-describedby={needsVerify ? `${ids}-cert-hint` : undefined}>
      {certificate && verified ? manualCopy.certRetry : copy.add}
    </Button>
    <ActionFeedback action={action} />
  </>;

  return <Dialog title={title ?? copy.addTitle} className="workstation-dialog" onClose={close} onSubmit={add} footer={footer}>
    {onSsh && <div className="workstation-dialog-ssh-entry">
      <Button kind="plain" onClick={() => { close(); onSsh(); }}>{manualCopy.sshEntry}</Button>
    </div>}
    <Field label={copy.name} error={problem('name')}>
      <input name="name" value={name} placeholder={copy.namePlaceholder} maxLength={120} autoComplete="off" disabled={busy}
        onChange={event => { setName(event.target.value); changed(); }} onBlur={() => touch('name')} />
    </Field>
    <div className="workstation-dialog-endpoint">
      <div className="desktop-field">
        <label className="desktop-field-label" htmlFor={`${ids}-address`}>{copy.address}</label>
        <div className="workstation-dialog-address">
          <select aria-label={copy.scheme} value={scheme} disabled={busy}
            onChange={event => { setScheme(event.target.value as WorkstationScheme); changed(true); }}>
            <option value="https">https://</option><option value="http">http://</option>
          </select>
          <input id={`${ids}-address`} name="address" value={address} autoComplete="off" spellCheck={false} disabled={busy}
            placeholder="host.example.com"
            aria-describedby={[`${ids}-address-hint`, addressError && `${ids}-address-error`].filter(Boolean).join(' ')}
            aria-invalid={addressError ? true : undefined} onBlur={() => touch('address')} onChange={event => {
              // A pasted full address sets the protocol select.
              const pasted = splitPastedAddress(event.target.value);
              if (pasted) setScheme(pasted.scheme);
              setAddress(pasted ? pasted.address : event.target.value);
              changed(true);
            }} />
        </div>
      </div>
      <small id={`${ids}-address-hint`} className="desktop-field-hint">{addressHint}</small>
      {addressError && <p id={`${ids}-address-error`} className="desktop-field-error" role="alert">{addressError}</p>}
    </div>
    <Field label={copy.key} error={problem('key')} hint={`${copy.keyHintConnect} ${copy.hostKeyFindHint}`}>
      <input name="key" type="password" value={key} autoComplete="new-password" spellCheck={false} disabled={busy}
        onBlur={() => touch('key')} onChange={event => { setKey(event.target.value); changed(true); }} />
    </Field>
    {certificate && <section className="workstation-dialog-section workstation-dialog-cert" aria-label={manualCopy.certTitle(hostLabel)}>
      <h3>{manualCopy.certTitle(hostLabel)}</h3>
      <p className="workstation-dialog-note">{manualCopy.certFingerprint}{' '}
        <code>{certificate.fingerprint256}</code>{certificate.validTo && ` · ${manualCopy.certExpiry(certificate.validTo)}`}</p>
      <p className="workstation-dialog-note">{manualCopy.certVerifyHint}</p>
      <CommandBlock label={manualCopy.certCommandLabelRoot} text={manualCopy.certCommandRoot} />
      <CommandBlock label={manualCopy.certCommandLabelOrdinary} text={manualCopy.certCommandOrdinary} />
      <label className="workstation-dialog-check">
        <input type="checkbox" checked={verified} disabled={busy} onChange={event => setVerified(event.target.checked)} />
        {manualCopy.certVerified}
      </label>
      {!verified && <p id={`${ids}-cert-hint`} className="desktop-field-hint">{manualCopy.certRetryHint}</p>}
    </section>}
    {tested && <p className="workstation-dialog-tested" role="status">{copy.testOk}</p>}
    {formError && <p className="desktop-form-error" role="alert">{formError}</p>}
  </Dialog>;
}

function issue(field: WorkstationIssue['field'], message: string): WorkstationIssue {
  return { ok: false, code: 'duplicate', field, message };
}

/** Each field's first problem. */
function collect(found: readonly (FieldIssue<FormField> | undefined)[]): Map<FormField, string> {
  const issues = new Map<FormField, string>();
  for (const item of found) if (item && !issues.has(item.field)) issues.set(item.field, item.message);
  return issues;
}
