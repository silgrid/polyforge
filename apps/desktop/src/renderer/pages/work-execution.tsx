// The desktop's wiring of the shared run view. The packages cannot import each other (arch.tsv: no edge between ui-workitem,
// ui-execution and ui-workspace), so the pages receive render callbacks and the vocabulary.
import { useMemo, useCallback } from 'react';
import type { ReactNode } from 'react';
import { LiveRun, readRun, type ButlerPending, type RenderStep, type RunSettings, type RunSettingsTarget, type RunTicketButler, type WorkLabels } from '@polyforge/ui/execution';
import { StepSettings, useStepSettingsRead } from '@polyforge/ui/workspace';
import type { StepModels } from '@polyforge/ui/workspace';
import { candidateLabel, dispatchClient, stepLabel, WorkStatus } from '@polyforge/ui';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';

type DispatchSettings = Pick<ReturnType<typeof useWorkstationSettings>, 'harnessCatalogs' | 'settingsLoading' | 'settingsError' | 'onRefreshSettings'>;

export const workLabels: WorkLabels = { stepLabel, workStatus: WorkStatus, candidateLabel };

/** Undefined without a scope (another machine's). */
export function useDispatchModelsOf(settings: DispatchSettings, scope: string | undefined): StepModels | undefined {
  const catalogs = settings.harnessCatalogs;
  const reload = useCallback(() => settings.onRefreshSettings?.(), [settings.onRefreshSettings]);
  const loading = settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { loading, error, reload, ...(catalogs ? { catalogs } : {}) } : undefined, [scope, loading, error, reload, catalogs]);
}

export function useDispatchModels(scope: string | undefined): StepModels | undefined {
  const settings = useWorkstationSettings(scope, Boolean(scope));
  return useDispatchModelsOf(settings, scope);
}

/** Read once per work item; its selected step's settings render from the same read. */
export function useJobRunSettings(target: RunSettingsTarget & { workspace?: string }, models?: StepModels): RunSettings {
  const client = useMemo(() => dispatchClient(target.wi, target.profile, target.workspace), [target.wi, target.profile, target.workspace]);
  const read = useStepSettingsRead(client);
  const { readOnly } = target;
  return useMemo(() => ({
    skipped: read.skipped,
    render: (step: string | undefined, sessionStep = true) => <StepSettings client={client} models={models} read={read} step={step}
      readOnly={readOnly} stepLabel={stepLabel} sessionStep={sessionStep} />,
    reload: read.reload,
  }), [client, models, read, readOnly]);
}

/** A work item this host holds no run of says so instead of the run. */
export function WorkExecution({ item, models, phone, asks, onAnswered, renderStep, ticketButler }: {
  item: { id: string; profile: string; project: string; status: string; goal?: string; workspace?: string; currentStep?: string };
  models?: StepModels;
  phone: boolean;
  asks?: readonly ButlerPending[];
  onAnswered?: () => void;
  renderStep: RenderStep;
  ticketButler?: RunTicketButler;
}) {
  const read = useCallback((hub: string, wi: string, signal: AbortSignal) => readRun(item.project, hub, wi, signal), [item.project]);
  return <LiveRun hub={item.profile} wi={item.id} project={item.project} title={item.goal} read={read} renderStep={renderStep}
    labels={workLabels} catalogs={models?.catalogs} phone={phone} asks={asks} onAnswered={onAnswered}
    useSettings={target => useJobRunSettings({ ...target, workspace: item.workspace }, models)}
    ticketButler={ticketButler} parked={item.status === 'parked'} />;
}
