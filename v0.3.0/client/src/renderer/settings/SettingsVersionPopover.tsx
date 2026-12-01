import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { version as clientVersion } from '../../../package.json';
import { releasesUrl } from '../../shared/client-app-bridge.ts';
import type { SettingsComponentsCheck, SettingsSnapshot } from './types.ts';
import { Button, Icon, useSettingsAction } from './ui.tsx';
import './settings-version.css';

// The workstation's version only: the Mac app checks and installs its own updates from its menu (检查更新…).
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
    <summary className="shell-brand" ref={trigger} aria-label="Polyforge 版本">{icon}<div>Polyforge<small>v{clientVersion}</small></div></summary>
    {open && <VersionPanel key={scope} {...versions}
      localUpdate={typeof localWorkstation?.update === 'function' &&
      <div className="pf-version-local-update">
        <Button kind="primary" size="small" disabled={update.pending} onClick={() => void update.run(() => localWorkstation.update())}>
          更新本地工作站…
        </Button>
        {update.pending && <p role="status">正在处理本地工作站更新…</p>}
        {update.error && <p className="pf-version-error" role="alert">{update.error}</p>}
      </div>} />}
  </details>;
}

function VersionPanel({ bundleVersion, bundlePreviousVersion, loading, onCheck, localUpdate }: VersionPanelProps & { localUpdate?: ReactNode }) {
  const action = useSettingsAction();
  const request = useRef<AbortController>(null);
  const [report, setReport] = useState<SettingsComponentsCheck>();
  useEffect(() => () => request.current?.abort(), []);

  const checkedBundle = report?.kind === 'bundle' ? report : undefined;
  const installedBundle = bundleVersion ?? checkedBundle?.current;
  const bundleReport = checkedBundle?.current === installedBundle ? checkedBundle : undefined;
  const label = installedBundle ? '工作站' : '工作站组件';
  const reportPrevious = (installedBundle ? bundleReport : report)?.previous;
  const previous = bundlePreviousVersion === undefined ? reportPrevious : bundlePreviousVersion;
  const pending = action.pending || loading;
  let status: string | undefined;
  if (action.pending) status = '正在检查…';
  else if (loading && report) status = '正在读取工作站版本…';
  else if (bundleReport) {
    const { current, latest, upgradable } = bundleReport;
    if (upgradable) status = `工作站可升级至 ${latest}`;
    else if (latest === current) status = '✓ 工作站已是频道最新版';
    else status = `工作站暂无可用更新（频道 ${latest}）`;
  } else if (checkedBundle) {
    status = '工作站版本已变更，请重新检查更新';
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
    <header><h2>当前版本</h2><Button icon={<Icon name="refresh" />} kind="icon" size="small" aria-label={installedBundle ? '检查工作站更新' : '检查更新'}
      title={`检查${label}更新`} disabled={!onCheck || pending} onClick={check} /></header>
    <div className="pf-version-body">
      <strong>工作站版本 · <code>{installedBundle ?? report?.current ?? '未知'}</code></strong>
      {status && <p role="status">{status}</p>}
      {action.error && <p className="pf-version-error" role="alert">{action.error}</p>}
      {localUpdate}
    </div>
    <p className="pf-version-links"><a href={releasesUrl} target="_blank" rel="noopener noreferrer">查看发布</a></p>
    <details className="pf-version-rollback"><summary>{installedBundle ? '工作站版本回退' : '版本回退'}</summary>
      <p>{previous ? `已安装的上一版本 ${previous}。` : previous === null ?
        `${label}没有上一版的安装记录。` : `${label}上一版未知。`}</p>
      <p>通过工作站安装渠道执行回退。</p>
    </details>
  </section>;
}
