// carries: packages/session/src/timer-times.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestDue, nextTimerAt, validZone } from '../src/timer-times.ts';

const iso = (ms: number) => new Date(ms).toISOString();

test('daily timers follow the saved timezone, including a Shanghai timer on a UTC host', () => {
  const schedule = { at: '09:00', zone: 'Asia/Shanghai' };
  const before = Date.parse('2026-12-31T00:59:00Z');
  const exact = Date.parse('2026-12-31T01:00:00Z');
  assert.equal(iso(nextTimerAt(schedule, before)), '2026-12-31T01:00:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, exact)), '2027-01-01T01:00:00.000Z');
});

test('weekly timers pick the next matching weekday in the saved timezone', () => {
  const schedule = { at: '07:30', days: [1, 4], zone: 'Asia/Shanghai' };
  const thuBefore = Date.parse('2026-12-30T23:29:00Z');
  const thuExact = Date.parse('2026-12-30T23:30:00Z');
  assert.equal(iso(nextTimerAt(schedule, thuBefore)), '2026-12-30T23:30:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, thuExact)), '2027-01-03T23:30:00.000Z');
});

test('interval timers step through fixed daily hours and cross midnight', () => {
  const schedule = { at: '22:30', every: 4, zone: 'Asia/Shanghai' };
  const before = Date.parse('2026-12-31T14:29:00Z');
  const at2230 = Date.parse('2026-12-31T14:30:00Z');
  assert.equal(iso(nextTimerAt(schedule, before)), '2026-12-31T14:30:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, at2230)), '2026-12-31T18:30:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, Date.parse('2026-12-31T18:30:00Z'))), '2026-12-31T22:30:00.000Z');
});

test('New York spring-forward shifts missing 02:30 forward by one hour to 03:30 EDT', () => {
  const schedule = { at: '02:30', zone: 'America/New_York' };
  const before = Date.parse('2026-03-08T06:00:00Z');
  const shifted = nextTimerAt(schedule, before);
  assert.equal(iso(shifted), '2026-03-08T07:30:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, shifted)), '2026-03-09T06:30:00.000Z');
});

test('New York fall-back runs repeated 01:30 only once, at the first occurrence', () => {
  const schedule = { at: '01:30', zone: 'America/New_York' };
  const before = Date.parse('2026-11-01T05:00:00Z');
  const first = nextTimerAt(schedule, before);
  assert.equal(iso(first), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(nextTimerAt(schedule, first)), '2026-11-02T06:30:00.000Z');
  const secondHour = Date.parse('2026-11-01T06:15:00Z');
  assert.equal(iso(nextTimerAt(schedule, secondHour)), '2026-11-02T06:30:00.000Z');
});

test('latestDue finds the most recent missed fire and the upcoming one, even across weeks', () => {
  const schedule = { at: '09:00', zone: 'Asia/Shanghai' };
  const start = Date.parse('2026-12-01T01:00:00Z');
  const now = Date.parse('2026-12-31T01:00:30Z');
  const { due, next } = latestDue(schedule, start, now);
  assert.equal(iso(due), '2026-12-31T01:00:00.000Z');
  assert.equal(iso(next), '2027-01-01T01:00:00.000Z');
});

test('validZone accepts IANA timezone names and refuses unknown ones', () => {
  assert.equal(validZone('Asia/Shanghai'), true);
  assert.equal(validZone('America/New_York'), true);
  assert.equal(validZone('UTC'), true);
  assert.equal(validZone('Mars/Olympus'), false);
  assert.equal(validZone(''), false);
});
