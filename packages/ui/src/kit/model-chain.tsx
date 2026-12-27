import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode, RefObject } from 'react';
import { candidateHarnesses, effortLabel, errorText, harnessFacts, isCandidateHarness, sameModel } from '@polyforge/contract';
import type { CatalogModel, Harness, HarnessPicks } from '@polyforge/contract';
import { ConfirmDialog, ErrorDetail, toast } from './ui/index.ts';
import { InlineAdd, useInlineGroup } from './settings/inline.tsx';
import { Button } from './settings/ui.tsx';
import { ModelPicker } from './model-picker.tsx';
import type { PickerModel } from './model-picker.tsx';
import { ModelControls } from './model-controls.tsx';
import type { HarnessChoice, ModelPickerSource } from './model-controls.tsx';
import { candidateEffort, candidateModel, candidateName, candidateText, connectedModels } from './model-label.ts';
import type { SettingsHarnessCatalogs } from './model-label.ts';

const candidatePattern = new RegExp(`^(?:${candidateHarnesses.join('|')}):\\S+$`);
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};
type Picks = { models: string[] };
const pickOne = (draft: { models: readonly string[] }) => draft.models.length ? undefined : '请至少选择一个模型。';

const harnessOf = (candidate: string) => candidate.slice(0, candidate.indexOf(':'));

type CandidateParts = { harness: Harness; model: string; provider?: string; effort?: string };

function candidateParts(candidate: string): CandidateParts | undefined {
  const colon = candidate.indexOf(':'), harness = candidate.slice(0, colon), own = candidateModel(candidate).slice(colon + 1);
  if (colon <= 0 || !isCandidateHarness(harness)) return undefined;
  const effort = candidateEffort(candidate);
  if (harness !== 'pi') return { harness, model: own, ...(effort ? { effort } : {}) };
  const slash = own.indexOf('/');
  if (slash <= 0) return undefined;
  return { harness, model: own.slice(slash + 1), provider: own.slice(0, slash), ...(effort ? { effort } : {}) };
}

/** Each row's key: its model without the effort, then which row of that model it is. */
function rowKeys(candidates: readonly string[]) {
  const seen = new Map<string, number>();
  return candidates.map(candidate => {
    const model = candidateModel(candidate);
    const count = seen.get(model) ?? 0;
    seen.set(model, count + 1);
    return `${model}#${count}`;
  });
}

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

/** One editable row's pickers and its grey detail. */
function RowControls({ candidate, index, candidates, catalogs, accept, pending, draftHarness, note, onChange, onHarness }: {
  candidate: string; index: number; candidates: readonly string[]; catalogs: SettingsHarnessCatalogs | undefined;
  accept?: (candidate: string) => boolean; pending: boolean; draftHarness?: Harness; note?: string;
  onChange: (index: number, next: string, picker: 'model' | 'effort') => void; onHarness: (index: number, harness: Harness) => void;
}) {
  const saved = candidateParts(candidate);
  const shown = chainName(candidate, catalogs);
  if (!saved) return <span className="pf-settings-grow pf-settings-chain-model">{shown.name}
    <span className="pf-settings-muted">{shown.detail}{shown.effort && ` · 思考 ${shown.effort}`}{note && ` · ${note}`}</span></span>;

  const { models: allModels } = connectionModels(catalogs);
  const connected = new Map(connectedModels(catalogs).map(row => [row.candidate, row]));
  const savedHarness = saved.harness;
  const activeHarness = draftHarness ?? savedHarness;
  const currentBase = candidateModel(candidate);
  const occupied = new Set(candidates.filter((_, at) => at !== index).map(candidateModel));
  occupied.delete(currentBase);
  const accepted = (model: PickerModel) => !accept || accept(model.id);
  const harnessModels = (harness: Harness) => allModels.filter(model => harnessOf(model.id) === harness);
  const available = (harness: Harness) => harnessModels(harness).filter(model =>
    accepted(model) && (!occupied.has(candidateModel(model.id)) || candidateModel(model.id) === currentBase));
  function blockedReason(harness: Harness) {
    if (harness === savedHarness) return undefined;
    if (catalogs === undefined) return '模型目录未读取';
    const all = harnessModels(harness), allowed = all.filter(accepted);
    if (!all.length) return '没有可选模型';
    if (!allowed.length) return '没有适用于此处的模型';
    if (!available(harness).length) return '模型已在当前链中';
  }
  let listed = available(activeHarness);
  if (!draftHarness && activeHarness === savedHarness && !listed.some(model => model.id === currentBase)) {
    listed = [...listed, { id: currentBase, name: shown.name }];
  }
  const catalogModels: CatalogModel[] = listed.flatMap(model => {
    const parts = candidateParts(model.id);
    return parts ? [{ id: parts.model, name: model.name ?? parts.model, ...(parts.provider ? { provider: parts.provider } : {}),
      efforts: [...(connected.get(model.id)?.efforts ?? [])] }] : [];
  });
  let showEffort = false, effortOptions: string[] = [];
  if (!draftHarness && connected.has(currentBase)) {
    const levels = [...connected.get(currentBase)!.efforts];
    if (levels.some(level => level !== 'off')) {
      showEffort = true;
      effortOptions = saved.effort && !levels.includes(saved.effort) ? [...levels, saved.effort] : levels;
    } else if (saved.effort) {
      showEffort = true;
      effortOptions = [saved.effort];
    }
  }
  if (showEffort && !draftHarness) {
    const at = catalogModels.findIndex(model => sameModel(model, { id: saved.model, ...(saved.provider ? { provider: saved.provider } : {}) }));
    if (at >= 0) catalogModels[at] = { ...catalogModels[at], efforts: effortOptions };
  }

  const source: ModelPickerSource = {
    value: { catalog: { models: catalogModels }, runtime: {}, requested: draftHarness ? {}
      : { model: { id: saved.model, ...(saved.provider ? { provider: saved.provider } : {}) }, ...(saved.effort ? { effort: saved.effort } : {}) } },
    saving: false, catalogLoading: false, noModels: catalogModels.length === 0,
    loadCatalog: () => {},
    change: (picks: HarnessPicks) => {
      if (picks.model) {
        const picked = listed.find(model => {
          const parts = candidateParts(model.id);
          return parts !== undefined && sameModel({ id: parts.model, ...(parts.provider ? { provider: parts.provider } : {}) }, picks.model);
        });
        if (!picked) return;
        const levels = connected.get(picked.id)?.efforts ?? [];
        const effort = !draftHarness && picked.id === currentBase ? saved.effort
          : saved.effort && levels.includes(saved.effort) ? saved.effort : undefined;
        onChange(index, `${picked.id}${effort ? `:${effort}` : ''}`, 'model');
      } else if (picks.effort !== undefined) {
        onChange(index, picks.effort ? `${currentBase}:${picks.effort}` : currentBase, 'effort');
      }
    },
  };
  const harnessChoice: HarnessChoice = {
    current: activeHarness,
    options: candidateHarnesses.map(id => ({ id, label: harnessFacts[id].displayName,
      ...(blockedReason(id) ? { blocked: blockedReason(id) } : {}) })),
    choose: id => onHarness(index, id),
  };
  const detail = draftHarness ? '选好模型后保存'
    : `${shown.detail}${showEffort || !shown.effort ? '' : ` · 思考 ${shown.effort}`}${note ? ` · ${note}` : ''}`;
  return <><ModelControls options={source} disabled={pending} harness={harnessFacts[activeHarness].displayName} harnessId={activeHarness}
    harnessChoice={harnessChoice} allowDefaultEffort offerEffort={showEffort} /><span className="pf-settings-grow pf-settings-muted">{detail}</span></>;
}

/** What a row says of its place in the chain: its rank, and a note after its connection. */
export type RowWords = { rank: string; note?: string };
const plainWords = (index: number): RowWords => ({ rank: index === 0 ? '首选' : `回退 ${index}` });

/** The ordered chain rows: keyboard and pointer reordering, delete buttons, and a refusal under a row. */
export function CandidateList({ candidates, catalogs, label, editable, pending, hintId, onMove, onRemove, refusal, renderRow,
  rowWords, atLeastOne, listRef }: {
  candidates: readonly string[]; catalogs: SettingsHarnessCatalogs | undefined; label: (candidate: string) => string; editable: boolean;
  pending: boolean; hintId: string;
  onMove: (from: number, to: number) => void; onRemove: (index: number) => void;
  refusal?: (key: string, index: number, candidate: string) => ReactNode;
  renderRow?: (candidate: string, index: number, key: string) => ReactNode;
  rowWords?: (index: number) => RowWords;
  atLeastOne?: boolean; listRef?: RefObject<HTMLOListElement | null>;
}) {
  const ownList = useRef<HTMLOListElement>(null);
  const list = listRef ?? ownList;
  const [drag, setDrag] = useState<Drag>();
  const sortable = editable && candidates.length > 1;
  const keys = rowKeys(candidates);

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
    {candidates.map((candidate, index) => { const shown = chainName(candidate, catalogs); const key = keys[index]!;
      const { rank, note } = (rowWords ?? plainWords)(index);
      return <li key={key} data-dragging={drag?.from === index || undefined}
        data-drop={drag && drag.to === index && drag.from !== index ? (drag.to < drag.from ? 'before' : 'after') : undefined}>
        <div className="pf-settings-candidate">
          {sortable && <button type="button" className="pf-settings-handle" aria-label={`调整候选顺序：${label(candidate)}`} aria-describedby={hintId}
            aria-keyshortcuts="ArrowUp ArrowDown Home End" title="拖动排序，或用方向键调整" aria-disabled={pending || undefined}
            onKeyDown={event => keyDown(event, index)} onPointerDown={event => pointer(event, index)} onPointerMove={event => pointer(event, index)}
            onPointerUp={event => pointer(event, index)} onPointerCancel={event => pointer(event, index)}>
            <span className="pf-settings-grip" aria-hidden="true" />
          </button>}
          {editable && renderRow
            ? <>{renderRow(candidate, index, key)}<small>{rank}</small></>
            : <span className="pf-settings-grow pf-settings-chain-model">{shown.name}
              <span className="pf-settings-muted">{shown.detail}{shown.effort && ` · 思考 ${shown.effort}`}{note && ` · ${note}`}</span>
              {(index === 0 || rowWords) && <small>{rank}</small>}</span>}
          {editable && (!atLeastOne || candidates.length > 1) && <Button size="small" kind="plain" disabled={pending}
            aria-label={`删除 ${label(candidate)}`} onClick={() => onRemove(index)}>删除</Button>}
        </div>
        {refusal?.(key, index, candidate)}
      </li>; })}
  </ol>;
}

/**
 * A complete model chain editor for one setting: reorder/delete rows, add candidates from the host's connections, and
 * confirm removals. Host and project chains share the same rows and picker. `accept` narrows the candidates offered
 * (task models leave out harnesses that cannot run tasks).
 */
export function ChainField({ candidates, catalogs, editable, pending, onSave, empty, addLabel = '添加模型', accept,
  removeTitle = '删除模型？', removeNote, readOnlyHelp, onAnnounce, lastRemovedText, noConnectionsText, onOpenConnections, atLeastOne,
  rowWords }: {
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
  /** Keeps the chain from being emptied: the only remaining row cannot be removed. */
  atLeastOne?: boolean;
  /** In place of 「首选」 and 「回退 N」. */
  rowWords?: (index: number) => RowWords;
}) {
  const hintId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; key?: string }>();
  // The row to remove, by its key: a chain read again meanwhile puts no other model in its place.
  const [removal, setRemoval] = useState<{ key: string; busy?: boolean; error?: string }>();
  const [draft, setDraft] = useState<{ key: string; harness: Harness }>();
  const [focusRequest, setFocusRequest] = useState<{ index: number; picker: 'model' | 'effort' }>();
  const listRef = useRef<HTMLOListElement>(null);
  const removalShown = useRef(removal);
  removalShown.current = removal;
  const active = Boolean(pending || busy);
  const label = (candidate: string) => chainText(candidate, catalogs);
  const { models, effortEnding } = connectionModels(catalogs);
  const existing = new Set(candidates.map(candidateModel));
  const choices = models.filter(model => !existing.has(candidateModel(model.id)) && (!accept || accept(model.id)));
  const keys = rowKeys(candidates), candidateKey = candidates.join('\n');

  useEffect(() => {
    setDraft(undefined);
    // A confirmation whose model left the chain closes for good.
    setRemoval(current => current && rowKeys(candidates).includes(current.key) ? current : undefined);
  }, [candidates]);
  useEffect(() => {
    if (active || !focusRequest) return;
    const frame = requestAnimationFrame(() => {
      const row = listRef.current?.children[focusRequest.index];
      const pickerButton = (kind: 'model' | 'effort') => {
        const button = row?.querySelector<HTMLButtonElement>(`[data-picker="${kind}"]`);
        return button && !button.disabled ? button : undefined;
      };
      (pickerButton(focusRequest.picker) ?? pickerButton('model'))?.focus();
      setFocusRequest(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, focusRequest, candidateKey]);

  async function write(next: readonly string[]) {
    setError(undefined);
    setBusy(true);
    try {
      await onSave(next);
      setDraft(undefined);
    } finally { setBusy(false); }
  }
  function move(from: number, to: number) {
    if (!editable || active) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from]!;
    const key = keys[from]!;
    const position = () => onAnnounce?.(`${label(candidate)}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    void write(next).then(position, failure => setError({ message: errorText(failure), key }));
  }
  function change(index: number, next: string, picker: 'model' | 'effort') {
    const candidate = candidates[index];
    if (candidate === undefined || next === candidate || active) return;
    const key = keys[index]!;
    setRemoval(undefined);
    setDraft(current => current?.key === key ? undefined : current);
    setFocusRequest({ index, picker });
    const updated = candidates.map((item, at) => at === index ? next : item);
    void write(updated).then(undefined, failure => setError({ message: errorText(failure), key }));
  }
  function changeHarness(index: number, harness: Harness) {
    const candidate = candidates[index];
    if (candidate === undefined || active) return;
    const saved = candidateParts(candidate);
    if (!saved) return;
    const key = keys[index]!;
    setError(undefined);
    if (harness === saved.harness) {
      setDraft(current => current?.key === key ? undefined : current);
      return;
    }
    setDraft({ key, harness });
  }
  async function remove(key: string) {
    const index = keys.indexOf(key), candidate = candidates[index];
    if (candidate === undefined) return;
    if (atLeastOne && candidates.length <= 1) return;
    const last = candidates.length === 1;
    setRemoval({ key, busy: true });
    try {
      await write(candidates.filter((_, at) => at !== index));
      setRemoval(undefined);
      onAnnounce?.(last ? lastRemovedText ?? `已删除 ${label(candidate)}` : `已删除 ${label(candidate)}`);
    } catch (failure) {
      const message = errorText(failure);
      if (removalShown.current?.key === key) setRemoval({ key, error: message });
      else toast(`删除 ${label(candidate)} 出错：${message}`, { tone: 'error' });
    }
  }
  const shown = removal && candidates[keys.indexOf(removal.key)];
  const last = candidates.length === 1;
  return <>
    {candidates.length ? <CandidateList candidates={candidates} catalogs={catalogs} label={label} editable={editable}
      pending={active} hintId={hintId} onMove={move} onRemove={index => { setError(undefined); setRemoval({ key: keys[index]! }); }}
      rowWords={rowWords} atLeastOne={atLeastOne} listRef={listRef}
      renderRow={(candidate, index, key) => <RowControls candidate={candidate} index={index} candidates={candidates} catalogs={catalogs}
        accept={accept} pending={active} draftHarness={draft?.key === key ? draft.harness : undefined} note={rowWords?.(index).note}
        onChange={change} onHarness={changeHarness} />}
      refusal={key => error?.key === key
        ? <ErrorDetail className="pf-settings-error" role="alert">{error.message}</ErrorDetail> : undefined} /> : empty}
    {editable && (models.length
      ? <InlineAdd<Picks> label={addLabel} disabled={active}
        values={{ models: [] }} validate={pickOne} onOpenChange={() => setError(undefined)}
        onSave={({ models: picked }) => write([...candidates, ...picked])
          .then(() => onAnnounce?.(`已添加 ${picked.length} 个模型`))}>
        <ChainModels choices={choices} effortEnding={effortEnding} />
      </InlineAdd>
      : <p className="pf-settings-muted">{noConnectionsText ?? '请先在「设置 › Harness › 安装与登录」里配置模型连接。'}
        {onOpenConnections && <button type="button" className="pf-settings-jump" onClick={onOpenConnections}>去安装与登录 ›</button>}</p>)}
    {editable && candidates.length > 1 &&
      <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
    {error && error.key === undefined && <ErrorDetail className="pf-settings-error" role="alert">{error.message}</ErrorDetail>}
    {!editable && readOnlyHelp}
    {shown !== undefined && removal && <ConfirmDialog danger busy={removal.busy} confirmLabel="删除" title={removeTitle} message={<>
      <ul className="pf-settings-confirm-points">
        <li>{chainName(shown, catalogs).name}</li>
        <li>{removeNote ? removeNote(last) : '保存后此模型从链中移除。'}</li>
      </ul>
      {removal.error && <ErrorDetail className="pf-settings-error" role="alert">{removal.error}</ErrorDetail>}
    </>} onConfirm={() => void remove(removal.key)} onCancel={() => setRemoval(undefined)} />}
  </>;
}
