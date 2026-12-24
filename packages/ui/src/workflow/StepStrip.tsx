import { Fragment } from 'react';
import type { LaneStep } from '@polyforge/contract';
import './step-strip.css';

/** A workflow's steps on one line, one of them shown; a dot marks the ones the project sets on their own. */
export function StepStrip({ steps, marked, selected, onSelect }: {
  steps: readonly LaneStep[]; marked: readonly boolean[]; selected?: number; onSelect: (index: number) => void;
}) {
  return <div className="wf-strip" role="group" aria-label="步骤">
    {steps.map((step, index) => <Fragment key={step.id}>
      {index > 0 && <span aria-hidden="true">→</span>}
      <button type="button" aria-label={`步骤 ${step.id}`} aria-pressed={index === selected} data-marked={marked[index] || undefined}
        title={marked[index] ? '改过' : undefined} onClick={() => onSelect(index)}>{step.id}</button>
    </Fragment>)}
  </div>;
}
