import { useState, type KeyboardEvent } from 'react';

export type Save<T> = (value: T) => Promise<unknown>;

function useSave<T>(save?: Save<T>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function commit(value: T) {
    if (busy || !save) return false;
    setError('');
    setBusy(true);
    try {
      await save(value);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '未保存，请重试。');
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { commit, clear: () => setError(''), disabled: !save || busy, status: error
    ? <span role="alert">{error}</span> : busy && <span role="status">正在保存</span> };
}

export function Field({ label, value = '', save, multiline, secret, placeholder, autoFocus }: {
  label: string; value?: string; save?: Save<string>; multiline?: boolean; secret?: boolean;
  placeholder?: string; autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState<string>();
  const { commit, clear, status, disabled } = useSave(save);
  const revert = () => { setDraft(undefined); clear(); };
  async function keyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || draft === undefined) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      revert();
    } else if (event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !(multiline && event.shiftKey)) {
      event.preventDefault();
      if (draft === value || await commit(draft)) revert();
    }
  }
  const input = {
    value: draft ?? value, placeholder, autoFocus, disabled,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { clear(); setDraft(e.target.value); },
    onKeyDown: keyDown,
  };
  return <div className="pf-inline-field" onBlur={event => {
    if (!disabled && !event.currentTarget.contains(event.relatedTarget)) revert();
  }}>
    <label>{label}{multiline ? <textarea {...input} /> :
      <input {...input} type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'} />}</label>
    {draft !== undefined && !disabled && <button type="button" onClick={revert} aria-label={`撤销「${label}」的修改`}>撤销</button>}
    {status}
  </div>;
}

export function Toggle({ label, checked, save }: { label: string; checked: boolean; save?: Save<boolean> }) {
  const { commit, disabled, status } = useSave(save);
  return <label><input type="checkbox" checked={checked} disabled={disabled}
    onChange={event => void commit(event.target.checked)} />{label}{status}</label>;
}

export const lines = (value: string) => value.split('\n').map(s => s.trim()).filter(Boolean);
export const number = (value: string) => value.trim() ? Number(value) : null;
