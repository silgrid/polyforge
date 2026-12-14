import { useState } from 'react';
import type { ProjectSettings, StepSettings } from '@polyforge/workspace';
import { Field, lines, Toggle } from '../kit/settings/field.tsx';

// The host's config answers a write with its new CAS; an editor's next write carries it back (settings' config-file).
type Version = { cas: string };
type Snapshot<T> = Version & { value: T };
type Patch<T> = { [K in keyof T]?: T[K] | null };
// A workspace's section of the host's config, as this editor reads it (settings' config-file).
type WorkspaceSection = { name: string; disabled?: boolean; project?: Record<string, ProjectSettings> };
type Edit<T> = (patch: Patch<T>, version: Version) => Promise<unknown>;
type ProjectEdit = Edit<Omit<ProjectSettings, 'hub'>>;

export function WorkspaceEditor({ snapshot, rename, setDisabled, hubs, mapProject, updateProject, steps }: {
  snapshot: Snapshot<WorkspaceSection | undefined>;
  rename?: (name: string, version: Version) => Promise<unknown>;
  setDisabled?: (disabled: boolean, version: Version) => Promise<unknown>;
  hubs?: { name: string; projects: string[] }[];
  mapProject?: (name: string, hub: string | null, version: Version) => Promise<unknown>;
  updateProject?: (name: string, ...args: Parameters<ProjectEdit>) => Promise<unknown>;
  steps?: Record<string, string[]>;
}) {
  const { value, cas } = snapshot;
  if (!value) return null;
  const projects = value.project ?? {};
  return <section key={cas} aria-label="工作空间配置">
    {hubs && <><Field label="名称" value={value.name} save={rename && (s => rename(s.trim(), { cas }))} />
    <Toggle label="停用" checked={!!value.disabled} save={setDisabled && (v => setDisabled(v, { cas }))} />
    {hubs.map(hub => <fieldset key={hub.name}><legend>{hub.name}</legend>
      {hub.projects.map(name => {
        const bound = projects[name]?.hub;
        return <Toggle key={name} label={name} checked={bound === hub.name}
          save={mapProject && (!bound || bound === hub.name) ? on => mapProject(name, on ? hub.name : null, { cas }) : undefined} />;
      })}
    </fieldset>)}</>}
    {Object.entries(projects).map(([name, project]) => <ProjectEditor key={name} name={name}
      snapshot={{ value: project, cas }} steps={steps?.[name]}
      update={updateProject && ((patch, version) => updateProject(name, patch, version))} />)}
  </section>;
}

export function ProjectEditor({ name, snapshot, update, steps = [] }: {
  name: string; snapshot: Snapshot<ProjectSettings>; update?: ProjectEdit; steps?: string[];
}) {
  const { value, cas } = snapshot;
  const [added, setAdded] = useState<string[]>([]);
  const policy = value.memory_policy;
  const butler = value.butler;
  return <fieldset key={cas}><legend>{name} · {value.hub}</legend>
    <Field label="项目默认模型" multiline value={value.models?.join('\n')}
      save={update && (s => update({ models: s.trim() ? lines(s) : null }, { cas }))} />
    <Field label="任务模型" multiline value={value.task?.models.join('\n')}
      save={update && (s => update({ task: s.trim() ? { models: lines(s) } : null }, { cas }))} />
    {(['record', 'skip'] as const).map(k => <Field key={k} label={k === 'record' ? '记忆记录' : '记忆跳过'}
      multiline value={policy?.[k]?.join('\n')}
      save={update && (s => update({ memory_policy: { ...policy, [k]: lines(s) } }, { cas }))} />)}
    <Toggle label="管家自动启动" checked={!!butler?.auto_start}
      save={update && (auto_start => update({ butler: { ...butler, auto_start } }, { cas }))} />
    <Field label="管家建票规则" multiline placeholder="JSON 数组" value={butler?.file && JSON.stringify(butler.file, null, 2)}
      save={update && (s => update({ butler: { ...butler, file: s.trim() ? JSON.parse(s) : [] } }, { cas }))} />
    {update && <Field label="添加步骤设置" placeholder="输入步骤 ID 后按 Enter" save={async text => {
      const id = text.trim();
      if (id) setAdded(previous => [...previous, id]);
    }} />}
    {[...new Set([...steps, ...Object.keys(value.step ?? {}), ...added])].map(id => {
      const step = value.step?.[id] ?? {};
      const save = update && ((patch: Partial<StepSettings>) => {
        const next = { ...step, ...patch };
        for (const k of Object.keys(next) as (keyof StepSettings)[]) if (next[k] === undefined) delete next[k];
        const all = { ...value.step };
        if (Object.keys(next).length) all[id] = next;
        else delete all[id];
        return update({ step: Object.keys(all).length ? all : null }, { cas });
      });
      return <fieldset key={id}><legend>{id}</legend>
        <Field label="步骤模型" multiline value={step.models?.join('\n')}
          save={save && (s => save({ models: s.trim() ? lines(s) : undefined }))} />
        <Field label="步骤参数" multiline placeholder="JSON 对象" value={step.params && JSON.stringify(step.params, null, 2)}
          save={save && (s => save({ params: s.trim() ? JSON.parse(s) : undefined }))} />
        <Toggle label="跳过" checked={!!step.skip} save={save && (skip => save({ skip, by: undefined }))} />
        <Toggle label="人工处理" checked={step.by === 'human'} save={save && (v => save({ by: v ? 'human' : undefined, skip: undefined }))} />
      </fieldset>;
    })}
  </fieldset>;
}
