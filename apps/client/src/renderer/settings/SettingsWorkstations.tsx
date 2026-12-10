import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Ref } from 'react';
import type { ListFailure } from '../../shared/contract.ts';
import type {
  ClientWorkstation, ExistingHost, HostFacts, SshResult, SshTarget, WorkstationChange, WorkstationResult, WorkstationStatus,
} from '../../shared/client-app-bridge.ts';
import type {
  LocalExportPhase, LocalHostMode, LocalHostModeChange, LocalHostModeState, LocalResourceLimits, LocalResources,
} from '../../shared/local-workstation-bridge.ts';
import { LOCAL_HOST_KEY_CLEAR_SECONDS, LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { memoryText, WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { defaultResources, keyIssue, nameIssue, parseLimit, parseOrigin, reinstallCommand, resourceIssue } from '../../shared/workstation-install.ts';
import type { ResourceLimits } from '../../shared/workstation-install.ts';
import { bridgeFailure, clientApp, remoteInstallBridge, settle, settleRemote, useClientWorkstations } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { formatBytes } from '../format.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { phoneShell, usePhone } from '../mobile-shell.ts';
import { ConfirmActionDialog, ConfirmDialog, toast, useConfirmAction } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { GroupField, GroupSecret, InlineField, InlineGroup, InlineRadio, InlineRefusal, InlineSwitch, useInlineGroup } from './inline.tsx';
import { HostImageStatus, hostImageHelp, HostImageValue, useHostImage, useImageJob } from './SettingsHostImage.tsx';
import { SettingsVersionPopover } from './SettingsVersionPopover.tsx';
import { SettingsHostUpdateChannel } from './SettingsHostUpdateChannel.tsx';
import { HostCapacity } from './SettingsCapacity.tsx';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from './types.ts';
import { Button, DangerZone, Empty, Help, Icon, PageHead, PageTabs, ReadState, Row, Section, StatusBadge, usePageTab, useSettingsAction } from './ui.tsx';
import type { PageTab } from './ui.tsx';

const { settings: copy, dialog: dialogCopy, menu, export: exportCopy, resources: resourcesCopy, hostKey: keyCopy, err } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, 'green' | 'red' | 'amber' | undefined>;
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/**
 * 设置 › 主机 › 此主机 (owner Q3): the host this window shows, top to bottom — this Mac's record of it (a remote host in
 * the Mac app: its name, address and key in place), its two layers' versions with a pointer to Harness (S4), its
 * limits, its network on this Mac, a new Docker host's install directories, this Mac's own host's data export and key,
 * a browser's 「退出此浏览器」, and 「从这台 Mac 移除」 last. `target` `{ host, focus: 'key' }` (the shown host refused its
 * saved key) puts the caret in its key field; `{ section: 'image' }` (the rail's 「需要先更新镜像」) lands on the image row,
 * `{ section: 'resources' }` (主机资源's 「去设置」) on the 资源与安装 tab.
 * `target.host` naming another of this Mac's hosts (the host menu's 「管理…」, a refused key on opening it; owner 12-06,
 * polyforge#314, in place of dev.30's page 这台 Mac 保存的主机) shows that host's own page here (HostDetail), with
 * 「返回此主机」: what a host that does not open needs (its key, its certificate, its limits, its removal).
 */
/**
 * A host's page in tabs on a desktop's Mac app (owner 12-05): how it is reached (its record, network, sign-in and
 * removal), what it runs on (its versions, resources and install parameters), the data this Mac keeps of it (export,
 * its local key). A tab with nothing in it is left out; a page with one tab left, a browser's or a phone's page shows
 * every section in one run.
 */
const hostTabs = [
  { id: 'connection', label: '连接' }, { id: 'install', label: '资源与安装', sections: ['image', 'resources', 'capacity'] }, { id: 'data', label: '数据' },
] as const satisfies readonly PageTab<string>[];
type HostTab = typeof hostTabs[number]['id'];

/** The tabs a host's page shows: those with something in them, on a desktop's Mac app; none (one run) otherwise. */
function useHostTabs(filled: Record<HostTab, boolean>, mac: boolean, section?: string) {
  const [tab, setTab] = usePageTab<HostTab>(hostTabs, section);
  const phone = usePhone();
  const tabs = hostTabs.filter(item => filled[item.id]);
  const tabbed = mac && !phone && tabs.length > 1;
  const shown = tabs.some(item => item.id === tab) ? tab : tabs[0]?.id;
  return {
    tabs: tabbed && <PageTabs label="主机页签" tabs={tabs} value={shown ?? 'connection'} onChange={setTab} />,
    hidden: (id: HostTab) => tabbed && shown !== id,
    /** Shows a tab now (a field on it about to take the focus). */
    show: (id: HostTab) => flushSync(() => setTab(id)),
  };
}

export function SettingsWorkstations({ props, target = {}, navigate }: { props: SettingsViewProps; target?: SettingsTarget; navigate?: Navigate }) {
  const hosts = useClientWorkstations();
  // Another saved host this page shows in place of 此主机 (`target.host`), until 「返回此主机」 or its removal.
  const [other, setOther] = useState(target.host);
  const detail = hosts?.rows?.find(row => row.id === other && !row.current);
  if (hosts && detail) return <HostDetail key={detail.id} row={detail} hosts={hosts} askKey={target.focus === 'key' && target.host === detail.id}
    onBack={() => setOther(undefined)} />;
  return <ShownHost props={props} target={target} navigate={navigate} hosts={hosts} />;
}

/** 此主机 itself: the host this window shows. */
function ShownHost({ props, target, navigate, hosts }: {
  props: SettingsViewProps; target: SettingsTarget; navigate?: Navigate; hosts: ClientHosts | undefined;
}) {
  const currentEdit = useRef<HTMLDivElement>(null);
  const { workstation } = props;
  const connected = Boolean(workstation?.connected);
  const shown = hosts?.current;
  const local = Boolean(shown?.local ?? workstation?.local ?? workstation?.address === LOCAL_ORIGIN);
  const image = useHostImage(connected);
  const imageJob = useImageJob(shown);
  const imageButton = useRef<HTMLButtonElement>(null);
  const editable = shown && !shown.local ? shown : undefined;
  const refreshing = useSettingsAction();
  // 「需要先更新镜像」 on the rail's version popover opens this page at the image row, its check focused.
  useEffect(() => {
    if (target.section !== 'image') return;
    imageButton.current?.focus({ preventScroll: true });
  }, [target.section, connected]);
  useEffect(() => {
    if (editable && target.focus === 'key' && target.host === editable.id) focusKey(currentEdit.current);
  }, [editable?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const exporting = local && Boolean(workstation);
  const parts = useHostTabs({ connection: Boolean(workstation), install: Boolean(workstation), data: exporting }, Boolean(hosts), target.section);

  return <>
    <PageHead title={copy.nav} badge={workstation ? { label: connected ? copy.connected : copy.disconnected, tone: connected ? 'green' : undefined }
      : undefined} />
    {!workstation && <Empty>{copy.notConnected}</Empty>}
    {parts.tabs}
    <div role="tabpanel" hidden={parts.hidden('connection')}>
    {editable && hosts ? <Section title={copy.record} scope="device">
      <HostConnection ref={currentEdit} row={editable} hosts={hosts} />
    </Section> : workstation && <Section title={copy.record}>
      <Row label={copy.name}>{shown?.name ?? workstation.name}</Row>
      <Row label={copy.address}><code>{workstation.address}</code></Row>
    </Section>}
    {editable && hosts && <HostNetwork row={editable} hosts={hosts} />}
    {editable && hosts?.removeCurrent && <RemoveCurrent row={editable} remove={hosts.removeCurrent} />}
    </div>
    <div role="tabpanel" hidden={parts.hidden('install')}>
    {workstation && <Section id="image" title={copy.versions} scope="host" actions={connected && <Button size="small" icon={<Icon name="refresh" />}
      disabled={refreshing.pending} onClick={() => void refreshing.run(async () => {
        image.reload();
        await props.onRefreshSettings?.();
      })}>刷新</Button>}>
      {/* Two layers (owner 2026-12-03): the image, with its own check; the Bundle, the rail's version. */}
      <Row label={copy.version} help={hostImageHelp(image, local)}>
        <span className="pf-settings-version" id="pf-settings-host-image">
          {connected ? <HostImageValue state={image} local={local} buttonRef={imageButton} /> : <code>{WORKSTATION_COPY.image.unknown}</code>}
        </span>
      </Row>
      {/* The image upgrade job stays visible while the host restarts (disconnected) and after it. */}
      {(connected || imageJob.job) && <HostImageStatus state={image} row={shown} job={imageJob} />}
      <Row label={copy.bundleVersion}>
        <span className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code>
          {connected && <SettingsVersionPopover bundleVersion={props.bundleVersion} bundlePreviousVersion={props.bundlePreviousVersion}
            loading={Boolean(props.settingsLoading)} onCheck={props.checkComponents} onOpenImage={() => {
              imageButton.current?.closest('.pf-settings-row')?.scrollIntoView({ block: 'center' });
              imageButton.current?.focus({ preventScroll: true });
            }} />}</span>
      </Row>
      {connected && <SettingsHostUpdateChannel />}
      {navigate && <Row label={copy.harness} help={copy.harnessHelp}>
        <Button size="small" icon={<Icon name="arrow" />} onClick={() => navigate('models')}>{copy.toHarness}</Button>
      </Row>}
      {refreshing.error && <ErrorDetail className="pf-settings-error" detail={refreshing.detail}>{refreshing.error}</ErrorDetail>}
    </Section>}
    {shown && !shown.local && <RemoteResourcesRow row={shown} />}
    {local && workstation && <LocalHostModeRow hosts={hosts} />}
    {local && workstation && <LocalResourcesRow hosts={hosts} />}
    {workstation && <HostCapacity props={props} />}
    {shown?.install && hosts && <InstallParameters row={shown} hosts={hosts} />}
    </div>
    <div role="tabpanel" hidden={parts.hidden('data')}>
    {exporting && <><ExportData /><LocalHostKey /></>}
    </div>
    {/* A Mac app without the host bridge (0.3.0 dev builds). 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）. */}
    {!hosts && clientApp() && <p className="pf-settings-muted pf-settings-host-old">{copy.oldApp}</p>}
    {/* A phone app signs in itself (owner Q1): its page has no 「退出此浏览器」. A browser has no tabs: it stays last. */}
    {connected && props.onSignOut && !phoneShell() && <SignOut onSignOut={props.onSignOut} />}
  </>;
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
    <InlineField label={copy.name} value={row.name} placeholder={dialogCopy.namePlaceholder} maxLength={120}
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

/**
 * Another saved host, on 此主机 in its place (the host menu's 「管理…」): its name, address and key in place, its limits
 * and network, 「打开主机」 at its title, and 「从这台 Mac 移除」 in the page's 危险操作 (K3), asked first (design
 * workstation.js:62-64); 「返回此主机」 above, and after its removal, shows 此主机 again.
 */
function HostDetail({ row, hosts, askKey, onBack }: { row: ClientWorkstation; hosts: ClientHosts; askKey: boolean; onBack: () => void }) {
  const [error, setError] = useState('');
  // A remote host's tabs: how it is reached, what it runs on (this Mac keeps no data of it: no 数据).
  const parts = useHostTabs({ connection: true, install: !row.local, data: false }, true);
  const removing = useConfirmAction();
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
    if (result.code !== 'key-rejected') return;
    parts.show('connection');
    focusKey(edit.current);
  }

  async function remove() {
    const result = await settle(() => hosts.bridge.remove(row.id));
    if (!result.ok) throw new Error(result.message);
    onBack();
  }

  return <section aria-label={row.name}>
    <Button kind="plain" size="small" icon={<Icon name="back" />} className="pf-settings-host-back" onClick={onBack}>{copy.back}</Button>
    <div ref={heading}><PageHead object title={row.name} badge={{ label: copy.status[row.status], tone: statusTones[row.status] }}
      description={row.local ? menu.localHint : undefined}
      actions={<Button kind="primary" icon={<Icon name="arrow" />} disabled={Boolean(hosts.opening) || removing.busy} onClick={() => void open()}>
        {hosts.opening?.id === row.id ? menu.opening(row.name) : copy.open}</Button>} /></div>
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {parts.tabs}
    <div role="tabpanel" hidden={parts.hidden('connection')}>
    {row.local ? <Section title={copy.record}><Row label={copy.address}><code>{row.origin}</code></Row></Section>
      : <Section title={copy.record} scope="device"><HostConnection ref={edit} row={row} hosts={hosts} onSaved={() => setError('')} /></Section>}
    {!row.local && <HostNetwork row={row} hosts={hosts} />}
    {!row.local && <DangerZone>
      <Row label={copy.remove} help={copy.removeHelp}>
        <Button size="small" disabled={removing.busy} onClick={() => removing.ask(true)}>{copy.remove}</Button>
      </Row>
    </DangerZone>}
    </div>
    <div role="tabpanel" hidden={parts.hidden('install')}>
    {!row.local && <RemoteResourcesRow row={row} />}
    </div>
    <ConfirmActionDialog action={removing} title={copy.removeTitle(row.name)} points={copy.removeBody} confirmLabel={copy.removeConfirm}
      onConfirm={remove} result={copy.removed(row.name)} />
  </section>;
}

/**
 * 「从这台 Mac 移除」 for the shown remote host, in 此主机's 危险操作 (owner 2026-12-02, K4): after a confirmation that
 * says only this Mac's record goes, the window switches to 本机 first and the app deletes the record then
 * (ClientWorkstations.removeCurrent); the page closes with it. A failed switch deletes nothing and says why in the
 * dialog (CU8). Only where useClientWorkstations offers it: a remote host shown in a Mac app that has removeCurrent and
 * 本机. A browser saves no host record (it is the host's own page; 「退出此浏览器」 drops its login), so it has none.
 */
function RemoveCurrent({ row, remove }: { row: ClientWorkstation; remove: () => Promise<WorkstationResult | undefined> }) {
  const asking = useConfirmAction();

  async function confirm() {
    const result = await remove();
    // Done: the window shows 本机 and this page closes. Undefined: another switch from this page runs.
    if (!result) throw new Error(WORKSTATION_COPY.fail.switching);
    if (!result.ok) throw new Error(result.message);
  }

  return <DangerZone>
    <Row label={copy.remove} help={asking.busy ? copy.removingCurrent : copy.removeHelp}>
      <Button size="small" disabled={asking.busy} aria-busy={asking.busy || undefined} onClick={() => asking.ask(true)}>{copy.remove}</Button>
    </Row>
    <ConfirmActionDialog action={asking} title={copy.removeTitle(row.name)} points={copy.removeCurrentBody} confirmLabel={copy.removeConfirm}
      onConfirm={confirm} result={copy.removed(row.name)} />
  </DangerZone>;
}

/**
 * A browser's 「退出此浏览器」 (K7, K10), in a section of its own at the page's end: it drops this browser's login to the
 * host after a confirmation. App gives onSignOut to a browser only.
 */
function SignOut({ onSignOut }: { onSignOut: () => void | Promise<void> }) {
  const asking = useConfirmAction();
  return <Section title={copy.signIn} scope="device">
    <Row label={copy.signOutLabel} help={copy.signOutHelp}>
      <Button size="small" disabled={asking.busy} onClick={() => asking.ask(true)}>{copy.signOut}</Button>
    </Row>
    <ConfirmActionDialog action={asking} title={copy.signOutTitle} points={[copy.signOutBody]} confirmLabel={copy.signOutConfirm}
      onConfirm={() => onSignOut()} />
  </Section>;
}

/** A new Docker host's install directories on the server, and its install command again with the key asked for at the prompt. */
function InstallParameters({ row, hosts }: { row: ClientWorkstation; hosts: ClientHosts }) {
  const [copied, setCopied] = useState('');
  const install = row.install!;
  const command = hosts.installer ? reinstallCommand({ ...install, installer: hosts.installer }) : undefined;
  return <Section title={copy.installParams} scope="device">
    <Row label={dialogCopy.dataDir}><code>{install.dataDir}</code></Row>
    <Row label={dialogCopy.workspaceDir}><code>{install.workspaceDir}</code></Row>
    {command?.ok && <Row label={dialogCopy.command} help={<span role="status">{copied || copy.reinstallHint}</span>}>
      <Button size="small" onClick={() => copyText(command.command)
        .then(() => setCopied(copy.reinstallCopied), () => setCopied(dialogCopy.copyFailed))}>{copy.reinstall}</Button>
    </Row>}
  </Section>;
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

  return <Section title={copy.network} scope="device">
    <InlineSwitch label={copy.proxy} description={copy.proxyHint} checked={row.proxy === 'direct'} onChange={setDirect} />
    {https && <Row label={copy.certificate} className="pf-settings-row-stacked" error={error} help={<span role="status">{fetching ? copy.caRefetching : note}</span>}>
      <span>{row.ca ? copy.caTrusted(row.ca.fingerprint) : copy.caMissing}</span>
      {target && <Button size="small" disabled={fetching} aria-busy={fetching || undefined} onClick={() => void refetch()}>{copy.caRefetch}</Button>}
    </Row>}
  </Section>;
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
  return <Section title={resourcesCopy.title} scope="host">
    {error || !host || !facts ? <ReadState loading={!error} error={error} what={resourcesCopy.title} /> : <>
      <Row label={resourcesCopy.now}>{host.cpus === undefined || host.memoryMiB === undefined ? resourcesCopy.unlimited
        : resourcesCopy.remote(host.cpus, memoryText(host.memoryMiB), facts.cpus, memoryText(facts.memoryMiB))}</Row>
      <InlineGroup<LimitDraft> key={round} label={resourcesCopy.limits} hint={resourcesCopy.applyHint} onSave={draft => apply(draft)}
        values={{ cpus: limitText(host.cpus), memoryMiB: limitText(host.memoryMiB) }}>
        <GroupField name="cpus" label={resourcesCopy.cpus} layout="row" inputMode="numeric" placeholder={resourcesCopy.placeholder}
          validate={value => resourceIssue({ cpus: parseLimit(value) }, facts)?.message} />
        <GroupField name="memoryMiB" label={resourcesCopy.memory} layout="row" inputMode="numeric" placeholder={resourcesCopy.placeholder}
          validate={value => resourceIssue({ memoryMiB: parseLimit(value) }, facts)?.message} />
        {/* Inside the group: 「详情」 keeps the focus there, so the change stays for another Enter. */}
        {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
      </InlineGroup>
    </>}
    {applying && <Help><span role="status">{resourcesCopy.applying}</span></Help>}
    {applied && <Help><span role="status">{resourcesCopy.applied}</span></Help>}
    {asking && <ConfirmDialog title={resourcesCopy.applyTitle} confirmLabel={resourcesCopy.apply} danger={lower}
      message={<div className="pf-settings-host-resources-ask">
        <p>{resourcesCopy.applyBody(asking.wanted.cpus, memoryText(asking.wanted.memoryMiB))}</p>
        <p>{lower ? resourcesCopy.applyLower(memoryText(asking.wanted.memoryMiB)) : resourcesCopy.applyLive}</p>
      </div>}
      onConfirm={() => asking.answer(true)} onCancel={() => asking.answer(false)} />}
  </Section>;
}

/**
 * This Mac's Kiri limits (plan-ssh §7.1): what the next start uses, edited in place (both fields blank: the defaults,
 * as a remote host's blank fields are; BH18), and what the VM runs with when it differs. A saved change asks before
 * 「重启本机」 (sessions and terminals stop: its confirm key is red, K5); 「稍后」 only saves it, and 「尚未生效」 says so.
 * A restart that works reloads this page, so its promise may never settle here.
 */
function LocalResourcesRow({ hosts }: { hosts?: ClientHosts }) {
  const bridge = localBridge();
  const [state, setState] = useState<LocalResources>();
  const [error, setError] = useState('');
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

  const local = hosts?.rows?.find(row => row.local);
  const wanted = state && (state.saved ?? state.defaults);
  const adjustable = typeof bridge?.setResources === 'function';
  return <Section title={resourcesCopy.title} scope="device">
    {state && wanted && <>
      <Row label={resourcesCopy.now} help={state.engine === 'other' ? resourcesCopy.userKiri : !state.applied && state.effective
        ? resourcesCopy.effective(state.effective.cpus, memoryText(state.effective.memoryMiB)) : undefined}>
        {resourcesCopy.localNow(wanted.cpus, memoryText(wanted.memoryMiB), state.machine.cpus, memoryText(state.machine.memoryMiB))}
        {!state.applied && !state.effective && <StatusBadge label={resourcesCopy.notApplied} tone="amber" />}
      </Row>
      {adjustable && <LocalLimits state={state} wanted={wanted} onSave={restarting ? undefined : store} />}
    </>}
    {restarting && <Help><span role="status">{resourcesCopy.restarting}</span></Help>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {stopped && local && <div><Button size="small" disabled={Boolean(hosts?.opening)}
      onClick={() => void hosts?.open(local).then(result => { if (result && !result.ok) setError(result.message); })}>{copy.open}</Button></div>}
    {asking && <ConfirmDialog title={resourcesCopy.restartTitle} message={resourcesCopy.restartBody} confirmLabel={resourcesCopy.restart} danger
      cancelLabel={resourcesCopy.later} onCancel={() => setAsking(false)} onConfirm={() => void restart()} />}
  </Section>;
}

const modeCopy = WORKSTATION_COPY.hostMode;
const modeChoices = [{ value: 'foreground', label: modeCopy.foreground }, { value: 'background', label: modeCopy.background }];

/**
 * 「运行方式」 on this Mac's own host page: 前台（默认） or 后台持续运行, saved for the next start, and with the background mode
 * whether Polyforge opens at login (applies at once). A saved mode other than the one the running host started with says
 * 尚未生效 beside 「立即重启」, which asks first (sessions and terminals stop: its key is red) and restarts only the
 * container; a restart that works reloads this page, so its promise may never settle here.
 */
function LocalHostModeRow({ hosts }: { hosts?: ClientHosts }) {
  const bridge = localBridge();
  const [state, setState] = useState<LocalHostModeState>();
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [stopped, setStopped] = useState(false);
  // An older Mac app has none of these.
  const supported = typeof bridge?.hostMode === 'function' && typeof bridge.setHostMode === 'function';
  const load = useCallback(() => {
    bridge?.hostMode?.().then(setState, failure => setError(bridgeFailure(failure).message));
  }, [bridge]);
  useEffect(() => { if (supported) load(); }, [supported, load]);
  if (!supported || (!state && !error)) return null;

  /** Saves the change; a new mode for a running host then asks to restart it. */
  async function save(change: LocalHostModeChange) {
    const result = await bridge!.setHostMode!(change).catch(failure => ({ ok: false as const, message: bridgeFailure(failure).message }));
    if (!result.ok) throw new Error(result.message);
    const askNow = !!state?.effective && change.mode !== state.saved && change.mode !== state.effective;
    setState(current => current && { ...current, saved: change.mode, openAtLogin: change.openAtLogin });
    load();
    if (askNow) setAsking(true);
  }

  async function restart() {
    if (!bridge?.restartForMode) return;
    setAsking(false);
    setRestarting(true);
    setError('');
    const result = await bridge.restartForMode().catch(failure => ({ ok: false as const, message: bridgeFailure(failure).message }));
    // Done: the app signs in again and reloads this page; until then it says it is restarting.
    if (result.ok) return;
    setRestarting(false);
    setError(result.message);
    setStopped(true);
    load();
  }

  const local = hosts?.rows?.find(row => row.local);
  const pending = !!state?.effective && state.saved !== state.effective;
  return <Section title={modeCopy.title} scope="device">
    {state && <>
      <InlineRadio label={modeCopy.title} className="pf-settings-row" value={state.saved} options={modeChoices} disabled={restarting}
        description={state.saved === 'background' ? modeCopy.backgroundHelp : modeCopy.foregroundHelp}
        onChange={value => save({ mode: value as LocalHostMode, openAtLogin: value === 'background' && state.openAtLogin })} />
      {state.saved === 'background' && <InlineSwitch label={modeCopy.openAtLogin} checked={state.openAtLogin} disabled={restarting}
        description={state.loginApproval ? modeCopy.loginApproval : undefined}
        onChange={checked => save({ mode: 'background', openAtLogin: checked })} />}
      <Help>{modeCopy.restartNote}</Help>
      {pending && !restarting && <div className="pf-settings-host-mode-pending">
        <StatusBadge label={modeCopy.notApplied} tone="amber" />
        {typeof bridge?.restartForMode === 'function' && <Button size="small" onClick={() => setAsking(true)}>{modeCopy.restart}</Button>}
      </div>}
      {state.saved === 'background' && <Help>{modeCopy.limits}{modeCopy.sleep}</Help>}
    </>}
    {restarting && <Help><span role="status">{modeCopy.restarting}</span></Help>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {stopped && local && <div><Button size="small" disabled={Boolean(hosts?.opening)}
      onClick={() => void hosts?.open(local).then(result => { if (result && !result.ok) setError(result.message); })}>{copy.open}</Button></div>}
    {asking && <ConfirmDialog title={modeCopy.restartTitle} message={modeCopy.restartBody} confirmLabel={modeCopy.restart} danger
      cancelLabel={modeCopy.later} onCancel={() => setAsking(false)} onConfirm={() => void restart()} />}
  </Section>;
}

/** This Mac's CPUs and memory, saved together within the bridge's range; a blank field is its default (70 %), both blank the defaults. */
function LocalLimits({ state, wanted, onSave }: {
  state: LocalResources; wanted: LocalResourceLimits; onSave?: (limits: LocalResourceLimits | null) => Promise<void>;
}) {
  const { defaults } = state;
  const max = { cpus: state.range.cpus.max, memoryMiB: state.range.memoryMiB.max };
  return <InlineGroup<{ cpus: string; memoryMiB: string }> label={resourcesCopy.limits} values={{ cpus: String(wanted.cpus), memoryMiB: String(wanted.memoryMiB) }}
    onSave={onSave && (draft => onSave(!draft.cpus && !draft.memoryMiB ? null
      : { cpus: parseLimit(draft.cpus) ?? defaults.cpus, memoryMiB: parseLimit(draft.memoryMiB) ?? defaults.memoryMiB }))}>
    <GroupField name="cpus" label={resourcesCopy.cpus} layout="row" inputMode="numeric" placeholder={String(defaults.cpus)}
      validate={value => resourceIssue({ cpus: parseLimit(value) ?? defaults.cpus }, max)?.message} />
    <GroupField name="memoryMiB" label={resourcesCopy.memory} layout="row" inputMode="numeric" placeholder={String(defaults.memoryMiB)}
      validate={value => resourceIssue({ memoryMiB: parseLimit(value) ?? defaults.memoryMiB }, max)?.message} />
  </InlineGroup>;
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
        const done = exportCopy.done(result.file, formatBytes(result.bytes));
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

  return <Section title={exportCopy.title} scope="device">
    <Row label={exportCopy.action} help={exportCopy.note} error={error}>
      <Button size="small" icon={<Icon name="download" />} disabled={Boolean(phase)} aria-busy={Boolean(phase) || undefined}
        onClick={() => void run()}>{exportCopy.action}</Button>
    </Row>
    {phase && <Help><span role="status">{exportCopy.phase[phase]}</span></Help>}
    {!phase && exported && <div className="pf-settings-host-export-row pf-settings-host-exported">
      <small>{exported}</small>
      {typeof bridge.revealExport === 'function' && <Button size="small" onClick={() => void reveal()}>{exportCopy.reveal}</Button>}
    </div>}
  </Section>;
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

  return <Section title={keyCopy.title} className="pf-settings-host-key">
    {key ? <div className="pf-settings-host-key-row">
      <input className="pf-inline-input pf-settings-host-key-value" type={unmasked ? 'text' : 'password'} readOnly value={key}
        aria-label={keyCopy.field} spellCheck={false} autoComplete="off" />
      <Button size="small" aria-pressed={unmasked} onClick={() => setUnmasked(!unmasked)}>{unmasked ? keyCopy.mask : keyCopy.unmask}</Button>
      {canCopy && <Button size="small" onClick={() => void copyKey()}>{keyCopy.copyShort}</Button>}
      <Button size="small" onClick={hide}>{keyCopy.close}</Button>
    </div> : <div className="pf-settings-host-key-row">
      <Button size="small" onClick={() => setAsking('show')}>{keyCopy.show}</Button>
      {canCopy && <Button size="small" onClick={() => setAsking('copy')}>{keyCopy.copy}</Button>}
    </div>}
    <Help>{key ? keyCopy.autoHide(seconds) : keyCopy.note}</Help>
    {copied > 0 && <small className="pf-settings-host-key-copied" role="status">{keyCopy.copied(copied)}</small>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {asking && <ConfirmDialog title={asking === 'show' ? keyCopy.askShow : keyCopy.askCopy}
      confirmLabel={asking === 'show' ? keyCopy.confirmShow : keyCopy.confirmCopy}
      message={<div className="pf-settings-host-key-ask">
        {keyCopy.body.map(line => <p key={line}>{line}</p>)}
        <p>{asking === 'show' ? keyCopy.showHint(seconds) : keyCopy.copyHint(seconds)}</p>
      </div>}
      onConfirm={() => void confirm()} onCancel={() => setAsking(undefined)} />}
  </Section>;
}
