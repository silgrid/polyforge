import { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Button } from './Button.tsx';
import { CloseIcon } from './icons.tsx';
import '../desktop-surfaces.css';

export type DialogSize = 'small' | 'medium' | 'large';
export type DialogProps = {
  title: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  size?: DialogSize;
  children?: ReactNode;
  labelledBy?: string;
  describedBy?: string;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  className?: string;
  closeLabel?: string;
};

const fields = 'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)';

export function Dialog({ title, onClose, footer, size = 'medium', children, labelledBy, describedBy, onSubmit, className,
  closeLabel = '关闭' }: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<Element | null>(null);
  const unmountingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; });
  const generatedId = useId();
  const titleId = labelledBy ?? `${generatedId}-title`;

  // The head mounts before the body, so the dialog is open when React runs the body's autoFocus.
  const openWithHead = useCallback((head: HTMLElement | null) => {
    const dialog = head?.parentElement;
    if (!(dialog instanceof HTMLDialogElement) || dialog.open || !dialog.isConnected) return;
    restoreRef.current = document.activeElement;
    dialog.showModal();
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    unmountingRef.current = false;
    if (!dialog.open && dialog.isConnected) {
      restoreRef.current = document.activeElement;
      dialog.showModal();
    }
    const active = document.activeElement;
    if (!dialog.contains(active) || active === closeRef.current) {
      const marked = dialog.querySelector<HTMLElement>('[data-autofocus]');
      const field = [...bodyRef.current?.querySelectorAll<HTMLElement>(fields) ?? []].find(element => element.checkVisibility());
      (marked ?? field)?.focus();
    }
    return () => {
      unmountingRef.current = true;
      if (dialog.open) dialog.close();
      const restore = restoreRef.current;
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus({ preventScroll: true });
    };
  }, []);

  // A second Escape closes it whatever the page says; a page that keeps it gets it back.
  function closed() {
    if (unmountingRef.current) return;
    onCloseRef.current();
    setTimeout(() => { if (!unmountingRef.current && !dialogRef.current?.open) dialogRef.current?.showModal(); });
  }

  const content = <>
    <div ref={bodyRef} className="desktop-dialog-body">{children}</div>
    {footer && <footer className="desktop-dialog-footer">{footer}</footer>}
  </>;
  return <dialog ref={dialogRef} className={className ? `desktop-dialog ${className}` : 'desktop-dialog'} data-size={size}
    aria-labelledby={titleId} aria-describedby={describedBy}
    // A cancel the browser will not let us keep (no user activation) ends in close below.
    onCancel={event => { if (event.cancelable) { event.preventDefault(); onCloseRef.current(); } }}
    onClose={closed}>
    <header ref={openWithHead} className="desktop-dialog-head">
      <h2 id={titleId}>{title}</h2>
      <Button ref={closeRef} kind="icon" size="small" className="desktop-dialog-close" aria-label={closeLabel}
        onClick={() => onCloseRef.current()}><CloseIcon /></Button>
    </header>
    {onSubmit
      ? <form className="desktop-dialog-form" onSubmit={event => { event.preventDefault(); onSubmit(event); }}>{content}</form>
      : <div className="desktop-dialog-form">{content}</div>}
  </dialog>;
}

export function useClosed(): { readonly current: boolean } {
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; };
  }, []);
  return closed;
}

export type ConfirmDialogProps = {
  title: ReactNode;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  disabled?: boolean;
};

export function ConfirmDialog({
  title, message, confirmLabel, cancelLabel = '取消', danger, onConfirm, onCancel, busy, disabled,
}: ConfirmDialogProps) {
  const messageId = useId();
  return <Dialog size="small" title={title} describedBy={messageId} onClose={onCancel}
    footer={<>
      <Button autoFocus onClick={onCancel}>{cancelLabel}</Button>
      <Button kind={danger ? 'danger' : 'primary'} disabled={busy || disabled} aria-busy={busy || undefined}
        onClick={onConfirm}>{confirmLabel}</Button>
    </>}>
    <div id={messageId} className="desktop-dialog-message">{message}</div>
  </Dialog>;
}
