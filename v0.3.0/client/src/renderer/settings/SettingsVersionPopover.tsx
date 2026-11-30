import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { version as clientVersion } from '../../../package.json';
import { errorText } from '../../shared/contract.ts';
import { releasesUrl } from '../../shared/client-app-bridge.ts';
import type { ClientAppBridge, ClientAppState } from '../../shared/client-app-bridge.ts';
import type { SettingsComponentsCheck, SettingsSnapshot } from './types.ts';
import { Button, useSettingsAction } from './ui.tsx';
import './settings-version.css';

const tagged = (version: string) => version.startsWith('v') ? version : `v${version}`;

// Only the Electron client exposes the bridge; a browser tab shows the workstation alone.
function useClientApp() {
  const [bridge] = useState(() => (window as Window & { polyforgeClient?: ClientAppBridge }).polyforgeClient);
  const [state, setState] = useState<ClientAppState>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const stop = bridge.onChange(next => { if (active) setState(next); });
    bridge.state().then(next => { if (active) setState(next); }, failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; stop(); };
  }, [bridge]);
  return bridge && { bridge, state, error, setState };
}

function clientStatus(state: ClientAppState) {
  if (!state.available) return '此客户端未配置自动更新。';
  switch (state.phase) {
    case 'checking': return '正在检查客户端更新…';
    case 'ready': return `${state.latest ? tagged(state.latest) : '新版本'} 可更新`;
    case 'confirming': return '请在弹出的对话框中确认更新。';
    case 'installing': return '正在重启 Client App 以安装更新…';
  }
  return state.result === 'current' ? '✓ 已是最新版本' : state.result === 'failed' ? '无法完成客户端更新，请检查网络后重试。' : undefined;
}

function ClientAppVersion({ client }: { client: NonNullable<ReturnType<typeof useClientApp>> }) {
  const action = useSettingsAction();
  const { bridge, state, setState } = client;
  const status = state ? clientStatus(state) : client.error ? undefined : '正在读取 Client App 版本…';
  const run = (request: () => Promise<ClientAppState>) => void action.run(async () => setState(await request()));
  return <section className="pf-version-client" aria-label="Client App 版本">
    <div className="pf-version-row">
      <strong>Client App · <code>{state ? tagged(state.version) : '未知'}</code></strong>
      <Button icon="refresh" kind="icon" aria-label="检查客户端更新" title="检查客户端更新"
        disabled={!state?.available || state.phase !== 'idle' || action.pending} onClick={() => run(() => bridge.check())} />
    </div>
    {status && <p role="status" data-update={state?.phase === 'ready' ? 'available' : undefined}>{status}</p>}
    {(client.error || action.error) && <p className="pf-version-error" role="alert">{action.error || client.error}</p>}
    {state?.phase === 'ready' && <div className="pf-version-local-update">
      <Button kind="primary" disabled={action.pending} onClick={() => run(() => bridge.install())}>更新</Button>
    </div>}
  </section>;
}

type VersionPanelProps = Pick<SettingsSnapshot, 'bundleVersion' | 'bundlePreviousVersion'> & {
  loading: boolean;
  onCheck?: (signal: AbortSignal) => Promise<SettingsComponentsCheck>;
};

type Props = VersionPanelProps & {
  icon?: ReactNode;
  open: boolean;
  scope?: string;
  onOpenChange?: (open: boolean) => void;
};

export function SettingsVersionPopover({ icon, open, scope, onOpenChange, ...versions }: Props) {
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const update = useSettingsAction();
  const client = useClientApp();
  const latest = client?.state?.latest;
  const localWorkstation = (window as Window & { polyforgeLocalWorkstation?: { update(): Promise<void> } }).polyforgeLocalWorkstation;
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && details.current?.open && !details.current.contains(event.target)) details.current.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);

  return <details className="pf-version" ref={details} onToggle={event => onOpenChange?.(event.currentTarget.open)} onKeyDown={event => {
    if (event.key !== 'Escape' || !details.current?.open) return;
    event.stopPropagation();
    details.current.open = false;
    trigger.current?.focus();
  }}>
    <summary className="shell-brand" ref={trigger} aria-label="Polyforge 版本">{icon}<div>Polyforge<small>
      {client ? client.state && tagged(client.state.version) : `v${clientVersion}`}
      {latest && <span className="pf-version-new"> {tagged(latest)}<span aria-hidden="true">↑</span></span>}
    </small></div></summary>
    {open && <VersionPanel key={scope} {...versions} client={client && <ClientAppVersion client={client} />}
      localUpdate={typeof localWorkstation?.update === 'function' &&
      <div className="pf-version-local-update">
        <Button kind="primary" disabled={update.pending} onClick={() => void update.run(() => localWorkstation.update())}>
          更新本地工作站…
        </Button>
        {update.pending && <p role="status">正在处理本地工作站更新…</p>}
        {update.error && <p className="pf-version-error" role="alert">{update.error}</p>}
      </div>} />}
  </details>;
}

function VersionPanel({ bundleVersion, bundlePreviousVersion, loading, onCheck, client, localUpdate }: VersionPanelProps & {
  client?: ReactNode;
  localUpdate?: ReactNode;
}) {
  const action = useSettingsAction();
  const request = useRef<AbortController>(null);
  const [report, setReport] = useState<SettingsComponentsCheck>();
  useEffect(() => () => request.current?.abort(), []);

  const checkedBundle = report?.kind === 'bundle' ? report : undefined;
  const installedBundle = bundleVersion ?? checkedBundle?.current;
  const bundleReport = checkedBundle?.current === installedBundle ? checkedBundle : undefined;
  const label = installedBundle ? '工作站 Bundle' : '工作站组件';
  const reportPrevious = (installedBundle ? bundleReport : report)?.previous;
  const previous = bundlePreviousVersion === undefined ? reportPrevious : bundlePreviousVersion;
  const pending = action.pending || loading;
  let status: string | undefined;
  if (action.pending) status = '正在检查…';
  else if (loading && report) status = '正在读取工作站版本…';
  else if (bundleReport) {
    const { current, latest, upgradable } = bundleReport;
    if (upgradable) status = `工作站 Bundle 可升级至 ${latest}`;
    else if (latest === current) status = '✓ 工作站 Bundle 已是频道最新版';
    else status = `工作站 Bundle 暂无可用更新（频道 ${latest}）`;
  } else if (checkedBundle) {
    status = '工作站 Bundle 版本已变更，请重新检查更新';
  } else if (report && !installedBundle) {
    status = report.latest === report.current ? '✓ 工作站组件已是渠道最新版' :
      `工作站渠道最新版 ${report.latest}（当前 ${report.current}）`;
  }

  function check() {
    if (!onCheck || pending) return;
    void action.run(async () => {
      const controller = new AbortController();
      request.current = controller;
      setReport(undefined);
      try { setReport(await onCheck(controller.signal)); }
      finally { request.current = null; }
    });
  }

  return <section className="pf-version-panel" aria-label="当前版本">
    <header><h2>当前版本</h2><Button icon="refresh" kind="icon" aria-label={installedBundle ? '检查 Bundle 更新' : '检查更新'}
      title={`检查${label}更新`} disabled={!onCheck || pending} onClick={check} /></header>
    {client}
    <div className="pf-version-body">
      <strong>工作站版本 · <code>{installedBundle ?? report?.current ?? '未知'}</code></strong>
      {status && <p role="status">{status}</p>}
      {action.error && <p className="pf-version-error" role="alert">{action.error}</p>}
      {localUpdate}
    </div>
    <p className="pf-version-links"><a href={releasesUrl} target="_blank" rel="noopener noreferrer">查看发布</a></p>
    <details className="pf-version-rollback"><summary>{installedBundle ? 'Bundle 版本回退' : '版本回退'}</summary>
      <p>{previous ? `已安装的上一版本 ${previous}。` : previous === null ?
        `${label}没有上一版的安装记录。` : `${label}上一版未知。`}</p>
      <p>通过{installedBundle ? '工作站 Bundle' : '工作站'}安装渠道执行回退。</p>
    </details>
  </section>;
}
