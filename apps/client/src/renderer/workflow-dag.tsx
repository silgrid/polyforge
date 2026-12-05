import type { CSSProperties } from 'react';
import { rewindEdges } from './workflow-model.ts';

/** The step keys the DAG draws (`pf workflows show`'s steps, WFG interface §1.1). */
export type DagStep = {
  id: string; gate: boolean; on_fail: string; rewind_only: boolean; skippable: boolean; protected_stop: boolean;
  human_mergeable: boolean; model_tier: string;
};
/** A simulation run drawn on the DAG (workflow-model.ts simulationTrace): the path it took and where a person was asked. */
export type DagTrace = { visited: ReadonlySet<string>; asks: ReadonlySet<string>; skipped: ReadonlySet<string>; rewinds: readonly { from: string; to: string }[] };

const arrowPath = 'M2.5 8h10.8M9.5 4.5 13 8l-3.5 3.5';

/**
 * A lane's steps as a DAG: the first-round forward path, then the rewind-only steps on a track of their own that rejoins
 * the flow; each gate's rewind is a dashed arrow back to its target. The landing lock's steps share a band, a step that
 * stops for a person (protected_stop) or may be merged by one (human_mergeable) carries its mark. `onSelect` makes the
 * steps buttons (the editor's inspector); `trace` highlights a simulated run.
 */
export function WorkflowDag({ steps, landingLock, selected, onSelect, trace, label = '工作流步骤图' }: {
  steps: readonly DagStep[]; landingLock?: { enter: string; exit: string } | null; selected?: string;
  onSelect?: (id: string) => void; trace?: DagTrace; label?: string;
}) {
  const rewinds = rewindEdges(steps);
  const conditional = steps.filter(step => step.rewind_only);
  const forward = steps.filter(step => !step.rewind_only);
  const last = steps.findLastIndex(step => step.rewind_only);
  const rejoin = last >= 0 ? steps[last + 1] : undefined;
  const enter = landingLock ? steps.findIndex(step => step.id === landingLock.enter) : -1;
  const exit = landingLock ? steps.findIndex(step => step.id === landingLock.exit) : -1;
  const locked = new Set(enter >= 0 && exit >= enter ? steps.slice(enter, exit + 1).map(step => step.id) : []);
  const track = { rewinds, selected, onSelect, trace, locked };
  // The box scrolls sideways for a long lane; the legend under it wraps in the page's width.
  return <div className="wf-dag-wrap">
    <div className="wf-dag" role="region" aria-label={label} tabIndex={0}>
      <Track steps={forward} name="首轮前进路径" {...track} />
      {conditional.length > 0 && <Track steps={rejoin ? [...conditional, rejoin] : conditional} name="回退后补跑路径" {...track} />}
    </div>
    <p className="wf-dag-legend wf-muted">实线前进，虚线为门禁失败的回退{conditional.length ? '；第二行是「仅回退」步骤：首轮跳过，回退时补跑后汇入主流程' : ''}
      {locked.size ? '；底色为落地锁区间（landing_lock）' : ''}{trace ? '；高亮为模拟经过的步骤，「问」为人工点' : ''}。</p>
  </div>;
}

function Track({ steps, name, rewinds, selected, onSelect, trace, locked }: {
  steps: readonly DagStep[]; name: string; rewinds: readonly { from: string; to: string }[]; selected?: string;
  onSelect?: (id: string) => void; trace?: DagTrace; locked: ReadonlySet<string>;
}) {
  const ids = steps.map(step => step.id);
  const arrows = rewinds.flatMap(({ from, to }) => {
    const source = ids.indexOf(from);
    const target = ids.indexOf(to);
    return target < 0 || source <= target ? [] : [{ from, to, source, target }];
  });
  return <div className="wf-dag-track" style={{ '--wf-dag-columns': steps.length } as CSSProperties}>
    <ol aria-label={name}>
      {steps.map((step, index) => {
        const human = step.protected_stop || step.human_mergeable;
        const body = <>
          <code>{step.id}</code>
          <span className="wf-dag-tags">
            {step.gate && <small className="wf-badge">门禁</small>}
            {step.rewind_only && <small className="wf-badge" data-tone="amber">仅回退</small>}
            {step.skippable && <small className="wf-badge">可跳过</small>}
            {step.protected_stop && <small className="wf-badge" data-tone="red">人工确认点</small>}
            {step.human_mergeable && <small className="wf-badge" data-tone="red">可人工合并</small>}
            {trace?.asks.has(step.id) && <small className="wf-badge" data-tone="blue">问</small>}
          </span>
          {step.model_tier && <small className="wf-dag-tier">{step.model_tier}</small>}
        </>;
        return <li key={step.id} className="wf-dag-node" data-step={step.id} data-rewind-only={step.rewind_only || undefined}
          data-human={human || undefined} data-landing={locked.has(step.id) || undefined}
          data-visited={trace?.visited.has(step.id) || undefined} data-skipped={trace?.skipped.has(step.id) || undefined}
          data-asked={trace?.asks.has(step.id) || undefined}>
          {index > 0 && <span className="wf-dag-advance" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"><path d={arrowPath} /></svg></span>}
          {onSelect ? <button type="button" aria-pressed={selected === step.id} aria-label={`步骤 ${step.id}`}
            onClick={() => onSelect(step.id)}>{body}</button> : <div>{body}</div>}
        </li>;
      })}
    </ol>
    {arrows.map(({ from, to, source, target }, level) => <div key={`${from}-${to}`} className="wf-dag-rewind"
      data-from={from} data-to={to} aria-hidden="true"
      data-taken={trace?.rewinds.some(edge => edge.from === from && edge.to === to) || undefined}
      style={{ gridColumn: `${target + 1} / ${source + 2}`, gridRow: level + 2, '--wf-dag-span': source - target + 1 } as CSSProperties} />)}
  </div>;
}
