import { createContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/*
 * The settings pages' card layout: one centered column of cards, each section's title above its card, rows with the
 * label on the left and the control at the right edge, a 「?」 with its explanation, and a folded 高级 section.
 * Styles are in apps/desktop/src/renderer/settings-view.css (.pf-set-*), on the client's theme tokens.
 */

/** The ids a SettingRow gives its controls: its label's control id and its explanation id (for aria-describedby). */
export type SettingRowContextValue = { controlId?: string; helpId?: string };
export const SettingRowContext = createContext<SettingRowContextValue>({});

/** The centered column a settings page writes in. */
export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `pf-set-page ${className}` : 'pf-set-page'}>{children}</div>;
}

/** One bordered card holding a section's rows and blocks. */
export function SettingsCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `pf-set-card ${className}` : 'pf-set-card'}>{children}</div>;
}

/**
 * A settings section: its title above a card, its actions at the title's right. `id` is the section target
 * openSettings(page, { section }) scrolls to.
 */
export function SettingsSection({ title, help, actions, id, className, children }: {
  title?: ReactNode;
  /** Explanation behind a 「?」 beside the title. */
  help?: ReactNode;
  actions?: ReactNode;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const hasHelp = help !== undefined && help !== null && help !== false && help !== '';
  return <section className={className ? `pf-set-group ${className}` : 'pf-set-group'}
    data-settings-section={id} aria-labelledby={title === undefined ? undefined : titleId}>
    {(title !== undefined || actions) && <header className="pf-set-group-head">
      {title !== undefined && <>
        <h3 id={titleId} className="pf-set-group-title"><span>{title}</span></h3>
        {hasHelp && <HelpTip>{help}</HelpTip>}
      </>}
      {actions && <div className="pf-set-group-actions">{actions}</div>}
    </header>}
    <SettingsCard>{children}</SettingsCard>
  </section>;
}

/**
 * A 「?」 trigger and its explanation. A click toggles the explanation, the pointer hovering shows it, and the open
 * state is held here rather than by `:focus`. The trigger sits outside the control's `<label>`, so the control's
 * readable name stays its label; `controlId` links the explanation to the control with aria-describedby; without it,
 * it links to the controls in the `.pf-set-row` it sits in (the row's control column).
 * The explanation is a top-layer popover, placed above the trigger when it fits and below otherwise, and kept inside
 * `.pf-settings-content` so the scrolling content cannot clip it or let it pass the screen edges.
 */
export function HelpTip({ children, controlId, label, className, id: providedId }: {
  children: ReactNode;
  controlId?: string;
  /** The explanation's element id; SettingRow passes its help id so controls can list it in aria-describedby. */
  id?: string;
  /** Accessible name of the trigger; the wording is 「说明：<text>」 when the explanation is a string. */
  label?: string;
  className?: string;
}) {
  const autoId = useId();
  const id = providedId ?? autoId;
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const trigger = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const visible = open || (hovered && !dismissed);
  const text = typeof children === 'string' ? children : undefined;
  const name = label ?? (text === undefined ? '说明' : `说明：${text}`);

  useEffect(() => {
    const controls: HTMLElement[] = [];
    if (controlId) {
      const control = document.getElementById(controlId);
      if (control) controls.push(control);
    } else {
      const right = trigger.current?.closest('.pf-set-row')?.querySelector<HTMLElement>('.pf-set-row-control');
      if (right) controls.push(...right.querySelectorAll<HTMLElement>(
        'input:not([type="hidden"]), select, textarea, button, a[href], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="slider"]'));
    }
    if (!controls.length) return;
    const linked: HTMLElement[] = [];
    for (const control of controls) {
      const previous = (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      if (previous.includes(id)) continue;
      control.setAttribute('aria-describedby', [...previous, id].join(' '));
      linked.push(control);
    }
    return () => {
      for (const control of linked) {
        const next = (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(item => item && item !== id);
        if (next.length) control.setAttribute('aria-describedby', next.join(' '));
        else control.removeAttribute('aria-describedby');
      }
    };
  });

  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setDismissed(true);
    };
    const onDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (trigger.current?.contains(event.target) || popup.current?.contains(event.target)) return;
      setOpen(false);
      setDismissed(true);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [visible]);

  useLayoutEffect(() => {
    const box = popup.current;
    const anchor = button.current;
    if (!box || !anchor) return;
    if (!visible) {
      if (box.matches(':popover-open')) box.hidePopover();
      return;
    }
    if (!box.matches(':popover-open')) box.showPopover();
    const place = () => {
      const content = anchor.closest('.pf-settings-content') ?? anchor.closest('.pf-settings');
      const bounds = content?.getBoundingClientRect();
      const rect = bounds
        ? { left: Math.max(0, bounds.left), top: Math.max(0, bounds.top), right: Math.min(window.innerWidth, bounds.right), bottom: Math.min(window.innerHeight, bounds.bottom) }
        : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const margin = 8;
      box.style.maxWidth = `${Math.max(0, Math.min(240, rect.right - rect.left - 2 * margin))}px`;
      box.style.maxHeight = `${Math.max(40, rect.bottom - rect.top - 2 * margin)}px`;
      box.style.left = '0px';
      box.style.top = '0px';
      const measured = box.getBoundingClientRect();
      const at = anchor.getBoundingClientRect();
      const gap = 6;
      const above = at.top - rect.top - margin - gap;
      const below = rect.bottom - at.bottom - margin - gap;
      let top: number;
      if (measured.height <= above) {
        top = at.top - gap - measured.height;
      } else if (measured.height <= below) {
        top = at.bottom + gap;
      } else if (above >= below) {
        box.style.maxHeight = `${Math.max(40, above)}px`;
        top = at.top - gap - box.getBoundingClientRect().height;
      } else {
        box.style.maxHeight = `${Math.max(40, below)}px`;
        top = at.bottom + gap;
      }
      const height = box.getBoundingClientRect().height;
      top = Math.max(rect.top + margin, Math.min(top, rect.bottom - margin - height));
      const width = box.getBoundingClientRect().width;
      const left = Math.max(rect.left + margin, Math.min(at.left - 12, rect.right - margin - width));
      box.style.left = `${Math.round(left)}px`;
      box.style.top = `${Math.round(top)}px`;
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(anchor);
    resize.observe(box);
    const content = anchor.closest('.pf-settings-content');
    if (content) resize.observe(content);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [visible]);

  function toggle() {
    if (open) {
      setOpen(false);
      setDismissed(true);
    } else {
      setOpen(true);
      setDismissed(false);
    }
  }

  return <>
    <span ref={trigger} className={className ? `pf-set-tip ${className}` : 'pf-set-tip'}
      data-open={open || undefined} data-visible={visible || undefined}
      onMouseEnter={() => { setHovered(true); setDismissed(false); }}
      onMouseLeave={() => { setHovered(false); setDismissed(false); }}>
      <button ref={button} type="button" className="pf-set-tip-button" aria-label={name} aria-expanded={visible}
        aria-controls={id} onMouseDown={event => event.preventDefault()} onClick={toggle}>
        <span className="pf-set-tip-mark" aria-hidden="true">?</span></button>
    </span>
    <div ref={popup} id={id} role="tooltip" className="pf-set-tip-bubble" popover="manual"
      onToggle={event => {
        if (event.currentTarget === event.target && event.newState === 'closed') {
          setOpen(false);
          setDismissed(true);
        }
      }}>{children}</div>
  </>;
}

/** One row: its label on the left, its control at the right edge, an optional error under the control. */
export function SettingRow({ label, help, htmlFor, controlId, error, children, className }: {
  label: ReactNode;
  /** Explanation beside the label; its 「?」 is linked to the control (or a row's controls) by aria-describedby. */
  help?: ReactNode;
  /** The control's id: labels it and links `help` to it. */
  htmlFor?: string;
  /** The control's id for `help` when the label does not point at it (for example a group of controls). */
  controlId?: string;
  error?: string;
  children?: ReactNode;
  className?: string;
}) {
  const hasHelp = help !== undefined && help !== null && help !== false && help !== '';
  const autoId = useId();
  const helpId = useId();
  const labelFor = htmlFor ?? (controlId ? undefined : autoId);
  return <div className={className ? `pf-set-row ${className}` : 'pf-set-row'}>
    <div className="pf-set-row-label">
      {labelFor ? <label htmlFor={labelFor} onMouseDown={event => event.preventDefault()}>{label}</label> : <span>{label}</span>}
      {hasHelp && <HelpTip id={helpId} controlId={controlId ?? htmlFor}>{help}</HelpTip>}
    </div>
    <SettingRowContext.Provider value={{ controlId: labelFor, helpId: hasHelp ? helpId : undefined }}>
      <div className="pf-set-row-control">
        {children}
        {error && <span className="pf-set-row-error" role="alert">{error}</span>}
      </div>
    </SettingRowContext.Provider>
  </div>;
}

/** A full-width block inside a card (a flow, a table, a list). */
export function SettingBlock({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `pf-set-block ${className}` : 'pf-set-block'}>{children}</div>;
}

/** A long list inside a card: on a desktop it scrolls there, the page does not. `tall`: the page's one list. */
export function ScrollList({ children, tall }: { children: ReactNode; tall?: boolean }) {
  return <div className="pf-set-scroll" data-tall={tall || undefined}>{children}</div>;
}

/**
 * A card folded under a summary, collapsed by default. `changed` states how many settings inside differ from their
 * defaults; `open` controls it, and `defaultOpen` opens it on mount (a section a health fix points into).
 */
export function Advanced({ title = '高级', changed, defaultOpen = false, open, onOpenChange, id, className, children }: {
  title?: string;
  changed?: number;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const [local, setLocal] = useState(defaultOpen);
  const shown = open ?? local;
  function toggle() {
    const next = !shown;
    if (open === undefined) setLocal(next);
    onOpenChange?.(next);
  }
  return <section className={className ? `pf-set-group ${className}` : 'pf-set-group'} data-settings-section={id}>
    <details className="pf-set-card pf-set-advanced" open={shown}>
      <summary className="pf-set-advanced-summary" aria-expanded={shown}
        onClick={event => { event.preventDefault(); toggle(); }}>
        <span className="pf-set-advanced-title">{title}</span>
        {changed !== undefined && changed > 0 && <span className="pf-set-advanced-changed">已改 {changed} 项</span>}
      </summary>
      <div className="pf-set-advanced-body">{children}</div>
    </details>
  </section>;
}
