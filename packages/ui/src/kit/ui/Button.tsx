import type { ComponentProps, MouseEvent, ReactNode } from 'react';
import '../desktop-surfaces.css';

export type ButtonKind = 'primary' | 'secondary' | 'plain' | 'icon' | 'danger' | 'danger-outline';
export type ButtonSize = 'regular' | 'small';
export type ButtonProps = ComponentProps<'button'> & {
  kind?: ButtonKind;
  size?: ButtonSize;
  icon?: ReactNode;
  busy?: boolean;
};

export function Button({ kind = 'secondary', size = 'regular', icon, className, type = 'button', busy = false,
  disabled, onClick, 'aria-busy': ariaBusy, children, ...props }: ButtonProps) {
  const blocked = busy
    ? (event: MouseEvent<HTMLButtonElement>) => { event.preventDefault(); event.stopPropagation(); }
    : onClick;
  return <button type={type} {...props} disabled={disabled || busy} aria-busy={busy ? 'true' : ariaBusy}
    onClick={blocked} className={className ? `desktop-button ${className}` : 'desktop-button'}
    data-kind={kind} data-size={size} data-busy={busy || undefined}>
    {busy ? <><span className="desktop-button-busy-content desktop-button-label">{icon}{children}</span>
      <span className="desktop-button-spinner" aria-hidden="true" /></> : <>{icon}{children}</>}
  </button>;
}
