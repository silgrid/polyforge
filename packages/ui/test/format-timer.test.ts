// carries: packages/ui/src/kit/format.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timerScheduleText, zonedDayMinute } from '../src/kit/format.ts';

test('zonedDayMinute formats today, tomorrow, yesterday, weekdays within 7 days, and dates beyond', () => {
  const now = Date.parse('2026-12-31T06:06:00Z');
  const shanghai = 'Asia/Shanghai';
  assert.equal(zonedDayMinute(Date.parse('2026-12-31T01:00:00Z'), shanghai, now), '今天 09:00');
  assert.equal(zonedDayMinute(Date.parse('2027-01-01T01:00:00Z'), shanghai, now), '明天 09:00');
  assert.equal(zonedDayMinute(Date.parse('2026-12-30T01:00:00Z'), shanghai, now), '昨天 09:00');
  assert.equal(zonedDayMinute(Date.parse('2026-12-28T23:30:00Z'), shanghai, now), '周二 07:30');
  assert.equal(zonedDayMinute(Date.parse('2027-01-04T00:15:00Z'), shanghai, now), '周一 08:15');
  assert.equal(zonedDayMinute(Date.parse('2026-12-25T01:00:00Z'), shanghai, now), '周五 09:00');
  assert.equal(zonedDayMinute(Date.parse('2026-12-24T01:00:00Z'), shanghai, now), '12-24 09:00');
  assert.equal(zonedDayMinute(Date.parse('2027-01-08T01:00:00Z'), shanghai, now), '2027-01-08 09:00');
});

test('zonedDayMinute formats the same instant according to its own time zone', () => {
  const now = Date.parse('2026-12-31T10:00:00Z');
  const target = Date.parse('2026-12-31T23:30:00Z');
  assert.equal(zonedDayMinute(target, 'Asia/Shanghai', now), '明天 07:30');
  assert.equal(zonedDayMinute(target, 'America/New_York', now), '今天 18:30');
});

test('timerScheduleText formats daily, interval and weekly schedules', () => {
  assert.equal(timerScheduleText({ at: '08:30' }), '每天 08:30');
  assert.equal(timerScheduleText({ at: '09:00', every: 4 }), '每隔 4 小时');
  assert.equal(timerScheduleText({ at: '17:00', days: [5, 1] }), '每周一、五 17:00');
});
