import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
export function sourceLabel(source: string | undefined): string | undefined {
  if (source === 'step override') return '这张票单独设的';
  if (source === 'host.default_models') return '来自主机默认链';
  if (source === 'step') return '来自项目配置';
  if (source && /bundle|lane|workflow/.test(source)) return '来自车道默认';
  return source;
}

function errorLine(error: unknown): string {
  return writeRefused(error) ? `主机拒绝了此设置：${error.message}` : errorText(error);
}

/** What can be read of a step but not changed on a phone's 工单 page. */
const readOnlyReason = '手机上的工单页只能看，要改请到「运行态」里点开这一步';

/**
 * 「下一轮 <模型>」: a button that says what the step's next dispatch takes, and beside it the panel that changes it —
 * the candidate chain (the first, then each fallback) and the skip switch, each with where it comes from.
 * A change is saved at once with `pf override` and takes effect from the step's next dispatch.
 */
function NextRound({ row, posture, models, save, readOnly, onSaved, stepLabel, sessionStep }: {
  row: JobDispatchStep; posture: string; models?: StepModels;
  save: StepClient['save']; readOnly: boolean; onSaved: () => void; stepLabel: (name: string) => string; sessionStep: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ saving?: true; note?: string; error?: string }>({});
  // The switch shows the owner's choice at once; a refused write puts the host's value back.
  const [skip, setSkip] = useState<boolean>();
  // In a flyout, down to its bottom edge, whatever height its head wraps to.
  useLayoutEffect(() => {
    const dialog = open && box.current?.closest('dialog');
    if (!dialog) return;
    const fit = () => {
      const top = panel.current!.getBoundingClientRect().top;
      panel.current!.style.maxHeight = `${dialog.getBoundingClientRect().bottom - top - 12}px`;
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(dialog);
    return () => resize.disconnect();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: 'nearest' });
    // Ahead of the dialog or page the panel stands in: Esc closes the panel alone, and what is open inside it first.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      const layer = event.target instanceof Element && event.target.closest('dialog, [popover], [data-adding]');
      if ((layer && panel.current?.contains(layer)) || panel.current?.querySelector('[data-dragging]')) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open]);

  const queued = posture === 'preparation';
  const canModels = !readOnly && !queued && row.canOverrideModels;
  const canSkip = !readOnly && !queued && row.skippable && (!row.status || row.status === 'pending');

  async function writeSkip(next: boolean) {
    setSkip(next);
    setState({ saving: true });
    try {
      const result = await save(row.id, { action: next ? 'skip' : 'unskip' });
      setState({ note: !result.published && result.note ? result.note : next ? '已设为跳过' : '已取消跳过' });
    } catch (error) {
      setState({ error: errorLine(error) });
      setSkip(undefined);
    }
    onSaved();
  }
  // The whole chain, inherited or this ticket's own: a save replaces it, so a change keeps the fallbacks it does not touch.
  const chain = useMemo(() => {
    const own = (row.models ?? []).filter(value => parseCandidate(value));
    return own.length ? own : (row.effective ?? []).filter(value => parseCandidate(value));
  }, [row.models, row.effective]);
  async function saveModels(next: readonly string[]) {
    const before = chain.flatMap(value => parseCandidate(value) ?? []);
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
  const whySkip = !row.skippable ? '此步骤不可跳过' : queued ? '工单开始运行后才能调整' : '此步骤已开始，不能再跳过';
  const whyFixed = readOnly ? readOnlyReason : queued && sessionStep ? '工单开始运行后才能调整' : undefined;
  const skipped = skip ?? row.skip === true;
  const first = chain[0] === undefined ? undefined : candidateName(chain[0], models?.catalogs);
  const next = skipped ? '跳过' : !sessionStep ? '不用模型' : first ? candidateText({ ...first, connection: undefined }) : '未设置';
  const backups = skipped || !sessionStep ? 0 : Math.max(0, chain.length - 1);
  return <div ref={box} className="run-step-settings" data-step={row.id} aria-current={row.status === 'in_progress' ? 'step' : undefined}>
    <button ref={button} type="button" className="step-next" aria-haspopup="dialog" aria-expanded={open}
      title={!skipped && sessionStep && first ? candidateText(first) : undefined} onClick={() => setOpen(!open)}>
      <em>下一轮</em> <span>{next}</span>{backups > 0 && <em> 备用 {backups}</em>}
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true"><polyline points="2.5 4.5 6 8 9.5 4.5" /></svg>
    </button>
    {open && <div ref={panel} className="step-next-panel" role="dialog" aria-label="下一轮怎么跑" tabIndex={-1}>
      {sessionStep ? <div className="step-next-models pf-inline-scope">
        <ChainField candidates={chain} catalogs={models?.catalogs} editable={canModels} pending={state.saving} atLeastOne
          addLabel="添加备用模型" rowWords={index => index
            ? { rank: '备用', note: '首选用不了时才用' } : { rank: '首选', note: sourceLabel(row.source) }}
          empty={<p className="run-muted">还没有设置模型</p>} onSave={saveModels}
          noConnectionsText={models?.loading ? '正在读取模型…' : models?.error ? '无法读取模型目录。' : undefined} />
        {!row.canOverrideModels && row.modelOverrideReason && <small className="run-muted">{row.modelOverrideReason}</small>}
        {canModels && models && (models.loading || models.error)
          && <button type="button" className="run-link" onClick={models.reload}>重读</button>}
      </div> : <p className="step-next-program run-muted">不用模型，由程序执行</p>}
      <hr />
      <label className="step-next-skip" title={canSkip ? '跳过后，此步骤不再派发' : whySkip}>
        <span>跳过这一步<small>{canSkip || whyFixed ? '下一次轮到它时直接过' : whySkip}</small></span>
        <input type="checkbox" role="switch" aria-label={`跳过 ${stepLabel(row.id)}`} checked={skipped} disabled={!canSkip || state.saving}
          onChange={event => void writeSkip(event.target.checked)} />
      </label>
      {whyFixed && <p className="step-next-why run-muted">{whyFixed}</p>}
      {state.error
        ? <p className="run-error" role="alert">{state.error}</p>
        : <p className="run-muted" role="status">{state.saving ? '保存中…' : state.note ?? ''}</p>}
    </div>}
  </div>;
}

/** 「步骤设置」: the chosen step's next dispatch, read and written with `pf override`, behind one button. */
export function StepSettings({ client, models, read, step, readOnly, stepLabel, sessionStep = true }: {
  client: StepClient; models?: StepModels;
  read: StepSettingsRead;
  step?: string;
  /** Shown without changing them: the 工单 page on a phone. */
  readOnly: boolean;
  /** A step's one label (ui/workitem's stepLabel), injected: ui-workspace cannot depend on ui-workitem. */
  stepLabel: (name: string) => string;
  /** Tool steps have no model choices: the button reads 不用模型 and the panel has only the skip switch. */
  sessionStep?: boolean;
}) {
  const row = read.view?.steps.find(item => item.id === step);
  return <section className="run-step-settings-section" aria-label="步骤设置">
    {read.error !== undefined ? <span className="run-error" role="alert">无法读取步骤设置：{read.error}</span>
      : read.loading ? <span className="run-muted" role="status">正在读取步骤设置…</span>
      : !row ? <span className="run-muted" role="status">没有这一步的设置</span>
      : <NextRound key={row.id} row={row} posture={read.view!.posture} models={models} save={client.save}
        readOnly={readOnly} onSaved={read.reload} stepLabel={stepLabel} sessionStep={sessionStep} />}
  </section>;
}
