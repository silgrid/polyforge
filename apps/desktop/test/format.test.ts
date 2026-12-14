// carries: packages/ui/src/kit/format.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countdown, dateMinute, formatBytes, formatDuration } from '@polyforge/ui/kit/browser';

test('sizes read in KB/MB/GB, 1024 to a unit: one decimal under 100, whole from 100', { timeout: 10_000 }, () => {
  assert.deepEqual([0, 1023, 1024, 3_481, 102_400, 400_000, 6 * 1024 * 1024].map(formatBytes),
    ['0 B', '1023 B', '1 KB', '3.4 KB', '100 KB', '391 KB', '6 MB']);
  assert.deepEqual([844_103_680, 1_288_490_188, 871_878_361_088, 1024 ** 4 * 3, 1024 ** 5 * 2].map(formatBytes),
    ['805 MB', '1.2 GB', '812 GB', '3 TB', '2048 TB']);
  assert.deepEqual([Number.NaN, -5, 12.4, Number.POSITIVE_INFINITY].map(formatBytes), ['0 B', '0 B', '12 B', '0 B']);
});

test('a moment within this year leaves the year out; another year keeps it', { timeout: 10_000 }, () => {
  const now = new Date(2026, 11, 5, 9, 0).getTime();
  assert.equal(dateMinute(new Date(2026, 11, 4, 19, 30, 59), now), '12-04 19:30');
  assert.equal(dateMinute(new Date(2026, 0, 2, 3, 4).getTime(), now), '01-02 03:04');
  assert.equal(dateMinute(new Date(2025, 11, 31, 23, 59), now), '2025-12-31 23:59');
  assert.equal(dateMinute(new Date(2027, 0, 1, 0, 0).toISOString(), now), '2027-01-01 00:00');
  assert.equal(dateMinute('not a time', now), '');
  assert.match(dateMinute(Date.now()), /^\d\d-\d\d \d\d:\d\d$/);
});

test('a length of time counts whole seconds, then minutes, then hours', { timeout: 10_000 }, () => {
  assert.deepEqual([0, -5, 14_999, 69_400, 185_000, 3_725_000].map(ms => formatDuration(ms)),
    ['0 秒', '0 秒', '14 秒', '1 分 9 秒', '3 分 5 秒', '1 小时 2 分 5 秒']);
});

test('a countdown reads minutes:seconds, rounded up', { timeout: 10_000 }, () => {
  assert.deepEqual([0, -1, 1, 59_001, 545_000].map(countdown), ['0:00', '0:00', '0:01', '1:00', '9:05']);
});
