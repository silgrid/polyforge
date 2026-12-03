import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { harnessEfforts } from '../../shared/jobs-wire.ts';
import { ConfirmDialog } from '../ui/index.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { useSettingsFeedback } from './feedback.tsx';
import { GroupField, InlineAdd, useInlineGroup } from './inline.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import type { PickerModel } from './ModelPicker.tsx';
import { effortLabels } from './SettingsModels.tsx';
import type { SettingsHarnessCatalogs, SettingsTier, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';

// Same grammar as the workstation's step_tiers check (settings-service.ts).
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;
const candidatePattern = /^(pi|claude|codex):\S+$/;
/** What the conventional and the lanes' tier names are for; any other name shows as itself. */
const descriptions: Readonly<Record<string, string>> = { default: '主力模型', cheap: '便宜、快', mid: '中等' };
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};
type Picks = { name: string; models: string[] };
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
 * The models the host's model connections offer, as tier candidates (`<harness>:<model>`): Pi's by connection or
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
    detail: listed?.detail ?? '未在已配置的模型中', ...(effort ? { effort: effortLabels.get(effort) ?? effort } : {}) };
}

/** A candidate in one line, for its buttons' names and the messages: 「gpt-6.2-sol · gmi-sub2 · 思考 高」. */
const candidateText = ({ name, detail, effort }: CandidateName, listed: boolean) =>
  [name, ...listed ? [detail] : [], ...effort ? [`思考 ${effort}`] : []].join(' · ');

const tierState = (tier: SettingsTier) => !tier.candidates ? '未知' : tier.candidates.length ? `${tier.candidates.length} 个模型` : '未配置';

export function SettingsTiers({ props, onOpenHarness }: { props: SettingsViewProps; onOpenHarness?: () => void }) {
  const [id, select] = useState<string>();
  // A custom tier's last model asks before the tier goes.
  const [deleting, setDeleting] = useState<SettingsTier>();
  const [announcement, setAnnouncement] = useState('');
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const hintId = useId();
  const { tiers, onSaveTier, workstation } = props;
  const selected = tiers?.find(tier => tier.id === id) ?? tiers?.[0];
  const editable = Boolean(workstation?.connected && onSaveTier);
  const candidates = selected?.candidates;
  const { models, effortEnding } = connectionModels(props.harnessCatalogs);
  const listed = new Map(models.map(model => [model.id, model]));
  const label = (candidate: string) => candidateText(candidateName(candidate, listed), listed.has(modelOf(candidate)));

  /** Writes a tier's whole list against the list last read (no row: a placeholder or a new tier); a refusal throws. */
  async function write(tier: string, next: readonly string[], done: string) {
    if (!editable || !onSaveTier) throw new Error('档位只读。');
    const stored = tiers?.find(item => item.id === tier)?.candidates;
    await onSaveTier({ id: tier, candidates: next, expected: stored?.length ? stored : null });
    select(tier);
    notify(done);
  }

  /** Removing and reordering apply at once; a refusal leaves the list as it was, with the reason above it. */
  function apply(next: readonly string[], done: string, after?: () => void) {
    if (!selected || !editable) return;
    const tier = selected.id;
    void action.run(async () => {
      await write(tier, next, done);
      after?.();
    });
  }

  function move(from: number, to: number) {
    if (!selected || !candidates || action.pending) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from];
    const position = () => setAnnouncement(`${label(candidate)}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    apply(next, `${selected.name} 的模型顺序已保存`, position);
  }

  /** The last model: a built-in name goes back to 未配置, a custom tier is deleted once confirmed. */
  function remove(index: number) {
    if (!selected || !candidates || action.pending) return;
    const next = candidates.filter((_, i) => i !== index);
    if (next.length) return apply(next, `已删除 ${label(candidates[index])}`);
    if (selected.builtin) return apply(next, `${selected.name} 已恢复为未配置`);
    setDeleting(selected);
  }

  function deleteTier(tier: SettingsTier) {
    void action.run(async () => {
      try {
        await write(tier.id, [], `已删除档位 ${tier.name}`);
        select(undefined);
      } finally { setDeleting(undefined); }
    });
  }

  function open(next: string) {
    select(next);
    action.clearError();
  }

  return <>
    <PageHead title="能力档" description="工作流步骤按这里的模型顺序尝试；工作空间里为该步骤或该档位单独配置的优先。未配置的档位沿用工作流默认值。" />
    <div className="pf-settings-split pf-settings-tiers">
      <nav aria-label="能力档列表">
        <SectionHead title="档位" />
        {tiers?.map(tier => <button type="button" className="pf-settings-list-row" aria-pressed={tier.id === selected?.id} key={tier.id}
          onClick={() => open(tier.id)}>
          <span className="pf-settings-grow">{tier.name}{descriptions[tier.id] && <small>{descriptions[tier.id]}</small>}</span>
          <small>{tierState(tier)}</small>
        </button>)}
        {!tiers?.length && <Empty>{props.issues?.tiers ?? (tiers ? '暂无能力档' : '能力档暂未接入')}</Empty>}
        <FailureReason failure={props.failures?.tiers} />
        {/* 「＋ 新增档位」 opens the new tier's name and models in place, at the list's end. */}
        {editable && tiers && <InlineAdd<Picks> label="新增档位" disabled={action.pending} values={{ name: '', models: [] }} validate={pickOne}
          onOpenChange={() => action.clearError()} onSave={({ name, models: picked }) => write(name, picked, `已新增档位 ${name}`)}>
          <GroupField name="name" label="档位名称" placeholder="例如 fast-review" maxLength={40} mono validate={tier =>
            !tierPattern.test(tier) ? '仅限小写字母、数字和连字符，以字母开头，最多 40 位。' :
            tiers.some(row => row.id === tier) ? '此档位已存在。' : undefined} />
          {models.length ? <TierModels choices={models} effortEnding={effortEnding} /> : <NoConnections onOpenHarness={onOpenHarness} />}
        </InlineAdd>}
      </nav>
      <section className="pf-settings-detail" aria-label="能力档详情">
        {selected ? <>
          <SectionHead title={`${selected.name} · 模型顺序`} />
          {descriptions[selected.id] && <p className="pf-settings-muted">{descriptions[selected.id]}</p>}
          {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
          {candidates?.length ? <CandidateList candidates={candidates} models={listed} label={label} editable={editable} pending={action.pending} hintId={hintId}
            onMove={move} onRemove={remove} /> :
            <Empty>{candidates ? '未配置：选择模型后，指定此档位的步骤按顺序使用它们。' : '候选模型未加载。'}</Empty>}
          {editable && candidates && (models.length ? <InlineAdd<Pick<Picks, 'models'>> key={selected.id} label="添加模型" disabled={action.pending}
            values={{ models: [] }} validate={pickOne} onOpenChange={() => action.clearError()}
            onSave={({ models: picked }) => write(selected.id, [...candidates, ...picked], `已为 ${selected.name} 添加 ${picked.length} 个模型`)}>
            <TierModels choices={models.filter(model => !candidates.includes(model.id))} effortEnding={effortEnding} />
          </InlineAdd> : <NoConnections onOpenHarness={onOpenHarness} />)}
          {editable && candidates && candidates.length > 1 &&
            <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
          <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
        </> : <Empty>选择档位查看模型顺序。</Empty>}
        {!editable && tiers && <p className="pf-settings-muted">档位只读，可在主机运行 <code>pf config set step_tiers.&lt;tier&gt; … --host</code> 修改。</p>}
      </section>
    </div>
    <footer className="pf-settings-page-footer">
      <details className="pf-settings-help">
        <summary>一张工单怎么用</summary>
        <p>例如审查用 <code>mid</code>、机械步骤用 <code>cheap</code>；步骤从首选模型开始，遇可回退故障时换下一项。</p>
        <p>会话用 <code>pf override --tier</code> 为步骤指定档位；选 <code>default</code> 则沿用基础配置。</p>
      </details>
    </footer>
    {deleting && <ConfirmDialog title={`删除档位 ${deleting.name}？`} danger busy={action.pending} confirmLabel="删除档位"
      message="这是此档位的最后一个模型，移除后档位一并删除；已指定此档位的工单步骤改按其他模型配置运行。"
      onConfirm={() => deleteTier(deleting)} onCancel={() => setDeleting(undefined)} />}
  </>;
}

/**
 * The models to add, checked from the host's model connections (no ID typed by hand); they join the tier in the order
 * checked. Enter saves the form (edited in place: no save button). `effortEnding`: the models pf cannot take as candidates.
 */
function TierModels({ choices, effortEnding }: { choices: readonly PickerModel[]; effortEnding: readonly string[] }) {
  const { draft, set, saving } = useInlineGroup<Pick<Picks, 'models'>>();
  const picked = draft.models;
  if (!choices.length) return <p className="pf-settings-muted">已配置的模型都已在此档位中。</p>;
  const label = new Map(choices.map(model => [model.id, `${model.name} · ${model.detail}`]));
  return <>
    <ModelPicker label="选择模型" state={{ status: 'done', models: choices }} selected={picked} typed={false} disabled={saving}
      onToggle={(model, checked) => set('models', checked ? [...picked.filter(item => item !== model), model] : picked.filter(item => item !== model))} />
    {picked.length > 0 && <p className="pf-settings-muted">按勾选顺序加入：{picked.map(model => label.get(model) ?? model).join(' → ')}</p>}
    {effortEnding.length > 0 && <p className="pf-settings-muted">
      ID 末段是 effort 名（如 :high）的模型不能作为档位候选，pf 会把这一段读作 effort：{effortEnding.join('、')}。</p>}
  </>;
}

function NoConnections({ onOpenHarness }: { onOpenHarness?: () => void }) {
  return <div className="pf-settings-actions pf-settings-tier-hint">
    <p className="pf-settings-muted">请先在 Harness 里配置模型连接</p>
    {onOpenHarness && <Button icon={<Icon name="arrow" />} onClick={onOpenHarness}>前往 Harness</Button>}
  </div>;
}

type Drag = { pointer: number; from: number; to: number };

function CandidateList({ candidates, models, label, editable, pending, hintId, onMove, onRemove }: {
  candidates: readonly string[]; models: ReadonlyMap<string, PickerModel>; label: (candidate: string) => string; editable: boolean;
  pending: boolean; hintId: string;
  onMove: (from: number, to: number) => void; onRemove: (index: number) => void;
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
        <span className="pf-settings-grow pf-settings-tier-model">{shown.name}
          <span className="pf-settings-muted">{shown.detail}{shown.effort && ` · 思考 ${shown.effort}`}</span>
          {index === 0 && <small>首选</small>}</span>
        {editable && <Button disabled={pending} aria-label={`删除 ${label(candidate)}`} onClick={() => onRemove(index)}>删除</Button>}
      </div>
    </li>; })}
  </ol>;
}
