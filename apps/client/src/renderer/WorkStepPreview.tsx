import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText } from '../shared/contract.ts';
import { effortLabel, terminalWorkItemStatuses, workItemStatuses } from '@polyforge/shared';
import type { ContextUsage } from '@polyforge/shared';
import type { JobCandidate, JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchStep, JobDispatchView } from '../shared/contract.ts';
import { harnessEfforts, parseCandidate, validCandidate, workflowSteps } from '../shared/jobs-wire.ts';
import { dateMinute } from './format.ts';
import { candidateName, candidateText, connectionName } from './model-label.ts';
import type { SettingsHarnessCatalogs } from './settings/types.ts';
import { writeRefused } from './host-login.ts';
import { useWorkstationSettings } from './settings/workstation-settings-client.ts';
import { StepTranscript } from './StepTranscript.tsx';
import type { TranscriptSource } from './StepTranscript.tsx';
import { Button, ErrorDetail } from './ui/index.ts';
import './work-step-preview.css';

// Lane step ids are project-neutral; an id without a label shows as is.
const stepLabels = new Map([
  ['build', '构建'], ['review', '审查'], ['sync', '同步'], ['verify', '验证'], ['verification', '验证'],
  ['publish', '发布 PR'], ['publish-pr', '发布 PR'], ['merge', '合并'], ['fix', '修复'], ['evidence', '证据'],
  ['collect', '收集'], ['repair', '修复'], ['revert', '回退'], ['full-gate', '完整门禁'], ['close', '收尾'],
  ['release', '发布版本'], ['deploy', '部署'], ['verify-children', '核对子工单'],
]);
export const stepLabel = (name: string) => stepLabels.get(name) ?? name;

// The one label of every status the pages show: a work item's (@polyforge/shared's table), a step's and a workflow's
// (pf and the AIHub; a workflow parked on its owner shows as the work item does, 搁置) and a task's (pf's running,
// completed, capped, failed, interrupted). A job waiting on this host's queue is 排队中.
const statuses = new Map<string, string>([
  ...workItemStatuses.map(s => [s.value, s.label] as [string, string]),
  ['pending', '待执行'], ['queued', '排队中'], ['in_progress', '运行中'], ['needs_input', '等待答复'],
  ['awaiting_owner', '等待答复'], ['completed', '已完成'], ['blocked', '搁置'],
  ['failed_gate', '门禁失败'], ['skipped', '已跳过'], ['cancelled', '已取消'],
  ['capped', '已达上限'], ['interrupted', '已中断'],
]);
export const statusLabel = (status: string) => statuses.get(status) ?? (status || '未知');
const isDone = (status: string) => status === 'done' || status === 'completed';
/** 「已完成 N/M 步」: the progress line, under the steps or (a phone, UI audit J-B1) beside the status. */
export const stepsDoneText = (detail: JobDetail) => {
  const steps = workflowSteps(detail);
  return `已完成 ${steps.filter(item => isDone(item.status)).length}/${steps.length} 步`;
};
/** A step whose process may still start, in a work item that has not ended. */
const startable = (status: string) => ['pending', 'queued', 'running', 'in_progress'].includes(status);
/** A work item that has ended: it runs no more. */
export const endedStatus = (status: string) => terminalWorkItemStatuses.includes(status) || ['completed', 'cancelled'].includes(status);

const eventLabels = new Map([
  ['step_started', '开始执行'], ['step_completed', '步骤完成'], ['step_ended', '步骤结束'], ['dispatch_ended', '本次派发结束'],
  ['step_failed', '步骤失败'], ['step_skipped', '跳过步骤'], ['step_queued', '步骤入队'],
  ['step_retry_wait', '等待重试'], ['step_waiting_human', '等待人工处理'], ['step_owner_wait', '等待负责人答复'],
  ['question_asked', '发出待答问题'], ['owner_message', '记录负责人消息'], ['delivered', '消息已投递'],
]);

const harnessLabels = { pi: 'Pi', claude: 'Claude Code' } as const;
const tokens = new Intl.NumberFormat('zh-CN');
export const clockTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
const day = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });

/** `claude:claude-opus-5-5:high` → `claude-opus-5-5 · Claude Code · 思考 高`; with the host's catalogs, the model's name too. */
export const candidateLabel = (value: string, catalogs?: SettingsHarnessCatalogs) => candidateText(candidateName(value, catalogs));

export function contextLabel({ usedTokens: used, contextWindow: window }: ContextUsage): string | undefined {
  if (used === undefined && window === undefined) return;
  const share = used !== undefined && window ? used / window * 100 : undefined;
  return `${used === undefined ? '?' : tokens.format(used)} / ${window ? tokens.format(window) : '?'} tokens${
    share === undefined ? '' : ` · ${Math.round(share)}%`}`;
}

export function relativeTime(at: string, now = Date.now()): string {
  const seconds = (Date.parse(at) - now) / 1000;
  const size = Math.abs(seconds);
  if (size < 45) return '刚刚';
  if (size < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (size < 86_400) return relative.format(Math.round(seconds / 3600), 'hour');
  if (size < 30 * 86_400) return relative.format(Math.round(seconds / 86_400), 'day');
  return day.format(new Date(at));
}

/** A work item's, a step's or a task's status as its badge: one look and one set of colours on every page (dev.30 CU3). */
export function WorkStatus({ value }: { value: string }) {
  return <span className="work-status" data-status={value}>{statusLabel(value)}</span>;
}

export type DispatchClient = {
  /** Identity of the work item the client reads and writes. */
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};
type DispatchRead = { key: string; revision: number; value?: JobDispatchView; error?: string };

/** One catalog model as the model part of a pf candidate, with the efforts the catalog reports for it. */
type DispatchModel = { model: string; label: string; efforts: readonly string[] };
export type DispatchModels = {
  /** The catalog per harness, once read. */
  models?: Partial<Record<JobCandidate['harness'], readonly DispatchModel[]>>;
  /** The host's catalogs as read, which name a candidate's model (candidateLabel). */
  catalogs?: SettingsHarnessCatalogs;
  loading: boolean;
  error?: string;
  /** The first editor that can change models asks for the catalog. */
  request: () => void;
};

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
      return validCandidate({ harness, model }) ? [{ model, label: harness === 'pi' && row.provider ? `${row.name} · ${connectionName(row.provider, row.providerName)}` : row.name,
        efforts: (row.efforts ?? []).filter(level => harnessEfforts[harness].includes(level)) }] : [];
    })])), [catalogs]);
  const request = useCallback(() => setWanted(true), []);
  const loading = !wanted || settings.settingsLoading;
  const error = settings.settingsError;
  return useMemo(() => scope ? { models, catalogs, loading, error, request } : undefined, [scope, models, catalogs, loading, error, request]);
}

function useDispatchView(client: DispatchClient | undefined, refresh: number) {
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<DispatchRead>();
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    const key = client.key;
    const at = refresh + revision;
    void client.view(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ key, revision: at, value }); },
      error => { if (!controller.signal.aborted) setRead({ key, revision: at, error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [client, refresh, revision]);
  // Settings changed elsewhere (another window, the other mount, pf itself) show up when the owner comes back to this window.
  useEffect(() => {
    if (!client) return;
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [client, reload]);
  const current = client && read?.key === client.key ? read : undefined;
  return { read: current, loading: !current || current.revision !== refresh + revision, reload };
}

type Draft = { enabled: boolean; harness: JobCandidate['harness']; model: string; effort: string };
function draftOf(row: JobDispatchStep): Draft {
  const overlay = row.models?.[0] ? parseCandidate(row.models[0]) : undefined;
  const next = row.effective?.[0] ? parseCandidate(row.effective[0]) : undefined;
  return { enabled: row.skip !== true, harness: overlay?.harness ?? next?.harness ?? 'pi', model: overlay?.model ?? '', effort: overlay?.effort ?? '' };
}
const sameDraft = (a: Draft, b: Draft) => a.enabled === b.enabled && a.harness === b.harness && a.model === b.model && a.effort === b.effort;
const candidateOf = ({ harness, model, effort }: Draft): JobCandidate => ({ harness, model, ...(effort ? { effort } : {}) });
const sameCandidate = (value: string | undefined, candidate: JobCandidate) => {
  const parsed = value === undefined ? undefined : parseCandidate(value);
  return parsed?.harness === candidate.harness && parsed.model === candidate.model && parsed.effort === candidate.effort;
};

function catalogNote(models: DispatchModels | undefined, harness: JobCandidate['harness']) {
  if (!models) return '无法读取模型目录，只能沿用默认或保留当前设置。';
  if (models.models) return models.models[harness]?.length ? undefined : `暂无已连接的 ${harnessLabels[harness]} 模型`;
  if (models.loading) return '正在读取模型目录…';
  return `无法读取模型目录${models.error ? `：${models.error}` : '。'}`;
}

function DispatchEditor({ row, posture, models, reading, save, onSaved }: {
  row: JobDispatchStep; posture: string; models?: DispatchModels; reading: boolean;
  save: DispatchClient['save']; onSaved: () => void;
}) {
  const id = useId();
  const [base, setBase] = useState(row);
  const [draft, setDraft] = useState(() => draftOf(row));
  const [state, setState] = useState<{ saving?: true; saved?: string; error?: string; detail?: string }>({});
  if (base !== row) {
    // A fresh read replaces an untouched or just-saved draft; unsaved edits stay and are compared with the fresh read.
    setBase(row);
    if (state.saved !== undefined || sameDraft(draft, draftOf(base))) setDraft(draftOf(row));
  }
  const queued = posture === 'preparation';
  const canSkip = !queued && row.skippable && (!row.status || row.status === 'pending');
  const canModels = !queued && row.canOverrideModels;
  useEffect(() => { if (canModels) models?.request(); }, [canModels, models]);
  const { enabled, harness, model, effort } = draft;
  const choices = [...models?.models?.[harness] ?? []];
  const overlay = row.models?.[0] ? parseCandidate(row.models[0]) : undefined;
  // The current overlay stays selectable when the catalog does not report its model.
  if (overlay?.harness === harness && !choices.some(choice => choice.model === overlay.model)) {
    choices.push({ model: overlay.model, label: `${overlay.model}（当前设置，目录未报告）`, efforts: [] });
  }
  const efforts = choices.find(choice => choice.model === model)?.efforts ?? [];
  // A model without thinking levels takes no effort; the field hides (`off` alone is no level).
  const thinking = efforts.some(level => level !== 'off');
  const effortChoices = effort && !efforts.includes(effort) ? [...efforts, effort] : efforts;
  const candidate = candidateOf(draft);
  const changes: JobDispatchChange[] = [];
  if (canSkip && enabled === (row.skip === true)) changes.push({ action: enabled ? 'unskip' : 'skip' });
  if (canModels) {
    if (!model && row.models) changes.push({ action: 'clear-models' });
    else if (model && (row.models?.length !== 1 || !sameCandidate(row.models[0], candidate))) changes.push({ action: 'models', models: [candidate] });
  }
  const effective = row.effective?.length ? row.effective.map(value => candidateLabel(value, models?.catalogs)).join(' → ') : 'Harness 默认模型';
  const hint = canSkip ? '关闭后跳过此步骤' : '仅未开始且允许跳过的步骤可修改';
  const note = canModels ? catalogNote(models, harness) : undefined;

  function change(next: Partial<Draft>) {
    setDraft(current => ({ ...current, ...next }));
    setState({});
  }

  async function submit() {
    if (state.saving || reading || !changes.length) return;
    setState({ saving: true });
    const notes: string[] = [];
    try {
      for (const change of changes) {
        const result = await save(row.id, change);
        if (!result.published && result.note) notes.push(result.note);
      }
      const skipped = changes.some(change => change.action === 'skip');
      setState({ saved: [skipped ? '已保存 · 跳过此步骤' : '已保存', ...notes].join(' · ') });
    } catch (error) {
      setState(writeRefused(error) ? { error: '主机拒绝了此设置。', detail: error.message } : { error: errorText(error) });
    }
    onSaved();
  }

  return <fieldset className="step-dispatch" aria-describedby={`${id}-next`}>
    <legend>下次派发设置</legend>
    <div className="step-dispatch-fields">
      <label className="step-dispatch-enable" title={hint}><span>启用</span>
        <input type="checkbox" aria-label="启用" checked={enabled} disabled={!canSkip || state.saving}
          onChange={event => change({ enabled: event.target.checked })} /></label>
      <label><span>Harness</span>
        <select aria-label="Harness" value={harness} disabled={!canModels || state.saving}
          onChange={event => change({ harness: event.target.value === 'claude' ? 'claude' : 'pi', model: '', effort: '' })}>
          {(['pi', 'claude'] as const).map(value => <option key={value} value={value}>{harnessLabels[value]}</option>)}
        </select></label>
      <label className="step-dispatch-model"><span>模型</span>
        <select aria-label="模型" value={model} disabled={!canModels || state.saving} onChange={event => {
          const next = event.target.value;
          const levels = choices.find(choice => choice.model === next)?.efforts ?? [];
          change({ model: next, effort: levels.includes(effort) ? effort : '' });
        }}>
          <option value="">沿用 Harness 默认</option>
          {choices.map(choice => <option key={choice.model} value={choice.model}>{choice.label}</option>)}
        </select></label>
      <label hidden={!thinking}><span>Effort</span>
        <select aria-label="Effort" value={effort} disabled={!canModels || !thinking || state.saving}
          onChange={event => change({ effort: event.target.value })}>
          <option value="">沿用模型默认</option>
          {effortChoices.map(value => <option key={value} value={value}>{effortLabel(value)}</option>)}
        </select></label>
      <Button size="small" className="step-dispatch-save" title="保存下次派发设置" disabled={!changes.length || reading || Boolean(state.saving)}
        onClick={() => void submit()}>{state.saving ? '保存中…' : '保存'}</Button>
    </div>
    <p id={`${id}-next`} className="step-dispatch-next" title={row.effective?.join(' → ')}>
      下次派发：{effective}{row.source ? `（${row.source}）` : ''}
      {row.models && row.models.length > 1 && `。现有 ${row.models.length} 个候选，保存后替换为所选模型。`}
    </p>
    {queued ? <p className="step-dispatch-hint">工单开始运行后才能调整。</p>
      : !row.canOverrideModels && <p className="step-dispatch-hint">此步骤的模型不可调整{row.modelOverrideReason ? `：${row.modelOverrideReason}` : '。'}</p>}
    {note && <p className="step-dispatch-hint">{note}</p>}
    {state.error ? <ErrorDetail className="step-dispatch-error" detail={state.detail}>{state.error}</ErrorDetail>
      : <p className="step-dispatch-saved" role="status">{state.saved ?? ''}</p>}
  </fieldset>;
}

function Dispatch({ client, step, refresh, models }: { client: DispatchClient; step: string; refresh: number; models?: DispatchModels }) {
  const { read, loading, reload } = useDispatchView(client, refresh);
  const view = read?.value;
  const row = view?.steps.find(item => item.id === step);
  if (!read) return <fieldset className="step-dispatch"><legend>下次派发设置</legend>
    <p className="step-dispatch-hint" role="status">正在读取派发设置…</p></fieldset>;
  if (read.error !== undefined) return <fieldset className="step-dispatch"><legend>下次派发设置</legend>
    <ErrorDetail className="step-dispatch-error" detail={read.error}>无法读取派发设置。</ErrorDetail>
    <Button size="small" className="step-dispatch-save" disabled={loading} onClick={reload}>重试</Button></fieldset>;
  if (!view || !row) return <fieldset className="step-dispatch"><legend>下次派发设置</legend>
    <p className="step-dispatch-hint">暂无派发设置</p></fieldset>;
  return <DispatchEditor key={`${client.key}:${step}`} row={row} posture={view.posture} models={models} reading={loading}
    save={client.save} onSaved={reload} />;
}

export function StepNavigation({ steps, selected, current, onSelect }: {
  steps: JobDetail['steps']; selected?: string; current?: string; onSelect: (name: string) => void;
}) {
  const columns = { '--step-columns': Math.min(Math.max(steps.length, 1), 6) } as CSSProperties;
  return <div className="step-nav" role="group" aria-label="工单步骤" style={columns}>
    {steps.map(({ name, status }) => <button type="button" key={name} aria-pressed={name === selected}
      aria-current={name === current ? 'step' : undefined} title={statusLabel(status)} onClick={() => onSelect(name)}>{stepLabel(name)}</button>)}
  </div>;
}

/**
 * One work item's execution steps: the step navigation and the selected step's progress — its next-dispatch settings,
 * recorded status, events, the current model and context usage, the owner's reply receipts and, given a
 * `transcript` source, the step agent's conversation. `shownStatus`: the work item's status its title already shows —
 * the current step's record does not say it again (UI-COPY R2); another step's, or a different one, it does.
 */
export function StepProgress({ detail, selected, onSelect, hiddenQuestionStep, dispatch, models, transcript, refresh = 0, variant,
  shownStatus, progressAbove = false }: {
  detail: JobDetail; selected?: string; onSelect: (name: string) => void; hiddenQuestionStep?: string;
  dispatch?: DispatchClient; models?: DispatchModels; transcript?: TranscriptSource; refresh?: number; variant: 'page' | 'pane';
  shownStatus?: string;
  /** The progress line is said above, beside the status (a phone's answer view, UI audit J-B1): no 「进度」 row here. */
  progressAbove?: boolean;
}) {
  const steps = workflowSteps(detail);
  const step = steps.find(item => item.name === selected) ?? steps.find(item => item.name === detail.currentStep) ?? steps[0];
  const Heading = variant === 'page' ? 'h3' : 'h4';
  const events = step ? (detail.events ?? []).filter(event => event.step === step.name) : [];
  const receipts = step ? (detail.replyReceipts ?? []).filter(receipt => receipt.step === step.name) : [];
  const current = step && step.name === detail.currentStep;
  const usage = current && detail.context ? contextLabel(detail.context) : undefined;
  const model = current ? detail.context?.stats?.model : undefined;
  return <div className="step-preview" data-variant={variant}>
    {steps.length > 0 && <StepNavigation steps={steps} selected={step?.name} current={detail.currentStep} onSelect={onSelect} />}
    {/* the region keeps the step's name for a screen reader; on screen the pressed step button names it (UI-COPY R2) */}
    {step ? <section className="step-progress" aria-label={`${stepLabel(step.name)}进度`}>
      {!progressAbove && <div className="step-progress-heading">
        <Heading>进度</Heading>
        <small>{stepsDoneText(detail)}</small>
      </div>}
      {dispatch && <Dispatch client={dispatch} step={step.name} refresh={refresh} models={models} />}
      <div className="step-record">
        <div className="step-record-header"><span>步骤记录</span>
          {!(current && shownStatus !== undefined && statusLabel(shownStatus) === statusLabel(step.status)) && <WorkStatus value={step.status} />}</div>
        {(model || usage) && <dl className="step-facts">
          {model && <div><dt>当前模型</dt><dd>{model}</dd></div>}
          {usage && <div><dt>上下文用量</dt><dd>{usage}</dd></div>}
        </dl>}
        {events.length ? <ol className="step-events" aria-label="步骤事件">
          {events.map(({ at, kind }, index) => <li key={`${at}:${kind}:${index}`}>
            <time dateTime={at} title={dateMinute(at)}>{clockTime.format(new Date(at))}</time>
            <span title={kind}>{eventLabels.get(kind) ?? kind}</span>
          </li>)}
        </ol> : <p className="step-empty">暂无步骤事件</p>}
        {receipts.length > 0 && <ul className="step-receipts" aria-label="答复回执">{receipts.map(({ askedAt, recordedAt, deliveredAt }) =>
          <li key={recordedAt}><strong>{deliveredAt ? '答复已投递' : '答复已记录，投递待确认'}</strong>
            <small>提问 <time dateTime={askedAt}>{clockTime.format(new Date(askedAt))}</time>
              {' · '}答复 <time dateTime={recordedAt}>{clockTime.format(new Date(recordedAt))}</time>
              {deliveredAt && <>{' · '}投递 <time dateTime={deliveredAt}>{clockTime.format(new Date(deliveredAt))}</time></>}</small>
          </li>)}</ul>}
      </div>
      {transcript && <StepTranscript key={`${transcript.key}:${step.name}`} source={transcript} step={step.name}
        startable={startable(step.status) && !endedStatus(detail.status)} />}
      {hiddenQuestionStep && <p className="step-question-note">待答问题位于 <button type="button"
        onClick={() => onSelect(hiddenQuestionStep)}>{stepLabel(hiddenQuestionStep)}</button> 步骤。</p>}
    </section> : <p className="step-empty">暂无执行步骤</p>}
  </div>;
}
