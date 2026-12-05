import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { errorText, harnessLabel } from '../../shared/contract.ts';
import type { ListFailure } from '../../shared/contract.ts';
import type {
  ClientWorkstation, ExistingHost, HostFacts, SshResult, SshTarget, WorkstationChange, WorkstationResult, WorkstationStatus,
} from '../../shared/client-app-bridge.ts';
import type { LocalExportPhase, LocalResourceLimits, LocalResources } from '../../shared/local-workstation-bridge.ts';
import { LOCAL_HOST_KEY_CLEAR_SECONDS, LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { memoryText, WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { defaultResources, keyIssue, nameIssue, parseLimit, parseOrigin, reinstallCommand, resourceIssue } from '../../shared/workstation-install.ts';
import type { ResourceLimits } from '../../shared/workstation-install.ts';
import { bridgeFailure, clientApp, remoteInstallBridge, settle, settleRemote, useClientWorkstations } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { FailureReason } from '../ReadFailure.tsx';
import { ConfirmDialog, toast } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { installationLabels } from '../useHarnessSetup.ts';
import { GroupField, GroupSecret, InlineField, InlineGroup, InlineRefusal, InlineSwitch, useInlineGroup } from './inline.tsx';
import { harnesses, installationState } from './SettingsModels.tsx';
import { HostImageStatus, HostImageValue, useHostImage, useImageJob } from './SettingsHostImage.tsx';
import { SettingsVersionPopover } from './SettingsVersionPopover.tsx';
import type { SettingsTarget, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import { WorkstationDialog } from './WorkstationDialog.tsx';

const { settings: copy, dialog: dialogCopy, menu, export: exportCopy, resources: resourcesCopy, hostKey: keyCopy, err } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, string | undefined>;

/**
 * Settings › 主机 › 此主机 (plan §7): the shown host with its version, Harness and, in the Mac app, all saved hosts.
 * Without the Mac app's host list only the shown host is listed; an older Mac app says that an update adds the rest.
 * A remote host's name, address and key are edited in place; `target.host` opens on that host, with the caret in its
 * key field for `focus: 'key'` (a host that refused its saved key); `section: 'image'` at the 「镜像版本」 row.
 */
export function SettingsWorkstations({ props, target = {} }: { props: SettingsViewProps; target?: SettingsTarget }) {
  const hosts = useClientWorkstations();
  const focusHost = target.focus === 'key' ? target.host : undefined;
  const focusSection = target.section;
  const [selected, setSelected] = useState(target.host);
  const [askKey, setAskKey] = useState(focusHost);
  const [adding, setAdding] = useState(false);
  const currentCard = useRef<HTMLElement>(null);
  const currentEdit = useRef<HTMLDivElement>(null);
  const action = useSettingsAction();
  const { workstation } = props;
  const local = Boolean(hosts?.current?.local ?? workstation?.local ?? workstation?.address === LOCAL_ORIGIN);
  const image = useHostImage(Boolean(workstation?.connected), local);
  const imageButton = useRef<HTMLButtonElement>(null);
  // 「需要先更新镜像」 on the rail's version popover opens this page at the image row.
  useEffect(() => {
    if (focusSection !== 'image') return;
    const button = imageButton.current;
    button?.closest('dd')?.scrollIntoView({ block: 'center' });
    button?.focus({ preventScroll: true });
  }, [focusSection, Boolean(workstation?.connected)]); // eslint-disable-line react-hooks/exhaustive-deps
  // Entering the page checks every remote host once.
  const refresh = hosts?.refresh;
  useEffect(() => { refresh?.(); }, [Boolean(refresh)]); // eslint-disable-line react-hooks/exhaustive-deps
  const detail = hosts?.rows?.find(row => row.id === selected && !row.current);
  const shown = hosts?.current;
  const imageJob = useImageJob(shown);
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
        {/* Two layers (owner 2026-12-03): the image here, with its own 「检查更新」; the Bundle is the rail's version. */}
        <dt>{copy.version}</dt><dd className="pf-settings-version" id="pf-settings-host-image">
          {workstation.connected ? <HostImageValue state={image} buttonRef={imageButton} /> : <code>{WORKSTATION_COPY.image.unknown}</code>}</dd>
        {/* The Bundle row keeps the rail's popover (the same Bundle check and update), so both layers sit side by side. */}
        <dt>{copy.bundleVersion}</dt><dd className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code>
          {workstation.connected && <SettingsVersionPopover bundleVersion={props.bundleVersion} bundlePreviousVersion={props.bundlePreviousVersion}
            loading={Boolean(props.settingsLoading)} onCheck={props.checkComponents} onOpenImage={() => {
              imageButton.current?.closest('dd')?.scrollIntoView({ block: 'center' });
              imageButton.current?.focus({ preventScroll: true });
            }} />}</dd>
      </dl> : <Empty>{copy.notConnected}</Empty>}
      {/* The image upgrade job stays visible while the host restarts (disconnected) and after it. */}
      {(workstation?.connected || imageJob.job) && <HostImageStatus state={image} row={shown} job={imageJob} />}
      {shown?.install && hosts && <InstallParameters row={shown} hosts={hosts} />}
      {shown && !shown.local && <RemoteResourcesRow row={shown} />}
      {editable && hosts && <HostNetwork row={editable} hosts={hosts} />}
      {editable && hosts?.removeCurrent && <RemoveCurrent row={editable} remove={hosts.removeCurrent} />}
      {(shown?.local ?? workstation?.address === LOCAL_ORIGIN) && <><LocalResourcesRow hosts={hosts} /><ExportData /><LocalHostKey /></>}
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
    </section>
      // A Mac app without the host bridge (0.3.0 dev builds). 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）.
      : clientApp() && <p className="pf-settings-muted pf-settings-host-old">{copy.oldApp}</p>}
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

/** Named as the Mac app's failures name the fields (WorkstationFailure.field), so a refusal shows under its field. */
type Link = { origin: string; key: string };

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
    // The page's one sign-in (client-workstations.ts): the host menu waits for it; undefined while a switch or sign-in runs.
    const result = updated.ok && signIn ? await hosts.signInAgain() : updated;
    if (!result) throw new InlineRefusal('正在切换或登录主机，请稍后再试。');
    if (!result.ok) throw new InlineRefusal(result.message, result.field);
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
    <InlineGroup<Link> label={copy.link} values={{ origin: row.origin, key: '' }} onSave={draft => {
      const parsed = parseOrigin(draft.origin);
      const origin = parsed.ok && parsed.origin !== row.origin ? parsed.origin : undefined;
      return save({ ...(origin && { origin }), ...(draft.key && { key: draft.key }) }, row.current && !origin && Boolean(draft.key));
    }}>
      <GroupField name="origin" label={copy.address} layout="row" mono description={<HttpWarning />} validate={addressProblem} />
      <GroupSecret name="key" label={dialogCopy.key} layout="row" configured trim={false}
        validate={value => value ? keyIssue(value)?.message : undefined} />
    </InlineGroup>
  </div>;
}

/** Plain HTTP sends the key in clear text: said under the address while it starts with http://. */
function HttpWarning() {
  const { draft } = useInlineGroup<Link>();
  return /^\s*http:\/\//i.test(draft.origin) ? dialogCopy.httpHint : null;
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
    {!row.local && <HostNetwork row={row} hosts={hosts} />}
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

/**
 * 「移除」 on the shown remote host's own card (owner 2026-12-02): after a confirmation that says only this Mac's record
 * goes, the window switches to 本机 first and the app deletes the record then (ClientWorkstations.removeCurrent); the
 * page closes with it. A failed switch deletes nothing and says why here. Only where useClientWorkstations offers it: a
 * remote host shown in a Mac app that has removeCurrent and 本机. A browser saves no host record (it is the host's own
 * page; 「退出登录」 drops its login), so it has none.
 */
function RemoveCurrent({ row, remove }: { row: ClientWorkstation; remove: () => Promise<WorkstationResult | undefined> }) {
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
    setAsking(false);
    setRemoving(true);
    setError('');
    const result = await remove();
    setRemoving(false);
    // Done: the window shows 本机 and this page closes. Undefined: another switch from this page runs.
    if (!result) setError(WORKSTATION_COPY.fail.switching);
    else if (!result.ok) setError(result.message);
  }

  return <div className="pf-settings-host-remove">
    <div className="pf-settings-host-remove-row">
      <Button kind="danger" disabled={removing} aria-busy={removing || undefined} onClick={() => setAsking(true)}>{copy.remove}</Button>
      {removing && <small className="pf-settings-muted" role="status">{copy.removingCurrent}</small>}
    </div>
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {asking && <ConfirmDialog title={copy.removeTitle(row.name)} confirmLabel={copy.remove} danger
      message={<div className="pf-settings-host-remove-ask">{copy.removeCurrentBody.map(line => <p key={line}>{line}</p>)}</div>}
      onConfirm={() => void confirm()} onCancel={() => setAsking(false)} />}
  </div>;
}

/** A new Docker host's install directories, and its install command again with the key asked for at the prompt. */
function InstallParameters({ row, hosts }: { row: ClientWorkstation; hosts: ClientHosts }) {
  const [copied, setCopied] = useState('');
  const install = row.install!;
  const command = hosts.installer ? reinstallCommand({ ...install, installer: hosts.installer }) : undefined;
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
 * A remote host's network in the Mac app: 「直连」, which reaches this host without the Mac's system proxy (off: through
 * it, the default), applied at once (the page reconnects); and for an HTTPS host the internal CA only its page trusts,
 * with 「重新取回证书」 over the saved SSH target (a host installed or connected over SSH). Hidden where the Mac app does
 * not report the proxy mode (before dev.29) and for this Mac's host, which is always direct.
 */
function HostNetwork({ row, hosts }: { row: ClientWorkstation; hosts: ClientHosts }) {
  const [remote] = useState(remoteInstallBridge);
  const [target, setTarget] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const https = row.origin.startsWith('https://');
  const fetchHostCa = remote?.fetchHostCa;
  const shown = !row.local && row.proxy !== undefined;
  useEffect(() => {
    setTarget(false);
    if (!shown || !https || !remote || !fetchHostCa) return;
    let active = true;
    void remote.targets().then(targets => { if (active) setTarget(Object.hasOwn(targets, row.id)); }, () => {});
    return () => { active = false; };
  }, [remote, fetchHostCa, shown, https, row.id]);
  if (!shown) return null;

  async function setDirect(direct: boolean) {
    const result = await settle(() => hosts.bridge.update(row.id, { proxy: direct ? 'direct' : 'system' }));
    if (!result.ok) throw new InlineRefusal(result.message);
  }

  async function refetch() {
    if (!fetchHostCa) return;
    setFetching(true);
    setNote('');
    setError('');
    const result = await settleRemote(() => fetchHostCa(row.id)).finally(() => setFetching(false));
    if (result.ok) setNote(copy.caFetched);
    else setError(result.message);
  }

  return <div className="pf-settings-host-network" role="group" aria-label={copy.network}>
    <h4>{copy.network}</h4>
    <InlineSwitch label={copy.proxy} description={copy.proxyHint} checked={row.proxy === 'direct'} onChange={setDirect} />
    {https && <dl className="pf-settings-info">
      <dt>{copy.certificate}</dt><dd>{row.ca ? copy.caTrusted(row.ca.fingerprint) : copy.caMissing}</dd>
    </dl>}
    {https && target && <div className="pf-settings-host-network-ca">
      <Button size="small" disabled={fetching} aria-busy={fetching || undefined} onClick={() => void refetch()}>{copy.caRefetch}</Button>
      <small className="pf-settings-muted" role="status">{fetching ? copy.caRefetching : note}</small>
    </div>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
  </div>;
}

/** A remote host's limits as hosts() read them, with the server's totals (the fields' maximum). */
type RemoteLimits = { facts: HostFacts; host: ExistingHost };
/** The two limit fields' text; blank is the server's 70 %, as in the add dialog. */
type LimitDraft = { cpus: string; memoryMiB: string };
const limitText = (value?: number) => value === undefined ? '' : String(value);

/**
 * A remote host's resource limits (plan-ssh §7.2), for a host installed or connected over SSH: the page logs in with the
 * app key to the saved SSH target, reads its station container's limits and the server's totals, and logs out. Hidden
 * for a host without a saved target (added by hand) and without the SSH bridge.
 *
 * CPU and memory are edited in place, checked as the add dialog checks them (blank: 70 % of the server). Enter asks
 * first, saying what really happens (main/remote-install.ts updateResources, docker update): the new limits apply at once
 * and nothing restarts, except that a memory limit below what the host uses now makes the kernel kill its processes and
 * Docker restart its container. Applying logs in again, runs docker update, reads the limits back and logs out. A
 * failure keeps the change and says why, with 「复制详情」 for what the server printed. Its own block in the host card:
 * actions added to the card later go beside it, not into it.
 */
function RemoteResourcesRow({ row }: { row: ClientWorkstation }) {
  const [remote] = useState(remoteInstallBridge);
  const [target, setTarget] = useState<SshTarget>();
  const [limits, setLimits] = useState<RemoteLimits>();
  const [error, setError] = useState('');
  const [asking, setAsking] = useState<{ wanted: ResourceLimits; answer: (yes: boolean) => void }>();
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const [failure, setFailure] = useState<ListFailure>();
  // Bumped by 取消: the fields start again from the saved values.
  const [round, setRound] = useState(0);

  /** Logs in to the saved target, runs `task` in that session, and always logs out. */
  const inSession = useCallback(async <T extends object>(where: SshTarget, task: (session: string) => Promise<SshResult<T>>) => {
    const login = await settleRemote(() => remote!.connect({ ...where, auth: { method: 'key' } }));
    if (!login.ok) return login;
    try { return await task(login.session); } finally { void remote!.close(login.session).catch(() => {}); }
  }, [remote]);

  /** This host among the server's, by its address. */
  const readIn = useCallback(async (session: string): Promise<SshResult<RemoteLimits>> => {
    const found = await settleRemote(() => remote!.hosts(session));
    if (!found.ok) return found;
    const host = found.hosts.find(item => item.origin === row.origin);
    return host ? { ok: true, facts: found.facts, host } : { ok: false, code: 'remote-failed', message: WORKSTATION_COPY.fail.notFound };
  }, [remote, row.origin]);

  useEffect(() => {
    if (!remote) return;
    let active = true;
    setTarget(undefined);
    setLimits(undefined);
    setError('');
    void (async () => {
      const targets = await remote.targets().catch(() => undefined);
      const saved = targets && Object.hasOwn(targets, row.id) ? targets[row.id] : undefined;
      if (!saved || !active) return;
      setTarget(saved);
      const read = await inSession(saved, readIn);
      if (!active) return;
      if (read.ok) setLimits({ facts: read.facts, host: read.host });
      else setError(read.message);
    })();
    return () => { active = false; };
  }, [remote, row.id, inSession, readIn]);
  if (!target) return null;

  /** Enter: asks, then docker update and the limits read back. A refusal keeps the draft (InlineRefusal). */
  async function apply(draft: LimitDraft) {
    if (!limits || !target) return;
    const defaults = defaultResources(limits.facts);
    const wanted = { cpus: parseLimit(draft.cpus) ?? defaults.cpus, memoryMiB: parseLimit(draft.memoryMiB) ?? defaults.memoryMiB };
    setApplied(false);
    setFailure(undefined);
    const yes = await new Promise<boolean>(answer => setAsking({ wanted, answer }));
    setAsking(undefined);
    if (!yes) {
      // The group remounts with the saved values; its pending save is dropped with it.
      setRound(value => value + 1);
      throw new InlineRefusal('');
    }
    setApplying(true);
    const result = await inSession(target, async session => {
      const updated = await settleRemote(() => remote!.updateResources(session, { container: limits.host.container, ...wanted }));
      if (!updated.ok) return updated;
      // Applied; a read that fails after it shows what was asked for.
      const read = await readIn(session);
      return read.ok ? read : { ok: true as const, facts: limits.facts, host: { ...limits.host, ...wanted } };
    }).finally(() => setApplying(false));
    if (result.ok) {
      setLimits({ facts: result.facts, host: result.host });
      setApplied(true);
      return;
    }
    if (result.field === 'cpus' || result.field === 'memoryMiB') throw new InlineRefusal(result.message, result.field);
    setFailure({ reason: result.message, ...(result.detail && { detail: result.detail }) });
    // Said below the group with its detail, not twice.
    throw new InlineRefusal('');
  }

  const { host, facts } = limits ?? {};
  const lower = asking && host && (host.memoryMiB === undefined || asking.wanted.memoryMiB < host.memoryMiB);
  return <div className="pf-settings-host-resources" role="group" aria-label={resourcesCopy.title}>
    <h4>{resourcesCopy.title}</h4>
    {error ? <p className="pf-settings-muted">{error}</p> : !host || !facts ? <p role="status">{dialogCopy.pending}</p> : <>
      <p>{host.cpus === undefined || host.memoryMiB === undefined ? resourcesCopy.unlimited
        : resourcesCopy.remote(host.cpus, memoryText(host.memoryMiB), facts.cpus, memoryText(facts.memoryMiB))}</p>
      <InlineGroup<LimitDraft> key={round} label={resourcesCopy.limits} hint={resourcesCopy.applyHint} onSave={draft => apply(draft)}
        values={{ cpus: limitText(host.cpus), memoryMiB: limitText(host.memoryMiB) }}>
        <GroupField name="cpus" label={resourcesCopy.cpus} layout="row" inputMode="numeric" placeholder={resourcesCopy.placeholder}
          validate={value => resourceIssue({ cpus: parseLimit(value) }, facts)?.message} />
        <GroupField name="memoryMiB" label={resourcesCopy.memory} layout="row" inputMode="numeric" placeholder={resourcesCopy.placeholder}
          validate={value => resourceIssue({ memoryMiB: parseLimit(value) }, facts)?.message} />
        {/* Inside the group: 「复制详情」 keeps the focus there, so the change stays for another Enter. */}
        <FailureReason failure={failure} className="pf-settings-host-resources-failure" alert />
      </InlineGroup>
    </>}
    {applying && <p className="pf-settings-muted" role="status">{resourcesCopy.applying}</p>}
    {applied && <small className="pf-settings-muted" role="status">{resourcesCopy.applied}</small>}
    {asking && <ConfirmDialog title={resourcesCopy.applyTitle} confirmLabel={resourcesCopy.apply} danger={lower}
      message={<div className="pf-settings-host-resources-ask">
        <p>{resourcesCopy.applyBody(asking.wanted.cpus, memoryText(asking.wanted.memoryMiB))}</p>
        <p>{lower ? resourcesCopy.applyLower(memoryText(asking.wanted.memoryMiB)) : resourcesCopy.applyLive}</p>
      </div>}
      onConfirm={() => asking.answer(true)} onCancel={() => asking.answer(false)} />}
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
  // Each member is probed: an older Mac app (0.3.0 dev builds) lacks some. 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）, with the other probes below.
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

/**
 * 「显示主机密钥」/「复制主机密钥」 on this Mac's own host page (owner 2026-12-02): the password the app signs in with by
 * itself, for signing in from a browser or the Android app. Only through the local bridge, which only this page has (a
 * remote host page and a browser have none). Each asks first; a shown key is masked until asked, and goes away after
 * 60 s and when the page does. The app copies and clears the clipboard itself (main/local-host-key.ts). Never logged.
 */
function LocalHostKey() {
  const bridge = localBridge();
  const [asking, setAsking] = useState<'show' | 'copy'>();
  const [key, setKey] = useState('');
  const [unmasked, setUnmasked] = useState(false);
  const [copied, setCopied] = useState(0);
  const [error, setError] = useState('');
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hide = useCallback(() => {
    clearTimeout(hideTimer.current);
    setKey('');
    setUnmasked(false);
    setCopied(0);
  }, []);
  // Leaving the page: another settings page or closing settings unmounts this; switching hosts or windows hides it.
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') hide(); };
    document.addEventListener('visibilitychange', hidden);
    return () => { document.removeEventListener('visibilitychange', hidden); clearTimeout(hideTimer.current); };
  }, [hide]);
  // Each member is probed: an older Mac app lacks them.
  if (typeof bridge?.hostKey !== 'function') return null;
  const canCopy = typeof bridge.copyHostKey === 'function';
  const seconds = LOCAL_HOST_KEY_CLEAR_SECONDS;

  async function show() {
    setError('');
    try {
      const value = await bridge!.hostKey!();
      clearTimeout(hideTimer.current);
      setKey(value);
      setUnmasked(false);
      hideTimer.current = setTimeout(hide, seconds * 1000);
    } catch (failure) { setError(bridgeFailure(failure).message); }
  }

  async function copyKey() {
    setError('');
    try {
      const answer = await bridge!.copyHostKey!();
      setCopied(answer?.clearAfterSeconds ?? seconds);
    } catch (failure) { setError(bridgeFailure(failure).message); }
  }

  async function confirm() {
    const action = asking;
    setAsking(undefined);
    if (action === 'show') await show();
    else if (action === 'copy') await copyKey();
  }

  return <div className="pf-settings-host-key" role="group" aria-label={keyCopy.title}>
    {key ? <div className="pf-settings-host-key-row">
      <input className="pf-inline-input pf-settings-host-key-value" type={unmasked ? 'text' : 'password'} readOnly value={key}
        aria-label={keyCopy.field} spellCheck={false} autoComplete="off" />
      <Button size="small" aria-pressed={unmasked} onClick={() => setUnmasked(!unmasked)}>{unmasked ? keyCopy.mask : keyCopy.unmask}</Button>
      {canCopy && <Button size="small" onClick={() => void copyKey()}>{keyCopy.copyShort}</Button>}
      <Button size="small" onClick={hide}>{keyCopy.close}</Button>
    </div> : <div className="pf-settings-host-key-row">
      <Button onClick={() => setAsking('show')}>{keyCopy.show}</Button>
      {canCopy && <Button onClick={() => setAsking('copy')}>{keyCopy.copy}</Button>}
    </div>}
    <small className="pf-settings-muted">{key ? keyCopy.autoHide(seconds) : keyCopy.note}</small>
    {copied > 0 && <small className="pf-settings-host-key-copied" role="status">{keyCopy.copied(copied)}</small>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {asking && <ConfirmDialog title={asking === 'show' ? keyCopy.askShow : keyCopy.askCopy}
      confirmLabel={asking === 'show' ? keyCopy.confirmShow : keyCopy.confirmCopy}
      message={<div className="pf-settings-host-key-ask">
        {keyCopy.body.map(line => <p key={line}>{line}</p>)}
        <p>{asking === 'show' ? keyCopy.showHint(seconds) : keyCopy.copyHint(seconds)}</p>
      </div>}
      onConfirm={() => void confirm()} onCancel={() => setAsking(undefined)} />}
  </div>;
}

/** Each Harness's install state on the current host, as the Harness page reads it. */
function WorkstationHarnesses({ setup }: { setup: SettingsViewProps['harnessSetup'] }) {
  return <section className="pf-settings-group" aria-label="Harness">
    <SectionHead title="Harness" />
    <dl className="pf-settings-info">{harnesses.map(harness => {
      const { state, updating, version } = installationState(setup, harness);
      const tone = updating ? undefined : state === 'ready' ? 'green' : state === 'failed' ? 'red' : state === 'missing' ? 'amber' : undefined;
      return <Fragment key={harness}>
        <dt>{harnessLabel(harness)}</dt>
        <dd><span className="pf-settings-badge" data-tone={tone}>{updating ? '更新中…' : state ? installationLabels[state] : setup?.loading ? '正在检查…' : '未知'}
          {state === 'ready' && version ? ` · ${version}` : ''}</span></dd>
      </Fragment>;
    })}</dl>
    {setup?.readError && <ErrorDetail className="pf-settings-error" detail={setup.readError}>无法检查 Harness 安装状态，请刷新配置。</ErrorDetail>}
  </section>;
}
