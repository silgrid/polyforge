import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { candidateHarnesses, harnessEfforts, harnessFacts } from '@polyforge/contract';
import type { CatalogModel, Harness, HarnessOptions, HarnessPicks } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import type { JobCandidate, JobDispatchChange, JobDispatchResult, JobDispatchStep, JobDispatchView } from '@polyforge/contract';
import { parseCandidate } from '@polyforge/contract';
import { writeRefused } from '@polyforge/ui/kit/browser';
import { candidateName, candidateText } from '@polyforge/ui/kit/state';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import './step-settings.css';

const harnessOptions: readonly { id: Harness; label: string }[] = candidateHarnesses.map(id => ({ id, label: harnessFacts[id].displayName }));

/** A work item's dispatch settings, read and written through the workstation: ui/workitem's dispatchClient is one. */
export type StepClient = {
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};

/** One catalog model as the model part of a pf candidate, with the efforts the catalog reports for it. */
export type StepModel = { model: string; label: string; efforts: readonly string[] };
/** The connected-model catalogs a dispatch editor offers, with the host's read catalogs to name the models. */
export type StepModels = {
  models?: Partial<Record<JobCandidate['harness'], readonly StepModel[]>>;
  catalogs?: SettingsHarnessCatalogs;
  loading: boolean;
  error?: string;
  /** Re-reads the catalogs. */
  reload: () => void;
};

/**
 * The session pane's model pickers (ui-session's SessionModelControls), injected by the desktop's composition:
 * ui-workspace cannot depend on ui-session. The props are SessionModelControls' own shape.
 */
export type StepModelControls = (props: {
  options: {
    value?: Pick<HarnessOptions, 'requested' | 'runtime' | 'catalog'> & Partial<Pick<HarnessOptions, 'locked'>>;
    saving: boolean; catalogLoading: boolean; noModels?: boolean;
    loadCatalog: () => unknown; change: (picks: HarnessPicks) => unknown;
  };
  disabled: boolean; harness: string; harnessId: Harness | 'unknown';
  harnessChoice?: { current: Harness; options: readonly { id: Harness; label: string; blocked?: string }[]; busy?: boolean; choose: (id: Harness) => void };
}) => ReactNode;

/** Where a step's next-dispatch chain comes from, as pf names it (config compose), in the page's words. */
export function sourceLabel(source: string | undefined): string {
  if (!source) return '—';
  if (source === 'step override') return '本票覆盖';
  if (source === 'host.default_models') return '主机默认链';
  if (source === 'project' || source === 'step') return '项目配置';
  if (/bundle|lane|workflow/.test(source)) return '车道默认';
  return source;
}

/** One candidate's pickers: the shared Harness → 模型 → Effort control over this harness's catalog. */
function CandidatePicker({ candidate, models, disabled, onChange, controls }: {
  candidate: JobCandidate; models?: StepModels; disabled: boolean; onChange: (next: JobCandidate) => void; controls: StepModelControls;
}) {
  const { harness, model, effort } = candidate;
  const catalog = useMemo(() => {
    const rows: CatalogModel[] = (models?.models?.[harness] ?? []).map(row => ({ id: row.model, name: row.label, efforts: [...row.efforts] }));
    // The current choice stays pickable when the catalog does not report it.
    if (model && !rows.some(row => row.id === model)) rows.push({ id: model, name: `${model}（目录未报告）`, efforts: [...harnessEfforts[harness]] });
    return { models: rows };
  }, [models?.models, harness, model]);
  const source = {
    value: { catalog: models?.models ? catalog : models?.loading ? undefined : null,
      requested: model ? { model: { id: model }, ...(effort ? { effort } : {}) } : {}, runtime: {} },
    saving: false, catalogLoading: Boolean(models?.loading),
    loadCatalog: () => models?.reload(),
    change: (picks: HarnessPicks) => {
      if (picks.model) {
        const levels = catalog.models.find(row => row.id === picks.model!.id)?.efforts ?? [];
        onChange({ harness, model: picks.model.id, ...(effort && levels.includes(effort) ? { effort } : {}) });
      } else if (picks.effort && model) onChange({ harness, model, effort: picks.effort });
    },
  };
  const Controls = controls;
  return <Controls options={source} disabled={disabled} harness={harnessFacts[harness].displayName} harnessId={harness}
    harnessChoice={{ current: harness, options: harnessOptions, choose: id => onChange({ harness: id, model: '' }) }} />;

}

/**
 * One step's row: its candidate chain (the first, then each fallback), its skip switch and where the chain comes from.
 * A change is saved at once with `pf override` and takes effect from the step's next dispatch.
 */
function StepRow({ row, current, posture, models, save, readOnly, onSaved, controls, stepLabel }: {
  row: JobDispatchStep; current: boolean; posture: string; models?: StepModels;
  save: StepClient['save']; readOnly: boolean; onSaved: () => void; controls: StepModelControls; stepLabel: (name: string) => string;
}) {
  const given = (row.models ?? []).flatMap(value => parseCandidate(value) ?? []);
  const shown = given.length ? given : (row.effective ?? []).slice(0, 1).flatMap(value => parseCandidate(value) ?? []);
  const [draft, setDraft] = useState<JobCandidate[]>();
  const [state, setState] = useState<{ saving?: true; note?: string; error?: string }>({});
  // The switch shows the owner's choice at once; a refused write puts the host's value back.
  const [skip, setSkip] = useState<boolean>();
  const chain = draft ?? (shown.length ? shown : [{ harness: 'pi', model: '' } as JobCandidate]);
  const queued = posture === 'preparation';
  const canModels = !readOnly && !queued && row.canOverrideModels && !state.saving;
  const canSkip = !readOnly && !queued && row.skippable && (!row.status || row.status === 'pending') && !state.saving;

  async function write(change: Parameters<StepClient['save']>[1], done: string) {
    setState({ saving: true });
    try {
      const result = await save(row.id, change);
      setState({ note: !result.published && result.note ? result.note : done });
      setDraft(undefined);
    } catch (error) {
      setState({ error: writeRefused(error) ? `主机拒绝了此设置：${error.message}` : errorText(error) });
      setSkip(undefined);
    }
    onSaved();
  }
  function change(index: number, next: JobCandidate) {
    const updated = chain.map((item, at) => at === index ? next : item);
    setDraft(updated);
    const complete = updated.filter(item => item.model);
    if (complete.length === updated.length) void write({ action: 'models', models: complete }, '已保存，下一次派发起生效');
  }
  function remove(index: number) {
    const updated = chain.filter((_, at) => at !== index);
    setDraft(updated);
    void write({ action: 'models', models: updated.filter(item => item.model) }, '已删除回退模型');
  }
  const why = row.skippable ? (queued ? '工单开始运行后才能调整' : '此步骤已开始，不能再跳过') : '此步骤不可跳过';
  return <tr data-step={row.id} aria-current={current ? 'step' : undefined}>
    <th scope="row">{stepLabel(row.id)}{current && <span className="run-step-live" aria-label="正在运行"> ●</span>}</th>
    <td data-picker-bounds>
      <ol className="run-chain" aria-label={`${stepLabel(row.id)} 的模型`}>
        {chain.map((candidate, index) => <li key={index}>
          {chain.length > 1 && <small>{index ? `回退 ${index}` : '首选'}</small>}
          <CandidatePicker candidate={candidate} models={models} disabled={!canModels} onChange={next => change(index, next)} controls={controls} />
          {index > 0 && canModels && <button type="button" className="run-link" aria-label={`删除回退 ${index}`} onClick={() => remove(index)}>×</button>}
        </li>)}
      </ol>
      {canModels && chain.every(item => item.model) && chain.length < 4 && <button type="button" className="run-link"
        onClick={() => setDraft([...chain, { harness: chain.at(-1)!.harness, model: '' }])}>＋回退模型</button>}
      {!row.canOverrideModels && row.modelOverrideReason && <small className="run-muted">{row.modelOverrideReason}</small>}
      {state.error ? <small className="run-error" role="alert">{state.error}</small>
        : <small className="run-muted" role="status">{state.saving ? '保存中…' : state.note ?? ''}</small>}
    </td>
    <td><input type="checkbox" aria-label={`跳过 ${stepLabel(row.id)}`} checked={skip ?? row.skip === true} disabled={!canSkip}
      title={canSkip ? '跳过后，此步骤不再派发' : why}
      onChange={event => {
        const checked = event.target.checked;
        setSkip(checked);
        void write({ action: checked ? 'skip' : 'unskip' }, checked ? '已设为跳过' : '已取消跳过');
      }} /></td>
    <td className="run-muted" title={row.source}>{sourceLabel(row.source)}
      {row.effective && row.effective.length > 0 && <>
        <div>下次：</div>
        <ol className="run-chain-text" aria-label="下次派发">
          {row.effective.map((model, index) => <li key={index} title={model}>{candidateText(candidateName(model, models?.catalogs))}</li>)}
        </ol>
      </>}
    </td>
  </tr>;
}

/** 「步骤设置」: every step's next-dispatch models and skip switch, read and written with `pf override`. */
export function StepSettings({ client, models, current, readOnly, refresh, controls, stepLabel }: {
  client: StepClient; models?: StepModels; current?: string;
  /** A phone shows the settings without changing them, as the jobs panel's next-dispatch settings were. */
  readOnly: boolean;
  refresh: number;
  /** The session pane's model pickers, injected: see StepModelControls. */
  controls: StepModelControls;
  /** A step's one label (ui/workitem's stepLabel), injected: ui-workspace cannot depend on ui-workitem. */
  stepLabel: (name: string) => string;
}) {
  const [read, setRead] = useState<{ key: string; value?: JobDispatchView; error?: string }>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void client.view(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ key: client.key, value }); },
      error => { if (!controller.signal.aborted) setRead({ key: client.key, error: errorText(error) }); });
    return () => controller.abort();
  }, [client, refresh, again]);
  const shown = read?.key === client.key ? read : undefined;
  return <section className="run-section" aria-label="步骤设置">
    <h4>步骤设置 <small className="run-muted">运行中可改，从该步下一次派发起生效</small></h4>
    {!shown ? <p className="run-muted" role="status">正在读取步骤设置…</p>
      : shown.error !== undefined ? <p className="run-error" role="alert">无法读取步骤设置：{shown.error}</p>
      : <div className="run-table-wrap"><table className="run-steps-table">
        <thead><tr><th scope="col">步骤</th><th scope="col">Harness · 模型 · 思考</th><th scope="col">跳过</th><th scope="col">来源</th></tr></thead>
        <tbody>{shown.value!.steps.map(row => <StepRow key={row.id} row={row} current={row.id === current} posture={shown.value!.posture}
          models={models} save={client.save} readOnly={readOnly} onSaved={() => setAgain(value => value + 1)}
          controls={controls} stepLabel={stepLabel} />)}</tbody>
      </table></div>}
  </section>;
}
