import { useEffect, useRef, useState } from 'react';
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
import { readButlers, saveHandoverThreshold } from '@polyforge/ui/execution';
import { errorText } from '@polyforge/contract';
import { DefaultChainSection } from '@polyforge/ui/settings/models';
import { HostAdvanced } from '../pages/ConfigSections.tsx';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import { Button, Empty, HostTimeoutRows, Icon, ObjectPage, ScopeTag, SettingBlock, SettingRow, SettingsSection, TabPanel, usePageTab } from '@polyforge/ui/kit/components';

const { settings: copy, dialog: dialogCopy, menu, err } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, 'green' | 'red' | 'amber' | undefined>;
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/**
 * 设置 › 主机 › 此主机: the host this window shows, top to bottom — this Mac's record of it (a remote host in the Mac
 * app: its name, address and key in place), its version with a pointer to Harness, its capacity, its network on this
 * Mac, and a browser's 「退出此浏览器」. `target` `{ host, focus: 'key' }` (the shown host refused its saved key) puts the
 * caret in its key field.
 * `target.host` naming another of this Mac's hosts (the host menu's 「管理…」, a refused key on opening it) shows that
 * host's own page here (HostDetail): what a host that does not open needs (its key, its certificate, its removal).
 */
const hostTabs = [
  { id: 'overview', label: '概况', sections: ['versions', 'key'] }, { id: 'run', label: '运行', sections: ['capacity'] },
  { id: 'models', label: '默认模型', sections: ['default-chain'] }, { id: 'advanced', label: '高级', sections: ['advanced'] },
] as const;

export function SettingsWorkstations({ props, target = {}, navigate }: { props: SettingsViewProps; target?: SettingsTarget; navigate?: Navigate }) {
  const hosts = useClientWorkstations();
  const other = hosts?.rows?.find(row => row.id === target.host && !row.current);
  if (hosts && other) return <HostDetail key={other.id} row={other} hosts={hosts} askKey={target.focus === 'key'} />;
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
  const phone = usePhone();
  const [tab, setTab] = usePageTab('host', hostTabs, target);
  const refresh = connected && <Button size="small" icon={<Icon name="refresh" />} busy={refreshing.isBusy('refresh')}
    onClick={() => void refreshing.run(async () => { await props.onRefreshSettings?.(); }, { key: 'refresh', slow: copy.refreshing })}>刷新</Button>;
  const bundle = <SettingRow label={phone ? copy.bundleVersion : copy.versions}>
    <span className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code></span>
  </SettingRow>;
  // A phone app signs in itself: its page has no 「退出此浏览器」.
  const signOut = connected && props.onSignOut && !phoneShell() && <SignOut onSignOut={props.onSignOut} help={phone && copy.signOutHelp} />;
  const refreshed = (refreshing.slow || refreshing.error) && <SettingBlock><ActionFeedback action={refreshing} at="refresh" />
    {refreshing.error && <ErrorDetail className="pf-settings-error">{refreshing.error}</ErrorDetail>}</SettingBlock>;
  return <ObjectPage title={phone || !workstation ? copy.nav : workstation.name}
    badge={workstation && { label: connected ? copy.connected : copy.disconnected, tone: connected ? 'green' : undefined }}
    actions={!phone && refresh} tabs={workstation && hostTabs} tab={tab} onTab={setTab}>
    {!workstation && <Empty>{copy.notConnected}</Empty>}
    <TabPanel id="overview">
    {workstation && <SettingsSection title={copy.record} className="pf-set-untitled">
      {editable && hosts ? <><HostConnection ref={currentEdit} row={editable} hosts={hosts} /><HostNetwork row={editable} hosts={hosts} /></> : <>
        <SettingRow label={copy.name}>{shown?.name ?? workstation.name}</SettingRow>
        <SettingRow label={copy.address}><code>{workstation.address}</code></SettingRow>
      </>}
      {!phone && <>{bundle}{signOut}{refreshed}</>}
    </SettingsSection>}
    {phone && workstation && <SettingsSection id="versions" title={copy.versions} actions={refresh}>
      {bundle}
      {navigate && <SettingRow label={copy.harness} help={copy.harnessHelp}>
        <Button size="small" icon={<Icon name="arrow" />} onClick={() => navigate('models')}>{copy.toHarness}</Button>
      </SettingRow>}
      {refreshed}
    </SettingsSection>}
    </TabPanel>
    <TabPanel id="run">
      {workstation && <HostCapacity props={props} />}
      {workstation && !phone && <SettingsSection title="超时与换会话" className="pf-set-untitled">
        <HostTimeoutRows host={props} />
        <ButlerHandover connected={connected} />
      </SettingsSection>}
    </TabPanel>
    <TabPanel id="models">{workstation && <DefaultChainSection props={props} onOpenConnections={navigate && (() => navigate('models', { section: 'auth' }))} />}</TabPanel>
    <TabPanel id="advanced">{workstation && <HostAdvanced folded={phone} defaultOpen={target.section === 'advanced'} />}</TabPanel>
    {phone && signOut && <SettingsSection title={copy.signIn} actions={<ScopeTag scope="device" />}>{signOut}</SettingsSection>}
  </ObjectPage>;
}

/** 票管家换会话: the host's one value for all its ticket butlers, read while the page shows. */
function ButlerHandover({ connected }: { connected: boolean }) {
  const [read, setRead] = useState<{ tokens?: number; error?: string }>({});
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    readButlers(controller.signal).then(view => setRead({ tokens: view.handoverThreshold }),
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [connected]);
  const label = '票管家换会话（tokens）';
  return <SettingRow label={label} error={read.error}>
    <InlineField layout="bare" label={label} value={String(read.tokens ?? '')} inputMode="numeric"
      validate={value => /^\d+$/.test(value) && +value >= 50_000 && +value <= 2_000_000 ? undefined : '请输入 50000 到 2000000 之间的整数。'}
      onSave={read.tokens === undefined ? undefined : async value => setRead({ tokens: await saveHandoverThreshold(Number(value)) })} />
  </SettingRow>;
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
 * Another saved host (the host menu's 「管理…」): its name, address and key in place, its network, 「打开主机」 at its title,
 * and 「从这台 Mac 移除」, asked first; after its removal 此主机 shows again.
 */
function HostDetail({ row, hosts, askKey }: { row: ClientWorkstation; hosts: ClientHosts; askKey: boolean }) {
  const [error, setError] = useState('');
  const [repinOpen, setRepinOpen] = useState(false);
  const [repinDone, setRepinDone] = useState(false);
  const opening = useAction();
  const app = clientApp();
  const remote = remoteInstallBridge();
  const native = app?.nativeRemote;
  const ssh = remote ? nativeSetupSsh(remote) : undefined;
  const removing = useConfirmAction();
  const edit = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (askKey) focusKey(edit.current);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function open() {
    setError('');
    await opening.run(async () => {
      const result = await hosts.open(row);
      if (!result || result.ok) return;
      setError(result.message);
      if (result.code === 'key-rejected') focusKey(edit.current);
    }, { key: 'open', slow: copy.opening, handled: true });
  }

  async function remove() {
    const result = await settle(() => hosts.bridge.remove(row.id));
    if (!result.ok) throw new Error(result.message);
  }

  return <ObjectPage title={row.name} badge={{ label: copy.status[row.status], tone: statusTones[row.status] }}
    actions={<Button kind="primary" icon={<Icon name="arrow" />} busy={opening.isBusy('open')} disabled={Boolean(hosts.opening) || removing.busy} onClick={() => void open()}>
        {hosts.opening?.id === row.id ? menu.opening(row.name) : copy.open}</Button>}>
    <ActionFeedback action={opening} at="open" />
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {row.local ? <SettingsSection title={copy.record} className="pf-set-untitled"><SettingRow label={copy.address}><code>{row.origin}</code></SettingRow></SettingsSection>
      : <SettingsSection title={copy.record} className="pf-set-untitled"><HostConnection ref={edit} row={row} hosts={hosts} onSaved={() => setError('')} />
        <HostNetwork row={row} hosts={hosts} /></SettingsSection>}
    {!row.local && <SettingsSection title={copy.certificate}>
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
    {!row.local && <SettingsSection title="危险操作" className="pf-settings-danger-zone pf-set-untitled">
      <SettingRow label={copy.remove}>
        <Button size="small" disabled={removing.busy} onClick={() => removing.ask(true)}>{copy.remove}</Button>
      </SettingRow>
    </SettingsSection>}
    <ConfirmActionDialog action={removing} title={copy.removeTitle(row.name)} points={copy.removeBody} confirmLabel={copy.removeConfirm}
      onConfirm={remove} result={copy.removed(row.name)} />
  </ObjectPage>;
}

/** A browser's 「退出此浏览器」: it drops this browser's login to the host after a confirmation. App gives onSignOut to a browser only. */
function SignOut({ onSignOut, help }: { onSignOut: () => void | Promise<void>; help: string | false }) {
  const asking = useConfirmAction();
  return <>
    <SettingRow label={copy.signOutLabel} help={help}>
      <Button size="small" disabled={asking.busy} onClick={() => asking.ask(true)}>{copy.signOut}</Button>
    </SettingRow>
    <ConfirmActionDialog action={asking} title={copy.signOutTitle} points={[copy.signOutBody]} confirmLabel={copy.signOutConfirm}
      onConfirm={() => onSignOut()} />
  </>;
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

  return <SettingRow label={copy.proxy} help={copy.proxyHint}>
    <InlineSwitch label={copy.proxy} layout="bare" checked={row.proxy === 'direct'} onChange={setDirect} />
  </SettingRow>;
}
