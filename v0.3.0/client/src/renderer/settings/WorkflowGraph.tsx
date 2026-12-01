import type { CSSProperties, ReactNode } from 'react';
import type { SettingsWorkflow } from './types.ts';
import { Icon } from './ui.tsx';

type Step = SettingsWorkflow['steps'][number];

/**
 * The lane's forward path with same-track rewinds drawn as dashed arrows back to their target.
 * Rewind-only steps get their own track that rejoins the main flow, as in the design's workflow-settings.
 */
export function WorkflowGraph({ workflow, tier }: { workflow: SettingsWorkflow; tier: (step: Step) => ReactNode }) {
  const conditional = workflow.steps.filter(step => step.rewindOnly);
  const forward = workflow.steps.filter(step => !step.rewindOnly);
  const last = workflow.steps.findLastIndex(step => step.rewindOnly);
  const rejoin = last >= 0 ? workflow.steps[last + 1] : undefined;
  return <div className="pf-settings-dag" role="region" aria-label="前进路径与同轨回退" tabIndex={0}>
    <Track steps={forward} rewinds={workflow.rewind} label="首轮前进路径" tier={tier} />
    {conditional.length > 0 && <>
      <p className="pf-settings-muted">「仅回退」步骤首轮跳过，回退时补跑后汇入主流程。</p>
      <Track steps={rejoin ? [...conditional, rejoin] : conditional} rewinds={workflow.rewind} label="回退后补跑路径" tier={tier} />
    </>}
  </div>;
}

function Track({ steps, rewinds, label, tier }: {
  steps: readonly Step[]; rewinds: SettingsWorkflow['rewind']; label: string; tier: (step: Step) => ReactNode;
}) {
  const ids = steps.map(step => step.id);
  const arrows = rewinds.flatMap(({ from, to }) => {
    const source = ids.indexOf(from);
    const target = ids.indexOf(to);
    return target < 0 || source <= target ? [] : [{ from, to, source, target }];
  });
  return <div className="pf-settings-dag-track" style={{ '--pf-dag-columns': steps.length } as CSSProperties}>
    <ol aria-label={label}>
      {steps.map((step, index) => <li key={step.id} className="pf-settings-dag-node" data-step={step.id}
        data-rewind-only={step.rewindOnly || undefined}>
        {index > 0 && <span className="pf-settings-dag-advance"><Icon name="arrow" /></span>}
        <div>
          <code>{step.id}</code>
          <span className="pf-settings-dag-tags">
            {step.gate && <small className="pf-settings-badge">门禁</small>}
            {step.rewindOnly && <small className="pf-settings-badge" data-tone="amber">仅回退</small>}
            {step.skippable && <small className="pf-settings-badge">可跳过</small>}
          </span>
          {tier(step)}
        </div>
      </li>)}
    </ol>
    {arrows.map(({ from, to, source, target }, level) => <div key={`${from}-${to}`} className="pf-settings-dag-rewind"
      data-from={from} data-to={to} aria-hidden="true"
      style={{ gridColumn: `${target + 1} / ${source + 2}`, gridRow: level + 2, '--pf-dag-span': source - target + 1 } as CSSProperties} />)}
  </div>;
}
