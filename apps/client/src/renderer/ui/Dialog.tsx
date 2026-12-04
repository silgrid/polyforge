import { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Button } from './Button.tsx';
import { CloseIcon } from './icons.tsx';
import '../desktop-surfaces.css';

export type DialogSize = 'small' | 'medium' | 'large';
export type DialogProps = {
  title: ReactNode;
  /** Esc, the close button, and a dialog the browser closes all call this; the caller unmounts the dialog to close it. */
  onClose: () => void;
  /** Footer band, right aligned; Buttons in it render at the small size. */
  footer?: ReactNode;
  /** small 380px (a sentence and two buttons), medium 460px (forms, default), large 640px. */
  size?: DialogSize;
  children?: ReactNode;
  /** Id of the title element; generated when omitted. */
  labelledBy?: string;
  describedBy?: string;
  /** Wraps body and footer in a form: Enter in a field and a type="submit" Button submit it. The submit default is already prevented. */
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  className?: string;
  closeLabel?: string;
};

const fields = 'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)';

/**
 * A modal dialog that is open while it is mounted (showModal, so the page behind is inert).
 * Initial focus: an element with autoFocus or data-autofocus, else the body's first field, else the close button.
 * Unmounting returns focus to the element that had it when the dialog opened.
 */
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

  // The head mounts before the body, so the dialog is already open when React runs the body's autoFocus.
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

  const content = <>
    <div ref={bodyRef} className="desktop-dialog-body">{children}</div>
    {footer && <footer className="desktop-dialog-footer">{footer}</footer>}
  </>;
  return <dialog ref={dialogRef} className={className ? `desktop-dialog ${className}` : 'desktop-dialog'} data-size={size}
    aria-labelledby={titleId} aria-describedby={describedBy}
    // A cancel the browser lets us keep is ours to decide; one it will not (no user activation) ends in close below.
    onCancel={event => { if (event.cancelable) { event.preventDefault(); onCloseRef.current(); } }}
    onClose={() => { if (!unmountingRef.current) onCloseRef.current(); }}>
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

/**
 * Owner 12-03: a dialog's ×, Esc and 取消 close it at any time, also while it works. A read it was doing is aborted; a
 * write goes on, and once the dialog is gone it tells how the write ended in a toast, never a pretend 「已取消」.
 * `current` turns true when the calling component unmounts (its dialog closed): the write's code reads it to choose.
 */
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
  /** Defaults to 取消. */
  cancelLabel?: string;
  /** Paints the confirm button red (kind danger); whether a feature uses it is that feature's call. */
  danger?: boolean;
  onConfirm: () => void;
  /**
   * Cancel, Esc and the close button, also while busy (owner 12-03): the confirmed action goes on, and the caller tells
   * how it ended in a toast once the dialog is gone.
   */
  onCancel: () => void;
  /** While the confirmed action runs: the confirm button is disabled; cancel, Esc and close still close the dialog. */
  busy?: boolean;
};

/** A small dialog asking to confirm one action. Focus starts on cancel. */
export function ConfirmDialog({ title, message, confirmLabel, cancelLabel = '取消', danger, onConfirm, onCancel, busy }: ConfirmDialogProps) {
  const messageId = useId();
  return <Dialog size="small" title={title} describedBy={messageId} onClose={onCancel}
    footer={<>
      <Button autoFocus onClick={onCancel}>{cancelLabel}</Button>
      <Button kind={danger ? 'danger' : 'primary'} disabled={busy} aria-busy={busy || undefined} onClick={onConfirm}>{confirmLabel}</Button>
    </>}>
    <div id={messageId} className="desktop-dialog-message">{message}</div>
  </Dialog>;
}
