import type { ReactNode } from 'react';
import '../desktop-surfaces.css';

export type EmptyStateProps = {
  icon?: ReactNode;
  title?: ReactNode;
  children: ReactNode;
  tone?: 'status' | 'alert';
  actions?: ReactNode;
  className?: string;
  busy?: boolean;
};

export function EmptyState({ icon, title, children, tone = 'status', actions, className, busy }: EmptyStateProps) {
  return <div className={className ? `desktop-empty ${className}` : 'desktop-empty'}>
    {icon && <span className="desktop-empty-icon" aria-hidden="true">{icon}</span>}
    {busy && <span className="desktop-empty-spinner" aria-hidden="true" />}
    {title && <h2 className="desktop-empty-title">{title}</h2>}
    <p className="desktop-empty-text" role={tone}>{children}</p>
    {actions && <div className="desktop-empty-actions">{actions}</div>}
  </div>;
}
