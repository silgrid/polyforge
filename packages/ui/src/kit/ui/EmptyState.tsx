import type { ReactNode } from 'react';
import '../desktop-surfaces.css';

export type EmptyStateProps = {
  /** A 16px glyph. */
  icon?: ReactNode;
  title?: ReactNode;
  /** `alert` marks a failure (red), otherwise it is a polite status. */
  children: ReactNode;
  tone?: 'status' | 'alert';
  actions?: ReactNode;
  className?: string;
};

export function EmptyState({ icon, title, children, tone = 'status', actions, className }: EmptyStateProps) {
  return <div className={className ? `desktop-empty ${className}` : 'desktop-empty'}>
    {icon && <span className="desktop-empty-icon" aria-hidden="true">{icon}</span>}
    {title && <h2 className="desktop-empty-title">{title}</h2>}
    <p className="desktop-empty-text" role={tone}>{children}</p>
    {actions && <div className="desktop-empty-actions">{actions}</div>}
  </div>;
}
