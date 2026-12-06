import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { effortLabel } from '@polyforge/shared';
import { harnessEfforts } from '../../shared/jobs-wire.ts';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../ui/index.ts';
import { InlineAdd, useInlineGroup } from './inline.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import type { PickerModel } from './ModelPicker.tsx';
import type { SettingsHarnessCatalogs, SettingsViewProps } from './types.ts';
import { Button, Empty, failureDetail, Help, LearnMore, Section, useSettingsAction } from './ui.tsx';

/*
 * Harness › 默认值 › 主机默认回退链 (polyforge#316): the host's `[step_tiers]` `default` row, the models a step tries in
 * order when neither its lane nor the workspace names its own. The capability tier is gone: the host lists and writes
 * this one row (settings-service.ts), and the page edits its ordered candidates in place.
 */
const candidatePattern = /^(pi|claude|codex):\S+$/;
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};
type Picks = { models: string[] };
const pickOne = (draft: { models: readonly string[] }) => draft.models.length ? undefined : '请至少选择一个模型。';

/**
 * A candidate's effort, read as pf's ParseCandidate does (internal/common/harness): the last `:` segment after the
 * model is the effort only when it is a word of the closed effort set (pi's list is that whole set); any other segment
 * (`qwen3:32b`) is part of the model ID.
 */
function effortOf(candidate: string) {
  const at = candidate.lastIndexOf(':');
  return at > candidate.indexOf(':') && harnessEfforts.pi.includes(candidate.slice(at + 1)) ? candidate.slice(at + 1) : undefined;
}

/** A candidate's model without its effort: `pi:prov/model:high` → `pi:prov/model`; `pi:prov/qwen3:32b` stays whole. */
const modelOf = (candidate: string) => effortOf(candidate) ? candidate.slice(0, candidate.lastIndexOf(':')) : candidate;

/**
 * The models the host's model connections offer, as chain candidates (`<harness>:<model>`): Pi's by connection or
 * provider, then Claude Code's. Each reads as its name and its connection's (`detail`): a model added in 设置 → Harness
 * sits under the connection's internal key, `pi:polyforge-<uuid>/<model>`, which the page never shows (P, dev.19; the
 * host names the key as `providerName`). A model whose own ID ends in an effort word (`deep:high`) cannot be one, pf
 * would read that segment as the effort: `effortEnding` names those.
 */
function connectionModels(catalogs: SettingsHarnessCatalogs | undefined): { models: PickerModel[]; effortEnding: string[] } {
  const rows = [
    ...(catalogs?.pi ?? []).flatMap(model => model.provider ? [{ model: model.id, id: `pi:${model.provider}/${model.id}`,
      name: model.name || model.id, detail: model.providerName ?? model.provider }] : []),
    ...(catalogs?.claude ?? []).map(model => ({ model: model.id, id: `claude:${model.id}`, name: model.name || model.id, detail: 'Claude Code' })),
  ];
  return {
    models: rows.filter(row => !effortOf(row.id) && candidatePattern.test(row.id)).map(({ id, name, detail }) => ({ id, name, detail })),
    effortEnding: [...new Set(rows.filter(row => effortOf(row.id)).map(row => row.model))],
  };
}

/** How a candidate reads: its model's name, its connection, its effort. No connection lists it: its model's own ID. */
type CandidateName = { name: string; detail: string; effort?: string };

function candidateName(candidate: string, models: ReadonlyMap<string, PickerModel>): CandidateName {
  const effort = effortOf(candidate);
  const model = modelOf(candidate);
  const listed = models.get(model);
  const own = model.slice(model.indexOf(':') + 1);
  return { name: listed?.name ?? (model.startsWith('pi:') && own.includes('/') ? own.slice(own.indexOf('/') + 1) : own),
    detail: listed?.detail ?? '未在已配置的模型中', ...(effort ? { effort: effortLabel(effort) } : {}) };
}

/** A candidate in one line, for its buttons' names and the messages: 「gpt-6.2-sol · gmi-sub2 · 思考 高」. */
const candidateText = ({ name, detail, effort }: CandidateName, listed: boolean) =>
  [name, ...listed ? [detail] : [], ...effort ? [`思考 ${effort}`] : []].join(' · ');

/** A removal waiting for its confirmation (every 删除 asks first, K12). A refusal stays in it while it is open, else comes as a toast (CU8). */
type Removal = { index: number; busy?: boolean; error?: string; detail?: string };

/** `onOpenConnections`: where the host's model connections are added (Harness › 安装与登录). */
export function DefaultChainSection({ props, onOpenConnections }: { props: SettingsViewProps; onOpenConnections?: () => void }) {
  const [removal, setRemoval] = useState<Removal>();
  const removalShown = useRef(removal);
  removalShown.current = removal;
  // The candidate a move was about: its refusal shows under its row.
  const [moved, setMoved] = useState<string>();
  const [announcement, setAnnouncement] = useState('');
  const action = useSettingsAction();
  const closed = useClosed();
  const hintId = useId();
  const { tiers, onSaveTier, workstation } = props;
  const candidates = tiers?.find(tier => tier.id === 'default')?.candidates;
  const editable = Boolean(workstation?.connected && onSaveTier);
  const { models, effortEnding } = connectionModels(props.harnessCatalogs);
  const listed = new Map(models.map(model => [model.id, model]));
  const label = (candidate: string) => candidateText(candidateName(candidate, listed), listed.has(modelOf(candidate)));

  /** Writes the whole list against the list last read (no row: null); a refusal throws. */
  async function write(next: readonly string[], done: string) {
    if (!editable || !onSaveTier) throw new Error('主机默认回退链只读。');
    await onSaveTier({ id: 'default', candidates: next, expected: candidates?.length ? candidates : null });
    // The list shows the change; a screen reader hears it.
    setAnnouncement(done);
  }

  /** Reordering applies at once; a refusal leaves the list as it was, with the reason under the moved row. */
  function move(from: number, to: number) {
    if (!candidates || action.pending || !editable) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from];
    const position = () => setAnnouncement(`${label(candidate)}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    setMoved(candidate);
    void action.run(async () => {
      await write(next, '模型顺序已保存');
      position();
    });
  }

  /** 「删除」 on a candidate: asks first. */
  function askRemove(index: number) {
    if (!candidates || action.pending) return;
    action.clearError();
    setRemoval({ index });
  }

  function remove({ index }: Removal) {
    const list = candidates ?? [];
    const candidate = list[index];
    const next = list.filter((_, i) => i !== index);
    const shown = () => !closed.current && removalShown.current?.index === index;
    setRemoval({ index, busy: true });
    void (async () => {
      try {
        await write(next, next.length ? `已删除 ${label(candidate)}` : '主机默认回退链已恢复为未配置');
        if (shown()) setRemoval(undefined);
      } catch (failure) {
        if (shown()) setRemoval({ index, error: errorText(failure), detail: failureDetail(failure) });
        else toast(`删除 ${label(candidate)} 出错：${errorText(failure)}`, { tone: 'error' });
      }
    })();
  }

  const removing = removal && candidates?.[removal.index];
  const last = candidates?.length === 1;
  return <Section id="default-chain" title="主机默认回退链" scope="host" className="pf-settings-default-chain">
    <Help>步骤没有自己的模型时，按顺序尝试这里的模型；工作流或工作空间为步骤配置的模型优先。</Help>
    {props.failures?.tiers && <ErrorDetail className="pf-settings-error" role="note" detail={props.failures.tiers.detail}>
      {props.failures.tiers.reason}</ErrorDetail>}
    {candidates?.length ? <CandidateList candidates={candidates} models={listed} label={label} editable={editable} pending={action.pending} hintId={hintId}
      onMove={move} onRemove={askRemove} refusal={candidate => candidate === moved && action.error
        ? <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail> : undefined} /> :
      <Empty>{candidates ? '未配置：选择模型后，没有自己模型的步骤按顺序使用它们。'
        : props.issues?.tiers ?? (props.polyforgeSettingsRead?.loading ? '正在读取…' : '候选模型未加载。')}</Empty>}
    {editable && candidates && (models.length ? <InlineAdd<Picks> label="添加模型" disabled={action.pending}
      values={{ models: [] }} validate={pickOne} onOpenChange={() => action.clearError()}
      onSave={({ models: picked }) => write([...candidates, ...picked], `已添加 ${picked.length} 个模型`)}>
      <ChainModels choices={models.filter(model => !candidates.includes(model.id))} effortEnding={effortEnding} />
    </InlineAdd> : <NoConnections onOpenConnections={onOpenConnections} />)}
    {editable && candidates && candidates.length > 1 &&
      <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
    <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
    {!editable && candidates && <Help>只读：{workstation?.connected ? '此主机不支持在这里修改主机默认回退链。' : '未连接主机。'}</Help>}
    <LearnMore summary="回退链怎么用">
      <p>步骤从首选模型开始，遇可回退故障时换下一个；Pi 模型须在此主机的模型连接里，没有的会被跳过。</p>
      <p>在主机上也可用 <code>pf config set step_tiers.default … --host</code> 修改。</p>
    </LearnMore>
    {removal && removing !== undefined && <ConfirmDialog danger busy={removal.busy} confirmLabel="删除" title="从主机默认回退链删除模型？"
      message={<>
        <ul className="pf-settings-confirm-points">
          <li>{candidateName(removing, listed).name}</li>
          <li>{last ? '最后一个模型，主机默认回退链恢复为未配置。' : '步骤不再尝试这个模型。'}</li>
        </ul>
        {removal.error && <ErrorDetail className="pf-settings-error" detail={removal.detail}>{removal.error}</ErrorDetail>}
      </>}
      onConfirm={() => remove(removal)} onCancel={() => setRemoval(undefined)} />}
  </Section>;
}

/**
 * The models to add, checked from the host's model connections (no ID typed by hand); they join the chain in the order
 * checked. Enter saves the form (edited in place: no save button). `effortEnding`: the models pf cannot take as candidates.
 */
function ChainModels({ choices, effortEnding }: { choices: readonly PickerModel[]; effortEnding: readonly string[] }) {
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

function NoConnections({ onOpenConnections }: { onOpenConnections?: () => void }) {
  return <p className="pf-settings-muted pf-settings-chain-hint">请先在「安装与登录」里配置模型连接。
    {onOpenConnections && <button type="button" className="pf-settings-jump" onClick={onOpenConnections}>去安装与登录 ›</button>}
  </p>;
}

type Drag = { pointer: number; from: number; to: number };

function CandidateList({ candidates, models, label, editable, pending, hintId, onMove, onRemove, refusal }: {
  candidates: readonly string[]; models: ReadonlyMap<string, PickerModel>; label: (candidate: string) => string; editable: boolean;
  pending: boolean; hintId: string;
  onMove: (from: number, to: number) => void; onRemove: (index: number) => void;
  /** A write's refusal about this candidate, under its row. */
  refusal: (candidate: string) => ReactNode;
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
    {candidates.map((candidate, index) => { const shown = candidateName(candidate, models); return <li key={candidate} data-dragging={drag?.from === index || undefined}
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
      {refusal(candidate)}
    </li>; })}
  </ol>;
}
