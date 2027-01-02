import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { isRunID } from '@polyforge/contract';
import { formatDuration } from '@polyforge/ui/kit/browser';
import {
  layoutLaneDag,
  PipelineRunGraph,
  pipelineSummaryText,
  type DagDirection,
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
  panel: RefObject<HTMLElement | null>;
  step?: string;
  onStep: (step?: string) => void;
};

type StageMetrics = { ox: number; oy: number; scaleX: number; scaleY: number; stageW: number; stageH: number };

const NARROW_THRESHOLD = 420;

export const stepCell = (root: HTMLElement | null, step: string) =>
  root?.querySelector<HTMLElement>(`.run-conv-steps [data-step="${CSS.escape(step)}"]`);

function runSkipped(settings: RunSnapshot['run']['settings']): string[] {
  const step = settings.step as Record<string, { skip?: boolean }> | undefined;
  return step ? Object.entries(step).flatMap(([id, config]) => config.skip ? [id] : []) : [];
}

function useContainerSize(ref: RefObject<HTMLDivElement | null>, phone: boolean): { width: number; direction: DagDirection } {
  const [width, setWidth] = useState(() => phone ? 360 : 540);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (next: number) => {
      if (next > 0) setWidth(Math.floor(next));
    };
    update(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) update(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return { width, direction: width < NARROW_THRESHOLD ? 'TB' : 'LR' };
}

function pathFromPoints(points: readonly DagPoint[], m: StageMetrics): string {
  const pt = (p: DagPoint) => `${(p.x - m.ox) * m.scaleX} ${(p.y - m.oy) * m.scaleY}`;
  if (points.length === 2) return `M ${pt(points[0]!)} L ${pt(points[1]!)}`;
  let d = `M ${pt(points[0]!)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const curr = points[i]!;
    const next = points[i + 1]!;
    const mx = ((curr.x + next.x) / 2 - m.ox) * m.scaleX;
    const my = ((curr.y + next.y) / 2 - m.oy) * m.scaleY;
    d += ` Q ${pt(curr)} ${mx} ${my}`;
  }
  return `${d} L ${pt(points[points.length - 1]!)}`;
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
  const note = waiting ? '等你'
    : awake || waits ? word
    : untriggered ? conditionalNote
    : backText ? backText
    : step.word ? word
    : step.state === 'skipped' ? '跳过'
    : step.reworks > 0 && step.state !== 'done' ? `退回 ${step.reworks} 次`
    : step.durationMs === undefined || endedBad ? word ?? stateText[step.state]
    : formatDuration(step.durationMs, true);
  const ariaState = waiting ? '等你答复' : untriggered ? conditionalNote : word ?? stateText[step.state];
  return { untriggered, hasBack, note, ariaState, backText };
}

function activeBackPaths(layout: DagLayout, stepMap: ReadonlyMap<string, RunStepView>): { trunk: DagPoint[]; spurs: DagPoint[][] }[] {
  const result: { trunk: DagPoint[]; spurs: DagPoint[][] }[] = [];
  for (const trunk of layout.backs) {
    const activeFroms = stepMap.get(trunk.to)?.backFrom;
    if (!activeFroms?.length) continue;
    const spurs = trunk.spurs.filter(spur => activeFroms.includes(spur.from)).map(spur => spur.points);
    result.push({ trunk: trunk.trunkPoints, spurs });
  }
  return result;
}

function DagConnectors({ layout, metrics, stepMap }: {
  layout: DagLayout;
  metrics: StageMetrics;
  stepMap: ReadonlyMap<string, RunStepView>;
}) {
  const arrowId = useId();
  const backArrowId = useId();
  const backs = useMemo(() => activeBackPaths(layout, stepMap), [layout, stepMap]);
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
      y={(group.y - metrics.oy) * metrics.scaleY}
      width={group.width * metrics.scaleX}
      height={group.height * metrics.scaleY}
      rx="8"
    />)}
    {layout.edges.map((edge, idx) => {
      const fromView = stepMap.get(edge.from);
      const toView = stepMap.get(edge.to);
      const active = Boolean(fromView?.state === 'done' && toView && toView.state !== 'pending' && toView.state !== 'skipped');
      const untriggered = Boolean(toView?.conditional && toView.state === 'pending' && !toView.startedAt);
      return <path
        key={idx}
        className="run-dag-edge"
        data-active={active ? 'true' : undefined}
        data-untriggered={untriggered ? 'true' : undefined}
        markerEnd={`url(#${arrowId})`}
        d={pathFromPoints(edge.points, metrics)}
      />;
    })}
    {backs.map((back, idx) => <g key={`bt-${idx}`}>
      {back.spurs.map((spur, sIdx) => <path key={sIdx} className="run-dag-back" d={pathFromPoints(spur, metrics)} />)}
      <path className="run-dag-back" markerEnd={`url(#${backArrowId})`} d={pathFromPoints(back.trunk, metrics)} />
    </g>)}
  </svg>;
}

function computeMetrics(
  layout: DagLayout,
  containerWidth: number,
  stepMap: ReadonlyMap<string, RunStepView>,
): StageMetrics {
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
  for (const back of activeBackPaths(layout, stepMap)) {
    for (const p of [...back.trunk, ...back.spurs.flat()]) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  const pad = 6;
  const minX = Math.min(...xs) - pad;
  const maxX = Math.max(...xs) + pad;
  const minY = Math.min(...ys) - pad;
  const maxY = Math.max(...ys) + pad;
  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const availW = Math.max(200, containerWidth - 16);
  const scaleX = rawW > availW ? availW / rawW : 1;
  return {
    ox: minX,
    oy: minY,
    scaleX,
    scaleY: 1,
    stageW: Math.floor(rawW * scaleX),
    stageH: Math.ceil(rawH),
  };
}

export function RunStepGraph({
  snapshot, wi, profile, project, labels, models, renderStep, phone, panel, step: shown, onStep,
}: RunStepGraphProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const run = isRunID(wi);
  const client = useMemo(() => dispatchClient(wi, profile), [wi, profile]);
  const settings = useStepSettingsRead(client, !run);
  const stepSettings = useMemo(
    () => run ? { ...settings, skipped: runSkipped(snapshot.run.settings) } : settings,
    [run, settings, snapshot.run.settings],
  );
  const view = useRunSteps(snapshot, stepSettings);
  const waitingId = snapshot.run.awaiting === 'owner' && !snapshot.run.held ? view.defaultStep : undefined;
  const { width: containerWidth, direction } = useContainerSize(wrap, phone);
  const [expandedPipe, setExpandedPipe] = useState<Record<number, boolean>>({});

  const layout = useMemo(() => layoutLaneDag({
    steps: snapshot.header.steps,
    pipelines: snapshot.header.pipelines,
    direction,
    nodeSize: () => direction === 'TB' ? { width: 138, height: 44 } : { width: 84, height: 48 },
    nodesep: direction === 'TB' ? 14 : 12,
    ranksep: direction === 'TB' ? 14 : 16,
  }), [snapshot.header.steps, snapshot.header.pipelines, direction]);

  const stepMap = useMemo(() => new Map(view.steps.map(item => [item.id, item])), [view.steps]);
  const metrics = useMemo(() => computeMetrics(layout, containerWidth, stepMap), [layout, containerWidth, stepMap]);
  const open = view.steps.find(item => item.id === shown);
  const openSpec = snapshot.header.steps.find(item => item.id === shown);
  const pipelines = snapshot.pipelines ?? [];

  return <div ref={wrap} className="run-steps-wrap">
    <div className="run-conv-steps" role="group" aria-label="步骤" data-direction={direction} onKeyDown={moveInRow}>
      <div className="run-dag-stage" style={{ width: metrics.stageW, height: metrics.stageH }}>
        <DagConnectors layout={layout} metrics={metrics} stepMap={stepMap} />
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
              top: `${Math.round((node.y - metrics.oy) * metrics.scaleY)}px`,
              width: `${Math.round(node.width * metrics.scaleX)}px`,
              height: `${Math.round(node.height * metrics.scaleY)}px`,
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
    {pipelines.map((pipe, index) => {
      const isError = pipe.status === 'missing' || pipe.status === 'invalid';
      const isOpen = isError || Boolean(expandedPipe[index]);
      return <div key={`${pipe.progress}-${index}`} className="run-pipe-panel">
        <button
          type="button"
          className="run-pipe-toggle"
          aria-expanded={isOpen}
          onClick={() => setExpandedPipe(prev => ({ ...prev, [index]: !prev[index] }))}
        >
          <span className="run-pipe-title">{pipe.label ?? '流水线单元'}</span>
          <span className="run-pipe-summary">{pipelineSummaryText(pipe, labels.stepLabel)}</span>
        </button>
        {isOpen && <div className="run-pipe-body">
          <PipelineRunGraph pipeline={pipe} stepLabel={labels.stepLabel} />
        </div>}
      </div>;
    })}
    {open && openSpec && <StepFlyout step={open} spec={openSpec} ledger={snapshot.ledger}
      runTarget={{ hub: profile, project, wi }}
      waiting={open.id === waitingId} labels={labels} catalogs={models?.catalogs} renderStep={renderStep}
      settings={runEnded(snapshot.run) || run ? undefined
        : <StepSettings client={client} models={models} read={settings} step={open.id} readOnly={false}
          stepLabel={labels.stepLabel} sessionStep={openSpec.run === 'session'} />}
      anchor={panel} phone={phone} opener={() => stepCell(panel.current, open.id)} onClose={() => onStep(undefined)} />}
  </div>;
}
