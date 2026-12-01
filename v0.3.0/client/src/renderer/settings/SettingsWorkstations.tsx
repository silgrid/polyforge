import { Fragment, useEffect, useRef, useState } from 'react';
import { harnessLabel } from '../../shared/contract.ts';
import type { ClientWorkstation, WorkstationStatus } from '../../shared/client-app-bridge.ts';
import type { LocalExportPhase } from '../../shared/local-workstation-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { reinstallCommand } from '../../shared/workstation-install.ts';
import { bridgeFailure, clientApp, settle, useClientWorkstations } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { ConfirmDialog, toast } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { installationLabels } from '../useHarnessSetup.ts';
import { harnesses, installationState } from './SettingsModels.tsx';
import { SettingsVersionPopover } from './SettingsVersionPopover.tsx';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import { WorkstationDialog } from './WorkstationDialog.tsx';

const { settings: copy, dialog: dialogCopy, menu, export: exportCopy } = WORKSTATION_COPY;
const statusTones = { online: 'green', offline: 'red', 'host-mismatch': 'amber', unchecked: undefined } as const satisfies
  Record<WorkstationStatus, string | undefined>;

type HostDialog = { editing?: ClientWorkstation; focusKey?: boolean };

/**
 * Settings → 常规 → 主机 (plan §7): the shown host with its version, Harness and, in the Mac app, all saved hosts.
 * Without the Mac app's host list only the shown host is listed; an older Mac app says that an update adds the rest.
 */
export function SettingsWorkstations({ props }: { props: SettingsViewProps }) {
  const hosts = useClientWorkstations();
  const [selected, setSelected] = useState<string>();
  const [dialog, setDialog] = useState<HostDialog>();
  const currentCard = useRef<HTMLElement>(null);
  const action = useSettingsAction();
  const { workstation } = props;
  // Entering the page checks every remote host once.
  const refresh = hosts?.refresh;
  useEffect(() => { refresh?.(); }, [Boolean(refresh)]); // eslint-disable-line react-hooks/exhaustive-deps

  const detail = hosts?.rows?.find(row => row.id === selected && !row.current);
  const shown = hosts?.current;
  const dialogs = <>
    {dialog && hosts && <WorkstationDialog hosts={hosts} editing={dialog.editing} focusKey={dialog.focusKey}
      onClose={() => setDialog(undefined)} />}
  </>;
  if (detail && hosts) return <>
    <HostDetail row={detail} hosts={hosts} onBack={() => setSelected(undefined)} onEdit={focusKey => setDialog({ editing: detail, focusKey })} />
    {dialogs}
  </>;

  return <>
    <PageHead title={copy.nav} actions={<>
      {workstation?.connected && props.onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={action.pending}
        onClick={() => void action.run(() => props.onRefreshSettings?.())}>刷新配置</Button>}
      {workstation?.connected && props.onSignOut && <Button disabled={action.pending}
        onClick={() => void action.run(() => props.onSignOut?.())}>退出登录</Button>}
      {hosts && <Button icon={<Icon name="plus" />} onClick={() => setDialog({})}>{menu.add}</Button>}
    </>} />
    <section ref={currentCard} className="pf-settings-group pf-settings-host-current" aria-label={copy.current}>
      <SectionHead title={copy.current} actions={shown && !shown.local && <Button size="small" icon={<Icon name="pencil" />}
        onClick={() => setDialog({ editing: shown })}>{copy.edit}</Button>} />
      {workstation ? <dl className="pf-settings-info">
        <dt>{dialogCopy.name}</dt><dd>{shown?.name ?? workstation.name}</dd>
        <dt>{copy.address}</dt><dd><code>{workstation.address}</code></dd>
        <dt>{copy.connection}</dt><dd>{workstation.connected ? copy.connected : copy.disconnected}</dd>
        <dt>{copy.version}</dt><dd className="pf-settings-version"><code>{props.bundleVersion ?? '未知'}</code>
          {workstation.connected && <SettingsVersionPopover bundleVersion={props.bundleVersion} bundlePreviousVersion={props.bundlePreviousVersion}
            loading={Boolean(props.settingsLoading)} onCheck={props.checkComponents} />}</dd>
      </dl> : <Empty>{copy.notConnected}</Empty>}
      {shown?.install && hosts && <InstallParameters row={shown} hosts={hosts} />}
      {(shown?.local ?? workstation?.address === LOCAL_ORIGIN) && <ExportData />}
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
    {dialogs}
  </>;
}

function HostBadge({ row }: { row: ClientWorkstation }) {
  return row.current ? <span className="pf-settings-badge" data-tone="blue">{copy.currentBadge}</span>
    : <span className="pf-settings-badge" data-tone={statusTones[row.status]}>{copy.status[row.status]}</span>;
}

/** Another saved host: its address and state, and 打开主机, 修改地址或密钥, 移除 (design workstation.js:62-64). */
function HostDetail({ row, hosts, onBack, onEdit }: {
  row: ClientWorkstation; hosts: ClientHosts; onBack: () => void; onEdit: (focusKey?: boolean) => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => { heading.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true }); }, []);

  async function open() {
    setError('');
    const result = await hosts.open(row);
    if (!result || result.ok) return;
    setError(result.message);
    if (result.code === 'key-rejected' && !row.local) onEdit(true);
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
    <dl className="pf-settings-info">
      <dt>{copy.address}</dt><dd><code>{row.origin}</code></dd>
      <dt>{copy.connection}</dt><dd>{copy.status[row.status]}</dd>
    </dl>
    <div className="pf-settings-actions">
      <Button kind="primary" icon={<Icon name="arrow" />} disabled={Boolean(hosts.opening) || busy} onClick={() => void open()}>
        {hosts.opening?.id === row.id ? menu.opening(row.name) : copy.open}</Button>
      {!row.local && <Button icon={<Icon name="pencil" />} disabled={busy} onClick={() => onEdit()}>{copy.edit}</Button>}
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
