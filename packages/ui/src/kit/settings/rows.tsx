import { Fragment, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { InlineGroup, useInlineGroup } from './inline.tsx';
import { Button } from '../ui/index.ts';
import { Icon } from './ui.tsx';
import './rows.css';

export const Dotted = ({ text }: { text: string }) => text.split(' · ').map((part, index, all) => <Fragment key={index}>
  {index > 0 && ' '}<span className="pf-set-part">{part}{index < all.length - 1 && ' ·'}</span></Fragment>);

export const Pathlike = ({ text }: { text: string }) => text.split(/(?<=[/_])(?![/_])/).map((part, index) => <Fragment key={index}>{part}<wbr /></Fragment>);

export function reveal(node: HTMLElement | null) {
  if (!node) return;
  const show = () => node.scrollIntoView({ block: 'nearest' });
  show();
  const watch = new ResizeObserver(show);
  watch.observe(node);
  return () => watch.disconnect();
}

export function useFold() {
  const [shown, show] = useState<string>();
  return (id: string) => ({ open: shown === id, onToggle: () => show(shown === id ? undefined : id) });
}

export function FoldRow({ name, note, control, still, open = false, onToggle, children, ...data }: {
  name: ReactNode; note?: ReactNode; control?: ReactNode; still?: boolean; open?: boolean; onToggle?: () => void; children?: ReactNode;
  role?: string; 'aria-label'?: string; 'data-status'?: string;
}) {
  const title = <>{name}{note && <small>{typeof note === 'string' ? <Dotted text={note} /> : note}</small>}</>;
  return <div ref={open && !still ? reveal : undefined} className="pf-fold" {...data}>
    <div className="pf-set-row">
      {children ? <button type="button" className="pf-disclosure-end pf-fold-name" aria-expanded={open} onClick={onToggle}>{title}</button> : <span className="pf-fold-name">{title}</span>}
      {control && <div className="pf-set-row-control">{control}</div>}
    </div>
    {open && children && <div className="pf-set-under">{children}</div>}
  </div>;
}

export const Under = ({ children, label }: { children: ReactNode; label?: string }) =>
  <div ref={reveal} className="pf-set-under" role={label && 'group'} aria-label={label}>{children}</div>;

type FormProps<V extends Record<string, unknown>> = {
  values: V;
  validate?: (draft: V) => string | undefined;
  onSave: (draft: V) => void | Promise<void>;
  children: ReactNode;
};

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
    <Button kind="primary" disabled={saving} aria-busy={saving || undefined} onClick={save}>{submit}</Button>
    <Button onClick={onCancel}>取消</Button>
  </span>;
}

export function AddRow<V extends Record<string, unknown>>({ label, groupLabel = label, disabled, onSave, ...form }: FormProps<V> & {
  label: string;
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
    : <div className="pf-set-row"><button ref={button} type="button" className="pf-set-link" disabled={disabled} onClick={() => setOpen(true)}><Icon name="plus" />{label}</button></div>;
}

export const RemoveButton = ({ label, ...button }: { label: string; disabled?: boolean; onClick: () => void }) =>
  <Button size="small" kind="icon" icon={<Icon name="close" />} aria-label={label} title={label} {...button} />;
