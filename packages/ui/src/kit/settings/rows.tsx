import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { InlineGroup, useInlineGroup } from './inline.tsx';
import { Button, Icon } from './ui.tsx';
import './rows.css';

/*
 * What a desktop's settings row opens under itself: a form on one line with its key and 「取消」, or the rest of what the
 * row's name stands for. The rows above it stay; it comes into view whole where it fits.
 */

/** A ref for what opens in place: it scrolls into view, and again as its contents arrive. */
export function reveal(node: HTMLElement | null) {
  if (!node) return;
  const show = () => node.scrollIntoView({ block: 'nearest' });
  show();
  const watch = new ResizeObserver(show);
  watch.observe(node);
  return () => watch.disconnect();
}

/** The one row of a list that is open: `fold(id)` gives a FoldRow its state. */
export function useFold() {
  const [shown, show] = useState<string>();
  return (id: string) => ({ open: shown === id, onToggle: () => show(shown === id ? undefined : id) });
}

/** A list's row: its name opens its values in place, under it (no children: nothing to open); `note` is a muted line under the name; `still`: what it opens keeps growing, so the list does not scroll to it. */
export function FoldRow({ name, note, control, still, open = false, onToggle, children, ...data }: {
  name: ReactNode; note?: ReactNode; control?: ReactNode; still?: boolean; open?: boolean; onToggle?: () => void; children?: ReactNode;
  role?: string; 'aria-label'?: string; 'data-status'?: string;
}) {
  const title = <>{name}{note && <small>{note}</small>}</>;
  return <div ref={open && !still ? reveal : undefined} className="pf-fold" {...data}>
    <div className="pf-set-row">
      {children ? <button type="button" className="pf-fold-name" aria-expanded={open} onClick={onToggle}>{title}</button> : <span className="pf-fold-name">{title}</span>}
      {control && <div className="pf-set-row-control">{control}</div>}
    </div>
    {open && children && <div className="pf-set-under">{children}</div>}
  </div>;
}

/** What belongs to the row above it, where that row is no FoldRow. */
export const Under = ({ children, label }: { children: ReactNode; label?: string }) =>
  <div ref={reveal} className="pf-set-under" role={label && 'group'} aria-label={label}>{children}</div>;

type FormProps<V extends Record<string, unknown>> = {
  /** The form's starting draft. */
  values: V;
  validate?: (draft: V) => string | undefined;
  onSave: (draft: V) => void | Promise<void>;
  /** The form's fields, with layout="bare" (a placeholder says what each is). */
  children: ReactNode;
};

/** The form; only Esc and 「取消」 close it (`onClose`), never the focus leaving it. */
export function RowForm<V extends Record<string, unknown>>({ label, submit, onClose, children, ...form }: FormProps<V> & {
  label: string; submit: string; onClose: () => void;
}) {
  return <div className="pf-set-row pf-set-form" ref={reveal}>
    <InlineGroup adding autoFocus keepOnLeave label={label} onCancel={onClose} {...form}>
      {children}<FormKeys submit={submit} onCancel={onClose} />
    </InlineGroup>
  </div>;
}

function FormKeys({ submit, onCancel }: { submit: string; onCancel: () => void }) {
  const { save, saving } = useInlineGroup();
  return <span className="pf-set-form-keys">
    <Button size="small" kind="primary" disabled={saving} aria-busy={saving || undefined} onClick={save}>{submit}</Button>
    <Button size="small" onClick={onCancel}>取消</Button>
  </span>;
}

/** 「添加…」 as a list's last row: its form takes the row's place; closed, the row takes the focus back. */
export function AddRow<V extends Record<string, unknown>>({ label, groupLabel = label, disabled, onSave, ...form }: FormProps<V> & {
  label: string;
  /** The form's accessible name. */
  groupLabel?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const refocus = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open && refocus.current) button.current?.focus();
    refocus.current = false;
  }, [open]);
  const close = () => { refocus.current = true; setOpen(false); };
  return open ? <RowForm {...form} label={groupLabel} submit="添加" onClose={close} onSave={async draft => { await onSave(draft); close(); }} />
    : <div className="pf-set-row"><button ref={button} type="button" className="pf-set-link" disabled={disabled} onClick={() => setOpen(true)}>{label}</button></div>;
}

/** × at a list row's end; `label` says what goes. */
export const RemoveButton = ({ label, ...button }: { label: string; disabled?: boolean; onClick: () => void }) =>
  <Button size="small" kind="icon" icon={<Icon name="close" />} aria-label={label} title={label} {...button} />;
