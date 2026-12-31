import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { MenuPopup } from './MenuPopup.tsx';
import { Button } from './ui/Button.tsx';
import { DownIcon } from './ui/icons.tsx';

export type SaveChoice = {
  next: string;
  overwrite?: string;
  note?: string;
};

export type SaveMenuProps = {
  dropdown?: boolean;
  busy?: boolean;
  disabled?: boolean;
  'aria-describedby'?: string;
  onOpen: () => Promise<SaveChoice | undefined> | SaveChoice | undefined;
  onChoose: (overwrite: boolean) => void;
};

export function SaveMenu({ dropdown, busy, disabled, 'aria-describedby': describedBy, onOpen, onChoose }: SaveMenuProps) {
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const [menu, setMenu] = useState<SaveChoice>();

  useEffect(() => {
    if (disabled || busy) setMenu(undefined);
  }, [disabled, busy]);

  async function open() {
    if (wasOpen.current) {
      wasOpen.current = false;
      return;
    }
    const choice = await onOpen();
    if (choice && trigger.current?.isConnected) setMenu(choice);
  }

  function close(reason?: 'escape') {
    setMenu(undefined);
    if (reason === 'escape') trigger.current?.focus({ preventScroll: true });
  }

  function choose(overwrite: boolean) {
    setMenu(undefined);
    onChoose(overwrite);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' || menu || !dropdown) return;
    event.preventDefault();
    void open();
  }

  return <>
    <Button ref={trigger} kind="primary" className={dropdown ? 'pf-save-trigger' : undefined} busy={busy} disabled={disabled}
      aria-describedby={describedBy}
      aria-haspopup={dropdown ? 'menu' : undefined}
      aria-expanded={dropdown ? Boolean(menu) : undefined}
      aria-controls={dropdown && menu ? menuId : undefined}
      onPointerDown={dropdown ? () => { wasOpen.current = Boolean(menu); } : undefined}
      onKeyDown={dropdown ? onKeyDown : undefined}
      onClick={() => void open()}>
      {dropdown ? <><span>保存</span><DownIcon className="shell-icon pf-save-caret" strokeWidth={1.5} /></> : '保存'}
    </Button>
    {menu && trigger.current && <MenuPopup id={menuId} anchor={trigger.current} label="保存方式" prefer="below" align="end"
      className="pf-save-menu" onClose={close}>
      {menu.overwrite && <button type="button" role="menuitem" className="pf-save-item" onClick={() => choose(true)}>
        <strong>覆盖</strong><small>{menu.overwrite}</small>
      </button>}
      <button type="button" role="menuitem" className="pf-save-item" onClick={() => choose(false)}>
        <strong>新版本</strong><small>{menu.next}</small>
      </button>
      {menu.note && <p className="pf-save-note">{menu.note}</p>}
    </MenuPopup>}
  </>;
}
