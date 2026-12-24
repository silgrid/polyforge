import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../ui/Button.tsx';
import { InlineGroup, useInlineGroup } from './inline.tsx';
import './unfold.css';

/*
 * What a desktop's settings row opens under itself: a form on one line with its key and 「取消」, or the rest of what the
 * row's name stands for. The rows above it stay; it comes into view whole where it fits.
 */

/** Scrolls the element into view when it shows, and again when `ready` changes (its contents were read). */
export function useReveal<E extends HTMLElement>(ready: unknown = true) {
  const box = useRef<E>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, [ready]);
  return box;
}

type FormProps<V extends Record<string, unknown>> = {
  /** The form's starting draft. */
  values: V;
  validate?: (draft: V) => string | undefined;
  onSave: (draft: V) => void | Promise<void>;
  /** The form's fields, with layout="bare" (a placeholder says what each is). */
  children: ReactNode;
};

/** The form; `onClose` hears Esc, 「取消」 and (`left`) the focus leaving it. */
export function RowForm<V extends Record<string, unknown>>({ label, submit, onClose, children, ...form }: FormProps<V> & {
  label: string; submit: string; onClose: (left: boolean) => void;
}) {
  const box = useReveal<HTMLDivElement>();
  return <div className="pf-set-row pf-set-form" ref={box}>
    <InlineGroup adding autoFocus label={label} onCancel={(left = false) => onClose(left)} {...form}>
      {children}<FormKeys submit={submit} onCancel={() => onClose(false)} />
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
  const close = (left: boolean) => { refocus.current = !left; setOpen(false); };
  return open ? <RowForm {...form} label={groupLabel} submit="添加" onClose={close} onSave={async draft => { await onSave(draft); close(false); }} />
    : <div className="pf-set-row"><button ref={button} type="button" className="pf-set-link" disabled={disabled} onClick={() => setOpen(true)}>{label}</button></div>;
}

/** A row whose name opens what the page then gives as `under` (an Under, a RowForm); `children` are its controls. */
export function FoldRow({ label, sub, open, onToggle, children, under }: {
  label: ReactNode; sub?: ReactNode; open: boolean; onToggle: () => void; children?: ReactNode; under: ReactNode;
}) {
  return <>
    <div className="pf-set-row">
      <button type="button" className="pf-set-fold" aria-expanded={open} onClick={onToggle}>{label}{sub && <small>{sub}</small>}</button>
      {children && <div className="pf-set-row-control">{children}</div>}
    </div>
    {under}
  </>;
}

/** What belongs to the row above it. */
export function Under({ children, ready, label }: { children: ReactNode; ready?: unknown; label?: string }) {
  const box = useReveal<HTMLDivElement>(ready);
  return <div ref={box} className="pf-set-under" role={label ? 'group' : undefined} aria-label={label}>{children}</div>;
}

/** The small 「×」 at a row's end; `label` says what it takes away. */
export function CrossButton({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) {
  return <button type="button" className="pf-set-cross" aria-label={label} title={label} disabled={disabled} onClick={onClick}>×</button>;
}
