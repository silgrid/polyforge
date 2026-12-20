// The desktop composition layer's wiring of the run views: the work page's step view and the
// 运行态 flyout's per-step table read and write through this host's clients. The packages cannot import each other
// (arch.tsv: ui-workitem, ui-execution and ui-workspace allow no edge between them), so the pages receive render
// callbacks and the vocabulary as props.
import { useMemo, useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import type { JobRow } from '@polyforge/contract';
import { HostError } from '@polyforge/ui/kit/browser';
import { LiveRun, runClient, type AskJump, type ButlerPending } from '@polyforge/ui/execution';
import { StepSettings } from '@polyforge/ui/workspace';
import type { StepModels } from '@polyforge/ui/workspace';
import { dispatchClient, stepLabel } from '@polyforge/ui';
import { SessionModelControls } from '@polyforge/ui/session/pane';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { candidateHarnesses, isCandidateParts } from '@polyforge/contract';
import { candidateName, candidateText, connectedModels } from '@polyforge/ui/kit/state';

type DispatchSettings = Pick<ReturnType<typeof useWorkstationSettings>, 'harnessCatalogs' | 'settingsLoading' | 'settingsError' | 'onRefreshSettings'>;

/** Projects connected-model settings into dispatch models; undefined without a scope (another machine's). */
export function useDispatchModelsOf(settings: DispatchSettings, scope: string | undefined): StepModels | undefined {
  const catalogs = settings.harnessCatalogs;
  const models = useMemo(() => {
    if (!catalogs) return undefined;
    const rows = connectedModels(catalogs);
    return Object.fromEntries(candidateHarnesses.map(harness => [harness, rows.flatMap(row => {
      if (!row.candidate.startsWith(`${harness}:`)) return [];
      const model = row.candidate.slice(harness.length + 1);
      return isCandidateParts({ harness, model })
        ? [{ model, label: harness === 'pi' ? candidateText(candidateName(row.candidate, catalogs)) : row.name, efforts: row.efforts }]
        : [];
    })]));
  }, [catalogs]);
  const reload = useCallback(() => settings.onRefreshSettings?.(), [settings.onRefreshSettings]);
  const loading = settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { models, loading, error, reload, ...(catalogs ? { catalogs } : {}) } : undefined,
    [scope, models, loading, error, reload, catalogs]);
}

/** Reads the scope's workstation settings and names the models connected on it. */
export function useDispatchModels(scope: string | undefined): StepModels | undefined {
  const settings = useWorkstationSettings(scope, Boolean(scope));
  return useDispatchModelsOf(settings, scope);
}

/**
 * The 工单 page's merged step view (ui#21): the run ledger — the lane graph, the decisions, the step sessions — and the
 * per-step dispatch settings, read through this host's run and override clients. A work item this host holds no run of
 * (another machine's, or one that never started) says so instead of the run.
 */
export function WorkExecution({ item, models, phone, asks, onAskJump, renderStep }: {
  /** The work item whose steps the view reads: its id, Cell, project, workspace and current step. */
  item: { id: string; profile: string; project: string; workspace?: string; currentStep?: string };
  models?: StepModels;
  phone: boolean;
  /** The owner's unanswered questions of this work item: the step view jumps to the butler's card instead of answering. */
  asks?: readonly ButlerPending[];
  onAskJump?: (target: AskJump) => void;
  /** Renders a Step session by id in the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
}) {
  const runs = useMemo(() => runClient(item.project), [item.project]);
  const client = useMemo(() => dispatchClient(item.id, item.profile, item.workspace), [item.id, item.profile, item.workspace]);
  // Whether this host holds a run of the item: the per-step settings belong to the run, so they render
  // only once the read says it exists — a work item another machine runs, or one that never started,
  // says so instead, and there is nothing of it to edit here.
  const [held, setHeld] = useState(false);
  // A work item this host holds no run of reads as absent, not as a failure.
  const read = useMemo(() => async (hub: string, wi: string, signal: AbortSignal) => {
    try {
      const snapshot = await runs.read(hub, wi, signal);
      setHeld(true);
      return snapshot;
    } catch (error) {
      if (error instanceof HostError && error.message.startsWith('Run not open')) { setHeld(false); return undefined; }
      throw error;
    }
  }, [runs]);
  return <>
    <LiveRun hub={item.profile} wi={item.id} read={read} renderStep={renderStep}
      asks={asks} onAskJump={onAskJump} absent="本机没有此工单的运行记录，没有可读的执行步骤。" />
    {held && <StepSettings client={client} models={models} current={item.currentStep} readOnly={phone} refresh={0}
      controls={SessionModelControls} stepLabel={stepLabel} />}
  </>;
}

/** The 运行态 flyout's per-step table of a job's detail: the composition injects it (RunPane's `stepSettings`). */
export function stepSettingsView(models: StepModels | undefined) {
  return (row: JobRow, phone: boolean) => <StepSettings
    client={dispatchClient(row.wi, row.profile, undefined)}
    models={models} current={row.currentStep} readOnly={phone} refresh={0}
    controls={SessionModelControls} stepLabel={stepLabel} />;
}
