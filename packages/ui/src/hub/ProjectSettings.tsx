import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DEFAULT_WORKFLOW, errorText } from '@polyforge/contract';
import type { FilingRule, LaneEntry, LaneHeader, ProjectSettings, StepSettings } from '@polyforge/contract';
import { ChainField, chainText } from '../kit/model-chain.tsx';
import { ConfirmDialog, ErrorDetail } from '../kit/ui/index.ts';
import { GroupField, InlineAdd, InlineField, InlineGroup, InlineSelect, InlineSwitch, useInlineGroup } from '../kit/settings/inline.tsx';
import { Empty, failureDetail, Help, ReadState, Section } from '../kit/settings/ui.tsx';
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

function chainHelp(readOnly: boolean) {
  return readOnly ? <Help>只读：需要维护者（maintainer）权限才能修改项目设置。</Help> : null;
}

/**
 * What an empty chain editor says when the chain is unset: 项目默认模型 → 主机默认链, then `none` (a complete clause).
 * `own` names a chain that falls back before the project default (票管家).
 */
function emptyChainNote(settings: ProjectSettings, hostModels: readonly string[] | undefined,
  catalogs: SettingsViewProps['harnessCatalogs'], none: string, own?: { label: string; models: readonly string[] }) {
  const named = (models: readonly string[]) => models.map(candidate => chainText(candidate, catalogs)).join(' → ');
  if (own?.models.length) return `未配置；留空时回退到 ${own.label}（${named(own.models)}）。`;
  if (settings.models?.length) return `未配置；留空时回退到 项目默认模型（${named(settings.models)}）。`;
  if (hostModels?.length) return `未配置；留空时回退到 主机默认链（${named(hostModels)}）。`;
  return `未配置；${none}。`;
}

/** 项目默认模型: the project's default chain for steps, with the shared chain editor. */
function ProjectModelsSection({ state, canManage, catalogs, hub, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const save = (patch: Partial<ProjectSettings>) => state.save({ ...settings, ...patch });
  return <Section title="项目默认模型" scope={{ aihub: hub }}>
    <Help>步骤没指定模型时，按顺序试这里的模型。</Help>
    <ChainField candidates={settings.models ?? []} catalogs={catalogs} editable={canManage} pending={state.saving}
      onSave={next => save({ models: next.length ? [...next] : undefined })} empty={<Empty>未配置。</Empty>}
      addLabel="添加模型" onOpenConnections={onOpenConnections} removeTitle="从项目默认模型删除模型？" />
  </Section>;
}

/** 后台任务模型: background tasks (e.g. auto analysis) use this chain; still saved as task.models. */
function TaskModelsSection({ state, canManage, catalogs, hub, hostModels, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string;
  hostModels?: readonly string[]; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const save = (patch: Partial<ProjectSettings>) => state.save({ ...settings, ...patch });
  const empty = emptyChainNote(settings, hostModels, catalogs, '都没配置时后台任务不能运行');
  return <Section title="后台任务模型" scope={{ aihub: hub }}>
    <Help>后台任务（例如自动分析）按顺序使用的模型；不能选 Antigravity。没设时回退到项目默认模型、主机默认链；都没配置时不能运行。</Help>
    <ChainField candidates={settings.task?.models ?? []} catalogs={catalogs} editable={canManage} pending={state.saving}
      accept={candidate => !candidate.startsWith('antigravity:')}
      onSave={next => save({ task: next.length ? { models: [...next] } : undefined })} empty={<Empty>{empty}</Empty>}
      addLabel="添加后台任务模型" onOpenConnections={onOpenConnections} removeTitle="从后台任务模型删除模型？" />
  </Section>;
}

function ParamsField({ params, onSave }: {
  params: Record<string, string> | undefined; onSave?: (next: Record<string, string> | undefined) => Promise<void>;
}) {
  return <InlineField label="步骤参数（JSON 对象）" value={params ? JSON.stringify(params, null, 2) : ''} multiline mono
    placeholder="{}" layout="stack" onSave={onSave && (async text => {
      const trimmed = text.trim();
      if (!trimmed) { await onSave(undefined); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { throw new Error('请输入有效的 JSON 对象。'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('步骤参数须为 JSON 对象。');
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || /[\r\n]/.test(value)) {
          throw new Error('参数名须为小写字母开头，值为单行字符串。');
        }
        next[key] = value;
      }
      await onSave(Object.keys(next).length ? next : undefined);
    })} />;
}

/** One step's settings: chain, params, skip and human merge. */
function StepCard({ id, step, canManage, catalogs, saving, fallback, onChange, onOpenConnections }: {
  id: string; step: StepSettings; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; saving: boolean; fallback: string;
  onChange: (next: StepSettings | undefined) => Promise<void>; onOpenConnections?: () => void;
}) {
  const change = async (patch: Partial<StepSettings>) => {
    const next: StepSettings = { ...step, ...patch };
    for (const key of Object.keys(next) as (keyof StepSettings)[]) if (next[key] === undefined) delete next[key];
    await onChange(Object.keys(next).length ? next : undefined);
  };
  return <section className="pf-settings-card pf-project-step" aria-label={`步骤 ${id}`}>
    <h4>{id}</h4>
    <Help>{canManage ? '步骤模型覆盖项目默认模型。' : '只读：需要维护者（maintainer）权限才能修改项目设置。'}</Help>
    <ChainField candidates={step.models ?? []} catalogs={catalogs} editable={canManage} pending={saving}
      onSave={next => change({ models: next.length ? [...next] : undefined })} empty={<Empty>{fallback}</Empty>}
      addLabel="添加步骤模型" onOpenConnections={onOpenConnections} removeTitle={`从步骤 ${id} 删除模型？`} />
    <ParamsField params={step.params}
      onSave={canManage ? next => change({ params: next }) : undefined} />
    <InlineSwitch label="跳过" checked={Boolean(step.skip)} disabled={!canManage}
      onChange={canManage ? (async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })) : undefined} />
    <InlineSwitch label="人工合并" checked={step.by === 'human'} disabled={!canManage}
      onChange={canManage ? (async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })) : undefined} />
  </section>;
}

function UnavailableRow({ lane, step, canManage, saving, onRemove }: {
  lane: string; step: string; canManage: boolean; saving: boolean; onRemove: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  const label = `${lane}/${step}`;
  return <li className="pf-projects-unavailable-row" aria-label={`本机不可用：${label}`}>
    <span>本机不可用：{label}</span>
    {canManage && <button type="button" className="pf-settings-jump" disabled={saving} onClick={() => setRemoving(true)}>删除</button>}
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除 ${label} 的项目覆盖？`}
      message={<p>删除后这个步骤使用项目或工作流的默认值。</p>}
      onConfirm={() => { void onRemove().then(() => setRemoving(false), () => undefined); }}
      onCancel={() => setRemoving(false)} />}
  </li>;
}

function WorkflowsTab({ state, canManage, catalogs, hub, hostModels, workspaces, workspacesRead, profile, project, initialWorkflow, renderLaneGraph, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string;
  hostModels?: readonly string[]; workspaces: SettingsViewProps['workspaces']; workspacesRead?: SettingsViewProps['workspacesRead'];
  profile: string; project: string;
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph']; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const workflows = settings.workflows ?? {};
  const read = useWorkflowLanes(workspaces, profile, project);
  const [selection, setSelection] = useState<{ lane?: string; step?: string }>({});
  const selectId = useId();
  const projectModels = <ProjectModelsSection state={state} canManage={canManage} catalogs={catalogs} hub={hub} onOpenConnections={onOpenConnections} />;
  const taskModels = <TaskModelsSection state={state} canManage={canManage} catalogs={catalogs} hub={hub} hostModels={hostModels} onOpenConnections={onOpenConnections} />;
  const stepFallback = emptyChainNote(settings, hostModels, catalogs, '都没配置时步骤用 Pi 默认模型');
  if (!workspaces || !read.query || read.error || !read.lanes) return <>
    {chainHelp(!canManage)}
    {!workspaces ? (workspacesRead
      ? <ReadState loading={workspacesRead.loading} error={workspacesRead.error && '无法读取工作空间。'}
        detail={workspacesRead.error} what="工作空间" />
      : <ReadState loading what="工作空间" />)
      : !read.query ? <Empty>项目还没有绑定这台主机的工作空间。</Empty>
      : read.error ? <ReadState error={read.error} what="工作流" onRetry={read.reload} />
      : <ReadState loading what="工作流" />}
    {projectModels}
    {taskModels}
  </>;

  const builtin = read.lanes.filter(row => row.source === 'factory');
  const locals = read.lanes.filter(row => row.source === 'workspace');
  const ordered = [...builtin, ...locals];
  const initial = initialWorkflow ? ordered.find(row => row.name === initialWorkflow) : undefined;
  const chosen = ordered.find(row => row.name === selection.lane) ?? initial ?? ordered[0];
  const steps = chosen?.header?.steps ?? [];
  const picked = selection.lane === chosen?.name && selection.step && steps.some(step => step.id === selection.step)
    ? selection.step : steps[0]?.id;
  const selectedIndex = steps.findIndex(step => step.id === picked);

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
  return <>
    {chainHelp(!canManage)}
    <InlineSelect label="工单执行工作流" value={stored ?? ''} options={defaultOptions}
      description="没指定工作流的工单用它。" onChange={canManage ? saveDefaultWorkflow : undefined} />
    {projectModels}
    <div className="pf-project-workflows">
      {missingInitial && <p className="pf-settings-muted pf-projects-workflow-missing" role="status">{missingInitial} 本机不可用</p>}
      {ordered.length === 0 ? <Empty>这台主机没有可用的工作流。</Empty> : <>
        <div className="pf-projects-workflow-picker">
          <label htmlFor={selectId}>配置步骤的工作流</label>
          <select id={selectId} className="pf-projects-workflow-select" value={chosen?.name ?? ''}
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
        </div>
        {chosen && !chosen.header
          ? <ErrorDetail className="pf-settings-error" role="alert">{chosen.error ?? '工作流不可读。'}</ErrorDetail>
          : chosen && (steps.length === 0 ? <Empty>这个工作流没有步骤。</Empty> : <>
            {renderLaneGraph
              ? renderLaneGraph({ steps, selected: selectedIndex >= 0 ? selectedIndex : undefined,
                onSelect: index => { const step = steps[index]; if (step) setSelection({ lane: chosen.name, step: step.id }); } })
              : <Empty>当前页面没有提供流程图组件。</Empty>}
            {picked && <StepCard key={`${chosen.name}/${picked}`} id={picked} step={workflows[chosen.name]?.step?.[picked] ?? {}}
              canManage={canManage} catalogs={catalogs} saving={state.saving} fallback={stepFallback}
              onChange={next => saveStep(chosen.name, picked, next)} onOpenConnections={onOpenConnections} />}
          </>)}
      </>}
      {unavailable.length > 0 && <ul className="pf-projects-unavailable" aria-label="本机不可用的设置">
        {unavailable.map(({ lane, step }) => <UnavailableRow key={`${lane}/${step}`} lane={lane} step={step} canManage={canManage}
          saving={state.saving} onRemove={() => saveStep(lane, step, undefined)} />)}
      </ul>}
    </div>
    {taskModels}
  </>;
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
    <GroupField name="every_minutes" label="检查间隔（分钟）" inputMode="numeric" validate={value => positive(value) ? undefined : '须为正整数。'} />
    {ruleProblem(draft) && <p className="pf-settings-muted">{ruleProblem(draft)}</p>}
  </>;
}

function RuleEditor({ index, rule, canManage, saving, onSave, onRemove }: {
  index: number; rule: FilingRule; canManage: boolean; saving: boolean;
  onSave: (next: FilingRule) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  return <section className="pf-settings-card pf-project-rule" aria-label={`建票规则 ${index + 1}`}>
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
    {canManage && <button type="button" className="pf-settings-jump" disabled={saving} onClick={() => setRemoving(true)}>删除规则</button>}
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除建票规则 ${index + 1}？`}
      message={<p>删除后管家不再按这条规则建票。</p>} onConfirm={() => { void onRemove().then(() => setRemoving(false), () => undefined); }}
      onCancel={() => setRemoving(false)} />}
  </section>;
}

function ButlerTab({ state, canManage, hub, catalogs, hostModels, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; hub: string; catalogs: SettingsViewProps['harnessCatalogs'];
  hostModels?: readonly string[]; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const butler = settings.butler ?? {};
  const rules = butler.file ?? [];
  const projectChain = butler.project?.models ?? [];
  const ticketChain = butler.ticket?.models ?? [];
  const projectEmpty = emptyChainNote(settings, hostModels, catalogs, '留空时回退到 Pi 默认模型');
  const ticketEmpty = emptyChainNote(settings, hostModels, catalogs, '留空时回退到 Pi 默认模型',
    { label: '项目管家链', models: projectChain });
  const save = (patch: Partial<NonNullable<ProjectSettings['butler']>>) => {
    const next = withoutEmpty({ ...butler, ...patch });
    return state.save({ ...settings, butler: next });
  };
  return <>
    {chainHelp(!canManage)}
    <Section title="项目管家" scope={{ aihub: hub }}>
      <InlineSwitch label="就绪工单自动开跑" checked={Boolean(butler.auto_run)} disabled={!canManage}
        description="有就绪工单时，管家自动启动它们。"
        onChange={canManage ? (async checked => { await save({ auto_run: checked || undefined }); }) : undefined} />
      <Help>项目管家的模型链。</Help>
      <ChainField candidates={projectChain} catalogs={catalogs} editable={canManage} pending={state.saving}
        onSave={next => save({ project: next.length ? { models: [...next] } : undefined })}
        empty={<Empty>{projectEmpty}</Empty>}
        addLabel="添加项目管家模型" onOpenConnections={onOpenConnections} removeTitle="从项目管家模型链删除模型？" />
    </Section>
    <Section title="票管家" scope={{ aihub: hub }}>
      <Help>票管家的模型链。</Help>
      <ChainField candidates={ticketChain} catalogs={catalogs} editable={canManage} pending={state.saving}
        onSave={next => save({ ticket: next.length ? { models: [...next] } : undefined })}
        empty={<Empty>{ticketEmpty}</Empty>}
        addLabel="添加票管家模型" onOpenConnections={onOpenConnections} removeTitle="从票管家模型链删除模型？" />
    </Section>
    <Section title="建票规则" scope={{ aihub: hub }}>
      <Help>{canManage ? '管家按这些规则把发现建成工单。Enter 保存一条规则。' : '只读：需要维护者（maintainer）权限才能修改项目设置。'}</Help>
      {rules.map((rule, index) => <RuleEditor key={index} index={index} rule={rule} canManage={canManage} saving={state.saving}
        onSave={async next => { await save({ file: rules.map((row, at) => at === index ? next : row) }); }}
        onRemove={async () => { await save({ file: rules.filter((_, at) => at !== index) }); }} />)}
      {!rules.length && <Empty>暂无建票规则</Empty>}
      {canManage && <InlineAdd<RuleDraft> label="添加建票规则" groupLabel="添加建票规则" values={ruleDraft()}
        validate={draft => ruleProblem(draft)} disabled={state.saving}
        onSave={draft => save({ file: [...rules, ruleOf(draft)] })}>
        <RuleFields />
      </InlineAdd>}
    </Section>
  </>;
}

function MemoryList({ label, values, canManage, onSave }: {
  label: string; values: readonly string[] | undefined; canManage: boolean; onSave: (next: string[] | undefined) => Promise<void>;
}) {
  return <InlineField label={label} value={(values ?? []).join('\n')} multiline layout="stack"
    placeholder="每行一个记忆类型" onSave={canManage ? (async text => {
      const lines = text.split('\n').map(row => row.trim()).filter(Boolean);
      await onSave(lines.length ? [...new Set(lines)] : undefined);
    }) : undefined} />;
}

function MemoryTab({ state, canManage, hub }: { state: ProjectSettingsState; canManage: boolean; hub: string }) {
  const settings = state.record?.settings ?? {};
  const policy = settings.memory_policy ?? {};
  const save = (patch: Partial<NonNullable<ProjectSettings['memory_policy']>>) => {
    const next = withoutEmpty({ ...policy, ...patch });
    return state.save({ ...settings, memory_policy: next });
  };
  return <>
    {chainHelp(!canManage)}
    <Section title="记忆" scope={{ aihub: hub }}>
      <Help>管家与步骤记录或跳过这些记忆类型；每行一个。</Help>
      <MemoryList label="记忆记录" values={policy.record} canManage={canManage} onSave={record => save({ record })} />
      <MemoryList label="记忆跳过" values={policy.skip} canManage={canManage} onSave={skip => save({ skip })} />
    </Section>
  </>;
}

/** The four project settings tabs, sharing one read of the project's AIHub settings. */
export function ProjectSettingsTab({ tab, state, canManage, catalogs, hub, workspaces, workspacesRead, profile, project, hostModels,
  initialWorkflow, renderLaneGraph, onOpenConnections }: {
  tab: Exclude<ProjectTab, 'overview'>;
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string;
  workspaces: SettingsViewProps['workspaces']; workspacesRead?: SettingsViewProps['workspacesRead'];
  profile: string; project: string; hostModels?: readonly string[];
  initialWorkflow?: string; renderLaneGraph?: SettingsViewProps['renderLaneGraph']; onOpenConnections?: () => void;
}) {
  if (state.loading && !state.record) return <ReadState loading what="项目设置" />;
  if (state.error && !state.record) return <ReadState error={state.error} detail={state.detail} what="项目设置" onRetry={state.reload} />;
  return <div className="pf-project-settings-tab" data-tab={tab}>
    {state.error && state.record && <ErrorDetail className="pf-settings-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {tab === 'workflows' && <WorkflowsTab state={state} canManage={canManage} catalogs={catalogs} hub={hub} hostModels={hostModels}
      workspaces={workspaces} workspacesRead={workspacesRead} profile={profile} project={project} initialWorkflow={initialWorkflow}
      renderLaneGraph={renderLaneGraph} onOpenConnections={onOpenConnections} />}
    {tab === 'butler' && <ButlerTab state={state} canManage={canManage} hub={hub} catalogs={catalogs} hostModels={hostModels} onOpenConnections={onOpenConnections} />}
    {tab === 'memory' && <MemoryTab state={state} canManage={canManage} hub={hub} />}
  </div>;
}
