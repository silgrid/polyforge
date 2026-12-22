import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { FilingRule, ProjectSettings, StepSettings } from '@polyforge/contract';
import { ChainField, chainText } from '../kit/model-chain.tsx';
import { ConfirmDialog, ErrorDetail } from '../kit/ui/index.ts';
import { GroupField, InlineAdd, InlineField, InlineGroup, InlineSwitch, useInlineGroup } from '../kit/settings/inline.tsx';
import { Empty, failureDetail, Help, ReadState, Section } from '../kit/settings/ui.tsx';
import type { PageTab } from '../kit/settings/ui.tsx';
import type { SettingsViewProps } from '../kit/settings/types.ts';
import { hostJson } from '../kit/host-login.ts';
import { readProjectSettings, writeProjectSettings } from './projects-client.ts';
import type { ProjectSettingsRecord } from './projects-client.ts';

export const projectTabs = [
  { id: 'overview', label: '概况', sections: ['overview'] },
  { id: 'models', label: '模型', sections: ['models'] },
  { id: 'steps', label: '步骤', sections: ['steps'] },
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

/** Step ids of the workspace's installed lanes, plus any step keys already in the settings. */
function useStepIds(workspaces: SettingsViewProps['workspaces'], profile: string, project: string, settings: ProjectSettings | undefined) {
  const [ids, setIds] = useState<string[]>([]);
  const query = lanesQuery(workspaces, profile, project);
  const key = query ? JSON.stringify(query) : '';
  useEffect(() => {
    if (!query) { setIds([]); return; }
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    hostJson(`/api/lanes?${params}`, { signal: controller.signal }).then(row => {
      if (controller.signal.aborted) return;
      const lanes = Array.isArray(row.lanes) ? row.lanes as { header?: { steps?: { id?: string }[] } }[] : [];
      const found = lanes.flatMap(lane => (lane.header?.steps ?? []).map(step => step.id).filter((id): id is string => Boolean(id)));
      setIds([...new Set(found)]);
    }, () => { if (!controller.signal.aborted) setIds([]); });
    return () => controller.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- one read per workspace·project
  return [...new Set([...ids, ...Object.keys(settings?.step ?? {})])];
}

function chainHelp(readOnly: boolean) {
  return readOnly ? <Help>只读：需要维护者（maintainer）权限才能修改项目设置。</Help> : null;
}

/** 模型: project default chain and task chain, both with the shared chain editor. */
function ModelsTab({ state, canManage, catalogs, hub, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const save = (patch: Partial<ProjectSettings>) => state.save({ ...settings, ...patch });
  return <>
    {chainHelp(!canManage)}
    <Section title="项目默认模型" scope={{ aihub: hub }}>
      <Help>步骤没指定模型时，按顺序试这里的模型。</Help>
      <ChainField candidates={settings.models ?? []} catalogs={catalogs} editable={canManage} pending={state.saving}
        onSave={next => save({ models: next.length ? [...next] : undefined })} empty={<Empty>未配置。</Empty>}
        addLabel="添加模型" onOpenConnections={onOpenConnections} removeTitle="从项目默认模型删除模型？" />
    </Section>
    <Section title="任务模型" scope={{ aihub: hub }}>
      <Help>任务步骤按顺序使用的模型；不能选 Antigravity。</Help>
      <ChainField candidates={settings.task?.models ?? []} catalogs={catalogs} editable={canManage} pending={state.saving}
        accept={candidate => !candidate.startsWith('antigravity:')}
        onSave={next => save({ task: next.length ? { models: [...next] } : undefined })} empty={<Empty>未配置。</Empty>}
        addLabel="添加任务模型" onOpenConnections={onOpenConnections} removeTitle="从任务模型删除模型？" />
    </Section>
  </>;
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
function StepCard({ id, step, canManage, catalogs, saving, onChange, onOpenConnections }: {
  id: string; step: StepSettings; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; saving: boolean;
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
      onSave={next => change({ models: next.length ? [...next] : undefined })} empty={<Empty>未配置步骤模型。</Empty>}
      addLabel="添加步骤模型" onOpenConnections={onOpenConnections} removeTitle={`从步骤 ${id} 删除模型？`} />
    <ParamsField params={step.params}
      onSave={canManage ? next => change({ params: next }) : undefined} />
    <InlineSwitch label="跳过" checked={Boolean(step.skip)} disabled={!canManage}
      onChange={canManage ? (async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })) : undefined} />
    <InlineSwitch label="人工合并" checked={step.by === 'human'} disabled={!canManage}
      onChange={canManage ? (async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })) : undefined} />
  </section>;
}

function StepsTab({ state, canManage, catalogs, workspaces, profile, project, onOpenConnections }: {
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs'];
  workspaces: SettingsViewProps['workspaces']; profile: string; project: string; onOpenConnections?: () => void;
}) {
  const settings = state.record?.settings ?? {};
  const steps = settings.step ?? {};
  const ids = useStepIds(workspaces, profile, project, settings);
  const saveStep = (id: string, next: StepSettings | undefined) => {
    const all = { ...steps };
    if (next) all[id] = next; else delete all[id];
    return state.save({ ...settings, step: Object.keys(all).length ? all : undefined });
  };
  return <>
    {chainHelp(!canManage)}
    {ids.length ? ids.map(id => <StepCard key={id} id={id} step={steps[id] ?? {}} canManage={canManage} catalogs={catalogs}
      saving={state.saving} onChange={next => saveStep(id, next)} onOpenConnections={onOpenConnections} />)
      : <Empty>已安装车道没有步骤。</Empty>}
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
  const named = (models: readonly string[]) => models.map(candidate => chainText(candidate, catalogs)).join(' → ');
  const projectFallback = settings.models?.length ? `项目默认模型（${named(settings.models)}）`
    : hostModels?.length ? `主机默认链（${named(hostModels)}）` : 'Pi 默认模型';
  const ticketFallback = projectChain.length ? `项目管家链（${named(projectChain)}）`
    : settings.models?.length ? `项目默认模型（${named(settings.models)}）`
    : hostModels?.length ? `主机默认链（${named(hostModels)}）` : 'Pi 默认模型';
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
      <Help>项目管家的模型链；留空时回退到 {projectFallback}。</Help>
      <ChainField candidates={projectChain} catalogs={catalogs} editable={canManage} pending={state.saving}
        onSave={next => save({ project: next.length ? { models: [...next] } : undefined })}
        empty={<Empty>未配置；留空时回退到 {projectFallback}。</Empty>}
        addLabel="添加项目管家模型" onOpenConnections={onOpenConnections} removeTitle="从项目管家模型链删除模型？" />
    </Section>
    <Section title="票管家" scope={{ aihub: hub }}>
      <Help>票管家的模型链；留空时回退到 {ticketFallback}。</Help>
      <ChainField candidates={ticketChain} catalogs={catalogs} editable={canManage} pending={state.saving}
        onSave={next => save({ ticket: next.length ? { models: [...next] } : undefined })}
        empty={<Empty>未配置；留空时回退到 {ticketFallback}。</Empty>}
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
export function ProjectSettingsTab({ tab, state, canManage, catalogs, hub, workspaces, profile, project, hostModels, onOpenConnections }: {
  tab: Exclude<ProjectTab, 'overview'>;
  state: ProjectSettingsState; canManage: boolean; catalogs: SettingsViewProps['harnessCatalogs']; hub: string;
  workspaces: SettingsViewProps['workspaces']; profile: string; project: string; hostModels?: readonly string[];
  onOpenConnections?: () => void;
}) {
  if (state.loading && !state.record) return <ReadState loading what="项目设置" />;
  if (state.error && !state.record) return <ReadState error={state.error} detail={state.detail} what="项目设置" onRetry={state.reload} />;
  return <div className="pf-project-settings-tab" data-tab={tab}>
    {state.error && state.record && <ErrorDetail className="pf-settings-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {tab === 'models' && <ModelsTab state={state} canManage={canManage} catalogs={catalogs} hub={hub} onOpenConnections={onOpenConnections} />}
    {tab === 'steps' && <StepsTab state={state} canManage={canManage} catalogs={catalogs} workspaces={workspaces}
      profile={profile} project={project} onOpenConnections={onOpenConnections} />}
    {tab === 'butler' && <ButlerTab state={state} canManage={canManage} hub={hub} catalogs={catalogs} hostModels={hostModels} onOpenConnections={onOpenConnections} />}
    {tab === 'memory' && <MemoryTab state={state} canManage={canManage} hub={hub} />}
  </div>;
}
