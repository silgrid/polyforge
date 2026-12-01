import type { ComponentProps, ReactNode } from 'react';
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
};

/** The client's one button. type defaults to "button"; pass type="submit" for a form's action. */
export function Button({ kind = 'secondary', size = 'regular', icon, className, type = 'button', children, ...props }: ButtonProps) {
  return <button type={type} {...props} className={className ? `desktop-button ${className}` : 'desktop-button'}
    data-kind={kind} data-size={size}>{icon}{children}</button>;
}
