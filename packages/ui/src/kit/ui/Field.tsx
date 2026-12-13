import { cloneElement, isValidElement, useId } from 'react';
import type { ReactNode } from 'react';
import '../desktop-surfaces.css';

export type FieldProps = {
  label: ReactNode;
  hint?: ReactNode;
  /** Shown under the control; the control is marked aria-invalid. */
  error?: ReactNode;
  /** One control (input, select, textarea); the label wraps it. */
  children: ReactNode;
  className?: string;
};

type Described = { 'aria-describedby'?: string; 'aria-invalid'?: boolean | 'true' | 'false' };

/** A labelled form control with an optional hint and error. A single element child gets aria-describedby for both. */
export function Field({ label, hint, error, children, className }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const described = [hintId, errorId].filter(Boolean).join(' ');
  const control = described && isValidElement<Described>(children)
    ? cloneElement(children, {
      'aria-describedby': [children.props['aria-describedby'], described].filter(Boolean).join(' '),
      ...(error ? { 'aria-invalid': true } : {}),
    })
    : children;
  return <div className={className ? `desktop-field ${className}` : 'desktop-field'}>
    <label><span className="desktop-field-label">{label}</span>{control}</label>
    {hint && <small id={hintId} className="desktop-field-hint">{hint}</small>}
    {error && <p id={errorId} className="desktop-field-error" role="alert">{error}</p>}
  </div>;
}
