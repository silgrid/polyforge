import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorText, parseCandidate } from '@polyforge/contract';
import type { JobDispatchChange, JobDispatchResult, JobDispatchStep, JobDispatchView } from '@polyforge/contract';
import { writeRefused } from '@polyforge/ui/kit/browser';
import { ChainField } from '../kit/model-chain.tsx';
import { candidateName, candidateText } from '@polyforge/ui/kit/state';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import './step-settings.css';

/** A work item's dispatch settings, read and written through the workstation: ui/workitem's dispatchClient is one. */
export type StepClient = {
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};

/** The dispatch settings read once by the app layer: the view, its skip list and the reload a save calls. */
export type StepSettingsRead = {
  view?: JobDispatchView;
  loading: boolean;
  error?: string;
  /** The step ids the dispatch settings mark skipped, in step order: ui/execution's step statuses take it. */
  skipped: readonly string[];
  reload: () => void;
};

/** Reads one work item's dispatch settings for the app layer, once: StepSettings shows the view; the step statuses take the skip list. */
export function useStepSettingsRead(client: StepClient, active = true): StepSettingsRead {
  const [read, setRead] = useState<{ key: string; value?: JobDispatchView; error?: string }>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void client.view(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ key: client.key, value }); },
      error => { if (!controller.signal.aborted) setRead({ key: client.key, error: errorText(error) }); });
    return () => controller.abort();
  }, [client, active, again]);
  const reload = useCallback(() => setAgain(value => value + 1), []);
  const shown = active && read?.key === client.key ? read : undefined;
  return useMemo(() => shown?.value
    ? {
      view: shown.value,
      loading: false,
      skipped: shown.value.steps.filter(row => row.skip === true).map(row => row.id),
      reload,
    }
    : {
      loading: !shown,
      ...(shown?.error !== undefined ? { error: shown.error } : {}),
      skipped: [],
      reload,
    }, [shown, reload]);
}

/** The connected-model catalogs a dispatch editor offers, with the host's read catalogs to name the models. */
export type StepModels = {
  catalogs?: SettingsHarnessCatalogs;
  loading: boolean;
  error?: string;
  /** Re-reads the catalogs. */
  reload: () => void;
};

/** Where a step's next-dispatch chain comes from, as pf names it (config compose), in the page's words. */
export function sourceLabel(source: string | undefined): string {
  if (!source) return '—';
  if (source === 'step override') return '本票覆盖';
  if (source === 'host.default_models') return '主机默认链';
  if (source === 'step') return '项目配置';
  if (/bundle|lane|workflow/.test(source)) return '车道默认';
  return source;
}

function errorLine(error: unknown): string {
  return writeRefused(error) ? `主机拒绝了此设置：${error.message}` : errorText(error);
}

/**
 * One step's row: its candidate chain (the first, then each fallback), its skip switch and where the chain comes from.
 * A change is saved at once with `pf override` and takes effect from the step's next dispatch.
 */
function StepRow({ row, posture, models, save, readOnly, onSaved, stepLabel, sessionStep }: {
  row: JobDispatchStep; posture: string; models?: StepModels;
  save: StepClient['save']; readOnly: boolean; onSaved: () => void; stepLabel: (name: string) => string; sessionStep: boolean;
}) {
  const [state, setState] = useState<{ saving?: true; note?: string; error?: string }>({});
  // The switch shows the owner's choice at once; a refused write puts the host's value back.
  const [skip, setSkip] = useState<boolean>();
  const queued = posture === 'preparation';
  const canModels = !readOnly && !queued && row.canOverrideModels;
  const canSkip = !readOnly && !queued && row.skippable && (!row.status || row.status === 'pending') && !state.saving;

  async function writeSkip(change: Parameters<StepClient['save']>[1], done: string) {
    setState({ saving: true });
    try {
      const result = await save(row.id, change);
      setState({ note: !result.published && result.note ? result.note : done });
    } catch (error) {
      setState({ error: errorLine(error) });
      setSkip(undefined);
    }
    onSaved();
  }
  async function saveModels(next: readonly string[]) {
    const before = shown.flatMap(value => parseCandidate(value) ?? []);
    const parsed = next.flatMap(value => parseCandidate(value) ?? []);
    const changed = before.length === parsed.length
      ? parsed.flatMap((item, index) => JSON.stringify(item) === JSON.stringify(before[index]) ? [] : [index])
      : [];
    const strip = changed.length === 1 ? changed[0] : undefined;
    const models = parsed.map((item, index) => index === strip && before[index]?.harness !== item.harness
      ? { harness: item.harness, model: item.model } : item);
    setState({ saving: true });
    try {
      const result = await save(row.id, { action: 'models', models });
      setState({ note: !result.published && result.note ? result.note : '已保存，下一次派发起生效' });
    } catch (error) {
      setState({});
      throw new Error(errorLine(error));
    } finally {
      onSaved();
    }
  }
  const why = row.skippable ? (queued ? '工单开始运行后才能调整' : '此步骤已开始，不能再跳过') : '此步骤不可跳过';
  const running = row.status === 'in_progress';
  const effective = row.effective ?? [];
  const { shown, extras } = useMemo(() => {
    const own = (row.models ?? []).filter(value => parseCandidate(value));
    const list = own.length ? own : effective.slice(0, 1).filter(value => parseCandidate(value));
    return { shown: list, extras: effective.slice(list.length) };
  }, [row.models, row.effective]);
  const display = (value: string) => candidateText(candidateName(value, models?.catalogs));
  const nextText = effective[0] ? display(effective[0]) : shown[0] ? display(shown[0]) : '未设置';
  const skipped = skip ?? row.skip === true;
  const summary = skipped ? '已设为跳过'
    : !sessionStep ? '不用模型'
    : `${nextText} · ${sourceLabel(row.source)}${extras.length ? ` · 另有 ${extras.length} 个备用` : ''}`;
  return <div className="run-step-settings" data-step={row.id} aria-current={running ? 'step' : undefined}>
    <details className="run-step-next">
      <summary>
        <span className="run-step-setting-label">下次模型{running && <span className="run-step-live" aria-label="正在运行"> ●</span>}</span>
        <span className="run-step-setting-value">{summary}</span>
      </summary>
      <div className="run-step-next-body">
        {sessionStep && <div className="run-step-models pf-inline-scope">
          <ChainField candidates={shown} catalogs={models?.catalogs} editable={canModels} pending={state.saving} atLeastOne
            onSave={saveModels}
            noConnectionsText={models?.loading ? '正在读取模型…' : models?.error ? '无法读取模型目录。' : undefined} />
          {!row.canOverrideModels && row.modelOverrideReason && <small className="run-muted">{row.modelOverrideReason}</small>}
          {extras.length > 0 && <p className="run-step-fallbacks run-muted" aria-label="备用模型">
            备用：{extras.map(display).join('、')}
          </p>}
          {canModels && models && (models.loading || models.error)
            && <button type="button" className="run-link" onClick={models.reload}>重读</button>}
        </div>}
        <div className="run-step-under">
          <label className="run-step-skip">
            <input type="checkbox" aria-label={`跳过 ${stepLabel(row.id)}`} checked={skipped} disabled={!canSkip}
              title={canSkip ? '跳过后，此步骤不再派发' : why}
              onChange={event => {
                const checked = event.target.checked;
                setSkip(checked);
                void writeSkip({ action: checked ? 'skip' : 'unskip' }, checked ? '已设为跳过' : '已取消跳过');
              }} />跳过这一步
          </label>
          {sessionStep && <span className="run-muted">改了从下一次派发起生效</span>}
        </div>
        {state.error
          ? <small className="run-error" role="alert">{state.error}</small>
          : <small className="run-muted" role="status">{state.saving ? '保存中…' : state.note ?? ''}</small>}
      </div>
    </details>
  </div>;
}

/** 「步骤设置」: the chosen step's next-dispatch models and skip switch, read and written with `pf override`. */
export function StepSettings({ client, models, read, step, readOnly, stepLabel, sessionStep = true }: {
  client: StepClient; models?: StepModels;
  read: StepSettingsRead;
  step?: string;
  /** A phone shows the settings without changing them, as the jobs panel's next-dispatch settings were. */
  readOnly: boolean;
  /** A step's one label (ui/workitem's stepLabel), injected: ui-workspace cannot depend on ui-workitem. */
  stepLabel: (name: string) => string;
  /** Tool steps have no model choices: the row reads 不用模型 and opens only the skip switch. */
  sessionStep?: boolean;
}) {
  const row = read.view?.steps.find(item => item.id === step);
  return <section className="run-step-settings-section" aria-label="步骤设置">
    {read.error !== undefined
      ? <div className="run-step-setting-row"><span className="run-step-setting-label">下次模型</span>
        <span className="run-error" role="alert">无法读取步骤设置：{read.error}</span></div>
      : read.loading
        ? <div className="run-step-setting-row"><span className="run-step-setting-label">下次模型</span>
          <span className="run-muted" role="status">正在读取步骤设置…</span></div>
        : !row
          ? <div className="run-step-setting-row"><span className="run-step-setting-label">下次模型</span>
            <span className="run-muted" role="status">没有这一步的设置</span></div>
          : <StepRow key={row.id} row={row} posture={read.view!.posture} models={models} save={client.save}
            readOnly={readOnly} onSaved={read.reload} stepLabel={stepLabel} sessionStep={sessionStep} />}
  </section>;
}
