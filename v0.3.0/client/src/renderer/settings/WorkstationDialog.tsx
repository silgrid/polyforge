import { useEffect, useId, useState } from 'react';
import type { ClientWorkstation, WorkstationDraft, WorkstationFailure, WorkstationResult } from '../../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import {
  DEFAULT_DATA_DIR, DEFAULT_WORKSPACE_DIR, installAddressIssue, installCommand, installPathIssue, keyIssue, linkedWorkspaceDir,
  nameIssue, normalizeInstallPath, parseAddress, parsePort, splitPastedAddress,
} from '../../shared/workstation-install.ts';
import type { WorkstationField, WorkstationIssue, WorkstationScheme } from '../../shared/workstation-install.ts';
import { copyText } from '../clipboard.ts';
import { settle } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { Button, Dialog, Field } from '../ui/index.ts';
import '../workstations.css';

const { dialog: copy, err } = WORKSTATION_COPY;
type Mode = 'install' | 'connect';
type Touched = ReadonlySet<WorkstationField>;

/** Where a bridge failure's field shows in the form; 'install' and none show under the form. */
const failureFields = { name: 'name', origin: 'address', key: 'key' } as const;

export type WorkstationDialogProps = {
  hosts: ClientHosts;
  /** A saved remote host: 「填写主机地址」 changes its name, address or key. Absent: 「添加远程主机」. */
  editing?: ClientWorkstation;
  /** Start in the key field: the host refused its saved key. */
  focusKey?: boolean;
  onClose(): void;
};

/**
 * Adds a remote host (a new Docker host from the generated install command, or an existing one) or fills in a saved
 * one's address and key (design workstation.js:208-290). Nothing is saved until the host accepts the key; the page
 * keeps no key, the Mac app stores it.
 */
export function WorkstationDialog({ hosts, editing, focusKey, onClose }: WorkstationDialogProps) {
  const ids = useId();
  const saved = editing && splitPastedAddress(editing.origin);
  const [mode, setMode] = useState<Mode>('install');
  const [name, setName] = useState(editing?.name ?? '');
  const [scheme, setScheme] = useState<WorkstationScheme>(saved?.scheme ?? 'https');
  const [address, setAddress] = useState(saved?.address ?? '');
  const [port, setPort] = useState('8443');
  const [dataDir, setDataDir] = useState(DEFAULT_DATA_DIR);
  const [workspaceDir, setWorkspaceDir] = useState(DEFAULT_WORKSPACE_DIR);
  const [workspaceEdited, setWorkspaceEdited] = useState(false);
  const [generatedKey, setGeneratedKey] = useState('');
  const [typedKey, setTypedKey] = useState('');
  // A field's problem shows once the field lost focus, or after 「测试」 or the submit was tried.
  const [touched, setTouched] = useState<Touched>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<'test' | 'save'>();
  const [failure, setFailure] = useState<WorkstationFailure>();
  const [tested, setTested] = useState(false);
  const [copied, setCopied] = useState('');

  const installer = editing ? null : hosts.installer;
  const install = Boolean(installer) && mode === 'install';
  useEffect(() => {
    if (editing) return;
    let active = true;
    hosts.bridge.generateKey().then(key => { if (active) setGeneratedKey(key); }, () => {});
    return () => { active = false; };
  }, [editing, hosts.bridge]);

  const others = (hosts.rows ?? []).filter(row => row.id !== editing?.id);
  const parsed = parseAddress(scheme, address);
  const addressIssue = !parsed.ok ? parsed
    : parsed.origin === LOCAL_ORIGIN ? issue('address', err.isLocal)
      : others.some(row => row.origin === parsed.origin) ? issue('address', err.duplicate) : undefined;
  const portNumber = parsePort(port);
  const endpointIssue = install && parsed.ok && !addressIssue ? installAddressIssue(parsed, portNumber) : undefined;
  const pathIssue = install ? installPathIssue(dataDir, workspaceDir) : undefined;
  const key = install ? generatedKey : typedKey;
  // Editing keeps the saved key while the field stays empty.
  const keyProblem = editing && !typedKey ? undefined : keyIssue(key);
  const issues = new Map<WorkstationField, string>();
  for (const found of [nameIssue(name, others.map(row => row.name)), addressIssue, endpointIssue, pathIssue, keyProblem]) {
    if (found && !issues.has(found.field)) issues.set(found.field, found.message);
  }
  const command = install && installer && parsed.ok && !addressIssue && !endpointIssue && !pathIssue && !keyIssue(generatedKey)
    ? installCommand({
      scheme: parsed.scheme, host: parsed.host, port: portNumber, dataDir, workspaceDir, key: generatedKey,
      version: installer.version, installerUrl: installer.url,
    }) : undefined;

  const shows = (field: WorkstationField) => attempted || touched.has(field) || (field === 'address' && touched.has('port'));
  const failureField = failure?.field && failure.field !== 'install' ? failureFields[failure.field] : undefined;
  const problem = (field: WorkstationField) => (shows(field) && issues.get(field)) || (failureField === field ? failure?.message : undefined);
  const formError = failure && !failureField ? failure.message : undefined;

  function touch(...fields: WorkstationField[]) {
    setTouched(current => fields.every(field => current.has(field)) ? current : new Set([...current, ...fields]));
  }

  /** Any change drops what the last 「测试」 or submit said. */
  function changed() {
    setFailure(undefined);
    setTested(false);
    setCopied('');
  }

  /** 「测试」 needs the address and key (and a new Docker host's port); the submit needs every field. */
  async function run(which: 'test' | 'save', fields: readonly WorkstationField[], call: (origin: string) => Promise<WorkstationResult>) {
    if (pending) return;
    if (which === 'save') setAttempted(true);
    else touch(...fields);
    changed();
    if (!parsed.ok || (which === 'save' ? issues.size > 0 : fields.some(field => issues.has(field)))) return;
    setPending(which);
    const result = await call(parsed.origin);
    setPending(undefined);
    if (!result.ok) setFailure(result);
    else if (which === 'test') setTested(true);
    // Saved and opened: this window is hidden or reloading now.
    else onClose();
  }

  function test() {
    void run('test', install ? ['address', 'port', 'key'] : ['address', 'key'], origin => settle(() => hosts.bridge.test({
      origin, ...(key && { key }), ...(editing && { id: editing.id }),
    })));
  }

  function submit() {
    void run('save', [], origin => editing ? saveEditing(editing, origin) : settle(() => hosts.bridge.add(draft(origin))));
  }

  function draft(origin: string): WorkstationDraft {
    return {
      name: name.trim(), origin, key, ...(install && parsed.ok && { install: {
        scheme: parsed.scheme, host: parsed.host, port: portNumber,
        dataDir: normalizeInstallPath(dataDir), workspaceDir: normalizeInstallPath(workspaceDir),
      } }),
    };
  }

  /** The shown host signs in again with what was saved; any other host opens with it. */
  async function saveEditing(row: ClientWorkstation, origin: string): Promise<WorkstationResult> {
    const change = { name: name.trim(), origin, ...(typedKey && { key: typedKey }) };
    if (!row.current) return settle(() => hosts.bridge.update(row.id, change, { open: true }));
    const updated = await settle(() => hosts.bridge.update(row.id, change));
    // A moved shown host reopens at its new address by itself.
    if (!updated.ok || origin !== row.origin || !typedKey) return updated;
    return settle(() => hosts.bridge.signInAgain());
  }

  function copyCommand(text: string) {
    copyText(text).then(() => setCopied(copy.copied), () => setCopied(copy.copyFailed));
  }

  const addressHint = [editing || !install ? copy.addressHintConnect : copy.addressHintInstall, scheme === 'http' ? copy.httpHint : '']
    .filter(Boolean).join(' ');
  const addressError = problem('address');
  const portError = problem('port');
  const busy = Boolean(pending);
  return <Dialog title={editing ? copy.editTitle : copy.addTitle} className="workstation-dialog"
    onClose={() => { if (!pending) onClose(); }} onSubmit={submit} footer={<>
      <Button disabled={busy} onClick={onClose}>{copy.cancel}</Button>
      <Button disabled={busy || installer === undefined} onClick={test}>{pending === 'test' ? copy.pending : copy.test}</Button>
      <Button kind="primary" type="submit" disabled={busy || installer === undefined}>
        {pending === 'save' ? copy.pending : editing ? copy.save : copy.add}</Button>
    </>}>
    {installer === undefined ? <p className="workstation-dialog-note" role="status">{copy.pending}</p> : <>
      {installer && <div className="workstation-dialog-modes" role="group" aria-label={copy.mode}>
        {(['install', 'connect'] as const).map(value => <button key={value} type="button" aria-pressed={mode === value} disabled={busy}
          onClick={() => { setMode(value); changed(); }}>{value === 'install' ? copy.modeInstall : copy.modeConnect}</button>)}
      </div>}
      <Field label={copy.name} error={problem('name')}>
        <input name="name" value={name} placeholder={copy.namePlaceholder} maxLength={120} autoComplete="off" disabled={busy}
          onChange={event => { setName(event.target.value); changed(); }} onBlur={() => touch('name')} />
      </Field>
      <div className="workstation-dialog-endpoint" data-port={install || undefined}>
        <div className="desktop-field">
          <label className="desktop-field-label" htmlFor={`${ids}-address`}>{copy.address}</label>
          <div className="workstation-dialog-address">
            <select aria-label={copy.scheme} value={scheme} disabled={busy}
              onChange={event => { setScheme(event.target.value as WorkstationScheme); changed(); }}>
              <option value="https">https://</option><option value="http">http://</option>
            </select>
            <input id={`${ids}-address`} name="address" value={address} autoComplete="off" spellCheck={false} disabled={busy}
              placeholder={install ? 'office.example.com:8443' : 'office.example.com'}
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
        {install && <Field label={copy.port} error={portError} className="workstation-dialog-port">
          <input name="port" value={port} inputMode="numeric" autoComplete="off" disabled={busy}
            onChange={event => { setPort(event.target.value); changed(); }} onBlur={() => touch('port')} />
        </Field>}
        <small id={`${ids}-address-hint`} className="desktop-field-hint">{addressHint}</small>
        {addressError && <p id={`${ids}-address-error`} className="desktop-field-error" role="alert">{addressError}</p>}
      </div>
      <Field label={copy.key} error={problem('key')}
        hint={install ? copy.keyHintInstall : editing ? copy.keyHintEdit : copy.keyHintConnect}>
        <input name="key" type="password" value={key} readOnly={install} autoComplete="new-password" spellCheck={false} disabled={busy}
          data-autofocus={focusKey ? '' : undefined} onBlur={() => touch('key')}
          onChange={event => { if (!install) { setTypedKey(event.target.value); changed(); } }} />
      </Field>
      {install && installer && <section className="workstation-dialog-install" aria-labelledby={`${ids}-install`}>
        <h3 id={`${ids}-install`}>{copy.install}</h3>
        <p className="desktop-field-hint">{copy.installIntro}</p>
        <Field label={copy.dataDir} hint={copy.dataDirHint} error={problem('dataDir')}>
          <input name="dataDir" value={dataDir} autoComplete="off" spellCheck={false} disabled={busy} onBlur={() => touch('dataDir')}
            onChange={event => {
              setDataDir(event.target.value);
              // The workspace directory follows the data directory until it is edited.
              if (!workspaceEdited) setWorkspaceDir(linkedWorkspaceDir(event.target.value) ?? workspaceDir);
              changed();
            }} />
        </Field>
        <Field label={copy.workspaceDir} hint={copy.workspaceDirHint} error={problem('workspaceDir')}>
          <input name="workspaceDir" value={workspaceDir} autoComplete="off" spellCheck={false} disabled={busy}
            onBlur={() => touch('workspaceDir')}
            onChange={event => { setWorkspaceDir(event.target.value); setWorkspaceEdited(true); changed(); }} />
        </Field>
        {command?.ok ? <>
          <pre className="workstation-dialog-command" aria-label={copy.command} tabIndex={0}><code>{command.command}</code></pre>
          <div className="workstation-dialog-copy">
            <Button size="small" onClick={() => copyCommand(command.command)}>{copy.copy}</Button>
            <span className="desktop-field-hint" role="status">{copied}</span>
          </div>
        </> : <p className="workstation-dialog-note">{copy.commandPending}</p>}
      </section>}
      {tested && <p className="workstation-dialog-tested" role="status">{copy.testOk}</p>}
      {formError && <p className="desktop-form-error" role="alert">{formError}</p>}
    </>}
  </Dialog>;
}

function issue(field: WorkstationField, message: string): WorkstationIssue {
  return { ok: false, code: 'duplicate', field, message };
}
