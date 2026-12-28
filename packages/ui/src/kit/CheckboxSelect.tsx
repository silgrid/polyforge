import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { roveFocus, useMenu } from './menu.ts';
import './list-filters.css';

/** Offered above the options, e.g. 全部 (every value). */
export type CheckboxPreset = { label: string; values: readonly string[] };

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(value => b.includes(value));

/** At least one option stays selected: the last checked box, and a preset already in effect, are disabled. */
export function CheckboxSelect({ label, options, selected, onChange, summary, spoken = summary, presets = [], className }: {
  label: string;
  options: readonly string[];
  selected: readonly string[];
  /** In `options` order. */
  onChange: (values: string[]) => void;
  /** The button's face. */
  summary: string;
  /** For the accessible name, when the face is shorter (状态 for 全部状态). */
  spoken?: string;
  presets?: readonly CheckboxPreset[];
  className?: string;
}) {
  const { id, open, root, popup, items, triggerProps } = useMenu('input', (list, byKey) => { if (byKey) list[0]?.focus(); });
  const change = (values: string[]) => {
    onChange(values);
    // A box the change disables drops focus: keep it in the popover.
    requestAnimationFrame(() => {
      if (popup.current && !popup.current.contains(document.activeElement)) popup.current.focus();
    });
  };
  const toggle = (value: string, on: boolean) => {
    const next = on ? [...selected, value] : selected.filter(item => item !== value);
    change(options.filter(option => next.includes(option)));
  };

  return <div ref={root} className={`checkbox-select${className ? ` ${className}` : ''}`}>
    <button {...triggerProps} aria-haspopup="true" className="list-filter-select checkbox-select-button" aria-label={`${label}：${spoken}`}
      title={selected.join('、')}>{summary}</button>
    {open && <div ref={popup} id={id} className="checkbox-select-popup" role="group" aria-label={label}
      tabIndex={-1} onKeyDown={event => roveFocus(event, items())}>
      {presets.map(preset => {
        const active = sameSet(preset.values, selected);
        return <label key={preset.label} className="checkbox-select-option checkbox-select-preset">
          <input type="checkbox" checked={active} disabled={active}
            onChange={() => change(options.filter(option => preset.values.includes(option)))} />{preset.label}
        </label>;
      })}
      {presets.length > 0 && <hr className="checkbox-select-rule" />}
      {options.map(option => {
        const checked = selected.includes(option);
        return <label key={option} className="checkbox-select-option">
          <input type="checkbox" checked={checked} disabled={checked && selected.length === 1}
            onChange={event => toggle(option, event.target.checked)} />{option}
        </label>;
      })}
    </div>}
  </div>;
}

/** `title`: its tooltip in the list. */
export type Choice = { value: string; label: string; title?: string };
/** A group without a `label` lists its choices bare. */
export type ChoiceGroup = { key: string; label?: string; choices: readonly Choice[] };

/** `summary`, the button's face, may be shorter than the choice it names (类型 for 全部类型). */
export function ChoiceSelect({ label, groups, value, onChange, summary, spoken, title, disabled, className }: {
  label: string;
  groups: readonly ChoiceGroup[];
  value: string;
  onChange: (value: string) => void;
  summary: string;
  /** For the accessible name; the selected choice's label by default. */
  spoken?: string;
  title?: string;
  disabled?: boolean;
  className?: string;
}) {
  const choices = groups.flatMap(group => group.choices);
  const { id, open, root, popup, items, triggerProps, close } = useMenu('input', (list, byKey) => {
    if (byKey) (list.find(input => (input as HTMLInputElement).checked) ?? list[0])?.focus();
  });
  const choose = (next: string) => {
    if (next !== value) onChange(next);
    close();
  };
  const said = spoken ?? choices.find(choice => choice.value === value)?.label ?? summary;
  const keyDown = (event: KeyboardEvent) => {
    const list = items() as HTMLInputElement[];
    // Also keeps a radio's own arrow keys from checking the next one: a choice is made with Space or Enter.
    if (roveFocus(event, list)) return;
    const at = list.indexOf(document.activeElement as HTMLInputElement);
    if (event.key === 'Enter' && at >= 0) {
      event.preventDefault();
      choose(list[at].value);
    } else if (event.key.length === 1 && event.key !== ' ' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const letter = event.key.toLocaleLowerCase();
      const text = (input: HTMLInputElement) => (input.closest('label')?.textContent ?? '').toLocaleLowerCase();
      const next = [...list.slice(at + 1), ...list.slice(0, at + 1)].find(input => text(input).startsWith(letter));
      if (next) {
        event.preventDefault();
        next.focus();
      }
    }
  };
  const radio = (choice: Choice) => <label key={choice.value} className="checkbox-select-option" title={choice.title}>
    {/* On click, not change: a click on the checked one closes the popover too. */}
    <input type="radio" name={id} value={choice.value} checked={choice.value === value} readOnly onClick={() => choose(choice.value)} />
    <span className="choice-select-label">{choice.label}</span>
  </label>;

  return <div ref={root} className={`checkbox-select choice-select${className ? ` ${className}` : ''}`}>
    <button {...triggerProps} aria-haspopup="true" className="list-filter-select checkbox-select-button" aria-label={`${label}：${said}`}
      title={title} disabled={disabled}>{summary}</button>
    {open && <div ref={popup} id={id} className="checkbox-select-popup choice-select-popup" role="group" aria-label={label}
      tabIndex={-1} onKeyDown={keyDown}>
      {groups.map(group => group.label === undefined ? group.choices.map(radio)
        : <div key={group.key} className="choice-select-group" role="group" aria-label={group.label}>
          <div className="choice-select-heading" aria-hidden="true" title={group.label}>{group.label}</div>
          {group.choices.map(radio)}
        </div>)}
    </div>}
  </div>;
}

const editable = (target: EventTarget | null) => target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select, [contenteditable]') !== null);

/**
 * Where the list column is narrow (list-filters.css, by the toolbar's container width) it collapses to a magnifier that
 * is still the search box itself, so the keyboard and screen readers meet one control.
 */
export function ListSearch({ label, value, onChange, icon, className }: {
  /** The accessible name and the placeholder. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  icon: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      const box = input.current;
      if (event.key !== '/' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || editable(event.target)) return;
      // Another view's search stays out of a 「/」 on this page.
      const page = box?.closest('main');
      if (!box || !box.checkVisibility({ visibilityProperty: true })) return;
      if (event.target !== document.body && !(event.target instanceof Node && page?.contains(event.target))) return;
      event.preventDefault();
      box.focus();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return <label className={`list-search${className ? ` ${className}` : ''}`} data-open={open ? '' : undefined}
    data-filled={value ? '' : undefined} onClick={() => setOpen(true)}>
    {icon}
    <input ref={input} type="search" aria-label={label} placeholder={label} value={value} aria-keyshortcuts="/"
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
      onChange={event => { setOpen(true); onChange(event.target.value); }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || (!value && !open)) return;
        event.preventDefault();
        event.stopPropagation();
        if (value) onChange('');
        else setOpen(false);
      }} />
  </label>;
}
