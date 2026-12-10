import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { releasesUrl } from '../../shared/client-app-bridge.ts';
import { updateRefusal } from '../../shared/bundle-update-reasons.ts';
import { clientApp } from '../client-workstations.ts';
import { cancelHostUpdate, confirmHostUpdate, hostUpdateText, probeHostUpdate, startHostUpdate, useHostUpdate } from '../host-update.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { installAppUpdate, useUpdateNews } from '../update-watch.ts';
import type { SettingsComponentsCheck, SettingsSnapshot, SettingsUpdateChannel } from './types.ts';
import { Button, Icon, useSettingsAction } from './ui.tsx';
import { closeTerminals, readUpdateChannel, runningTerminals, saveUpdateChannel } from './workstation-settings-client.ts';
import './settings-version.css';

// The Bundle layer of the two-layer update (owner 2026-12-03): the rail's version is the Bundle, checked and updated in
// the container (host-update.ts), no container swap. A newer Bundle that needs a newer base image says 「需要先更新镜像」
// and opens 设置 › 主机 › 此主机 ›「镜像版本」, the image layer. The Mac app checks and installs itself from its menu.
// 「更新到 X」 names the version and asks first (K6): the update restarts the host's service.
type Props = Pick<SettingsSnapshot, 'bundleVersion' | 'bundlePreviousVersion'> & {
  loading: boolean;
  onCheck?: (signal: AbortSignal) => Promise<SettingsComponentsCheck>;
  /**
   * Another trigger than the 「检查 Bundle 更新」 button (the rail's brand): its class, accessible name, description (the
   * newer-version mark's words, update-watch.ts), tooltip (the folded rail shows no name) and content. The popover then
   * opens left-aligned under it.
   */
  trigger?: { className: string; label: string; description?: string; title?: string; children: ReactNode };
  /**
   * Opens on the Mac app menu's 「检查主机更新…」 too (polyforgeClient.onHostUpdateRequest, a remote host's page only
   * asks for it): one popover per page takes it, the rail's brand.
   */
  fromMenu?: boolean;
  /**
   * 「需要先更新镜像」's button: opens 设置 › 主机 › 此主机 at 「镜像版本」 (the image layer, owner 2026-12-03). Without
   * it the popover only says so.
   */
  onOpenImage?: () => void;
};

/**
 * The update of the page's host. The desktop client updates its local workstation itself (the bridge); any other page
 * asks its host to update itself (host-update.ts). An update closes the workstation's terminals: with some running, `run`
 * first asks (`terminals`, their count) and `confirm` closes them before the update starts.
 */
type HostUpdateControl = {
  run: (version: string) => void; confirm: () => void; cancel: () => void; terminals?: number; pending: boolean; error: string;
  /** The line while it runs. */
  progress: string;
  /** Reads the host's update when the popover opens. */
  probe?: () => void;
};

/** What a click outside may have focused instead: then focus stays there. */
const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * 此主机's 「检查 Bundle 更新」 (K9: named apart from the image's check) and the rail's brand: opens the version popover
 * under the button and checks at once.
 * Esc, the button, a click outside, focus moving elsewhere or the window losing focus closes it; focus goes back to the
 * button unless another control took it.
 */
export function SettingsVersionPopover({ trigger: custom, fromMenu, ...props }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // The menu item opens it as a click would (it checks at once, then 「更新」 and its questions); an app without the
  // member keeps the item off for this host.
  useEffect(() => {
    const subscribe = clientApp()?.onHostUpdateRequest;
    if (!fromMenu || typeof subscribe !== 'function') return;
    return subscribe(() => {
      const element = popup.current;
      if (!element || element.matches(':popover-open')) return;
      element.showPopover();
      element.focus();
    });
  }, [fromMenu]);
  // Outlives the popover, so a running local update still shows when it opens again.
  const update = useSettingsAction();
  // The running terminals the user is asked about before an update closes them.
  const [terminals, setTerminals] = useState<number>();
  const bridge = localBridge();
  const host = useHostUpdate();
  const hostUpdate: HostUpdateControl = typeof bridge?.update === 'function' ? {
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
    terminals, pending: update.pending, error: update.error, progress: '正在更新本机…',
  } : {
    run: version => void startHostUpdate(version),
    confirm: confirmHostUpdate,
    cancel: cancelHostUpdate,
    terminals: host.state === 'confirm' ? host.terminals : undefined,
    pending: host.state === 'running',
    error: host.state === 'failed' ? host.message : '',
    progress: host.state === 'running' ? hostUpdateText(host) : '',
    probe: () => void probeHostUpdate(),
  };

  /** Right-aligned under the button (left-aligned under a custom trigger), inside the window. */
  function place() {
    const button = trigger.current?.getBoundingClientRect();
    const element = popup.current;
    if (!button || !element) return;
    element.style.top = `${button.bottom + 6}px`;
    if (custom) {
      // Only the trigger's left edge: settings-version.css keeps it 8px inside the window by its own width, the one
      // source of that width (it is not laid out yet here, before it shows).
      element.style.setProperty('--pf-version-left', `${button.left}px`);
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
      ? <button ref={trigger} type="button" className={custom.className} aria-label={custom.label}
        aria-description={custom.description} title={custom.title} popoverTarget={id}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>{custom.children}</button>
      : <Button ref={trigger} size="small" popoverTarget={id} aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>检查 Bundle 更新</Button>}
    {/* Focusable itself, so a click on its text keeps focus inside it rather than on a focusable ancestor outside. */}
    <div ref={popup} id={id} className="pf-version" data-align={custom ? 'start' : undefined} popover="auto" role="dialog"
      aria-labelledby={`${id}-title`} tabIndex={-1}
      onBeforeToggle={event => {
        if (event.newState !== 'open') return;
        place();
        // The panel mounts before the popover shows: each opening starts collapsed and checks at once.
        flushSync(() => setOpen(true));
      }}
      onToggle={event => {
        if (event.newState === 'open') return;
        setOpen(false);
        hostUpdate.cancel();
        const focused = document.activeElement;
        if (!focused || event.currentTarget.contains(focused) || !focused.matches(controls)) trigger.current?.focus();
      }}>
      {open && <VersionPanel {...props} titleId={`${id}-title`} hostUpdate={hostUpdate} />}
    </div>
  </>;
}

function VersionPanel({ bundleVersion, bundlePreviousVersion, loading, onCheck, onOpenImage, titleId, hostUpdate: update }: Props & {
  titleId: string; hostUpdate: HostUpdateControl;
}) {
  const action = useSettingsAction();
  // The Mac app's own newer release (update-watch.ts): one line and the menu's 「检查更新…」, in either popover.
  const { app } = useUpdateNews(undefined);
  // 「更新到 X」 asked about, until 取消 or the update starts.
  const [asking, setAsking] = useState(false);
  const request = useRef<AbortController>(null);
  const checked = useRef(false);
  const [report, setReport] = useState<SettingsComponentsCheck>();
  useEffect(() => () => request.current?.abort(), []);
  // A host update another window started shows from the first opening on.
  useEffect(() => { update.probe?.(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Opening checks at once, as soon as the workstation's settings are read.
  useEffect(() => {
    if (checked.current || !onCheck || loading) return;
    checked.current = true;
    check();
  }, [onCheck, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const installedBundle = bundleVersion ?? report?.current;
  const bundleReport = report?.current === installedBundle ? report : undefined;
  const label = installedBundle ? '主机' : '主机组件';
  const previous = bundlePreviousVersion === undefined ? bundleReport?.previous : bundlePreviousVersion;
  const pending = action.pending || loading;
  // The channel's answer: `latest` when this version is the newest, else the version to update to.
  let channel: { latest: true } | { update: string } | { note: string } | { blocked: string; message?: string; image?: { level?: number } } | undefined;
  if (bundleReport) {
    const { current, latest, upgradable, blocked, blockedMessage, requiredBase } = bundleReport;
    channel = upgradable ? { update: latest } : latest === current ? { latest: true }
      // A newer release that needs a newer base image (M's stage 1 `blocked: 'base-required'`): the image layer first.
      : blocked === 'base-required' ? { blocked: `有新版本 ${latest}，需要先更新镜像`, image: { level: requiredBase } }
      // Any other refusal: the host's sentence says why.
      : blocked ? { blocked: `有新版本 ${latest}，暂时不能在应用内更新`,
        message: blockedMessage ?? updateRefusal(blocked, '主机') ?? `${latest} 暂时不能在应用内更新（${blocked}）。` }
      : { note: `暂无可用更新（频道 ${latest}）` };
  } else if (report) {
    channel = { note: '版本已变更，请重新检查' };
  }
  const upToDate = Boolean(channel && 'latest' in channel);
  const updateTo = channel && 'update' in channel ? channel.update : undefined;
  // One small line under the version: the update, then the check, then the channel's answer.
  let line: { text: string; error?: boolean } | undefined;
  if (update.pending) line = { text: update.progress };
  else if (update.error) line = { text: update.error, error: true };
  else if (action.pending) line = { text: '正在检查…' };
  else if (action.error) line = { text: action.error, error: true };
  else if (loading) line = { text: '正在读取主机版本…' };
  else if (upToDate) line = { text: '已是最新版本' };
  else if (updateTo) line = { text: `可更新到 ${updateTo}` };
  else if (channel && 'note' in channel) line = { text: channel.note };
  else if (channel && 'blocked' in channel) line = { text: channel.blocked };
  else if (!onCheck) line = { text: '无法检查更新' };

  function check() {
    if (!onCheck || pending) return;
    void action.run(async () => {
      const controller = new AbortController();
      request.current = controller;
      setAsking(false);
      setReport(undefined);
      try { setReport(await onCheck(controller.signal)); }
      finally { request.current = null; }
    });
  }

  return <>
    <header className="pf-version-head"><h2 id={titleId}>Bundle 版本</h2>
      <Button icon={<Icon name="refresh" />} kind="icon" size="small" aria-label="检查更新" title="检查更新"
        disabled={!onCheck || pending} onClick={check} /></header>
    <div className="pf-version-body">
      <p className="pf-version-number"><strong>{installedBundle ?? '未知'}</strong>
        {upToDate && !pending && <span className="pf-version-latest" aria-hidden="true"><Icon name="check" /></span>}</p>
      {line && <p className="pf-version-line" role={line.error ? 'alert' : 'status'}>{line.text}</p>}
      {onCheck && <UpdateChannelPicker disabled={pending || update.pending} onChanged={check} />}
      {channel && 'blocked' in channel && !update.pending && channel.message && <p className="pf-version-blocked" role="note">{channel.message}</p>}
      {channel && 'blocked' in channel && channel.image && !update.pending && <>
        <p className="pf-version-blocked" role="note">{channel.image.level
          ? `需 base level ${channel.image.level} 的镜像：先在「镜像版本」更新。` : '需更新的镜像：先在「镜像版本」更新。'}</p>
        {onOpenImage && <Button kind="primary" size="small" onClick={onOpenImage}>前往镜像设置</Button>}
      </>}
      {updateTo && (update.terminals ? <div className="pf-version-confirm">
        <p role="alert">有 {update.terminals} 个终端在运行，更新会关闭它们。</p>
        <Button size="small" onClick={update.cancel}>取消</Button>
        <Button kind="danger" size="small" disabled={update.pending} onClick={update.confirm}>关闭终端并更新</Button>
      </div> : asking && !update.pending ? <div className="pf-version-confirm">
        <p role="alert">更新会重启主机服务，页面会重新连接。</p>
        <Button size="small" onClick={() => setAsking(false)}>取消</Button>
        <Button kind="danger" size="small" onClick={() => { setAsking(false); update.run(updateTo); }}>确认更新</Button>
      </div> : <Button kind="primary" size="small" disabled={update.pending} onClick={() => setAsking(true)}>更新到 {updateTo}</Button>)}
    </div>
    {app && <div className="pf-version-app">
      <p>Polyforge 应用 {app} 可以安装了</p>
      <Button size="small" onClick={installAppUpdate}>安装…</Button>
    </div>}
    <a className="pf-version-releases" href={releasesUrl} target="_blank" rel="noopener noreferrer"><GitHubMark />查看发布</a>
    <details className="pf-version-rollback">
      <summary><Icon name="clock" /><span>版本回退</span><Icon name="chevron" /></summary>
      <p>{previous ? `上一版本 ${previous}。` : previous === null ? `${label}无上一版记录。` : `${label}上一版未知。`}</p>
      <p>通过主机安装渠道执行回退。</p>
    </details>
  </>;
}

const channelNames: Record<string, string> = { release: '正式版', rc: '预览版', dev: '开发版' };

/**
 * 「更新频道」: which channel the host's checks read (GET/POST /api/settings/update-channel). Choosing one installs
 * nothing; the check that follows offers its newest release only when it is newer than what runs. The host lists 开发版
 * only when logged in to the official AIHub. Hidden on a host with no image; an image pinned to its channel shows that
 * one alone.
 */
function UpdateChannelPicker({ disabled, onChanged }: { disabled: boolean; onChanged: () => void }) {
  const id = useId();
  const action = useSettingsAction();
  const [state, setState] = useState<SettingsUpdateChannel>();
  useEffect(() => {
    const controller = new AbortController();
    readUpdateChannel(controller.signal).then(setState, () => {});
    return () => controller.abort();
  }, []);
  if (!state?.channel || !state.choices.length) return null;
  const choose = (channel: string) => void action.run(async () => {
    setState(await saveUpdateChannel(channel));
    onChanged();
  });
  return <div className="pf-version-channel">
    <label htmlFor={id}>更新频道</label>
    <select id={id} className="pf-inline-select" value={state.channel} disabled={disabled || action.pending || state.choices.length < 2}
      onChange={event => choose(event.target.value)}>
      {/* The channel in use stays shown even when it is no longer offered (dev on a host that lost its login). */}
      {[...state.choices, ...(state.choices.includes(state.channel) ? [] : [state.channel])]
        .map(choice => <option key={choice} value={choice} disabled={!state.choices.includes(choice)}>{channelNames[choice] ?? choice}</option>)}
    </select>
    {action.error && <p role="alert">{action.error}</p>}
  </div>;
}

/** GitHub's mark (Primer octicon mark-github, 16px), in the text colour. */
function GitHubMark() {
  return <svg className="pf-settings-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82a7.6 7.6 0 0 0-4 0c-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A8 8 0 0 1 0 8c0-4.42 3.58-8 8-8Z" /></svg>;
}
