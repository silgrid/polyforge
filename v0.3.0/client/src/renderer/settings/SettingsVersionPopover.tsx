import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { releasesUrl } from '../../shared/client-app-bridge.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import type { SettingsComponentsCheck, SettingsSnapshot } from './types.ts';
import { Button, Icon, useSettingsAction } from './ui.tsx';
import { closeTerminals, runningTerminals } from './workstation-settings-client.ts';
import './settings-version.css';

// The workstation's version only: the Mac app checks and installs its own updates from its menu (检查更新…).
type Props = Pick<SettingsSnapshot, 'bundleVersion' | 'bundlePreviousVersion'> & {
  loading: boolean;
  onCheck?: (signal: AbortSignal) => Promise<SettingsComponentsCheck>;
  /**
   * Another trigger than the 「检查更新」 button (the rail's brand): its class, accessible name and content. The
   * popover then opens left-aligned under it.
   */
  trigger?: { className: string; label: string; children: ReactNode };
};

/**
 * The desktop client's update of its local workstation. An update closes the workstation's terminals: with some
 * running, `run` first asks (`terminals`, their count) and `confirm` closes them before the update starts.
 */
type LocalUpdate = { run: () => void; confirm: () => void; cancel: () => void; terminals?: number; pending: boolean; error: string };

/** What a click outside may have focused instead: then focus stays there. */
const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * Settings → 主机's 「检查更新」 and the rail's brand: opens the version popover under the button and checks at once.
 * Esc, the button, a click outside, focus moving elsewhere or the window losing focus closes it; focus goes back to the
 * button unless another control took it.
 */
export function SettingsVersionPopover({ trigger: custom, ...props }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Outlives the popover, so a running local update still shows when it opens again.
  const update = useSettingsAction();
  // The running terminals the user is asked about before an update closes them.
  const [terminals, setTerminals] = useState<number>();
  const bridge = localBridge();
  const localUpdate: LocalUpdate | undefined = typeof bridge?.update === 'function' ? {
    run: () => void update.run(async () => {
      const running = await runningTerminals();
      if (running) setTerminals(running);
      else await bridge.update!();
    }),
    confirm: () => void update.run(async () => {
      setTerminals(undefined);
      await closeTerminals();
      await bridge.update!();
    }),
    cancel: () => setTerminals(undefined),
    terminals, pending: update.pending, error: update.error,
  } : undefined;

  /** Right-aligned under the button (left-aligned under a custom trigger), inside the window. */
  function place() {
    const button = trigger.current?.getBoundingClientRect();
    const element = popup.current;
    if (!button || !element) return;
    element.style.top = `${button.bottom + 6}px`;
    if (custom) {
      // The popover's CSS width, min(272px, 100vw - 16px): it may not be laid out yet.
      const width = Math.min(272, window.innerWidth - 16);
      element.style.left = `${Math.max(8, Math.min(button.left, window.innerWidth - 8 - width))}px`;
    } else {
      element.style.right = `${Math.max(8, window.innerWidth - button.right)}px`;
    }
    element.style.maxHeight = `${Math.max(160, window.innerHeight - button.bottom - 14)}px`;
  }

  // It follows the button: on scroll and resize, and after a render that moved it (a status line shown above it).
  useLayoutEffect(() => { if (open) place(); });
  useEffect(() => {
    if (!open) return;
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  // popover="auto" closes only on Esc and on a click this page sees outside it. It also closes when focus goes anywhere
  // else (Tab, the terminal), when the window loses focus (another app, an iframe), and on any pointer press outside,
  // seen in the capture phase so no handler can stop it. The button toggles it itself.
  useEffect(() => {
    if (!open) return;
    const element = popup.current;
    const elsewhere = (target: EventTarget | null) =>
      !(target instanceof Node && (element?.contains(target) || trigger.current?.contains(target)));
    const close = () => { if (element?.matches(':popover-open')) element.hidePopover(); };
    const pointer = (event: PointerEvent) => { if (elsewhere(event.target)) close(); };
    const focus = (event: FocusEvent) => { if (elsewhere(event.target)) close(); };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('focusin', focus, true);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('focusin', focus, true);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  return <>
    {custom
      ? <button ref={trigger} type="button" className={custom.className} aria-label={custom.label} popoverTarget={id}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>{custom.children}</button>
      : <Button ref={trigger} size="small" popoverTarget={id} aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>检查更新</Button>}
    {/* Focusable itself, so a click on its text keeps focus inside it rather than on a focusable ancestor outside. */}
    <div ref={popup} id={id} className="pf-version" popover="auto" role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1}
      onBeforeToggle={event => {
        if (event.newState !== 'open') return;
        place();
        // The panel mounts before the popover shows: each opening starts collapsed and checks at once.
        flushSync(() => setOpen(true));
      }}
      onToggle={event => {
        if (event.newState === 'open') return;
        setOpen(false);
        setTerminals(undefined);
        const focused = document.activeElement;
        if (!focused || event.currentTarget.contains(focused) || !focused.matches(controls)) trigger.current?.focus();
      }}>
      {open && <VersionPanel {...props} titleId={`${id}-title`} localUpdate={localUpdate} />}
    </div>
  </>;
}

function VersionPanel({ bundleVersion, bundlePreviousVersion, loading, onCheck, titleId, localUpdate }: Props & {
  titleId: string; localUpdate?: LocalUpdate;
}) {
  const action = useSettingsAction();
  const request = useRef<AbortController>(null);
  const checked = useRef(false);
  const [report, setReport] = useState<SettingsComponentsCheck>();
  useEffect(() => () => request.current?.abort(), []);
  // Opening checks at once, as soon as the workstation's settings are read.
  useEffect(() => {
    if (checked.current || !onCheck || loading) return;
    checked.current = true;
    check();
  }, [onCheck, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const checkedBundle = report?.kind === 'bundle' ? report : undefined;
  const installedBundle = bundleVersion ?? checkedBundle?.current;
  const bundleReport = checkedBundle?.current === installedBundle ? checkedBundle : undefined;
  const label = installedBundle ? '主机' : '主机组件';
  const reportPrevious = (installedBundle ? bundleReport : report)?.previous;
  const previous = bundlePreviousVersion === undefined ? reportPrevious : bundlePreviousVersion;
  const pending = action.pending || loading;
  // The channel's answer: `latest` when this version is the newest, else the version to update to.
  let channel: { latest: true } | { update: string } | { note: string } | undefined;
  if (bundleReport) {
    const { current, latest, upgradable } = bundleReport;
    channel = upgradable ? { update: latest } : latest === current ? { latest: true } : { note: `暂无可用更新（频道 ${latest}）` };
  } else if (checkedBundle) {
    channel = { note: '版本已变更，请重新检查' };
  } else if (report && !installedBundle) {
    channel = report.latest === report.current ? { latest: true } : { update: report.latest };
  }
  const upToDate = Boolean(channel && 'latest' in channel);
  const updateTo = channel && 'update' in channel ? channel.update : undefined;
  // One small line under the version: the local update, then the check, then the channel's answer.
  let line: { text: string; error?: boolean } | undefined;
  if (localUpdate?.pending) line = { text: '正在更新本机…' };
  else if (localUpdate?.error) line = { text: localUpdate.error, error: true };
  else if (action.pending) line = { text: '正在检查…' };
  else if (action.error) line = { text: action.error, error: true };
  else if (loading) line = { text: '正在读取主机版本…' };
  else if (upToDate) line = { text: '已是最新版本' };
  else if (updateTo) line = { text: `可更新到 ${updateTo}` };
  else if (channel && 'note' in channel) line = { text: channel.note };
  else if (!onCheck) line = { text: '无法检查更新' };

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

  return <>
    <header className="pf-version-head"><h2 id={titleId}>当前版本</h2>
      <Button icon={<Icon name="refresh" />} kind="icon" size="small" aria-label="检查更新" title="检查更新"
        disabled={!onCheck || pending} onClick={check} /></header>
    <div className="pf-version-body">
      <p className="pf-version-number"><strong>{installedBundle ?? report?.current ?? '未知'}</strong>
        {upToDate && !pending && <span className="pf-version-latest" aria-hidden="true"><Icon name="check" /></span>}</p>
      {line && <p className="pf-version-line" role={line.error ? 'alert' : 'status'}>{line.text}</p>}
      {updateTo && localUpdate && (localUpdate.terminals ? <div className="pf-version-confirm">
        <p role="alert">有 {localUpdate.terminals} 个终端在运行，更新会关闭它们。</p>
        <Button size="small" onClick={localUpdate.cancel}>取消</Button>
        <Button kind="danger" size="small" disabled={localUpdate.pending} onClick={localUpdate.confirm}>关闭终端并更新</Button>
      </div> : <Button kind="primary" size="small" disabled={localUpdate.pending} onClick={localUpdate.run}>更新</Button>)}
    </div>
    <a className="pf-version-releases" href={releasesUrl} target="_blank" rel="noopener noreferrer"><GitHubMark />查看发布</a>
    <details className="pf-version-rollback">
      <summary><Icon name="clock" /><span>版本回退</span><Icon name="chevron" /></summary>
      <p>{previous ? `上一版本 ${previous}。` : previous === null ? `${label}无上一版记录。` : `${label}上一版未知。`}</p>
      <p>通过主机安装渠道执行回退。</p>
    </details>
  </>;
}

/** GitHub's mark (Primer octicon mark-github, 16px), in the text colour. */
function GitHubMark() {
  return <svg className="pf-settings-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82a7.6 7.6 0 0 0-4 0c-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A8 8 0 0 1 0 8c0-4.42 3.58-8 8-8Z" /></svg>;
}
