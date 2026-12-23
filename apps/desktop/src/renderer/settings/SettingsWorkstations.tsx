import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Ref } from 'react';
import type { WorkstationStatus } from '@polyforge/ui/kit/browser';
import type { ClientWorkstation, WorkstationChange } from '../../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { keyIssue, nameIssue, parseOrigin } from '../../shared/workstation-install.ts';
import { clientApp, nativeSetupSsh, remoteInstallBridge, settle, useClientWorkstations } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { phoneShell, usePhone } from '@polyforge/ui/kit/browser';
import { ActionFeedback, ConfirmActionDialog, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import { ErrorDetail } from '@polyforge/ui/kit/components';
import { RepinHostPanel } from './SshLoginPanel.tsx';
import { GroupField, GroupSecret, InlineField, InlineGroup, InlineRefusal, InlineSwitch, useInlineGroup } from '@polyforge/ui/kit/components';
import { HostCapacity } from '@polyforge/ui/settings/capacity';
import { DefaultChainSection } from '@polyforge/ui/settings/models';
import { HostAdvanced } from '../pages/ConfigSections.tsx';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';import { Button, Empty, Icon, PageBody, PageHead, PageTabs, ScopeTag, SettingBlock, SettingRow, SettingsSection, StatusBadge, usePageTab } from '@polyforge/ui/kit/components';
import type { PageTab } from '@polyforge/ui/kit/components';

const { settings: copy, dialog: dialogCopy, menu, err } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, 'green' | 'red' | 'amber' | undefined>;
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/**
 * 设置 › 主机 › 此主机: the host this window shows, top to bottom — this Mac's record of it (a remote host in the Mac
 * app: its name, address and key in place), its version with a pointer to Harness, its capacity, its network on this
 * Mac, and a browser's 「退出此浏览器」. `target` `{ host, focus: 'key' }` (the shown host refused its saved key) puts the
 * caret in its key field.
 * `target.host` naming another of this Mac's hosts (the host menu's 「管理…」, a refused key on opening it) shows that host's own page here (HostDetail), with
 * 「返回此主机」: what a host that does not open needs (its key, its certificate, its limits, its removal).
 */
/**
 * A host's page in tabs on a desktop's Mac app: how it is reached (its record, network, sign-in and removal) and what it
 * runs on (its version and capacity). A tab with nothing in it is left out; a page with one tab left, a browser's or a
 * phone's page shows every section in one run.
 */
const hostTabs = [
  { id: 'connection', label: '连接' }, { id: 'install', label: '资源与安装', sections: ['versions', 'capacity', 'default-chain'] },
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
  const editable = shown && !shown.local ? shown : undefined;
  const refreshing = useAction();
  useEffect(() => {
    if (editable && target.focus === 'key' && target.host === editable.id) focusKey(currentEdit.current);
  }, [editable?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const parts = useHostTabs({ connection: Boolean(workstation), install: Boolean(workstation) }, Boolean(hosts), target.section);

  return <PageBody>
    <PageHead title={copy.nav} badge={workstation ? { label: connected ? copy.connected : copy.disconnected, tone: connected ? 'green' : undefined }
      : undefined} />
    {!workstation && <Empty>{copy.notConnected}</Empty>}
    {parts.tabs}
    <div role="tabpanel" hidden={parts.hidden('connection')}>
    {editable && hosts ? <SettingsSection title={copy.record} actions={<ScopeTag scope="device" />}>
      <HostConnection ref={currentEdit} row={editable} hosts={hosts} />
    </SettingsSection> : workstation && <SettingsSection title={copy.record}>
      <SettingRow label={copy.name}>{shown?.name ?? workstation.name}</SettingRow>
      <SettingRow label={copy.address}><code>{workstation.address}</code></SettingRow>
    </SettingsSection>}
    {editable && hosts && <HostNetwork row={editable} hosts={hosts} />}
    </div>
    <div role="tabpanel" hidden={parts.hidden('install')}>
    {workstation && <SettingsSection id="versions" title={copy.versions} actions={connected && <Button size="small" icon={<Icon name="refresh" />}
      busy={refreshing.isBusy('refresh')} onClick={() => void refreshing.run(async () => { await props.onRefreshSettings?.(); }, { key: 'refresh', slow: copy.refreshing })}>刷新</Button>}>
      <SettingRow label={copy.bundleVersion}>
        <span className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code></span>
      </SettingRow>
      {navigate && <SettingRow label={copy.harness} help={copy.harnessHelp}>
        <Button size="small" icon={<Icon name="arrow" />} onClick={() => navigate('models')}>{copy.toHarness}</Button>
      </SettingRow>}
      {(refreshing.slow || refreshing.error) && <SettingBlock><ActionFeedback action={refreshing} at="refresh" />
      {refreshing.error && <ErrorDetail className="pf-settings-error">{refreshing.error}</ErrorDetail>}</SettingBlock>}
    </SettingsSection>}
    {workstation && <HostCapacity props={props} />}
    {workstation && <DefaultChainSection props={props} onOpenConnections={navigate && (() => navigate('models', { section: 'auth' }))} />}
    {workstation && <HostAdvanced defaultOpen={target.section === 'capacity'} />}
    </div>
    {/* A phone app signs in itself (owner Q1): its page has no 「退出此浏览器」. A browser has no tabs: it stays last. */}
    {connected && props.onSignOut && !phoneShell() && <SignOut onSignOut={props.onSignOut} />}
  </PageBody>;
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
    <SettingRow label={copy.name}>
      <InlineField label={copy.name} layout="bare" value={row.name} placeholder={dialogCopy.namePlaceholder} maxLength={120}
        validate={value => nameIssue(value, others.map(other => other.name))?.message} onSave={name => save({ name }, false)} />
    </SettingRow>
    <InlineGroup<Link> label={copy.link} layout="bare" values={{ origin: row.origin, key: '' }} onSave={draft => {
      const parsed = parseOrigin(draft.origin);
      const origin = parsed.ok && parsed.origin !== row.origin ? parsed.origin : undefined;
      return save({ ...(origin && { origin }), ...(draft.key && { key: draft.key }) }, row.current && !origin && Boolean(draft.key));
    }}>
      <SettingRow label={copy.address}>
        <GroupField name="origin" label={copy.address} layout="bare" mono validate={addressProblem} />
        <HttpWarning />
      </SettingRow>
      <SettingRow label={dialogCopy.key}>
        <GroupSecret name="key" label={dialogCopy.key} layout="bare" configured trim={false}
          validate={value => value ? keyIssue(value)?.message : undefined} />
      </SettingRow>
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
  const [repinOpen, setRepinOpen] = useState(false);
  const [repinDone, setRepinDone] = useState(false);
  const opening = useAction();
  const app = clientApp();
  const remote = remoteInstallBridge();
  const native = app?.nativeRemote;
  const ssh = remote ? nativeSetupSsh(remote) : undefined;
  // A remote host's tabs: how it is reached (what it runs on shows on its own page).
  const parts = useHostTabs({ connection: true, install: false }, true);
  const removing = useConfirmAction();
  const heading = useRef<HTMLDivElement>(null);
  const edit = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (askKey) focusKey(edit.current);
    else heading.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function open() {
    setError('');
    await opening.run(async () => {
      const result = await hosts.open(row);
      if (!result || result.ok) return;
      setError(result.message);
      if (result.code !== 'key-rejected') return;
      parts.show('connection');
      focusKey(edit.current);
    }, { key: 'open', slow: copy.opening, handled: true });
  }

  async function remove() {
    const result = await settle(() => hosts.bridge.remove(row.id));
    if (!result.ok) throw new Error(result.message);
    onBack();
  }

  return <PageBody><section aria-label={row.name}>
    <Button kind="plain" size="small" icon={<Icon name="back" />} className="pf-settings-host-back" onClick={onBack}>{copy.back}</Button>
    <div ref={heading}><PageHead object title={row.name} badge={{ label: copy.status[row.status], tone: statusTones[row.status] }}
      description={row.local ? menu.localHint : undefined}
      actions={<Button kind="primary" icon={<Icon name="arrow" />} busy={opening.isBusy('open')} disabled={Boolean(hosts.opening) || removing.busy} onClick={() => void open()}>
        {hosts.opening?.id === row.id ? menu.opening(row.name) : copy.open}</Button>} /></div>
    <ActionFeedback action={opening} at="open" />
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {parts.tabs}
    <div role="tabpanel" hidden={parts.hidden('connection')}>
    {row.local ? <SettingsSection title={copy.record}><SettingRow label={copy.address}><code>{row.origin}</code></SettingRow></SettingsSection>
      : <SettingsSection title={copy.record} actions={<ScopeTag scope="device" />}><HostConnection ref={edit} row={row} hosts={hosts} onSaved={() => setError('')} /></SettingsSection>}
    {!row.local && <HostNetwork row={row} hosts={hosts} />}
    {!row.local && <SettingsSection title={copy.certificate} actions={<ScopeTag scope="device" />}>
      <SettingRow label={copy.certFingerprint}><code>{row.certificate?.fingerprint256 ?? copy.certUnpinned}</code></SettingRow>
      {row.certificate?.validTo && <SettingRow label={copy.certificate}>{copy.certExpiry(row.certificate.validTo)}</SettingRow>}
      <SettingBlock>
        {repinDone && <p role="status">{copy.repinDone}</p>}
        {repinOpen && ssh && native
          ? <RepinHostPanel ssh={ssh} bridge={native} row={{ id: row.id, name: row.name }}
            onClose={() => setRepinOpen(false)}
            onDone={() => { setRepinOpen(false); setRepinDone(true); hosts.refresh(); }} />
          : <div className="desktop-dialog-actions"><Button size="small" disabled={!ssh || !native || !native.action}
            onClick={() => { setRepinDone(false); setRepinOpen(true); }}>{copy.repin}</Button></div>}
      </SettingBlock>
    </SettingsSection>}
    {!row.local && <SettingsSection title="危险操作" className="pf-settings-danger-zone">
      <SettingRow label={copy.remove} help={copy.removeHelp}>
        <Button size="small" disabled={removing.busy} onClick={() => removing.ask(true)}>{copy.remove}</Button>
      </SettingRow>
    </SettingsSection>}
    </div>
    <ConfirmActionDialog action={removing} title={copy.removeTitle(row.name)} points={copy.removeBody} confirmLabel={copy.removeConfirm}
      onConfirm={remove} result={copy.removed(row.name)} />
  </section></PageBody>;
}

/**
 * A browser's 「退出此浏览器」 (K7, K10), in a section of its own at the page's end: it drops this browser's login to the
 * host after a confirmation. App gives onSignOut to a browser only.
 */
function SignOut({ onSignOut }: { onSignOut: () => void | Promise<void> }) {
  const asking = useConfirmAction();
  return <SettingsSection title={copy.signIn} actions={<ScopeTag scope="device" />}>
    <SettingRow label={copy.signOutLabel} help={copy.signOutHelp}>
      <Button size="small" disabled={asking.busy} onClick={() => asking.ask(true)}>{copy.signOut}</Button>
    </SettingRow>
    <ConfirmActionDialog action={asking} title={copy.signOutTitle} points={[copy.signOutBody]} confirmLabel={copy.signOutConfirm}
      onConfirm={() => onSignOut()} />
  </SettingsSection>;
}

/**
 * A remote host's network in the Mac app: 「直连」, which reaches this host without the Mac's system proxy (off: through
 * it, the default), applied at once (the page reconnects). Hidden where the Mac app does not report the proxy mode.
 */
function HostNetwork({ row, hosts }: { row: ClientWorkstation; hosts: ClientHosts }) {
  if (row.local || row.proxy === undefined) return null;

  async function setDirect(direct: boolean) {
    const result = await settle(() => hosts.bridge.update(row.id, { proxy: direct ? 'direct' : 'system' }));
    if (!result.ok) throw new InlineRefusal(result.message);
  }

  return <SettingsSection title={copy.network} actions={<ScopeTag scope="device" />}>
    <SettingRow label={copy.proxy} help={copy.proxyHint}>
      <InlineSwitch label={copy.proxy} layout="bare" checked={row.proxy === 'direct'} onChange={setDirect} />
    </SettingRow>
  </SettingsSection>;
}
