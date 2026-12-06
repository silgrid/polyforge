import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentType, KeyboardEvent } from 'react';
import { themeChoices } from './ui/theme.ts';
import type { ThemeChoice } from './ui/theme.ts';

/** A choice's icon: 跟随系统 its own half-filled 「自动」 mark, so the button tells it from a fixed palette. */
const choiceIcons = { system: 'auto', light: 'sun', mist: 'mist', dark: 'moon' } as const;
type ThemeIcon = ComponentType<{ name: (typeof choiceIcons)[ThemeChoice] | 'check' }>;

/**
 * The top bar's theme menu (owner 12-06: a drop-down that shows an icon), on a desktop and a phone alike: the button
 * shows the current choice's icon; it opens below the button, its right edge at the button's, the four choices of
 * 设置 › 界面 › 外观 (ui/theme.ts themeChoices) with their icons and names, the current one checked. A pick applies and
 * is saved at once (App's setTheme); Esc, a click outside or the focus leaving close it. ↑ ↓ Home End move between the
 * choices, as in the session's permission menu (SessionPermissions.tsx).
 */
export function ThemeMenu({ value, onChange, icon: Icon }: { value: ThemeChoice; onChange: (choice: ThemeChoice) => void; icon: ThemeIcon }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const label = themeChoices.find(([choice]) => choice === value)?.[1] ?? themeChoices[0][1];

  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  return <div ref={box} className="shell-theme-menu"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={button} type="button" className="shell-button shell-icon-button shell-theme" aria-label={`主题：${label}`}
      title={`主题：${label}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(!open)} onKeyDown={event => {
        if (event.key === 'ArrowDown' && !open) { event.preventDefault(); setOpen(true); }
      }}>
      <Icon name={choiceIcons[value]} />
    </button>
    {open && <div id={menuId} className="shell-group-popover shell-theme-popover" role="menu" aria-label="主题" onKeyDown={navigate}>
      {themeChoices.map(([choice, name]) => <button key={choice} type="button" role="menuitemradio" tabIndex={-1}
        className="shell-button" aria-checked={choice === value} onClick={() => { close(); onChange(choice); }}>
        <Icon name={choiceIcons[choice]} /><span>{name}</span>{choice === value && <Icon name="check" />}
      </button>)}
    </div>}
  </div>;
}
