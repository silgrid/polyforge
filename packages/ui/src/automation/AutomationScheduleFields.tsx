import { useState } from 'react';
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
    <select
      className="pf-inline-select"
      aria-label={labels[0]}
      value={hour}
      onChange={event => onChange(event.target.value, minute)}
    >
      {hours.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
    <span className="timer-time-unit">:</span>
    <select
      className="pf-inline-select"
      aria-label={labels[1]}
      value={minute}
      onChange={event => onChange(hour, event.target.value)}
    >
      {minutes.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
  </>;
}

function RepeatScheduleFields({
  schedule,
  zone,
  onSchedule,
}: {
  schedule: RepeatSchedule;
  zone: string;
  onSchedule: (next: AutomationSchedule) => void;
}) {
  const repeatKind = repeatKindOf(schedule);
  const everyMinutes: AutomationMinuteInterval = 'everyMinutes' in schedule ? schedule.everyMinutes : 5;
  const everyHours: AutomationHourInterval = 'everyHours' in schedule && schedule.everyHours ? schedule.everyHours : 4;
  const days = 'days' in schedule && schedule.days?.length ? schedule.days : [1, 2, 3, 4, 5];
  const [repeatHour, repeatMinute] = splitClock('at' in schedule ? schedule.at : undefined);

  function switchRepeat(next: RepeatKind) {
    if (next === 'minutes') {
      onSchedule({ kind: 'repeat', everyMinutes });
      return;
    }
    if (next === 'daily') {
      onSchedule({ kind: 'repeat', at: `${repeatHour}:${repeatMinute}`, zone });
      return;
    }
    if (next === 'weekly') {
      onSchedule({ kind: 'repeat', at: `${repeatHour}:${repeatMinute}`, zone, days });
      return;
    }
    onSchedule({ kind: 'repeat', at: `${repeatHour}:${repeatMinute}`, zone, everyHours });
  }

  function toggleDay(day: number) {
    const next = days.includes(day)
      ? days.filter(item => item !== day)
      : [...days, day].sort((a, b) => a - b);
    if (next.length === 0) return;
    onSchedule({ kind: 'repeat', at: `${repeatHour}:${repeatMinute}`, zone, days: next });
  }

  return <div className="automation-schedule-detail">
    <div className="pf-inline-segments" role="group" aria-label="重复方式">
      {repeatChoices.map(([value, label]) => <button
        key={value}
        type="button"
        aria-pressed={repeatKind === value}
        onClick={() => switchRepeat(value)}
      >
        {label}
      </button>)}
    </div>
    {repeatKind === 'minutes' && <div className="timer-time-row">
      <span className="timer-time-group">
        <span className="timer-time-unit">每</span>
        <select
          className="pf-inline-select"
          aria-label="每隔几分钟"
          value={String(everyMinutes)}
          onChange={event => onSchedule({
            kind: 'repeat',
            everyMinutes: Number(event.target.value) as AutomationMinuteInterval,
          })}
        >
          {automationMinuteIntervals.map(value => <option key={value} value={String(value)}>{value}</option>)}
        </select>
        <span className="timer-time-unit">分钟</span>
      </span>
    </div>}
    {repeatKind === 'weekly' && <div className="timer-weekdays" role="group" aria-label="选星期几">
      {weekdays.map((label, index) => {
        const day = index + 1;
        return <button key={day} type="button" aria-pressed={days.includes(day)} onClick={() => toggleDay(day)}>
          {label}
        </button>;
      })}
    </div>}
    {(repeatKind === 'daily' || repeatKind === 'weekly') && <div className="timer-time-row">
      <span className="timer-time-group">
        <ClockPickers
          hour={repeatHour}
          minute={repeatMinute}
          labels={['执行小时', '执行分钟']}
          onChange={(h, m) => onSchedule({
            kind: 'repeat',
            at: `${h}:${m}`,
            zone,
            ...(repeatKind === 'weekly' && { days }),
          })}
        />
      </span>
      <small className="automation-inline-note">按时区 {zone} 计算</small>
    </div>}
    {repeatKind === 'hours' && <div className="timer-time-row">
      <span className="timer-time-group">
        <span className="timer-time-unit">每</span>
        <select
          className="pf-inline-select"
          aria-label="每隔几小时"
          value={String(everyHours)}
          onChange={event => onSchedule({
            kind: 'repeat',
            at: `${repeatHour}:${repeatMinute}`,
            zone,
            everyHours: Number(event.target.value) as AutomationHourInterval,
          })}
        >
          {automationHourIntervals.map(value => <option key={value} value={String(value)}>{value}</option>)}
        </select>
        <span className="timer-time-unit">小时</span>
      </span>
      <span className="timer-time-group">
        <span className="timer-time-unit">从</span>
        <ClockPickers
          hour={repeatHour}
          minute={repeatMinute}
          labels={['开始小时', '开始分钟']}
          onChange={(h, m) => onSchedule({ kind: 'repeat', at: `${h}:${m}`, zone, everyHours })}
        />
        <span className="timer-time-unit">起</span>
      </span>
      <small className="automation-inline-note">按时区 {zone} 计算</small>
    </div>}
  </div>;
}

function TimeoutField({
  timeoutMinutes,
  onTimeout,
}: {
  timeoutMinutes?: number;
  onTimeout: (next: number | null) => void;
}) {
  const [timeoutText, setTimeoutText] = useState(timeoutMinutes === undefined ? '' : String(timeoutMinutes));
  const [timeoutError, setTimeoutError] = useState<string>();

  function commit(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) {
      setTimeoutError(undefined);
      onTimeout(null);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
      setTimeoutError('单次超时须为 1 到 1440 分钟的整数。');
      return;
    }
    setTimeoutError(undefined);
    onTimeout(parsed);
  }

  return <div className="automation-timeout-row">
    <label htmlFor="automation-timeout-input">单次超时（分钟）</label>
    <input
      id="automation-timeout-input"
      type="text"
      inputMode="numeric"
      className="pf-inline-input automation-timeout-input"
      placeholder="默认 30"
      value={timeoutText}
      onChange={event => setTimeoutText(event.target.value)}
      onBlur={() => commit(timeoutText)}
      onKeyDown={event => {
        if (event.key === 'Enter') commit(timeoutText);
      }}
    />
    <small className="automation-inline-note">留空默认 30 分钟，范围 1–1440。</small>
    {timeoutError && <ErrorDetail className="desktop-form-error">{timeoutError}</ErrorDetail>}
  </div>;
}

export function AutomationScheduleFields({
  schedule,
  timeoutMinutes,
  onSchedule,
  onTimeout,
}: {
  schedule?: AutomationSchedule;
  timeoutMinutes?: number;
  onSchedule: (next: AutomationSchedule) => void;
  onTimeout: (next: number | null) => void;
}) {
  const localZone = browserTimeZone();
  const topKind: TopKind = schedule?.kind ?? 'repeat';
  const zone = schedule && 'zone' in schedule ? schedule.zone : localZone;
  const [onceDate, onceHour, onceMinute] = splitOnce(schedule?.kind === 'once' ? schedule.at : undefined);

  function switchTop(next: TopKind) {
    if (next === 'continuous') {
      onSchedule({ kind: 'continuous' });
      return;
    }
    if (next === 'once') {
      onSchedule({ kind: 'once', at: `${onceDate} ${onceHour}:${onceMinute}`, zone });
      return;
    }
    onSchedule({ kind: 'repeat', everyMinutes: 5 });
  }

  return <section className="automation-editor-block">
    <h2>执行计划</h2>
    <div className="pf-inline-segments" role="group" aria-label="计划类型">
      {topChoices.map(([value, label]) => <button
        key={value}
        type="button"
        aria-pressed={schedule !== undefined && topKind === value}
        onClick={() => switchTop(value)}
      >
        {label}
      </button>)}
    </div>
    {schedule === undefined && <p className="automation-inline-note">请选择一种执行计划，或让左侧 AI 帮你填好。</p>}
    {schedule?.kind === 'repeat' && <RepeatScheduleFields schedule={schedule} zone={zone} onSchedule={onSchedule} />}
    {schedule?.kind === 'once' && <div className="automation-schedule-detail">
      <div className="timer-time-row">
        <input
          type="date"
          className="pf-inline-input automation-date-input"
          aria-label="执行日期"
          value={onceDate}
          onChange={event => {
            if (!event.target.value) return;
            onSchedule({ kind: 'once', at: `${event.target.value} ${onceHour}:${onceMinute}`, zone });
          }}
        />
        <span className="timer-time-group">
          <ClockPickers
            hour={onceHour}
            minute={onceMinute}
            labels={['单次小时', '单次分钟']}
            onChange={(h, m) => onSchedule({ kind: 'once', at: `${onceDate} ${h}:${m}`, zone })}
          />
        </span>
      </div>
      <small className="automation-inline-note">按时区 {zone} 计算；跑完后自动停用。</small>
    </div>}
    {schedule?.kind === 'continuous' && <p className="automation-inline-note">
      主机运行时一直保持运行；退出后从 10 秒起加倍重试，连续 6 次起不来会自动停用并提醒。
    </p>}
    {schedule?.kind !== 'continuous' && <TimeoutField timeoutMinutes={timeoutMinutes} onTimeout={onTimeout} />}
  </section>;
}
