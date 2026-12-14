// The desktop composition layer's wiring of the work page's step view (polyforge#572 ui#21): the run ledger (LiveRun)
// and the per-step dispatch table (StepSettings), read and written through this host's clients. The packages cannot
// import each other (arch.tsv: ui-workitem and ui-execution allow no edge), so the page receives this as a render
// callback and the panel as its step-settings callback.
import { useMemo } from 'react';
import type { Transport } from '@polyforge/contract';
import { HostError } from '@polyforge/ui/kit/browser';
import { LiveRun } from '@polyforge/ui/execution';
import { runClient } from '../run-client.ts';
import { StepSettings } from '../StepSettings.tsx';
import { dispatchClient } from '../WorkItemParts.tsx';
import type { DispatchModels } from '../WorkStepPreview.tsx';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { harnessEfforts, isCandidateParts } from '@polyforge/contract';
import { connectionName } from '@polyforge/ui/kit/state';
import { useCallback, useState } from 'react';

/**
 * The models connected on this page's workstation — the Pi and Claude catalogs its Settings show — read when a dispatch
 * editor first needs them. Without a scope (a workstation other than the page's own) there is no catalog to read.
 */
export function useDispatchModels(scope: string | undefined): DispatchModels | undefined {
  const [wanted, setWanted] = useState(false);
  const settings = useWorkstationSettings(scope, wanted);
  const catalogs = settings.harnessCatalogs;
  const models = useMemo(() => catalogs && Object.fromEntries((['pi', 'claude'] as const).map(harness =>
    [harness, (catalogs[harness] ?? []).flatMap(row => {
      // pf hands a Pi candidate to `pi --model <provider>/<id>` and a Claude one to `claude --model <id>`.
      const model = harness === 'pi' && row.provider ? `${row.provider}/${row.id}` : row.id;
      return isCandidateParts({ harness, model }) ? [{ model, label: harness === 'pi' && row.provider ? `${row.name} · ${connectionName(row.provider, row.providerName)}` : row.name,
        efforts: (row.efforts ?? []).filter(level => harnessEfforts[harness].includes(level)) }] : [];
    })])), [catalogs]);
  const request = useCallback(() => setWanted(true), []);
  const loading = !wanted || settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { models, catalogs, loading, error, request } : undefined, [scope, models, catalogs, loading, error, request]);
}

/**
 * The 工单 page's merged step view (ui#21): the run ledger — the lane graph, the decisions, the step sessions — and the
 * per-step dispatch settings, read through this host's run and override clients. A work item this host holds no run of
 * (another machine's, or one that never started) says so instead of the run.
 */
export function WorkExecution({ transport, connectionKey, item, models, phone }: {
  transport: Transport; connectionKey: string;
  /** The work item whose steps the view reads: its id, Cell, workspace and current step. */
  item: { id: string; profile: string; project: string; workspace?: string; currentStep?: string };
  models?: DispatchModels;
  phone: boolean;
}) {
  const runs = useMemo(() => runClient(transport, connectionKey, item.project), [transport, connectionKey, item.project]);
  const client = useMemo(() => dispatchClient(item.id, item.profile, item.workspace), [item.id, item.profile, item.workspace]);
  // A work item this host holds no run of reads as absent, not as a failure.
  const read = useMemo(() => async (hub: string, wi: string, signal: AbortSignal) => {
    try { return await runs.read(hub, wi, signal); }
    catch (error) { if (error instanceof HostError && error.message.startsWith('Run not open')) return undefined; throw error; }
  }, [runs]);
  return <>
    <LiveRun hub={item.profile} wi={item.id} read={read} readHistory={runs.readHistory}
      absent="本机没有此工单的运行记录，没有可读的执行步骤。" />
    <StepSettings client={client} models={models} current={item.currentStep} overrides={{}} readOnly={phone} refresh={0} />
  </>;
}
