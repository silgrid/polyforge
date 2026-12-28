import type { ComponentType } from 'react';
import { roveFocus, useMenu } from '@polyforge/ui/kit/browser';
import { themeChoices } from '@polyforge/ui/kit/theme';
import type { ThemeChoice } from '@polyforge/ui/kit/theme';

/** 跟随系统 has its own half-filled mark, so the button tells it from a fixed palette. */
const choiceIcons = { system: 'auto', light: 'sun', mist: 'mist', dark: 'moon' } as const;
type ThemeIcon = ComponentType<{ name: (typeof choiceIcons)[ThemeChoice] | 'check' }>;

export function ThemeMenu({ value, onChange, icon: Icon }: { value: ThemeChoice; onChange: (choice: ThemeChoice) => void; icon: ThemeIcon }) {
  const { id, open, setOpen, root, popup, items, triggerProps, close } = useMenu('button',
    list => list.find(item => item.ariaChecked === 'true')?.focus({ preventScroll: true }));
  const label = themeChoices.find(([choice]) => choice === value)?.[1] ?? themeChoices[0][1];

  return <div ref={root} className="shell-theme-menu"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button {...triggerProps} aria-haspopup="menu" className="shell-button shell-icon-button shell-theme" aria-label={`主题：${label}`} title={`主题：${label}`}>
      <Icon name={choiceIcons[value]} />
    </button>
    {open && <div ref={popup} id={id} className="shell-group-popover shell-theme-popover" role="menu" aria-label="主题" onKeyDown={event => roveFocus(event, items())}>
      {themeChoices.map(([choice, name]) => <button key={choice} type="button" role="menuitemradio" tabIndex={-1}
        className="shell-button" aria-checked={choice === value} onClick={() => { close(); onChange(choice); }}>
        <Icon name={choiceIcons[choice]} /><span>{name}</span>{choice === value && <Icon name="check" />}
      </button>)}
    </div>}
  </div>;
}
