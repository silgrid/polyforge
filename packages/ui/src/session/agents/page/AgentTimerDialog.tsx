import { useState } from 'react';
import { randomUuid } from '@polyforge/contract';
import type { Agent, AgentTimer, AgentTimerRow, Workspace } from '@polyforge/contract';
import { Button, Dialog, ErrorDetail, useAction } from '@polyforge/ui/kit/components';
import { weekdays } from '../../../kit/format.ts';
import { AgentPlaceFields, useAgentPlace } from './AgentPlaceFields.tsx';

type ScheduleKind = 'daily' | 'weekly' | 'interval';

const intervalChoices = [1, 2, 3, 4, 6, 8, 12] as const;
const modeChoices: readonly [ScheduleKind, string][] = [['daily', '每天'], ['weekly', '每周几'], ['interval', '每隔几小时']];
const hours = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0'));
const minutes = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'];

function openingFor(agent: Agent, project?: string) {
  return (project && agent.openings?.[project]) || agent.opening || '';
}

function initialKind(timer?: AgentTimerRow): ScheduleKind {
  if (timer?.days?.length) return 'weekly';
  if (timer?.every) return 'interval';
  return 'daily';
}

function ClockSelects({ hour, minute, labels, onHour, onMinute }: {
  hour: string;
  minute: string;
  labels: readonly [string, string];
  onHour: (value: string) => void;
  onMinute: (value: string) => void;
}) {
  return <>
    <select className="pf-inline-select" aria-label={labels[0]} value={hour} onChange={event => onHour(event.target.value)}>
      {hours.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
    <span className="timer-time-unit">:</span>
    <select className="pf-inline-select" aria-label={labels[1]} value={minute} onChange={event => onMinute(event.target.value)}>
      {minutes.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
  </>;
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
  const place = useAgentPlace(workspaces, onDuty, initial);
  const [initHour = '09', initMinute = '00'] = (initial?.at ?? '09:00').split(':');

  const [kind, setKind] = useState<ScheduleKind>(() => initialKind(initial));
  const [hour, setHour] = useState(initHour);
  const [minute, setMinute] = useState(initMinute);
  const [days, setDays] = useState<number[]>(() => initial?.days ? [...initial.days] : [1, 3, 5]);
  const [every, setEvery] = useState<number>(initial?.every ?? 4);
  const [text, setText] = useState(() => initial?.text ?? openingFor(agent, place.currentProject));
  const saving = useAction();

  const zone = initial?.zone ?? browserZone;
  const opening = openingFor(agent, place.currentProject);
  const invalidDay = kind === 'weekly' && days.length === 0;
  const trimmed = text.trim();
  const emptyText = !trimmed;
  const tooLong = Array.from(trimmed).length > 2000;
  const valid = Boolean(place.workspace) && !invalidDay && !emptyText && !tooLong;

  function toggleDay(day: number) {
    setDays(list => list.includes(day) ? list.filter(item => item !== day) : [...list, day].sort((a, b) => a - b));
  }

  function changeWorkspace(nextPath: string) {
    const nextProject = place.selectWorkspace(nextPath);
    if (!initial && text === opening) setText(openingFor(agent, nextProject));
  }

  function changeProject(nextProject: string) {
    if (!initial && text === opening) setText(openingFor(agent, nextProject));
    place.selectProject(nextProject);
  }

  function submit() {
    if (!valid) return;
    const built: AgentTimer = {
      id: initial?.id ?? `t-${randomUuid().slice(0, 8)}`,
      at: `${hour}:${minute}`,
      ...(kind === 'weekly' && { days: [...days].sort((a, b) => a - b) }),
      ...(kind === 'interval' && { every }),
      zone,
      workspace: place.workspace,
      ...(place.currentProject && { project: place.currentProject }),
      text: trimmed,
      ...(initial?.paused && { paused: true }),
    };
    void saving.run(() => onSubmit(built));
  }

  return <Dialog title={`${initial ? '编辑定时器' : '新增定时器'} · ${agent.name}`} onClose={onClose} onSubmit={submit} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" busy={saving.busy} disabled={!valid || saving.busy}>保存</Button>
  </>}>
    <div className="timer-form pf-inline-scope">
      {onDuty && <p className="agents-timer-note">长期值守已开启：到点会发给此工作空间的值守会话，不分项目，不另开新会话。</p>}
      <div className="desktop-field">
        <span className="desktop-field-label">什么时候</span>
        <div className="pf-inline-segments" role="group" aria-label="重复方式">
          {modeChoices.map(([value, label]) =>
            <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</button>)}
        </div>
        {kind === 'weekly' && <div className="timer-weekdays" role="group" aria-label="选星期几">
          {weekdays.map((label, index) => {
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
              <ClockSelects hour={hour} minute={minute} labels={['开始小时', '开始分钟']} onHour={setHour} onMinute={setMinute} />
              <span className="timer-time-unit">起</span>
            </span>
          </> : <span className="timer-time-group">
            <ClockSelects hour={hour} minute={minute} labels={['小时', '分钟']} onHour={setHour} onMinute={setMinute} />
          </span>}
        </div>
        <small className="desktop-field-hint">{zone === browserZone ? `按当前时区（${zone}）计算` : `按原时区（${zone}）计算`}</small>
        {invalidDay && <p className="desktop-field-error">请至少选择一天。</p>}
      </div>
      <AgentPlaceFields
        onDuty={onDuty}
        workspace={place.workspace}
        currentProject={place.currentProject}
        enabled={place.enabled}
        selectedProjects={place.selectedProjects}
        missing={place.missing}
        onWorkspace={changeWorkspace}
        onProject={changeProject}
      />
      <div className="desktop-field">
        <span className="desktop-field-label">
          <span>那时说的一句话</span>
          {opening && text !== opening && <Button kind="plain" size="small" className="timer-prompt-reset" onClick={() => setText(opening)}>用开场消息</Button>}
        </span>
        <textarea className="pf-inline-input" rows={3} maxLength={2000} aria-label="那时说的一句话" placeholder="到点发给它的一句话"
          value={text} onChange={event => setText(event.target.value)} />
        {emptyText && <p className="desktop-field-error">请填写到点要发送的内容。</p>}
        {tooLong && <p className="desktop-field-error">最多 2000 个字。</p>}
      </div>
      {saving.error && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    </div>
  </Dialog>;
}
