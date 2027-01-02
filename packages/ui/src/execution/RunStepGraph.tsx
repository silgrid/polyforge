import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { isRunID, type LaneStep, type PipelineProgressView } from '@polyforge/contract';
import { formatDuration } from '@polyforge/ui/kit/browser';
import {
  estimateTextWidth,
  layoutLaneDag,
  PipelineRunGraph,
  pipelineSummaryText,
  smoothDagPath,
  useDagContainer,
  type DagDirection,
  type DagGroup,
  type DagLayout,
  type DagPoint,
} from '@polyforge/ui/workflow';
import type { WorkLabels } from './ButlerAsk.tsx';
import { dispatchClient } from './dispatch-client.ts';
import { stateIcon, stateText, stepWord, type RunStepView } from './run-steps.ts';
import { moveInRow } from './RunCards.tsx';
import { runEnded, useRunSteps, type RenderStep, type RunSnapshot } from './RunView.tsx';
import { StepFlyout } from './StepFlyout.tsx';
import { StepSettings, useStepSettingsRead, type StepModels } from './StepSettings.tsx';
import './run-step-graph.css';

export type RunStepGraphProps = {
  snapshot: RunSnapshot;
  wi: string;
  profile: string;
  project: string;
  labels: WorkLabels;
  models?: StepModels;
  renderStep: RenderStep;
  phone: boolean;
  inert?: boolean;
  panel: RefObject<HTMLElement | null>;
  step?: string;
  onStep: (step?: string) => void;
};

type StageMetrics = { ox: number; oy: number; scaleX: number; stageW: number; stageH: number };

const NARROW_THRESHOLD = 420;

export const stepCell = (root: HTMLElement | null, step: string) =>
  root?.querySelector<HTMLElement>(`.run-conv-steps [data-step="${CSS.escape(step)}"]`);

function runSkipped(settings: RunSnapshot['run']['settings']): string[] {
  const step = settings.step as Record<string, { skip?: boolean }> | undefined;
  return step ? Object.entries(step).flatMap(([id, config]) => config.skip ? [id] : []) : [];
}

function stepsWithRuntimeBacks(
  steps: readonly LaneStep[],
  views: readonly RunStepView[],
): LaneStep[] {
  const byFrom = new Map<string, string[]>();
  for (const view of views) {
    for (const from of view.backFrom ?? []) {
      const list = byFrom.get(from);
      if (list) list.push(view.id);
      else byFrom.set(from, [view.id]);
    }
  }
  return steps.map(step => {
    const back = byFrom.get(step.id);
    const { back: _declared, ...rest } = step;
    return back?.length ? { ...rest, back } : rest;
  });
}

function pipelineToggleHeight(
  pipe: PipelineProgressView | undefined,
  direction: DagDirection,
  containerWidth: number,
  labels: WorkLabels,
): number {
  const minH = direction === 'TB' ? 44 : 30;
  if (!pipe) return minH;
  const summary = pipelineSummaryText(pipe, labels.stepLabel);
  const lineW = direction === 'TB' ? 148 : Math.max(66, Math.round(containerWidth * 0.145));
  const lines = Math.max(1, Math.ceil(estimateTextWidth(summary, 11) / lineW));
  return Math.max(minH, 28 + lines * 15);
}

function expandGroupHeaders(layout: DagLayout, toggleHeights: readonly number[]): DagLayout {
  if (layout.groups.length === 0) return layout;
  const groups: DagGroup[] = layout.groups.map((group, idx) => {
    const extraTop = Math.max(0, (toggleHeights[idx] ?? 26) + 6 - 30);
    return extraTop > 0
      ? { ...group, y: group.y - extraTop, height: group.height + extraTop }
      : group;
  });
  return { ...layout, groups };
}

function stepMeta(step: RunStepView, waiting: boolean, awake: boolean, waits: number, labels: WorkLabels) {
  const untriggered = Boolean(step.conditional && step.state === 'pending' && !step.startedAt && !awake && !waiting);
  const word = awake && step.word === '处理来信' ? '醒着' : waits ? `等 ${waits} 个子代理` : stepWord(step);
  const endedBad = step.state === 'stopped' || step.state === 'interrupted' || step.state === 'failed';
  const backText = step.backFrom?.length
    ? `第 ${step.round} 轮·${step.backFrom.map(id => labels.stepLabel(id)).join('/')}退回`
    : undefined;
  const hasBack = Boolean(step.backFrom?.length || (step.reworks > 0 && step.state !== 'done'));
  const conditionalNote = step.branchWhen ? `${step.branchWhen}才走` : '条件才走';
  const statusNote = waiting ? '等你'
    : awake || waits ? word
    : untriggered ? conditionalNote
    : step.word ? word
    : step.state === 'skipped' ? '跳过'
    : undefined;
  const fallbackNote = step.reworks > 0 && step.state !== 'done' ? `退回 ${step.reworks} 次`
    : step.durationMs === undefined || endedBad ? word ?? stateText[step.state]
    : formatDuration(step.durationMs, true);
  const note = statusNote && backText && statusNote !== backText
    ? `${statusNote} · ${backText}`
    : backText ?? statusNote ?? fallbackNote;
  const ariaState = waiting ? '等你答复' : untriggered ? conditionalNote : word ?? stateText[step.state];
  return { untriggered, hasBack, note, ariaState, backText };
}

function computeMetrics(layout: DagLayout, containerWidth: number, direction: DagDirection): StageMetrics {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const r of [...layout.nodes, ...layout.groups]) {
    xs.push(r.x, r.x + r.width);
    ys.push(r.y, r.y + r.height);
  }
  for (const edge of layout.edges) {
    for (const p of edge.points) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  for (const back of layout.backs) {
    for (const p of [...back.trunkPoints, ...back.spurs.flatMap(spur => spur.points)]) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  const pad = 4;
  const minX = Math.min(...xs) - pad;
  const maxX = Math.max(...xs) + pad;
  const minY = Math.min(...ys) - pad;
  const maxY = Math.max(...ys) + pad;
  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const availW = Math.max(200, containerWidth - 8);
  const fitScale = rawW > availW ? availW / rawW : 1;
  const scaleX = direction === 'LR' ? Math.max(0.49, fitScale) : fitScale;
  return {
    ox: minX,
    oy: minY,
    scaleX,
    stageW: Math.floor(rawW * scaleX),
    stageH: Math.ceil(rawH),
  };
}

function DagConnectors({ layout, metrics, stepMap }: {
  layout: DagLayout;
  metrics: StageMetrics;
  stepMap: ReadonlyMap<string, RunStepView>;
}) {
  const arrowId = useId();
  const backArrowId = useId();
  const mapPoint = (point: DagPoint): DagPoint => ({
    x: (point.x - metrics.ox) * metrics.scaleX,
    y: point.y - metrics.oy,
  });
  return <svg
    className="run-dag-svg"
    width={metrics.stageW}
    height={metrics.stageH}
    viewBox={`0 0 ${metrics.stageW} ${metrics.stageH}`}
    aria-hidden="true"
  >
    <defs>
      <marker id={arrowId} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
        <path className="run-dag-head" d="M0 0 L5 3 L0 6 Z" />
      </marker>
      <marker id={backArrowId} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
        <path className="run-dag-back-head" d="M0 0 L5 3 L0 6 Z" />
      </marker>
    </defs>
    {layout.groups.map(group => <rect
      key={group.index}
      className="run-dag-group"
      x={(group.x - metrics.ox) * metrics.scaleX}
      y={group.y - metrics.oy}
      width={group.width * metrics.scaleX}
      height={group.height}
      rx="8"
    />)}
    {layout.edges.map((edge, idx) => {
      const fromView = stepMap.get(edge.from);
      const toView = stepMap.get(edge.to);
      const fromTraversed = fromView?.state === 'done' || (fromView?.state === 'failed' && edge.conditional);
      const active = Boolean(fromTraversed && toView && toView.state !== 'pending' && toView.state !== 'skipped');
      const untriggered = Boolean(toView?.conditional && toView.state === 'pending' && !toView.startedAt);
      return <path
        key={idx}
        className="run-dag-edge"
        data-active={active ? 'true' : undefined}
        data-untriggered={untriggered ? 'true' : undefined}
        markerEnd={`url(#${arrowId})`}
        d={smoothDagPath(edge.points, mapPoint)}
      />;
    })}
    {layout.backs.map((back, idx) => <g key={`bt-${idx}`}>
      {back.spurs.map(spur => <path
        key={spur.from}
        className="run-dag-back"
        d={smoothDagPath(spur.points, mapPoint)}
      />)}
      <path
        className="run-dag-back"
        markerEnd={`url(#${backArrowId})`}
        d={smoothDagPath(back.trunkPoints, mapPoint)}
      />
    </g>)}
  </svg>;
}

function PipelineFrameToggle({ group, pipe, metrics, toggleH, expanded, labels, onToggle }: {
  group: DagGroup;
  pipe: PipelineProgressView;
  metrics: StageMetrics;
  toggleH: number;
  expanded: boolean;
  labels: WorkLabels;
  onToggle: () => void;
}) {
  const summary = pipelineSummaryText(pipe, labels.stepLabel);
  return <button
    type="button"
    className="run-pipe-toggle"
    style={{
      left: `${Math.round((group.x - metrics.ox) * metrics.scaleX) + 3}px`,
      top: `${Math.round(group.y - metrics.oy) + 2}px`,
      width: `${Math.max(40, Math.round(group.width * metrics.scaleX) - 6)}px`,
      height: `${toggleH}px`,
    }}
    aria-expanded={expanded}
    onClick={onToggle}
  >
    <strong className="run-pipe-title">{pipe.label ?? '流水线'}</strong>
    <small className="run-pipe-summary">{summary}</small>
  </button>;
}

export function RunStepGraph({
  snapshot, wi, profile, project, labels, models, renderStep, phone, inert, panel, step: shown, onStep,
}: RunStepGraphProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const revealed = useRef('');
  const run = isRunID(wi);
  const client = useMemo(() => dispatchClient(wi, profile), [wi, profile]);
  const settings = useStepSettingsRead(client, !run);
  const stepSettings = useMemo(
    () => run ? { ...settings, skipped: runSkipped(snapshot.run.settings) } : settings,
    [run, settings, snapshot.run.settings],
  );
  const view = useRunSteps(snapshot, stepSettings);
  const waitingId = snapshot.run.awaiting === 'owner' && !snapshot.run.held ? view.defaultStep : undefined;
  const { width: containerWidth, direction } = useDagContainer(wrap, NARROW_THRESHOLD, phone ? 360 : 560);
  const [expandedPipe, setExpandedPipe] = useState<Record<number, boolean>>({});

  const stepMap = useMemo(() => new Map(view.steps.map(item => [item.id, item])), [view.steps]);
  const pipelines = snapshot.pipelines ?? [];
  const toggleHeights = useMemo(
    () => (snapshot.header.pipelines ?? []).map((_, idx) => pipelineToggleHeight(pipelines[idx], direction, containerWidth, labels)),
    [snapshot.header.pipelines, pipelines, direction, containerWidth, labels],
  );
  const graphSteps = useMemo(
    () => stepsWithRuntimeBacks(snapshot.header.steps, view.steps),
    [snapshot.header.steps, view.steps],
  );
  const layout = useMemo(() => {
    const estRawW = Math.max(360, graphSteps.length * 132);
    const estScale = Math.min(1, Math.max(0.49, (containerWidth - 8) / estRawW));
    const innerW = Math.max(24, Math.floor(76 * estScale) - 8);
    const raw = layoutLaneDag({
      steps: graphSteps,
      pipelines: snapshot.header.pipelines,
      direction,
      nodeSize: stepSpec => {
        const step = stepMap.get(stepSpec.id);
        const waiting = stepSpec.id === waitingId;
        const awake = Boolean(step && step.state === 'running' && step.id !== view.running);
        const waits = stepSpec.id === view.running ? (snapshot.members?.waits ?? 0) : 0;
        const note = step ? stepMeta(step, waiting, awake, waits, labels).note : '';
        if (direction === 'TB') return { width: 156, height: note.length > 12 ? 64 : 48 };
        const titleLines = Math.max(1, Math.ceil(estimateTextWidth(labels.stepLabel(stepSpec.id), 11.5) / innerW));
        const noteLines = Math.max(1, Math.ceil(estimateTextWidth(note, 11) / innerW));
        return { width: 76, height: Math.max(64, 24 + titleLines * 14 + noteLines * 14) };
      },
      nodesep: direction === 'TB' ? 14 : 10,
      ranksep: direction === 'TB' ? 14 : 18,
    });
    return expandGroupHeaders(raw, toggleHeights);
  }, [
    graphSteps, snapshot.header.pipelines, direction, containerWidth,
    stepMap, waitingId, view.running, snapshot.members?.waits, labels, toggleHeights,
  ]);

  const metrics = useMemo(() => computeMetrics(layout, containerWidth, direction), [layout, containerWidth, direction]);

  useLayoutEffect(() => {
    const key = `${wi}\0${direction}`;
    if (revealed.current === key) return;
    const box = strip.current;
    const now = box && view.defaultStep ? stepCell(box.parentElement, view.defaultStep) : undefined;
    if (!box || !now) return;
    revealed.current = key;
    const boxRect = box.getBoundingClientRect();
    const nowRect = now.getBoundingClientRect();
    if (direction === 'TB') {
      box.scrollTop = Math.max(0, nowRect.top - boxRect.top + box.scrollTop - (box.clientHeight - nowRect.height) / 2);
    } else {
      box.scrollLeft = Math.max(0, nowRect.left - boxRect.left + box.scrollLeft - (box.clientWidth - nowRect.width) / 2);
    }
  }, [wi, direction, view.defaultStep, metrics.stageH]);

  const open = view.steps.find(item => item.id === shown);
  const openSpec = snapshot.header.steps.find(item => item.id === shown);
  const openPipes = pipelines.flatMap((pipe, index) => {
    const isError = pipe.status === 'missing' || pipe.status === 'invalid';
    return isError || expandedPipe[index] ? [{ pipe, index }] : [];
  });

  return <div ref={wrap} className="run-steps-wrap">
    <div ref={strip} className="run-conv-steps" role="group" aria-label="步骤" data-direction={direction} onKeyDown={moveInRow}>
      <div className="run-dag-stage" style={{ width: metrics.stageW, height: metrics.stageH }}>
        <DagConnectors layout={layout} metrics={metrics} stepMap={stepMap} />
        {layout.groups.map(group => {
          const pipe = pipelines[group.index];
          if (!pipe) return null;
          const isError = pipe.status === 'missing' || pipe.status === 'invalid';
          return <PipelineFrameToggle
            key={`pt-${group.index}`}
            group={group}
            pipe={pipe}
            metrics={metrics}
            toggleH={toggleHeights[group.index] ?? 30}
            expanded={isError || Boolean(expandedPipe[group.index])}
            labels={labels}
            onToggle={() => setExpandedPipe(prev => ({ ...prev, [group.index]: !prev[group.index] }))}
          />;
        })}
        {layout.nodes.map(node => {
          const step = stepMap.get(node.id)!;
          const waiting = step.id === waitingId;
          const awake = step.state === 'running' && step.id !== view.running;
          const waits = step.id === view.running ? (snapshot.members?.waits ?? 0) : 0;
          const meta = stepMeta(step, waiting, awake, waits, labels);
          const name = labels.stepLabel(step.id);
          return <button
            key={step.id}
            type="button"
            className="run-step-tab"
            style={{
              left: `${Math.round((node.x - metrics.ox) * metrics.scaleX)}px`,
              top: `${Math.round(node.y - metrics.oy)}px`,
              width: `${Math.round(node.width * metrics.scaleX)}px`,
              height: `${Math.round(node.height)}px`,
            }}
            data-step={step.id}
            data-state={awake ? 'awake' : step.state}
            data-waiting={waiting ? 'owner' : undefined}
            data-conditional={step.conditional ? 'true' : undefined}
            data-untriggered={meta.untriggered ? 'true' : undefined}
            aria-haspopup="dialog"
            aria-expanded={step.id === shown}
            aria-label={[
              name,
              meta.ariaState,
              meta.backText ?? (step.reworks > 0 && `退回 ${step.reworks} 次`),
              '看这一步的会话',
            ].filter(Boolean).join('，')}
            onClick={() => onStep(step.id === shown ? undefined : step.id)}
          >
            <span className="run-step-row">
              <span className="run-step-dot" aria-hidden="true">{stateIcon(step.state, waiting)}</span>
              <strong>{name}</strong>
            </span>
            <small data-back={meta.hasBack && !waiting && !awake && !waits ? 'true' : undefined}>{meta.note}</small>
          </button>;
        })}
      </div>
    </div>
    {openPipes.length > 0 && <div className="run-pipe-body">
      {openPipes.map(({ pipe, index }) => <PipelineRunGraph
        key={`${pipe.progress}-${index}`}
        pipeline={pipe}
        stepLabel={labels.stepLabel}
      />)}
    </div>}
    {open && openSpec && <StepFlyout step={open} spec={openSpec} ledger={snapshot.ledger}
      runTarget={{ hub: profile, project, wi }}
      waiting={open.id === waitingId} labels={labels} catalogs={models?.catalogs} renderStep={renderStep}
      settings={runEnded(snapshot.run) || run ? undefined
        : <StepSettings client={client} models={models} read={settings} step={open.id} readOnly={false}
          stepLabel={labels.stepLabel} sessionStep={openSpec.run === 'session'} stepAccess={openSpec.access} />}
      anchor={panel} phone={phone} inert={inert} opener={() => stepCell(panel.current, open.id)} onClose={() => onStep(undefined)} />}
  </div>;
}
