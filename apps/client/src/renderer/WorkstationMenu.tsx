import { useRef } from 'react';
import type { ComponentType, RefObject } from 'react';
import type { ClientWorkstation } from '../shared/client-app-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { ClientHosts } from './client-workstations.ts';
import { toast } from './ui/index.ts';
import './workstations.css';

type MenuIcon = ComponentType<{ name: 'station' | 'chevron' | 'check' | 'plus' }>;
const { menu } = WORKSTATION_COPY;

export type WorkstationMenuProps = {
  /** The menu's <details>, so the page can close it when a dialog or the settings open. */
  ref?: RefObject<HTMLDetailsElement | null>;
  /** The Mac app's hosts; without them (an older app, a browser) the menu lists the page's own host only. */
  hosts?: ClientHosts;
  /** The page's own host, shown until the host list arrives and without one. */
  own: { name: string; origin: string; local: boolean };
  /** While the page restores its login. */
  disabled?: boolean;
  icon: MenuIcon;
  /** 「添加远程主机」: the add dialog, which returns focus to this menu's summary. */
  onAdd(): void;
  /** `row` refused its saved key: ask for its address and key again. */
  onKeyRejected(row: ClientWorkstation): void;
};

/** The top bar's host menu (design workstation.js:47-57): the hosts, the shown one checked, and 「添加远程主机」. */
export function WorkstationMenu({ ref, hosts, own, disabled, icon: Icon, onAdd, onKeyRejected }: WorkstationMenuProps) {
  const ownRef = useRef<HTMLDetailsElement>(null);
  const details = ref ?? ownRef;
  const current = hosts?.current;
  const name = current?.name ?? own.name;
  const rows = hosts?.rows?.length ? hosts.rows : undefined;
  const waiting = Boolean(disabled || hosts?.opening || hosts?.signingIn);

  /** Closes the menu and puts focus on its summary, where a dialog opened next returns it. */
  function close() {
    const element = details.current;
    if (!element) return;
    element.open = false;
    element.querySelector('summary')?.focus();
  }

  async function choose(row: ClientWorkstation) {
    if (row.current || !hosts) return close();
    if (waiting) return;
    const result = await hosts.open(row);
    if (!result) return;
    // Opened: this window is hidden now, so it shows a closed menu when it comes back.
    if (result.ok) {
      if (details.current) details.current.open = false;
      return;
    }
    close();
    toast(result.message, { tone: 'error', durationMs: 8000 });
    if (result.code === 'key-rejected' && !row.local) onKeyRejected(row);
  }

  return <details ref={details} className="shell-station-menu" onToggle={event => {
    if (event.currentTarget.open) hosts?.refresh();
  }} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }} onKeyDown={event => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.preventDefault();
      close();
    }
  }}>
    <summary className="shell-button" aria-label={menu.summary(name)} title={current?.origin ?? own.origin}>
      <Icon name="station" /><span>{name}</span><Icon name="chevron" />
    </summary>
    <div className="shell-station-popover" role="group" aria-label={TERM.host} aria-busy={waiting || undefined}>
      {rows ? rows.map(row => <button key={row.id} type="button" className="shell-button shell-station-option"
        aria-current={row.current || undefined} aria-disabled={(waiting && !row.current) || undefined} disabled={disabled}
        onClick={() => void choose(row)}>
        <Icon name="station" /><span><strong>{row.name}</strong><small>{row.local ? menu.localHint : row.origin}</small></span>
        {row.current ? <Icon name="check" /> : row.status === 'offline' && <small className="shell-station-offline">{menu.offline}</small>}
      </button>) : <button type="button" className="shell-button shell-station-option" aria-current="true" disabled={disabled} onClick={close}>
        <Icon name="station" /><span><strong>{name}</strong><small>{own.local ? menu.localHint : own.origin}</small></span><Icon name="check" />
      </button>}
      {hosts?.opening && <p className="shell-station-status" role="status">{menu.opening(hosts.opening.name)}</p>}
      {hosts && <div className="shell-station-footer">
        <button type="button" className="shell-button" disabled={waiting} onClick={() => { close(); onAdd(); }}>
          <Icon name="plus" />{menu.add}
        </button>
      </div>}
    </div>
  </details>;
}
