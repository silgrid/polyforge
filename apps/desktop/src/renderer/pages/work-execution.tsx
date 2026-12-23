// The desktop composition layer's wiring of the shared run view: the work page and the 运行态 flyout both build their
// per-step dispatch settings from this host's clients. The packages cannot import each other (arch.tsv: ui-workitem,
// ui-execution and ui-workspace allow no edge between them), so the pages receive render callbacks and the vocabulary.
import { useMemo, useCallback } from 'react';
import type { ReactNode } from 'react';
import { HostError } from '@polyforge/ui/kit/browser';
import { LiveRun, runClient, type AskJump, type ButlerPending, type RunSettings, type RunSettingsTarget, type RunTicketButler, type WorkLabels } from '@polyforge/ui/execution';
import { StepSettings, useStepSettingsRead } from '@polyforge/ui/workspace';
import type { StepModels } from '@polyforge/ui/workspace';
import { candidateLabel, dispatchClient, stepLabel, WorkStatus } from '@polyforge/ui';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';

type DispatchSettings = Pick<ReturnType<typeof useWorkstationSettings>, 'harnessCatalogs' | 'settingsLoading' | 'settingsError' | 'onRefreshSettings'>;

const workLabels: WorkLabels = { stepLabel, workStatus: WorkStatus, candidateLabel };

/** Projects connected-model settings into dispatch models; undefined without a scope (another machine's). */
export function useDispatchModelsOf(settings: DispatchSettings, scope: string | undefined): StepModels | undefined {
  const catalogs = settings.harnessCatalogs;
  const reload = useCallback(() => settings.onRefreshSettings?.(), [settings.onRefreshSettings]);
  const loading = settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { loading, error, reload, ...(catalogs ? { catalogs } : {}) } : undefined, [scope, loading, error, reload, catalogs]);
}

/** Reads the scope's workstation settings and names the models connected on it. */
export function useDispatchModels(scope: string | undefined): StepModels | undefined {
  const settings = useWorkstationSettings(scope, Boolean(scope));
  return useDispatchModelsOf(settings, scope);
}

/** Reads one work item's dispatch settings once and renders its selected step's settings from the same read. */
export function useJobRunSettings(target: RunSettingsTarget & { workspace?: string }, models?: StepModels): RunSettings {
  const client = useMemo(() => dispatchClient(target.wi, target.profile, target.workspace), [target.wi, target.profile, target.workspace]);
  const read = useStepSettingsRead(client);
  const phone = target.phone;
  return useMemo(() => ({
    skipped: read.skipped,
    render: (step: string | undefined, sessionStep = true) => <StepSettings client={client} models={models} read={read} step={step}
      readOnly={phone} stepLabel={stepLabel} sessionStep={sessionStep} />,
    reload: read.reload,
  }), [client, models, read, phone]);
}

/**
 * The 工单 page's run view: one shared RunView with the work item's run ledger, selected-step settings and ticket butler.
 * A work item this host holds no run of says so instead of the run.
 */
export function WorkExecution({ item, models, phone, asks, onAskJump, renderStep, ticketButler, labels, takingOver }: {
  item: { id: string; profile: string; project: string; workspace?: string; currentStep?: string };
  models?: StepModels;
  phone: boolean;
  asks?: readonly ButlerPending[];
  onAskJump?: (target: AskJump) => void;
  renderStep: (session: string) => ReactNode;
  ticketButler?: RunTicketButler;
  labels?: WorkLabels;
  takingOver?: 'taking' | 'waiting';
}) {
  const runs = useMemo(() => runClient(item.project), [item.project]);
  const read = useMemo(() => async (hub: string, wi: string, signal: AbortSignal) => {
    try {
      return await runs.read(hub, wi, signal);
    } catch (error) {
      if (error instanceof HostError && error.message.startsWith('Run not open')) return undefined;
      throw error;
    }
  }, [runs]);
  return <LiveRun hub={item.profile} wi={item.id} project={item.project} read={read} renderStep={renderStep}
    labels={labels ?? workLabels} catalogs={models?.catalogs} phone={phone} asks={asks} onAskJump={onAskJump}
    useSettings={target => useJobRunSettings({ ...target, workspace: item.workspace }, models)}
    ticketButler={ticketButler} takingOver={takingOver}
    absent="本机没有此工单的运行记录，没有可读的执行步骤。" />;
}
