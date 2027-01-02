import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { errorText, stepCandidateProblem, stepChainRefusal } from '@polyforge/contract';
import type { AgentSettings, LaneClient, LaneEntry, LaneHeader, LaneStep, ProjectsList, StepSettings, WorkflowSettings } from '@polyforge/contract';
import { projectLabel, usePhone, useProjectSettings, useScopedRead, withoutEmpty, type ProjectSettingsState } from '@polyforge/ui/kit/browser';
import { AddRow, Button, ConfirmDialog, Dotted, ErrorDetail, FoldRow, GroupSelect, InlineField, InlineSwitch, ReadState, RemoveButton,
  SettingBlock, SettingRow } from '@polyforge/ui/kit/components';
import { ChainField, chainText, type SettingsModelProps } from '@polyforge/ui/models';
import { StepStrip, piDefault, stepHumanLabel, stepUsesSession } from '../index.ts';
import type { RegisterUnsaved } from './workflow-editor.tsx';

export type OwnSettings = {
  readProjects: (signal: AbortSignal) => Promise<ProjectsList>; settingsOpen?: boolean;
  catalogs: SettingsModelProps['harnessCatalogs']; hostModels?: readonly string[];
  onOpenConnections?: () => void; onOpenProject?: (cell: string, project: string) => void;
};
type Project = { key: string; cell: string; name: string; label: string };
type CommittedNote = { note: string; beforeRev: string; projectKey: string };
type Kept = {
  note?: string;
  baseNote?: string;
  editSeq: number;
  committed?: CommittedNote;
  failed: Record<string, string>;
};

type FollowSource = { label: string; models?: readonly string[] };

export function followText(source: FollowSource, catalogs: SettingsModelProps['harnessCatalogs']) {
  if (source.models === undefined) return `跟随${source.label}`;
  const first = source.models[0];
  return `跟随${source.label} · ${first ? chainText(first, catalogs) : piDefault}`;
}

export function FollowChain({
  label, own, source, catalogs, pending, addLabel, removeTitle, onWrite, onOpenConnections, unavailable, validateSave,
}: {
  label: ReactNode; own: readonly string[] | undefined; source: FollowSource; catalogs: SettingsModelProps['harnessCatalogs'];
  pending?: boolean; addLabel: string; removeTitle: string;
  onWrite: (next: readonly string[] | undefined) => Promise<void>; onOpenConnections?: () => void;
  unavailable?: (candidate: string) => string | undefined;
  validateSave?: (next: readonly string[]) => string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string>();
  const showChain = own !== undefined || expanded;
  const followReason = !showChain && source.models?.[0] ? unavailable?.(source.models[0]) : undefined;
  async function separately() {
    setError(undefined);
    if (!source.models?.length) { setExpanded(true); return; }
    const refusal = validateSave?.(source.models);
    if (refusal) {
      setError(refusal);
      setExpanded(true);
      return;
    }
    try { await onWrite([...source.models]); setExpanded(false); } catch (failure) { setError(errorText(failure)); }
  }
  async function follow() {
    setError(undefined);
    if (own === undefined) { setExpanded(false); return; }
    try { await onWrite(undefined); setExpanded(false); } catch (failure) { setError(errorText(failure)); }
  }
  const empty = own === undefined
    ? <p className="pf-set-value">尚未选择模型，当前仍跟随{source.label}。</p>
    : <p className="pf-set-value">没有模型：直接用 Pi 默认模型，不跟随{source.label}。</p>;
  return <>
    <SettingRow label={label} error={error}>
      {showChain
        ? <button type="button" className="pf-set-link" disabled={pending} onClick={() => void follow()}>改回跟随{source.label}</button>
        : <>
          <span className="pf-set-value" data-follow data-unavailable={followReason ? 'true' : undefined}>
            <Dotted text={followReason ? `${followText(source, catalogs)} · ${followReason}` : followText(source, catalogs)} />
          </span>
          <button type="button" className="pf-set-link" disabled={pending} onClick={() => void separately()}>单独设置</button>
        </>}
    </SettingRow>
    {showChain && <SettingBlock className="pf-project-chain">
      <ChainField candidates={own ?? []} catalogs={catalogs} editable pending={pending} unavailable={unavailable}
        onSave={async next => {
          const refusal = validateSave?.(next);
          if (refusal) throw new Error(refusal);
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
  const humanLabel = stepHumanLabel(stepDef);
  const showHuman = humanLabel !== undefined || step.by !== undefined;
  const humanName = humanLabel ?? '人工合并';
  return <div role="region" aria-label={`步骤 ${id}`} className="pf-project-step">
    {showModels ? <FollowChain label="模型" own={step.models} source={{ label: '主机', ...(hostModels !== undefined ? { models: hostModels } : {}) }}
      catalogs={catalogs} pending={saving} addLabel="添加模型" removeTitle={`从步骤 ${id} 删除模型？`}
      unavailable={candidate => stepCandidateProblem(candidate, stepDef?.access)?.reason}
      validateSave={next => stepChainRefusal(step.models ?? [], next, stepDef?.access)}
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
    {showHuman && <SettingRow label={humanName}>
      <InlineSwitch label={humanName} layout="bare" disabled={saving} checked={step.by === 'human'}
        onChange={async human => change({ by: human ? 'human' : undefined, ...(human ? { skip: undefined } : {}) })} />
    </SettingRow>}
    <SettingRow label="跳过">
      <InlineSwitch label="跳过" layout="bare" disabled={saving} checked={Boolean(step.skip)}
        onChange={async skip => change({ skip: skip || undefined, ...(skip ? { by: undefined } : {}) })} />
    </SettingRow>
  </div>;
}

function UnavailableRow({ label, saving, onRemove }: { label: string; saving: boolean; onRemove: () => Promise<void> }) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string>();
  function ask() {
    setError(undefined);
    setRemoving(true);
  }
  async function remove() {
    setError(undefined);
    try {
      await onRemove();
      setRemoving(false);
    } catch (failure) { setError(errorText(failure)); }
  }
  return <li className="wf-own-gone-row" aria-label={`此主机不可用：${label}`}>
    <span>此主机不可用：{label}</span>
    <RemoveButton label={`删除 ${label}`} disabled={saving} onClick={ask} />
    {removing && <ConfirmDialog danger busy={saving} confirmLabel="删除" title={`删除 ${label} 的单独设置？`}
      message={<><p>删除后用主机或工作流的默认值。</p>{error && <ErrorDetail className="wf-error">{error}</ErrorDetail>}</>}
      onConfirm={() => void remove()}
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

function ReadSettings({ project, settingsOpen, onState }: { project: Project; settingsOpen?: boolean; onState: (key: string, state: ProjectSettingsState) => void }) {
  const state = useProjectSettings(project.cell, project.name, Number(settingsOpen));
  useEffect(() => onState(project.key, state), [state.record, state.loading, state.saving, state.error]);
  return null;
}

function NoteField({ stored, draft, saving, onDraft, onSave }: {
  stored: string; draft?: string; saving: boolean; onDraft: (note?: string) => void; onSave: (note: string) => void;
}) {
  const value = draft ?? stored;
  const change = (next: string) => onDraft(next === stored ? undefined : next);
  return <SettingBlock>
    <label className="pf-inline-stack">
      <span className="pf-inline-stack-label">补充说明</span>
      <textarea className="pf-inline-input" aria-label="补充说明" placeholder="可以不写" value={value} readOnly={saving}
        rows={Math.min(8, Math.max(2, value.split('\n').length))} onChange={event => change(event.target.value)} />
    </label>
    <div className="wf-own-note-foot">
      <span>接在提示词后面，它下一次启动时生效。</span>
      <Button size="small" kind="primary" disabled={draft === undefined || saving} onClick={() => onSave(value)}>保存</Button>
    </div>
  </SettingBlock>;
}

function ProjectRow({ project, state, name, header, models, settings, open, onOpen, kept, onKeep, nextSeq, settleOtherMount }: {
  kept: Kept; onKeep: (change: (held: Kept) => Kept) => void;
  nextSeq: () => number; settleOtherMount: (projectKey: string) => boolean;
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
  const beforeRev = record.settings_rev;
  const flow = record.settings.workflows?.[name];
  const { note, models: own } = flow?.agent ?? {};
  const committed = activeCommitted(kept, beforeRev);
  const effectiveStored = committed ? committed.note : (note ?? '');
  const changed = header.steps.filter(({ id }) => flow?.step?.[id]).map(({ id }) => id);
  const chain = own && (own[0] ? chainText(own[0], catalogs) : piDefault);
  const facts = [effectiveStored && '有补充说明', !open && kept.note !== undefined && '补充说明未保存', chain,
    changed.length && `已修改 ${changed.join('、')}`].filter(Boolean).join(' · ');
  async function attempt(label: string, save: () => Promise<void>) {
    try {
      await save();
      onKeep(held => {
        if (!(label in held.failed)) return held;
        const { [label]: _, ...failed } = held.failed;
        return { ...held, failed };
      });
    } catch (failure) {
      onKeep(held => ({ ...held, failed: { ...held.failed, [label]: errorText(failure) } }));
      throw failure;
    }
  }
  const saveAgent = (label: string, patch: AgentSettings) => attempt(label, () =>
    saveFlow(state, name, held => ({ ...held, agent: withoutEmpty({ ...held.agent, ...patch }) })));
  async function saveNote(written: string) {
    if (kept.baseNote !== undefined && effectiveStored !== kept.baseNote) {
      onKeep(held => ({ ...held, baseNote: effectiveStored, failed: { ...held.failed, 补充说明: changedElsewhere } }));
      return;
    }
    const seq = kept.editSeq;
    try {
      await saveAgent('补充说明', { note: written.trim() || undefined });
      const otherMount = settleOtherMount(project.key);
      const nextCommitted = otherMount ? { note: written.trim(), beforeRev, projectKey: project.key } : undefined;
      onKeep(held => held.editSeq === seq
        ? { ...held, note: undefined, baseNote: undefined, committed: nextCommitted }
        : held);
    } catch (failure) {
      if (errorText(failure) === changedElsewhere) {
        onKeep(held => held.editSeq === seq ? { ...held, baseNote: undefined } : held);
      }
    }
  }
  const failures = Object.entries(kept.failed);
  const picked = header.steps.find(({ id }) => id === step) ?? header.steps[0];
  async function drop() {
    setError(undefined);
    const seq = kept.editSeq;
    try {
      if (flow) await saveFlow(state, name, () => ({}));
      const otherMount = settleOtherMount(project.key);
      const nextCommitted = otherMount ? { note: '', beforeRev, projectKey: project.key } : undefined;
      onKeep(held => held.editSeq === seq
        ? { editSeq: held.editSeq, failed: {}, ...(nextCommitted ? { committed: nextCommitted } : {}) }
        : held);
      onOpen(false);
    } catch (failure) { setError(errorText(failure)); }
  }
  const title = <span>
    {project.label}
    <small><Dotted text={facts || '还没改什么'} /></small>
    {failures.map(([label, why]) => <small key={label} className="wf-own-failed" role="alert">{label} 保存失败：{why}</small>)}
  </span>;
  return <FoldRow role="group" aria-label={project.label} name={title} open={open} onToggle={() => onOpen(!open)}>
    <NoteField stored={effectiveStored} draft={kept.note} saving={saving}
      onDraft={draft => onKeep(held => draft === undefined
        ? { ...held, note: undefined, baseNote: undefined, editSeq: nextSeq() }
        : { ...held, note: draft, baseNote: held.note === undefined ? effectiveStored : held.baseNote, editSeq: nextSeq() })}
      onSave={written => void saveNote(written)} />
    <div role="group" className="wf-own-model" aria-label="智能体的模型">
      <FollowChain label={<>智能体的模型<small>新的运行使用此配置；运行中的需手动重启后生效。</small></>} own={own} source={{ label: '默认', models }}
        catalogs={catalogs} pending={saving} addLabel="添加模型" removeTitle="从智能体的模型里删除？"
        onWrite={next => saveAgent('智能体的模型', { models: next && [...next] })} onOpenConnections={onOpenConnections} />
    </div>
    <SettingBlock className="wf-own-steps">
      <h3>步骤 <small>新的运行才用。</small></h3>
      <StepStrip steps={header.steps} marked={header.steps.map(({ id }) => changed.includes(id))} selected={picked && header.steps.indexOf(picked)}
        onSelect={index => setStep(header.steps[index]?.id)} />
    </SettingBlock>
    {picked && <StepCard key={picked.id} id={picked.id} stepDef={picked} laneParams={header.params} step={flow?.step?.[picked.id] ?? {}}
      catalogs={catalogs} saving={saving} hostModels={hostModels} onChange={change => attempt(`步骤 ${picked.id}`, () => saveStep(state, name, picked.id, change))}
      onOpenConnections={onOpenConnections} />}
    <SettingRow label={<button type="button" className="pf-set-link" disabled={saving} onClick={() => void drop()}>不再单独设置 {project.label}</button>} error={error} />
  </FoldRow>;
}

const changedElsewhere = '项目设置已被他人修改，已重新读取，请重试。';
const nothingKept: Kept = { editSeq: 0, failed: {} };
const keeps = ({ note, committed, failed }: Kept) =>
  note !== undefined || committed !== undefined || Object.keys(failed).length > 0;
const activeCommitted = (kept: Kept, rev?: string) => kept.committed && kept.committed.beforeRev === rev ? kept.committed : undefined;
const keepsFor = (kept: Kept, rev?: string) =>
  kept.note !== undefined || activeCommitted(kept, rev) !== undefined || Object.keys(kept.failed).length > 0;
const hasNoteDraft = (entries: Map<string, Kept>) => [...entries.values()].some(kept => kept.note !== undefined);

type ReloadSlot = { mount: object; reload: () => void };
type DraftStore = {
  entries: Map<string, Kept>;
  reloads: Map<string, ReloadSlot>;
  listeners: Set<() => void>;
  version: number;
  nextSeq: number;
  unregister?: () => void;
};

const draftStores = new WeakMap<LaneClient, DraftStore>();

function draftStoreOf(lanes: LaneClient) {
  let store = draftStores.get(lanes);
  if (!store) {
    store = { entries: new Map(), reloads: new Map(), listeners: new Set(), version: 0, nextSeq: 0 };
    draftStores.set(lanes, store);
  }
  return store;
}

function syncDraftGuard(store: DraftStore, registerUnsaved: RegisterUnsaved) {
  if (hasNoteDraft(store.entries)) {
    if (!store.unregister) store.unregister = registerUnsaved({ id: 'workflow-project-note', dirty: () => hasNoteDraft(store.entries) });
    return;
  }
  store.unregister?.();
  store.unregister = undefined;
}

export function useWorkflowProjects(settings: OwnSettings, enabled: boolean, lanes: LaneClient, registerUnsaved: RegisterUnsaved) {
  const { current, loading, refresh } = useScopedRead('projects', enabled, settings.readProjects, errorText);
  const [states, setStates] = useState<Record<string, ProjectSettingsState>>({});
  const onState = useCallback((key: string, state: ProjectSettingsState) => setStates(previous => ({ ...previous, [key]: state })), []);
  const cells = current?.data?.cells ?? [];
  const projects = cells.flatMap(cell => (cell.projects ?? []).map(row => ({ key: `${cell.profile}/${row.name}`, cell: cell.profile, name: row.name,
    label: cells.length > 1 ? projectLabel(cells, cell.profile, row.name) : row.name })));
  const readers = projects.map(project => <ReadSettings key={project.key} project={project} settingsOpen={settings.settingsOpen} onState={onState} />);
  const store = draftStoreOf(lanes);
  const mount = useRef({}).current;
  const subscribe = useCallback((listener: () => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  }, [store]);
  useSyncExternalStore(subscribe, () => store.version);
  const read = (key: string) => store.entries.get(key) ?? nothingKept;
  const nextSeq = () => ++store.nextSeq;
  const update = useCallback((key: string, change: (held: Kept) => Kept) => {
    const held = store.entries.get(key) ?? nothingKept;
    const next = change(held);
    if (next === held) return;
    if (keeps(next)) store.entries.set(key, next);
    else store.entries.delete(key);
    syncDraftGuard(store, registerUnsaved);
    store.version++;
    for (const listener of store.listeners) listener();
  }, [store, registerUnsaved]);
  const settleOtherMount = (projectKey: string) => {
    const slot = store.reloads.get(projectKey);
    if (slot?.mount === mount) return false;
    slot?.reload();
    return true;
  };
  useEffect(() => {
    for (const [key, state] of Object.entries(states)) store.reloads.set(key, { mount, reload: state.reload });
  }, [states, store, mount]);
  useEffect(() => () => {
    for (const [key, slot] of store.reloads) if (slot.mount === mount) store.reloads.delete(key);
  }, [store, mount]);
  useEffect(() => {
    for (const [key, kept] of store.entries) {
      if (!kept.committed) continue;
      const rev = states[kept.committed.projectKey]?.record?.settings_rev;
      if (rev && rev !== kept.committed.beforeRev) {
        update(key, held => held.committed === kept.committed ? { ...held, committed: undefined } : held);
      }
    }
  }, [states, store, store.version, update]);
  return { readers, current, loading, refresh, states, cells, projects, drafts: { read, update, nextSeq, settleOtherMount } };
}

export function WorkflowProjects({ name, header, models, lanes, settings, data }: {
  data: ReturnType<typeof useWorkflowProjects>;
  name: string; header: LaneHeader; models?: readonly string[]; lanes: readonly LaneEntry[]; settings: OwnSettings;
}) {
  const phone = usePhone();
  const { current, loading, refresh, states, cells, projects, drafts } = data;
  const [open, setOpen] = useState<string>();
  const draftKey = (project: Project) => JSON.stringify([window.location.origin, name, project.cell, project.name]);
  const read = projects.flatMap(project => {
    const state = states[project.key];
    return state && (state.record || state.error) ? [{ project, state, flows: state.record?.settings?.workflows ?? {} }] : [];
  });
  const shown = read.filter(({ project, state, flows }) =>
    !state.record?.settings || flows[name] || project.key === open || keepsFor(drafts.read(draftKey(project)), state.record?.settings_rev));
  const rest = read.filter(row => !shown.includes(row));
  const gone = read.flatMap(({ project, state, flows }) => Object.entries(flows).flatMap(([lane, flow]) => {
    const label = `${project.label}：${lane}`;
    if (!lanes.some(entry => entry.name === lane)) return [{ label, state, remove: () => saveFlow(state, lane, () => ({})) }];
    return lane !== name ? [] : Object.keys(flow.step ?? {}).filter(id => !header.steps.some(step => step.id === id))
      .map(id => ({ label: `${label}/${id}`, state, remove: () => saveStep(state, lane, id, () => undefined) }));
  }));
  return <section className="wf-agent" aria-label="按项目单独设置">
    <h2>按项目单独设置</h2>
    <p className="wf-muted">未填写的均使用默认设置。仅保存在此主机上，不进工作流版本，无工单运行同样适用。补充说明需点击「保存」，其他修改立即保存。</p>
    {cells.map(cell => cell.issue && <p key={cell.profile} className="wf-muted">{cell.profile}：{cell.issue.error}</p>)}
    {!current?.data || read.length < projects.length
      ? <ReadState loading={loading || !current?.failure} error={current?.failure} what="项目设置" onRetry={refresh} />
      : <div className="wf-own-set pf-inline-scope" data-phone={phone || undefined}>
        {shown.map(({ project, state }) => <ProjectRow key={project.key} project={project} state={state} name={name} header={header} models={models}
          kept={drafts.read(draftKey(project))} onKeep={change => drafts.update(draftKey(project), change)}
          nextSeq={drafts.nextSeq} settleOtherMount={drafts.settleOtherMount}
          settings={settings} open={project.key === open} onOpen={next => setOpen(next ? project.key : undefined)} />)}
        {rest.length > 0 && <>
          <SettingBlock><p className="pf-set-value">{shown.length ? `${rest.map(({ project }) => project.label).join('、')} 没单独设置，用默认的。`
            : '暂无项目单独设置，均使用默认设置。'}</p></SettingBlock>
          <AddRow label="给一个项目单独设置" values={{ project: '' }} onSave={draft => setOpen(draft.project)}>
            <GroupSelect name="project" label="项目" layout="bare" options={rest.map(({ project }) => ({ value: project.key, label: project.label }))}
              validate={value => value ? undefined : '请选择项目。'} />
          </AddRow>
        </>}
        {gone.length > 0 && <SettingBlock><ul className="wf-own-gone" aria-label="此主机不可用的设置">
          {gone.map(({ label, state, remove }) => <UnavailableRow key={label} label={label} saving={state.saving} onRemove={remove} />)}
        </ul></SettingBlock>}
      </div>}
  </section>;
}
