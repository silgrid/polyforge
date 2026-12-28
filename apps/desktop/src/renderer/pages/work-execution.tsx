// The desktop's wiring of the shared run view: ui-execution cannot import ui-workitem, whose vocabulary it receives.
import { useMemo, useCallback } from 'react';
import { LiveRun, readRun, type ButlerPending, type RenderStep, type RunTicketButler, type StepModels, type WorkLabels } from '@polyforge/ui/execution';
import { candidateLabel, stepLabel, WorkStatus } from '@polyforge/ui';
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
    labels={workLabels} workspace={item.workspace} models={models} phone={phone} asks={asks} onAnswered={onAnswered}
    ticketButler={ticketButler} parked={item.status === 'parked'} />;
}
