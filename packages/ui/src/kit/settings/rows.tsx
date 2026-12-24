import { useRef, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { InlineAdd, useInlineGroup } from './inline.tsx';
import { Button, Icon } from './ui.tsx';
import './rows.css';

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

/** A list's row: its name opens its values in place, under it (no children: nothing to open); `note` is a muted line under the name. */
export function FoldRow({ name, note, control, open = false, onToggle, children, ...data }: {
  name: ReactNode; note?: ReactNode; control?: ReactNode; open?: boolean; onToggle?: () => void; children?: ReactNode;
  role?: string; 'aria-label'?: string; 'data-status'?: string;
}) {
  const title = <>{name}{note && <small>{note}</small>}</>;
  return <div ref={open ? reveal : undefined} className="pf-fold" {...data}>
    <div className="pf-set-row">
      {children ? <button type="button" className="pf-fold-name" aria-expanded={open} onClick={onToggle}>{title}</button> : <span className="pf-fold-name">{title}</span>}
      {control && <div className="pf-set-row-control">{control}</div>}
    </div>
    {open && children && <div className="pf-fold-body">{children}</div>}
  </div>;
}

/** A desktop's add form: its bare fields on one line under the list, with 添加 and 取消. */
export function AddLine<V extends Record<string, unknown>>({ children, ...add }: Omit<ComponentProps<typeof InlineAdd<V>>, 'open' | 'onOpenChange' | 'hint'>) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  function cancel() {
    flushSync(() => setOpen(false));
    box.current?.querySelector('button')?.focus();
  }
  return <div ref={box} className="pf-add-line"><InlineAdd {...add} hint="" open={open} onOpenChange={setOpen}>
    {children}
    <AddKeys onCancel={cancel} />
  </InlineAdd></div>;
}

function AddKeys({ onCancel }: { onCancel: () => void }) {
  const { save } = useInlineGroup();
  return <span className="pf-settings-actions" ref={reveal}>
    <Button size="small" kind="primary" onClick={save}>添加</Button><Button size="small" onClick={onCancel}>取消</Button></span>;
}

/** × at a list row's end; `label` says what goes. */
export const RemoveButton = ({ label, ...button }: { label: string; disabled?: boolean; onClick: () => void }) =>
  <Button size="small" kind="icon" icon={<Icon name="close" />} aria-label={label} title={label} {...button} />;
