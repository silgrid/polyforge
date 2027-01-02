import { useDeferredValue, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ConnectionModelPick, GatewayModel } from './connection-types.ts';
import { Button, ErrorDetail } from '../kit/ui/index.ts';
import { Icon } from '../kit/settings/ui.tsx';
import { InlineStatus } from '../kit/settings/inline.tsx';
import type { InlinePhase } from '../kit/settings/inline.tsx';
import './model-picker.css';

const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/;

export type ProbeState = { status: 'idle' } | { status: 'loading' } | { status: 'done'; models: readonly PickerModel[] }
  | { status: 'failed'; reason: string };

export type PickerModel = GatewayModel & { detail?: string; disabledReason?: string };

export function pickOf(id: string, models: readonly GatewayModel[] = []): ConnectionModelPick {
  const listed = models.find(model => model.id === id);
  return { id, ...(listed?.contextTokens ? { contextTokens: listed.contextTokens } : {}),
    ...(listed?.imageInput !== undefined ? { imageInput: listed.imageInput } : {}) };
}

export function contextText(tokens: number) {
  return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}

export function ModelPicker({ label, state, selected, onToggle, onProbe, probeDisabled, disabled, phase = 'idle', error, typed = true }: {
  label: string;
  state: ProbeState;
  selected: readonly string[];
  onToggle: (id: string, checked: boolean) => void;
  onProbe?: () => void;
  probeDisabled?: boolean;
  disabled?: boolean;
  phase?: InlinePhase;
  error?: string;
  typed?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  const [manualError, setManualError] = useState('');
  const shownQuery = useDeferredValue(query.trim().toLowerCase());
  const listed = state.status === 'done' ? state.models : [];
  const known = new Set(listed.map(model => model.id));
  const rows: PickerModel[] = [...selected.filter(id => !known.has(id)).map(id => ({ id })), ...listed];
  const shown = shownQuery ? rows.filter(model => [model.id, model.name, model.detail]
    .some(text => text?.toLowerCase().includes(shownQuery))) : rows;
  const chosen = new Set(selected);

  function stay(event: KeyboardEvent<HTMLInputElement>, onEnter: () => void) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      onEnter();
    } else if (event.key === 'Escape' && event.currentTarget.value) {
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.type === 'search') setQuery('');
      else { setManual(''); setManualError(''); }
    }
  }

  function addManual() {
    const id = manual.trim();
    if (!modelIdPattern.test(id)) return setManualError('请输入有效的模型 ID（最多 160 个字符）。');
    setManual('');
    setManualError('');
    if (!chosen.has(id)) onToggle(id, true);
  }

  return <div className="pf-model-picker" role="group" aria-label={label}>
    <div className="pf-model-picker-head">
      {state.status === 'done' && <input type="search" className="pf-inline-input" aria-label="搜索模型" placeholder="搜索模型名称或 ID"
        value={query} spellCheck={false} autoComplete="off" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => stay(event, () => {})} />}
      <span className="pf-settings-muted pf-model-picker-count" aria-live="polite">
        已选 {selected.length}{state.status === 'done' ? ` · 共 ${listed.length} 个` : ''}</span>
      <InlineStatus phase={phase} />
      {/* Not disabled while reading: a focused button that turns disabled drops the focus, which closes an add form. */}
      {onProbe && <Button size="small" icon={<Icon name="refresh" />} disabled={probeDisabled} aria-disabled={state.status === 'loading' || undefined}
        onClick={() => { if (state.status !== 'loading') onProbe(); }}>
        {state.status === 'loading' ? '正在读取…' : state.status === 'idle' ? '读取模型列表' : '重新读取'}</Button>}
    </div>
    {state.status === 'idle' && onProbe && <p className="pf-settings-muted">填好接口地址和 API Key 后读取网关的模型列表，或手动输入模型 ID。</p>}
    {state.status === 'loading' && <p className="pf-settings-muted" role="status">正在读取网关的模型列表…</p>}
    {state.status === 'failed' && <ErrorDetail className="pf-settings-error" detail={state.reason}>
      {typed ? '无法读取模型列表，可手动输入模型 ID。' : '无法读取模型列表。'}</ErrorDetail>}
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
    {rows.length > 0 && <ul className="pf-model-picker-list" aria-label="模型列表">
      {shown.map(model => {
        const blocked = Boolean(model.disabledReason);
        return <li key={model.id} data-unavailable={blocked ? 'true' : undefined}>
          <label className="pf-model-picker-row">
            <input type="checkbox" checked={chosen.has(model.id)} disabled={disabled || blocked}
              onChange={event => onToggle(model.id, event.target.checked)} />
            <span className="pf-model-picker-label">{model.name || model.id}</span>
            {model.detail ? <span className="pf-model-picker-detail">{model.detail}</span>
              : model.name && model.name !== model.id && <code className="pf-model-picker-detail">{model.id}</code>}
            {model.disabledReason && <span className="pf-model-picker-reason">{model.disabledReason}</span>}
            {model.contextTokens && <span className="pf-tag">上下文 {contextText(model.contextTokens)}</span>}
            {model.imageInput && <span className="pf-tag">图片</span>}
          </label>
        </li>;
      })}
      {!shown.length && <li className="pf-settings-muted">没有匹配的模型。</li>}
    </ul>}
    {state.status === 'done' && !listed.length && <p className="pf-settings-muted">网关的模型列表为空，可手动输入模型 ID。</p>}
    {typed && state.status !== 'loading' && <div className="pf-model-picker-manual">
      <input className="pf-inline-input" aria-label="手动输入模型 ID" placeholder="手动输入模型 ID，Enter 加入" value={manual}
        maxLength={160} spellCheck={false} autoComplete="off" disabled={disabled} aria-invalid={manualError ? true : undefined}
        onChange={event => { setManual(event.target.value); setManualError(''); }} onKeyDown={event => stay(event, addManual)} />
      {manualError && <p className="pf-settings-error" role="alert">{manualError}</p>}
    </div>}
  </div>;
}
