import type { ComponentProps, MouseEvent, ReactNode } from 'react';
import '../desktop-surfaces.css';

export type ButtonKind = 'primary' | 'secondary' | 'plain' | 'icon' | 'danger';
export type ButtonSize = 'regular' | 'small';
export type ButtonProps = ComponentProps<'button'> & {
  /** secondary (default): bordered; primary: the blue action; plain: borderless; icon: square, needs aria-label; danger: red action. */
  kind?: ButtonKind;
  /** regular: 30px, 13px text; small: 28px, 12px text (dialog footers, popovers). */
  size?: ButtonSize;
  /** Leading glyph, usually a 14–16px svg. */
  icon?: ReactNode;
  /** While an action runs: a CSS spinner, aria-busy, unchanged width and no second click. */
  busy?: boolean;
};

/** The client's one button. type defaults to "button"; pass type="submit" for a form's action. */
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
