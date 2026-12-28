import { Fragment, useRef, useState, useSyncExternalStore } from 'react';
import type { ComponentType, RefObject } from 'react';
import type { AppHost, ClientWorkstation } from '../shared/client-app-bridge.ts';
import { connectionSnapshot, subscribeConnection } from '@polyforge/ui/kit/browser';
import { errorText } from '@polyforge/contract';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { PhoneHosts } from './app-hosts.ts';
import { settle } from './client-workstations.ts';
import type { ClientHosts } from './client-workstations.ts';
import { closeMenu, menuClosing } from '@polyforge/ui/kit/browser';
import { shortHostName } from '@polyforge/ui/kit/browser';
import { toast } from '@polyforge/ui/kit/components';
import './workstations.css';

type MenuIcon = ComponentType<{ name: 'station' | 'check' | 'plus' | 'more' }>;
const { menu, offline: offlineCopy, localHost } = WORKSTATION_COPY;

export type WorkstationMenuProps = {
  /** The menu's <details>, so the page can close it when a dialog or the settings open. */
  ref?: RefObject<HTMLDetailsElement | null>;
  /** The Mac app's hosts; without them (an older app, a browser) the menu lists the page's own host only. */
  hosts?: ClientHosts;
  /**
   * A phone app's saved hosts (app-hosts.ts) in place of the Mac app's: a row switches through the app, and 「添加主机…」
   * goes back to the app's own host list, where hosts are added.
   */
  phone?: PhoneHosts;
  /** Those hosts as the page last read them (useDesktop.tsx); opening the menu asks for them again. */
  phoneList?: AppHost[];
  onPhoneRead?(): void;
  /**
   * The page's own host, shown until the host list arrives and without one: a tailnet name by its first label, as the
   * session's place line has it (session-place.ts), the full address in the title.
   */
  own: { name: string; origin: string; local: boolean };
  /** While the page restores its login. */
  disabled?: boolean;
  icon: MenuIcon;
  /** 「添加远程主机」: the add dialog, which returns focus to this menu's summary. */
  onAdd(): void;
  /** `row` refused its saved key: ask for its address and key again. */
  onKeyRejected(row: ClientWorkstation): void;
  /**
   * 「管理…」 at the end of a Mac app's row: that host's page in 设置 (此主机, or another saved
   * host's own page there), where a host that does not open is mended or removed.
   */
  onManage?(row: ClientWorkstation): void;
  /** 「检查」 on a saved remote host: this page's host check window. */
  onCheck?(row: ClientWorkstation): void;
};

/** A row as the menu draws it: the Mac app's host or the phone app's, its second line and the mark after it. */
type Row = { id: string; name: string; hint: string; current: boolean; badge?: string; checkable: boolean; reinstall?: boolean };
/** An address without its tailnet suffix: the scheme, the host's first label and a port that is not the default. */
function shortOrigin(origin: string) {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${shortHostName(url.hostname)}${url.port ? `:${url.port}` : ''}`;
  } catch {
    return origin;
  }
}
/** This Mac's own host that does not run: not installed, its install not finished, or not started. */
const idleLocal = (row: ClientWorkstation) => row.localPhase === 'running' ? undefined : row.localPhase;
/** The row's badge by its offline reason: unreachable, certificate, key and version failures each say which. */
function macBadge(row: ClientWorkstation) {
  const idle = idleLocal(row);
  if (idle) return localHost.phase[idle];
  if (row.status === 'host-mismatch') return offlineCopy.badge['host-mismatch'];
  if (row.status !== 'offline') return undefined;
  return (row.offlineReason && offlineCopy.badge[row.offlineReason as keyof typeof offlineCopy.badge]) || menu.offline;
}
/** An offline or unaddressed row says why (the existing probes' classification) instead of its address. */
function macHint(row: ClientWorkstation) {
  const reason = row.offlineReason;
  if (row.local) return menu.localHint;
  if (row.status === 'host-mismatch') return offlineCopy['host-mismatch'];
  if (!reason) return shortOrigin(row.origin);
  if (reason === 'unreachable') {
    let port = 443;
    try { port = Number(new URL(row.origin).port) || 443; } catch { /* a saved row's origin is a full origin; keep 443 */ }
    return offlineCopy.unreachable(port);
  }
  return offlineCopy[reason];
}
const macRow = (row: ClientWorkstation): Row => ({
  id: row.id, name: shortHostName(row.name), hint: macHint(row), current: row.current,
  badge: macBadge(row), checkable: !row.local && !row.legacy, reinstall: row.localPhase === 'unfinished',
});
const phoneBadges: Partial<Record<AppHost['status'], string>> = { offline: menu.offline, refused: menu.refused, revoked: menu.revoked };
/** The app's reason (offline, refused) under the name, else its address; a host that removed this phone: pair again. */
const phoneRow = (row: AppHost): Row => ({
  id: row.id, name: shortHostName(row.name), hint: row.status === 'revoked' ? menu.revokedHint : row.detail ?? shortOrigin(row.origin), current: row.current,
  badge: phoneBadges[row.status], checkable: false,
});

/**
 * The top bar's host menu (design workstation.js:47-57): the hosts, the shown one checked, and 「添加远程主机」; in the Mac
 * app each row ends in 「管理…」 (⋯).
 */
export function WorkstationMenu({ ref, hosts, phone, phoneList, onPhoneRead, own, disabled, icon: Icon, onAdd, onKeyRejected, onManage, onCheck }: WorkstationMenuProps) {
  const ownRef = useRef<HTMLDetailsElement>(null);
  const details = ref ?? ownRef;
  const [phoneOpening, setPhoneOpening] = useState<AppHost>();
  const current = phone ? phoneList?.find(row => row.current) : hosts?.current;
  const name = shortHostName(current?.name ?? own.name);
  const listed = phone ? phoneList?.map(phoneRow) : hosts?.rows?.map(macRow);
  const rows = listed?.length ? listed : undefined;
  const opening = phone ? phoneOpening : hosts?.opening;
  const waiting = Boolean(disabled || opening || hosts?.signingIn);
  // The shown host's state as a dot after its icon, where a phone's button is the icon alone:
  // the page's connection down (ConnectionBar's same source), or the host the menu last listed marked offline or refused.
  const link = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const badge = rows?.find(row => row.current)?.badge;
  const dot: 'on' | 'down' | 'off' = link.down ? 'down' : badge ? 'off' : 'on';
  const dotText = { down: '正在重连', off: badge ?? '' };

  /** Closes the menu and puts focus on its summary, where a dialog opened next returns it. */
  function close() {
    if (details.current) closeMenu(details.current);
  }

  async function choose(id: string) {
    const row = phone ? phoneList?.find(item => item.id === id) : hosts?.rows?.find(item => item.id === id);
    if (!row || row.current || !(phone || hosts)) return close();
    if (waiting) return;
    // Nothing to open yet: its page has 安装, 重新安装 or 启动.
    if (!phone && idleLocal(row as ClientWorkstation)) return manage(id);
    let result;
    if (phone) {
      setPhoneOpening(row as AppHost);
      try {
        result = await phone.switchTo(id);
      } catch (error) {
        result = { ok: false as const, code: 'failed' as const, message: menu.switchFailed(errorText(error)) };
      } finally {
        setPhoneOpening(undefined);
      }
    } else {
      result = await hosts!.open(row as ClientWorkstation);
      if (!result) return;
    }
    // Opened: this page is replaced or hidden now, so it shows a closed menu if it comes back.
    if (result.ok) {
      if (details.current) details.current.open = false;
      return;
    }
    close();
    toast(result.message, { tone: 'error', durationMs: 8000 });
    if (!phone && result.code === 'key-rejected' && !(row as ClientWorkstation).local) onKeyRejected(row as ClientWorkstation);
  }

  /** 「管理…」: the menu closes, and 设置 shows that host. */
  function manage(id: string) {
    const row = hosts?.rows?.find(item => item.id === id);
    close();
    if (row) onManage?.(row);
  }

  /** 「检查」: the menu closes and the host check window opens for that saved row. */
  function check(id: string) {
    const row = hosts?.rows?.find(item => item.id === id);
    close();
    if (row) onCheck?.(row);
  }

  /** 「重新安装」 on this Mac's half-installed host: the window switches to the launcher, whose row shows the rest. */
  async function reinstall() {
    close();
    const result = await settle(() => hosts!.bridge.localAction!('install'));
    if (!result.ok) toast(result.message, { tone: 'error', durationMs: 8000 });
  }

  return <details ref={details} className="shell-station-menu" onToggle={event => {
    if (!event.currentTarget.open) return;
    hosts?.refresh();
    onPhoneRead?.();
  }} {...menuClosing}>
    <summary className="shell-button" aria-label={menu.summary(name)} title={current?.origin ?? own.origin}
      aria-description={dot === 'on' ? undefined : dotText[dot]}>
      <Icon name="station" /><span>{name}</span>
      <span className="shell-station-dot" data-state={dot} aria-hidden="true" />
    </summary>
    <div className="shell-station-popover" role="group" aria-label={TERM.host} aria-busy={waiting || undefined}>
      {rows ? rows.map(row => {
        const option = <button type="button" className="shell-button shell-station-option"
          aria-current={row.current || undefined} aria-busy={opening?.id === row.id || undefined} aria-disabled={(waiting && !row.current) || undefined} disabled={disabled}
          onClick={() => void choose(row.id)}>
          <Icon name="station" /><span><strong>{row.name}</strong><small>{row.hint}</small></span>
          {opening?.id === row.id ? <span className="desktop-button-spinner" aria-hidden="true" />
            : row.current ? <Icon name="check" /> : row.badge && <small className="shell-station-offline">{row.badge}</small>}
        </button>;
        const reinstallButton = !phone && row.reinstall && hosts?.bridge.localAction
          ? <button type="button" className="shell-button shell-station-manage shell-station-check" disabled={disabled}
            onClick={() => void reinstall()}>{localHost.action.unfinished}</button> : undefined;
        const checkButton = !phone && onCheck && row.checkable
          ? <button type="button" className="shell-button shell-station-manage shell-station-check" disabled={disabled}
            onClick={() => check(row.id)}>{offlineCopy.check}</button> : undefined;
        const manageButton = !phone && onManage
          ? <button type="button" className="shell-button shell-station-manage" aria-label={menu.manageRow(row.name)} title={menu.manage}
            disabled={disabled} onClick={() => manage(row.id)}><Icon name="more" /></button> : undefined;
        return reinstallButton || checkButton || manageButton
          ? <div key={row.id} className="shell-station-row">{option}{reinstallButton}{checkButton}{manageButton}</div>
          : <Fragment key={row.id}>{option}</Fragment>;
      }) : <button type="button" className="shell-button shell-station-option" aria-current="true" disabled={disabled} onClick={close}>
        <Icon name="station" /><span><strong>{name}</strong><small>{own.local ? menu.localHint : own.origin}</small></span><Icon name="check" />
      </button>}
      {opening && <p className="shell-visually-hidden" role="status">{menu.opening(opening.name)}</p>}
      {(hosts || phone) && <div className="shell-station-footer">
        <button type="button" className="shell-button" disabled={waiting} onClick={() => {
          close();
          if (phone) phone.openList();
          else onAdd();
        }}><Icon name="plus" />{phone ? menu.phoneAdd : menu.add}</button>
      </div>}
    </div>
  </details>;
}
