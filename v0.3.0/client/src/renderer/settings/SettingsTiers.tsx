import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useSettingsFeedback } from './feedback.tsx';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, PageHead, SectionHead, useSettingsAction } from './ui.tsx';

// Same grammar as the workstation's step_tiers check (settings-service.ts).
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;
const candidatePattern = /^(pi|claude|codex):[^:\s]+(?::[^:\s]+)?$/;
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};

export function SettingsTiers({ props }: { props: SettingsViewProps }) {
  const [id, select] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const hintId = useId();
  const { tiers, onSaveTier, workstation } = props;
  const selected = tiers?.find(tier => tier.id === id) ?? tiers?.[0];
  const editable = Boolean(workstation?.connected && onSaveTier);
  const candidates = selected?.candidates;

  function save(tier: string, next: readonly string[], done: string, after?: () => void) {
    if (!editable || !onSaveTier) return;
    void action.run(async () => {
      await onSaveTier({ id: tier, candidates: next, expected: tiers?.find(item => item.id === tier)?.candidates ?? null });
      select(tier);
      setAdding(false);
      setName('');
      after?.();
      notify(done);
    });
  }

  function move(from: number, to: number) {
    if (!selected || !candidates || action.pending) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from];
    const position = () => setAnnouncement(`${candidate}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    save(selected.id, next, `${selected.name} 的候选顺序已保存`, position);
  }

  function addTier() {
    const tier = name.trim();
    if (!tierPattern.test(tier)) return setNameError('请使用小写字母开头的小写字母、数字或连字符，最多 40 字符。');
    if (tiers?.some(row => row.id === tier)) return setNameError('此档位已存在。');
    setNameError('');
    save(tier, [], `已新增档位 ${tier}`);
  }

  return <>
    <PageHead title="能力档" description="工作站 Host 的工单步骤模型目录，候选按配置顺序排列。" />
    <div className="pf-settings-split pf-settings-workflows">
      <nav aria-label="能力档列表">
        <SectionHead title="Host 档位" actions={<Button icon="plus" disabled={!editable || action.pending} onClick={() => setAdding(true)}>新增档位</Button>} />
        {tiers?.map(tier => <button type="button" className="pf-settings-list-row" aria-pressed={tier.id === selected?.id} key={tier.id}
          onClick={() => { select(tier.id); setAdding(false); action.clearError(); }}>
          <span className="pf-settings-grow">{tier.name}</span><small>{tier.candidates ? `${tier.candidates.length} 个候选` : '未知'}</small>
        </button>)}
        {!tiers?.length && <Empty>{props.issues?.tiers ?? (tiers ? '当前工作站没有能力档。' : '能力档尚未接入。')}</Empty>}
      </nav>
      <section className="pf-settings-detail" aria-label="能力档详情">
        {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
        {adding ? <form className="pf-settings-inline-form" noValidate onSubmit={event => { event.preventDefault(); addTier(); }}>
          <label className="pf-settings-field">档位名称<input required maxLength={40} placeholder="例如 fast-review" value={name}
            aria-invalid={Boolean(nameError)} onChange={event => { setName(event.target.value); setNameError(''); }} /></label>
          <Button type="submit" disabled={action.pending || !name.trim()}>新增</Button>
          <Button onClick={() => { setAdding(false); setNameError(''); }}>取消</Button>
          {nameError && <p className="pf-settings-error" role="alert">{nameError}</p>}
        </form> : selected ? <>
          <PageHead title={`${selected.name} · 候选顺序`} />
          {candidates?.length ? <CandidateList candidates={candidates} editable={editable} pending={action.pending} hintId={hintId}
            onMove={move} onRemove={index => save(selected.id, candidates.filter((_, i) => i !== index), `已删除 ${candidates[index]}`)} /> :
            <Empty>{candidates ? '暂无候选模型。' : '候选模型未加载。'}</Empty>}
          {editable && <p id={hintId} className="pf-settings-muted">拖动抓手调整顺序。聚焦抓手后，按上、下方向键移动一位，按 Home 或 End 移到首位或末位。顺序自动保存。</p>}
          <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
          {editable && candidates && <CandidateInput key={selected.id} disabled={action.pending} candidates={candidates}
            onAdd={candidate => save(selected.id, [...candidates, candidate], `已新增候选 ${candidate}`)} />}
        </> : <Empty>选择档位查看候选顺序。</Empty>}
        {!editable && tiers && <p className="pf-settings-muted">当前档位目录为只读。工作站操作员可通过 <code>pf config set step_tiers.&lt;tier&gt; … --host</code> 修改。</p>}
        <details className="pf-settings-config pf-settings-tier-help">
          <summary>一张工单怎么用</summary>
          <p>同一张工单的构建可以选 <code>strong</code>，审查可以选 <code>judge</code>。步骤从所选档位的首选模型开始，遇到可回退的故障时试下一项。</p>
          <p>LLM 按工单步骤推荐档位，当前由会话用 <code>pf override --tier</code> 应用。步骤覆盖选择 <code>default</code> 时沿用基础配置。</p>
        </details>
      </section>
    </div>
  </>;
}

type Drag = { pointer: number; from: number; to: number };

function CandidateList({ candidates, editable, pending, hintId, onMove, onRemove }: {
  candidates: readonly string[]; editable: boolean; pending: boolean; hintId: string;
  onMove: (from: number, to: number) => void; onRemove: (index: number) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<Drag>();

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
    {candidates.map((candidate, index) => <li key={candidate} data-dragging={drag?.from === index || undefined}
      data-drop={drag && drag.to === index && drag.from !== index ? (drag.to < drag.from ? 'before' : 'after') : undefined}>
      {editable && <button type="button" className="pf-settings-handle" aria-label={`调整候选顺序：${candidate}`} aria-describedby={hintId}
        aria-keyshortcuts="ArrowUp ArrowDown Home End" title="拖动排序，或用方向键调整" aria-disabled={pending || undefined}
        onKeyDown={event => keyDown(event, index)} onPointerDown={event => pointer(event, index)} onPointerMove={event => pointer(event, index)}
        onPointerUp={event => pointer(event, index)} onPointerCancel={event => pointer(event, index)}>
        <span aria-hidden="true">⋮⋮</span>
      </button>}
      <code>{candidate}</code>{index === 0 && <small className="pf-settings-badge">首选</small>}
      {editable && <div className="pf-settings-actions">
        <Button disabled={pending} aria-label={`删除 ${candidate}`} onClick={() => onRemove(index)}>删除</Button>
      </div>}
    </li>)}
  </ol>;
}

function CandidateInput({ disabled, candidates, onAdd }: { disabled: boolean; candidates: readonly string[]; onAdd: (candidate: string) => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const candidate = value.trim();
  return <form className="pf-settings-inline-form" noValidate onSubmit={event => {
    event.preventDefault();
    if (!candidatePattern.test(candidate)) return setError('填写 Harness:模型，必要时在末尾加 :Effort，例如 pi:provider/model:high。');
    if (candidates.includes(candidate)) return setError('这个模型候选已存在。');
    setError('');
    onAdd(candidate);
  }}>
    <label className="pf-settings-field">候选模型<input required maxLength={256} placeholder="pi:provider/model:high" value={value}
      aria-invalid={Boolean(error)} onChange={event => { setValue(event.target.value); setError(''); }} /></label>
    <Button type="submit" disabled={disabled || !candidate}>新增候选</Button>
    {error && <p className="pf-settings-error" role="alert">{error}</p>}
  </form>;
}
