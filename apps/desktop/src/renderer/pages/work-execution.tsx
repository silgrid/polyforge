// The desktop composition layer's wiring of the run views: the work page's step view and the
// 运行态 flyout's per-step table read and write through this host's clients. The packages cannot import each other
// (arch.tsv: ui-workitem, ui-execution and ui-workspace allow no edge between them), so the pages receive render
// callbacks and the vocabulary as props.
import { useMemo, useCallback, useState } from 'react';
import type { JobRow, Transport } from '@polyforge/contract';
import { HostError } from '@polyforge/ui/kit/browser';
import { LiveRun, runClient } from '@polyforge/ui/execution';
import { StepSettings } from '@polyforge/ui/workspace';
import type { StepModels } from '@polyforge/ui/workspace';
import { dispatchClient, stepLabel } from '@polyforge/ui';
import { SessionModelControls } from '@polyforge/ui/session/pane';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { candidateHarnesses, harnessEfforts, isCandidateParts } from '@polyforge/contract';
import { connectionName } from '@polyforge/ui/kit/state';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';

/** The connected models a dispatch editor offers (StepSettings' models), plus the host's read catalogs. */
export type DispatchModels = StepModels & {
  /** The host's catalogs as read, which name a candidate's model. */
  catalogs?: SettingsHarnessCatalogs;
};

/**
 * The models connected on this page's workstation — the Pi and Claude catalogs its Settings show — read when a dispatch
 * editor first needs them. Without a scope (a workstation other than the page's own) there is no catalog to read.
 */
export function useDispatchModels(scope: string | undefined): DispatchModels | undefined {
  const [wanted, setWanted] = useState(false);
  const settings = useWorkstationSettings(scope, wanted);
  const catalogs = settings.harnessCatalogs;
  const models = useMemo(() => catalogs && Object.fromEntries(candidateHarnesses.map(harness =>
    [harness, (catalogs[harness] ?? []).flatMap(row => {
      // pf hands a Pi candidate to `pi --model <provider>/<id>` and a Claude one to `claude --model <id>`.
      const model = harness === 'pi' && row.provider ? `${row.provider}/${row.id}` : row.id;
      return isCandidateParts({ harness, model }) ? [{ model, label: harness === 'pi' && row.provider ? `${row.name} · ${connectionName(row.provider, row.providerName)}` : row.name,
        efforts: (row.efforts ?? []).filter(level => harnessEfforts[harness].includes(level)) }] : [];
    })])), [catalogs]);
  const request = useCallback(() => setWanted(true), []);
  const loading = !wanted || settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { models, loading, error, request, ...(catalogs ? { catalogs } : {}) } : undefined,
    [scope, models, loading, error, request, catalogs]);
}

/**
 * The 工单 page's merged step view (ui#21): the run ledger — the lane graph, the decisions, the step sessions — and the
 * per-step dispatch settings, read through this host's run and override clients. A work item this host holds no run of
 * (another machine's, or one that never started) says so instead of the run.
 */
export function WorkExecution({ transport, connectionKey, item, models, phone }: {
  transport: Transport; connectionKey: string;
  /** The work item whose steps the view reads: its id, Cell, project, workspace and current step. */
  item: { id: string; profile: string; project: string; workspace?: string; currentStep?: string };
  models?: DispatchModels;
  phone: boolean;
}) {
  const runs = useMemo(() => runClient(transport, connectionKey, item.project), [transport, connectionKey, item.project]);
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
    <LiveRun hub={item.profile} wi={item.id} read={read} readHistory={runs.readHistory}
      absent="本机没有此工单的运行记录，没有可读的执行步骤。" />
    {held && <StepSettings client={client} models={models} current={item.currentStep} readOnly={phone} refresh={0}
      controls={SessionModelControls} stepLabel={stepLabel} />}
  </>;
}

/** The 运行态 flyout's per-step table of a job's detail: the composition injects it (RunPane's `stepSettings`). */
export function stepSettingsView(models: DispatchModels | undefined) {
  return (row: JobRow, phone: boolean) => <StepSettings
    client={dispatchClient(row.wi, row.profile, undefined)}
    models={models} current={row.currentStep} readOnly={phone} refresh={0}
    controls={SessionModelControls} stepLabel={stepLabel} />;
}
