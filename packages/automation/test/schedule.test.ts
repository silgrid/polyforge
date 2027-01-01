import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTINUOUS_BACKOFF_BASE_MS,
  CONTINUOUS_BACKOFF_MAX_MS,
  continuousBackoffMs,
  evaluateSchedule,
  formatScheduleText,
  nextAutomationAt,
  parseSchedule,
} from '../src/schedule.ts';

test('parseSchedule validates repeat minute, repeat clock, once, and continuous schedules', () => {
  assert.deepEqual(parseSchedule({ kind: 'repeat', everyMinutes: 5 }), { kind: 'repeat', everyMinutes: 5 });
  assert.deepEqual(
    parseSchedule({ kind: 'repeat', at: '09:30', zone: 'UTC', days: [5, 1] }),
    { kind: 'repeat', at: '09:30', zone: 'UTC', days: [1, 5] },
  );
  assert.deepEqual(
    parseSchedule({ kind: 'repeat', at: '08:00', zone: 'Asia/Shanghai', everyHours: 4 }),
    { kind: 'repeat', at: '08:00', zone: 'Asia/Shanghai', everyHours: 4 },
  );
  assert.deepEqual(
    parseSchedule({ kind: 'once', at: '2027-02-15 14:30', zone: 'UTC' }),
    { kind: 'once', at: '2027-02-15 14:30', zone: 'UTC' },
  );
  assert.deepEqual(
    parseSchedule({ kind: 'once', at: '2027-02-15T14:30', zone: 'UTC' }),
    { kind: 'once', at: '2027-02-15T14:30', zone: 'UTC' },
  );
  assert.deepEqual(parseSchedule({ kind: 'continuous' }), { kind: 'continuous' });

  assert.throws(() => parseSchedule({ kind: 'repeat', everyMinutes: 7 }), /分钟/);
  assert.throws(() => parseSchedule({ kind: 'repeat', at: '09:00', zone: 'UTC', days: [1], everyHours: 2 }), /不能同时/);
  assert.throws(() => parseSchedule({ kind: 'repeat', at: '25:00', zone: 'UTC' }), /HH:MM/);
  assert.throws(() => parseSchedule({ kind: 'repeat', at: '09:00', zone: 'Not/AZone' }), /时区/);
  assert.throws(() => parseSchedule({ kind: 'once', at: '2027-02-30 09:00', zone: 'UTC' }), /日期时间/);
  assert.throws(() => parseSchedule({ kind: 'unknown' }), /执行计划/);
});

test('minute repeat advances silently without backfill after a 10 minute outage and fires within the window', () => {
  const schedule = { kind: 'repeat' as const, everyMinutes: 1 as const };
  const start = Date.UTC(2027, 0, 1, 10, 0, 15);
  const firstNext = nextAutomationAt(schedule, start);
  assert.equal(firstNext, Date.UTC(2027, 0, 1, 10, 1, 0));

  const onTime = evaluateSchedule(schedule, firstNext, Date.UTC(2027, 0, 1, 10, 1, 5));
  assert.deepEqual(onTime, {
    action: 'run',
    due: Date.UTC(2027, 0, 1, 10, 1, 0),
    nextAt: Date.UTC(2027, 0, 1, 10, 2, 0),
  });

  const afterOutage = evaluateSchedule(schedule, firstNext, Date.UTC(2027, 0, 1, 10, 11, 5));
  assert.deepEqual(afterOutage, {
    action: 'advance',
    nextAt: Date.UTC(2027, 0, 1, 10, 12, 0),
  });
});

test('once and clock repeat report missed when overdue by more than 60 seconds', () => {
  const once = { kind: 'once' as const, at: '2027-01-01 10:00', zone: 'UTC' };
  const due = nextAutomationAt(once, Date.UTC(2027, 0, 1, 9, 0, 0));
  assert.equal(due, Date.UTC(2027, 0, 1, 10, 0, 0));

  assert.deepEqual(
    evaluateSchedule(once, due, Date.UTC(2027, 0, 1, 10, 0, 30)),
    { action: 'run', due },
  );
  assert.deepEqual(
    evaluateSchedule(once, due, Date.UTC(2027, 0, 1, 10, 10, 0)),
    { action: 'missed', due },
  );

  const daily = { kind: 'repeat' as const, at: '10:00', zone: 'UTC' };
  assert.deepEqual(
    evaluateSchedule(daily, due, Date.UTC(2027, 0, 1, 10, 10, 0)),
    { action: 'missed', due, nextAt: Date.UTC(2027, 0, 2, 10, 0, 0) },
  );
});

test('continuous restart backoff doubles from 10 seconds and caps at 10 minutes', () => {
  assert.equal(CONTINUOUS_BACKOFF_BASE_MS, 10_000);
  assert.equal(CONTINUOUS_BACKOFF_MAX_MS, 600_000);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map(n => continuousBackoffMs(n)),
    [10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000],
  );
});

test('formatScheduleText renders every schedule kind in Chinese', () => {
  assert.equal(formatScheduleText({ kind: 'continuous' }), '持续运行');
  assert.equal(formatScheduleText({ kind: 'once', at: '2027-02-15 14:30', zone: 'UTC' }), '单次 2027-02-15 14:30（UTC）');
  assert.equal(formatScheduleText({ kind: 'repeat', everyMinutes: 5 }), '每 5 分钟');
  assert.equal(formatScheduleText({ kind: 'repeat', at: '09:00', zone: 'Asia/Shanghai' }), '每天 09:00（Asia/Shanghai）');
  assert.equal(
    formatScheduleText({ kind: 'repeat', at: '09:30', zone: 'Asia/Shanghai', days: [1, 3, 5] }),
    '每周一、三、五 09:30（Asia/Shanghai）',
  );
  assert.equal(
    formatScheduleText({ kind: 'repeat', at: '08:00', zone: 'Asia/Shanghai', everyHours: 4 }),
    '每隔 4 小时（基准时间 08:00，Asia/Shanghai）',
  );
});
