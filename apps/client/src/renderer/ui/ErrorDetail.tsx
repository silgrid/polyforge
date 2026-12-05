import type { ReactNode } from 'react';
import '../desktop-surfaces.css';

export type ErrorDetailProps = {
  /** One sentence: what happened and what to do. */
  children: ReactNode;
  /** The workstation's or pf's own wording, folded under 「详情」; omitted or equal to the sentence shows no fold. */
  detail?: string;
  /** `alert` for a failure (default), `status` for a polite note. */
  role?: 'alert' | 'status';
  className?: string;
};

/** A failure shown in a page or dialog: a short sentence, the raw reason collapsed beneath it. */
export function ErrorDetail({ children, detail, role = 'alert', className }: ErrorDetailProps) {
  const extra = detail?.trim();
  return <div className={className ? `desktop-error ${className}` : 'desktop-error'} role={role}>
    <p>{children}</p>
    {extra && extra !== children && <details className="desktop-error-detail">
      <summary>详情</summary><pre>{extra}</pre>
    </details>}
  </div>;
}
