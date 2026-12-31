import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { AgentSettings, LaneEntry, LaneHeader, LaneStep, ProjectsList, StepSettings, WorkflowSettings } from '@polyforge/contract';
import { projectLabel, usePhone, useProjectSettings, useScopedRead, withoutEmpty, type ProjectSettingsState } from '@polyforge/ui/kit/browser';
import { AddRow, ConfirmDialog, Dotted, FoldRow, GroupField, GroupSelect, InlineField, InlineGroup, InlineSwitch, ReadState, RemoveButton,
  SettingBlock, SettingRow } from '@polyforge/ui/kit/components';
import { ChainField, chainText, type SettingsModelProps } from '@polyforge/ui/models';
import { StepStrip, stepUsesSession } from '../index.ts';

export type OwnSettings = {
  readProjects: (signal: AbortSignal) => Promise<ProjectsList>;
  catalogs: SettingsModelProps['harnessCatalogs']; hostModels?: readonly string[];
  onOpenConnections?: () => void; onOpenProject?: (cell: string, project: string) => void;
};
type Project = { key: string; cell: string; name: string; label: string };

type FollowSource = { label: string; models?: readonly string[] };

export function followText(source: FollowSource, catalogs: SettingsModelProps['harnessCatalogs']) {
  if (source.models === undefined) return `跟随${source.label}`;
  const first = source.models[0];
  return `跟随${source.label} · ${first ? chainText(first, catalogs) : 'Pi 默认模型'}`;
}

export function FollowChain({ label, own, source, catalogs, pending, addLabel, removeTitle, onWrite, onOpenConnections }: {
  label: ReactNode; own: readonly string[] | undefined; source: FollowSource; catalogs: SettingsModelProps['harnessCatalogs'];
  pending?: boolean; addLabel: string; removeTitle: string;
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
        ? <button type="button" className="pf-set-link" disabled={pending} onClick={() => void follow()}>改回跟随{source.label}</button>
        : <>
          <span className="pf-set-value" data-follow><Dotted text={followText(source, catalogs)} /></span>
          <button type="button" className="pf-set-link" disabled={pending} onClick={() => void separately()}>单独设置</button>
        </>}
    </SettingRow>
    {showChain && <SettingBlock className="pf-project-chain">
      <ChainField candidates={own ?? []} catalogs={catalogs} editable pending={pending}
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

function StepCard({ id, stepDef, laneParams, step, catalogs, saving, hostModels, onChange, onOpenConnections }: {
  id: string; stepDef?: LaneStep; laneParams?: Record<string, string>; step: StepSettings;
  catalogs: SettingsModelProps['harnessCatalogs']; saving: boolean; hostModels?: readonly string[];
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
  const showModels = Boolean(stepDef && stepUsesSession(stepDef)) || step.models !== undefined;
  const showHuman = stepDef?.run === 'tool:merge' || step.by !== undefined;
  return <div role="region" aria-label={`步骤 ${id}`} className="pf-project-step">
    {showModels ? <FollowChain label="模型" own={step.models} source={{ label: '主机', ...(hostModels !== undefined ? { models: hostModels } : {}) }}
      catalogs={catalogs} pending={saving} addLabel="添加模型" removeTitle={`从步骤 ${id} 删除模型？`}
      onWrite={next => change({ models: next ? [...next] : undefined })} onOpenConnections={onOpenConnections} />
      : <SettingRow label="模型"><span className="pf-set-value">不用模型</span></SettingRow>}
    {names.map(name => {
      const laneDefault = Object.hasOwn(declared, name) ? declared[name] : undefined;
      const hasStored = Object.hasOwn(stored, name);
      const value = hasStored ? stored[name] ?? '' : '';
      return <SettingRow key={name} label={<code>{name}</code>} error={paramErrors[name]}>
        <InlineField label={name} layout="bare" value={value}
          placeholder={hasStored && value === '' ? '空值' : laneDefault ?? ''} trim={false} validate={paramProblem}
          onSave={next => { clearParamError(name); return changeParam(name, next); }} />
        {hasStored && <RemoveButton label={`删除 ${name}`} disabled={saving} onClick={() => { void deleteParam(name); }} />}
      </SettingRow>;
    })}
    {showHuman && <SettingRow label="人工合并">
      <InlineSwitch label="人工合并" layout="bare" checked={step.by === 'human'}
        onChange={async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })} />
    </SettingRow>}
    <SettingRow label="跳过">
      <InlineSwitch label="跳过" layout="bare" checked={Boolean(step.skip)}
        onChange={async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })} />
    </SettingRow>
  </div>;
}

function UnavailableRow({ label, saving, onRemove }: { label: string; saving: boolean; onRemove: () => Promise<void> }) {
  const [removing, setRemoving] = useState(false);
  return <li className="wf-own-gone-row" aria-label={`本机不可用：${label}`}>
    <span>本机不可用：{label}</span>
    <RemoveButton label={`删除 ${label}`} disabled={saving} onClick={() => setRemoving(true)} />
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除 ${label} 的单独设置？`}
      message={<p>删除后用主机或工作流的默认值。</p>}
      onConfirm={() => { void onRemove().then(() => setRemoving(false), () => undefined); }}
      onCancel={() => setRemoving(false)} />}
  </li>;
}

const saveFlow = (state: ProjectSettingsState, lane: string, change: (flow: WorkflowSettings) => WorkflowSettings) => state.save(settings => {
  const { [lane]: held, ...others } = settings.workflows ?? {};
  const flow = withoutEmpty(change(held ?? {}));
  return withoutEmpty({ ...settings, workflows: withoutEmpty({ ...others, ...(flow && { [lane]: flow }) }) }) ?? {};
});

const saveStep = (state: ProjectSettingsState, lane: string, id: string, change: (step: StepSettings) => StepSettings | undefined) =>
  saveFlow(state, lane, flow => {
    const { [id]: held, ...others } = flow.step ?? {}, next = change(held ?? {});
    return { ...flow, step: withoutEmpty({ ...others, ...(next && { [id]: next }) }) };
  });

function ReadSettings({ project, onState }: { project: Project; onState: (key: string, state: ProjectSettingsState) => void }) {
  const state = useProjectSettings(project.cell, project.name, 0);
  useEffect(() => onState(project.key, state), [state.record, state.loading, state.saving, state.error]);
  return null;
}

function ProjectRow({ project, state, name, header, models, settings, open, onOpen }: {
  project: Project; state: ProjectSettingsState; name: string; header: LaneHeader; models?: readonly string[];
  settings: OwnSettings; open: boolean; onOpen: (open: boolean) => void;
}) {
  const phone = usePhone();
  const [step, setStep] = useState<string>();
  const [error, setError] = useState<string>();
  const { catalogs, hostModels, onOpenConnections, onOpenProject } = settings;
  const { record, saving } = state;
  if (!record?.settings) {
    const { unknown = [], invalid } = record?.problems ?? {};
    const why = record ? [unknown.length && `不认识的设置：${unknown.join('、')}`, invalid !== undefined && `没有写或值不合法：${invalid}`, `文件：${record.file}`]
      .filter(Boolean).join('。') : state.error;
    return <FoldRow role="group" aria-label={project.label} name={project.label} note={why} control={phone ? <span className="pf-set-value">到电脑上修</span>
      : <button type="button" className="pf-set-link" onClick={() => onOpenProject?.(project.cell, project.name)}>到概况里修 ›</button>} />;
  }
  const flow = record.settings.workflows?.[name];
  const { note, models: own } = flow?.agent ?? {};
  const changed = header.steps.filter(({ id }) => flow?.step?.[id]).map(({ id }) => id);
  const facts = [note && '有补充说明', own?.[0] && chainText(own[0], catalogs), changed.length && `改了 ${changed.join('、')}`].filter(Boolean).join(' · ');
  const saveAgent = (patch: AgentSettings) => saveFlow(state, name, held => ({ ...held, agent: withoutEmpty({ ...held.agent, ...patch }) }));
  const picked = header.steps.find(({ id }) => id === step) ?? header.steps[0];
  async function drop() {
    setError(undefined);
    try { if (flow) await saveFlow(state, name, () => ({})); onOpen(false); } catch (failure) { setError(errorText(failure)); }
  }
  return <FoldRow role="group" aria-label={project.label} name={<span>{project.label}<small><Dotted text={facts || '还没改什么'} /></small></span>} open={open} onToggle={() => onOpen(!open)}>
    <SettingBlock>
      <InlineGroup keepOnLeave label="补充说明" values={{ note: note ?? '' }} onSave={draft => saveAgent({ note: draft.note || undefined })}>
        <GroupField name="note" label="补充说明" multiline placeholder="可以不写" description="接在提示词后面，它下一次启动时生效。" />
      </InlineGroup>
    </SettingBlock>
    <div role="group" className="wf-own-model" aria-label="智能体的模型">
      <FollowChain label={<>智能体的模型<small>新的运行用它；在跑的，手动重启它才换。</small></>} own={own} source={{ label: '默认', models }}
        catalogs={catalogs} pending={saving} addLabel="添加模型" removeTitle="从智能体的模型里删除？"
        onWrite={next => saveAgent({ models: next && [...next] })} onOpenConnections={onOpenConnections} />
    </div>
    <SettingBlock className="wf-own-steps">
      <h3>步骤 <small>新的运行才用。</small></h3>
      <StepStrip steps={header.steps} marked={header.steps.map(({ id }) => changed.includes(id))} selected={picked && header.steps.indexOf(picked)}
        onSelect={index => setStep(header.steps[index]?.id)} />
    </SettingBlock>
    {picked && <StepCard key={picked.id} id={picked.id} stepDef={picked} laneParams={header.params} step={flow?.step?.[picked.id] ?? {}}
      catalogs={catalogs} saving={saving} hostModels={hostModels} onChange={change => saveStep(state, name, picked.id, change)}
      onOpenConnections={onOpenConnections} />}
    <SettingRow label={<button type="button" className="pf-set-link" disabled={saving} onClick={() => void drop()}>不再单独设置 {project.label}</button>} error={error} />
  </FoldRow>;
}

export function WorkflowProjects({ name, header, models, lanes, settings }: {
  name: string; header: LaneHeader; models?: readonly string[]; lanes: readonly LaneEntry[]; settings: OwnSettings;
}) {
  const phone = usePhone();
  const { current, loading, refresh } = useScopedRead('projects', true, settings.readProjects, errorText);
  const [states, setStates] = useState<Record<string, ProjectSettingsState>>({});
  const [open, setOpen] = useState<string>();
  const onState = useCallback((key: string, state: ProjectSettingsState) => setStates(previous => ({ ...previous, [key]: state })), []);
  const cells = current?.data?.cells ?? [];
  const projects = cells.flatMap(cell => (cell.projects ?? []).map(row => ({ key: `${cell.profile}/${row.name}`, cell: cell.profile, name: row.name,
    label: cells.length > 1 ? projectLabel(cells, cell.profile, row.name) : row.name })));
  const read = projects.flatMap(project => {
    const state = states[project.key];
    return state && (state.record || state.error) ? [{ project, state, flows: state.record?.settings?.workflows ?? {} }] : [];
  });
  const shown = read.filter(({ project, state, flows }) => !state.record?.settings || flows[name] || project.key === open);
  const rest = read.filter(row => !shown.includes(row));
  const gone = read.flatMap(({ project, state, flows }) => Object.entries(flows).flatMap(([lane, flow]) => {
    const label = `${project.label}：${lane}`;
    if (!lanes.some(entry => entry.name === lane)) return [{ label, state, remove: () => saveFlow(state, lane, () => ({})) }];
    return lane !== name ? [] : Object.keys(flow.step ?? {}).filter(id => !header.steps.some(step => step.id === id))
      .map(id => ({ label: `${label}/${id}`, state, remove: () => saveStep(state, lane, id, () => undefined) }));
  }));
  return <section className="wf-agent" aria-label="按项目单独设置">
    <h2>按项目单独设置</h2>
    <p className="wf-muted">没写的都用默认的。只存在这台主机上，改了马上存，不进工作流版本。没有票的运行也用这些。</p>
    {projects.map(project => <ReadSettings key={project.key} project={project} onState={onState} />)}
    {cells.map(cell => cell.issue && <p key={cell.profile} className="wf-muted">{cell.profile}：{cell.issue.error}</p>)}
    {!current?.data || read.length < projects.length
      ? <ReadState loading={loading || !current?.failure} error={current?.failure} what="项目设置" onRetry={refresh} />
      : <div className="wf-own-set pf-inline-scope" data-phone={phone || undefined}>
        {shown.map(({ project, state }) => <ProjectRow key={project.key} project={project} state={state} name={name} header={header} models={models}
          settings={settings} open={project.key === open} onOpen={next => setOpen(next ? project.key : undefined)} />)}
        {rest.length > 0 && <>
          <SettingBlock><p className="pf-set-value">{shown.length ? `${rest.map(({ project }) => project.label).join('、')} 没单独设置，用默认的。`
            : '还没有项目单独设置，都用默认的。'}</p></SettingBlock>
          <AddRow label="给一个项目单独设置" values={{ project: '' }} onSave={draft => setOpen(draft.project)}>
            <GroupSelect name="project" label="项目" layout="bare" options={rest.map(({ project }) => ({ value: project.key, label: project.label }))}
              validate={value => value ? undefined : '请选择项目。'} />
          </AddRow>
        </>}
        {gone.length > 0 && <SettingBlock><ul className="wf-own-gone" aria-label="本机不可用的设置">
          {gone.map(({ label, state, remove }) => <UnavailableRow key={label} label={label} saving={state.saving} onRemove={remove} />)}
        </ul></SettingBlock>}
      </div>}
  </section>;
}
