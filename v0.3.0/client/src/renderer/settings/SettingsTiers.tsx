import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { Dialog, Field } from '../ui/index.ts';
import { useSettingsFeedback } from './feedback.tsx';
import type { SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';

// Same grammar as the workstation's step_tiers check (settings-service.ts).
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;
const candidatePattern = /^(pi|claude|codex):[^:\s]+(?::[^:\s]+)?$/;
const keyMoves: Record<string, (from: number, last: number) => number> = {
  ArrowUp: from => from - 1, ArrowDown: from => from + 1, Home: () => 0, End: (_, last) => last,
};

export function SettingsTiers({ props }: { props: SettingsViewProps }) {
  const [id, select] = useState<string>();
  // 新增档位 and 新增候选 each open a dialog, as the design's fallback settings do.
  const [adding, setAdding] = useState<'tier' | 'candidate'>();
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
      setAdding(undefined);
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

  function open(kind?: 'tier' | 'candidate') {
    action.clearError();
    setAdding(kind);
  }

  return <>
    <PageHead title="能力档" description="工作站 Host 的工单步骤模型目录，候选按配置顺序排列。" />
    <div className="pf-settings-split pf-settings-tiers">
      <nav aria-label="能力档列表">
        <SectionHead title="Host 档位" actions={<Button icon={<Icon name="plus" />} disabled={!editable || action.pending} onClick={() => open('tier')}>新增档位</Button>} />
        {tiers?.map(tier => <button type="button" className="pf-settings-list-row" aria-pressed={tier.id === selected?.id} key={tier.id}
          onClick={() => { select(tier.id); action.clearError(); }}>
          <span className="pf-settings-grow">{tier.name}</span><small>{tier.candidates ? `${tier.candidates.length} 个候选` : '未知'}</small>
        </button>)}
        {!tiers?.length && <Empty>{props.issues?.tiers ?? (tiers ? '当前工作站没有能力档。' : '能力档尚未接入。')}</Empty>}
      </nav>
      <section className="pf-settings-detail" aria-label="能力档详情">
        {selected ? <>
          <SectionHead title={`${selected.name} · 候选顺序`} actions={editable && candidates &&
            <Button icon={<Icon name="plus" />} disabled={action.pending} onClick={() => open('candidate')}>新增候选</Button>} />
          {!adding && action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
          {candidates?.length ? <CandidateList candidates={candidates} editable={editable} pending={action.pending} hintId={hintId}
            onMove={move} onRemove={index => save(selected.id, candidates.filter((_, i) => i !== index), `已删除 ${candidates[index]}`)} /> :
            <Empty>{candidates ? '暂无候选模型。' : '候选模型未加载。'}</Empty>}
          {editable && <p id={hintId} className="pf-settings-sr">拖动抓手调整顺序。聚焦抓手后，按上、下方向键移动一位，按 Home 或 End 移到首位或末位。顺序自动保存。</p>}
          <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
        </> : <Empty>选择档位查看候选顺序。</Empty>}
        {!editable && tiers && <p className="pf-settings-muted">当前档位目录为只读。工作站操作员可通过 <code>pf config set step_tiers.&lt;tier&gt; … --host</code> 修改。</p>}
      </section>
    </div>
    <footer className="pf-settings-page-footer">
      <details className="pf-settings-help">
        <summary>一张工单怎么用</summary>
        <p>同一张工单的构建可以选 <code>strong</code>，审查可以选 <code>judge</code>。步骤从所选档位的首选模型开始，遇到可回退的故障时试下一项。</p>
        <p>LLM 按工单步骤推荐档位，当前由会话用 <code>pf override --tier</code> 应用。步骤覆盖选择 <code>default</code> 时沿用基础配置。</p>
      </details>
    </footer>
    {adding === 'tier' && <AddDialog title="新增档位" label="档位名称" placeholder="例如 fast-review" maxLength={40} pending={action.pending}
      error={action.error} onClose={() => open()} check={tier => !tierPattern.test(tier) ? '请使用小写字母开头的小写字母、数字或连字符，最多 40 字符。' :
        tiers?.some(row => row.id === tier) ? '此档位已存在。' : undefined} onAdd={tier => save(tier, [], `已新增档位 ${tier}`)} />}
    {adding === 'candidate' && selected && candidates && <AddDialog title="新增候选" label="候选模型" placeholder="例如 pi:provider/model:high"
      maxLength={256} pending={action.pending} error={action.error} onClose={() => open()}
      check={candidate => !candidatePattern.test(candidate) ? '填写 Harness:模型，必要时在末尾加 :Effort，例如 pi:provider/model:high。' :
        candidates.includes(candidate) ? '这个模型候选已存在。' : undefined}
      onAdd={candidate => save(selected.id, [...candidates, candidate], `已新增候选 ${candidate}`)} />}
  </>;
}

/** One value in a dialog: check returns the field's error; a save failure stays in the dialog, a save closes it. */
function AddDialog({ title, label, placeholder, maxLength, pending, error, check, onAdd, onClose }: {
  title: string; label: string; placeholder: string; maxLength: number; pending: boolean; error: string;
  check: (value: string) => string | undefined; onAdd: (value: string) => void; onClose: () => void;
}) {
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState('');
  const trimmed = value.trim();
  return <Dialog title={title} onClose={() => { if (!pending) onClose(); }} onSubmit={() => {
    if (pending) return;
    const invalid = check(trimmed);
    setProblem(invalid ?? '');
    if (!invalid) onAdd(trimmed);
  }} footer={<>
    <Button disabled={pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={pending || !trimmed}>添加</Button>
  </>}>
    <Field label={label} error={problem}><input value={value} required maxLength={maxLength} placeholder={placeholder} spellCheck={false}
      autoComplete="off" disabled={pending} onChange={event => { setValue(event.target.value); setProblem(''); }} /></Field>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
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
      <div className="pf-settings-candidate">
        {editable && <button type="button" className="pf-settings-handle" aria-label={`调整候选顺序：${candidate}`} aria-describedby={hintId}
          aria-keyshortcuts="ArrowUp ArrowDown Home End" title="拖动排序，或用方向键调整" aria-disabled={pending || undefined}
          onKeyDown={event => keyDown(event, index)} onPointerDown={event => pointer(event, index)} onPointerMove={event => pointer(event, index)}
          onPointerUp={event => pointer(event, index)} onPointerCancel={event => pointer(event, index)}>
          <span className="pf-settings-grip" aria-hidden="true" />
        </button>}
        <span className="pf-settings-grow"><code>{candidate}</code>{index === 0 && <small>首选</small>}</span>
        {editable && <Button disabled={pending} aria-label={`删除 ${candidate}`} onClick={() => onRemove(index)}>删除</Button>}
      </div>
    </li>)}
  </ol>;
}
