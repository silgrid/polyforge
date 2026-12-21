import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { candidateHarnesses, effortLabel, errorText } from '@polyforge/contract';
import { ConfirmDialog, ErrorDetail, toast } from './ui/index.ts';
import { InlineAdd, useInlineGroup } from './settings/inline.tsx';
import { Button, Help } from './settings/ui.tsx';
import { ModelPicker } from './model-picker.tsx';
import type { PickerModel } from './model-picker.tsx';
import { candidateEffort, candidateName, candidateText, connectedModels } from './model-label.ts';
import type { SettingsHarnessCatalogs } from './model-label.ts';

const candidatePattern = new RegExp(`^(?:${candidateHarnesses.join('|')}):\\S+$`);
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};
type Picks = { models: string[] };
const pickOne = (draft: { models: readonly string[] }) => draft.models.length ? undefined : '请至少选择一个模型。';

/** The models the host's connections offer as chain candidates, named as the pages name them. */
export function connectionModels(catalogs: SettingsHarnessCatalogs | undefined): { models: PickerModel[]; effortEnding: string[] } {
  const rows = connectedModels(catalogs);
  return {
    models: rows.filter(row => !candidateEffort(row.candidate) && candidatePattern.test(row.candidate))
      .map(({ candidate, name, connection }) => ({ id: candidate, name, detail: connection })),
    effortEnding: [...new Set(rows.filter(row => candidateEffort(row.candidate)).map(row => row.model))],
  };
}

export type ChainName = { name: string; detail: string; effort?: string };

/** How a candidate reads here: a model no connection lists says so in its row. */
export function chainName(candidate: string, catalogs: SettingsHarnessCatalogs | undefined): ChainName {
  const { name, connection, effort, listed } = candidateName(candidate, catalogs);
  return { name, detail: listed && connection ? connection : '未在已配置的模型中', ...(effort ? { effort: effortLabel(effort) } : {}) };
}

/** A candidate in one line, for its buttons' names and messages: 「gpt-6.2-sol · gmi-sub2 · 思考 高」. */
export const chainText = (candidate: string, catalogs: SettingsHarnessCatalogs | undefined) => {
  const named = candidateName(candidate, catalogs);
  return candidateText(named.listed ? named : { ...named, connection: undefined });
};

/** The models to add, checked from the host's model connections; they join in the order checked. */
export function ChainModels({ choices, effortEnding }: { choices: readonly PickerModel[]; effortEnding: readonly string[] }) {
  const { draft, set, saving } = useInlineGroup<Picks>();
  const picked = draft.models;
  if (!choices.length) return <p className="pf-settings-muted">已配置的模型都已在此档位中。</p>;
  const label = new Map(choices.map(model => [model.id, `${model.name} · ${model.detail}`]));
  return <>
    <ModelPicker label="选择模型" state={{ status: 'done', models: choices }} selected={picked} typed={false} disabled={saving}
      onToggle={(model, checked) => set('models', checked ? [...picked.filter(item => item !== model), model] : picked.filter(item => item !== model))} />
    {picked.length > 0 && <p className="pf-settings-muted">按勾选顺序加入：{picked.map(model => label.get(model) ?? model).join(' → ')}</p>}
    {effortEnding.length > 0 && <p className="pf-settings-muted">
      ID 以 :high 等思考档位名结尾的模型不能加入：{effortEnding.join('、')}</p>}
  </>;
}

type Drag = { pointer: number; from: number; to: number };

/** The ordered chain rows: keyboard and pointer reordering, delete buttons, and a refusal under a row. */
export function CandidateList({ candidates, catalogs, label, editable, pending, hintId, onMove, onRemove, refusal }: {
  candidates: readonly string[]; catalogs: SettingsHarnessCatalogs | undefined; label: (candidate: string) => string; editable: boolean;
  pending: boolean; hintId: string;
  onMove: (from: number, to: number) => void; onRemove: (index: number) => void;
  refusal?: (candidate: string) => ReactNode;
}) {
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<Drag>();
  const sortable = editable && candidates.length > 1;

  function dropIndex(y: number, from: number) {
    const rows = [...(list.current?.children ?? [])];
    const index = rows.findIndex(row => {
      const rect = row.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    const to = index < 0 ? rows.length : index;
    return to > from ? to - 1 : to;
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const moveTo = keyMoves[event.key];
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      event.stopPropagation();
      setDrag(undefined);
      return;
    }
    if (!moveTo || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    onMove(index, moveTo(index, candidates.length - 1));
  }

  function pointer(event: PointerEvent<HTMLButtonElement>, index: number) {
    if (event.type === 'pointerdown') {
      if (event.button !== 0 || pending) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDrag({ pointer: event.pointerId, from: index, to: index });
    } else if (drag?.pointer === event.pointerId) {
      if (event.type === 'pointermove') setDrag({ ...drag, to: dropIndex(event.clientY, drag.from) });
      else {
        setDrag(undefined);
        if (event.type === 'pointerup' && drag.to !== drag.from) onMove(drag.from, drag.to);
      }
    }
  }

  return <ol className="pf-settings-candidates" ref={list} data-dragging={drag ? true : undefined}>
    {candidates.map((candidate, index) => { const shown = chainName(candidate, catalogs); return <li key={candidate} data-dragging={drag?.from === index || undefined}
      data-drop={drag && drag.to === index && drag.from !== index ? (drag.to < drag.from ? 'before' : 'after') : undefined}>
      <div className="pf-settings-candidate">
        {sortable && <button type="button" className="pf-settings-handle" aria-label={`调整候选顺序：${label(candidate)}`} aria-describedby={hintId}
          aria-keyshortcuts="ArrowUp ArrowDown Home End" title="拖动排序，或用方向键调整" aria-disabled={pending || undefined}
          onKeyDown={event => keyDown(event, index)} onPointerDown={event => pointer(event, index)} onPointerMove={event => pointer(event, index)}
          onPointerUp={event => pointer(event, index)} onPointerCancel={event => pointer(event, index)}>
          <span className="pf-settings-grip" aria-hidden="true" />
        </button>}
        <span className="pf-settings-grow pf-settings-chain-model">{shown.name}
          <span className="pf-settings-muted">{shown.detail}{shown.effort && ` · 思考 ${shown.effort}`}</span>
          {index === 0 && <small>首选</small>}</span>
        {editable && <Button size="small" kind="plain" disabled={pending} aria-label={`删除 ${label(candidate)}`} onClick={() => onRemove(index)}>删除</Button>}
      </div>
      {refusal?.(candidate)}
    </li>; })}
  </ol>;
}

/**
 * A complete model chain editor for one setting: reorder/delete rows, add candidates from the host's connections, and
 * confirm removals. Host and project chains share the same rows and picker. `accept` narrows the candidates offered
 * (task models leave out harnesses that cannot run tasks).
 */
export function ChainField({ candidates, catalogs, editable, pending, onSave, empty, addLabel = '添加模型', accept,
  removeTitle = '删除模型？', removeNote, readOnlyHelp, onAnnounce, lastRemovedText, noConnectionsText, onOpenConnections }: {
  candidates: readonly string[];
  catalogs: SettingsHarnessCatalogs | undefined;
  editable: boolean;
  pending?: boolean;
  onSave: (next: readonly string[]) => Promise<void>;
  empty?: ReactNode;
  addLabel?: string;
  accept?: (candidate: string) => boolean;
  removeTitle?: string;
  /** The confirmation's consequence line: `last` when this is the chain's only candidate. */
  removeNote?: (last: boolean) => ReactNode;
  readOnlyHelp?: ReactNode;
  onAnnounce?: (message: string) => void;
  lastRemovedText?: string;
  noConnectionsText?: string;
  onOpenConnections?: () => void;
}) {
  const hintId = useId();
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState<string>();
  const [error, setError] = useState<{ message: string; candidate?: string }>();
  const [removal, setRemoval] = useState<{ index: number; busy?: boolean; error?: string }>();
  const removalShown = useRef(removal);
  removalShown.current = removal;
  const active = Boolean(pending || busy);
  const label = (candidate: string) => chainText(candidate, catalogs);
  const { models, effortEnding } = connectionModels(catalogs);
  const choices = models.filter(model => !candidates.includes(model.id) && (!accept || accept(model.id)));

  async function write(next: readonly string[]) {
    setError(undefined);
    setBusy(true);
    try { await onSave(next); } finally { setBusy(false); }
  }
  function move(from: number, to: number) {
    if (!editable || active) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from]!;
    const position = () => onAnnounce?.(`${label(candidate)}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    setMoved(candidate);
    void write(next).then(position, failure => setError({ message: errorText(failure), candidate }));
  }
  async function remove(index: number) {
    const candidate = candidates[index];
    if (candidate === undefined) return;
    const last = candidates.length === 1;
    setRemoval({ index, busy: true });
    try {
      await write(candidates.filter((_, at) => at !== index));
      setRemoval(undefined);
      onAnnounce?.(last ? lastRemovedText ?? `已删除 ${label(candidate)}` : `已删除 ${label(candidate)}`);
    } catch (failure) {
      const message = errorText(failure);
      if (removalShown.current?.index === index) setRemoval({ index, error: message });
      else toast(`删除 ${label(candidate)} 出错：${message}`, { tone: 'error' });
    }
  }
  const shown = removal && candidates[removal.index];
  const last = candidates.length === 1;
  return <>
    {candidates.length ? <CandidateList candidates={candidates} catalogs={catalogs} label={label} editable={editable}
      pending={active} hintId={hintId} onMove={move} onRemove={index => { setError(undefined); setRemoval({ index }); }}
      refusal={candidate => candidate === moved && error?.candidate === candidate
        ? <ErrorDetail className="pf-settings-error" role="alert">{error.message}</ErrorDetail> : undefined} /> : empty}
    {editable && (models.length
      ? <InlineAdd<Picks> label={addLabel} disabled={active}
        values={{ models: [] }} validate={pickOne} onOpenChange={() => setError(undefined)}
        onSave={({ models: picked }) => write([...candidates, ...picked])
          .then(() => onAnnounce?.(`已添加 ${picked.length} 个模型`))}>
        <ChainModels choices={choices} effortEnding={effortEnding} />
      </InlineAdd>
      : <Help>{noConnectionsText ?? '请先在「设置 › Harness › 安装与登录」里配置模型连接。'}
        {onOpenConnections && <button type="button" className="pf-settings-jump" onClick={onOpenConnections}>去安装与登录 ›</button>}</Help>)}
    {editable && candidates.length > 1 &&
      <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
    {error && error.candidate === undefined && <ErrorDetail className="pf-settings-error" role="alert">{error.message}</ErrorDetail>}
    {!editable && readOnlyHelp}
    {shown !== undefined && removal && <ConfirmDialog danger busy={removal.busy} confirmLabel="删除" title={removeTitle} message={<>
      <ul className="pf-settings-confirm-points">
        <li>{chainName(shown, catalogs).name}</li>
        <li>{removeNote ? removeNote(last) : '保存后此模型从链中移除。'}</li>
      </ul>
      {removal.error && <ErrorDetail className="pf-settings-error" role="alert">{removal.error}</ErrorDetail>}
    </>} onConfirm={() => void remove(removal.index)} onCancel={() => setRemoval(undefined)} />}
  </>;
}
