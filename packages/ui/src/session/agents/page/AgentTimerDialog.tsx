import { useState } from 'react';
import { randomUuid } from '@polyforge/contract';
import type { Agent, AgentTimer, AgentTimerRow, Workspace } from '@polyforge/contract';
import { Button, Dialog, ErrorDetail, useAction } from '@polyforge/ui/kit/components';
import { directoryLabel, projectsIn, removedWorkspaceLabel } from '../../model/session-groups.ts';

type ScheduleKind = 'daily' | 'weekly' | 'interval';

const weekdayLabels = ['一', '二', '三', '四', '五', '六', '日'] as const;
const intervalChoices = [1, 2, 3, 4, 6, 8, 12] as const;
const modeChoices: readonly [ScheduleKind, string][] = [['daily', '每天'], ['weekly', '每周几'], ['interval', '每隔几小时']];
const hours = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0'));
const baseMinutes = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'];

function minutesOf(current: string) {
  return baseMinutes.includes(current) ? baseMinutes : [...baseMinutes, current].sort();
}

function openingFor(agent: Agent, project?: string) {
  return (project && agent.openings?.[project]) || agent.opening || '';
}

function defaultProject(workspace: Workspace | undefined, onDuty: boolean) {
  return onDuty || !workspace ? undefined : projectsIn(workspace)[0]?.key;
}

function workspaceOptionLabel(workspace: Workspace) {
  const list = projectsIn(workspace);
  if (list.length === 1) return `${workspace.name}（${list[0]!.name}）`;
  if (list.length > 1) return `${workspace.name}（${list.length} 个项目）`;
  return `${workspace.name}（没绑项目）`;
}

function initialKind(timer?: AgentTimerRow): ScheduleKind {
  if (timer?.days?.length) return 'weekly';
  if (timer?.every) return 'interval';
  return 'daily';
}

export function AgentTimerDialog({ agent, initial, workspaces, browserZone, onClose, onSubmit }: {
  agent: Agent;
  initial?: AgentTimerRow;
  workspaces: Workspace[];
  browserZone: string;
  onClose: () => void;
  onSubmit: (timer: AgentTimer) => Promise<void>;
}) {
  const onDuty = Boolean(agent.onDuty);
  const enabled = workspaces.filter(item => !item.disabled);
  const initWorkspacePath = initial?.workspace ?? enabled[0]?.path ?? '';
  const initWorkspace = workspaces.find(item => item.path === initWorkspacePath);
  const initProject = onDuty ? undefined : initial?.project ?? defaultProject(initWorkspace, false);
  const [initHour = '09', initMinute = '00'] = (initial?.at ?? '09:00').split(':');

  const [kind, setKind] = useState<ScheduleKind>(() => initialKind(initial));
  const [hour, setHour] = useState(initHour);
  const [minute, setMinute] = useState(initMinute);
  const [days, setDays] = useState<number[]>(() => initial?.days ? [...initial.days] : [1, 3, 5]);
  const [every, setEvery] = useState<number>(initial?.every ?? 4);
  const [workspace, setWorkspace] = useState(initWorkspacePath);
  const [project, setProject] = useState<string | undefined>(initProject);
  const [text, setText] = useState(() => initial?.text ?? openingFor(agent, initProject));
  const saving = useAction();

  const zone = initial?.zone ?? browserZone;
  const selectedWorkspace = workspaces.find(item => item.path === workspace);
  const selectedProjects = selectedWorkspace ? projectsIn(selectedWorkspace) : [];
  const currentProject = onDuty ? undefined
    : selectedProjects.length === 1 ? selectedProjects[0]!.key
    : selectedProjects.length > 1 ? (selectedProjects.some(item => item.key === project) ? project : selectedProjects[0]!.key)
    : (!selectedWorkspace && initial?.project) || undefined;
  const opening = openingFor(agent, currentProject);

  const invalidDay = kind === 'weekly' && days.length === 0;
  const trimmed = text.trim();
  const emptyText = !trimmed;
  const tooLong = Array.from(trimmed).length > 2000;
  const valid = Boolean(workspace) && !invalidDay && !emptyText && !tooLong;

  const missingOption = initial && !enabled.some(item => item.path === initial.workspace)
    ? { path: initial.workspace, label: selectedWorkspace ? `${selectedWorkspace.name}（已停用）` : `${directoryLabel(initial.workspace)}（${removedWorkspaceLabel}）` }
    : undefined;

  function toggleDay(day: number) {
    setDays(list => list.includes(day) ? list.filter(item => item !== day) : [...list, day].sort((a, b) => a - b));
  }

  function changeWorkspace(nextPath: string) {
    const nextWs = workspaces.find(item => item.path === nextPath);
    const nextProject = defaultProject(nextWs, onDuty);
    if (!initial && text === opening) setText(openingFor(agent, nextProject));
    setWorkspace(nextPath);
    setProject(nextProject);
  }

  function changeProject(nextProject: string) {
    if (!initial && text === opening) setText(openingFor(agent, nextProject));
    setProject(nextProject);
  }

  function submit() {
    if (!valid) return;
    const built: AgentTimer = {
      id: initial?.id ?? `t-${randomUuid().slice(0, 8)}`,
      at: `${hour}:${minute}`,
      ...(kind === 'weekly' && { days: [...days].sort((a, b) => a - b) }),
      ...(kind === 'interval' && { every }),
      zone,
      workspace,
      ...(currentProject && { project: currentProject }),
      text: trimmed,
      ...(initial?.paused && { paused: true }),
    };
    void saving.run(() => onSubmit(built));
  }

  const title = `${initial ? '修改定时器' : '新增定时器'} · ${agent.name}`;
  return <Dialog title={title} onClose={onClose} onSubmit={submit} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" busy={saving.busy} disabled={!valid || saving.busy}>保存</Button>
  </>}>
    <div className="timer-form pf-inline-scope">
      {onDuty && <p className="agents-timer-note">长期值守已开：到点会发给这个工作空间里正在值守的会话，不分项目，不另开新的。</p>}
      <div className="desktop-field">
        <span className="desktop-field-label">什么时候</span>
        <div className="pf-inline-segments" role="group" aria-label="重复方式">
          {modeChoices.map(([value, label]) =>
            <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</button>)}
        </div>
        {kind === 'weekly' && <div className="timer-weekdays" role="group" aria-label="选星期几">
          {weekdayLabels.map((label, index) => {
            const day = index + 1;
            return <button key={day} type="button" aria-pressed={days.includes(day)} onClick={() => toggleDay(day)}>{label}</button>;
          })}
        </div>}
        <div className="timer-time-row">
          {kind === 'interval' ? <>
            <span className="timer-time-group">
              <span className="timer-time-unit">每</span>
              <select className="pf-inline-select" aria-label="每隔几小时" value={String(every)} onChange={event => setEvery(Number(event.target.value))}>
                {intervalChoices.map(value => <option key={value} value={String(value)}>{value}</option>)}
              </select>
              <span className="timer-time-unit">小时</span>
            </span>
            <span className="timer-time-group">
              <span className="timer-time-unit">从</span>
              <select className="pf-inline-select" aria-label="开始小时" value={hour} onChange={event => setHour(event.target.value)}>
                {hours.map(value => <option key={value} value={value}>{value}</option>)}
              </select>
              <span className="timer-time-unit">:</span>
              <select className="pf-inline-select" aria-label="开始分钟" value={minute} onChange={event => setMinute(event.target.value)}>
                {minutesOf(minute).map(value => <option key={value} value={value}>{value}</option>)}
              </select>
              <span className="timer-time-unit">起</span>
            </span>
          </> : <span className="timer-time-group">
            <select className="pf-inline-select" aria-label="小时" value={hour} onChange={event => setHour(event.target.value)}>
              {hours.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
            <span className="timer-time-unit">:</span>
            <select className="pf-inline-select" aria-label="分钟" value={minute} onChange={event => setMinute(event.target.value)}>
              {minutesOf(minute).map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </span>}
        </div>
        <small className="desktop-field-hint">{zone === browserZone ? `按你现在的时区（${zone}）算` : `按原时区（${zone}）算`}</small>
        {invalidDay && <p className="desktop-field-error">至少选一天。</p>}
      </div>
      <div className="desktop-field">
        <span className="desktop-field-label">在哪个工作空间</span>
        {enabled.length || missingOption
          ? <select className="pf-inline-select" aria-label="在哪个工作空间" value={workspace} onChange={event => changeWorkspace(event.target.value)}>
            {missingOption && <option value={missingOption.path}>{missingOption.label}</option>}
            {enabled.map(item => <option key={item.path} value={item.path}>{workspaceOptionLabel(item)}</option>)}
          </select>
          : <p className="desktop-field-hint">还没有可用的工作空间，请先在「设置 › 工作空间」里登记。</p>}
      </div>
      {!onDuty && selectedProjects.length > 1 && <div className="desktop-field">
        <span className="desktop-field-label">在哪个项目</span>
        <select className="pf-inline-select" aria-label="在哪个项目" value={currentProject ?? ''} onChange={event => changeProject(event.target.value)}>
          {selectedProjects.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}
        </select>
      </div>}
      <div className="desktop-field">
        <span className="desktop-field-label">
          <span>那时说的一句话</span>
          {opening && text !== opening && <Button kind="plain" size="small" className="timer-prompt-reset" onClick={() => setText(opening)}>用开场消息</Button>}
        </span>
        <textarea className="pf-inline-input" rows={3} maxLength={2000} aria-label="那时说的一句话" placeholder="到点发给它的一句话"
          value={text} onChange={event => setText(event.target.value)} />
        {emptyText && <p className="desktop-field-error">写一句到点要它做的话。</p>}
        {tooLong && <p className="desktop-field-error">最多 2000 个字。</p>}
      </div>
      {saving.error && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    </div>
  </Dialog>;
}
