import type { Snapshot, Version, WorkspaceSection } from '@polyforge/workspace';
import { Field, Toggle } from '../kit/settings/field.tsx';

export function WorkspaceEditor({ snapshot, rename, setDisabled, hubs, mapProject }: {
  snapshot: Snapshot<WorkspaceSection | undefined>;
  rename?: (name: string, version: Version) => Promise<unknown>;
  setDisabled?: (disabled: boolean, version: Version) => Promise<unknown>;
  hubs?: { name: string; projects: string[] }[];
  mapProject?: (name: string, hub: string | null, version: Version) => Promise<unknown>;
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
  </section>;
}
