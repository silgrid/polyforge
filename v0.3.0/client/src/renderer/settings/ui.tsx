import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../shared/contract.ts';
import type { SettingsChoice } from './types.ts';

const icons = {
  settings: 'M2 4h12M2 8h12m-12 4h12M6 2.5v3m4 1v3m-5 1v3',
  key: 'M9.5 2.4a3.2 3.2 0 0 0-3 4.2l-4.4 4.5v2.6h2.6l.7-1.3h1.3v-1.2l2-2A3.3 3.3 0 1 0 9.5 2.4Z',
  computer: 'M2 2.8h12v8.1H2zM8 11v2.2m-3 0h6',
  flow: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  grid: 'M2.2 2.2h4.3v4.3H2.2zm7.3 0h4.3v4.3H9.5zm-7.3 7.3h4.3v4.3H2.2zm7.3 0h4.3v4.3H9.5z',
  close: 'm3.5 3.5 9 9m0-9-9 9',
  moon: 'M13.8 9.4A5.9 5.9 0 1 1 6.7 2.2a5.1 5.1 0 0 0 7.1 7.2Z',
  terminal: 'M1.8 3.2h12.4v9.6H1.8zM4.2 5.6 6.6 8l-2.4 2.4M8 10.4h3.2',
  spark: 'M8 1.6 9.8 6l4.6 2-4.6 2L8 14.4 6.2 10 1.6 8l4.6-2Z',
  plus: 'M8 2.5v11M2.5 8h11',
  refresh: 'M13.3 6.4a5.5 5.5 0 1 0-.7 4.4m.7-7.4v3.2H10',
  link: 'm10 10 3.2-3.2a2.4 2.4 0 0 0-3.4-3.4L7.2 6m-1.3 0L2.7 9.2a2.4 2.4 0 0 0 3.4 3.4L8.8 10m-2.5-.3 3.3-3.3',
  pencil: 'm3 10.5 7.1-7.1a1.7 1.7 0 0 1 2.5 2.4l-7.2 7.1H3Zm5.6-5.6 2.5 2.5',
  chevron: 'm3.5 6 4.5 4 4.5-4',
  arrow: 'M1.5 8h12.8m-4-4 4 4-4 4',
  back: 'M14.5 8H1.7m4-4-4 4 4 4',
  download: 'M8 2v8.5m-3.5-3.5L8 10.5 11.5 7M2.5 13.5h11',
  folder: 'M1.8 4.3c0-.7.5-1.2 1.2-1.2h3.1l1.5 1.6H13c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2Z',
  check: 'm3.2 8.3 3 3 6.6-6.6',
  clock: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2Zm0 2.8V8l2.2 1.5',
  person: 'M8 2.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM2.8 13.6c.5-2.6 2.6-4.2 5.2-4.2s4.7 1.6 5.2 4.2',
} as const;

type IconName = keyof typeof icons;

export function Icon({ name }: { name: IconName }) {
  return <svg className="pf-settings-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

/** Settings uses the client's one button; pass an icon as <Icon name=…/>. */
export { Button } from '../ui/Button.tsx';

export function PageHead({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return <header className="pf-settings-page-head">
    <div><h2 tabIndex={-1}>{title}</h2>{description && <p>{description}</p>}</div>
    {actions && <div className="pf-settings-actions">{actions}</div>}
  </header>;
}

export function SectionHead({ title, actions }: { title: string; actions?: ReactNode }) {
  return <div className="pf-settings-section-head"><h3>{title}</h3>{actions}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="pf-settings-empty">{children}</p>;
}

export function Row({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return <label className="pf-settings-row">
    <span>{label}{description && <small>{description}</small>}</span>{children}
  </label>;
}

/** A boolean setting drawn as the design's switch; the row's <label> names it. No onChange disables it. */
export function Switch({ checked, onChange }: { checked: boolean; onChange?: (checked: boolean) => void }) {
  return <input className="pf-settings-switch" type="checkbox" role="switch" checked={checked} disabled={!onChange}
    onChange={event => onChange?.(event.target.checked)} />;
}

export function Select({ value, options, onChange, label, placeholder = '未配置', disabled }: {
  value?: string;
  options: readonly SettingsChoice[];
  onChange?: (value: string) => void;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const known = options.some(option => option.value === value);
  return <select aria-label={label} value={known ? value : ''} disabled={disabled || !onChange || !options.length}
    onChange={event => onChange?.(event.target.value)}>
    {!known && <option value="" disabled>{value || placeholder}</option>}
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>;
}

export const choices = (entries: readonly (readonly [string, string])[]) => entries.map(([value, label]) => ({ value, label }));

/** pf's or the workstation's own words a refusal carries beside its sentence, shown under 「详情」. */
const failureDetail = (failure: unknown) =>
  failure instanceof Error && 'detail' in failure && typeof failure.detail === 'string' ? failure.detail : '';

export function useSettingsAction() {
  const running = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState('');

  async function run(action: () => void | Promise<void>) {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError('');
    setDetail('');
    try { await action(); }
    catch (failure) { setError(errorText(failure)); setDetail(failureDetail(failure)); }
    finally {
      running.current = false;
      setPending(false);
    }
  }

  return { pending, error, detail, run, clearError: () => { setError(''); setDetail(''); } };
}
