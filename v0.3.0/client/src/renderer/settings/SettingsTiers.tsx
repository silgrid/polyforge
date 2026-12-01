import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useSettingsFeedback } from './feedback.tsx';
import { GroupField, InlineAdd } from './inline.tsx';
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
  const [announcement, setAnnouncement] = useState('');
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const hintId = useId();
  const { tiers, onSaveTier, workstation } = props;
  const selected = tiers?.find(tier => tier.id === id) ?? tiers?.[0];
  const editable = Boolean(workstation?.connected && onSaveTier);
  const candidates = selected?.candidates;

  /** Writes a tier's whole candidate list against the list last read; a refusal throws. */
  async function write(tier: string, next: readonly string[], done: string) {
    if (!editable || !onSaveTier) throw new Error('档位只读。');
    await onSaveTier({ id: tier, candidates: next, expected: tiers?.find(item => item.id === tier)?.candidates ?? null });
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
    const position = () => setAnnouncement(`${candidate}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    apply(next, `${selected.name} 的候选顺序已保存`, position);
  }

  return <>
    <PageHead title="能力档" description="工单步骤可用的模型档位，候选按顺序尝试。" />
    <div className="pf-settings-split pf-settings-tiers">
      <nav aria-label="能力档列表">
        <SectionHead title="档位" />
        {tiers?.map(tier => <button type="button" className="pf-settings-list-row" aria-pressed={tier.id === selected?.id} key={tier.id}
          onClick={() => { select(tier.id); action.clearError(); }}>
          <span className="pf-settings-grow">{tier.name}</span><small>{tier.candidates ? `${tier.candidates.length} 个候选` : '未知'}</small>
        </button>)}
        {!tiers?.length && <Empty>{props.issues?.tiers ?? (tiers ? '暂无能力档' : '能力档暂未接入')}</Empty>}
        <InlineAdd label="新增档位" disabled={!editable || action.pending} values={{ name: '' }} onOpenChange={() => action.clearError()}
          onSave={({ name }) => write(name, [], `已新增档位 ${name}`)}>
          <GroupField name="name" label="档位名称" placeholder="例如 fast-review" maxLength={40} mono validate={tier =>
            !tierPattern.test(tier) ? '仅限小写字母、数字和连字符，以字母开头，最多 40 位。' :
            tiers?.some(row => row.id === tier) ? '此档位已存在。' : undefined} />
        </InlineAdd>
      </nav>
      <section className="pf-settings-detail" aria-label="能力档详情">
        {selected ? <>
          <SectionHead title={`${selected.name} · 候选顺序`} />
          {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
          {candidates?.length ? <CandidateList candidates={candidates} editable={editable} pending={action.pending} hintId={hintId}
            onMove={move} onRemove={index => apply(candidates.filter((_, i) => i !== index), `已删除 ${candidates[index]}`)} /> :
            <Empty>{candidates ? '暂无候选模型。' : '候选模型未加载。'}</Empty>}
          {editable && candidates && <InlineAdd key={selected.id} label="新增候选" disabled={action.pending} values={{ candidate: '' }}
            onOpenChange={() => action.clearError()}
            onSave={({ candidate }) => write(selected.id, [...candidates, candidate], `已新增候选 ${candidate}`)}>
            <GroupField name="candidate" label="候选模型" placeholder="例如 pi:provider/model:high" maxLength={256} mono validate={candidate =>
              !candidatePattern.test(candidate) ? '格式为 Harness:模型[:Effort]，如 pi:provider/model:high。' :
              candidates.includes(candidate) ? '此候选已存在。' : undefined} />
          </InlineAdd>}
          {editable && <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
          <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
        </> : <Empty>选择档位查看候选顺序。</Empty>}
        {!editable && tiers && <p className="pf-settings-muted">档位只读，可在主机运行 <code>pf config set step_tiers.&lt;tier&gt; … --host</code> 修改。</p>}
      </section>
    </div>
    <footer className="pf-settings-page-footer">
      <details className="pf-settings-help">
        <summary>一张工单怎么用</summary>
        <p>例如构建用 <code>strong</code>、审查用 <code>judge</code>；步骤从首选模型开始，遇可回退故障时换下一项。</p>
        <p>会话用 <code>pf override --tier</code> 为步骤指定档位；选 <code>default</code> 则沿用基础配置。</p>
      </details>
    </footer>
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
