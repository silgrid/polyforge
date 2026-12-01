import type { ReactNode } from 'react';
import '../desktop-surfaces.css';

export type EmptyStateProps = {
  /** A 16px glyph, shown in a tile above the title. */
  icon?: ReactNode;
  title?: ReactNode;
  /** The explanation; `alert` marks a failure (red), otherwise it is a polite status. */
  children: ReactNode;
  tone?: 'status' | 'alert';
  /** Buttons under the explanation, centred. */
  actions?: ReactNode;
  className?: string;
};

/** A page's empty or unavailable state: one card layout (icon, title, explanation, actions) for every data page. */
export function EmptyState({ icon, title, children, tone = 'status', actions, className }: EmptyStateProps) {
  return <div className={className ? `desktop-empty ${className}` : 'desktop-empty'}>
    {icon && <span className="desktop-empty-icon" aria-hidden="true">{icon}</span>}
    {title && <h2 className="desktop-empty-title">{title}</h2>}
    <p className="desktop-empty-text" role={tone}>{children}</p>
    {actions && <div className="desktop-empty-actions">{actions}</div>}
  </div>;
}
