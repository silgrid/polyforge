import {
  automationHourIntervals,
  automationMinuteIntervals,
  type AutomationHourInterval,
  type AutomationMinuteInterval,
  type AutomationSchedule,
} from '@polyforge/contract';
import { weekdays } from '@polyforge/ui/kit/browser';
import { ErrorDetail } from '@polyforge/ui/kit/components';

type TopKind = 'repeat' | 'once' | 'continuous';
type RepeatKind = 'minutes' | 'daily' | 'weekly' | 'hours';
type RepeatSchedule = Extract<AutomationSchedule, { kind: 'repeat' }>;

const topChoices: readonly [TopKind, string][] = [
  ['repeat', '重复'],
  ['once', '单次'],
  ['continuous', '持续运行'],
];

const repeatChoices: readonly [RepeatKind, string][] = [
  ['minutes', '每隔几分钟'],
  ['daily', '每天'],
  ['weekly', '每周几'],
  ['hours', '每隔几小时'],
];

const hours = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0'));
const minutes = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, '0'));
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function todayDateText(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function splitClock(at?: string): [string, string] {
  const [h = '09', m = '00'] = (at ?? '09:00').split(':');
  return [hours.includes(h) ? h : '09', minutes.includes(m) ? m : '00'];
}

function splitOnce(at?: string): [string, string, string] {
  const [date = todayDateText(), clock = '09:00'] = (at ?? '').split(/[T ]/);
  const [h, m] = splitClock(clock);
  return [date || todayDateText(), h, m];
}

function repeatKindOf(schedule: RepeatSchedule): RepeatKind {
  if ('everyMinutes' in schedule) return 'minutes';
  if (schedule.days?.length) return 'weekly';
  if (schedule.everyHours) return 'hours';
  return 'daily';
}

function ClockPickers({
  hour,
  minute,
  labels,
  onChange,
}: {
  hour: string;
  minute: string;
  labels: readonly [string, string];
  onChange: (nextHour: string, nextMinute: string) => void;
}) {
  return <>
    <select className="pf-inline-select" aria-label={labels[0]} value={hour}
      onChange={event => onChange(event.target.value, minute)}>
      {hours.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
    <span className="timer-time-unit">:</span>
    <select className="pf-inline-select" aria-label={labels[1]} value={minute}
      onChange={event => onChange(hour, event.target.value)}>
      {minutes.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
  </>;
}

function RepeatScheduleFields({
  schedule,
  zone,
  onUpdate,
}: {
  schedule: RepeatSchedule;
  zone: string;
  onUpdate: (transform: (current?: AutomationSchedule) => AutomationSchedule) => void;
}) {
  const repeatKind = repeatKindOf(schedule);
  const everyMinutes: AutomationMinuteInterval = 'everyMinutes' in schedule ? schedule.everyMinutes : 5;
  const everyHours: AutomationHourInterval = 'everyHours' in schedule && schedule.everyHours ? schedule.everyHours : 4;
  const days = 'days' in schedule && schedule.days?.length ? schedule.days : [1, 2, 3, 4, 5];
  const [repeatHour, repeatMinute] = splitClock('at' in schedule ? schedule.at : undefined);

  function switchRepeat(next: RepeatKind) {
    if (next === repeatKind) return;
    onUpdate(current => {
      const base = current?.kind === 'repeat' ? current : schedule;
      const [h, m] = splitClock('at' in base ? base.at : undefined);
      const z = 'zone' in base ? base.zone : zone;
      if (next === 'minutes') return { kind: 'repeat', everyMinutes: 'everyMinutes' in base ? base.everyMinutes : 5 };
      if (next === 'daily') return { kind: 'repeat', at: `${h}:${m}`, zone: z };
      if (next === 'weekly') return { kind: 'repeat', at: `${h}:${m}`, zone: z, days: [1, 2, 3, 4, 5] };
      return { kind: 'repeat', at: `${h}:${m}`, zone: z, everyHours: 4 };
    });
  }

  function toggleDay(day: number) {
    onUpdate(current => {
      const base = current?.kind === 'repeat' && 'days' in current ? current : schedule;
      const prevDays = 'days' in base && base.days?.length ? base.days : [1, 2, 3, 4, 5];
      const nextDays = prevDays.includes(day)
        ? prevDays.filter(item => item !== day)
        : [...prevDays, day].sort((a, b) => a - b);
      const finalDays = nextDays.length > 0 ? nextDays : prevDays;
      const [h, m] = splitClock('at' in base ? base.at : undefined);
      return { kind: 'repeat', at: `${h}:${m}`, zone: 'zone' in base ? base.zone : zone, days: finalDays };
    });
  }

  function updateClock(h: string, m: string) {
    onUpdate(current => {
      const base = current?.kind === 'repeat' ? current : schedule;
      const z = 'zone' in base ? base.zone : zone;
      if ('days' in base && base.days?.length) return { kind: 'repeat', at: `${h}:${m}`, zone: z, days: base.days };
      if ('everyHours' in base && base.everyHours) return { kind: 'repeat', at: `${h}:${m}`, zone: z, everyHours: base.everyHours };
      return { kind: 'repeat', at: `${h}:${m}`, zone: z };
    });
  }

  return <div className="automation-schedule-detail">
    <div className="pf-inline-segments" role="group" aria-label="重复方式">
      {repeatChoices.map(([value, label]) => <button key={value} type="button" aria-pressed={repeatKind === value}
        onClick={() => switchRepeat(value)}>{label}</button>)}
    </div>
    {repeatKind === 'minutes' && <div className="timer-time-row">
      <span className="timer-time-group">
        <span className="timer-time-unit">每</span>
        <select className="pf-inline-select" aria-label="每隔几分钟" value={String(everyMinutes)}
          onChange={event => onUpdate(() => ({
            kind: 'repeat',
            everyMinutes: Number(event.target.value) as AutomationMinuteInterval,
          }))}>
          {automationMinuteIntervals.map(value => <option key={value} value={String(value)}>{value}</option>)}
        </select>
        <span className="timer-time-unit">分钟</span>
      </span>
    </div>}
    {repeatKind === 'weekly' && <div className="timer-weekdays" role="group" aria-label="选星期几">
      {weekdays.map((label, index) => {
        const day = index + 1;
        return <button key={day} type="button" aria-pressed={days.includes(day)} onClick={() => toggleDay(day)}>{label}</button>;
      })}
    </div>}
    {(repeatKind === 'daily' || repeatKind === 'weekly') && <div className="timer-time-row">
      <span className="timer-time-group">
        <ClockPickers hour={repeatHour} minute={repeatMinute} labels={['执行小时', '执行分钟']} onChange={updateClock} />
      </span>
      <small className="automation-inline-note">按时区 {zone} 计算</small>
    </div>}
    {repeatKind === 'hours' && <div className="timer-time-row">
      <span className="timer-time-group">
        <span className="timer-time-unit">每</span>
        <select className="pf-inline-select" aria-label="每隔几小时" value={String(everyHours)}
          onChange={event => onUpdate(current => {
            const base = current?.kind === 'repeat' ? current : schedule;
            const [h, m] = splitClock('at' in base ? base.at : undefined);
            return {
              kind: 'repeat',
              at: `${h}:${m}`,
              zone: 'zone' in base ? base.zone : zone,
              everyHours: Number(event.target.value) as AutomationHourInterval,
            };
          })}>
          {automationHourIntervals.map(value => <option key={value} value={String(value)}>{value}</option>)}
        </select>
        <span className="timer-time-unit">小时</span>
      </span>
      <span className="timer-time-group">
        <span className="timer-time-unit">从</span>
        <ClockPickers hour={repeatHour} minute={repeatMinute} labels={['开始小时', '开始分钟']} onChange={updateClock} />
        <span className="timer-time-unit">起</span>
      </span>
      <small className="automation-inline-note">按时区 {zone} 计算</small>
    </div>}
  </div>;
}

export function AutomationScheduleFields({
  schedule,
  timeoutText,
  timeoutError,
  onUpdateSchedule,
  onTimeoutChange,
  onTimeoutCommit,
}: {
  schedule?: AutomationSchedule;
  timeoutText: string;
  timeoutError?: string;
  onUpdateSchedule: (transform: (current?: AutomationSchedule) => AutomationSchedule) => void;
  onTimeoutChange: (next: string) => void;
  onTimeoutCommit: () => void;
}) {
  const localZone = browserTimeZone();
  const zone = schedule && 'zone' in schedule ? schedule.zone : localZone;
  const [onceDate, onceHour, onceMinute] = splitOnce(schedule?.kind === 'once' ? schedule.at : undefined);

  function switchTop(next: TopKind) {
    if (schedule?.kind === next) return;
    onUpdateSchedule(current => {
      if (current?.kind === next) return current;
      const z = current && 'zone' in current ? current.zone : localZone;
      if (next === 'continuous') return { kind: 'continuous' };
      if (next === 'once') {
        const [d, h, m] = splitOnce(current?.kind === 'once' ? current.at : undefined);
        return { kind: 'once', at: `${d} ${h}:${m}`, zone: z };
      }
      return { kind: 'repeat', everyMinutes: 5 };
    });
  }

  return <section className="automation-editor-block">
    <h2>执行计划</h2>
    <div className="pf-inline-segments" role="group" aria-label="计划类型">
      {topChoices.map(([value, label]) => <button key={value} type="button"
        aria-pressed={schedule !== undefined && schedule.kind === value}
        onClick={() => switchTop(value)}>{label}</button>)}
    </div>
    {schedule === undefined && <p className="automation-inline-note">请选择一种执行计划，或让左侧 AI 帮你填好。</p>}
    {schedule?.kind === 'repeat' && <RepeatScheduleFields schedule={schedule} zone={zone} onUpdate={onUpdateSchedule} />}
    {schedule?.kind === 'once' && <div className="automation-schedule-detail">
      <div className="timer-time-row">
        <input type="date" className="pf-inline-input automation-date-input" aria-label="执行日期" value={onceDate}
          onChange={event => {
            if (!event.target.value) return;
            const pickedDate = event.target.value;
            onUpdateSchedule(current => {
              const [, h, m] = splitOnce(current?.kind === 'once' ? current.at : undefined);
              return { kind: 'once', at: `${pickedDate} ${h}:${m}`, zone };
            });
          }} />
        <span className="timer-time-group">
          <ClockPickers hour={onceHour} minute={onceMinute} labels={['单次小时', '单次分钟']}
            onChange={(h, m) => onUpdateSchedule(current => {
              const [d] = splitOnce(current?.kind === 'once' ? current.at : undefined);
              return { kind: 'once', at: `${d} ${h}:${m}`, zone };
            })} />
        </span>
      </div>
      <small className="automation-inline-note">按时区 {zone} 计算；运行完成后自动停用。</small>
    </div>}
    {schedule?.kind === 'continuous' && <p className="automation-inline-note">
      主机运行时持续运行；退出后从 10 秒起加倍重试，连续 6 次启动失败会自动停用并提醒。
    </p>}
    {schedule?.kind !== 'continuous' && <div className="automation-timeout-row">
      <label htmlFor="automation-timeout-input">单次超时（分钟）</label>
      <input id="automation-timeout-input" type="text" inputMode="numeric"
        className="pf-inline-input automation-timeout-input" placeholder="默认 30" value={timeoutText}
        onChange={event => onTimeoutChange(event.target.value)}
        onBlur={onTimeoutCommit}
        onKeyDown={event => { if (event.key === 'Enter') onTimeoutCommit(); }} />
      <small className="automation-inline-note">留空默认 30 分钟，范围 1–1440。</small>
      {timeoutError && <ErrorDetail className="desktop-form-error">{timeoutError}</ErrorDetail>}
    </div>}
  </section>;
}
