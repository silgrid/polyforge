import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DEFAULT_WORKFLOW, errorText } from '@polyforge/contract';
import type { FilingRule, LaneEntry, LaneHeader, LaneStep, ProjectSettings, StepSettings } from '@polyforge/contract';
import { ChainField, chainText } from '../kit/model-chain.tsx';
import { ConfirmDialog, ErrorDetail } from '../kit/ui/index.ts';
import { GroupField, InlineAdd, InlineField, InlineGroup, InlineStatus, useInlineGroup, useInstant } from '../kit/settings/inline.tsx';
import { PageBody, SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { Empty, failureDetail, ReadState } from '../kit/settings/ui.tsx';
import type { PageTab } from '../kit/settings/ui.tsx';
import type { SettingsViewProps } from '../kit/settings/types.ts';
import { hostJson } from '../kit/host-login.ts';
import { readProjectSettings, writeProjectSettings } from './projects-client.ts';
import type { ProjectSettingsRecord } from './projects-client.ts';

export const projectTabs = [
  { id: 'overview', label: '概况', sections: ['overview'] },
  { id: 'workflows', label: '工作流', sections: ['workflows', 'models'] },
  { id: 'butler', label: '管家', sections: ['butler'] },
  { id: 'memory', label: '记忆', sections: ['memory'] },
] as const satisfies readonly PageTab<string>[];
export type ProjectTab = typeof projectTabs[number]['id'];

export const PROJECT_READONLY_NOTE = '只读：需要维护者（maintainer）权限才能修改项目设置。';

type State = {
  loading: boolean;
  record?: ProjectSettingsRecord;
  error?: string;
  detail?: string;
  saving: boolean;
};

/** Reads and writes one project's AIHub settings under its revision; a 409 rereads and asks for a retry. */
export function useProjectSettings(profile: string, project: string) {
  const [state, setState] = useState<State>({ loading: true, saving: false });
  const abort = useRef<AbortController>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; abort.current?.abort(); };
  }, []);
  const load = useCallback(async (quiet = false) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    if (!quiet) setState(previous => ({ ...previous, loading: true, error: undefined, detail: undefined }));
    try {
      const record = await readProjectSettings(profile, project, controller.signal);
      if (alive.current && !controller.signal.aborted) setState(previous => ({ ...previous, loading: false, record, error: undefined, detail: undefined }));
    } catch (failure) {
      if (controller.signal.aborted || !alive.current) return;
      setState(previous => ({ ...previous, loading: false, error: errorText(failure), detail: failureDetail(failure) || undefined }));
    }
  }, [profile, project]);
  useEffect(() => { void load(); return () => abort.current?.abort(); }, [load]);

  const save = useCallback(async (next: ProjectSettings) => {
    const current = state.record;
    if (!current) throw new Error('项目设置尚未读取。');
    setState(previous => ({ ...previous, saving: true }));
    try {
      const record = await writeProjectSettings(profile, project, { settings: next, expected_rev: current.settings_rev });
      if (alive.current) setState(previous => ({ ...previous, saving: false, record, error: undefined, detail: undefined }));
    } catch (failure) {
      const status = (failure as { status?: number }).status;
      if (status === 409) {
        if (alive.current) setState(previous => ({ ...previous, saving: false }));
        await load(true);
        throw new Error('项目设置已被他人修改，已重新读取，请重试。');
      }
      if (alive.current) setState(previous => ({ ...previous, saving: false, error: errorText(failure), detail: failureDetail(failure) || undefined }));
      throw failure;
    }
  }, [profile, project, state.record, load]);

  return { ...state, reload: () => load(), save };
}

export type ProjectSettingsState = ReturnType<typeof useProjectSettings>;

function withoutEmpty<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined && item !== null && !(Array.isArray(item) && !item.length));
  return entries.length ? Object.fromEntries(entries) as T : undefined;
}

function lanesQuery(workspaces: SettingsViewProps['workspaces'], profile: string, project: string) {
  const found = workspaces?.workspaces.find(workspace => !workspace.disabled && workspace.bindings.some(binding =>
    binding.profile === profile && binding.projects.includes(project)));
  return found ? { workspace: found.path, profile, project } : undefined;
}

type WorkflowLane = { name: string; source: 'factory' | 'workspace'; header?: LaneHeader; error?: string };

/** The workspace's installed and local workflows for this project, read from the host's lane list. */
function useWorkflowLanes(workspaces: SettingsViewProps['workspaces'], profile: string, project: string) {
  const query = lanesQuery(workspaces, profile, project);
  const key = query ? JSON.stringify(query) : '';
  const [state, setState] = useState<{ loading: boolean; lanes?: WorkflowLane[]; error?: string }>({ loading: Boolean(query) });
  const [readTick, setReadTick] = useState(0);
  useEffect(() => {
    if (!query) { setState({ loading: false }); return; }
    const controller = new AbortController();
    setState(previous => ({ loading: true, lanes: previous.lanes, error: undefined }));
    const params = new URLSearchParams(query);
    hostJson(`/api/lanes?${params}`, { signal: controller.signal }).then(row => {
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
  }, [key, readTick]); // eslint-disable-line react-hooks/exhaustive-deps -- one read per workspace·project, again only on retry
  return { query, ...state, reload: () => setReadTick(value => value + 1) };
}

/*
 * A chain that follows the layer above until it is set on its own. The row shows the first model of that layer's chain
 * and where it comes from; 「单独设置」 copies the layer above, 「改回跟随」 deletes the key. The UI never writes an empty
 * chain: removing the last model follows again, while a stored empty chain says what it means and stays on its own.
 */
type FollowSource = { label: string; models?: readonly string[] };

function followText(source: FollowSource, catalogs: SettingsViewProps['harnessCatalogs']) {
  if (source.models === undefined) return `跟随${source.label}`;
  const first = source.models[0];
  return `跟随${source.label} · ${first ? chainText(first, catalogs) : 'Pi 默认模型'}`;
}

function FollowChain({ label, own, source, catalogs, editable, pending, emptyNote, addLabel, removeTitle, onWrite, onOpenConnections }: {
  label: string; own: readonly string[] | undefined; source: FollowSource; catalogs: SettingsViewProps['harnessCatalogs'];
  editable: boolean; pending?: boolean; emptyNote: string; addLabel: string; removeTitle: string;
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
    : <p className="pf-set-value">单独设置，没有模型。{emptyNote}</p>;
  return <>
    <SettingRow label={label} error={error}>
      {showChain
        ? editable && <button type="button" className="pf-set-link" disabled={pending} onClick={() => void follow()}>改回跟随</button>
        : <>
          <span className="pf-set-value" data-follow>{followText(source, catalogs)}</span>
          {editable && <button type="button" className="pf-set-link" disabled={pending} onClick={() => void separately()}>单独设置</button>}
        </>}
    </SettingRow>
    {showChain && <SettingBlock className="pf-project-chain">
      <ChainField candidates={own ?? []} catalogs={catalogs} editable={editable} pending={pending}
        onSave={async next => { await onWrite(next.length ? [...next] : undefined); setExpanded(false); }}
        empty={empty}
        addLabel={addLabel} removeTitle={removeTitle} onOpenConnections={onOpenConnections} />
    </SettingBlock>}
  </>;
}

/** A switch row whose label toggles it and whose help is described on the control. */
function SwitchRow({ label, checked, disabled, help, onChange }: {
  label: string; checked: boolean; disabled?: boolean; help?: string;
  onChange?: (next: boolean) => void | false | Promise<void | false>;
}) {
  const id = useId();
  const instant = useInstant(checked, onChange);
  return <SettingRow label={label} htmlFor={id} help={help} error={instant.error}>
    <span className="pf-inline-control pf-inline-instant">
      <input id={id} className="pf-settings-switch" type="checkbox" role="switch" checked={instant.value}
        disabled={disabled || !instant.enabled} onChange={event => instant.change(event.target.checked)} />
      <InlineStatus phase={instant.phase} />
    </span>
  </SettingRow>;
}

/** A select row with an id for its label and help, saving on change with rollback on refusal. */
function SelectRow({ label, value, options, disabled, help, onChange }: {
  label: string; value: string; options: readonly { value: string; label: string; disabled?: boolean }[];
  disabled?: boolean; help?: string; onChange?: (next: string) => void | false | Promise<void | false>;
}) {
  const id = useId();
  const instant = useInstant(value, onChange);
  const known = options.some(option => option.value === instant.value);
  return <SettingRow label={label} htmlFor={id} help={help} error={instant.error}>
    <select id={id} className="pf-set-select pf-projects-workflow-select" value={known ? instant.value : ''}
      disabled={disabled || !instant.enabled} onChange={event => instant.change(event.target.value)}>
      {!known && <option value="" disabled>{instant.value || '未配置'}</option>}
      {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </select>
  </SettingRow>;
}

function paramProblem(value: string) {
  if (/[\r\n]/.test(value)) return '参数值须为单行字符串（不能含换行）。';
  if (new TextEncoder().encode(value).length > 256) return '参数值不能超过 256 字节。';
  return undefined;
}

/** One step's settings: chain (when it uses a session or has one), declared and stored params, skip and human merge. */
function StepCard({ id, stepDef, laneParams, step, canManage, catalogs, saving, hostModels, stepUsesSession, onChange, onOpenConnections }: {
  id: string; stepDef?: LaneStep; laneParams?: Record<string, string>; step: StepSettings; canManage: boolean;
  catalogs: SettingsViewProps['harnessCatalogs']; saving: boolean; hostModels?: readonly string[];
  stepUsesSession?: SettingsViewProps['stepUsesSession'];
  onChange: (next: StepSettings | undefined) => Promise<void>; onOpenConnections?: () => void;
}) {
  const change = async (patch: Partial<StepSettings>) => {
    const next: StepSettings = { ...step, ...patch };
    for (const key of Object.keys(next) as (keyof StepSettings)[]) if (next[key] === undefined) delete next[key];
    await onChange(Object.keys(next).length ? next : undefined);
  };
  const stored = step.params ?? {};
  const declared = laneParams ?? {};
  const names = [...Object.keys(declared), ...Object.keys(stored).filter(name => !Object.hasOwn(declared, name))];
  const changeParam = async (name: string, value: string) => {
    const next = { ...stored };
    if (value === '') delete next[name]; else next[name] = value;
    await change({ params: Object.keys(next).length ? next : undefined });
  };
  const showModels = Boolean(stepDef && stepUsesSession?.(stepDef)) || step.models !== undefined;
  const showHuman = stepDef?.run === 'tool:merge' || step.by !== undefined;
  return <SettingsSection title={`步骤 ${id}`} className="pf-project-step">
    {showModels && <FollowChain label="模型" own={step.models} source={{ label: '主机默认链', ...(hostModels !== undefined ? { models: hostModels } : {}) }}
      catalogs={catalogs} editable={canManage} pending={saving}
      emptyNote="不会回退到主机默认链，步骤会直接使用 Pi 默认模型。"
      addLabel="添加步骤模型" removeTitle={`从步骤 ${id} 删除模型？`}
      onWrite={next => change({ models: next ? [...next] : undefined })} onOpenConnections={onOpenConnections} />}
    {names.map(name => {
      const laneDefault = Object.hasOwn(declared, name) ? declared[name] : undefined;
      const hasStored = Object.hasOwn(stored, name);
      const value = hasStored ? stored[name] ?? '' : '';
      return <SettingRow key={name} label={<code>{name}</code>}>
        <InlineField label={name} layout="bare" value={value}
          placeholder={hasStored && value === '' ? '空值' : laneDefault ?? ''} trim={false} validate={paramProblem}
          onSave={canManage ? next => changeParam(name, next) : undefined} />
        {canManage && hasStored && <button type="button" className="pf-set-link" disabled={saving}
          onClick={() => { void changeParam(name, '').catch(() => undefined); }}>删除</button>}
      </SettingRow>;
    })}
    <SwitchRow label="跳过这一步" checked={Boolean(step.skip)} disabled={!canManage}
      onChange={canManage ? (async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })) : undefined} />
    {showHuman && <SwitchRow label="人工合并" help="与「跳过这一步」不能同时开；开启一个会关闭另一个。"
      checked={step.by === 'human'} disabled={!canManage}
      onChange={canManage ? (async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })) : undefined} />}
  </SettingsSection>;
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

function WorkflowsTab({ state, canManage, catalogs, hostModels, workspaces, workspacesRead, profile, project, initialWorkflow, renderLaneGraph, stepUsesSession, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  hostModels?: readonly string[]; workspaces: SettingsViewProps['workspaces']; workspacesRead?: SettingsViewProps['workspacesRead'];
  profile: string; project: string;
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph'];
  stepUsesSession?: SettingsViewProps['stepUsesSession']; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const workflows = settings.workflows ?? {};
  const read = useWorkflowLanes(workspaces, profile, project);
  const [selection, setSelection] = useState<{ lane?: string; step?: string }>({});
  const selectId = useId();
  if (!workspaces || !read.query || read.error || !read.lanes) return <PageBody>
    <SettingsSection title="步骤">
      {!workspaces ? (workspacesRead
        ? <ReadState loading={workspacesRead.loading} error={workspacesRead.error && '无法读取工作空间。'}
          detail={workspacesRead.error} what="工作空间" />
        : <ReadState loading what="工作空间" />)
        : !read.query ? <Empty>项目还没有绑定这台主机的工作空间。</Empty>
        : read.error ? <ReadState error={read.error} what="工作流" onRetry={read.reload} />
        : <ReadState loading what="工作流" />}
    </SettingsSection>
  </PageBody>;

  const builtin = read.lanes.filter(row => row.source === 'factory');
  const locals = read.lanes.filter(row => row.source === 'workspace');
  const ordered = [...builtin, ...locals];
  const initial = initialWorkflow ? ordered.find(row => row.name === initialWorkflow) : undefined;
  const chosen = ordered.find(row => row.name === selection.lane) ?? initial ?? ordered[0];
  const steps = chosen?.header?.steps ?? [];
  const picked = selection.lane === chosen?.name && selection.step && steps.some(step => step.id === selection.step)
    ? selection.step : steps[0]?.id;
  const selectedIndex = steps.findIndex(step => step.id === picked);
  const pickedStep = steps.find(step => step.id === picked);

  const saveStep = (laneName: string, id: string, next: StepSettings | undefined) => {
    const all = { ...workflows };
    const entry = { ...(all[laneName] ?? {}) };
    const rows = { ...(entry.step ?? {}) };
    if (next) rows[id] = next; else delete rows[id];
    if (Object.keys(rows).length) entry.step = rows; else delete entry.step;
    if (Object.keys(entry).length) all[laneName] = entry; else delete all[laneName];
    const nextSettings = { ...settings };
    if (Object.keys(all).length) nextSettings.workflows = all; else delete nextSettings.workflows;
    return state.save(nextSettings);
  };
  const unavailable: { lane: string; step: string }[] = [];
  for (const [laneName, workflow] of Object.entries(workflows)) {
    const lane = ordered.find(row => row.name === laneName);
    for (const id of Object.keys(workflow.step ?? {})) {
      if (!lane || (lane.header && !lane.header.steps.some(step => step.id === id))) unavailable.push({ lane: laneName, step: id });
    }
  }
  const missingInitial = initialWorkflow && !ordered.some(row => row.name === initialWorkflow) ? initialWorkflow : undefined;
  const stored = settings.default_workflow;
  const selectable = ordered.filter(row => !row.error);
  const defaultOptions = [
    { value: '', label: `默认（内置 ${DEFAULT_WORKFLOW}）` },
    ...selectable.map(row => ({ value: row.name, label: `${row.name} · ${row.source === 'factory' ? '已安装' : '本地'}` })),
    ...(stored && !selectable.some(row => row.name === stored)
      ? [{ value: stored, label: `${stored} · 本机不可用`, disabled: true }] : []),
  ];
  const saveDefaultWorkflow = (value: string) => {
    const next = { ...settings };
    if (value) next.default_workflow = value; else delete next.default_workflow;
    return state.save(next);
  };
  return <PageBody>
    <SettingsSection title="工单执行工作流" id="workflows">
      <SelectRow label="工单执行工作流" value={stored ?? ''} options={defaultOptions}
        disabled={!canManage} help="没指定工作流的工单用它。" onChange={canManage ? saveDefaultWorkflow : undefined} />
    </SettingsSection>
    <SettingsSection title="步骤">
      {missingInitial && <SettingBlock><p className="pf-set-value pf-projects-workflow-missing" role="status">{missingInitial} 本机不可用</p></SettingBlock>}
      {ordered.length === 0 ? <SettingBlock><Empty>这台主机没有可用的工作流。</Empty></SettingBlock> : <>
        <SettingRow label="配置步骤的工作流" htmlFor={selectId}>
          <select id={selectId} className="pf-set-select pf-projects-workflow-select" value={chosen?.name ?? ''}
            onChange={event => {
              const name = event.target.value;
              const next = ordered.find(row => row.name === name);
              setSelection({ lane: name, step: next?.header?.steps[0]?.id });
            }}>
            <optgroup label="工作流">
              {ordered.map(row => <option key={row.name} value={row.name}>
                {`${row.name} · ${row.source === 'factory' ? '已安装' : '本地'}`}</option>)}
            </optgroup>
          </select>
        </SettingRow>
        {chosen && !chosen.header
          ? <SettingBlock><ErrorDetail className="pf-settings-error" role="alert">{chosen.error ?? '工作流不可读。'}</ErrorDetail></SettingBlock>
          : chosen && (steps.length === 0 ? <SettingBlock><Empty>这个工作流没有步骤。</Empty></SettingBlock> : <SettingBlock className="pf-project-graph">
            {renderLaneGraph
              ? renderLaneGraph({ steps, selected: selectedIndex >= 0 ? selectedIndex : undefined,
                onSelect: index => { const step = steps[index]; if (step) setSelection({ lane: chosen.name, step: step.id }); } })
              : <Empty>当前页面没有提供流程图组件。</Empty>}
          </SettingBlock>)}
      </>}
      {unavailable.length > 0 && <SettingBlock><ul className="pf-projects-unavailable" aria-label="本机不可用的设置">
        {unavailable.map(({ lane, step }) => <UnavailableRow key={`${lane}/${step}`} lane={lane} step={step} canManage={canManage}
          saving={state.saving} onRemove={() => saveStep(lane, step, undefined)} />)}
      </ul></SettingBlock>}
    </SettingsSection>
    {chosen && chosen.header && steps.length > 0 && pickedStep && <StepCard key={`${chosen.name}/${picked}`} id={pickedStep.id}
      stepDef={pickedStep} laneParams={chosen.header.params} step={workflows[chosen.name]?.step?.[pickedStep.id] ?? {}}
      canManage={canManage} catalogs={catalogs} saving={state.saving} hostModels={hostModels} stepUsesSession={stepUsesSession}
      onChange={next => saveStep(chosen.name, pickedStep.id, next)} onOpenConnections={onOpenConnections} />}
  </PageBody>;
}

type RuleDraft = { lane: string; goal: string; count: string; min: string; every_minutes: string };
const positive = (text: string) => /^\d+$/.test(text.trim()) && Number(text.trim()) >= 1 && Number.isSafeInteger(Number(text.trim()));
const ruleDraft = (rule?: FilingRule): RuleDraft => ({
  lane: rule?.lane ?? '', goal: rule?.goal ?? '', count: rule ? rule.count.join('、') : '',
  min: rule ? String(rule.min) : '1', every_minutes: rule ? String(rule.every_minutes) : '60',
});
function ruleProblem(draft: RuleDraft) {
  if (!draft.lane.trim()) return '请填写车道名称。';
  if (!draft.goal.trim()) return '请填写建票目标。';
  if (!draft.count.split(/[、,，\s]+/).filter(Boolean).length) return '请至少填写一个计数类型。';
  if (!positive(draft.min)) return '最少工单数须为正整数。';
  if (!positive(draft.every_minutes)) return '检查间隔须为正整数分钟。';
}
function ruleOf(draft: RuleDraft): FilingRule {
  return { lane: draft.lane.trim(), goal: draft.goal.trim(), count: [...new Set(draft.count.split(/[、,，\s]+/).filter(Boolean))],
    min: Number(draft.min.trim()), every_minutes: Number(draft.every_minutes.trim()) };
}

function RuleFields() {
  const { draft } = useInlineGroup<RuleDraft>();
  return <>
    <GroupField name="lane" label="车道" mono placeholder="例如 develop" validate={value => value.trim() ? undefined : '请填写车道名称。'} />
    <GroupField name="goal" label="建票目标" placeholder="要建的工单要达到什么" validate={value => value.trim() ? undefined : '请填写建票目标。'} />
    <GroupField name="count" label="计数类型" placeholder="用顿号或逗号分隔，例如 bug、review" validate={value => value.split(/[、,，\s]+/).filter(Boolean).length ? undefined : '请至少填写一个计数类型。'} />
    <GroupField name="min" label="最少工单数" inputMode="numeric" validate={value => positive(value) ? undefined : '须为正整数。'} />
    <GroupField name="every_minutes" label="检查间隔（分钟）" inputMode="numeric" validate={value => positive(value) ? undefined : '须为正整数分钟。'} />
    {ruleProblem(draft) && <p className="pf-settings-muted">{ruleProblem(draft)}</p>}
  </>;
}

function RuleEditor({ index, rule, canManage, saving, onSave, onRemove }: {
  index: number; rule: FilingRule; canManage: boolean; saving: boolean;
  onSave: (next: FilingRule) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  return <section className="pf-project-rule" aria-label={`建票规则 ${index + 1}`}>
    <InlineGroup<RuleDraft> label={`建票规则 ${index + 1}`} values={ruleDraft(rule)} layout="stack"
      onSave={canManage ? (async draft => {
        const problem = ruleProblem(draft);
        if (problem) throw new Error(problem);
        await onSave(ruleOf(draft));
      }) : undefined}>
      {canManage ? <RuleFields /> : <>
        <p>车道：<code>{rule.lane}</code></p>
        <p>目标：{rule.goal}</p>
        <p>计数类型：{rule.count.join('、')}</p>
        <p>最少 {rule.min} 张，每 {rule.every_minutes} 分钟检查一次。</p>
      </>}
    </InlineGroup>
    {canManage && <button type="button" className="pf-set-link" disabled={saving} onClick={() => setRemoving(true)}>删除规则</button>}
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除建票规则 ${index + 1}？`}
      message={<p>删除后管家不再按这条规则建票。</p>} onConfirm={() => { void onRemove().then(() => setRemoving(false), () => undefined); }}
      onCancel={() => setRemoving(false)} />}
  </section>;
}

function ButlerTab({ state, canManage, catalogs, hostModels, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  hostModels?: readonly string[]; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const butler = settings.butler ?? {};
  const rules = butler.file ?? [];
  const projectChain = butler.project?.models;
  const ticketChain = butler.ticket?.models;
  const save = (patch: Partial<NonNullable<ProjectSettings['butler']>>) => {
    const next = withoutEmpty({ ...butler, ...patch });
    return state.save({ ...settings, butler: next });
  };
  const hostSource: FollowSource = { label: '主机默认链', ...(hostModels !== undefined ? { models: hostModels } : {}) };
  const ticketSource: FollowSource = projectChain !== undefined ? { label: '项目管家链', models: projectChain } : hostSource;
  return <PageBody>
    <SettingsSection title="项目管家">
      <SwitchRow label="就绪工单自动开跑" help="有就绪工单时，管家自动启动它们。"
        checked={Boolean(butler.auto_run)} disabled={!canManage}
        onChange={canManage ? (async checked => { await save({ auto_run: checked || undefined }); }) : undefined} />
      <FollowChain label="模型" own={projectChain} source={hostSource} catalogs={catalogs} editable={canManage} pending={state.saving}
        emptyNote="不会回退到主机默认链，管家会直接使用 Pi 默认模型。"
        addLabel="添加项目管家模型" removeTitle="从项目管家模型链删除模型？"
        onWrite={next => save({ project: next ? { models: [...next] } : undefined })} onOpenConnections={onOpenConnections} />
    </SettingsSection>
    <SettingsSection title="票管家">
      <FollowChain label="模型" own={ticketChain} source={ticketSource} catalogs={catalogs} editable={canManage} pending={state.saving}
        emptyNote="不会回退到项目管家链，票管家会直接使用 Pi 默认模型。"
        addLabel="添加票管家模型" removeTitle="从票管家模型链删除模型？"
        onWrite={next => save({ ticket: next ? { models: [...next] } : undefined })} onOpenConnections={onOpenConnections} />
    </SettingsSection>
    <SettingsSection title="建票规则" help="管家按这些规则把发现建成工单。Enter 保存一条规则。">
      {rules.map((rule, index) => <SettingBlock key={index}>
        <RuleEditor index={index} rule={rule} canManage={canManage} saving={state.saving}
          onSave={async next => { await save({ file: rules.map((row, at) => at === index ? next : row) }); }}
          onRemove={async () => { await save({ file: rules.filter((_, at) => at !== index) }); }} />
      </SettingBlock>)}
      {!rules.length && <SettingBlock><Empty>暂无建票规则</Empty></SettingBlock>}
      {canManage && <SettingBlock><InlineAdd<RuleDraft> label="添加建票规则" groupLabel="添加建票规则" values={ruleDraft()}
        validate={draft => ruleProblem(draft)} disabled={state.saving}
        onSave={draft => save({ file: [...rules, ruleOf(draft)] })}>
        <RuleFields />
      </InlineAdd></SettingBlock>}
    </SettingsSection>
  </PageBody>;
}

function MemoryList({ label, values, canManage, onSave }: {
  label: string; values: readonly string[] | undefined; canManage: boolean; onSave: (next: string[] | undefined) => Promise<void>;
}) {
  return <InlineField label={label} layout="stack" value={(values ?? []).join('\n')} multiline
    placeholder="每行一个记忆类型" onSave={canManage ? (async text => {
      const lines = text.split('\n').map(row => row.trim()).filter(Boolean);
      await onSave(lines.length ? [...new Set(lines)] : undefined);
    }) : undefined} />;
}

function MemoryTab({ state, canManage }: { state: ProjectSettingsState; canManage: boolean }) {
  const settings = state.record?.settings ?? {};
  const policy = settings.memory_policy ?? {};
  const save = (patch: Partial<NonNullable<ProjectSettings['memory_policy']>>) => {
    const next = withoutEmpty({ ...policy, ...patch });
    return state.save({ ...settings, memory_policy: next });
  };
  return <PageBody>
    <SettingsSection title="记忆" help="管家与步骤记录或跳过这些记忆类型；每行一个。">
      <SettingBlock><MemoryList label="记忆记录" values={policy.record} canManage={canManage} onSave={record => save({ record })} /></SettingBlock>
      <SettingBlock><MemoryList label="记忆跳过" values={policy.skip} canManage={canManage} onSave={skip => save({ skip })} /></SettingBlock>
    </SettingsSection>
  </PageBody>;
}

/** The four project settings tabs, sharing one read of the project's AIHub settings. */
export function ProjectSettingsTab({ tab, state, canManage, catalogs, workspaces, workspacesRead, profile, project, hostModels,
  initialWorkflow, renderLaneGraph, stepUsesSession, onOpenConnections }: {
  tab: Exclude<ProjectTab, 'overview'>;
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  workspaces: SettingsViewProps['workspaces']; workspacesRead?: SettingsViewProps['workspacesRead'];
  profile: string; project: string; hostModels?: readonly string[];
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph'];
  stepUsesSession?: SettingsViewProps['stepUsesSession']; onOpenConnections?: () => void;
}) {
  if (state.loading && !state.record) return <ReadState loading what="项目设置" />;
  if (state.error && !state.record) return <ReadState error={state.error} detail={state.detail} what="项目设置" onRetry={state.reload} />;
  return <div className="pf-project-settings-tab" data-tab={tab}>
    {state.error && state.record && <ErrorDetail className="pf-settings-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {tab === 'workflows' && <WorkflowsTab state={state} canManage={canManage} catalogs={catalogs} hostModels={hostModels}
      workspaces={workspaces} workspacesRead={workspacesRead} profile={profile} project={project} initialWorkflow={initialWorkflow}
      renderLaneGraph={renderLaneGraph} stepUsesSession={stepUsesSession} onOpenConnections={onOpenConnections} />}
    {tab === 'butler' && <ButlerTab state={state} canManage={canManage} catalogs={catalogs} hostModels={hostModels} onOpenConnections={onOpenConnections} />}
    {tab === 'memory' && <MemoryTab state={state} canManage={canManage} />}
  </div>;
}
