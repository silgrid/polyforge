import { useDeferredValue, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ConnectionModelPick, GatewayModel } from '../../kit/settings/connection-types.ts';
import { ErrorDetail } from '../../kit/ui/index.ts';
import { Button, Icon } from '../../kit/settings/ui.tsx';
import { InlineStatus } from '../../kit/settings/inline.tsx';
import type { InlinePhase } from '../../kit/settings/inline.tsx';
import './connections.css';

const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/;

/** A gateway's model list as read through the host: not read yet, reading, read, or refused with the host's reason. */
export type ProbeState = { status: 'idle' } | { status: 'loading' } | { status: 'done'; models: readonly PickerModel[] }
  | { status: 'failed'; reason: string };

/**
 * A row of the list. It reads as its name (else its ID), then `detail` (else the ID, when the name differs): a gateway's
 * own model ID is worth showing, a chain candidate's `pi:polyforge-<uuid>/…` is not, so the default chain passes the connection's
 * name as `detail` and its ID shows nowhere (the search still matches it).
 */
export type PickerModel = GatewayModel & { detail?: string };

/** The metadata a gateway's list reported for a model, as the pick written to models.json; absent fields keep Pi's default. */
export function pickOf(id: string, models: readonly GatewayModel[] = []): ConnectionModelPick {
  const listed = models.find(model => model.id === id);
  return { id, ...(listed?.contextTokens ? { contextTokens: listed.contextTokens } : {}),
    ...(listed?.imageInput !== undefined ? { imageInput: listed.imageInput } : {}) };
}

function contextText(tokens: number) {
  return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}

/**
 * Models picked from a gateway's list (Pi connections): searchable, any number checked. A model already picked shows
 * checked; unchecking it drops it. Without a list (not read, or the gateway refused) a model ID is typed by hand.
 * Enter in the search or the ID field stays here: it does not save the surrounding group. `typed` false: no ID is typed
 * by hand, the list is the only choice (the host default chain picks from the host's configured models).
 */
export function ModelPicker({ label, state, selected, onToggle, onProbe, probeDisabled, disabled, phase = 'idle', error, typed = true }: {
  label: string;
  state: ProbeState;
  selected: readonly string[];
  onToggle: (id: string, checked: boolean) => void;
  /** Reads the list (again); absent when the caller reads it by itself. */
  onProbe?: () => void;
  probeDisabled?: boolean;
  disabled?: boolean;
  /** A picker that saves each change (a saved connection's models): its saving state and refusal. */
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
  // Picked models the list does not have (typed by hand, or gone from the gateway) stay listed first, so they can be dropped.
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
      {/* Not disabled while reading: a focused button that turns disabled drops the focus, and an add form takes that as leaving. */}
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
      {shown.map(model => <li key={model.id}>
        <label className="pf-model-picker-row">
          <input type="checkbox" checked={chosen.has(model.id)} disabled={disabled}
            onChange={event => onToggle(model.id, event.target.checked)} />
          <span className="pf-model-picker-label">{model.name || model.id}</span>
          {model.detail ? <span className="pf-model-picker-detail">{model.detail}</span>
            : model.name && model.name !== model.id && <code className="pf-model-picker-detail">{model.id}</code>}
          {model.contextTokens && <small className="pf-settings-badge">上下文 {contextText(model.contextTokens)}</small>}
          {model.imageInput && <small className="pf-settings-badge">图片</small>}
        </label>
      </li>)}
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
