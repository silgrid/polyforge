import { Fragment, useState } from 'react';
import { DEFAULT_WORKFLOW, errorText } from '@polyforge/contract';
import type { LaneEntry } from '@polyforge/contract';
import { Button, ErrorDetail } from '../kit/ui/index.ts';
import { laneLibraryGroups, laneOptionLabel } from '../kit/library/library.ts';
import { InlineSelect, type SettingsSelectOption } from '../kit/settings/inline.tsx';
import { SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { Empty, ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import type { PageTab } from '../kit/settings/ui.tsx';
import { useUnsavedText } from '../kit/settings/unsaved.ts';
import type { SettingsViewProps } from '../kit/settings/types.ts';
import { useScopedRead } from '../kit/after-outage.ts';
import { hostJson } from '../kit/host-login.ts';
import { withoutEmpty, type ProjectSettingsRecord, type ProjectSettingsState } from '../kit/project-settings.ts';

export const projectTabs = [
  { id: 'overview', label: '概况', sections: ['overview'] },
  { id: 'memory', label: '记忆', sections: ['memory'] },
  { id: 'members', label: '成员', sections: ['members'] },
  { id: 'upkeep', label: '维护', sections: ['upkeep'] },
] as const satisfies readonly PageTab<string>[];

export function SettingsProblem({ problems: { unknown, invalid, rest }, file, state }: {
  problems: NonNullable<ProjectSettingsRecord['problems']>; file: string; state: ProjectSettingsState;
}) {
  const [error, setError] = useState<string>();
  async function clear() {
    setError(undefined);
    try { await state.save(settings => settings, true); } catch (failure) { setError(errorText(failure)); }
  }
  return <section className="pf-project-problem" aria-label="项目设置有问题">
    <div><p>{unknown.length > 0 && <>不认识的设置：{unknown.map((key, index) => <Fragment key={key}>{index > 0 && '、'}<code>{key}</code></Fragment>)}。</>}
      {invalid !== undefined && <>没有写或值不合法：<code>{invalid}</code>{unknown.length > 0 && '，改好它才能清掉不认识的'}。</>}修好之前，这个项目的工单不会启动。</p>
      <p>文件：{file}</p></div>
    {rest && <Button size="small" disabled={state.saving} onClick={() => void clear()}>清掉</Button>}
    {error && <ErrorDetail className="pf-settings-error">{error}</ErrorDetail>}
  </section>;
}

const readLanes = async (signal: AbortSignal) => (await hostJson('/api/lanes', { signal })).lanes as LaneEntry[];

function DefaultWorkflow({ state }: { state: ProjectSettingsState }) {
  const stored = state.record?.settings?.default_workflow;
  const { current, loading, refresh } = useScopedRead('lanes', true, readLanes, errorText);
  if (!current?.data) return <SettingBlock><ReadState loading={loading} error={current?.failure} what="工作流" onRetry={refresh} /></SettingBlock>;
  const healthy = current.data.filter(row => !row.error && row.source !== 'registry');
  const groups = laneLibraryGroups(healthy);
  const defaultRow = healthy.find(row => row.name === DEFAULT_WORKFLOW);
  const defaultLabel = defaultRow ? `默认（${laneOptionLabel(defaultRow)}）` : `默认（${DEFAULT_WORKFLOW}）`;
  const options: SettingsSelectOption[] = [
    { value: '', label: defaultLabel },
    ...groups.map(group => ({
      label: group.label,
      options: group.rows.map(row => ({ value: row.name, label: laneOptionLabel(row) })),
    })),
  ];
  if (stored && !healthy.some(row => row.name === stored)) {
    options.push({ value: stored, label: `${stored} · 本机不可用`, disabled: true });
  }
  return <SettingRow label="默认工作流">
    <InlineSelect label="默认工作流" layout="bare" value={stored ?? ''} options={options}
      onChange={value => state.save(({ default_workflow: _, ...rest }) => value ? { ...rest, default_workflow: value } : rest)} />
  </SettingRow>;
}

export function ProjectHandbook({ render, cell, project }: { render: NonNullable<SettingsViewProps['renderHandbook']>; cell: string; project: string }) {
  const [open, setOpen] = useState<boolean>();
  return <>
    <SettingRow label="项目手册"><Button size="small" aria-expanded={Boolean(open)} onClick={() => setOpen(!open)}>{open ? '收起' : '修改'}</Button></SettingRow>
    {open !== undefined && <div hidden={!open}>{render({ cell, project })}</div>}
  </>;
}

const listed = (rows: string[]) => rows.length ? rows : undefined;
const memoryLists = [['record', '记下来'], ['skip', '不记']] as const;

function MemoryTab({ state }: { state: ProjectSettingsState }) {
  const settings = state.record?.settings ?? {};
  const [draft, setDraft] = useState<{ record?: string; skip?: string }>({});
  const action = useSettingsAction();
  const stored = (key: 'record' | 'skip') => (settings.memory_policy?.[key] ?? []).join('\n');
  const lines = (value: string) => [...new Set(value.split('\n').map(row => row.trim()).filter(Boolean))];
  const unsaved = memoryLists.some(([key]) => draft[key] !== undefined && draft[key] !== stored(key));
  useUnsavedText(unsaved ? '记忆' : '');
  return <>
    {memoryLists.map(([key, label]) => <SettingsSection key={key} title={label}><SettingBlock>
      <textarea className="pf-inline-input pf-inline-mono pf-project-memory" aria-label={label} rows={6} placeholder="每行一个记忆类型"
        readOnly={action.pending} value={draft[key] ?? stored(key)}
        onChange={event => { const { value } = event.target; setDraft(previous => ({ ...previous, [key]: value })); }} />
    </SettingBlock></SettingsSection>)}
    <div className="pf-settings-actions">
      <Button kind="primary" disabled={action.pending || !unsaved} onClick={() => void action.run('save', async () => {
        await state.save(({ memory_policy: policy, ...rest }) => ({ ...rest, memory_policy: withoutEmpty({ ...policy,
          ...(draft.record !== undefined && { record: listed(lines(draft.record)) }), ...(draft.skip !== undefined && { skip: listed(lines(draft.skip)) }) }) }));
        setDraft({});
      }, '已保存')}>保存</Button>
      {action.error ? <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>
        : action.done && <span className="pf-settings-muted" role="status">{action.done}</span>}
    </div>
  </>;
}

export function ProjectSettingsTab({ tab, state }: { tab: 'overview' | 'memory'; state: ProjectSettingsState }) {
  if (state.loading && !state.record) return <ReadState loading what="项目设置" />;
  if (state.error && !state.record) return <ReadState error={state.error} detail={state.detail} what="项目设置" onRetry={state.reload} />;
  if (state.record?.problems) return tab === 'overview' ? null : <Empty>先修好上面写的问题，才能看和改这一页。</Empty>;
  return <div className="pf-project-settings-tab" data-tab={tab}>
    {state.error && state.record && <ErrorDetail className="pf-settings-error" detail={state.detail}>{state.error}</ErrorDetail>}
    {tab === 'overview' && <SettingsSection><DefaultWorkflow state={state} /></SettingsSection>}
    {tab === 'memory' && <MemoryTab state={state} />}
  </div>;
}
