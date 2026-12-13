import { useEffect, useId, useRef, useState } from 'react';
import type { WorkstationDraft, WorkstationFailure, WorkstationResult } from '../../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { keyIssue, nameIssue, parseAddress, splitPastedAddress } from '../../shared/workstation-install.ts';
import type { FieldIssue, WorkstationIssue, WorkstationScheme } from '../../shared/workstation-install.ts';
import { settle } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import '../workstations.css';

const { dialog: copy, err } = WORKSTATION_COPY;
type FormField = WorkstationIssue['field'];
type Touched = ReadonlySet<FormField>;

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

export type WorkstationDialogProps = {
  hosts: ClientHosts;
  onClose(): void;
};

/**
 * 「添加远程主机」: a running host's name, address and key. Nothing is saved until the host accepts the key; the page keeps
 * no key, the Mac app stores it. A saved host's name, address and key are edited in place on Settings → 主机.
 */
export function WorkstationDialog({ hosts, onClose }: WorkstationDialogProps) {
  const ids = useId();
  const [name, setName] = useState('');
  const [scheme, setScheme] = useState<WorkstationScheme>('https');
  const [address, setAddress] = useState('');
  const [key, setKey] = useState('');
  // A field's problem shows once the field lost focus, or after 「测试」 or the submit was tried.
  const [touched, setTouched] = useState<Touched>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<'test' | 'save'>();
  const [failure, setFailure] = useState<WorkstationFailure>();
  const [tested, setTested] = useState(false);
  // × and Esc close the dialog at any time: what is still running is abandoned, and a late answer changes nothing once
  // `closed` is set.
  const closed = useRef(false);
  const abandon = useRef(new Set<() => void>());
  useEffect(() => () => abandonAll(), []);

  const others = hosts.rows ?? [];
  const parsed = parseAddress(scheme, address);
  const addressIssue = !parsed.ok ? parsed
    : parsed.origin === LOCAL_ORIGIN ? issue('address', err.isLocal)
      : others.some(row => row.origin === parsed.origin) ? issue('address', err.duplicate) : undefined;
  const hostIssues = collect([nameIssue(name, others.map(row => row.name)), addressIssue, keyIssue(key)]);

  const shows = (field: FormField) => attempted || touched.has(field);
  const failureField = failure && formField(failure.field);
  // What the app said about a field stays until the field changes; then the form's own rules speak.
  const problem = (field: FormField) => (failureField === field ? failure?.message : undefined)
    || (shows(field) && hostIssues.get(field)) || undefined;
  const formError = failure && !failureField ? failure.message : undefined;

  function touch(...fields: FormField[]) {
    setTouched(current => fields.every(field => current.has(field)) ? current : new Set([...current, ...fields]));
  }

  /** Any change drops what the last 「测试」 or submit said. */
  function changed() {
    setFailure(undefined);
    setTested(false);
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
  async function runHost(which: 'test' | 'save', fields: readonly FormField[], call: (origin: string, attempt: string) => Promise<WorkstationResult>) {
    if (pending) return;
    if (which === 'save') setAttempted(true);
    else touch(...fields);
    changed();
    if (!parsed.ok || (which === 'save' ? hostIssues.size > 0 : fields.some(field => hostIssues.has(field)))) return;
    setPending(which);
    const origin = parsed.origin;
    const result = await hostCall(attempt => call(origin, attempt));
    if (closed.current) return;
    setPending(undefined);
    if (!result.ok) setFailure(result);
    else if (which === 'test') setTested(true);
    // Saved and opened: this window is hidden or reloading now.
    else onClose();
  }

  function test() {
    void runHost('test', ['address', 'key'], (origin, attempt) => settle(() => hosts.bridge.test({ origin, ...(key && { key }), attempt })));
  }

  function add() {
    const draft = (origin: string): WorkstationDraft => ({ name: name.trim(), origin, key });
    void runHost('save', [], (origin, attempt) => settle(() => hosts.bridge.add({ ...draft(origin), attempt })));
  }

  function close() {
    abandonAll();
    onClose();
  }

  const addressHint = [copy.addressHintConnect, scheme === 'http' ? copy.httpHint : ''].filter(Boolean).join(' ');
  const addressError = problem('address');
  const busy = Boolean(pending);
  const footer = <>
    <Button onClick={close}>{copy.cancel}</Button>
    <Button disabled={busy} onClick={test}>{pending === 'test' ? copy.pending : copy.test}</Button>
    <Button kind="primary" type="submit" disabled={busy}>{pending === 'save' ? copy.pending : copy.add}</Button>
  </>;

  return <Dialog title={copy.addTitle} className="workstation-dialog" onClose={close} onSubmit={add} footer={footer}>
    <Field label={copy.name} error={problem('name')}>
      <input name="name" value={name} placeholder={copy.namePlaceholder} maxLength={120} autoComplete="off" disabled={busy}
        onChange={event => { setName(event.target.value); changed(); }} onBlur={() => touch('name')} />
    </Field>
    <div className="workstation-dialog-endpoint">
      <div className="desktop-field">
        <label className="desktop-field-label" htmlFor={`${ids}-address`}>{copy.address}</label>
        <div className="workstation-dialog-address">
          <select aria-label={copy.scheme} value={scheme} disabled={busy}
            onChange={event => { setScheme(event.target.value as WorkstationScheme); changed(); }}>
            <option value="https">https://</option><option value="http">http://</option>
          </select>
          <input id={`${ids}-address`} name="address" value={address} autoComplete="off" spellCheck={false} disabled={busy}
            placeholder="office.example.com"
            aria-describedby={[`${ids}-address-hint`, addressError && `${ids}-address-error`].filter(Boolean).join(' ')}
            aria-invalid={addressError ? true : undefined} onBlur={() => touch('address')} onChange={event => {
              // A pasted full address sets the protocol select.
              const pasted = splitPastedAddress(event.target.value);
              if (pasted) setScheme(pasted.scheme);
              setAddress(pasted ? pasted.address : event.target.value);
              changed();
            }} />
        </div>
      </div>
      <small id={`${ids}-address-hint`} className="desktop-field-hint">{addressHint}</small>
      {addressError && <p id={`${ids}-address-error`} className="desktop-field-error" role="alert">{addressError}</p>}
    </div>
    <Field label={copy.key} error={problem('key')} hint={copy.keyHintConnect}>
      <input name="key" type="password" value={key} autoComplete="new-password" spellCheck={false} disabled={busy}
        onBlur={() => touch('key')} onChange={event => { setKey(event.target.value); changed(); }} />
    </Field>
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
