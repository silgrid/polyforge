import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { JiraProject, ProjectJira as Choice } from '@polyforge/contract';
import { useScopedRead } from '../kit/after-outage.ts';
import { InlineSelect } from '../kit/settings/inline.tsx';
import type { SettingsChoice } from '../kit/settings/inline.tsx';
import { SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import { Button } from '../kit/ui/index.ts';
import { readJiraOptions, readJiraProjects, readProjectJira, writeProject } from './projects-client.ts';
import { readJira } from './users-client.ts';

const idOf = (jira: JiraProject) => `${jira.cloud_id}/${jira.jira_id}`;
const nameOf = (jira: JiraProject) => `${jira.site_url.replace(/^https?:\/\//, '')} › ${jira.jira_name} (${jira.jira_key})`;
const automatic = { value: '', label: '自动' };

export function ProjectJira({ profile, project, canManage, onOpenConnection }: {
  profile: string; project: string; canManage: boolean; onOpenConnection: () => void;
}) {
  const read = useCallback(async (signal: AbortSignal) => {
    const [jira, choice] = await Promise.all([readJira(profile, signal), readProjectJira(profile, project, signal)]);
    return { ...jira, choice };
  }, [profile, project]);
  const { current, refresh, wrote } = useScopedRead(JSON.stringify([profile, project]), true, read, errorText);
  const jira = current?.data;
  if (!jira) return current?.failure ? <SettingsSection title="Jira"><SettingBlock><ReadState error={current.failure} onRetry={refresh} /></SettingBlock></SettingsSection> : null;
  if (!jira.connected) return null;
  return <SettingsSection title="Jira" help="选好后，连接了 Jira 的人在这个项目里新建的工单，会自动建到那个 Jira 项目里。">
    {canManage && jira.name && !jira.broken ? <Choose profile={profile} project={project} saved={jira.choice} onSaved={choice => wrote(data => ({ ...data, choice }))} />
      : <Shown choice={jira.choice} />}
    {canManage && (!jira.name || jira.broken) && <SettingBlock><p className="pf-settings-muted" role="note">
      要先{jira.broken && '重新'}连接你自己的 Jira，才能改这里。<button type="button" className="pf-set-link" onClick={onOpenConnection}>去连接 ›</button></p></SettingBlock>}
  </SettingsSection>;
}

const Value = ({ label, text }: { label: string; text: string }) => <SettingRow label={<span>{label}</span>}><span className="pf-set-value">{text}</span></SettingRow>;

function Shown({ choice }: { choice: Choice }) {
  if (!choice.jira_id) return <Value label="Jira 项目" text="不同步" />;
  return <>
    <Value label="Jira 项目" text={nameOf(choice)} />
    <Value label="任务类型" text={choice.type_name} />
    <Value label="做完时用哪个状态" text={choice.done_name || automatic.label} />
  </>;
}

const withHeld = (options: SettingsChoice[], value: string, label: string) =>
  !value || options.some(option => option.value === value) ? options : [{ value, label }, ...options];

function Choose({ profile, project, saved, onSaved }: { profile: string; project: string; saved: Choice; onSaved: (choice: Choice) => void }) {
  const [picked, setPicked] = useState<JiraProject>();
  const action = useSettingsAction();
  const held = saved.jira_id ? saved : undefined;
  const at = picked ?? held;
  const id = at && idOf(at);
  const readProjects = useCallback((signal: AbortSignal) => readJiraProjects(profile, signal), [profile]);
  const readOptions = useCallback((signal: AbortSignal) => readJiraOptions(profile, id!, signal), [profile, id]);
  const projects = useScopedRead(profile, true, readProjects, errorText);
  const options = useScopedRead(id, true, readOptions, errorText);
  const { types = [], done = [] } = options.current?.data ?? {};
  const target = { profile, project };
  async function set(next: Partial<Choice>) {
    const jira = { ...saved, ...next };
    await writeProject({ action: 'jira-set', ...target, jira });
    setPicked(undefined);
    onSaved(jira);
  }
  const choices = (rows: { id: string; name: string }[]) => rows.map(({ id: value, name: label }) => ({ value, label }));
  const pick = (value: string) => {
    const next = projects.current?.data?.find(row => idOf(row) === value);
    setPicked(held && value === idOf(held) ? undefined : next);
    return false as const;
  };
  return <>
    <SettingRow label="Jira 项目" className="pf-project-jira" error={projects.current?.failure ?? action.error}>
      <InlineSelect layout="bare" label="Jira 项目" value={id} placeholder={projects.current ? '不同步' : '正在读取…'} onChange={pick}
        options={withHeld((projects.current?.data ?? []).map(row => ({ value: idOf(row), label: nameOf(row) })), id ?? '', at ? nameOf(at) : '')} />
      {at && <Button size="small" disabled={action.pending} onClick={() => void action.run(async () => {
        if (held) await writeProject({ action: 'jira-unset', ...target });
        setPicked(undefined);
        onSaved({ ...saved, jira_id: '' });
      })}>不同步</Button>}
    </SettingRow>
    {at && <SettingRow label="任务类型" error={options.current?.failure}>
      <InlineSelect layout="bare" label="任务类型" value={picked ? '' : saved.type_id} placeholder={options.current ? '请选择' : '正在读取…'}
        options={picked ? choices(types) : withHeld(choices(types), saved.type_id, saved.type_name)}
        onChange={value => set({ ...at, type_id: value, type_name: types.find(type => type.id === value)!.name, ...picked && { done_id: '', done_name: '' } })} />
    </SettingRow>}
    {picked ? <SettingBlock><p className="pf-settings-muted" role="note">选好任务类型才会保存。</p></SettingBlock>
      : at && <SettingRow label="做完时用哪个状态">
        <InlineSelect layout="bare" label="做完时用哪个状态" value={saved.done_id} options={withHeld([automatic, ...choices(done)], saved.done_id, saved.done_name)}
          onChange={value => set({ done_id: value, done_name: done.find(status => status.id === value)?.name ?? '' })} />
      </SettingRow>}
  </>;
}
