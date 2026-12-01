import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { errorText, harnessLabel } from '../../shared/contract.ts';
import type { ClientWorkstation, WorkstationChange, WorkstationStatus } from '../../shared/client-app-bridge.ts';
import type { LocalExportPhase, LocalResourceLimits, LocalResources } from '../../shared/local-workstation-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { memoryText, WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { keyIssue, nameIssue, parseLimit, parseOrigin, reinstallCommand, resourceIssue } from '../../shared/workstation-install.ts';
import { bridgeFailure, clientApp, remoteInstallBridge, settle, settleRemote, useClientWorkstations } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { ConfirmDialog, toast } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { installationLabels } from '../useHarnessSetup.ts';
import { GroupField, GroupSecret, InlineField, InlineGroup, useInlineGroup } from './inline.tsx';
import { harnesses, installationState } from './SettingsModels.tsx';
import { SettingsVersionPopover } from './SettingsVersionPopover.tsx';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import { WorkstationDialog } from './WorkstationDialog.tsx';

const { settings: copy, dialog: dialogCopy, menu, export: exportCopy, resources: resourcesCopy, err } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, string | undefined>;

/**
 * Settings → 常规 → 主机 (plan §7): the shown host with its version, Harness and, in the Mac app, all saved hosts.
 * Without the Mac app's host list only the shown host is listed; an older Mac app says that an update adds the rest.
 * A remote host's name, address and key are edited in place; `focusHost` (a host that refused its saved key) opens on
 * that host with the caret in its key field.
 */
export function SettingsWorkstations({ props }: { props: SettingsViewProps }) {
  const hosts = useClientWorkstations();
  const [selected, setSelected] = useState(props.focusHost);
  const [askKey, setAskKey] = useState(props.focusHost);
  const [adding, setAdding] = useState(false);
  const currentCard = useRef<HTMLElement>(null);
  const currentEdit = useRef<HTMLDivElement>(null);
  const action = useSettingsAction();
  const { workstation, focusHost } = props;
  // Entering the page checks every remote host once.
  const refresh = hosts?.refresh;
  useEffect(() => { refresh?.(); }, [Boolean(refresh)]); // eslint-disable-line react-hooks/exhaustive-deps
  // A key refused while this page is open.
  useEffect(() => {
    if (!focusHost) return;
    setSelected(focusHost);
    setAskKey(focusHost);
  }, [focusHost]);

  const detail = hosts?.rows?.find(row => row.id === selected && !row.current);
  const shown = hosts?.current;
  const editable = shown && !shown.local ? shown : undefined;
  useEffect(() => {
    if (editable && askKey === editable.id) focusKey(currentEdit.current);
  }, [editable?.id, askKey]); // eslint-disable-line react-hooks/exhaustive-deps
  if (detail && hosts) return <HostDetail key={detail.id} row={detail} hosts={hosts} askKey={askKey === detail.id}
    onBack={() => { setSelected(undefined); setAskKey(undefined); }} />;

  return <>
    <PageHead title={copy.nav} actions={<>
      {workstation?.connected && props.onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={action.pending}
        onClick={() => void action.run(() => props.onRefreshSettings?.())}>刷新配置</Button>}
      {workstation?.connected && props.onSignOut && <Button disabled={action.pending}
        onClick={() => void action.run(() => props.onSignOut?.())}>退出登录</Button>}
      {hosts && <Button icon={<Icon name="plus" />} onClick={() => setAdding(true)}>{menu.add}</Button>}
    </>} />
    <section ref={currentCard} className="pf-settings-group pf-settings-host-current" aria-label={copy.current}>
      <SectionHead title={copy.current} />
      {editable && hosts && <HostConnection ref={currentEdit} row={editable} hosts={hosts} />}
      {workstation ? <dl className="pf-settings-info">
        {!editable && <>
          <dt>{dialogCopy.name}</dt><dd>{shown?.name ?? workstation.name}</dd>
          <dt>{copy.address}</dt><dd><code>{workstation.address}</code></dd>
        </>}
        <dt>{copy.connection}</dt><dd>{workstation.connected ? copy.connected : copy.disconnected}</dd>
        <dt>{copy.version}</dt><dd className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code>
          {workstation.connected && <SettingsVersionPopover bundleVersion={props.bundleVersion} bundlePreviousVersion={props.bundlePreviousVersion}
            loading={Boolean(props.settingsLoading)} onCheck={props.checkComponents} />}</dd>
      </dl> : <Empty>{copy.notConnected}</Empty>}
      {shown?.install && hosts && <InstallParameters row={shown} hosts={hosts} />}
      {shown && !shown.local && <RemoteResourcesRow row={shown} />}
      {(shown?.local ?? workstation?.address === LOCAL_ORIGIN) && <><LocalResourcesRow hosts={hosts} /><ExportData /></>}
    </section>
    {workstation && <WorkstationHarnesses setup={props.harnessSetup} />}
    {hosts ? <section className="pf-settings-group" aria-label={copy.all}>
      <SectionHead title={copy.all} />
      {hosts.rows ? <div className="pf-settings-host-list">{hosts.rows.map(row => <button key={row.id} type="button"
        className="pf-settings-list-row" aria-current={row.current || undefined} onClick={() => {
          if (!row.current) return setSelected(row.id);
          currentCard.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }}>
        <Icon name="computer" /><span className="pf-settings-grow">{row.name}<small>{row.local ? menu.localHint : row.origin}</small></span>
        <HostBadge row={row} /><Icon name="chevron" />
      </button>)}</div> : <p className="pf-settings-muted" role="status">{dialogCopy.pending}</p>}
    </section> : clientApp() && <p className="pf-settings-muted pf-settings-host-old">{copy.oldApp}</p>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    {adding && hosts && <WorkstationDialog hosts={hosts} onClose={() => setAdding(false)} />}
  </>;
}

function HostBadge({ row }: { row: ClientWorkstation }) {
  return row.current ? <span className="pf-settings-badge" data-tone="blue">{copy.currentBadge}</span>
    : <span className="pf-settings-badge" data-tone={statusTones[row.status]}>{copy.status[row.status]}</span>;
}

/** Puts the caret in a host's key field (HostConnection inside `box`), after the host refused its saved key. */
function focusKey(box: HTMLElement | null) {
  box?.querySelector<HTMLInputElement>('input[data-inline-name="key"]')?.focus();
}

type Link = { address: string; key: string };

/**
 * A remote host's name, and its address and key saved together (design workstation.js:208-290). The Mac app saves a new
 * address or key only once the host accepts it and keeps the key; saving opens nothing. The shown host signs in again
 * after a new key at the same address; at a new address the app reopens it by itself.
 */
function HostConnection({ ref, row, hosts, onSaved }: {
  ref?: Ref<HTMLDivElement>; row: ClientWorkstation; hosts: ClientHosts; onSaved?: () => void;
}) {
  const others = (hosts.rows ?? []).filter(other => other.id !== row.id);

  async function save(change: WorkstationChange, signIn: boolean) {
    const updated = await settle(() => hosts.bridge.update(row.id, change));
    const result = updated.ok && signIn ? await settle(() => hosts.bridge.signInAgain()) : updated;
    if (!result.ok) throw new Error(result.message);
    onSaved?.();
  }

  function addressProblem(value: string) {
    const parsed = parseOrigin(value);
    if (!parsed.ok) return parsed.message;
    if (parsed.origin === LOCAL_ORIGIN) return err.isLocal;
    if (others.some(other => other.origin === parsed.origin)) return err.duplicate;
  }

  return <div ref={ref} className="pf-settings-host-edit">
    <InlineField label={dialogCopy.name} value={row.name} placeholder={dialogCopy.namePlaceholder} maxLength={120}
      validate={value => nameIssue(value, others.map(other => other.name))?.message} onSave={name => save({ name }, false)} />
    <InlineGroup<Link> label={copy.link} values={{ address: row.origin, key: '' }} onSave={draft => {
      const parsed = parseOrigin(draft.address);
      const origin = parsed.ok && parsed.origin !== row.origin ? parsed.origin : undefined;
      return save({ ...(origin && { origin }), ...(draft.key && { key: draft.key }) }, row.current && !origin && Boolean(draft.key));
    }}>
      <GroupField name="address" label={copy.address} layout="row" mono description={<HttpWarning />} validate={addressProblem} />
      <GroupSecret name="key" label={dialogCopy.key} layout="row" configured trim={false}
        validate={value => value ? keyIssue(value)?.message : undefined} />
    </InlineGroup>
  </div>;
}

/** Plain HTTP sends the key in clear text: said under the address while it starts with http://. */
function HttpWarning() {
  const { draft } = useInlineGroup<Link>();
  return /^\s*http:\/\//i.test(draft.address) ? dialogCopy.httpHint : null;
}

/** Another saved host: its name, address and key in place, its state, 打开主机 and 移除 (design workstation.js:62-64). */
function HostDetail({ row, hosts, askKey, onBack }: { row: ClientWorkstation; hosts: ClientHosts; askKey: boolean; onBack: () => void }) {
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLDivElement>(null);
  const edit = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (askKey) focusKey(edit.current);
    else heading.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function open() {
    setError('');
    const result = await hosts.open(row);
    if (!result || result.ok) return;
    setError(result.message);
    if (result.code === 'key-rejected') focusKey(edit.current);
  }

  async function remove() {
    setBusy(true);
    const result = await settle(() => hosts.bridge.remove(row.id));
    setBusy(false);
    setRemoving(false);
    if (!result.ok) return setError(result.message);
    toast(copy.removed(row.name));
    onBack();
  }

  return <section aria-label={row.name}>
    <Button kind="plain" size="small" icon={<Icon name="back" />} className="pf-settings-host-back" onClick={onBack}>{copy.back}</Button>
    <div ref={heading}><PageHead title={row.name} description={row.local ? menu.localHint : undefined}
      actions={<HostBadge row={row} />} /></div>
    {!row.local && <HostConnection ref={edit} row={row} hosts={hosts} onSaved={() => setError('')} />}
    <dl className="pf-settings-info">
      {row.local && <><dt>{copy.address}</dt><dd><code>{row.origin}</code></dd></>}
      <dt>{copy.connection}</dt><dd>{copy.status[row.status]}</dd>
    </dl>
    {!row.local && <RemoteResourcesRow row={row} />}
    <div className="pf-settings-actions">
      <Button kind="primary" icon={<Icon name="arrow" />} disabled={Boolean(hosts.opening) || busy} onClick={() => void open()}>
        {hosts.opening?.id === row.id ? menu.opening(row.name) : copy.open}</Button>
      {!row.local && <Button kind="danger" disabled={busy} onClick={() => setRemoving(true)}>{copy.remove}</Button>}
    </div>
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {removing && <ConfirmDialog title={copy.removeTitle(row.name)} message={copy.removeBody} confirmLabel={copy.remove} danger busy={busy}
      onConfirm={() => void remove()} onCancel={() => setRemoving(false)} />}
  </section>;
}

/** A new Docker host's install directories, and its install command again with the key asked for at the prompt. */
function InstallParameters({ row, hosts }: { row: ClientWorkstation; hosts: ClientHosts }) {
  const [copied, setCopied] = useState('');
  const install = row.install!;
  const command = hosts.installer ? reinstallCommand({ ...install, version: hosts.installer.version, installerUrl: hosts.installer.url }) : undefined;
  return <div className="pf-settings-host-install" role="group" aria-label={copy.installParams}>
    <h4>{copy.installParams}</h4>
    <dl className="pf-settings-info">
      <dt>{dialogCopy.dataDir}</dt><dd><code>{install.dataDir}</code></dd>
      <dt>{dialogCopy.workspaceDir}</dt><dd><code>{install.workspaceDir}</code></dd>
    </dl>
    {command?.ok && <div className="pf-settings-host-reinstall">
      <Button size="small" onClick={() => copyText(command.command)
        .then(() => setCopied(copy.reinstallCopied), () => setCopied(dialogCopy.copyFailed))}>{copy.reinstall}</Button>
      <small>{copy.reinstallHint}</small>
      <small role="status">{copied}</small>
    </div>}
  </div>;
}

/**
 * A remote host's resource limits, read only (plan-ssh §7.2): logs in with the app key to the SSH target saved when the
 * host was installed over SSH, reads its station container's limits and the server's totals, and logs out. Hidden for a
 * host without a saved target (added by hand) and without the SSH bridge.
 */
function RemoteResourcesRow({ row }: { row: ClientWorkstation }) {
  const [remote] = useState(remoteInstallBridge);
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!remote) return;
    let active = true;
    setText(undefined);
    setError('');
    void (async () => {
      const targets = await remote.targets().catch(() => undefined);
      const target = targets && Object.hasOwn(targets, row.id) ? targets[row.id] : undefined;
      if (!target || !active) return;
      setText(dialogCopy.pending);
      const login = await settleRemote(() => remote.connect({ ...target, auth: { method: 'key' } }));
      if (!login.ok) return active && setError(login.message);
      const found = await settleRemote(() => remote.hosts(login.session));
      void remote.close(login.session).catch(() => {});
      if (!active) return;
      if (!found.ok) return setError(found.message);
      const host = found.hosts.find(item => item.origin === row.origin);
      if (!host) return setError(WORKSTATION_COPY.fail.notFound);
      const { facts } = found;
      setText(host.cpus === undefined || host.memoryMiB === undefined ? resourcesCopy.unlimited
        : resourcesCopy.remote(host.cpus, memoryText(host.memoryMiB), facts.cpus, memoryText(facts.memoryMiB)));
    })();
    return () => { active = false; };
  }, [remote, row.id, row.origin]);
  if (!text && !error) return null;
  return <div className="pf-settings-host-resources" role="group" aria-label={resourcesCopy.title}>
    <h4>{resourcesCopy.title}</h4>
    {error ? <p className="pf-settings-muted">{error}</p> : <p role="status">{text}</p>}
  </div>;
}

/**
 * This Mac's Kiri limits (plan-ssh §7.1): what the next start uses, edited in place, what the VM runs with when it
 * differs, and 「恢复默认」. A saved change asks before 「重启本机」 (sessions and terminals stop); 「稍后」 only saves
 * it. A restart that works reloads this page, so its promise may never settle here.
 */
function LocalResourcesRow({ hosts }: { hosts?: ClientHosts }) {
  const bridge = localBridge();
  const [state, setState] = useState<LocalResources>();
  const [error, setError] = useState('');
  const [resetting, setResetting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [stopped, setStopped] = useState(false);
  const supported = typeof bridge?.resources === 'function';
  const load = useCallback(() => {
    bridge?.resources?.().then(setState, failure => setError(bridgeFailure(failure).message));
  }, [bridge]);
  useEffect(() => { if (supported) load(); }, [supported, load]);
  if (!supported || (!state && !error)) return null;

  async function restart() {
    if (!bridge?.restartLocal) return;
    setAsking(false);
    setRestarting(true);
    setError('');
    const result = await bridge.restartLocal().catch(failure => ({ ok: false as const, message: bridgeFailure(failure).message }));
    // Done: the app signs in again and reloads this page; until then it says it is restarting.
    if (result.ok) return;
    setRestarting(false);
    setError(result.message);
    // Anything but the user's own Kiri may have stopped the host: 「打开主机」 starts it again.
    setStopped(!('engine' in result && result.engine === 'other'));
    load();
  }

  /** Saves the limits (null: the defaults), restarting nothing, then asks to restart. */
  async function store(limits: LocalResourceLimits | null) {
    const result = await bridge!.setResources!(limits).catch(failure => ({ ok: false as const, message: bridgeFailure(failure).message }));
    if (!result.ok) throw new Error(result.message);
    load();
    setAsking(true);
  }

  async function reset() {
    setResetting(true);
    setError('');
    await store(null).catch(failure => setError(errorText(failure)));
    setResetting(false);
  }

  const local = hosts?.rows?.find(row => row.local);
  const wanted = state && (state.saved ?? state.defaults);
  const adjustable = typeof bridge?.setResources === 'function';
  // resources.local starts with 「资源上限：」, so no heading of its own.
  return <div className="pf-settings-host-resources" role="group" aria-label={resourcesCopy.title}>
    {state && wanted && <>
      <div className="pf-settings-host-resources-row">
        <p>{resourcesCopy.local(wanted.cpus, memoryText(wanted.memoryMiB), state.machine.cpus, memoryText(state.machine.memoryMiB))}</p>
        {!state.applied && !state.effective && <span className="pf-settings-badge" data-tone="amber">{resourcesCopy.notApplied}</span>}
        {adjustable && <Button size="small" disabled={restarting || resetting} onClick={() => void reset()}>{resourcesCopy.reset}</Button>}
      </div>
      {adjustable && <LocalLimits state={state} wanted={wanted} onSave={restarting ? undefined : store} />}
      {!state.applied && state.effective && <small className="pf-settings-muted">
        {resourcesCopy.effective(state.effective.cpus, memoryText(state.effective.memoryMiB))}</small>}
      {state.engine === 'other' && <small className="pf-settings-muted">{resourcesCopy.userKiri}</small>}
    </>}
    {restarting && <p className="pf-settings-muted" role="status">{resourcesCopy.restarting}</p>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {stopped && local && <div><Button size="small" disabled={Boolean(hosts?.opening)}
      onClick={() => void hosts?.open(local).then(result => { if (result && !result.ok) setError(result.message); })}>{copy.open}</Button></div>}
    {asking && <ConfirmDialog title={resourcesCopy.restartTitle} message={resourcesCopy.restartBody} confirmLabel={resourcesCopy.restart}
      cancelLabel={resourcesCopy.later} onCancel={() => setAsking(false)} onConfirm={() => void restart()} />}
  </div>;
}

/** This Mac's CPUs and memory, saved together within the bridge's range; a blank field is its default (70 %). */
function LocalLimits({ state, wanted, onSave }: {
  state: LocalResources; wanted: LocalResourceLimits; onSave?: (limits: LocalResourceLimits) => Promise<void>;
}) {
  const { defaults } = state;
  const max = { cpus: state.range.cpus.max, memoryMiB: state.range.memoryMiB.max };
  return <InlineGroup<{ cpus: string; memoryMiB: string }> label={resourcesCopy.limits} values={{ cpus: String(wanted.cpus), memoryMiB: String(wanted.memoryMiB) }}
    onSave={onSave && (draft => onSave({ cpus: parseLimit(draft.cpus) ?? defaults.cpus, memoryMiB: parseLimit(draft.memoryMiB) ?? defaults.memoryMiB }))}>
    <GroupField name="cpus" label={resourcesCopy.cpus} layout="row" inputMode="numeric" placeholder={String(defaults.cpus)}
      validate={value => resourceIssue({ cpus: parseLimit(value) ?? defaults.cpus }, max)?.message} />
    <GroupField name="memoryMiB" label={resourcesCopy.memory} layout="row" inputMode="numeric" placeholder={String(defaults.memoryMiB)}
      validate={value => resourceIssue({ memoryMiB: parseLimit(value) ?? defaults.memoryMiB }, max)?.message} />
  </InlineGroup>;
}

function size(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(bytes / 1024 ** 2, .1).toFixed(1)} MB`;
}

/**
 * 「导出数据」 on this Mac's own host page: both volumes into one file the user picks. The host pauses meanwhile, so the
 * progress comes from the bridge only. A cancelled pick says nothing; a failure says why. A backup's path shows in a toast
 * and stays on the page with 「在访达中显示」: the settings dialog is modal, so a button in the toast could not be clicked.
 */
function ExportData() {
  const bridge = localBridge();
  const [phase, setPhase] = useState<LocalExportPhase>();
  const [error, setError] = useState('');
  const [exported, setExported] = useState<string>();
  const [file, setFile] = useState('');
  const running = useRef(false);
  if (typeof bridge?.exportData !== 'function') return null;

  async function run() {
    if (running.current || !bridge?.exportData) return;
    running.current = true;
    setError('');
    setExported(undefined);
    setPhase('preparing');
    const stop = typeof bridge.onExportProgress === 'function' ? bridge.onExportProgress(setPhase) : undefined;
    try {
      const result = await bridge.exportData();
      if (result.ok) {
        const done = exportCopy.done(result.file, size(result.bytes));
        setExported(done);
        setFile(result.file);
        toast(done, { durationMs: 8000 });
      } else if (!('canceled' in result)) setError(result.message);
    } catch (failure) {
      setError(bridgeFailure(failure).message);
    } finally {
      stop?.();
      setPhase(undefined);
      running.current = false;
    }
  }

  async function reveal() {
    const shown = await bridge?.revealExport?.(file).catch(() => false);
    if (!shown) toast(exportCopy.revealFailed, { tone: 'error' });
  }

  return <div className="pf-settings-host-export">
    <div className="pf-settings-host-export-row">
      <Button icon={<Icon name="download" />} disabled={Boolean(phase)} aria-busy={Boolean(phase) || undefined}
        onClick={() => void run()}>{exportCopy.action}</Button>
      <small>{exportCopy.note}</small>
    </div>
    {phase && <p className="pf-settings-muted" role="status">{exportCopy.phase[phase]}</p>}
    {!phase && exported && <div className="pf-settings-host-export-row pf-settings-host-exported">
      <small>{exported}</small>
      {typeof bridge.revealExport === 'function' && <Button size="small" onClick={() => void reveal()}>{exportCopy.reveal}</Button>}
    </div>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
  </div>;
}

/** Each Harness's install state on the current host, as the Harness page reads it. */
function WorkstationHarnesses({ setup }: { setup: SettingsViewProps['harnessSetup'] }) {
  return <section className="pf-settings-group" aria-label="Harness">
    <SectionHead title="Harness" />
    <dl className="pf-settings-info">{harnesses.map(harness => {
      const { state, version } = installationState(setup, harness);
      const tone = state === 'ready' ? 'green' : state === 'failed' ? 'red' : state === 'missing' ? 'amber' : undefined;
      return <Fragment key={harness}>
        <dt>{harnessLabel(harness)}</dt>
        <dd><span className="pf-settings-badge" data-tone={tone}>{state ? installationLabels[state] : setup?.loading ? '正在检查…' : '未知'}
          {state === 'ready' && version ? ` · ${version}` : ''}</span></dd>
      </Fragment>;
    })}</dl>
    {setup?.readError && <ErrorDetail className="pf-settings-error" detail={setup.readError}>无法检查 Harness 安装状态，请刷新配置。</ErrorDetail>}
  </section>;
}
