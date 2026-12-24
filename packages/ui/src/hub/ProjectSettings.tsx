import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { DEFAULT_WORKFLOW, errorText } from '@polyforge/contract';
import type { FilingRule, LaneEntry, LaneHeader, LaneStep, ProjectSettings, StepSettings } from '@polyforge/contract';
import { ChainField, chainText } from '../kit/model-chain.tsx';
import { Button, ConfirmDialog, ErrorDetail } from '../kit/ui/index.ts';
import { GroupField, InlineField, InlineSelect, InlineSwitch } from '../kit/settings/inline.tsx';
import { PageBody, SettingBlock, SettingRow, SettingsCard, SettingsSection } from '../kit/settings/layout.tsx';
import { AddRow, FoldRow, RemoveButton, RowForm } from '../kit/settings/rows.tsx';
import { Empty, failureDetail, ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import type { PageTab } from '../kit/settings/ui.tsx';
import { useUnsavedText } from '../kit/settings/unsaved.ts';
import type { SettingsViewProps } from '../kit/settings/types.ts';
import { hostJson } from '../kit/host-login.ts';
import { readProjectSettings, writeProjectSettings } from './projects-client.ts';
import type { ProjectSettingsRecord } from './projects-client.ts';

export const projectTabs = [
  { id: 'overview', label: '概况', sections: ['overview', 'butler'] },
  { id: 'workflows', label: '工作流', sections: ['workflows', 'models'] },
  { id: 'memory', label: '记忆', sections: ['memory'] },
  { id: 'members', label: '成员', sections: ['members'] },
] as const satisfies readonly PageTab<string>[];

export const PROJECT_READONLY_NOTE = '只读：需要维护者（maintainer）权限才能修改项目设置。';

type State = {
  loading: boolean;
  record?: ProjectSettingsRecord;
  error?: string;
  detail?: string;
  saving: boolean;
};

/** Reads and writes one project's AIHub settings under its revision; a 409 rereads and asks for a retry. They take turns:
 * each write changes the newest settings. `revision` counts the page's 「刷新」. */
export function useProjectSettings(profile: string, project: string, revision: number) {
  const [state, setState] = useState<State>({ loading: true, saving: false });
  const abort = useRef<AbortController>(undefined);
  const alive = useRef(true);
  const turn = useRef(Promise.resolve());
  const newest = useRef<ProjectSettingsRecord>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; abort.current?.abort(); };
  }, []);
  const read = useCallback(async (quiet = false) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    if (!quiet) setState(previous => ({ ...previous, loading: true, error: undefined, detail: undefined }));
    try {
      const record = await readProjectSettings(profile, project, controller.signal);
      if (controller.signal.aborted || !alive.current) return;
      newest.current = record;
      setState(previous => ({ ...previous, loading: false, record, error: undefined, detail: undefined }));
    } catch (failure) {
      if (controller.signal.aborted || !alive.current) return;
      setState(previous => ({ ...previous, loading: false, error: errorText(failure), detail: failureDetail(failure) || undefined }));
    }
  }, [profile, project]);
  const load = useCallback(() => {
    abort.current?.abort();
    turn.current = turn.current.then(() => read());
  }, [read]);
  useEffect(() => { load(); return () => abort.current?.abort(); }, [load, revision]);

  /** `clearing` writes settings nobody can read back without their unknown keys. */
  const save = useCallback((change: (settings: ProjectSettings) => ProjectSettings, clearing = false) => {
    const run = turn.current.then(async () => {
      const current = newest.current;
      const settings = clearing ? current?.problems?.rest : current?.settings;
      if (!current || !settings) throw new Error(current ? '项目设置有问题，修好后再改。' : '项目设置尚未读取。');
      setState(previous => ({ ...previous, saving: true }));
      try {
        const record = await writeProjectSettings(profile, project, { settings: change(settings), expected_rev: current.settings_rev });
        newest.current = record;
        if (alive.current) setState(previous => ({ ...previous, saving: false, record, error: undefined, detail: undefined }));
      } catch (failure) {
        const status = (failure as { status?: number }).status;
        if (status === 409) {
          if (alive.current) setState(previous => ({ ...previous, saving: false }));
          await read(true);
          throw new Error('项目设置已被他人修改，已重新读取，请重试。');
        }
        if (alive.current) setState(previous => ({ ...previous, saving: false, error: errorText(failure), detail: failureDetail(failure) || undefined }));
        throw failure;
      }
    });
    turn.current = run.catch(() => {});
    return run;
  }, [profile, project, read]);

  return { ...state, reload: load, save };
}

export type ProjectSettingsState = ReturnType<typeof useProjectSettings>;

/** Why this project's settings cannot be read, and the button that writes them back without the keys nobody knows. */
export function SettingsProblem({ problems: { unknown, invalid, rest }, state, canManage }: {
  problems: NonNullable<ProjectSettingsRecord['problems']>; state: ProjectSettingsState; canManage: boolean;
}) {
  const [error, setError] = useState<string>();
  async function clear() {
    setError(undefined);
    try { await state.save(settings => settings, true); } catch (failure) { setError(errorText(failure)); }
  }
  return <section className="pf-project-problem" aria-label="项目设置有问题">
    <p>{unknown.length > 0 && <>不认识的设置：{unknown.map((key, index) => <Fragment key={key}>{index > 0 && '、'}<code>{key}</code></Fragment>)}。</>}
      {invalid !== undefined && <>没有写或值不合法：<code>{invalid}</code>{unknown.length > 0 && '，改好它才能清掉不认识的'}。</>}修好之前，这个项目的工单不会开跑。</p>
    {canManage && rest && <Button size="small" disabled={state.saving} onClick={() => void clear()}>清掉</Button>}
    {error && <ErrorDetail className="pf-settings-error">{error}</ErrorDetail>}
  </section>;
}

function withoutEmpty<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined && item !== null && !(Array.isArray(item) && !item.length));
  return entries.length ? Object.fromEntries(entries) as T : undefined;
}

type WorkflowLane = { name: string; source: 'factory' | 'workspace'; header?: LaneHeader; error?: string };

/** The host's workflows, built-in and custom: one set for every project. */
function useWorkflowLanes() {
  const [state, setState] = useState<{ loading: boolean; lanes?: WorkflowLane[]; error?: string }>({ loading: true });
  const [readTick, setReadTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState(previous => ({ loading: true, lanes: previous.lanes, error: undefined }));
    hostJson('/api/lanes', { signal: controller.signal }).then(row => {
      if (controller.signal.aborted) return;
      const entries = Array.isArray(row.lanes) ? row.lanes as LaneEntry[] : [];
      const lanes = entries.filter(entry => entry.source === 'factory' || entry.source === 'workspace')
        .map(entry => ({ name: entry.name, source: entry.source as WorkflowLane['source'],
          ...(entry.header ? { header: entry.header } : {}), ...(entry.error ? { error: entry.error } : {}) }));
      setState({ loading: false, lanes });
    }, failure => {
      if (!controller.signal.aborted) setState({ loading: false, error: errorText(failure) });
    });
    return () => controller.abort();
  }, [readTick]);
  return { ...state, reload: () => setReadTick(value => value + 1) };
}

/*
 * A chain that follows the layer above until it is set on its own. The row shows the first model of that layer's chain
 * and where it comes from; 「单独设置」 copies the layer above, 「改回跟随主机」 deletes the key. The UI never writes an empty
 * chain: removing the last model follows again, while a stored empty chain says what it means and stays on its own.
 */
type FollowSource = { label: string; models?: readonly string[] };

function followText(source: FollowSource, catalogs: SettingsViewProps['harnessCatalogs']) {
  if (source.models === undefined) return `跟随${source.label}`;
  const first = source.models[0];
  return `跟随${source.label} · ${first ? chainText(first, catalogs) : 'Pi 默认模型'}`;
}

function FollowChain({ label, own, source, catalogs, editable, pending, addLabel, removeTitle, onWrite, onOpenConnections }: {
  label: string; own: readonly string[] | undefined; source: FollowSource; catalogs: SettingsViewProps['harnessCatalogs'];
  editable: boolean; pending?: boolean; addLabel: string; removeTitle: string;
  onWrite: (next: readonly string[] | undefined) => Promise<void>; onOpenConnections?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string>();
  const showChain = own !== undefined || expanded;
  async function separately() {
    setError(undefined);
    if (!source.models?.length) { setExpanded(true); return; }
    try { await onWrite([...source.models]); setExpanded(false); } catch (failure) { setError(errorText(failure)); }
  }
  async function follow() {
    setError(undefined);
    if (own === undefined) { setExpanded(false); return; }
    try { await onWrite(undefined); setExpanded(false); } catch (failure) { setError(errorText(failure)); }
  }
  const empty = own === undefined
    ? <p className="pf-set-value">还没选模型，现在仍跟随{source.label}。</p>
    : <p className="pf-set-value">没有模型：直接用 Pi 默认模型，不跟随{source.label}。</p>;
  return <>
    <SettingRow label={label} error={error}>
      {showChain
        ? editable && <button type="button" className="pf-set-link" disabled={pending} onClick={() => void follow()}>改回跟随{source.label}</button>
        : <>
          <span className="pf-set-value" data-follow>{followText(source, catalogs)}</span>
          {editable && <button type="button" className="pf-set-link" disabled={pending} onClick={() => void separately()}>单独设置</button>}
        </>}
    </SettingRow>
    {showChain && <SettingBlock className="pf-project-chain">
      <ChainField candidates={own ?? []} catalogs={catalogs} editable={editable} pending={pending}
        onSave={async next => {
          setError(undefined);
          try { await onWrite(next.length ? [...next] : undefined); setExpanded(false); }
          catch (failure) { setError(errorText(failure)); throw failure; }
        }}
        empty={empty}
        addLabel={addLabel} removeTitle={removeTitle} onOpenConnections={onOpenConnections} />
    </SettingBlock>}
  </>;
}

function paramProblem(value: string) {
  if (/[\r\n]/.test(value)) return '参数值须为单行字符串（不能含换行）。';
  if (new TextEncoder().encode(value).length > 256) return '参数值不能超过 256 字节。';
  return undefined;
}

/** The step shown: its chain (when it uses a session or has one), declared and stored params, skip and human merge. */
function StepCard({ id, stepDef, laneParams, step, canManage, catalogs, saving, hostModels, stepUsesSession, onChange, onOpenConnections }: {
  id: string; stepDef?: LaneStep; laneParams?: Record<string, string>; step: StepSettings; canManage: boolean;
  catalogs: SettingsViewProps['harnessCatalogs']; saving: boolean; hostModels?: readonly string[];
  stepUsesSession?: SettingsViewProps['stepUsesSession'];
  onChange: (change: (step: StepSettings) => StepSettings | undefined) => Promise<void>; onOpenConnections?: () => void;
}) {
  const change = (patch: Partial<StepSettings> | ((step: StepSettings) => Partial<StepSettings>)) => onChange(current => {
    const next: StepSettings = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
    for (const key of Object.keys(next) as (keyof StepSettings)[]) if (next[key] === undefined) delete next[key];
    return Object.keys(next).length ? next : undefined;
  });
  const [paramErrors, setParamErrors] = useState<Record<string, string>>({});
  const stored = step.params ?? {};
  const declared = laneParams ?? {};
  const names = [...Object.keys(declared), ...Object.keys(stored).filter(name => !Object.hasOwn(declared, name))];
  const clearParamError = (name: string) => setParamErrors(previous => {
    if (!(name in previous)) return previous;
    const next = { ...previous };
    delete next[name];
    return next;
  });
  const changeParam = (name: string, value: string) => change(({ params }) => {
    const next = { ...params };
    if (value === '') delete next[name]; else next[name] = value;
    return { params: Object.keys(next).length ? next : undefined };
  });
  const deleteParam = async (name: string) => {
    clearParamError(name);
    try { await changeParam(name, ''); }
    catch (failure) { setParamErrors(previous => ({ ...previous, [name]: errorText(failure) })); }
  };
  const showModels = Boolean(stepDef && stepUsesSession?.(stepDef)) || step.models !== undefined;
  const showHuman = stepDef?.run === 'tool:merge' || step.by !== undefined;
  return <div role="region" aria-label={`步骤 ${id}`} className="pf-project-step">
    {showModels ? <FollowChain label="模型" own={step.models} source={{ label: '主机', ...(hostModels !== undefined ? { models: hostModels } : {}) }}
      catalogs={catalogs} editable={canManage} pending={saving} addLabel="添加模型" removeTitle={`从步骤 ${id} 删除模型？`}
      onWrite={next => change({ models: next ? [...next] : undefined })} onOpenConnections={onOpenConnections} />
      : <SettingRow label="模型"><span className="pf-set-value">不用模型</span></SettingRow>}
    {names.map(name => {
      const laneDefault = Object.hasOwn(declared, name) ? declared[name] : undefined;
      const hasStored = Object.hasOwn(stored, name);
      const value = hasStored ? stored[name] ?? '' : '';
      return <SettingRow key={name} label={<code>{name}</code>} error={paramErrors[name]}>
        <InlineField label={name} layout="bare" value={value}
          placeholder={hasStored && value === '' ? '空值' : laneDefault ?? ''} trim={false} validate={paramProblem}
          onSave={canManage ? next => { clearParamError(name); return changeParam(name, next); } : undefined} />
        {canManage && hasStored && <button type="button" className="pf-set-link" disabled={saving}
          onClick={() => { void deleteParam(name); }}>删除</button>}
      </SettingRow>;
    })}
    {showHuman && <SettingRow label="人工合并">
      <InlineSwitch label="人工合并" layout="bare" checked={step.by === 'human'} disabled={!canManage}
        onChange={canManage ? (async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })) : undefined} />
    </SettingRow>}
    <SettingRow label="跳过">
      <InlineSwitch label="跳过" layout="bare" checked={Boolean(step.skip)} disabled={!canManage}
        onChange={canManage ? (async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })) : undefined} />
    </SettingRow>
  </div>;
}

function UnavailableRow({ lane, step, canManage, saving, onRemove }: {
  lane: string; step: string; canManage: boolean; saving: boolean; onRemove: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  const label = `${lane}/${step}`;
  return <li className="pf-projects-unavailable-row" aria-label={`本机不可用：${label}`}>
    <span>本机不可用：{label}</span>
    {canManage && <button type="button" className="pf-set-link" disabled={saving} onClick={() => setRemoving(true)}>删除</button>}
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除 ${label} 的项目覆盖？`}
      message={<p>删除后这个步骤使用主机或工作流的默认值。</p>}
      onConfirm={() => { void onRemove().then(() => setRemoving(false), () => undefined); }}
      onCancel={() => setRemoving(false)} />}
  </li>;
}

function WorkflowsTab({ state, canManage, catalogs, hostModels, initialWorkflow, renderLaneGraph, stepUsesSession, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  hostModels?: readonly string[];
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph'];
  stepUsesSession?: SettingsViewProps['stepUsesSession']; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const autoRun = <SettingRow label="就绪就开跑">
    <InlineSwitch label="就绪就开跑" layout="bare" checked={Boolean(settings.butler?.auto_run)} disabled={!canManage}
      onChange={canManage ? (async checked => { await saveButler(state, () => ({ auto_run: checked || undefined })); }) : undefined} />
  </SettingRow>;
  const workflows = settings.workflows ?? {};
  const read = useWorkflowLanes();
  const [selection, setSelection] = useState<{ lane?: string; step?: string }>({});
  const selectId = useId();
  if (read.error || !read.lanes) return <PageBody>
    <SettingsSection title="步骤">
      {read.error ? <ReadState error={read.error} what="工作流" onRetry={read.reload} />
        : <ReadState loading what="工作流" />}
    </SettingsSection>
    <SettingsSection>{autoRun}</SettingsSection>
  </PageBody>;

  const builtin = read.lanes.filter(row => row.source === 'factory');
  const locals = read.lanes.filter(row => row.source === 'workspace');
  const ordered = [...builtin, ...locals];
  const initial = initialWorkflow ? ordered.find(row => row.name === initialWorkflow) : undefined;
  const stored = settings.default_workflow;
  const chosen = ordered.find(row => row.name === selection.lane) ?? initial ?? ordered.find(row => row.name === (stored ?? DEFAULT_WORKFLOW)) ?? ordered[0];
  const steps = chosen?.header?.steps ?? [];
  const picked = selection.lane === chosen?.name && selection.step && steps.some(step => step.id === selection.step)
    ? selection.step : steps[0]?.id;
  const selectedIndex = steps.findIndex(step => step.id === picked);
  const pickedStep = steps.find(step => step.id === picked);

  const saveStep = (laneName: string, id: string, change: (step: StepSettings) => StepSettings | undefined) => state.save(settings => {
    const all = { ...settings.workflows };
    const entry = { ...(all[laneName] ?? {}) };
    const rows = { ...(entry.step ?? {}) };
    const next = change(rows[id] ?? {});
    if (next) rows[id] = next; else delete rows[id];
    if (Object.keys(rows).length) entry.step = rows; else delete entry.step;
    if (Object.keys(entry).length) all[laneName] = entry; else delete all[laneName];
    const nextSettings = { ...settings };
    if (Object.keys(all).length) nextSettings.workflows = all; else delete nextSettings.workflows;
    return nextSettings;
  });
  const unavailable: { lane: string; step: string }[] = [];
  for (const [laneName, workflow] of Object.entries(workflows)) {
    const lane = ordered.find(row => row.name === laneName);
    for (const id of Object.keys(workflow.step ?? {})) {
      if (!lane || (lane.header && !lane.header.steps.some(step => step.id === id))) unavailable.push({ lane: laneName, step: id });
    }
  }
  const missingInitial = initialWorkflow && !ordered.some(row => row.name === initialWorkflow) ? initialWorkflow : undefined;
  const selectable = ordered.filter(row => !row.error);
  const defaultOptions = [
    { value: '', label: `默认（内置 ${DEFAULT_WORKFLOW}）` },
    ...selectable.map(row => ({ value: row.name, label: `${row.name} · ${row.source === 'factory' ? '内置' : '本地'}` })),
    ...(stored && !selectable.some(row => row.name === stored)
      ? [{ value: stored, label: `${stored} · 本机不可用`, disabled: true }] : []),
  ];
  const saveDefaultWorkflow = async (value: string) => {
    await state.save(({ default_workflow: _, ...rest }) => value ? { ...rest, default_workflow: value } : rest);
    setSelection({ lane: value || DEFAULT_WORKFLOW });
  };
  return <PageBody>
    <SettingsSection id="workflows">
      <SettingRow label="默认工作流">
        <InlineSelect label="默认工作流" layout="bare" value={stored ?? ''} options={defaultOptions}
          onChange={canManage ? saveDefaultWorkflow : undefined} />
      </SettingRow>
      {autoRun}
    </SettingsSection>
    <SettingsSection title="步骤" actions={ordered.length > 0 && <select id={selectId} aria-label="看哪个工作流的步骤" className="pf-set-select"
      value={chosen?.name ?? ''} onChange={event => setSelection({ lane: event.target.value })}>
      {ordered.map(row => <option key={row.name} value={row.name}>{`${row.name} · ${row.source === 'factory' ? '内置' : '本地'}`}</option>)}
    </select>}>
      {missingInitial && <SettingBlock><p className="pf-set-value pf-projects-workflow-missing" role="status">{missingInitial} 本机不可用</p></SettingBlock>}
      {!chosen ? <SettingBlock><Empty>这台主机没有可用的工作流。</Empty></SettingBlock>
        : !chosen.header ? <SettingBlock><ErrorDetail className="pf-settings-error" role="alert">{chosen.error ?? '工作流不可读。'}</ErrorDetail></SettingBlock>
        : !pickedStep ? <SettingBlock><Empty>这个工作流没有步骤。</Empty></SettingBlock> : <>
          <SettingBlock>{renderLaneGraph?.({ steps, selected: selectedIndex, marked: steps.map(step => Boolean(workflows[chosen.name]?.step?.[step.id])),
            onSelect: index => setSelection({ lane: chosen.name, step: steps[index]?.id }) })}</SettingBlock>
          <StepCard key={`${chosen.name}/${picked}`} id={pickedStep.id}
            stepDef={pickedStep} laneParams={chosen.header.params} step={workflows[chosen.name]?.step?.[pickedStep.id] ?? {}}
            canManage={canManage} catalogs={catalogs} saving={state.saving} hostModels={hostModels} stepUsesSession={stepUsesSession}
            onChange={change => saveStep(chosen.name, pickedStep.id, change)} onOpenConnections={onOpenConnections} />
        </>}
      {unavailable.length > 0 && <SettingBlock><ul className="pf-projects-unavailable" aria-label="本机不可用的设置">
        {unavailable.map(({ lane, step }) => <UnavailableRow key={`${lane}/${step}`} lane={lane} step={step} canManage={canManage}
          saving={state.saving} onRemove={() => saveStep(lane, step, () => undefined)} />)}
      </ul></SettingBlock>}
    </SettingsSection>
  </PageBody>;
}

type RuleDraft = { lane: string; goal: string; count: string; min: string; every_minutes: string };
const positive = (text: string) => /^\d+$/.test(text.trim()) && Number(text.trim()) >= 1 && Number.isSafeInteger(Number(text.trim()));
const ruleDraft = (rule?: FilingRule): RuleDraft => ({
  lane: rule?.lane ?? '', goal: rule?.goal ?? '', count: rule ? rule.count.join('、') : '',
  min: rule ? String(rule.min) : '1', every_minutes: rule ? String(rule.every_minutes) : '60',
});
function ruleOf(draft: RuleDraft): FilingRule {
  return { lane: draft.lane.trim(), goal: draft.goal.trim(), count: [...new Set(draft.count.split(/[、,，\s]+/).filter(Boolean))],
    min: Number(draft.min.trim()), every_minutes: Number(draft.every_minutes.trim()) };
}

function ruleAt(rules: readonly FilingRule[], rule: FilingRule) {
  const at = rules.findIndex(row => JSON.stringify(row) === JSON.stringify(rule));
  if (at >= 0) return at;
  throw new Error('这条规则已被别处修改，请重试。');
}

const ruleFields = <>
  <GroupField name="goal" label="建什么票" validate={value => value.trim() ? undefined : '请填写建票目标。'} />
  <GroupField name="lane" label="工作流" mono validate={value => value.trim() ? undefined : '请填写工作流名称。'} />
  <GroupField name="every_minutes" label="几分钟查一次" inputMode="numeric" validate={value => positive(value) ? undefined : '须为正整数。'} />
  <GroupField name="count" label="数哪些类型的票" placeholder="bug、review" validate={value => value.split(/[、,，\s]+/).filter(Boolean).length ? undefined : '请至少填写一个类型。'} />
  <GroupField name="min" label="满几张才建" inputMode="numeric" validate={value => positive(value) ? undefined : '须为正整数。'} />
</>;

/** 「定时建票」: the rules the host files tickets by; a rule's name opens its form under it. */
function FilingRules({ state, canManage }: { state: ProjectSettingsState; canManage: boolean }) {
  const rules = state.record?.settings?.butler?.file ?? [];
  const save = (change: (rules: FilingRule[]) => FilingRule[]) => saveButler(state, ({ file }) => ({ file: change(file ?? []) }));
  const [open, setOpen] = useState<number>();
  const [removing, setRemoving] = useState<number>();
  // The rule's name takes the focus back before the form goes.
  const close = () => {
    document.querySelector<HTMLElement>('[data-tab="workflows"] .pf-fold-name[aria-expanded="true"]')?.focus();
    setOpen(undefined);
  };
  return <SettingsSection title="定时建票">
    {rules.map((rule, index) => {
      const facts = `${rule.lane} · 每 ${rule.every_minutes} 分钟 · 满 ${rule.min} 张 ${rule.count.join('、')}`;
      if (!canManage) return <SettingRow key={index} label={<>{rule.goal}<small>{facts}</small></>} />;
      return <FoldRow key={index} name={rule.goal} note={facts} open={open === index} onToggle={() => setOpen(open === index ? undefined : index)}
        control={<RemoveButton label={`删除规则 ${index + 1}`} disabled={state.saving} onClick={() => setRemoving(index)} />}>
        <RowForm<RuleDraft> label={`规则 ${index + 1}`} submit="保存" values={ruleDraft(rule)} onClose={close}
          onSave={async draft => { await save(rows => rows.with(ruleAt(rows, rule), ruleOf(draft))); close(); }}>{ruleFields}</RowForm>
      </FoldRow>;
    })}
    {!rules.length && !canManage && <SettingBlock><Empty>还没有规则</Empty></SettingBlock>}
    {canManage && <AddRow<RuleDraft> label="添加规则" disabled={state.saving} values={ruleDraft()} onSave={draft => save(rows => [...rows, ruleOf(draft)])}>{ruleFields}</AddRow>}
    {removing !== undefined && <ConfirmDialog danger busy={state.saving} confirmLabel="删除" title={`删除规则 ${removing + 1}？`}
      message={<p>主机不再按这条规则建票。</p>} onConfirm={() => { void save(rows => rows.toSpliced(ruleAt(rows, rules[removing]), 1)).then(() => setRemoving(undefined), () => undefined); }}
      onCancel={() => setRemoving(undefined)} />}
  </SettingsSection>;
}

/** The ticket butler: the models it runs on and its handbooks. */
function TicketButler({ state, canManage, catalogs, hostModels, profile, project, renderHandbook, onOpenConnections }: {
  profile: string; project: string; renderHandbook?: SettingsViewProps['renderHandbook'];
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  hostModels?: readonly string[]; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const butler = settings.butler ?? {};
  const [handbook, setHandbook] = useState<boolean>();
  return <SettingsSection title="票管家" id="butler">
    <FollowChain label="模型" own={butler.ticket?.models} source={{ label: '主机', ...(hostModels !== undefined ? { models: hostModels } : {}) }}
      catalogs={catalogs} editable={canManage} pending={state.saving} addLabel="添加模型" removeTitle="从票管家模型链删除模型？"
      onWrite={next => saveButler(state, () => ({ ticket: next ? { models: [...next] } : undefined }))} onOpenConnections={onOpenConnections} />
    {renderHandbook && <SettingRow label="手册">
      <Button size="small" aria-expanded={Boolean(handbook)} onClick={() => setHandbook(!handbook)}>{handbook ? '收起' : '修改'}</Button></SettingRow>}
    {/* Put away it stays: it may hold unsaved text. */}
    {handbook !== undefined && <div hidden={!handbook}>{renderHandbook?.({ cell: profile, project })}</div>}
  </SettingsSection>;
}

type Butler = NonNullable<ProjectSettings['butler']>;
const saveButler = (state: ProjectSettingsState, patch: (butler: Butler) => Partial<Butler>) =>
  state.save(settings => ({ ...settings, butler: withoutEmpty({ ...settings.butler, ...patch(settings.butler ?? {}) }) }));

const memoryLists = [['record', '记下来'], ['skip', '不记']] as const;

function MemoryTab({ state, canManage }: { state: ProjectSettingsState; canManage: boolean }) {
  const settings = state.record?.settings ?? {};
  const [draft, setDraft] = useState<{ record?: string; skip?: string }>({});
  const action = useSettingsAction();
  const stored = (key: 'record' | 'skip') => (settings.memory_policy?.[key] ?? []).join('\n');
  const lines = (value: string) => [...new Set(value.split('\n').map(row => row.trim()).filter(Boolean))];
  const unsaved = memoryLists.some(([key]) => draft[key] !== undefined && draft[key] !== stored(key));
  useUnsavedText(unsaved ? '记忆' : '');
  return <>
    {memoryLists.map(([key, label]) => <SettingsSection key={key} title={label}><SettingBlock>
      <textarea className="pf-inline-input pf-inline-mono pf-project-memory" aria-label={label} rows={6} placeholder={canManage ? '每行一个记忆类型' : '未设置'}
        readOnly={!canManage || action.pending} value={draft[key] ?? stored(key)}
        onChange={event => { const { value } = event.target; setDraft(previous => ({ ...previous, [key]: value })); }} />
    </SettingBlock></SettingsSection>)}
    {canManage && <div className="pf-settings-actions">
      <Button kind="primary" disabled={action.pending || !unsaved} onClick={() => void action.run('save', async () => {
        await state.save(({ memory_policy: policy, ...rest }) => ({ ...rest, memory_policy: withoutEmpty({ ...policy,
          ...(draft.record !== undefined && { record: lines(draft.record) }), ...(draft.skip !== undefined && { skip: lines(draft.skip) }) }) }));
        setDraft({});
      }, '已保存')}>保存</Button>
      {action.error ? <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>
        : action.done && <span className="pf-settings-muted" role="status">{action.done}</span>}
    </div>}
  </>;
}

/** What a project's 概况, 工作流 and 记忆 tabs show of its settings, sharing one read of the project's AIHub settings. */
export function ProjectSettingsTab({ tab, state, canManage, catalogs, profile, project, hostModels,
  initialWorkflow, renderHandbook, renderLaneGraph, stepUsesSession, onOpenConnections }: {
  renderHandbook?: SettingsViewProps['renderHandbook'];
  tab: 'overview' | 'workflows' | 'memory';
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  profile: string; project: string; hostModels?: readonly string[];
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph'];
  stepUsesSession?: SettingsViewProps['stepUsesSession']; onOpenConnections?: () => void;
}) {
  if (state.loading && !state.record) return <ReadState loading what="项目设置" />;
  if (state.error && !state.record) return <ReadState error={state.error} detail={state.detail} what="项目设置" onRetry={state.reload} />;
  if (state.record?.problems) return tab === 'overview' ? null : <Empty>先修好上面写的问题，才能看和改这一页。</Empty>;
  return <div className="pf-project-settings-tab" data-tab={tab}>
    {state.error && state.record && <ErrorDetail className="pf-settings-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {tab === 'workflows' && <><WorkflowsTab state={state} canManage={canManage} catalogs={catalogs} hostModels={hostModels}
      initialWorkflow={initialWorkflow}
      renderLaneGraph={renderLaneGraph} stepUsesSession={stepUsesSession} onOpenConnections={onOpenConnections} />
      <FilingRules state={state} canManage={canManage} /></>}
    {tab === 'overview' && <TicketButler profile={profile} project={project} renderHandbook={renderHandbook} state={state} canManage={canManage}
      catalogs={catalogs} hostModels={hostModels} onOpenConnections={onOpenConnections} />}
    {tab === 'memory' && <MemoryTab state={state} canManage={canManage} />}
  </div>;
}
